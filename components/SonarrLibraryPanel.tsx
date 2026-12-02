'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import SonarrEpisodeManager from '@/components/SonarrEpisodeManager';
import { Poster, formatBytes } from '@/components/RecentlyWatchedSection';
import ConfirmButton from '@/components/ConfirmButton';
import { buttonClass } from '@/components/buttonClass';
import { useInfiniteReveal } from '@/hooks/useInfiniteReveal';
import { useDownloadProgress } from '@/hooks/useDownloadProgress';
import { invalidateLibraryStatus } from '@/hooks/useLibraryStatus';

const PAGE_SIZE = 50;

interface SonarrSeries {
  id: number;
  title: string;
  protected?: boolean;
  year: number;
  imdbId: string | null;
  tmdbId: number | null;
  episodeFileCount: number;
  episodeCount: number;
  sizeOnDisk: number;
  status: string;
  posterPath: string | null;
}

const STATUS_STYLES: Record<string, { label: string; className: string }> = {
  continuing: { label: 'Continuing', className: 'bg-green-500/15 text-green-400 ring-green-500/25' },
  upcoming: { label: 'Upcoming', className: 'bg-sky-500/15 text-sky-400 ring-sky-500/25' },
  ended: { label: 'Ended', className: 'bg-zinc-500/15 text-zinc-400 ring-zinc-500/25' },
  deleted: { label: 'Deleted', className: 'bg-red-500/15 text-red-400 ring-red-500/25' },
};

function StatusBadge({ status }: { status: string }) {
  const style = STATUS_STYLES[status] ?? {
    label: status ? status.charAt(0).toUpperCase() + status.slice(1) : 'Unknown',
    className: 'bg-zinc-500/15 text-zinc-400 ring-zinc-500/25',
  };
  return (
    <span className={`shrink-0 px-2 py-0.5 rounded-full text-[11px] font-medium ring-1 ${style.className}`}>
      {style.label}
    </span>
  );
}

// How long a deleted row keeps showing "Deleted" before it leaves the list.
// Long enough to read, short enough that the list does not look stale.
const DELETED_ROW_MS = 2000;

function DeleteButton({ seriesId, onDeleted }: { seriesId: number; onDeleted: () => void }) {
  const [done, setDone] = useState(false);

  if (done) {
    return <span className="text-xs font-medium text-green-400">Deleted</span>;
  }

  return (
    <ConfirmButton
      label="Delete"
      confirmLabel="Really delete?"
      busyLabel="Deleting…"
      onSuccess={() => {
        invalidateLibraryStatus();
        setDone(true);
        setTimeout(onDeleted, DELETED_ROW_MS);
      }}
      action={async () => {
        const res = await fetch('/api/sonarr/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ seriesId }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error ?? 'Delete failed');
      }}
    />
  );
}

/**
 * The per-show Binge Mode switch. Lit while it is on. Turning it on answers
 * with the episodes it went to get, shown next to the switch until the page
 * is left, so the click visibly did something.
 */
function BingeToggle({ seriesId, on, ahead, onChange }: { seriesId: number; on: boolean; ahead: number | null; onChange: (on: boolean) => void }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  async function toggle() {
    setBusy(true);
    setFailed(null);
    setNote(null);
    try {
      const res = await fetch('/api/binge-mode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ seriesId, enabled: !on }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? 'Binge Mode failed');
      onChange(Boolean(data.enabled));
      if (data.enabled) {
        const queued: string[] = Array.isArray(data.queued) ? data.queued : [];
        setNote(queued.length === 0 ? 'Next episodes are already here' : `Getting ${queued.length === 1 ? queued[0] : `${queued[0]} to ${queued[queued.length - 1]}`}`);
      }
    } catch (err) {
      setFailed(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const keeps = ahead ? `the next ${ahead} episodes` : 'the next few episodes';
  return (
    <>
      {note && <span className="text-xs text-amber-400">{note}</span>}
      <button
        onClick={toggle}
        disabled={busy}
        aria-pressed={on}
        title={failed ?? (on ? `Binge Mode is on. Weavarr keeps ${keeps} of this show ready. Click to turn it off.` : `Binge Mode keeps ${keeps} of this show ready as you go. Click to turn it on.`)}
        className={
          failed
            ? buttonClass({ error: true })
            : on
              ? 'px-2.5 py-1 rounded-md text-xs font-medium whitespace-nowrap transition-colors disabled:opacity-60 bg-amber-500 text-black hover:bg-amber-400'
              : buttonClass({ tone: 'primary' })
        }
      >
        {busy ? 'Working…' : failed ? 'Failed - retry' : on ? 'Binge Mode on' : 'Binge Mode'}
      </button>
    </>
  );
}

export default function SonarrLibraryPanel() {
  const [series, setSeries] = useState<SonarrSeries[] | null>(null);
  // Live queue state per show, so a show mid-download reads as downloading
  // instead of the same "No files" as one Sonarr never found anything for.
  const progressMap = useDownloadProgress();
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<number | null>(null);
  // Which shows have Binge Mode on, and how many episodes it keeps ahead.
  // Loaded on its own so a failure here never blocks the library itself.
  const [bingeShows, setBingeShows] = useState<Set<number>>(new Set());
  const [bingeAhead, setBingeAhead] = useState<number | null>(null);

  useEffect(() => {
    fetch('/api/binge-mode', { cache: 'no-store' })
      .then((res) => res.json())
      .then((data) => {
        if (Array.isArray(data.shows)) setBingeShows(new Set(data.shows as number[]));
        if (typeof data.ahead === 'number') setBingeAhead(data.ahead);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    fetch('/api/sonarr/series', { cache: 'no-store' })
      .then((res) => res.json())
      .then((data) => {
        if (data.error) setError(data.error);
        else setSeries(data.series);
      })
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, []);

  // Memoized: this ran in the render body before, re-sorting the entire
  // library with localeCompare on every keystroke and unrelated re-render.
  const filtered = useMemo(
    () =>
      (series ?? [])
        .filter((s) => s.title.toLowerCase().includes(query.toLowerCase()))
        .sort((a, b) => a.title.localeCompare(b.title)),
    [series, query]
  );

  // Must sit above the early returns - hooks can't be conditional.
  const { visible, sentinelRef } = useInfiniteReveal(filtered.length, query, PAGE_SIZE);

  if (error) {
    return <p className="text-red-400 text-sm">Failed to load Sonarr library: {error}</p>;
  }

  if (!series) {
    return (
      <div className="space-y-2">
        {[1, 2, 3, 4, 5].map((i) => (
          <div key={i} className="h-14 bg-zinc-900 rounded-lg animate-pulse" />
        ))}
      </div>
    );
  }


  const paged = filtered.slice(0, visible);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between text-sm text-zinc-500">
        <span>
          {filtered.length === series.length
            ? `${series.length} shows in Sonarr`
            : `${filtered.length} of ${series.length} shows`}
        </span>
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Filter by title…"
          className="bg-zinc-800 text-white text-sm rounded-lg px-3 py-1.5 border border-zinc-700 focus:outline-none focus:border-amber-500 placeholder:text-zinc-500"
        />
      </div>
      <div className="space-y-2">
        {paged.map((show) => (
          <div key={show.id} className="bg-zinc-900 rounded-lg ring-1 ring-white/5 overflow-hidden">
            <div className="flex flex-wrap items-center justify-between p-3 gap-x-3 gap-y-2">
              <button
                onClick={() => setExpanded((prev) => (prev === show.id ? null : show.id))}
                className="flex items-center gap-3 text-left min-w-0 flex-1 basis-56"
              >
                <span className={`text-zinc-500 text-xs transition-transform ${expanded === show.id ? 'rotate-90' : ''}`}>▶</span>
                <Poster id={show.id} hasPoster={Boolean(show.posterPath)} title={show.title} service="sonarr" />
                <div className="min-w-0">
                  <p className="text-sm font-medium truncate">{show.title} {show.year ? `(${show.year})` : ''}</p>
                  <p className="text-xs text-zinc-500">
                    {(() => {
                      const progress = show.tmdbId ? progressMap?.shows[show.tmdbId] : undefined;
                      const onDisk = show.episodeFileCount > 0
                        ? `${show.episodeFileCount} of ${show.episodeCount} episodes · ${formatBytes(show.sizeOnDisk)}`
                        : `0 of ${show.episodeCount} episodes`;
                      if (!progress) return show.episodeFileCount > 0 ? onDisk : 'No files yet';
                      const live =
                        progress.state === 'importing' ? 'Importing…' :
                        progress.state === 'queued' ? 'Queued to download' :
                        `Downloading ${progress.percent}%`;
                      return (
                        <>
                          {onDisk} · <span className="text-sky-400">{live}</span>
                        </>
                      );
                    })()}
                  </p>
                </div>
              </button>
              <div className="flex items-center gap-3 shrink-0 ml-auto">
                {/* Tapping the title expands episodes (load-bearing) - detail-page navigation gets its own link instead. */}
                {show.tmdbId && (
                  <Link
                    href={`/tv/${show.tmdbId}`}
                    className={buttonClass()}
                  >
                    Details
                  </Link>
                )}
                <StatusBadge status={show.status} />
                {!show.protected && (
                  <BingeToggle
                    seriesId={show.id}
                    on={bingeShows.has(show.id)}
                    ahead={bingeAhead}
                    onChange={(on) =>
                      setBingeShows((prev) => {
                        const next = new Set(prev);
                        if (on) next.add(show.id);
                        else next.delete(show.id);
                        return next;
                      })
                    }
                  />
                )}
                {show.protected ? (
                  <span
                    title="On the Cleanup Excluded Shows list - deletes through Weavarr are blocked to protect these files."
                    className="shrink-0 px-2 py-0.5 rounded-full text-[11px] font-medium ring-1 bg-amber-500/15 text-amber-400 ring-amber-500/25"
                  >
                    Protected
                  </span>
                ) : (
                  <DeleteButton seriesId={show.id} onDeleted={() => setSeries((prev) => (prev ?? []).filter((s) => s.id !== show.id))} />
                )}
              </div>
            </div>
            {expanded === show.id && (
              <div className="px-3 pb-3">
                <SonarrEpisodeManager seriesId={show.id} />
              </div>
            )}
          </div>
        ))}
      </div>
      <div ref={sentinelRef} />
    </div>
  );
}
