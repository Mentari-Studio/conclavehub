/**
 * @fileoverview One message: acknowledge, react, edit, delete, pins and search.
 */
import { z } from 'zod';
import {
  editText,
  MAX_MESSAGE_CHARS,
  ONE_EMOJI,
  parseSearchQuery,
  pinnedMessages,
  searchMessages,
  toggleAck,
  toggleReaction,
  tombstone,
  updateMessage,
} from '../../../agents/chat-store.js';
import { CUSTOM_EMOJI_REACTION, hasCustomEmoji } from '../../../agents/custom-emoji.js';
import { humanOnly } from '../agent-org-routes.js';
import { getAuthUser, isAdmin } from '../../route-helpers.js';
import { agentErrorReply } from '../agent-routes.js';
import { AgentStoreError, getAgent } from '../../../agents/agent-store.js';
import { isPeopleDm, peopleDmSpace } from '../../../agents/chat-access.js';
import { type FastifyInstance } from 'fastify';
import { type ChatService } from '../../chat-service.js';
import {
  channelParam,
  chatGate,
  type M,
  messageParams,
  myPeopleDms,
  type P,
  rejectFreeTierHistoryRead,
  roomOf,
  visibleOnly,
  workspace,
} from './shared.js';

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

export function registerMessageRoutes(app: FastifyInstance, chat: ChatService): void {
  app.post<M>('/api/workspaces/:id/channels/:ch/messages/:mid/ack', async (req, reply) => {
    if (!chatGate(req, reply)) return;
    try {
      humanOnly(req, 'acknowledges here');
      const { ch, mid } = messageParams(req);
      const ws = await roomOf(req, ch, true);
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
      const { ch, mid } = messageParams(req);
      const ws = await roomOf(req, ch, true);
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
      const { ch, mid } = messageParams(req);
      const ws = await roomOf(req, ch, true);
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
      const { ch, mid } = messageParams(req);
      const ws = await roomOf(req, ch, true);
      const user = getAuthUser(req).username;
      const admin = isAdmin(req) && !isPeopleDm(ch); // between two people each deletes only their own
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
      const ch = channelParam.parse(req.params.ch);
      const ws = await roomOf(req, ch);
      return { success: true, data: await pinnedMessages(ws.id, ch) };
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
        const find = (space: string, within: string[]) =>
          searchMessages(
            space,
            p.words,
            50,
            { from: p.from, in: within, after: p.after, before: p.before },
            { files: req.query.files === '1' }
          );
        const data = visibleOnly(req, ws.id, await find(ws.id, inIds), (m) => m.channel);
        // The caller's own people DMs; `in:` names the other person.
        const dms = myPeopleDms(req, ws.id)
          .filter((d) => !p.in.length || p.in.includes(d.username) || p.in.includes(d.id))
          .map((d) => d.id);
        if (dms.length) data.push(...(await find(peopleDmSpace(ws.id), dms)));
        return { success: true, data: data.sort((a, b) => b.ts - a.ts).slice(0, 50) };
      } catch (err) {
        return agentErrorReply(reply, err);
      }
    }
  );
}
