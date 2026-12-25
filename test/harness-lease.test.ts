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

describe('HarnessLeaseManager & auto-router fallback', () => {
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

  it('auto-router skips leased harness and falls back to free model', async () => {
    const mgr = new HarnessLeaseManager();
    mgr.tryAcquire('opencode', 'agent-a', { agentName: 'Alice', taskId: 't1' });

    const agentB = makeAgent('agent-b', [
      { cli: 'opencode', model: 'opencode/qwen' },
      { cli: 'claude', endpoint: 'nvidia-free', model: 'meta/llama-free', effort: 'low' },
    ]);

    const pick = createPickCli(
      () => new Map(),
      () => 1000,
      undefined,
      undefined,
      undefined,
      (c, _task, agent) => {
        const holder = mgr.getHolder(providerOf(c));
        return holder && holder.holderId !== agent.id ? `leased by ${holder.agentName ?? holder.holderId}` : undefined;
      }
    );

    const choice = await pick(makeTask('t2'), agentB);
    expect('hold' in choice).toBe(false);
    if (!('hold' in choice)) {
      expect(choice.endpoint).toBe('nvidia-free');
      expect(choice.effort).toBe('low');
      expect(choice.skipped).toContain('leased by Alice');
    }
  });

  it('big work waits for the busy model instead of starting on a free cloud model', async () => {
    const chain = [{ cli: 'claude' }, { cli: 'opencode', endpoint: 'or', model: 'a:free' }];
    const pick = createPickCli(
      () => new Map(),
      () => 1000,
      undefined,
      async () => (c) => !!c.model?.endsWith(':free'),
      undefined,
      (c) => (c.cli === 'claude' ? 'in use by Alice' : undefined)
    );
    const big = { ...makeTask('t3'), brief: 'x'.repeat(700) };
    expect(await pick(big, makeAgent('b', chain))).toEqual({ hold: 'waiting for its turn: in use by Alice' });
    expect(await pick({ ...makeTask('t4'), brief: 'small' }, makeAgent('b', chain))).toMatchObject({ model: 'a:free' });
  });
});
