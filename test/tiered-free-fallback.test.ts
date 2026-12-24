/**
 * @fileoverview Tests for Lead-vs-Worker tiered model routing, live free-model fallback tail,
 * and Lead coordinator-only role discipline.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chainOf, createPickCli } from '../src/agents/auto-router.js';
import { classifyLimit } from '../src/agents/limit-rules.js';
import { isOpenCodeFreeModelId } from '../src/agents/free-model-discovery.js';
import { benchSource, writeQuota } from '../src/agents/usage-monitor.js';
import { roleCatalog } from '../src/agents/roles.js';
import type { AgentProfile } from '../src/agents/agent-store.js';
import type { Task } from '../src/agents/task-store.js';

const mkAgent = (id: string, roleId?: string): AgentProfile => ({
  id,
  name: id,
  role: roleId ?? 'worker',
  ...(roleId ? { roleId } : {}),
  preferredCli: 'codex',
  preferredModel: 'gpt-6.2-sol',
  createdAt: Date.now(),
  updatedAt: Date.now(),
});

const mkTask = (to: string): Task => ({
  id: `t-${to}`,
  title: 'Build dungeon module',
  brief: 'Implement gameplay module in worktree',
  from: 'mira',
  to,
  caseName: 'Test-Case',
  depth: 1,
  state: 'queued',
  attempts: 0,
  dedupeKey: `k-${to}`,
  createdAt: Date.now(),
  updatedAt: Date.now(),
});

describe('Lead vs Worker tiered routing and $0 free fallback', () => {
  let tmpDir: string;
  let prevDataDir: string | undefined;

  beforeEach(() => {
    prevDataDir = process.env.CONCLAVEHUB_DATA_DIR;
    tmpDir = mkdtempSync(join(tmpdir(), 'conclavehub-tiered-free-'));
    process.env.CONCLAVEHUB_DATA_DIR = tmpDir;
  });

  afterEach(() => {
    if (prevDataDir === undefined) delete process.env.CONCLAVEHUB_DATA_DIR;
    else process.env.CONCLAVEHUB_DATA_DIR = prevDataDir;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('recognizes OpenCode -free models and big-pickle as $0 free models', () => {
    expect(isOpenCodeFreeModelId('opencode/deepseek-v4.1-flash-free')).toBe(true);
    expect(isOpenCodeFreeModelId('opencode/nemotron-3.5-super-vl-free')).toBe(true);
    expect(isOpenCodeFreeModelId('opencode/big-pickle')).toBe(true);
    expect(isOpenCodeFreeModelId('claude-opus-4-6')).toBe(false);
  });

  it('routes Lead to flagship defaultCliChain and Workers to cheap/free defaultWorkerCliChain with deduped free tail', () => {
    const leadChain = [
      { cli: 'codex', model: 'gpt-6.2-sol' },
      { cli: 'claude', model: 'claude-sonnet-5-5' },
    ];
    const workerChain = [{ cli: 'opencode', model: 'opencode/deepseek-v4.1-flash-free' }];
    const freeTail = [
      { cli: 'opencode', model: 'opencode/deepseek-v4.1-flash-free' },
      { cli: 'gemini', model: 'gemini-2.5-flash' },
    ];

    const leadEffective = chainOf(mkAgent('mira', 'lead'), leadChain, {
      isLead: true,
      defaultWorkerCliChain: workerChain,
      freeFallbackTail: freeTail,
    });
    expect(leadEffective).toEqual([
      { cli: 'codex', model: 'gpt-6.2-sol' },
      { cli: 'claude', model: 'claude-sonnet-5-5' },
      { cli: 'opencode', model: 'opencode/deepseek-v4.1-flash-free' },
      { cli: 'gemini', model: 'gemini-2.5-flash' },
    ]);

    const workerEffective = chainOf(mkAgent('arun', 'backend'), leadChain, {
      isLead: false,
      defaultWorkerCliChain: workerChain,
      freeFallbackTail: freeTail,
    });
    expect(workerEffective).toEqual([
      { cli: 'opencode', model: 'opencode/deepseek-v4.1-flash-free' },
      { cli: 'gemini', model: 'gemini-2.5-flash' },
    ]);
  });

  it('picks cheap/free for Workers immediately and falls Lead back to $0 free models when all paid CLIs are benched', async () => {
    await writeQuota({
      defaultCliChain: [
        { cli: 'codex', model: 'gpt-6.2-sol' },
        { cli: 'claude', model: 'claude-sonnet-5-5' },
      ],
      defaultWorkerCliChain: [
        { cli: 'opencode', model: 'opencode/deepseek-v4.1-flash-free' },
        { cli: 'gemini', model: 'gemini-2.5-flash' },
      ],
      autoAppendFreeFallback: true,
    });

    const freeChoices = [
      { cli: 'opencode', model: 'opencode/deepseek-v4.1-flash-free' },
      { cli: 'gemini', model: 'gemini-2.5-flash' },
    ];
    const pick = createPickCli(
      () => new Map(),
      Date.now,
      undefined,
      undefined,
      async (_task, agent) => ({
        isLead: agent.id === 'mira',
        allowFreeFallback: true,
        freeChoices,
      })
    );

    // Before bench: Lead gets flagship codex, Worker gets free opencode!
    const leadPick1 = await pick(mkTask('mira'), mkAgent('mira', 'lead'));
    expect('cli' in leadPick1 && leadPick1.cli).toBe('codex');
    const workerPick = await pick(mkTask('arun'), mkAgent('arun', 'backend'));
    expect('cli' in workerPick && workerPick.cli).toBe('opencode');
    expect('model' in workerPick && workerPick.model).toBe('opencode/deepseek-v4.1-flash-free');

    // Bench BOTH paid CLIs -> Lead automatically falls back to $0 free model instead of stalling!
    await benchSource('codex', Date.now() + 60_000, '5h usage limit');
    await benchSource('claude', Date.now() + 60_000, '5h usage limit');
    const leadFallback = await pick(mkTask('mira'), mkAgent('mira', 'lead'));
    expect('cli' in leadFallback && leadFallback.cli).toBe('opencode');
    expect('model' in leadFallback && leadFallback.model).toBe('opencode/deepseek-v4.1-flash-free');
  });

  it('classifies Antigravity 404 (model-scoped) and OpenCode Free usage exceeded (source-scoped) failover', () => {
    const v404 = classifyLimit('agy NOT_FOUND (code 404): Requested entity was not found.');
    expect(v404?.modelScoped).toBe(true);
    const vFree = classifyLimit('Free usage exceeded, subscribe to Go [retrying in 1h 11m attempt #1]');
    expect(vFree?.modelScoped).toBeUndefined();
    expect(vFree?.cooldownMs).toBe(71 * 60_000);
  });

  it('spreads concurrent workers across different $0 free models instead of hammering slot #0 simultaneously', async () => {
    await writeQuota({
      defaultWorkerCliChain: [
        { cli: 'opencode', model: 'opencode/deepseek-v4.1-flash-free' },
        { cli: 'opencode', model: 'opencode/nemotron-3.5-super-vl-free' },
        { cli: 'opencode', model: 'opencode/mimo-v2.6-flash-free' },
      ],
    });
    const pick = createPickCli(
      () => new Map(),
      Date.now,
      undefined,
      async () => (c) => c.cli === 'opencode' && /-free$/.test(c.model ?? ''),
      async () => ({ isLead: false, allowFreeFallback: true, freeChoices: [] })
    );
    const p1 = await pick(mkTask('nova'), mkAgent('nova', 'game'));
    const p2 = await pick(mkTask('arun'), mkAgent('arun', 'backend'));
    const p3 = await pick(mkTask('lena'), mkAgent('lena', 'frontend'));
    const models = [p1, p2, p3].map((p) => ('model' in p ? p.model : ''));
    expect(new Set(models).size).toBe(3);
  });

  it('updates lead.md role pack to forbid Lead coding dominance and require DAG QA chaining', () => {
    const lead = roleCatalog().get('lead');
    expect(lead).toBeDefined();
    expect(lead?.soul).toContain('Never code what a teammate owns');
    expect(lead?.soul).toContain('dependsOn');
    expect(lead?.soul).toContain('resolve_decision');
  });
});
