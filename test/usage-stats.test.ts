import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgent, recordAgentSession } from '../src/agents/agent-store.js';
import { claudeProjectDirName } from '../src/case-rename.js';
import { aggregateUsage, periodStart, priceOf, scanUsage, usageStats } from '../src/agents/usage-stats.js';
import { resetConclaveHubDbForTests } from '../src/agents/conclavehub-db.js';

let root: string;
let claudeDir: string;
const saved = { claude: process.env.CLAUDE_CONFIG_DIR, codex: process.env.CODEX_HOME };
const T = '2026-12-20T10:00:00.000Z';
const NOW = Date.parse('2026-12-21T12:00:00.000Z');

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'usage-stats-'));
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  process.env.CODEX_HOME = join(root, 'codex');
  claudeDir = join(root, 'claude', 'projects', claudeProjectDirName('/tmp/us-proj'));
  await mkdir(claudeDir, { recursive: true });
  resetConclaveHubDbForTests();
  await createAgent({ id: 'ag', name: 'Ag' });
});
afterEach(async () => {
  for (const [k, v] of [
    ['CLAUDE_CONFIG_DIR', saved.claude],
    ['CODEX_HOME', saved.codex],
  ] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await rm(root, { recursive: true, force: true });
});

const cRow = (id: string, model: string, u: Record<string, unknown>, ts = T) =>
  JSON.stringify({ timestamp: ts, message: { id, model, usage: u } });
const total = async () => (await usageStats('all', 0, NOW)).totals;
const claudeSession = (id: string) =>
  recordAgentSession(id, { agentId: 'ag', startedAt: 1, mode: 'claude', workingDir: '/tmp/us-proj' });

describe('claude usage', () => {
  it('counts a message once (repeated rows, copied rows in a resumed file), with subagents, and cache split', async () => {
    await claudeSession('s1');
    await claudeSession('s2');
    const u = {
      input_tokens: 5,
      cache_read_input_tokens: 100,
      cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 20 },
      output_tokens: 7,
    };
    await writeFile(
      join(claudeDir, 's1.jsonl'),
      [cRow('m1', 'claude-opus-5-5', u), cRow('m1', 'claude-opus-5-5', u), '{"torn'].join('\n')
    );
    await writeFile(
      join(claudeDir, 's2.jsonl'),
      [cRow('m1', 'claude-opus-5-5', u), cRow('m2', 'claude-opus-5-5', { input_tokens: 1, output_tokens: 1 })].join(
        '\n'
      )
    );
    await mkdir(join(claudeDir, 's1', 'subagents'), { recursive: true });
    await writeFile(
      join(claudeDir, 's1', 'subagents', 'agent-x.jsonl'),
      cRow('m3', 'claude-haiku-5-5', { input_tokens: 2, output_tokens: 3 })
    );
    await scanUsage(0);
    expect(await total()).toMatchObject({ requests: 3, input: 5 + 10 + 20 + 1 + 2, cached: 100, output: 7 + 1 + 3 });
  });

  it('is idempotent on rescan and keeps usage after the transcript is deleted', async () => {
    await claudeSession('s1');
    const m1 = cRow('m1', 'claude-opus-5-5', { input_tokens: 4, output_tokens: 6 });
    await writeFile(join(claudeDir, 's1.jsonl'), m1);
    await scanUsage(0);
    await scanUsage(0);
    expect((await total()).requests).toBe(1);
    await writeFile(
      join(claudeDir, 's1.jsonl'),
      [m1, cRow('m4', 'claude-opus-5-5', { input_tokens: 1, output_tokens: 1 })].join('\n')
    );
    await scanUsage(0);
    expect((await total()).requests).toBe(2);
    await rm(join(claudeDir, 's1.jsonl'));
    await scanUsage(0);
    expect(await total()).toMatchObject({ requests: 2, input: 5, output: 7 });
  });

  it('survives an unreadable file', async () => {
    await claudeSession('s1');
    await mkdir(join(claudeDir, 's1.jsonl')); // a directory where the file should be
    await expect(scanUsage(0)).resolves.toBeUndefined();
  });
});

describe('codex usage', () => {
  const ev = (ts: string, total: number, last: Record<string, number>) =>
    JSON.stringify({
      timestamp: ts,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: { total_token_usage: { total_tokens: total }, last_token_usage: last },
      },
    });
  const meta = (originator: string) =>
    JSON.stringify({ type: 'session_meta', payload: { originator, model_provider: 'openai' } });
  const turn = (model: string) => JSON.stringify({ type: 'turn_context', payload: { model } });

  it('uses per-call usage once, subtracts cached from input, follows a model switch, ignores foreign rollouts', async () => {
    await recordAgentSession('cx1', { agentId: 'ag', startedAt: 1, mode: 'codex' });
    const dir = join(root, 'codex', 'sessions', '2026', '12', '20');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'rollout-a.jsonl'),
      [
        meta('conclavehub_cx1'),
        turn('gpt-a'),
        ev(T, 100, { input_tokens: 100, cached_input_tokens: 60, output_tokens: 10 }),
        ev(T, 100, { input_tokens: 100, cached_input_tokens: 60, output_tokens: 10 }), // repeated event
        turn('gpt-b'),
        ev('2026-12-20T10:01:00.000Z', 250, { input_tokens: 140, cached_input_tokens: 0, output_tokens: 10 }),
      ].join('\n')
    );
    await writeFile(
      join(dir, 'rollout-b.jsonl'),
      [meta('codex-tui'), turn('gpt-a'), ev(T, 999, { input_tokens: 999, output_tokens: 1 })].join('\n')
    );
    await scanUsage(0);
    const s = await usageStats('all', 0, NOW);
    expect(s.totals).toMatchObject({ requests: 2, input: 40 + 140, cached: 60, output: 20 });
    expect(s.models.map((m) => m.key).sort()).toEqual(['gpt-a', 'gpt-b']);
    expect(s.providers[0].label).toBe('OpenAI');
  });
});

describe('not reported, price and periods', () => {
  it('lists CLIs without dated tokens instead of counting them as 0', async () => {
    await recordAgentSession('o1', { agentId: 'ag', startedAt: 1, mode: 'opencode' });
    await recordAgentSession('o2', { agentId: 'ag', startedAt: 2, mode: 'opencode' });
    await recordAgentSession('sh', { agentId: 'ag', startedAt: 3, mode: 'shell' });
    expect((await usageStats('all', 0, NOW)).notReported).toEqual([{ cli: 'opencode', sessions: 2 }]);
  });

  it('prices Claude models, and says "no price" (null) for unknown ones', () => {
    expect(priceOf('claude-opus-5-5')?.output).toBe(20);
    expect(priceOf('claude-opus-4-20250514')?.output).toBe(75);
    expect(priceOf('gpt-6.2-sol')).toBeUndefined();
    const base = {
      ts: NOW - 1000,
      provider: 'x',
      cacheRead: 1_000_000,
      write5m: 1_000_000,
      write1h: 0,
      output: 1_000_000,
      agent: 'a',
      agentName: 'A',
      workspace: '',
    };
    const s = aggregateUsage(
      [
        { ...base, model: 'claude-opus-5-5', input: 1_000_000 },
        { ...base, model: 'mystery', input: 5 },
      ],
      { period: 'all', now: NOW, tzOffsetMin: 0 }
    );
    expect(s.totals.cost).toBeCloseTo(4 + 0.2 + 5 + 20);
    expect(s.totals.unpriced).toBe(1);
    expect(s.models.find((m) => m.key === 'mystery')?.cost).toBeNull();
  });

  it('cuts periods on the local day', () => {
    const now = Date.parse('2026-12-21T01:30:00.000Z'); // 20 Dec 18:30 in UTC-7
    const tz = 420;
    expect(periodStart('today', now, tz)).toBe(Date.parse('2026-12-20T07:00:00.000Z'));
    expect(periodStart('7d', now, tz)).toBe(Date.parse('2026-12-14T07:00:00.000Z'));
    expect(periodStart('24h', now, tz)).toBe(now - 86_400_000);
    expect(periodStart('all', now, tz)).toBe(0);
    const e = (ts: number) => ({
      ts,
      model: 'm',
      provider: 'p',
      input: 1,
      cacheRead: 0,
      write5m: 0,
      write1h: 0,
      output: 0,
      agent: 'a',
      agentName: 'A',
      workspace: '',
    });
    const s = aggregateUsage([e(Date.parse('2026-12-20T06:59:59Z')), e(Date.parse('2026-12-20T07:00:00Z'))], {
      period: 'today',
      now,
      tzOffsetMin: tz,
    });
    expect(s.totals.requests).toBe(1);
    expect(s.bucket).toBe('hour');
  });
});
