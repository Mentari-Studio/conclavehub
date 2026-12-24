/**
 * @fileoverview The SSE stream and the crash breadcrumbs beacon.
 */
import { personOf } from '../conclavehub-auth.js';
import { createErrorResponse, ApiErrorCode } from '../../types.js';
import { MAX_SSE_CLIENTS } from '../../config/map-limits.js';
import { SseEvent } from '../sse-events.js';
import type { WebServer } from '../server.js';

/** What this file reads and calls on the server. */
type Host = Pick<WebServer, 'app' | 'getLightState' | 'sse'>;

// Bounded, predictable shape for SSE client identifiers: alphanumerics, `_`, `-`.
// Length range covers crypto.randomUUID() (36 chars) plus any short stable IDs,
// while capping growth of `sseClientsById` and blocking pathological inputs.
export const SSE_CLIENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

/** The SSE stream and its live subscription filter. */
export function registerEventStream(server: Host): void {
  // SSE endpoint for real-time updates
  server.app.get('/api/events', (req, reply) => {
    // Enforce SSE client limit to prevent memory exhaustion from too many connections
    if (server.sse.clientCount >= MAX_SSE_CLIENTS) {
      reply.code(503).send('Too many SSE connections');
      return;
    }

    // Parse optional session subscription filter from query parameter.
    // /api/events?sessions=id1,id2 — client only receives session:terminal
    //   events for those sessions (other events broadcast to all clients).
    // /api/events?clientId=<uuid> — enables live filter updates via
    //   POST /api/events/subscribe without reconnecting.
    const query = req.query as { sessions?: string; clientId?: string; lastEventId?: string };
    let sessionFilter: Set<string> | null = null;
    if (query.sessions) {
      const ids = query.sessions
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (ids.length > 0) {
        sessionFilter = new Set(ids);
      }
    }
    const clientId =
      typeof query.clientId === 'string' && SSE_CLIENT_ID_RE.test(query.clientId) ? query.clientId : undefined;

    // Carry over the headers the security hook already set on this reply.
    //
    // writeHead goes straight to the Node response and bypasses Fastify's header
    // store, so everything the onRequest hook granted is silently dropped —
    // including the Access-Control-Allow-Origin it emits for localhost origins.
    // The result is an internal contradiction: a localhost page may call every
    // /api endpoint cross-origin, but its EventSource fails CORS. The security
    // headers (nosniff, frame-options, CSP) were lost the same way.
    //
    // The other raw-writeHead routes live in file-routes.ts and share a helper;
    // this one keeps its own copy so the server does not import from a route
    // module it registers.
    const inherited: Record<string, number | string | string[]> = {};
    for (const [name, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) inherited[name] = value;
    }
    reply.raw.writeHead(200, {
      ...inherited,
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no', // Disable nginx buffering
    });

    // Track tunnel clients — cloudflared proxies locally so req.ip is always
    // 127.0.0.1; detect tunnel traffic via Cf-Connecting-Ip header instead.
    const isRemote = !!req.headers['cf-connecting-ip'];
    server.sse.addClient(reply, sessionFilter, isRemote, clientId, req.authUser, personOf(req));

    // Send initial state
    // Use light state for SSE init to avoid sending 2MB+ terminal buffers
    // Buffers are fetched on-demand when switching tabs
    server.sse.sendSSE(reply, SseEvent.Init, server.getLightState(req.authUser));
    // Flush Cloudflare tunnel buffer with padding — ensures the init event
    // (and any immediately following events) are delivered without proxy delay.
    server.sse.sendPadding(reply);
    const lastEventId =
      (typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'] : undefined) ??
      (typeof query.lastEventId === 'string' ? query.lastEventId : undefined);
    server.sse.replayMissed(reply, lastEventId);

    req.raw.on('close', () => {
      server.sse.removeClient(reply);
    });
  });

  // Live subscription update — change a connected client's session filter
  // without forcing an SSE reconnect. Body: { clientId, sessions: string[] | null }
  // Empty/null sessions array = remove filter (receive all session:terminal events).
  server.app.post('/api/events/subscribe', (req, reply) => {
    const body = (req.body || {}) as { clientId?: string; sessions?: string[] | null };
    if (typeof body.clientId !== 'string' || !SSE_CLIENT_ID_RE.test(body.clientId)) {
      reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'clientId required'));
      return;
    }
    const sessions = Array.isArray(body.sessions)
      ? body.sessions.filter((s) => typeof s === 'string' && s.length > 0 && s.length <= 128).slice(0, 64)
      : null;
    const updated = server.sse.updateClientFilter(body.clientId, sessions);
    reply.code(updated ? 204 : 404).send();
  });
}

/** The crash breadcrumbs beacon. */
export function registerCrashDiagnostics(server: Host): void {
  // Crash diagnostics beacon — frontend POSTs breadcrumbs, GET to read them.
  // text/plain is used ONLY by this beacon (navigator.sendBeacon sends text/plain).
  // Keep the body as a RAW STRING and parse it inside the handler — a global
  // text/plain -> JSON parser would let a cross-site "simple request" (no CORS
  // preflight) submit JSON to any route. See security review C2.
  // Keyed by the client's per-page-load id so (a) a page reload (fresh id)
  // ARCHIVES the previous page's breadcrumbs instead of overwriting them —
  // iOS PWA reloads used to wipe the trace of the very bug being chased —
  // and (b) concurrent clients (desktop + phone) don't clobber each other.
  // Same id replaces in place (each beacon carries the full ring buffer).
  const MAX_CRASH_PAGES = 10;
  const _crashPages = new Map<string, { at: number; data: string }>();
  server.app.addContentTypeParser('text/plain;charset=UTF-8', { parseAs: 'string' }, (_req, body, done) => {
    done(null, body);
  });
  server.app.addContentTypeParser('text/plain', { parseAs: 'string' }, (_req, body, done) => {
    done(null, body);
  });
  server.app.post('/api/crash-diag', (req, reply) => {
    const raw = typeof req.body === 'string' ? req.body : '';
    let data = raw;
    let pageId = 'legacy';
    try {
      const parsed = JSON.parse(raw) as { data?: unknown; id?: unknown };
      if (parsed && typeof parsed.data === 'string') data = parsed.data;
      if (parsed && typeof parsed.id === 'string' && parsed.id) pageId = parsed.id.slice(0, 64);
    } catch {
      /* not JSON — treat the raw beacon text as the breadcrumbs */
    }
    _crashPages.delete(pageId); // re-insert = move to MRU end
    _crashPages.set(pageId, { at: Date.now(), data: String(data || '') });
    if (_crashPages.size > MAX_CRASH_PAGES) {
      const oldest = _crashPages.keys().next().value;
      if (oldest !== undefined) _crashPages.delete(oldest);
    }
    reply.code(204).send();
  });
  server.app.get('/api/crash-diag', (_req, reply) => {
    const pages = [..._crashPages.entries()].map(([id, p]) => ({ id, at: p.at, data: p.data }));
    const breadcrumbs = pages
      .map((p) => `═══ page ${p.id} (last beacon ${new Date(p.at).toISOString()}) ═══\n${p.data}`)
      .join('\n\n');
    reply.code(200).send({ breadcrumbs, pages, timestamp: Date.now() });
  });
}
