/**
 * @fileoverview Agents of a workspace, chat files and custom emoji.
 */
import { AgentStoreError, getAgent } from '../../../agents/agent-store.js';
import { agentErrorReply, agentGate } from '../agent-routes.js';
import { listTasks, runningWorkers, TERMINAL } from '../../../agents/task-store.js';
import type { Activity } from '../../../agents/session-pulse.js';
import { humanOnly } from '../agent-org-routes.js';
import {
  chatFileMime,
  getChatFileMeta,
  isChatImage,
  listWorkspaceFiles,
  MAX_CHAT_FILE_BYTES,
  peopleDmFiles,
  readChatFile,
  saveChatFile,
} from '../../../agents/chat-files.js';
import { isPeopleDm, peopleDmSpace } from '../../../agents/chat-access.js';
import { probePathKind } from '../../../utils/bounded-path-probe.js';
import { getAuthUser } from '../../route-helpers.js';
import {
  addCustomEmoji,
  CUSTOM_EMOJI_NAME,
  deleteCustomEmoji,
  listCustomEmoji,
  MAX_CUSTOM_EMOJI_BYTES,
  readCustomEmoji,
} from '../../../agents/custom-emoji.js';
import { z } from 'zod';
import { type FastifyInstance } from 'fastify';
import { type ChatService } from '../../chat-service.js';
import {
  channelParam,
  chatGate,
  mayUseFile,
  myPeopleDms,
  type P,
  rejectFreeTierHistoryRead,
  roomOf,
  userGate,
  visibleOnly,
  workspace,
  workspaceFolder,
} from './shared.js';

export function registerChatFileRoutes(app: FastifyInstance, chat: ChatService): void {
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
      const out: Record<
        string,
        {
          alive: boolean;
          working: boolean;
          activity: Activity;
          sessionId?: string;
          cli?: string;
          model?: string;
        }
      > = {};
      const open = (await listTasks()).filter((t) => !TERMINAL.has(t.state));
      for (const a of ws.agents)
        out[a] = { ...chat.sessionState(ws.id, a), activity: await chat.activityOf(ws, a, open) };
      // An agent working a task (its own worker session) is busy too, not offline.
      for (const w of runningWorkers(ws.caseName)) {
        const cur = out[w.agent];
        if (!cur) continue;
        const s = chat.liveState(w.sessionId);
        out[w.agent] = { ...cur, alive: cur.alive || s.alive, working: cur.working || (s.alive && s.working) };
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
      const ch = (req.query as { channel?: string }).channel;
      const room = ch && isPeopleDm(ch) ? await roomOf(req, ch, true) : undefined;
      const folder = room ? peopleDmFiles() : await workspaceFolder(ws);
      if (!room && (await probePathKind(folder, { pastCap: true })) !== 'directory')
        throw new AgentStoreError("The workspace's main folder cannot be reached", 'refused');
      const name = await saveChatFile(folder, part.filename || 'file', data, Date.now(), {
        ws: (room ?? ws).id,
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
        const data = visibleOnly(req, ws.id, listWorkspaceFiles(ws.id, ch, limit), (f) => f.channel);
        for (const d of myPeopleDms(req, ws.id))
          if (!ch || ch === d.id) data.push(...listWorkspaceFiles(peopleDmSpace(ws.id), d.id, limit));
        return { success: true, data: data.sort((a, b) => b.createdAt - a.createdAt).slice(0, limit) };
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
        const inDm = getChatFileMeta(req.params.name)?.ws === peopleDmSpace(ws.id);
        const data = await readChatFile(inDm ? peopleDmFiles() : await workspaceFolder(ws), req.params.name, {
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
}
