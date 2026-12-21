import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildTraceBundle,
  deleteTrace,
  listTraces,
  recordFlightEvent,
  readTraceEvents,
  redactSecrets,
  stripAnsi,
} from '../src/agents/flight-recorder.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'conclave-flight-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('flight-recorder', () => {
  it('redacts secret keys and token patterns without mutating normal fields', () => {
    const out = redactSecrets({
      cli: 'claude',
      model: 'claude-sonnet-4-6',
      apiKey: 'secret-value-123',
      headers: { Authorization: 'Bearer sk-ant-secret123456789' },
      note: 'failed with sk-or-v1-abc1234567890',
    }) as Record<string, unknown>;

    expect(out.cli).toBe('claude');
    expect(out.model).toBe('claude-sonnet-4-6');
    expect(out.apiKey).toBe('[REDACTED]');
    expect((out.headers as Record<string, unknown>).Authorization).toBe('[REDACTED]');
    expect(out.note).toBe('failed with [REDACTED]');
  });

  it('strips ANSI CSI and OSC escape codes', () => {
    const raw = '\u001B[32mOK\u001B[0m \u001B]0;title\u0007hello';
    expect(stripAnsi(raw)).toBe('OK hello');
  });

  it('records, lists, bundles, and deletes trace events on disk', () => {
    const baseDir = makeTempDir();
    recordFlightEvent(
      {
        traceId: 'th-smoke-1',
        phase: 'ingress',
        kind: 'user.message',
        workspaceId: 'ws-1',
        threadId: 'th-smoke-1',
        summary: 'Run smoke test',
        data: { token: 'ghp_secret1234567890' },
      },
      { baseDir }
    );
    recordFlightEvent(
      {
        traceId: 'th-smoke-1',
        phase: 'routing',
        kind: 'router.pick',
        taskId: 'task-1',
        sessionId: 'sess-1',
        summary: 'Mira -> claude/claude-sonnet-4-6',
      },
      { baseDir }
    );

    const list = listTraces({ baseDir });
    expect(list).toHaveLength(1);
    expect(list[0].traceId).toBe('th-smoke-1');
    expect(list[0].eventCount).toBe(2);
    expect(list[0].phases).toEqual(['ingress', 'routing']);

    const events = readTraceEvents('th-smoke-1', { baseDir });
    expect(events).toHaveLength(2);
    expect(events[0].data?.token).toBe('[REDACTED]');

    const bundle = buildTraceBundle('th-smoke-1', {
      baseDir,
      tasks: [{ id: 'task-1', state: 'done' }],
      quota: { apiKey: 'should-hide', minRemainingPct: 10 },
      ptyTails: { 'sess-1': '\u001B[31merr\u001B[0m\nBearer sk-ant-1234567890' },
    });
    expect(bundle.timeline).toHaveLength(2);
    expect((bundle.quota as Record<string, unknown>).apiKey).toBe('[REDACTED]');
    expect(bundle.ptyTails['sess-1']).toBe('err\n[REDACTED]');

    expect(deleteTrace('th-smoke-1', { baseDir })).toBe(true);
    expect(listTraces({ baseDir })).toHaveLength(0);
  });
});
