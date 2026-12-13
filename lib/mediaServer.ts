/**
 * Merges Plex and Jellyfin into a single "media server" surface, so every
 * consumer in the app calls one set of functions regardless of which
 * backend(s) are enabled. ENABLE_PLEX defaults to on (unset !== 'false') to
 * preserve existing behavior; ENABLE_JELLYFIN defaults to off (must be
 * explicitly 'true') since it's a new opt-in backend. Both can be on at
 * once - results are merged rather than one replacing the other.
 */
import * as plex from './plex';
import * as jellyfin from './jellyfin';
import { stripDisambiguator, folderName } from './titleMatch';

export function plexEnabled(): boolean {
  return process.env.ENABLE_PLEX !== 'false' && Boolean(process.env.PLEX_URL && process.env.PLEX_TOKEN);
}

export function jellyfinEnabled(): boolean {
  return process.env.ENABLE_JELLYFIN === 'true' && Boolean(process.env.JELLYFIN_URL && process.env.JELLYFIN_API_KEY);
}

export interface WatchedMovie {
  title: string;
  lastViewedAt: string;
}

export interface WatchedEpisode {
  showTitle: string;
  seasonNumber: number;
  episodeNumber: number;
  viewedAt: string;
  /** yyyy-mm-dd from the media server, when known. */
  airDate: string | null;
  /** The show's key on its own server, when the history row carries one. */
  showKey?: string;
  /** The show's folder on disk, when the server gives one. Tells two same-named shows apart. */
  showFolder?: string;
}

export interface InProgressMovie {
  title: string;
  viewOffset: number;
  duration: number;
}

export interface InProgressEpisode {
  showTitle: string;
  seasonNumber: number;
  episodeNumber: number;
  viewOffset: number;
  duration: number;
}

/**
 * Every movie in every enabled library, once: tmdb ids plus titles. For
 * checking many titles at a time (Ready to watch walks the whole Radarr
 * library) this replaces one Plex search plus two Jellyfin searches PER
 * movie with two listing calls in total. A listing that fails contributes
 * nothing rather than failing the whole answer.
 */
export async function getLibraryMovieIndex(): Promise<{ tmdbIds: Set<number>; titles: string[] }> {
  const [p, j] = await Promise.allSettled([
    plexEnabled() ? plex.getAllPlexMoviesWithIds() : Promise.resolve([]),
    jellyfinEnabled() ? jellyfin.getAllJellyfinMoviesWithIds() : Promise.resolve([]),
  ]);
  const items = [...(p.status === 'fulfilled' ? p.value : []), ...(j.status === 'fulfilled' ? j.value : [])];
  return {
    tmdbIds: new Set(items.map((i) => i.tmdbId).filter((id): id is number => typeof id === 'number' && id > 0)),
    titles: items.map((i) => i.title),
  };
}

/** True if a title matching the given name exists in any enabled backend's library. */
export async function hasTitle(title: string): Promise<boolean> {
  const checks: Promise<boolean>[] = [];
  if (plexEnabled()) checks.push(plex.plexHasTitle(title).catch(() => false));
  if (jellyfinEnabled()) checks.push(jellyfin.jellyfinHasTitle(title).catch(() => false));
  if (checks.length === 0) return false;
  return (await Promise.all(checks)).some(Boolean);
}

/** True if this specific episode has been scanned into any enabled backend. airDate lets the backends match by date when they number seasons differently than TVDB. */
export async function hasEpisode(showTitle: string, seasonNumber: number, episodeNumber: number, airDate?: string | null): Promise<boolean> {
  const checks: Promise<boolean>[] = [];
  if (plexEnabled()) checks.push(plex.plexHasEpisode(showTitle, seasonNumber, episodeNumber, airDate).catch(() => false));
  if (jellyfinEnabled()) checks.push(jellyfin.jellyfinHasEpisode(showTitle, seasonNumber, episodeNumber, airDate).catch(() => false));
  if (checks.length === 0) return false;
  return (await Promise.all(checks)).some(Boolean);
}

/** Marks a movie watched on every enabled backend. Succeeds if at least one does; throws only if all attempts fail. */
export async function markMovieWatched(title: string): Promise<void> {
  const attempts: Promise<void>[] = [];
  if (plexEnabled()) attempts.push(plex.markPlexMovieWatched(title));
  if (jellyfinEnabled()) attempts.push(jellyfin.markJellyfinMovieWatched(title));
  if (attempts.length === 0) throw new Error('No media server is enabled');
  const results = await Promise.allSettled(attempts);
  if (results.every((r) => r.status === 'rejected')) {
    throw new Error((results[0] as PromiseRejectedResult).reason?.message ?? 'Mark watched failed');
  }
}

/** Marks specific episodes watched on every enabled backend. Succeeds if at least one does. */
export async function markEpisodesWatched(
  showTitle: string,
  episodes: { seasonNumber: number; episodeNumber: number }[]
): Promise<void> {
  const attempts: Promise<void>[] = [];
  if (plexEnabled()) attempts.push(plex.markPlexEpisodesWatched(showTitle, episodes));
  if (jellyfinEnabled()) attempts.push(jellyfin.markJellyfinEpisodesWatched(showTitle, episodes));
  if (attempts.length === 0) throw new Error('No media server is enabled');
  const results = await Promise.allSettled(attempts);
  if (results.every((r) => r.status === 'rejected')) {
    throw new Error((results[0] as PromiseRejectedResult).reason?.message ?? 'Mark watched failed');
  }
}

/** Refreshes the movie library on every enabled backend. */
export async function refreshMovieLibrary(): Promise<void> {
  const jobs: Promise<void>[] = [];
  if (plexEnabled()) jobs.push(plex.refreshPlexMovieLibrary());
  if (jellyfinEnabled()) jobs.push(jellyfin.refreshJellyfinLibrary());
  await Promise.all(jobs);
}

/** Refreshes the TV library on every enabled backend. */
export async function refreshTvLibrary(): Promise<void> {
  const jobs: Promise<void>[] = [];
  if (plexEnabled()) jobs.push(plex.refreshPlexTvLibrary());
  if (jellyfinEnabled()) jobs.push(jellyfin.refreshJellyfinLibrary());
  await Promise.all(jobs);
}

// A server that stays down would otherwise write the same line on every page load.
const DOWN_LOG_INTERVAL_MS = 10 * 60 * 1000;
const lastDownLog: Record<string, number> = {};

/**
 * Asks every enabled server and returns what the ones that answered said.
 * One dead server (a crashed Plex box) must not take Recently Watched, Ready
 * to Watch and cleanup down with it while the other still answers. Throws
 * only when every enabled server failed, so a real outage is still an error
 * and not an empty list.
 *
 * Partial answers are safe for cleanup: everything read this way is a watched
 * signal, so a missing server can only remove reasons to delete, never add one.
 */
async function fromEachServer<T>(what: string, plexCall: () => Promise<T>, jellyfinCall: () => Promise<T>): Promise<T[]> {
  const calls: { server: string; result: Promise<T> }[] = [];
  if (plexEnabled()) calls.push({ server: 'Plex', result: plexCall() });
  if (jellyfinEnabled()) calls.push({ server: 'Jellyfin', result: jellyfinCall() });

  const settled = await Promise.allSettled(calls.map((c) => c.result));
  const answers: T[] = [];
  let firstError: unknown;
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled') {
      answers.push(r.value);
      return;
    }
    firstError ??= r.reason;
    const server = calls[i].server;
    if (Date.now() - (lastDownLog[server] ?? 0) > DOWN_LOG_INTERVAL_MS) {
      lastDownLog[server] = Date.now();
      console.warn(`[mediaServer] ${server} did not answer for ${what}, carrying on without it:`, r.reason instanceof Error ? r.reason.message : r.reason);
    }
  });
  if (calls.length > 0 && answers.length === 0) throw firstError;
  return answers;
}

export async function getWatchedMovies(): Promise<WatchedMovie[]> {
  return (await fromEachServer('watched movies', plex.getPlexWatchedMovies, jellyfin.getJellyfinWatchedMovies)).flat();
}

export async function getInProgressMovies(): Promise<InProgressMovie[]> {
  return (await fromEachServer('in-progress movies', plex.getPlexInProgressMovies, jellyfin.getJellyfinInProgressMovies)).flat();
}

export async function getEpisodeWatchHistory(limit = 30): Promise<WatchedEpisode[]> {
  const all = (
    await fromEachServer<WatchedEpisode[]>(
      'episode watch history',
      () => plex.getPlexEpisodeWatchHistory(limit),
      () => jellyfin.getJellyfinEpisodeWatchHistory(limit)
    )
  ).flat();
  // The same episode usually appears from both servers, and the watched
  // sync gives the copy on the second server a fresh timestamp when it
  // relays a mark. Keep one row per episode with the EARLIEST date, which is
  // when it was actually watched; the newer one is just the relay. Titles
  // can differ by a disambiguator between servers ("Kitchen Nightmares"
  // vs "Kitchen Nightmares (US)"), so the key strips that.
  //
  // Two different shows can share one name on a server ("99 to Beat" for
  // the US and the UK show). Those are told apart by folder, and only then:
  // a name that sits in a single folder keeps the plain key, so a row from a
  // server that gives no folder still merges with its twin.
  const titleOf = (w: WatchedEpisode) => stripDisambiguator(w.showTitle).toLowerCase().trim();
  const foldersByTitle = new Map<string, Set<string>>();
  for (const w of all) {
    const folder = folderName(w.showFolder);
    if (!folder) continue;
    const set = foldersByTitle.get(titleOf(w)) ?? new Set<string>();
    set.add(folder);
    foldersByTitle.set(titleOf(w), set);
  }
  const earliest = new Map<string, WatchedEpisode>();
  for (const w of all) {
    const shared = (foldersByTitle.get(titleOf(w))?.size ?? 0) > 1;
    const key = `${titleOf(w)}${shared ? `|${folderName(w.showFolder) ?? ''}` : ''}:${w.seasonNumber}:${w.episodeNumber}`;
    const existing = earliest.get(key);
    if (!existing || new Date(w.viewedAt).getTime() < new Date(existing.viewedAt).getTime()) earliest.set(key, w);
  }
  return Array.from(earliest.values())
    .sort((a, b) => new Date(b.viewedAt).getTime() - new Date(a.viewedAt).getTime())
    .slice(0, limit);
}

export async function getPlayedSessionKeys(limit = 200): Promise<Set<string>> {
  const sets = await fromEachServer(
    'play sessions',
    () => plex.getPlexPlayedSessionKeys(limit),
    () => jellyfin.getJellyfinPlayedSessionKeys(limit)
  );
  return new Set(sets.flatMap((s) => Array.from(s)));
}

export async function getInProgressEpisodes(): Promise<InProgressEpisode[]> {
  return (await fromEachServer('in-progress episodes', plex.getPlexInProgressEpisodes, jellyfin.getJellyfinInProgressEpisodes)).flat();
}
