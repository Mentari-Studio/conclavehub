/**
 * @fileoverview tmux session manager for persistent Claude sessions.
 *
 * This module provides the TmuxManager class which creates and manages
 * tmux sessions that wrap Claude CLI processes. tmux provides:
 *
 * - **Persistence**: Sessions survive server restarts and disconnects
 * - **Ghost recovery**: Orphaned sessions are discovered and reattached on startup
 * - **Resource tracking**: Memory, CPU, and child process stats per session
 * - **Reliable input**: a submitted prompt goes in as one bracketed paste, then a separate Enter
 * - **Teammate support**: Immutable pane IDs enable targeting individual teammates
 *
 * tmux sessions are named `conclavehub-{sessionId}` and stored in ~/.conclavehub/mux-sessions.json.
 *
 * Key features:
 * - `paste-buffer -p` + a separate `send-keys Enter` submits a prompt (see sendInput)
 * - `list-sessions -F` provides structured queries
 * - `display-message -p '#{pane_pid}'` for reliable PID discovery
 * - Single server architecture
 *
 * @module tmux-manager
 */
import { promisify } from 'node:util';
import { exec, execFile, execFileSync, execSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { dataPath } from './config/instance.js';
import { MuxBase } from './mux-base.js';
import {
  type CreateSessionOptions,
  type MuxAttachOptions,
  type MuxCapabilities,
  type MuxChildProcess,
  type MuxSession,
  type MuxSessionWithStats,
  type PaneCaptureOptions,
  type RespawnPaneOptions,
  type TerminalMultiplexer,
} from './mux-interface.js';
import {
  advanceBackoff,
  decideReconnect,
  freshReconnectState,
  type RemoteReconnectState,
  resetReconnectState,
} from './remote-reconnect.js';
import { EXEC_TIMEOUT_MS } from './config/exec-timeout.js';
import {
  DEFAULT_NICE_CONFIG,
  getErrorMessage,
  type OpenCodeConfig,
  type PaneExit,
  type PaneInfo,
  ProcessStats,
  type SessionMode,
  type StatusLineExporter,
} from './types.js';
import { buildLaunchPlan, buildSessionEnvPlan, renderPlanAsBash } from './launch-plan.js';
import { missingCliMessage, resolveCliBinDir } from './utils/cli-resolver.js';
import { getCli } from './config/cli-registry/registry.js';
import { assertSafetyNetReady } from './security/audit.js';
import {
  ensureSafeBinDir,
  findEffectiveUserStatusLineCommand,
  readKeepWarmSettings,
  readPlanUsageTelemetryEnabled,
  resolveStatusLineCliCommand,
} from './hooks-config.js';
import { loadSecurityPolicy } from './security/policy.js';
import { buildScrubEnvUnsetCommand } from './security/env-scrubber.js';
import { configSetenvValues, legacyConfigForMode } from './session-cli-registry-bridge.js';
import { keepWarmOn } from './prompt-cache-keepwarm.js';
import { DEFAULT_TERMINAL_BUFFER_MAX_BYTES, DEFAULT_TMUX_HISTORY_LIMIT } from './config/terminal-history.js';
import { restrictTmuxPrefixTable } from './tmux-prefix-table.js';
import { collectDescendants, descendantsInPaneGroup, isSignalablePid } from './proc-tree.js';
import { spawnPtyWithHelperRepair, waitForProcessesExit } from './utils/index.js';
import { buildForeignDockerViewKillCommand, foreignViewSessionName } from './foreign-tmux.js';
import { buildDockerBaseArgs } from './docker-hosts.js';
import { remoteTmuxSessionAlive } from './remote-hosts.js';
import {
  bashCArg,
  isValidMuxName,
  isValidPath,
  isValidTerminalDimension,
  resolveConfiguredTmuxSocket,
  shellescape,
  tmuxCommand,
} from './tmux/names.js';
import {
  derivePaneCurrentPaths,
  derivePaneExits,
  endedAdoptedAttaches,
  hasObservablePaneSession,
  PANE_LIST_FORMAT,
  PANE_LIST_SEP,
  type PaneExitObservation,
  type PaneKillRead,
  type PaneRow,
  parsePaneKillRead,
  parsePaneRows,
  resolveActivePaneTarget,
  resolveTmuxPaneTarget,
  SAFE_PANE_TARGET_PATTERN,
  type TrackedPaneExit,
} from './tmux/panes.js';
import { setCliConfigContent, setCliSensitiveEnvVars, SETENV_PROFILES, setTmuxEnvVar } from './tmux/session-env.js';
import { decideIdleCompactionOptOut } from './tmux/spawn-command.js';
import {
  buildAdoptSessionCommand,
  buildRemoteKillCommand,
  buildRemoteSessionCommand,
  remoteTmuxSessionName,
} from './tmux/remote-command.js';
import { buildDockerKillCommand, buildDockerLaunchCommand, resolveDockerLaunchOptions } from './tmux/docker-command.js';
import { buildPasteTextCommands, escapeTmuxTrailingSemicolon, pasteText, submitsAsKeys } from './tmux/paste.js';
import {
  formatCursorRestore,
  formatPaneSnapshot,
  hasVisibleContent,
  joinScrollbackAndFrame,
  normalizeScrollbackEol,
  queryPaneCursor,
  splitFrameAndCursor,
} from './tmux/capture.js';
import * as pty from 'node-pty';

export {
  type PaneRow,
  type PaneExitObservation,
  parsePaneRows,
  type PaneKillRead,
  parsePaneKillRead,
  derivePaneExits,
  derivePaneCurrentPaths,
  hasObservablePaneSession,
  endedAdoptedAttaches,
  resolveTmuxPaneTarget,
  resolveActivePaneTarget,
} from './tmux/panes.js';
export {
  type PasteTextCommands,
  escapeTmuxTrailingSemicolon,
  submitsAsKeys,
  buildPasteTextCommands,
  pasteText,
} from './tmux/paste.js';
export {
  normalizeScrollbackEol,
  findFrameInScreen,
  joinScrollbackAndFrame,
  queryPaneCursor,
  hasVisibleContent,
  formatCursorRestore,
  splitFrameAndCursor,
  formatPaneSnapshot,
} from './tmux/capture.js';
export { buildCodexCommand, decideIdleCompactionOptOut, buildSpawnCommand } from './tmux/spawn-command.js';
export {
  remoteTmuxSessionName,
  remoteTmuxLocation,
  buildRemoteLaunchCommand,
  buildRemoteKillCommand,
  buildRemoteAttachCommand,
  buildAdoptSessionCommand,
} from './tmux/remote-command.js';
export {
  dockerTmuxSessionName,
  type DockerLaunchOptions,
  buildDockerLaunchCommand,
  buildDockerKillCommand,
  buildDockerStopCommand,
  buildDockerRemoveCommand,
  resolveDockerLaunchOptions,
} from './tmux/docker-command.js';
export { bashCArg } from './tmux/names.js';

export { CLAUDE_CODE_NOFILE_LIMIT, buildNofileLimitCommand } from './launch-plan.js';

const execAsync = promisify(exec);

const execFileAsync = promisify(execFile);

/** How long a cached process snapshot stays usable. */
const PROC_SNAPSHOT_TTL_MS = 2000;

/**
 * How long the kill path waits for a fresh snapshot before giving up on it.
 * Shorter than EXEC_TIMEOUT_MS on purpose: killSession has two further strategies
 * (process group, tmux kill-session) and must reach them even when `ps` is wedged.
 */
const PROC_SNAPSHOT_WAIT_MS = 1500;

/**
 * Extra stdout headroom for the full-history `capture-pane` child process on
 * top of the consumer's byte cap: raw scrollback carries per-line SGR/ANSI
 * overhead that the route pipeline strips before applying its cap, so the
 * capture must be allowed to exceed the final payload size.
 */
const FULL_HISTORY_CAPTURE_SLACK_BYTES = 8 * 1024 * 1024;

/** Delay after tmux session creation — enough for detached tmux to be queryable */
const TMUX_CREATION_WAIT_MS = 100;

/** Max retries for getPanePid — tmux server cold-start (e.g. macOS) may need extra time */
const GET_PID_MAX_RETRIES = 5;

const GET_PID_RETRY_MS = 200;

/**
 * How long killSession gives a pane's children to exit on SIGTERM before it
 * re-scans and SIGKILLs. A deadline, not a sleep (see utils/process-exit-wait.ts).
 */
const TMUX_KILL_WAIT_MS = 200;

/** How long the pane's process group gets to exit on SIGTERM before SIGKILL. Also a deadline. */
const GRACEFUL_SHUTDOWN_WAIT_MS = 100;

/** How long killSession waits for every process it signalled to be gone before it warns. */
const KILL_VERIFY_TIMEOUT_MS = 2000;

/**
 * How often the pane-exit watcher re-reads every pane on the socket. The
 * watcher owns this cadence: it does NOT ride `startStatsCollection()`, whose
 * lifetime a browser panel controls (see {@link TmuxManager.startPaneExitWatcher}).
 * Matched to the stats cadence above because both cost one batched tmux read.
 * ⚠ It does NOT bound a read: EXEC_TIMEOUT_MS is 5000 ms, so a slow read can
 * outlive two ticks, which is exactly why `paneExitReadInFlight` exists.
 */
const DEFAULT_PANE_EXIT_INTERVAL_MS = 2000;

/** Default remote-reconnect watcher poll interval (5 seconds) — COD-108 */
const DEFAULT_REMOTE_RECONNECT_INTERVAL_MS = 5000;

/** Stable cwd for tmux server/pane launch; actual session cwd is reached inside the pane. */
const TMUX_LAUNCH_CWD = '/tmp';

/**
 * TMUX_LAUNCH_CWD in every spelling a pane can report it. tmux reads a pane's
 * directory from its process, which comes back resolved (`/private/tmp` on
 * macOS, where `/tmp` is a symlink), so the literal and the resolved spelling
 * both count. Computed once.
 */
const TMUX_LAUNCH_CWD_SPELLINGS: ReadonlySet<string> = (() => {
  const spellings = new Set([TMUX_LAUNCH_CWD]);
  try {
    spellings.add(realpathSync(TMUX_LAUNCH_CWD));
  } catch {
    // Unresolvable launch directory: the literal spelling is all there is.
  }
  return spellings;
})();

/**
 * @see buildNofileLimitCommand (re-exported from `./launch-plan.js`)
 */

/**
 * SAFETY: Test mode detection.
 * When running under vitest (VITEST env var is set automatically),
 * ALL tmux shell commands are disabled. TmuxManager becomes a pure
 * in-memory mock that cannot interact with real tmux sessions.
 *
 * This makes it PHYSICALLY IMPOSSIBLE for any test to:
 * - Kill a tmux session
 * - Create a tmux session
 * - Send input to a tmux session
 * - Discover/reconcile real tmux sessions
 * - Read/write ~/.conclavehub/mux-sessions.json
 */
const IS_TEST_MODE = !!process.env.VITEST;

/**
 * COD-108 kill-switch: `remoteAutoReconnect` app setting (default ON). Read at
 * call time (like headroom routing) so a settings change takes effect without a
 * restart. Absent/non-boolean ⇒ true (feature on).
 */
function isRemoteAutoReconnectEnabled(): boolean {
  try {
    const s = JSON.parse(readFileSync(dataPath('settings.json'), 'utf8')) as Record<string, unknown>;
    return typeof s.remoteAutoReconnect === 'boolean' ? s.remoteAutoReconnect : true;
  } catch {
    return true;
  }
}

/**
 * Manages tmux sessions that wrap Claude CLI or shell processes.
 *
 * Implements the TerminalMultiplexer interface.
 *
 * @example
 * ```typescript
 * const manager = new TmuxManager();
 *
 * // Create a tmux session for Claude
 * const session = await manager.createSession({ sessionId, workingDir: '/project', mode: 'claude' });
 *
 * // Send input (single command, no delay!)
 * manager.sendInput(sessionId, '/clear\r');
 *
 * // Kill when done
 * await manager.killSession(sessionId);
 * ```
 */
export class TmuxManager extends MuxBase implements TerminalMultiplexer {
  readonly backend = 'tmux' as const;
  readonly capabilities: MuxCapabilities = {
    attachClient: true,
    foreignAdopt: true,
    remote: true,
    docker: true,
    mouse: true,
    teams: true,
    paneCwd: true,
  };
  private readonly tmuxSocket = resolveConfiguredTmuxSocket();
  private mouseSyncInterval: NodeJS.Timeout | null = null;
  /** Track last-known pane count per session to avoid unnecessary tmux set-option calls */
  private lastPaneCount: Map<string, number> = new Map();
  /**
   * muxName → the exited agent the pane-exit watcher last observed
   * (Mentari-Studio/conclavehub#446). Absence is the UNKNOWN arm of the tri-state, so an
   * entry goes the moment tmux stops reporting the pane dead, and the map is
   * empty until the first read runs. The manager reports what tmux says and
   * nothing more: the scoping that hides this for remote and docker sessions
   * lives on `Session`, because the remote-reconnect watcher above needs the
   * raw pane reading.
   */
  private paneExits: Map<string, TrackedPaneExit> = new Map();
  /**
   * muxName -> `#{pane_current_path}` from the last authoritative pane read
   * ({@link derivePaneCurrentPaths}). Replaced wholesale by each non-empty read,
   * so it is bounded by the panes on the socket. Like {@link paneExits} it holds
   * the raw reading; `Session.setPaneCwd()` decides which sessions may use it.
   */
  private paneCurrentPaths: Map<string, string> = new Map();
  /** The pane-exit watcher's own interval. Runs whether or not stats are on. */
  private paneExitInterval: NodeJS.Timeout | null = null;
  /**
   * True while a pane read is in flight. `EXEC_TIMEOUT_MS` is 5000 ms against a
   * poll interval of 2000 ms, so without this a slow read overlaps the next two
   * and the older one can resolve last and win.
   */
  private paneExitReadInFlight = false;
  /**
   * Bumped by every deliberate {@link clearPaneExit}. A read that started before
   * a clear carries the older generation and is discarded rather than writing
   * the death back over the pane that has just replaced it.
   */
  private paneExitGeneration = 0;

  // ── COD-108 remote-reconnect watcher state ────────────────────────────────
  /** Periodic watcher that re-establishes dropped remote sessions. */
  private remoteReconnectInterval: NodeJS.Timeout | null = null;
  /** Per-session backoff/attempt bookkeeping (sessionId → state). */
  private reconnectState: Map<string, RemoteReconnectState> = new Map();
  /**
   * Sessions excluded from auto-reconnect because they are being intentionally
   * torn down (killed/detached/stopping). A guarded session is NEVER revived.
   */
  private reconnectGuard: Set<string> = new Set();
  /**
   * Cached result of the remote tmux `has-session` probe (sessionId → alive).
   * `true` = the durable remote tmux session exists (transport drop → reconnect
   * is safe); `false` = remote session gone (agent exited cleanly → do NOT
   * reconnect); `undefined` = not yet probed / probe failed. Only sessions
   * whose pane is otherwise dead+eligible get probed, so a clean exit tears
   * down the remote tmux and the probe reports false — killing the auto-revive
   * (found live 2026-08-29: remote omp/opencode ctrl-c/ctrl-d auto-respawned
   * fresh agents because the watcher couldn't tell a clean exit from a
   * transport drop).
   */
  private remoteAliveCache: Map<string, boolean | undefined> = new Map();
  /**
   * Sessions with a `has-session` probe currently in flight. The probe is a
   * fire-and-forget ssh round-trip with a 15s timeout against a 5s tick, so
   * without this an unreachable host would accumulate three overlapping ssh
   * processes per dead session.
   */
  private remoteAliveInFlight: Set<string> = new Set();

  private trueColorConfigured = false;
  /** tmux 3.7+ can resize pane history after creation; older releases cannot. */
  private liveHistoryResizeSupported: boolean | null = null;

  constructor() {
    super('TmuxManager');
  }

  /** The dedicated tmux socket all ConclaveHub sessions live on (see {@link TerminalMultiplexer.muxSocket}). */
  get muxSocket(): string {
    return this.tmuxSocket;
  }

  private tmux(): string {
    return tmuxCommand(this.tmuxSocket);
  }

  private supportsLiveHistoryResize(): boolean {
    if (this.liveHistoryResizeSupported !== null) return this.liveHistoryResizeSupported;

    try {
      const output = execSync(`${this.tmux()} -V`, {
        encoding: 'utf8',
        timeout: EXEC_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const match = output.match(/(?:^|\D)(\d+)\.(\d+)/);
      const major = match ? Number(match[1]) : 0;
      const minor = match ? Number(match[2]) : 0;
      this.liveHistoryResizeSupported = major > 3 || (major === 3 && minor >= 7);
    } catch {
      // Unknown versions take the legacy path required by tmux <3.7.
      this.liveHistoryResizeSupported = false;
    }
    return this.liveHistoryResizeSupported;
  }

  /**
   * Build the array of environment export commands shared by createSession() and respawnPane().
   * Includes locale, mux markers, session identity, and API URL.
   *
   * User-supplied envOverrides are NOT inlined here — they go through applyEnvOverrides()
   * via `tmux setenv` so secret values (e.g., OPENCODE_API_KEY) never appear in the bash
   * command line (visible in `ps`). This also sidesteps shell-metachar injection via keys.
   */
  protected buildEnvExports(sessionId: string, muxName: string, mode: SessionMode): string[] {
    return buildSessionEnvPlan(sessionId, muxName, mode).bashStatements;
  }

  /**
   * Apply user-supplied env overrides to a tmux session via `tmux setenv`.
   * Values stay off the bash command line (not visible in `ps`), and are inherited
   * by new panes — including `respawn-pane`. Persists at tmux-session level, so
   * ConclaveHub server restarts don't lose the setting as long as the tmux session lives.
   *
   * Key validation is strict (`/^[A-Z_][A-Z0-9_]*$/`) as defense-in-depth against
   * shell-metachar injection even if upstream schema check is bypassed.
   */
  private applyEnvOverrides(muxName: string, envOverrides?: Record<string, string>, unsetKeys?: string[]): void {
    const VALID_KEY = /^[A-Z_][A-Z0-9_]*$/;
    for (const key of ['CLAUDE_CODE_EFFORT_LEVEL', ...(unsetKeys ?? [])]) {
      if (!VALID_KEY.test(key)) {
        console.warn(`[TmuxManager] Skipping invalid env unset key: ${JSON.stringify(key)}`);
        continue;
      }
      try {
        execSync(`${this.tmux()} setenv -t ${shellescape(muxName)} -u ${key}`, {
          timeout: EXEC_TIMEOUT_MS,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch {
        /* Non-critical — var may not exist */
      }
    }
    if (!envOverrides) return;
    for (const [key, value] of Object.entries(envOverrides)) {
      if (!value) continue; // Skip empty — nothing to set
      if (!VALID_KEY.test(key)) {
        console.warn(`[TmuxManager] Skipping invalid env override key: ${JSON.stringify(key)}`);
        continue;
      }
      try {
        execSync(`${this.tmux()} setenv -t ${shellescape(muxName)} ${key} ${shellescape(value)}`, {
          timeout: EXEC_TIMEOUT_MS,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        console.warn(`[TmuxManager] Failed to set env override ${key}:`, err);
      }
    }
  }

  private buildPathExport(mode: SessionMode): { pathExport: string; dir: string | null; prependPath: string[] } {
    // Fail-closed Safety Net gate: every non-shell CLI agent MUST have verified safe-bin wrappers
    // in PATH before starting. If Safety Net fails to initialize or verify, refuse to launch
    // (or auto-close the pane immediately if safe-bin disappears at runtime).
    const dir = resolveCliBinDir(mode);
    const parts: string[] = [];
    const prefixes: string[] = [];
    if (getCli(mode)?.kind !== 'shell') {
      if (process.env.CONCLAVEHUB_ALLOW_UNSAFE_START !== '1') {
        const health = assertSafetyNetReady();
        parts.push(health.safeBinDir);
        prefixes.push(
          `[ -x "${health.safeBinDir}/rm" ] || { echo "ConclaveHub Safety Net not active — closing CLI" >&2; exit 1; } && `
        );
      } else {
        try {
          parts.push(ensureSafeBinDir());
        } catch {
          /* explicit break-glass */
        }
      }
      try {
        const policy = loadSecurityPolicy();
        if (policy.scrubSubprocessEnv) {
          const unsetCmd = buildScrubEnvUnsetCommand(process.env, policy.envKeepList);
          if (unsetCmd) prefixes.push(`${unsetCmd} && `);
        }
      } catch {
        /* non-fatal */
      }
    }
    if (dir) parts.push(dir);
    if (parts.length) prefixes.push(`export PATH="${parts.join(':')}:$PATH" && `);
    return { pathExport: prefixes.join(''), dir, prependPath: parts };
  }

  /**
   * Configure this CLI's environment on a tmux session, entirely from registry data.
   *
   * Four independent pieces, all via `tmux setenv` so they are inherited by the pane without
   * ever appearing in `ps`:
   *
   * 1. `env.tmuxSetenvKeys` — sensitive vars forwarded from the SERVER's own environment
   *    (API keys, CLI home dirs). Names only ever live in config; values never do.
   * 2. `env.configSetenv` — vars whose value comes from the caller's config rather than the
   *    server env. DeepSeek's `DSH_PERMISSION_MODE` is the case this exists for: its
   *    permission switch is an env var, not a flag. Routing it through a declared launch
   *    param is what lets the ordinary multi-user clamp reach it.
   * 3. `env.configContentVar` — a JSON config blob (opencode).
   * 4. `env.setenvProfile` — genuinely code-shaped setup. DeepSeek's status bridge writes an
   *    executable shim to disk and exports its path plus this session's pane id, which is
   *    what upgrades that mode from output-stabilization guessing to definitive hook events.
   *
   * Called UNCONDITIONALLY for every mode: an entry with no keys, no config var and no
   * profile does nothing here, which is a better shape than four `if (mode === ...)` guards
   * that each had to be remembered at two separate call sites.
   */
  private _configureCliEnv(
    muxName: string,
    sessionId: string,
    mode: SessionMode,
    rawConfig?: Record<string, unknown>
  ): void {
    const entry = getCli(mode);
    if (!entry) return;
    const tmuxCmd = this.tmux();

    // A running tmux server keeps the environment of whoever started it, maybe long ago: a CLI would look for its
    // login in another home, or miss what was installed since.
    setCliSensitiveEnvVars(tmuxCmd, muxName, ['HOME', 'PATH']);
    setCliSensitiveEnvVars(tmuxCmd, muxName, entry.env.tmuxSetenvKeys);

    for (const [key, value] of Object.entries(configSetenvValues(entry, rawConfig))) {
      setTmuxEnvVar(tmuxCmd, muxName, key, value);
    }

    if (entry.env.configContentVar) {
      setCliConfigContent(tmuxCmd, muxName, entry.env.configContentVar, rawConfig as OpenCodeConfig | undefined);
    }

    const profileName = entry.env.setenvProfile;
    if (profileName) {
      const profile = SETENV_PROFILES[profileName];
      // A name the schema accepted but this build does not implement: skip rather than
      // throw. Losing a status bridge degrades signal quality; failing here would refuse
      // the session outright.
      if (profile) {
        for (const [key, value] of Object.entries(profile(sessionId, entry, rawConfig))) {
          setTmuxEnvVar(tmuxCmd, muxName, key, value);
        }
      }
    }
  }

  /**
   * The statusLine exporter for one claude launch, and why it is missing when it is.
   * Registry-gated (capabilities.statusLineTelemetry, claude only today), local spawns
   * only (remote/docker have their own separate command builders). Resolving still runs
   * with collection off, because it also self-heals: it strips any legacy disk-written
   * exporter from an older ConclaveHub build the first time a session starts in that
   * workspace again. `state` lands on the mux record so the Status row can
   * say why no cache report will come, instead of "not reported yet" forever.
   */
  private async _resolveStatusLine(
    mode: SessionMode,
    workingDir: string,
    remoteOrDocker: boolean
  ): Promise<{ command?: string; state?: StatusLineExporter }> {
    if (!getCli(mode)?.capabilities.statusLineTelemetry) return {};
    if (remoteOrDocker) return { state: 'remote' };
    const enabled = await readPlanUsageTelemetryEnabled();
    const command = await resolveStatusLineCliCommand(workingDir, enabled);
    return { command, state: command ? 'injected' : enabled ? 'workspace-statusline' : 'collection-off' };
  }

  /**
   * Whether this launch carries `idleCompaction: false` (decideIdleCompactionOptOut), with the
   * keep-warm app default read fresh like the plan-usage switch above. Logged when keep-warm is
   * on but the version gate keeps the key off, so a session that may still idle-compact says why.
   */
  private async _resolveIdleCompactionOptOut(
    mode: SessionMode,
    statusLine: StatusLineExporter | undefined,
    keepWarm: boolean | undefined,
    spawnedByAgent: boolean | undefined
  ): Promise<boolean> {
    if (statusLine !== 'injected') return false; // no settings read for a launch that can never carry it
    const { keepWarmDefault } = await readKeepWarmSettings();
    const off = decideIdleCompactionOptOut({ mode, statusLine, keepWarm, keepWarmDefault, spawnedByAgent });
    if (!off && keepWarmOn(keepWarm, keepWarmDefault, !!spawnedByAgent)) {
      console.log(
        `[TmuxManager] Keep-warm is on but Claude Code's version is unknown or predates the idleCompaction setting; launching without the opt-out`
      );
    }
    return off;
  }

  /**
   * Export the user's own REAL statusLine command (found by
   * findEffectiveUserStatusLineCommand) via tmux setenv, so the shared
   * exporter script (statusLineExporterScriptContent in hooks-config.ts) can
   * wrap it. Via setenv rather than embedding it in the spawn command line:
   * tmux stores a setenv value verbatim and never re-parses it as shell
   * syntax, so once safely escaped for THIS one command, the command's own
   * `$`/quotes survive untouched into the claude process's environment — the
   * same reasoning that made the exporter script itself necessary (see
   * ensureStatusLineExporterScript's doc comment). Only this ONE line needs
   * shellescape(); the stored value itself is opaque to tmux from then on.
   *
   * With NO user command the variable is UNSET rather than left alone: a tmux
   * setenv survives respawn-pane, so a user who deleted their own statusline
   * would otherwise keep getting the stale one wrapped (and lose ConclaveHub's
   * footer print-through) until the tmux session was recreated. Same shape as
   * the CLAUDE_CODE_EFFORT_LEVEL cleanup in applyEnvOverrides.
   */
  private _configureStatusLineUserCommand(muxName: string, command: string | undefined): void {
    const setOrUnset = command
      ? `CONCLAVEHUB_USER_STATUSLINE_CMD ${shellescape(command)}`
      : '-u CONCLAVEHUB_USER_STATUSLINE_CMD';
    try {
      execSync(`${this.tmux()} setenv -t ${shellescape(muxName)} ${setOrUnset}`, {
        timeout: EXEC_TIMEOUT_MS,
        stdio: 'ignore',
      });
    } catch {
      // Non-critical: the exporter prints its own footer, or nothing.
    }
  }

  /**
   * Creates a new tmux session wrapping Claude CLI or a shell.
   * In test mode: creates an in-memory session only (no real tmux session).
   */
  async createSession(options: CreateSessionOptions): Promise<MuxSession> {
    const {
      sessionId,
      workingDir,
      mode,
      name,
      cliName,
      niceConfig,
      model,
      claudeMode,
      allowedTools,
      openCodeConfig,
      codexConfig,
      geminiConfig,
      antigravityConfig,
      piConfig,
      grokConfig,
      copilotConfig,
      jcodeConfig,
      deepSeekConfig,
      ompConfig,
      resumeSessionId,
      envOverrides,
      effort,
      advisorModel,
      keepWarm,
      spawnedByAgent,
      historyLimit = DEFAULT_TMUX_HISTORY_LIMIT,
      remote,
      docker,
      adopt,
      owner,
    } = options;
    const muxName = `conclavehub-${sessionId.slice(0, 8)}`;

    if (!isValidMuxName(muxName)) {
      throw new Error('Invalid session name: contains unsafe characters');
    }
    if (!isValidPath(workingDir)) {
      throw new Error('Invalid working directory path: contains unsafe characters');
    }

    // TEST MODE: Create in-memory session only — no real tmux session
    if (IS_TEST_MODE) {
      const session: MuxSession = {
        sessionId,
        muxName,
        pid: 99999,
        createdAt: Date.now(),
        workingDir,
        remote,
        docker,
        adopt,
        owner,
        mode,
        attached: false,
        name,
      };
      this.sessions.set(sessionId, session);
      this.emit('sessionCreated', session);
      return session;
    }

    // Resolve CLI binary directory based on mode. The not-found messages come
    // from the resolvers (formatCliNotFoundMessage) so the error names WHERE it
    // looked — server PATH, login shell, checked directories — instead of just
    // asserting the CLI is missing (the classic systemd/launchd PATH trap).
    const { pathExport, dir: cliDir, prependPath } = this.buildPathExport(mode);
    // Refuse the spawn rather than launching a pane that dies on `command not found`.
    // `missingCliMessage()` returns null for a mode with no binary to find (`shell`), and
    // carries bounded PATH/login-shell/search-dir diagnostics so the error says where we
    // actually looked.
    //
    // ⚠️ Skipped entirely for a DOCKER session: the CLI runs INSIDE the container, so the
    // host does not need it at all. Demanding it here threw for a host without the binary,
    // the catch fell back to a direct PTY, and that PTY tried to exec the CLI on the HOST —
    // surfacing as a bare `execvp(3) failed: No such file or directory` with nothing
    // pointing at the real cause. The container's own CLIs are verified by the adoption
    // preflight / image gate before launch instead.
    //
    // ⚠️ Skipped for an ADOPTED session for the mirror-image reason: its CLI was started by
    // a human in a process we did not spawn, and our pane only runs `tmux attach`. Requiring
    // the binary here would reject adopting a claude that lives in a container or on an ssh
    // host, and (worse) reject a LOCAL adoption whenever the agent is outside the server
    // process's PATH, which is the usual systemd/launchd situation.
    const cliRunsInContainer = !!docker || !!adopt;
    if (!cliRunsInContainer && !cliDir) {
      const message = missingCliMessage(mode);
      if (message) throw new Error(message);
    }

    const { command: statusLineCommand, state: statusLine } = await this._resolveStatusLine(
      mode,
      workingDir,
      // An adopted wrapper launches no agent, so nothing can carry the exporter.
      !!(remote || docker || adopt)
    );
    const idleCompactionOff = await this._resolveIdleCompactionOptOut(mode, statusLine, keepWarm, spawnedByAgent);
    // The user's own REAL statusLine, if any (walked via Claude Code's own
    // settings precedence) — exported below so the shared exporter script
    // can wrap it. Only worth discovering when we're actually injecting.
    const userStatusLineCommand = statusLineCommand ? await findEffectiveUserStatusLineCommand(workingDir) : undefined;

    const config = niceConfig || DEFAULT_NICE_CONFIG;
    const localPlan = buildLaunchPlan({
      spawn: {
        mode,
        sessionId,
        model,
        claudeMode,
        allowedTools,
        openCodeConfig,
        codexConfig,
        geminiConfig,
        antigravityConfig,
        piConfig,
        grokConfig,
        copilotConfig,
        jcodeConfig,
        deepSeekConfig,
        ompConfig,
        resumeSessionId,
        effort,
        advisorModel,
        statusLineCommand,
        idleCompactionOff,
        sessionName: cliName,
        workingDir,
      },
      sessionId,
      muxName,
      workingDir,
      prependPath,
      pathPrefix: pathExport,
      niceConfig: config,
    });

    try {
      // Build the full command to run inside tmux
      const localFullCmd = renderPlanAsBash(localPlan);
      const fullCmd = adopt
        ? buildAdoptSessionCommand(adopt, sessionId)
        : docker
          ? buildDockerLaunchCommand(resolveDockerLaunchOptions(mode, docker, sessionId, resumeSessionId))
          : remote
            ? buildRemoteSessionCommand({
                mode,
                remote,
                sessionId,
                claudeMode,
                allowedTools,
                ompConfig,
                resumeSessionId,
              })
            : localFullCmd;

      // Create tmux session in three steps to handle cold-start (no server running)
      // and avoid the race where the command exits before remain-on-exit is set:
      // 2. Set remain-on-exit (server now exists, session won't vanish on exit)
      // 3. Replace shell with actual command via respawn-pane (no terminal echo)
      // Unset $TMUX so nested sessions work when the dev server itself runs inside tmux.
      // (Production uses systemd which has a clean env, but dev/test may be nested.)
      const cleanEnv = { ...process.env };
      delete cleanEnv.TMUX;
      // Create the session on the dedicated socket (${this.tmux()} = `tmux -L <socket>`),
      // launched in TMUX_LAUNCH_CWD (/tmp) rather than the real workingDir: a FUSE/rclone
      // mount that isn't ready yet makes `getcwd` fail and breaks the spawn (see #110). The
      // pane cd's into workingDir below via respawn-pane.
      // tmux <3.7 allocates history only at pane creation, so its global default
      // must be set immediately BEFORE new-session. tmux 3.7+ can resize a pane
      // after creation; target only the new session there because changing the
      // global option can resize (and when lowered, trim) unrelated live panes.
      const safeHistoryLimit =
        Number.isSafeInteger(historyLimit) && historyLimit > 0 ? Math.trunc(historyLimit) : DEFAULT_TMUX_HISTORY_LIMIT;
      const createSessionCommand = this.supportsLiveHistoryResize()
        ? `${this.tmux()} new-session -ds "${muxName}" -c ${TMUX_LAUNCH_CWD} \\; set-option -t "${muxName}" history-limit ${safeHistoryLimit}`
        : `${this.tmux()} set-option -g history-limit ${safeHistoryLimit} \\; new-session -ds "${muxName}" -c ${TMUX_LAUNCH_CWD} \\; set-option -t "${muxName}" history-limit ${safeHistoryLimit}`;
      execSync(createSessionCommand, {
        cwd: TMUX_LAUNCH_CWD,
        timeout: EXEC_TIMEOUT_MS,
        stdio: 'ignore',
        env: cleanEnv,
      });
      this.resizeWindow(muxName, 120, 40);

      // Set remain-on-exit now that the server is running — must be before respawn-pane
      try {
        execSync(`${this.tmux()} set-option -t "${muxName}" remain-on-exit on`, {
          timeout: EXEC_TIMEOUT_MS,
          stdio: 'ignore',
        });
      } catch {
        /* Non-critical */
      }

      // Browser keystrokes reach the attach client, so tmux's stock prefix table would
      // let Ctrl+B ( or s move a tab onto another session. Before the agent starts.
      restrictTmuxPrefixTable(this.tmux());

      // Per-CLI env: API keys, config blobs, config-sourced vars, status bridges. All of
      // it is registry data, so this is one unconditional call rather than a per-mode ladder.
      this._configureCliEnv(
        muxName,
        sessionId,
        mode,
        legacyConfigForMode(mode, options as unknown as Record<string, unknown>)
      );
      this._configureStatusLineUserCommand(muxName, userStatusLineCommand);

      // Apply user-supplied env overrides (e.g., CLAUDE_CODE_EFFORT_LEVEL) via tmux setenv
      // so secret values stay off the bash command line. Must run before respawn-pane.
      this.applyEnvOverrides(muxName, envOverrides);

      // Replace the shell with the actual command (no echo in terminal). Keep
      // pane launch in /tmp, then cd inside bash against the current mount table.
      // ⚠️ An adopted pane is never `cd`'d: it only attaches, and its `workingDir`
      // is the neutral wrapper folder, not where the foreign pane is.
      const launchCmd = remote || docker || adopt ? fullCmd : `cd ${JSON.stringify(workingDir)} && ${fullCmd}`;
      execSync(
        `${this.tmux()} respawn-pane -k -c ${TMUX_LAUNCH_CWD} -t "${muxName}" bash -c ${bashCArg(launchCmd, !!(remote || docker || adopt))}`,
        {
          timeout: EXEC_TIMEOUT_MS,
          stdio: 'ignore',
        }
      );

      // Wait for tmux session to be queryable
      await new Promise((resolve) => setTimeout(resolve, TMUX_CREATION_WAIT_MS));

      // Non-critical tmux config — run in parallel to avoid blocking event loop.
      // These configure UX niceties (no status bar, true color).
      // Mouse mode is OFF by default so xterm.js handles text selection natively.
      // It gets enabled dynamically when panes are split (agent teams).
      const configPromises: Promise<void>[] = [
        // Disable tmux status bar — ConclaveHub's web UI provides session info
        execAsync(`${this.tmux()} set-option -t "${muxName}" status off`, { timeout: EXEC_TIMEOUT_MS })
          .then(() => {})
          .catch(() => {
            /* Non-critical — session still works with status bar */
          }),
        // Override global remain-on-exit with session-level setting
        execAsync(`${this.tmux()} set-option -t "${muxName}" remain-on-exit on`, { timeout: EXEC_TIMEOUT_MS })
          .then(() => {})
          .catch(() => {
            /* Already set globally as fallback */
          }),
      ];

      // Enable 24-bit true color passthrough — server-wide, set once per lifetime
      if (!this.trueColorConfigured) {
        configPromises.push(
          execAsync(`${this.tmux()} set-option -sa terminal-overrides ",*:Tc"`, { timeout: EXEC_TIMEOUT_MS })
            .then(() => {
              this.trueColorConfigured = true;
            })
            .catch(() => {
              /* Non-critical — colors limited to 256 */
            })
        );
      }

      // Fire-and-forget — these are non-critical UX niceties that don't need
      // to complete before the session is usable. Errors are already swallowed.
      void Promise.all(configPromises);

      // Get the PID of the pane process (retry for tmux server cold-start)
      let pid = this.getPanePid(muxName);
      for (let i = 0; !pid && i < GET_PID_MAX_RETRIES; i++) {
        await new Promise((resolve) => setTimeout(resolve, GET_PID_RETRY_MS));
        pid = this.getPanePid(muxName);
      }
      if (!pid) {
        throw new Error('Failed to get tmux pane PID');
      }

      const session: MuxSession = {
        sessionId,
        muxName,
        pid,
        createdAt: Date.now(),
        workingDir,
        remote,
        docker,
        adopt,
        owner,
        mode,
        attached: false,
        name,
        statusLine,
        idleCompactionOff,
      };

      this.sessions.set(sessionId, session);
      this.saveSessions();
      this.emit('sessionCreated', session);

      return session;
    } catch (err) {
      throw new Error(`Failed to create tmux session: ${getErrorMessage(err)}`);
    }
  }

  /**
   * Get the PID of the process running in the tmux pane.
   */
  private getPanePid(muxName: string): number | null {
    if (IS_TEST_MODE) return 99999;

    if (!isValidMuxName(muxName)) {
      console.error('[TmuxManager] Invalid session name in getPanePid:', muxName);
      return null;
    }

    try {
      const output = execSync(`${this.tmux()} display-message -t "${muxName}" -p '#{pane_pid}'`, {
        encoding: 'utf-8',
        timeout: EXEC_TIMEOUT_MS,
      }).trim();
      const pid = parseInt(output, 10);
      return Number.isNaN(pid) ? null : pid;
    } catch {
      return null;
    }
  }

  /**
   * The kill path's pane read: the pane pid and whether the pane is dead, in one
   * `display-message`, without blocking the event loop (a close must not stall
   * every other session's I/O while tmux answers). A failed read answers
   * `{ dead: false, pid: null }`, so the caller falls back to the recorded pid
   * exactly as before.
   */
  private async readPaneForKill(muxName: string): Promise<PaneKillRead> {
    if (IS_TEST_MODE) return { dead: false, pid: 99999 };
    if (!isValidMuxName(muxName)) {
      console.error('[TmuxManager] Invalid session name in readPaneForKill:', muxName);
      return { dead: false, pid: null };
    }
    try {
      const { stdout } = await execAsync(
        `${this.tmux()} display-message -t "${muxName}" -p '#{pane_dead}${PANE_LIST_SEP}#{pane_pid}${PANE_LIST_SEP}#{pane_dead_time}'`,
        { encoding: 'utf-8', timeout: EXEC_TIMEOUT_MS }
      );
      return parsePaneKillRead(stdout);
    } catch {
      return { dead: false, pid: null };
    }
  }

  /**
   * Check if a tmux session exists.
   */
  muxSessionExists(muxName: string): boolean {
    return this.sessionExists(muxName);
  }

  /**
   * Check if the pane in a tmux session is dead (command exited but remain-on-exit keeps it).
   * Returns true if the session exists but the pane's command has exited.
   */
  isPaneDead(muxName: string): boolean {
    if (IS_TEST_MODE) return false;
    if (!isValidMuxName(muxName)) return false;
    try {
      const output = execSync(`${this.tmux()} display-message -t "${muxName}" -p '#{pane_dead}'`, {
        encoding: 'utf-8',
        timeout: EXEC_TIMEOUT_MS,
      }).trim();
      return output === '1';
    } catch {
      return false;
    }
  }

  /**
   * Respawn a dead pane in an existing tmux session.
   * Uses `tmux respawn-pane -k` to restart the command in the same pane,
   * preserving the session and its scrollback buffer.
   */
  async respawnPane(options: RespawnPaneOptions): Promise<number | null> {
    const {
      sessionId,
      workingDir,
      mode,
      niceConfig,
      model,
      claudeMode,
      allowedTools,
      openCodeConfig,
      codexConfig,
      geminiConfig,
      antigravityConfig,
      piConfig,
      grokConfig,
      copilotConfig,
      jcodeConfig,
      deepSeekConfig,
      ompConfig,
      resumeSessionId,
      envOverrides,
      unsetEnvKeys,
      effort,
      advisorModel,
      keepWarm,
      spawnedByAgent,
      remote,
      docker,
      cliName,
    } = options;
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    // Adoption metadata comes from the tracked session, not the caller: a respawn
    // of an adopted wrapper RE-ATTACHES to the same foreign target. It must never
    // be able to become "launch a fresh agent here" because a caller forgot to
    // pass the field through.
    const adopt = options.adopt ?? session.adopt;
    const muxName = session.muxName;

    if (!isValidMuxName(muxName) || !isValidPath(workingDir)) return null;

    // Resolve CLI binary directory based on mode
    const { pathExport, prependPath } = this.buildPathExport(mode);

    const { command: statusLineCommand, state: statusLine } = await this._resolveStatusLine(
      mode,
      workingDir,
      // An adopted wrapper launches no agent, so nothing can carry the exporter.
      !!(remote || docker || adopt)
    );
    const idleCompactionOff = await this._resolveIdleCompactionOptOut(mode, statusLine, keepWarm, spawnedByAgent);
    const userStatusLineCommand = statusLineCommand ? await findEffectiveUserStatusLineCommand(workingDir) : undefined;

    const config = niceConfig || DEFAULT_NICE_CONFIG;
    const localPlan = buildLaunchPlan({
      spawn: {
        mode,
        sessionId,
        model,
        claudeMode,
        allowedTools,
        openCodeConfig,
        codexConfig,
        geminiConfig,
        antigravityConfig,
        piConfig,
        grokConfig,
        copilotConfig,
        jcodeConfig,
        deepSeekConfig,
        ompConfig,
        resumeSessionId,
        effort,
        advisorModel,
        statusLineCommand,
        idleCompactionOff,
        sessionName: cliName,
        workingDir,
      },
      sessionId,
      muxName,
      workingDir,
      prependPath,
      pathPrefix: pathExport,
      niceConfig: config,
    });
    const localFullCmd = renderPlanAsBash(localPlan);
    const fullCmd = adopt
      ? buildAdoptSessionCommand(adopt, sessionId)
      : docker
        ? buildDockerLaunchCommand(resolveDockerLaunchOptions(mode, docker, sessionId, resumeSessionId))
        : remote
          ? buildRemoteSessionCommand({ mode, remote, sessionId, claudeMode, allowedTools, ompConfig, resumeSessionId })
          : localFullCmd;

    try {
      // Same per-CLI env setup as createSession, re-applied so the respawned pane inherits it.
      this._configureCliEnv(
        muxName,
        sessionId,
        mode,
        legacyConfigForMode(mode, options as unknown as Record<string, unknown>)
      );
      this._configureStatusLineUserCommand(muxName, userStatusLineCommand);

      // Re-apply user env overrides before respawn so the new shell inherits them,
      // dropping the ones the caller retired first (see applyEnvOverrides).
      this.applyEnvOverrides(muxName, envOverrides, unsetEnvKeys);

      // -c /tmp + cd bounce — see createSession() for rationale (stale FUSE state).
      // ⚠️ An adopted pane is never `cd`'d: it only attaches, and its `workingDir`
      // is the neutral wrapper folder, not where the foreign pane is.
      const launchCmd = remote || docker || adopt ? fullCmd : `cd ${JSON.stringify(workingDir)} && ${fullCmd}`;
      await execAsync(
        `${this.tmux()} respawn-pane -k -c ${TMUX_LAUNCH_CWD} -t "${muxName}" bash -c ${bashCArg(launchCmd, !!(remote || docker || adopt))}`,
        {
          timeout: EXEC_TIMEOUT_MS,
        }
      );
      // Wait for the respawned process to start
      await new Promise((resolve) => setTimeout(resolve, TMUX_CREATION_WAIT_MS));
      // The pane now runs a fresh command, so whatever the last read observed of
      // the old one is history. Clearing it here rather than waiting for the next
      // poll also invalidates any read already in flight, which would otherwise
      // write the old death back over the pane that just replaced it.
      this.clearPaneExit(muxName);
      const pid = this.getPanePid(muxName);
      if (pid) session.pid = pid;
      if (session.statusLine !== statusLine || session.idleCompactionOff !== idleCompactionOff) {
        session.statusLine = statusLine;
        session.idleCompactionOff = idleCompactionOff;
        this.saveSessions();
      }
      return pid;
    } catch (err) {
      console.error('[TmuxManager] Failed to respawn pane:', err);
      return null;
    }
  }

  private sessionExists(muxName: string): boolean {
    if (IS_TEST_MODE) return false;
    if (!isValidMuxName(muxName)) return false;

    try {
      execSync(`${this.tmux()} has-session -t "${muxName}" 2>/dev/null`, {
        encoding: 'utf-8',
        timeout: EXEC_TIMEOUT_MS,
      });
      return true;
    } catch {
      return false;
    }
  }

  /** One `ps` snapshot of the whole process table, cached briefly. */
  private static procSnapshot: { at: number; byParent: Map<number, number[]> } | null = null;
  /** Single-flight guard so a hung `ps` cannot pile up parallel refreshes. */
  private static procRefresh: { started: number; promise: Promise<Map<number, number[]>> } | null = null;

  /**
   * Fork ONE `ps` asynchronously and cache the parent -> children map.
   *
   * Async on purpose: a synchronous fork here would block the event loop on every
   * stats tick, and under the procfs pathology this module exists to survive,
   * `execSync`'s timeout cannot return at all (spawnSync waits for the unkillable
   * child) — freezing the whole server where a hung async poll only costs staleness.
   */
  private static refreshProcSnapshot(): Promise<Map<number, number[]>> {
    const inFlight = TmuxManager.procRefresh;
    // Reuse an in-flight refresh — unless it is old enough to be presumed stuck.
    if (inFlight && Date.now() - inFlight.started < EXEC_TIMEOUT_MS * 2) return inFlight.promise;

    const started = Date.now();
    const promise = new Promise<Map<number, number[]>>((resolve) => {
      execFile('ps', ['-eo', 'pid=,ppid='], { timeout: EXEC_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }, (err, out) => {
        if (TmuxManager.procRefresh?.started === started) TmuxManager.procRefresh = null;
        if (err) {
          // ANY error, not just an empty one: a timed-out or truncated `ps` yields
          // partial output, and caching that as fresh would make whole subtrees
          // invisible — including to the kill path. Stale beats wrong.
          console.error('[TmuxManager] process snapshot failed:', err);
          resolve(TmuxManager.procSnapshot?.byParent ?? new Map());
          return;
        }
        const byParent = new Map<number, number[]>();
        for (const line of String(out).split('\n')) {
          const parts = line.trim().split(/\s+/);
          if (parts.length < 2) continue;
          const pid = parseInt(parts[0], 10);
          const ppid = parseInt(parts[1], 10);
          if (Number.isNaN(pid) || Number.isNaN(ppid)) continue;
          const list = byParent.get(ppid);
          if (list) list.push(pid);
          else byParent.set(ppid, [pid]);
        }
        TmuxManager.procSnapshot = { at: Date.now(), byParent };
        resolve(byParent);
      });
    });
    TmuxManager.procRefresh = { started, promise };
    return promise;
  }

  /**
   * Best snapshot WITHOUT forking: returns the cache, kicking off a background
   * refresh when it has gone stale, and never blocks. Stats and window-title
   * consumers tolerate data one interval old; nothing that KILLS may use this.
   */
  private childrenByParent(): Map<number, number[]> {
    const cached = TmuxManager.procSnapshot;
    if (!cached || Date.now() - cached.at >= PROC_SNAPSHOT_TTL_MS) {
      void TmuxManager.refreshProcSnapshot();
    }
    return cached?.byParent ?? new Map();
  }

  /**
   * Descendants from a snapshot that is not the cached one — the kill path's variant.
   *
   * killSession re-scans for survivors between SIGTERM and SIGKILL, and the wait in
   * between (200ms) sits far inside the cache TTL (2000ms): reading the cache there
   * returns the pre-SIGTERM state verbatim, so children spawned since are invisible
   * and SIGKILL aims at stale PIDs, guarded only by kill(pid, 0) — which cannot
   * detect PID reuse.
   *
   * It forces a refresh rather than guaranteeing recency: an already-running refresh
   * is reused, so the snapshot can predate this call by up to one `ps` runtime. A
   * strict postdate guarantee would mean chaining a second `ps` behind every
   * in-flight one, which is the fork storm this code exists to avoid.
   *
   * Bounded by design: waiting forever would freeze killSession before it reaches
   * its process-group and tmux fallbacks.
   */
  private async getChildPidsFresh(pid: number): Promise<number[]> {
    // The children of pid 0 or 1 are the whole machine (see isSignalablePid).
    if (!isSignalablePid(pid)) return [];
    let byParent: ReadonlyMap<number, readonly number[]>;
    try {
      byParent = await Promise.race([
        TmuxManager.refreshProcSnapshot(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('proc snapshot timeout')), PROC_SNAPSHOT_WAIT_MS)
        ),
      ]);
    } catch {
      console.warn('[TmuxManager] process snapshot did not return in time; using the cached one');
      byParent = TmuxManager.procSnapshot?.byParent ?? new Map<number, number[]>();
    }
    return collectDescendants(pid, byParent, {
      onTruncated: (root, cap, reason) =>
        console.warn(`[TmuxManager] descendant walk for ${root} hit the ${cap}-${reason} cap; truncating`),
    });
  }

  /**
   * Narrow a pane's descendants to the ones a kill may signal, for a CLI that runs a
   * shared daemon (`capabilities.sharedDaemon`): those still in the pane's process group
   * (see `descendantsInPaneGroup()`). One bounded `ps` for the pane and its descendants,
   * as an argv (no shell). Any other CLI, or a lookup that failed, gets the list back
   * unchanged, which is the kill as it always was.
   */
  private async killableDescendants(mode: SessionMode, panePid: number, descendants: number[]): Promise<number[]> {
    if (descendants.length === 0 || !getCli(mode)?.capabilities.sharedDaemon) return descendants;
    try {
      const { stdout } = await new Promise<{ stdout: string }>((resolve, reject) => {
        execFile(
          'ps',
          ['-o', 'pid=,pgid=', '-p', [panePid, ...descendants].join(',')],
          { timeout: EXEC_TIMEOUT_MS },
          // `ps -p` exits non-zero when some pid is already gone; what it printed still counts.
          (err, out) => (out ? resolve({ stdout: out }) : reject(err ?? new Error('ps printed nothing')))
        );
      });
      const groupOf = new Map<number, number>();
      for (const line of stdout.split('\n')) {
        const [pid, pgid] = line.trim().split(/\s+/).map(Number);
        if (Number.isInteger(pid) && Number.isInteger(pgid)) groupOf.set(pid, pgid);
      }
      const paneGroup = groupOf.get(panePid);
      if (paneGroup === undefined) return descendants;
      const killable = descendantsInPaneGroup(descendants, groupOf, paneGroup);
      if (killable.length < descendants.length) {
        console.log(
          `[TmuxManager] Sparing ${descendants.length - killable.length} process(es) outside pane ${panePid}'s group (the CLI's shared daemon)`
        );
      }
      return killable;
    } catch (err) {
      console.warn(`[TmuxManager] Could not read process groups for pane ${panePid}; killing every descendant:`, err);
      return descendants;
    }
  }

  /**
   * The one way this class signals a process. Refuses what is not a session's process
   * (see {@link isSignalablePid}); a negative `pid` is the process group, so it is judged
   * by its absolute value and `-1` (everything) and `-0` (our own group) are refused too.
   */
  private signalProcess(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void {
    if (!isSignalablePid(Math.abs(pid))) {
      console.error(`[TmuxManager] Refusing to send ${signal} to pid ${pid}`);
      return;
    }
    process.kill(pid, signal);
  }

  // Check if a process is still alive. Signal decisions only: an unreaped zombie
  // counts here, so its process group still gets the SIGKILL below. The WAITS use
  // waitForProcessesExit(), which counts a zombie as exited.
  private isProcessAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  // Verify all PIDs are dead, returning as soon as they are
  private async verifyProcessesDead(pids: number[], maxWaitMs: number = 1000): Promise<boolean> {
    const stillAlive = await waitForProcessesExit(pids, { timeoutMs: maxWaitMs });
    if (stillAlive.length > 0) {
      console.warn(`[TmuxManager] ${stillAlive.length} processes still alive after kill: ${stillAlive.join(', ')}`);
    }
    return stillAlive.length === 0;
  }

  /**
   * Strategies 1 and 2 of {@link killSession}: SIGTERM then SIGKILL the pane
   * process's killable descendants, then its process group. Every pid it
   * targets is appended to `allPids` for the final verify. Only ever called
   * with the pid of a LIVE pane.
   */
  private async killPaneProcessTree(mode: SessionMode, panePid: number, allPids: number[]): Promise<void> {
    allPids.push(panePid);

    // Strategy 1: Kill all child processes recursively (but never a shared daemon the
    // pane's CLI started for every session of that CLI: see killableDescendants)
    let childPids = await this.killableDescendants(mode, panePid, await this.getChildPidsFresh(panePid));
    if (childPids.length > 0) {
      console.log(`[TmuxManager] Found ${childPids.length} child processes to kill`);
      allPids.push(...childPids);

      for (const childPid of [...childPids].reverse()) {
        if (this.isProcessAlive(childPid)) {
          try {
            this.signalProcess(childPid, 'SIGTERM');
          } catch {
            // Process may already be dead
          }
        }
      }

      // Most children are gone within a few ms; the re-scan below still runs, to
      // catch anything spawned since the first one.
      await waitForProcessesExit(childPids, { timeoutMs: TMUX_KILL_WAIT_MS });

      childPids = await this.killableDescendants(mode, panePid, await this.getChildPidsFresh(panePid));
      for (const childPid of childPids) {
        if (this.isProcessAlive(childPid)) {
          try {
            this.signalProcess(childPid, 'SIGKILL');
          } catch {
            // Process already terminated
          }
        }
      }
    }

    // Strategy 2: Kill the entire process group
    if (this.isProcessAlive(panePid)) {
      try {
        this.signalProcess(-panePid, 'SIGTERM');
        await waitForProcessesExit([panePid], { timeoutMs: GRACEFUL_SHUTDOWN_WAIT_MS });
        if (this.isProcessAlive(panePid)) {
          this.signalProcess(-panePid, 'SIGKILL');
        }
      } catch {
        // Process group may not exist or already terminated
      }
    }
  }

  /**
   * Kill a tmux session and all its child processes.
   * Uses a 4-strategy approach (children → process group → tmux kill → SIGKILL).
   * In test mode: removes from memory only (no real kill).
   */
  async killSession(sessionId: string): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return false;
    }

    // COD-108: an intentional kill/detach must NEVER be auto-revived by the
    // remote-reconnect watcher. Guard BEFORE any teardown so a tick that fires
    // mid-kill (especially the non-owned DETACH early-return below, where the
    // dead local pane would otherwise look reconnectable) sees the guard.
    this.guardRemoteReconnect(sessionId);

    // TEST MODE: Remove from memory only — NEVER touch real tmux sessions
    if (IS_TEST_MODE) {
      this.sessions.delete(sessionId);
      this.clearRemoteReconnectState(sessionId);
      this.emit('sessionKilled', { sessionId });
      return true;
    }

    // SAFETY: Never kill the tmux session we're running inside of
    const currentMuxName = process.env.CONCLAVEHUB_MUX_NAME;
    if (currentMuxName && session.muxName === currentMuxName) {
      console.error(`[TmuxManager] BLOCKED: Refusing to kill own tmux session: ${session.muxName}`);
      return false;
    }

    // COD-105 — DETACH-NOT-KILL for NON-owned remote sessions.
    //
    // When this session was created by ATTACHING a remote tmux session another
    // ConclaveHub owns (`remote.owned === false`), closing the tab must NOT propagate
    // a remote `tmux kill-session` — that would nuke work the remote's own
    // ConclaveHub (or another instance) still relies on. We tear down ONLY the LOCAL
    // pane that holds the ssh client: killing the local ssh sends SIGHUP to its
    // remote `tmux attach`, which DETACHES (the durable remote session survives).
    //
    // This early return is the structural guarantee: no code below this point
    // (now or in future for owned sessions) can ever issue a remote kill-session
    // for a non-owned session. The only `kill-session` we run is on OUR LOCAL
    // socket (`this.tmux()` = `tmux -L conclavehub` on THIS host), which kills the
    // local pane — it does NOT reach the REMOTE socket.
    // ADOPTION: DETACH-NOT-KILL, by construction rather than by discipline.
    //
    // An adopted session's wrapper is an ordinary session on OUR socket whose
    // pane runs `tmux attach` (or `docker exec …`/`ssh …` then attach) against a
    // FOREIGN server. Killing the wrapper kills our attach client, which is a
    // DETACH on the foreign side; the human's session keeps running, and our
    // grouped view session self-destroys via `destroy-unattached on`.
    //
    // The guard below is a formality more than a fence: `this.tmux()` only ever
    // addresses our own socket, so no code path here CAN reach the foreign
    // server. It is written out anyway so the intent survives future edits, the
    // same way the non-owned-remote early return does.
    if (session.adopt) {
      console.log(`[TmuxManager] DETACH (adopted): tearing down wrapper only for ${session.muxName}`);
      // A `docker exec` survives its client, so the in-container view would stay
      // attached forever and leak. Best-effort, and it can only reach OUR view.
      // See buildForeignDockerViewKillCommand for why local/remote need nothing.
      // Fire and forget like the owned docker branch below: a daemon that stopped
      // answering must not hold the event loop for the whole timeout.
      if (session.adopt.location === 'docker' && session.adopt.docker) {
        try {
          exec(
            buildForeignDockerViewKillCommand({
              dockerBase: buildDockerBaseArgs(session.adopt.docker).join(' '),
              containerName: session.adopt.docker.containerName,
              socketPath: session.adopt.socketPath,
              viewSession: session.adopt.viewSession || foreignViewSessionName(sessionId),
            }),
            { timeout: EXEC_TIMEOUT_MS },
            () => {}
          );
        } catch {
          // Best-effort: the container may be gone, or the view already collected.
        }
      }
      if (isValidMuxName(session.muxName)) {
        try {
          await execAsync(`${this.tmux()} kill-session -t "${session.muxName}" 2>/dev/null`, {
            timeout: EXEC_TIMEOUT_MS,
          });
        } catch {
          // Wrapper may already be gone.
        }
      }
      this.lastPaneCount.delete(session.muxName);
      this.clearPaneExit(session.muxName);
      this.sessions.delete(sessionId);
      this.clearRemoteReconnectState(sessionId);
      this.saveSessions();
      this.emit('sessionKilled', { sessionId });
      return true;
    }

    if (session.remote && session.remote.owned === false) {
      console.log(`[TmuxManager] DETACH (non-owned remote): tearing down local pane only for ${session.muxName}`);
      if (isValidMuxName(session.muxName)) {
        try {
          // Local socket only — detaches the remote session by killing the local ssh pane.
          await execAsync(`${this.tmux()} kill-session -t "${session.muxName}" 2>/dev/null`, {
            timeout: EXEC_TIMEOUT_MS,
          });
        } catch {
          // Local pane may already be gone.
        }
      }
      this.lastPaneCount.delete(session.muxName);
      this.clearPaneExit(session.muxName);
      this.sessions.delete(sessionId);
      this.clearRemoteReconnectState(sessionId);
      this.saveSessions();
      this.emit('sessionKilled', { sessionId });
      return true;
    }

    // Get current PID (may have changed). A dead pane has no process left to
    // signal, and the pid on the record is the one that exited, which the OS may
    // since have handed to an unrelated process: walking its tree or signalling
    // it could kill that. tmux 3.8 prints no pid for a dead pane, so without this
    // check the fallback below would pick that stale pid every time. Only the
    // kill-session below runs for it. A blank pid with `#{pane_dead}` still 0
    // (tmux 3.8, pty closed, exit not collected yet) keeps the fallback: tmux
    // has not reaped the pane's process yet. That holds when the recorded pid is
    // the one the pane was started with; a hand-run `respawn-pane` breaks it.
    // A pid of 0 is no pid either: tmux prints it for an empty active pane
    // (`split-window ''`) before 3.8, beside a session's running agent, so
    // `||` falls back to the recorded pid as master always did. Nothing is
    // ever signalled for 0 or 1 (isSignalablePid): then only tmux is asked to
    // close the session.
    const pane = await this.readPaneForKill(session.muxName);
    const candidatePid = pane.dead ? null : pane.pid || session.pid;
    const currentPid = candidatePid !== null && isSignalablePid(candidatePid) ? candidatePid : null;

    console.log(
      currentPid !== null
        ? `[TmuxManager] Killing session ${session.muxName} (PID ${currentPid})`
        : pane.dead
          ? `[TmuxManager] Killing session ${session.muxName} (pane dead, PID ${session.pid} not signalled)`
          : `[TmuxManager] Killing session ${session.muxName} (no usable pid, recorded ${session.pid}, nothing signalled)`
    );

    const allPids: number[] = [];
    if (currentPid !== null) await this.killPaneProcessTree(session.mode, currentPid, allPids);

    // Strategy 3: Kill tmux session by name (guard the name before it reaches the shell).
    // Async: tmux takes tens of ms to tear a session down, and execSync held the
    // whole server for that long on every close.
    if (isValidMuxName(session.muxName)) {
      try {
        await execAsync(`${this.tmux()} kill-session -t "${session.muxName}" 2>/dev/null`, {
          timeout: EXEC_TIMEOUT_MS,
        });
      } catch {
        // Session may already be dead
      }
    }

    // Strategy 3b: Remote sessions run a DURABLE tmux server on the remote host
    // (survives ssh drops), so killing only the local ssh wrapper above would
    // orphan the remote agent forever. Fire a best-effort `ssh … tmux kill-session`
    // — fire-and-forget so it NEVER blocks or throws the local kill (bounded by the
    // shared ConnectTimeout on an unreachable host).
    if (session.remote) {
      try {
        const remoteKillCmd = buildRemoteKillCommand({ remote: session.remote, sessionId });
        exec(remoteKillCmd, { timeout: EXEC_TIMEOUT_MS }, () => {});
      } catch {
        // Best-effort — a failure here must not affect the local kill result.
      }
    }

    // Strategy 3c: Docker sessions run a DURABLE in-container tmux session. Kill
    // ONLY this session's in-container tmux session (best-effort). The container is
    // PER-CASE and shared by the case's other sessions, so we deliberately do NOT
    // `docker stop` it here — stopping/removing is an explicit teardown/case-delete.
    if (session.docker && !IS_TEST_MODE) {
      try {
        exec(buildDockerKillCommand({ docker: session.docker, sessionId }), { timeout: EXEC_TIMEOUT_MS }, () => {});
      } catch {
        // Best-effort — never affects the local kill result.
      }
    }

    // Strategy 4: Direct kill by PID as final fallback
    if (currentPid !== null && this.isProcessAlive(currentPid)) {
      try {
        this.signalProcess(currentPid, 'SIGKILL');
      } catch {
        // Already dead
      }
    }

    // Verify all processes are dead
    const allDead = await this.verifyProcessesDead(allPids, KILL_VERIFY_TIMEOUT_MS);
    if (!allDead) {
      console.error(`[TmuxManager] Warning: Some processes may still be alive for session ${session.muxName}`);
    }

    this.lastPaneCount.delete(session.muxName);
    this.clearPaneExit(session.muxName);
    this.sessions.delete(sessionId);
    this.clearRemoteReconnectState(sessionId);
    this.saveSessions();
    this.emit('sessionKilled', { sessionId });

    return true;
  }

  /**
   * Reconcile tracked sessions with actual running tmux sessions.
   */
  async reconcileSessions(): Promise<{ alive: string[]; dead: string[]; discovered: string[] }> {
    // TEST MODE: Return all registered sessions as alive, never discover real ones
    if (IS_TEST_MODE) {
      return {
        alive: Array.from(this.sessions.keys()),
        dead: [],
        discovered: [],
      };
    }

    const alive: string[] = [];
    const dead: string[] = [];
    const discovered: string[] = [];

    // Single batched query against the one socket ConclaveHub owns. With a single
    // socket a session's location is a constant, so there is no per-session
    // socket tag to reconcile and no cross-socket ambiguity that could mark a
    // live session dead (the root cause of vanished/duplicate tabs).
    // Every tmux session on the socket, with its pane pid when tmux printed one.
    // A session whose only pane is dead or closing is still listed, with no pid (tmux 3.8
    // blanks it): the session exists, so it must not be reported as gone.
    let active: Map<string, number | undefined>;
    const paneDirs = new Map<string, string>();
    try {
      const output = execSync(`${this.tmux()} list-panes -a -F '${PANE_LIST_FORMAT}' 2>/dev/null || true`, {
        encoding: 'utf-8',
        timeout: EXEC_TIMEOUT_MS,
      });
      // Not trimmed: the directory is the last field, so trimming would cut a
      // trailing space off the last row's path. parsePaneRows skips empty lines.
      const rows = parsePaneRows(output);
      active = new Map();
      for (const row of rows) {
        if (row.pid !== undefined || !active.has(row.sessionName)) active.set(row.sessionName, row.pid);
      }
      // A discovered session's directory, from its first pane with a usable path.
      // The path is admitted only if it passes the same check createSession and
      // respawnPane apply, since it was set by whoever owns the pane, not by us.
      // The launch directory counts as no answer: every pane starts there, and a
      // remote or docker pane never cds out of it, so for such a session it is
      // not the workspace — and a rediscovered record cannot tell it is one.
      for (const row of rows) {
        if (
          row.currentPath &&
          !TMUX_LAUNCH_CWD_SPELLINGS.has(row.currentPath) &&
          !paneDirs.has(row.sessionName) &&
          isValidPath(row.currentPath)
        ) {
          paneDirs.set(row.sessionName, row.currentPath);
        }
      }
      // The same read answers both questions, so recovery starts with a pane-exit
      // reading rather than waiting for the first stats tick — which may never
      // come, since the collector only starts when boot found a live session.
      if (rows.length > 0) {
        this.applyPaneExits(derivePaneExits(rows, Date.now()));
      }
    } catch (err) {
      console.error('[TmuxManager] Failed to list tmux panes:', err);
      active = new Map();
    }

    // Sessions that survived an upgrade may sit on a server whose prefix table was never
    // reduced (createSession does it for new ones), so cover them at boot too. Only with
    // panes listed: on an empty socket `list-keys` spins up a throwaway server instead.
    if (active.size > 0) restrictTmuxPrefixTable(this.tmux());

    // Check tracked sessions against the live pane list.
    for (const [sessionId, session] of this.sessions) {
      if (active.has(session.muxName)) {
        alive.push(sessionId);
        // No pid is a dead or closing pane (tmux 3.8 blanks it once the pty
        // closes): keep the last one known, which is what tmux itself reported
        // for such a pane before 3.8.
        const pid = active.get(session.muxName);
        if (pid !== undefined && pid !== session.pid) session.pid = pid;
      } else {
        dead.push(sessionId);
        this.sessions.delete(sessionId);
        this.clearPaneExit(session.muxName);
        this.clearRemoteReconnectState(sessionId);
        this.emit('sessionDied', { sessionId });
      }
    }

    // Discover untracked conclavehub/claudeman sessions on our socket. Dedup by
    // muxName (globally unique) so a name we already track never spawns a
    // second "Restored:" entry.
    const knownMuxNames = new Set<string>();
    for (const session of this.sessions.values()) {
      knownMuxNames.add(session.muxName);
    }

    for (const [sessionName, pid] of active) {
      if (!/^(?:conclavehub|claudeman)-/.test(sessionName)) continue;
      // A session with no live pane has no pid to record, and a made-up one would
      // reach killSession()'s process-tree walk. Left undiscovered, as before.
      if (pid === undefined) continue;
      // Only admit names that pass the safe-name pattern. A foreign process on the
      // shared `tmux -L conclavehub` socket could create a `conclavehub-…` session whose name
      // contains shell metacharacters; rejecting it here keeps it out of this.sessions
      // and away from the name-interpolating tmux call sites (M1).
      if (!isValidMuxName(sessionName)) {
        console.warn(`[TmuxManager] Skipping discovered tmux session with unsafe name: ${sessionName}`);
        continue;
      }
      if (knownMuxNames.has(sessionName)) continue;

      const fragment = sessionName.replace(/^(?:conclavehub|claudeman)-/, '');
      const sessionId = `restored-${fragment}`;
      const session: MuxSession = {
        sessionId,
        muxName: sessionName,
        pid,
        createdAt: Date.now(),
        // Where the pane actually works, when tmux said; the server's cwd is only a fallback.
        workingDir: paneDirs.get(sessionName) ?? process.cwd(),
        mode: 'claude',
        attached: false,
        name: `Restored: ${sessionName}`,
        // Every field above except the name, the pid and, when tmux reported a
        // usable one, the directory is a guess: this record
        // was rebuilt from the socket because ConclaveHub's own bookkeeping did not
        // have it. The synthetic id also cannot find the session's state.json
        // entry, so a remote or docker session rediscovered this way arrives
        // looking local. Consumers that would be wrong about such a session
        // read this flag and fail closed — see `Session.paneExitApplies`.
        discovered: true,
      };
      this.sessions.set(sessionId, session);
      knownMuxNames.add(sessionName);
      discovered.push(sessionId);
      console.log(`[TmuxManager] Discovered unknown tmux session: ${sessionName} (PID ${pid})`);
    }

    if (dead.length > 0 || discovered.length > 0) {
      this.saveSessions();
    }

    return { alive, dead, discovered };
  }

  async getProcessStats(sessionId: string): Promise<ProcessStats | null> {
    if (IS_TEST_MODE) return { memoryMB: 0, cpuPercent: 0, childCount: 0, updatedAt: Date.now() };

    const session = this.sessions.get(sessionId);
    if (!session) {
      return null;
    }

    try {
      const psOutput = (
        await execAsync(`ps -o rss=,pcpu= -p ${session.pid} 2>/dev/null || echo "0 0"`, {
          encoding: 'utf-8',
          timeout: EXEC_TIMEOUT_MS,
        })
      ).stdout.trim();

      const [rss, cpu] = psOutput.split(/\s+/).map((x) => parseFloat(x) || 0);

      // From the shared snapshot: this runs per session on every stats tick, and a
      // pgrep per session was a fork per session per interval.
      let childCount = 0;
      try {
        childCount = (this.childrenByParent().get(session.pid) ?? []).length;
      } catch {
        // No children or snapshot unavailable
      }

      return {
        memoryMB: Math.round((rss / 1024) * 10) / 10,
        cpuPercent: Math.round(cpu * 10) / 10,
        childCount,
        updatedAt: Date.now(),
      };
    } catch {
      return null;
    }
  }

  async getSessionsWithStats(): Promise<MuxSessionWithStats[]> {
    if (IS_TEST_MODE) {
      return Array.from(this.sessions.values()).map((s) => ({
        ...s,
        stats: { memoryMB: 0, cpuPercent: 0, childCount: 0, updatedAt: Date.now() },
      }));
    }

    const sessions = Array.from(this.sessions.values());
    if (sessions.length === 0) {
      return [];
    }

    const sessionPids = sessions.map((s) => s.pid);
    const statsMap = new Map<number, ProcessStats>();

    try {
      // Step 1: Get descendant PIDs
      const descendantMap = new Map<number, number[]>();

      // Derived from the ONE snapshot instead of a shell loop that forks a pgrep
      // per session — the shape that turned into a fork storm under load.
      const byParent = this.childrenByParent();
      const childLines = sessionPids.map((p) => `${p}:${(byParent.get(p) ?? []).join(',')}`).join('\n');

      for (const line of childLines.split('\n')) {
        const [pidStr, childrenStr] = line.split(':');
        const sessionPid = parseInt(pidStr, 10);
        if (!Number.isNaN(sessionPid)) {
          const children = (childrenStr || '')
            .split(',')
            .map((s) => parseInt(s.trim(), 10))
            .filter((n) => !Number.isNaN(n) && n > 0);
          descendantMap.set(sessionPid, children);
        }
      }

      // Step 2: Collect all PIDs
      const allPids = new Set<number>(sessionPids);
      for (const children of descendantMap.values()) {
        for (const child of children) {
          allPids.add(child);
        }
      }

      // Step 3: Single ps call
      const pidArray = Array.from(allPids);
      if (pidArray.length > 0) {
        const psOutput = (
          await execAsync(`ps -o pid=,rss=,pcpu= -p ${pidArray.join(',')} 2>/dev/null || true`, {
            encoding: 'utf-8',
            timeout: EXEC_TIMEOUT_MS,
          })
        ).stdout.trim();

        const processStats = new Map<number, { rss: number; cpu: number }>();
        for (const line of psOutput.split('\n')) {
          const parts = line.trim().split(/\s+/);
          if (parts.length >= 3) {
            const pid = parseInt(parts[0], 10);
            const rss = parseFloat(parts[1]) || 0;
            const cpu = parseFloat(parts[2]) || 0;
            if (!Number.isNaN(pid)) {
              processStats.set(pid, { rss, cpu });
            }
          }
        }

        // Step 4: Aggregate stats
        for (const sessionPid of sessionPids) {
          const children = descendantMap.get(sessionPid) || [];
          const sessionStats = processStats.get(sessionPid) || { rss: 0, cpu: 0 };

          let totalRss = sessionStats.rss;
          let totalCpu = sessionStats.cpu;

          for (const childPid of children) {
            const childStats = processStats.get(childPid);
            if (childStats) {
              totalRss += childStats.rss;
              totalCpu += childStats.cpu;
            }
          }

          statsMap.set(sessionPid, {
            memoryMB: Math.round((totalRss / 1024) * 10) / 10,
            cpuPercent: Math.round(totalCpu * 10) / 10,
            childCount: children.length,
            updatedAt: Date.now(),
          });
        }
      }
    } catch {
      // Fall back to individual queries
      const statsPromises = sessions.map((session) => this.getProcessStats(session.sessionId));
      const results = await Promise.allSettled(statsPromises);
      return sessions.map((session, i) => ({
        ...session,
        stats: results[i].status === 'fulfilled' ? (results[i].value ?? undefined) : undefined,
      }));
    }

    return sessions.map((session) => ({
      ...session,
      stats: statsMap.get(session.pid) || undefined,
    }));
  }

  /**
   * The directory the session's pane was in at the last authoritative pane
   * read, or `undefined` when unknown. Costs nothing: it reads the map the
   * pane-exit watcher's batched `list-panes -a` fills, so no tmux call is made
   * per click. A failed or empty read keeps the previous answers, and so does
   * a blank `#{pane_current_path}` on a single-pane session. After a successful
   * read, `undefined` means that read listed no single directory for the
   * session: it was split into several panes or is no longer on the socket.
   */
  getPaneCurrentPath(muxName: string): string | undefined {
    return this.paneCurrentPaths.get(muxName);
  }

  /**
   * What the last pane read saw of this tmux session's agent. `undefined` is
   * the UNKNOWN answer and must never be rendered as "alive": it covers a pane
   * that is running, a tmux session that no longer exists, a probe that failed,
   * and every poll that has not run yet. See {@link PaneExit}.
   */
  getPaneExit(muxName: string): PaneExit | undefined {
    return this.paneExits.get(muxName)?.exit;
  }

  /**
   * How many authoritative pane reads have agreed on the exit that
   * {@link getPaneExit} reports, or 0 when it reports none. A new observation
   * starts at 1, and every later read that sees the same pane with the same
   * status and signal adds one.
   */
  getPaneExitReadCount(muxName: string): number {
    return this.paneExits.get(muxName)?.reads ?? 0;
  }

  /**
   * Re-read every pane on the socket and refresh {@link paneExits}. ONE batched
   * `tmux list-panes -a` answers for every session at once, which is why this
   * polls rather than probing per session.
   *
   * A failed or empty probe leaves the previous answers ALONE rather than
   * clearing them, because the two cannot be told apart: the command ends in
   * `|| true`, so a tmux that errored and a socket with genuinely no panes both
   * arrive as empty output. Treating that as "tmux did not answer" is the
   * conservative reading — clearing on it would turn a transient failure into a
   * silent retraction of a death ConclaveHub had already observed, and the cost of
   * being wrong the other way is one stale entry for a socket that no longer
   * has the pane. A NON-empty read is different: `list-panes -a` lists
   * every pane on the socket, so it is authoritative and {@link applyPaneExits}
   * prunes against it.
   *
   * Two guards keep a slow read from undoing a fast one. A read already in
   * flight suppresses the next poll, and a read that started before a
   * {@link clearPaneExit} is discarded when it lands.
   *
   * A third guard skips the read entirely while no session on this manager
   * could produce an answer ({@link hasObservablePaneSession}). Skipping
   * retracts nothing, for the same reason a failed read does not: the map
   * still holds what the last real read saw, and every path that puts a new
   * command in a pane calls {@link clearPaneExit} itself.
   */
  async refreshPaneExits(now: number = Date.now()): Promise<void> {
    // Nothing on this socket could answer, so do not read tmux to find that
    // out. See `hasObservablePaneSession`: the watcher above still ticks.
    if (!hasObservablePaneSession(this.sessions.values())) return;
    if (this.paneExitReadInFlight) return;

    const generation = this.paneExitGeneration;
    this.paneExitReadInFlight = true;
    let rows: PaneRow[];
    try {
      rows = await this.readPaneRows();
    } finally {
      this.paneExitReadInFlight = false;
    }
    if (rows.length === 0) return;
    // The directory reading rides the same read. It is applied before the
    // generation check below: a respawn invalidates an exit observation, but the
    // pane's directory at read time is still the best answer there is. A blank
    // field on a single-pane session carries the previous answer forward.
    this.paneCurrentPaths = derivePaneCurrentPaths(rows, this.paneCurrentPaths);
    // A pane was respawned or killed while this read was out, so what it saw is
    // already history. Dropping it is what stops a freshly respawned pane from
    // being republished as exited.
    if (generation !== this.paneExitGeneration) return;

    this.applyPaneExits(derivePaneExits(rows, now));
  }

  /**
   * Read every pane on the socket. The ONLY part of the pane-exit watcher that
   * touches tmux, which is what lets a test subclass drive the guards in
   * {@link refreshPaneExits} — the in-flight suppression, the generation
   * check, the empty-read retraction rule and the read gate — against rows it
   * chooses. Split out for the reason `runRemoteReconnectTick` is: a guard no
   * test can reach is a guard that can be deleted without anything failing.
   *
   * A failed read answers with NO rows, which the caller treats as "tmux did
   * not answer" and which therefore retracts nothing.
   */
  protected async readPaneRows(): Promise<PaneRow[]> {
    // The test-mode gate lives HERE rather than at the top of the tick, so that
    // what tests cannot do is spawn a process, not exercise the bookkeeping.
    if (IS_TEST_MODE) return [];
    try {
      // execAsync, not execSync: this runs on a 2000 ms timer, and a synchronous
      // exec freezes the port while the process stays alive (see the
      // event-loop-monitor note in CLAUDE.md). The three `isPaneDead()` callers
      // stay synchronous because each is answering one request right then.
      const { stdout } = await execAsync(`${this.tmux()} list-panes -a -F '${PANE_LIST_FORMAT}' 2>/dev/null || true`, {
        encoding: 'utf-8',
        timeout: EXEC_TIMEOUT_MS,
      });
      return parsePaneRows(stdout.trim());
    } catch (err) {
      console.error('[TmuxManager] Failed to read pane exit state:', err);
      return [];
    }
  }

  /**
   * Fold one authoritative observation into {@link paneExits}. Split out from
   * the tmux call so the merge rules are unit-testable.
   *
   * `observed` comes from a read of EVERY pane on the socket, so a session
   * missing from it has no exit to report and its entry goes. That is what
   * keeps the map from growing without bound as tmux sessions come and go
   * outside `killSession()`. Only the caller may decide a read is authoritative:
   * a failed or empty one never reaches here.
   *
   * An entry keeps the `at` of the FIRST read that saw that exit, so the stamp
   * says when the agent was found gone rather than when the last poll ran. A
   * changed status, a changed signal, a different pane pid or a different exit
   * time all start a new observation — the pid and the time are what catch a
   * second command in the same pane that happened to exit the same way (the
   * time alone on tmux 3.8, which blanks a dead pane's pid). `#{pane_dead_time}`
   * is stamped to the second, so two exits with the same status in the same
   * second read as one there.
   *
   * The same rule decides the read count: a repeat of the stored exit adds one,
   * and anything that starts a new observation starts the count again at 1.
   */
  applyPaneExits(observed: Map<string, PaneExitObservation>): void {
    for (const muxName of [...this.paneExits.keys()]) {
      if (!observed.has(muxName)) this.paneExits.delete(muxName);
    }
    for (const [muxName, next] of observed) {
      const prev = this.paneExits.get(muxName);
      const sameExit =
        prev !== undefined &&
        prev.panePid === next.panePid &&
        prev.deadTime === next.deadTime &&
        prev.exit.status === next.exit.status &&
        prev.exit.signal === next.exit.signal;
      this.paneExits.set(muxName, sameExit ? { ...prev, reads: prev.reads + 1 } : { ...next, reads: 1 });
    }
  }

  /**
   * Forget a session's exit observation, e.g. once its pane has been respawned.
   * Also invalidates any read already in flight, so the answer this retracts
   * cannot be written back a moment later.
   */
  clearPaneExit(muxName: string): void {
    this.paneExits.delete(muxName);
    this.paneExitGeneration++;
  }

  /**
   * Poll for exited agents, on the manager's own interval.
   *
   * Deliberately NOT part of `startStatsCollection()`. That collector is armed
   * when the browser opens the Monitor panel and DISARMED when it closes it
   * (`panels-ui.js`), and it is skipped at boot entirely when no session was
   * recovered — so riding it would leave a session created on a freshly booted
   * server reporting nothing at all, and would let one browser turn exit
   * detection off for every other. Started unconditionally, like the mouse-mode
   * sync and the remote-reconnect watcher below.
   *
   * The `paneExitsUpdated` event is internal to the server; nothing here adds an
   * SSE event, and the field reaches the browser on `session:updated`.
   */
  startPaneExitWatcher(intervalMs: number = DEFAULT_PANE_EXIT_INTERVAL_MS): void {
    if (this.paneExitInterval) {
      clearInterval(this.paneExitInterval);
    }
    this.paneExitInterval = setInterval(() => {
      // No IS_TEST_MODE guard: `readPaneRows()` is the only thing that would
      // spawn a process and it refuses under test, so a test can drive this
      // whole loop with fake timers instead of being locked out of it.
      void this.refreshPaneExits()
        .then(() => this.emit('paneExitsUpdated'))
        .catch((err) => console.error('[TmuxManager] Pane exit watcher error:', err));
    }, intervalMs);
  }

  stopPaneExitWatcher(): void {
    if (this.paneExitInterval) {
      clearInterval(this.paneExitInterval);
      this.paneExitInterval = null;
    }
  }

  /**
   * Start periodic mouse mode sync for all tracked sessions.
   * Polls pane counts every 5s and toggles mouse on/off as needed.
   * Polls every 5s. On pane count change, toggles mouse on (>1 pane) or off (1 pane).
   * If enableMouseMode/disableMouseMode fails, lastPaneCount is NOT updated so it retries next poll.
   */
  startMouseModeSync(intervalMs: number = 5000): void {
    if (this.mouseSyncInterval) {
      clearInterval(this.mouseSyncInterval);
    }

    this.mouseSyncInterval = setInterval(async () => {
      if (IS_TEST_MODE) return;

      for (const session of this.sessions.values()) {
        const panes = await this.listPanes(session.muxName);
        const count = panes.length;
        if (count === 0) continue;

        const prev = this.lastPaneCount.get(session.muxName);
        if (prev === count) continue;

        // Pane count changed — toggle mouse mode
        if (count > 1) {
          if (await this.enableMouseMode(session.muxName)) {
            this.lastPaneCount.set(session.muxName, count);
          }
          // If enableMouseMode fails, DON'T update lastPaneCount — retry next poll
        } else {
          if (await this.disableMouseMode(session.muxName)) {
            this.lastPaneCount.set(session.muxName, count);
          }
        }
      }
    }, intervalMs);
  }

  stopMouseModeSync(): void {
    if (this.mouseSyncInterval) {
      clearInterval(this.mouseSyncInterval);
      this.mouseSyncInterval = null;
    }
    this.lastPaneCount.clear();
  }

  // ── COD-108 remote-session auto-reconnect watcher ─────────────────────────

  /**
   * Start the remote-reconnect watcher (COD-108). Each tick, for every tracked
   * session with `session.remote` whose local pane is DEAD, not intentionally
   * guarded, and within its backoff budget, emit `remoteSessionDropped` so the
   * session owner reattaches (re-running the idempotent remote command rejoins
   * the durable remote tmux session). After the attempt cap, emit
   * `remoteReconnectExhausted` once and go quiet.
   *
   * No-op tick body under `IS_TEST_MODE` (mirrors `startMouseModeSync`): tests
   * drive the logic deterministically via {@link runRemoteReconnectTick}.
   */
  startRemoteReconnectWatcher(intervalMs: number = DEFAULT_REMOTE_RECONNECT_INTERVAL_MS): void {
    if (this.remoteReconnectInterval) {
      clearInterval(this.remoteReconnectInterval);
    }
    this.remoteReconnectInterval = setInterval(() => {
      if (IS_TEST_MODE) return;
      try {
        this.runRemoteReconnectTick(Date.now(), isRemoteAutoReconnectEnabled());
      } catch (err) {
        console.error('[TmuxManager] Remote reconnect watcher error:', err);
      }
      void this.detachEndedAdoptedAttaches().catch((err) => {
        console.error('[TmuxManager] Adopted attach watcher error:', err);
      });
    }, intervalMs);
  }

  /**
   * Let go of a wrapper whose pane died (#510). That pane holds the attach to someone
   * else's tmux session, so it dies when that session ends, the transport drops or the
   * view gets detached, and `paneExit` rightly reports none of them. But `remain-on-exit`
   * keeps ConclaveHub's own tmux client on the dead pane, so the tab kept its pid and `busy`,
   * input went nowhere and both attach routes refused it.
   *
   * Detaching that client is an ordinary PTY exit with status 0: the pid goes null, the tab
   * stays open, and selecting it starts the wrapper again, which joins the target if it is
   * back and otherwise prints that it is gone. Only ConclaveHub's own socket is touched.
   */
  async detachEndedAdoptedAttaches(): Promise<void> {
    const adopted = new Set<string>();
    for (const session of this.sessions.values()) {
      if (session.adopt) adopted.add(session.muxName);
    }
    if (adopted.size === 0) return;
    for (const muxName of endedAdoptedAttaches(await this.readAttachRows(), adopted)) {
      await this.detachClients(muxName);
    }
  }

  /** Rows for {@link endedAdoptedAttaches}. Empty when tmux did not answer. */
  protected async readAttachRows(): Promise<string> {
    if (IS_TEST_MODE) return '';
    const format = '#{pane_dead} #{session_attached} #{session_name}';
    const { stdout } = await execAsync(`${this.tmux()} list-panes -a -F '${format}' 2>/dev/null || true`, {
      encoding: 'utf-8',
      timeout: EXEC_TIMEOUT_MS,
    });
    return stdout;
  }

  /** Detach every tmux client from one of ConclaveHub's own sessions. */
  protected async detachClients(muxName: string): Promise<void> {
    if (IS_TEST_MODE || !isValidMuxName(muxName)) return;
    await execAsync(`${this.tmux()} detach-client -s "${muxName}"`, { timeout: EXEC_TIMEOUT_MS });
  }

  stopRemoteReconnectWatcher(): void {
    if (this.remoteReconnectInterval) {
      clearInterval(this.remoteReconnectInterval);
      this.remoteReconnectInterval = null;
    }
  }

  /**
   * Run ONE watcher tick. Extracted (and given an injected `now`/`enabled`) so
   * the reconnect logic is deterministically testable even though the live
   * `setInterval` body no-ops under test mode. For each remote session it
   * applies the pure {@link decideReconnect} decision and translates the result
   * into events + backoff/state transitions. Public for tests + the watcher.
   */
  /**
   * Refresh the cached remote-tmux liveness for a session whose pane is dead.
   * Fire-and-forget (async, not awaited by the sync tick): the probe is a slow
   * ssh round-trip, so it must not block the 5s watcher interval. On success it
   * writes the cached result; the NEXT tick then makes the revive decision with
   * fresh data. A clean exit makes the remote tmux session vanish, so the probe
   * resolves false and the watcher stops reviving it (2026-08-29).
   */
  private async refreshRemoteAlive(session: MuxSession): Promise<void> {
    if (!session.remote) return;
    if (this.remoteAliveInFlight.has(session.sessionId)) return;
    this.remoteAliveInFlight.add(session.sessionId);
    const remoteName = session.remote.remoteSessionName || remoteTmuxSessionName(session.sessionId);
    try {
      const alive = await remoteTmuxSessionAlive(session.remote, remoteName);
      this.remoteAliveCache.set(session.sessionId, alive);
    } catch {
      this.remoteAliveCache.set(session.sessionId, undefined);
    } finally {
      this.remoteAliveInFlight.delete(session.sessionId);
    }
  }

  runRemoteReconnectTick(now: number, enabled: boolean): void {
    for (const session of this.sessions.values()) {
      if (!session.remote) continue;
      const sessionId = session.sessionId;
      const state = this.reconnectState.get(sessionId);
      // Only probe when the pane is actually dead — otherwise the ssh round-trip
      // would run every 5s for every healthy remote session. The cache is
      // refreshed lazily so a clean exit (remote tmux gone) flips it to false
      // on the next tick and stops the auto-revive.
      const paneDead = this.isPaneDead(session.muxName);
      if (!paneDead) {
        // A live pane makes whatever the probe last said STALE, so forget it:
        // after a successful reattach (or a manual restart) the next dead pane
        // must be probed afresh. A cached `true` from the transport drop would
        // otherwise revive a later CLEAN exit, the exact bug this cache exists
        // to prevent, and a cached `false` from a clean exit would leave a
        // manually restarted session with auto-reconnect permanently off.
        this.remoteAliveCache.delete(sessionId);
      } else if (this.remoteAliveCache.get(sessionId) === undefined) {
        void this.refreshRemoteAlive(session);
      }
      const action = decideReconnect({
        session: {
          sessionId,
          isRemote: true,
          paneDead,
          remoteAlive: this.remoteAliveCache.get(sessionId),
        },
        state,
        guarded: this.reconnectGuard.has(sessionId),
        enabled,
        now,
      });

      if (action.kind === 'emit') {
        const base = state ?? freshReconnectState();
        // Mark in-flight + advance backoff BEFORE emitting so a re-entrant tick
        // (or a synchronous listener) can never stack a second reconnect.
        this.reconnectState.set(sessionId, { ...advanceBackoff(base, now), inFlight: true });
        this.emit('remoteSessionDropped', { sessionId, attempt: action.attempt });
      } else if (action.kind === 'exhaust') {
        const base = state ?? freshReconnectState();
        if (!base.exhaustedEmitted) {
          this.reconnectState.set(sessionId, { ...base, exhausted: true, exhaustedEmitted: true });
          this.emit('remoteReconnectExhausted', { sessionId });
        }
      }
      // 'skip' → nothing to do.
    }
  }

  /**
   * Tell the watcher a reattach attempt for `sessionId` finished. On success,
   * reset the backoff so the session is healthy again; on failure, just clear
   * the in-flight flag so the next due tick can retry under the existing
   * backoff schedule. Called by the session owner after `respawnPane`.
   */
  noteRemoteReconnect(sessionId: string, success: boolean): void {
    if (success) {
      this.reconnectState.set(sessionId, resetReconnectState());
      return;
    }
    const state = this.reconnectState.get(sessionId);
    if (state) this.reconnectState.set(sessionId, { ...state, inFlight: false });
  }

  /**
   * Exclude a session from auto-reconnect (intentional teardown). Adds it to the
   * guard set and drops any backoff state so a closed/killed tab — especially a
   * non-owned remote DETACH — is never auto-revived. Idempotent.
   */
  guardRemoteReconnect(sessionId: string): void {
    this.reconnectGuard.add(sessionId);
    this.reconnectState.delete(sessionId);
    this.remoteAliveCache.delete(sessionId);
    this.remoteAliveInFlight.delete(sessionId);
  }

  /** Clear all per-session reconnect + guard state (e.g. when a session is removed). */
  clearRemoteReconnectState(sessionId: string): void {
    this.reconnectState.delete(sessionId);
    this.reconnectGuard.delete(sessionId);
    this.remoteAliveCache.delete(sessionId);
    this.remoteAliveInFlight.delete(sessionId);
  }

  destroy(): void {
    this.stopStatsCollection();
    this.stopPaneExitWatcher();
    this.paneExits.clear();
    this.stopMouseModeSync();
    this.stopRemoteReconnectWatcher();
    this.reconnectState.clear();
    this.reconnectGuard.clear();
    this.remoteAliveCache.clear();
    this.remoteAliveInFlight.clear();
  }

  /**
   * Apply a tmux history limit. tmux 3.7+ safely targets tracked live sessions;
   * older releases can only change the global default for future panes. Invalid
   * limits fall back to the default.
   */
  async setHistoryLimit(limit: number): Promise<void> {
    const safeLimit = Number.isSafeInteger(limit) && limit > 0 ? Math.trunc(limit) : DEFAULT_TMUX_HISTORY_LIMIT;

    if (IS_TEST_MODE) {
      return;
    }

    if (this.supportsLiveHistoryResize()) {
      const updates = Array.from(this.sessions.values()).map((session) =>
        execAsync(`${this.tmux()} set-option -t ${shellescape(session.muxName)} history-limit ${safeLimit}`, {
          timeout: EXEC_TIMEOUT_MS,
        })
      );
      await Promise.allSettled(updates);
      return;
    }

    await execAsync(`${this.tmux()} set-option -g history-limit ${safeLimit}`, {
      timeout: EXEC_TIMEOUT_MS,
    }).catch(() => {
      // No tmux server yet is fine: legacy createSession sets the same default
      // immediately before it creates the first pane.
    });
  }

  /**
   * Send input directly to a tmux session.
   *
   * - Text followed by `\r` goes in as ONE bracketed paste (buildPasteTextCommands),
   *   so Codex cannot fold the Enter into a paste burst; a single character is typed
   *   with `send-keys -l` instead, so a dialog answer selects (submitsAsKeys)
   * - Single-line text without `\r` is typed literally with `send-keys -l` (no key
   *   interpretation)
   * - A `\n` inside the text is kept (`\r\n` loses only its `\r`), and multi-line text
   *   always goes in as ONE bracketed paste, with or without a following Enter: inside
   *   the paste markers a CLI that enabled bracketed paste receives the line breaks as
   *   pasted text, where typed as keys each one could submit a line on its own
   * - `Enter` key is sent as a SEPARATE tmux invocation after a small delay
   * - Ink (Claude CLI) needs text and Enter split to avoid treating Enter as a newline
   */
  async sendInput(sessionId: string, input: string, options?: { beforeDispatch?: () => boolean }): Promise<boolean> {
    if (options?.beforeDispatch && input !== '\r') return false;
    const session = this.sessions.get(sessionId);
    if (!session) {
      console.error(
        `[TmuxManager] sendInput failed: no session found for ${sessionId}. Known: ${Array.from(this.sessions.keys()).join(', ')}`
      );
      return false;
    }

    // TEST MODE: No-op — don't send input to real tmux sessions. The gate lives in
    // inputRunner() so a test subclass can record what WOULD reach tmux.
    const run = this.inputRunner();
    if (!run) {
      return options?.beforeDispatch?.() ?? true;
    }

    console.log(
      `[TmuxManager] sendInput to ${session.muxName}, input length: ${input.length}, hasCarriageReturn: ${input.includes('\r')}`
    );

    if (!isValidMuxName(session.muxName)) {
      console.error('[TmuxManager] Invalid session name in sendInput:', session.muxName);
      return false;
    }

    try {
      const hasCarriageReturn = input.includes('\r');
      // Leading and trailing blank lines are dropped, so neither `"\nfix it\r"` nor
      // `"  \nfix it\r"` pastes an empty first line (nor `"fix it\n\r"` an empty last
      // one). The leading match ends at a line break, so the first real line keeps its
      // indentation.
      const textPart = input
        .replace(/\r/g, '')
        .replace(/^\s*\n/, '')
        .trimEnd();

      if (textPart && hasCarriageReturn) {
        // Send text first, then Enter as a SEPARATE tmux command after a short delay.
        // Ink (Claude CLI's terminal framework) needs them split — sending both in a
        // single tmux invocation (via \;) causes Ink to interpret Enter as a newline
        // character in the input buffer rather than as form submission. The text goes
        // in as a bracketed paste so Codex cannot fold the Enter into it either
        // (see buildPasteTextCommands). A single character is typed, because a
        // selection dialog ignores a pasted `3` and Enter then confirms the
        // highlighted option (see submitsAsKeys).
        if (submitsAsKeys(textPart)) {
          await run(
            `${this.tmux()} send-keys -t "${session.muxName}" -l -- ${shellescape(escapeTmuxTrailingSemicolon(textPart))}`
          );
        } else {
          await pasteText(run, buildPasteTextCommands(this.tmux(), session.muxName, textPart));
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
        await run(`${this.tmux()} send-keys -t "${session.muxName}" Enter`);
      } else if (textPart.includes('\n')) {
        // Multi-line text, no Enter: pasted, because typed as keys every `\n` would
        // reach the pane as a key the CLI may read as submit. A pane that has not
        // enabled bracketed paste (POSIX sh, macOS /bin/bash 3.2) still gets every line
        // break as a CR, so there every line but the last runs; before line breaks were
        // kept, the joined text was typed and nothing ran.
        await pasteText(run, buildPasteTextCommands(this.tmux(), session.muxName, textPart));
      } else if (textPart) {
        // Text only, no Enter
        await run(
          `${this.tmux()} send-keys -t "${session.muxName}" -l -- ${shellescape(escapeTmuxTrailingSemicolon(textPart))}`
        );
      } else if (hasCarriageReturn) {
        // Enter only: no await between the guard and dispatch.
        if (options?.beforeDispatch && !options.beforeDispatch()) return false;
        await run(`${this.tmux()} send-keys -t "${session.muxName}" Enter`);
      }

      return true;
    } catch (err) {
      console.error('[TmuxManager] Failed to send input:', err);
      return false;
    }
  }

  /**
   * How {@link sendInput} reaches tmux, or null where it must not (vitest). Split
   * out like {@link readPaneRows}: with the test-mode gate at the top of sendInput,
   * no test could see which commands a submit actually sends.
   */
  protected inputRunner(): ((cmd: string) => Promise<unknown>) | null {
    if (IS_TEST_MODE) return null;
    return (cmd) => execAsync(cmd, { timeout: EXEC_TIMEOUT_MS });
  }

  // ========== Pane Methods (for Agent Team teammate panes) ==========

  /**
   * Enable mouse mode for an existing tmux session.
   * Allows clicking to select panes in agent team split-pane layouts.
   * When mouse mode is on, tmux intercepts mouse events (slow selection, no browser copy).
   */
  async enableMouseMode(muxName: string): Promise<boolean> {
    if (IS_TEST_MODE) return true;
    if (!isValidMuxName(muxName)) {
      console.error('[TmuxManager] Invalid session name in enableMouseMode:', muxName);
      return false;
    }

    try {
      await execAsync(`${this.tmux()} set-option -t "${muxName}" mouse on`, {
        encoding: 'utf-8',
        timeout: EXEC_TIMEOUT_MS,
      });
      console.log(`[TmuxManager] Mouse mode ON for ${muxName}`);
      return true;
    } catch (err) {
      console.error(`[TmuxManager] Failed to enable mouse mode for ${muxName}:`, err);
      return false;
    }
  }

  /**
   * Disable mouse mode for an existing tmux session.
   * Restores native xterm.js text selection and browser clipboard copy.
   */
  async disableMouseMode(muxName: string): Promise<boolean> {
    if (IS_TEST_MODE) return true;
    if (!isValidMuxName(muxName)) {
      console.error('[TmuxManager] Invalid session name in disableMouseMode:', muxName);
      return false;
    }

    try {
      await execAsync(`${this.tmux()} set-option -t "${muxName}" mouse off`, {
        encoding: 'utf-8',
        timeout: EXEC_TIMEOUT_MS,
      });
      console.log(`[TmuxManager] Mouse mode OFF for ${muxName}`);
      return true;
    } catch (err) {
      console.error(`[TmuxManager] Failed to disable mouse mode for ${muxName}:`, err);
      return false;
    }
  }

  /**
   * List all panes in a tmux session.
   * Returns structured info for each pane.
   */
  async listPanes(muxName: string): Promise<PaneInfo[]> {
    if (IS_TEST_MODE) return [];
    if (!isValidMuxName(muxName)) {
      console.error('[TmuxManager] Invalid session name in listPanes:', muxName);
      return [];
    }

    try {
      const output = (
        await execAsync(
          `${this.tmux()} list-panes -t "${muxName}" -F '#{pane_id}:#{pane_index}:#{pane_pid}:#{pane_width}:#{pane_height}'`,
          { encoding: 'utf-8', timeout: EXEC_TIMEOUT_MS }
        )
      ).stdout.trim();

      return output
        .split('\n')
        .map((line) => {
          const [paneId, indexStr, pidStr, widthStr, heightStr] = line.split(':');
          return {
            paneId,
            paneIndex: parseInt(indexStr, 10),
            panePid: parseInt(pidStr, 10),
            width: parseInt(widthStr, 10),
            height: parseInt(heightStr, 10),
          };
        })
        .filter((p) => !Number.isNaN(p.paneIndex));
    } catch {
      return [];
    }
  }

  /**
   * Send input to a specific pane within a tmux session.
   * Types the text literally with `send-keys -l`, line breaks stripped, then Enter
   * when the input carried a `\r`. Unlike sendInput(), it neither pastes nor keeps
   * the line breaks of multi-line text.
   */
  sendInputToPane(muxName: string, paneTarget: string, input: string): boolean {
    if (IS_TEST_MODE) return true;
    if (!isValidMuxName(muxName)) {
      console.error('[TmuxManager] Invalid session name in sendInputToPane:', muxName);
      return false;
    }
    if (!SAFE_PANE_TARGET_PATTERN.test(paneTarget)) {
      console.error('[TmuxManager] Invalid pane target:', paneTarget);
      return false;
    }

    // Build target: sessionName.paneId (e.g., "conclavehub-abc12345.%1")
    const target = paneTarget.startsWith('%') ? `${muxName}.${paneTarget}` : `${muxName}.%${paneTarget}`;
    const tmux = this.tmux();

    try {
      const hasCarriageReturn = input.includes('\r');
      const textPart = input.replace(/\r/g, '').replace(/\n/g, '').trimEnd();

      if (textPart && hasCarriageReturn) {
        execSync(
          `${tmux} send-keys -t ${shellescape(target)} -l -- ${shellescape(escapeTmuxTrailingSemicolon(textPart))}`,
          {
            encoding: 'utf-8',
            timeout: EXEC_TIMEOUT_MS,
          }
        );
        execSync(`${tmux} send-keys -t ${shellescape(target)} Enter`, {
          encoding: 'utf-8',
          timeout: EXEC_TIMEOUT_MS,
        });
      } else if (textPart) {
        execSync(
          `${tmux} send-keys -t ${shellescape(target)} -l -- ${shellescape(escapeTmuxTrailingSemicolon(textPart))}`,
          {
            encoding: 'utf-8',
            timeout: EXEC_TIMEOUT_MS,
          }
        );
      } else if (hasCarriageReturn) {
        execSync(`${tmux} send-keys -t ${shellescape(target)} Enter`, {
          encoding: 'utf-8',
          timeout: EXEC_TIMEOUT_MS,
        });
      }

      return true;
    } catch (err) {
      console.error('[TmuxManager] Failed to send input to pane:', err);
      return false;
    }
  }

  /**
   * Capture a pane's text and SGR styles.
   *
   * Two modes:
   * - Visible (default): `capture-pane -p -e` grabs only the on-screen frame,
   *   then `formatPaneSnapshot` repaints each row at its absolute position so
   *   the browser xterm reproduces the live frame. Used for fast tab switches.
   * - Full history (`opts.fullHistory`): `capture-pane -p -e -J -S -<N>` grabs
   *   the tmux scrollback (COD-47, bounded to the configured history limit),
   *   returned as linear scrollback text with SGR codes preserved. Rows are not
   *   repainted at absolute positions — a multi-screen history can't be painted
   *   into a single visible frame — but the capture DOES end with a cursor move
   *   putting the caret back where the pane has it, counted up from the last
   *   replayed row. `-J` re-joins lines hard-wrapped at the pane width so they
   *   reflow in the browser xterm. Used for full page reloads so the user gets
   *   back their scroll history. Returns '' for a pane holding nothing visible,
   *   so the caller keeps whatever history it already had.
   *   Caveat: lines tmux has already evicted past its history-limit are gone.
   */
  /**
   * Plain visible-frame text for the working/idle probe (see `session.ts`).
   *
   * One `capture-pane` and nothing else: no `display-message` cursor query, no
   * repaint reconstruction: this feeds a regex, not a terminal. `styles` adds
   * `-e` for a reader that must tell faint text from typed text (the keep-warm
   * composer check); lines stay `\n`-separated either way. Returns null in tests
   * (no tmux) so callers fall back to their stream heuristics rather than
   * reading an empty screen as "not working".
   */
  capturePaneText(muxName: string, paneTarget?: string, opts?: { styles?: boolean }): string | null {
    if (IS_TEST_MODE) return null;
    const target = resolveTmuxPaneTarget(muxName, paneTarget);
    if (!target) return null;
    try {
      return execSync(`${this.tmux()} capture-pane -p${opts?.styles ? ' -e' : ''} -t ${shellescape(target)}`, {
        encoding: 'utf-8',
        timeout: EXEC_TIMEOUT_MS,
      });
    } catch {
      // A dead/renamed pane is an ordinary outcome here, not an error worth logging
      // on a timer; the caller treats null as "no evidence either way".
      return null;
    }
  }

  capturePaneBuffer(muxName: string, paneTarget?: string, opts?: PaneCaptureOptions): string | null {
    const exec = this.captureRunner();
    if (!exec) return '';
    const target = resolveTmuxPaneTarget(muxName, paneTarget);
    if (!target) {
      console.error('[TmuxManager] Invalid pane target in capturePaneBuffer:', { muxName, paneTarget });
      return null;
    }

    const fullHistory = opts?.fullHistory === true;

    try {
      // `-S -<N>` starts the capture N lines above the visible frame (tmux
      // clamps to the top of history), so tmux never serializes more scrollback
      // than the configured history limit retains.
      const requestedLines = opts?.historyLimitLines;
      const historyLines =
        typeof requestedLines === 'number' && Number.isFinite(requestedLines) && requestedLines > 0
          ? Math.trunc(requestedLines)
          : DEFAULT_TMUX_HISTORY_LIMIT;
      // With a scrollback override this pane's own history is not read at all:
      // `-S 0` starts at the top of the visible frame.
      const scrollbackOverride = fullHistory ? opts?.scrollbackOverride : undefined;
      const captureFlags = !fullHistory
        ? 'capture-pane -p -e'
        : scrollbackOverride !== undefined
          ? 'capture-pane -p -e -J -S 0'
          : `capture-pane -p -e -J -S -${historyLines}`;
      // execSync's default maxBuffer (1MB) kills multi-MB scrollback dumps
      // (ENOBUFS) and would silently degrade full-history capture to the byte
      // buffer for exactly the long sessions it exists for — size it from the
      // consumer's byte cap plus ANSI-overhead slack instead.
      const execOpts: { encoding: 'utf-8'; timeout: number; maxBuffer?: number } = {
        encoding: 'utf-8',
        timeout: EXEC_TIMEOUT_MS,
      };
      if (fullHistory) {
        execOpts.maxBuffer =
          (opts?.maxCaptureBytes ?? DEFAULT_TERMINAL_BUFFER_MAX_BYTES) + FULL_HISTORY_CAPTURE_SLACK_BYTES;
      }
      const cursorQuery = `display-message -p -t ${shellescape(target)} '#{cursor_x} #{cursor_y} #{pane_width} #{pane_height} #{history_size} #{alternate_on}'`;
      const captureCommand = `${this.tmux()} ${captureFlags} -t ${shellescape(target)}`;
      // The visible frame and its caret come from ONE tmux invocation
      // (the capture, `\;`, then the cursor query): tmux runs a command list back to back
      // in its command queue, with no pane output parsed between the two, so the
      // caret belongs to the frame. Two separate calls raced the CLI's repaint: a
      // CLI that redraws its composer a few ms after input arrives (codex) could be
      // captured before the redraw and its caret queried after it, and guarded
      // stage then refused a frame the keys had already reached. Only output that
      // splitFrameAndCursor() cannot split (a last line that is not the query's)
      // falls back to the two separate calls, which is what this always did. A call
      // that THREW (a hung tmux timing out) goes to the catch below like any other
      // capture failure: retrying it would block the event loop for a second timeout
      // on every `GET .../terminal` load.
      const combined = fullHistory
        ? null
        : splitFrameAndCursor(
            exec(`${captureCommand} \\; ${cursorQuery}`, { encoding: 'utf-8', timeout: EXEC_TIMEOUT_MS })
          );
      const rawCapture = joinScrollbackAndFrame(
        scrollbackOverride,
        combined?.frame ?? exec(captureCommand, execOpts),
        scrollbackOverride !== undefined ? opts?.scrollbackOverrideScreen : undefined
      );
      // Query the cursor BEFORE deciding anything else. On the full-history path
      // it settles both how the capture is trimmed and whether a cursor move is
      // appended, and those two have to agree: trailing blank rows are only safe
      // to keep when a move follows to put the caret back above them.
      const geometry = queryPaneCursor(() =>
        combined
          ? combined.cursor
          : exec(`${this.tmux()} ${cursorQuery}`, { encoding: 'utf-8', timeout: EXEC_TIMEOUT_MS })
      );
      // Report the size the pane was really drawing at. The visible-frame path
      // below addresses every row absolutely, so a consumer whose terminal is
      // shorter than this piles the overflow rows onto its last line and loses
      // the rows it overwrote. The full-history path instead ends in a RELATIVE
      // cursor move, which costs it nothing when the two sizes disagree, so the
      // geometry is reported there for diagnosis rather than for repair. Only
      // the caller can see both sizes, so hand it this one.
      if (opts && geometry) opts.capturedGeometry = { cols: geometry.cols, rows: geometry.rows };
      // Same query, no extra tmux call: how much scrollback a full-history pull
      // could return. A pane in the alternate screen (fullscreen claude) holds
      // none, and the partial-history notice must not promise it. A caller that
      // bounded the capture with `historyLimitLines` also reads it to tell
      // whether the bound cut anything.
      if (opts && geometry?.historyLines !== undefined) opts.capturedHistoryLines = geometry.historyLines;
      // A pane in the alternate screen keeps no history (a nested tmux client
      // holds it there), so its capture is one screen however deep it reads.
      if (opts && geometry?.alternateOn !== undefined) opts.capturedAlternateOn = geometry.alternateOn;

      if (fullHistory) {
        // Without geometry there is no cursor move, so fall back to the old trim.
        // Keeping the blank rows here would park the caret at the bottom of the
        // pane with nothing to correct it — worse than not trying at all.
        if (!geometry) {
          const trimmed = rawCapture.replace(/\n+$/g, '');
          return trimmed ? `${normalizeScrollbackEol(trimmed)}\x1b[0m` : '';
        }
        // Take the line terminator off and nothing else. The trailing blank rows
        // that remain are the real bottom of the screen, and the cursor move
        // below counts up from it. tmux joins rows with a bare `\n`; normalize to
        // `\r\n` so a fresh xterm (convertEol:false) starts each replayed line at
        // column 0 instead of staircasing diagonally (COD-138).
        const trimmed = rawCapture.replace(/\n$/, '');
        // An all-blank pane has to keep reading as "nothing to replay". The caller
        // treats an empty string as "capture unavailable" and keeps the byte
        // history; blank rows plus a cursor move are not empty, so without this a
        // blank pane REPLACES that history with a blank screen — the downgrade
        // `_replayWouldShrinkBuffer` exists to refuse, arriving from the server
        // side where that guard cannot see it.
        if (!hasVisibleContent(trimmed)) return '';
        // capture-pane -e can leave the last row's SGR active (e.g. a nested
        // tmux status bar). Hand live output the same default style as a visible
        // snapshot, resetting before the cursor move so its position is kept.
        return `${normalizeScrollbackEol(trimmed)}\x1b[0m${formatCursorRestore(geometry)}`;
      }

      const buffer = rawCapture.replace(/\n+$/g, '');
      if (geometry) return formatPaneSnapshot(buffer.split('\n'), geometry);
      // Cursor query failed or geometry was invalid, so we skip the absolute-
      // positioned snapshot repaint and fall back to the raw capture. Normalize
      // its bare `\n` line endings to `\r\n` so the replay doesn't staircase
      // diagonally in a fresh xterm (COD-138, same reason as the fullHistory path).
      return buffer ? `${normalizeScrollbackEol(buffer)}\x1b[0m` : '';
    } catch (err) {
      // ENOBUFS carries the truncated multi-MB stdout on the error object —
      // log a concise line instead of dumping it into the journal.
      if ((err as NodeJS.ErrnoException)?.code === 'ENOBUFS') {
        console.error('[TmuxManager] Pane capture exceeded maxBuffer (ENOBUFS); falling back to byte history');
      } else {
        console.error('[TmuxManager] Failed to capture pane buffer:', err);
      }
      return null;
    }
  }

  /**
   * How {@link capturePaneBuffer} runs tmux, or null where it must not (vitest).
   * Split out like {@link inputRunner} so a test subclass can count and script the
   * calls a capture makes.
   */
  protected captureRunner():
    | ((cmd: string, opts: { encoding: 'utf-8'; timeout: number; maxBuffer?: number }) => string)
    | null {
    if (IS_TEST_MODE) return null;
    return (cmd, opts) => execSync(cmd, opts);
  }

  /**
   * Capture the active pane for a tmux session.
   *
   * Pane ids are not stable across respawns or restores, so callers should not
   * assume the first pane remains `%0`.
   */
  captureActivePaneBuffer(muxName: string, opts?: PaneCaptureOptions): string | null {
    if (IS_TEST_MODE) return '';
    if (!isValidMuxName(muxName)) {
      console.error('[TmuxManager] Invalid session name in captureActivePaneBuffer:', muxName);
      return null;
    }

    try {
      const output = execSync(`${this.tmux()} list-panes -t ${shellescape(muxName)} -F '#{pane_id}:#{pane_active}'`, {
        encoding: 'utf-8',
        timeout: EXEC_TIMEOUT_MS,
      }).trim();
      const target = resolveActivePaneTarget(output);
      return target ? this.capturePaneBuffer(muxName, target, opts) : null;
    } catch (err) {
      console.error('[TmuxManager] Failed to resolve active pane for capture:', err);
      return null;
    }
  }

  attach(muxName: string, options: MuxAttachOptions): pty.IPty {
    return spawnPtyWithHelperRepair(() =>
      pty.spawn(this.getAttachCommand(), this.getAttachArgs(muxName), {
        name: 'xterm-256color',
        cols: options.cols,
        rows: options.rows,
        cwd: options.cwd,
        env: options.env,
      })
    );
  }

  getAttachCommand(): string {
    return 'tmux';
  }

  getAttachArgs(muxName: string): string[] {
    return ['-L', this.tmuxSocket, 'attach-session', '-t', muxName];
  }

  getWindowSize(muxName: string): { cols: number; rows: number } {
    if (IS_TEST_MODE || !isValidMuxName(muxName)) {
      return { cols: 120, rows: 40 };
    }
    try {
      const sizeStr = execFileSync(
        'tmux',
        ['-L', this.tmuxSocket, 'display', '-t', muxName, '-p', '#{window_width} #{window_height}'],
        {
          timeout: 2000,
          encoding: 'utf8',
        }
      ).trim();
      const [w, h] = sizeStr.split(' ').map(Number);
      if (w > 0 && h > 0) {
        return { cols: w, rows: h };
      }
    } catch {
      /* fall back below */
    }
    return { cols: 120, rows: 40 };
  }

  protected execFileRunner(): ((file: string, args: string[], opts: { timeout: number }) => Promise<unknown>) | null {
    if (IS_TEST_MODE) return null;
    return (file, args, opts) => execFileAsync(file, args, opts);
  }

  async sendKeys(muxName: string, keys: string[]): Promise<void> {
    if (!isValidMuxName(muxName)) {
      throw new Error(`Invalid session name in sendKeys: ${muxName}`);
    }
    const run = this.execFileRunner();
    if (!run) return;
    await run('tmux', ['-L', this.tmuxSocket, 'send-keys', '-t', muxName, ...keys], {
      timeout: EXEC_TIMEOUT_MS,
    });
  }

  async sendBytes(muxName: string, hex: string[]): Promise<void> {
    if (!isValidMuxName(muxName)) {
      throw new Error(`Invalid session name in sendBytes: ${muxName}`);
    }
    const run = this.execFileRunner();
    if (!run) return;
    await run('tmux', ['-L', this.tmuxSocket, 'send-keys', '-H', '-t', muxName, ...hex], {
      timeout: EXEC_TIMEOUT_MS,
    });
  }

  getChildProcesses(panePid: number): MuxChildProcess[] {
    if (IS_TEST_MODE || !Number.isInteger(panePid) || panePid <= 0) {
      return [];
    }
    try {
      const output = execFileSync('ps', ['-o', 'pid=,comm=', '--ppid', String(panePid)], {
        encoding: 'utf-8',
        timeout: EXEC_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (!output) return [];

      const activeProcesses: MuxChildProcess[] = [];
      for (const line of output.split('\n')) {
        const match = line.trim().match(/^(\d+)\s+(.+)/);
        if (!match) continue;
        const pid = parseInt(match[1], 10);
        const command = match[2].trim();
        if (command === 'claude') continue;
        activeProcesses.push({ pid, command });
      }
      return activeProcesses;
    } catch {
      return [];
    }
  }

  setManualWindowSize(muxName: string): boolean {
    if (!isValidMuxName(muxName)) {
      console.error('[TmuxManager] Invalid session name in setManualWindowSize:', muxName);
      return false;
    }

    try {
      execSync(`${this.tmux()} set-window-option -t ${shellescape(muxName)} window-size manual`, {
        timeout: EXEC_TIMEOUT_MS,
        stdio: 'ignore',
      });
      return true;
    } catch (err) {
      console.error('[TmuxManager] Failed to set manual window size:', err);
      return false;
    }
  }

  resizeWindow(muxName: string, cols: number, rows: number): boolean {
    if (!isValidMuxName(muxName)) {
      console.error('[TmuxManager] Invalid session name in resizeWindow:', muxName);
      return false;
    }
    if (!isValidTerminalDimension(cols) || !isValidTerminalDimension(rows)) {
      console.error('[TmuxManager] Invalid resize dimensions:', { cols, rows });
      return false;
    }

    // Fire-and-forget: this runs on the interactive resize path (WS {t:'z'} and
    // HTTP /resize), so use a non-blocking exec — a slow/hung tmux must not stall
    // the Fastify event loop while other sessions' input/SSE are served. The sole
    // caller (Session.resize) ignores the result, and under `window-size manual`
    // the subsequent ptyProcess.resize is subordinate to this authoritative size.
    exec(
      `${this.tmux()} resize-window -t ${shellescape(muxName)} -x ${cols} -y ${rows}`,
      { timeout: EXEC_TIMEOUT_MS },
      (err) => {
        if (err) console.error('[TmuxManager] Failed to resize tmux window:', err);
      }
    );
    return true;
  }

  isAvailable(): boolean {
    return TmuxManager.isTmuxAvailable();
  }

  /**
   * Check if tmux is available on the system.
   */
  static isTmuxAvailable(): boolean {
    try {
      execSync('which tmux', { encoding: 'utf-8', timeout: EXEC_TIMEOUT_MS });
      return true;
    } catch {
      return false;
    }
  }
}
