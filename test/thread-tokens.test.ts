import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resetConclaveHubDbForTests } from '../src/agents/conclavehub-db.js';
import { recordThreadTokens, setThreadTokenLimit, threadTokens } from '../src/agents/thread-tokens.js';
import { createThreadTokenTracker } from '../src/web/thread-token-tracker.js';

const first = { workspace: 'ws', channel: 'general', thread: 'm-first' };
const second = { ...first, thread: 'm-second' };

beforeEach(() => resetConclaveHubDbForTests());
afterEach(() => resetConclaveHubDbForTests());

it('persists a separate optional limit, counts revised samples once and preserves their original attribution', () => {
  expect(threadTokens(first)).toEqual({ tokens: 0, limit: null, reached: false });
  setThreadTokenLimit(first, 50);
  expect(recordThreadTokens(first, 'usage-1', 30)).toBeUndefined();
  expect(recordThreadTokens(second, 'usage-1', 30)).toBeUndefined();
  expect(recordThreadTokens(second, 'usage-1', 54)).toEqual(first);
  expect(recordThreadTokens(second, 'usage-1', 70)).toBeUndefined();
  expect(threadTokens(first)).toEqual({ tokens: 70, limit: 50, reached: true });
  expect(threadTokens(second).tokens).toBe(0);
  setThreadTokenLimit(first, null);
  expect(threadTokens(first)).toEqual({ tokens: 70, limit: null, reached: false });
});

it('adds a split to a replayed total without double counting and updates revised samples', () => {
  recordThreadTokens(first, 'legacy', 15);
  recordThreadTokens(first, 'sample', 40);
  recordThreadTokens(second, 'sample', 40, { input: 30, output: 10 });
  recordThreadTokens(second, 'sample', 40, { input: 30, output: 10 });
  recordThreadTokens(second, 'sample', 45, { input: 30, output: 15 });
  setThreadTokenLimit(first, 65);
  expect(threadTokens(first)).toEqual({
    tokens: 60,
    limit: 65,
    reached: false,
    breakdown: { input: 30, output: 15 },
  });
  expect(threadTokens(second).tokens).toBe(0);
  recordThreadTokens(first, 'invalid', 3, { input: 3, output: 2 });
  expect(threadTokens(first)).toMatchObject({ tokens: 63, breakdown: { input: 30, output: 15 } });
});

it('attributes a shared transcript by turn, counts a dedicated worker, and replays safely after restart', async () => {
  const home = await mkdtemp(join(tmpdir(), 'conclavehub-thread-token-test-'));
  const originAt = Date.now();
  const sample = (offset: number, tokens: number) =>
    JSON.stringify({
      type: 'assistant.usage',
      timestamp: new Date(originAt + offset).toISOString(),
      data: { inputTokens: tokens - 1, outputTokens: 1 },
    });
  const paths = (id: string) => join(home, 'session-state', id);
  try {
    await mkdir(paths('chat'), { recursive: true });
    await mkdir(paths('worker'), { recursive: true });
    await writeFile(
      join(paths('chat'), 'events.jsonl'),
      [sample(5, 12), sample(25, 20), sample(45, 99)].join('\n') + '\n'
    );
    await writeFile(join(paths('worker'), 'events.jsonl'), sample(9, 19) + '\n');
    const deps = {
      session: (id: string) => ({
        id,
        format: 'copilot-jsonl',
        conversation: id,
        cwd: home,
        createdAt: originAt,
        env: { COPILOT_HOME: home },
      }),
      crossed: vi.fn(async () => {}),
      interrupt: vi.fn(async () => true),
    };
    const tracker = createThreadTokenTracker(deps);
    tracker.track('chat', first, originAt);
    tracker.track('chat', second, originAt + 20);
    tracker.track('chat', undefined, originAt + 40);
    tracker.track('worker', first, originAt, true);
    setThreadTokenLimit(first, 25);
    await tracker.refresh();
    expect(threadTokens(first)).toEqual({
      tokens: 31,
      limit: 25,
      reached: true,
      breakdown: { input: 29, output: 2 },
    });
    expect(threadTokens(second)).toEqual({
      tokens: 20,
      limit: null,
      reached: false,
      breakdown: { input: 19, output: 1 },
    });
    expect(deps.crossed).toHaveBeenCalledExactlyOnceWith(first);
    expect(deps.interrupt).not.toHaveBeenCalled();
    tracker.track('chat', first, originAt + 50);
    await Promise.all([tracker.refresh(), tracker.refresh()]);
    expect(deps.interrupt).toHaveBeenCalledExactlyOnceWith('chat', expect.any(Function));
    await tracker.dispose();
    const restarted = createThreadTokenTracker(deps);
    await restarted.refresh();
    expect(threadTokens(first).tokens).toBe(31);
    expect(threadTokens(second).tokens).toBe(20);
    expect(deps.interrupt).toHaveBeenCalledTimes(1);
    await restarted.dispose();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
