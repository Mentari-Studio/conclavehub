/**
 * @fileoverview The live event stream of the terminal UI client.
 */
import {
  approvalEventKind,
  classifySseEvent,
  SSE_BASE_BACKOFF_MS,
  SSE_MAX_BACKOFF_MS,
  SSE_STALE_TIMEOUT_MS,
  sseBackoffDelay,
  SseFrameParser,
} from '../tui-sse.js';
import { getErrorMessage } from '../../types/api.js';
import { type ApprovalItem, type ApprovalResolvedInfo } from '../../web/approval-inbox.js';
import {
  type TuiEventHandlers,
  type TuiEventStream,
  type TuiPlanUsage,
  type TuiSseStatus,
  type TuiSubscribeOptions,
} from './types.js';
import http from 'node:http';
import https from 'node:https';

// ─────────────────────────────────────────────────────────────────────────────
// SSE connection
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A session id can never look like this, so passing it as the `?sessions=`
 * filter drops every `session:terminal` frame while leaving lifecycle, hook and
 * approval events untouched.
 */
const NO_TERMINAL_FILTER = 'tui-no-terminal';

const DEFAULT_POLLING_AFTER_FAILURES = 2;

export class SseStream implements TuiEventStream {
  private req: http.ClientRequest | null = null;
  private res: http.IncomingMessage | null = null;
  private parser = new SseFrameParser();
  private watchdog: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private lastTraffic = 0;
  private attempt = 0;
  private closed = false;
  /** Bumped per connection so a late `error`/`close` cannot fail a newer socket. */
  private generation = 0;
  private _status: TuiSseStatus = 'reconnecting';
  private _recommendPolling = false;

  private readonly staleTimeoutMs: number;
  private readonly checkIntervalMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly pollingAfterFailures: number;
  private readonly sessionsParam: string;

  constructor(
    private readonly baseUrl: string,
    private readonly auth: string | undefined,
    private readonly handlers: TuiEventHandlers,
    options: TuiSubscribeOptions,
    private readonly onClosed: () => void
  ) {
    this.staleTimeoutMs = options.staleTimeoutMs ?? SSE_STALE_TIMEOUT_MS;
    this.checkIntervalMs = options.checkIntervalMs ?? Math.max(250, Math.floor(this.staleTimeoutMs / 3));
    this.baseBackoffMs = options.baseBackoffMs ?? SSE_BASE_BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? SSE_MAX_BACKOFF_MS;
    this.pollingAfterFailures = options.pollingAfterFailures ?? DEFAULT_POLLING_AFTER_FAILURES;
    this.sessionsParam = options.sessionIds?.length ? options.sessionIds.join(',') : NO_TERMINAL_FILTER;
  }

  get status(): TuiSseStatus {
    return this._status;
  }

  get recommendPolling(): boolean {
    return this._recommendPolling;
  }

  start(): void {
    this.open();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.teardown();
    this.onClosed();
  }

  private open(): void {
    if (this.closed) return;
    const generation = ++this.generation;
    const url = new URL('/api/events', `${this.baseUrl}/`);
    url.searchParams.set('sessions', this.sessionsParam);
    const transport = url.protocol === 'https:' ? https : http;

    const headers: Record<string, string> = { Accept: 'text/event-stream', 'Cache-Control': 'no-cache' };
    if (this.auth) headers.Authorization = this.auth;

    const req = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port,
        method: 'GET',
        path: `${url.pathname}${url.search}`,
        rejectUnauthorized: false,
        headers,
      },
      (res) => {
        if (generation !== this.generation || this.closed) {
          res.destroy();
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          this.fail(generation, `event stream refused with HTTP ${res.statusCode ?? 0}`);
          return;
        }
        this.res = res;
        this.attempt = 0;
        this._recommendPolling = false;
        this._status = 'connected';
        this.touch();
        this.armWatchdog();
        this.handlers.onStatus?.('connected', { attempt: 0, recommendPolling: false });

        res.setEncoding('utf-8');
        res.on('data', (chunk: string) => {
          if (generation !== this.generation) return;
          // Any inbound bytes are liveness, comments and padding included.
          this.touch();
          for (const frame of this.parser.feed(chunk)) this.dispatch(frame.event, frame.data);
        });
        res.on('end', () => this.fail(generation, 'event stream ended'));
        res.on('close', () => this.fail(generation, 'event stream closed'));
        res.on('error', (err) => this.fail(generation, getErrorMessage(err)));
      }
    );
    req.on('error', (err) => this.fail(generation, getErrorMessage(err)));
    this.req = req;
    req.end();
  }

  private dispatch(event: string, data: string): void {
    switch (classifySseEvent(event)) {
      case 'heartbeat':
        return;
      case 'init': {
        const state = parseJson<{ version?: string; planUsage?: TuiPlanUsage | null }>(data);
        if (state) this.handlers.onInit?.({ version: state.version, planUsage: state.planUsage ?? null });
        return;
      }
      case 'approval': {
        const payload = parseJson<ApprovalItem & ApprovalResolvedInfo>(data);
        const kind = approvalEventKind(event);
        if (!payload || !kind) return;
        if (kind === 'resolved') {
          this.handlers.onApproval?.({ kind, info: payload as ApprovalResolvedInfo });
        } else {
          this.handlers.onApproval?.({ kind, item: payload as ApprovalItem });
        }
        // An approval landing or clearing also changes how its row is grouped.
        this.handlers.onResync?.(event);
        return;
      }
      case 'plan-usage': {
        const usage = parseJson<TuiPlanUsage>(data);
        if (usage) this.handlers.onPlanUsage?.(usage);
        return;
      }
      case 'resync':
        this.handlers.onResync?.(event);
        return;
      case 'ignore':
        return;
    }
  }

  private touch(): void {
    this.lastTraffic = Date.now();
  }

  private armWatchdog(): void {
    if (this.watchdog) return;
    this.watchdog = setInterval(() => {
      if (this.closed) return;
      if (Date.now() - this.lastTraffic <= this.staleTimeoutMs) return;
      // The socket never errored, it just went quiet: the server heartbeats
      // every 15s, so this is a dead stream that would otherwise freeze every
      // SSE-driven surface until the user restarted the TUI.
      this.fail(this.generation, `no traffic for ${this.staleTimeoutMs}ms`);
    }, this.checkIntervalMs);
  }

  private fail(generation: number, message: string): void {
    if (this.closed || generation !== this.generation) return;
    this.generation++;
    this.teardown();

    this.attempt++;
    this._status = 'reconnecting';
    this._recommendPolling = this.attempt >= this.pollingAfterFailures;
    this.handlers.onStatus?.('reconnecting', {
      attempt: this.attempt,
      recommendPolling: this._recommendPolling,
      message,
    });

    const delay = sseBackoffDelay(this.attempt, this.baseBackoffMs, this.maxBackoffMs);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.open();
    }, delay);
  }

  /** Drop the socket and both timers. Never touches `closed`, so `fail()` can reuse it. */
  private teardown(): void {
    if (this.watchdog) {
      clearInterval(this.watchdog);
      this.watchdog = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    // The no-op error listeners are not decoration: destroying a socket can
    // emit ECONNRESET, and an `error` event with no listener is an uncaught
    // exception that would take the TUI down on a routine reconnect.
    if (this.res) {
      this.res.removeAllListeners();
      this.res.on('error', () => {});
      this.res.destroy();
      this.res = null;
    }
    if (this.req) {
      this.req.removeAllListeners();
      this.req.on('error', () => {});
      this.req.destroy();
      this.req = null;
    }
    this.parser.reset();
  }
}

function parseJson<T>(text: string): T | null {
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}
