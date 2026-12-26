/**
 * @fileoverview What happens in a thread now: its tasks, who works, what was learned.
 */
import { useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api } from '../api.js';
import { onResync, reloadOn, subscribe } from '../events.js';
import { parseTestOutput } from './screen-logic.js';

export const OPEN = new Set(['blocked', 'queued', 'running', 'review']);

const STATE_RANK = { needs: 0, failed: 1, working: 2, review: 3, queued: 4, cancelled: 5, done: 6 };

export const STATE_LABEL = {
  needs: 'Needs you',
  failed: 'Failed',
  working: 'Working',
  review: 'In review',
  queued: 'Queued',
  cancelled: 'Cancelled',
  done: 'Done',
};

/** The key of a thread: workspace, channel and root message id. */
export const threadKey = (o) => `${o.workspace}:${o.channel}:${o.thread}`;

/**
 * Pure: the live summary of every thread with tasks. `waiting` holds the session ids with a prompt
 * waiting on a human. Each agent shows its most urgent state; a task's sender with no task of its own
 * shows as waiting on the team while work is open.
 */
export function threadSummaries(tasks, waiting = new Set(), byChannel = false) {
  const byThread = new Map();
  for (const t of tasks) {
    if (!t.origin?.workspace || !t.origin.channel || !t.origin.thread) continue;
    if (byChannel && !OPEN.has(t.state)) continue;
    const key = byChannel
      ? liveRoomId({ workspace: t.origin.workspace, channel: t.origin.channel })
      : threadKey(t.origin);
    if (!byThread.has(key)) byThread.set(key, []);
    byThread.get(key).push(t);
  }
  const out = new Map();
  for (const [key, list] of byThread) {
    const agents = new Map();
    const put = (id, state, doing) => {
      const cur = agents.get(id);
      if (!cur || STATE_RANK[state] < STATE_RANK[cur.state]) agents.set(id, { id, state, doing });
    };
    for (const t of list) {
      const state =
        t.state === 'running'
          ? t.workerSessionId && waiting.has(t.workerSessionId)
            ? 'needs'
            : 'working'
          : t.state === 'blocked'
            ? 'queued'
            : t.state;
      put(t.to, state, t.title);
    }
    const open = list.filter((t) => OPEN.has(t.state)).length;
    const live = open > 0;
    for (const t of list) {
      if (t.from === 'human' || agents.has(t.from)) continue;
      agents.set(t.from, { id: t.from, state: live ? 'working' : 'done', doing: live ? 'Waiting on the team' : '' });
    }
    const ended = list.map((t) => t.endedAt ?? t.updatedAt ?? 0);
    out.set(key, {
      key,
      tasks: list,
      total: list.length,
      done: list.filter((t) => t.state === 'done').length,
      failed: list.filter((t) => t.state === 'failed').length,
      open,
      live,
      needs: [...agents.values()].some((a) => a.state === 'needs'),
      startedAt: Math.min(...list.map((t) => t.createdAt)),
      endedAt: live ? undefined : Math.max(...ended),
      agents: [...agents.values()].sort((a, b) => STATE_RANK[a.state] - STATE_RANK[b.state]),
    });
  }
  return out;
}

/** Pure: accepted with a red server check, and no later step's check was green (same rule as thread-recap.ts). */
function acceptedRed(tasks) {
  const done = tasks.filter((t) => t.state === 'done');
  return done.some(
    (t) => t.check?.ok === false && !done.some((o) => o.check?.ok && (o.endedAt ?? 0) > (t.endedAt ?? 0))
  );
}

/**
 * Pure: what the finished card shows (Live Room phase 2): one row per task in order, the files touched
 * (once each) and the test results the workers reported as evidence, summed.
 */
export function threadRecap(summary) {
  const rows = [...summary.tasks]
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((t) => ({
      id: t.id,
      agent: t.to,
      state: t.state === 'done' ? 'done' : t.state === 'failed' ? 'failed' : 'cancelled',
      title: t.title,
      text:
        t.state === 'done'
          ? (t.result?.summary ?? '')
          : t.state === 'failed'
            ? (t.reason ?? t.result?.summary ?? '')
            : 'Stopped.',
    }));
  const files = [...new Set(summary.tasks.flatMap((t) => t.result?.files ?? []))];
  let tests = null;
  for (const t of summary.tasks)
    for (const e of t.result?.evidence ?? []) {
      const r = parseTestOutput(e);
      if (!r) continue;
      tests ??= { passed: 0, failed: 0, skipped: 0 };
      tests.passed += r.passed;
      tests.failed += r.failed;
      tests.skipped += r.skipped;
    }
  // The page to preview: an index.html first, else the first HTML file touched.
  const page = files.find((f) => /(^|\/)index\.html?$/i.test(f)) ?? files.find((f) => /\.html?$/i.test(f));
  const models = [...new Set(summary.tasks.map((t) => t.model).filter(Boolean))];
  const agents = [...new Set(summary.tasks.flatMap((t) => [t.from, t.to]).filter((id) => id && id !== 'human'))];
  return { rows, files, tests, page, models, agents, checkRed: acceptedRed(summary.tasks) };
}

/** How long after the last task ends a skill the curator writes still counts for the thread. */
const LEARN_GRACE_MS = 15 * 60_000;

/**
 * Pure: the deduplicated list of skills the thread's agents learned while its work ran
 * (`learned` is the /api/agents/learned feed). A skill counts once per agent; the user's own edits are not learning.
 */
export function learnedSkillsInThread(learned, summary) {
  const agents = new Set(summary.tasks.flatMap((t) => [t.from, t.to]));
  const end = (summary.endedAt ?? Date.now()) + LEARN_GRACE_MS;
  const seen = new Set();
  const out = [];
  for (const e of learned ?? []) {
    if (agents.has(e.agentId) && e.writer !== 'human' && e.at >= summary.startedAt && e.at <= end) {
      const k = `${e.agentId}:${e.name}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ agentId: e.agentId, name: e.name, version: e.version, status: e.status });
    }
  }
  return out;
}

/** Pure: count of skills learned by the thread's agents while its work ran. */
export function learnedInThread(learned, summary) {
  return learnedSkillsInThread(learned, summary).length;
}

/** "anthropic/claude-sonnet-4" reads as "claude-sonnet-4". */
export const modelName = (m) => m.split('/').pop();

/**
 * Opens the workspace Preview page (preview-pane.js), the same one the header's Preview button opens, with
 * comments going back to this thread. Navigates through history + popstate (router.js listens) so this
 * module loads without a document.
 */
export function openPreview({ workspace, channel, thread }) {
  const q = new URLSearchParams({ channel, ...(thread ? { thread } : {}) });
  history.pushState(null, '', `${new URL(document.baseURI).pathname}w/${encodeURIComponent(workspace)}/preview?${q}`);
  dispatchEvent(new PopStateEvent('popstate'));
}

/** The room id the server knows (src/web/live-room.ts `liveRoomId`). */
export const liveRoomId = (o) => `live~${o.workspace}~${o.channel}~${o.thread ?? '*'}`;

/**
 * Pure: the session each agent is watched in. A worker's running task has a session of its own, which
 * wins over its chat session (`chat`, from the agent's session route).
 */
export function roomSessions(tasks, chat) {
  const live = {};
  for (const [agent, s] of Object.entries(chat)) if (s?.sessionId) live[agent] = s;
  for (const t of [...tasks].sort((a, b) => a.createdAt - b.createdAt))
    if (t.state === 'running' && t.workerSessionId) live[t.to] = { sessionId: t.workerSessionId, working: true };
  return live;
}

/** Minutes as "12 min" / "1 h 5 min". */
export function elapsed(ms) {
  const min = Math.max(0, Math.round(ms / 60_000));
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ''}`;
}

/** Tasks and waiting sessions, kept current by events; returns the summaries by thread key. */
export function useThreadLive() {
  const [tasks, setTasks] = useState([]);
  const [waiting, setWaiting] = useState(() => new Set());
  const [, tick] = useState(0);
  useEffect(() => {
    let live = true;
    const load = () => api('api/tasks').then((r) => live && r.ok && setTasks(r.json.data));
    const loadWaiting = () =>
      api('api/approvals').then(
        (r) =>
          live &&
          r.ok &&
          setWaiting(new Set((r.json.data.approvals ?? []).filter((a) => a.kind !== 'idle').map((a) => a.sessionId)))
      );
    load();
    loadWaiting();
    const offs = [
      subscribe('agent:task', ({ task }) => {
        if (!task?.id) return load();
        setTasks((list) => [task, ...list.filter((t) => t.id !== task.id)]);
      }),
      subscribe('approval:pending', loadWaiting),
      subscribe('approval:resolved', loadWaiting),
    ];
    offs.push(reloadOn(['data:workspaces'], load), onResync(loadWaiting));
    const clock = setInterval(() => tick((n) => n + 1), 30_000);
    return () => {
      live = false;
      clearInterval(clock);
      offs.forEach((off) => off());
    };
  }, []);
  return { live: threadSummaries(tasks, waiting), channels: threadSummaries(tasks, waiting, true) };
}

/**
 * Pure: the notice a task change deserves, or null. `tasks` is the list after the change. A failed task
 * says so; the last open task of a thread ending says the thread's work finished.
 */
export function taskNotice(task, tasks, name = (id) => id) {
  if (!task?.origin) return null;
  if (task.state === 'failed') return { kind: 'failed', title: `${name(task.to)} failed`, body: task.title };
  if (!['done', 'failed', 'cancelled'].includes(task.state)) return null;
  const key = threadKey(task.origin);
  const mine = tasks.filter((t) => t.origin && threadKey(t.origin) === key);
  if (mine.some((t) => OPEN.has(t.state))) return null;
  const failed = mine.filter((t) => t.state === 'failed').length;
  if (mine.every((t) => t.state === 'cancelled'))
    return {
      kind: 'done',
      title: 'Work stopped',
      body: `${mine.length} task${mine.length === 1 ? '' : 's'} cancelled`,
    };
  return {
    kind: 'done',
    title: failed
      ? 'Work finished with failures'
      : acceptedRed(mine)
        ? 'Work finished, but its check is red'
        : 'Work finished',
    body: `${mine.filter((t) => t.state === 'done').length}/${mine.length} tasks done${failed ? ` · ${failed} failed` : ''}`,
  };
}

/** Pure: the notice for a prompt waiting on the user in a thread's worker session, or null. */
export function approvalNotice(item, tasks, name = (id) => id) {
  if (!item || item.kind === 'idle') return null;
  const task = tasks.find((t) => t.origin && t.workerSessionId === item.sessionId && OPEN.has(t.state));
  return task ? { kind: 'needs', title: `${name(task.to)} needs you`, body: task.title, task } : null;
}
