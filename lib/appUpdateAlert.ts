import path from 'path';
import { readJsonState, writeJsonAtomic } from './jsonState';
import { getComponentVersions } from './componentVersions';
import { notifyAllChannels } from './notificationChannels';
import { getRawEnvValue } from './settings';

const STATE_FILE = path.join(process.cwd(), 'data', 'app-update-alert-state.json');

/** The switch is read off disk on every run, so turning it off in Settings applies without a restart. On unless set to false. */
export async function appUpdateAlertsEnabled(): Promise<boolean> {
  return (await getRawEnvValue('ENABLE_APP_UPDATE_ALERTS').catch(() => null)) !== 'false';
}

/**
 * Pushes one notification when a connected app (Radarr, Sonarr, the download
 * client, the media server) first shows a newer version than the one running.
 * Remembered per app and per version: the same release never alerts twice
 * across runs or restarts, and the next release alerts again. Several apps
 * found behind in the same run go out as one message.
 *
 * An app that did not answer, or whose latest version could not be looked up,
 * is skipped. Connection Drop Alerts already cover an app that is down.
 */
export async function checkAppUpdatesAndAlert(): Promise<void> {
  if (!(await appUpdateAlertsEnabled())) return;

  const components = await getComponentVersions();
  const notified = await readJsonState<Record<string, string>>(STATE_FILE, {});
  const fresh = components.filter((c) => c.updateAvailable === true && c.installed && c.latest && notified[c.name] !== c.latest);
  if (fresh.length === 0) return;

  await notifyAllChannels(
    fresh.length === 1 ? `${fresh[0].name} update available` : 'App updates available',
    fresh.map((c) => `${c.name} ${c.latest} is out. You are running ${c.installed}.`).join('\n'),
    'update',
    '/settings?tab=status'
  );
  for (const c of fresh) notified[c.name] = c.latest as string;
  await writeJsonAtomic(STATE_FILE, notified);
  console.log(`[appUpdateAlert] notified about ${fresh.map((c) => `${c.name} ${c.latest}`).join(', ')}`);
}
