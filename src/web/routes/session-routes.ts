/**
 * @fileoverview Session management routes.
 * Covers session CRUD, input/output, terminal buffer, quick-start, quick-run,
 * auto-clear, auto-compact, image watcher, flicker filter, and logout.
 */
import { type SessionMode } from '../../types.js';
import { getCli } from '../../config/cli-registry/registry.js';
import { applyApprovalHookFile } from '../../hooks-config.js';
import { createDefaultRemoteWakeDeps, RemoteWakeRegistry } from '../../remote-wake.js';
import { readRemoteHosts, rehydrateRemoteHostFields } from '../../remote-hosts.js';
import { FastifyInstance } from 'fastify';
import {
  type AuthPort,
  type ConfigPort,
  type EventPort,
  type InfraPort,
  type KeepWarmPort,
  type SessionPort,
  type TabLayoutPort,
} from '../ports/index.js';
import { CONCLAVEHUB_CONFIG_DIR } from './sessions/shared.js';
import { registerSessionLifecycleRoutes } from './sessions/lifecycle-routes.js';
import { registerSessionAdoptRoutes } from './sessions/adopt-routes.js';
import { registerSessionCustomModelRoutes } from './sessions/custom-model-routes.js';
import { registerSessionRunRoutes } from './sessions/run-routes.js';
import { registerSessionInputRoutes } from './sessions/input-routes.js';
import { registerLastResponseRoutes } from './sessions/last-response-routes.js';
import { registerSessionTerminalRoutes } from './sessions/terminal-routes.js';
import { registerQuickStartRoutes } from './sessions/quick-start-routes.js';
import { registerSessionHistoryRoutes } from './sessions/history-routes.js';
import { registerPasteRoutes } from './sessions/paste-routes.js';

export {
  guardSessionConfigDirHome,
  _resetPasteRateBuckets,
  _clampExternalCliBypassForOwner,
  _clampEnvOverridesForOwner,
  _resetPaneLivenessState,
  _paneDeathWatcherCount,
  resolveOmpConfigForCreate,
} from './sessions/shared.js';
export { stripReplayBuffer, stripInkRedrawBloat } from './sessions/terminal-routes.js';
export { ALLOWED_DOCUMENT_EXTS, imageMagicMatchesExt } from './sessions/paste-routes.js';

export function registerSessionRoutes(
  app: FastifyInstance,
  ctx: SessionPort & EventPort & ConfigPort & InfraPort & AuthPort & TabLayoutPort & KeepWarmPort,
  /** Test seam: inject a registry with fake IO instead of the real TCP/WoL probes. */
  options: { remoteWake?: RemoteWakeRegistry } = {}
): RemoteWakeRegistry {
  /**
   * Install the approval hook MODULE a CLI declares (`capabilities.approvalHookFile`,
   * omp) into a LOCAL workspace, so its approval dialogs raise an alert. Shared by
   * POST /api/sessions and POST /api/quick-start so the two cannot drift; callers own
   * the remote/Docker/named-workspace conditions and call it only after the launch
   * pre-flight. Gated on `workspaceHooksEnabled` like Claude's block. Best-effort: a
   * failure here must not fail the create.
   */
  const installApprovalHook = async (mode: SessionMode, workspace: string): Promise<void> => {
    const fileName = getCli(mode)?.capabilities.approvalHookFile;
    if (!fileName || !(await ctx.getWorkspaceHooksEnabled())) return;
    await applyApprovalHookFile(workspace, fileName).catch(() => {});
  };

  // Wake-on-LAN for sleeping remote hosts (see remote-wake.ts). One registry per
  // route registration (= one web server) — the same shape as the process-wide
  // `sessionWaits` singleton, but without the global.
  //
  // ⚠️ The ONLY caller that may wake a host is the input route below. The
  // auto-reconnect watcher and boot recovery deliberately have no access to this
  // registry: waking there would re-wake the host seconds after every suspend, so
  // it could never stay asleep.
  const remoteWake =
    options.remoteWake ??
    new RemoteWakeRegistry(
      createDefaultRemoteWakeDeps({
        noteReconnected: (sessionId, success) => {
          // Duck-typed exactly like server.ts: TmuxManager owns the COD-108 backoff
          // state, and the port interface does not expose it.
          const mux = ctx.mux as unknown as { noteRemoteReconnect?: (id: string, ok: boolean) => void };
          mux.noteRemoteReconnect?.(sessionId, success);
        },
        broadcast: (event, payload) => ctx.broadcast(event, payload),
        log: (message) => console.log(message),
        // The session's `remote` block is a launch-time snapshot, so a wake target
        // configured later (banner's config dialog, or a hand-edited remote-hosts.json)
        // is resolved here — throttled by the registry, and the host config is
        // authoritative in BOTH directions (removing the field turns the feature off
        // for a live session too).
        resolveRemote: async (session) => {
          const remote = session.remote;
          if (!remote) return undefined;
          const hosts = await readRemoteHosts(CONCLAVEHUB_CONFIG_DIR);
          return rehydrateRemoteHostFields(remote, new Map(hosts.map((host) => [host.id, host])));
        },
      })
    );

  registerSessionLifecycleRoutes(app, ctx, { remoteWake, installApprovalHook });
  registerSessionAdoptRoutes(app, ctx);
  registerSessionCustomModelRoutes(app, ctx);
  registerSessionRunRoutes(app, ctx, { remoteWake });
  registerSessionInputRoutes(app, ctx, { remoteWake });
  registerLastResponseRoutes(app, ctx);
  registerSessionTerminalRoutes(app, ctx);
  registerQuickStartRoutes(app, ctx, { remoteWake, installApprovalHook });
  registerSessionHistoryRoutes(app, ctx);
  registerPasteRoutes(app, ctx);

  // Returned so the server can own the registry's LIFETIME (drop state when a session is
  // cleaned up on any of its paths, resolve in-flight wakes on shutdown). The wake-CAPABLE
  // code stays here: `test/remote-wake.test.ts` pins that `server.ts` calls nothing but
  // `drop`/`stop` on this handle, so no timer path can reach a wake through it.
  return remoteWake;
}
