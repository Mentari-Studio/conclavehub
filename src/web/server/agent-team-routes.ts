/**
 * @fileoverview Agents as a team: delegation, Live Room, support and the host connection.
 */
import type { ConclaveHubRuntime } from '../delegation-deps.js';
import type { AuthState } from '../middleware/auth.js';
import { PUBLIC_DIR } from '../app-paths.js';
import { createConclaveHubRuntime, internalAuthHeaders } from '../delegation-deps.js';
import { createMemberClient } from '../../agents/member-client.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Session, cliTakesSessionModel } from '../../session.js';
import { getCli } from '../../config/cli-registry/registry.js';
import { approvalInbox } from '../approval-inbox.js';
import { SseEvent } from '../sse-events.js';
import { getLatestPlanUsage } from '../plan-usage-latest.js';
import { characterPreviewAuthorization } from '../middleware/auth.js';
import { isMultiUserMode } from '../../config/multiuser.js';
import { findUser } from '../../user-store.js';
import {
  registerAgentOrgRoutes,
  registerTraceRoutes,
  registerHostRoutes,
  registerChatRoutes,
  registerCharacterPreviewRoutes,
  registerLiveRoomRoutes,
  registerSupportRoutes,
} from '../routes/index.js';
import { isEstopActive } from '../../agents/estop.js';
import { stripAnsi as stripAnsiText } from '../../utils/index.js';
import { type ChatService } from '../chat-service.js';
import { answerApprovalItem } from '../routes/approval-routes.js';
import { readingsFromPlanUsage } from '../../agents/usage-monitor.js';
import { listTasks as listAgentTasks, type TaskOrigin } from '../../agents/task-store.js';
import { nudgeIdleWorker, tick as tickDelegation } from '../../agents/delegation.js';
import { threadTokens, THREAD_TOKEN_LIMIT } from '../../agents/thread-tokens.js';
import { createThreadTokenTracker } from '../thread-token-tracker.js';
import { canWatchLiveRoom, loadLiveRoom, parseLiveRoomId } from '../live-room.js';
import { createLiveRoomActivity } from '../live-room-activity.js';
import { isActivityFormat, resolveActivitySource } from '../live-room-activity-readers.js';
import { getWorkspace, listWorkspaces } from '../../agents/workspace-store.js';
import { refreshCliMcpAllow, repairCliMcp } from '../../agents/cli-mcp.js';
import { enabledCliIds } from '../../config/cli-registry/index.js';
import { createCharacterPreview } from '../character-preview.js';
import { launchCharacterPreview } from '../character-preview-renderer.js';
import { createSupportService, findRepoRoot, spawnRestartHelper } from '../../agents/support.js';
import { deliverSnapshotIfNeeded } from '../../agents/agent-launch.js';
import { appendMessage } from '../../agents/chat-store.js';
import type { WebServer } from '../server.js';
import type { RouteContext } from '../server.js';

/** What this file reads and calls on the server. */
type Host = Pick<
  WebServer,
  | 'activitySource'
  | 'app'
  | 'boundPort'
  | 'broadcast'
  | 'chatIdleListener'
  | 'chatService'
  | 'closeThreadTokenSession'
  | 'createChat'
  | 'getHostPolicy'
  | 'host'
  | 'https'
  | 'mux'
  | 'sessions'
  | 'sse'
  | 'startChatTimers'
  | 'testMode'
>;

/** Calls this server's own API as the server itself; throws the route's error message. */
export type InjectJson = (url: string, payload: unknown) => Promise<Record<string, unknown>>;

export type ActivitySource = ReturnType<WebServer['activitySource']>;

/** Agents as a team: delegation, chat, Live Room, support and the host connection. */
export function registerAgentTeam(server: Host, ctx: RouteContext, authState: AuthState): void {
  const rt = createConclaveHubRuntime(server.app, {
    sessions: server.sessions,
    broadcast: (e, d) => server.broadcast(e, d),
    screen: (id) => {
      const muxName = server.sessions.get(id)?.muxName;
      return muxName ? (server.mux.capturePaneText?.(muxName) ?? null) : null;
    },
    resolveAgentSession: (wsId, agentId) => server.chatService?.sessionOf(wsId, agentId),
    wakeAgent: (wsId, agentId, prompt, origin) =>
      server.chatService?.wakeAgent(wsId, agentId, prompt, origin) ?? Promise.resolve(),
  });
  const transcript = (s: Session) => server.activitySource(s);
  const notifyTokenLimit = async (origin: TaskOrigin) => {
    const ws = await getWorkspace(origin.workspace);
    if (!ws) return;
    const note = await appendMessage(ws, {
      channel: origin.channel,
      thread: origin.thread,
      author: { kind: 'system', id: 'conclavehub', name: 'ConclaveHub' },
      text: `**${THREAD_TOKEN_LIMIT}.** Raise or remove the limit in this thread to continue.`,
    });
    server.broadcast(SseEvent.ChatMessage, { workspace: ws.id, message: note });
  };
  const usage = createThreadTokenTracker({
    session: (id) => {
      const s = server.sessions.get(id);
      return s && !s.remote && !s.docker && !s.adopt ? transcript(s) : undefined;
    },
    crossed: notifyTokenLimit,
    interrupt: async (id, stillCurrent) => {
      const s = server.sessions.get(id);
      if (!s?.muxName || !s.isWorking) return false;
      let sent = false;
      await s
        .performAuxiliaryInput(async () => {
          if (!stillCurrent() || !s.isWorking || !s.muxName || !server.mux.sendKeys) return;
          await server.mux.sendKeys(s.muxName, ['C-c']);
          sent = true;
        })
        .catch(() => {});
      return sent;
    },
  });
  server.app.addHook('onClose', usage.dispose);
  const threadBudgetReached = (origin: TaskOrigin) => threadTokens(origin).reached;
  rt.deps.threadBudgetReached = threadBudgetReached;
  rt.deps.trackWorker = (id, origin, at) => usage.track(id, origin, at, true);
  rt.deps.refreshThreadUsage = usage.refresh;
  server.closeThreadTokenSession = usage.close;
  // ConclaveHub chat (BRAINSTORM L step 4): agents get messages in their chat session, and
  // delegation shows up as threads in #agent-chat.
  const injectJson = async (url: string, payload: unknown) => {
    const res = await server.app.inject({
      method: 'POST',
      url,
      headers: { 'content-type': 'application/json', ...internalAuthHeaders() },
      payload: payload as object,
    });
    const json = res.json() as { success?: boolean; error?: string; data?: Record<string, unknown> };
    if (res.statusCode >= 400 || json.success === false) throw new Error(json.error ?? `HTTP ${res.statusCode}`);
    return json.data ?? {};
  };
  const chat = server.createChat(threadBudgetReached, usage, rt, injectJson);
  const notify = rt.deps.notify;
  rt.deps.notify = (task, change) => {
    notify(task, change);
    void chat.taskChanged(task, change).catch((e) => console.warn('[chat] task thread:', e));
  };
  registerAgentOrgRoutes(
    server.app,
    rt.deps,
    rt.monitor,
    (event, data) => server.broadcast(event, data),
    async (workspaceId, leadAgentId, prompt) => {
      const ws = (await listWorkspaces()).find((w) => w.id === workspaceId);
      if (ws) await chat.deliver(ws, leadAgentId, prompt);
    },
    () => chat.checkLimitFallbacks(),
    rt.checkChoice,
    (ws) => chat.endWorkspace(ws)
  );
  registerTraceRoutes(server.app, {
    screen: (sessionId) => {
      const muxName = server.sessions.get(sessionId)?.muxName;
      return muxName ? (server.mux.capturePaneText?.(muxName) ?? null) : null;
    },
  });
  server.chatIdleListener = (sessionId) => {
    chat.notifyIdle(sessionId);
    void nudgeIdleWorker(sessionId, async (id, prompt) => {
      await injectJson(`/api/sessions/${encodeURIComponent(id)}/input`, { input: `${prompt}\r`, useMux: true });
    }).catch((e) => console.warn('[tasks] idle worker:', e));
  };
  server.chatService = chat;
  registerChatRoutes(
    server.app,
    chat,
    (e) => server.broadcast(SseEvent.ChatRead, e),
    async (origin, crossed) => {
      if (crossed) await notifyTokenLimit(origin);
      await tickDelegation(rt.deps);
    },
    (item, answer) => answerApprovalItem(ctx, item, answer)
  );
  if (!server.testMode) {
    server.startChatTimers(chat);
  }
  void repairCliMcp(enabledCliIds())
    .then((fixed) => fixed.length && console.log(`[agents] repaired the ConclaveHub tools of: ${fixed.join(', ')}`))
    .catch((e) => console.warn('[agents] tools repair:', e instanceof Error ? e.message : e))
    .then(() => refreshCliMcpAllow(enabledCliIds()))
    .then(
      (fixed) => fixed.length && console.log(`[agents] added new agent tools to the allow list of: ${fixed.join(', ')}`)
    )
    .catch((e) => console.warn('[agents] allow-list refresh:', e instanceof Error ? e.message : e));
  const activity = createRoomActivity(server, chat, transcript, rt);
  registerCharacterPreviewRoutes(server.app, {
    preview: createCharacterPreview({ launch: launchCharacterPreview(PUBLIC_DIR) }),
    hostPolicy: () => server.getHostPolicy(),
    authorize: (req, reply) => characterPreviewAuthorization(req, reply, authState),
  });
  registerLiveRoomRoutes(server.app, activity);
  registerSupport(server, injectJson);
  registerHostMember(server);
}

/** Where a session's CLI writes its transcript, for the readers of live activity and token use. */
export function activitySource(s: Session) {
  const format = getCli(s.mode)?.capabilities.transcript;
  if (!isActivityFormat(format)) return;
  const conversation =
    format === 'claude-jsonl'
      ? s.claudeSessionIdIsFirstHand
        ? (s.claudeSessionId ?? s.id)
        : s.id
      : s.activityConversationId;
  return {
    id: s.id,
    format,
    conversation,
    cwd: s.workingDir,
    createdAt: s.createdAt,
    env: s.getEnvOverridesForPersist(),
  };
}

/** The Live Room's view of what each agent does now. */
export function createRoomActivity(
  server: Host,
  chat: ChatService,
  transcript: (s: Session) => ActivitySource,
  rt: ConclaveHubRuntime
) {
  const roomViewer = (viewer: { clientId: string; username: string | null }) => {
    if (isMultiUserMode() !== (viewer.username !== null)) return;
    return server.sse.roomViewer(viewer.clientId, viewer.username);
  };
  const activity = createLiveRoomActivity({
    room: async (mid) => {
      const scope = parseLiveRoomId(mid);
      const discussion = scope?.thread ? chat.discussion({ ...scope, thread: scope.thread }) : undefined;
      return loadLiveRoom(mid, await listAgentTasks(), discussion);
    },
    workspace: getWorkspace,
    tasks: listAgentTasks,
    connected: (viewer) => !!roomViewer(viewer),
    authorize: async ({ username }, room) => {
      if (username === null) return !isMultiUserMode();
      const scope = parseLiveRoomId(room.id);
      return !!scope && canWatchLiveRoom(await findUser(username).catch(() => undefined), scope);
    },
    send: (viewer, payload) => {
      const reply = roomViewer(viewer);
      if (reply) server.sse.sendRoomActivity(reply, payload);
    },
    session: (ws, agent, room) => {
      // A channel's room shows only the sessions doing its tasks; a thread's room also the agent's chat session.
      const chatSession = parseLiveRoomId(room.id)?.thread ? chat.sessionOf(ws.id, agent) : undefined;
      const id = room.workers[agent] ?? chatSession;
      const s = id && server.sessions.get(id);
      if (!s || s.remote || s.docker || s.adopt || s.paneExit) return;
      const source = transcript(s);
      const { env, conversation } = source ?? {};
      const plan =
        !s.customModel &&
        !env?.CLAUDE_CONFIG_DIR &&
        !env?.CODEX_HOME &&
        !env?.COPILOT_HOME &&
        [...readingsFromPlanUsage(getLatestPlanUsage(), Date.now()), ...rt.monitor.list()].find(
          (r) => r.source === s.mode && r.tier === 'subscription'
        );
      return {
        id: s.id,
        identity: s.id + ':' + (conversation ?? ''),
        busy: s.isWorking,
        harness: s.mode,
        model: s.displayModel?.model,
        context: s.contextUsedPercent,
        planRemaining: plan ? plan.remainingPct : undefined,
        needsApproval:
          s.screenBlocked || approvalInbox.listPending().some((a) => a.sessionId === s.id && a.kind !== 'idle'),
        resolve: async () => (source ? resolveActivitySource(source) : undefined),
      };
    },
  });
  return activity;
}

/** Support agent: changes ConclaveHub's own source in a worktree; live only on Apply. */
export function registerSupport(server: Host, injectJson: InjectJson): void {
  const repo = findRepoRoot();
  const fromDist = /[\\/]dist[\\/]index\.js$/.test(process.argv[1] ?? '');
  const support = repo
    ? createSupportService({
        repo,
        startSession: async (dir, prompt, name, opts) => {
          const mode = opts?.mode || 'claude';
          const created = await injectJson('/api/sessions', {
            workingDir: dir,
            mode,
            ...(cliTakesSessionModel(mode as Parameters<typeof cliTakesSessionModel>[0]) && opts?.model
              ? { model: opts.model }
              : {}),
            name: name.slice(0, 128),
          });
          const id = (created.session as { id?: string } | undefined)?.id;
          if (!id) throw new Error('session create returned no id');
          await injectJson(`/api/sessions/${encodeURIComponent(id)}/interactive`, {});
          void deliverSnapshotIfNeeded(
            mode,
            async () => '',
            () => server.sessions.get(id),
            undefined,
            prompt
          );
          return id;
        },
        send: async (id, text) => {
          await injectJson(`/api/sessions/${encodeURIComponent(id)}/input`, { input: `${text}\r`, useMux: true });
        },
        stopSession: async (id) => {
          await server.app.inject({
            method: 'DELETE',
            url: `/api/sessions/${encodeURIComponent(id)}`,
            headers: internalAuthHeaders(),
          });
        },
        build: fromDist
          ? () =>
              promisify(execFile)('npm', ['run', 'build'], {
                cwd: repo,
                timeout: 600_000,
                maxBuffer: 64 * 1024 * 1024,
              }).then(() => {})
          : null,
        restart: async (ticketId, commit) => {
          const host = !server.host || server.host === '0.0.0.0' || server.host === '::' ? '127.0.0.1' : server.host;
          const h = host.includes(':') ? `[${host}]` : host;
          await spawnRestartHelper({
            repo,
            ticketId,
            commit,
            statusUrl: `${server.https ? 'https' : 'http'}://${h}:${server.boundPort}/api/status`,
            build: fromDist,
          });
          if (!process.env.VITEST) setTimeout(() => process.kill(process.pid, 'SIGTERM'), 500);
        },
      })
    : null;
  if (support) void support.recover().catch((e) => console.warn('[support] recover:', e));
  registerSupportRoutes(server.app, support, 'Support needs ConclaveHub installed from a git checkout (git clone).');
}

/** A member long-polls its host; it only acts once `member.json` is set (Agents panel, Host). */
export function registerHostMember(server: Host): void {
  // P3 §6: a member long-polls its host; it only acts once `member.json` is set (Agents panel → Host).
  const member = createMemberClient({
    local: async (method, url, body) => {
      const res = await server.app.inject({
        method,
        url,
        headers:
          body === undefined ? internalAuthHeaders() : { 'content-type': 'application/json', ...internalAuthHeaders() },
        payload: body as object | undefined,
      });
      const json = res.json() as Record<string, unknown> & { success?: boolean; error?: string };
      if (res.statusCode >= 400 || json.success === false) throw new Error(json.error ?? `HTTP ${res.statusCode}`);
      return json;
    },
    sessionAlive: (id) => {
      const s = server.sessions.get(id);
      return !!s && !s.paneExit;
    },
    transcriptOf: (id) => {
      const s = server.sessions.get(id);
      return s ? stripAnsiText(s.terminalBuffer) : null;
    },
    localEstop: isEstopActive,
    fetch,
    log: (m) => console.warn(m),
  });
  registerHostRoutes(server.app, member);
  if (!server.testMode && !process.env.VITEST) void member.run();
  server.app.addHook('onClose', async () => member.stop());
}

/** The file that conversation is in, once the CLI wrote one. */
export async function transcriptFile(s: Session): Promise<string | undefined> {
  const source = activitySource(s);
  return source && (await resolveActivitySource(source))?.path;
}
