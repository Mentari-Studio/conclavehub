/**
 * @fileoverview The steps of `WebServer.start()`.
 */
import { startPasteImageGc } from '../paste-image-gc.js';
import { rebootRestoreRegistry } from '../reboot-restore-registry.js';
import { getDataDir, CONCLAVEHUB_INSTANCE } from '../../config/instance.js';
import { startHeartbeatScheduler } from '../../cron/heartbeat.js';
import { sendEnterpriseAlert } from '../../agents/enterprise-channels.js';
import { startPaBriefScheduler } from '../../cron/pa-brief-scheduler.js';
import { subagentWatcher } from '../../subagent-watcher.js';
import { imageWatcher } from '../../image-watcher.js';
import { workflowRunWatcher } from '../../workflow-run-watcher.js';
import { getLifecycleLog } from '../../session-lifecycle-log.js';
import { pruneAgentSessionPreambles } from '../../hooks-config.js';
import { agentInboxPersistence } from '../agent-inbox-persistence.js';
import { getLocalModelService } from '../../local-model/install-job.js';
import { reconcileUpdateOnBoot } from '../self-update.js';
import { getErrorMessage } from '../../types.js';
import { startEventLoopMonitor } from '../../utils/index.js';
import { SseEvent } from '../sse-events.js';
import { mutateSettingsFile } from '../settings-writer.js';
import { migrateAgentSkillDefault } from '../agent-skill-default-migration.js';
import { sealStoredHostKeys } from '../../custom-model-hosts-writer.js';
import { isMultiUserMode } from '../../config/multiuser.js';
import { bootstrapInitialAdmin } from '../../user-store.js';
import { prepareFirstRun } from '../conclavehub-setup.js';
import { isExplicitlyEnabled } from '../network-auth-policy.js';
import {
  runConfigBackup,
  refreshAllCustomModelHosts,
  readCustomModelEndpointsEnabled,
  detectCustomModelSwapDisplacements,
  pruneIdleLlamaSwapLogTails,
} from '../routes/index.js';
import {
  SCHEDULED_CLEANUP_INTERVAL,
  SSE_HEARTBEAT_INTERVAL,
  INACTIVITY_TIMEOUT_MS,
  CRON_TICK_INTERVAL,
} from '../../config/server-timing.js';
import { pruneSnapshots } from '../../agents/snapshot.js';
import { startCuratorScheduler } from '../../agents/learning.js';
import type { WebServer } from '../server.js';
import { getOrCreateSelfSignedCert } from './self-signed-cert.js';

/** What this file reads and calls on the server. */
type Host = Pick<
  WebServer,
  | '_customModelDisplacedNotified'
  | '_dockerBridgeServer'
  | '_eventLoopMonitor'
  | '_pasteImageGcStop'
  | '_settingsCache'
  | 'app'
  | 'broadcast'
  | 'chatService'
  | 'cleanup'
  | 'cleanupDeadSSEClients'
  | 'cleanupScheduledRuns'
  | 'cronService'
  | 'discordBridge'
  | 'finalizeRestoredState'
  | 'getAgentInboxPersistEnabled'
  | 'https'
  | 'isImageWatcherEnabled'
  | 'isSubagentTrackingEnabled'
  | 'isTunnelEnabled'
  | 'isWorkflowAgentTrackingEnabled'
  | 'messagingGateway'
  | 'port'
  | 'recordPeriodicTokenUsage'
  | 'refreshCodexPlanUsage'
  | 'refreshCopilotPlanUsage'
  | 'restoreMuxSessions'
  | 'sessions'
  | 'store'
  | 'teamWatcher'
  | 'testMode'
>;

export const CODEX_USAGE_POLL_INTERVAL_MS = 5 * 60_000;

// Copilot's quota is read over the network from GitHub, and a monthly figure moves slowly.
export const COPILOT_USAGE_POLL_INTERVAL_MS = 10 * 60_000;

// Config backups: one cheap read-and-hash of a handful of small files; a snapshot is written only when
// their content changed since the latest one, so this is one entry per real change, not per tick.
export const CONFIG_BACKUP_INTERVAL_MS = 5 * 60_000;

export const CUSTOM_MODEL_REDISCOVER_INTERVAL_MS = 5 * 60_000;

// Much shorter than the model-LIST refresh above on purpose: this catches an actual
// eviction (a session's model no longer loaded, silently swapped out by another
// session's use), which the user wants to know about promptly, not once every 5
// minutes. Cheap either way — one /running GET per distinct endpoint with at least
// one live custom-model session, not per session.
export const CUSTOM_MODEL_SWAP_CHECK_INTERVAL_MS = 20_000;

/** Background schedulers, and the first admin account in multi-user mode. */
export async function startSchedulersAndFirstRun(server: Host): Promise<void> {
  if (!server.testMode) {
    startCuratorScheduler();
    startPaBriefScheduler();
    startHeartbeatScheduler(async (report) => {
      const summary = report.findings.map((f) => `• ${f.summary}`).join('\n');
      await server.messagingGateway.notifyAll({
        event: 'heartbeat:action',
        title: `Heartbeat: ${report.findings.length} item(s) need attention`,
        body: summary,
        urgency: 'warning',
      });
      await sendEnterpriseAlert({
        title: `Heartbeat: ${report.findings.length} item(s) need attention`,
        body: summary,
        urgency: 'warning',
      });
    });
    void pruneSnapshots().catch(() => {});
  }
  // Multi-user first boot: create the initial admin from CONCLAVEHUB_USERNAME/PASSWORD
  // if there are no users yet, else refuse to start (there would be no way in).
  if (isMultiUserMode() && !server.testMode) {
    const boot = await bootstrapInitialAdmin();
    // No admin yet: the ConclaveHub first-run page creates one, gated by a code printed here.
    if (boot.status === 'missing-env') await prepareFirstRun();
    if (boot.status === 'created') {
      console.log(
        `✓ Multi-user: bootstrapped initial admin "${boot.username}" from CONCLAVEHUB_USERNAME/CONCLAVEHUB_PASSWORD`
      );
    }
    console.log(
      '✓ Multi-user mode active (per-user accounts in users.json; CONCLAVEHUB_PASSWORD is ignored for login)'
    );
  }
}

/** Migrations and session restore; all of it must finish before the server accepts connections. */
export async function prepareBeforeListen(server: Host): Promise<void> {
  const lifecycleLog = getLifecycleLog();
  lifecycleLog.log({ event: 'server_started', sessionId: '*' });
  await lifecycleLog.trimIfNeeded();

  // If a self-update restarted us into this process, finalize its status file
  // (flip the persisted "restarting" marker → completed/failed based on the
  // version we actually booted). No-op on a normal boot. See web/self-update.ts.
  if (!server.testMode) {
    reconcileUpdateOnBoot();
  }

  // One-time, once per data dir: a stored `agentSkillEnabled: false` written by the switch's
  // old default (up to 1.49.0) becomes true, so the 1.50.0 default reaches installs that ever
  // saved App Settings (agent-skill-default-migration.ts). Before the restore below reads
  // settings (2 s cache) and before listen, so no session create can see the old value.
  if (!server.testMode && (await migrateAgentSkillDefault()) === 'switched-on') {
    server._settingsCache = null;
  }
  // Model endpoint API keys written before they were encrypted are sealed once (src/secret-box.ts).
  if (!server.testMode) {
    await sealStoredHostKeys()
      .then((n) => n && console.log(`[custom-model] encrypted ${n} stored API key(s)`))
      .catch((err) => console.warn(`[custom-model] could not encrypt stored API keys: ${getErrorMessage(err)}`));
  }

  // Restore mux sessions BEFORE accepting connections
  // This prevents race conditions where clients connect before state is ready
  // CRITICAL: Skip in test mode to prevent tests from picking up user sessions
  if (!server.testMode) {
    // Pending agent mail first (opt-in snapshot), so it is in place before any
    // route can answer. Pruned against the restored sessions in finalizeRestoredState.
    const restoredMail = agentInboxPersistence.load(await server.getAgentInboxPersistEnabled());
    if (restoredMail > 0) console.log(`[AgentInbox] restored ${restoredMail} pending message(s)`);
    const restored = await server.restoreMuxSessions();
    await server.finalizeRestoredState(restored);
    void server.chatService?.resumeWorkflows().catch((e) => console.warn('[chat] resume workflows:', e));
    void server.discordBridge
      .release()
      .then(async () => {
        // Only after a successful restore, like the agent inbox prune and the tab layout reconciliation, and
        // with the same keep set: a reboot-restore rebuild reuses the old id.
        if (!restored) return;
        await server.discordBridge.prune([
          ...server.sessions.keys(),
          ...Object.keys(server.store.getSessions()),
          ...rebootRestoreRegistry.list(() => true).map((entry) => entry.sessionId),
        ]);
      })
      .then(() => server.discordBridge.startStaleSweep())
      .catch(() => undefined);

    // Instance-scoped reaper: after restore, `docker rm -f` managed containers of
    // THIS instance whose case is gone from docker-cases.json (best-effort, never
    // touches another instance's containers). Runs after restore so containers
    // still referenced by a restored session are preserved.
    if (restored) {
      void import('../../docker-hosts.js')
        .then(({ reapOrphanedDockerContainers }) => reapOrphanedDockerContainers(getDataDir(), CONCLAVEHUB_INSTANCE))
        .then((reaped) => {
          if (reaped.length > 0)
            console.log(`[Docker] reaped ${reaped.length} orphaned container(s): ${reaped.join(', ')}`);
        })
        .catch(() => {
          /* best-effort — daemon may be absent */
        });
    }
  }

  // The model ConclaveHub runs on this Mac (src/local-model/): a job a restart interrupted comes
  // back paused and waits for a click, and an installed runtime that was not stopped is
  // started again (an own orphan on its port is adopted or replaced). Off the startup path:
  // boot() never throws, and nothing waits for a runtime to answer. Not in tests.
  if (!server.testMode) {
    void getLocalModelService().boot();
  }

  // Sweep agent preamble caches whose sessions are gone (see
  // pruneAgentSessionPreambles). Once per boot, after restore, so every session this
  // instance owns is in the keep set. Best-effort and off the startup critical path.
  if (!server.testMode) {
    void pruneAgentSessionPreambles(server.sessions.keys())
      .then((removed) => {
        if (removed > 0) console.log(`[agent-skill] pruned ${removed} stale preamble cache file(s)`);
      })
      .catch(() => {
        /* best-effort */
      });
  }

  // Bound disk use under heavy paste-image traffic: delete `paste-*` files
  // older than 7 days from each live session's upload dirs hourly.
  if (!server.testMode) {
    server._pasteImageGcStop = startPasteImageGc({ sessions: server.sessions });
    // Surface event-loop stalls (e.g. a slow synchronous tmux/ps call) so the
    // intermittent ":3000 briefly unreachable, process never restarts" class of
    // incident leaves a quantified log line instead of vanishing silently.
    server._eventLoopMonitor = startEventLoopMonitor();
  }
}

/** Every interval of a running server. */
export function startPeriodicWork(server: Host): void {
  // Config backups: a snapshot at start (the state the process found) and then on change.
  if (!server.testMode) {
    const backup = (reason: string) =>
      void runConfigBackup(reason).catch((err) =>
        console.warn('[config-backup] snapshot failed:', err instanceof Error ? err.message : err)
      );
    backup('startup');
    server.cleanup.setInterval(() => backup('auto'), CONFIG_BACKUP_INTERVAL_MS, {
      description: 'Config backup',
    });
  }

  // Main Codex subscription limits come from the signed-in local CLI. Keep
  // this read-only and host-scoped; multi-user SSE routing makes it admin-only.
  if (!server.testMode) {
    void server.refreshCodexPlanUsage();
    server.cleanup.setInterval(() => void server.refreshCodexPlanUsage(), CODEX_USAGE_POLL_INTERVAL_MS, {
      description: 'Codex plan-usage refresh',
    });
    void server.refreshCopilotPlanUsage();
    server.cleanup.setInterval(() => void server.refreshCopilotPlanUsage(), COPILOT_USAGE_POLL_INTERVAL_MS, {
      description: 'Copilot plan-usage refresh',
    });
  }

  // Custom Model Endpoint Profiles (docs/custom-model-endpoints-plan.md): keeps
  // each saved endpoint's discovered model list current with no manual
  // "Discover" click, so a model added on the server side (or one that drops
  // off) shows up in the Run-menu picker within one cycle. Best-effort per
  // endpoint (refreshAllCustomModelHosts skips one that's unreachable rather
  // than failing the sweep) and off in tests for the same reason the Codex
  // poll above is — no real network to hit, no server instance to keep alive.
  if (!server.testMode) {
    server.cleanup.setInterval(
      () => {
        // Reads the setting fresh on every tick, same reasoning as
        // readPlanUsageTelemetryEnabled() beside it: a live toggle takes effect
        // on the very next cycle, not just at server boot, and turning the
        // feature off actually stops the polling instead of only hiding the UI.
        void readCustomModelEndpointsEnabled()
          .then((enabled) => {
            if (!enabled) return;
            return refreshAllCustomModelHosts();
          })
          .catch((err) => {
            console.error('[custom-model] periodic re-discovery failed:', getErrorMessage(err));
          });
      },
      CUSTOM_MODEL_REDISCOVER_INTERVAL_MS,
      { description: 'custom model endpoint re-discovery' }
    );
  }

  // Custom Model Endpoint Profiles: the swap-conflict check on the apply/create routes
  // only ever runs at THAT session's own launch/apply moment — it cannot catch a LATER
  // eviction triggered by a different session's normal use, since llama-swap has no push
  // notification of its own and only swaps in response to a real inference request
  // (confirmed live: a session created while nothing else conflicted at that instant can
  // still get silently displaced afterward). This periodic sweep is what catches that
  // case after the fact and tells the displaced session's user, rather than leaving them
  // to discover it only when their next prompt behaves unexpectedly.
  if (!server.testMode) {
    server.cleanup.setInterval(
      () => {
        detectCustomModelSwapDisplacements(server.sessions.values(), server._customModelDisplacedNotified)
          .then((displacements) => {
            for (const displacement of displacements) {
              server.broadcast(SseEvent.CustomModelSwappedOut, displacement);
            }
          })
          .catch((err) => {
            console.error('[custom-model] swap-displacement check failed:', getErrorMessage(err));
          });
        // Same cadence, unrelated concern: close any /api/events tail (see
        // getLatestLlamaSwapLogLine) nothing has polled in a while, so a loading banner
        // that finished (or was abandoned) doesn't leave a connection open forever.
        pruneIdleLlamaSwapLogTails();
      },
      CUSTOM_MODEL_SWAP_CHECK_INTERVAL_MS,
      { description: 'custom model swap-displacement check' }
    );
  }

  // Start scheduled runs cleanup timer
  server.cleanup.setInterval(
    () => {
      server.cleanupScheduledRuns();
    },
    SCHEDULED_CLEANUP_INTERVAL,
    { description: 'scheduled runs cleanup' }
  );

  // Start the cron loop (fires due CronJobs).
  server.cleanup.setInterval(
    () => {
      server.cronService.tickDueJobs().catch((err) => {
        console.error('[cron] tick failed:', getErrorMessage(err));
      });
    },
    CRON_TICK_INTERVAL,
    { description: 'scheduled jobs due-checker' }
  );

  // Start SSE client health check timer (prevents memory leaks from dead connections)
  server.cleanup.setInterval(
    () => {
      server.cleanupDeadSSEClients();
    },
    SSE_HEARTBEAT_INTERVAL,
    { description: 'SSE heartbeat + dead client cleanup' }
  );

  // Start token recording timer (every 5 minutes for long-running sessions)
  server.cleanup.setInterval(
    () => {
      server.recordPeriodicTokenUsage();
    },
    INACTIVITY_TIMEOUT_MS,
    { description: 'periodic token recording' }
  );
}

/** File watchers, each behind its own setting. */
export async function startWatchers(server: Host): Promise<void> {
  // Start subagent watcher for Claude Code background agent visibility (if enabled)
  if (await server.isSubagentTrackingEnabled()) {
    subagentWatcher.start();
    console.log('Subagent watcher started - monitoring ~/.claude/projects for background agent activity');
  } else {
    console.log('Subagent watcher disabled by user settings');
  }

  // Start workflow run watcher for ultracode / Workflow run visualization (if enabled)
  if (await server.isWorkflowAgentTrackingEnabled()) {
    workflowRunWatcher.start();
    console.log('Workflow run watcher started - monitoring ~/.claude/projects for ultracode run activity');
  } else {
    console.log('Workflow run watcher disabled by user settings (showUltracodeAgents off)');
  }

  // Start image watcher for auto-popup of screenshots (if enabled)
  if (await server.isImageWatcherEnabled()) {
    imageWatcher.start();
    console.log('Image watcher started - monitoring session directories for new images');
  } else {
    console.log('Image watcher disabled by user settings');
  }

  // Tunnel only starts when user clicks the toggle in the UI — never on boot.
  // Reset persisted tunnelEnabled so the UI toggle reflects actual state.
  if (await server.isTunnelEnabled()) {
    try {
      await mutateSettingsFile((settings) => ({ ...settings, tunnelEnabled: false }));
      console.log('Cloudflare tunnel setting reset (tunnel only starts on explicit UI toggle)');
    } catch (err) {
      console.warn('Could not reset the Cloudflare tunnel setting:', getErrorMessage(err));
    }
  }

  // Start team watcher for agent team awareness (always on — lightweight polling)
  server.teamWatcher.start();
  console.log('Team watcher started - monitoring ~/.claude/teams/ for agent team activity');
}

/**
 * Opt-in (CONCLAVEHUB_DOCKER_BRIDGE_HOOKS=1): start a SECOND listener on the docker
 * bridge gateway IP that serves ONLY the hook endpoints and delegates them into
 * the main Fastify pipeline. This lets in-container hooks reach a loopback-bound
 * server (they call back via host.docker.internal = the bridge gateway) without
 * exposing the full API or the LAN. Bind IP is auto-detected (default bridge
 * gateway) or set via CONCLAVEHUB_DOCKER_BRIDGE_HOST.
 */
export async function startDockerBridgeHooksListener(server: Host): Promise<void> {
  if (!isExplicitlyEnabled(process.env.CONCLAVEHUB_DOCKER_BRIDGE_HOOKS)) return;
  const { detectDockerBridgeGateway } = await import('../../docker-hosts.js');
  const bridgeHost = (process.env.CONCLAVEHUB_DOCKER_BRIDGE_HOST || '').trim() || (await detectDockerBridgeGateway());
  if (!bridgeHost) {
    console.log('[Docker] CONCLAVEHUB_DOCKER_BRIDGE_HOOKS set but no docker bridge gateway found — skipping');
    return;
  }
  // Only the hook endpoints are served on the bridge — never the full API.
  const HOOK_PATHS = new Set([
    '/api/hook-event',
    '/api/status-telemetry',
    '/api/v1/hook-event',
    '/api/v1/status-telemetry',
  ]);
  const handler = (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse): void => {
    const path = (req.url || '').split('?')[0];
    if (!HOOK_PATHS.has(path)) {
      res.statusCode = 403;
      res.end('forbidden: the docker bridge listener serves hook endpoints only');
      return;
    }
    // Delegate into Fastify (host-guard, Origin/CSRF, and hook-secret gate all apply).
    (server.app as unknown as { routing: (r: unknown, s: unknown) => void }).routing(req, res);
  };
  let listener: import('node:http').Server | import('node:https').Server;
  if (server.https) {
    const https = await import('node:https');
    const { key, cert } = getOrCreateSelfSignedCert();
    listener = https.createServer({ key, cert }, handler);
  } else {
    const http = await import('node:http');
    listener = http.createServer(handler);
  }
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(server.port, bridgeHost, () => resolve());
  });
  server._dockerBridgeServer = listener;
  console.log(
    `[Docker] in-container hooks reachable at ${server.https ? 'https' : 'http'}://${bridgeHost}:${server.port} (hook endpoints only)`
  );
}
