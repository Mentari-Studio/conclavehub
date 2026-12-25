/**
 * @fileoverview Core PTY session wrapper for Claude CLI interactions.
 *
 * Manages a PTY (pseudo-terminal) process running Claude CLI or OpenCode CLI.
 * Three operation modes:
 * 1. **One-shot** (`runPrompt`): Single prompt → JSON response
 * 2. **Interactive** (`startInteractive`): Persistent interactive session
 * 3. **Shell** (`startShell`): Plain bash shell for debugging
 *
 * Optionally wraps in a tmux session for persistence across disconnects.
 * Tracks tokens, costs, background tasks, and auto-compact/clear.
 *
 * Key exports:
 * - `Session` class — main entity, extends EventEmitter
 * - `ClaudeMessage` interface — parsed JSON messages from Claude output
 * - `SessionEvents` interface — typed event map
 *
 * Key methods: `runPrompt()`, `startInteractive()`, `startShell()`,
 * `writeViaMux()`, `toState()`, `stop()`, `resize()`, `isIdle()`,
 * `setAutoCompact()`, `getTerminalBuffer()`
 *
 * @dependencies session-cli-builder (args/env), session-auto-ops (auto-compact/clear),
 *   ralph-tracker (todo/completion parsing), bash-tool-parser (tool invocation tracking),
 *   task-tracker (background tasks), mux-interface (tmux abstraction)
 * @consumedby session-manager, web/server, respawn-controller
 * @emits session:terminal, session:idle, session:working, session:completion, session:promptSubmitted, session:exit
 *
 * @module session
 */

import { sensitiveLaunchRefusal } from './agents/sensitive-data.js';
import { EventEmitter } from 'node:events';
import { v4 as uuidv4 } from 'uuid';
import * as pty from 'node-pty';
import {
  SessionState,
  SessionStatus,
  RalphTrackerState,
  RalphTodoItem,
  ActiveBashTool,
  NiceConfig,
  DEFAULT_NICE_CONFIG,
  getErrorMessage,
  isAdvisorModel,
  isEffortLevel,
  type ClaudeMode,
  type SessionMode,
  type OpenCodeConfig,
  type CodexConfig,
  type EffortLevel,
  type CustomModelBookkeeping,
  type CustomModelSelection,
  type GeminiConfig,
  type AntigravityConfig,
  type PiConfig,
  type GrokConfig,
  type CopilotConfig,
  type JcodeConfig,
  type DeepSeekConfig,
  type OmpConfig,
  type SessionRemote,
  type SessionDocker,
  type SessionNameSource,
  type SessionWriteOptions,
  type PaneExit,
  type SessionAdopt,
  type PromptCacheStatus,
  type StatusLineExporter,
  type KeepWarmStatus,
} from './types.js';
import type { GitFetchStatus } from './git-fetch.js';
import type { LiveWorktree } from './live-worktree.js';
import type { TerminalMultiplexer, MuxSession } from './mux-interface.js';
import { TaskTracker, type BackgroundTask } from './task-tracker.js';
import { RalphTracker } from './ralph-tracker.js';
import { BashToolParser } from './bash-tool-parser.js';
import { isBlockedScreen, WATCHING_TAIL_LINES, BLOCKED_TAIL_LINES, type ActivityStreak } from './session-activity.js';
import { BufferAccumulator, ANSI_ESCAPE_PATTERN_FULL } from './utils/index.js';
import {
  MAX_TERMINAL_BUFFER_SIZE,
  TRIM_TERMINAL_TO as TERMINAL_BUFFER_TRIM_SIZE,
  MAX_TEXT_OUTPUT_SIZE,
  TRIM_TEXT_TO as TEXT_OUTPUT_TRIM_SIZE,
} from './config/buffer-limits.js';
import { DEFAULT_TMUX_HISTORY_LIMIT } from './config/terminal-history.js';
import { getCli } from './config/cli-registry/registry.js';
import { SubmitVerifier } from './session-submit-verifier.js';
import { type GuardedInputSnapshot } from './agent-staging.js';
import { isKeyboardTerminalInput } from './terminal-input-classifier.js';
import { KEEP_WARM_NUDGE } from './prompt-cache-keepwarm.js';
import { SessionAutoOps, type ContextReport } from './session-auto-ops.js';
import { detectUsageLimitPause } from './usage-limit-patterns.js';
import { InteractivePtyExitBreaker } from './session-pty-exit-breaker.js';
import { isGeneratedSessionName, SubmittedPromptTracker } from './session-auto-name.js';
import {
  sanitizeAttachmentHistory,
  upsertAttachmentHistory as upsertAttachmentHistoryList,
} from './session-attachment-history.js';
import type { SessionAttachmentHistoryItem, DisplayModel } from './types/session.js';
import { isCasePathLocked, noteCaseSessionStarting } from './case-rename.js';
import {
  launchModelFor,
  resolveDisplayModel,
  restoredReportedModel,
  type ReportedModel,
  type ReportedModelSource,
} from './session-display-model.js';
import { type ResizeViewportType, type ClaudeMessage, type SessionOptions } from './session/session-types.js';
import { LaunchRefusedError } from './session/session-errors.js';
import { isExternalCliMode } from './session/cli-traits.js';
import { setPaneCwd } from './session/workspace-paths.js';
import { adoptClaudeSessionId, maybeCaptureOmpSessionId, pinOmpRespawnId } from './session/conversation-chain.js';
import {
  toState,
  getEnvOverridesForPersist,
  toDetailedState,
  toLightDetailedState,
  restoreAttachmentHistory,
  setPaneExit,
} from './session/persisted-state.js';
import {
  getCustomModelForPersist,
  setCustomModel,
  withCustomModelLaunchModel,
  noteScreenModel,
  noteReportedModel,
  launchOptionBag,
  refreshConfigModel,
} from './session/model-choice.js';
import { restoreTokens, setPromptCache, parseTokensFromStatusLine } from './session/usage-totals.js';
import {
  setupOrAttachMuxSession,
  reattachRemote,
  doRestartCli,
  buildRespawnPaneOptions,
  buildRespawnPaneOptionsWithResumePin,
} from './session/mux-attach.js';
import { syncCliMouseTracking, handleTerminalOutput, processExpensiveParsers } from './session/terminal-output.js';
import { startInteractive } from './session/start-interactive.js';
import { startShell } from './session/start-shell.js';
import { runPrompt } from './session/run-prompt.js';
import { maybeAcceptTrustDialog } from './session/trust-dialog-watch.js';
import {
  detectInteractiveActivity,
  probePaneWorking,
  paneAwaitsWorkers,
  blockedLinePattern,
  clearScreenBlocked,
  workingLinePattern,
  settlePaneStartup,
} from './session/screen-state.js';
import { parseClaudeCodeInfo } from './session/cli-info.js';
import {
  holdForGuardedLease,
  inGuardedTurn,
  readGuardedInputSnapshot,
  stageGuardedInput,
  submitGuardedInput,
  performAuxiliaryInput,
} from './session/guarded-input.js';
import { trackSubmit, shouldApplyInput, writeViaMux, verifySubmitted, sendInput } from './session/submit-input.js';
import { resize } from './session/pane-geometry.js';
import { forwardTrackerEvents, startAutoOps, cleanupTrackerListeners } from './session/tracker-events.js';
import { stop } from './session/stop-session.js';
import {
  WIRE_ACTIVITY_SETTLE_MS,
  IS_TEST_MODE,
  MAX_GUARDED_HELD_INPUTS,
  MAX_GUARDED_HELD_BYTES,
  DESKTOP_CLAIM_IDLE_MS,
  FORCED_RESIZE_NUDGE_MS,
} from './session/limits.js';
export { type ResizeViewportType, type ClaudeMessage, type SessionOptions } from './session/session-types.js';
export { GuardedInputBusyError } from './session/session-errors.js';
export {
  isExternalCliMode,
  cliTakesSessionModel,
  isAltScreenStripMode,
  isMuxAltScreenOnlyStripMode,
  isMuxMouseStripMode,
} from './session/cli-traits.js';
export { resolveMuxAttachCwd } from './session/mux-attach.js';
export { queryTmuxWindowSize } from './session/pane-geometry.js';

export type { BackgroundTask } from './task-tracker.js';
export type { RalphTrackerState, RalphTodoItem, ActiveBashTool } from './types.js';

/**
 * Core session class that wraps a PTY process running Claude CLI or a shell.
 *
 * @example
 * ```typescript
 * // Create and start an interactive Claude session
 * const session = new Session({
 *   workingDir: '/path/to/project',
 *   mux: muxManager,
 *   useMux: true
 * });
 * await session.startInteractive();
 *
 * // Listen for events
 * session.on('terminal', (data) => console.log(data));
 * session.on('message', (msg) => console.log('Claude:', msg));
 *
 * // Send input
 * session.write('Hello Claude!\r');
 *
 * // Stop when done
 * await session.stop();
 * ```
 *
 * @fires Session#terminal - Raw terminal output
 * @fires Session#message - Parsed Claude JSON message
 * @fires Session#completion - One-shot prompt completed
 * @fires Session#exit - Process exited
 * @fires Session#autoClear - Token threshold reached, clearing context
 * @fires Session#autoCompact - Token threshold reached, compacting context
 */
export class Session extends EventEmitter {
  readonly id: string;
  readonly workingDir: string;
  readonly createdAt: number;
  readonly mode: SessionMode;

  _name: string;
  _nameSource: SessionNameSource;
  /** `pinCliSessionName` as of the last spawn (see {@link _refreshCliNamePin}). */
  private _pinEveryCliName = false;
  /**
   * Reconstructs the composer draft from USER keystrokes so the first real
   * prompt can name the tab. Fed only when a write says `fromUser`, and never
   * for a CLI whose Enter runs a command rather than submitting a prompt
   * (`startMode: 'shell'`), so a shell tab is not renamed after every `ls`.
   */
  readonly _submittedPromptTracker = new SubmittedPromptTracker();
  readonly _acceptsPrompts: boolean;
  ptyProcess: pty.IPty | null = null;
  _pid: number | null = null;
  _status: SessionStatus = 'idle';
  _currentTaskId: string | null = null;

  // COD-118: bound repeated non-zero interactive-PTY exits. Recorded in the
  // interactive PTY onExit handler; when it trips, the session flips to 'error'
  // and startInteractive() refuses to respawn until an explicit user restart
  // calls resetRespawnBreaker(). Defense-in-depth over the COD-115 crash-loop.
  readonly _ptyExitBreaker = new InteractivePtyExitBreaker();
  _respawnBlocked = false;
  // Use BufferAccumulator for hot-path buffers to reduce GC pressure
  _terminalBuffer = new BufferAccumulator(MAX_TERMINAL_BUFFER_SIZE, TERMINAL_BUFFER_TRIM_SIZE);
  _textOutput = new BufferAccumulator(MAX_TEXT_OUTPUT_SIZE, TEXT_OUTPUT_TRIM_SIZE);
  _errorBuffer: string = '';
  _lastActivityAt: number;
  // Display twin of _lastActivityAt, reported by toState()/the getter. It can
  // lag behind on recovery: the restored previous-run stamp survives the attach
  // repaint (see _markActivity), so a restart does not flatten the home
  // screens' quiet ordering. Idle detection never reads it.
  _wireActivityAt: number;
  private _wireActivitySettleUntil: number;
  _claudeSessionId: string | null = null;
  activityConversationId?: string;
  // Set only when the id came from the CLI's own UserPromptSubmit/Stop hook
  // payload, keyed on this pane's $CONCLAVEHUB_SESSION_ID. That binding is a fact,
  // not a correlation: it never consults cwd, so a sibling pane on the same
  // folder cannot steal it. Runtime-only — a restart must re-earn it from the
  // next hook rather than trust a persisted claim.
  _claudeSessionIdIsFirstHand = false;
  // Conversations this pane has been on, oldest first, current last. Grows only
  // through a first-hand adoption, so it can never splice in a foreign
  // conversation. Persisted, because `/clear` is otherwise unrecoverable: the
  // predecessor id exists nowhere else once the pane moves on.
  _claudeSessionChain: string[] = [];
  _totalCost: number = 0;
  /** Last statusline cost report; the CLI's counter restarts with its process (respawn, relaunch). */
  private _lastReportedCost: number = 0;
  _messages: ClaudeMessage[] = [];
  _lineBuffer: string = '';
  _lineBufferFlushTimer: NodeJS.Timeout | null = null;
  // Alt-screen-strip modes (Codex/Claude): trailing partial CSI held back so
  // sequences split across PTY chunks can't slip past the alt-screen/scrollback
  // strip (see _handleTerminalOutput / isAltScreenStripMode)
  _altScreenSeqCarry: string = '';

  /**
   * Mouse-tracking DECSET modes the CLI currently has ON, as observed while
   * STRIPPING them out of the stream below. Kept as a set rather than a boolean
   * because a TUI may enable 1002 and later disable 1000 (a mode it never
   * enabled); tracking is on while any of them is.
   */
  _cliMouseModes = new Set<number>();
  _cliMouseTracking = false;
  resolvePromise: ((value: { result: string; cost: number }) => void) | null = null;
  rejectPromise: ((reason: Error) => void) | null = null;
  _promptResolved: boolean = false; // Guard against race conditions in runPrompt
  _isWorking: boolean = false;
  _lastPromptTime: number = 0;
  activityTimeout: NodeJS.Timeout | null = null;
  _awaitingIdleConfirmation: boolean = false; // Prevents timeout reset during idle detection
  _activityStreak: ActivityStreak | null = null; // Unbroken run of PTY repaints (working detection)
  _lastPaneProbeAt = 0; // Throttle for the tmux screen probe
  _lastPaneProbeWorking: boolean | null = null; // Its last verdict (null = could not read)
  _lastPaneProbeTrustDialog = false; // Same capture showed the workspace-trust dialog (see _confirmIdle)
  /**
   * Background work the pane's own footer reports, e.g. `1 monitor`; null for none.
   *
   * Cached BESIDE `_lastPaneProbeWorking` and refreshed only by a capture that really
   * happened, so it goes stale exactly as that verdict does. The probe returns its
   * cached boolean without re-capturing inside `PANE_PROBE_MIN_INTERVAL_MS`, and a
   * label derived from a capture nobody took would be a guess wearing a fact's clothes.
   *
   * ⚠️ It then FREEZES once `_confirmIdle()` concludes: `activityTimeout` is null from
   * there, and nothing looks at the pane again until it produces output. That is
   * correct rather than merely tolerable, because work ending repaints the pane either
   * way — a monitor firing wakes the agent, and codex drops its background-terminal row
   * on its own. Do not add a timer to keep this fresh; it would spend a `capture-pane`
   * per idle session per tick to learn nothing.
   *
   * A server restart is not a hole in that either, though it looks like one: this field
   * is live state and starts empty. Reconciliation re-attaches the pane, the attach
   * repaint carries the composer glyph, and the idle confirmation that arms on it probes
   * and re-reads the label with no input from anyone — measured 2026-09-23 on a restarted
   * instance, back within ~20 s for a session whose background terminal was still
   * running. A session that comes back with no label has no chip on its screen.
   */
  _watching: string | null = null;
  /** Last `prompt_cache` report from the statusline exporter; null until Claude sends one. */
  _promptCache: PromptCacheStatus | null = null;
  _contextReport: ContextReport | null = null;
  /** Prompt-cache keep-warm opt-in; undefined = follow the app-wide default. Persisted. */
  _keepWarmEnabled: boolean | undefined;
  /** Last status the keep-warm service published for this session; ephemeral. */
  _keepWarm: KeepWarmStatus | null = null;
  /** Git fetch on an interval for this session; undefined = follow the app-wide default. Persisted. */
  _gitFetchEnabled: boolean | undefined;
  /** Seconds between this session's fetch runs; undefined = follow the app-wide default. Persisted. */
  _gitFetchIntervalSeconds: number | undefined;
  /** Last status the fetch scheduler published for this session; ephemeral. */
  _gitFetch: GitFetchStatus | null = null;
  /** Until when the current turn counts as ConclaveHub's own keep-alive (hooks open pre-acknowledged). */
  _keepAliveTurnUntil = 0;
  /** Last keystroke a person sent through a `fromUser` write. */
  _lastHumanInputAt = 0;
  /** Last submit that was not the keep-alive's own; the keep-warm cap's clock. Persisted. */
  _lastRealPromptAt = 0;
  /** Lazily compiled `capabilities.workDetect.workingLine`. See _workingLinePattern(). */
  _workingLineRe: RegExp | undefined = undefined;
  /** Lazily compiled `capabilities.workDetect.watchingLine`. See _watchingLinePattern(). */
  _watchingLineRe: RegExp | null | undefined = undefined;
  /** Resolved with the pattern above: how many rows at the foot of the screen to search. */
  _watchingWindow = WATCHING_TAIL_LINES;
  /** Lazily compiled `capabilities.workDetect.awaitingLine`. See _awaitingLinePattern(). */
  _awaitingLineRe: RegExp | null | undefined = undefined;
  /** Lazily compiled `capabilities.workDetect.blockedLine`. See _blockedLinePattern(). */
  _blockedLineRe: RegExp | null | undefined = undefined;
  /** Resolved with the pattern above: how many rows at the foot of the screen it sees. */
  _blockedWindow = BLOCKED_TAIL_LINES;
  /**
   * The pane is showing a dialog the CLI blocks on, read off the screen with
   * `capabilities.workDetect.blockedLine` (codex: an approval, a question, the trust
   * prompt). Live state, not persisted: a restarted server re-reads it from the attach
   * repaint the same way the watching label comes back. See `_noteBlockedReading()`.
   */
  _screenBlocked = false;
  /** Consecutive readable captures without the dialog (cleared at BLOCKED_CLEAR_READS). */
  _blockedGoneReads = 0;
  /** When the last reading that SAW the dialog was taken. See `_armBlockedRecheck()`. */
  _blockedSeenAt = 0;
  /** Re-reads the screen while a dialog is up, so the alert clears with it. */
  _blockedRecheckTimer: NodeJS.Timeout | null = null;
  /**
   * The newest model the running CLI reported for itself (its statusline, or its own
   * footer read off the probe's capture), or null when none has. Feeds `displayModel`
   * (src/session-display-model.ts). Persisted through `toState()` and restored after a
   * restart, so an idle session keeps naming its model until the next report.
   */
  _reportedModel: ReportedModel | null = null;
  /**
   * The model the CLI's own config pins for this session (`modelDetect.configResolver`),
   * read at each pane start, attach or relaunch; null when it pins none. Below any
   * report from the running CLI in `displayModel`. Not persisted: the next start reads it.
   */
  _configModel: string | null = null;
  /** Bumped per config read, so a read that lands after a newer one is dropped. */
  _configModelGen = 0;
  /** Lazily compiled `capabilities.modelDetect.screenLine`. See _modelLinePattern(). */
  _modelLineRe: RegExp | null | undefined = undefined;
  /** Resolved with the pattern above: how many rows at the foot of the screen it sees. */
  _modelLineRows = 1;
  /** Resolved with the pattern above: the fields it shows that are never the model. */
  _modelRejectWords: readonly string[] = [];
  _trustDialogAccepted: boolean = false; // Stops the trust-dialog scan (answered, or given up)
  _trustDialogAttempts = 0; // Keystrokes sent at the trust dialog
  _lastTrustDialogScanAt = 0; // Throttle for the trust-dialog screen read
  _trustDialogTimer: NodeJS.Timeout | null = null; // Re-read after a keystroke (see below)
  /** Re-sends Enter while a programmatic prompt still sits in the composer (session-submit-verifier.ts). */
  _submitVerifier: SubmitVerifier | null = null;
  _interactiveStartedAt = 0; // When the interactive pane launched (bounds that scan)
  _taskTracker: TaskTracker;

  // Token tracking for auto-clear
  _totalInputTokens: number = 0;
  _totalOutputTokens: number = 0;

  // Auto-compact/auto-clear automation (extracted to SessionAutoOps)
  _autoOps!: SessionAutoOps;

  // Image watcher setting (per-session toggle)
  _imageWatcherEnabled: boolean = false;

  // Pin state (COD-139) — pinned sessions float to the top of the session
  // manager list, ordered by pinnedAt descending (most-recently-pinned first).
  _pinned: boolean = false;
  _pinnedAt: number | null = null;

  // Flicker filter setting (per-session toggle, applied on frontend)
  _flickerFilterEnabled: boolean = false;

  // Claude Code CLI info (parsed from terminal startup)
  _cliVersion: string = '';
  _cliModel: string = '';
  _cliAccountType: string = '';
  _cliLatestVersion: string = '';
  _cliInfoParsed: boolean = false; // Only parse once per session

  // Timer tracking for cleanup (prevents memory leaks)
  _promptCheckInterval: NodeJS.Timeout | null = null;
  _promptCheckTimeout: NodeJS.Timeout | null = null;
  _shellIdleTimer: NodeJS.Timeout | null = null;

  // Multiplexer session support (tmux)
  _mux: TerminalMultiplexer | null = null;
  _muxSession: MuxSession | null = null;
  _useMux: boolean = false;
  /**
   * The agent in this session's local tmux pane has exited (Mentari-Studio/conclavehub#446).
   * `null` is the UNKNOWN arm of the tri-state and is what {@link setPaneExit}
   * stores for every session shape the field does not apply to. See
   * {@link PaneExit} for the shapes and for why an unknown answer must never be
   * rendered as "alive".
   */
  _paneExit: PaneExit | null = null;
  /**
   * The pane's live directory, from the pane-exit watcher's read. Runtime-only:
   * serialized by toState() but never restored by the constructor.
   */
  _paneCwd: string | undefined;
  /** See {@link liveWorktree}. */
  _liveWorktree: LiveWorktree | undefined;
  /**
   * `workingDir` with symlinks resolved, so a pane reading (tmux reads the
   * process cwd, always the resolved path) can be put back into `workingDir`'s
   * spelling. `undefined` until the first resolution settles; `null` when there
   * is nothing to translate (no symlink in the path) or it could not be resolved.
   */
  _workspaceRealPath: string | null | undefined;
  _workspaceRealPathPending = false;
  /** When a resolution that met an unreachable folder may be tried again (0 = never). */
  _workspaceRealPathRetryAt = 0;
  /**
   * How many starts, attaches or relaunches are running for this session's
   * pane. While one is, a dead-pane reading may describe a pane that is being
   * revived on purpose, so the exited-agent sweep leaves the session alone
   * (Mentari-Studio/conclavehub#446). A counter rather than a flag, so two overlapping
   * operations cannot clear each other's mark.
   */
  private _paneLifecycleOps = 0;
  /** When the last pane start, attach or relaunch finished (ms), 0 when none has run. */
  private _paneStartedAt = 0;
  /**
   * The server has started closing this session, so no start or attach may
   * begin (see {@link markClosing}).
   */
  _closing = false;
  /**
   * This session was rebuilt from the tmux socket rather than from ConclaveHub's
   * own records, so its `remote`/`docker` metadata is missing rather than known
   * to be absent. See {@link MuxSession.discovered}.
   */
  private _discoveredMuxSession = false;
  // Flag to prevent new timers after session is stopped
  _isStopped: boolean = false;

  // Ralph tracking (Ralph Wiggum loops and todo lists inside Claude Code)
  _ralphTracker: RalphTracker;

  // Bounded dedup set for terminal attachment magic-links already requested.
  _attachmentMagicSeen = new Set<string>();
  _attachmentHistory: SessionAttachmentHistoryItem[] = [];

  // Nice prioritying configuration
  _niceConfig: NiceConfig = { ...DEFAULT_NICE_CONFIG };

  // Claude model override (e.g., 'opus', 'sonnet', 'haiku')
  _model: string | undefined;

  // Claude CLI startup permission mode
  _claudeMode: ClaudeMode = 'dangerously-skip-permissions';
  _allowedTools: string | undefined;

  // OpenCode configuration (only for mode === 'opencode')
  _openCodeConfig: OpenCodeConfig | undefined;
  // Codex configuration (only for mode === 'codex')
  _codexConfig: CodexConfig | undefined;
  // Gemini configuration (only for mode === 'gemini')
  _geminiConfig: GeminiConfig | undefined;
  // Antigravity configuration (only for mode === 'antigravity')
  _antigravityConfig: AntigravityConfig | undefined;
  // Pi configuration (only for mode === 'pi')
  _piConfig: PiConfig | undefined;
  // Grok configuration (only for mode === 'grok')
  _grokConfig: GrokConfig | undefined;
  // GitHub Copilot configuration (only for mode === 'copilot')
  _copilotConfig: CopilotConfig | undefined;
  // jcode configuration (only for mode === 'jcode')
  _jcodeConfig: JcodeConfig | undefined;

  // DeepSeek Harness configuration (only for mode === 'deepseek')
  _deepSeekConfig: DeepSeekConfig | undefined;
  // OMP configuration (only for mode === 'omp')
  _ompConfig: OmpConfig | undefined;
  _resumeSessionId: string | undefined;

  // Ephemeral env overrides (e.g., CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS). Exported by tmux
  // at spawn, preserved across respawns via persisted state. Not written to .claude/settings.local.json.
  _envOverrides: Record<string, string> | undefined;

  // Claude CLI effort level — injected as a `--settings` soft default at spawn so the
  // user can still switch in-session via /effort (incl. ultracode). Never carried as
  // the CLAUDE_CODE_EFFORT_LEVEL env var, which would hard-lock the session.
  _effort: EffortLevel | undefined;

  // Claude advisor model (code.claude.com/docs/en/advisor), merged into the same launch
  // `--settings` JSON as ultracode, never the `--advisor` flag (which exits on a refused
  // pairing). A soft default: /advisor still switches or disables it in-session.
  _advisorModel: string | undefined;

  // Custom Model Endpoint Profiles (docs/custom-model-endpoints-plan.md). `envKeys`,
  // `configDir` and `launchModel` are internal bookkeeping ONLY (never surfaced via
  // toState()/the customModel getter): they are what setCustomModel() needs to undo a
  // previous injection (remove exactly the env keys it added, delete a previous isolated
  // config dir) without guessing what it once wrote. Persisted disk-only (`__customModel`).
  _customModel: CustomModelBookkeeping | undefined;

  // Asked right before a NEW agent process is started for this session (a fresh pane, the
  // respawn of a dead one, a restart in place), never for an attach to an agent that runs.
  // Resolves with the sentence that refuses the start, or undefined. Set by the web layer
  // (`WebServer.setupSessionListeners()`); this file does not know who asks or why.
  private _launchGuard: (() => Promise<string | undefined>) | null = null;

  // Env keys a retired custom-model selection injected that the NEXT respawn must
  // `tmux setenv -u`. Deleting a key from `_envOverrides` alone does nothing to the
  // tmux session, which keeps every `setenv` and hands it to `respawn-pane`, so the
  // relaunched CLI would come back still pointed at the old endpoint (measured, see
  // TmuxManager.applyEnvOverrides). Drained after a successful respawn.
  _pendingEnvUnsets = new Set<string>();

  // tmux history-limit (scrollback lines) allocated when this session's pane is created.
  readonly _tmuxHistoryLimit: number;

  // Remote execution metadata, present when this session runs over SSH through local tmux.
  readonly _remote?: SessionRemote;

  // Docker execution metadata, present when this session runs inside a container via
  // local tmux + `docker exec`. The container is per-CASE (shared by sibling sessions).
  readonly _docker?: SessionDocker;

  // Adoption metadata, present when this session is a WRAPPER around a tmux
  // session a human started outside ConclaveHub. Its presence is the single switch
  // that disables everything ConclaveHub can only do to a process it launched.
  readonly _adopt?: SessionAdopt;

  // Owning username in multi-user mode (undefined in single-user). Stamped at create
  // from req.authUser and round-tripped through recovery like _remote/_docker.
  _owner?: string;

  // The session that spawned this one (tab lineage lines). Resolved by the create
  // route before it reaches here, so this is always either an id that existed at
  // create time or undefined. Decoration only (plus the keep-warm default); see SessionState.parentSessionId.
  readonly _parentSessionId?: string;

  // Session color for visual differentiation
  _color: import('./types.js').SessionColor = 'default';

  // Store handler references for cleanup (prevents memory leaks)
  _taskTrackerHandlers: {
    taskCreated: (task: BackgroundTask) => void;
    taskUpdated: (task: BackgroundTask) => void;
    taskCompleted: (task: BackgroundTask) => void;
    taskFailed: (task: BackgroundTask, error: string) => void;
  } | null = null;

  _ralphHandlers: {
    loopUpdate: (state: RalphTrackerState) => void;
    todoUpdate: (todos: RalphTodoItem[]) => void;
    completionDetected: (phrase: string) => void;
    statusBlockDetected: (block: import('./types.js').RalphStatusBlock) => void;
    circuitBreakerUpdate: (status: import('./types.js').CircuitBreakerStatus) => void;
    exitGateMet: (data: { completionIndicators: number; exitSignal: boolean }) => void;
  } | null = null;

  // Bash tool tracking (file paths for live log viewing)
  _bashToolParser: BashToolParser;
  _bashToolHandlers: {
    toolStart: (tool: ActiveBashTool) => void;
    toolEnd: (tool: ActiveBashTool) => void;
    toolsUpdate: (tools: ActiveBashTool[]) => void;
  } | null = null;

  // Throttle expensive PTY processing (Ralph, bash parser)
  // Accumulates clean data between processing windows to avoid running regex on every chunk
  _lastExpensiveProcessTime: number = 0;
  _pendingCleanData: string = '';
  _expensiveProcessTimer: NodeJS.Timeout | null = null;

  constructor(config: SessionOptions) {
    super();
    // A case folder being renamed (src/case-rename.ts) must not gain a session mid-move: its pane would
    // start in a directory that is about to have a different path.
    if (config.workingDir && isCasePathLocked(config.workingDir)) {
      throw new Error(`The case folder ${config.workingDir} is being renamed. Try again in a moment.`);
    }
    // And a rename must not start until this session is in the server's map, where it can be listed and
    // stopped: until registerSessionWithLayout() (or stop()) settles it, the rename route refuses the move.
    // A remote session's workingDir is the remote path, which the route never counts as the folder's.
    if (config.workingDir && !config.remote) noteCaseSessionStarting(this, config.workingDir);
    this.setMaxListeners(25);

    // Default error handler prevents unhandled 'error' events from crashing the process.
    // Server attaches its own handler after construction — this is a safety net for the gap.
    this.on('error', (err) => {
      console.error(`[Session] Unhandled error event:`, err);
    });

    this.id = config.id || uuidv4();
    this.workingDir = config.workingDir;
    this.createdAt = config.createdAt || Date.now();
    this.mode = config.mode || 'claude';
    this._name = config.name || '';
    this._nameSource =
      config.nameSource ?? (!this._name || isGeneratedSessionName(this._name) ? 'placeholder' : 'manual');
    this._acceptsPrompts = getCli(this.mode)?.capabilities.startMode !== 'shell';
    this._resumeSessionId = config.resumeSessionId;
    // NOW, not `createdAt`: recovery passes the ORIGINAL creation time of a
    // days-old tmux session, and seeding last-activity from it would report a
    // freshly re-attached pane as having been silent for days, which the idle
    // confirmation reads as "already quiet". For a genuinely new session the
    // two are the same instant.
    this._lastActivityAt = Date.now();
    // The WIRE copy of the stamp is allowed to be older: recovery threads the
    // previous run's value so a restart does not flatten the home screens'
    // most-recently-quiet ordering (every stamp otherwise resets to boot time,
    // and the attach repaint re-bumps the rest within the same second). The
    // settle window in _markActivity() carries the restored value through that
    // repaint; the private stamp above stays boot-anchored because the idle
    // confirmation reads it as "how long has the pane been quiet".
    this._wireActivityAt = config.lastActivityAt || Date.now();
    this._wireActivitySettleUntil = config.lastActivityAt ? Date.now() + WIRE_ACTIVITY_SETTLE_MS : 0;
    // Set claudeSessionId — when resuming, the Claude conversation ID is the resumed one.
    // For omp and codex, `claudeSessionId` doubles as the generic "external
    // transcript id" alias key mergeUnifiedSessions() folds a history row into
    // its owning session by: each mints its OWN thread id, unrelated to this
    // ConclaveHub id, so without this the conversation's Past-Sessions row (keyed by
    // that thread id) would never merge with its own live/persisted row (keyed
    // by this id) — it would just show up a second time. For codex a duplicate
    // is worse than cosmetic: the stale row still resumes, so clicking it starts
    // a SECOND `codex resume` on a thread already open in another pane.
    //
    // This covers a RESUMED codex session, which knows its thread id up front. A
    // fresh one learns its id only once codex writes the rollout, so it is folded
    // from the other side — see the originator stamping in `gatherUnifiedInputs()`.
    this._claudeSessionId =
      config.resumeSessionId || config.ompConfig?.resumeSessionId || config.codexConfig?.resumeSessionId || this.id;
    // Restored from state.json on boot recovery. start() resets _claudeSessionId
    // to the launch id even when re-attaching to a mux session whose CLI has
    // moved on (a `/clear` before the restart), so this anchor is what lets the
    // response viewer re-derive the live conversation without waiting for the
    // user to type again.
    this._lastSubmitAt = config.lastSubmitAt ?? 0;
    // Restored so a restart neither reopens the keep-warm window nor drops the choice. A state.json
    // from before the field has only `lastSubmitAt`, and every submit then was a real one.
    this._lastRealPromptAt = config.lastRealPromptAt ?? config.lastSubmitAt ?? 0;
    this._keepWarmEnabled = config.keepWarmEnabled;
    // Restored, like the keep-warm choice: the interval is the user's decision about their repositories
    // and outlives the run that made it, so a restart keeps it rather than falling back to the app default.
    this._gitFetchEnabled = config.gitFetchEnabled;
    this._gitFetchIntervalSeconds = config.gitFetchIntervalSeconds;
    // Restored chain: its tail is the conversation the CLI was actually on when
    // the server stopped, which outranks the launch id seeded just above. The
    // FIRST-HAND flag is deliberately NOT restored — a persisted claim is not a
    // fact, so the pane re-earns the guess-free path from its next hook.
    this._claudeSessionChain = Array.isArray(config.claudeSessionChain) ? [...config.claudeSessionChain] : [];
    const restoredConversation = this._claudeSessionChain[this._claudeSessionChain.length - 1];
    if (restoredConversation) this._claudeSessionId = restoredConversation;
    this._mux = config.mux || null;
    this._useMux = config.useMux ?? (this._mux !== null && this._mux.isAvailable());
    this._muxSession = config.muxSession || null;

    // Apply Nice priority configuration if provided
    if (config.niceConfig) {
      this._niceConfig = { ...config.niceConfig };
    }

    // Apply model override if provided
    if (config.model) {
      this._model = config.model;
    }

    // Apply Claude CLI permission mode
    if (config.claudeMode) {
      this._claudeMode = config.claudeMode;
    }
    if (config.allowedTools) {
      this._allowedTools = config.allowedTools;
    }

    // Apply OpenCode configuration
    if (config.openCodeConfig) {
      this._openCodeConfig = config.openCodeConfig;
    }

    // Apply Codex configuration
    if (config.codexConfig) {
      this._codexConfig = config.codexConfig;
    }

    // Apply Gemini configuration
    if (config.geminiConfig) {
      this._geminiConfig = config.geminiConfig;
    }

    // Apply Antigravity configuration
    if (config.antigravityConfig) {
      this._antigravityConfig = config.antigravityConfig;
    }

    // Apply Pi configuration
    if (config.piConfig) {
      this._piConfig = config.piConfig;
    }
    // Apply OMP configuration
    if (config.ompConfig) {
      this._ompConfig = config.ompConfig;
    }

    // Apply DeepSeek Harness configuration
    if (config.deepSeekConfig) {
      this._deepSeekConfig = config.deepSeekConfig;
    }

    // Apply Grok configuration
    if (config.grokConfig) {
      this._grokConfig = config.grokConfig;
    }

    // Apply GitHub Copilot configuration
    if (config.copilotConfig) {
      this._copilotConfig = config.copilotConfig;
    }

    // Apply jcode configuration
    if (config.jcodeConfig) {
      this._jcodeConfig = config.jcodeConfig;
    }

    // Apply env overrides (exported at spawn, not persisted to disk).
    // Legacy migration: pre-0.7.2 carried effort as the CLAUDE_CODE_EFFORT_LEVEL env var,
    // which hard-locks /effort switching. Extract it into _effort (--settings soft default)
    // and never export it as an env var again. Explicit config.effort wins over legacy.
    if (config.envOverrides && Object.keys(config.envOverrides).length > 0) {
      const { CLAUDE_CODE_EFFORT_LEVEL: legacyEffort, ...restOverrides } = config.envOverrides;
      this._envOverrides = Object.keys(restOverrides).length > 0 ? restOverrides : undefined;
      if (legacyEffort && isEffortLevel(legacyEffort)) {
        this._effort = legacyEffort;
      }
    }
    if (config.effort && isEffortLevel(config.effort)) {
      this._effort = config.effort;
    }
    if (isAdvisorModel(config.advisorModel)) {
      this._advisorModel = config.advisorModel;
    }
    this._tmuxHistoryLimit = config.tmuxHistoryLimit ?? DEFAULT_TMUX_HISTORY_LIMIT;
    this._remote = config.remote;
    this._docker = config.docker;
    this._adopt = config.adopt;
    this._owner = config.owner;
    this._discoveredMuxSession = config.discoveredMuxSession === true;
    // Restored so a record that says the agent exited survives a server restart
    // rather than being blanked by the first persist after boot. It runs here
    // because the scoping reads `_remote`, `_docker` and the mux fields, all of
    // which are set by now. It is a claim about a pane this process has not
    // looked at yet, so every path that starts or re-attaches a pane drops it
    // (see `_setupOrAttachMuxSession`) and the pane-exit watcher's own tick
    // replaces it with a first-hand reading. NOT the stats collector, which a
    // browser panel arms and disarms — see `startPaneExitWatcher`.
    this.setPaneExit(config.paneExit);
    this._reportedModel = restoredReportedModel(config.displayModel) ?? null;
    // Last prompt-cache report, restored so the Session Options readout is not blank until
    // the pane's next statusline render. The readout is time-aware, so a value whose expiry
    // has passed renders as cold rather than stale-warm. Set directly, not via
    // setPromptCache, so recovery does not re-stamp a compaction it did not just observe.
    this._promptCache = config.promptCache ?? null;
    // Never self-parent: a session pointing at itself would draw a zero-length
    // lineage arc under its own tab. Only reachable via the recovery path, where
    // both the id and the saved parent come from disk.
    this._parentSessionId = config.parentSessionId === this.id ? undefined : config.parentSessionId;
    if (config.attachmentHistory && config.attachmentHistory.length > 0) {
      this.restoreAttachmentHistory(config.attachmentHistory);
    }

    this._taskTracker = new TaskTracker();
    this._ralphTracker = new RalphTracker();
    this._bashToolParser = new BashToolParser({ sessionId: this.id, workingDir: this.workingDir });
    forwardTrackerEvents(this);
    startAutoOps(this);
  }

  get status(): SessionStatus {
    return this._status;
  }

  get currentTaskId(): string | null {
    return this._currentTaskId;
  }

  get pid(): number | null {
    return this._pid;
  }

  get terminalBuffer(): string {
    return this._terminalBuffer.value;
  }

  get terminalBufferLength(): number {
    return this._terminalBuffer.length;
  }

  /** The pane's rendered screen (tmux capture), or null without a mux pane. */
  paneScreenText(): string | null {
    return this._mux && this._muxSession ? (this._mux.capturePaneText?.(this._muxSession.muxName) ?? null) : null;
  }

  get textOutput(): string {
    return this._textOutput.value;
  }

  get errorBuffer(): string {
    return this._errorBuffer;
  }

  get lastActivityAt(): number {
    return this._wireActivityAt;
  }

  /**
   * Stamp activity NOW. The private stamp (idle detection's "how long has the
   * pane been quiet") always moves; the wire stamp holds its restored value
   * through the post-recovery attach-repaint window unless the activity is a
   * real action (input, task assignment, respawn), which always writes through.
   */
  _markActivity(realAction = false): void {
    this._lastActivityAt = Date.now();
    if (realAction || Date.now() >= this._wireActivitySettleUntil) {
      this._wireActivityAt = this._lastActivityAt;
      this._wireActivitySettleUntil = 0;
    }
  }

  get claudeSessionId(): string | null {
    return this._claudeSessionId;
  }

  /**
   * True when `claudeSessionId` came from the CLI's own hook payload rather than
   * from the launch config or a history correlation. The response viewer uses it
   * to skip guessing entirely — see resolveActiveClaudeSessionIdFromHistory().
   */
  get claudeSessionIdIsFirstHand(): boolean {
    return this._claudeSessionIdIsFirstHand;
  }

  /** Conversations this pane has been on, oldest first, current last. */
  get claudeSessionChain(): readonly string[] {
    return this._claudeSessionChain;
  }

  /** Docker execution metadata when this session runs inside a container, else undefined. */
  get docker(): SessionDocker | undefined {
    return this._docker;
  }

  /** Remote-SSH metadata when this session runs on a remote host, else undefined. */
  get remote(): SessionRemote | undefined {
    return this._remote;
  }

  /** Adoption metadata when this session wraps a human-started tmux session. */
  get adopt(): SessionAdopt | undefined {
    return this._adopt;
  }

  /**
   * Is this a wrapper around a tmux session ConclaveHub did not start?
   *
   * ⚠️ Deliberately NOT folded into `isExternalCliMode()`. That predicate answers
   * "does this CLI render its own TUI", which is about the PROTOCOL. This one
   * answers "did we launch the process", which is about AUTHORITY: an adopted
   * session can be `mode: 'claude'` and still have no hooks installed, no
   * `envOverrides`, no effort and no `--session-id` we chose. Conflating the two
   * would silently grant claude-shaped automation over a process we do not own.
   */
  get isAdopted(): boolean {
    return this._adopt !== undefined;
  }

  /**
   * `deepSeekConfig.statusReporting` verbatim: `undefined` when the caller sent
   * none (i.e. ON), `false` when the user disarmed the status bridge for this
   * session.
   *
   * Exposed because whether a dsh session can deliver `stop`/`blocked` is a
   * per-SESSION fact, not a per-mode one, and `hooksAvailableForMode()` is pure
   * and holds no `Session` reference by design. Undefined for every other mode,
   * where the flag is meaningless.
   */
  get deepSeekStatusReporting(): boolean | undefined {
    return this._deepSeekConfig?.statusReporting;
  }

  /**
   * This session's `DSH_HOME` override, if it set one.
   *
   * Deliberately ONE key rather than an `envOverrides` getter: the map can hold
   * provider credentials (`DEEPSEEK_API_KEY`, `GEMINI_API_KEY`, …) and is
   * kept off the public `SessionState` for exactly that reason. The transcript
   * reader needs the profile tree's location and nothing else, so that is all
   * this exposes.
   */
  get deepSeekHomeOverride(): string | undefined {
    const value = this._envOverrides?.DSH_HOME;
    return value && value.trim() ? value.trim() : undefined;
  }

  /**
   * One env var from this session's overrides, for internal path resolution only
   * (custom-model injection linking an isolated config dir back to a path that must
   * survive lives in). Single-key lookup by design, like `deepSeekHomeOverride`: the
   * map can hold provider credentials and stays off the public `SessionState`.
   */
  envOverrideValue(key: string): string | undefined {
    const value = this._envOverrides?.[key];
    return value && value.trim() ? value.trim() : undefined;
  }

  /**
   * What the SESSION itself set for `key`, same single-key rule. `envOverrideValue()` answers
   * with whatever the map holds, which under a selection is the injected value: a re-apply
   * resolving the CLI's real home must read the session's own home, or none.
   */
  ownEnvValue(key: string): string | undefined {
    const selection = this._customModel;
    const value = selection?.envKeys.includes(key) ? selection.ownEnv?.[key] : this._envOverrides?.[key];
    return value?.trim() || undefined;
  }

  /** Owning username in multi-user mode, else undefined. */
  get owner(): string | undefined {
    return this._owner;
  }

  /** The session that spawned this one (tab lineage decoration), else undefined. */
  get parentSessionId(): string | undefined {
    return this._parentSessionId;
  }

  /** Set the owning username (used by recovery to restore ownership). */
  set owner(username: string | undefined) {
    if (this._owner !== username) this._guardedPaneRevision++;
    this._owner = username;
  }

  adoptClaudeSessionId(newId: string, options: { firstHand?: boolean } = {}): void {
    return adoptClaudeSessionId(this, newId, options);
  }

  /** The tmux session name, if the session is running inside a mux */
  get muxName(): string | null {
    return this._muxSession?.muxName ?? null;
  }

  /**
   * True when a tmux pane's death would mean THIS session's agent has exited.
   *
   * Five shapes fail the test, and each would otherwise publish a death that is
   * not the agent's. A direct-PTY session owns no pane at all. A remote SSH
   * session's local pane holds the ssh client, whose death means a transport
   * drop OR an exit, which is the ambiguity PR #355 was about. A docker case's
   * local pane holds a `docker exec` into the container's own tmux.
   *
   * ⚠️ An ADOPTED session is the same shape for a different reason: its pane runs
   * `tmux attach` to a session a human started, never the agent. That attach exiting
   * with 0 says the connection ended or its owner closed the foreign session; neither
   * means this session finished, and neither is ConclaveHub's to clear the tab for. Without
   * this, the clean-exit sweep (`pane-exit-sweep.ts`) would close someone else's live
   * session's tab the moment they detached from it themselves.
   *
   * The fifth is a session rebuilt from the socket. Absent `remote`/`docker`/`adopt`
   * normally means "this is local", but on a discovered record it only means
   * "ConclaveHub never found the metadata": the synthetic `restored-<fragment>` id
   * matches no `state.json` entry, so a remote session rediscovered after
   * `mux-sessions.json` was lost arrives looking local, and its next transport
   * drop would be published as an agent exit. Unproven locality fails closed.
   */
  get paneExitApplies(): boolean {
    if (this._discoveredMuxSession) return false;
    return this._useMux && this._muxSession !== null && !this._remote && !this._docker && !this._adopt;
  }

  /** What ConclaveHub last observed of this pane's agent, or undefined for UNKNOWN. */
  get paneExit(): PaneExit | undefined {
    return this._paneExit ?? undefined;
  }

  /**
   * True while a start, attach or relaunch is running for this session's pane.
   * The exited-agent sweep reads it (see `pane-exit-sweep.ts`): the dead-pane
   * branch of {@link _setupOrAttachMuxSession} respawns an exited pane, and
   * until it finishes and clears the exit, the pane still reads as dead.
   */
  get paneLifecycleInFlight(): boolean {
    return this._paneLifecycleOps > 0;
  }

  /**
   * When the last start, attach or relaunch of this pane finished, or 0 when
   * none has run in this process. The exited-agent sweep keeps an exit that
   * lands within `CLEAN_EXIT_MIN_PANE_LIFETIME_MS` of it, since that reads as a
   * CLI failing at startup rather than a user ending it. An attach to a pane
   * that was already running stamps it too, which only costs a user who
   * `/exit`s within seconds of a server restart a row to close by hand.
   */
  get paneStartedAt(): number {
    return this._paneStartedAt;
  }

  /**
   * Mark this session as being closed, or clear the mark after a close that
   * failed. While it is set, {@link startInteractive} and {@link startShell}
   * refuse to run. A start that raced a close would otherwise launch a CLI in a
   * tmux session whose record is about to be deleted (Mentari-Studio/conclavehub#446).
   */
  markClosing(closing: boolean): void {
    if (this._closing !== closing) this._guardedPaneRevision++;
    this._closing = closing;
  }

  /** Run one pane start, attach or relaunch with {@link paneLifecycleInFlight} raised. */
  async _withPaneLifecycle<T>(op: () => Promise<T>): Promise<T> {
    this._guardedPaneRevision++;
    this._paneLifecycleOps++;
    try {
      return await op();
    } finally {
      this._paneLifecycleOps--;
      this._paneStartedAt = Date.now();
      // A start, attach or relaunch is when the CLI read its config, so it is when
      // the model that config pins is read here too.
      refreshConfigModel(this);
    }
  }

  /**
   * Forget this pane's exit, on both this record and the mux layer's cache.
   * Every path that starts or relaunches a command in the pane calls it, and
   * the mux half also invalidates a pane read already in flight.
   *
   * It does not persist or broadcast by itself; the caller owns both. ⚠ That
   * caller MUST persist, and the pane-exit watcher is not a fallback for it:
   * the watcher's next tick reads UNKNOWN, finds this field already cleared,
   * reports no change and therefore writes nothing, so a caller that only
   * broadcasts leaves `state.json` saying the agent exited for as long as the
   * session stays quiet. `/interactive` and `/shell` did exactly that until
   * Mentari-Studio/conclavehub#446 review; both now persist on their success path.
   */
  clearPaneExitForNewPane(): void {
    this._guardedPaneRevision++;
    this.setPaneExit(undefined);
    if (this._muxSession) this._mux?.clearPaneExit?.(this._muxSession.muxName);
  }

  /** The pane's live working directory, when the pane read has reported one. */
  get paneCwd(): string | undefined {
    return this._paneCwd;
  }

  setPaneCwd(next: string | undefined): boolean {
    return setPaneCwd(this, next);
  }

  /**
   * The git worktree that {@link paneCwd} is in, when there is one (`live-worktree.ts`): a linked
   * worktree inside `workingDir`, or, for an outside answer, a linked worktree or the repository's
   * main worktree (from a session started in a linked one).
   * The Files panel lists it instead of the main checkout. Runtime-only, like `paneCwd`. One inside
   * `workingDir` is never a confinement root: it is judged lexically when the pane moves, and the
   * listing route re-checks the real folder on every request. One outside it (`outside: true`) is
   * a second root for the file routes, re-checked on every request the same way.
   */
  get liveWorktree(): LiveWorktree | undefined {
    return this._liveWorktree;
  }

  /** Record the result of a worktree lookup. Returns whether it CHANGED, so the caller broadcasts only then. */
  setLiveWorktree(next: LiveWorktree | undefined): boolean {
    if (next?.path === this._liveWorktree?.path) return false;
    this._liveWorktree = next;
    return true;
  }

  /** `workingDir` without a trailing separator (the root stays `/`). */
  _workspaceSpelling(): string {
    return this.workingDir.length > 1 ? this.workingDir.replace(/\/+$/, '') : this.workingDir;
  }

  setPaneExit(next: PaneExit | undefined): boolean {
    return setPaneExit(this, next);
  }

  /**
   * True when this session's PTY is a tmux client rather than the program itself.
   * Read by the replay-side alt-screen strip, which must apply the same
   * `useMux` gate as the live strip (isMuxAltScreenOnlyStripMode, isMuxMouseStripMode).
   */
  get usesMux(): boolean {
    return this._useMux;
  }

  get totalCost(): number {
    return this._totalCost;
  }

  get messages(): ClaudeMessage[] {
    return this._messages;
  }

  get isWorking(): boolean {
    return this._isWorking;
  }

  /**
   * What the pane says is still running in the background, e.g. `1 monitor`, or null when
   * nothing is. A session with a label here has ended its turn without wanting anything
   * from the user, so a surface that would otherwise file it under "needs you" can say
   * what it is waiting for instead.
   */
  get watching(): string | null {
    return this._watching;
  }

  /**
   * True while the pane shows a dialog its CLI is blocked on, as read off the screen
   * (`capabilities.workDetect.blockedLine`). Always false for a CLI that declares none,
   * Claude included: its dialogs arrive as hook events instead. The `blocked` wait reads
   * it so a caller that asks after the dialog appeared is answered at once.
   */
  get screenBlocked(): boolean {
    return this._screenBlocked;
  }

  /**
   * Prompt-cache state of the main conversation as Claude Code last reported it on the
   * statusline (v2.1.251+), fed by `POST /api/status-telemetry`. Null until the first
   * report. It rides `toState()` for the Session Options readout and is restored on a
   * ConclaveHub restart (constructor `promptCache`) so the row is not blank until the pane's
   * next render; the readout is time-aware, so a value whose `expiresAt` has passed renders
   * as cold rather than as a stale warm, and a future one lets the keep-warm re-arm without a turn.
   */
  get promptCache(): PromptCacheStatus | null {
    return this._promptCache;
  }

  /** Whether the current launch carries the statusLine exporter (`MuxSession.statusLine`); undefined when unknown. */
  get statusLineExporter(): StatusLineExporter | undefined {
    return this._muxSession?.statusLine;
  }

  setPromptCache(status: PromptCacheStatus): boolean {
    return setPromptCache(this, status);
  }

  /**
   * Take the context size from a statusline report and run the threshold checks on it. The
   * token paths above cannot do this: they only run when the counter moves, and the counter
   * does not see the cached context.
   */
  noteContextReport(report: ContextReport): void {
    this._contextReport = report;
    this._autoOps.checkAutoCompact();
    this._autoOps.checkAutoClear();
  }

  /** Size of the conversation as the CLI last reported it. */
  get contextTokens(): number | undefined {
    return this._contextReport?.tokens;
  }

  get contextUsedPercent(): number | undefined {
    const report = this._contextReport;
    return report?.windowSize ? Math.min(100, (100 * report.tokens) / report.windowSize) : undefined;
  }

  /** Prompt-cache keep-warm opt-in; undefined means the app-wide default applies. */
  get keepWarmEnabled(): boolean | undefined {
    return this._keepWarmEnabled;
  }

  setKeepWarmEnabled(enabled: boolean | undefined): void {
    this._keepWarmEnabled = enabled;
  }

  /** What the keep-warm service last published for this session, or null before its first evaluation. */
  get keepWarm(): KeepWarmStatus | null {
    return this._keepWarm;
  }

  /** Replace the keep-warm status; true when it differs from the previous one. */
  setKeepWarmStatus(status: KeepWarmStatus): boolean {
    const changed = JSON.stringify(status) !== JSON.stringify(this._keepWarm);
    this._keepWarm = status;
    return changed;
  }

  /** Git fetch override for this session; undefined means the app-wide setting applies. */
  get gitFetchEnabled(): boolean | undefined {
    return this._gitFetchEnabled;
  }

  /** Interval override for this session; undefined means the app-wide setting applies. */
  get gitFetchIntervalSeconds(): number | undefined {
    return this._gitFetchIntervalSeconds;
  }

  /**
   * Set the session's override. The Session Options rows save on their own, so a caller passes what it has
   * and leaves the other half as it was; `undefined` on either means the app-wide setting applies again.
   */
  setGitFetchSettings(enabled: boolean | undefined, intervalSeconds: number | undefined): void {
    this._gitFetchEnabled = enabled;
    this._gitFetchIntervalSeconds = intervalSeconds;
  }

  /** What the fetch scheduler last reported for this session, or null before its first run. */
  get gitFetch(): GitFetchStatus | null {
    return this._gitFetch;
  }

  /** Replace the fetch status; true when it differs from the previous one. */
  setGitFetchStatus(status: GitFetchStatus): boolean {
    const changed = JSON.stringify(status) !== JSON.stringify(this._gitFetch);
    this._gitFetch = status;
    return changed;
  }

  /**
   * True while the running turn is ConclaveHub's own keep-alive nudge: its stop hook and idle
   * prompt open pre-acknowledged, and its submit moves `lastSubmitAt` (it IS a submit, and the
   * response viewer's conversation correlation needs it) but not `lastRealPromptAt`. The turn's
   * own idle prompt ends it (`endKeepAliveTurn()`), and so does any other submit: a `fromUser`
   * write, a programmatic write of anything but the nudge, or a `prompt_submitted` hook for
   * another prompt, so a prompt right after a nudge counts and alerts normally.
   */
  get keepAliveTurnActive(): boolean {
    return Date.now() < this._keepAliveTurnUntil;
  }

  beginKeepAliveTurn(windowMs: number): void {
    this._keepAliveTurnUntil = Date.now() + windowMs;
  }

  endKeepAliveTurn(): void {
    this._keepAliveTurnUntil = 0;
  }

  /** Last keystroke a person sent (`fromUser` write), epoch ms; 0 when none this process. */
  get lastHumanInputAt(): number {
    return this._lastHumanInputAt;
  }

  /**
   * Last submit that was not the keep-alive's own, from any writer or the UserPromptSubmit hook
   * (a person typing in an attached tmux client reaches ConclaveHub only through the hook); epoch
   * ms, 0 if none. The keep-warm cap counts from it; persisted so a restart keeps it.
   */
  get lastRealPromptAt(): number {
    return this._lastRealPromptAt;
  }

  /** Whether this launch carries `idleCompaction: false` (`MuxSession.idleCompactionOff`). */
  get idleCompactionOptOut(): boolean {
    return this._muxSession?.idleCompactionOff === true;
  }

  /**
   * Check if the session's process tree has active child processes beyond Claude itself.
   * Detects running bash tools, test suites, builds, servers, etc. that Claude spawned.
   *
   * The tmux pane PID is typically "claude" directly (bash exec'd into it). When Claude
   * runs a bash tool, it spawns child processes: claude → bash → npm/node/python/etc.
   * We check direct children of the pane PID, filtering out "claude" itself (for the rare
   * case where bash wraps claude and didn't exec).
   *
   * Returns an array of {pid, command} for each child process, or empty array if none.
   * Returns empty array if no mux session or on error (fail-open to avoid blocking respawn).
   */
  getActiveChildProcesses(): { pid: number; command: string }[] {
    if (!this._muxSession || !this._mux?.getChildProcesses) return [];
    return this._mux.getChildProcesses(this._muxSession.pid);
  }

  get lastPromptTime(): number {
    return this._lastPromptTime;
  }

  get taskTracker(): TaskTracker {
    return this._taskTracker;
  }

  get taskStats(): { total: number; running: number; completed: number; failed: number } {
    return this._taskTracker.getStats();
  }

  // Ralph tracking getters
  get ralphTracker(): RalphTracker {
    return this._ralphTracker;
  }

  get ralphLoopState(): RalphTrackerState {
    return this._ralphTracker.loopState;
  }

  get ralphTodos(): RalphTodoItem[] {
    return this._ralphTracker.todos;
  }

  get ralphTodoStats(): { total: number; pending: number; inProgress: number; completed: number } {
    return this._ralphTracker.getTodoStats();
  }

  get activeTools(): ActiveBashTool[] {
    return this._bashToolParser.activeTools;
  }

  // Nice priority config getters and setters
  get niceConfig(): NiceConfig {
    return { ...this._niceConfig };
  }

  /** Claude CLI startup permission mode */
  get claudeMode(): ClaudeMode {
    return this._claudeMode;
  }

  /** Allowed tools list (for 'allowedTools' mode) */
  get allowedTools(): string | undefined {
    return this._allowedTools;
  }

  /** Codex CLI configuration for this session. */
  get codexConfig(): CodexConfig | undefined {
    return this._codexConfig;
  }

  // Note: _buildPermissionArgs removed — now using buildInteractiveArgs from session-cli-builder.ts

  /**
   * Set CPU priority configuration.
   * Note: This only affects new sessions; existing running processes won't be changed.
   */
  setNice(config: Partial<NiceConfig>): void {
    if (config.enabled !== undefined) {
      this._niceConfig.enabled = config.enabled;
    }
    if (config.niceValue !== undefined) {
      // Clamp to valid range
      this._niceConfig.niceValue = Math.max(-20, Math.min(19, config.niceValue));
    }
  }

  // Session color for visual differentiation
  get color(): import('./types.js').SessionColor {
    return this._color;
  }

  setColor(color: import('./types.js').SessionColor): void {
    const validColors = ['default', 'red', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink'];
    if (validColors.includes(color)) {
      this._color = color;
    }
  }

  /**
   * Sets what is asked before a new agent process is started for this session (see
   * `_launchGuard`). The first user is the model ConclaveHub runs on this Mac: an agent is not
   * started on it while its runtime is down or its model changed. `null` removes it.
   */
  setLaunchGuard(guard: (() => Promise<string | undefined>) | null): void {
    this._launchGuard = guard;
  }

  /** Throws the guard's sentence (`LaunchRefusedError`) when a new agent process must not be started now. */
  async _assertLaunchAllowed(): Promise<void> {
    const sensitive = await sensitiveLaunchRefusal(this.launchChoice, { dir: this.workingDir, owner: this._owner });
    if (sensitive) throw new LaunchRefusedError(sensitive);
    if (!this._launchGuard) return;
    const refusal = await this._launchGuard();
    if (refusal) throw new LaunchRefusedError(refusal);
  }

  /** Effective `{ cli, endpoint, model }` for policy checks (sensitive data, free cloud tiers). */
  get launchChoice(): { cli: string; endpoint?: string; model?: string } {
    return {
      cli: this.mode,
      endpoint: this._customModel?.endpointId,
      model: this._customModel?.modelId ?? this._openCodeConfig?.model ?? this._model,
    };
  }

  // Custom Model Endpoint Profiles (docs/custom-model-endpoints-plan.md) — public-safe
  // subset only (never envKeys/configDir/launchModel, the bookkeeping for setCustomModel).
  get customModel(): CustomModelSelection | undefined {
    if (!this._customModel) return undefined;
    const { endpointId, modelId, label } = this._customModel;
    return { endpointId, modelId, label };
  }

  getCustomModelForPersist(): CustomModelBookkeeping | undefined {
    return getCustomModelForPersist(this);
  }

  setCustomModel(
    next: CustomModelBookkeeping | undefined,
    envOverrides?: Record<string, string>
  ): { removedEnvKeys: string[]; previousConfigDir: string | undefined } {
    return setCustomModel(this, next, envOverrides);
  }

  // Token tracking getters and setters
  /**
   * Fold a statusline `cost.total_cost_usd` report into the session's cost. The report is the CLI
   * process's running total, so only the increase is added, and a smaller value means a new process.
   */
  noteReportedCost(usd: number): void {
    if (!Number.isFinite(usd) || usd < 0 || usd > 1e6) return;
    this._totalCost += usd >= this._lastReportedCost ? usd - this._lastReportedCost : usd;
    this._lastReportedCost = usd;
  }

  get totalTokens(): number {
    return this._totalInputTokens + this._totalOutputTokens;
  }

  get inputTokens(): number {
    return this._totalInputTokens;
  }

  get outputTokens(): number {
    return this._totalOutputTokens;
  }

  restoreTokens(inputTokens: number, outputTokens: number, totalCost: number): void {
    return restoreTokens(this, inputTokens, outputTokens, totalCost);
  }

  get autoClearThreshold(): number {
    return this._autoOps.autoClearThreshold;
  }

  get autoClearEnabled(): boolean {
    return this._autoOps.autoClearEnabled;
  }

  get name(): string {
    return this._name;
  }

  /** An explicit rename: the name is the user's from here on and auto-naming never touches it. */
  set name(value: string) {
    this._name = value;
    this._nameSource = 'manual';
  }

  /**
   * Names the tab after its first prompt. Only a placeholder is eligible, and
   * the session stops being one whether or not the string changed: "first
   * prompt" means the first, not "every prompt until a rename". Returns
   * whether the name changed, so the caller knows whether to persist and
   * broadcast.
   */
  applyAutoName(value: string): boolean {
    if (this._nameSource !== 'placeholder') return false;
    const name = value.trim();
    if (!name) return false;
    this._nameSource = 'auto';
    if (this._name === name) return false;
    this._name = name;
    return true;
  }

  get nameSource(): SessionNameSource {
    return this._nameSource;
  }

  /**
   * The name to pin on the Claude CLI as `--name`, or undefined to let Claude title the
   * conversation itself. `--name` is the prompt-box label, the `/resume` picker entry and the
   * terminal title all at once, and a pinned title stops Claude generating its own.
   *
   * By default only a name the user chose is pinned. Pinning the `w1-myapp` placeholder gave
   * every conversation in a case the same `/resume` entry (the tab number restarts once a
   * case's tabs are closed), and an auto name is a cut of the first prompt, which Claude's
   * own generated title already beats.
   *
   * With the opt-in `pinCliSessionName` setting every non-blank tab name is pinned, so the
   * CLI's labels read the same as the tabs, at the cost of those generated titles. A rename
   * in ConclaveHub then holds only until the next turn: a process started with `--name`
   * re-appends its in-memory title (see claude-session-title.ts). The setting is re-read
   * at each spawn and respawn by {@link _refreshCliNamePin}.
   */
  get cliPinnedName(): string | undefined {
    if (!this._pinEveryCliName) return this._nameSource === 'manual' ? this._name : undefined;
    return this._name.trim() ? this._name : undefined;
  }

  /** Re-read `pinCliSessionName` so `cliPinnedName` decides per launch, with no server restart. */
  async _refreshCliNamePin(): Promise<void> {
    // Dynamic: hooks-config -> route-helpers imports Session, so a static import would be a cycle.
    const { readPinCliSessionNameEnabled } = await import('./hooks-config.js');
    this._pinEveryCliName = await readPinCliSessionNameEnabled();
  }

  setAutoClear(enabled: boolean, threshold?: number): void {
    this._autoOps.setAutoClear(enabled, threshold);
  }

  get autoCompactThreshold(): number {
    return this._autoOps.autoCompactThreshold;
  }

  get autoCompactEnabled(): boolean {
    return this._autoOps.autoCompactEnabled;
  }

  get autoCompactPrompt(): string {
    return this._autoOps.autoCompactPrompt;
  }

  setAutoCompact(enabled: boolean, threshold?: number, prompt?: string): void {
    this._autoOps.setAutoCompact(enabled, threshold, prompt);
  }

  get autoResumeEnabled(): boolean {
    return this._autoOps.autoResumeEnabled;
  }

  /** When the scheduled usage-limit auto-resume fires (epoch ms), or null. */
  get autoResumeAt(): number | null {
    return this._autoOps.autoResumeAt;
  }

  /** True while the session is paused on a Claude usage limit (auto-resume armed). */
  get isLimitPaused(): boolean {
    return this._autoOps.isLimitPaused;
  }

  setAutoResume(enabled: boolean): void {
    this._autoOps.setAutoResume(enabled);
    // Users typically enable this WHILE a session already sits paused — the
    // limit footer won't reprint on its own, so scan the recent buffer once.
    // Only a future reset time counts: stale scrollback must not arm a resume.
    if (enabled && !isExternalCliMode(this.mode)) {
      const tail = this._terminalBuffer.value.slice(-8192).replace(ANSI_ESCAPE_PATTERN_FULL, '');
      const detection = detectUsageLimitPause(tail);
      if (detection && detection.resetAt > Date.now()) {
        this._autoOps.processCleanData(tail);
      }
    }
  }

  /** Restore auto-resume state (and a pending schedule) after ConclaveHub restart. */
  restoreAutoResume(enabled: boolean, resumeAt?: number): void {
    this._autoOps.restoreAutoResume(enabled, resumeAt);
  }

  get imageWatcherEnabled(): boolean {
    return this._imageWatcherEnabled;
  }

  set imageWatcherEnabled(enabled: boolean) {
    this._imageWatcherEnabled = enabled;
  }

  /** Whether this session is pinned to the top of the session manager (COD-139). */
  get pinned(): boolean {
    return this._pinned;
  }

  /** When the session was pinned (epoch ms), or null when unpinned. */
  get pinnedAt(): number | null {
    return this._pinnedAt;
  }

  /**
   * Set pin state (COD-139). Pinning stamps pinnedAt with now so the pinned
   * group orders most-recently-pinned first; unpinning clears it. Idempotent:
   * re-pinning an already-pinned session refreshes its pinnedAt.
   */
  setPinned(pinned: boolean): void {
    this._pinned = pinned;
    this._pinnedAt = pinned ? Date.now() : null;
  }

  /**
   * Restore a pin from a persisted record, keeping the moment it was pinned.
   *
   * `setPinned()` stamps `pinnedAt` with now, which is right for a user pinning a
   * session and wrong for a restore: the session-manager orders its pinned group
   * by that stamp, so a restored session would jump to the front of a list it had
   * been sitting further down.
   */
  restorePin(pinned: boolean, pinnedAt?: number): void {
    this._pinned = pinned;
    this._pinnedAt = pinned ? (pinnedAt ?? Date.now()) : null;
  }

  get flickerFilterEnabled(): boolean {
    return this._flickerFilterEnabled;
  }

  set flickerFilterEnabled(enabled: boolean) {
    this._flickerFilterEnabled = enabled;
  }

  isIdle(): boolean {
    return this._status === 'idle';
  }

  isBusy(): boolean {
    return this._status === 'busy';
  }

  isRunning(): boolean {
    return this._status === 'idle' || this._status === 'busy';
  }

  get attachmentHistory(): SessionAttachmentHistoryItem[] {
    return sanitizeAttachmentHistory(this._attachmentHistory);
  }

  upsertAttachmentHistory(item: SessionAttachmentHistoryItem): void {
    this._attachmentHistory = upsertAttachmentHistoryList(this._attachmentHistory, item);
  }

  restoreAttachmentHistory(history: SessionAttachmentHistoryItem[] | undefined): void {
    return restoreAttachmentHistory(this, history);
  }

  getAttachmentHistoryForPersist(): SessionAttachmentHistoryItem[] | undefined {
    return this._attachmentHistory.length > 0 ? this._attachmentHistory.map((item) => ({ ...item })) : undefined;
  }

  toState(): SessionState {
    return toState(this);
  }

  getEnvOverridesForPersist(): Record<string, string> | undefined {
    return getEnvOverridesForPersist(this);
  }

  toDetailedState() {
    return toDetailedState(this);
  }

  toLightDetailedState() {
    return toLightDetailedState(this);
  }

  _setupOrAttachMuxSession(options: {
    respawnPaneOptions: import('./mux-interface.js').RespawnPaneOptions;
    createSessionOptions: import('./mux-interface.js').CreateSessionOptions;
    spawnErrLabel: string;
  }): Promise<{ isRestored: boolean; respawnedResumeId?: string; respawnedDeadPane: boolean }> {
    return setupOrAttachMuxSession(this, options);
  }

  reattachRemote(): Promise<boolean> {
    return reattachRemote(this);
  }

  /**
   * Kill and relaunch this session's CLI process IN PLACE — same pane, same tmux
   * session, fresh env/args from current state. Custom Model Endpoint Profiles
   * (docs/custom-model-endpoints-plan.md) is the first caller: after `setCustomModel()` merges new
   * env vars into `_envOverrides`, the running CLI process still has the OLD env
   * (inherited at its own process start, not live-reloaded), so switching a
   * session's model/endpoint requires this restart to actually take effect.
   *
   * A GENERALIZED {@link reattachRemote} with the `!this._remote` guard dropped —
   * `_buildRespawnPaneOptions()` already passes `remote: this._remote` through
   * unconditionally, so `mux.respawnPane()` builds the right command either way
   * (a local session gets `respawn-pane -k` + the real launch line, which is the
   * kill-and-relaunch this method exists for; a remote session gets the existing
   * reattach-to-durable-tmux behavior). Deliberately does NOT check `isBusy()` —
   * that's the caller's job (mirrors `/interactive`'s guard), since a raw restart
   * primitive shouldn't itself decide when it's safe to use.
   *
   * @returns true if the pane was respawned, false otherwise (no mux session, or
   *   the mux session is gone — see {@link reattachRemote} for that reasoning).
   */
  async restartCli(): Promise<boolean> {
    return this._withPaneLifecycle(() => doRestartCli(this));
  }

  _buildRespawnPaneOptions(): import('./mux-interface.js').RespawnPaneOptions {
    return buildRespawnPaneOptions(this);
  }

  _buildRespawnPaneOptionsWithResumePin(): Promise<import('./mux-interface.js').RespawnPaneOptions> {
    return buildRespawnPaneOptionsWithResumePin(this);
  }

  /**
   * The session's Claude config dir when it has been relocated (#255), else undefined.
   * Public for the edit history reader, which looks for the transcript there.
   */
  claudeConfigDir(): string | undefined {
    // Trimmed like `claudeProjectsDir()` trims the process-wide override: the
    // envOverrides schema validates keys only, and a whitespace-only value would
    // otherwise resolve to a relative path and read "no transcript" for everything.
    return this._envOverrides?.CLAUDE_CONFIG_DIR?.trim() || undefined;
  }

  _withCustomModelLaunchModel<
    T extends import('./mux-interface.js').RespawnPaneOptions | import('./mux-interface.js').CreateSessionOptions,
  >(options: T): T {
    return withCustomModelLaunchModel(this, options);
  }

  _pinOmpRespawnId(): void {
    return pinOmpRespawnId(this);
  }

  _handleTerminalOutput(data: string): void {
    return handleTerminalOutput(this, data);
  }

  /**
   * End a start that cannot reach an adopted session's wrapper.
   *
   * ⚠️ Never the direct-PTY fallback. What that starts is a NEW process on THIS host
   * (`claude --dangerously-skip-permissions`, or a server-account shell) in the neutral
   * `/tmp`, under a tab still carrying the foreign session's name, so someone who opened an
   * ssh or container session would end up typing into this machine. `_useMux` stays on, so
   * the next start, which is what selecting the tab sends, tries the wrapper again.
   *
   * The `error` event is what the tab shows: the browser's re-attach does not read the
   * route's answer.
   */
  _failAdoptedStart(err: unknown): never {
    const message = `Could not attach to ${this._adopt?.targetSession}: ${getErrorMessage(err)}`;
    console.error(`[Session] ${message}`);
    this._status = 'stopped';
    this.emit('error', message);
    throw new Error(message);
  }

  startInteractive(): Promise<void> {
    return startInteractive(this);
  }

  /**
   * Clear the interactive-PTY exit circuit breaker (COD-118).
   *
   * Called on an EXPLICIT, user-initiated (re)start so an intentional restart is
   * never blocked by a prior crash-loop trip. Automatic recovery/reconnect paths
   * must NOT call this — that's the whole point of the breaker.
   */
  resetRespawnBreaker(): void {
    this._ptyExitBreaker.reset();
    this._respawnBlocked = false;
  }

  /** Whether the interactive-PTY exit circuit breaker is currently tripped (COD-118). */
  get respawnBlocked(): boolean {
    return this._respawnBlocked;
  }

  _maybeAcceptTrustDialog(): void {
    return maybeAcceptTrustDialog(this);
  }

  _detectInteractiveActivity(data: string): void {
    return detectInteractiveActivity(this, data);
  }

  _probePaneWorking(): boolean | null {
    return probePaneWorking(this);
  }

  _readScreenModel(paneText: string | null): void {
    return noteScreenModel(this, paneText);
  }

  noteReportedModel(source: ReportedModelSource, raw: unknown): boolean {
    return noteReportedModel(this, source, raw);
  }

  /**
   * The model this session runs as far as the server knows, and where that came from:
   * the custom endpoint's model, else the newest report from the CLI, else the launch
   * model (src/session-display-model.ts). Undefined when none is known.
   */
  get displayModel(): DisplayModel | undefined {
    return resolveDisplayModel({
      customModelId: this._customModel?.modelId,
      reported: this._reportedModel,
      configModel: this._configModel,
      launchModel: launchModelFor(this.mode, launchOptionBag(this)),
    });
  }

  _paneAwaitsWorkers(paneText: string): boolean {
    return paneAwaitsWorkers(this, paneText);
  }

  /** Whether this capture shows a dialog the CLI is blocked on. See `isBlockedScreen()`. */
  _paneShowsBlocked(paneText: string): boolean {
    const pattern = blockedLinePattern(this);
    return pattern ? isBlockedScreen(paneText, pattern, this._blockedWindow) : false;
  }

  _clearScreenBlocked(): void {
    return clearScreenBlocked(this);
  }

  _workingLinePattern(): RegExp {
    return workingLinePattern(this);
  }

  /**
   * Mark the pane as working. Idempotent: `working` is emitted on the transition
   * only, so the per-chunk detectors can all call it freely.
   *
   * Deliberately does NOT cancel a pending idle confirmation. That confirmation
   * is what eventually notices the turn ended, and it already refuses to fire
   * while the pane is noisy, and cancelling it here would leave a session that
   * finished during a lull with nothing armed to ever call it idle.
   */
  _markWorking(): void {
    if (this._isWorking) return;
    this._isWorking = true;
    this._status = 'busy';
    this.emit('working');
    this._autoOps.notifyWorking();
  }

  /**
   * Arm the launch settle (`_settlePaneStartup`) for a pane `startInteractive()` just
   * started or re-attached, when one applies:
   * - a NEW pane of an external CLI, whose TUI has no ❯ for the Claude wait to find;
   * - a RESTORED pane (ConclaveHub restart, auto-reattach, tile Attach) of a CLI that
   *   declares no `capabilities.workDetect`. It is `busy` from `_resetBuffers()` like a
   *   new pane, and with no composer glyph to arm `_confirmIdle()` nothing else would
   *   ever settle it. A restored claude or codex pane is left to its glyph, which
   *   reads the screen first, so a restart in mid-turn is never called idle.
   */
  _armPaneSettle(isRestored: boolean): void {
    const applies = isRestored ? !getCli(this.mode)?.capabilities.workDetect : isExternalCliMode(this.mode);
    if (!applies) return;
    const armedAt = Date.now();
    this._promptCheckTimeout = setTimeout(() => this._settlePaneStartup(!isRestored, armedAt), 3000);
  }

  _settlePaneStartup(refreshScreen: boolean, armedAt: number): void {
    return settlePaneStartup(this, refreshScreen, armedAt);
  }

  _maybeCaptureOmpSessionId(): void {
    return maybeCaptureOmpSessionId(this);
  }

  _processExpensiveParsers(rawData: string): void {
    return processExpensiveParsers(this, rawData);
  }

  startShell(): Promise<void> {
    return startShell(this);
  }

  runPrompt(
    prompt: string,
    options?: { model?: string; onProgress?: (info: { tokens?: number; status?: string }) => void }
  ): Promise<{ result: string; cost: number }> {
    return runPrompt(this, prompt, options);
  }

  _resetBuffers(): void {
    this._status = 'busy';
    this._terminalBuffer.clear();
    this._textOutput.clear();
    this._errorBuffer = '';
    this._messages = [];
    this._lineBuffer = '';
    this._altScreenSeqCarry = '';
    // A restarted pane starts with no mouse mode: the new program has not asked
    // for one yet, and carrying the old CLI's state over would report clicks
    // into a program that never enabled tracking.
    this._cliMouseModes.clear();
    syncCliMouseTracking(this);
    // Nor does it start inside a dialog. Announced, so a pending alert for the old
    // pane's dialog is resolved rather than left behind it.
    this._clearScreenBlocked();
    this._markActivity(true);
  }

  parseTokensFromStatusLine(cleanData: string): void {
    return parseTokensFromStatusLine(this, cleanData);
  }

  parseClaudeCodeInfo(cleanData: string): void {
    return parseClaudeCodeInfo(this, cleanData);
  }

  // Note: checkAutoCompact/checkAutoClear moved to SessionAutoOps (this._autoOps)

  private readonly _inspectionInstance = uuidv4();
  _guardedPaneRevision = 0;
  _guardedGeometryRevision = 0;
  _guardedInputRevision = 0;
  _guardedPendingWrites = 0;
  _guardedSubmitInFlight = false;
  /**
   * Input that arrived while a guarded submit held the lease, in arrival order. Each
   * entry runs when the lease is released; an entry that returns a promise (a mux
   * write, a named key) is waited for before the next runs, so nothing overtakes it.
   */
  _guardedHeld: Array<{ run: () => void | Promise<unknown>; bytes: number }> = [];
  _guardedHeldBytes = 0;
  /** True while the drain waits for a held asynchronous write to finish. */
  _guardedHeldDraining = false;
  static readonly MAX_GUARDED_HELD_INPUTS = MAX_GUARDED_HELD_INPUTS;
  static readonly MAX_GUARDED_HELD_BYTES = MAX_GUARDED_HELD_BYTES;
  /** Ephemeral identity, never persisted or based on a potentially reused pid alone. */
  get inspectionGeneration(): string {
    return `${this._inspectionInstance}:${this._guardedPaneRevision}:${this.owner ?? ''}`;
  }
  /** Staging additionally binds geometry; transcript cursors survive a terminal resize. */
  get guardedInputGeneration(): string {
    return `${this.inspectionGeneration}:${this._guardedGeometryRevision}`;
  }
  get guardedInputPendingWrites(): number {
    return this._guardedPendingWrites;
  }
  /**
   * True while a guarded submit holds the input lease (a few milliseconds). Input that
   * arrives in that span is held and written after it (see {@link guardedInputHeld}).
   */
  get guardedSubmitInFlight(): boolean {
    return this._guardedSubmitInFlight;
  }
  /**
   * True while input is being held behind a guarded submit: the lease itself, or held
   * input not yet written after it. A write that is not routed through
   * {@link holdForGuardedLease} must refuse in this window, or it overtakes held input.
   * `write()` is the known exception: it refuses during the lease only, since the drain
   * writes held input through it, so a direct `write()` caller (cron's `paste` mode in
   * `cron/cron-service.ts`) can still land ahead of input that is draining.
   */
  get guardedInputHeld(): boolean {
    return this._guardedSubmitInFlight || this._guardedHeld.length > 0 || this._guardedHeldDraining;
  }

  holdForGuardedLease(run: () => void | Promise<unknown>, bytes = 0, data?: string): 'free' | 'held' | 'full' {
    return holdForGuardedLease(this, run, bytes, data);
  }

  _inGuardedTurn<T>(write: () => Promise<T>, whenFull: () => T): Promise<T> {
    return inGuardedTurn(this, write, whenFull);
  }
  /** Expose only the path selection needed for attributed Codex evidence, never credentials. */
  getCodexHomeOverride(): string | undefined {
    return this._envOverrides?.CODEX_HOME || undefined;
  }
  _observeGuardedKeyboardInput(data: string): void {
    if (data && isKeyboardTerminalInput(data)) this._guardedInputRevision++;
  }
  guardedInputSnapshot(): GuardedInputSnapshot | null {
    return readGuardedInputSnapshot(this, false);
  }

  stageGuardedInput(message: string): Promise<boolean> {
    return stageGuardedInput(this, message);
  }

  submitGuardedInput(expected: GuardedInputSnapshot): Promise<boolean> {
    return submitGuardedInput(this, expected);
  }

  performAuxiliaryInput(operation: () => Promise<void>): Promise<void> {
    return performAuxiliaryInput(this, operation);
  }
  /**
   * Sends input directly to the PTY process.
   *
   * For interactive sessions, this is how you send user input to Claude.
   * Remember to include `\r` (carriage return) to simulate pressing Enter.
   *
   * @example
   * ```typescript
   * session.write('hello world');  // Text only, no Enter
   * session.write('\r');           // Enter key
   * session.write('ls -la\r');     // Command with Enter
   * ```
   *
   * @param data - The input data to send (text, escape sequences, etc.)
   * @returns true if the data reached a PTY. A session whose PTY is gone still
   * discards the data, but it used to do so with no signal at all — which is how
   * input could disappear while the caller believed it had been delivered.
   */
  write(data: string, options: SessionWriteOptions = {}): boolean {
    this._observeGuardedKeyboardInput(data);
    // The lease only, not the drain, which writes held input through here (see guardedInputHeld).
    if (this._guardedSubmitInFlight) return false;
    const submittedPrompt = this._trackSubmit(data, options);
    if (!this.ptyProcess) return false;
    this.ptyProcess.write(data);
    this._emitSubmittedPrompt(submittedPrompt);
    return true;
  }

  // ── Conversation tracking ─────────────────────────────────────────────
  // When this pane last submitted a message (Enter). The response-viewer
  // correlates this against the CLI's own history.jsonl entry timestamps to
  // find the conversation the pane is ACTUALLY on — the only signal that
  // survives /clear, /resume, /new and /fork typed inside the TUI itself,
  // none of which announce themselves on the PTY's stdout.
  _lastSubmitAt = 0;

  /** Wall-clock ms of this pane's last Enter; 0 if it has never submitted. */
  get lastSubmitAt(): number {
    return this._lastSubmitAt;
  }

  _trackSubmit(data: string, options: SessionWriteOptions): string[] {
    return trackSubmit(this, data, options);
  }

  /**
   * Feeds user input that reaches the pane AROUND the write paths: the
   * send-key route injects Shift+Enter's line feed through `tmux send-keys -H`
   * directly, and without this the two lines of a prompt joined with no
   * separator. Reports submissions like a write would (a line feed never is one).
   */
  trackUserInput(data: string): void {
    this._observeGuardedKeyboardInput(data);
    if (!this._acceptsPrompts) return;
    this._emitSubmittedPrompt(this._submittedPromptTracker.feed(data));
  }

  _emitSubmittedPrompt(prompts: string[]): void {
    for (const prompt of prompts) {
      this.emit('promptSubmitted', prompt);
    }
  }

  /**
   * A prompt was submitted, reported by the CLI's own UserPromptSubmit hook.
   * `_trackSubmit` only sees input that flows through ConclaveHub's write path, so
   * a pane the user drives by attaching to tmux directly never stamped this and
   * `lastSubmitAt` stayed 0 for its whole life.
   *
   * `prompt` is the hook's own prompt text: anything but the keep-alive's ends the keep-alive
   * window, because a person typing in an attached tmux client reaches ConclaveHub only here, and
   * their prompt must count as real and alert normally.
   */
  markPromptSubmitted(prompt?: string): void {
    this._guardedInputRevision++;
    if (prompt !== undefined && prompt.trim() !== KEEP_WARM_NUDGE) this._keepAliveTurnUntil = 0;
    this._stampSubmit();
  }

  /** Every submit moves `lastSubmitAt`; only one outside a keep-alive turn moves `lastRealPromptAt`. */
  _stampSubmit(): void {
    this._lastSubmitAt = Date.now();
    if (!this.keepAliveTurnActive) this._lastRealPromptAt = this._lastSubmitAt;
  }

  /**
   * Per-client highest-applied input sequence, for exactly-once input delivery.
   * Keyed by the web client's stable `clientId`. Bounded so many devices over a
   * long-lived session can't grow it without limit (insertion order = MRU, so
   * eviction drops the least-recently-active client).
   */
  _appliedInputSeq = new Map<string, number>();

  /**
   * Decide whether an input frame should be applied to the PTY or skipped as a
   * duplicate redelivery. Returns true exactly once per (clientId, seq): the
   * first time a seq strictly greater than the client's last-applied is seen.
   * A redelivery of an already-applied seq (the client never got our ACK and
   * resent) returns false. Callers should ACK regardless — a duplicate is, from
   * the client's view, "delivered" — and only `write()` the PTY when this is
   * true. Relies on the client delivering one client's frames in seq order over
   * a single ordered stream, so `seq <= last` ⇒ already applied.
   *
   * Without this, the client's at-least-once redelivery (needed because a
   * half-open socket silently drops frames with no error) would type a prompt
   * twice whenever an ACK is lost after the write landed.
   */
  /**
   * The highest input seq recorded for `clientId`, or 0 when this session has
   * never seen it.
   *
   * Reported back on a REJECTED (duplicate) frame so the client can lift its own
   * counter above this watermark. Without that number a client whose persisted
   * counter fell behind ours has no way to find its way out: every fresh
   * keystroke it sends lands at or below the watermark, is dropped as a
   * duplicate, and is ACKed anyway — so the UI looks healthy while nothing is
   * delivered, and a reload restores the same stale counter from localStorage.
   */
  lastInputSeq(clientId: string): number {
    return this._appliedInputSeq.get(clientId) ?? 0;
  }

  shouldApplyInput(clientId: string, seq: number): boolean {
    return shouldApplyInput(this, clientId, seq);
  }

  /**
   * Undo the bookkeeping of {@link shouldApplyInput} for a delivery that failed.
   *
   * Without this, the reliable-delivery layer guarantees exactly-once delivery of
   * something that may never have been delivered: the seq is recorded as applied
   * BEFORE the write is attempted, so a client retry — the very mechanism the seq
   * exists for — is rejected as a duplicate and the input is lost for good.
   *
   * Only rolls back if `seq` is still the newest recorded one; a later input has
   * already superseded it and must not be re-opened.
   */
  forgetInputSeq(clientId: string, seq: number): void {
    if (this._appliedInputSeq.get(clientId) === seq) {
      this._appliedInputSeq.set(clientId, seq - 1);
    }
  }

  writeViaMux(data: string, options: SessionWriteOptions = {}): Promise<boolean> {
    return writeViaMux(this, data, options);
  }

  /**
   * Arm the composer check for a prompt that went out some other way than
   * `writeViaMux`, e.g. cron's paste mode, which writes the body raw and its Enter
   * separately. `text` is what the composer line starts with while the prompt is still
   * unsent; the check re-presses Enter only while that holds.
   */
  verifySubmitted(text: string): void {
    verifySubmitted(this, `${text}\r`);
  }

  /** Current PTY dimensions — used to skip no-op resizes that trigger Ink redraws */
  _ptyCols = 120;
  _ptyRows = 40;

  /**
   * Record the geometry a PTY was just spawned at. A reattached pane keeps the
   * tmux window's size, not the constructor's 120x40, and without this
   * `ptyGeometry` reported the old numbers for a live pane and the dedupe in
   * `resize()` skipped a real resize that happened to match them.
   */
  _notePtySpawnGeometry(cols: number, rows: number): void {
    this._guardedPaneRevision++;
    this._ptyCols = cols;
    this._ptyRows = rows;
  }

  /**
   * The geometry the CLI is actually drawing for, or null when nothing is
   * drawing.
   *
   * Exposed because `resize()` can decline a request outright (arbitration
   * below) and the asking client has no other way to find out: a browser
   * terminal that keeps a shape the PTY refused renders garbled output rather
   * than wrong-sized output, because Claude Code's repaints are computed from
   * the width it was told (issue #464). Both transports report this back.
   *
   * ⚠️ NULL WITHOUT A PANE, never the field values. The fields are seeded at
   * spawn (`_notePtySpawnGeometry`) and moved by `resize()`, but a session with
   * a dead pane (or one created through the API and never started) still
   * holds the constructor defaults of 120x40, or the size of a pane that is
   * gone. Reporting those made a client adopt a size no process had ever
   * been told, and on anything narrower than 120 columns it claimed another
   * device owned the pane when none existed. `reconcilePtyGeometry` treats a
   * report with no finite numbers as no evidence, which is the truth here.
   */
  get ptyGeometry(): { cols: number; rows: number } | null {
    return this.ptyProcess ? { cols: this._ptyCols, rows: this._ptyRows } : null;
  }

  /**
   * Live WebSocket connections that have announced a desktop viewport for this
   * session. While at least one is registered, small-viewport (mobile/tablet)
   * resizes are ignored so a phone glancing at the session can't reflow the
   * PTY under an active desktop view. Claims are connection-scoped: ws-routes
   * registers them on a desktop-typed resize and releases them on socket
   * close, so a mobile-only session (no desktop connected) keeps full control
   * of its own size — including narrowing below the spawn default.
   *
   * Deliberate tradeoff: claims are WS-only because only a socket has a
   * liveness signal. A desktop degraded to the stateless HTTP resize fallback
   * still applies its typed resizes but holds no claim, so a concurrent phone
   * can reflow it. This is cooperative UX arbitration, not a security
   * boundary — untyped (legacy/API) resizes bypass claims by design.
   */
  _desktopSizeClaims = new Set<symbol>();

  static readonly DESKTOP_CLAIM_IDLE_MS = DESKTOP_CLAIM_IDLE_MS;

  /** Last evidence of a live desktop user (claim registered / typed input). */
  _lastDesktopActivityAt = 0;

  /** Last desktop-typed dimensions, for re-asserting after a mobile override. */
  _lastDesktopDims: { cols: number; rows: number } | null = null;

  /** True while a small viewport reflowed the pane past an idle desktop claim. */
  _mobileSizeOverride = false;

  /** Register a live desktop sizing claim (see _desktopSizeClaims). */
  claimDesktopSizing(token: symbol): void {
    this._desktopSizeClaims.add(token);
    this._lastDesktopActivityAt = Date.now();
  }

  /** Release a desktop sizing claim when its connection goes away. */
  releaseDesktopSizing(token: symbol): void {
    this._desktopSizeClaims.delete(token);
  }

  /**
   * Record desktop user activity (typed input over a claim-holding socket).
   * If a phone reflowed the pane while the desktop was idle, the desktop
   * layout is restored — "whoever is actively using the session wins".
   */
  noteDesktopActivity(): void {
    this._lastDesktopActivityAt = Date.now();
    if (this._mobileSizeOverride && this._lastDesktopDims) {
      this._mobileSizeOverride = false;
      this.resize(this._lastDesktopDims.cols, this._lastDesktopDims.rows, { viewportType: 'desktop' });
    }
  }

  resize(cols: number, rows: number, options: { viewportType?: ResizeViewportType; force?: boolean } = {}): void {
    return resize(this, cols, rows, options);
  }

  static readonly FORCED_RESIZE_NUDGE_MS = FORCED_RESIZE_NUDGE_MS;

  applyResize(cols: number, rows: number): void {
    if (!IS_TEST_MODE && this._mux && this._muxSession) {
      this._mux.resizeWindow?.(this._muxSession.muxName, cols, rows);
    }
    this.ptyProcess?.resize(cols, rows);
  }

  // Legacy method for compatibility with session-manager
  async start(): Promise<void> {
    this._status = 'idle';
  }

  sendInput(input: string): Promise<void> {
    return sendInput(this, input);
  }

  cleanupTrackerListeners(): void {
    return cleanupTrackerListeners(this);
  }

  stop(killMux: boolean = true): Promise<void> {
    return stop(this, killMux);
  }

  assignTask(taskId: string): void {
    this._currentTaskId = taskId;
    this._status = 'busy';
    this._terminalBuffer.clear();
    this._textOutput.clear();
    this._errorBuffer = '';
    this._messages = [];
    this._markActivity(true);
  }

  clearTask(): void {
    this._currentTaskId = null;
    this._status = 'idle';
    this._markActivity(true);
  }

  getOutput(): string {
    return this._textOutput.value;
  }

  getError(): string {
    return this._errorBuffer;
  }

  getTerminalBuffer(): string {
    return this._terminalBuffer.value;
  }

  clearBuffers(): void {
    this._terminalBuffer.clear();
    this._textOutput.clear();
    this._errorBuffer = '';
    this._messages = [];
    this._taskTracker.clear();
    this._ralphTracker.clear();
  }
}
