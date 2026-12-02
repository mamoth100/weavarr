import path from 'path';
import { readJsonState, writeJsonAtomic } from './jsonState';
import { getEpisodeWatchHistory, type WatchedEpisode } from './mediaServer';
import { getSonarrSeriesList, getSonarrSeriesEpisodes, triggerSonarrEpisodeSearch, recordEpisodeSearchRequest, type SonarrEpisode, type SonarrSeriesLite } from './sonarr';
import { findUniqueByTitle } from './titleMatch';
import { getExcludedShows, isExcludedTitle } from './cleanupCandidates';
import { getRawEnvValue } from './settings';

/**
 * Binge Mode: a per-show switch that keeps the next few episodes ready.
 *
 * Each show has a cursor, the last episode that was watched or deleted
 * (which of the two moves it is the Binge Mode Trigger setting). The episodes
 * right after the cursor are the window, as many as Binge Mode Episodes Ahead
 * says. Any episode in the window that has no file and that nothing has asked
 * Sonarr for yet gets monitored and searched. The window runs across season
 * ends, skips specials and skips anything that has not aired.
 *
 * An episode is only ever asked for once. Every episode that has been in the
 * window is remembered, so one that was watched and then deleted, or deleted
 * by hand because nobody wanted it, does not come back.
 *
 * Binge Mode only ever adds downloads. It never deletes anything; freeing
 * the space is Auto-Delete's job.
 */

const STATE_FILE = path.join(process.cwd(), 'data', 'binge-mode.json');
/** Deep enough that a show watched a while ago still has rows to start from. One call per media server either way. */
const HISTORY_DEPTH = 500;

export type BingeTrigger = 'watched' | 'deleted' | 'both';

interface Position {
  s: number;
  e: number;
}

interface ShowState {
  title: string;
  enabledAt: string;
  /** False until the starting point has been worked out, which needs Sonarr to have listed the episodes. */
  started: boolean;
  /** The last episode counted as watched or deleted. Null means the show has not been started. */
  cursor: Position | null;
  /** Episode ids that had a file on the last run, so a file that goes away is seen as a delete. */
  onDisk: number[];
  /** Episode ids that have been in the window. None of them is ever asked for again. */
  handled: number[];
}

type State = Record<string, ShowState>;

// Every read and write of the state goes through one queue. The job and the
// Library switch can run at the same moment, and two writers working from
// their own copy would drop each other's changes.
let chain: Promise<unknown> = Promise.resolve();
function locked<T>(work: () => Promise<T>): Promise<T> {
  const next = chain.then(work, work);
  chain = next.catch(() => {});
  return next;
}

async function loadState(): Promise<State> {
  const parsed = await readJsonState<unknown>(STATE_FILE, {});
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as State) : {};
}

/** Both settings are read off disk on every run, so a change in Settings applies without a restart. */
export async function readBingeConfig(): Promise<{ ahead: number; trigger: BingeTrigger }> {
  const [aheadRaw, triggerRaw] = await Promise.all([
    getRawEnvValue('BINGE_MODE_AHEAD').catch(() => null),
    getRawEnvValue('BINGE_MODE_TRIGGER').catch(() => null),
  ]);
  const n = Number(aheadRaw);
  return {
    ahead: aheadRaw !== null && aheadRaw.trim() !== '' && Number.isInteger(n) && n >= 1 && n <= 50 ? n : 6,
    trigger: triggerRaw === 'deleted' || triggerRaw === 'both' ? triggerRaw : 'watched',
  };
}

function positionOf(e: { seasonNumber: number; episodeNumber: number }): Position {
  return { s: e.seasonNumber, e: e.episodeNumber };
}

function compare(a: Position, b: Position): number {
  return a.s - b.s || a.e - b.e;
}

/** The later of two positions, where null means "before the first episode". */
function later(a: Position | null, b: Position | null): Position | null {
  if (!a) return b;
  if (!b) return a;
  return compare(a, b) >= 0 ? a : b;
}

function label(e: { seasonNumber: number; episodeNumber: number }): string {
  return `S${String(e.seasonNumber).padStart(2, '0')}E${String(e.episodeNumber).padStart(2, '0')}`;
}

/**
 * Where a show starts when Binge Mode is switched on.
 *
 * Watched: after the episode watched most recently. Deleted: just before the
 * first episode that is on disk, so what is already there counts toward the
 * episodes kept ready. Each falls back to the other when it has nothing to go
 * on, and a show with no watch history and no files starts at episode one.
 */
function startingPoint(trigger: BingeTrigger, regular: SonarrEpisode[], watched: WatchedEpisode[]): Position | null {
  const newest = watched.slice().sort((a, b) => new Date(b.viewedAt).getTime() - new Date(a.viewedAt).getTime())[0];
  const lastWatched = newest ? positionOf(newest) : null;

  const firstFile = regular.findIndex((e) => e.hasFile);
  const beforeFiles = firstFile > 0 ? positionOf(regular[firstFile - 1]) : null;
  const byFiles = firstFile === -1 ? lastWatched : beforeFiles;
  const byWatch = lastWatched ?? byFiles;

  if (trigger === 'watched') return byWatch;
  if (trigger === 'deleted') return byFiles;
  return later(byWatch, byFiles);
}

/**
 * Brings one show up to date and returns the labels of the episodes it asked
 * Sonarr for. `watched` is this show's rows from the media servers, or null
 * when no media server answered.
 */
async function topUpShow(seriesId: number, show: ShowState, cfg: { ahead: number; trigger: BingeTrigger }, watched: WatchedEpisode[] | null): Promise<string[]> {
  const all = await getSonarrSeriesEpisodes(seriesId);
  // Specials are not part of a binge. The list arrives sorted by season and episode.
  const regular = all.filter((e) => e.seasonNumber > 0);
  // A show that was only just added has no episodes listed yet. Try again next run.
  if (regular.length === 0) return [];

  const diskNow = new Set(regular.filter((e) => e.hasFile).map((e) => e.id));

  if (!show.started) {
    // The watched starting point needs the media servers. Wait for them
    // instead of starting a half-watched show from episode one.
    if (watched === null && cfg.trigger !== 'deleted') return [];
    show.cursor = startingPoint(cfg.trigger, regular, watched ?? []);
    show.started = true;
  } else {
    if (cfg.trigger !== 'watched') {
      const byId = new Map(regular.map((e) => [e.id, e]));
      for (const id of show.onDisk) {
        const gone = diskNow.has(id) ? undefined : byId.get(id);
        if (gone) show.cursor = later(show.cursor, positionOf(gone));
      }
    }
    if (cfg.trigger !== 'deleted' && watched) {
      const since = new Date(show.enabledAt).getTime();
      for (const w of watched) {
        if (new Date(w.viewedAt).getTime() >= since) show.cursor = later(show.cursor, positionOf(w));
      }
    }
  }
  show.onDisk = Array.from(diskNow);

  const now = Date.now();
  const cursor = show.cursor;
  const window = regular
    .filter((e) => e.airDateUtc && new Date(e.airDateUtc).getTime() <= now)
    .filter((e) => !cursor || compare(positionOf(e), cursor) > 0)
    .slice(0, cfg.ahead);

  const handled = new Set(show.handled);
  // Missing and already monitored means the add, a season pick or Sonarr
  // itself is already getting it. A second search would only risk a second grab.
  const wanted = window.filter((e) => !handled.has(e.id) && !e.hasFile && !e.monitored);
  if (wanted.length > 0) {
    const ids = wanted.map((e) => e.id);
    // A failed search throws before anything is marked as handled, so the
    // next run asks again.
    await triggerSonarrEpisodeSearch(ids);
    await recordEpisodeSearchRequest(seriesId, ids);
  }
  for (const e of window) handled.add(e.id);
  // Episodes Sonarr no longer lists cannot come back, so their ids are dropped.
  const known = new Set(all.map((e) => e.id));
  show.handled = Array.from(handled).filter((id) => known.has(id));

  return wanted.map(label);
}

function watchedRowsBySeries(history: WatchedEpisode[], series: SonarrSeriesLite[]): Map<number, WatchedEpisode[]> {
  const byTitle = new Map<string, number | null>();
  const out = new Map<number, WatchedEpisode[]>();
  for (const row of history) {
    if (!byTitle.has(row.showTitle)) {
      // Exactly one Sonarr show must match. A show and its remake sharing a
      // title is ambiguous, and a wrong match would download the wrong show.
      byTitle.set(row.showTitle, findUniqueByTitle(series, row.showTitle, (s) => s.title)?.id ?? null);
    }
    const id = byTitle.get(row.showTitle);
    if (id == null) continue;
    const rows = out.get(id);
    if (rows) rows.push(row);
    else out.set(id, [row]);
  }
  return out;
}

/** Runs every show that has Binge Mode on, or only the given one. Returns what was asked for, per series id. */
async function runLocked(onlySeriesId?: number): Promise<Record<number, string[]>> {
  const state = await loadState();
  const ids = Object.keys(state).map(Number).filter((id) => onlySeriesId === undefined || id === onlySeriesId);
  if (ids.length === 0) return {};

  const cfg = await readBingeConfig();
  const [series, excluded, history] = await Promise.all([
    getSonarrSeriesList(),
    getExcludedShows(),
    getEpisodeWatchHistory(HISTORY_DEPTH).catch((err) => {
      console.warn('[bingeMode] no media server answered, so watched episodes are not counted this run:', err instanceof Error ? err.message : err);
      return null;
    }),
  ]);
  const watchedBySeries = history ? watchedRowsBySeries(history, series) : null;
  const seriesById = new Map(series.map((s) => [s.id, s]));

  const queued: Record<number, string[]> = {};
  const errors: string[] = [];
  for (const id of ids) {
    const show = state[id];
    const inSonarr = seriesById.get(id);
    if (!inSonarr) {
      console.log(`[bingeMode] "${show.title}" is no longer in Sonarr, Binge Mode turned off for it`);
      delete state[id];
      continue;
    }
    show.title = inSonarr.title;
    // The same list that blocks deletes. Those folders hold hand-kept files and nothing should be added to them on its own.
    if (isExcludedTitle(excluded, show.title)) continue;
    try {
      const got = await topUpShow(id, show, cfg, watchedBySeries ? watchedBySeries.get(id) ?? [] : null);
      if (got.length > 0) {
        queued[id] = got;
        const after = show.cursor ? `after ${label({ seasonNumber: show.cursor.s, episodeNumber: show.cursor.e })}` : 'from the start';
        console.log(`[bingeMode] "${show.title}": getting ${got.join(', ')} (${after})`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[bingeMode] "${show.title}" failed:`, message);
      errors.push(`${show.title}: ${message}`);
    }
  }

  await writeJsonAtomic(STATE_FILE, state);
  // Thrown after the save so the shows that did work keep their progress, and the Jobs page still shows the failure.
  if (errors.length > 0) throw new Error(errors.join('; '));
  return queued;
}

/** The background job. */
export async function runBingeMode(): Promise<void> {
  await locked(() => runLocked());
}

/** Series ids with Binge Mode on. */
export async function getBingeShowIds(): Promise<number[]> {
  return Object.keys(await locked(loadState)).map(Number);
}

export async function anyBingeShows(): Promise<boolean> {
  return (await getBingeShowIds()).length > 0;
}

/**
 * Turns Binge Mode on or off for one show. Turning it on works out the first
 * episodes straight away and returns their labels, unless `runNow` is false
 * (a show added a second ago has no episode list yet, so the job picks it up).
 * Turning it off forgets the show, so the next time it is turned on it
 * starts from wherever the watching is then.
 */
export async function setBingeMode(seriesId: number, enabled: boolean, runNow = true): Promise<{ enabled: boolean; queued: string[] }> {
  return locked(async () => {
    const state = await loadState();
    if (!enabled) {
      if (state[seriesId]) {
        delete state[seriesId];
        await writeJsonAtomic(STATE_FILE, state);
      }
      return { enabled: false, queued: [] };
    }

    const series = (await getSonarrSeriesList()).find((s) => s.id === seriesId);
    if (!series) throw new Error('That show is not in Sonarr');
    if (isExcludedTitle(await getExcludedShows(), series.title)) {
      throw new Error(`"${series.title}" is on the Cleanup Excluded Shows list, so Binge Mode stays off for it`);
    }
    if (!state[seriesId]) {
      state[seriesId] = { title: series.title, enabledAt: new Date().toISOString(), started: false, cursor: null, onDisk: [], handled: [] };
      await writeJsonAtomic(STATE_FILE, state);
    }
    if (!runNow) return { enabled: true, queued: [] };
    const queued = await runLocked(seriesId);
    return { enabled: true, queued: queued[seriesId] ?? [] };
  });
}
