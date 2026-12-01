import { fetchWithTimeout } from './fetchTimeout';
import { jellyfinHeaders } from './jellyfinAuth';
import { plexEnabled, jellyfinEnabled } from './mediaServer';
import { sabnzbdEnabled } from './sabnzbd';
import { nzbgetEnabled } from './nzbget';

/**
 * Which connected apps have a newer release out. Weavarr only reports this;
 * it cannot update someone else's install.
 *
 * Where each "latest" comes from (all checked against live installs, 2026-12-01):
 * - Radarr and Sonarr answer for themselves. /api/v3/update lists the releases
 *   of the branch the app runs, each flagged installed / latest.
 * - SABnzbd reports its own new_release in fullstatus. That is empty both when
 *   it is up to date and when its release check is switched off, so an empty
 *   answer falls back to GitHub.
 * - NZBGet's own checkupdates call fails in Docker ("Could not read update
 *   info"), and Jellyfin's HasUpdateAvailable is always false, so both are
 *   compared against their latest GitHub release.
 * - Plex publishes its current public version at plex.tv/api/downloads/5.json.
 */

export interface ComponentVersion {
  name: string;
  /** Running version, or null when the app did not answer. */
  installed: string | null;
  /** Newest release, or null when it could not be looked up. */
  latest: string | null;
  /** null = cannot tell. */
  updateAvailable: boolean | null;
  /** Why the app did not answer. */
  error?: string;
}

/** Leading dotted numbers of a version: "v4.0.19.2979-ls320" gives [4, 0, 19, 2979]. */
export function versionParts(version: string): number[] | null {
  const m = version.trim().replace(/^v/i, '').match(/^\d+(\.\d+)*/);
  return m ? m[0].split('.').map(Number) : null;
}

/** true when latest is a higher version than installed; null when either cannot be read as a version. */
export function isNewer(latest: string, installed: string): boolean | null {
  const a = versionParts(latest);
  const b = versionParts(installed);
  if (!a || !b) return null;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff > 0;
  }
  return false;
}

/** "v26.3" reads as "26.3", and Plex's "1.43.5.11079-b3b13e506" as "1.43.5.11079". */
function tidy(version: string): string {
  return version.trim().replace(/^v/i, '').split('-')[0];
}

// Outside lookups are remembered in memory: GitHub allows 60 anonymous calls
// an hour per IP, and a release does not need to be noticed faster than this.
// A failed lookup is retried sooner so one bad moment does not hide the
// answer for half a day.
const LATEST_TTL_MS = 12 * 60 * 60 * 1000;
const FAILED_TTL_MS = 15 * 60 * 1000;
const latestCache = new Map<string, { value: string | null; at: number }>();

async function cachedLatest(key: string, load: () => Promise<string | null>): Promise<string | null> {
  const hit = latestCache.get(key);
  if (hit && Date.now() - hit.at < (hit.value ? LATEST_TTL_MS : FAILED_TTL_MS)) return hit.value;
  const value = await load().catch(() => null);
  latestCache.set(key, { value, at: Date.now() });
  return value;
}

function githubLatest(repo: string): Promise<string | null> {
  return cachedLatest(`github:${repo}`, async () => {
    const res = await fetchWithTimeout(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json' },
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const tag = (await res.json()).tag_name;
    return typeof tag === 'string' && tag ? tag : null;
  });
}

function plexLatest(): Promise<string | null> {
  return cachedLatest('plex', async () => {
    const res = await fetchWithTimeout('https://plex.tv/api/downloads/5.json', { cache: 'no-store' });
    if (!res.ok) return null;
    const version = (await res.json())?.computer?.Linux?.version;
    return typeof version === 'string' && version ? version : null;
  });
}

function compared(name: string, installed: string, latest: string | null): ComponentVersion {
  return {
    name,
    installed: tidy(installed),
    latest: latest ? tidy(latest) : null,
    updateAvailable: latest ? isNewer(latest, installed) : null,
  };
}

async function arrVersion(name: string, url: string, key: string): Promise<ComponentVersion> {
  const base = url.replace(/\/$/, '');
  const init: RequestInit = { headers: { 'X-Api-Key': key }, cache: 'no-store' };
  const statusRes = await fetchWithTimeout(`${base}/api/v3/system/status`, init);
  if (!statusRes.ok) throw new Error(`HTTP ${statusRes.status}`);
  const installed = (await statusRes.json()).version;
  if (typeof installed !== 'string' || !installed) throw new Error('Unexpected response');

  // The version is known by now, so a failed update list only means "cannot tell".
  let latest: string | null = null;
  try {
    const res = await fetchWithTimeout(`${base}/api/v3/update`, init);
    if (res.ok) {
      const list: { version?: string; latest?: boolean }[] = await res.json();
      const newest = list.find((u) => u.latest === true) ?? list[0];
      if (newest?.version) latest = newest.version;
    }
  } catch {}
  return compared(name, installed, latest);
}

async function sabnzbdVersion(url: string, key: string): Promise<ComponentVersion> {
  // skip_dashboard keeps SABnzbd from running its network tests for this call.
  const res = await fetchWithTimeout(
    `${url.replace(/\/$/, '')}/api?mode=fullstatus&skip_dashboard=1&apikey=${encodeURIComponent(key)}&output=json`,
    { cache: 'no-store' }
  );
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const status = (await res.json())?.status;
  const installed = status?.version;
  if (typeof installed !== 'string' || !installed) throw new Error('Unexpected response');
  const own = typeof status.new_release === 'string' && status.new_release.trim() ? status.new_release.trim() : null;
  return compared('SABnzbd', installed, own ?? (await githubLatest('sabnzbd/sabnzbd')));
}

async function nzbgetVersion(url: string, username: string, password: string): Promise<ComponentVersion> {
  const auth = Buffer.from(`${username}:${password}`).toString('base64');
  const res = await fetchWithTimeout(`${url.replace(/\/$/, '')}/jsonrpc`, {
    method: 'POST',
    headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'version' }),
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const installed = (await res.json()).result;
  if (typeof installed !== 'string' || !installed) throw new Error('Unexpected response');
  return compared('NZBGet', installed, await githubLatest('nzbgetcom/nzbget'));
}

async function plexVersion(url: string, token: string): Promise<ComponentVersion> {
  const res = await fetchWithTimeout(`${url.replace(/\/$/, '')}/identity?X-Plex-Token=${encodeURIComponent(token)}`, {
    headers: { Accept: 'application/json' },
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const installed = (await res.json()).MediaContainer?.version;
  if (typeof installed !== 'string' || !installed) throw new Error('Unexpected response');
  return compared('Plex', installed, await plexLatest());
}

async function jellyfinVersion(url: string, apiKey: string): Promise<ComponentVersion> {
  const res = await fetchWithTimeout(`${url.replace(/\/$/, '')}/System/Info`, {
    headers: jellyfinHeaders(apiKey),
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const installed = (await res.json()).Version;
  if (typeof installed !== 'string' || !installed) throw new Error('Unexpected response');
  return compared('Jellyfin', installed, await githubLatest('jellyfin/jellyfin'));
}

/** One row per enabled app, in the order Settings lists them. An app that does not answer still gets its row. */
export async function getComponentVersions(): Promise<ComponentVersion[]> {
  const env = process.env;
  const checks: [string, () => Promise<ComponentVersion>][] = [];
  if (env.ENABLE_RADARR !== 'false' && env.RADARR_URL && env.RADARR_KEY) {
    checks.push(['Radarr', () => arrVersion('Radarr', env.RADARR_URL as string, env.RADARR_KEY as string)]);
  }
  if (env.ENABLE_SONARR !== 'false' && env.SONARR_URL && env.SONARR_KEY) {
    checks.push(['Sonarr', () => arrVersion('Sonarr', env.SONARR_URL as string, env.SONARR_KEY as string)]);
  }
  if (sabnzbdEnabled()) {
    checks.push(['SABnzbd', () => sabnzbdVersion(env.SABNZBD_URL as string, env.SABNZBD_API_KEY as string)]);
  }
  if (nzbgetEnabled()) {
    checks.push(['NZBGet', () => nzbgetVersion(env.NZBGET_URL as string, env.NZBGET_USERNAME as string, env.NZBGET_PASSWORD as string)]);
  }
  if (plexEnabled()) {
    checks.push(['Plex', () => plexVersion(env.PLEX_URL as string, env.PLEX_TOKEN as string)]);
  }
  if (jellyfinEnabled()) {
    checks.push(['Jellyfin', () => jellyfinVersion(env.JELLYFIN_URL as string, env.JELLYFIN_API_KEY as string)]);
  }

  return Promise.all(
    checks.map(([name, run]) =>
      run().catch((err): ComponentVersion => ({
        name,
        installed: null,
        latest: null,
        updateAvailable: null,
        error: err instanceof Error ? err.message : String(err),
      }))
    )
  );
}
