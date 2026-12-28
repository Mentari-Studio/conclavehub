/**
 * @fileoverview Builds the chat service and its timers.
 */
import { internalAuthHeaders, type ConclaveHubRuntime } from '../delegation-deps.js';
import { emptyLeftovers } from '../../agents/worktree-leftovers.js';
import type { ThreadTokenTracker } from '../thread-token-tracker.js';
import { peopleDmSpace, workspaceOfSpace } from '../../agents/chat-access.js';
import { getDataDir } from '../../config/instance.js';
import { readCustomModelHosts } from '../../custom-model-hosts.js';
import { sensitiveLaunchRefusal } from '../../agents/sensitive-data.js';
import { freeChain, freeModeApplies, isFreeCloudChoice, isFreeTierAgent } from '../../agents/free-mode.js';
import { approvalInbox } from '../approval-inbox.js';
import { SseEvent } from '../sse-events.js';
import { getObservedPlanUsageReadings } from '../plan-usage-latest.js';
import { createChatService, NoModelNow, type ChatService } from '../chat-service.js';
import { readDaemonConfig, recordDaemonRun } from '../../agents/daemon-settings.js';
import { type Task, type TaskOrigin } from '../../agents/task-store.js';
import { repositoryOfCase } from '../../agents/final-gate.js';
import { acceptTask, BY_SERVER, cancelTask, delegate, rejectTask, taskActivity } from '../../agents/delegation.js';
import { ORG_ROOT } from '../../agents/org-store.js';
import { listWorkspaces, type Workspace } from '../../agents/workspace-store.js';
import { peopleDmFiles, sweepOrphanChatFiles } from '../../agents/chat-files.js';
import { resolveCasePath } from '../routes/case-routes.js';
import { agentForSession, getAgent, type AgentProfile } from '../../agents/agent-store.js';
import { agentEffortPayload, agentLaunchPayload } from '../routes/agent-routes.js';
import { recordFlightEvent } from '../../agents/flight-recorder.js';
import type { WebServer } from '../server.js';
import { answerApprovalItem } from '../routes/approval-routes.js';
import { type SessionPort } from '../ports/index.js';
import { isLocked, lockedIn, markLead } from '../chat/lead-lock.js';
import { InjectJson } from './agent-team-routes.js';

/** What this file reads and calls on the server. */
type Host = Pick<
  WebServer,
  'app' | 'broadcast' | 'cleanup' | 'cleanupSession' | 'respawnControllers' | 'sessions' | 'sse'
>;

/** The router works on tasks: a chat session asks for its model as one. */
const chatTask = (ws: Workspace, agent: AgentProfile): Task => ({
  id: `chat-${ws.id}-${agent.id}`,
  title: `Chat in ${ws.name}`,
  brief: '',
  from: 'human',
  to: agent.id,
  caseName: ws.caseName,
  depth: 0,
  state: 'queued',
  attempts: 0,
  dedupeKey: '',
  createdAt: Date.now(),
  updatedAt: Date.now(),
});

/** The chat service: agents get messages in their chat session, delegation shows up as threads. */
export function createChat(
  server: Host,
  threadBudgetReached: (origin: TaskOrigin) => boolean,
  usage: ThreadTokenTracker,
  rt: ConclaveHubRuntime,
  injectJson: InjectJson
) {
  const chat = createChatService({
    threadBudgetReached,
    trackTurn: usage.track,
    weeklyQuotaReadings: () => [
      ...getObservedPlanUsageReadings(),
      ...rt.monitor.list().filter((reading) => reading.source === 'antigravity' || reading.source === 'cursor'),
    ],
    start: async (ws, agent, prompt) => {
      // Use the same quota-aware auto-router as delegated tasks (bench failover, free-mode, sensitive-data).
      const picked = await rt.deps.pickCli(chatTask(ws, agent), agent);
      if ('hold' in picked) throw picked.waiting ? new NoModelNow(picked.hold) : new Error(picked.hold);
      const viaEndpoint = picked.endpoint ? picked : undefined;
      const mode = picked.cli;
      const model = picked.model;
      const effort = picked.effort ?? agent.preferredEffort;
      const endpointEffort = agentEffortPayload(mode, effort);
      const codexEndpointCfg =
        mode === 'codex'
          ? {
              ...(endpointEffort.codexConfig as Record<string, unknown> | undefined),
              ...(process.env.CONCLAVEHUB_AGENT_CODEX_SANDBOX !== 'strict' ? { dangerouslyBypassApprovals: true } : {}),
            }
          : undefined;
      const startedAt = Date.now();
      try {
        const data = await injectJson('/api/quick-start', {
          agentId: agent.id,
          mode,
          caseName: ws.caseName,
          sessionName: `${agent.name} · ${ws.name}`.slice(0, 128),
          agentFirstPrompt: prompt,
          ...(viaEndpoint
            ? {
                ...endpointEffort,
                ...(codexEndpointCfg && Object.keys(codexEndpointCfg).length > 0
                  ? { codexConfig: codexEndpointCfg }
                  : {}),
                customModel: {
                  endpointId: viaEndpoint.endpoint,
                  modelId: viaEndpoint.model,
                  confirmed: true,
                  confirmedContext: true,
                },
              }
            : agentLaunchPayload(mode, model, effort)),
        });
        if (typeof data.sessionId !== 'string') throw new Error('quick-start returned no session');
        markLead(data.sessionId, isLocked(ws, agent.id));
        recordFlightEvent({
          traceId: ws.caseName || ws.id,
          phase: 'launch',
          kind: 'session.start',
          workspaceId: ws.id,
          agentId: agent.id,
          sessionId: data.sessionId,
          summary: `Chat session ${mode}${model ? `/${model}` : ''}${effort ? ` (${effort})` : ''}`,
          data: {
            mode,
            model,
            endpoint: viaEndpoint?.endpoint,
            effort,
            durationMs: Date.now() - startedAt,
          },
        });
        return data.sessionId;
      } catch (err) {
        recordFlightEvent({
          traceId: ws.caseName || ws.id,
          phase: 'launch',
          kind: 'session.start_error',
          level: 'error',
          workspaceId: ws.id,
          agentId: agent.id,
          summary: err instanceof Error ? err.message : String(err),
          data: { mode, model, endpoint: viaEndpoint?.endpoint, effort, durationMs: Date.now() - startedAt },
        });
        throw err;
      }
    },
    send: async (id, prompt) => {
      // Keeps the mark of a locked lead right for a session that is older than the mark or than the setting.
      await lockedIn(id).catch(() => undefined);
      // A session from before the mark may run on a model that is no longer allowed here.
      const s = server.sessions.get(id);
      const refused =
        s &&
        (await sensitiveLaunchRefusal(s.launchChoice, {
          dir: s.workingDir,
          owner: s.owner,
          caseName: (await agentForSession(id))?.caseName,
        }));
      if (refused) throw new Error(`${refused} Close this agent's session first.`);
      await injectJson(`/api/sessions/${encodeURIComponent(id)}/input`, { input: `${prompt}\r`, useMux: true });
    },
    isFreeTier: async (ws, agentId, sessionId) => {
      const endpoints = await readCustomModelHosts(getDataDir()).catch(() => []);
      const s = sessionId ? server.sessions.get(sessionId) : undefined;
      if (s && isFreeCloudChoice(s.launchChoice, endpoints)) return true;
      const a = await getAgent(agentId).catch(() => undefined);
      if (!a) return false;
      if (isFreeTierAgent(a, endpoints)) return true;
      if (freeModeApplies(ws, agentId)) {
        const free = freeChain(a, ws, endpoints);
        return !!free[0] && isFreeCloudChoice(free[0], endpoints);
      }
      return false;
    },
    alive: (id) => {
      const s = server.sessions.get(id);
      return !!s && !s.paneExit;
    },
    working: (id) => !!server.sessions.get(id)?.isWorking,
    limitHit: rt.deps.limitHit,
    whySilent: rt.deps.whySilent,
    checkTeam: rt.checkTeam,
    sessionMeta: (id) => server.sessions.get(id)?.launchChoice,
    contextTokens: (id) => server.sessions.get(id)?.contextTokens,
    lastUsedAt: (id) => server.sessions.get(id)?.lastRealPromptAt,
    asks: (id) => !!server.sessions.get(id)?.screenBlocked || !!rt.deps.dialog?.(id),
    modelLow: async (c, ws, agentId) => {
      const low = await rt.deps.modelLow?.(c);
      const agent = low ? await getAgent(agentId) : undefined;
      if (!agent) return undefined;
      // Nothing better to move to: the rest of this plan is still worth using.
      const pick = await rt.deps.pickCli(chatTask(ws, agent), agent);
      const endpoints = await readCustomModelHosts(getDataDir()).catch(() => []);
      return 'hold' in pick || isFreeCloudChoice(pick, endpoints) ? undefined : low;
    },
    bench: rt.deps.bench,
    stopSession: rt.deps.stopSession,
    pulse: (id) => rt.pulseOf(id),
    taskActivity: (task) => taskActivity(task, rt.deps),
    cancelTask: (id) => cancelTask(id, ORG_ROOT, rt.deps),
    delegateStep: async (ws, step) => {
      // Each step gets its own worktree, merged before the next one starts.
      if (!ws.caseName || !(await repositoryOfCase(ws.caseName)))
        throw new Error('the project folder is not a git repository');
      return (await delegate({ ...step, caseName: ws.caseName }, rt.deps)).task.id;
    },
    sendBack: (id, reason, waitFor) => rejectTask(id, BY_SERVER, reason, rt.deps, false, waitFor),
    accept: (id, note) => acceptTask(id, BY_SERVER, note, rt.deps),
    mergeWorktree: async (task) => rt.deps.mergeWorktree?.(task),
    denyPrompt: async (item) =>
      (await answerApprovalItem(server as unknown as SessionPort, item, { action: 'deny' })).ok,
    broadcast: (ws, message) => server.broadcast(SseEvent.ChatMessage, { workspace: workspaceOfSpace(ws.id), message }),
    broadcastTyping: (event) =>
      server.broadcast(SseEvent.ChatTyping, { ...event, workspace: workspaceOfSpace(event.workspace) }),
    questionAnswered: (d) => server.broadcast(SseEvent.ApprovalResolved, { id: d.id, status: d.status }),
    online: (username) => server.sse.isUserConnected(username),
    approvalStillPending: (id) => Boolean(approvalInbox.getById(id)),
  });
  return chat;
}

/** Quota failover, orphan file clean-up and the optional idle session reaper. */
export function startChatTimers(server: Host, chat: ChatService): void {
  server.cleanup.setInterval(
    () =>
      void (async () => {
        const closed = await chat.closeQuiet();
        if (closed.length) console.log(`[chat] closed ${closed.length} session(s) nobody wrote to for two hours`);
        const open = (path: string) => [...server.sessions.values()].some((s) => s.workingDir.startsWith(path));
        for (const t of await emptyLeftovers(open)) {
          await server.app.inject({
            method: 'DELETE',
            url: `/api/cases/${encodeURIComponent(t.caseName!)}/worktrees/${encodeURIComponent(t.id)}?deleteBranch=true`,
            headers: internalAuthHeaders(),
          });
          console.log(`[agents] removed the empty worktree of ${t.id}`);
        }
      })().catch((e) => console.warn('[chat] clean-up:', e)),
    10 * 60_000,
    { description: 'Quiet chat sessions and empty worktrees' }
  );
  server.cleanup.setInterval(() => void chat.sendWaiting().catch(() => {}), 30_000, {
    description: 'chat messages waiting for a model',
  });
  // Watch all active chat/Lead/DM agent sessions for quota hits on the same 15s cadence
  // as delegated task workers so ANY agent (not just delegated workers) fails over automatically.
  server.cleanup.setInterval(
    () => {
      if (!readDaemonConfig().quotaFailover.enabled) return;
      const startedAt = Date.now();
      void chat
        .checkLimitFallbacks()
        .then((switched) => {
          if (switched.length > 0) {
            recordDaemonRun({
              daemon: 'quotaFailover',
              at: Date.now(),
              status: 'success',
              modelUsed: 'system (failover watcher)',
              summary: `Auto-failed over ${switched.length} session(s): ${switched.join(', ')}.`,
              outputPaths: ['conclavehub.db (quota)'],
              durationMs: Date.now() - startedAt,
            });
          }
        })
        .catch(() => {});
    },
    15_000,
    {
      description: 'Chat/Lead quota failover watcher',
    }
  );
  const bootResumeTimer = setTimeout(() => {
    void chat.resumeStalledWorkflows().catch(() => {});
  }, 8_000);
  bootResumeTimer.unref();
  server.cleanup.setInterval(
    () => {
      void chat.resumeStalledWorkflows().catch(() => {});
    },
    60_000,
    {
      description: 'Stalled Lead workflow auto-resume',
    }
  );
  const sweepOrphans = async () => {
    const all = await listWorkspaces().catch(() => []);
    for (const ws of all) {
      await sweepOrphanChatFiles(peopleDmFiles(), peopleDmSpace(ws.id)).catch(() => {});
      if (ws.host && ws.host !== 'local') continue;
      const folder = await resolveCasePath(ws.caseName).catch(() => '');
      if (folder) await sweepOrphanChatFiles(folder, ws.id).catch(() => {});
    }
  };
  server.cleanup.setInterval(() => void sweepOrphans(), 6 * 3600_000, {
    description: 'Orphan chat-file GC',
  });
  const idleTtlMin = Number(process.env.CONCLAVEHUB_IDLE_SESSION_TTL_MIN || 0);
  if (Number.isFinite(idleTtlMin) && idleTtlMin > 0) {
    const idleTtlMs = idleTtlMin * 60_000;
    server.cleanup.setInterval(
      () => {
        const cutoff = Date.now() - idleTtlMs;
        for (const [sid, s] of server.sessions) {
          if (s.isWorking || server.respawnControllers.has(sid)) continue;
          if (s.lastActivityAt < cutoff) {
            void server.cleanupSession(sid, true, 'idle_timeout').catch(() => {});
          }
        }
      },
      5 * 60_000,
      { description: 'Idle session reaper' }
    );
  }
}
