/**
 * @fileoverview Reads single switches from the settings of ConclaveHub.
 */
import { readFile } from 'node:fs/promises';
import { dataPath } from '../config/instance.js';
import { readJsonConfig, SETTINGS_PATH } from '../web/route-helpers.js';
import { DEFAULT_KEEP_WARM_MAX_HOURS, type KeepWarmSettings } from '../prompt-cache-keepwarm.js';
import { type GitFetchSettings, gitFetchSettingsFrom } from '../git-fetch.js';

/**
 * The synced `workspaceHooksEnabled` app setting, read straight from settings.json
 * for callers that live outside the web layer (cron, scheduled runs, the plan
 * orchestrator). Default ON: an absent key means a user who has never seen the
 * setting, and OFF for them would mean no tab alerts, no Approvals Inbox and no
 * respawn idle signals in every workspace ConclaveHub did not scaffold itself.
 */
export async function readWorkspaceHooksEnabled(): Promise<boolean> {
  try {
    const parsed = JSON.parse(await readFile(dataPath('settings.json'), 'utf-8')) as Record<string, unknown>;
    return parsed.workspaceHooksEnabled !== false;
  } catch {
    return true;
  }
}

/**
 * Whether plan-usage telemetry collection is CURRENTLY wanted — read FRESH
 * from the persisted `showPlanUsageLimits` setting on every call, never
 * cached and never per-session. Reusing that setting rather than inventing a
 * second persisted flag: it's the SAME boolean the App Settings chip checkbox
 * already writes (see `planUsageChipEnabled()` in settings-ui.js).
 *
 * This is what lets the on/off decision survive a ConclaveHub restart (there is
 * no per-session state to lose — see the now-removed `Session._statusLineTelemetry`,
 * which WAS such a per-session field and went stale on every restart) and
 * apply uniformly across every claude session-creation path — interactive
 * create, cron, the Ralph Loop API, quick-start — with none of them needing
 * to thread a request-time flag through: they all already construct a
 * session via TmuxManager.createSession/respawnPane, which reads this at
 * spawn time.
 *
 * An ABSENT key means ON, mirroring readWorkspaceHooksEnabled() above: the
 * client shows the chip and its checkbox as already on for a desktop that has
 * never touched the setting (planUsageChipEnabled() in settings-ui.js), and
 * the exporter only ever posts to THIS ConclaveHub over loopback, so the honest
 * default for an install that never said otherwise is the one the user can
 * see. Resolving the default here, in the reader, is what lets
 * `GET /api/settings` stay a plain read: a reconcile write there ran on every
 * page load and could replace an unreadable settings.json with a one-key
 * file. Only an explicit `false` (a save that flipped the chip off on some
 * device) turns collection off.
 */
export async function readPlanUsageTelemetryEnabled(): Promise<boolean> {
  const settings = await readJsonConfig<Record<string, unknown>>(SETTINGS_PATH, 'settings.json', {});
  return settings.showPlanUsageLimits !== false;
}

/**
 * Whether every Claude session is launched with `--name` set to its tab name
 * (the `pinCliSessionName` setting). Read FRESH from settings.json at every
 * claude create and respawn, like {@link readPlanUsageTelemetryEnabled}, so a
 * toggle applies from the next spawn with no server restart. An ABSENT key
 * means OFF: only a name the user chose is pinned, and Claude titles the
 * placeholder- and auto-named conversations itself (see `Session.cliPinnedName`).
 */
export async function readPinCliSessionNameEnabled(): Promise<boolean> {
  const settings = await readJsonConfig<Record<string, unknown>>(SETTINGS_PATH, 'settings.json', {});
  return settings.pinCliSessionName === true;
}

/**
 * The prompt-cache keep-warm's app-wide default (`promptCacheKeepWarm`, absent = OFF) and its
 * cap (`promptCacheKeepWarmMaxHours`, hours after the last real prompt). Read FRESH like
 * {@link readPinCliSessionNameEnabled} at every claude create and respawn, which decides the
 * launch's `idleCompaction` opt-out.
 */
export async function readKeepWarmSettings(): Promise<KeepWarmSettings> {
  return keepWarmSettingsFrom(await readJsonConfig<Record<string, unknown>>(SETTINGS_PATH, 'settings.json', {}));
}

/**
 * The same two keys for the keep-warm service, which keeps what it reads until the next
 * settings change. A missing file is the defaults, but any other read or parse failure rejects
 * rather than falling back: settings.json is replaced atomically, so such a failure is a real
 * read error or a file that does not parse (a hand edit), never a write in progress, and a
 * fallback kept from it would hold keep-warm off until the next keep-warm settings change.
 */
export async function readKeepWarmSettingsOrThrow(): Promise<KeepWarmSettings> {
  let text: string;
  try {
    text = await readFile(SETTINGS_PATH, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return keepWarmSettingsFrom({});
    throw err;
  }
  return keepWarmSettingsFrom(parseSettingsText(text));
}

/**
 * The Git fetch interval's app-wide default (`gitFetchEnabled`, absent = OFF) and its cap
 * (`gitFetchIntervalSeconds`, seconds between runs). Read FRESH on every tick by the scheduler, so a live
 * toggle takes effect on the next tick and turning it off actually stops the fetching. A missing file is
 * the defaults (OFF), but any other read or parse failure rejects and the scheduler skips that tick rather
 * than deciding from defaults. settings.json is replaced atomically (a temp file renamed into place, see
 * settings-writer.ts), so such a failure is a real read error or a file that does not parse (a hand edit),
 * never a write in progress, and the scheduler logs it once rather than every tick.
 */
export async function readGitFetchSettings(): Promise<GitFetchSettings> {
  let text: string;
  try {
    text = await readFile(SETTINGS_PATH, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return gitFetchSettingsFrom({});
    throw err;
  }
  return gitFetchSettingsFrom(parseSettingsText(text));
}

/**
 * settings.json's text for the two readers above, which reject a file that does not parse. The parser's
 * own message is never repeated, as in settings-writer.ts: V8 quotes the text around the fault, settings.json
 * can hold an API key (`voiceSettings.apiKey`), and both callers log the error they get.
 */
function parseSettingsText(text: string): Record<string, unknown> {
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`${SETTINGS_PATH} is not valid JSON`);
  }
}

function keepWarmSettingsFrom(settings: Record<string, unknown>): KeepWarmSettings {
  const hours = settings?.promptCacheKeepWarmMaxHours;
  return {
    keepWarmDefault: settings?.promptCacheKeepWarm === true,
    maxHours: typeof hours === 'number' && Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_KEEP_WARM_MAX_HOURS,
  };
}
