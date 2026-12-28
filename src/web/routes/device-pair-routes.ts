/**
 * @fileoverview Connect a phone or tablet by scanning a QR code.
 *
 * - POST /api/auth/pair        { origin? } → { expiresInMs, addresses: [{ url, kind, svg }] }
 *                               One single-use code for the caller, drawn once per address this
 *                               server can be reached at. Refused to a device token, like minting one.
 * - POST /api/auth/pair/claim  { code, label? } → { username, token, id, label, expiresAt }
 *                               Public: the code is the credential. The Android app calls it.
 *
 * The QR holds `<address>/q/<code>`, so a normal camera app signs in a browser through the same code.
 */
import type { FastifyInstance } from 'fastify';
import { existsSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { z } from 'zod';
import { isMultiUserMode } from '../../config/multiuser.js';
import { QR_AUTH_FAILURE_MAX, QR_TOKEN_TTL_MS } from '../../config/tunnel-config.js';
import { DeviceTokenError, mintDeviceToken } from '../../device-tokens.js';
import { getLifecycleLog } from '../../session-lifecycle-log.js';
import { ApiErrorCode, createErrorResponse } from '../../types.js';
import { findUser } from '../../user-store.js';
import { isLoopbackBindHost, parseAuthorityHostname } from '../network-auth-policy.js';
import type { AuthPort, InfraPort } from '../ports/index.js';
import { getRelayTunnelConfig } from '../../host/relay-tunnel.js';
import { getAuthUser } from '../route-helpers.js';

const PairSchema = z.object({ origin: z.string().max(300).optional() }).strict();
const ClaimSchema = z
  .object({ code: z.string().regex(/^[A-Za-z0-9]{6}$/), label: z.string().trim().min(1).max(100).optional() })
  .strict();

export interface PairAddress {
  url: string;
  kind: 'here' | 'internet' | 'wifi' | 'tailscale';
}

type Interfaces = ReturnType<typeof networkInterfaces>;

/** 100.64.0.0/10, the range Tailscale gives its devices. */
const TAILSCALE_ADDRESS = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./;

/** Bridges of containers and virtual machines: no phone can reach them. */
const VIRTUAL_INTERFACE = /^(docker|br-|veth|virbr|vmnet|vboxnet|lxc|cni|podman)/;

/** Where another device can reach this server, best address first. Empty: only this computer can. */
export function pairAddresses(opts: {
  origin?: string;
  publicUrl?: string;
  tunnelUrl?: string | null;
  bindHost: string;
  port: number;
  https: boolean;
  basePath: string;
  interfaces: Interfaces;
}): PairAddress[] {
  const found: PairAddress[] = [];
  const add = (raw: string | null | undefined, kind: PairAddress['kind']) => {
    if (!raw || !URL.canParse(raw)) return;
    const { protocol, origin, host } = new URL(raw);
    if (!/^https?:$/.test(protocol) || isLoopbackBindHost(parseAuthorityHostname(host) ?? '')) return;
    const url = origin + opts.basePath;
    if (!found.some((a) => a.url === url)) found.push({ url, kind });
  };
  // The address the person has open right now is known to work.
  add(opts.origin, 'here');
  add(opts.publicUrl, 'internet');
  add(opts.tunnelUrl, 'internet');
  const scheme = opts.https ? 'https' : 'http';
  if (['0.0.0.0', '::', '[::]'].includes(opts.bindHost)) {
    for (const [name, list] of Object.entries(opts.interfaces)) {
      if (VIRTUAL_INTERFACE.test(name)) continue;
      for (const i of list ?? []) {
        if (i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.'))
          add(`${scheme}://${i.address}:${opts.port}`, TAILSCALE_ADDRESS.test(i.address) ? 'tailscale' : 'wifi');
      }
    }
  } else if (!isLoopbackBindHost(opts.bindHost)) add(`${scheme}://${opts.bindHost}:${opts.port}`, 'wifi');
  return found;
}

type PairContext = Pick<AuthPort, 'qrAuthFailures' | 'https'> & Pick<InfraPort, 'tunnelManager'>;

export function registerDevicePairRoutes(
  app: FastifyInstance,
  ctx: PairContext,
  server: { readonly host: string; readonly port: number; readonly basePath: string }
): void {
  app.post('/api/auth/pair', async (req, reply) => {
    if (req.authViaDeviceToken) {
      reply.code(403);
      return createErrorResponse(ApiErrorCode.FORBIDDEN, 'Sign in with the password to connect another device');
    }
    const parsed = PairSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      reply.code(400);
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Invalid address');
    }
    const addresses = pairAddresses({
      origin: parsed.data.origin,
      publicUrl: getRelayTunnelConfig().publicUrl || process.env.CONCLAVEHUB_RELAY_PUBLIC_URL?.trim(),
      tunnelUrl: ctx.tunnelManager.getUrl(),
      bindHost: server.host,
      port: server.port,
      https: ctx.https,
      basePath: server.basePath,
      // Inside a container these are the container's own addresses, not the computer's.
      interfaces: existsSync('/.dockerenv') ? {} : networkInterfaces(),
    });
    if (!addresses.length) return { success: true, data: { expiresInMs: 0, addresses: [] } };
    const code = ctx.tunnelManager.mintUserToken(getAuthUser(req).username);
    const drawn = await Promise.all(
      addresses.map(async (a) => ({ ...a, svg: await ctx.tunnelManager.getQrSvgForCode(a.url, code) }))
    );
    reply.header('Cache-Control', 'no-store');
    return { success: true, data: { expiresInMs: QR_TOKEN_TTL_MS, addresses: drawn } };
  });

  app.post('/api/auth/pair/claim', async (req, reply) => {
    const failures = ctx.qrAuthFailures?.get(req.ip) ?? 0;
    if (failures >= QR_AUTH_FAILURE_MAX) {
      reply.code(429);
      return createErrorResponse(ApiErrorCode.OPERATION_FAILED, 'Too many tries. Wait a few minutes, then try again.');
    }
    const refuse = () => {
      ctx.qrAuthFailures?.set(req.ip, failures + 1);
      reply.code(400);
      return createErrorResponse(
        ApiErrorCode.INVALID_INPUT,
        'This QR code was already used or is too old. Show a new one and scan again.'
      );
    };
    const parsed = ClaimSchema.safeParse(req.body);
    if (!parsed.success) return refuse();
    const { ok, username } = ctx.tunnelManager.consumeTokenWithIdentity(parsed.data.code);
    if (!ok) return refuse();
    if (isMultiUserMode()) {
      const user = username ? await findUser(username) : undefined;
      if (!user || user.disabled) return refuse();
    }
    try {
      const { token, info } = mintDeviceToken({
        label: parsed.data.label ?? 'device',
        username: isMultiUserMode() ? username : undefined,
      });
      ctx.qrAuthFailures?.delete(req.ip);
      getLifecycleLog().log({
        event: 'qr_auth',
        sessionId: 'system',
        extra: { ip: req.ip, ua: req.headers['user-agent'] ?? '', device: info.label },
      });
      reply.header('Cache-Control', 'no-store');
      return { success: true, data: { ...info, username: username ?? getAuthUser(req).username, token } };
    } catch (err) {
      if (!(err instanceof DeviceTokenError)) throw err;
      reply.code(err.code === 'limit' ? 409 : 500);
      return createErrorResponse(
        err.code === 'limit' ? ApiErrorCode.CONFLICT : ApiErrorCode.OPERATION_FAILED,
        err.message
      );
    }
  });
}
