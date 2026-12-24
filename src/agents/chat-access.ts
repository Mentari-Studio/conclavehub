/**
 * @fileoverview Who may use a workspace's chat besides admins.
 *
 * Community Edition is single-owner: without accounts everyone is the owner, and in multi-user mode only admins
 * use chat (the answer below). ConclaveHub Pro replaces this whole file with workspace members, invites and its own
 * routes. Chat routes, the workspace list and live events ask only these functions: keep their names and
 * signatures stable.
 */

import type { FastifyInstance } from 'fastify';
import type { ChatService } from '../web/chat-service.js';
import type { ChatMessage } from './chat-store.js';
import type { Workspace } from './workspace-store.js';

export interface ChatViewer {
  username: string;
  role: string;
}

/** May this non-admin user open workspace `wsId`? Asked only in multi-user mode. */
export function isWorkspaceMember(_viewer: ChatViewer, _wsId: string): boolean {
  return false;
}

/** The non-admin users who receive this workspace's live chat events (admins always do). */
export function workspaceAudience(_wsId: string): string[] {
  return [];
}

/**
 * Is `username` a guest of workspace `wsId` (Pro)? A guest sees only the channels they are added to, never
 * creates or changes channels and never wakes agents.
 */
export function isWorkspaceGuest(_username: string, _wsId: string): boolean {
  return false;
}

/** The user groups (Pro) `username` is in, by name without `@`: an `@group` mention notifies them. */
export function groupsOf(_username: string): string[] {
  return [];
}

/**
 * A person's message was just posted in a channel (never a DM, never a bot's). Pro hands it to the channel's
 * outgoing webhooks; must not throw or wait.
 */
export function onHumanMessage(_ws: Workspace, _msg: ChatMessage): void {}

/** May this non-admin member see channel `channel` (Pro: private channels)? Asked only in multi-user mode. */
export function canSeeChannel(_viewer: ChatViewer, _wsId: string, _channel: string): boolean {
  return true;
}

/**
 * A private conversation between two people of a workspace (Pro). Its channel id is `dm--…`, which no agent id and
 * no ordinary channel can produce. Its messages and files are stored under `peopleDmSpace(ws)`, not under the
 * workspace's own id, so whatever reads a workspace's chat (agents, search, prompts, bots) finds nothing there
 * unless it asks for a participant's conversations first.
 */
export interface PeopleDm {
  id: string;
  /** The other person. */
  username: string;
  /** False once the other person left: the history stays, read-only. */
  canPost: boolean;
  /** This user opened the conversation (the other one sees it from the first message on). */
  mine: boolean;
}
export const isPeopleDm = (channel: string): boolean => channel.startsWith('dm--');
const SPACE = '~dm';
export const peopleDmSpace = (wsId: string): string => wsId + SPACE;
/** The workspace id behind a storage id (the id itself for an ordinary workspace). */
export const workspaceOfSpace = (id: string): string => (id.endsWith(SPACE) ? id.slice(0, -SPACE.length) : id);

/** The people DMs `username` may open in a workspace; nobody else, admins included, gets them. */
export function peopleDms(_wsId: string, _username: string): PeopleDm[] {
  return [];
}

/** The non-admin users who receive one channel's live events; for a people DM, all who do (no admin is added). */
export function channelAudience(wsId: string, channel: string): string[] {
  return isPeopleDm(channel) ? [] : workspaceAudience(wsId);
}

/** The workspace's private channels (Pro), to mark them in the channel list. */
export function privateChannels(_wsId: string): string[] {
  return [];
}

/**
 * Routes the Pro build adds (members, private channels, groups, webhooks, commands, bots). Here only the empty
 * lists the page asks for.
 */
export function registerChatAccessRoutes(app: FastifyInstance, _chat?: ChatService): void {
  app.get('/api/groups', async () => ({ success: true, data: { groups: [], canManage: false } }));
  app.get('/api/workspaces/:id/invites', async () => ({ success: true, data: { available: false } }));
  app.get('/api/mail/me', async () => ({ success: true, data: { available: false } }));
  app.get('/api/workspaces/:id/commands', async () => ({ success: true, data: { commands: [], canManage: false } }));
}
