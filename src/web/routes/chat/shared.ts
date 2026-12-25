/**
 * @fileoverview Who may see or change what in chat; used by every group of chat routes.
 */
import { z } from 'zod';
import { MAX_MESSAGE_CHARS, MESSAGE_ID_PATTERN } from '../../../agents/chat-store.js';
import { CHAT_FILE_NAME, getChatFileMeta } from '../../../agents/chat-files.js';
import { type FastifyReply, type FastifyRequest } from 'fastify';
import { isMultiUserMode } from '../../../config/multiuser.js';
import { personOf } from '../../conclavehub-auth.js';
import {
  canSeeChannel,
  isPeopleDm,
  isWorkspaceGuest,
  isWorkspaceMember,
  peopleDms,
  peopleDmSpace,
  workspaceOfSpace,
} from '../../../agents/chat-access.js';
import { getWorkspace, type Workspace } from '../../../agents/workspace-store.js';
import { getAuthUser, isAdmin } from '../../route-helpers.js';
import { agentGate } from '../agent-routes.js';
import { resolveCasePath } from '../case-routes.js';
import { findUser } from '../../../user-store.js';
import { AgentStoreError } from '../../../agents/agent-store.js';
import { resolveCaller } from '../agent-knowledge-routes.js';
import { type ApprovalItem } from '../../approval-inbox.js';

export const channelParam = z.string().regex(/^[a-z0-9][a-z0-9-]{0,43}$/);

export const PostSchema = z
  .object({
    text: z.string().max(MAX_MESSAGE_CHARS),
    thread: z.string().regex(MESSAGE_ID_PATTERN).optional(),
    /** Names returned by the upload route. */
    files: z.array(z.string().regex(CHAT_FILE_NAME)).max(10).optional(),
    priority: z.enum(['important', 'urgent']).optional(),
    requestAck: z.boolean().optional(),
    /** One agent does the work, without a team plan. */
    oneAgent: z.boolean().optional(),
    /** Optional client-generated idempotency key so retries never duplicate messages or agent runs. */
    clientMsgId: z.string().min(4).max(64).optional(),
    /** Schedule send: post it at this time instead of now (at most 30 days ahead). */
    at: z.number().int().positive().optional(),
  })
  .strict();

/** The people DMs (Pro) this caller is one of the two people of; none for agents, and admins get no others. */
export function myPeopleDms(req: FastifyRequest, wsId: string) {
  const who = isMultiUserMode() ? personOf(req) : undefined;
  return who ? peopleDms(wsId, who) : [];
}

/** May this caller see an item of this channel, for channels that are a people DM (any other: yes)? */
export const notOthersDm = (req: FastifyRequest, wsId: string, ch: string) =>
  !isPeopleDm(ch) || myPeopleDms(req, wsId).some((d) => d.id === ch);

/** The workspace as one people DM sees it: that channel only, no agents, its own storage. */
export const dmRoom = (ws: Workspace, ch: string): Workspace => ({
  ...ws,
  id: peopleDmSpace(ws.id),
  agents: [],
  lead: undefined,
  channels: [{ id: ch, topic: '' }],
});

/** A workspace route: admins, and in multi-user mode the workspace's members (Pro, `chat-access.ts`). */
export function chatGate(req: FastifyRequest, reply: FastifyReply): boolean {
  const id = (req.params as { id?: string }).id;
  const ch = (req.params as { ch?: string }).ch ?? (req.query as { channel?: string }).channel;
  // Before the admin's pass: only the two people open a people DM. To anyone else it does not exist.
  if (typeof ch !== 'string' ? ch !== undefined : isPeopleDm(ch)) {
    if (id && typeof ch === 'string' && notOthersDm(req, id, ch)) return true;
    reply.code(404).send({ success: false, error: 'No such channel', errorCode: 'NOT_FOUND' });
    return false;
  }
  if (!isMultiUserMode() || isAdmin(req)) return true;
  // An agent DM is the admin's own conversation: a member never opens one (see `visibleOnly`).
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
export function visibleOnly<T>(
  req: FastifyRequest,
  wsId: string,
  list: T[],
  channelOf: (x: T) => string | undefined
): T[] {
  if (!isMultiUserMode() || isAdmin(req)) return list;
  const viewer = getAuthUser(req);
  return list.filter((x) => {
    const ch = channelOf(x);
    return !ch || (!ch.startsWith('dm-') && canSeeChannel(viewer, wsId, ch));
  });
}

export function mayUseFile(req: FastifyRequest, wsId: string, name: string): boolean {
  const meta = getChatFileMeta(name);
  if (meta && workspaceOfSpace(meta.ws) !== meta.ws) {
    if (meta.ws !== peopleDmSpace(wsId)) return false;
    return meta.msgId ? notOthersDm(req, wsId, meta.channel) : meta.uploader === personOf(req);
  }
  if (!isMultiUserMode() || isAdmin(req)) return true;
  if (!meta) return true;
  if (meta.ws !== wsId) return false;
  const viewer = getAuthUser(req);
  if (!meta.msgId) return meta.uploader === viewer.username;
  return !meta.channel.startsWith('dm-') && canSeeChannel(viewer, wsId, meta.channel);
}

/** Channels of the workspace a member may not see: counted as muted so they add no badge. */
export function hiddenChannels(req: FastifyRequest, ws: Workspace): string[] {
  if (!isMultiUserMode() || isAdmin(req)) return [];
  const viewer = getAuthUser(req);
  return ws.channels.filter((c) => !canSeeChannel(viewer, ws.id, c.id)).map((c) => c.id);
}

/** The caller's own state (`/api/me/*`, read marks, mentions, emoji to look at): any signed-in user. */
export function userGate(req: FastifyRequest, reply: FastifyReply): boolean {
  return !isMultiUserMode() || !!req.authUser || agentGate(req, reply);
}

/**
 * The workspace's own folder, the one its agents work in (server.ts resolves it the same way). Never the
 * caller's: in multi-user mode that is their own case space, so a member's upload would miss the workspace.
 * The caller is already checked by chatGate; `caseName` is set by an admin, never by a member.
 */
export const workspaceFolder = (ws: Workspace) => resolveCasePath(ws.caseName);

/**
 * Agents run on the admin's machine and AI accounts, so in multi-user mode only an admin's message wakes them,
 * unless an admin allowed members for this workspace (`membersWakeAgents`, owner decision 2026-12-10).
 */
export async function mayWakeAgents(ws: Workspace, username: string, admin?: boolean): Promise<boolean> {
  if (!isMultiUserMode()) return true;
  if (isWorkspaceGuest(username, ws.id)) return false;
  if (ws.membersWakeAgents) return true;
  return admin ?? (await findUser(username))?.role === 'admin';
}

export async function workspace(id: string): Promise<Workspace> {
  const ws = await getWorkspace(id);
  if (!ws) throw new AgentStoreError(`Workspace "${id}" not found`, 'not_found');
  return ws;
}

/** The workspace a channel route works on: a people DM's own room (chatGate let its two people in). */
export async function roomOf(req: FastifyRequest, ch: string, write = false): Promise<Workspace> {
  const ws = await workspace((req.params as { id: string }).id);
  if (!isPeopleDm(ch)) return ws;
  const dm = myPeopleDms(req, ws.id).find((d) => d.id === ch);
  if (!dm) throw new AgentStoreError('No such channel', 'not_found');
  if (write && !dm.canPost)
    throw new AgentStoreError(`${dm.username} is no longer in this workspace: you can only read here`, 'refused');
  return dmRoom(ws, ch);
}

export async function rejectFreeTierHistoryRead(req: FastifyRequest): Promise<void> {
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

export type P = {
  Params: { id: string; ch?: string };
  Querystring: { before?: string; limit?: string; thread?: string };
};

export type M = { Params: { id: string; ch: string; mid: string } };

export const messageParams = (req: { params: M['Params'] }) => ({
  ch: channelParam.parse(req.params.ch),
  mid: z.string().regex(MESSAGE_ID_PATTERN).parse(req.params.mid),
});
