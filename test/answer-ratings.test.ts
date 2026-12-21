import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeConclaveHubDb, resetConclaveHubDbForTests } from '../src/agents/conclavehub-db.js';
import {
  listAnswerRatings,
  recordImplicitSignal,
  summarizeAnswerRatings,
  upsertAnswerRating,
} from '../src/agents/answer-ratings.js';

describe('answer-ratings', () => {
  let dir: string;
  let origDataDir: string | undefined;

  beforeEach(() => {
    origDataDir = process.env.CONCLAVEHUB_DATA_DIR;
    dir = mkdtempSync(join(tmpdir(), 'conclavehub-ratings-'));
    process.env.CONCLAVEHUB_DATA_DIR = dir;
    closeConclaveHubDb();
    resetConclaveHubDbForTests();
  });

  afterEach(() => {
    closeConclaveHubDb();
    if (origDataDir === undefined) delete process.env.CONCLAVEHUB_DATA_DIR;
    else process.env.CONCLAVEHUB_DATA_DIR = origDataDir;
    rmSync(dir, { recursive: true, force: true });
  });

  it('stores up/down ratings, preserves implicit signals, and summarizes by model and complexity', () => {
    recordImplicitSignal(
      { workspaceId: 'ws-1', messageId: 'm-1', agentId: 'dev', cli: 'claude', model: 'sonnet', complexity: 'fast' },
      { verifyPassed: true }
    );
    upsertAnswerRating({
      workspaceId: 'ws-1',
      channelId: 'general',
      messageId: 'm-1',
      agentId: 'dev',
      cli: 'claude',
      model: 'sonnet',
      complexity: 'fast',
      costUsd: 0.02,
      rating: 'up',
    });
    upsertAnswerRating({
      workspaceId: 'ws-1',
      channelId: 'general',
      messageId: 'm-2',
      agentId: 'dev',
      cli: 'codex',
      model: 'gpt-5',
      complexity: 'deep',
      costUsd: 0.08,
      rating: 'down',
      reason: 'incomplete',
      note: 'missed edge case',
    });

    const list = listAnswerRatings({ workspaceId: 'ws-1' });
    expect(list).toHaveLength(2);
    const m1 = list.find((r) => r.messageId === 'm-1');
    expect(m1?.implicit?.verifyPassed).toBe(true);

    const summary = summarizeAnswerRatings(list);
    expect(summary.totalRated).toBe(2);
    expect(summary.up).toBe(1);
    expect(summary.down).toBe(1);
    expect(summary.upRatePct).toBe(50);
    expect(summary.costPerUpUsd).toBe(0.1);
    expect(summary.reasons).toEqual({ incomplete: 1 });
    expect(summary.byModel.find((b) => b.key === 'sonnet')?.upRatePct).toBe(100);
    expect(summary.byComplexity.find((b) => b.key === 'deep')?.upRatePct).toBe(0);
  });
});
