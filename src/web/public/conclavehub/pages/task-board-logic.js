/** @fileoverview The Task board's sorting and grouping, without any page around it. */
import { taskNeedsAction } from '../action-dot.js';

/** [name, test, what it means], in the order a person should look at them. */
export const COLUMNS = [
  ['Needs you', taskNeedsAction, 'Check the result or try again'],
  ['Working', (t) => t.state === 'running', 'An agent is on it'],
  ['Up next', (t) => (t.state === 'blocked' || t.state === 'queued') && !taskNeedsAction(t), 'Starts by itself'],
  ['Done', (t) => t.state === 'done' || t.state === 'cancelled', 'Finished'],
];

export const STATE = {
  blocked: 'Up next',
  queued: 'Up next',
  running: 'Working',
  review: 'Check the result',
  failed: 'Failed',
  done: 'Done',
  cancelled: 'Cancelled',
};

/** Why a task stands still, in plain words: the server's own notes name tasks by id. */
export function plainReason(t, byId, full = false) {
  const names = (t.dependsOn ?? []).map((id) => byId.get(id)).filter((d) => d && d.state !== 'done');
  if (t.state === 'blocked')
    return names.length ? `Starts after: ${names.map((d) => d.title).join(', ')}` : 'Waits for another task';
  const reason = (t.reason ?? '').trim();
  if (t.state === 'review' && /^waiting for lead/.test(reason)) return 'Finished. Look at the result, then accept it.';
  if (/^upstream task \S+ (failed|cancelled)$/.test(reason)) return 'Not started: a task before it did not finish.';
  if (t.waiting === 'budget')
    return `Stopped: it used up its budget of $${t.budgetUsd}. It goes on when you add the same again.`;
  if (t.waiting === 'provider') return 'Waits until a provider is free.';
  if (t.waiting === 'quota') return 'Waits for quota. It goes on by itself.';
  if (t.state === 'running' && t.deadlineAt && Date.now() > t.deadlineAt)
    return 'Slower than expected, but still working.';
  if (reason.startsWith('every CLI in the chain was tried'))
    return full ? `No AI model could take it. ${reason.split('last: ')[1] ?? ''}`.trim() : 'No AI model could take it.';
  return reason.replace(/^could not start worker: /, 'Could not start: ');
}

const DAY = 86_400_000;
const midnight = (ts) => new Date(ts).setHours(0, 0, 0, 0);

/** [changed in the last week, older]. */
export function splitOld(tasks, now = Date.now()) {
  const recent = tasks.filter((t) => now - t.updatedAt < 7 * DAY);
  return [recent, tasks.filter((t) => !recent.includes(t))];
}

/** [[midnight, tasks]], newest day and newest task first. */
export function groupByDay(tasks) {
  const days = new Map();
  for (const t of [...tasks].sort((a, b) => b.updatedAt - a.updatedAt)) {
    const day = midnight(t.updatedAt);
    if (!days.has(day)) days.set(day, []);
    days.get(day).push(t);
  }
  return [...days];
}

/** Midnights of the whole weeks, Monday first, that hold this moment's month. */
export function monthDays(ts) {
  const d = new Date(ts);
  const [y, m] = [d.getFullYear(), d.getMonth()];
  const lead = (new Date(y, m, 1).getDay() + 6) % 7;
  const weeks = Math.ceil((lead + new Date(y, m + 1, 0).getDate()) / 7);
  return Array.from({ length: weeks * 7 }, (_, i) => new Date(y, m, 1 - lead + i).getTime());
}

export function dayLabel(day, now = Date.now()) {
  const ago = Math.round((midnight(now) - day) / DAY); // rounded: a day is 23 or 25 hours when the clocks change
  if (ago === 0) return 'Today';
  if (ago === 1) return 'Yesterday';
  return new Date(day).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' });
}

/**
 * Tasks linked by `dependsOn`, as plans, latest first. `layers[n]` waits for tasks up to layer n-1.
 */
export function planGroups(tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const near = new Map(tasks.map((t) => [t.id, new Set()]));
  const before = (t) => (t.dependsOn ?? []).filter((id) => byId.has(id) && id !== t.id);
  for (const t of tasks)
    for (const id of before(t)) {
      near.get(t.id).add(id);
      near.get(id).add(t.id);
    }
  const seen = new Set();
  const plans = [];
  for (const t of tasks) {
    if (seen.has(t.id)) continue;
    const ids = [t.id];
    seen.add(t.id);
    for (const id of ids)
      for (const next of near.get(id))
        if (!seen.has(next)) {
          seen.add(next);
          ids.push(next);
        }
    if (ids.length === 1) continue;
    const mine = ids.map((id) => byId.get(id)).sort((a, b) => a.createdAt - b.createdAt);
    const depth = new Map();
    const depthOf = (x, path = new Set()) => {
      if (depth.has(x.id)) return depth.get(x.id);
      if (path.has(x.id)) return 0; // a circle in bad data
      const under = new Set(path).add(x.id);
      const d = Math.max(-1, ...before(x).map((id) => depthOf(byId.get(id), under))) + 1;
      depth.set(x.id, d);
      return d;
    };
    const layers = [];
    for (const x of mine) (layers[depthOf(x)] ??= []).push(x);
    plans.push({
      id: mine[0].id,
      title: mine[0].title,
      at: Math.max(...mine.map((x) => x.updatedAt)),
      tasks: mine,
      layers: layers.filter(Boolean),
    });
  }
  return plans.sort((a, b) => b.at - a.at);
}
