/**
 * Unit tests for claude-print-runner (S5: one-shot `claude -p` via child_process).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';

interface FakeChild extends EventEmitter {
  pid?: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  stdin: EventEmitter & { end: ReturnType<typeof vi.fn> };
  stdout: EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
  stderr: EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
  kill: ReturnType<typeof vi.fn>;
}

const { spawnMock, lastChild } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  lastChild: { current: null as FakeChild | null },
}));

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  return { ...actual, spawn: spawnMock };
});

import { buildClaudePrintArgs, buildClaudePrintEnv, runClaudePrint } from '../src/claude-print-runner.js';

function makeFakeChild(pid = 424242): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdin = Object.assign(new EventEmitter(), { end: vi.fn() });
  child.stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  child.stderr = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  child.kill = vi.fn();
  lastChild.current = child;
  return child;
}

beforeEach(() => {
  spawnMock.mockReset();
  lastChild.current = null;
});

describe('claude-print-runner', () => {
  it('buildClaudePrintArgs formats print-mode argv', () => {
    expect(buildClaudePrintArgs('haiku')).toEqual(['-p', '--model', 'haiku', '--output-format', 'text']);
  });

  it('buildClaudePrintEnv augments PATH and removes CLAUDECODE', () => {
    const prev = process.env.CLAUDECODE;
    process.env.CLAUDECODE = '1';
    try {
      const env = buildClaudePrintEnv();
      expect(env.CLAUDECODE).toBeUndefined();
      expect(typeof env.PATH).toBe('string');
      expect(env.PATH!.length).toBeGreaterThan(0);
    } finally {
      if (prev === undefined) delete process.env.CLAUDECODE;
      else process.env.CLAUDECODE = prev;
    }
  });

  it('writes prompt to stdin and collects stdout/stderr until close', async () => {
    const child = makeFakeChild();
    spawnMock.mockReturnValue(child);

    const run = runClaudePrint({ prompt: 'hello world', model: 'haiku' });
    expect(spawnMock).toHaveBeenCalledWith(
      'claude',
      ['-p', '--model', 'haiku', '--output-format', 'text'],
      expect.objectContaining({ stdio: ['pipe', 'pipe', 'pipe'] })
    );
    expect(child.stdin.end).toHaveBeenCalledWith('hello world');

    child.stdout.emit('data', 'IDLE\n');
    child.stderr.emit('data', 'warn');
    child.emit('close', 0);

    await expect(run.result).resolves.toEqual({ stdout: 'IDLE\n', stderr: 'warn' });
  });

  it('resolves (never rejects) with error message in stderr on spawn error', async () => {
    const child = makeFakeChild();
    spawnMock.mockReturnValue(child);

    const run = runClaudePrint({ prompt: 'hi', model: 'haiku' });
    child.emit('error', new Error('spawn claude ENOENT'));

    const res = await run.result;
    expect(res.stdout).toBe('');
    expect(res.stderr).toContain('ENOENT');
  });

  it('kill() terminates the child and is idempotent', async () => {
    const child = makeFakeChild(99999999); // non-existent pid so process.kill(-pid) falls back to child.kill()
    spawnMock.mockReturnValue(child);

    const run = runClaudePrint({ prompt: 'hi', model: 'haiku' });
    run.kill();
    expect(child.kill).toHaveBeenCalledTimes(1);

    child.emit('close', 1);
    await run.result;
    // After close, kill() is a no-op
    run.kill();
    expect(child.kill).toHaveBeenCalledTimes(1);
  });
});
