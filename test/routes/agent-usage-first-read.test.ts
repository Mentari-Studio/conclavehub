import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import type { DelegationDeps } from '../../src/agents/delegation.js';
import type { UsageMonitor } from '../../src/agents/usage-monitor.js';
import { registerAgentOrgRoutes } from '../../src/web/routes/agent-org-routes.js';

it('a computer without usage data refreshes once, not on every read', async () => {
  const refresh = vi.fn(async () => []);
  const monitor = { list: () => [], refresh, refreshFast: async () => [] } as unknown as UsageMonitor;
  const app = Fastify({ logger: false });
  registerAgentOrgRoutes(app, {} as DelegationDeps, monitor);
  for (let i = 0; i < 4; i++) expect((await app.inject('/api/agents/usage')).statusCode).toBe(200);
  expect(refresh).toHaveBeenCalledTimes(1);
  await app.inject({ method: 'POST', url: '/api/agents/usage/refresh' });
  expect(refresh).toHaveBeenCalledTimes(2);
  await app.close();
});
