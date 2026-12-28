/**
 * @fileoverview Status, the tunnel and its QR code, revoking sign-ins, updates and restart.
 */
import { isLoginConfigured, type SystemRouteContext } from './shared.js';
import { isMultiUserMode } from '../../../config/multiuser.js';
import { getAuthUser, isAdmin, requireAdmin, revokeUserSessions } from '../../route-helpers.js';
import { ApiErrorCode, createErrorResponse, getErrorMessage, type UserRole } from '../../../types.js';
import { QR_AUTH_FAILURE_MAX } from '../../../config/tunnel-config.js';
import { findUser } from '../../../user-store.js';
import { randomBytes } from 'node:crypto';
import { getLifecycleLog } from '../../../session-lifecycle-log.js';
import { AUTH_COOKIE_NAME } from '../../middleware/auth.js';
import { AUTH_SESSION_TTL_MS } from '../../../config/auth-config.js';
import { SseEvent } from '../../sse-events.js';
import { RevokeSessionSchema } from '../../schemas.js';
import { join } from 'node:path';
import { PACKAGE_ROOT } from '../../../package-root.js';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { checkForUpdate, getInstallInfo, getUpdateStatusForApi, startUpdate } from '../../self-update.js';
import { getRepositoryStatus } from '../../repo-status.js';
import { getServerRuntimeInfo, triggerServerRestart } from '../../server-restart.js';
import { networkInterfaces } from 'node:os';
import { FastifyInstance } from 'fastify';

function detectLanAddresses(): string[] {
  const ifaces = networkInterfaces();
  const preferred: string[] = [];
  const other: string[] = [];
  for (const entries of Object.values(ifaces)) {
    for (const info of entries ?? []) {
      if (info.family !== 'IPv4' || info.internal || !info.address) continue;
      if (
        info.address.startsWith('192.168.') ||
        info.address.startsWith('10.') ||
        /^172\.(1[6-9]|2\d|3[0-1])\./.test(info.address)
      ) {
        preferred.push(info.address);
      } else {
        other.push(info.address);
      }
    }
  }
  return [...new Set([...preferred, ...other])];
}

/**
 * Build the URL the spanning browser window should open, pinned to localhost.
 * Takes only a digits-only port from the (untrusted) Host header so nothing
 * attacker-controllable reaches the launched browser; falls back to the default
 * port when the header is absent/odd. Exported for unit testing.
 */
export function resolveSpanUrl(hostHeader: string | undefined, fallbackPort = '3000'): string {
  const hostPort = String(hostHeader ?? '').split(':')[1] ?? '';
  const port = /^\d+$/.test(hostPort) ? hostPort : fallbackPort;
  return `http://localhost:${port}`;
}

export function registerSystemAccessRoutes(app: FastifyInstance, ctx: SystemRouteContext): void {
  // ═══════════════════════════════════════════════════════════════
  // System Status & Health
  // ═══════════════════════════════════════════════════════════════

  // ========== Status ==========

  app.get('/api/status', async (req) => ctx.getLightState(req.authUser));

  // ========== Tunnel ==========

  // `loginConfigured` (#706) tells the page whether a tunnel would have a login in front
  // of it, so it can ask before an enable even when the server would accept one. It is
  // the guard's own login test (isLoginConfigured above), never TunnelManager's, which
  // knows nothing about auth.
  app.get('/api/tunnel/status', async () => ({
    ...ctx.tunnelManager.getStatus(),
    loginConfigured: isLoginConfigured(),
    lanIps: detectLanAddresses(),
  }));

  app.get('/api/tunnel/info', async (req) => {
    const status = ctx.tunnelManager.getStatus();
    const sseClients = ctx.getSseClientCount();
    const sessions: Array<{ ip: string; ua: string; createdAt: number; method: string }> = [];
    // Multi-user mode: a non-admin is shown only their own logins (address and browser of
    // every other user's sessions are not theirs to read), matching what their Revoke All
    // can revoke (POST /api/auth/revoke). null = everyone's (admin, single-user mode).
    const onlyUser = isMultiUserMode() && !isAdmin(req) ? getAuthUser(req).username : null;
    if (ctx.authSessions) {
      for (const [, record] of ctx.authSessions) {
        if (onlyUser !== null && record.username !== onlyUser) continue;
        sessions.push({ ip: record.ip, ua: record.ua, createdAt: record.createdAt, method: record.method });
      }
    }
    return {
      ...status,
      sseClients,
      authEnabled: !!process.env.CONCLAVEHUB_PASSWORD,
      authSessions: sessions,
    };
  });

  app.get('/api/tunnel/qr', async (req, reply) => {
    const url = ctx.tunnelManager.getUrl();
    if (!url) {
      return reply.code(404).send(createErrorResponse(ApiErrorCode.NOT_FOUND, 'Tunnel not running'));
    }
    try {
      if (isMultiUserMode()) {
        // A rotating global token cannot carry identity — mint a single-use token
        // bound to the requesting user so the scanned code logs THEM in.
        const shortCode = ctx.tunnelManager.mintUserToken(getAuthUser(req).username);
        const svg = await ctx.tunnelManager.getQrSvgForCode(url, shortCode);
        return { svg, authEnabled: true };
      }
      const authPassword = process.env.CONCLAVEHUB_PASSWORD;
      if (authPassword) {
        // Auth enabled — use cached SVG with embedded short code
        const svg = await ctx.tunnelManager.getQrSvg(url);
        return { svg, authEnabled: true };
      }
      // No auth — just encode the raw tunnel URL
      const QRCode = await import('qrcode');
      const svg: string = await QRCode.toString(url, { type: 'svg', margin: 2, width: 256 });
      return { svg, authEnabled: false };
    } catch (err) {
      return reply.code(500).send(createErrorResponse(ApiErrorCode.OPERATION_FAILED, getErrorMessage(err)));
    }
  });

  // ═══════════════════════════════════════════════════════════════
  // Authentication (QR auth, session revocation)
  // ═══════════════════════════════════════════════════════════════

  // ========== QR Auth Route ==========

  app.get('/q/:code', async (req, reply) => {
    const shortCode = (req.params as { code: string }).code;
    const multiUser = isMultiUserMode();
    const authPassword = process.env.CONCLAVEHUB_PASSWORD;

    // No point if auth isn't enabled — just redirect. Multi-user is always "enabled".
    if (!multiUser && !authPassword) {
      return reply.redirect('/');
    }

    const clientIp = req.ip;

    // Per-IP rate limit (separate counter from Basic Auth failures)
    const qrFailures = ctx.qrAuthFailures?.get(clientIp) ?? 0;
    if (qrFailures >= QR_AUTH_FAILURE_MAX) {
      return reply.code(429).send('Too Many Requests');
    }

    // Validate and atomically consume the token (with any bound identity).
    const consumed = shortCode ? ctx.tunnelManager.consumeTokenWithIdentity(shortCode) : { ok: false };
    // In multi-user mode a token MUST carry an identity (an identity-less rotating
    // token can't create a scoped session), so reject those too.
    if (!consumed.ok || (multiUser && !consumed.username)) {
      ctx.qrAuthFailures?.set(clientIp, qrFailures + 1);
      return reply.code(401).send('Invalid or expired QR code');
    }

    // Resolve the role for the bound user (disabled/deleted users fail closed).
    // Carry the bound user's real mustChangePassword flag out of this block so the
    // minted cookie enforces the lockbox instead of hardcoding false.
    let identity: { username: string; role: UserRole; mustChangePassword: boolean } | undefined;
    if (multiUser && consumed.username) {
      const user = await findUser(consumed.username);
      if (!user || user.disabled) {
        ctx.qrAuthFailures?.set(clientIp, qrFailures + 1);
        return reply.code(401).send('Invalid or expired QR code');
      }
      identity = { username: user.username, role: user.role, mustChangePassword: !!user.mustChangePassword };
    }

    // Issue session cookie (same pattern as Basic Auth success path)
    const sessionToken = randomBytes(32).toString('hex');
    const clientUA = req.headers['user-agent'] ?? '';
    ctx.authSessions?.set(sessionToken, {
      ip: clientIp,
      ua: clientUA,
      createdAt: Date.now(),
      method: 'qr',
      username: identity?.username,
      role: identity?.role,
      mustChangePassword: !!identity?.mustChangePassword,
    });
    ctx.qrAuthFailures?.delete(clientIp);

    // Audit log
    const lifecycleLog = getLifecycleLog();
    lifecycleLog.log({
      event: 'qr_auth',
      sessionId: 'system',
      extra: {
        ip: clientIp,
        ua: clientUA,
        shortCodePrefix: shortCode.slice(0, 3) + '***',
      },
    });

    reply.setCookie(AUTH_COOKIE_NAME, sessionToken, {
      httpOnly: true,
      secure: ctx.https,
      sameSite: 'lax',
      maxAge: AUTH_SESSION_TTL_MS / 1000,
      path: '/',
    });

    // Broadcast auth notification — desktop sees who authenticated
    ctx.broadcast(SseEvent.TunnelQrAuthUsed, {
      ip: clientIp,
      ua: clientUA,
      timestamp: Date.now(),
    });

    return reply.redirect('/');
  });

  // ========== QR Regeneration ==========

  app.post('/api/tunnel/qr/regenerate', async (req, reply) => {
    // Clears EVERY outstanding QR login code (each user's minted one too) and rotates the
    // server's token: admin-only in multi-user mode, like the other tunnel controls.
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    ctx.tunnelManager.regenerateQrToken();
    return {};
  });

  // ========== Auth Session Revocation ==========

  app.post('/api/auth/revoke', async (req) => {
    const result = RevokeSessionSchema.safeParse(req.body);
    // Multi-user mode: a NON-ADMIN revokes only their own login sessions. The bare form
    // below clears every session on the server, so for them it used to sign out every
    // user, admins included; a named token is revoked only when it is one of theirs.
    if (isMultiUserMode() && !isAdmin(req)) {
      const username = getAuthUser(req).username;
      const token = result.success ? result.data.sessionToken : undefined;
      if (token) {
        if (ctx.authSessions?.peek(token)?.username === username) ctx.authSessions?.delete(token);
      } else {
        revokeUserSessions(ctx.authSessions, username);
      }
      return {};
    }
    if (result.success && result.data.sessionToken) {
      ctx.authSessions?.delete(result.data.sessionToken);
    } else {
      // Revoke all sessions (nuclear option)
      ctx.authSessions?.clear();
    }
    return {};
  });

  // ═══════════════════════════════════════════════════════════════
  // Multi-monitor: span ConclaveHub across all displays
  // ═══════════════════════════════════════════════════════════════

  // Spawn scripts/span-conclavehub.sh, which opens a fresh, maximized browser --app
  // window sized to the union of all displays — so in-page floating session
  // panels can be dragged across the physical monitor seam. macOS only; needs
  // the one-time "Displays have separate Spaces" OFF prerequisite (see script).
  app.post('/api/system/span-displays', async (req, reply) => {
    // Launches a browser window on the SERVER's desktop: admin-only in multi-user mode.
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    // macOS only: the launcher uses osascript + Finder desktop bounds and Chrome
    // --app geometry flags. Fail clearly elsewhere instead of spawning a bash
    // that errors out invisibly (the toast would otherwise lie "Opening…").
    if (process.platform !== 'darwin') {
      return reply
        .code(400)
        .send(
          createErrorResponse(
            ApiErrorCode.INVALID_INPUT,
            'Multi-monitor spanning runs on the ConclaveHub server, which is not macOS. ' +
              'If your monitors are on a remote Mac, run scripts/span-conclavehub.sh locally on that Mac with this server URL — see the script header for details.'
          )
        );
    }
    const scriptPath = join(PACKAGE_ROOT, 'scripts/span-conclavehub.sh');
    if (!existsSync(scriptPath)) {
      return reply.code(500).send(createErrorResponse(ApiErrorCode.INTERNAL_ERROR, 'span-conclavehub.sh not found'));
    }
    // Point the spanning window at THIS server (localhost + sanitized port).
    const url = resolveSpanUrl(req.headers.host);
    try {
      const child = spawn('bash', [scriptPath, url], { detached: true, stdio: 'ignore' });
      child.on('error', (err) => app.log.error({ err }, 'span-displays launch failed'));
      child.unref();
      return { url };
    } catch (err) {
      return reply.code(500).send(createErrorResponse(ApiErrorCode.INTERNAL_ERROR, getErrorMessage(err)));
    }
  });

  // ═══════════════════════════════════════════════════════════════
  // Self-Update (App Settings → Updates)
  // ═══════════════════════════════════════════════════════════════

  // Install info + whether a newer release exists. Manual, user-triggered.
  app.get('/api/system/update/check', async () => {
    const check = await checkForUpdate();
    const info = getInstallInfo();
    return { ...info, ...check };
  });

  // Poll target for update progress — survives the restart the update triggers.
  app.get('/api/system/update/status', async () => getUpdateStatusForApi());

  // Informational companion to the release-tag updater above: what this CHECKOUT
  // looks like against its own remotes (ahead/behind, incoming commits), which a
  // release tag cannot answer for a git install tracking a branch.
  app.get('/api/system/repo-status', async () => getRepositoryStatus());

  // Kick off a detached update to the latest release. Returns immediately; the
  // browser then polls /api/system/update/status across the service restart.
  app.post('/api/system/update', async (req, reply) => {
    // Updates and restarts the server under every user: admin-only in multi-user mode.
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    const result = await startUpdate();
    if (result.ok) {
      return { updateId: result.updateId, toTag: result.toTag, toVersion: result.toVersion };
    }
    const map = {
      'in-flight': { http: 409, api: ApiErrorCode.ALREADY_EXISTS },
      'up-to-date': { http: 409, api: ApiErrorCode.ALREADY_EXISTS },
      'not-git': { http: 400, api: ApiErrorCode.INVALID_INPUT },
      // A container release that changes the ENVIRONMENT: not a client error to
      // retry, it needs a host-side rebuild (docs/docker-self-update.md).
      'env-blocked': { http: 409, api: ApiErrorCode.INVALID_INPUT },
      disabled: { http: 403, api: ApiErrorCode.INVALID_INPUT },
      'bad-tag': { http: 400, api: ApiErrorCode.INVALID_INPUT },
      error: { http: 500, api: ApiErrorCode.INTERNAL_ERROR },
    } as const;
    const m = map[result.code];
    return reply.code(m.http).send(createErrorResponse(m.api, result.message));
  });

  // ═══════════════════════════════════════════════════════════════
  // Server Runtime & Web-Triggered Restart (Settings → System Health)
  // ═══════════════════════════════════════════════════════════════

  app.get('/api/system/runtime', async (req, reply) => {
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    return {
      success: true,
      data: getServerRuntimeInfo(ctx.serverStartTime),
    };
  });

  app.post('/api/system/restart', async (req, reply) => {
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    const runtime = getServerRuntimeInfo(ctx.serverStartTime);
    const result = triggerServerRestart(ctx.shutdownServer ?? (async () => {}), {
      dryRun: ctx.testMode,
    });
    if (result.ok) {
      return {
        success: true,
        data: {
          restarting: true,
          pid: runtime.pid,
          startedAt: runtime.startedAt,
          runMode: runtime.runMode,
          strategy: result.plan.strategy,
          label: result.plan.label,
          dryRun: result.dryRun,
        },
      };
    }
    const statusMap = {
      disabled: { http: 403, api: ApiErrorCode.FORBIDDEN },
      'in-flight': { http: 409, api: ApiErrorCode.ALREADY_EXISTS },
      error: { http: 500, api: ApiErrorCode.INTERNAL_ERROR },
    } as const;
    const mapped = statusMap[result.code];
    return reply.code(mapped.http).send(createErrorResponse(mapped.api, result.message));
  });
}
