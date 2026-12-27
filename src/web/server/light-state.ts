/**
 * @fileoverview The small state a page gets on connect, and which user may see which event.
 */
import { APP_VERSION } from '../app-paths.js';
import { channelAudience, isPeopleDm, workspaceAudience } from '../../agents/chat-access.js';
import { emitLifecycleHook } from '../../agents/lifecycle-hooks.js';
import { runTaskEventPlugins } from '../../agents/plugin-runtime.js';
import { Session } from '../../session.js';
import { RespawnController } from '../../respawn-controller.js';
import { subagentWatcher } from '../../subagent-watcher.js';
import { workflowRunWatcher } from '../../workflow-run-watcher.js';
import { deriveTabLayoutSseHint } from '../tab-layout-sse.js';
import { deriveWebviewSseHint } from '../webview-sse.js';
import { SseEvent } from '../sse-events.js';
import { getLatestPlanUsage } from '../plan-usage-latest.js';
import { isMultiUserMode } from '../../config/multiuser.js';
import { SESSIONS_LIST_CACHE_TTL } from '../../config/server-timing.js';
import type { WebServer } from '../server.js';

/** What this file reads and calls on the server. */
type Host = Pick<
  WebServer,
  | 'bridgeSessionEvent'
  | 'cachedLightState'
  | 'cachedSessionsList'
  | 'chatIdleListener'
  | 'chatWorkingListener'
  | 'deriveSseHint'
  | 'discordBridge'
  | 'getLightSessionsState'
  | 'getSessionStateWithRespawn'
  | 'respawnControllers'
  | 'scheduledRuns'
  | 'sendPushNotifications'
  | 'sessions'
  | 'sse'
  | 'store'
>;

/** How long the cached light state answers a reconnect. */
export const LIGHT_STATE_CACHE_TTL_MS = 1000;

/**
 * Get session state with respawn controller info included.
 * Use this for session:updated broadcasts to preserve respawn state on the frontend.
 */
export function getSessionStateWithRespawn(server: Host, session: Session) {
  const controller = server.respawnControllers.get(session.id);
  return {
    ...session.toLightDetailedState(),
    respawnEnabled: controller?.getConfig()?.enabled ?? false,
    respawnConfig: controller?.getConfig() ?? null,
    respawn: controller?.getStatus() ?? null,
  };
}

/**
 * Get lightweight session state for SSE init - excludes full terminal buffers
 * to prevent browser freezes on SSE reconnect. Full buffers are fetched
 * on-demand when switching tabs via /api/sessions/:id/buffer
 */
export function getLightSessionsState(server: Host) {
  const now = Date.now();
  if (server.cachedSessionsList && now - server.cachedSessionsList.timestamp < SESSIONS_LIST_CACHE_TTL) {
    return server.cachedSessionsList.data;
  }
  // getSessionStateWithRespawn already uses toLightDetailedState() which
  // excludes terminalBuffer and textOutput — no extra stripping needed
  const data = Array.from(server.sessions.values()).map((s) => server.getSessionStateWithRespawn(s));
  server.cachedSessionsList = { data, timestamp: now };
  return data;
}

/**
 * Get lightweight state for SSE init - excludes full terminal buffers
 * to prevent browser freezes. Terminal buffers are fetched on-demand.
 */
export function getLightState(server: Host, identity?: import('../../types/user.js').AuthUser) {
  const base = computeLightState(server);
  // Multi-user: filter the shared cached blob per connection identity (the plan's
  // "filter AFTER the cache" approach). No-op for admins / single-user.
  if (isMultiUserMode() && identity && identity.role !== 'admin') {
    return filterLightStateForUser(server, base, identity.username);
  }
  return base;
}

/** Shallow-filter the light-state blob to what a non-admin user may see. */
export function filterLightStateForUser(
  server: Host,
  base: Record<string, unknown>,
  username: string
): Record<string, unknown> {
  const authoritativeOwners = new Map<string, string | undefined>();
  for (const [id, session] of Object.entries(server.store.getSessions())) authoritativeOwners.set(id, session.owner);
  for (const [id, session] of server.sessions) authoritativeOwners.set(id, session.owner);
  const ownedIds = new Set([...authoritativeOwners].filter(([, owner]) => owner === username).map(([id]) => id));
  const ownedClaudeIds = new Set<string>();
  for (const s of server.sessions.values()) {
    if (s.owner === username) {
      if (s.claudeSessionId) ownedClaudeIds.add(s.claudeSessionId);
    }
  }
  const sessions = Array.isArray(base.sessions)
    ? (base.sessions as Array<{ owner?: string }>).filter((s) => s.owner === username)
    : base.sessions;
  const respawnStatus: Record<string, unknown> = {};
  for (const [id, v] of Object.entries((base.respawnStatus as Record<string, unknown>) ?? {})) {
    if (ownedIds.has(id)) respawnStatus[id] = v;
  }
  const bySession = (arr: unknown, key: 'sessionId' | 'sessionUuid') =>
    Array.isArray(arr)
      ? (arr as Array<Record<string, unknown>>).filter((x) => ownedClaudeIds.has(String(x[key])))
      : arr;
  const filtered: Record<string, unknown> = {
    ...base,
    sessions,
    sessionOrder: Array.isArray(base.sessionOrder)
      ? (base.sessionOrder as string[]).filter((id) => ownedIds.has(id))
      : [],
    respawnStatus,
    scheduledRuns: [], // legacy ScheduledRun has no owner yet → admin-only
    subagents: bySession(base.subagents, 'sessionId'),
    workflowRuns: bySession(base.workflowRuns, 'sessionUuid'),
    planUsage: null, // host-plan telemetry is admin-only
  };
  // #29: globalStats is a machine-wide aggregate (all users' tokens/cost + active
  // count) with no per-user attribution — never expose it to a non-admin. The
  // header falls back to per-active-session totals when it is absent.
  delete filtered.globalStats;
  return filtered;
}

export function computeLightState(server: Host) {
  const now = Date.now();
  if (server.cachedLightState && now - server.cachedLightState.timestamp < LIGHT_STATE_CACHE_TTL_MS) {
    return server.cachedLightState.data;
  }

  const respawnStatus: Record<string, ReturnType<RespawnController['getStatus']>> = {};
  for (const [sessionId, controller] of server.respawnControllers) {
    respawnStatus[sessionId] = controller.getStatus();
  }

  const activeSessionTokens: Record<string, { inputTokens?: number; outputTokens?: number; totalCost?: number }> = {};
  for (const [sessionId, session] of server.sessions) {
    activeSessionTokens[sessionId] = {
      inputTokens: session.inputTokens,
      outputTokens: session.outputTokens,
      totalCost: session.totalCost,
    };
  }

  const result = {
    version: APP_VERSION,
    sessions: server.getLightSessionsState(),
    sessionOrder: server.store.getSessionOrder(),
    scheduledRuns: Array.from(server.scheduledRuns.values()),
    respawnStatus,
    globalStats: server.store.getAggregateStats(activeSessionTokens),
    subagents: subagentWatcher.getRecentSubagents(15), // 15 min to avoid stale agents
    workflowRuns: workflowRunWatcher.getAllRunSummaries(), // ultracode run summaries (no agents[]) for the LEFT list
    timestamp: now,
    inputCjkForm: process.env.INPUT_CJK_FORM?.toUpperCase() === 'ON',
    planUsage: getLatestPlanUsage(), // last-known plan-usage telemetry, for the header chip on fresh load
  };

  server.cachedLightState = { data: result, timestamp: now };
  return result;
}

// ========== SSE Delegates (SseStreamManager) ==========

export function broadcast(server: Host, event: string, data: unknown): void {
  // Invalidate caches on structural changes (creation/deletion)
  if (event === SseEvent.SessionCreated || event === SseEvent.SessionDeleted) {
    server.cachedLightState = null;
    server.cachedSessionsList = null;
  }
  // Multi-user: derive an ownership routing hint so an event only reaches the
  // clients entitled to it (no-op in single-user — hint stays undefined).
  const hint = isMultiUserMode() ? server.deriveSseHint(event, data) : undefined;
  server.sse.broadcast(event, data, hint);
  if (hint?.only) return; // a people DM goes to no push channel, bridge or hook
  if (
    event === SseEvent.SessionIdle &&
    data !== null &&
    typeof data === 'object' &&
    typeof (data as { id?: unknown }).id === 'string'
  ) {
    server.chatIdleListener?.((data as { id: string }).id);
  }
  if (event === SseEvent.SessionWorking) server.chatWorkingListener?.((data as { id: string }).id);
  server.bridgeSessionEvent(event, data);
  if (
    data !== null &&
    typeof data === 'object' &&
    (event === SseEvent.ChatMessage ||
      event === SseEvent.AgentTask ||
      (event === SseEvent.ApprovalPending && Boolean((data as { item?: unknown }).item)))
  ) {
    void server.sendPushNotifications(event, data as Record<string, unknown>);
  }
  if (data !== null && typeof data === 'object') {
    const rec = data as Record<string, unknown>;
    if (event === SseEvent.AgentTask) {
      const ch = rec.change;
      if (ch === 'done' || ch === 'failed' || ch === 'review') {
        emitLifecycleHook(`task:${ch}`, rec);
        const task = rec.task as { id?: string; title?: string; result?: { summary?: string } } | undefined;
        void runTaskEventPlugins({
          event: `task:${ch}`,
          taskId: String(task?.id ?? rec.taskId ?? ''),
          summary: task?.result?.summary ?? task?.title,
        });
      }
    } else if (event === SseEvent.ApprovalPending && Boolean(rec.item)) {
      emitLifecycleHook('decision:created', rec);
    } else if (event === SseEvent.SessionDeleted) {
      emitLifecycleHook('session:ended', rec);
    }
  }
}

/** Keep the Discord thread in step with the tab: created, renamed, deleted. Never throws. */
export function bridgeSessionEvent(server: Host, event: string, data: unknown): void {
  // Deletion is NOT handled here: `session:deleted` also fires for a detach (killMux=false), where the
  // session keeps running and can be re-attached. The real delete calls the bridge from the cleanup path.
  if (event !== SseEvent.SessionCreated && event !== SseEvent.SessionUpdated) return;
  const d = (data ?? {}) as { id?: string; name?: string; session?: { id?: string; name?: string } };
  const s = d.session ?? d;
  if (!s.id) return;
  const id = s.id;
  const run =
    event === SseEvent.SessionCreated
      ? server.discordBridge.sessionCreated(id, s.name).then(() => server.discordBridge.sessionRenamed(id, s.name))
      : server.discordBridge.sessionRenamed(id, s.name);
  void run.catch(() => undefined);
}

/**
 * Map an SSE event + payload to a routing hint (multi-user). Session-scoped
 * families resolve the owner from a sessionId in the payload (fail closed if it
 * can't be resolved); machine-level families are admin-only; host-plan telemetry
 * is admin-only; everything else stays global. Default is fail-closed for the
 * session-scoped prefixes so a missed field starves rather than leaks.
 */
export function deriveSseHint(
  server: Host,
  event: string,
  data: unknown
): import('../sse-stream-manager.js').SseRoutingHint | undefined {
  // Machine-level / host-wide: admins only.
  if (
    event.startsWith('docker:') ||
    event.startsWith('tunnel:') ||
    event.startsWith('update:') ||
    event.startsWith('system:') ||
    event.startsWith('cron:') ||
    // ConclaveHub: agents and tasks are admin-only routes, so their events are too.
    event.startsWith('agent:') ||
    event === SseEvent.SessionStatusTelemetry
  ) {
    return { adminOnly: true };
  }
  // Chat: a read mark goes to its own user; a message/typing event to the workspace's members (Pro, `chat-access.ts`).
  if (event.startsWith('chat:')) {
    const d = (data ?? {}) as {
      user?: unknown;
      workspace?: unknown;
      channel?: unknown;
      message?: { channel?: unknown };
    };
    if (event === SseEvent.ChatRead && typeof d.user === 'string')
      return typeof d.channel === 'string' && isPeopleDm(d.channel) ? { only: [d.user] } : { username: d.user };
    const ch =
      typeof d.message?.channel === 'string'
        ? d.message.channel
        : typeof d.channel === 'string'
          ? d.channel
          : undefined;
    if (ch && isPeopleDm(ch)) return { only: typeof d.workspace === 'string' ? channelAudience(d.workspace, ch) : [] };
    // An agent DM is the admin's own conversation, never a member's.
    if (ch?.startsWith('dm-')) return { adminOnly: true };
    if (typeof d.workspace === 'string')
      return {
        users: ch ? channelAudience(d.workspace, ch) : workspaceAudience(d.workspace),
      };
    return { adminOnly: true };
  }
  // Layout payloads contain only trusted routing metadata. Route them to that
  // exact owner plus admins, never by resolving a client-supplied ref.
  if (event.startsWith('tab:')) {
    return deriveTabLayoutSseHint(data);
  }
  // Saved-webview invalidations carry the trusted resource owner. Route them to
  // that owner (plus admins), so an admin editing a user's web tab notifies the
  // user, and no other user learns the ids of someone else's web tabs.
  if (event.startsWith('webview:')) {
    return deriveWebviewSseHint(data);
  }
  // Session-scoped families: resolve the owner from the payload's session id.
  const SESSION_PREFIXES = [
    'session:',
    'ralph:',
    'respawn:',
    'subagent:',
    'workflow:',
    'attachment:',
    'task:',
    'mux:',
    'transcript:',
    'plan:',
    'orchestrator:',
    'hook:',
    'approval:',
    'image:',
    'scheduled:',
    'team:',
    'case:',
    'remote:',
    'custom-model:',
  ];
  if (SESSION_PREFIXES.some((p) => event.startsWith(p))) {
    const d = (data ?? {}) as { sessionId?: string; id?: string; session?: { id?: string }; username?: string };
    const sessionId = d.sessionId ?? d.id ?? d.session?.id;
    const owner = sessionId ? server.sessions.get(sessionId)?.owner : undefined;
    // `remote:hostWaking` / `remote:hostWakeFailed` for a create/attach wake have no
    // session yet (nothing exists until the host is up), so the registry names the
    // requesting user instead; the payload carries `hostId`/`label`, which non-admins
    // are not shown elsewhere. No session and no requester: admins only (fail closed).
    if (!sessionId && event.startsWith('remote:') && d.username) {
      return { username: d.username, sessionScoped: true };
    }
    return { owner, sessionScoped: true };
  }
  // #20/#38: clipboard:write writes into the receiver's OS clipboard — route it to
  // the POSTING user's own tabs only (never other users). The route stamps the
  // trusted caller identity as `callerUsername`. sessionScoped:true fails closed
  // (withhold from non-admins) if the caller identity is somehow unresolved, rather
  // than falling through to global delivery.
  if (event.startsWith('clipboard:')) {
    return { username: (data as { callerUsername?: string }).callerUsername, sessionScoped: true };
  }
  // Unrecognized / genuinely global events (connection status, needsRefresh): all.
  return undefined;
}
