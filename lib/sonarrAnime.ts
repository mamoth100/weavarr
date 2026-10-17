import { fetchWithTimeout } from './fetchTimeout';

// Weavarr-managed Sonarr plumbing for the anime Subbed/Dubbed choice.
// Sub vs dub isn't a Sonarr switch - it's which RELEASE gets grabbed, and
// releases advertise it in their names ("Dual-Audio", "English Dubbed").
// Sonarr's lever for that is custom formats scored inside a quality profile,
// so the first time someone picks an audio here, Weavarr creates two custom
// formats that recognize dub and dual-audio names plus a profile cloned from
// the user's default:
// - Anime (Subbed): dub-tagged releases are blocked outright (massive
//   negative score under a zero floor), dual audio mildly preferred since it
//   still carries the original track and subs.
// - Anime (Dubbed): only dub or dual-audio releases clear the score floor,
//   so episodes WAIT for a dub instead of grabbing a sub-only release.
// Everything is idempotent and looked up by name, so a user can tune the
// created formats/profiles in Sonarr afterwards and Weavarr won't touch them
// again.

const DUB_FORMAT = 'Weavarr: Anime Dub';
const DUAL_FORMAT = 'Weavarr: Anime Dual Audio';
const SUB_PROFILE = 'Anime (Subbed)';
const DUB_PROFILE = 'Anime (Dubbed)';

const DUB_PATTERN = '\\bdub(bed|s)?\\b';
const DUAL_PATTERN = '(dual|multi)[ ._-]?audio';

function cfg(): { url: string; key: string } {
  const url = process.env.SONARR_URL;
  const key = process.env.SONARR_KEY;
  if (!url || !key) throw new Error('Sonarr is not configured');
  return { url: url.replace(/\/$/, ''), key };
}

async function sonarrApi(path: string, init?: { method?: string; body?: unknown }): Promise<Response> {
  const { url, key } = cfg();
  return fetchWithTimeout(`${url}/api/v3/${path}`, {
    method: init?.method ?? 'GET',
    headers: { 'X-Api-Key': key, 'Content-Type': 'application/json' },
    ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    cache: 'no-store',
  });
}

interface CustomFormat {
  id: number;
  name: string;
}

async function listCustomFormats(): Promise<CustomFormat[]> {
  const res = await sonarrApi('customformat');
  if (!res.ok) throw new Error(`Sonarr custom format list failed: ${res.status}`);
  return res.json();
}

async function ensureCustomFormat(name: string, pattern: string, existing: CustomFormat[]): Promise<number> {
  const found = existing.find((f) => f.name === name);
  if (found) return found.id;
  const res = await sonarrApi('customformat', {
    method: 'POST',
    body: {
      name,
      includeCustomFormatWhenRenaming: false,
      specifications: [
        {
          name: 'Release title',
          implementation: 'ReleaseTitleSpecification',
          negate: false,
          required: true,
          fields: [{ name: 'value', value: pattern }],
        },
      ],
    },
  });
  if (!res.ok) throw new Error(`Sonarr custom format create failed for "${name}": ${res.status}`);
  const created = await res.json();
  return created.id as number;
}

interface QualityProfile {
  id: number;
  name: string;
  minFormatScore?: number;
  cutoffFormatScore?: number;
  formatItems?: { format: number; name?: string; score: number }[];
  [key: string]: unknown;
}

/**
 * Returns the name of the Sonarr quality profile implementing the requested
 * audio choice, creating the custom formats and the profile on first use.
 */
export async function ensureAnimeProfileName(audio: 'sub' | 'dub'): Promise<string> {
  const wantName = audio === 'dub' ? DUB_PROFILE : SUB_PROFILE;

  const profilesRes = await sonarrApi('qualityprofile');
  if (!profilesRes.ok) throw new Error(`Sonarr quality profile list failed: ${profilesRes.status}`);
  const profiles: QualityProfile[] = await profilesRes.json();
  if (profiles.some((p) => p.name === wantName)) return wantName;

  const dubId = await ensureCustomFormat(DUB_FORMAT, DUB_PATTERN, await listCustomFormats());
  const dualId = await ensureCustomFormat(DUAL_FORMAT, DUAL_PATTERN, await listCustomFormats());
  // Re-list AFTER creating: a profile's formatItems must cover every custom
  // format Sonarr knows, including the two possibly just made.
  const allFormats = await listCustomFormats();

  const defaultName = (process.env.SONARR_DEFAULT_PROFILE ?? '').trim().toLowerCase();
  const base = profiles.find((p) => p.name.trim().toLowerCase() === defaultName) ?? profiles[0];
  if (!base) throw new Error('Sonarr has no quality profile to clone for the anime profile');

  const scoreFor = (formatId: number): number => {
    if (formatId === dubId) return audio === 'dub' ? 1000 : -10000;
    if (formatId === dualId) return audio === 'dub' ? 1000 : 10;
    return base.formatItems?.find((fi) => fi.format === formatId)?.score ?? 0;
  };

  const { id: _baseId, ...baseRest } = base;
  const createRes = await sonarrApi('qualityprofile', {
    method: 'POST',
    body: {
      ...baseRest,
      name: wantName,
      formatItems: allFormats.map((f) => ({ format: f.id, name: f.name, score: scoreFor(f.id) })),
      minFormatScore: audio === 'dub' ? 1000 : Math.min(base.minFormatScore ?? 0, 0),
      cutoffFormatScore: audio === 'dub' ? 1000 : base.cutoffFormatScore ?? 0,
    },
  });
  if (!createRes.ok) {
    const detail = await createRes.text().catch(() => '');
    throw new Error(`Sonarr refused to create the "${wantName}" profile: ${createRes.status} ${detail.slice(0, 200)}`);
  }
  return wantName;
}
