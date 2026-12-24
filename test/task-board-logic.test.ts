import { describe, expect, it } from 'vitest';
// @ts-expect-error plain browser module without types
import {
  COLUMNS,
  dayLabel,
  groupByDay,
  monthDays,
  plainReason,
  planGroups,
  splitOld,
} from '../src/web/public/conclavehub/pages/task-board-logic.js';

const DAY = 86_400_000;
const now = new Date(2026, 11, 24, 12).getTime();
const task = (id: string, dependsOn: string[] = [], updatedAt = now, state = 'done') => ({
  id,
  title: id,
  dependsOn,
  updatedAt,
  createdAt: updatedAt,
  state,
});

describe('task board logic', () => {
  it('puts every task state in exactly one column', () => {
    for (const state of ['blocked', 'queued', 'running', 'review', 'failed', 'done', 'cancelled'])
      expect(COLUMNS.filter(([, test]: [string, (t: unknown) => boolean]) => test({ state }))).toHaveLength(1);
  });

  it('folds tasks older than a week and groups the rest by day', () => {
    const list = [task('old', [], now - 8 * DAY), task('new'), task('yesterday', [], now - DAY)];
    expect(splitOld(list, now).map((l: { id: string }[]) => l.map((t) => t.id))).toEqual([
      ['new', 'yesterday'],
      ['old'],
    ]);
    const days = groupByDay(list);
    expect(days.map(([, items]: [number, { id: string }[]]) => items[0].id)).toEqual(['new', 'yesterday', 'old']);
    expect(dayLabel(days[0][0], now)).toBe('Today');
    expect(dayLabel(days[1][0], now)).toBe('Yesterday');
  });

  it('splits linked tasks into plans, in the order they start', () => {
    const plans = planGroups([
      task('build', [], now - 3),
      task('test', ['build'], now - 2),
      task('review', ['build', 'test'], now - 1),
      task('alone'),
      task('gone', ['deleted-task']),
      task('other', [], now - DAY),
      task('after-other', ['other'], now - DAY),
    ]);
    expect(plans).toHaveLength(2);
    expect(plans[0].layers.map((l: { id: string }[]) => l.map((t) => t.id))).toEqual([['build'], ['test'], ['review']]);
  });

  it('survives tasks that wait for each other in a circle', () => {
    const plans = planGroups([task('a', ['b']), task('b', ['a'])]);
    expect(plans[0].layers.flat()).toHaveLength(2);
  });

  it('lays a month out in whole weeks from Monday', () => {
    const days = monthDays(now); // December 2026 starts on a Tuesday
    expect(days).toHaveLength(35);
    expect(new Date(days[0]).toDateString()).toBe('Mon Nov 30 2026');
    expect(days).toContain(new Date(2026, 11, 24).getTime());
  });

  it('says why a task stands still without task ids', () => {
    const byId = new Map([['t-1', { id: 't-1', title: 'Build the page', state: 'running' }]]);
    expect(plainReason({ state: 'blocked', dependsOn: ['t-1'], reason: 'waiting on t-1' }, byId)).toBe(
      'Starts after: Build the page'
    );
    expect(plainReason({ state: 'failed', reason: 'upstream task t-1 failed' }, byId)).not.toContain('t-1');
    expect(plainReason({ state: 'failed', reason: 'Tests are red' }, byId)).toBe('Tests are red');
  });
});
