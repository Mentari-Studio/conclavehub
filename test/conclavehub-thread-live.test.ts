/** Live Room phase 1: the thread live card's summary and the notices it raises (pure parts). */
import { describe, it, expect } from 'vitest';
import {
  approvalNotice,
  elapsed,
  taskNotice,
  threadKey,
  threadRecap,
  threadSummaries,
} from '../src/web/public/conclavehub/live-room/thread-live.js';

const origin = { workspace: 'ws', channel: 'general', thread: 'm-1' };
const task = (id: string, over: Record<string, unknown>) => ({
  id,
  title: `Task ${id}`,
  from: 'mira',
  to: 'lena',
  state: 'running',
  createdAt: 1000,
  updatedAt: 1000,
  origin,
  ...over,
});

describe('threadSummaries', () => {
  it('groups tasks by thread, ranks each agent by its most urgent state, and counts progress', () => {
    const tasks = [
      task('a', { to: 'lena', state: 'running', workerSessionId: 's-lena' }),
      task('b', { to: 'theo', state: 'done', endedAt: 5000 }),
      task('c', { to: 'theo', state: 'queued', createdAt: 900 }),
      task('x', { origin: undefined }),
      task('y', { origin: { ...origin, thread: 'm-2' }, state: 'done' }),
    ];
    const all = threadSummaries(tasks, new Set(['s-lena']));
    expect([...all.keys()].sort()).toEqual([threadKey(origin), threadKey({ ...origin, thread: 'm-2' })].sort());
    const s = all.get(threadKey(origin))!;
    expect(s).toMatchObject({ total: 3, done: 1, failed: 0, open: 2, live: true, needs: true, startedAt: 900 });
    expect(s.agents.map((a: { id: string; state: string }) => [a.id, a.state])).toEqual([
      ['lena', 'needs'],
      ['mira', 'working'],
      ['theo', 'queued'],
    ]);
    expect(s.agents.find((a: { id: string }) => a.id === 'mira').doing).toBe('Waiting on the team');
  });

  it('a thread whose tasks all ended is not live and has an end time', () => {
    const s = threadSummaries([
      task('a', { state: 'done', endedAt: 4000 }),
      task('b', { to: 'theo', state: 'failed', endedAt: 6000 }),
    ]).get(threadKey(origin))!;
    expect(s).toMatchObject({ live: false, needs: false, failed: 1, endedAt: 6000 });
    expect(s.agents.find((a: { id: string }) => a.id === 'mira').state).toBe('done');
  });

  it('a step that waits for another one or for the check is not done, and nothing is finished yet', () => {
    const tasks = [
      task('a', { state: 'done', endedAt: 4000 }),
      task('b', { to: 'theo', state: 'blocked' }),
      task('c', { to: 'eve', state: 'review' }),
    ];
    const s = threadSummaries(tasks).get(threadKey(origin))!;
    expect(s).toMatchObject({ live: true, open: 2, done: 1 });
    const state = (id: string) => s.agents.find((a: { id: string }) => a.id === id).state;
    expect([state('lena'), state('theo'), state('eve')]).toEqual(['done', 'queued', 'review']);
  });

  it('a task from the user shows no sender row', () => {
    const s = threadSummaries([task('a', { from: 'human' })]).get(threadKey(origin))!;
    expect(s.agents.map((a: { id: string }) => a.id)).toEqual(['lena']);
  });
});

describe('threadRecap', () => {
  it('lists tasks in order with their outcome, files once, and sums the reported test results', () => {
    const s = threadSummaries([
      task('b', {
        to: 'theo',
        state: 'failed',
        reason: 'contrast 3.9:1',
        createdAt: 2000,
        result: {
          status: 'failed',
          summary: 'x',
          files: ['/c/style.css'],
          evidence: ['Tests:       1 failed, 11 passed, 12 total'],
        },
      }),
      task('a', {
        state: 'done',
        result: {
          status: 'done',
          summary: 'Menu built.',
          files: ['/c/index.html', '/c/style.css'],
          evidence: ['no tests here'],
        },
      }),
      task('c', { to: 'arun', state: 'cancelled', createdAt: 3000 }),
    ]).get(threadKey(origin))!;
    const r = threadRecap(s);
    expect(r.rows.map((x: { agent: string; state: string; text: string }) => [x.agent, x.state, x.text])).toEqual([
      ['lena', 'done', 'Menu built.'],
      ['theo', 'failed', 'contrast 3.9:1'],
      ['arun', 'cancelled', 'Stopped.'],
    ]);
    expect(r.files).toEqual(['/c/style.css', '/c/index.html']);
    expect(r.tests).toEqual({ passed: 11, failed: 1, skipped: 0 });
  });
});

describe('notices', () => {
  const name = (id: string) => id[0].toUpperCase() + id.slice(1);

  it('a failed task says so; the last open task ending says the work finished', () => {
    const failed = task('a', { state: 'failed' });
    expect(taskNotice(failed, [failed, task('b', { to: 'theo' })], name)).toMatchObject({
      kind: 'failed',
      title: 'Lena failed',
    });
    const done = task('b', { to: 'theo', state: 'done' });
    expect(taskNotice(done, [task('a', {}), done], name)).toBeNull();
    expect(taskNotice(done, [task('a', { state: 'done' }), done], name)).toMatchObject({
      kind: 'done',
      title: 'Work finished',
      body: '2/2 tasks done',
    });
    const red = task('b', { to: 'theo', state: 'done', check: { ok: false, what: 'npm test' } });
    expect(taskNotice(red, [red], name)).toMatchObject({ title: 'Work finished, but its check is red' });
    expect(taskNotice(task('z', { state: 'done', origin: undefined }), [], name)).toBeNull();
  });

  it('a thread stopped by the user says it stopped', () => {
    const a = task('a', { state: 'cancelled' });
    expect(taskNotice(a, [a, task('b', { state: 'cancelled' })], name)).toMatchObject({ title: 'Work stopped' });
  });

  it('a prompt waiting in a thread worker session needs the user; idle prompts and other sessions do not', () => {
    const tasks = [task('a', { workerSessionId: 's-1' })];
    expect(approvalNotice({ id: 'p', sessionId: 's-1', kind: 'permission' }, tasks, name)).toMatchObject({
      kind: 'needs',
      title: 'Lena needs you',
    });
    expect(approvalNotice({ id: 'p', sessionId: 's-1', kind: 'idle' }, tasks, name)).toBeNull();
    expect(approvalNotice({ id: 'p', sessionId: 's-9', kind: 'permission' }, tasks, name)).toBeNull();
  });

  it('elapsed reads as minutes, then hours', () => {
    expect(elapsed(0)).toBe('0 min');
    expect(elapsed(12 * 60_000)).toBe('12 min');
    expect(elapsed(65 * 60_000)).toBe('1 h 5 min');
    expect(elapsed(120 * 60_000)).toBe('2 h');
  });
});
