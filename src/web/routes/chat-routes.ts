/**
 * @fileoverview ConclaveHub chat routes (BRAINSTORM L step 4). Admin-only in multi-user mode, like every
 * agent route (`agentGate`). The user reads and posts; an agent posts only through
 * `/api/agents/self/post` (its `post_message` tool), into the workspace whose main folder its session
 * runs in.
 *
 * - GET  /api/workspaces/:id/channels                      channels + DMs
 * - POST /api/workspaces/:id/channels                      { id, topic? } (user)
 * - GET  /api/workspaces/:id/channels/:ch/messages         ?before=&limit= | ?thread=<root id>
 * - POST /api/workspaces/:id/channels/:ch/messages         { text, thread? } (user; delivered to agents)
 * - GET  /api/workspaces/:id/agents/:agentId/session      { sessionId?, alive, working } (agent panel)
 * - POST /api/workspaces/:id/files                         multipart `file` (user) -> { name }
 * - GET  /api/workspaces/:id/files/:name                   the stored file (images inline, else download)
 * - POST /api/agents/self/post                             { channel, thread?, text } (agent)
 * - GET  /api/agents/self/workspaces                       a personal assistant: every workspace it may read
 * - GET  /api/agents/self/workspaces/search?q=             ... messages across them
 * - POST /api/agents/self/reminders { text, at }           ... posted in its DM at that time; DELETE /:rid
 * - POST  /api/workspaces/:id/channels/:ch/messages/:mid/reactions  { emoji } toggles the user's reaction
 * - PATCH /api/workspaces/:id/channels/:ch/messages/:mid            { text? (own messages), pinned? }
 * - GET   /api/workspaces/:id/channels/:ch/pins                     pinned messages
 * - GET   /api/workspaces/:id/search?q=                             full-text search, newest first
 * - GET   /api/workspaces/:id/agents/status                         { [agentId]: { alive, working } }
 * - GET   /api/reads                                                the user's read marks { [ws]: { [ch]: ts } }
 * - PUT   /api/workspaces/:id/reads                                 { channel, ts } moves the mark forward;
 *                                                                   `chat:read` tells the user's other devices
 * - GET   /api/workspaces/:id/replies?limit=                        others' replies in the user's threads
 * A changed message is re-sent on the `chat:message` event; the page replaces it by id.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { threadTokens, setThreadTokenLimit } from '../../agents/thread-tokens.js';
import { goalWeeklyQuota } from '../../agents/goal-weekly-quota.js';
import type { TaskOrigin } from '../../agents/task-store.js';
import { AGENT_ID_PATTERN, AgentStoreError, getAgent } from '../../agents/agent-store.js';
import { isToolAllowedInStage } from '../../agents/sop-stage-tools.js';
import { recordSopViolation } from '../../agents/sop-telemetry.js';
import { recordFlightEvent } from '../../agents/flight-recorder.js';
import { MAX_SCHEDULED, cancelScheduled, schedulePost, scheduledFor, takeDue } from '../../agents/scheduled-posts.js';
import {
  LeadWorkflowAnswerSchema,
  LeadWorkflowSchema,
  MAX_MESSAGE_CHARS,
  MESSAGE_ID_PATTERN,
  ONE_EMOJI,
  channelLastTs,
  dmChannel,
  editText,
  findMessage,
  mentionCount,
  mentionsOf,
  pinnedMessages,
  readChannel,
  readThread,
  repliesForUser,
  searchMessages,
  threadsForUser,
  parseSearchQuery,
  toggleAck,
  toggleReaction,
  tombstone,
  updateMessage,
} from '../../agents/chat-store.js';
import { withoutSensitive } from '../../agents/sensitive-data.js';
import { TERMINAL, listTasks, runningWorkers, taskForWorker } from '../../agents/task-store.js';
import { approvalInbox, type ApprovalItem } from '../approval-inbox.js';
import { ORG_ROOT, reportsOf } from '../../agents/org-store.js';
import {
  CHANNEL_ID_PATTERN,
  DISCUSSION_CHANNEL,
  TASK_CHANNEL,
  getWorkspace,
  orgForCase,
  listWorkspaces,
  updateWorkspace,
  workspaceForCase,
  type Workspace,
} from '../../agents/workspace-store.js';
import { buildThreadGoalSummary, type ChatService } from '../chat-service.js';
import {
  CHAT_FILE_NAME,
  MAX_CHAT_FILE_BYTES,
  attachChatFiles,
  chatFileInfo,
  chatFileMime,
  isChatImage,
  listWorkspaceFiles,
  readChatFile,
  saveChatFile,
  getChatFileMeta,
} from '../../agents/chat-files.js';
import {
  addCustomEmoji,
  CUSTOM_EMOJI_NAME,
  CUSTOM_EMOJI_REACTION,
  deleteCustomEmoji,
  hasCustomEmoji,
  listCustomEmoji,
  MAX_CUSTOM_EMOJI_BYTES,
  readCustomEmoji,
} from '../../agents/custom-emoji.js';
import { probePathKind } from '../../utils/bounded-path-probe.js';
import { resolveCasePath } from './case-routes.js';
import { getProfile } from '../conclavehub-profile.js';
import { getAuthUser, isAdmin, requireAdmin } from '../route-helpers.js';
import { isMultiUserMode } from '../../config/multiuser.js';
import { findUser } from '../../user-store.js';
import {
  canSeeChannel,
  isWorkspaceGuest,
  isWorkspaceMember,
  privateChannels,
  registerChatAccessRoutes,
} from '../../agents/chat-access.js';
import {
  SavedRefSchema,
  UserStatusSchema,
  addReminder,
  announcement,
  liveStatus,
  prefsOf,
  removeReminder,
  setAnnouncement,
  setDraft,
  setFollow,
  setSaved,
  setSidebar,
  SidebarSchema,
  setTeamOrder,
  setUserStatus,
  NotifySchema,
  setNotify,
} from '../../agents/user-prefs.js';
import { linkPreview } from '../link-preview.js';
import {
  markChannelRead,
  markChannelUnread,
  markThreadsRead,
  readMarksOf,
  threadMarksOf,
} from '../../agents/read-marks.js';
import { agentErrorReply, agentGate } from './agent-routes.js';
import { asker, humanOnly } from './agent-org-routes.js';
import { resolveCaller } from './agent-knowledge-routes.js';

const channelParam = z.string().regex(/^[a-z0-9][a-z0-9-]{0,43}$/);
const PostSchema = z
  .object({
    text: z.string().max(MAX_MESSAGE_CHARS),
    thread: z.string().regex(MESSAGE_ID_PATTERN).optional(),
    /** Names returned by the upload route. */
    files: z.array(z.string().regex(CHAT_FILE_NAME)).max(10).optional(),
    priority: z.enum(['important', 'urgent']).optional(),
    requestAck: z.boolean().optional(),
    /** Optional client-generated idempotency key so retries never duplicate messages or agent runs. */
    clientMsgId: z.string().min(4).max(64).optional(),
    /** Schedule send: post it at this time instead of now (at most 30 days ahead). */
    at: z.number().int().positive().optional(),
  })
  .strict();
const AgentPostSchema = PostSchema.omit({ files: true, priority: true, requestAck: true, at: true })
  .extend({
    channel: channelParam,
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
    channel: channelParam,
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
    action: z.enum(['answer', 'skip', 'approve', 'revise', 'toggle_auto_approve']),
    answers: z.record(z.string().max(40), LeadWorkflowAnswerSchema).optional(),
    autoApprove: z.boolean().optional(),
    note: z.string().max(500).optional(),
  })
  .strict();

const TeamPlanningSchema = z
  .object({
    channel: channelParam,
    thread: z.string().regex(MESSAGE_ID_PATTERN),
    messageId: z.string().regex(MESSAGE_ID_PATTERN),
    title: z.string().min(1).max(200),
    goalContext: z.string().min(1).max(6000),
    participants: z.array(z.string().max(80)).max(50).optional(),
    maxRounds: z.number().int().min(1).max(3).optional(),
  })
  .strict();
const MAX_REMIND_AHEAD_MS = 365 * 24 * 3600_000;
const MAX_SCHEDULE_AHEAD_MS = 30 * 24 * 3600_000;
const ReactSchema = z
  .object({
    emoji: z
      .string()
      .max(34)
      .refine(
        (e) => ONE_EMOJI.test(e) || (CUSTOM_EMOJI_REACTION.test(e) && hasCustomEmoji(e.slice(1, -1))),
        'Not one emoji'
      ),
  })
  .strict();
const PatchSchema = z
  .object({ text: z.string().trim().min(1).max(MAX_MESSAGE_CHARS).optional(), pinned: z.boolean().optional() })
  .strict();
const NewChannelSchema = z
  .object({ id: z.string().regex(CHANNEL_ID_PATTERN), topic: z.string().max(200).default('') })
  .strict();

/** A workspace route: admins, and in multi-user mode the workspace's members (Pro, `chat-access.ts`). */
function chatGate(req: FastifyRequest, reply: FastifyReply): boolean {
  if (!isMultiUserMode() || isAdmin(req)) return true;
  const id = (req.params as { id?: string }).id;
  // An agent DM is the admin's own conversation: a member never opens one (see `visibleOnly`).
  const ch = (req.params as { ch?: string }).ch ?? (req.query as { channel?: string }).channel;
  if (ch?.startsWith('dm-')) return agentGate(req, reply);
  // A private channel (Pro) opens only for its members.
  if (req.authUser && id && isWorkspaceMember(req.authUser, id) && (!ch || canSeeChannel(req.authUser, id, ch)))
    return true;
  return agentGate(req, reply);
}

/**
 * What a member gets from a list: no agent DMs (the admin's) and no private channel they are not in (Pro).
 * Admins get it all.
 */
function visibleOnly<T>(req: FastifyRequest, wsId: string, list: T[], channelOf: (x: T) => string | undefined): T[] {
  if (!isMultiUserMode() || isAdmin(req)) return list;
  const viewer = getAuthUser(req);
  return list.filter((x) => {
    const ch = channelOf(x);
    return !ch || (!ch.startsWith('dm-') && canSeeChannel(viewer, wsId, ch));
  });
}

/**
 * May this caller read or attach chat file `name`? A member gets a file of this workspace that sits in a channel
 * they see, or one they uploaded and have not posted yet; never a file of an agent DM or a private channel.
 * Files from before the file table have no record and stay readable by name.
 */
/** Guests (Pro) only read and post in their channels. */
function noGuest(req: FastifyRequest, wsId: string, what: string): void {
  if (isMultiUserMode() && !isAdmin(req) && isWorkspaceGuest(getAuthUser(req).username, wsId))
    throw new AgentStoreError(`Guests cannot ${what}`, 'forbidden');
}

function mayUseFile(req: FastifyRequest, wsId: string, name: string): boolean {
  if (!isMultiUserMode() || isAdmin(req)) return true;
  const meta = getChatFileMeta(name);
  if (!meta) return true;
  if (meta.ws !== wsId) return false;
  const viewer = getAuthUser(req);
  if (!meta.msgId) return meta.uploader === viewer.username;
  return !meta.channel.startsWith('dm-') && canSeeChannel(viewer, wsId, meta.channel);
}

/** Channels of the workspace a member may not see: counted as muted so they add no badge. */
function hiddenChannels(req: FastifyRequest, ws: Workspace): string[] {
  if (!isMultiUserMode() || isAdmin(req)) return [];
  const viewer = getAuthUser(req);
  return ws.channels.filter((c) => !canSeeChannel(viewer, ws.id, c.id)).map((c) => c.id);
}

/** The caller's own state (`/api/me/*`, read marks, mentions, emoji to look at): any signed-in user. */
function userGate(req: FastifyRequest, reply: FastifyReply): boolean {
  return !isMultiUserMode() || !!req.authUser || agentGate(req, reply);
}

/**
 * The workspace's own folder, the one its agents work in (server.ts resolves it the same way). Never the
 * caller's: in multi-user mode that is their own case space, so a member's upload would miss the workspace.
 * The caller is already checked by chatGate; `caseName` is set by an admin, never by a member.
 */
const workspaceFolder = (ws: Workspace) => resolveCasePath(ws.caseName);

/**
 * Agents run on the admin's machine and AI accounts, so in multi-user mode only an admin's message wakes them,
 * unless an admin allowed members for this workspace (`membersWakeAgents`, owner decision 2026-12-10).
 */
async function mayWakeAgents(ws: Workspace, username: string, admin?: boolean): Promise<boolean> {
  if (!isMultiUserMode()) return true;
  if (isWorkspaceGuest(username, ws.id)) return false;
  if (ws.membersWakeAgents) return true;
  return admin ?? (await findUser(username))?.role === 'admin';
}

async function workspace(id: string): Promise<Workspace> {
  const ws = await getWorkspace(id);
  if (!ws) throw new AgentStoreError(`Workspace "${id}" not found`, 'not_found');
  return ws;
}

async function rejectFreeTierHistoryRead(req: FastifyRequest): Promise<void> {
  if (!req.headers['x-conclavehub-parent-session']) return;
  const c = await resolveCaller(req, 'self');
  if (c.freeTier) {
    throw new AgentStoreError(
      'Free-tier workers work from delegated tasks and threads, not whole channel history',
      'forbidden'
    );
  }
}

export type WorkerPromptAnswerer = (
  item: ApprovalItem,
  answer: { action: 'approve' | 'deny' | 'option'; option?: number }
) => Promise<
  { ok: true; data: { id: string; sessionId: string; action: string } } | { ok: false; code: string; error: string }
>;

const AnswerWorkerPromptSchema = z
  .object({
    approvalId: z.string().min(1).max(120),
    action: z.enum(['approve', 'deny', 'option']).optional(),
    optionIndex: z.number().int().min(1).max(20).optional(),
    escalateToHuman: z.boolean().optional(),
    reason: z.string().max(500).optional(),
  })
  .strict();

export function registerChatRoutes(
  app: FastifyInstance,
  chat: ChatService,
  broadcastRead: (e: { user: string; workspace: string; channel: string; ts: number }) => void = () => {},
  tokenLimitChanged?: (origin: TaskOrigin, crossed: boolean) => Promise<void>,
  answerWorkerPrompt?: WorkerPromptAnswerer
): void {
  type P = { Params: { id: string; ch?: string }; Querystring: { before?: string; limit?: string; thread?: string } };
  registerChatAccessRoutes(app, chat);

  // Read marks follow the user across devices (human decision 2026-12-01).
  app.get('/api/reads', async (req, reply) => {
    if (!userGate(req, reply)) return;
    return { success: true, data: readMarksOf(getAuthUser(req).username) };
  });

  app.put<P>('/api/workspaces/:id/reads', async (req, reply) => {
    if (!chatGate(req, reply)) return;
    try {
      humanOnly(req, 'marks messages read');
      const ws = await workspace(req.params.id);
      const b = z
        .object({ channel: channelParam, ts: z.number().int().positive(), unread: z.boolean().optional() })
        .strict()
        .parse(req.body ?? {});
      const user = getAuthUser(req).username;
      const marks = (b.unread ? markChannelUnread : markChannelRead)(user, ws.id, b.channel, b.ts);
      broadcastRead({ user, workspace: ws.id, channel: b.channel, ts: marks[b.channel] });
      return { success: true, data: marks };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  // Mattermost parity C8: the user's status, rail order, mention counts and Recent mentions; the banner.
  app.get('/api/me/prefs', async (req, reply) => {
    if (!userGate(req, reply)) return;
    return { success: true, data: prefsOf(getAuthUser(req).username) };
  });

  app.put('/api/me/status', async (req, reply) => {
    if (!userGate(req, reply)) return;
    try {
      humanOnly(req, 'sets a status');
      return { success: true, data: setUserStatus(getAuthUser(req).username, UserStatusSchema.parse(req.body ?? {})) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.put('/api/me/team-order', async (req, reply) => {
    if (!userGate(req, reply)) return;
    try {
      humanOnly(req, 'orders workspaces');
      const b = z
        .object({ order: z.array(z.string().min(1).max(80)).max(200) })
        .strict()
        .parse(req.body ?? {});
      return { success: true, data: setTeamOrder(getAuthUser(req).username, b.order) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get('/api/mentions', async (req, reply) => {
    if (!userGate(req, reply)) return;
    try {
      const user = getAuthUser(req).username;
      const marks = readMarksOf(user);
      const out: Record<string, number> = {};
      const sb = prefsOf(user).sidebar ?? {};
      for (const ws of await listWorkspaces()) {
        if (isMultiUserMode() && !isAdmin(req) && !isWorkspaceMember(getAuthUser(req), ws.id)) continue;
        out[ws.id] = await mentionCount(ws.id, user, marks[ws.id] ?? {}, [
          ...(sb[ws.id]?.muted ?? []),
          ...hiddenChannels(req, ws),
        ]);
      }
      return { success: true, data: out };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get<P>('/api/workspaces/:id/mentions', async (req, reply) => {
    if (!chatGate(req, reply)) return;
    try {
      const ws = await workspace(req.params.id);
      const limit = req.query.limit ? z.coerce.number().int().min(1).max(200).parse(req.query.limit) : 50;
      const list = await mentionsOf(ws.id, getAuthUser(req).username, limit);
      return { success: true, data: visibleOnly(req, ws.id, list, (m) => m.channel) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  // Mattermost parity C2: follow threads, saved messages and drafts per user, reminders, others' status.
  app.put('/api/me/follows', async (req, reply) => {
    if (!userGate(req, reply)) return;
    try {
      humanOnly(req, 'follows threads');
      const b = z
        .object({
          ws: z.string().min(1).max(80),
          thread: z.string().regex(MESSAGE_ID_PATTERN),
          follow: z.boolean().nullable(),
        })
        .strict()
        .parse(req.body ?? {});
      return { success: true, data: setFollow(getAuthUser(req).username, b.ws, b.thread, b.follow) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  // The user's sidebar of one workspace (favorites, muted, left, categories, sort, folded sections).
  app.put('/api/me/notify', async (req, reply) => {
    if (!userGate(req, reply)) return;
    try {
      humanOnly(req, 'sets notifications');
      return { success: true, data: setNotify(getAuthUser(req).username, NotifySchema.parse(req.body ?? {})) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.put('/api/me/sidebar', async (req, reply) => {
    if (!userGate(req, reply)) return;
    try {
      humanOnly(req, 'arranges the sidebar');
      const b = z
        .object({ ws: z.string().min(1).max(80), sidebar: SidebarSchema })
        .strict()
        .parse(req.body ?? {});
      return { success: true, data: setSidebar(getAuthUser(req).username, b.ws, b.sidebar) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.put('/api/me/saved', async (req, reply) => {
    if (!userGate(req, reply)) return;
    try {
      humanOnly(req, 'saves messages');
      const b = z
        .object({ ws: z.string().min(1).max(80), items: z.array(SavedRefSchema).max(200) })
        .strict()
        .parse(req.body ?? {});
      return { success: true, data: setSaved(getAuthUser(req).username, b.ws, b.items) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.put('/api/me/drafts', async (req, reply) => {
    if (!userGate(req, reply)) return;
    try {
      humanOnly(req, 'keeps drafts');
      const b = z
        .object({ key: z.string().min(1).max(200), text: z.string().max(MAX_MESSAGE_CHARS) })
        .strict()
        .parse(req.body ?? {});
      setDraft(getAuthUser(req).username, b.key, b.text);
      return { success: true };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  // Schedule send (C3): the user's waiting messages, and cancel one.
  app.get<{ Querystring: { ws?: string } }>('/api/me/scheduled', async (req, reply) => {
    if (!userGate(req, reply)) return;
    return { success: true, data: scheduledFor(getAuthUser(req).username, req.query.ws) };
  });
  app.delete<{ Params: { sid: string } }>('/api/me/scheduled/:sid', async (req, reply) => {
    if (!userGate(req, reply)) return;
    if (!cancelScheduled(getAuthUser(req).username, req.params.sid))
      return agentErrorReply(reply, new AgentStoreError('No such scheduled message', 'not_found'));
    return { success: true };
  });
  // Every 15 s: post what is due, as its author. A post whose channel or thread is gone is dropped.
  const tick = setInterval(() => {
    for (const p of takeDue())
      void getWorkspace(p.ws)
        .then(async (ws) =>
          ws && p.author.kind === 'agent'
            ? chat.postAgent(ws, p.author, { channel: p.channel, text: p.text })
            : ws
              ? chat.postHuman(
                  ws,
                  {
                    channel: p.channel,
                    thread: p.thread,
                    text: p.text,
                    ...(p.files && { files: p.files }),
                    ...(p.priority && { priority: p.priority }),
                    ...(p.requestAck && { requestAck: true }),
                  },
                  p.author,
                  { wake: await mayWakeAgents(ws, p.author.id) }
                )
              : undefined
        )
        .catch((e) => console.warn('[chat] scheduled post dropped:', (e as Error).message));
  }, 15_000);
  tick.unref();
  app.addHook('onClose', async () => clearInterval(tick));

  app.get('/api/me/reminders', async (req, reply) => {
    if (!userGate(req, reply)) return;
    return { success: true, data: prefsOf(getAuthUser(req).username).reminders ?? [] };
  });

  app.post('/api/me/reminders', async (req, reply) => {
    if (!userGate(req, reply)) return;
    try {
      humanOnly(req, 'sets reminders');
      const b = z
        .object({
          ws: z.string().min(1).max(80),
          channel: channelParam,
          id: z.string().regex(MESSAGE_ID_PATTERN),
          due: z.number().int().positive(),
        })
        .strict()
        .parse(req.body ?? {});
      const ws = await workspace(b.ws);
      const m = await findMessage(ws.id, b.channel, b.id);
      if (!m) throw new AgentStoreError('Message not found', 'not_found');
      const r = addReminder(getAuthUser(req).username, {
        ws: ws.id,
        channel: m.channel,
        id: m.id,
        ...(m.thread && { thread: m.thread }),
        text: m.text.slice(0, 400),
        author: m.author,
        ts: m.ts,
        due: b.due,
      });
      return { success: true, data: r };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.delete<{ Params: { rid: string } }>('/api/me/reminders/:rid', async (req, reply) => {
    if (!userGate(req, reply)) return;
    removeReminder(getAuthUser(req).username, req.params.rid);
    return { success: true };
  });

  app.get<{ Params: { name: string } }>('/api/users/:name/status', async (req, reply) => {
    if (!userGate(req, reply)) return;
    const name = z
      .string()
      .regex(/^[\w.-]{1,64}$/)
      .safeParse(req.params.name);
    if (!name.success)
      return reply.code(400).send({ success: false, error: 'Bad user name', errorCode: 'INVALID_INPUT' });
    return { success: true, data: liveStatus(prefsOf(name.data).status) };
  });

  app.get('/api/announcement', async (req, reply) => {
    if (!userGate(req, reply)) return;
    return { success: true, data: announcement() };
  });

  app.put('/api/announcement', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      humanOnly(req, 'sets the announcement');
      if (!requireAdmin(req, reply)) return;
      const b = z
        .object({ text: z.string().max(300) })
        .strict()
        .parse(req.body ?? {});
      return { success: true, data: setAnnouncement(b.text, getAuthUser(req).username) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get<P>('/api/workspaces/:id/replies', async (req, reply) => {
    if (!chatGate(req, reply)) return;
    try {
      await rejectFreeTierHistoryRead(req);
      const ws = await workspace(req.params.id);
      const limit = req.query.limit ? z.coerce.number().int().min(1).max(100).parse(req.query.limit) : 30;
      const user = getAuthUser(req).username;
      const list = await repliesForUser(ws.id, user, limit, prefsOf(user).follows?.[ws.id]);
      return { success: true, data: visibleOnly(req, ws.id, list, (m) => m.channel) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  // Link preview card (C9): title and description of a page named in a message.
  app.get<{ Querystring: { url?: string } }>('/api/link-preview', async (req, reply) => {
    if (!userGate(req, reply)) return;
    try {
      const url = z
        .string()
        .url()
        .max(2000)
        .parse(req.query.url ?? '');
      return { success: true, data: await linkPreview(url) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  // Threads view (C6): the threads the user follows, with unread replies; read marks per thread.
  app.get<P>('/api/workspaces/:id/threads', async (req, reply) => {
    if (!chatGate(req, reply)) return;
    try {
      await rejectFreeTierHistoryRead(req);
      const ws = await workspace(req.params.id);
      const user = getAuthUser(req).username;
      const limit = req.query.limit ? z.coerce.number().int().min(1).max(200).parse(req.query.limit) : 50;
      return {
        success: true,
        data: visibleOnly(
          req,
          ws.id,
          await threadsForUser(ws.id, user, prefsOf(user).follows?.[ws.id], threadMarksOf(user, ws.id), limit),
          (t) => t.root.channel
        ),
      };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });
  app.put<P>('/api/workspaces/:id/threads/read', async (req, reply) => {
    if (!chatGate(req, reply)) return;
    try {
      humanOnly(req, 'marks threads read');
      const ws = await workspace(req.params.id);
      const b = z
        .object({ roots: z.record(z.string().regex(MESSAGE_ID_PATTERN), z.number().int().positive()) })
        .strict()
        .parse(req.body ?? {});
      if (Object.keys(b.roots).length > 200) throw new AgentStoreError('At most 200 threads at once', 'invalid');
      const user = getAuthUser(req).username;
      return { success: true, data: markThreadsRead(user, ws.id, b.roots) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get<P>('/api/workspaces/:id/channels', async (req, reply) => {
    if (!chatGate(req, reply)) return;
    try {
      const ws = await workspace(req.params.id);
      const dms = await Promise.all(
        ws.agents.map(async (a) => {
          const agent = await getAgent(a);
          return { id: `dm-${a}`, agentId: a, name: agent?.name ?? a, avatar: agent?.avatar };
        })
      );
      const lastTs = await channelLastTs(ws.id);
      const priv = new Set(privateChannels(ws.id));
      const channels = ws.channels.map((c) => (priv.has(c.id) ? { ...c, private: true } : c));
      if (isMultiUserMode() && !isAdmin(req)) {
        for (const k of Object.keys(lastTs)) if (k.startsWith('dm-')) delete lastTs[k];
        const hidden = new Set(hiddenChannels(req, ws));
        for (const k of hidden) delete lastTs[k];
        const guest = isWorkspaceGuest(getAuthUser(req).username, ws.id);
        return {
          success: true,
          data: { channels: channels.filter((c) => !hidden.has(c.id)), dms: [], lastTs, ...(guest ? { guest } : {}) },
        };
      }
      return { success: true, data: { channels, dms, lastTs } };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post<P>('/api/workspaces/:id/channels', async (req, reply) => {
    if (!chatGate(req, reply)) return;
    try {
      humanOnly(req, 'adds channels');
      const ws = await workspace(req.params.id);
      noGuest(req, ws.id, 'add channels');
      const ch = NewChannelSchema.parse(req.body ?? {});
      if (ws.channels.some((c) => c.id === ch.id)) throw new AgentStoreError(`#${ch.id} already exists`, 'conflict');
      const next = await updateWorkspace(ws.id, { channels: [...ws.channels, ch] });
      reply.code(201);
      return { success: true, data: next.channels };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  // Topic, display name and archive (C4/C5). `general` cannot be archived: agents and the lead post there.
  app.patch<P>('/api/workspaces/:id/channels/:ch', async (req, reply) => {
    if (!chatGate(req, reply)) return;
    try {
      humanOnly(req, 'changes channels');
      const ws = await workspace(req.params.id);
      noGuest(req, ws.id, 'change channels');
      const id = channelParam.parse(req.params.ch);
      const b = z
        .object({
          topic: z.string().max(200).optional(),
          /** Empty string: back to the id. */
          name: z.string().trim().max(60).optional(),
          archived: z.boolean().optional(),
          readOnly: z.boolean().optional(),
        })
        .strict()
        .parse(req.body ?? {});
      if (!ws.channels.some((c) => c.id === id)) throw new AgentStoreError(`No channel #${id}`, 'not_found');
      if ((b.archived !== undefined || b.readOnly !== undefined) && !isAdmin(req))
        throw new AgentStoreError('Only an admin archives a channel or makes it read-only', 'forbidden');
      if (b.archived && (id === 'general' || id === TASK_CHANNEL || id === DISCUSSION_CHANNEL))
        throw new AgentStoreError(`#${id} cannot be archived`, 'refused');
      if (b.readOnly && (id === 'general' || id === TASK_CHANNEL || id === DISCUSSION_CHANNEL))
        throw new AgentStoreError(`#${id} cannot be read-only: agents post there`, 'refused');
      const next = await updateWorkspace(ws.id, {
        channels: ws.channels.map((c) => {
          if (c.id !== id) return c;
          const out = { ...c, ...(b.topic !== undefined && { topic: b.topic }) };
          if (b.name) out.name = b.name;
          else if (b.name === '') delete out.name;
          if (b.archived === true) out.archived = true;
          if (b.archived === false) delete out.archived;
          if (b.readOnly === true) out.readOnly = true;
          if (b.readOnly === false) delete out.readOnly;
          return out;
        }),
      });
      return { success: true, data: next.channels };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get<P>('/api/workspaces/:id/channels/:ch/messages', async (req, reply) => {
    if (!chatGate(req, reply)) return;
    try {
      const ws = await workspace(req.params.id);
      const ch = channelParam.parse(req.params.ch);
      if (req.query.thread) {
        const root = z.string().regex(MESSAGE_ID_PATTERN).parse(req.query.thread);
        return { success: true, data: { messages: await readThread(ws.id, ch, root), more: false } };
      }
      await rejectFreeTierHistoryRead(req);
      const before = req.query.before ? z.coerce.number().int().parse(req.query.before) : undefined;
      const limit = req.query.limit ? z.coerce.number().int().min(1).max(200).parse(req.query.limit) : undefined;
      return { success: true, data: await readChannel(ws.id, ch, { before, limit }) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  const recentClientMsgs = new Map<string, { msg: unknown; at: number }>();
  const DEDUPE_TTL_MS = 10 * 60_000;

  app.post<P>('/api/workspaces/:id/channels/:ch/messages', async (req, reply) => {
    if (!chatGate(req, reply)) return;
    try {
      humanOnly(req, 'posts here; agents use post_message');
      const ws = await workspace(req.params.id);
      const body = PostSchema.parse(req.body ?? {});
      const user = getAuthUser(req).username;
      const channel = channelParam.parse(req.params.ch);
      if (ws.channels.find((c) => c.id === channel)?.readOnly && !isAdmin(req))
        throw new AgentStoreError(`#${channel} is read-only: only admins post there`, 'forbidden');
      const dedupeKey = body.clientMsgId ? `${ws.id}:${channel}:${user}:${body.clientMsgId}` : '';
      if (dedupeKey) {
        const hit = recentClientMsgs.get(dedupeKey);
        if (hit && Date.now() - hit.at < DEDUPE_TTL_MS) {
          return { success: true, data: hit.msg };
        }
      }
      const name = (await getProfile(user).catch(() => undefined))?.displayName ?? user;
      const folder = await workspaceFolder(ws);
      const files = [];
      for (const n of body.files ?? []) {
        if (!mayUseFile(req, ws.id, n)) throw new AgentStoreError(`File ${n} not found; upload it again`, 'not_found');
        const info = await chatFileInfo(folder, n);
        if (!info) throw new AgentStoreError(`File ${n} not found; upload it again`, 'not_found');
        files.push({
          name: n.replace(/^f-[a-z0-9]+-[a-f0-9]{8}-?/, '') || n,
          path: info.relPath,
          size: info.size,
          mime: chatFileMime(n),
          ...(info.width ? { width: info.width } : {}),
          ...(info.height ? { height: info.height } : {}),
        });
      }
      const author = { kind: 'human' as const, id: user, name: name.slice(0, 60) };
      const extra = {
        ...(files.length ? { files } : {}),
        ...(body.priority && { priority: body.priority }),
        ...(body.requestAck && { requestAck: true }),
      };
      if (body.at !== undefined) {
        const now = Date.now();
        if (body.at <= now + 30_000 || body.at > now + MAX_SCHEDULE_AHEAD_MS)
          throw new AgentStoreError('Pick a time between one minute and 30 days from now', 'invalid');
        if (!body.text.trim() && !files.length) throw new AgentStoreError('Empty message', 'invalid');
        let post;
        try {
          post = schedulePost({
            user,
            ws: ws.id,
            channel,
            thread: body.thread,
            text: body.text,
            author,
            at: body.at,
            ...extra,
          });
        } catch (e) {
          throw new AgentStoreError((e as Error).message, 'refused');
        }
        reply.code(201);
        return { success: true, data: { scheduled: post } };
      }
      const msg = await chat.postHuman(ws, { channel, text: body.text, thread: body.thread, ...extra }, author, {
        wake: await mayWakeAgents(ws, user, isAdmin(req)),
      });
      recordFlightEvent({
        traceId: msg.thread || msg.id,
        phase: 'ingress',
        kind: 'user.message',
        workspaceId: ws.id,
        channelId: channel,
        threadId: msg.thread || msg.id,
        summary: (body.text || '').trim().slice(0, 180) || '(attachment)',
        data: {
          messageId: msg.id,
          to: msg.to,
          hasAttachments: files.length > 0,
        },
      });
      if (body.files?.length) attachChatFiles(ws.id, channel, msg.id, body.files);
      if (dedupeKey) {
        if (recentClientMsgs.size >= 2000) recentClientMsgs.clear();
        recentClientMsgs.set(dedupeKey, { msg, at: Date.now() });
      }
      reply.code(201);
      return { success: true, data: msg };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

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

  type M = { Params: { id: string; ch: string; mid: string } };
  const messageParams = (req: { params: M['Params'] }) => ({
    ch: channelParam.parse(req.params.ch),
    mid: z.string().regex(MESSAGE_ID_PATTERN).parse(req.params.mid),
  });

  app.post<M>('/api/workspaces/:id/channels/:ch/messages/:mid/ack', async (req, reply) => {
    if (!chatGate(req, reply)) return;
    try {
      humanOnly(req, 'acknowledges here');
      const ws = await workspace(req.params.id);
      const { ch, mid } = messageParams(req);
      const msg = await updateMessage(ws.id, ch, mid, (m) => toggleAck(m, getAuthUser(req).username));
      chat.changed(ws, msg);
      return { success: true, data: msg };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post<M>('/api/workspaces/:id/channels/:ch/messages/:mid/reactions', async (req, reply) => {
    if (!chatGate(req, reply)) return;
    try {
      humanOnly(req, 'reacts here');
      const ws = await workspace(req.params.id);
      const { ch, mid } = messageParams(req);
      const { emoji } = ReactSchema.parse(req.body ?? {});
      const user = getAuthUser(req).username;
      const msg = await updateMessage(ws.id, ch, mid, (m) => toggleReaction(m, emoji, user));
      chat.changed(ws, msg);
      return { success: true, data: msg };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.patch<M>('/api/workspaces/:id/channels/:ch/messages/:mid', async (req, reply) => {
    if (!chatGate(req, reply)) return;
    try {
      humanOnly(req, 'edits and pins here');
      const ws = await workspace(req.params.id);
      const { ch, mid } = messageParams(req);
      const body = PatchSchema.parse(req.body ?? {});
      const user = getAuthUser(req).username;
      const msg = await updateMessage(ws.id, ch, mid, (m) => {
        if (body.text !== undefined && !(m.author.kind === 'human' && m.author.id === user))
          throw new AgentStoreError('You can edit only your own messages', 'forbidden');
        if (m.deleted) throw new AgentStoreError('That message was deleted', 'conflict');
        return {
          ...m,
          ...(body.text !== undefined ? editText(m, body.text) : {}),
          ...(body.pinned !== undefined ? { pinned: body.pinned || undefined } : {}),
        };
      });
      chat.changed(ws, msg);
      return { success: true, data: msg };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  // Delete: the author (or an admin) removes a message; a tombstone keeps its thread readable.
  app.delete<M>('/api/workspaces/:id/channels/:ch/messages/:mid', async (req, reply) => {
    if (!chatGate(req, reply)) return;
    try {
      humanOnly(req, 'deletes messages');
      const ws = await workspace(req.params.id);
      const { ch, mid } = messageParams(req);
      const user = getAuthUser(req).username;
      const admin = isAdmin(req);
      const msg = await updateMessage(ws.id, ch, mid, (m) => {
        if (!admin && !(m.author.kind === 'human' && m.author.id === user))
          throw new AgentStoreError('You can delete only your own messages', 'forbidden');
        return tombstone(m);
      });
      chat.changed(ws, msg);
      return { success: true, data: msg };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get<P>('/api/workspaces/:id/channels/:ch/pins', async (req, reply) => {
    if (!chatGate(req, reply)) return;
    try {
      const ws = await workspace(req.params.id);
      return { success: true, data: await pinnedMessages(ws.id, channelParam.parse(req.params.ch)) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get<{ Params: { id: string }; Querystring: { q?: string; files?: string } }>(
    '/api/workspaces/:id/search',
    async (req, reply) => {
      if (!chatGate(req, reply)) return;
      try {
        await rejectFreeTierHistoryRead(req);
        const ws = await workspace(req.params.id);
        const q = z
          .string()
          .max(200)
          .parse(req.query.q ?? '');
        const p = parseSearchQuery(q);
        // `in:` takes a channel id or display name, or an agent's DM by the agent's id or name.
        const names = await Promise.all(
          ws.agents.map(async (a) => [a, ((await getAgent(a))?.name ?? a).toLowerCase()] as const)
        );
        const inIds = p.in.map((v) => {
          const ch = ws.channels.find((c) => c.id === v || c.name?.toLowerCase() === v);
          const agent = names.find(([a, n]) => a === v || n === v)?.[0];
          return ch ? ch.id : agent ? 'dm-' + agent : v;
        });
        return {
          success: true,
          data: visibleOnly(
            req,
            ws.id,
            await searchMessages(
              ws.id,
              p.words,
              50,
              { from: p.from, in: inIds, after: p.after, before: p.before },
              { files: req.query.files === '1' }
            ),
            (m) => m.channel
          ),
        };
      } catch (err) {
        return agentErrorReply(reply, err);
      }
    }
  );

  // What a member needs to show this workspace's agents: never their config, memory or sessions.
  app.get<P>('/api/workspaces/:id/agents', async (req, reply) => {
    if (!chatGate(req, reply)) return;
    try {
      const ws = await workspace(req.params.id);
      const list = await Promise.all(ws.agents.map((a) => getAgent(a)));
      return {
        success: true,
        data: list
          .filter((a) => !!a)
          .map((a) => ({ id: a.id, name: a.name, role: a.role, avatar: a.avatar, preferredCli: a.preferredCli })),
      };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>('/api/workspaces/:id/agents/status', async (req, reply) => {
    if (!chatGate(req, reply)) return;
    try {
      const ws = await workspace(req.params.id);
      const out: Record<string, { alive: boolean; working: boolean }> = {};
      for (const a of ws.agents) {
        const { alive, working } = chat.sessionState(ws.id, a);
        out[a] = { alive, working };
      }
      // An agent working a task (its own worker session) is busy too, not offline.
      for (const w of runningWorkers(ws.caseName)) {
        const cur = out[w.agent];
        if (!cur) continue;
        const s = chat.liveState(w.sessionId);
        out[w.agent] = { alive: cur.alive || s.alive, working: cur.working || (s.alive && s.working) };
      }
      return { success: true, data: out };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  /** The agent panel: this agent's chat session in the workspace (live state for its terminal tab). */
  app.get<{ Params: { id: string; agentId: string } }>(
    '/api/workspaces/:id/agents/:agentId/session',
    async (req, reply) => {
      if (!chatGate(req, reply)) return;
      try {
        await rejectFreeTierHistoryRead(req);
        const ws = await workspace(req.params.id);
        if (!ws.agents.includes(req.params.agentId))
          throw new AgentStoreError('That agent is not in this workspace', 'not_found');
        return { success: true, data: chat.sessionState(ws.id, req.params.agentId) };
      } catch (err) {
        return agentErrorReply(reply, err);
      }
    }
  );

  app.post<P>('/api/workspaces/:id/files', async (req, reply) => {
    if (!chatGate(req, reply)) return;
    try {
      humanOnly(req, 'uploads chat files');
      const ws = await workspace(req.params.id);
      let part: import('@fastify/multipart').MultipartFile | undefined;
      try {
        part = await req.file({ limits: { fileSize: MAX_CHAT_FILE_BYTES, files: 1 } });
      } catch {
        throw new AgentStoreError('Not a file upload', 'invalid');
      }
      if (!part || part.fieldname !== 'file') throw new AgentStoreError('Send one file in the "file" field', 'invalid');
      const data = await part.toBuffer().catch(() => {
        throw new AgentStoreError('That file is over 25 MB', 'invalid');
      });
      const folder = await workspaceFolder(ws);
      if ((await probePathKind(folder, { pastCap: true })) !== 'directory')
        throw new AgentStoreError("The workspace's main folder cannot be reached", 'refused');
      const name = await saveChatFile(folder, part.filename || 'file', data, Date.now(), {
        ws: ws.id,
        uploader: getAuthUser(req).username,
      });
      reply.code(201);
      return { success: true, data: { name, size: data.length, mime: chatFileMime(name) } };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  // Custom emoji (Phase 4): server-wide, `:name:` in text and reactions.
  app.get('/api/emoji', async (req, reply) => {
    if (!userGate(req, reply)) return;
    return { success: true, data: listCustomEmoji() };
  });

  app.get<{ Params: { name: string } }>('/api/emoji/:name', async (req, reply) => {
    if (!userGate(req, reply)) return;
    try {
      const e = CUSTOM_EMOJI_NAME.test(req.params.name) ? readCustomEmoji(req.params.name) : undefined;
      if (!e) throw new AgentStoreError('No such emoji', 'not_found');
      reply
        .header('content-type', e.mime)
        .header('x-content-type-options', 'nosniff')
        .header('content-security-policy', "sandbox; default-src 'none'")
        .header('cache-control', 'private, max-age=3600');
      return reply.send(e.data);
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post('/api/emoji', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      humanOnly(req, 'adds custom emoji');
      let name = '';
      let file: { filename: string; data: Buffer } | undefined;
      try {
        for await (const part of req.parts({ limits: { fileSize: MAX_CUSTOM_EMOJI_BYTES + 1, files: 1, fields: 1 } })) {
          if (part.type === 'field' && part.fieldname === 'name') name = String(part.value).trim();
          else if (part.type === 'file' && part.fieldname === 'file')
            file = { filename: part.filename, data: await part.toBuffer() };
        }
      } catch {
        throw new AgentStoreError('The image is over 512 KB', 'invalid');
      }
      if (!file) throw new AgentStoreError('Send the image in the "file" field', 'invalid');
      const out = addCustomEmoji(name, file.filename, file.data, getAuthUser(req).username);
      reply.code(201);
      return { success: true, data: out };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.delete<{ Params: { name: string } }>('/api/emoji/:name', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      humanOnly(req, 'deletes custom emoji');
      if (!deleteCustomEmoji(req.params.name)) throw new AgentStoreError('No such emoji', 'not_found');
      return { success: true };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get<{ Params: { id: string }; Querystring: { channel?: string; limit?: string } }>(
    '/api/workspaces/:id/files',
    async (req, reply) => {
      if (!chatGate(req, reply)) return;
      try {
        await rejectFreeTierHistoryRead(req);
        const ws = await workspace(req.params.id);
        const ch = req.query.channel ? channelParam.parse(req.query.channel) : undefined;
        const limit = req.query.limit ? z.coerce.number().int().min(1).max(200).parse(req.query.limit) : 100;
        return { success: true, data: visibleOnly(req, ws.id, listWorkspaceFiles(ws.id, ch, limit), (f) => f.channel) };
      } catch (err) {
        return agentErrorReply(reply, err);
      }
    }
  );

  app.get<{ Params: { id: string; name: string }; Querystring: { thumb?: string } }>(
    '/api/workspaces/:id/files/:name',
    async (req, reply) => {
      if (!chatGate(req, reply)) return;
      try {
        const ws = await workspace(req.params.id);
        const wantThumb = req.query.thumb === '1';
        if (!mayUseFile(req, ws.id, req.params.name)) throw new AgentStoreError('File not found', 'not_found');
        const data = await readChatFile(await workspaceFolder(ws), req.params.name, {
          thumb: wantThumb,
        });
        if (!data) throw new AgentStoreError('File not found', 'not_found');
        const n = req.params.name;
        reply
          .header('content-type', wantThumb && isChatImage(n) ? 'image/jpeg' : chatFileMime(n))
          .header('x-content-type-options', 'nosniff')
          .header('content-security-policy', "sandbox; default-src 'none'")
          .header('cache-control', 'private, max-age=3600')
          .header('content-disposition', `${isChatImage(n) ? 'inline' : 'attachment'}; filename="${n}"`);
        return reply.send(data);
      } catch (err) {
        return agentErrorReply(reply, err);
      }
    }
  );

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
      const [agent, ws, org] = await Promise.all([
        getAgent(who.id),
        workspaceForCase(who.caseName),
        orgForCase(who.caseName).catch(() => undefined),
      ]);
      const assistant = agent?.permissions?.assistant === true;
      const lead = ws?.lead === who.id || (!!org && reportsOf(org, who.id).length > 0);
      return { success: true, data: { role: assistant ? 'assistant' : lead ? 'lead' : ws ? 'member' : 'solo' } };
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
          channel: channelParam,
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
      const ws = await workspace(req.params.id);
      const ch = channelParam.parse(req.params.ch);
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
          channel: channelParam,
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
