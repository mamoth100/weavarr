import { NextResponse } from 'next/server';
import { parsePositiveInt, parseNonNegativeInt } from '@/lib/params';
import { deleteSonarrEpisodeFiles, getSeriesDeleteAftermath } from '@/lib/sonarr';
import { refreshTvLibrary } from '@/lib/mediaServer';

// Never statically cache - this always reflects live external/local state, and Docker builds (no secrets at build time) can otherwise cause Next.js to wrongly freeze an early error response as a permanent static page.
export const dynamic = 'force-dynamic';

/** Several episodes of one show in a single request: the Watch page's "Delete all". */
export async function POST(request: Request) {
  const body = await request.json();
  const seriesId = parsePositiveInt(body.seriesId);
  const raw: unknown[] = Array.isArray(body.episodes) ? body.episodes : [];
  const episodes: { seasonNumber: number; episodeNumber: number }[] = [];
  for (const item of raw) {
    const e = (item ?? {}) as { seasonNumber?: unknown; episodeNumber?: unknown };
    const seasonNumber = parseNonNegativeInt(e.seasonNumber);
    const episodeNumber = parsePositiveInt(e.episodeNumber);
    if (seasonNumber === null || episodeNumber === null) {
      return NextResponse.json({ error: 'Every episode needs an integer seasonNumber and episodeNumber' }, { status: 400 });
    }
    episodes.push({ seasonNumber, episodeNumber });
  }
  if (seriesId === null || episodes.length === 0) {
    return NextResponse.json({ error: 'seriesId and a list of episodes are required' }, { status: 400 });
  }

  try {
    const deleted = await deleteSonarrEpisodeFiles(seriesId, episodes);
    if (deleted === 0) return NextResponse.json({ error: 'No files found for those episodes' }, { status: 404 });
    try {
      await refreshTvLibrary();
    } catch {
      // Deletion already succeeded - a failed library refresh just means it'll
      // notice on its own next scheduled scan instead of immediately.
    }
    // The aftermath drives the "that was the last episode" prompt - a
    // failure here must not fail the delete that already happened.
    const after = await getSeriesDeleteAftermath(seriesId).catch(() => null);
    return NextResponse.json({ deleted, after });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
