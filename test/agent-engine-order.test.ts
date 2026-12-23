import { describe, expect, it } from 'vitest';
import { chainOf } from '../src/agents/auto-router.js';
import { createAgent, updateAgent } from '../src/agents/agent-store.js';
import { writeQuota } from '../src/agents/usage-monitor.js';
import { registerAgentRoutes } from '../src/web/routes/agent-routes.js';
import { createRouteTestHarness } from './routes/_route-test-utils.js';
// @ts-expect-error browser module without types
import { effectiveChain } from '../src/web/public/conclavehub/model-picker.js';

const lead = [{ cli: 'claude', model: 'lead-model' }];
const worker = [
  { cli: 'claude', endpoint: 'groq', model: 'hosted' },
  { cli: 'opencode', model: 'opencode/worker' },
];

describe('agent engine order', () => {
  it('shows the same order the router uses', async () => {
    const base = await createAgent({ name: 'Order', preferredCli: 'codex' });
    for (const agent of [base, { ...base, cliChain: [{ cli: 'gemini' }] }])
      for (const isLead of [true, false])
        for (const [defaultCliChain, defaultWorkerCliChain] of [
          [lead, worker],
          [lead, []],
          [[], worker],
          [[], []],
        ]) {
          const shown = effectiveChain(agent, { defaultCliChain, defaultWorkerCliChain }, isLead).chain;
          const run = chainOf(agent, defaultCliChain, { isLead, defaultWorkerCliChain });
          expect(shown).toEqual(run.map((c) => JSON.parse(JSON.stringify(c))));
        }
  });

  it('starts a session by hand on that order, unless a mode is named', async () => {
    const starts: Array<Record<string, unknown>> = [];
    const { app } = await createRouteTestHarness((a, ctx) => {
      registerAgentRoutes(a, ctx);
      a.post('/api/quick-start', async (req) => {
        starts.push(req.body as Record<string, unknown>);
        return { success: true };
      });
    });
    try {
      await writeQuota({ defaultCliChain: lead, defaultWorkerCliChain: worker });
      const agent = await createAgent({ name: 'Starter', preferredCli: 'codex' });
      const start = (payload = {}) => app.inject({ method: 'POST', url: `/api/agents/${agent.id}/sessions`, payload });
      await start();
      await start({ mode: 'codex' });
      await updateAgent(agent.id, { roleId: 'lead' });
      await start();
      expect(starts.map((s) => s.mode)).toEqual(['opencode', 'codex', 'claude']);
      expect(JSON.stringify(starts[0])).toContain('opencode/worker');
    } finally {
      await writeQuota({ defaultCliChain: [], defaultWorkerCliChain: [] });
      await app.close();
    }
  });
});
