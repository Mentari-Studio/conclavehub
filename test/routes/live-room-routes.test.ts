/** The Live Room route: opens a room's activity feed for someone who may watch it, and nothing else. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fs from 'node:fs/promises';
import { agentsRoot, createAgent } from '../../src/agents/agent-store.js';
import { resetConclaveHubDbForTests } from '../../src/agents/conclavehub-db.js';
import { createWorkspace, getWorkspace } from '../../src/agents/workspace-store.js';
import { createLiveRoomActivity } from '../../src/web/live-room-activity.js';
import { liveRoomId, type LiveRoom } from '../../src/web/live-room.js';
import { registerLiveRoomRoutes } from '../../src/web/routes/live-room-routes.js';

const clientId = '4b9f9771-c806-445b-a802-4acf2ad35b30';
const mid = liveRoomId({ workspace: 'shop', channel: 'general', thread: 'm-1' });
const room: LiveRoom = { id: mid, workspace: 'shop', participants: ['ann'], startedAt: 1, workers: {} };
let app: FastifyInstance;

beforeEach(async () => {
  await fs.rm(agentsRoot(), { recursive: true, force: true });
  resetConclaveHubDbForTests();
  await createAgent({ id: 'ann', name: 'Ann' });
  await createWorkspace({ name: 'Shop', caseName: 'shop', agents: ['ann'] });
  app = Fastify({ logger: false });
  registerLiveRoomRoutes(
    app,
    createLiveRoomActivity({
      room: async (id) => (id === mid ? room : undefined),
      workspace: getWorkspace,
      session: () => undefined,
      tasks: async () => [],
      connected: (viewer) => viewer.clientId === clientId,
      authorize: async () => true,
      send: () => {},
    })
  );
  await app.ready();
});
afterEach(() => app.close());

const watch = (id: string, body: object, headers = {}) =>
  app.inject({ method: 'POST', url: `/api/meetings/${encodeURIComponent(id)}/activity`, headers, payload: body });

describe('live room route', () => {
  it('opens and closes a watch of a running room', async () => {
    expect((await watch(mid, { clientId, open: true })).json()).toEqual({
      success: true,
      data: { mid, agents: {}, tasks: [] },
    });
    expect((await watch(mid, { clientId, open: false })).json()).toEqual({ success: true, data: null });
  });

  it('refuses a room that is not running, a bad id, a bad body and an agent', async () => {
    const other = liveRoomId({ workspace: 'shop', channel: 'general', thread: 'm-2' });
    expect((await watch(other, { clientId, open: true })).statusCode).toBe(404);
    expect((await watch('mt-abcd-123456', { clientId, open: true })).statusCode).toBe(404);
    expect((await watch(mid, { clientId: 'x', open: true })).statusCode).toBe(400);
    const agent = await watch(mid, { clientId, open: true }, { 'x-conclavehub-parent-session': 'sess-ann-00001' });
    expect(agent.statusCode).toBe(403);
  });
});
