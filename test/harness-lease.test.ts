import { describe, expect, it } from 'vitest';
import { HarnessLeaseManager } from '../src/agents/harness-lease.js';
import { createPickCli, providerOf } from '../src/agents/auto-router.js';
import type { AgentProfile } from '../src/agents/agent-store.js';
import type { Task } from '../src/agents/task-store.js';

function makeAgent(id: string, cliChain: AgentProfile['cliChain']): AgentProfile {
  return {
    id,
    name: id,
    role: 'Worker',
    preferredCli: 'opencode',
    preferredEffort: 'medium',
    tier: 'local',
    cliChain,
    review: { timing: 'perTurn', every: 10, method: 'auto' },
    permissions: { writeMemory: true, writeUser: true, writeSkills: true, autoApproveSkills: true, assistant: false },
    guards: { verify: true },
    budget: {},
    createdAt: 1,
    updatedAt: 1,
  };
}

function makeTask(id = 'task-1'): Task {
  return {
    id,
    from: 'lead',
    to: 'worker-b',
    title: 'Implement feature',
    brief: 'Do work',
    state: 'queued',
    worktree: false,
    attempts: 0,
    triedClis: [],
    createdAt: 1,
    updatedAt: 1,
  };
}

describe('HarnessLeaseManager & waiting for a provider', () => {
  it('enforces single holder per harness and releases cleanly', () => {
    const mgr = new HarnessLeaseManager();
    expect(mgr.tryAcquire('opencode', 'agent-a', { agentName: 'Alice', taskId: 't1' }).acquired).toBe(true);
    // Same holder is idempotent
    expect(mgr.tryAcquire('opencode', 'agent-a', { agentName: 'Alice', taskId: 't1' }).acquired).toBe(true);
    // Different holder is rejected while leased
    const second = mgr.tryAcquire('opencode', 'agent-b', { agentName: 'Bob', taskId: 't2' });
    expect(second.acquired).toBe(false);
    expect(second.holder?.agentName).toBe('Alice');

    expect(mgr.releaseByTask('t1')).toBe(1);
    expect(mgr.tryAcquire('opencode', 'agent-b', { agentName: 'Bob', taskId: 't2' }).acquired).toBe(true);
  });

  it('is per provider: other providers in the same CLI are free, other models of one provider are not', () => {
    const key = (model?: string, endpoint?: string) => providerOf({ cli: 'opencode', model, endpoint });
    expect(key('opencode/deepseek-free')).toBe(key('opencode/qwen-free'));
    expect(key()).toBe(key('opencode/qwen-free'));
    expect(key('openrouter/meta/llama')).not.toBe(key('opencode/qwen-free'));
    expect(key('meta/llama', 'nvidia-free')).toBe('nvidia-free');
    expect(providerOf({ cli: 'claude', model: 'opus' })).toBe('claude');
  });

  it('takes as many holders as the setting allows, and names who is waited for', () => {
    const mgr = new HarnessLeaseManager();
    expect(mgr.tryAcquire('claude', 't1', { agentName: 'Alice' }, 2).acquired).toBe(true);
    expect(mgr.tryAcquire('claude', 't2', { agentName: 'Bob' }, 2).acquired).toBe(true);
    expect(mgr.tryAcquire('claude', 't3', { agentName: 'Cy' }, 2)).toMatchObject({
      acquired: false,
      holder: { agentName: 'Alice' },
    });
    expect(mgr.blockedBy('claude', 't1', 2)).toBeUndefined();
    mgr.release('claude', 't1');
    expect(mgr.tryAcquire('claude', 't3', undefined, 2).acquired).toBe(true);
  });

  const free = (c: { model?: string }) => !!c.model?.endsWith(':free');
  const pickWith = (busy: string[]) =>
    createPickCli(
      () => new Map(),
      () => 1000,
      undefined,
      async () => free,
      undefined,
      (c) => (busy.includes(c.model ?? c.cli) ? 'in use by Alice' : undefined)
    );
  const chain = [
    { cli: 'claude' },
    { cli: 'opencode', endpoint: 'or', model: 'a:free' },
    { cli: 'opencode', endpoint: 'nv', model: 'b:free' },
  ];

  it('waits for a provider in use instead of moving to the next model', async () => {
    expect(await pickWith(['claude'])(makeTask('t2'), makeAgent('b', chain))).toEqual({
      hold: 'waiting for its turn: in use by Alice',
      waiting: 'provider',
    });
  });

  it('never makes a chat answer wait behind a task', async () => {
    expect(await pickWith(['claude'])(makeTask('chat-shop-b'), makeAgent('b', chain))).toMatchObject({ cli: 'claude' });
  });

  it('lets free models stand in for each other, and waits only when all are in use', async () => {
    const pool = makeAgent('b', chain.slice(1));
    expect(await pickWith(['a:free'])(makeTask('t2'), pool)).toMatchObject({ model: 'b:free' });
    expect(await pickWith(['a:free', 'b:free'])(makeTask('t2'), pool)).toMatchObject({ waiting: 'provider' });
  });
});
