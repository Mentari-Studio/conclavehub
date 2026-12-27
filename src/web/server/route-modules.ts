/**
 * @fileoverview Registers the route modules in `routes/`, in their fixed order.
 */
import { APP_VERSION } from '../app-paths.js';
import { internalAuthHeaders } from '../delegation-deps.js';
import { getDataDir } from '../../config/instance.js';
import { registerWorkspacePreviewRoutes } from '../routes/workspace-preview-routes.js';
import { getErrorMessage } from '../../types.js';
import { SseEvent } from '../sse-events.js';
import {
  registerPushRoutes,
  registerTeamRoutes,
  registerMuxRoutes,
  registerFileRoutes,
  registerHtmlViewRoutes,
  registerScheduledRoutes,
  registerHookEventRoutes,
  registerApprovalRoutes,
  registerInboxRoutes,
  registerRebootRestoreRoutes,
  registerReadMyMindRoutes,
  registerGitStatusRoutes,
  registerEditHistoryRoutes,
  registerStatusTelemetryRoutes,
  registerSystemRoutes,
  registerCaseRoutes,
  registerWorktreeRoutes,
  registerSessionRoutes,
  registerAgentSessionRoutes,
  registerRespawnRoutes,
  registerRalphRoutes,
  registerPlanRoutes,
  registerClipboardRoutes,
  registerSearchRoutes,
  registerOrchestratorRoutes,
  registerMeRoutes,
  registerSsoRoutes,
  registerDeviceTokenRoutes,
  registerDevicePairRoutes,
  registerAgentRoutes,
  registerAgentKnowledgeRoutes,
  registerAgentSkillRoutes,
  registerAdminRoutes,
  registerWebviewRoutes,
  registerTabLayoutRoutes,
  registerMcpSyncRoutes,
  registerConfigBackupRoutes,
  registerWebhookRoutes,
  registerDiscordRoutes,
  registerDoctorRoutes,
  registerSecurityRoutes,
  registerCustomModelRoutes,
  registerCliRegistryRoutes,
  registerLocalModelRoutes,
  registerAndroidOtaRoutes,
  registerMcpHttpRoutes,
  registerBrowserRoutes,
  registerWorkspaceEditorRoutes,
  registerMessagingRoutes,
} from '../routes/index.js';
import { GIT_FETCH_TICK_INTERVAL_MS } from '../../config/server-timing.js';
import { onSkillLearned } from '../../agents/skill-store.js';
import type { WebServer } from '../server.js';
import type { RouteContext } from '../server.js';

/** What this file reads and calls on the server. */
type Host = Pick<
  WebServer,
  | 'app'
  | 'basePath'
  | 'broadcast'
  | 'cleanup'
  | 'discordBridge'
  | 'editHistorySync'
  | 'gitFetchScheduler'
  | 'host'
  | 'https'
  | 'lastResponseFor'
  | 'matrixBridge'
  | 'messagingGateway'
  | 'port'
  | 'remoteWake'
  | 'sendPushNotifications'
  | 'slackBridge'
  | 'telegramBridge'
  | 'testMode'
  | 'webhookNotifier'
  | 'whatsappBridge'
  | 'windowTitle'
>;

/** The route modules for sessions, cases, files and agents. */
export function registerSessionAndCaseRoutes(server: Host, ctx: RouteContext): void {
  registerPushRoutes(server.app, ctx);
  registerTeamRoutes(server.app, ctx);
  registerMuxRoutes(server.app, ctx);
  registerFileRoutes(server.app, ctx);
  registerHtmlViewRoutes(server.app, ctx);
  registerScheduledRoutes(server.app, ctx);
  registerHookEventRoutes(server.app, ctx);
  registerApprovalRoutes(server.app, ctx);
  registerInboxRoutes(server.app, ctx);
  registerRebootRestoreRoutes(server.app, ctx);
  registerReadMyMindRoutes(server.app, ctx);
  registerGitStatusRoutes(server.app, ctx);
  registerEditHistoryRoutes(server.app, ctx, server.editHistorySync);
  // Git fetch on an interval: this is only the wake-up, the scheduler itself decides what is due. Off in
  // tests for the same reason as the polls below: a test drives `tick()` directly instead of waiting on
  // a timer the harness would have to keep alive. The setting is read FRESH inside `tick()`, so turning
  // it on takes effect on the next tick and turning it off actually stops the fetching.
  if (!server.testMode) {
    server.cleanup.setInterval(
      () => {
        server.gitFetchScheduler.tick().catch((err) => {
          console.error('[git fetch] interval tick failed:', getErrorMessage(err));
        });
      },
      GIT_FETCH_TICK_INTERVAL_MS,
      { description: 'git fetch interval checker' }
    );
  }
  registerStatusTelemetryRoutes(server.app, ctx);
  registerSystemRoutes(server.app, ctx);
  registerCaseRoutes(server.app, ctx);
  registerWorktreeRoutes(server.app, ctx);
  // The registry's lifetime is the server's: it drops per-session wake state on every
  // cleanup path and resolves in-flight wakes on shutdown.
  server.remoteWake = registerSessionRoutes(server.app, ctx);
  // The routes' ctx is a separate object: take the last-response reader they registered on it (Discord alerts).
  server.lastResponseFor = (ctx as { lastResponseFor?: WebServer['lastResponseFor'] }).lastResponseFor;
  registerAgentSessionRoutes(server.app, ctx);
  registerRespawnRoutes(server.app, ctx);
  registerRalphRoutes(server.app, ctx);
  registerPlanRoutes(server.app, ctx);
  registerClipboardRoutes(server.app, ctx);
  registerSearchRoutes(server.app, ctx);
  registerMeRoutes(server.app, ctx);
  registerSsoRoutes(server.app, ctx);
  registerDeviceTokenRoutes(server.app);
  registerDevicePairRoutes(server.app, ctx, server);
  registerAndroidOtaRoutes(server.app, ctx);
  registerAgentRoutes(server.app, ctx);
  registerAgentKnowledgeRoutes(server.app);
}

/** Skills, admin, web tabs, messaging bridges, MCP and model settings. */
export function registerIntegrationRoutes(server: Host, ctx: RouteContext): void {
  registerAgentSkillRoutes(server.app);
  // "What agents learned": every non-human skill save reaches the page and the notification channels.
  onSkillLearned((e) => {
    server.broadcast(SseEvent.AgentSkillLearned, e);
    void server.sendPushNotifications(SseEvent.AgentSkillLearned, {
      message: `${e.agentId ?? 'shared'} ${e.status === 'active' ? 'learned' : 'drafted'} skill "${e.name}" (v${e.version})${e.blocked ? `, blocked: ${e.blocked}` : ''}`,
    });
  });
  registerAdminRoutes(server.app, ctx);
  registerOrchestratorRoutes(server.app, ctx);
  registerWebviewRoutes(server.app, ctx, server.basePath);
  registerBrowserRoutes(server.app);
  registerWorkspaceEditorRoutes(server.app);
  registerWorkspacePreviewRoutes(server.app);
  registerTabLayoutRoutes(server.app, ctx);
  registerMcpSyncRoutes(server.app);
  registerConfigBackupRoutes(server.app, { reloadDiscord: () => server.discordBridge.reload() });
  registerWebhookRoutes(server.app, {
    notifier: server.webhookNotifier,
    configDir: getDataDir(),
    hostTitle: () => server.windowTitle,
  });
  registerDiscordRoutes(server.app, {
    bridge: server.discordBridge,
    configDir: getDataDir(),
    ctx,
    hostTitle: () => server.windowTitle,
  });
  server.messagingGateway.register({
    id: 'discord',
    label: 'Discord',
    status: () => {
      const st = server.discordBridge.gatewayState;
      return {
        id: 'discord',
        label: 'Discord',
        enabled: st !== 'off',
        configured: st !== 'off',
        connected: st === 'connected',
        detail: server.discordBridge.gatewayError || st,
      };
    },
    notify: async () => {
      /* Discord receives rich session-tail notifications directly below */
    },
    stop: () => server.discordBridge.stop(),
  });
  server.messagingGateway.register({
    id: 'telegram',
    label: 'Telegram',
    status: () => {
      const s = server.telegramBridge.status();
      return {
        id: 'telegram',
        label: 'Telegram',
        enabled: s.enabled,
        configured: s.configured,
        connected: s.polling,
        detail: s.lastError || (s.polling ? `polling (${s.allowedChatCount} chats)` : 'idle'),
      };
    },
    notify: async (msg) => {
      await server.telegramBridge.notify(msg);
    },
    stop: () => server.telegramBridge.stop(),
  });
  server.messagingGateway.register(server.slackBridge);
  server.messagingGateway.register(server.whatsappBridge);
  server.messagingGateway.register(server.matrixBridge);
  if (!server.testMode) server.matrixBridge.start();
  registerMessagingRoutes(server.app, {
    gateway: server.messagingGateway,
    telegram: server.telegramBridge,
    slack: server.slackBridge,
    whatsapp: server.whatsappBridge,
    matrix: server.matrixBridge,
    onEnterpriseInbound: async (msg) => {
      if (!msg.workspaceId) return;
      const label = msg.provider === 'google-chat' ? 'Google Chat' : 'Teams';
      await server.app
        .inject({
          method: 'POST',
          url: `/api/workspaces/${encodeURIComponent(msg.workspaceId)}/channels/${encodeURIComponent(msg.channel || 'general')}/messages`,
          headers: { 'content-type': 'application/json', ...internalAuthHeaders() },
          payload: { text: `[${label} · ${msg.sender}] ${msg.text}` },
        })
        .catch(() => {});
    },
  });
  registerMcpHttpRoutes(server.app, {
    getLoopbackUrl: () => `${server.https ? 'https' : 'http'}://127.0.0.1:${server.port}`,
    version: APP_VERSION,
  });
  if (!server.testMode) {
    // The gateway waits for restoreMuxSessions(): a reply during restore would be told the tab is gone.
    server.discordBridge.hold();
    void server.discordBridge.ensureLoaded().catch(() => undefined);
    void server.telegramBridge.ensureLoaded().catch(() => undefined);
    void server.slackBridge.ensureLoaded().catch(() => undefined);
  }
  registerDoctorRoutes(server.app);
  registerSecurityRoutes(server.app);
  registerCustomModelRoutes(server.app);
  registerCliRegistryRoutes(server.app);
  registerLocalModelRoutes(server.app, ctx);
}
