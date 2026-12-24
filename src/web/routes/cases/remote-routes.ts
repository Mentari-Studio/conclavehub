/**
 * @fileoverview SSH hosts, and cases that live on one.
 */
import { adminOnly, type CaseRouteContext, CONCLAVEHUB_CONFIG_DIR, readLinkedCases } from './shared.js';
import { isMultiUserMode } from '../../../config/multiuser.js';
import { getAuthUser, isAdmin, ownerFor, parseBody, resolveCasesDir } from '../../route-helpers.js';
import {
  checkRemoteTmuxAvailable,
  listRemoteConclaveHubSessions,
  readRemoteCases,
  readRemoteHosts,
  writeRemoteCases,
  writeRemoteHosts,
} from '../../../remote-hosts.js';
import { ApiErrorCode, type ApiResponse, createErrorResponse, type RemoteSessionInfo } from '../../../types.js';
import { RemoteCaseLinkSchema, RemoteHostSchema } from '../../schemas.js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { SseEvent } from '../../sse-events.js';
import { FastifyInstance } from 'fastify';

export function registerRemoteCaseRoutes(app: FastifyInstance, ctx: CaseRouteContext): void {
  // Hosts are machine-level infra config (ssh users/identity paths): non-admins get an
  // empty list in multi-user mode, matching the admin-only write side. No-op otherwise.
  app.get('/api/remote-hosts', async (req) =>
    isMultiUserMode() && !isAdmin(req) ? [] : readRemoteHosts(CONCLAVEHUB_CONFIG_DIR)
  );

  // COD-105 — discover `conclavehub-*` tmux sessions already running on a remote
  // host (created by the remote's own ConclaveHub, another instance, or this one)
  // so the operator can attach to one this ConclaveHub didn't launch. Explicit
  // trigger only (Decision A): the frontend calls this on a "Discover" click,
  // never automatically on host select. listRemoteConclaveHubSessions never throws
  // (returns [] on unreachable/no-tmux/no-sessions) and is ssh-guarded under test.
  // Hosts are admin-only infra in multi-user mode, so discovery is too.
  app.get(
    '/api/remote-hosts/:hostId/sessions',
    async (req, reply): Promise<ApiResponse<{ sessions: RemoteSessionInfo[] }>> => {
      const denied = adminOnly(req, reply);
      if (denied) return denied;
      const { hostId } = req.params as { hostId: string };
      const host = (await readRemoteHosts(CONCLAVEHUB_CONFIG_DIR)).find((item) => item.id === hostId);
      if (!host) return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Remote host not found');
      const sessions = await listRemoteConclaveHubSessions(host);
      return { success: true, data: { sessions } };
    }
  );

  app.post('/api/remote-hosts', async (req, reply): Promise<ApiResponse<{ host: unknown }>> => {
    const denied = adminOnly(req, reply);
    if (denied) return denied;
    const host = parseBody(RemoteHostSchema, req.body);
    const hosts = await readRemoteHosts(CONCLAVEHUB_CONFIG_DIR);
    if (hosts.some((item) => item.id === host.id)) {
      return createErrorResponse(ApiErrorCode.ALREADY_EXISTS, 'Remote host already exists');
    }
    await writeRemoteHosts(CONCLAVEHUB_CONFIG_DIR, [...hosts, host]);
    return { success: true, data: { host } };
  });

  app.put('/api/remote-hosts/:id', async (req, reply): Promise<ApiResponse<{ host: unknown }>> => {
    const denied = adminOnly(req, reply);
    if (denied) return denied;
    const { id } = req.params as { id: string };
    const host = parseBody(RemoteHostSchema, { ...(req.body as object), id });
    const hosts = await readRemoteHosts(CONCLAVEHUB_CONFIG_DIR);
    const index = hosts.findIndex((item) => item.id === id);
    if (index === -1) return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Remote host not found');
    const next = [...hosts];
    next[index] = host;
    await writeRemoteHosts(CONCLAVEHUB_CONFIG_DIR, next);
    return { success: true, data: { host } };
  });

  app.delete('/api/remote-hosts/:id', async (req, reply): Promise<ApiResponse<{ id: string }>> => {
    const denied = adminOnly(req, reply);
    if (denied) return denied;
    const { id } = req.params as { id: string };
    const cases = await readRemoteCases(CONCLAVEHUB_CONFIG_DIR);
    if (cases.some((item) => item.hostId === id)) {
      return createErrorResponse(ApiErrorCode.OPERATION_FAILED, 'Remote host is still used by remote cases');
    }
    const hosts = await readRemoteHosts(CONCLAVEHUB_CONFIG_DIR);
    await writeRemoteHosts(
      CONCLAVEHUB_CONFIG_DIR,
      hosts.filter((item) => item.id !== id)
    );
    return { success: true, data: { id } };
  });

  app.post('/api/cases/remote-link', async (req): Promise<ApiResponse<{ case: unknown }>> => {
    const remoteCase = { ...parseBody(RemoteCaseLinkSchema, req.body), type: 'remote' as const, owner: ownerFor(req) };
    const hosts = await readRemoteHosts(CONCLAVEHUB_CONFIG_DIR);
    const host = hosts.find((item) => item.id === remoteCase.hostId);
    if (!host) return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Remote host not found');

    const linkedCases = await readLinkedCases();
    const remoteCases = await readRemoteCases(CONCLAVEHUB_CONFIG_DIR);
    if (
      remoteCases.some((item) => item.name === remoteCase.name) ||
      linkedCases[remoteCase.name] ||
      existsSync(join(resolveCasesDir(getAuthUser(req)), remoteCase.name))
    ) {
      return createErrorResponse(ApiErrorCode.ALREADY_EXISTS, 'Case already exists');
    }

    // Courtesy validation: tmux is a hard prerequisite for durable remote sessions.
    // Verify it up-front so linking surfaces a clear error now instead of a dead pane
    // at first launch (also confirms the SSH connection actually works).
    const tmuxCheck = await checkRemoteTmuxAvailable(host);
    if (!tmuxCheck.ok) {
      return createErrorResponse(ApiErrorCode.OPERATION_FAILED, tmuxCheck.error || 'remote host is missing tmux');
    }

    await writeRemoteCases(CONCLAVEHUB_CONFIG_DIR, [...remoteCases, remoteCase]);
    ctx.broadcast(SseEvent.CaseLinked, { name: remoteCase.name, path: remoteCase.remotePath, type: 'remote' });
    return { success: true, data: { case: remoteCase } };
  });
}
