/**
 * @fileoverview Take over a tmux session that a person started outside ConclaveHub.
 */
import { CONCLAVEHUB_CONFIG_DIR, type SessionRouteContext } from './shared.js';
import { tmpdir } from 'node:os';
import { isMultiUserMode } from '../../../config/multiuser.js';
import {
  ownerFor,
  parseBody,
  requireAdmin,
  resolveParentSessionId,
  sessionCapacityMessage,
} from '../../route-helpers.js';
import { AdoptForeignSessionSchema } from '../../schemas.js';
import {
  discoverForeignSessions,
  invalidateForeignCache,
  readAllDockerCases,
  readAllRemoteHosts,
} from '../../../foreign-tmux-discovery.js';
import { ApiErrorCode, createErrorResponse } from '../../../types.js';
import { adoptTargetIdentity, foreignTargetKey, foreignViewSessionName } from '../../../foreign-tmux.js';
import { FastifyInstance, type FastifyRequest } from 'fastify';
import { type ForeignTmuxSession } from '../../../types/foreign-tmux.js';
import { type SessionAdopt } from '../../../types/session.js';
import { readDockerHosts } from '../../../docker-hosts.js';
import { readRemoteHosts } from '../../../remote-hosts.js';
import { Session } from '../../../session.js';
import { getLifecycleLog } from '../../../session-lifecycle-log.js';
import { SseEvent } from '../../sse-events.js';

export function registerSessionAdoptRoutes(app: FastifyInstance, ctx: SessionRouteContext): void {
  // ========== Adopt a foreign tmux session ==========

  /**
   * The wrapper pane for an adopted session runs `tmux attach`, never the agent,
   * so it needs no workspace, and must not borrow the foreign one. Same value
   * `resolveMuxAttachCwd()` gives remote and docker panes.
   */
  const ADOPTED_WRAPPER_WORKING_DIR = tmpdir();

  /**
   * Targets with a wrapper being created right now. The live-session check alone
   * leaves a gap: between it and `addSession` the route awaits the host registries,
   * the history config and the owner's layout lock, so two devices opening one row
   * could each pass it.
   */
  const adoptsInFlight = new Set<string>();

  /**
   * Wrap a tmux session a HUMAN started (local, in a container, or over ssh) in a
   * ConclaveHub session, so it appears as a tab and can be driven from the browser.
   *
   * Four things make this safe, and each is load-bearing:
   *
   * 1. **The body carries only an opaque id.** The socket path, session name and
   *    host are re-resolved by re-running discovery here. A browser therefore
   *    never supplies a fragment of the command we are about to run, which is the
   *    same rule that keeps docker-adopt and remote-attach injection-free.
   * 2. **The candidate must still exist.** Discovery is re-run rather than cached,
   *    so a session that died between the listing and the click fails with a 404
   *    instead of producing a wrapper attached to nothing.
   * 3. **One wrapper per target.** Two wrappers on one foreign session would each
   *    create their own grouped view and each think they own the tab; the guard
   *    is here rather than in the button's in-flight lock, which only stops a
   *    double-click on one device.
   * 4. **Admin-only under multi-user.** Discovery already is (it exposes other
   *    users' processes), and adopting someone's `shell` is arbitrary execution
   *    as the server account, which is exactly what the `can-bypass-permissions`
   *    grant gates elsewhere. The admin gate subsumes it, so there is deliberately
   *    no second grant check here.
   */
  app.post('/api/sessions/adopt', async (req, reply) => {
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;

    const owner = ownerFor(req);
    const body = parseBody(AdoptForeignSessionSchema, req.body, 'Invalid request body');

    // Re-resolve rather than trust: point 1 and 2 above.
    const found = await discoverForeignSessions({
      local: true,
      force: true,
      dockerCases: body.docker ? await readAllDockerCases() : undefined,
      remoteHosts: body.remote ? await readAllRemoteHosts() : undefined,
    });
    const target = found.sessions.find((f) => f.id === body.id);
    if (!target) {
      // ⚠️ "Not in the re-resolve" has two very different causes and they must not
      // be reported as one. The session really being gone is the ordinary case;
      // the OTHER case is a location we could not reach this time, which on a
      // flaky link makes a perfectly live remote session read as deleted. Measured
      // against a real VM whose ssh path dropped ~10% of connections: clicking
      // Open failed with "no longer there" while the session was sitting right
      // there. Discovery already knows which it was: it wrote a note, so say so.
      const reach = found.notes.filter((n) => !/skipped/.test(n));
      return createErrorResponse(
        ApiErrorCode.NOT_FOUND,
        reach.length
          ? `Could not reach it just now (${reach.join('; ')}). It may still be running, try again.`
          : 'That tmux session is no longer there. Refresh the list and try again.'
      );
    }

    // Point 3: one wrapper per target. Live sessions and not mux records, which
    // only exist once the first attach starts the pane, so reading those let a
    // second adopt through before the first tab had started.
    const targetKey = foreignTargetKey(target);
    for (const session of ctx.sessions.values()) {
      if (session.adopt && foreignTargetKey(adoptTargetIdentity(session.adopt)) === targetKey) {
        return { session: ctx.getSessionStateWithRespawn(session), alreadyAdopted: true };
      }
    }
    if (adoptsInFlight.has(targetKey)) {
      return createErrorResponse(ApiErrorCode.SESSION_BUSY, 'That tmux session is already being opened');
    }

    // After the reuse above, which creates nothing and so must not be refused at capacity.
    const capMsg = sessionCapacityMessage(ctx.sessions, owner);
    if (capMsg) return createErrorResponse(ApiErrorCode.SESSION_BUSY, capMsg);

    adoptsInFlight.add(targetKey);
    try {
      return await createAdoptedSession(req, target, owner, body);
    } finally {
      adoptsInFlight.delete(targetKey);
    }
  });

  /** Everything past the guards in `POST /api/sessions/adopt`, held under its in-flight mark. */
  async function createAdoptedSession(
    req: FastifyRequest,
    target: ForeignTmuxSession,
    owner: string | undefined,
    body: { name?: string; parentSessionId?: string }
  ) {
    // Connection facts are copied onto the session rather than referenced by id:
    // a wrapper restored after a server restart must be able to rebuild its
    // command even if the host registry was edited in the meantime.
    const adopt: SessionAdopt = {
      location: target.location,
      socketPath: target.socketPath,
      targetSession: target.sessionName,
      viewSession: '',
      paneCurrentPath: target.workingDir,
    };

    if (target.location === 'docker') {
      const hosts = await readDockerHosts(CONCLAVEHUB_CONFIG_DIR);
      const host = hosts.find((h) => h.id === target.hostId);
      if (!target.containerName) {
        return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Container name missing for a docker candidate');
      }
      adopt.docker = {
        hostId: target.hostId ?? '',
        label: target.hostLabel ?? target.containerName,
        engine: host?.engine ?? 'docker',
        containerName: target.containerName,
        daemonHost: host?.daemonHost,
        context: host?.context,
      };
    } else if (target.location === 'remote') {
      const host = (await readRemoteHosts(CONCLAVEHUB_CONFIG_DIR)).find((h) => h.id === target.hostId);
      if (!host) return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Remote host not found');
      adopt.remote = {
        hostId: host.id,
        label: host.label,
        host: host.host,
        username: host.username,
        port: host.port,
        identityFile: host.identityFile,
        socksProxy: host.socksProxy,
        jumpHost: host.jumpHost,
        extraSshOptions: host.extraSshOptions,
      };
    }

    const adoptHistoryConfig = await ctx.getTerminalHistoryConfig();

    // ⚠️ The wrapper's `workingDir` is a NEUTRAL LOCAL path, never the foreign
    // pane's cwd. That cwd is an observation about another machine: it can carry
    // characters outside SAFE_PATH_PATTERN (`~/c++`, `Program Files (x86)`), which
    // makes `createSession` throw so the tab never starts at all, and when it is a
    // container or ssh path every local consumer of `workingDir` (the Files panel,
    // the boot hook sweep, the fs watchers) reads it as a path on THIS host. The
    // foreign cwd stays on `adopt.paneCurrentPath`, which is for display only.
    // `/tmp` is the same neutral cwd `resolveMuxAttachCwd` already gives the pane.
    const session = new Session({
      workingDir: ADOPTED_WRAPPER_WORKING_DIR,
      mode: target.mode,
      name: body.name || target.sessionName,
      mux: ctx.mux,
      useMux: true,
      tmuxHistoryLimit: adoptHistoryConfig.tmuxHistoryLimit,
      adopt,
      owner,
      parentSessionId: resolveParentSessionId(ctx, req, body.parentSessionId, owner),
    });
    // The view session name is derived from the ConclaveHub session id, so it can only
    // be filled once the Session exists.
    adopt.viewSession = foreignViewSessionName(session.id);

    await ctx.addSession(session);
    ctx.store.incrementSessionsCreated();
    ctx.persistSessionState(session);
    await ctx.setupSessionListeners(session);
    getLifecycleLog().log({ event: 'created', sessionId: session.id, name: session.name });
    invalidateForeignCache();

    const lightState = ctx.getSessionStateWithRespawn(session);
    ctx.broadcast(SseEvent.SessionCreated, lightState);
    return { session: lightState, adopted: true };
  }
}
