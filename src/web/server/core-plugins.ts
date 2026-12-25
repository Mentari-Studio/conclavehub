/**
 * @fileoverview Hooks, guards and plugins that must be registered before any route.
 */
import fastifyCompress from '@fastify/compress';
import fastifyCookie from '@fastify/cookie';
import fastifyWebsocket from '@fastify/websocket';
import fastifyMultipart from '@fastify/multipart';
import { SseEvent } from '../sse-events.js';
import { joinBasePath } from '../../config/base-path.js';
import { httpStatusForErrorCode, createErrorResponse, ApiErrorCode } from '../../types.js';
import { MAX_PASTE_IMAGE_BYTES } from '../../config/buffer-limits.js';
import {
  registerAuthMiddleware,
  setSessionLookup,
  registerSecurityHeaders,
  registerHostGuard,
  sendLostWebviewFramePage,
} from '../middleware/auth.js';
import { registerPayloadCrypto } from '../middleware/payload-crypto.js';
import { installRouteErrorHandler } from '../route-error-handler.js';
import { installEmptyApiPostParser } from '../request-body-parser.js';
import { tryWebviewRefererFallback } from '../routes/index.js';
import { escapedWebviewAssetPath, isLostWebviewFrameNavigation } from '../webview-proxy.js';
import { limitPreviewControlPayload } from '../routes/character-preview-routes.js';
import type { WebServer } from '../server.js';

/** What this file reads and calls on the server. */
type Host = Pick<
  WebServer,
  | 'app'
  | 'authFailures'
  | 'authSessions'
  | 'broadcast'
  | 'basePath'
  | 'getHostPolicy'
  | 'hookSecretFailures'
  | 'https'
  | 'qrAuthFailures'
  | 'sendConclaveHubShell'
  | 'sessions'
  | 'userFailures'
  | 'userIpFailures'
>;

// Writes that change nothing a page lists, or that have an event of their own (chat, tasks in work, terminals). Everything
// else is announced, so a new route is live without anyone remembering to add it.
const QUIET_ROUTE = new RegExp(
  '^/api/(events|hook-event|mcp|client-errors|crash-diag|status-telemetry|clipboard|meetings|bot|browser|html-view' +
    '|host/m|tab-layout|session-order|mux-sessions|push|voice|filesystem|research|heartbeat|subagent[\\w-]*)(/|$)' +
    '|^/api/sessions/:id/|^/api/agents/usage/' +
    '|/(typing|reads|read|messages|post|reactions|ack|threads|drafts|code|probe|preview|html-view|viewed|sync-workers)(/|$)'
);
/** The part of the API a write to this route changes (`/api/<area>/…`), or undefined when no list depends on it. */
export function changedArea(route: string | undefined): string | undefined {
  if (!route || QUIET_ROUTE.test(route)) return undefined;
  return /^\/api\/([\w-]+)/.exec(route)?.[1];
}

/**
 * One warn per escaped path per few minutes.
 *
 * A page whose boot module 404s retries in a loop, so an undeduped warn would
 * bury the log it is meant to explain. Capped so a page emitting unbounded
 * unique paths cannot grow the map without limit.
 */
export const escapedWebviewWarnedAt = new Map<string, number>();

export const ESCAPED_WEBVIEW_WARN_TTL_MS = 5 * 60_000;

/**
 * Name a root-absolute request that escaped a web tab's proxy prefix.
 *
 * Nothing is retried or rewritten here — the request genuinely has no capability
 * to relay to. This exists because that failure is otherwise silent: the tab
 * shows a blank page or a spinner that never resolves, and the log says nothing.
 *
 * @param path - request path already judged as that shape.
 */
export function warnEscapedWebviewAsset(path: string): void {
  const now = Date.now();
  const last = escapedWebviewWarnedAt.get(path);
  if (last !== undefined && now - last < ESCAPED_WEBVIEW_WARN_TTL_MS) return;
  if (escapedWebviewWarnedAt.size >= 200) escapedWebviewWarnedAt.clear();
  escapedWebviewWarnedAt.set(path, now);
  console.warn(
    `[Webview] ${path} escaped the proxy: a web tab asked for a root-absolute URL that no ConclaveHub route serves. ` +
      `Its URL is masked, so the Referer cannot identify the dashboard. Usual cause: a URL built at runtime ` +
      `(dynamic import(), worker, service worker) or an import inside an external script. The tab will look blank or stuck.`
  );
}

/** Hooks, guards and plugins every route depends on. Fastify runs hooks in this order; do not reorder. */
export async function registerCorePlugins(server: Host) {
  // Enable gzip/brotli compression for all responses.
  // Massive win: 793KB uncompressed → ~120KB compressed for static assets.
  // Threshold 1024 = don't compress tiny responses (headers > savings).
  await server.app.register(fastifyCompress, {
    threshold: 1024,
  });

  // Cookie plugin (needed for auth session tokens)
  await server.app.register(fastifyCookie);

  // Egress: when mounted under a reverse-proxy sub-path, any root-absolute
  // `Location` we emit (redirects in system/webview/file routes, `/`, `/api/...`)
  // must carry the prefix or the browser resolves it against the origin root and
  // escapes the mount. One hook covers every current and future redirect, mirroring
  // the ingress strip in `rewriteUrl`. No-op when mounted at root (basePath === '').
  if (server.basePath) {
    server.app.addHook('onSend', (_req, reply, payload, done) => {
      const loc = reply.getHeader('location');
      if (typeof loc === 'string') {
        reply.header('location', joinBasePath(server.basePath, loc));
      }
      done(null, payload);
    });
  }

  // Lists on screen follow what was created, changed or removed, whoever did it: another tab, the CLI, an agent.
  server.app.addHook('onResponse', (req, reply, done) => {
    const area = req.method === 'GET' || reply.statusCode >= 300 ? undefined : changedArea(req.routeOptions.url);
    if (area) server.broadcast(SseEvent.DataChanged, { area });
    done();
  });

  // Uniform response envelope (stable HTTP contract — docs/api-reference.md):
  // wrap bare JSON payloads as { success:true, data } and map { success:false }
  // error envelopes to a conventional HTTP status (instead of 200). Skips
  // non-JSON responses (buffers/streams) and non-/api routes.
  server.app.addHook('preSerialization', (req, reply, payload: unknown, done) => {
    if (!req.url.startsWith('/api')) return done(null, payload);
    // JSON-RPC 2.0 MCP endpoint must return raw JSON-RPC envelopes unmodified.
    if (req.url === '/api/mcp' || req.url.startsWith('/api/mcp?')) return done(null, payload);
    if (payload === null || typeof payload !== 'object') return done(null, payload);
    if (Buffer.isBuffer(payload) || typeof (payload as { pipe?: unknown }).pipe === 'function') {
      return done(null, payload);
    }
    const p = payload as { success?: unknown; errorCode?: unknown };
    if (p.success === false) {
      if (reply.statusCode === 200 && typeof p.errorCode === 'string') {
        reply.code(httpStatusForErrorCode(p.errorCode as ApiErrorCode));
      }
      return done(null, payload);
    }
    if (p.success === true) return done(null, payload);
    return done(null, { success: true, data: payload });
  });

  // Anti-DNS-rebinding Host allowlist + cross-site (CSRF) Origin guard. Registered
  // before auth so forged cross-site / rebound requests are rejected up front, even
  // on the default no-password install. See docs/reports/security-review-2026-06-09.md.
  registerHostGuard(server.app, () => server.getHostPolicy(), server.basePath);

  // Application-layer payload & auth header encryption (ECDH P-256 + AES-256-GCM)
  registerPayloadCrypto(server.app);

  // Auth middleware (Basic Auth + session cookies + rate limiting)
  const authState = registerAuthMiddleware(server.app, server.https, server.basePath);
  setSessionLookup((id) => {
    const s = server.sessions.get(id);
    return s ? { owner: s.owner } : undefined;
  });
  if (authState) {
    server.authSessions = authState.authSessions;
    server.authFailures = authState.authFailures;
    server.qrAuthFailures = authState.qrAuthFailures;
    server.hookSecretFailures = authState.hookSecretFailures;
    server.userFailures = authState.userFailures;
    server.userIpFailures = authState.userIpFailures;
  }

  // Bodyless API POSTs may arrive as empty chunked streams through a proxy.
  installEmptyApiPostParser(server.app);

  // WebSocket support (terminal I/O — low-latency bidirectional channel)
  await server.app.register(fastifyWebsocket, { options: { verifyClient: limitPreviewControlPayload(server.app) } });

  // Multipart parsing (used by paste-image). Replaces a hand-rolled
  // boundary scanner that had several edge-case bugs: literal boundary
  // anywhere in body was a match, LF-only clients silently corrupted the
  // last byte (hard-coded \r\n offsets), and there was no part-count cap.
  await server.app.register(fastifyMultipart, {
    limits: {
      fileSize: MAX_PASTE_IMAGE_BYTES, // per file (default 50MB) — large phone photos / screenshots
      files: 1, // paste-image sends one file per request (clients batch up to 20 requests)
      fields: 4, // small headroom for accompanying form fields
    },
  });

  // Security headers + CORS
  registerSecurityHeaders(server.app, server.https, server.basePath);
  return authState;
}

/** Structured errors and the 404 answers. */
export function registerErrorHandlers(server: Host): void {
  // Global error handler for structured errors thrown by findSessionOrFail /
  // parseBody. Shared with the route test harness so test behavior matches prod.
  installRouteErrorHandler(server.app);

  // Stable-contract 404 for unknown /api routes — without this, Fastify's
  // default not-found payload {message,error,statusCode} would be wrapped by
  // the envelope hook into a contradictory HTTP 404 {success:true,...}.
  server.app.setNotFoundHandler(async (req, reply) => {
    const notFound = `Route ${req.method}:${req.url} not found`;
    // A web-tab dashboard asking for a root-absolute asset (`fetch('/api/data')`,
    // `import('/chunk.js')`, `url(/img.png)` inside a stylesheet) lands here,
    // because `<base href>` cannot rewrite a URL built at runtime. Its Referer says
    // which dashboard to relay to. Deliberately placed on the 404 path so every
    // real ConclaveHub route still wins.
    //
    // Tried BEFORE the API-shaped 404, because a dashboard's own assets commonly
    // live under its `/api/...` namespace and were the one class this could never
    // rescue. Reaching this handler at all already proves no ConclaveHub route matched,
    // and the relay declines unless the Referer carries a live capability, so
    // genuinely unknown `/api` paths still get the envelope below.
    if (await tryWebviewRefererFallback(req, reply, server.basePath)) return reply;
    // No capability in the Referer, so this cannot be relayed — but if it has
    // the shape of a dashboard asset, say so once. Silent 404s here are what
    // turned a boot-module failure into a "blank tab" mystery more than once.
    const escaped = escapedWebviewAssetPath({ method: req.method, url: req.url, headers: req.headers });
    if (escaped) warnEscapedWebviewAsset(escaped);
    // An authenticated web-tab frame (Basic auth, or trusted mode with a cookie)
    // that navigated itself off its proxy prefix: the runtime shim masks the
    // prefix so the page's router sees its own path, and a reload of that page
    // lands here. The unauthenticated form is answered in the auth middleware.
    if (!req.url.startsWith('/api') && isLostWebviewFrameNavigation(req)) return sendLostWebviewFramePage(reply);
    if (req.url.startsWith('/api')) {
      return reply.code(404).send(createErrorResponse(ApiErrorCode.NOT_FOUND, notFound));
    }
    const destination = req.headers['sec-fetch-dest'];
    // Classic Terminal's service worker re-fetches every navigation with `fetch(request)`,
    // which arrives as `Sec-Fetch-Dest: empty` but keeps the browser's HTML Accept header.
    // Without the `empty` case, any unknown URL opened after a Classic visit rendered raw JSON.
    if (
      (req.method === 'GET' || req.method === 'HEAD') &&
      (destination === 'document' ||
        ((!destination || destination === 'empty') && req.headers.accept?.includes('text/html')))
    ) {
      return server.sendConclaveHubShell(reply.code(404));
    }
    return reply.code(404).send({ message: notFound, error: 'Not Found', statusCode: 404 });
  });
}
