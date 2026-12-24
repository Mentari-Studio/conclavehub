/**
 * @fileoverview Live Room route: a watcher opens (and keeps open) the activity feed of a room.
 *
 * - POST /api/meetings/:mid/activity   { clientId, open }   `mid` is a room id (live-room.ts `liveRoomId`)
 *
 * Admin-only in multi-user mode like every agent route, except that a member may watch a room in a channel
 * they can see. Updates travel over SSE, only to the watchers.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AgentStoreError } from '../../agents/agent-store.js';
import { getWorkspace } from '../../agents/workspace-store.js';
import { isMultiUserMode } from '../../config/multiuser.js';
import { findUser } from '../../user-store.js';
import { canWatchLiveRoom, parseLiveRoomId } from '../live-room.js';
import type { LiveRoomActivity } from '../live-room-activity.js';
import { agentErrorReply, agentGate } from './agent-routes.js';
import { humanOnly } from './agent-org-routes.js';

const ActivitySchema = z.object({ clientId: z.string().uuid(), open: z.boolean() }).strict();

export function registerLiveRoomRoutes(app: FastifyInstance, activity: LiveRoomActivity): void {
  app.addHook('onClose', async () => activity.close());

  app.post('/api/meetings/:mid/activity', async (req: FastifyRequest<{ Params: { mid: string } }>, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      humanOnly(req, 'opens the activity of a room');
      const { mid } = req.params;
      const { clientId, open } = ActivitySchema.parse(req.body);
      const scope = parseLiveRoomId(mid);
      const room = scope && (await activity.room(mid));
      if (!scope || !room || !(await getWorkspace(room.workspace)))
        throw new AgentStoreError('Room not found', 'not_found');
      const multiUser = isMultiUserMode();
      if (multiUser && !req.authUser) throw new AgentStoreError('Sign in to watch this room', 'forbidden');
      // The lease answers with a snapshot at once, before the feed's own authorize runs: refuse here by the same rule.
      if (multiUser && open) {
        const user = await findUser(req.authUser!.username).catch(() => undefined);
        if (!canWatchLiveRoom(user, scope)) throw new AgentStoreError('You cannot watch this room', 'forbidden');
      }
      const username = multiUser ? (req.authUser?.username ?? null) : null;
      return { success: true, data: activity.lease(room, { clientId, username }, open) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });
}
