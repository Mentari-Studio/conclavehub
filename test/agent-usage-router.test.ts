import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs/promises';
import { agentsRoot, createAgent, getAgent } from '../src/agents/agent-store.js';
import {
  belowFloor,
  benchSource,
  createUsageMonitor,
  parseClaudeOAuthUsage,
  parseOpenRouterKey,
  parseUsageScreen,
  parseUsageScreenWindows,
  readingsFromPlanUsage,
  readQuota,
  writeQuota,
  type UsageReading,
} from '../src/agents/usage-monitor.js';
import { createPickCli } from '../src/agents/auto-router.js';
import { delegate, tick, type DelegationDeps } from '../src/agents/delegation.js';
import { listTasks, type Task } from '../src/agents/task-store.js';
import { resetConclaveHubDbForTests } from '../src/agents/conclavehub-db.js';

beforeEach(async () => {
  await fs.rm(agentsRoot(), { recursive: true, force: true });
  resetConclaveHubDbForTests();
});

describe('usage readers', () => {
  it('takes the tightest window of each plan-usage part', () => {
    const r = readingsFromPlanUsage(
      {
        fiveHour: { usedPercentage: 20, resetAt: 1 },
        sevenDay: { usedPercentage: 85, resetAt: 2 },
        codex: { sevenDay: { usedPercentage: 93, resetAt: 3 } },
        copilot: { monthly: { usedPercentage: 1, resetAt: 4, used: 1, limit: 200 } },
      },
      9
    );
    expect(r.map((x) => [x.source, x.remainingPct, x.resetsAt])).toEqual([
      ['claude', 15, 2],
      ['codex', 7, 3],
      ['copilot', 99, 4],
    ]);
    expect(r[0].windows).toEqual([
      { id: 'fiveHour', label: '5-hour', remainingPct: 80, resetsAt: 1 },
      { id: 'sevenDay', label: 'Weekly', remainingPct: 15, resetsAt: 2 },
    ]);
    expect(readingsFromPlanUsage(null, 0)).toEqual([]);
  });

  it('parses Anthropic Claude Code OAuth usage response into 5-hour and weekly windows', () => {
    const parsed = parseClaudeOAuthUsage({
      five_hour: { utilization: 7.0, utilization_precise: 6.5, resets_at: '2026-12-14T04:00:00Z' },
      seven_day: { utilization: 81.0, utilization_precise: 80.9, resets_at: '2026-12-15T00:00:00Z' },
      seven_day_sonnet: null,
      seven_day_opus: { utilization: 25, resets_at: '2026-12-15T00:00:00Z' },
    });
    expect(parsed?.remainingPct).toBeCloseTo(19.1, 1);
    expect(parsed?.windows).toEqual([
      { id: 'fiveHour', label: '5-hour', remainingPct: 93.5, resetsAt: Date.parse('2026-12-14T04:00:00Z') },
      {
        id: 'sevenDay',
        label: 'Weekly',
        remainingPct: expect.closeTo(19.1, 1),
        resetsAt: Date.parse('2026-12-15T00:00:00Z'),
      },
      { id: 'sevenDayOpus', label: 'Weekly (Opus)', remainingPct: 75, resetsAt: Date.parse('2026-12-15T00:00:00Z') },
    ]);
    expect(parseClaudeOAuthUsage({})).toBeUndefined();
  });

  it('extracts multi-window 5-hour and weekly readings from Antigravity /usage screen', () => {
    const parsed = parseUsageScreenWindows(
      'GEMINI MODELS\n  Weekly Limit Remaining\n    [█████░] 98.57%\n  Five Hour Limit Remaining\n    [████░░] 95.37%\n' +
        'CLAUDE AND GPT MODELS\n  Weekly Limit Remaining\n    [██░░░░] 50.00%\n  Five Hour Limit Remaining\n    [█░░░░░] 22.00%'
    );
    expect(parsed.remainingPct).toBe(95.37);
    expect(parsed.windows).toEqual([
      { id: 'gemini:weekly', label: 'Weekly', group: 'Gemini', remainingPct: 98.57 },
      { id: 'gemini:5-hour', label: '5-hour', group: 'Gemini', remainingPct: 95.37 },
      { id: 'claude-and-gpt:weekly', label: 'Weekly', group: 'Claude And Gpt', remainingPct: 50 },
      { id: 'claude-and-gpt:5-hour', label: '5-hour', group: 'Claude And Gpt', remainingPct: 22 },
    ]);
  });

  it('uses global defaultCliChain when an agent has no custom cliChain', async () => {
    await createAgent({ id: 'global-agent', name: 'GlobalAgent', preferredCli: 'claude' });
    await writeQuota({
      minRemainingPct: 10,
      defaultCliChain: [{ cli: 'claude' }, { cli: 'antigravity' }, { cli: 'codex' }],
    });
    const agent = (await getAgent('global-agent'))!;
    const readings = new Map<string, UsageReading>([
      ['claude', { source: 'claude', label: 'Claude', tier: 'subscription', remainingPct: 4, at: 1 }],
      ['antigravity', { source: 'antigravity', label: 'Antigravity', tier: 'subscription', remainingPct: 85, at: 1 }],
    ]);
    const pick = createPickCli(
      () => readings,
      () => 100
    );
    const chosen = await pick({ id: 't1', title: 'Build UI', brief: 'Ship feature' } as Task, agent);
    expect(chosen).toMatchObject({ cli: 'antigravity' });
  });

  it('reads /usage screens and the OpenRouter key answer', () => {
    expect(parseUsageScreen('Weekly  40% used\n5-hour 92% left')).toBe(60);
    expect(parseUsageScreen('Included: 12.5% used · Auto 3% used')).toBe(87.5);
    // agy 1.5.20 Models & Quota
    expect(
      parseUsageScreen(
        'GEMINI MODELS\n  Weekly Limit Remaining\n    [█████░] 98.57%\n  Five Hour Limit Remaining\n    [████░░] 95.37%\n' +
          'CLAUDE AND GPT MODELS\n  Weekly Limit Remaining\n    [██░░░░] 50.00%'
      )
    ).toBe(95.37);
    expect(parseUsageScreen('nothing here 300% used')).toBeUndefined();
    expect(parseOpenRouterKey({ data: { free_model_daily_requests: { used: 40, limit: 50, remaining: 10 } } })).toEqual(
      {
        remainingPct: 20,
        note: '10/50 free requests today',
      }
    );
    expect(parseOpenRouterKey({ data: {} }).remainingPct).toBeUndefined();
  });

  it('sends the OpenRouter key only to openrouter.ai and reads a local endpoint as up/down', async () => {
    const urls: string[] = [];
    const m = createUsageMonitor({
      planUsage: () => null,
      endpoints: async () => [
        { id: 'openrouter', label: 'OR', baseUrl: 'https://openrouter.ai/api', apiKey: 'k' },
        { id: 'local', label: 'Local', baseUrl: 'http://127.0.0.1:8080' },
      ],
      clisInUse: async () => [],
      probeUsageScreen: async () => null,
      fetch: (async (u: string | URL, init?: RequestInit) => {
        urls.push(`${String(u)} ${JSON.stringify(init?.headers ?? {})}`);
        if (String(u).includes('openrouter'))
          return new Response(JSON.stringify({ data: { free_model_daily_requests: { limit: 50, remaining: 50 } } }));
        throw new Error('down');
      }) as typeof fetch,
      onChange: () => {},
    });
    const list = await m.refresh();
    expect(urls).toEqual([
      'https://openrouter.ai/api/v1/key {"authorization":"Bearer k"}',
      'http://127.0.0.1:8080/v1/models {}',
    ]);
    expect(list.find((x) => x.source === 'local')).toMatchObject({ tier: 'local', remainingPct: 0 });
    expect(list.find((x) => x.source === 'openrouter')).toMatchObject({ tier: 'free', remainingPct: 100 });
  });
});

describe('auto-router', () => {
  it('walks the chain, skipping benched, low and tried sources', async () => {
    await createAgent({
      id: 'coder',
      name: 'Coder',
      cliChain: [
        { cli: 'claude' },
        { cli: 'copilot' },
        { cli: 'opencode', endpoint: 'openrouter', model: 'openrouter/free' },
      ],
    });
    const agent = (await getAgent('coder'))!;
    const readings = new Map<string, UsageReading>([
      ['claude', { source: 'claude', label: 'C', tier: 'subscription', remainingPct: 5, at: 0 }],
    ]);
    const pick = createPickCli(
      () => readings,
      () => 1000
    );
    const task = { id: 't-1', triedClis: [] } as unknown as Task;
    expect(await pick(task, agent)).toEqual({ cli: 'copilot', skipped: expect.stringMatching(/^claude has 5% left/) });
    await benchSource('copilot', 5000, 'limit');
    // Work that runs there goes on: only the quota moves it.
    expect(belowFloor('copilot', readings, await readQuota())).toBeUndefined();
    expect(belowFloor('claude', readings, await readQuota())).toMatch(/^claude has 5% left/);
    expect(await pick(task, agent)).toMatchObject({ endpoint: 'openrouter' });
    const held = await pick({ triedClis: ['openrouter'] } as unknown as Task, agent);
    expect(held).toMatchObject({ hold: expect.stringMatching(/claude has 5% left.*copilot benched/) });
  });

  it('a worker that hits a limit is benched and its task moves to the next CLI', async () => {
    await createAgent({ id: 'coder', name: 'Coder', cliChain: [{ cli: 'claude' }, { cli: 'copilot' }] });
    let hit = false;
    const started: string[] = [];
    const deps: DelegationDeps = {
      startWorker: async (_t, _a, c) => (started.push(c.cli), { sessionId: `s-${started.length}` }),
      sessionAlive: () => true,
      sessionCostUsd: () => 0,
      stopSession: async () => {},
      pickCli: createPickCli(() => new Map()),
      notify: () => {},
      limitHit: (id) => (hit && id === 's-1' ? { reason: 'usage limit', resetAt: Date.now() + 60_000 } : null),
      bench: (s, u, r) => benchSource(s, u, r),
    };
    await delegate({ from: 'human', to: 'coder', title: 't', brief: 'b' }, deps);
    hit = true;
    await tick(deps);
    expect(started).toEqual(['claude', 'copilot']);
    const [t] = await listTasks();
    expect(t).toMatchObject({ state: 'running', cli: 'copilot', triedClis: ['claude'] });
  });

  it('gives an overloaded provider one more try before the next CLI', async () => {
    await createAgent({ id: 'coder', name: 'Coder', cliChain: [{ cli: 'claude' }, { cli: 'copilot' }] });
    const busy = { kind: 'provider' as const, reason: 'overloaded', backoff: true };
    const started: string[] = [];
    const deps: DelegationDeps = {
      startWorker: async (_t, _a, c) => (started.push(c.cli), { sessionId: `s-${started.length}` }),
      sessionAlive: () => true,
      sessionCostUsd: () => 0,
      stopSession: async () => {},
      pickCli: createPickCli(() => new Map()),
      notify: () => {},
      limitHit: (id) => (id === `s-${started.length}` && started.at(-1) === 'claude' ? busy : null),
      whySilent: () => busy,
      bench: (s, u, r) => benchSource(s, u, r),
    };
    await delegate({ from: 'human', to: 'coder', title: 't', brief: 'b' }, deps);
    await tick(deps);
    expect(started).toEqual(['claude', 'claude']);
    await tick(deps);
    expect(started).toEqual(['claude', 'claude', 'copilot']);
  });
});

describe('limit rules (9router-style)', () => {
  it('classifies model, request and source limits', async () => {
    const { classifyLimit, backoffMs, benchKey } = await import('../src/agents/limit-rules.js');
    expect(classifyLimit('Error: No endpoints found for qwen/qwen3-coder:free')).toMatchObject({ modelScoped: true });
    expect(classifyLimit('x is temporarily rate-limited upstream')).toMatchObject({ modelScoped: true, backoff: true });
    expect(classifyLimit('maximum context length is 32768 tokens')).toMatchObject({ requestScoped: true });
    expect(classifyLimit('429 Too Many Requests')).toMatchObject({ backoff: true, reason: 'Too Many Requests' });
    expect(classifyLimit('all tests pass')).toBeNull();
    expect([1, 2, 3, 9].map(backoffMs)).toEqual([300_000, 600_000, 1_200_000, 3_600_000]);
    expect(benchKey('or', 'm:free', true)).toBe('or#m:free');
    expect(benchKey('or', 'm:free', false)).toBe('or');
  });

  it('says why an agent is silent: quota, login, start-up question, provider, or a CLI that stopped', async () => {
    const { classifyLimit, diagnoseSilence } = await import('../src/agents/limit-rules.js');
    expect(diagnoseSilence("You've hit your usage limit", false)).toMatchObject({ backoff: true });
    expect(classifyLimit('Context limit reached · /compact or /clear to continue')).toMatchObject({
      kind: 'context',
      requestScoped: true,
    });
    expect(classifyLimit('429 tests passed, see app.ts:429')).toBeNull();
    expect(classifyLimit('API Error: 429 {"type":"error"}')).toMatchObject({ backoff: true });
    // The Lead writes about our own refusal of its call: no provider said that.
    expect(diagnoseSilence('accept_task: HTTP 409: the task is still in review', false).kind).toBe('unknown');
    expect(diagnoseSilence('Error: User not found.', false).reason).toMatch(/refused the login/);
    expect(diagnoseSilence('Trust this repository?\nPane is dead', true).reason).toMatch(/start-up question/);
    expect(diagnoseSilence('fetch failed', false)).toMatchObject({
      kind: 'provider',
      reason: expect.stringMatching(/did not respond/),
    });
    expect(diagnoseSilence('Invalid API key', false).kind).toBe('login');
    expect(diagnoseSilence('Trust this repository?', true).kind).toBe('harness');
    expect(diagnoseSilence('', true)).toMatchObject({ reason: 'the CLI stopped by itself' });
    expect(diagnoseSilence('> ', false).kind).toBe('unknown');
    // ConclaveHub refused the report: the provider did nothing wrong.
    expect(
      diagnoseSilence('CONFLICT: [TESTS_REFUSED] No test file. Then call report_result again. (HTTP 409)', false).kind
    ).toBe('unknown');
  });

  it('does not take the words in the code an agent writes for its own limit', async () => {
    const { classifyLimit, createLimitWatch } = await import('../src/agents/limit-rules.js');
    const watch = createLimitWatch();
    const hit = classifyLimit("showError('Quota exceeded error: storage is full')");
    expect(hit).not.toBeNull();
    expect(watch('w', hit, true, 0)).toBeNull();
    expect(watch('w', null, true, 60_000)).toBeNull();
    expect(watch('w', hit, true, 130_000)).toBeNull();
    // Still there two minutes later: a CLI that keeps retrying against its limit.
    expect(watch('w', hit, true, 251_000)).toBe(hit);
    expect(watch('idle', hit, false, 0)).toBe(hit);
    const retry = classifyLimit(
      '⬝⬝ Free usage exceeded, subscribe to Go [retrying in 1h 41m 4s attempt #1]   esc interrupt'
    );
    expect(retry).toMatchObject({ kind: 'usage', cooldownMs: 101 * 60_000 + 4_000 });
    expect(retry!.backoff).toBeUndefined();
    expect(watch('w2', retry, true, 0)).toBe(retry);
    expect(classifyLimit("There's an issue with the selected model (x)")).toMatchObject({ kind: 'model' });
  });

  it('backs off per key and a success clears it', async () => {
    const { clearBench, readQuota } = await import('../src/agents/usage-monitor.js');
    await benchSource('or', undefined, 'rate limit', 0);
    await benchSource('or', undefined, 'rate limit', 0);
    expect((await readQuota()).bench.or).toMatchObject({ until: 600_000, level: 2 });
    await clearBench(['or']);
    await benchSource('or', undefined, 'rate limit', 0);
    expect((await readQuota()).bench.or).toMatchObject({ until: 300_000, level: 1 });
  });

  it('rotates pooled entries in their own slots', async () => {
    const { rotatePool } = await import('../src/agents/auto-router.js');
    const pooled = (x: string) => x.startsWith('f');
    expect(rotatePool(['sub', 'f1', 'f2', 'local', 'f3'], pooled, 1)).toEqual(['sub', 'f2', 'f3', 'local', 'f1']);
    expect(rotatePool(['sub', 'f1'], pooled, 1)).toEqual(['sub', 'f1']);
  });

  it('a model bench skips one model only, and free models take turns', async () => {
    await createAgent({
      id: 'coder',
      name: 'Coder',
      cliChain: [
        { cli: 'opencode', endpoint: 'or', model: 'a:free' },
        { cli: 'opencode', endpoint: 'or', model: 'b:free' },
      ],
    });
    const agent = (await getAgent('coder'))!;
    const task = { id: 't-1', triedClis: [] } as unknown as Task;
    const rr = createPickCli(
      () => new Map(),
      () => 1000,
      undefined,
      async () => (c) => !!c.model?.endsWith(':free')
    );
    expect((await rr(task, agent)) as { model: string }).toMatchObject({ model: 'a:free' });
    expect((await rr(task, agent)) as { model: string }).toMatchObject({ model: 'b:free' });
    expect((await rr(task, agent)) as { model: string }).toMatchObject({ model: 'a:free' });
    await benchSource('or#b:free', 5000, 'no endpoints found');
    const plain = createPickCli(
      () => new Map(),
      () => 1000
    );
    expect(await plain({ triedClis: ['or#a:free'] } as unknown as Task, agent)).toMatchObject({
      hold: expect.stringMatching(/or#b:free benched/),
    });
    expect(await plain({ triedClis: ['or#a:free', 'or#b:free'] } as unknown as Task, agent)).toMatchObject({
      exhausted: true,
    });
  });

  it('an empty exit moves to the next entry, a request refusal benches nothing, a spent chain fails', async () => {
    await createAgent({ id: 'coder', name: 'Coder', cliChain: [{ cli: 'claude' }, { cli: 'copilot' }] });
    const alive = new Set<string>();
    const started: string[] = [];
    const benched: string[] = [];
    let refuse = false;
    const deps: DelegationDeps = {
      startWorker: async (_t, _a, c) => {
        started.push(c.cli);
        const id = `s-${started.length}`;
        alive.add(id);
        return { sessionId: id };
      },
      sessionAlive: (id) => alive.has(id),
      sessionCostUsd: () => 0,
      stopSession: async (id) => void alive.delete(id),
      pickCli: createPickCli(() => new Map()),
      notify: () => {},
      limitHit: () => (refuse ? { reason: 'context length', requestScoped: true } : null),
      bench: async (k) => void benched.push(k),
    };
    await delegate({ from: 'human', to: 'coder', title: 't', brief: 'b' }, deps);
    alive.delete('s-1');
    await tick(deps);
    expect(started).toEqual(['claude', 'copilot']);
    expect((await listTasks())[0]).toMatchObject({ state: 'running', triedClis: ['claude'] });
    refuse = true;
    await tick(deps);
    expect(benched).toEqual([]);
    expect((await listTasks())[0]).toMatchObject({
      state: 'failed',
      reason: expect.stringMatching(/every CLI in the chain was tried; last: refused on copilot/),
    });
  });
});
