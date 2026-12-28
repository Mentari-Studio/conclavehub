/**
 * @fileoverview ConclaveHub web server — central host coordinating all subsystems.
 *
 * Fastify-based web server providing:
 * - ~111 REST API routes (delegated to `src/web/routes/` domain modules)
 * - SSE streaming at `/api/events` with backpressure handling
 * - Static file serving for the web UI (1-year cache in production)
 * - 60fps terminal streaming via batched PTY output (16-50ms adaptive)
 *
 * Coordinates: SessionManager, RespawnController, SubagentWatcher, TeamWatcher,
 * TranscriptWatcher, ImageWatcher, TunnelManager, PushSubscriptionStore,
 * PlanOrchestrator, RunSummaryTracker, FileStreamManager.
 *
 * Key exports:
 * - `WebServer` class — implements all port interfaces, extends EventEmitter
 * - `startWebServer(options)` — factory function to create and start the server
 *
 * Implements port interfaces: `SessionPort`, `EventPort`, `ConfigPort`,
 * `RespawnPort`, `MuxPort`, `FilePort`, `ScheduledPort`, `PushPort`, `TeamPort`
 * (see `src/web/ports/` for definitions)
 *
 * @dependencies All major subsystems (session, respawn-controller, subagent-watcher,
 *   team-watcher, tunnel-manager, state-store, etc.)
 * @consumedby src/index.ts (entry point), src/cli.ts
 * @emits SSE events via broadcast() — see sse-events.ts for full registry
 *
 * @module web/server
 */

import type { ConclaveHubRuntime } from './delegation-deps.js';
import type { ThreadTokenTracker } from './thread-token-tracker.js';
import Fastify, { FastifyInstance, FastifyReply } from 'fastify';
import { hostname as getHostname } from 'node:os';
import { getDataDir } from '../config/instance.js';
import { WebhookNotifier, readWebhookConfig } from '../webhook-notify.js';
import { DiscordBridge } from '../discord-bridge.js';
import { MessagingGateway } from '../messaging-gateway.js';
import { TelegramBridge } from '../telegram-bridge.js';
import { SlackBridge } from '../slack-bridge.js';
import { WhatsAppBridge } from '../whatsapp-bridge.js';
import { MatrixBridge } from '../matrix-bridge.js';
import { stopHeartbeatScheduler } from '../cron/heartbeat.js';
import { webviewFetch } from './webview-egress.js';
import type { RemoteWakeRegistry } from '../remote-wake.js';
import { normalizeBasePath, stripBasePath } from '../config/base-path.js';
import { GLYPH, palette } from '../cli-style.js';
import { getHookSecret } from '../config/hook-secret.js';
import { MdnsAdvertiser } from './mdns-advertiser.js';
import { EventEmitter } from 'node:events';
import { Session, type BackgroundTask } from '../session.js';
import type { ClaudeMode, SessionState, WorkflowRunInfo } from '../types.js';
import { RespawnController, RespawnConfig } from '../respawn-controller.js';
import type { TerminalMultiplexer } from '../mux-interface.js';
import { createMultiplexer } from '../mux-factory.js';
import { getStore } from '../state-store.js';
import { TabLayoutService, type SessionPlacementHint } from '../tab-layout-service.js';
import type { TabLayout } from '../tab-layout.js';
import { readWebviews } from '../webview-store.js';
import { fileStreamManager } from '../file-stream-manager.js';
import {
  type SubagentInfo,
  type SubagentToolCall,
  type SubagentProgress,
  type SubagentMessage,
  type SubagentToolResult,
} from '../subagent-watcher.js';
import { imageWatcher } from '../image-watcher.js';
import { type AppliedCustomModel } from '../custom-model-injection-apply.js';
import type { CustomModelBookkeeping } from '../types/session.js';
import { TranscriptWatcher } from '../transcript-watcher.js';
import { TeamWatcher } from '../team-watcher.js';
import { TunnelManager } from '../tunnel-manager.js';
import { RunSummaryTracker } from '../run-summary.js';
import { PlanOrchestrator } from '../plan-orchestrator.js';
import { OrchestratorLoop } from '../orchestrator-loop.js';
import { getLifecycleLog } from '../session-lifecycle-log.js';
import { PushSubscriptionStore } from '../push-store.js';
import { SseStreamManager } from './sse-stream-manager.js';
import { type SessionListenerRefs, detachSessionListeners } from './session-listener-wiring.js';
import { agentInboxPersistence } from './agent-inbox-persistence.js';
import { PromptCacheKeepWarmService } from '../prompt-cache-keepwarm.js';
import { GitFetchScheduler } from '../git-fetch-scheduler.js';
import { EditHistorySync, remoteTranscriptIds } from './edit-history-sync.js';
import { EditHistoryStore } from '../edit-history-store.js';
import { probeLocalPaths, readClaudeEditSources, resolveClaudeTranscript } from '../edit-history-local-source.js';
import { remoteLocateClaudeTranscript, remoteProbePaths, remoteReadClaudeEditSources } from '../remote-files.js';
import { remoteTmuxLocation } from '../tmux-manager.js';
import {
  wireRespawnListeners,
  setupTimedRespawn,
  restoreRespawnController,
  saveRespawnConfig,
} from './respawn-event-wiring.js';

import {
  getErrorMessage,
  type PersistedRespawnConfig,
  type NiceConfig,
  type ImageDetectedEvent,
  type AttachmentDetectedEvent,
} from '../types.js';
import { CleanupManager, KeyedDebouncer, StaleExpirationMap } from '../utils/index.js';
import type { EventLoopMonitorHandle } from '../utils/index.js';
import { MAX_ROUTE_PARAM_LENGTH } from './route-helpers.js';
import type { ScheduledRun } from './ports/index.js';
import { isMultiUserMode } from '../config/multiuser.js';
import { isExplicitlyEnabled, isLoopbackBindHost, buildHostPolicy, type HostPolicy } from './network-auth-policy.js';
import { registerCronRoutes, registerWsRoutes, registerVoiceRoutes } from './routes/index.js';
import { CronService } from '../cron/cron-service.js';

// Load version from package.json

/**
 * `/api/v1/*` is the versioned public alias of the (unversioned) `/api/*` routes.
 * Rewriting at the server level lets external clients pin to a stable surface while
 * the bundled frontend keeps using `/api/*`. See docs/api-reference.md.
 */
function rewriteApiV1Url(url: string): string {
  if (url === '/api/v1') return '/api';
  if (url.startsWith('/api/v1/')) return '/api/' + url.slice('/api/v1/'.length);
  return url;
}

/**
 * Escapes a JSON string for safe embedding as the body of an inline `<script>`
 * tag: `<` becomes the six-character sequence `<`, which both a JSON
 * parser and a plain JS string literal decode back to `<` (both treat
 * `\uXXXX` identically), but which can never itself form the two literal
 * characters `<` `/` a browser's HTML tokenizer looks for to end the tag. A
 * value containing a literal `</script>` would otherwise close the tag early
 * and turn the rest of the document into inert script-body text. Exported so
 * it unit-tests without constructing a WebServer (which needs a real tmux).
 */
export function escapeScriptJson(json: string): string {
  return json.replace(/</g, '\\u003c');
}

import { RelayTunnelClient } from '../host/relay-tunnel.js';
import { onSkillLearned } from '../agents/skill-store.js';
import { stopCuratorScheduler } from '../agents/learning.js';
import { type ChatService } from './chat-service.js';
import { type TaskOrigin } from '../agents/task-store.js';
import { getOrCreateSelfSignedCert } from './server/self-signed-cert.js';
import {
  getDefaultClaudeMdPath,
  readSettings,
  getGlobalNiceConfig,
  getClaudeModeConfig,
  getTerminalHistoryConfig,
  getAgentSkillEnabled,
  getAgentInboxPersistEnabled,
  getWorkspaceHooksEnabled,
  getClaudeVoiceEnabled,
  getVoiceSttConfig,
  getReadMyMindModel,
  getModelConfig,
  isSubagentTrackingEnabled,
  isWorkflowAgentTrackingEnabled,
  isImageWatcherEnabled,
  isTunnelEnabled,
} from './server/settings-readers.js';
import { sendPushNotifications } from './server/push-notifications.js';
import {
  setupSubagentWatcherListeners,
  cleanupSubagentWatcherListeners,
  setupWorkflowRunWatcherListeners,
  cleanupWorkflowRunWatcherListeners,
  setupImageWatcherListeners,
  cleanupImageWatcherListeners,
  setupTeamWatcherListeners,
  cleanupTeamWatcherListeners,
} from './server/watcher-listeners.js';
import {
  startScheduledRun,
  runScheduledLoop,
  stopScheduledRun,
  cleanupScheduledRuns,
} from './server/scheduled-runs.js';
import {
  recordPeriodicTokenUsage,
  refreshCodexPlanUsage,
  refreshCopilotPlanUsage,
} from './server/plan-usage-polling.js';
import {
  getSessionStateWithRespawn,
  getLightSessionsState,
  getLightState,
  broadcast,
  bridgeSessionEvent,
  deriveSseHint,
} from './server/light-state.js';
import { registerCorePlugins, registerErrorHandlers } from './server/core-plugins.js';
import {
  registerShellPages,
  registerStaticFiles,
  sendConclaveHubShell,
  sendTerminalShell,
  cacheBustAssets,
} from './server/page-shell.js';
import { registerProfileRoutes } from './server/profile-routes.js';
import { registerEventStream, registerCrashDiagnostics } from './server/event-stream-routes.js';
import { registerSessionAndCaseRoutes, registerIntegrationRoutes } from './server/route-modules.js';
import { registerAgentTeam, activitySource, type InjectJson } from './server/agent-team-routes.js';
import { createChat, startChatTimers } from './server/agent-chat.js';
import {
  persistSessionState,
  rebuildCustomModelEnv,
  restoreCustomModel,
  persistSessionStateNow,
  reapplyPersistedSessionState,
  forgetEditHistory,
  cleanupStaleSessions,
} from './server/session-persistence.js';
import {
  registerSessionWithLayout,
  setupSessionListeners,
  registerAttachment,
  buildRespawnWiringDeps,
  startTranscriptWatcher,
  captureIntentPrompt,
  stopTranscriptWatcher,
} from './server/session-listeners.js';
import { cleanupSession, doCleanupSession, discardPartiallyBuiltSession } from './server/session-cleanup.js';
import { applyPaneExits } from './server/pane-exits.js';
import {
  restoreMuxSessions,
  finalizeRestoredState,
  ensureHooksForRecoveredWorkspaces,
  noteRemoteReconnect,
} from './server/restore-sessions.js';
import {
  startSchedulersAndFirstRun,
  prepareBeforeListen,
  startPeriodicWork,
  startWatchers,
  startDockerBridgeHooksListener,
} from './server/server-start.js';
import { stopBackgroundWork, stopWatchers, disposeAuthState } from './server/server-stop.js';
import { createKeepWarmService, createGitFetchScheduler } from './server/session-schedulers.js';
import {
  createDiscordBridge,
  createTelegramBridge,
  createSlackBridge,
  createWhatsAppBridge,
  createMatrixBridge,
} from './server/messaging-bridges.js';
import { wireMuxAndApprovalEvents, wireTunnelEvents } from './server/event-wiring.js';

/** What the route modules get: the ports in `ports/`, filled in by `createRouteContext()`. */
export type RouteContext = ReturnType<WebServer['createRouteContext']>;

export class WebServer extends EventEmitter {
  app: FastifyInstance;
  sessions: Map<string, Session> = new Map();
  chatService: ChatService | null = null;
  /**
   * The edit history panel's reader (edit-history-sync.ts). Reads only when the panel asks.
   * A local session's main transcript is the one the transcript watcher follows (hook-reported
   * path), or, before the first hook after a restart, a lookup under the session's claude
   * config dir. A remote session sends no hooks: its host is asked over ssh for the transcript
   * the pane's claude writes, else the stored conversation's (`remoteTranscriptIds`), and is
   * never woken for it (remote-files.ts).
   */
  readonly editHistorySync = new EditHistorySync({
    transcriptPath: (session, storedTranscriptId) =>
      session.remote
        ? remoteLocateClaudeTranscript(
            session.remote,
            remoteTranscriptIds(session, storedTranscriptId),
            remoteTmuxLocation(session.remote, session.id)
          )
        : resolveClaudeTranscript(
            this.transcriptWatchers.get(session.id)?.getPath(),
            [session.claudeSessionId || session.id, session.id],
            session.claudeConfigDir
          ),
    readSources: (session, mainPath, requests, budget, opts) =>
      session.remote
        ? remoteReadClaudeEditSources(session.remote, mainPath, requests, budget, opts)
        : readClaudeEditSources(mainPath, requests, budget, opts),
    probe: (session, paths) => (session.remote ? remoteProbePaths(session.remote, paths) : probeLocalPaths(paths)),
    loadStore: (sessionId) => EditHistoryStore.load(sessionId),
    deleteStore: (sessionId) => EditHistoryStore.delete(sessionId),
    sweepStores: (keep) => EditHistoryStore.sweep(keep),
  });
  respawnControllers: Map<string, RespawnController> = new Map();
  respawnTimers: Map<string, { timer: NodeJS.Timeout; endAt: number; startedAt: number }> = new Map();
  runSummaryTrackers: Map<string, RunSummaryTracker> = new Map();
  transcriptWatchers: Map<string, TranscriptWatcher> = new Map();
  // Store session listener references for explicit cleanup (prevents memory leaks)
  sessionListenerRefs: Map<string, SessionListenerRefs> = new Map();
  scheduledRuns: Map<string, ScheduledRun> = new Map();
  /** De-dupe state for the swap-displacement sweep — see detectCustomModelSwapDisplacements. */
  _customModelDisplacedNotified: Set<string> = new Set();
  /** Cron service (assigned in setupRoutes). */
  cronService!: CronService;
  readonly keepWarmService: PromptCacheKeepWarmService = createKeepWarmService(this);
  readonly gitFetchScheduler: GitFetchScheduler = createGitFetchScheduler(this);
  /**
   * Wake-on-LAN registry, returned by `registerSessionRoutes`. Held for its LIFETIME
   * only — `drop()` on session cleanup, `stop()` on shutdown. Waking from here would
   * re-wake a host on every timer tick (the invariant `remote-wake.ts` documents), so
   * the wiring guard in `test/remote-wake.test.ts` pins that this file calls nothing
   * but `drop`/`stop` on it.
   */
  remoteWake: RemoteWakeRegistry | null = null;
  private mdns?: MdnsAdvertiser;
  sse: SseStreamManager;
  store = getStore();
  tabLayouts!: TabLayoutService;
  port: number;

  /**
   * The port the server is actually listening on once `start()` has resolved — the
   * OS-assigned one for `new WebServer(0, …)` — and the constructor's port before that.
   */
  get boundPort(): number {
    return this.port;
  }
  host: string;
  https: boolean;
  /** Reverse-proxy sub-path prefix (normalized: '' for root, or '/foo'). */
  basePath: string;
  testMode: boolean;
  mux: TerminalMultiplexer;
  // Centralized cleanup for standalone timers (intervals + resettable timeouts)
  cleanup = new CleanupManager();
  // Cached light state for SSE init (avoids rebuilding on every reconnect)
  cachedLightState: { data: Record<string, unknown>; timestamp: number } | null = null;
  // Cached sessions list for getLightSessionsState() (avoids re-serializing all sessions on every call)
  cachedSessionsList: { data: unknown[]; timestamp: number } | null = null;
  chatIdleListener?: (sessionId: string) => void;
  chatWorkingListener?: (sessionId: string) => void;
  closeThreadTokenSession?: (sessionId: string) => Promise<void>;
  // Token recording for daily stats (track what's been recorded to avoid double-counting)
  lastRecordedTokens: Map<string, { input: number; output: number }> = new Map();
  codexUsageRefreshInFlight = false;
  lastCodexUsageSignature: string | null = null;
  copilotUsageRefreshInFlight = false;
  lastCopilotUsageSignature: string | null = null;
  // Server startup time for respawn grace period calculation
  readonly serverStartTime: number = Date.now();
  // Pending respawn start timers (for cleanup on shutdown)
  pendingRespawnStarts: Map<string, NodeJS.Timeout> = new Map();
  // Active plan orchestrators (for cancellation via API)
  activePlanOrchestrators: Map<string, PlanOrchestrator> = new Map();
  persistDeb = new KeyedDebouncer(100);
  // Stored listener handlers for cleanup
  subagentWatcherHandlers: {
    discovered: (info: SubagentInfo) => void;
    updated: (info: SubagentInfo) => void;
    toolCall: (data: SubagentToolCall) => void;
    toolResult: (data: SubagentToolResult) => void;
    progress: (data: SubagentProgress) => void;
    message: (data: SubagentMessage) => void;
    completed: (info: SubagentInfo) => void;
    error: (error: Error, agentId?: string) => void;
  } | null = null;
  imageWatcherHandlers: {
    detected: (event: ImageDetectedEvent) => void;
    attachmentDetected: (event: AttachmentDetectedEvent) => void;
    error: (error: Error, sessionId?: string) => void;
  } | null = null;
  workflowRunWatcherHandlers: {
    discovered: (info: WorkflowRunInfo) => void;
    updated: (info: WorkflowRunInfo) => void;
    removed: (data: { runId: string }) => void;
  } | null = null;
  tunnelManager: TunnelManager = new TunnelManager();
  authSessions: StaleExpirationMap<string, import('./ports/auth-port.js').AuthSessionRecord> | null = null;
  authFailures: StaleExpirationMap<string, number> | null = null;
  qrAuthFailures: StaleExpirationMap<string, number> | null = null;
  hookSecretFailures: StaleExpirationMap<string, number> | null = null;
  userFailures: StaleExpirationMap<string, number> | null = null;
  userIpFailures: StaleExpirationMap<string, number> | null = null;
  pushStore: PushSubscriptionStore = new PushSubscriptionStore();
  /** ntfy / Slack / Discord / generic webhook for the push events; config in webhook.json (0600). */
  webhookNotifier = new WebhookNotifier(() => readWebhookConfig(getDataDir()), webviewFetch);
  /** Two-way Discord bridge (thread per tab); config in discord.json (0600). Idle until enabled in Settings. */
  /** Set by the session routes when they register (see SessionPort). */
  lastResponseFor?: (session: Session, context?: string) => Promise<{ text: string; timestamp?: string }>;
  discordBridge: DiscordBridge = createDiscordBridge(this);
  telegramBridge: TelegramBridge = createTelegramBridge(this);
  slackBridge: SlackBridge = createSlackBridge(this);
  whatsappBridge: WhatsAppBridge = createWhatsAppBridge(this);
  matrixBridge: MatrixBridge = createMatrixBridge(this);
  messagingGateway = new MessagingGateway();
  relayTunnel: RelayTunnelClient | null = null;
  teamWatcher: TeamWatcher = new TeamWatcher();
  private _orchestratorLoop: import('../orchestrator-loop.js').OrchestratorLoop | null = null;
  private readonly titleHostname: string;
  windowTitle: string;
  private readonly allowUnauthenticatedNetwork: boolean;
  /** `--allow-unauthenticated-tunnel`; the tunnel guard reads it through the route context (#706). */
  private readonly allowUnauthenticatedTunnel: boolean;
  _pasteImageGcStop: (() => void) | null = null;
  _eventLoopMonitor: EventLoopMonitorHandle | null = null;
  /** Opt-in hooks-only listener on the docker bridge gateway (CONCLAVEHUB_DOCKER_BRIDGE_HOOKS). */
  _dockerBridgeServer: import('node:http').Server | import('node:https').Server | null = null;
  teamWatcherHandlers: {
    teamCreated: (config: unknown) => void;
    teamUpdated: (config: unknown) => void;
    teamRemoved: (config: unknown) => void;
    taskUpdated: (data: unknown) => void;
  } | null = null;
  constructor(
    port: number = 3000,
    https: boolean = false,
    testMode: boolean = false,
    host: string = '127.0.0.1',
    titleHostname?: string,
    allowUnauthenticatedNetwork: boolean = false,
    basePath: string = '',
    allowUnauthenticatedTunnel: boolean = false
  ) {
    super();
    this.setMaxListeners(0);
    this.host = host;
    this.port = port;
    this.https = https;
    // Normalize so callers may pass raw operator input; '' == mounted at root.
    this.basePath = normalizeBasePath(basePath || process.env.CONCLAVEHUB_BASE_URL);
    this.testMode = testMode;
    this.allowUnauthenticatedNetwork =
      allowUnauthenticatedNetwork || isExplicitlyEnabled(process.env.CONCLAVEHUB_ALLOW_UNAUTHENTICATED_NETWORK);
    this.allowUnauthenticatedTunnel = allowUnauthenticatedTunnel;
    this.titleHostname = titleHostname || getHostname();
    this.windowTitle = `conclavehub:${this.titleHostname}`;

    // Ingress: strip the reverse-proxy prefix so all internal routing stays
    // prefix-agnostic (routes are still declared at `/api/...`, `/`, `/ws/...`).
    // Requests that arrive WITHOUT the prefix (hooks, health checks, the docker
    // bridge — all hitting the raw port) pass through unchanged. Then apply the
    // existing /api/v1 alias rewrite.
    const rewriteUrl = (req: { url?: string }): string => rewriteApiV1Url(stripBasePath(this.basePath, req.url || ''));
    if (https) {
      const { key, cert } = getOrCreateSelfSignedCert();
      this.app = Fastify({
        logger: false,
        https: { key, cert },
        rewriteUrl,
        routerOptions: { maxParamLength: MAX_ROUTE_PARAM_LENGTH },
      });
    } else {
      this.app = Fastify({ logger: false, rewriteUrl, routerOptions: { maxParamLength: MAX_ROUTE_PARAM_LENGTH } });
    }
    this.mux = createMultiplexer();
    this.sse = new SseStreamManager(
      {
        getSessionStateWithRespawn: (sessionId) => {
          const session = this.sessions.get(sessionId);
          return session ? this.getSessionStateWithRespawn(session) : null;
        },
        resolveSessionOwner: (sessionId) => this.sessions.get(sessionId)?.owner,
      },
      this.cleanup
    );
    this.tabLayouts = new TabLayoutService({
      store: this.store,
      sessions: this.sessions,
      readWebviews: () => readWebviews(getDataDir()),
      broadcast: this.broadcast.bind(this),
      broadcastSessionOrder: (change) => {
        this.cachedLightState = null;
        this.sse.broadcastSessionOrder(change);
      },
      // Fresh, not the 2s cache: the settings PUT does not invalidate it, and a
      // flip must apply to the very next spawn.
      childrenFollowParent: async () => (await this.readSettings(true)).spawnedTabsFollowParent === true,
      caseDefaults: this.store,
    });
    if (this.testMode) this.tabLayouts.markRestorationSkipped();

    wireMuxAndApprovalEvents(this);

    // Set up subagent watcher listeners
    setupSubagentWatcherListeners(this);
    setupWorkflowRunWatcherListeners(this);

    // Set up image watcher listeners
    setupImageWatcherListeners(this);

    // Set up team watcher listeners
    setupTeamWatcherListeners(this);

    wireTunnelEvents(this);
  }

  cleanupSubagentWatcherListeners(): void {
    return cleanupSubagentWatcherListeners(this);
  }

  cleanupWorkflowRunWatcherListeners(): void {
    return cleanupWorkflowRunWatcherListeners(this);
  }

  cleanupImageWatcherListeners(): void {
    return cleanupImageWatcherListeners(this);
  }

  cleanupTeamWatcherListeners(): void {
    return cleanupTeamWatcherListeners(this);
  }

  registerSessionWithLayout(session: Session, placement?: SessionPlacementHint): Promise<TabLayout> {
    return registerSessionWithLayout(this, session, placement);
  }

  /**
   * Build a route context object satisfying all 5 port interfaces.
   * Single object with zero runtime cost — ISP enforced at the type level.
   */
  createRouteContext() {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this;
    return {
      // SessionPort
      sessions: this.sessions as ReadonlyMap<string, Session>,
      keepWarm: this.keepWarmService,
      addSession: this.registerSessionWithLayout.bind(this),
      tabLayouts: this.tabLayouts,
      cleanupSession: this.cleanupSession.bind(this),
      forgetEditHistory: this.forgetEditHistory.bind(this),
      setupSessionListeners: this.setupSessionListeners.bind(this),
      persistSessionState: this.persistSessionState.bind(this),
      persistSessionStateNow: this._persistSessionStateNow.bind(this),
      reapplyPersistedSessionState: this.reapplyPersistedSessionState.bind(this),
      discardPartiallyBuiltSession: this.discardPartiallyBuiltSession.bind(this),
      getSessionStateWithRespawn: this.getSessionStateWithRespawn.bind(this),
      // EventPort
      broadcast: this.broadcast.bind(this),
      sendPushNotifications: this.sendPushNotifications.bind(this),
      batchTerminalData: this.batchTerminalData.bind(this),
      broadcastSessionStateDebounced: this.broadcastSessionStateDebounced.bind(this),
      batchTaskUpdate: this.batchTaskUpdate.bind(this),
      getSseClientCount: () => this.sse.remoteClientCount,
      // RespawnPort
      respawnControllers: this.respawnControllers,
      respawnTimers: this.respawnTimers,
      setupRespawnListeners: this.setupRespawnListeners.bind(this),
      setupTimedRespawn: this.setupTimedRespawn.bind(this),
      restoreRespawnController: this.restoreRespawnController.bind(this),
      saveRespawnConfig: this.saveRespawnConfig.bind(this),
      // ConfigPort
      store: this.store,
      // A getter, not a snapshot: this context is built in setupRoutes(), BEFORE
      // listen() resolves an ephemeral `port: 0`, and the tunnel start reads it later.
      get port() {
        return self.port;
      },
      https: this.https,
      testMode: this.testMode,
      serverStartTime: this.serverStartTime,
      getGlobalNiceConfig: this.getGlobalNiceConfig.bind(this),
      getModelConfig: this.getModelConfig.bind(this),
      getClaudeModeConfig: this.getClaudeModeConfig.bind(this),
      getTerminalHistoryConfig: this.getTerminalHistoryConfig.bind(this),
      getAgentSkillEnabled: this.getAgentSkillEnabled.bind(this),
      getWorkspaceHooksEnabled: this.getWorkspaceHooksEnabled.bind(this),
      getClaudeVoiceEnabled: this.getClaudeVoiceEnabled.bind(this),
      getVoiceSttConfig: this.getVoiceSttConfig.bind(this),
      getDefaultClaudeMdPath: this.getDefaultClaudeMdPath.bind(this),
      getLightState: this.getLightState.bind(this),
      getLightSessionsState: this.getLightSessionsState.bind(this),
      startTranscriptWatcher: this.startTranscriptWatcher.bind(this),
      stopTranscriptWatcher: this.stopTranscriptWatcher.bind(this),
      getTranscriptPath: (sessionId: string) => this.transcriptWatchers.get(sessionId)?.getPath() ?? null,
      getReadMyMindModel: this.getReadMyMindModel.bind(this),
      // InfraPort
      mux: this.mux,
      runSummaryTrackers: this.runSummaryTrackers,
      activePlanOrchestrators: this.activePlanOrchestrators,
      scheduledRuns: this.scheduledRuns,
      teamWatcher: this.teamWatcher,
      tunnelManager: this.tunnelManager,
      allowUnauthenticatedTunnel: this.allowUnauthenticatedTunnel,
      pushStore: this.pushStore,
      startScheduledRun: this.startScheduledRun.bind(this),
      stopScheduledRun: this.stopScheduledRun.bind(this),
      shutdownServer: () => this.stop(),
      // AuthPort
      authSessions: this.authSessions,
      qrAuthFailures: this.qrAuthFailures,
      // OrchestratorPort — use getter so routes always see current value (not a null snapshot)
      get orchestratorLoop() {
        return self._orchestratorLoop;
      },
      initOrchestratorLoop: () => this.initOrchestratorLoop(),
    };
  }

  /**
   * Current Host/Origin allowlist policy. Read per request so a tunnel started at
   * runtime (PUT /api/settings) is reflected without a restart.
   */
  getHostPolicy(): HostPolicy {
    return buildHostPolicy(this.host, this.tunnelManager.getUrl());
  }

  private async setupRoutes(): Promise<void> {
    // multipart/form-data: parser is provided by @fastify/multipart (registered
    // below). Its parser is a no-op marker that leaves the body on req.raw, so
    // legacy routes that read the raw stream directly (e.g. /api/screenshots)
    // continue to work alongside routes that use req.file() (e.g. paste-image).

    const authState = await registerCorePlugins(this);
    await registerShellPages(this);
    registerProfileRoutes(this);
    await registerStaticFiles(this);

    registerEventStream(this);

    registerErrorHandlers(this);

    registerCrashDiagnostics(this);

    // Register all route modules
    const ctx = this.createRouteContext();
    registerSessionAndCaseRoutes(this, ctx);
    registerAgentTeam(this, ctx, authState);
    this.registerIntegrationRoutes(ctx);

    // Cron: build the service from the same context, recompute
    // due times for any persisted jobs, then expose it to its routes.
    this.cronService = new CronService(ctx);
    this.cronService.init();
    // Only what CronPort declares: a spread of ctx would copy `port` by value (the
    // pre-listen 0 of an ephemeral bind) into an object nothing keeps in sync.
    registerCronRoutes(this.app, { cron: this.cronService });

    registerWsRoutes(this.app, ctx, () => this.getHostPolicy());
    registerVoiceRoutes(this.app, ctx, () => this.getHostPolicy());
  }

  /** Where a session's CLI writes its transcript, for the readers of live activity and token use. */
  activitySource(s: Session) {
    return activitySource(s);
  }

  createChat(
    threadBudgetReached: (origin: TaskOrigin) => boolean,
    usage: ThreadTokenTracker,
    rt: ConclaveHubRuntime,
    injectJson: InjectJson
  ) {
    return createChat(this, threadBudgetReached, usage, rt, injectJson);
  }

  startChatTimers(chat: ChatService): void {
    return startChatTimers(this, chat);
  }

  registerIntegrationRoutes(ctx: RouteContext): void {
    return registerIntegrationRoutes(this, ctx);
  }

  startTranscriptWatcher(sessionId: string, transcriptPath: string): void {
    return startTranscriptWatcher(this, sessionId, transcriptPath);
  }

  captureIntentPrompt(sessionId: string, text: string): Promise<void> {
    return captureIntentPrompt(this, sessionId, text);
  }

  stopTranscriptWatcher(sessionId: string): void {
    return stopTranscriptWatcher(this, sessionId);
  }

  persistSessionState(session: Session): void {
    return persistSessionState(this, session);
  }

  _rebuildCustomModelEnv(
    session: Session,
    saved: CustomModelBookkeeping,
    ownEnv: Record<string, string> = {}
  ): Promise<AppliedCustomModel | undefined> {
    return rebuildCustomModelEnv(session, saved, ownEnv);
  }

  _restoreCustomModel(session: Session, saved: CustomModelBookkeeping): Promise<void> {
    return restoreCustomModel(this, session, saved);
  }

  _persistSessionStateNow(session: Session): void {
    return persistSessionStateNow(this, session);
  }

  saveRespawnConfig(sessionId: string, config: RespawnConfig, durationMinutes?: number): void {
    saveRespawnConfig(sessionId, config, this.mux, durationMinutes);
  }

  // Clean up all resources associated with a session
  // Track sessions currently being cleaned up to prevent concurrent cleanup races
  cleaningUp: Set<string> = new Set();
  /**
   * The subset of {@link cleaningUp} whose tmux session is being KILLED rather
   * than detached. The paste-image guard needs the difference: a detaching
   * session keeps running in tmux and still uses its working directory.
   */
  killingSessions: Set<string> = new Set();

  cleanupSession(sessionId: string, killMux: boolean = true, reason?: string): Promise<void> {
    return cleanupSession(this, sessionId, killMux, reason);
  }

  _doCleanupSession(sessionId: string, killMux: boolean, reason?: string, coordinateLayout = true): Promise<void> {
    return doCleanupSession(this, sessionId, killMux, reason, coordinateLayout);
  }

  sendConclaveHubShell(reply: FastifyReply): Promise<FastifyReply> {
    return sendConclaveHubShell(this, reply);
  }

  sendTerminalShell(reply: FastifyReply, sessionId: string): Promise<FastifyReply> {
    return sendTerminalShell(this, reply, sessionId);
  }

  /** mtime memo for asset cache-busting (keyed by absolute path). A full index
   *  render does one stat per script/link tag (~25-30); without this each `/`,
   *  `/index.html` and `/session/:id` hit would re-stat them all. A 1s TTL keeps
   *  a burst of renders cheap while still picking up an edited/redeployed file
   *  within a second (no server restart needed). */
  _assetVersionMemo = new Map<string, { v: number; ts: number }>();

  cacheBustAssets(html: string): string {
    return cacheBustAssets(this, html);
  }

  setupSessionListeners(session: Session): Promise<void> {
    return setupSessionListeners(this, session);
  }

  registerAttachment(sessionId: string, filePath: string, source: 'external' | 'codex-generated'): Promise<void> {
    return registerAttachment(this, sessionId, filePath, source);
  }

  private setupRespawnListeners(sessionId: string, controller: RespawnController): void {
    wireRespawnListeners(sessionId, controller, buildRespawnWiringDeps(this));
  }

  private setupTimedRespawn(sessionId: string, durationMinutes: number): void {
    setupTimedRespawn(sessionId, durationMinutes, buildRespawnWiringDeps(this));
  }

  restoreRespawnController(session: Session, config: PersistedRespawnConfig, source: string): void {
    restoreRespawnController(session, config, source, buildRespawnWiringDeps(this));
  }

  getDefaultClaudeMdPath(): Promise<string | undefined> {
    return getDefaultClaudeMdPath();
  }

  // Read ~/.conclavehub/settings.json once and return the parsed object.
  // Cached for 2s to avoid redundant reads during session creation bursts.
  // The settings PUT route writes the file without invalidating this cache, so
  // callers that must observe a just-saved value (e.g. renderIndexHtml on a
  // post-save reload) pass forceFresh=true to bypass the cache.
  _settingsCache: { data: Record<string, unknown>; ts: number } | null = null;

  readSettings(forceFresh = false): Promise<Record<string, unknown>> {
    return readSettings(this, forceFresh);
  }

  getGlobalNiceConfig(): Promise<NiceConfig | undefined> {
    return getGlobalNiceConfig(this);
  }

  getClaudeModeConfig(): Promise<{ claudeMode?: ClaudeMode; allowedTools?: string }> {
    return getClaudeModeConfig(this);
  }

  getTerminalHistoryConfig() {
    return getTerminalHistoryConfig(this);
  }

  getAgentSkillEnabled(): Promise<boolean> {
    return getAgentSkillEnabled(this);
  }

  getAgentInboxPersistEnabled(): Promise<boolean> {
    return getAgentInboxPersistEnabled(this);
  }

  getWorkspaceHooksEnabled(): Promise<boolean> {
    return getWorkspaceHooksEnabled(this);
  }

  getClaudeVoiceEnabled(): Promise<boolean> {
    return getClaudeVoiceEnabled(this);
  }

  getVoiceSttConfig(): Promise<{
    provider: 'claude' | 'custom';
    url: string;
    model: string;
    apiKey: string;
    language: string;
  }> {
    return getVoiceSttConfig(this);
  }

  getReadMyMindModel(): Promise<string> {
    return getReadMyMindModel(this);
  }

  getModelConfig(): Promise<{
    defaultModel?: string;
    agentTypeOverrides?: Record<string, string>;
  } | null> {
    return getModelConfig(this);
  }

  startScheduledRun(
    prompt: string,
    workingDir: string,
    durationMinutes: number,
    owner?: string
  ): Promise<ScheduledRun> {
    return startScheduledRun(this, prompt, workingDir, durationMinutes, owner);
  }

  runScheduledLoop(runId: string): Promise<void> {
    return runScheduledLoop(this, runId);
  }

  stopScheduledRun(id: string): Promise<void> {
    return stopScheduledRun(this, id);
  }

  getSessionStateWithRespawn(session: Session) {
    return getSessionStateWithRespawn(this, session);
  }

  getLightSessionsState() {
    return getLightSessionsState(this);
  }

  cleanupScheduledRuns(): void {
    return cleanupScheduledRuns(this);
  }

  cleanupStaleSessions(): Promise<number> {
    return cleanupStaleSessions(this);
  }

  forgetEditHistory(sessionId: string): void {
    return forgetEditHistory(this, sessionId);
  }

  getLightState(identity?: import('../types/user.js').AuthUser) {
    return getLightState(this, identity);
  }

  broadcast(event: string, data: unknown): void {
    return broadcast(this, event, data);
  }

  bridgeSessionEvent(event: string, data: unknown): void {
    return bridgeSessionEvent(this, event, data);
  }

  deriveSseHint(event: string, data: unknown): import('./sse-stream-manager.js').SseRoutingHint | undefined {
    return deriveSseHint(this, event, data);
  }

  batchTerminalData(sessionId: string, data: string): void {
    this.sse.batchTerminalData(sessionId, data);
  }

  batchTaskUpdate(sessionId: string, task: BackgroundTask): void {
    this.sse.batchTaskUpdate(sessionId, task);
  }

  broadcastSessionStateDebounced(sessionId: string): void {
    this.sse.broadcastSessionStateDebounced(sessionId);
  }

  applyPaneExits(): void {
    return applyPaneExits(this);
  }

  /**
   * Close every session whose agent exited cleanly, through the same
   * `cleanupSession()` the X button uses (Mentari-Studio/conclavehub#446). A pinned session
   * is demoted to `status: 'stopped'` there rather than removed, and either way
   * the reboot restore stops offering it back. The conversation stays
   * resumable, since the Resume list reads the lifecycle log and the transcript
   * files, and the pane owns neither.
   *
   * `shouldCloseCleanlyExitedSession()` (`pane-exit-sweep.ts`) holds the rule:
   * an explicit status of 0, confirmed by more than one pane read, with no
   * start or attach in flight and not within seconds of one (a startup error). A crashed agent keeps its row with the exit
   * code on it. `session.paneExit` is already scoped to local mux-backed
   * sessions by `setPaneExit()`, so a remote, docker or direct-PTY session is
   * never closed here.
   *
   * The close runs in the background. `cleanupSession()` ignores a second call
   * for a session it is already closing, and the `closing` check below keeps
   * the next tick from queueing one.
   *
   * Each exit is attempted ONCE, keyed by session id and the exit's `at`
   * stamp. A close that fails leaves the session on the board with its exit
   * badge, which is where a crashed agent's row would be too, rather than
   * retrying and logging every two seconds. A new exit in the same pane has a
   * new `at` and gets its own attempt.
   */
  /** Exits the clean-exit sweep has already tried to close, as `<sessionId>:<exit.at>`. */
  cleanExitCloseAttempts: Set<string> = new Set();

  sendPushNotifications(event: string, data: Record<string, unknown>): Promise<void> {
    return sendPushNotifications(this, event, data);
  }

  cleanupDeadSSEClients(): void {
    this.sse.cleanupDeadClients();
  }

  recordPeriodicTokenUsage(): void {
    return recordPeriodicTokenUsage(this);
  }

  refreshCodexPlanUsage(): Promise<void> {
    return refreshCodexPlanUsage(this);
  }

  refreshCopilotPlanUsage(): Promise<void> {
    return refreshCopilotPlanUsage(this);
  }

  /** Bound beyond this machine with no password and no accounts. */
  private isOpenToNetwork(): boolean {
    return !isLoopbackBindHost(this.host) && !process.env.CONCLAVEHUB_PASSWORD && !isMultiUserMode();
  }

  async start(): Promise<void> {
    // Whoever reaches an open server runs commands as this user, so opening it takes a deliberate choice.
    if (this.isOpenToNetwork() && !this.allowUnauthenticatedNetwork) {
      throw new Error(
        `refusing to listen on ${this.host} without a password: anyone on that network could run commands on this ` +
          'computer. Do ONE of these:\n' +
          '  • set CONCLAVEHUB_PASSWORD=<password>\n' +
          '  • use --host 127.0.0.1 (the default), and `tailscale serve` to reach it from your phone\n' +
          '  • accept the risk: --allow-unauthenticated-network\n' +
          '  See docs/security-architecture.md.'
      );
    }
    await startSchedulersAndFirstRun(this);

    await this.setupRoutes();
    if (!this.testMode) {
      this.relayTunnel = new RelayTunnelClient(this.app);
      this.relayTunnel.start();
    }

    await prepareBeforeListen(this);

    await this.app.listen({ port: this.port, host: this.host });
    // A `port: 0` bind gets its number from the OS. Everything below and every later
    // reader (the banner, CONCLAVEHUB_API_URL, the docker bridge listener, the
    // unauthenticated-bind warnings, the route context's getter) must see that number,
    // not the 0 that was asked for.
    const address = this.app.server.address();
    if (address !== null && typeof address === 'object') this.port = address.port;
    if (!this.testMode) {
      this.mdns = new MdnsAdvertiser({
        bindHost: this.host,
        port: this.port,
        https: this.https,
        basePath: this.basePath,
        version: process.env.npm_package_version || '1',
      });
      this.mdns.start();
    }
    const protocol = this.https ? 'https' : 'http';
    const displayHost = this.host === '0.0.0.0' ? 'localhost' : this.host;
    // The only startup banner: `conclavehub web` used to print its own copy of this
    // line, but the daemon and service launch paths never go through the CLI.
    console.log(
      palette.ok(
        `${GLYPH.ok} ConclaveHub web interface running at ${protocol}://${displayHost}:${this.port}${this.basePath}${this.basePath ? '/' : ''}`
      )
    );
    if (this.basePath) {
      console.log(
        palette.muted(
          `  Mounted under base path ${this.basePath} (front it with a reverse proxy that forwards ${this.basePath}/ unchanged).`
        )
      );
    }

    // Opt-in: also serve the HOOK endpoints on the docker bridge gateway so
    // in-container hooks (permission/idle/stop callbacks) can reach a loopback-bound
    // server. Hooks-only + secret-gated, and the bridge is host-internal (not the LAN).
    if (!this.testMode) {
      await startDockerBridgeHooksListener(this).catch((err) =>
        console.error(`[Docker] bridge-hooks listener error: ${err?.message || err}`)
      );
    }

    // Anti-DNS-rebinding Host allowlist is always on. Localhost, any bare IP, the
    // bind host, *.ts.net / *.trycloudflare.com / *.cfargotunnel.com, and the active
    // managed tunnel are accepted automatically; add any other domain you front this
    // with (e.g. a custom reverse-proxy host) via CONCLAVEHUB_ALLOWED_HOSTS=host1,.suffix.
    const extraAllowed = (process.env.CONCLAVEHUB_ALLOWED_HOSTS || '').trim();
    if (extraAllowed) {
      console.log(`   Host allowlist also accepts: ${extraAllowed}`);
    }

    if (this.isOpenToNetwork()) {
      console.warn(
        palette.warn(
          `\n${GLYPH.warn}  ConclaveHub is reachable WITHOUT a password on ${displayHost}:${this.port} ` +
            '(explicitly allowed). Anyone who can reach it can control your Claude sessions.\n'
        )
      );
    }

    // Set API URL for child processes (MCP server, spawned sessions)
    const apiHost =
      this.host === '0.0.0.0' || this.host === 'localhost' || this.host === '::1' ? '127.0.0.1' : this.host;
    process.env.CONCLAVEHUB_API_URL = `${protocol}://${apiHost}:${this.port}`;

    // Ensure the COD-54 hook secret exists on disk before any session exports
    // $CONCLAVEHUB_HOOK_SECRET_FILE — hook curls cat that path at execution time.
    getHookSecret();

    startPeriodicWork(this);

    await startWatchers(this);
  }

  isSubagentTrackingEnabled(): Promise<boolean> {
    return isSubagentTrackingEnabled();
  }

  isWorkflowAgentTrackingEnabled(): Promise<boolean> {
    return isWorkflowAgentTrackingEnabled();
  }

  isImageWatcherEnabled(): Promise<boolean> {
    return isImageWatcherEnabled();
  }

  isTunnelEnabled(): Promise<boolean> {
    return isTunnelEnabled();
  }

  /**
   * Re-apply the persisted state that a `Session` constructor does not take.
   *
   * The reboot-restore route builds a session from a record rather than
   * attaching to a surviving pane, so everything the constructor has no
   * parameter for starts at its default. Persisting such a session writes
   * `toState()` wholesale, which would REPLACE the record with the reduced
   * version — and for a pinned session that is worse than losing a setting,
   * because `cleanupSessionsByIds()` keeps a record only while it is pinned, so
   * dropping the pin hands the record to the next stale sweep.
   *
   * Split in two phases because the two halves have opposite timing needs:
   *
   * - `before-spawn` shapes the pane itself, so it has to land before the CLI
   *   process starts, and before `setupSessionListeners()`, which reads the
   *   image-watcher flag. The custom-model selection is an environment injection
   *   and the nice priority is applied to the spawn.
   * - `after-spawn` is the session's own accumulated history. It must NOT land
   *   on a session whose pane failed to start: the totals would then belong to a
   *   session that never ran, and any later cleanup would add them to the
   *   lifetime figures a second time.
   *
   * Respawn and Ralph are deliberately NOT re-armed: a machine that just came up
   * is the worst moment to turn an autonomous run loose, and the user re-arms
   * what they want. Ralph's loop CONFIGURATION does not survive either, because
   * `toState()` reads `ralphEnabled` and the completion phrase off a live
   * tracker, and there is no way to hold them without arming the loop.
   */
  reapplyPersistedSessionState(
    session: Session,
    saved: SessionState,
    phase: 'before-spawn' | 'after-spawn',
    options?: { rearmAutoResumeSchedule?: boolean }
  ): Promise<void> {
    return reapplyPersistedSessionState(this, session, saved, phase, options);
  }

  /**
   * Undo a session that was registered but never got a working pane.
   *
   * Deliberately NOT `cleanupSession()`, which is the user-initiated delete: that
   * path adds the session's token totals to the lifetime figures, demotes a
   * pinned record to `stopped` (the durable marker of an intentional kill, which
   * would make the session permanently ineligible for a reboot restore), drops
   * the persisted Ralph state, and recursively removes the upload dirs from the
   * WORKING DIRECTORY, which belongs to the workspace rather than to this session
   * and may hold another live session's pasted images.
   *
   * Everything else `_doCleanupSession()` does, this has to do as well. It is the
   * inverse of `registerSessionWithLayout()` plus `setupSessionListeners()`, and
   * every registration those two make has to come back out — above all
   * `sessionListenerRefs`, whose presence makes `setupSessionListeners()` return
   * early. Leaving that entry behind is worse than the leak this function exists
   * to prevent: the retry reuses the same session id, wires no listeners at all,
   * and the user gets a tab that never shows output.
   *
   * The persisted record, the lifetime totals, the stored Ralph state and the
   * workspace's own files are left exactly as they were, so the session stays
   * restorable on the next attempt.
   */
  discardPartiallyBuiltSession(sessionId: string): Promise<void> {
    return discardPartiallyBuiltSession(this, sessionId);
  }

  restoreMuxSessions(): Promise<boolean> {
    return restoreMuxSessions(this);
  }

  finalizeRestoredState(restored: boolean): Promise<void> {
    return finalizeRestoredState(this, restored);
  }

  ensureHooksForRecoveredWorkspaces(): Promise<void> {
    return ensureHooksForRecoveredWorkspaces(this);
  }

  noteRemoteReconnect(sessionId: string, success: boolean): void {
    return noteRemoteReconnect(this, sessionId, success);
  }

  private initOrchestratorLoop(): import('../orchestrator-loop.js').OrchestratorLoop {
    if (this._orchestratorLoop) return this._orchestratorLoop;

    this._orchestratorLoop = new OrchestratorLoop(this.mux, process.cwd());
    return this._orchestratorLoop;
  }

  async stop(): Promise<void> {
    getLifecycleLog().log({ event: 'server_stopped', sessionId: '*' });
    stopCuratorScheduler();
    stopHeartbeatScheduler();
    onSkillLearned(undefined);
    // Set stopping flag to prevent new timer creation during shutdown
    this.sse.setStopping();

    stopBackgroundWork(this);
    this.mdns?.stop();
    this.mdns = undefined;

    // Stop multiplexer and flush pending saves
    this.mux.destroy();

    // Flush any pending persist-debounce timers and persist dirty sessions
    this.persistDeb.flushAll((sessionId) => {
      const session = this.sessions.get(sessionId);
      if (session) {
        this._persistSessionStateNow(session);
      }
    });

    // Clear cached state
    this.cachedLightState = null;
    this.cachedSessionsList = null;

    // Clear all pending respawn start timers (from restoration grace period)
    for (const timer of this.pendingRespawnStarts.values()) {
      clearTimeout(timer);
    }
    this.pendingRespawnStarts.clear();

    // Stop all respawn controllers and remove listeners
    for (const controller of this.respawnControllers.values()) {
      controller.stop();
      controller.removeAllListeners();
    }
    this.respawnControllers.clear();

    // Stop orchestrator loop if running
    if (this._orchestratorLoop) {
      await this._orchestratorLoop.stop();
      this._orchestratorLoop.destroy();
      this._orchestratorLoop = null;
    }

    // Stop all scheduled runs first (they have their own session cleanup)
    await Promise.allSettled(Array.from(this.scheduledRuns.keys()).map((id) => this.stopScheduledRun(id)));

    // On server shutdown, DO NOT call cleanupSession — it tears down session state,
    // removes listeners, kills PTY processes, and broadcasts session:deleted.
    // Instead, just persist current state and let the PTY die naturally when process exits.
    // The tmux sessions survive independently, and restoreMuxSessions() will find them on restart.
    for (const [sessionId, session] of this.sessions) {
      // Persist final state so recovery has up-to-date tokens, ralph state, etc.
      this._persistSessionStateNow(session);
      // Remove listeners to avoid spurious events during teardown
      const listeners = this.sessionListenerRefs.get(sessionId);
      if (listeners) {
        detachSessionListeners(session, listeners);
        this.sessionListenerRefs.delete(sessionId);
      }
      session.removeAllListeners();
      // Close file streams and image watchers (these are server-side resources)
      fileStreamManager.closeSessionStreams(sessionId);
      imageWatcher.unwatchSession(sessionId);
    }
    // Don't delete sessions from the map or state.json — recovery needs them

    // Flush state store to prevent data loss from debounced saves
    this.store.flushAll();

    stopWatchers(this);

    // Clear remaining Maps that accumulate session references
    for (const { timer } of this.respawnTimers.values()) {
      clearTimeout(timer);
    }
    this.respawnTimers.clear();
    this.runSummaryTrackers.clear();
    this.transcriptWatchers.clear();
    await this.editHistorySync.flushAll().catch((err) => {
      console.warn('[EditHistory] Saving on shutdown failed:', getErrorMessage(err));
    });
    this.sessionListenerRefs.clear();
    this.scheduledRuns.clear();
    disposeAuthState(this);
    this.activePlanOrchestrators.clear();
    this.cleaningUp.clear();
    this.killingSessions.clear();

    // Dispose push store (flush pending saves)
    this.pushStore.dispose();

    try {
      await this.app.close();
    } finally {
      // The routes answer until `app.close()` returns, so a post after the flush above
      // would otherwise sit in an unref'd debounce timer and never reach disk.
      agentInboxPersistence.flush();
    }
  }
}

export async function startWebServer(
  port: number = 3000,
  https: boolean = false,
  testMode: boolean = false,
  host: string = '127.0.0.1',
  titleHostname?: string,
  allowUnauthenticatedNetwork: boolean = false,
  basePath: string = '',
  allowUnauthenticatedTunnel: boolean = false
): Promise<WebServer> {
  const server = new WebServer(
    port,
    https,
    testMode,
    host,
    titleHostname,
    allowUnauthenticatedNetwork,
    basePath,
    allowUnauthenticatedTunnel
  );
  await server.start();
  return server;
}
