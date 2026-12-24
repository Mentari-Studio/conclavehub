/**
 * @fileoverview What a session writes to disk, sends to a page and takes back after a restart.
 */
import { SessionState, type PaneExit } from '../types.js';
import { MAX_TERMINAL_BUFFER_SIZE, MAX_TEXT_OUTPUT_SIZE, MAX_MESSAGES } from '../config/buffer-limits.js';
import type { SessionAttachmentHistoryItem } from '../types/session.js';
import type { Session } from '../session.js';
import { cliTakesSessionModel } from './cli-traits.js';

/** What this file reads and calls on the session. */
type Host = Pick<
  Session,
  | '_adopt'
  | '_advisorModel'
  | '_antigravityConfig'
  | '_attachmentHistory'
  | '_autoOps'
  | '_claudeSessionChain'
  | '_claudeSessionId'
  | '_cliAccountType'
  | '_cliLatestVersion'
  | '_cliModel'
  | '_cliMouseTracking'
  | '_cliVersion'
  | '_codexConfig'
  | '_color'
  | '_contextReport'
  | '_copilotConfig'
  | '_currentTaskId'
  | '_deepSeekConfig'
  | '_docker'
  | '_effort'
  | '_envOverrides'
  | '_flickerFilterEnabled'
  | '_geminiConfig'
  | '_gitFetch'
  | '_gitFetchEnabled'
  | '_gitFetchIntervalSeconds'
  | '_grokConfig'
  | '_imageWatcherEnabled'
  | '_isWorking'
  | '_jcodeConfig'
  | '_keepWarm'
  | '_keepWarmEnabled'
  | '_lastPromptTime'
  | '_lastRealPromptAt'
  | '_lastSubmitAt'
  | '_liveWorktree'
  | '_messages'
  | '_model'
  | '_name'
  | '_nameSource'
  | '_niceConfig'
  | '_ompConfig'
  | '_openCodeConfig'
  | '_owner'
  | '_paneCwd'
  | '_paneExit'
  | '_parentSessionId'
  | '_piConfig'
  | '_pinned'
  | '_pinnedAt'
  | '_promptCache'
  | '_ralphTracker'
  | '_remote'
  | '_respawnBlocked'
  | '_resumeSessionId'
  | '_status'
  | '_taskTracker'
  | '_terminalBuffer'
  | '_textOutput'
  | '_totalCost'
  | '_totalInputTokens'
  | '_totalOutputTokens'
  | '_watching'
  | '_wireActivityAt'
  | 'attachmentHistory'
  | 'createdAt'
  | 'customModel'
  | 'displayModel'
  | 'id'
  | 'mode'
  | 'paneExitApplies'
  | 'pid'
  | 'statusLineExporter'
  | 'toLightDetailedState'
  | 'toState'
  | 'upsertAttachmentHistory'
  | 'workingDir'
>;

/**
 * Record what the mux layer observed of this pane's agent, and say whether
 * that changed the answer. The caller persists and broadcasts on a true.
 *
 * A session the field does not apply to is forced to UNKNOWN here rather than
 * at the reporting end, so the rule lives in one place and the mux layer stays
 * free to report the raw pane reading its own remote-reconnect watcher needs.
 */
export function setPaneExit(session: Host, next: PaneExit | undefined): boolean {
  const resolved = session.paneExitApplies ? (next ?? null) : null;
  const prev = session._paneExit;
  if (prev === resolved) return false;
  if (
    prev !== null &&
    resolved !== null &&
    prev.status === resolved.status &&
    prev.signal === resolved.signal &&
    prev.at === resolved.at
  ) {
    return false;
  }
  session._paneExit = resolved;
  return true;
}

export function restoreAttachmentHistory(session: Host, history: SessionAttachmentHistoryItem[] | undefined): void {
  session._attachmentHistory = [];
  for (const item of [...(history ?? [])].reverse()) {
    // Guard against malformed/legacy on-disk entries (null, non-object, or
    // missing required fields). historyKey() dereferences source/fileName, so
    // a bad item would otherwise throw inside the constructor and abort the
    // entire mux-recovery loop.
    if (!item || typeof item !== 'object' || !item.source || !item.fileName) continue;
    session.upsertAttachmentHistory(item);
  }
}

export function toState(session: Host): SessionState {
  return {
    id: session.id,
    pid: session.pid,
    status: session._status,
    workingDir: session.workingDir,
    paneCwd: session._paneCwd,
    // The wire keeps `liveWorktree` inside `workingDir` only; an outside answer rides its own field.
    liveWorktree: session._liveWorktree?.outside ? undefined : session._liveWorktree,
    outsideWorktree: session._liveWorktree?.outside ? session._liveWorktree : undefined,
    remote: session._remote,
    docker: session._docker,
    adopt: session._adopt,
    owner: session._owner,
    parentSessionId: session._parentSessionId,
    currentTaskId: session._currentTaskId,
    createdAt: session.createdAt,
    // The wire twin, not the private stamp: it survives the post-recovery
    // attach repaint, so the home screens' quiet ordering survives a restart.
    lastActivityAt: session._wireActivityAt,
    name: session._name,
    nameSource: session._nameSource,
    mode: session.mode,
    autoClearEnabled: session._autoOps.autoClearEnabled,
    autoClearThreshold: session._autoOps.autoClearThreshold,
    autoCompactEnabled: session._autoOps.autoCompactEnabled,
    autoCompactThreshold: session._autoOps.autoCompactThreshold,
    autoCompactPrompt: session._autoOps.autoCompactPrompt,
    autoResumeEnabled: session._autoOps.autoResumeEnabled,
    autoResumeAt: session._autoOps.autoResumeAt ?? undefined,
    promptCache: session._promptCache ?? undefined,
    contextWindowSize: session._contextReport?.windowSize,
    statusLineExporter: session.statusLineExporter,
    keepWarmEnabled: session._keepWarmEnabled,
    keepWarm: session._keepWarm ?? undefined,
    gitFetchEnabled: session._gitFetchEnabled,
    gitFetchIntervalSeconds: session._gitFetchIntervalSeconds,
    gitFetch: session._gitFetch ?? undefined,
    imageWatcherEnabled: session._imageWatcherEnabled,
    pinned: session._pinned || undefined,
    pinnedAt: session._pinned ? (session._pinnedAt ?? undefined) : undefined,
    totalCost: session._totalCost,
    inputTokens: session._totalInputTokens,
    outputTokens: session._totalOutputTokens,
    ralphEnabled: session._ralphTracker.enabled,
    ralphAutoEnableDisabled: session._ralphTracker.autoEnableDisabled || undefined,
    ralphCompletionPhrase: session._ralphTracker.loopState.completionPhrase || undefined,
    niceEnabled: session._niceConfig.enabled,
    niceValue: session._niceConfig.niceValue,
    color: session._color,
    flickerFilterEnabled: session._flickerFilterEnabled,
    cliMouseTracking: session._cliMouseTracking || undefined,
    cliVersion: session._cliVersion || undefined,
    cliModel: session._cliModel || undefined,
    cliAccountType: session._cliAccountType || undefined,
    cliLatestVersion: session._cliLatestVersion || undefined,
    openCodeConfig: session._openCodeConfig,
    codexConfig: session._codexConfig,
    geminiConfig: session._geminiConfig,
    antigravityConfig: session._antigravityConfig,
    piConfig: session._piConfig,
    grokConfig: session._grokConfig,
    copilotConfig: session._copilotConfig,
    jcodeConfig: session._jcodeConfig,
    deepSeekConfig: session._deepSeekConfig,
    ompConfig: session._ompConfig,
    resumeSessionId: session._resumeSessionId,
    effort: session._effort,
    // Claude only: for any other CLI `_model` is inert (its model lives in its own config
    // object) and may be the app-wide Claude default cron handed it.
    model: cliTakesSessionModel(session.mode) ? session._model : undefined,
    advisorModel: session._advisorModel,
    customModel: session.customModel,
    displayModel: session.displayModel,
    // COD-118: runtime-only — surfaced so the frontend can require explicit user
    // intent before restarting a crash-looped session. Deliberately NOT restored
    // by the constructor: a ConclaveHub restart starts with a fresh breaker so boot
    // recovery can re-attach.
    respawnBlocked: session._respawnBlocked || undefined,
    // Mentari-Studio/conclavehub#446 — the agent in this pane has exited, published here so
    // it rides the existing `session:updated` broadcast and lands in state.json
    // through the same persist. `status` and `pid` above stay untouched by it.
    paneExit: session._paneExit ?? undefined,
    attachmentHistory: session.attachmentHistory.length > 0 ? session.attachmentHistory : undefined,
    lastSubmitAt: session._lastSubmitAt || undefined,
    lastRealPromptAt: session._lastRealPromptAt || undefined,
    // Only a chain the CLI's own hooks vouched for is persisted, and only when
    // the pane actually moved conversation. Its LAST entry is the live one, so
    // it is also what restores `claudeSessionId` across a restart — `start()`
    // resets that field to the launch id at three separate points, which is
    // why a recovered pane otherwise shows its pre-/clear transcript forever.
    claudeSessionChain: session._claudeSessionChain.length > 0 ? [...session._claudeSessionChain] : undefined,
    // envOverrides intentionally NOT on the public SessionState type — they must not
    // leak into SSE / GET /api/sessions broadcasts (schema allows OPENCODE_*, which
    // can carry secrets). For disk persistence, session-manager calls
    // getEnvOverridesForPersist() and writes alongside state.
  };
}

/**
 * Returns a subset of env overrides safe for disk persistence (state.json).
 * Only non-sensitive `CLAUDE_CODE_*` keys plus CLAUDE_CONFIG_DIR (a path, not
 * a secret — and losing it across a restart would silently move a session back
 * to the default Claude account, #255) are included. `OPENCODE_*` keys are
 * filtered out because the schema permits them and they can carry secrets
 * (e.g., OPENCODE_API_KEY); secrets must not land in `~/.conclavehub/state.json`.
 * Must NOT be included in any API-bound serializer — see toState() comment.
 */
export function getEnvOverridesForPersist(session: Host): Record<string, string> | undefined {
  if (!session._envOverrides) return undefined;
  const safe: Record<string, string> = {};
  for (const [key, value] of Object.entries(session._envOverrides)) {
    if (key.startsWith('CLAUDE_CODE_') || key === 'CLAUDE_CONFIG_DIR') safe[key] = value;
  }
  return Object.keys(safe).length > 0 ? safe : undefined;
}

export function toDetailedState(session: Host) {
  return {
    ...session.toLightDetailedState(),
    textOutput: session._textOutput.value,
    terminalBuffer: session._terminalBuffer.value,
  };
}

/**
 * Lightweight detailed state that excludes heavy buffers (textOutput, terminalBuffer).
 * Use for SSE session:updated broadcasts where buffers aren't needed.
 * Full buffers are fetched on-demand via /api/sessions/:id/terminal.
 */
export function toLightDetailedState(session: Host) {
  return {
    ...session.toState(),
    name: session._name,
    mode: session.mode,
    claudeSessionId: session._claudeSessionId,
    totalCost: session._totalCost,
    messageCount: session._messages.length,
    isWorking: session._isWorking,
    watching: session._watching,
    lastPromptTime: session._lastPromptTime,
    // Buffer statistics for monitoring long-running sessions
    bufferStats: {
      terminalBufferSize: session._terminalBuffer.length,
      textOutputSize: session._textOutput.length,
      messageCount: session._messages.length,
      maxTerminalBuffer: MAX_TERMINAL_BUFFER_SIZE,
      maxTextOutput: MAX_TEXT_OUTPUT_SIZE,
      maxMessages: MAX_MESSAGES,
    },
    // Background task tracking (light tree strips large output strings)
    taskStats: session._taskTracker.getStats(),
    taskTree: session._taskTracker.getTaskTreeLight(),
    // Token tracking
    tokens: {
      input: session._totalInputTokens,
      output: session._totalOutputTokens,
      total: session._totalInputTokens + session._totalOutputTokens,
    },
    autoClear: {
      enabled: session._autoOps.autoClearEnabled,
      threshold: session._autoOps.autoClearThreshold,
    },
    // CPU priority configuration
    nice: {
      enabled: session._niceConfig.enabled,
      niceValue: session._niceConfig.niceValue,
    },
    // Ralph tracking state
    ralphLoop: session._ralphTracker.loopState,
    ralphTodos: session._ralphTracker.todos,
    ralphTodoStats: session._ralphTracker.getTodoStats(),
  };
}
