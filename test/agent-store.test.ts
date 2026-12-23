import { describe, it, expect } from 'vitest';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import {
  agentForSession,
  agentsRoot,
  createAgent,
  deleteAgent,
  getAgent,
  listAgents,
  recordAgentSession,
  sessionsOfAgent,
  slugifyAgentId,
  updateAgent,
} from '../src/agents/agent-store.js';
import { createRouteTestHarness } from './routes/_route-test-utils.js';
import { registerAgentRoutes } from '../src/web/routes/agent-routes.js';
import { db } from '../src/agents/conclavehub-db.js';

describe('agent store', () => {
  it('slugifies names into ids', () => {
    expect(slugifyAgentId('Code Reviewer!')).toBe('code-reviewer');
    expect(slugifyAgentId('***')).toBe('agent');
  });

  it('creates, dedupes ids, updates with nested merge, and trashes on delete', async () => {
    const a = await createAgent({ name: 'Builder' });
    expect(a.id).toBe('builder');
    expect(a.review).toMatchObject({ timing: 'perTurn', every: 10, method: 'auto' });
    const b = await createAgent({ name: 'Builder' });
    expect(b.id).toBe('builder-2');
    await expect(createAgent({ id: 'builder', name: 'x' })).rejects.toThrow(/already exists/);
    await expect(createAgent({ id: 'estop', name: 'x' })).rejects.toThrow(/reserved/);

    const u = await updateAgent('builder', { review: { every: 3 } });
    expect(u.review.every).toBe(3);
    expect(u.review.timing).toBe('perTurn');
    expect(u.createdAt).toBe(a.createdAt);

    await updateAgent('builder', { preferredModel: 'gpt-x', preferredEffort: 'high' });
    const cleared = await updateAgent('builder', { preferredModel: null, preferredEffort: null });
    expect([cleared.preferredModel, cleared.preferredEffort]).toEqual([undefined, undefined]);

    await recordAgentSession('s1', { agentId: 'builder', startedAt: 1, mode: 'claude' });
    expect((await agentForSession('s1'))?.agentId).toBe('builder');
    expect(await sessionsOfAgent('builder')).toHaveLength(1);

    await deleteAgent('builder');
    expect(await getAgent('builder')).toBeUndefined();
    expect(await agentForSession('s1')).toBeUndefined();
    const trash = await fs.readdir(join(agentsRoot(), '_trash'));
    expect(trash.some((n) => n.startsWith('builder-'))).toBe(true);
    expect((await listAgents()).map((x) => x.id)).toContain('builder-2');
  });
});

describe('agent routes', () => {
  it('lists and updates saved agents that carry legacy MCP server ids', async () => {
    const { app } = await createRouteTestHarness(registerAgentRoutes);
    try {
      const agent = await createAgent({ name: 'Legacy MCP agent' });
      const mcpServers = ['docs-search'];
      db()
        .prepare('UPDATE agents SET doc = ? WHERE id = ?')
        .run(JSON.stringify({ ...agent, mcpServers }), agent.id);

      const listed = await app.inject({ method: 'GET', url: '/api/agents' });
      expect(listed.json().data).toContainEqual(expect.objectContaining({ id: agent.id }));

      const url = `/api/agents/${agent.id}`;
      const updated = await app.inject({ method: 'PATCH', url, payload: { role: 'Reviewer' } });
      expect(updated.statusCode).toBe(200);
      expect(await getAgent(agent.id)).toMatchObject({ role: 'Reviewer', mcpServers });
      const cleared = await app.inject({ method: 'PATCH', url, payload: { mcpServers: [] } });
      expect(cleared.statusCode).toBe(200);
      expect(await getAgent(agent.id)).toMatchObject({ role: 'Reviewer', mcpServers: [] });
    } finally {
      await app.close();
    }
  });

  it('CRUD through the API with the envelope', async () => {
    const { app } = await createRouteTestHarness(registerAgentRoutes);
    const created = await app.inject({
      method: 'POST',
      url: '/api/agents',
      payload: { name: 'Route Agent', role: 'tester' },
    });
    expect(created.statusCode).toBe(200);
    expect(created.json().data.id).toBe('route-agent');

    const bad = await app.inject({ method: 'POST', url: '/api/agents', payload: { name: '' } });
    expect(bad.statusCode).toBe(400);

    const patched = await app.inject({
      method: 'PATCH',
      url: '/api/agents/route-agent',
      payload: { preferredCli: 'codex' },
    });
    expect(patched.json().data.preferredCli).toBe('codex');

    const got = await app.inject({ method: 'GET', url: '/api/agents/route-agent' });
    expect(got.json().data.sessions).toEqual([]);

    expect((await app.inject({ method: 'GET', url: '/api/agents/nope' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: '/api/agents/route-agent' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/agents/route-agent' })).statusCode).toBe(404);
    await app.close();
  });
});
