import { mkdir, readFile, writeFile, readdir, unlink } from 'fs/promises';
import path from 'path';
import { GENRE_CATALOG, DEFAULT_GENRE_IDS, tmdbGenreIdsFor, type GenreDef } from '@/lib/genreCatalog';
import { MENU_LINK_CATALOG, DEFAULT_LINK_IDS, type MenuLinkDef } from '@/lib/menuLinks';
import { ENV_FILE } from './configDir';
import { LANGUAGES, REGIONS } from './regionOptions';

const BACKUP_DIR = path.join(process.cwd(), 'data', 'env-backups');

export interface SettingField {
  key: string;
  label: string;
  group: string;
  secret: boolean; // if true, never echo the actual value back to the client
  type?: 'boolean' | 'profile' | 'showlist' | 'select'; // 'boolean' renders a toggle; 'profile' renders a quality-profile dropdown populated by testing the service; 'showlist' renders removable show chips with Sonarr-library suggestions; 'select' renders a dropdown of `options`
  /** For select fields only - the choices, first one being what an unset value means. */
  options?: { value: string; label: string }[];
  /** For boolean fields only - what an unset env var actually evaluates to at runtime (must match the corresponding lib/*.ts check exactly), so the Enable/Disable dropdown reflects real behavior instead of always defaulting to "Disable" when nothing's been explicitly saved yet. */
  defaultValue?: 'true' | 'false';
  /** For plain text and number fields - what an unset value evaluates to at runtime. The field shows it filled in, so nobody has to read a tooltip to learn the default. */
  defaultText?: string;
  /** Per-field explainer, rendered as a "?" tooltip on the field's row. Keeps labels short - the what goes in the label, the why/how here. */
  info?: string;
}

/** The five per-category toggles every notification channel carries. */
function categoryToggles(prefix: string, group: string): SettingField[] {
  const row = (suffix: string, label: string, info: string): SettingField => ({ key: `${prefix}_NOTIFY_${suffix}`, label, group, secret: false, type: 'boolean', defaultValue: 'true', info });
  return [
    row('IMPORTS', 'Ready to Watch', 'A title finished downloading and is in your media server.'),
    row('CLEANUP', 'Auto-Delete Summaries', 'What Auto-Delete removed on each run.'),
    row('ALERTS', 'Failures', 'A delete that failed, a quality profile that did not exist, episodes Sonarr did not pick up.'),
    row('CONNECTION', 'Connection Drops', 'A configured service stopped answering. Needs Connection Drop Alerts on under App Config.'),
    row('UPDATES', 'Update Available', 'Every update notification on this channel. That covers new Weavarr builds and new versions of your connected apps. Turn it off and this channel gets neither.'),
  ];
}

export const SETTINGS_SCHEMA: SettingField[] = [
  { key: 'APP_TITLE', label: 'Application Title', group: 'Application', secret: false, info: 'Renames the browser tab and labels the "Open …" link on notifications. Leave blank for Weavarr.' },
  { key: 'APP_URL', label: 'Application URL', group: 'Application', secret: false, info: 'The address notifications link back to. Set it to how you reach the app in a browser, like http://10.0.0.254:6767, or your domain if behind a proxy. Leave it blank and notifications simply carry no link.' },
  { key: 'ENABLE_CSRF_PROTECTION', label: 'CSRF Protection', group: 'Network', secret: false, type: 'boolean', defaultValue: 'true', info: 'A shady website you happen to visit can secretly make your browser send commands to this app, like deleting something or changing a setting. Without this protection the app would obey them. With it on, the app ignores any command that comes from another website. Using the app normally is never affected. Leave it on. The only reason to turn it off: a misconfigured reverse proxy can make the app mistake its own pages for a foreign website and block every save. Turning this off gets you working again while you fix the proxy (or just enable Trust Reverse Proxy Headers below). If you reach the app through a domain name, set Application URL to that address, otherwise the app refuses requests sent to it. Takes effect after a restart.' },
  { key: 'TRUST_PROXY', label: 'Trust Reverse Proxy Headers', group: 'Network', secret: false, type: 'boolean', defaultValue: 'false', info: 'Only matters if you put a reverse proxy (nginx, Caddy, Traefik) in front of this app. A proxy hides who is really connecting and passes that info along in headers, but anyone can fake those headers. The app ignores them unless you flip this on to say "I set up that proxy, believe what it says." No proxy? Leave it off. Takes effect after a restart.' },
  { key: 'API_REQUEST_TIMEOUT', label: 'Service Request Timeout (seconds)', group: 'Network', secret: false, info: 'How long to wait for Radarr, Sonarr, Plex, TMDB and the rest before giving up on a request. Without a limit, one hung service can freeze a page for over a minute while the connection times out on its own. Default 10. Raise it if a slow service legitimately needs longer. Takes effect after a restart.' },
  { key: 'TMDB_TOKEN', label: 'TMDB Read Access Token', group: 'TMDB', secret: true },
  { key: 'ENABLE_OMDB', label: 'Enable OMDb', group: 'OMDb', secret: false, type: 'boolean', defaultValue: 'true' },
  { key: 'OMDB_API_KEY', label: 'OMDb API Key', group: 'OMDb', secret: true },
  { key: 'ENABLE_TRAKT', label: 'Enable Trakt', group: 'Trakt', secret: false, type: 'boolean', defaultValue: 'true' },
  { key: 'TRAKT_CLIENT_ID', label: 'Trakt Client ID', group: 'Trakt', secret: true, info: 'From a Trakt API app (trakt.tv/oauth/applications). Only the Client ID is needed; redirect URI and CORS origins on the Trakt app can be anything.' },
  { key: 'ENABLE_RADARR', label: 'Enable Radarr', group: 'Radarr', secret: false, type: 'boolean', defaultValue: 'true' },
  { key: 'RADARR_URL', label: 'Radarr URL', group: 'Radarr', secret: false },
  { key: 'RADARR_KEY', label: 'Radarr API Key', group: 'Radarr', secret: true },
  { key: 'RADARR_DEFAULT_PROFILE', label: 'Default Quality Profile', group: 'Radarr', secret: false, type: 'profile' },
  { key: 'RADARR_HIGHEST_PROFILE', label: 'Highest Quality Profile', group: 'Radarr', secret: false, type: 'profile' },
  { key: 'ENABLE_SONARR', label: 'Enable Sonarr', group: 'Sonarr', secret: false, type: 'boolean', defaultValue: 'true' },
  { key: 'SONARR_URL', label: 'Sonarr URL', group: 'Sonarr', secret: false },
  { key: 'SONARR_KEY', label: 'Sonarr API Key', group: 'Sonarr', secret: true },
  { key: 'SONARR_DEFAULT_PROFILE', label: 'Default Quality Profile', group: 'Sonarr', secret: false, type: 'profile' },
  { key: 'SONARR_HIGHEST_PROFILE', label: 'Highest Quality Profile', group: 'Sonarr', secret: false, type: 'profile' },
  { key: 'ENABLE_SABNZBD', label: 'Enable SABnzbd', group: 'SABnzbd', secret: false, type: 'boolean', defaultValue: 'true' },
  { key: 'SABNZBD_URL', label: 'SABnzbd URL', group: 'SABnzbd', secret: false },
  { key: 'SABNZBD_API_KEY', label: 'SABnzbd API Key', group: 'SABnzbd', secret: true },
  { key: 'ENABLE_NZBGET', label: 'Enable NZBGet', group: 'NZBGet', secret: false, type: 'boolean', defaultValue: 'false' },
  { key: 'NZBGET_URL', label: 'NZBGet URL', group: 'NZBGet', secret: false },
  { key: 'NZBGET_USERNAME', label: 'NZBGet Username', group: 'NZBGet', secret: false },
  { key: 'NZBGET_PASSWORD', label: 'NZBGet Password', group: 'NZBGet', secret: true },
  { key: 'ENABLE_PLEX', label: 'Enable Plex', group: 'Plex', secret: false, type: 'boolean', defaultValue: 'true' },
  { key: 'PLEX_URL', label: 'Plex URL', group: 'Plex', secret: false },
  { key: 'PLEX_TOKEN', label: 'Plex Token', group: 'Plex', secret: true },
  { key: 'ENABLE_PLEX_WATCHLIST_SYNC', label: 'Auto-add Plex Watchlist Items', group: 'Plex', secret: false, type: 'boolean', defaultValue: 'false' },
  { key: 'ENABLE_JELLYFIN', label: 'Enable Jellyfin', group: 'Jellyfin', secret: false, type: 'boolean', defaultValue: 'false' },
  { key: 'JELLYFIN_URL', label: 'Jellyfin URL', group: 'Jellyfin', secret: false },
  { key: 'JELLYFIN_API_KEY', label: 'Jellyfin API Key', group: 'Jellyfin', secret: true },
  { key: 'JELLYFIN_USER_ID', label: 'Jellyfin Username', group: 'Jellyfin', secret: false },
  { key: 'ENABLE_WATCHED_SYNC', label: 'Sync Watched Between Media Players', group: 'Watched Sync', secret: false, type: 'boolean', defaultValue: 'false' },
  { key: 'ENABLE_PUSHOVER', label: 'Enable Pushover', group: 'Pushover', secret: false, type: 'boolean', defaultValue: 'true' },
  { key: 'PUSHOVER_USER_KEY', label: 'Pushover User Key', group: 'Pushover', secret: true },
  { key: 'PUSHOVER_API_TOKEN', label: 'Pushover API Token', group: 'Pushover', secret: true },
  { key: 'PUSHOVER_NOTIFY_IMPORTS', label: 'Ready to Watch', group: 'Pushover', secret: false, type: 'boolean', defaultValue: 'true', info: 'A title finished downloading and is in your media server.' },
  { key: 'PUSHOVER_NOTIFY_CLEANUP', label: 'Auto-Delete Summaries', group: 'Pushover', secret: false, type: 'boolean', defaultValue: 'true', info: 'What Auto-Delete removed on each run.' },
  { key: 'PUSHOVER_NOTIFY_ALERTS', label: 'Failures', group: 'Pushover', secret: false, type: 'boolean', defaultValue: 'true', info: 'A delete that failed, a quality profile that did not exist, episodes Sonarr did not pick up.' },
  { key: 'PUSHOVER_NOTIFY_CONNECTION', label: 'Connection Drops', group: 'Pushover', secret: false, type: 'boolean', defaultValue: 'true', info: 'A configured service stopped answering. Needs Connection Drop Alerts on under App Config.' },
  { key: 'PUSHOVER_NOTIFY_UPDATES', label: 'Update Available', group: 'Pushover', secret: false, type: 'boolean', defaultValue: 'true', info: 'Every update notification on this channel. That covers new Weavarr builds and new versions of your connected apps. Turn it off and this channel gets neither.' },
  { key: 'ENABLE_WEBHOOK_NOTIFY', label: 'Enable Webhook Notifications', group: 'Webhook', secret: false, type: 'boolean', defaultValue: 'false' },
  { key: 'WEBHOOK_NOTIFY_URL', label: 'Webhook URL', group: 'Webhook', secret: true },
  { key: 'WEBHOOK_NOTIFY_IMPORTS', label: 'Ready to Watch', group: 'Webhook', secret: false, type: 'boolean', defaultValue: 'true', info: 'A title finished downloading and is in your media server.' },
  { key: 'WEBHOOK_NOTIFY_CLEANUP', label: 'Auto-Delete Summaries', group: 'Webhook', secret: false, type: 'boolean', defaultValue: 'true', info: 'What Auto-Delete removed on each run.' },
  { key: 'WEBHOOK_NOTIFY_ALERTS', label: 'Failures', group: 'Webhook', secret: false, type: 'boolean', defaultValue: 'true', info: 'A delete that failed, a quality profile that did not exist, episodes Sonarr did not pick up.' },
  { key: 'WEBHOOK_NOTIFY_CONNECTION', label: 'Connection Drops', group: 'Webhook', secret: false, type: 'boolean', defaultValue: 'true', info: 'A configured service stopped answering. Needs Connection Drop Alerts on under App Config.' },
  { key: 'WEBHOOK_NOTIFY_UPDATES', label: 'Update Available', group: 'Webhook', secret: false, type: 'boolean', defaultValue: 'true', info: 'Every update notification on this channel. That covers new Weavarr builds and new versions of your connected apps. Turn it off and this channel gets neither.' },
  { key: 'ENABLE_WEBPUSH', label: 'Enable Webpush', group: 'Webpush', secret: false, type: 'boolean', defaultValue: 'false', info: 'Phone and desktop notifications straight from the app, no account needed. Catch: browsers only allow this when the app is opened over HTTPS, which needs a reverse proxy in front of Weavarr. Until that exists, this stays dormant. Takes effect after a restart.' },
  { key: 'WEBPUSH_NOTIFY_IMPORTS', label: 'Ready to Watch', group: 'Webpush', secret: false, type: 'boolean', defaultValue: 'true', info: 'A title finished downloading and is in your media server.' },
  { key: 'WEBPUSH_NOTIFY_CLEANUP', label: 'Auto-Delete Summaries', group: 'Webpush', secret: false, type: 'boolean', defaultValue: 'true', info: 'What Auto-Delete removed on each run.' },
  { key: 'WEBPUSH_NOTIFY_ALERTS', label: 'Failures', group: 'Webpush', secret: false, type: 'boolean', defaultValue: 'true', info: 'A delete that failed, a quality profile that did not exist, episodes Sonarr did not pick up.' },
  { key: 'WEBPUSH_NOTIFY_CONNECTION', label: 'Connection Drops', group: 'Webpush', secret: false, type: 'boolean', defaultValue: 'true', info: 'A configured service stopped answering. Needs Connection Drop Alerts on under App Config.' },
  { key: 'WEBPUSH_NOTIFY_UPDATES', label: 'Update Available', group: 'Webpush', secret: false, type: 'boolean', defaultValue: 'true', info: 'Every update notification on this channel. That covers new Weavarr builds and new versions of your connected apps. Turn it off and this channel gets neither.' },
  { key: 'ENABLE_DISCORD_NOTIFY', label: 'Enable Discord Notifications', group: 'Discord', secret: false, type: 'boolean', defaultValue: 'false' },
  { key: 'DISCORD_WEBHOOK_URL', label: 'Discord Webhook URL', group: 'Discord', secret: true },
  { key: 'DISCORD_NOTIFY_IMPORTS', label: 'Ready to Watch', group: 'Discord', secret: false, type: 'boolean', defaultValue: 'true', info: 'A title finished downloading and is in your media server.' },
  { key: 'DISCORD_NOTIFY_CLEANUP', label: 'Auto-Delete Summaries', group: 'Discord', secret: false, type: 'boolean', defaultValue: 'true', info: 'What Auto-Delete removed on each run.' },
  { key: 'DISCORD_NOTIFY_ALERTS', label: 'Failures', group: 'Discord', secret: false, type: 'boolean', defaultValue: 'true', info: 'A delete that failed, a quality profile that did not exist, episodes Sonarr did not pick up.' },
  { key: 'DISCORD_NOTIFY_CONNECTION', label: 'Connection Drops', group: 'Discord', secret: false, type: 'boolean', defaultValue: 'true', info: 'A configured service stopped answering. Needs Connection Drop Alerts on under App Config.' },
  { key: 'DISCORD_NOTIFY_UPDATES', label: 'Update Available', group: 'Discord', secret: false, type: 'boolean', defaultValue: 'true', info: 'Every update notification on this channel. That covers new Weavarr builds and new versions of your connected apps. Turn it off and this channel gets neither.' },
  { key: 'ENABLE_EMAIL_NOTIFY', label: 'Enable Email Notifications', group: 'Email', secret: false, type: 'boolean', defaultValue: 'false' },
  { key: 'SMTP_HOST', label: 'SMTP Server', group: 'Email', secret: false, info: 'Your mail provider\'s outgoing server, like smtp.gmail.com. Gmail and most others want an app password below, not your normal one.' },
  { key: 'SMTP_PORT', label: 'SMTP Port', group: 'Email', secret: false, info: 'Usually 587. Use 465 together with Implicit TLS. Leave blank and it picks the one that matches.' },
  { key: 'SMTP_SECURE', label: 'Implicit TLS (port 465)', group: 'Email', secret: false, type: 'boolean', defaultValue: 'false', info: 'Off is right for port 587, which still encrypts by upgrading the connection. Turn it on only for servers that expect TLS from the first byte, which is port 465.' },
  { key: 'SMTP_USER', label: 'SMTP Username', group: 'Email', secret: false, info: 'Leave blank for a server that takes mail without a login.' },
  { key: 'SMTP_PASSWORD', label: 'SMTP Password', group: 'Email', secret: true },
  { key: 'EMAIL_FROM', label: 'From Address', group: 'Email', secret: false },
  { key: 'EMAIL_TO', label: 'To Address', group: 'Email', secret: false, info: 'Where notifications go. Separate several addresses with commas.' },
  ...categoryToggles('EMAIL', 'Email'),
  { key: 'ENABLE_TELEGRAM_NOTIFY', label: 'Enable Telegram Notifications', group: 'Telegram', secret: false, type: 'boolean', defaultValue: 'false' },
  { key: 'TELEGRAM_BOT_TOKEN', label: 'Bot Token', group: 'Telegram', secret: true, info: 'Message @BotFather in Telegram, send /newbot, and it hands you this token.' },
  { key: 'TELEGRAM_CHAT_ID', label: 'Chat ID', group: 'Telegram', secret: false, info: 'Who the bot writes to. Send your new bot any message first, then message @userinfobot to get your id. A group id starts with a minus sign.' },
  ...categoryToggles('TELEGRAM', 'Telegram'),
  { key: 'ENABLE_NTFY_NOTIFY', label: 'Enable ntfy Notifications', group: 'ntfy', secret: false, type: 'boolean', defaultValue: 'false' },
  { key: 'NTFY_URL', label: 'ntfy Server', group: 'ntfy', secret: false, info: 'Leave blank for the public https://ntfy.sh. Set it to your own server\'s address if you host one.' },
  { key: 'NTFY_TOPIC', label: 'Topic', group: 'ntfy', secret: true, info: 'The topic your phone subscribes to in the ntfy app. On the public server anyone who knows the topic can read it, so pick something unguessable.' },
  { key: 'NTFY_TOKEN', label: 'Access Token', group: 'ntfy', secret: true, info: 'Only for a server or topic that requires a login. Leave blank otherwise.' },
  ...categoryToggles('NTFY', 'ntfy'),
  { key: 'ENABLE_GOTIFY_NOTIFY', label: 'Enable Gotify Notifications', group: 'Gotify', secret: false, type: 'boolean', defaultValue: 'false' },
  { key: 'GOTIFY_URL', label: 'Gotify URL', group: 'Gotify', secret: false },
  { key: 'GOTIFY_TOKEN', label: 'Application Token', group: 'Gotify', secret: true, info: 'In Gotify, open Apps, create an application, and copy its token.' },
  ...categoryToggles('GOTIFY', 'Gotify'),
  { key: 'ENABLE_SLACK_NOTIFY', label: 'Enable Slack Notifications', group: 'Slack', secret: false, type: 'boolean', defaultValue: 'false' },
  { key: 'SLACK_WEBHOOK_URL', label: 'Slack Webhook URL', group: 'Slack', secret: true, info: 'An Incoming Webhook URL from a Slack app (api.slack.com/apps, then Incoming Webhooks). It posts to the channel you picked there.' },
  ...categoryToggles('SLACK', 'Slack'),
  { key: 'ENABLE_PUSHBULLET_NOTIFY', label: 'Enable Pushbullet Notifications', group: 'Pushbullet', secret: false, type: 'boolean', defaultValue: 'false' },
  { key: 'PUSHBULLET_TOKEN', label: 'Access Token', group: 'Pushbullet', secret: true, info: 'From pushbullet.com, under Settings, then Account, then Create Access Token.' },
  ...categoryToggles('PUSHBULLET', 'Pushbullet'),
  { key: 'DISCOVER_REGION', label: 'Discover Region', group: 'Region', secret: false, type: 'select', options: REGIONS, info: 'The country browse is built around. Popular Movies is that country\'s list, and Upcoming movies go by when they arrive there. Applies immediately, no restart needed.' },
  { key: 'DISCOVER_LANGUAGE', label: 'Discover Language', group: 'Region', secret: false, type: 'select', options: LANGUAGES, info: 'Browse shows titles originally made in this language unless you switch the filter to All languages. Applies immediately, no restart needed.' },
  { key: 'STREAMING_REGION', label: 'Streaming Region', group: 'Region', secret: false, type: 'select', options: REGIONS, info: 'Which country\'s streaming services the Where to Watch row on a title page lists. Applies immediately, no restart needed.' },
  { key: 'ENABLE_IMPORT_NOTIFICATIONS', label: 'Import Notifications', group: 'App Behavior', secret: false, type: 'boolean', defaultValue: 'false', info: 'Watches the media server for requested titles actually landing in the library and sends a "ready to watch" ping through your notification channels (checked every 2 minutes).' },
  { key: 'IMPORT_NOTIFY_UNAIRED', label: 'Include Unaired Count in "Ready to Watch" Pings', group: 'App Behavior', secret: false, type: 'boolean', defaultValue: 'true', info: 'When an episode\'s "ready to watch" ping goes out, add how many episodes of that show haven\'t aired yet, like "2 unaired episodes remain". Counts every episode Sonarr has a future air date for, any season. Great if you binge shows so that you know if you need to wait for all of them to air. Applies immediately, no restart needed.' },
  { key: 'ENABLE_CONNECTION_ALERTS', label: 'Connection Drop Alerts', group: 'App Behavior', secret: false, type: 'boolean', defaultValue: 'false', info: 'Sends an alert when a connected service (Radarr, Sonarr, Plex…) stops responding to the 10-minute health check.' },
  { key: 'ENABLE_UPDATE_ALERTS', label: 'Update Available Alerts', group: 'App Behavior', secret: false, type: 'boolean', defaultValue: 'false', info: 'Sends one notification through your channels when a newer Weavarr build lands on GitHub, checked every 6 hours. Each new build alerts once, never repeatedly. Does nothing while the repo is private. Takes effect after a restart.' },
  { key: 'ENABLE_APP_UPDATE_ALERTS', label: 'Connected App Update Alerts', group: 'App Behavior', secret: false, type: 'boolean', defaultValue: 'true', info: 'Sends one notification through your channels when Radarr, Sonarr, your download client or your media server has a newer version out, checked every 6 hours. Each new version alerts once, never repeatedly. Settings > Status always shows the current versions. Applies immediately, no restart needed.' },
  { key: 'STALLED_SHOW_DAYS', label: 'Stalled Show Threshold (days)', group: 'App Behavior', secret: false, info: 'The Watch page has a "Finish the story?" section for shows you watched most of (60% or more of the episodes on disk) and then left alone. This sets how many days without a view before a show lands there. Default 90. Set it to 0 to turn the section off entirely.' },
  { key: 'ENABLE_EPISODE_WARN', label: 'Big Add Warning', group: 'App Behavior', secret: false, type: 'boolean', defaultValue: 'true', info: 'As you pick seasons and episodes to add, the app keeps a running count of how many episodes you have selected. Once that count reaches the number here, a warning pops up asking if you are sure, so one click can\'t accidentally queue a whole 200-episode series. Default 30, must be at least 1. Applies immediately, no restart needed.' },
  { key: 'EPISODE_WARN_COUNT', label: 'Big Add Warning Threshold (episodes)', group: 'App Behavior', secret: false },
  { key: 'CLEANUP_WATCHED_PERCENT', label: 'Cleanup Watched Threshold (%)', group: 'App Behavior', secret: false, info: 'An in-progress episode or movie counts as watched for the cleanup lifecycle once you\'ve seen at least this much of it. Default 90.' },
  { key: 'CLEANUP_EXCLUDED_SHOWS', label: 'Cleanup Excluded Shows', group: 'App Behavior', secret: false, type: 'showlist', info: 'Shows that cleanup must never suggest deleting. The comfort rewatches live here. Pick from your Sonarr library or type any title, and remove one with its ×.' },
  { key: 'ENABLE_AUTO_CLEANUP', label: 'Auto-Delete Watched Episodes', group: 'Auto-Delete', secret: false, type: 'boolean', defaultValue: 'false', info: 'Deletes an episode\'s file on its own after you have actually watched it. A finished watch counts, and so does playing past the Cleanup Watched Threshold in App Behavior. The number sets how many days to wait before deleting, so an accidental play or a change of heart doesn\'t lose the file instantly. Default 3, and 0 deletes on the next hourly check. Never touches Cleanup Excluded Shows, and anything you cleared from Recently Watched is left alone. Applies immediately, no restart needed.' },
  { key: 'AUTO_CLEANUP_DAYS', label: 'Auto-Delete Grace Period (days)', group: 'Auto-Delete', secret: false },
  { key: 'ENABLE_AUTO_CLEANUP_MARKED', label: 'Auto-Delete Manual Marks Too', group: 'Auto-Delete', secret: false, type: 'boolean', defaultValue: 'false', info: 'Normally auto-delete only touches episodes with real playback behind them. Turn this on and episodes marked watched by hand in Plex or Jellyfin (no playback recorded at all) also qualify, with the same grace period counted from the mark. Applies immediately, no restart needed.' },
  { key: 'AUTO_CLEANUP_NOTIFY', label: 'Notify on Auto-Deletes', group: 'Auto-Delete', secret: false, type: 'boolean', defaultValue: 'true', info: 'Sends a ping through your notification channels whenever auto-delete removes episodes, listing exactly what was deleted. Applies immediately, no restart needed.' },
  { key: 'BINGE_MODE_TRIGGER', label: 'Binge Mode Trigger', group: 'Binge Mode', secret: false, type: 'select', options: [{ value: 'watched', label: 'Watched' }, { value: 'deleted', label: 'Deleted' }, { value: 'both', label: 'Both' }], info: 'What makes Binge Mode get the next episodes of a show. Watched: when an episode is marked watched. Deleted: when an episode file is removed, by Auto-Delete or by hand. Both: whichever of the two happens. Applies immediately, no restart needed.' },
  { key: 'BINGE_MODE_AHEAD', label: 'Binge Mode Episodes Ahead', group: 'Binge Mode', secret: false, defaultText: '6', info: 'How many episodes Binge Mode keeps ready after the last one that was watched or deleted, from 1 to 50. It carries on into the next season by itself and skips specials and episodes that have not aired. Applies immediately, no restart needed.' },
  { key: 'MENU_GENRES', label: 'Genre tabs, in order (comma-separated ids)', group: 'Menu', secret: false },
  { key: 'MENU_LINKS', label: 'Other menu items, in order (comma-separated ids)', group: 'Menu', secret: false },
  { key: 'DISCOVER_SECTIONS', label: 'Discover sections, in order (comma-separated kind.type.genre specs)', group: 'Menu', secret: false },
  { key: 'LIBRARY_TABS', label: 'Library tabs, in order (comma-separated: movies,tv)', group: 'Menu', secret: false },
  { key: 'HIDDEN_GENRES', label: 'Hidden genres (comma-separated ids)', group: 'Menu', secret: false },
  { key: 'ENABLE_SCHEDULED_BACKUPS', label: 'Enable Scheduled Backups', group: 'Backup', secret: false, type: 'boolean' },
  { key: 'BACKUP_RETENTION_COUNT', label: 'Backups to Keep', group: 'Backup', secret: false },
];

export interface MenuConfig {
  genres: GenreDef[];
  links: MenuLinkDef[];
  /** Library page tab order - first is the default tab. */
  libraryTabs: ('movies' | 'tv')[];
  /** Catalog ids of genres hidden from every grid. */
  hiddenGenres: string[];
  /** The same, expanded to TMDB genre ids, which is what cards carry. */
  hiddenGenreIds: number[];
}

/** null (key never saved) means "not configured yet" -> use defaults. An explicit empty string means the user deliberately chose zero items. */
function parseOrderedIds(lines: string[], key: string, defaults: string[]): string[] {
  const raw = parseEnvValue(lines, key);
  if (raw === null) return defaults;
  return raw.trim() === '' ? [] : raw.split(',').map((s) => s.trim()).filter(Boolean);
}

/** Reads menu config straight off disk (not cached process.env), so changes apply without a restart. */
export async function getMenuConfig(): Promise<MenuConfig> {
  const lines = await readEnvLines();
  const genreIds = parseOrderedIds(lines, 'MENU_GENRES', DEFAULT_GENRE_IDS);
  const linkIds = parseOrderedIds(lines, 'MENU_LINKS', DEFAULT_LINK_IDS);
  const genres = genreIds
    .map((id) => GENRE_CATALOG.find((g) => g.id === id))
    .filter((g): g is GenreDef => Boolean(g));
  const links = linkIds
    .map((id) => MENU_LINK_CATALOG.find((l) => l.id === id))
    .filter((l): l is MenuLinkDef => Boolean(l));
  // Both tabs always exist; the setting only orders them. Unknown ids are
  // dropped, missing ones appended, so the value can never lose a tab.
  const tabIds = parseOrderedIds(lines, 'LIBRARY_TABS', ['movies', 'tv']).filter((t): t is 'movies' | 'tv' => t === 'movies' || t === 'tv');
  const libraryTabs = [...tabIds, ...(['movies', 'tv'] as const).filter((t) => !tabIds.includes(t))];
  const hiddenGenres = parseOrderedIds(lines, 'HIDDEN_GENRES', []).filter((id) => GENRE_CATALOG.some((g) => g.id === id));
  return { genres, links, libraryTabs, hiddenGenres, hiddenGenreIds: tmdbGenreIdsFor(hiddenGenres) };
}

async function readEnvLines(): Promise<string[]> {
  try {
    const raw = await readFile(ENV_FILE, 'utf8');
    return raw.split('\n');
  } catch {
    return [];
  }
}

/**
 * Reads a value the way the runtime readers do. The file is parsed at boot by
 * Next's dotenv loader (outside Docker) and by Compose's env_file (inside),
 * and both understand quotes: single quotes are literal, double quotes allow
 * backslash escapes. Values written by formatEnvValue come back through here,
 * and so do hand-edited unquoted ones.
 */
function decodeEnvValue(raw: string): string {
  const v = raw.trim();
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1);
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) return v.slice(1, -1).replace(/\\(["\\])/g, '$1');
  return v;
}

/**
 * Writes a value so every reader gets it back intact. Unquoted, dotenv and
 * Compose both truncate at "#", expand "$WORD", and (for Compose) trim, so a
 * password like "abc#123" silently became "abc" after the restart while the
 * connection test, which reads the raw line, had passed. Anything beyond a
 * plain token is single-quoted (literal in both readers); a value with an
 * apostrophe is double-quoted with backslash escapes instead.
 */
function formatEnvValue(value: string): string {
  if (/^[A-Za-z0-9_.:\/@+=,%-]*$/.test(value)) return value;
  if (!value.includes("'")) return `'${value}'`;
  if (value.includes('$')) {
    throw new Error('A value cannot contain both an apostrophe and a dollar sign; the settings file format cannot represent that safely.');
  }
  return `"${value.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
}

function parseEnvValue(lines: string[], key: string): string | null {
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('#') || !trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    if (trimmed.slice(0, eq) === key) return decodeEnvValue(trimmed.slice(eq + 1));
  }
  return null;
}

export interface SettingStatus {
  key: string;
  label: string;
  group: string;
  secret: boolean;
  isSet: boolean;
  value: string | null; // only populated for non-secret fields
  type?: 'boolean' | 'profile' | 'showlist' | 'select';
  options?: { value: string; label: string }[];
  defaultValue?: 'true' | 'false';
  defaultText?: string;
  info?: string;
}

/** Server-internal only - the real value, including secrets. Never return this from an API route directly. */
export async function getRawEnvValue(key: string): Promise<string | null> {
  const lines = await readEnvLines();
  return parseEnvValue(lines, key);
}

export async function getSettingsStatus(): Promise<SettingStatus[]> {
  const lines = await readEnvLines();
  return SETTINGS_SCHEMA.map((field) => {
    const raw = parseEnvValue(lines, field.key);
    return {
      key: field.key,
      label: field.label,
      group: field.group,
      secret: field.secret,
      isSet: raw !== null && raw !== '',
      value: field.secret ? null : raw,
      type: field.type,
      options: field.options,
      defaultValue: field.defaultValue,
      defaultText: field.defaultText,
      info: field.info,
    };
  });
}

/** How many backups to keep - the user's "Backups to Keep" setting (default 10), shared by the scheduled data backups and these pre-save env backups. */
export function backupRetentionCount(lines?: string[]): number {
  const raw = lines ? parseEnvValue(lines, 'BACKUP_RETENTION_COUNT') : process.env.BACKUP_RETENTION_COUNT ?? null;
  const n = Number(raw);
  return raw !== null && raw !== '' && Number.isInteger(n) && n > 0 ? n : 10;
}

/** Copies the current .env.local into data/env-backups/ before any write, pruning old backups beyond the configured "Backups to Keep". */
async function backupEnvFile(): Promise<void> {
  let current: string;
  try {
    current = await readFile(ENV_FILE, 'utf8');
  } catch {
    return; // nothing to back up yet
  }
  await mkdir(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  await writeFile(path.join(BACKUP_DIR, `.env.local.${stamp}.bak`), current, 'utf8');

  const keep = backupRetentionCount(current.split('\n'));
  const files = (await readdir(BACKUP_DIR)).filter((f) => f.endsWith('.bak')).sort();
  const toDelete = files.slice(0, Math.max(0, files.length - keep));
  await Promise.all(toDelete.map((f) => unlink(path.join(BACKUP_DIR, f))));
}

// Serializes every .env.local update. Three different panels POST saves to the
// same endpoint; without this, two near-simultaneous saves both read the file,
// then the later write rewrites it from a stale snapshot and silently discards
// the earlier save's keys while both report success.
let envWriteChain: Promise<void> = Promise.resolve();

export function updateSettings(updates: Record<string, string>): Promise<void> {
  const run = envWriteChain.then(() => applyUpdates(updates));
  // Keep the chain alive even when a write fails, so one error doesn't wedge
  // every subsequent save.
  envWriteChain = run.catch(() => {});
  return run;
}

async function applyUpdates(updates: Record<string, string>): Promise<void> {
  const validKeys = new Set(SETTINGS_SCHEMA.map((f) => f.key));
  const entries = Object.entries(updates).filter(([k]) => validKeys.has(k) && k.length > 0);
  if (entries.length === 0) return;
  for (const [k, v] of entries) {
    // A newline would start a new line, and with it a key outside the
    // whitelist; the route rejects these first, this is the backstop.
    if (typeof v !== 'string' || /[\r\n]/.test(v)) throw new Error(`Invalid value for ${k}`);
  }

  await backupEnvFile();

  const lines = await readEnvLines();
  const updatedKeys = new Set<string>();

  const newLines = lines.map((line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('#') || !trimmed) return line;
    const eq = trimmed.indexOf('=');
    if (eq === -1) return line;
    const k = trimmed.slice(0, eq);
    const match = entries.find(([uk]) => uk === k);
    if (match) {
      updatedKeys.add(k);
      return `${k}=${formatEnvValue(match[1])}`;
    }
    return line;
  });

  for (const [k, v] of entries) {
    if (!updatedKeys.has(k)) newLines.push(`${k}=${formatEnvValue(v)}`);
  }

  // Direct write, deliberately NOT write-then-rename. This file used to be a
  // single-file bind mount in Docker, where renaming over the mounted inode
  // fails; a tmp+rename version shipped briefly and broke every settings
  // save in production. It now lives in a mounted directory, but the direct
  // write is kept: torn-write risk on power loss is covered by the automatic
  // pre-write backups above, and the write queue covers concurrency.
  await mkdir(path.dirname(ENV_FILE), { recursive: true });
  await writeFile(ENV_FILE, newLines.join('\n'), 'utf8');
}
