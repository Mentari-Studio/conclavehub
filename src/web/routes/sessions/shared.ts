/**
 * @fileoverview Helpers that more than one group of session routes uses.
 */
import { dataPath, getDataDir } from '../../../config/instance.js';
import { type TabLayout } from '../../../tab-layout.js';
import { readCustomModelHosts } from '../../../custom-model-hosts.js';
import { isFreeCloudChoice } from '../../../agents/free-mode.js';
import { type AgentSkillDir, type CliEntry } from '../../../config/cli-registry/types.js';
import { type PathProbeOptions, probePathKind } from '../../../utils/index.js';
import { isAbsolute } from 'node:path';
import { canUsernameRunPrivilegedCommands } from '../../../user-store.js';
import { enabledClis } from '../../../config/cli-registry/registry.js';
import {
  type AntigravityConfig,
  type CodexConfig,
  type CopilotConfig,
  type DeepSeekConfig,
  type GeminiConfig,
  getErrorMessage,
  type GrokConfig,
  type OmpConfig,
  type PiConfig,
  type RemoteHost,
  type SessionMode,
} from '../../../types.js';
import { clampEnvOverridesForOwner } from '../../../session-env-clamp.js';
import { LRUMap } from '../../../utils/lru-map.js';
import { agentSkillDirFor, applyAgentSkill, refreshUserAgentSkill } from '../../../hooks-config.js';
import { findLatestOmpSessionId } from '../../../utils/omp-session-resolver.js';
import { type WakeableRemote } from '../../../remote-wake.js';
import {
  type AuthPort,
  type ConfigPort,
  type EventPort,
  type InfraPort,
  type KeepWarmPort,
  type SessionPort,
  type TabLayoutPort,
} from '../../ports/index.js';

/** What the session routes need from the server. */
export type SessionRouteContext = SessionPort &
  EventPort &
  ConfigPort &
  InfraPort &
  AuthPort &
  TabLayoutPort &
  KeepWarmPort;

// Path to linked-cases registry (same file used by case-routes resolveCasePath)
export const LINKED_CASES_FILE = dataPath('linked-cases.json');

export const CONCLAVEHUB_CONFIG_DIR = getDataDir();

/** `<repo>/.claude/worktrees/<name>`: the layout Claude Code's own worktree feature creates. */
export const CLAUDE_WORKTREE_PATH = /^(.*)\/\.claude\/worktrees\/([^/]+)\/?$/;

/** Did the committed layout put this session in a named group (not Ungrouped)? */
export function landedInGroup(layout: TabLayout | undefined, sessionId: string): boolean {
  return !!layout?.groups.some((group) => group.refs.some((ref) => ref.kind === 'session' && ref.id === sessionId));
}

/**
 * Guard a session-supplied configDir home BEFORE `applyCustomModelInjection` runs.
 *
 * The apply resolves the CLI's real home from this session's env override and then runs
 * synchronous `existsSync`/`mkdirSync` on it (deepseek `DSH_HOME`, any future
 * `linkFromRealHome` recipe, and claude's `CLAUDE_CONFIG_DIR` for `projects`). A path on an
 * unreachable network mount makes a synchronous stat wait forever, and this runs INSIDE a
 * request handler, so it would freeze the whole web server (CLAUDE.md, the #516 rule on
 * user-chosen paths). A relative home is left to the apply, which already refuses to join
 * non-absolute values.
 *
 * Probe the session's own home with `probePathKind(..., { pastCap: true })` first: on
 * `'unknown'` (a dead mount that never answered) hand the apply a lookup that hides that
 * one env var, so linking falls through to the server's own environment and the unresponsive
 * path is never touched. Any other entry's lookup passes through untouched. Boot recovery
 * passes `probeOptions` of `{}`: it walks every saved session, so it keeps the bulk cap.
 */
/** Whether the session runs on a free cloud tier. Reads the endpoint store only for a custom-model session. */
export async function isFreeCloudSession(session: {
  launchChoice?: { cli: string; endpoint?: string; model?: string };
}) {
  const choice = session.launchChoice;
  if (!choice) return false;
  const endpoints = choice.endpoint ? await readCustomModelHosts(CONCLAVEHUB_CONFIG_DIR).catch(() => []) : [];
  return isFreeCloudChoice(choice, endpoints);
}

export async function guardSessionConfigDirHome(
  entry: Pick<CliEntry, 'capabilities'>,
  baseLookup: (envVar: string) => string | undefined,
  probeOptions: PathProbeOptions = { pastCap: true }
): Promise<(envVar: string) => string | undefined> {
  const recipe = entry.capabilities.customModelInjection;
  const dirEnvVar =
    recipe?.kind === 'env'
      ? recipe.configDirVar
      : recipe?.kind === 'configDir' && recipe.linkFromRealHome?.length
        ? recipe.dirEnvVar
        : undefined;
  if (!dirEnvVar) return baseLookup;
  const supplied = baseLookup(dirEnvVar)?.trim();
  if (!supplied || !isAbsolute(supplied)) return baseLookup;
  if ((await probePathKind(supplied, probeOptions)) === 'unknown') {
    console.warn(
      `[custom-model] ${dirEnvVar} (${supplied}) did not answer; linking from the server's own home instead`
    );
    return (envVar: string) => (envVar === dirEnvVar ? undefined : baseLookup(envVar));
  }
  return baseLookup;
}

export const pasteRateBuckets = new Map<string, { tokens: number; lastRefill: number }>();

export const videoRateBuckets = new Map<string, { tokens: number; lastRefill: number }>();

// Test hook: reset between runs.
export function _resetPasteRateBuckets(): void {
  pasteRateBuckets.clear();
  videoRateBuckets.clear();
}

/**
 * Security (multi-user §6.3): the Claude-only permission-mode downgrade does not
 * cover the other CLIs' bypass switches. Codex `--dangerously-bypass-approvals-and-sandbox`,
 * Gemini `--approval-mode yolo`, and Antigravity `--dangerously-skip-permissions` disable
 * the safety classifier the non-granted-user downgrade is meant to keep on, so clamp them
 * for a non-granted owner. buildGeminiCommand defaults an ABSENT approvalMode to yolo, so
 * the gemini config must be MATERIALIZED (auto_edit) even when the request sent none.
 * Antigravity is like Codex: an ABSENT config already defaults safe (no bypass flag), so
 * only a sent config needs the flag forced off. No-op in single-user mode / for a granted
 * owner (canUsernameRunPrivilegedCommands returns true when !isMultiUserMode()).
 *
 * Pi has no permission prompts at all, so there is no bypass switch to clamp; its
 * privilege-shaped knob is `approveProjectTrust`, which makes pi LOAD AND EXECUTE
 * repo-local `.pi/extensions` TypeScript and npm-install missing project packages.
 * Pi joins the gemini-style MATERIALIZE branch, not the codex/antigravity
 * only-if-sent one: pi's absent-config default is an interactive trust prompt the
 * session user could simply answer "yes" to in the terminal, so merely omitting
 * `--approve` is not a clamp. Forcing `approveProjectTrust: false` makes
 * buildPiCommand emit `--no-approve`, and the prompt never appears.
 *
 * Grok is like Codex/Antigravity: the bypass switch is `alwaysApprove`
 * (`--always-approve`), and an ABSENT config already spawns in grok's own
 * ask-mode default, so only a sent config needs the flag forced off.
 *
 * DeepSeek joins the same only-if-sent branch, but its switch is not a flag: the
 * harness has no command-line permission option, and its sandbox/approval rows
 * read `DSH_PERMISSION_MODE`. Omitting that export leaves the harness on its own
 * `workspace-write` preset, which still asks, so an absent config is already
 * safe; a sent one is forced down to `workspace-write` rather than to
 * `read-only`, because the clamp exists to remove PRIVILEGE, not to break a
 * session's ability to edit its own workspace.
 */
async function clampExternalCliBypassForOwner(
  owner: string | undefined,
  configs: Record<string, unknown>
): Promise<Record<string, unknown>> {
  if (await canUsernameRunPrivilegedCommands(owner)) return configs;

  const out = { ...configs };
  for (const entry of enabledClis()) {
    const field = entry.launch.legacyConfigField;
    if (!field) continue;
    // `privilegedParams[].param` names the REGISTRY param, so it has to be translated to the
    // legacy wire field on the way out — the same `legacyConfigAliases` hop `configSetenvValues`
    // already makes. Writing `param` straight through would put it in a DIFFERENT namespace
    // from every other `param` in the schema, and a name that is right in one and wrong in the
    // other is a SILENT no-op: no load error, no failing test, the clamp simply stops clamping.
    // Codex is where the two names differ (`bypassApprovals` vs `dangerouslyBypassApprovals`),
    // and `schema.ts` refuses an entry naming a param it never declared.
    const aliases = entry.launch.legacyConfigAliases ?? {};
    const existing = out[field] as Record<string, unknown> | undefined;
    let next = existing;
    for (const { param, clampTo, materializeWhenAbsent } of entry.capabilities.privilegedParams) {
      // MATERIALIZE vs ONLY-IF-SENT is the whole design of this clamp, and the two are not
      // interchangeable — see CliCapabilities.privilegedParams. Materialize where the CLI's
      // own absent-config default is ITSELF unsafe (gemini defaults to yolo; pi's default is
      // an interactive trust prompt the session user could just answer "yes" to), so a
      // caller who sends no config at all still gets clamped.
      if (next === undefined && !materializeWhenAbsent) continue;
      next = { ...(next ?? {}), [aliases[param] ?? param]: clampTo };
    }
    if (next !== existing) out[field] = next;
  }
  return out;
}

/**
 * Test hook, and the positional shape the clamp has always been called with in tests.
 *
 * The clamp itself is now generic over the registry, which is what makes a CUSTOM CLI's
 * privileged flag clampable with no code here — previously the five config objects were
 * named individually, so `privilegedParams` on anything outside that list was declared but
 * unreachable.
 */
export async function _clampExternalCliBypassForOwner(
  owner: string | undefined,
  codexConfig?: CodexConfig,
  geminiConfig?: GeminiConfig,
  antigravityConfig?: AntigravityConfig,
  piConfig?: PiConfig,
  grokConfig?: GrokConfig,
  deepSeekConfig?: DeepSeekConfig,
  copilotConfig?: CopilotConfig
): Promise<{
  codexConfig: CodexConfig | undefined;
  geminiConfig: GeminiConfig | undefined;
  antigravityConfig: AntigravityConfig | undefined;
  piConfig: PiConfig | undefined;
  grokConfig: GrokConfig | undefined;
  deepSeekConfig: DeepSeekConfig | undefined;
  copilotConfig: CopilotConfig | undefined;
}> {
  const out = await clampExternalCliBypassForOwner(owner, {
    codexConfig,
    geminiConfig,
    antigravityConfig,
    piConfig,
    grokConfig,
    deepSeekConfig,
    copilotConfig,
  });
  return out as {
    codexConfig: CodexConfig | undefined;
    geminiConfig: GeminiConfig | undefined;
    antigravityConfig: AntigravityConfig | undefined;
    piConfig: PiConfig | undefined;
    grokConfig: GrokConfig | undefined;
    deepSeekConfig: DeepSeekConfig | undefined;
    copilotConfig: CopilotConfig | undefined;
  };
}

/** Test hook: the env-var half of the same multi-user safety gate. */
export const _clampEnvOverridesForOwner = clampEnvOverridesForOwner;

/** Bounded, because a 24h server churns through panes. */
export const paneDeathCache = new LRUMap<string, { dead: boolean; at: number }>({ maxSize: 256 });

/** One watcher per pane, refcounted by the waits currently parked on it. */
export const paneDeathWatchers = new Map<string, { timer: NodeJS.Timeout; refs: number }>();

/** Test seam: pane-liveness state is module-level, so a suite must be able to reset it. */
export function _resetPaneLivenessState(): void {
  for (const entry of paneDeathWatchers.values()) clearInterval(entry.timer);
  paneDeathWatchers.clear();
  paneDeathCache.clear();
}

/** Test seam: how many panes are currently being watched for a dead worker. */
export function _paneDeathWatcherCount(): number {
  return paneDeathWatchers.size;
}

/**
 * Inject the agent skill into a case on create, surfacing only the REFUSALS.
 *
 * `applyAgentSkill` declines two shapes rather than writing through them ('foreign':
 * an unmarked skills/conclavehub the user authored; 'symlink': the skill dir or its
 * parent is a link). Both were silent: `agentSkillEnabled` is on (the default since
 * 1.50.0), nothing appears in the case, and there is nowhere to look for why. The ordinary outcomes
 * ('installed'/'refreshed'/'unchanged') stay unlogged since they would print on every
 * single session create.
 *
 * Injection is best-effort and stays that way: neither a refusal nor a thrown error
 * may fail the create.
 */
export async function injectAgentSkill(casePath: string, dir: AgentSkillDir): Promise<void> {
  const skillDir = agentSkillDirFor(casePath, dir);
  try {
    // Claude Code loads a same-named USER-LEVEL skill (`~/.claude/skills/conclavehub`,
    // written once by `conclavehub skill install`) over the case copy injected below, so a
    // stale user copy silently replaces every fresh injection (observed 2026-08-14: an
    // old copy cost every spawned worker its lineage arc and the fast path). Keep it
    // current on the same trigger. Refresh-only + marker-guarded; quiet on refusal,
    // since a foreign user copy is the user's own authored skill, not a config error.
    await refreshUserAgentSkill();
    const result = await applyAgentSkill(casePath, true, dir);
    if (result === 'foreign') {
      console.warn(
        `[agent-skill] not injected: ${skillDir} exists but is not ConclaveHub-managed (no marker), refusing to touch it. Remove that copy if you want the packaged skill there.`
      );
    } else if (result === 'symlink') {
      console.warn(
        `[agent-skill] not injected: ${skillDir}, its parent or its reference folder is a symlink, refusing to write through it. Replace it with a real directory to let ConclaveHub install the skill.`
      );
    }
  } catch (err: unknown) {
    console.warn(`[agent-skill] injection failed for ${skillDir}: ${getErrorMessage(err)}`);
  }
}

// Workspace hooks: the install-vs-refresh decision core moved to
// `applyWorkspaceHooks` in hooks-config.ts (imported above) so the non-route
// claude create paths — cron fires, legacy scheduled runs, the plan-orchestrator
// one-shots, the boot recovery sweep — share the SAME decision instead of
// bypassing the `workspaceHooksEnabled` setting. Route handlers here resolve the
// setting through the ConfigPort (tests stub it) and pass it as the second arg.

/**
 * A "Resume"/"continue" request for a NEW omp-mode session (the frontend's
 * resumeHistorySession(), or anyone hitting the API directly) carries
 * `continueSession: true` but no id — omp has none to give it, since ConclaveHub
 * has never tracked its own conversation UUID. Left as `--continue`, that
 * picks whichever session file in the directory is newest, which silently
 * drifts to the WRONG conversation the moment a second omp session (this
 * one, a sibling worker, a stray manual run) has touched the same directory
 * more recently. Resolve the real id up front instead, same as the
 * dead-pane-respawn path in session.ts does, so even the FIRST relaunch of a
 * resumed conversation is pinned rather than guessed.
 */
export function resolveOmpConfigForCreate(
  mode: SessionMode,
  workingDir: string,
  ompConfig: OmpConfig | undefined
): OmpConfig | undefined {
  if (mode !== 'omp') return undefined;
  if (!ompConfig || ompConfig.resumeSessionId || !ompConfig.continueSession) {
    return ompConfig;
  }
  const resolvedId = findLatestOmpSessionId(workingDir);
  if (!resolvedId) {
    console.warn(
      `[Session] OMP: no session file found under ${workingDir} to pin --resume; falling back to ambiguous --continue`
    );
  }
  return resolvedId ? { ...ompConfig, resumeSessionId: resolvedId } : ompConfig;
}

/**
 * `RemoteHost` → the wake registry's host shape. They differ in one field name only
 * (`id` in host config vs `hostId` on a session's `remote`), but the rename is load-
 * bearing: the registry keys its per-host wake state on `hostId`. The proxy fields
 * travel too: they are what tells the registry its probe cannot reach this host.
 */
export function wakeableHost(host: RemoteHost): WakeableRemote {
  return {
    hostId: host.id,
    label: host.label,
    host: host.host,
    port: host.port,
    wakeMac: host.wakeMac,
    wakeCommand: host.wakeCommand,
    jumpHost: host.jumpHost,
    socksProxy: host.socksProxy,
    extraSshOptions: host.extraSshOptions,
  };
}
