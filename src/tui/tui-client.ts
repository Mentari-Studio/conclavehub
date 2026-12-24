/**
 * @fileoverview Everything `conclavehub tui` needs from the outside world.
 *
 * The TUI is a CLIENT of the running server, never a second brain (see
 * docs/tui-plan.md §4): states, approvals and history all come from the same
 * API the web UI uses, so the two surfaces can never disagree. This module is
 * the only place in `src/tui/` that does IO. It covers four jobs:
 *
 * 1. **Discovery + auth**: find the instance's server (`CONCLAVEHUB_API_URL`, else
 *    loopback on `CONCLAVEHUB_PORT`), accepting the self-signed cert `--https`
 *    generates, and read credentials the way `conclavehub attach` already does
 *    (env, then the data dir's `.env`).
 * 2. **Typed API calls** that unwrap the `{success,data}` envelope and throw a
 *    `TuiApiError` carrying the status and `errorCode` on failure.
 * 3. **Live updates** over SSE, decoded by `tui-sse.ts`, with a staleness
 *    watchdog and capped backoff. The TUI does not patch rows from payloads: an
 *    interesting event means "resync", and the app layer debounces the refetch.
 * 4. **Degraded mode**: when nothing answers, sessions are enumerated straight
 *    from tmux plus a read-only peek at `state.json`, which keeps the "the
 *    server died, get me to my sessions" path that `sc` has today.
 *
 * IMPORT-SAFE: no probing, no timers and no tmux at import time. Everything a
 * `TuiClient` starts is owned by it and released by `close()`; a leaked SSE
 * socket or watchdog interval would keep the process alive after the TUI exits.
 *
 * LIMITATIONS (server surfaces that do not exist, worked around here rather
 * than by touching `src/web/`):
 * - There is no endpoint that reports the server's hostname, so the header's
 *   hostname is this machine's (`os.hostname()`) unless `CONCLAVEHUB_API_URL`
 *   points somewhere non-loopback, in which case that host is used.
 * - Plan usage has no route of its own: the last-known snapshot rides
 *   `GET /api/status` as `planUsage` (`web/plan-usage-latest.ts`) and updates
 *   arrive as `session:statusTelemetry` SSE frames.
 * - The unified list carries no token counters and no turn-start stamp
 *   (`TuiSessionRow.lastSubmitAt`), which the WORKING group is ordered by, so
 *   `fetchLiveSessionMetrics()` reads them from `GET /api/sessions` and
 *   `applyLiveMetrics()` (tui-app) folds them onto the rows. That route answers
 *   from the server's cached LIGHT state (no terminal buffers, ~10ms), which is
 *   what makes it cheap enough to ride every refresh.
 *
 * @module tui/tui-client
 */
import { CONCLAVEHUB_INSTANCE, dataPath, DEFAULT_WEB_PORT, resolveTmuxSocketName } from '../config/instance.js';
import {
  basicAuthHeader,
  type ConclaveHubCredentials,
  readConclaveHubCredentials,
} from '../conclavehub-credentials.js';
import { probeServer } from '../daemon-control.js';
import { type UnifiedSessionItem } from '../services/unified-session-service.js';
import { type ApprovalItem } from '../web/approval-inbox.js';
import { type CaseInfo, getErrorMessage } from '../types/api.js';
import { type SearchResponseData } from '../types/search.js';
import { type AwayDigestResponse } from '../web/away-digest.js';
import { hostname as osHostname } from 'node:os';
import {
  type TuiAnswerResult,
  TuiApiError,
  type TuiApprovalAnswer,
  type TuiClientOptions,
  type TuiEventHandlers,
  type TuiEventStream,
  type TuiExecFile,
  type TuiLiveSessionMetrics,
  type TuiPlanUsage,
  type TuiQuickStartOptions,
  type TuiQuickStartResult,
  type TuiResumeOptions,
  type TuiServerInfo,
  type TuiSubscribeOptions,
  type TuiTmuxSession,
} from './client/types.js';
import { SseStream } from './client/sse-stream.js';
import {
  armedHere,
  arrayOptionBase,
  ATTACH_BANNER_MARKER,
  defaultExecFile,
  enumerateTmuxSessions,
  FOLLOW_READ_SPLIT,
  type FollowHookState,
  isOtherLiveProcess,
  isTuiClientTty,
  isTuiSwitchBinding,
  MUX_NAME_PATTERN,
  parseDetachKey,
  parseFollowHooks,
  parsePrefixBinding,
  parseSessionOptions,
  parseWindowSizing,
  TMUX_SIZING_FORMAT,
  TUI_FOLLOW_HOOKS,
  TUI_FOLLOW_OWNER,
  TUI_FOLLOW_PID,
  TUI_SWITCH_ATTACH_HOOK,
  TUI_SWITCH_CLIENT_PID,
  TUI_SWITCH_KEY,
  type TuiKeyTable,
  type TuiSessionOptions,
  tuiSwitchAttachHook,
  tuiSwitchBindingTty,
  tuiSwitchGuard,
  type TuiWindowSizing,
} from './client/tmux.js';
import https from 'node:https';
import http from 'node:http';

export {
  TuiApiError,
  type TuiServerInfo,
  type TuiResumeOptions,
  type TuiClientOptions,
  type TuiPlanUsage,
  type TuiApprovalAnswer,
  type TuiAnswerResult,
  type TuiQuickStartOptions,
  type TuiQuickStartResult,
  type TuiLiveSessionMetrics,
  type TuiApprovalEvent,
  type TuiSseStatusDetail,
  type TuiEventHandlers,
  type TuiSubscribeOptions,
  type TuiEventStream,
  type TuiExecFile,
  type TuiTmuxSession,
} from './client/types.js';
export {
  parseTmuxSessionList,
  type TuiWindowSizing,
  parseWindowSizing,
  type TuiSessionOptions,
  parseSessionOptions,
  parsePrefixBinding,
  isTuiClientTty,
  readControllingTty,
  tuiSwitchGuard,
  tuiSwitchAttachHook,
  TUI_FOLLOW_OWNER,
  TUI_FOLLOW_PID,
  TUI_FOLLOW_HOOKS,
  type FollowHookState,
  parseFollowHooks,
  isTuiSwitchBinding,
  tuiSwitchBindingTty,
  ATTACH_BANNER_MARKER,
  type TuiKeyTable,
  parseDetachKey,
  arrayOptionBase,
  enumerateTmuxSessions,
} from './client/tmux.js';

export { parseEnvFile, readConclaveHubCredentials, basicAuthHeader } from '../conclavehub-credentials.js';

// ─────────────────────────────────────────────────────────────────────────────
// Discovery + credentials (pure halves, exported for tests)
// ─────────────────────────────────────────────────────────────────────────────

const DEFAULT_PORT = DEFAULT_WEB_PORT;

const DEFAULT_TIMEOUT_MS = 10_000;

const DEFAULT_PROBE_TIMEOUT_MS = 1_500;

/** Ceiling on a single response body. A tail request asks for far less. */
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

/** Trim a trailing slash so `new URL(path, base)` never doubles it. */
function normalizeOrigin(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

/**
 * Origins to probe, in preference order. `CONCLAVEHUB_API_URL` (the variable hooks
 * already get) wins outright; otherwise both schemes on loopback, https first
 * because a production install is HTTPS-only and a plain-http server rejects a
 * TLS handshake immediately rather than hanging.
 */
export function tuiServerCandidates(env: { apiUrl?: string; port?: string | number } = {}): string[] {
  if (env.apiUrl && env.apiUrl.trim()) return [normalizeOrigin(env.apiUrl)];
  const parsed = typeof env.port === 'number' ? env.port : Number.parseInt(String(env.port ?? ''), 10);
  const port = Number.isSafeInteger(parsed) && parsed > 0 && parsed < 65536 ? parsed : DEFAULT_PORT;
  return [`https://127.0.0.1:${port}`, `http://127.0.0.1:${port}`];
}

export type TuiCredentials = ConclaveHubCredentials;

// ─────────────────────────────────────────────────────────────────────────────
// The client
// ─────────────────────────────────────────────────────────────────────────────

interface RawResponse {
  status: number;
  body: string;
}

export class TuiClient {
  private base: string | null;
  private readonly credentials: TuiCredentials;
  private readonly timeoutMs: number;
  private readonly probeTimeoutMs: number;
  private readonly exec: TuiExecFile;
  private readonly statePath: string;
  private readonly socket: string;
  private readonly streams = new Set<SseStream>();
  private readonly clientId = `conclavehub-tui-${process.pid}`;
  private seq = 0;
  private server: TuiServerInfo | null = null;

  constructor(private readonly options: TuiClientOptions = {}) {
    this.base = options.baseUrl ? normalizeOrigin(options.baseUrl) : null;
    const credentials = readConclaveHubCredentials(options.envFilePath ?? dataPath('.env'));
    this.credentials = {
      username: options.username ?? credentials.username,
      ...((options.password ?? credentials.password) ? { password: options.password ?? credentials.password } : {}),
    };
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.exec = options.exec ?? defaultExecFile;
    this.statePath = options.statePath ?? dataPath('state.json');
    this.socket = options.socket ?? resolveTmuxSocketName();
  }

  /** The origin in use, or null before a successful `connect()`. */
  get baseUrl(): string | null {
    return this.base;
  }

  get serverInfo(): TuiServerInfo | null {
    return this.server;
  }

  /**
   * Find the server and read its identity. Returns null when nothing answers,
   * which is the app's cue to fall back to `enumerateTmuxSessions()`.
   */
  async connect(): Promise<TuiServerInfo | null> {
    // An explicit port outranks the ambient `CONCLAVEHUB_API_URL` (which every
    // ConclaveHub-managed session exports): a caller that named a port must not be
    // silently redirected at whatever server happens to own this shell.
    const candidates = this.base
      ? [this.base]
      : this.options.port !== undefined
        ? tuiServerCandidates({ port: this.options.port })
        : tuiServerCandidates({ apiUrl: process.env.CONCLAVEHUB_API_URL, port: process.env.CONCLAVEHUB_PORT });

    const probes = await Promise.all(
      candidates.map((origin) => probeServer(`${origin}/api/status`, this.probeTimeoutMs))
    );
    const index = probes.findIndex((probe) => probe.up);
    if (index === -1) {
      this.server = null;
      return null;
    }

    this.base = candidates[index];
    const info: TuiServerInfo = {
      baseUrl: this.base,
      instance: CONCLAVEHUB_INSTANCE,
      hostname: this.resolveHostname(this.base),
    };
    if (probes[index].version) info.version = probes[index].version;

    // The probe is unauthenticated, so behind a password it learns nothing but
    // "something is there". Ask again with credentials for the version.
    try {
      const status = await this.requestData<{ version?: string; planUsage?: TuiPlanUsage | null }>(
        'GET',
        '/api/status'
      );
      if (status?.version) info.version = status.version;
      if (status?.planUsage) info.planUsage = status.planUsage;
    } catch (err) {
      if (err instanceof TuiApiError && (err.status === 401 || err.status === 403)) {
        info.authRequired = true;
      }
    }

    this.server = info;
    return info;
  }

  // ── API ────────────────────────────────────────────────────────────────────

  async fetchUnifiedSessions(limit?: number): Promise<UnifiedSessionItem[]> {
    const query = limit !== undefined ? `?limit=${encodeURIComponent(String(Math.max(1, Math.trunc(limit))))}` : '';
    const data = await this.requestData<{ sessions?: UnifiedSessionItem[] }>('GET', `/api/sessions/unified${query}`);
    return data?.sessions ?? [];
  }

  /**
   * The turn-start stamp and token counters for every LIVE session.
   *
   * `GET /api/sessions` is the light state (`getLightSessionsState()`, itself
   * cached server-side): no terminal buffers, so this is a ~10ms read next to
   * the unified list's transcript scan. Rows are narrowed to the three fields
   * the dashboard actually merges, and a row with no usable id is dropped
   * rather than folded in under an empty key.
   */
  async fetchLiveSessionMetrics(): Promise<TuiLiveSessionMetrics[]> {
    const data = await this.requestData<
      Array<{ id?: unknown; lastSubmitAt?: unknown; inputTokens?: unknown; outputTokens?: unknown }>
    >('GET', '/api/sessions');
    if (!Array.isArray(data)) return [];
    const rows: TuiLiveSessionMetrics[] = [];
    for (const entry of data) {
      if (!entry || typeof entry.id !== 'string' || entry.id === '') continue;
      rows.push({
        sessionId: entry.id,
        ...(typeof entry.lastSubmitAt === 'number' ? { lastSubmitAt: entry.lastSubmitAt } : {}),
        ...(typeof entry.inputTokens === 'number' ? { inputTokens: entry.inputTokens } : {}),
        ...(typeof entry.outputTokens === 'number' ? { outputTokens: entry.outputTokens } : {}),
      });
    }
    return rows;
  }

  async fetchApprovals(): Promise<ApprovalItem[]> {
    const data = await this.requestData<{ approvals?: ApprovalItem[] }>('GET', '/api/approvals');
    return data?.approvals ?? [];
  }

  /**
   * Answer a pending prompt. Every refusal the server can reasonably give
   * (dialog gone, item already resolved, digit not among the parsed options)
   * comes back as a typed result: a human answering a dialog that just closed
   * is normal operation, not an error condition.
   */
  async answerApproval(id: string, answer: TuiApprovalAnswer): Promise<TuiAnswerResult> {
    try {
      const data = await this.requestData<{ id: string; sessionId: string; action: string }>(
        'POST',
        `/api/approvals/${encodeURIComponent(id)}/answer`,
        answer
      );
      return { ok: true, id: data?.id ?? id, sessionId: data?.sessionId ?? '', action: data?.action ?? answer.action };
    } catch (err) {
      if (!(err instanceof TuiApiError)) throw err;
      return { ok: false, reason: answerFailureReason(err), message: err.message };
    }
  }

  /** Raw terminal bytes (ANSI intact) for the preview pane. */
  async fetchTerminalTail(sessionId: string, bytes: number): Promise<string> {
    const tail = Math.max(1, Math.trunc(bytes));
    const data = await this.requestData<{ terminalBuffer?: string }>(
      'GET',
      `/api/sessions/${encodeURIComponent(sessionId)}/terminal?tail=${tail}`
    );
    return data?.terminalBuffer ?? '';
  }

  /**
   * Type one line at a session's composer.
   *
   * Two hard rules from CLAUDE.md, both enforced here so no caller can get them
   * wrong: the payload must END with `\r` or the server never issues Enter and
   * the text sits unsubmitted, and embedded newlines become spaces rather than
   * being sent (the server would paste them as one block, which its submit
   * check cannot reliably recognise in the composer).
   * The `clientId`/`seq` pair makes delivery exactly-once, so a retry after a
   * dropped connection cannot type the prompt twice.
   */
  async sendInput(sessionId: string, text: string): Promise<void> {
    const line = text.replace(/[\r\n]+/g, ' ').trim();
    this.seq += 1;
    await this.requestData('POST', `/api/sessions/${encodeURIComponent(sessionId)}/input`, {
      input: `${line}\r`,
      useMux: true,
      clientId: this.clientId,
      seq: this.seq,
    });
  }

  /** Last `seq` sent. Monotonic per process; exposed for tests and diagnostics. */
  get lastInputSeq(): number {
    return this.seq;
  }

  /**
   * Start a session. Always `quick-start`, never `POST /api/sessions`: only
   * this route resolves a case NAME, and it is what routes remote/docker cases
   * to the right host instead of stat-ing the path locally.
   */
  async quickStart(options: TuiQuickStartOptions): Promise<TuiQuickStartResult> {
    const data = await this.requestData<TuiQuickStartResult>('POST', '/api/quick-start', {
      caseName: options.caseName,
      ...(options.mode ? { mode: options.mode } : {}),
      ...(options.sessionName ? { sessionName: options.sessionName } : {}),
      ...(options.parentSessionId ? { parentSessionId: options.parentSessionId } : {}),
    });
    if (!data?.sessionId) throw new TuiApiError('quick-start returned no session id', 502);
    return data;
  }

  /**
   * Resume a past Claude conversation as a NEW session, the way the web UI's
   * "Resume Conversation" list does: `POST /api/sessions` carrying
   * `resumeSessionId` (quick-start has no such field), then `/interactive` to
   * give it a pane. Returns the new session's id.
   */
  async resumeSession(options: TuiResumeOptions): Promise<string> {
    const data = await this.requestData<{ session?: { id?: string } }>('POST', '/api/sessions', {
      workingDir: options.workingDir,
      resumeSessionId: options.resumeSessionId,
      mode: 'claude',
      ...(options.sessionName ? { name: options.sessionName } : {}),
    });
    const sessionId = data?.session?.id;
    if (!sessionId) throw new TuiApiError('resuming returned no session id', 502);
    // Creating a session does not start one: without this it has no pane, and
    // the row would sit there unattachable.
    await this.requestData('POST', `/api/sessions/${encodeURIComponent(sessionId)}/interactive`, {});
    return sessionId;
  }

  async fetchCases(): Promise<CaseInfo[]> {
    const data = await this.requestData<CaseInfo[]>('GET', '/api/cases');
    return Array.isArray(data) ? data : [];
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.requestData('DELETE', `/api/sessions/${encodeURIComponent(sessionId)}`);
  }

  async search(query: string, limit?: number): Promise<SearchResponseData> {
    const params = new URLSearchParams({ q: query });
    if (limit !== undefined) params.set('limit', String(Math.max(1, Math.trunc(limit))));
    const data = await this.requestData<SearchResponseData>('GET', `/api/search?${params.toString()}`);
    return data ?? { query, groups: [], totalResults: 0, truncated: false };
  }

  /**
   * The away digest. This route predates the envelope and answers
   * `{success:true, digest}` with the payload at the TOP level, so it reads the
   * raw body rather than `data` (see CLAUDE.md, away-digest).
   */
  async fetchAwayDigest(range?: string): Promise<AwayDigestResponse> {
    const query = range ? `?range=${encodeURIComponent(range)}` : '';
    const body = await this.requestJson<{ digest?: AwayDigestResponse }>('GET', `/api/away-digest${query}`);
    const digest = body?.digest;
    if (!digest) throw new TuiApiError('away-digest returned no digest', 502);
    return digest;
  }

  /** Last-known plan-usage snapshot, or null when the account reports none. */
  async fetchPlanUsage(): Promise<TuiPlanUsage | null> {
    const data = await this.requestData<{ planUsage?: TuiPlanUsage | null }>('GET', '/api/status');
    return data?.planUsage ?? null;
  }

  // ── Degraded mode ──────────────────────────────────────────────────────────

  /** Sessions straight from tmux, for when no server answered. */
  enumerateTmuxSessions(): Promise<TuiTmuxSession[]> {
    return enumerateTmuxSessions({ exec: this.exec, socket: this.socket, statePath: this.statePath });
  }

  // ── Attach sizing ──────────────────────────────────────────────────────────────────

  /**
   * The window's current size and sizing mode, or null when the socket, the
   * session or tmux itself is not there. Best-effort by design: an attach that
   * cannot be measured still attaches.
   */
  async readWindowSizing(muxName: string): Promise<TuiWindowSizing | null> {
    if (!MUX_NAME_PATTERN.test(muxName)) return null;
    try {
      const { stdout } = await this.exec('tmux', [
        '-L',
        this.socket,
        'display-message',
        '-p',
        '-t',
        muxName,
        TMUX_SIZING_FORMAT,
      ]);
      return parseWindowSizing(stdout);
    } catch {
      return null;
    }
  }

  /**
   * Let the window follow whichever client is in front of it, for the length of
   * an attach. `latest` (rather than a one-off `resize-window` to our own size)
   * is what makes a terminal resized MID-attach follow along: tmux recomputes
   * on every SIGWINCH, and the TUI process is blocked in `spawnSync` and cannot.
   */
  async followAttachingClient(muxName: string): Promise<boolean> {
    if (!MUX_NAME_PATTERN.test(muxName)) return false;
    try {
      await this.exec('tmux', ['-L', this.socket, 'set-window-option', '-t', muxName, 'window-size', 'latest']);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Size a window to the terminal that is about to look at it, NOW.
   *
   * ⚠️ `window-size latest` only resizes a window while a client is actually on
   * it. The sessions behind the tab strip have none until you switch, so the
   * resize happened AT the switch: tmux painted the newly-available area with
   * its dot fill, and an idle claude had no reason to redraw into it, leaving a
   * pane in the corner of a dotted screen (reported from the beta, with a
   * screenshot). Pre-sizing moves that repaint to attach time, while the user
   * is still looking at the first session.
   *
   * `resize-window` with an explicit size implies `window-size manual`, which
   * is what we want: the size is already right when the switch lands, so tmux
   * has nothing to change and nothing to repaint. The switch binding puts
   * `latest` back so a mid-attach terminal resize still follows.
   */
  async presizeWindow(muxName: string, cols: number, rows: number): Promise<boolean> {
    if (!MUX_NAME_PATTERN.test(muxName)) return false;
    if (!Number.isSafeInteger(cols) || !Number.isSafeInteger(rows) || cols <= 0 || rows <= 0) return false;
    try {
      await this.exec('tmux', [
        '-L',
        this.socket,
        'resize-window',
        '-t',
        muxName,
        '-x',
        String(cols),
        '-y',
        String(rows),
      ]);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * tmux's prefix key for a session (`C-b` unless the user's config says
   * otherwise), or null when tmux cannot say. Session-level first, then global:
   * `show-options -v` resolves the chain on its own, and an empty answer simply
   * means "nothing set here".
   */
  async readPrefixKey(muxName: string): Promise<string | null> {
    if (!MUX_NAME_PATTERN.test(muxName)) return null;
    for (const args of [
      ['-L', this.socket, 'show-options', '-t', muxName, '-v', 'prefix'],
      ['-L', this.socket, 'show-options', '-gv', 'prefix'],
    ]) {
      try {
        const { stdout } = await this.exec('tmux', args);
        const value = stdout.trim();
        if (value) return value;
      } catch {
        return null;
      }
    }
    return null;
  }

  /**
   * One key table as `list-keys` prints it. ⚠️ tmux 3.7 through 3.7c (fixed in 3.8)
   * print NOTHING on stdout for `list-keys -T <table>` when the table holds exactly
   * one binding (the line goes to a status message instead), which is the shape ConclaveHub reduces the prefix table to. So a
   * blank answer is retried as the full listing: every line there names its table,
   * and both parsers already filter on it.
   */
  private async listKeyTable(table: TuiKeyTable): Promise<string> {
    const { stdout } = await this.exec('tmux', ['-L', this.socket, 'list-keys', '-T', table]);
    if (stdout.trim()) return stdout;
    return (await this.exec('tmux', ['-L', this.socket, 'list-keys'])).stdout;
  }

  /**
   * The key that detaches, straight from tmux's own key table. Key tables are
   * server-global, so unlike the prefix this takes no session. A failure is
   * null and the caller falls back to tmux's stock `d`.
   */
  async readDetachKey(): Promise<string | null> {
    try {
      return parseDetachKey(await this.listKeyTable('prefix'));
    } catch {
      return null;
    }
  }

  /**
   * The command bound to a key in tmux's prefix table, or null when the key is
   * free. Used to check a key is unbound BEFORE claiming it, so the attach can
   * never shadow a binding the user relies on.
   */
  async readPrefixBinding(key: string, table: TuiKeyTable = 'prefix'): Promise<string | null> {
    try {
      return parsePrefixBinding(await this.listKeyTable(table), key, table);
    } catch {
      return null;
    }
  }

  /**
   * Claim a key for `detach-client`. Best effort; a failure is not fatal to an
   * attach, and the caller advertises the key only if this returned true.
   *
   * The `root` table is the one that matters for a way OUT: a key bound there
   * needs no prefix at all, so leaving a session is one keypress rather than a
   * chord typed in the right order.
   */
  async bindDetachKey(key: string, table: TuiKeyTable = 'prefix'): Promise<boolean> {
    try {
      await this.exec('tmux', ['-L', this.socket, 'bind-key', '-T', table, key, 'detach-client']);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Bind a prefix-less key to switch this client to another session, so the tab
   * strip on the attach bar is not just a picture: Alt+1..9 moves between
   * sessions from INSIDE a pane, the way it does in the web UI.
   *
   * `switch-client` rather than detach-then-attach: it keeps the terminal, so
   * the move is instant and the TUI stays blocked in its `spawnSync` exactly as
   * before, still holding the restore it owes.
   *
   * The binding is NOT server-wide in effect. Key tables are, so the key is
   * bound for every client, but the command is `if-shell -F` and runs only
   * when the client that pressed it is this TUI (`clientTty` plus the pid the
   * attach hook stored). A browser tab's Esc-then-digit, which tmux reads as
   * the same `M-<digit>` inside `escape-time`, does not match. An unsafe tty
   * refuses the bind rather than falling back to an unscoped `switch-client`.
   *
   * A client that fails the guard gets the key back: the if-shell else
   * argument is `send-keys <key>`, which writes it into that client's own pane
   * exactly as an unbound key would arrive. Without it the root binding ate
   * the key, so a browser tab's vim `<Esc>2j` lost its Esc and its digit for
   * the whole attach, and for good after a TUI killed before `restore()`. The
   * key is interpolated into that command string, so only `M-1`..`M-9` are
   * accepted.
   *
   * The two commands live in the if-shell argument, where `;` is a separator
   * inside that string. A bare `;` as its own argv element would end the
   * `bind-key` and run `window-size latest` immediately, which is the bug the
   * old `\;` argument existed to avoid. The second command is `window-size
   * latest`: the window is already the right size on arrival (see
   * presizeWindow), so it changes nothing then, and a resize while sitting in
   * that session follows this terminal.
   */
  async bindSwitchKey(key: string, target: string, clientTty: string): Promise<boolean> {
    if (!TUI_SWITCH_KEY.test(key) || !MUX_NAME_PATTERN.test(target) || !isTuiClientTty(clientTty)) return false;
    try {
      await this.exec('tmux', [
        '-L',
        this.socket,
        'bind-key',
        '-T',
        'root',
        key,
        'if-shell',
        '-F',
        tuiSwitchGuard(clientTty),
        `switch-client -t ${target} ; set-window-option -t ${target} window-size latest`,
        `send-keys ${key}`,
      ]);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Record this TUI's client pid when it attaches, then drop the hook so a
   * later client on a reused pty does not take the binding over. Best effort:
   * a failure means Alt+1..9 never switch (they reach the pane as Esc then
   * the digit), which is the closed direction.
   */
  async armTuiSwitchGuard(clientTty: string): Promise<boolean> {
    if (!isTuiClientTty(clientTty)) return false;
    try {
      await this.exec('tmux', [
        '-L',
        this.socket,
        'set-hook',
        '-g',
        TUI_SWITCH_ATTACH_HOOK,
        tuiSwitchAttachHook(clientTty),
      ]);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Undo `armTuiSwitchGuard` for this tty. The hook is removed only while it
   * still names `clientTty` (a second TUI may have replaced it). The pid option
   * is removed only when no live client still has it, so a second attach that
   * already recorded its own pid is left alone.
   */
  async disarmTuiSwitchGuard(clientTty: string): Promise<void> {
    if (!isTuiClientTty(clientTty)) return;
    try {
      const { stdout } = await this.exec('tmux', ['-L', this.socket, 'show-hooks', '-g']);
      const hook = stdout.split('\n').find((line) => line.startsWith(`${TUI_SWITCH_ATTACH_HOOK} `));
      // The closed form, not the bare tty: `/dev/pts/4` is a substring of a
      // hook armed for `/dev/pts/41`, and removing that one would leave the
      // second TUI's Alt keys dead for its whole attach.
      if (hook?.includes(`#{client_tty},${clientTty}}`)) {
        await this.exec('tmux', ['-L', this.socket, 'set-hook', '-gu', TUI_SWITCH_ATTACH_HOOK]);
      }
    } catch {
      /* no server, or the hook is already gone */
    }
    let pid = '';
    try {
      const { stdout } = await this.exec('tmux', ['-L', this.socket, 'show-options', '-gv', TUI_SWITCH_CLIENT_PID]);
      pid = stdout.trim();
    } catch {
      return;
    }
    if (!pid) return;
    let live = '';
    try {
      ({ stdout: live } = await this.exec('tmux', ['-L', this.socket, 'list-clients', '-F', '#{client_pid}']));
    } catch {
      live = '';
    }
    const pids = new Set(
      live
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
    );
    if (pids.has(pid)) return;
    try {
      await this.exec('tmux', ['-L', this.socket, 'set-option', '-gu', TUI_SWITCH_CLIENT_PID]);
    } catch {
      /* already unset */
    }
  }

  /**
   * Make one session's window follow this terminal for the attach: record the
   * tty and this process as the owner, then install `TUI_FOLLOW_HOOKS`. Best
   * effort, like the rest of the attach dressing: false leaves the attach as it
   * was before the hook existed (the window follows the terminal until the web
   * UI resizes it).
   *
   * Nothing is installed when the user has a hook of their own at our index,
   * or a GLOBAL hook on the same event: a session-level array hides the global
   * one for that session (measured: a global hook stopped firing during the
   * attach). An owner already recorded is replaced: it is a TUI killed before
   * its restore, or a second TUI on the same session, and the newest attach is
   * the one in front of the user.
   *
   * One tmux call reads, one writes, so nine tabs stay quick to attach.
   *
   * ⚠️ A half-done arm is undone before answering false, because `restore()`
   * only disarms what armed. tmux before 3.3 has no `client-active` hook, so
   * there the owner is set and the hook is refused; left alone, the owner
   * would stay on the session for good.
   */
  async armFollowTyping(muxName: string, clientTty: string): Promise<boolean> {
    if (!MUX_NAME_PATTERN.test(muxName) || !isTuiClientTty(clientTty)) return false;
    try {
      const { global, session } = await this.readFollowHooks(muxName);
      for (const name of Object.keys(TUI_FOLLOW_HOOKS)) {
        if (session[name].slot === 'theirs') return false;
        if (global[name].slot !== undefined || global[name].others > 0) return false;
      }
    } catch {
      return false;
    }
    // Recorded before the first write, so a sweep running concurrently (it is
    // fire-and-forget at startup) never takes this arm for a leak.
    armedHere.add(this.armedKey(muxName));
    const args = [
      'set-option',
      '-t',
      muxName,
      TUI_FOLLOW_OWNER,
      clientTty,
      ';',
      'set-option',
      '-t',
      muxName,
      TUI_FOLLOW_PID,
      String(process.pid),
    ];
    for (const [name, command] of Object.entries(TUI_FOLLOW_HOOKS)) {
      args.push(';', 'set-hook', '-t', muxName, name, command);
    }
    try {
      await this.exec('tmux', ['-L', this.socket, ...args]);
      return true;
    } catch {
      armedHere.delete(this.armedKey(muxName));
      try {
        await this.dropFollowTyping(muxName);
      } catch {
        /* the session is gone, or tmux is: nothing is left to undo then */
      }
      return false;
    }
  }

  /**
   * Undo `armFollowTyping`, but only while this tty is still the owner: a
   * second TUI that attached later owns the session now.
   */
  async disarmFollowTyping(muxName: string, clientTty: string): Promise<void> {
    if (!MUX_NAME_PATTERN.test(muxName) || !isTuiClientTty(clientTty)) return;
    try {
      const { stdout } = await this.exec('tmux', [
        '-L',
        this.socket,
        'show-options',
        '-t',
        muxName,
        ';',
        'show-hooks',
        '-t',
        muxName,
      ]);
      // Hook lines never start with `@`, so the option parse ignores them.
      if (parseSessionOptions(stdout, [TUI_FOLLOW_OWNER])[TUI_FOLLOW_OWNER] !== clientTty) return;
      await this.dropFollowTyping(muxName, parseFollowHooks(stdout));
    } catch {
      /* the session may be gone (the user exited the agent from inside the attach) */
    } finally {
      armedHere.delete(this.armedKey(muxName));
    }
  }

  /**
   * Remove follow hooks a previous TUI never got to take down.
   *
   * Same leak as the banners: a terminal that dies while attached (a closed
   * window, a dropped SSH) never reaches `restore()`, and its owner stays
   * recorded, so the window followed whatever client a pty reusing that
   * number belonged to. Left alone the hook also undoes `presizeWindow()` on
   * the next attach.
   *
   * A session is left alone when this process armed it, or when the pid
   * recorded with the owner is another live process (a second TUI mid-attach).
   * Everything else with an owner is a leak, whatever its tty: Linux reuses
   * pty numbers, so a tty proves nothing.
   *
   * Runs at TUI startup and again before each attach dresses its sessions, so
   * `conclavehub tui <n>` gets it too. One tmux call lists every owner.
   */
  async clearLeakedFollowTyping(): Promise<number> {
    let rows: string[];
    try {
      const { stdout } = await this.exec('tmux', [
        '-L',
        this.socket,
        'list-sessions',
        '-F',
        `#{session_name}\t#{${TUI_FOLLOW_OWNER}}\t#{${TUI_FOLLOW_PID}}`,
      ]);
      rows = stdout.split('\n');
    } catch {
      return 0;
    }
    let cleared = 0;
    for (const row of rows) {
      const [name = '', owner = '', pid = ''] = row.trim().split('\t');
      if (!MUX_NAME_PATTERN.test(name) || !owner) continue;
      if (armedHere.has(this.armedKey(name))) continue;
      if (isOtherLiveProcess(Number(pid))) continue;
      try {
        await this.dropFollowTyping(name);
        cleared += 1;
      } catch {
        /* the session went away mid-sweep */
      }
    }
    return cleared;
  }

  private armedKey(muxName: string): string {
    return `${this.socket}\0${muxName}`;
  }

  /** The global and the session hook listings, in one tmux call. */
  private async readFollowHooks(
    muxName: string
  ): Promise<{ global: Record<string, FollowHookState>; session: Record<string, FollowHookState> }> {
    const { stdout } = await this.exec('tmux', [
      '-L',
      this.socket,
      'show-hooks',
      '-g',
      ';',
      'display-message',
      '-p',
      '-t',
      muxName,
      FOLLOW_READ_SPLIT,
      ';',
      'show-hooks',
      '-t',
      muxName,
    ]);
    const split = stdout.indexOf(FOLLOW_READ_SPLIT);
    if (split === -1) throw new Error('unexpected show-hooks output');
    return {
      global: parseFollowHooks(stdout.slice(0, split)),
      session: parseFollowHooks(stdout.slice(split + FOLLOW_READ_SPLIT.length)),
    };
  }

  /**
   * Owner first (the hook is inert from then on), then our hook, in one call.
   *
   * ⚠️ When ours is the only entry of the event, the whole session array is
   * unset, not just our index: `set-hook -u` on one index leaves an empty
   * session-level array, which keeps hiding the user's global hook for that
   * event (measured on tmux 3.8). `restoreSessionOptions()` documents the
   * same trap for `status-format[0]`.
   */
  private async dropFollowTyping(muxName: string, known?: Record<string, FollowHookState>): Promise<void> {
    const hooks = known ?? (await this.readFollowHooks(muxName)).session;
    const args = [
      'set-option',
      '-u',
      '-t',
      muxName,
      TUI_FOLLOW_OWNER,
      ';',
      'set-option',
      '-u',
      '-t',
      muxName,
      TUI_FOLLOW_PID,
    ];
    for (const name of Object.keys(TUI_FOLLOW_HOOKS)) {
      const state = hooks[name];
      if (state.slot !== 'ours') continue;
      const event = name.slice(0, name.indexOf('['));
      args.push(';', 'set-hook', '-u', '-t', muxName, state.others === 0 ? event : name);
    }
    await this.exec('tmux', ['-L', this.socket, ...args]);
  }

  /**
   * Give back a switch key, but only while it is still one of ours.
   *
   * `ownerTty` set: keep a binding that names a different tty, so this attach's
   * restore does not take a second TUI's keys. `ownerTty` omitted: any of our
   * bindings on the key goes (the attaching TUI is taking the table over).
   * Pass `''` to drop only a legacy unscoped binding.
   */
  async unbindSwitchKey(key: string, ownerTty?: string): Promise<void> {
    const bound = await this.readPrefixBinding(key, 'root');
    if (!bound || !isTuiSwitchBinding(bound)) return;
    if (ownerTty !== undefined) {
      const boundTty = tuiSwitchBindingTty(bound);
      if (boundTty !== null && boundTty !== ownerTty) return;
    }
    try {
      await this.exec('tmux', ['-L', this.socket, 'unbind-key', '-T', 'root', key]);
    } catch {
      /* a stray switch binding is harmless next to failing an attach */
    }
  }

  /**
   * Give a key back, but ONLY while it still means `detach-client`. Anything
   * else there is the user's, arrived after we bound ours, and must not be
   * removed.
   */
  async unbindDetachKey(key: string, table: TuiKeyTable = 'prefix'): Promise<void> {
    if ((await this.readPrefixBinding(key, table)) !== 'detach-client') return;
    try {
      await this.exec('tmux', ['-L', this.socket, 'unbind-key', '-T', table, key]);
    } catch {
      /* a key we cannot give back is a stray convenience binding, not a failure */
    }
  }

  /**
   * Is this session's active pane DEAD — the process it ran has exited and tmux
   * is holding the corpse on screen?
   *
   * ConclaveHub sets `remain-on-exit on` for every pane it owns, so a session whose
   * agent exited does not disappear: it stays listed, the server still reports
   * it `idle`, and attaching hands the terminal to a pane that reads no input.
   * A beta tester hit exactly that and could not type or get out.
   *
   * Fails OPEN (`false`): a probe that cannot run must never block an attach to
   * a pane that is perfectly alive.
   */
  async isPaneDead(muxName: string): Promise<boolean> {
    if (!MUX_NAME_PATTERN.test(muxName)) return false;
    try {
      const { stdout } = await this.exec('tmux', [
        '-L',
        this.socket,
        'display-message',
        '-p',
        '-t',
        muxName,
        '#{pane_dead}',
      ]);
      return stdout.trim() === '1';
    } catch {
      return false;
    }
  }

  /** Snapshot the session-level options an attach is about to overwrite. */
  async readSessionOptions(muxName: string, keys: readonly string[]): Promise<TuiSessionOptions | null> {
    if (!MUX_NAME_PATTERN.test(muxName)) return null;
    try {
      const { stdout } = await this.exec('tmux', ['-L', this.socket, 'show-options', '-t', muxName]);
      return parseSessionOptions(stdout, keys);
    } catch {
      return null;
    }
  }

  /**
   * Write session options, one `set-option` per key. Sequential rather than a
   * single `;`-chained invocation on purpose: a value tmux rejects then costs
   * that one option instead of every option after it.
   */
  async applySessionOptions(muxName: string, values: Record<string, string>): Promise<void> {
    if (!MUX_NAME_PATTERN.test(muxName)) return;
    for (const [key, value] of Object.entries(values)) {
      try {
        await this.exec('tmux', ['-L', this.socket, 'set-option', '-t', muxName, key, value]);
      } catch {
        /* an option this tmux does not know is not worth failing an attach over */
      }
    }
  }

  /**
   * Put every snapshotted option back: a value writes, a `null` unsets.
   *
   * ⚠️ An ARRAY option (`status-format[0]`) cannot be restored element by
   * element: `set -u status-format[0]` leaves an EMPTY array rather than
   * falling back to the inherited default, which renders as a BLANK status bar
   * on a session that legitimately had one (measured). The whole array is
   * therefore dropped first, and any indices the snapshot captured are written
   * back on top.
   */
  async restoreSessionOptions(muxName: string, snapshot: TuiSessionOptions): Promise<void> {
    if (!MUX_NAME_PATTERN.test(muxName)) return;
    const arrays = new Set<string>();
    for (const key of Object.keys(snapshot)) {
      const base = arrayOptionBase(key);
      if (base) arrays.add(base);
    }
    for (const base of arrays) await this.setOption(['-u', '-t', muxName, base]);
    for (const [key, value] of Object.entries(snapshot)) {
      if (value === null) {
        // Indexed nulls are already gone with the array drop above.
        if (arrayOptionBase(key) === null) await this.setOption(['-u', '-t', muxName, key]);
        continue;
      }
      await this.setOption(['-t', muxName, key, value]);
    }
  }

  /** One `set-option`, swallowing failure: the session may be gone by now. */
  /**
   * Drop attach status bars that a previous TUI never got to take down.
   *
   * `restore()` runs after `spawnSync` returns, which covers a detach and an
   * agent exiting inside the pane, but not the terminal DYING while attached:
   * a closed window or a dropped SSH kills the TUI where it stands, and the bar
   * it installed stays pinned on the session (observed on the beta, where the
   * tester closed the window instead of detaching and the next attach still
   * wore a stale bar naming the wrong session). One sweep at startup makes that
   * self-healing.
   *
   * Only a bar carrying our own marker is touched, and it is put back the way
   * ConclaveHub creates its panes (`status off`), which is the only state this bar
   * is ever applied over.
   *
   * The held-Ctrl detach alias is deliberately NOT swept here. It is invisible,
   * harmless and arguably useful if it leaks, while sweeping it would rip the
   * key out from under a SECOND TUI that is mid-attach right now — key tables
   * are server-global, so this method cannot tell a leak from a live claim.
   */
  async clearLeakedAttachBanners(): Promise<number> {
    let names: string[];
    try {
      const { stdout } = await this.exec('tmux', ['-L', this.socket, 'list-sessions', '-F', '#{session_name}']);
      names = stdout
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => MUX_NAME_PATTERN.test(line));
    } catch {
      return 0;
    }
    let cleared = 0;
    for (const name of names) {
      let current = '';
      try {
        ({ stdout: current } = await this.exec('tmux', [
          '-L',
          this.socket,
          'show-options',
          '-t',
          name,
          '-v',
          'status-format[0]',
        ]));
      } catch {
        continue;
      }
      if (!current.includes(ATTACH_BANNER_MARKER)) continue;
      // The array WHOLE, for the same reason restoreSessionOptions() does it:
      // unsetting one index leaves an empty array, which renders as a blank bar.
      await this.setOption(['-u', '-t', name, 'status-format']);
      await this.setOption(['-u', '-t', name, 'status-style']);
      // ⚠️ `status-position` MUST be swept with the rest. It was missing here,
      // so a sweep cleaned the marker and left the position behind — and with
      // the marker gone the leftover no longer matched, which made it
      // permanently unsweepable. Every option the banner writes has to be
      // undone by the same pass that recognises it.
      await this.setOption(['-u', '-t', name, 'status-position']);
      await this.setOption(['-t', name, 'status', 'off']);
      cleared += 1;
    }
    return cleared;
  }

  private async setOption(args: readonly string[]): Promise<void> {
    try {
      await this.exec('tmux', ['-L', this.socket, 'set-option', ...args]);
    } catch {
      /* the user may have exited the agent from inside the attach */
    }
  }

  /**
   * Put a window back the way `readWindowSizing()` found it, so the web UI
   * keeps the authority it had before the attach. The resize goes last:
   * `resize-window` sets `window-size manual` on its own, so ordering it after
   * the option write would silently undo a restored `latest`.
   */
  async restoreWindowSizing(muxName: string, sizing: TuiWindowSizing): Promise<void> {
    if (!MUX_NAME_PATTERN.test(muxName)) return;
    try {
      if (sizing.mode === 'manual') {
        await this.exec('tmux', [
          '-L',
          this.socket,
          'resize-window',
          '-t',
          muxName,
          '-x',
          String(sizing.cols),
          '-y',
          String(sizing.rows),
        ]);
        return;
      }
      await this.exec('tmux', ['-L', this.socket, 'set-window-option', '-t', muxName, 'window-size', sizing.mode]);
    } catch {
      /* the pane may be gone (the user exited the agent from inside the attach) */
    }
  }

  // ── Live updates ───────────────────────────────────────────────────────────

  /**
   * Subscribe to `/api/events`. The returned stream owns its socket, its
   * watchdog and its backoff timer; `close()` (or the client's) releases all
   * three. Handlers are called synchronously as frames decode.
   */
  subscribeEvents(handlers: TuiEventHandlers, options: TuiSubscribeOptions = {}): TuiEventStream {
    if (!this.base) throw new Error('subscribeEvents() needs a connected client: call connect() first');
    const stream = new SseStream(this.base, this.authHeader(), handlers, options, () => this.streams.delete(stream));
    this.streams.add(stream);
    stream.start();
    return stream;
  }

  /** Tear down every stream this client opened. Safe to call twice. */
  close(): void {
    for (const stream of [...this.streams]) stream.close();
    this.streams.clear();
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  private authHeader(): string | undefined {
    return basicAuthHeader(this.credentials);
  }

  /**
   * The header's hostname. No endpoint reports the server's own, so a loopback
   * origin means "this machine" and anything else is named by its URL.
   */
  private resolveHostname(origin: string): string {
    try {
      const host = new URL(origin).hostname;
      if (host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]') return osHostname();
      return host;
    } catch {
      return osHostname();
    }
  }

  /** Unwrap `{success:true,data}`; throw `TuiApiError` on `success:false`. */
  private async requestData<T>(method: string, path: string, body?: unknown): Promise<T | undefined> {
    const payload = await this.requestJson<{ success?: boolean; data?: T }>(method, path, body);
    if (payload && typeof payload === 'object' && payload.success === true) return payload.data;
    return payload as unknown as T;
  }

  /** The parsed response body, envelope and all. */
  private async requestJson<T>(method: string, path: string, body?: unknown): Promise<T | undefined> {
    const response = await this.raw(method, path, body);
    let parsed: unknown;
    if (response.body.trim()) {
      try {
        parsed = JSON.parse(response.body);
      } catch {
        if (response.status >= 400) {
          throw new TuiApiError(httpErrorMessage(response), response.status);
        }
        throw new TuiApiError(`${method} ${path} returned a non-JSON body`, response.status);
      }
    }

    const envelope = parsed as { success?: boolean; error?: string; errorCode?: string } | undefined;
    if (envelope && typeof envelope === 'object' && envelope.success === false) {
      throw new TuiApiError(envelope.error || 'request failed', response.status, envelope.errorCode);
    }
    if (response.status >= 400) {
      throw new TuiApiError(httpErrorMessage(response), response.status);
    }
    return parsed as T | undefined;
  }

  private raw(method: string, path: string, body?: unknown): Promise<RawResponse> {
    if (!this.base) throw new Error('the TUI client is not connected to a server');
    const url = new URL(path, `${this.base}/`);
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const transport = url.protocol === 'https:' ? https : http;
    const auth = this.authHeader();

    return new Promise<RawResponse>((resolve, reject) => {
      const headers: Record<string, string | number> = { Accept: 'application/json' };
      if (payload !== undefined) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(payload);
      }
      if (auth) headers.Authorization = auth;

      const req = transport.request(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port,
          method,
          path: `${url.pathname}${url.search}`,
          // Loopback with the self-signed cert `--https` generates: verifying it
          // would fail every local request. Same call the CLI already makes.
          rejectUnauthorized: false,
          timeout: this.timeoutMs,
          headers,
        },
        (res) => {
          let text = '';
          let overflowed = false;
          res.setEncoding('utf-8');
          res.on('data', (chunk: string) => {
            if (overflowed) return;
            if (text.length + chunk.length > MAX_RESPONSE_BYTES) {
              overflowed = true;
              res.destroy();
              reject(new TuiApiError(`${method} ${path} response exceeded ${MAX_RESPONSE_BYTES} bytes`, 507));
              return;
            }
            text += chunk;
          });
          res.on('end', () => {
            if (!overflowed) resolve({ status: res.statusCode ?? 0, body: text });
          });
          res.on('error', (err) => reject(new TuiApiError(getErrorMessage(err), 0)));
        }
      );
      req.on('timeout', () => {
        req.destroy();
        reject(new TuiApiError(`${method} ${path} timed out after ${this.timeoutMs}ms`, 0));
      });
      req.on('error', (err) => reject(new TuiApiError(getErrorMessage(err), 0)));
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }
}

function httpErrorMessage(response: RawResponse): string {
  const detail = response.body.trim().slice(0, 200);
  return detail ? `HTTP ${response.status}: ${detail}` : `HTTP ${response.status}`;
}

/** Map an answer failure onto the outcomes the dashboard renders differently. */
function answerFailureReason(err: TuiApiError): 'gone' | 'not-found' | 'rejected' | 'failed' {
  if (err.errorCode === 'CONFLICT' || err.status === 409) return 'gone';
  if (err.errorCode === 'NOT_FOUND' || err.status === 404) return 'not-found';
  if (err.errorCode === 'INVALID_INPUT' || err.status === 400) return 'rejected';
  return 'failed';
}
