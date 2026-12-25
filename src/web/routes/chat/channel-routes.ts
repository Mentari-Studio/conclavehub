/**
 * @fileoverview Channels, and the messages in them.
 */
import { z } from 'zod';
import {
  CHANNEL_ID_PATTERN,
  DISCUSSION_CHANNEL,
  TASK_CHANNEL,
  updateWorkspace,
} from '../../../agents/workspace-store.js';
import { type FastifyInstance, type FastifyRequest } from 'fastify';
import { isMultiUserMode } from '../../../config/multiuser.js';
import { getAuthUser, isAdmin } from '../../route-helpers.js';
import {
  isPeopleDm,
  isWorkspaceGuest,
  peopleDmSpace,
  privateChannels,
  workspaceOfSpace,
} from '../../../agents/chat-access.js';
import { AgentStoreError, getAgent } from '../../../agents/agent-store.js';
import { linkPreview } from '../../link-preview.js';
import { agentErrorReply } from '../agent-routes.js';
import {
  channelLastTs,
  MESSAGE_ID_PATTERN,
  readChannel,
  readThread,
  threadsForUser,
} from '../../../agents/chat-store.js';
import { prefsOf } from '../../../agents/user-prefs.js';
import { markThreadsRead, threadMarksOf } from '../../../agents/read-marks.js';
import { humanOnly } from '../agent-org-routes.js';
import { getProfile } from '../../conclavehub-profile.js';
import {
  attachChatFiles,
  chatFileInfo,
  chatFileMime,
  getChatFileMeta,
  peopleDmFiles,
} from '../../../agents/chat-files.js';
import { schedulePost } from '../../../agents/scheduled-posts.js';
import { recordFlightEvent } from '../../../agents/flight-recorder.js';
import { type ChatService } from '../../chat-service.js';
import {
  channelParam,
  chatGate,
  hiddenChannels,
  mayUseFile,
  mayWakeAgents,
  myPeopleDms,
  notOthersDm,
  type P,
  PostSchema,
  rejectFreeTierHistoryRead,
  roomOf,
  userGate,
  visibleOnly,
  workspace,
  workspaceFolder,
} from './shared.js';

const MAX_SCHEDULE_AHEAD_MS = 30 * 24 * 3600_000;

const NewChannelSchema = z
  .object({ id: z.string().regex(CHANNEL_ID_PATTERN), topic: z.string().max(200).default('') })
  .strict();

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

const DEDUPE_TTL_MS = 10 * 60_000;

export function registerChannelRoutes(app: FastifyInstance, chat: ChatService): void {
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
      const of = (space: string) =>
        threadsForUser(space, user, prefsOf(user).follows?.[ws.id], threadMarksOf(user, ws.id), limit);
      const data = visibleOnly(req, ws.id, await of(ws.id), (t) => t.root.channel);
      if (myPeopleDms(req, ws.id).length) {
        data.push(...(await of(peopleDmSpace(ws.id))).filter((t) => notOthersDm(req, ws.id, t.root.channel)));
        data.sort((a, b) => (b.root.replies?.lastTs ?? 0) - (a.root.replies?.lastTs ?? 0));
      }
      return { success: true, data: data.slice(0, limit) };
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
      const mine = myPeopleDms(req, ws.id);
      const dmTs = mine.length ? await channelLastTs(peopleDmSpace(ws.id)) : {};
      const shown = mine.filter((d) => dmTs[d.id] || d.mine);
      const people = await Promise.all(
        shown.map(async ({ id, username, canPost }) => {
          const p = await getProfile(username).catch(() => undefined);
          return { id, username, name: p?.displayName || username, avatar: p?.avatar, canPost };
        })
      );
      const peopleTs = Object.fromEntries(shown.filter((d) => dmTs[d.id]).map((d) => [d.id, dmTs[d.id]]));
      if (isMultiUserMode() && !isAdmin(req)) {
        for (const k of Object.keys(lastTs)) if (k.startsWith('dm-')) delete lastTs[k];
        const hidden = new Set(hiddenChannels(req, ws));
        for (const k of hidden) delete lastTs[k];
        const guest = isWorkspaceGuest(getAuthUser(req).username, ws.id);
        return {
          success: true,
          data: {
            channels: channels.filter((c) => !hidden.has(c.id)),
            dms: people,
            lastTs: { ...lastTs, ...peopleTs },
            ...(guest ? { guest } : { canDm: true }),
          },
        };
      }
      return {
        success: true,
        data: {
          channels,
          dms: [...dms, ...people],
          lastTs: { ...lastTs, ...peopleTs },
          ...(isMultiUserMode() ? { canDm: true } : {}),
        },
      };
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
      const ch = channelParam.parse(req.params.ch);
      const ws = await roomOf(req, ch);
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

  app.post<P>('/api/workspaces/:id/channels/:ch/messages', async (req, reply) => {
    if (!chatGate(req, reply)) return;
    try {
      humanOnly(req, 'posts here; agents use post_message');
      const body = PostSchema.parse(req.body ?? {});
      const user = getAuthUser(req).username;
      const channel = channelParam.parse(req.params.ch);
      const ws = await roomOf(req, channel, true);
      const dm = isPeopleDm(channel);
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
      const folder = dm ? peopleDmFiles() : await workspaceFolder(ws);
      const files = [];
      for (const n of body.files ?? []) {
        // A file never crosses between a people DM and a channel, in either direction.
        const stored = getChatFileMeta(n);
        if ((dm || (stored && workspaceOfSpace(stored.ws) !== stored.ws)) && stored?.ws !== ws.id)
          throw new AgentStoreError(
            'Files of a private message stay in it; download the file and add it here',
            'refused'
          );
        if (dm && stored?.msgId && stored.channel !== channel)
          throw new AgentStoreError(`File ${n} not found; upload it again`, 'not_found');
        if (!mayUseFile(req, req.params.id, n))
          throw new AgentStoreError(`File ${n} not found; upload it again`, 'not_found');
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
        ...(body.oneAgent && !dm && !body.thread && { oneAgent: true }),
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
            ws: req.params.id,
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
        wake: !dm && (await mayWakeAgents(ws, user, isAdmin(req))),
      });
      if (!dm)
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
}
