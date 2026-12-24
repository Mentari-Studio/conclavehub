/**
 * @fileoverview Data and options of the terminal UI client.
 */
import { type StatusTelemetry } from '../../usage-telemetry.js';
import { type ApprovalItem, type ApprovalResolvedInfo } from '../../web/approval-inbox.js';

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

/** A non-2xx answer, or a `success:false` envelope. */
export class TuiApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly errorCode?: string
  ) {
    super(message);
    this.name = 'TuiApiError';
  }
}

export interface TuiServerInfo {
  /** Origin only, no trailing slash: `https://127.0.0.1:3000`. */
  baseUrl: string;
  version?: string;
  hostname?: string;
  /** `CONCLAVEHUB_INSTANCE`, empty string for the production layout. */
  instance: string;
  /** A server answered but rejected our credentials. */
  authRequired?: boolean;
  /**
   * Last-known plan usage, which rides `GET /api/status` rather than having a
   * route of its own. Null when the account reports none (no subscription
   * windows, or no statusline render yet this server process).
   */
  planUsage?: TuiPlanUsage | null;
}

/** What `resumeSession()` needs: where the conversation ran, and which one it was. */
export interface TuiResumeOptions {
  workingDir: string;
  /** The Claude conversation id (`claudeSessionId`, else the row's own id). */
  resumeSessionId: string;
  /** Kept from the row when it had one, so a resumed session does not lose its name. */
  sessionName?: string;
}

export interface TuiClientOptions {
  /** Skip discovery and talk to this origin. */
  baseUrl?: string;
  /** Loopback port to probe. Outranks `CONCLAVEHUB_API_URL`, so a caller that names a port cannot be redirected by the ambient environment. */
  port?: number | string;
  username?: string;
  password?: string;
  /** Where credentials come from when none are passed. Defaults to the instance's `.env`. */
  envFilePath?: string;
  /** Per-request timeout. Discovery probes use `probeTimeoutMs`. */
  timeoutMs?: number;
  probeTimeoutMs?: number;
  /** Injected for tests; the default shells out to `tmux` via execFile. */
  exec?: TuiExecFile;
  /** Read-only source of names/dirs in degraded mode. Defaults to the instance's. */
  statePath?: string;
  /** tmux socket name. Defaults to the instance's, which is what keeps a beta TUI off prod's sessions. */
  socket?: string;
}

/** Plan-usage snapshot as the server broadcasts it (telemetry plus its source). */
export type TuiPlanUsage = StatusTelemetry & { sessionId?: string };

export type TuiApprovalAnswer =
  | { action: 'approve' }
  | { action: 'deny' }
  | { action: 'option'; option: number }
  | { action: 'text'; text: string };

/**
 * Answering is a conversation with a live terminal, so refusal is a normal
 * outcome, not an exception: the server re-captures the pane first and 409s
 * when the dialog is gone (someone answered it in tmux a second ago).
 */
export type TuiAnswerResult =
  | { ok: true; id: string; sessionId: string; action: string }
  | { ok: false; reason: 'gone' | 'not-found' | 'rejected' | 'failed'; message: string };

export interface TuiQuickStartOptions {
  caseName: string;
  mode?: 'claude' | 'shell' | 'opencode' | 'codex' | 'gemini' | 'antigravity' | 'pi' | 'grok' | 'deepseek' | 'jcode';
  sessionName?: string;
  /** The tab this spawn came from, for the lineage lines (cosmetic, dropped if unresolvable). */
  parentSessionId?: string;
}

export interface TuiQuickStartResult {
  sessionId: string;
  casePath?: string;
  caseName?: string;
}

/**
 * The live-only fields the unified list does not carry, per session id.
 *
 * `lastSubmitAt` is the one the dashboard cannot do without: it is the pane's
 * last Enter, which is what a WORKING row's elapsed column shows and what the
 * WORKING group is sorted by. Without it a running turn is dated by the
 * SESSION's creation instead, so a day-old session that started a turn a minute
 * ago outranks one that has been working for an hour.
 */
export interface TuiLiveSessionMetrics {
  sessionId: string;
  lastSubmitAt?: number;
  inputTokens?: number;
  outputTokens?: number;
}

/** Init snapshot, narrowed to the two facts the dashboard header shows. */
export interface TuiInitState {
  version?: string;
  planUsage?: TuiPlanUsage | null;
}

export type TuiApprovalEvent =
  | { kind: 'pending'; item: ApprovalItem }
  | { kind: 'updated'; item: ApprovalItem }
  | { kind: 'resolved'; info: ApprovalResolvedInfo };

export type TuiSseStatus = 'connected' | 'reconnecting';

export interface TuiSseStatusDetail {
  /** Consecutive failed connects; 0 while connected. */
  attempt: number;
  /**
   * SSE has failed often enough that the app should poll
   * `fetchUnifiedSessions()` instead of waiting for events.
   */
  recommendPolling: boolean;
  message?: string;
}

export interface TuiEventHandlers {
  onInit?(state: TuiInitState): void;
  /** Something session-shaped changed; the argument is the event name. */
  onResync?(event: string): void;
  onApproval?(event: TuiApprovalEvent): void;
  onPlanUsage?(usage: TuiPlanUsage): void;
  onStatus?(status: TuiSseStatus, detail: TuiSseStatusDetail): void;
}

export interface TuiSubscribeOptions {
  /**
   * Sessions whose `session:terminal` frames this stream wants. The default is
   * a sentinel that matches no session id, which suppresses the terminal
   * stream (by far the bulk of the wire) without suppressing anything else:
   * the `?sessions=` filter applies to terminal frames ONLY, lifecycle and
   * hook events still reach every client. The preview pane pulls its own tail
   * over HTTP, so the TUI never needs those bytes.
   */
  sessionIds?: readonly string[];
  staleTimeoutMs?: number;
  /** How often the staleness watchdog fires. Defaults to a third of the timeout. */
  checkIntervalMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  /** Consecutive failed connects before `recommendPolling` flips on. */
  pollingAfterFailures?: number;
}

export interface TuiEventStream {
  close(): void;
  readonly status: TuiSseStatus;
  readonly recommendPolling: boolean;
}

export type TuiExecFile = (file: string, args: readonly string[]) => Promise<{ stdout: string; stderr: string }>;

/** One tmux session as degraded mode sees it. */
export interface TuiTmuxSession {
  muxName: string;
  /** The `conclavehub-<prefix>` fragment; mux names carry only the first 8 chars of the id. */
  sessionIdPrefix: string;
  /** Full id, when `state.json` had exactly one session starting with the prefix. */
  sessionId?: string;
  name?: string;
  workingDir?: string;
  mode?: string;
  attached: boolean;
  /** Epoch ms from tmux's `session_created` (which reports seconds). */
  createdAt?: number;
  windows?: number;
}
