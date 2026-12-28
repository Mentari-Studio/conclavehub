/**
 * @fileoverview The HTML shells, their static files and the cache rules.
 */
import { PUBLIC_DIR } from '../app-paths.js';
import { PACKAGE_ROOT } from '../../package-root.js';
import { FastifyReply } from 'fastify';
import fastifyStatic from '@fastify/static';
import { join, relative, sep } from 'node:path';
import { existsSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import { getCli } from '../../config/cli-registry/registry.js';
import { isLostWebviewRootFrame, sendLostWebviewFramePage } from '../middleware/auth.js';
import type { WebServer } from '../server.js';

/** What this file reads and calls on the server. */
type Host = Pick<
  WebServer,
  | '_assetVersionMemo'
  | 'app'
  | 'basePath'
  | 'cacheBustAssets'
  | 'sendConclaveHubShell'
  | 'sendTerminalShell'
  | 'sessions'
>;

export function escapeHtmlText(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** The page shell, its modules and styles, and the Monaco editor files. */
export async function registerShellPages(server: Host): Promise<void> {
  server.app.get('/', async (req, reply) => {
    // A web-tab frame that reloaded on its dashboard's landing page. The proxy's
    // runtime shim maps `/webview/<cap>/` to exactly `/`, so that reload asks for
    // ConclaveHub's own root as an iframe navigation, and it used to get the app
    // shell rendered inside the web tab. Only the credential-free form is taken
    // (nothing in ConclaveHub frames its root; the sandboxed frame has no cookie and
    // no Authorization); under a password the auth hook has answered it already.
    if (isLostWebviewRootFrame(req)) return sendLostWebviewFramePage(reply);
    return server.sendConclaveHubShell(reply);
  });
  // ConclaveHub UI pages: one static shell, the client router picks the screen. Public on purpose
  // (CONCLAVEHUB_PUBLIC_ROUTES): the shell holds no data, every screen reads the authenticated API.
  for (const path of [
    '/login',
    '/change-password',
    '/setup',
    '/setup/admin',
    '/setup/profile',
    '/invite/:token',
    '/forgot',
    '/reset/:token',
    '/home',
    '/assistant',
    '/support',
    '/safety',
    '/w/*',
    '/activity',
    '/tasks',
    '/agents',
    '/agents/*',
    '/skills',
    '/learning',
    '/usage',
    '/traces',
    '/sessions',
    '/computers',
    '/settings',
  ]) {
    server.app.get(path, async (_req, reply) => server.sendConclaveHubShell(reply));
  }
  await server.app.register(fastifyStatic, {
    root: join(PUBLIC_DIR, 'conclavehub'),
    prefix: '/conclavehub/',
    decorateReply: false,
    cacheControl: false,
    setHeaders: (res) => res.header('Cache-Control', 'no-cache'),
  });
  // The shared design tokens and components the shell links: public like /conclavehub/*, so the sign-in and
  // invite pages are styled for a visitor who is not signed in yet. CSS only, no data.
  await server.app.register(fastifyStatic, {
    root: join(PUBLIC_DIR, 'ui'),
    prefix: '/ui/',
    decorateReply: false,
    cacheControl: false,
    setHeaders: (res) => res.header('Cache-Control', 'no-cache'),
  });
  // Self-hosted Monaco editor assets (built into public/vendor/monaco/vs in dist, or node_modules in dev).
  const monacoProdRoot = join(PUBLIC_DIR, 'vendor', 'monaco', 'vs');
  const monacoDevRoot = join(PACKAGE_ROOT, 'node_modules', 'monaco-editor', 'min', 'vs');
  const monacoRoot = existsSync(monacoProdRoot) ? monacoProdRoot : existsSync(monacoDevRoot) ? monacoDevRoot : null;
  if (monacoRoot) {
    await server.app.register(fastifyStatic, {
      root: monacoRoot,
      prefix: '/vendor/monaco/vs/',
      decorateReply: false,
      maxAge: '1d',
    });
  }
}

/** The terminal page, the service worker and the static files. */
export async function registerStaticFiles(server: Host): Promise<void> {
  server.app.get('/index.html', async (_req, reply) => {
    return reply.redirect(`${server.basePath || ''}/`);
  });
  // Standalone interactive ConclaveHub terminal window (embedded in Workspace / Live Room or undocked).
  // Served from `public/conclavehub/terminal.html` with zero Classic UI dependency.
  server.app.get('/session/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    return server.sendTerminalShell(reply, id);
  });
  // Service worker must never be cached — browsers check for SW updates on navigation
  server.app.get('/sw.js', async (_req, reply) => {
    return reply
      .header('Cache-Control', 'no-cache, no-store')
      .header('Service-Worker-Allowed', '/')
      .type('application/javascript')
      .sendFile('sw.js', PUBLIC_DIR);
  });

  // Serve static files — content-hashed assets (e.g. app.a3f8c2e1.js) are immutable, cache aggressively.
  // HTML must revalidate every time so browsers pick up new hashed filenames after deploys, and every
  // HTML page has its own route that says so (/, /index.html, /session/:id). ⚠️ A new static .html
  // needs such a route too: this plugin would hand it a year of `immutable`.
  // cacheControl disabled so setHeaders owns Cache-Control for plain static assets.
  // preCompressed: serve pre-built .br/.gz files (from build step) to avoid per-request CPU compression
  await server.app.register(fastifyStatic, {
    root: PUBLIC_DIR,
    prefix: '/',
    cacheControl: false,
    preCompressed: true,
    // ⚠️ @fastify/static v10 changed this callback's first argument from a Node
    // `ServerResponse` to a `FastifyReply`, so it is `reply.header()` here and
    // NOT `res.setHeader()`. A v9-style body throws TypeError on every static
    // request, which is every page load. See the v10.0.0 release notes.
    setHeaders: (reply, filePath) => {
      // ⚠️ That same change ALSO flipped precedence, and silently. Under v9 this
      // callback wrote to the raw response and Fastify's staged reply headers then
      // overwrote it, so a route that set its own Cache-Control before .sendFile()
      // won. Under v10 the callback writes to the reply itself and now wins instead,
      // which handed `/sw.js` a year of `immutable` in place of the `no-cache,
      // no-store` its route asks for — a service worker that can never update.
      // So: a route that already decided keeps its answer.
      if (reply.getHeader('Cache-Control') !== undefined) return;
      // A JSON file here is DATA the page fetches at runtime (whats-new.json is rewritten every
      // release, security-notices.json by hand, manifest.json), never content-hashed and never
      // `?v=`-busted, so it must revalidate. Under `immutable` a browser may keep last release's
      // copy for a year, and the page's `fetch(..., { cache: 'no-cache' })` is the only thing
      // asking it not to; the response header is what every browser honours.
      if (filePath.endsWith('.json')) {
        reply.header('Cache-Control', 'no-cache');
        return;
      }
      // The workspace UI (conclavehub/, ui/) is native ES modules and CSS `@import`s under stable
      // names: only its HTML shell could carry `?v=`, never the files those import, so an
      // `immutable` copy of a module or stylesheet outlived every release. Revalidate instead
      // (the ETag makes an unchanged file a 304).
      const rel = relative(PUBLIC_DIR, filePath).split(sep);
      if (rel[0] === 'conclavehub' || rel[0] === 'ui') {
        reply.header('Cache-Control', 'no-cache');
        return;
      }
      reply.header('Cache-Control', 'public, max-age=31536000, immutable');
    },
  });
}

export async function sendConclaveHubShell(server: Host, reply: FastifyReply): Promise<FastifyReply> {
  // Read per request: the file is small and dev edits show without a restart.
  // Matches `<base href="/">` and the `<base href="/" />` Prettier writes.
  let html = (await fs.readFile(join(PUBLIC_DIR, 'conclavehub', 'index.html'), 'utf-8')).replace(
    /<base href="\/"\s*\/?>/,
    `<base href="${escapeHtmlText(server.basePath + '/')}">`
  );
  html = server.cacheBustAssets(html);
  return reply.header('Cache-Control', 'no-cache').type('text/html; charset=utf-8').send(html);
}

export async function sendTerminalShell(server: Host, reply: FastifyReply, sessionId: string): Promise<FastifyReply> {
  const safeId = JSON.stringify(sessionId).replace(/</g, '\\u003c');
  const baseScript = server.basePath ? `window.__CONCLAVEHUB_BASE__=${JSON.stringify(server.basePath)};` : '';
  const mode = server.sessions.get(sessionId)?.mode;
  const pages = !!mode && !!getCli(mode)?.capabilities.transcriptPageKeys;
  let html = (await fs.readFile(join(PUBLIC_DIR, 'conclavehub', 'terminal.html'), 'utf-8'))
    .replace(/<base href="\/"\s*\/?>/, `<base href="${escapeHtmlText(server.basePath + '/')}">`)
    .replace(
      '</head>',
      () =>
        `<script>${baseScript}window.__CONCLAVEHUB_SOLO__=${safeId};window.__CONCLAVEHUB_PAGE_KEYS__=${pages};</script>\n</head>`
    );
  html = server.cacheBustAssets(html);
  return reply.header('Cache-Control', 'no-cache').type('text/html; charset=utf-8').send(html);
}

export function assetVersion(server: Host, absPath: string): number | null {
  const now = Date.now();
  const hit = server._assetVersionMemo.get(absPath);
  if (hit && now - hit.ts < 1000) return hit.v;
  try {
    const v = Math.floor(statSync(absPath).mtimeMs);
    server._assetVersionMemo.set(absPath, { v, ts: now });
    return v;
  } catch {
    return null;
  }
}

/** Append ?v=<mtime> to every same-origin .js/.css reference in the page so a
 *  normal reload always serves the latest. */
export function cacheBustAssets(server: Host, html: string): string {
  const publicDir = PUBLIC_DIR;
  return html.replace(/(\s(?:src|href)=")([^"?:]+\.(?:js|css))(")/g, (full, pre, ref, post) => {
    const v = assetVersion(server, join(publicDir, ref));
    return v === null ? full : `${pre}${ref}?v=${v}${post}`;
  });
}
