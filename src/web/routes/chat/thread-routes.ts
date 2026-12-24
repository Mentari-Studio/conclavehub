/**
 * @fileoverview Threads: token limits, summary and agent discussions.
 */
import { type FastifyInstance, type FastifyRequest } from 'fastify';
import { type Workspace } from '../../../agents/workspace-store.js';
import { z } from 'zod';
import { MESSAGE_ID_PATTERN, readThread } from '../../../agents/chat-store.js';
import { AGENT_ID_PATTERN, AgentStoreError, getAgent } from '../../../agents/agent-store.js';
import { humanOnly } from '../agent-org-routes.js';
import { setThreadTokenLimit, threadTokens } from '../../../agents/thread-tokens.js';
import { agentErrorReply } from '../agent-routes.js';
import { getAuthUser, isAdmin } from '../../route-helpers.js';
import { listTasks, type TaskOrigin } from '../../../agents/task-store.js';
import { buildThreadGoalSummary, type ChatService } from '../../chat-service.js';
import { goalWeeklyQuota } from '../../../agents/goal-weekly-quota.js';
import { channelParam, chatGate, mayWakeAgents, workspace } from './shared.js';

// Discuss in a thread (Live Room phase 6, thread-discussion.ts): agents take turns, the engine decides who speaks.
type D = { Params: { id: string; ch: string; root: string } };

const discussionAt = (req: FastifyRequest<D>, ws: Workspace) => ({
  workspace: ws.id,
  channel: channelParam.parse(req.params.ch),
  thread: z.string().regex(MESSAGE_ID_PATTERN).parse(req.params.root),
});

async function tokenThread(req: FastifyRequest<D>) {
  const origin = discussionAt(req, await workspace(req.params.id));
  if (!(await readThread(origin.workspace, origin.channel, origin.thread)).length)
    throw new AgentStoreError('Thread not found', 'not_found');
  return origin;
}

const tokenPath = '/api/workspaces/:id/channels/:ch/threads/:root/token-budget';

export function registerThreadRoutes(
  app: FastifyInstance,
  chat: ChatService,
  tokenLimitChanged: ((origin: TaskOrigin, crossed: boolean) => Promise<void>) | undefined
): void {
  app.get<D>(tokenPath, async (req, reply) => {
    if (!chatGate(req, reply)) return;
    try {
      humanOnly(req, 'reads thread token usage');
      return { success: true, data: threadTokens(await tokenThread(req)) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.put<D>(tokenPath, async (req, reply) => {
    if (!chatGate(req, reply)) return;
    try {
      humanOnly(req, 'sets a thread token limit');
      if (!isAdmin(req)) throw new AgentStoreError('Only an admin can set a thread token limit', 'forbidden');
      const { limit } = z
        .object({ limit: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).nullable() })
        .strict()
        .parse(req.body);
      const origin = await tokenThread(req);
      const { crossed, ...usage } = setThreadTokenLimit(origin, limit);
      void tokenLimitChanged?.(origin, crossed).catch((error) => req.log.warn(error, 'thread token limit update'));
      return { success: true, data: usage };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get<D>('/api/workspaces/:id/channels/:ch/threads/:root/summary', async (req, reply) => {
    if (!chatGate(req, reply)) return;
    try {
      humanOnly(req, 'reads thread goal summary');
      const ws = await workspace(req.params.id);
      const origin = discussionAt(req, ws);
      const threadMsgs = await readThread(origin.workspace, origin.channel, origin.thread);
      if (!threadMsgs.length) throw new AgentStoreError('Thread not found', 'not_found');
      const tasks = (await listTasks()).filter(
        (t) =>
          t.origin?.workspace === origin.workspace &&
          t.origin.channel === origin.channel &&
          t.origin.thread === origin.thread
      );
      const budget = threadTokens(origin);
      const agentIds = new Set<string>([
        ...ws.agents,
        ...tasks.map((t) => t.to),
        ...tasks.map((t) => t.from).filter((id) => id !== 'human'),
      ]);
      const agentsById = new Map<string, { name: string; role?: string }>();
      for (const aid of agentIds) {
        const prof = await getAgent(aid);
        if (prof) agentsById.set(aid, { name: prof.name, role: prof.role });
      }
      const goal = [...threadMsgs].reverse().find((m) => !m.deleted && m.leadWorkflow);
      return {
        success: true,
        data: {
          ...buildThreadGoalSummary({ threadMsgs, tasks, totalTokens: budget.tokens, agentsById }),
          ...(isAdmin(req) && goal?.leadWorkflow?.stage === 'completed'
            ? { weeklyQuota: goalWeeklyQuota(ws.id, origin.channel, goal.id) }
            : {}),
        },
      };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  const DiscussSchema = z
    .object({
      topic: z.string().trim().min(1).max(500),
      participants: z.array(z.string().regex(AGENT_ID_PATTERN)).min(2).max(6),
      rounds: z.number().int().min(1).max(3),
    })
    .strict();

  app.get<D>('/api/workspaces/:id/channels/:ch/threads/:root/discussion', async (req, reply) => {
    if (!chatGate(req, reply)) return;
    try {
      const ws = await workspace(req.params.id);
      return { success: true, data: chat.discussion(discussionAt(req, ws)) ?? null };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post<D>('/api/workspaces/:id/channels/:ch/threads/:root/discussion', async (req, reply) => {
    if (!chatGate(req, reply)) return;
    try {
      humanOnly(req, 'starts a discussion');
      const ws = await workspace(req.params.id);
      if (!(await mayWakeAgents(ws, getAuthUser(req).username, isAdmin(req))))
        throw new AgentStoreError('Only an admin can start agents talking here', 'forbidden');
      const at = discussionAt(req, ws);
      if (at.channel.startsWith('dm-')) throw new AgentStoreError('Discuss works in a channel thread', 'invalid');
      const body = DiscussSchema.parse(req.body ?? {});
      try {
        return { success: true, data: await chat.startDiscussion(ws, { ...at, ...body }) };
      } catch (e) {
        throw new AgentStoreError((e as Error).message, 'refused');
      }
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post<D>('/api/workspaces/:id/channels/:ch/threads/:root/discussion/stop', async (req, reply) => {
    if (!chatGate(req, reply)) return;
    try {
      humanOnly(req, 'stops a discussion');
      const ws = await workspace(req.params.id);
      return { success: true, data: (await chat.stopDiscussion(ws, discussionAt(req, ws))) ?? null };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });
}
