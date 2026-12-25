/**
 * @fileoverview What one person keeps: read marks, follows, saved messages, drafts, reminders and status.
 */
import { type FastifyInstance, type FastifyRequest } from 'fastify';
import {
  addReminder,
  announcement,
  liveStatus,
  NotifySchema,
  prefsOf,
  removeReminder,
  SavedRefSchema,
  setAnnouncement,
  setDraft,
  setFollow,
  setNotify,
  setSaved,
  setSidebar,
  setTeamOrder,
  setUserStatus,
  SidebarSchema,
  UserStatusSchema,
} from '../../../agents/user-prefs.js';
import { getAuthUser, isAdmin, requireAdmin } from '../../route-helpers.js';
import { markChannelRead, markChannelUnread, readMarksOf } from '../../../agents/read-marks.js';
import { humanOnly } from '../agent-org-routes.js';
import { z } from 'zod';
import { AgentStoreError } from '../../../agents/agent-store.js';
import { agentErrorReply, agentGate } from '../agent-routes.js';
import { getWorkspace, listWorkspaces } from '../../../agents/workspace-store.js';
import { isMultiUserMode } from '../../../config/multiuser.js';
import { isPeopleDm, isWorkspaceMember, peopleDms, peopleDmSpace } from '../../../agents/chat-access.js';
import {
  channelLastTs,
  findMessage,
  MAX_MESSAGE_CHARS,
  mentionCount,
  mentionsOf,
  MESSAGE_ID_PATTERN,
  readChannel,
  repliesForUser,
} from '../../../agents/chat-store.js';
import { cancelScheduled, scheduledFor, takeDue } from '../../../agents/scheduled-posts.js';
import { attachChatFiles } from '../../../agents/chat-files.js';
import { type ChatService } from '../../chat-service.js';
import {
  channelParam,
  chatGate,
  dmRoom,
  hiddenChannels,
  mayWakeAgents,
  myPeopleDms,
  notOthersDm,
  type P,
  rejectFreeTierHistoryRead,
  userGate,
  visibleOnly,
  workspace,
} from './shared.js';

/** Lists of the caller's own state, without what sits in a people DM they cannot open (agents never can). */
const openItems = <T extends { ws: string; channel: string }>(req: FastifyRequest, list: T[]) =>
  list.filter((x) => notOthersDm(req, x.ws, x.channel));

function openPrefs(req: FastifyRequest) {
  const p = prefsOf(getAuthUser(req).username);
  const open = (ws: string, ch: string) => notOthersDm(req, ws, ch);
  return {
    ...p,
    ...(p.reminders && { reminders: openItems(req, p.reminders) }),
    ...(p.saved && {
      saved: Object.fromEntries(
        Object.entries(p.saved).map(([ws, l]) => [ws, l.filter((x) => open(ws, x.channel))] as const)
      ),
    }),
    // A draft's key is `ws:channel` or `ws:channel:thread`.
    ...(p.drafts && {
      drafts: Object.fromEntries(
        Object.entries(p.drafts).filter(([k]) => {
          const [ws, ch = ''] = k.split(':');
          return open(ws, ch);
        })
      ),
    }),
  };
}

export function registerMyChatRoutes(
  app: FastifyInstance,
  chat: ChatService,
  broadcastRead: (e: { user: string; workspace: string; channel: string; ts: number }) => void
): void {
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
      if (!notOthersDm(req, ws.id, b.channel)) throw new AgentStoreError('No such channel', 'not_found');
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
    return { success: true, data: openPrefs(req) };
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
        const dms = myPeopleDms(req, ws.id);
        const last = dms.length ? await channelLastTs(peopleDmSpace(ws.id)) : {};
        for (const d of dms) {
          const since = marks[ws.id]?.[d.id] ?? 0;
          if ((last[d.id] ?? 0) <= since || sb[ws.id]?.muted?.includes(d.id)) continue;
          const { messages } = await readChannel(peopleDmSpace(ws.id), d.id, { limit: 100 });
          out[ws.id] = Math.min(99, out[ws.id] + messages.filter((m) => m.ts > since && m.author.id !== user).length);
        }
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
    return { success: true, data: openItems(req, scheduledFor(getAuthUser(req).username, req.query.ws)) };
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
        .then(async (ws) => {
          if (!ws) return;
          if (p.author.kind === 'agent')
            return void (await chat.postAgent(ws, p.author, { channel: p.channel, text: p.text }));
          const dm = isPeopleDm(p.channel);
          if (dm && !peopleDms(ws.id, p.author.id).some((d) => d.id === p.channel && d.canPost)) return;
          const room = dm ? dmRoom(ws, p.channel) : ws;
          const msg = await chat.postHuman(
            room,
            {
              channel: p.channel,
              thread: p.thread,
              text: p.text,
              ...(p.files && { files: p.files }),
              ...(p.priority && { priority: p.priority }),
              ...(p.requestAck && { requestAck: true }),
              ...(p.oneAgent && { oneAgent: true }),
            },
            p.author,
            { wake: !dm && (await mayWakeAgents(ws, p.author.id)) }
          );
          // Without this only the sender could open the files.
          const names = (p.files ?? []).map((f) => f.path.split('/').pop()!);
          attachChatFiles(room.id, p.channel, msg.id, names);
        })
        .catch((e) => console.warn('[chat] scheduled post dropped:', (e as Error).message));
  }, 15_000);

  tick.unref();

  app.addHook('onClose', async () => clearInterval(tick));

  app.get('/api/me/reminders', async (req, reply) => {
    if (!userGate(req, reply)) return;
    const spaces = new Set((await listWorkspaces()).map((w) => w.id)); // a deleted workspace takes its reminders along
    return { success: true, data: (openPrefs(req).reminders ?? []).filter((r) => spaces.has(r.ws)) };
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
      if (!notOthersDm(req, ws.id, b.channel)) throw new AgentStoreError('Message not found', 'not_found');
      const m = await findMessage(isPeopleDm(b.channel) ? peopleDmSpace(ws.id) : ws.id, b.channel, b.id);
      // The answer holds the text, so the caller must be able to open the message.
      const open =
        isPeopleDm(b.channel) ||
        ((!isMultiUserMode() || isAdmin(req) || isWorkspaceMember(getAuthUser(req), ws.id)) &&
          visibleOnly(req, ws.id, [b.channel], (ch) => ch).length > 0);
      if (!m || !open) throw new AgentStoreError('Message not found', 'not_found');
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
      // What people wrote to the caller directly counts as an answer too (the Activity feed).
      const direct = await Promise.all(
        myPeopleDms(req, ws.id).map((d) => readChannel(peopleDmSpace(ws.id), d.id, { limit }))
      );
      const inDmThreads = await repliesForUser(peopleDmSpace(ws.id), user, limit, prefsOf(user).follows?.[ws.id]);
      const data = [
        ...visibleOnly(req, ws.id, list, (m) => m.channel),
        ...inDmThreads.filter((m) => notOthersDm(req, ws.id, m.channel)),
        ...direct.flatMap((x) => x.messages).filter((m) => m.author.id !== user && !m.deleted),
      ];
      return { success: true, data: data.sort((a, b) => b.ts - a.ts).slice(0, limit) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });
}
