/**
 * @fileoverview What an agent calls for itself: read, post, plan with the team, and wait for workers.
 */
import { isPeopleDm } from '../../../agents/chat-access.js';
import { z } from 'zod';
import {
  channelLastTs,
  dmChannel,
  findMessage,
  LeadWorkflowAnswerSchema,
  LeadWorkflowSchema,
  MAX_MESSAGE_CHARS,
  MESSAGE_ID_PATTERN,
  parseSearchQuery,
  readThread,
  searchMessages,
} from '../../../agents/chat-store.js';
import { type FastifyInstance, type FastifyRequest } from 'fastify';
import { resolveCaller } from '../agent-knowledge-routes.js';
import { AGENT_ID_PATTERN, agentForSession, AgentStoreError, getAgent } from '../../../agents/agent-store.js';
import { withoutSensitive } from '../../../agents/sensitive-data.js';
import { listWorkspaces, orgForCase, workspaceForCase } from '../../../agents/workspace-store.js';
import { agentErrorReply, agentGate } from '../agent-routes.js';
import { listTasks, taskForWorker, TERMINAL } from '../../../agents/task-store.js';
import { cancelScheduled, MAX_SCHEDULED, scheduledFor, schedulePost } from '../../../agents/scheduled-posts.js';
import { asker, humanOnly } from '../agent-org-routes.js';
import { delegatesOf, ORG_ROOT, reportsOf } from '../../../agents/org-store.js';
import { attachChatFiles, chatFileInfo, chatFileMime, saveChatFile } from '../../../agents/chat-files.js';
import { getAuthUser } from '../../route-helpers.js';
import { roleCatalog } from '../../../agents/roles.js';
import { getCli } from '../../../config/cli-registry/registry.js';
import { toolGroupsOf } from '../../../mcp/tool-definitions.js';
import { isToolAllowedInStage } from '../../../agents/sop-stage-tools.js';
import { recordSopViolation } from '../../../agents/sop-telemetry.js';
import { approvalInbox } from '../../approval-inbox.js';
import { type ChatService } from '../../chat-service.js';
import {
  channelParam,
  chatGate,
  messageParams,
  PostSchema,
  roomOf,
  type WorkerPromptAnswerer,
  workspace,
  workspaceFolder,
} from './shared.js';

/** Where an agent may write: never between two people. */
const agentChannel = channelParam.refine((ch) => !isPeopleDm(ch), 'No such channel');

const AgentPostSchema = PostSchema.omit({ files: true, priority: true, requestAck: true, oneAgent: true, at: true })
  .extend({
    channel: agentChannel,
    // A worker may name its task's #agent-chat thread by the task id.
    thread: z.union([z.string().regex(MESSAGE_ID_PATTERN), z.string().regex(/^t-[a-z0-9-]{8,40}$/)]).optional(),
    discussionTurn: z.string().min(1).max(120).optional(),
    /** Files the agent hands over with the message (post_message `attachments`), base64; chat file types only. */
    attachments: z
      .array(z.object({ name: z.string().min(1).max(120), data: z.string().max(14_000_000) }).strict())
      .max(4)
      .optional(),
    leadWorkflow: LeadWorkflowSchema.optional(),
  })
  .strict();

const AgentEditSchema = z
  .object({
    channel: agentChannel,
    text: z.string().min(1).max(MAX_MESSAGE_CHARS).optional(),
    leadWorkflow: LeadWorkflowSchema.optional(),
    completeWorkflow: z.boolean().optional(),
    startResearch: z.boolean().optional(),
    checklistDone: z.array(z.string().min(1).max(40)).max(20).optional(),
    checklistUndone: z.array(z.string().min(1).max(40)).max(20).optional(),
  })
  .strict()
  .refine(
    (b) =>
      b.text !== undefined ||
      b.leadWorkflow !== undefined ||
      b.completeWorkflow === true ||
      b.startResearch === true ||
      (b.checklistDone?.length ?? 0) > 0 ||
      (b.checklistUndone?.length ?? 0) > 0,
    'Provide text, leadWorkflow, completeWorkflow, startResearch, checklistDone, or checklistUndone'
  );

const WorkflowRespondSchema = z
  .object({
    action: z.enum(['answer', 'skip', 'approve', 'revise', 'toggle_auto_approve', 'write_tests']),
    note: z.string().max(4000).optional(),
    answers: z.record(z.string().max(40), LeadWorkflowAnswerSchema).optional(),
    autoApprove: z.boolean().optional(),
  })
  .strict();

const TeamPlanningSchema = z
  .object({
    channel: agentChannel,
    thread: z.string().regex(MESSAGE_ID_PATTERN),
    messageId: z.string().regex(MESSAGE_ID_PATTERN),
    title: z.string().min(1).max(200),
    goalContext: z.string().min(1).max(6000),
    participants: z.array(z.string().max(80)).max(50).optional(),
    maxRounds: z.number().int().min(1).max(3).optional(),
  })
  .strict();

const MAX_REMIND_AHEAD_MS = 365 * 24 * 3600_000;

const AnswerWorkerPromptSchema = z
  .object({
    approvalId: z.string().min(1).max(120),
    action: z.enum(['approve', 'deny', 'option']).optional(),
    optionIndex: z.number().int().min(1).max(20).optional(),
    escalateToHuman: z.boolean().optional(),
    reason: z.string().max(500).optional(),
  })
  .strict();

// Personal assistant (BRAINSTORM X point 5, phase 1). The user grants it per agent; a sensitive workspace is
// never among what it reads, unless it works in that one.
const assistant = async (req: FastifyRequest) => {
  const c = await resolveCaller(req, 'self');
  if (c.freeTier) {
    throw new AgentStoreError('Free-tier agents are workers only and cannot be a Personal assistant', 'forbidden');
  }
  if (!c.agent.permissions.assistant)
    throw new AgentStoreError('The user has not made you a personal assistant (agent profile)', 'forbidden');
  return {
    agent: c.agent,
    caseName: c.caseName,
    workspaces: await withoutSensitive(await listWorkspaces(), c.caseName),
  };
};

const reminderUser = (agentId: string) => `agent:${agentId}`;

export function registerAgentSelfRoutes(
  app: FastifyInstance,
  chat: ChatService,
  answerWorkerPrompt: WorkerPromptAnswerer | undefined
): void {
  app.get('/api/agents/self/workspaces', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const { agent, workspaces } = await assistant(req);
      const tasks = await listTasks();
      const items = await Promise.all(
        workspaces.map(async (ws) => ({
          id: ws.id,
          name: ws.name,
          lastMessage: await channelLastTs(ws.id),
          openTasks: tasks
            .filter((t) => t.caseName === ws.caseName && !TERMINAL.has(t.state))
            .slice(0, 30)
            .map((t) => ({ id: t.id, title: t.title, to: t.to, state: t.state, reason: t.reason })),
          closedThisWeek: tasks
            .filter((t) => t.caseName === ws.caseName && (t.endedAt ?? 0) > Date.now() - 7 * 24 * 3600_000)
            .slice(0, 30)
            .map((t) => ({ id: t.id, title: t.title, to: t.to, state: t.state })),
        }))
      );
      const reminders = scheduledFor(reminderUser(agent.id)).map((p) => ({ id: p.id, text: p.text, at: p.at }));
      return { success: true, data: { workspaces: items, reminders, now: Date.now() } };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get<{ Querystring: { q?: string } }>('/api/agents/self/workspaces/search', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const { workspaces } = await assistant(req);
      const p = parseSearchQuery(
        z
          .string()
          .min(1)
          .max(200)
          .parse(req.query.q ?? '')
      );
      const hits = await Promise.all(
        workspaces.map(async (ws) =>
          (await searchMessages(ws.id, p.words, 20, { from: p.from, in: p.in, after: p.after, before: p.before })).map(
            (m) => ({
              workspace: ws.name,
              channel: m.channel,
              from: m.author.name,
              at: m.ts,
              text: m.text.slice(0, 600),
            })
          )
        )
      );
      const data = hits
        .flat()
        .sort((a, b) => b.at - a.at)
        .slice(0, 30);
      return { success: true, data };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post('/api/agents/self/reminders', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const { agent, caseName } = await assistant(req);
      const ws = await workspaceForCase(caseName);
      if (!ws?.agents.includes(agent.id))
        throw new AgentStoreError('A reminder needs a workspace you are a member of', 'invalid');
      const b = z
        .object({ text: z.string().trim().min(1).max(500), at: z.number().int() })
        .strict()
        .parse(req.body ?? {});
      const ahead = b.at - Date.now();
      if (ahead <= 0 || ahead > MAX_REMIND_AHEAD_MS)
        throw new AgentStoreError('A reminder is set for a time in the next 365 days', 'invalid');
      const user = reminderUser(agent.id);
      if (scheduledFor(user).length >= MAX_SCHEDULED)
        throw new AgentStoreError(`At most ${MAX_SCHEDULED} reminders`, 'refused');
      const r = schedulePost({
        user,
        ws: ws.id,
        channel: dmChannel(agent.id),
        text: `Reminder: ${b.text}`,
        author: { kind: 'agent', id: agent.id, name: agent.name },
        at: b.at,
      });
      reply.code(201);
      return { success: true, data: { id: r.id, at: r.at } };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.delete<{ Params: { rid: string } }>('/api/agents/self/reminders/:rid', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const { agent } = await assistant(req);
      if (!cancelScheduled(reminderUser(agent.id), req.params.rid))
        throw new AgentStoreError('No such reminder', 'not_found');
      return { success: true, data: { cancelled: req.params.rid } };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post('/api/agents/self/post', { bodyLimit: 60 * 1024 * 1024 }, async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const who = await asker(req);
      if (who.id === ORG_ROOT)
        throw new AgentStoreError('"self" needs the X-ConclaveHub-Parent-Session header', 'invalid');
      const ws = await workspaceForCase(who.caseName);
      if (!ws)
        throw new AgentStoreError('This session is not in a workspace, so there is no chat to post in', 'invalid');
      if (!ws.agents.includes(who.id)) throw new AgentStoreError('You are not a member of this workspace', 'forbidden');
      const body = AgentPostSchema.parse(req.body ?? {});
      if (body.channel.startsWith('dm-') && body.channel !== `dm-${who.id}`)
        throw new AgentStoreError('You can only post in your own DM with the user', 'forbidden');
      const agent = await getAgent(who.id);
      const { attachments, ...post } = body;
      const files = [];
      if (attachments?.length) {
        const folder = await workspaceFolder(ws);
        // saveChatFile keeps only the chat's file types and checks that the bytes match the name.
        for (const img of attachments) {
          const n = await saveChatFile(folder, img.name, Buffer.from(img.data, 'base64'), Date.now(), {
            ws: ws.id,
            uploader: who.id,
          });
          const info = await chatFileInfo(folder, n);
          if (!info) throw new AgentStoreError(`Could not keep ${img.name}`, 'refused');
          files.push({
            name: img.name,
            path: info.relPath,
            size: info.size,
            mime: chatFileMime(n),
            stored: n,
            ...(info.width ? { width: info.width } : {}),
            ...(info.height ? { height: info.height } : {}),
          });
        }
      }
      const msg = await chat.postAgent(
        ws,
        { id: who.id, name: agent?.name ?? who.id, sessionId: who.sessionId },
        { ...post, ...(files.length ? { files: files.map(({ stored, ...f }) => f) } : {}) }
      );
      if (files.length)
        attachChatFiles(
          ws.id,
          msg.channel,
          msg.id,
          files.map((f) => f.stored)
        );
      reply.code(201);
      return { success: true, data: { id: msg.id, channel: msg.channel, thread: msg.thread } };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.patch<{ Params: { mid: string } }>('/api/agents/self/messages/:mid', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const who = await asker(req);
      if (who.id === ORG_ROOT)
        throw new AgentStoreError('"self" needs the X-ConclaveHub-Parent-Session header', 'invalid');
      const ws = await workspaceForCase(who.caseName);
      if (!ws) throw new AgentStoreError('This session is not in a workspace', 'invalid');
      if (!MESSAGE_ID_PATTERN.test(req.params.mid)) throw new AgentStoreError('Invalid message id', 'invalid');
      const body = AgentEditSchema.parse(req.body ?? {});
      const agent = await getAgent(who.id);
      const updated = await chat.editAgentMessage(
        ws,
        { id: who.id, name: agent?.name ?? who.id },
        {
          channel: body.channel,
          messageId: req.params.mid,
          text: body.text,
          leadWorkflow: body.leadWorkflow,
          completeWorkflow: body.completeWorkflow,
          startResearch: body.startResearch,
          checklistDone: body.checklistDone,
          checklistUndone: body.checklistUndone,
        }
      );
      return { success: true, data: updated };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post<{ Params: { id: string; ch: string; mid: string } }>(
    '/api/workspaces/:id/channels/:ch/messages/:mid/workflow',
    async (req, reply) => {
      if (!chatGate(req, reply)) return;
      try {
        humanOnly(req, 'responds to a Lead workflow');
        const ws = await workspace(req.params.id);
        const { ch, mid } = messageParams(req);
        const body = WorkflowRespondSchema.parse(req.body ?? {});
        const authUser = getAuthUser(req);
        const actor = { id: authUser.username, name: authUser.username };
        const updated = await chat.respondLeadWorkflow(ws, actor, {
          channel: ch,
          messageId: mid,
          action: body.action,
          answers: body.answers,
          autoApprove: body.autoApprove,
          note: body.note,
        });
        return { success: true, data: updated };
      } catch (err) {
        return agentErrorReply(reply, err);
      }
    }
  );

  /** What this session's agent is, so its MCP server lists only the tools that role uses (mcp-server.ts). */
  app.get('/api/agents/self/tool-profile', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const who = await asker(req);
      if (who.id === ORG_ROOT)
        throw new AgentStoreError('"self" needs the X-ConclaveHub-Parent-Session header', 'invalid');
      const [agent, ws, org, session] = await Promise.all([
        getAgent(who.id),
        workspaceForCase(who.caseName),
        orgForCase(who.caseName).catch(() => undefined),
        who.sessionId ? agentForSession(who.sessionId) : undefined,
      ]);
      const assistant = agent?.permissions?.assistant === true;
      const lead = ws?.lead === who.id || (!!org && reportsOf(org, who.id).length > 0);
      const groups = toolGroupsOf({
        roleId: agent?.roleId,
        roleGroup: roleCatalog().get(agent?.roleId ?? '')?.group,
        lead,
        delegates: !!org && delegatesOf(org, who.id).length > 0,
        reviewsInline:
          agent?.review.timing !== 'off' &&
          !getCli(agent?.review.cli ?? session?.mode ?? '')?.capabilities.review?.oneShot,
      });
      return {
        success: true,
        data: { role: assistant ? 'assistant' : lead ? 'lead' : ws ? 'member' : 'solo', groups },
      };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post('/api/agents/self/team-planning', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const who = await asker(req);
      if (who.id === ORG_ROOT)
        throw new AgentStoreError('"self" needs the X-ConclaveHub-Parent-Session header', 'invalid');
      const ws = await workspaceForCase(who.caseName);
      if (!ws) throw new AgentStoreError('This session is not in a workspace', 'invalid');
      const body = TeamPlanningSchema.parse(req.body ?? {});
      const existing = await findMessage(ws.id, body.channel, body.messageId);
      if (
        existing?.leadWorkflow &&
        !isToolAllowedInStage(
          'lead_start_team_planning',
          existing.leadWorkflow.stage,
          existing.leadWorkflow.workflowMode
        )
      ) {
        recordSopViolation({
          code: 'WRONG_STAGE',
          workspaceId: ws.id,
          agentId: who.id,
          stage: existing.leadWorkflow.stage,
          detail: `Attempted lead_start_team_planning while stage=${existing.leadWorkflow.stage}`,
        });
        throw new AgentStoreError(
          `[WRONG_STAGE] currentStage="${existing.leadWorkflow.stage}". Cannot run lead_start_team_planning in this stage.`,
          'conflict'
        );
      }
      const agent = await getAgent(who.id);
      const data = await chat.startTeamPlanning(ws, { id: who.id, name: agent?.name ?? who.id }, body);
      reply.code(201);
      return { success: true, data };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post('/api/agents/self/sync-workers', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const who = await asker(req);
      if (who.id === ORG_ROOT)
        throw new AgentStoreError('"self" needs the X-ConclaveHub-Parent-Session header', 'invalid');
      const ws = await workspaceForCase(who.caseName);
      if (!ws) throw new AgentStoreError('This session is not in a workspace', 'invalid');
      const body = z
        .object({
          channel: agentChannel,
          thread: z.string().regex(MESSAGE_ID_PATTERN),
          topic: z.string().trim().min(1).max(400),
          workers: z.array(z.string().regex(AGENT_ID_PATTERN)).min(1).max(5),
          rounds: z.number().int().min(1).max(2).optional(),
        })
        .strict()
        .parse(req.body ?? {});
      const threadMsgs = await readThread(ws.id, body.channel, body.thread).catch(() => []);
      const wf = [...threadMsgs].reverse().find((m) => !m.deleted && Boolean(m.leadWorkflow))?.leadWorkflow;
      if (wf && !isToolAllowedInStage('lead_sync_workers', wf.stage, wf.workflowMode)) {
        recordSopViolation({
          code: 'WRONG_STAGE',
          workspaceId: ws.id,
          agentId: who.id,
          stage: wf.stage,
          detail: `Attempted lead_sync_workers while stage=${wf.stage}`,
        });
        throw new AgentStoreError(
          `[WRONG_STAGE] currentStage="${wf.stage}". lead_sync_workers is only allowed during goal/verifying.`,
          'conflict'
        );
      }
      const agent = await getAgent(who.id);
      const data = await chat.startBlockerHuddle(ws, { id: who.id, name: agent?.name ?? who.id }, body);
      reply.code(201);
      return { success: true, data };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post<{ Params: { id: string; ch: string } }>('/api/workspaces/:id/channels/:ch/typing', async (req, reply) => {
    if (!chatGate(req, reply)) return;
    try {
      humanOnly(req, 'sends typing state');
      const ch = channelParam.parse(req.params.ch);
      const ws = await roomOf(req, ch, true);
      const body = z
        .object({
          thread: z.string().regex(MESSAGE_ID_PATTERN).optional(),
          active: z.boolean().optional(),
        })
        .strict()
        .parse(req.body ?? {});
      const user = getAuthUser(req).username;
      const typers = chat.setTyping(
        ws,
        { id: user, name: user, kind: 'human' },
        { channel: ch, thread: body.thread },
        body.active ?? true
      );
      return { success: true, data: { typers } };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post('/api/agents/self/typing', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const who = await asker(req);
      if (who.id === ORG_ROOT)
        throw new AgentStoreError('"self" needs the X-ConclaveHub-Parent-Session header', 'invalid');
      const ws = await workspaceForCase(who.caseName);
      if (!ws) throw new AgentStoreError('This session is not in a workspace', 'invalid');
      const body = z
        .object({
          channel: agentChannel,
          thread: z.string().regex(MESSAGE_ID_PATTERN).optional(),
          active: z.boolean().optional(),
        })
        .strict()
        .parse(req.body ?? {});
      const agent = await getAgent(who.id);
      const typers = chat.setTyping(
        ws,
        { id: who.id, name: agent?.name ?? who.id, kind: 'agent' },
        { channel: body.channel, thread: body.thread },
        body.active ?? true
      );
      return { success: true, data: { typers } };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post('/api/agents/self/answer-worker-prompt', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const who = await asker(req);
      if (who.id === ORG_ROOT)
        throw new AgentStoreError('"self" needs the X-ConclaveHub-Parent-Session header', 'invalid');
      const ws = await workspaceForCase(who.caseName);
      if (!ws) throw new AgentStoreError('This session is not in a workspace', 'invalid');
      if (ws.lead !== who.id) {
        throw new AgentStoreError('Only the workspace Lead can answer worker prompts', 'forbidden');
      }
      const body = AnswerWorkerPromptSchema.parse(req.body ?? {});
      const item = approvalInbox.getById(body.approvalId);
      if (!item) {
        throw new AgentStoreError('Approval not found or no longer pending', 'not_found');
      }
      const task = await taskForWorker(item.sessionId);
      if (
        !task ||
        (task.origin?.workspace && task.origin.workspace !== ws.id) ||
        (!task.origin?.workspace && task.caseName !== ws.caseName)
      ) {
        throw new AgentStoreError('Approval does not belong to a running worker in this workspace', 'forbidden');
      }
      if (body.escalateToHuman) {
        chat.clearWorkerPromptTimer(item.id);
        if (task.origin) {
          const agent = await getAgent(who.id);
          const reasonLine = body.reason?.trim() ? `\nReason: ${body.reason.trim()}` : '';
          await chat.postAgent(
            ws,
            { id: who.id, name: agent?.name ?? who.id },
            {
              channel: task.origin.channel,
              thread: task.origin.thread,
              text: `Worker **@${task.to}** is paused on a CLI prompt that needs your decision.${reasonLine}`,
            }
          );
        }
        return { success: true, data: { escalated: true, approvalId: item.id, sessionId: item.sessionId } };
      }
      if (!body.action) {
        throw new AgentStoreError('Provide action (approve|deny|option) or escalateToHuman: true', 'invalid');
      }
      if (!answerWorkerPrompt) {
        throw new AgentStoreError('Worker prompt answering is unavailable', 'invalid');
      }
      const res = await answerWorkerPrompt(item, { action: body.action, option: body.optionIndex });
      if (!res.ok) {
        const status = res.code === 'CONFLICT' ? 409 : res.code === 'NOT_FOUND' ? 404 : 400;
        return reply.code(status).send({ success: false, error: res.error });
      }
      chat.clearWorkerPromptTimer(item.id);
      return {
        success: true,
        data: {
          answered: true,
          approvalId: item.id,
          sessionId: item.sessionId,
          action: body.action,
          ...(body.optionIndex !== undefined ? { optionIndex: body.optionIndex } : {}),
        },
      };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });
}
