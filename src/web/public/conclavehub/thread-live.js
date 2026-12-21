/**
 * @fileoverview Live Room, phase 1: the live card under a thread's root post. A thread's work is every task
 * whose `origin` is that thread (set by the server when an agent delegates while answering it). The card
 * says who is working on what, who needs the user, how far the work is, and offers Stop all. Data: the
 * task list plus pending approvals, kept current by `agent:task` and `approval:*` events.
 */
import { html, useEffect, useRef, useState } from './vendor/htm-preact-standalone-3.1.1.js';
import { ActionDot } from './action-dot.js';
import { api, errorText } from './api.js';
import { subscribe } from './events.js';
import { agentAvatar } from './avatar.js';
import { parseTestOutput } from './meeting-screen-logic.js';

const OPEN = new Set(['queued', 'running']);
const STATE_RANK = { needs: 0, failed: 1, working: 2, queued: 3, cancelled: 4, done: 5 };
const STATE_LABEL = {
  needs: 'Needs you',
  failed: 'Failed',
  working: 'Working',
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
          : t.state === 'queued'
            ? 'queued'
            : t.state === 'failed'
              ? 'failed'
              : t.state === 'cancelled'
                ? 'cancelled'
                : 'done';
      put(t.to, state, t.title);
    }
    const open = list.filter((t) => OPEN.has(t.state)).length;
    const live = open > 0 || list.some((t) => t.state === 'review');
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
  return { rows, files, tests, page, models, agents };
}

/** How long after the last task ends a skill the curator writes still counts for the thread. */
const LEARN_GRACE_MS = 15 * 60_000;

/**
 * Pure: the skills the thread's agents learned while its work ran (`learned` is the /api/agents/learned
 * feed). A skill counts once per agent; the user's own edits are not learning.
 */
export function learnedInThread(learned, summary) {
  const agents = new Set(summary.tasks.flatMap((t) => [t.from, t.to]));
  const end = (summary.endedAt ?? Date.now()) + LEARN_GRACE_MS;
  const seen = new Set();
  for (const e of learned ?? [])
    if (agents.has(e.agentId) && e.writer !== 'human' && e.at >= summary.startedAt && e.at <= end)
      seen.add(`${e.agentId}:${e.name}`);
  return seen.size;
}

/** "anthropic/claude-sonnet-4" reads as "claude-sonnet-4". */
const modelName = (m) => m.split('/').pop();

/**
 * Opens the workspace Preview page (preview-pane.js), the same one the header's Preview button opens, with
 * comments going back to this thread. Navigates through history + popstate (router.js listens) so this
 * module loads without a document.
 */
function openPreview({ workspace, channel, thread }) {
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

/**
 * Pure: what an agent's Work cell shows. Its harness while Watched, else its newest screen (the one it is on
 * first), else nothing.
 */
export function cellView(agent, data, session, watching) {
  if (watching && session) return { kind: 'live', agent, session };
  if (!data || (session && data.sessionId !== session)) return null;
  const call = data.active?.screen ? data.active : data.calls?.findLast((c) => c.screen && c.screen.kind !== 'tasks');
  if (!call) return null;
  const test = call.screen.kind === 'terminal' && parseTestOutput(call.output);
  return { kind: test ? 'tests' : call.screen.kind, agent, session: data.sessionId, call };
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
    const clock = setInterval(() => tick((n) => n + 1), 30_000);
    return () => {
      live = false;
      clearInterval(clock);
      offs.forEach((off) => off());
    };
  }, []);
  return { live: threadSummaries(tasks, waiting), channels: threadSummaries(tasks, waiting, true) };
}

function compactTokens(n) {
  if (!Number.isFinite(n) || n <= 0) return 'Tokens';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k`;
  return String(n);
}

function TokenGaugeIcon() {
  return html`<svg
    width="15"
    height="15"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M12 2v4" />
    <path d="M4.93 4.93l2.83 2.83" />
    <path d="M2 12h4" />
    <path d="M19.07 4.93l-2.83 2.83" />
    <path d="M22 12h-4" />
    <path d="M12 12l3.5-3.5" />
    <circle cx="12" cy="12" r="2" />
    <path d="M5 19a9 9 0 0 1 14 0" />
  </svg>`;
}

function TokenBudgetModal({ usage, canEdit, draft, setDraft, saving, error, onSave, onClear, onClose }) {
  const ref = useRef(null);
  useEffect(() => {
    ref.current?.showModal?.();
  }, []);
  const pct = usage?.limit ? Math.min(100, Math.round((usage.tokens / usage.limit) * 100)) : 0;
  return html`<dialog
    class="modal-sheet"
    ref=${ref}
    aria-labelledby="token-modal-title"
    onClose=${onClose}
    onCancel=${onClose}
    onClick=${(e) => {
      if (e.target === ref.current) onClose();
    }}
  >
    <header class="modal-sheet-head">
      <h2 id="token-modal-title">Thread token budget</h2>
      <button type="button" class="icon-btn" onClick=${onClose} aria-label="Close token budget dialog" title="Close">
        ×
      </button>
    </header>
    <div class="modal-sheet-body">
      ${!usage
        ? html`<p class="meta">Loading token usage…</p>`
        : html`<div class="panel stack">
              <div class="pg-row-between">
                <strong>${usage.tokens.toLocaleString()} tokens used</strong>
                <span class=${'badge' + (usage.reached ? ' warn' : '')}>
                  ${usage.limit === null
                    ? 'Unlimited'
                    : usage.reached
                      ? `Limit reached (${usage.limit.toLocaleString()})`
                      : `Limit ${usage.limit.toLocaleString()} (${pct}%)`}
                </span>
              </div>
              ${usage.limit !== null &&
              html`<div
                class="token-meter"
                role="progressbar"
                aria-valuenow=${pct}
                aria-valuemin="0"
                aria-valuemax="100"
              >
                <div class=${'token-meter-fill' + (usage.reached ? ' is-warn' : '')} style=${`width:${pct}%`}></div>
              </div>`}
            </div>
            ${canEdit &&
            html`<form class="thread-token-form" onSubmit=${onSave}>
              <label for="thread-token-limit">Token limit</label>
              <div class="field">
                <input
                  id="thread-token-limit"
                  type="number"
                  min="1"
                  max=${Number.MAX_SAFE_INTEGER}
                  step="1"
                  placeholder="Unlimited"
                  value=${draft ?? usage.limit ?? ''}
                  onInput=${(event) => setDraft(event.currentTarget.value)}
                />
              </div>
              <button class="btn small primary" disabled=${saving || draft === null}>Save</button>
              ${usage.limit !== null &&
              html`<button type="button" class="btn small" disabled=${saving} onClick=${onClear}>Unlimited</button>`}
            </form>`}
            <p class="meta">Usage follows engine reports. Work can exceed the limit before the next report.</p>
            ${error && html`<p class="live-error" role="alert">${error}</p>`}`}
    </div>
  </dialog>`;
}

export function ThreadTokenBudget({ workspace, channel, thread, canEdit, mode = 'inline' }) {
  const path = `api/workspaces/${encodeURIComponent(workspace)}/channels/${encodeURIComponent(channel)}/threads/${encodeURIComponent(thread)}/token-budget`;
  const [usage, setUsage] = useState(null);
  const [draft, setDraft] = useState(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [open, setOpen] = useState(false);
  const revision = useRef(0);
  useEffect(() => {
    let closed = false;
    const read = async () => {
      const started = revision.current;
      const result = await api(path);
      if (!closed && result.ok && started === revision.current) setUsage(result.json.data);
    };
    read();
    const timer = setInterval(read, 8000);
    return () => {
      closed = true;
      clearInterval(timer);
    };
  }, [path]);
  const saveLimit = async (nextLimit) => {
    if (saving) return;
    ++revision.current;
    setSaving(true);
    setError('');
    const result = await api(path, { method: 'PUT', body: { limit: nextLimit } });
    ++revision.current;
    setSaving(false);
    if (!result.ok) return setError(errorText(result, 'Could not save the token limit.'));
    setUsage(result.json.data);
    setDraft(null);
  };
  const save = async (event) => {
    event.preventDefault();
    if (draft === null) return;
    await saveLimit(draft === '' ? null : Number(draft));
  };
  if (mode === 'corner') {
    const usedText = usage ? compactTokens(usage.tokens) : '0';
    const limitText = usage ? (usage.limit === null ? '∞' : compactTokens(usage.limit)) : '∞';
    const title = usage
      ? `Thread tokens: ${usage.tokens.toLocaleString()} / ${usage.limit === null ? 'Unlimited' : usage.limit.toLocaleString()} (click to manage budget)`
      : 'Thread token budget';
    return html`<button
        type="button"
        class=${'thread-token-corner' + (usage?.reached ? ' is-warn' : '')}
        aria-haspopup="dialog"
        aria-expanded=${open}
        aria-label=${title}
        title=${title}
        onClick=${() => setOpen(true)}
      >
        <${TokenGaugeIcon} />
        <span>${usedText === 'Tokens' ? '0' : usedText} / ${limitText === 'Tokens' ? '∞' : limitText}</span>
        ${usage?.reached && html`<span class="token-corner-dot" aria-hidden="true"></span>`}
      </button>
      ${open &&
      html`<${TokenBudgetModal}
        usage=${usage}
        canEdit=${canEdit}
        draft=${draft}
        setDraft=${setDraft}
        saving=${saving}
        error=${error}
        onSave=${save}
        onClear=${() => saveLimit(null)}
        onClose=${() => setOpen(false)}
      />`}`;
  }
  if (mode === 'header') {
    const label = usage && usage.tokens > 0 ? compactTokens(usage.tokens) : 'Tokens';
    const title = usage
      ? `Tokens: ${usage.tokens.toLocaleString()} / ${usage.limit === null ? 'Unlimited' : usage.limit.toLocaleString()}`
      : 'Thread token budget';
    return html`<button
        type="button"
        class=${'head-tool-btn' + (usage?.reached ? ' is-warn' : open ? ' is-active' : '')}
        aria-haspopup="dialog"
        aria-expanded=${open}
        title=${title}
        onClick=${() => setOpen(true)}
      >
        <span class="head-tool-icon"><${TokenGaugeIcon} /></span>
        <span class="head-tool-label">${label}</span>
        ${usage?.reached && html`<span class="head-tool-dot" aria-hidden="true"></span>`}
      </button>
      ${open &&
      html`<${TokenBudgetModal}
        usage=${usage}
        canEdit=${canEdit}
        draft=${draft}
        setDraft=${setDraft}
        saving=${saving}
        error=${error}
        onSave=${save}
        onClear=${() => saveLimit(null)}
        onClose=${() => setOpen(false)}
      />`}`;
  }
  if (!usage) return null;
  return html`<details class="thread-token-budget">
    <summary>
      Tokens · ${usage.tokens.toLocaleString()} / ${usage.limit === null ? 'Unlimited' : usage.limit.toLocaleString()}
      ${usage.reached && html`<strong> · Limit reached ${canEdit && html`<${ActionDot} />`}</strong>`}
    </summary>
    ${canEdit &&
    html`<form class="thread-token-form" onSubmit=${save}>
      <label for="thread-token-limit">Token limit</label>
      <div class="field">
        <input
          id="thread-token-limit"
          type="number"
          min="1"
          max=${Number.MAX_SAFE_INTEGER}
          step="1"
          placeholder="Unlimited"
          value=${draft ?? usage.limit ?? ''}
          onInput=${(event) => setDraft(event.currentTarget.value)}
        />
      </div>
      <button class="btn small" disabled=${saving || draft === null}>Save</button>
    </form>`}
    <p class="meta">Usage follows engine reports. Work can exceed the limit before the next report.</p>
    ${error && html`<p class="live-error" role="alert">${error}</p>`}
  </details>`;
}

/** Cancels every open task of the thread, after the user confirms. Returns how many could not be cancelled. */
export async function stopAll(summary) {
  const open = summary.tasks.filter((t) => OPEN.has(t.state));
  const results = await Promise.all(
    open.map((t) => api(`api/tasks/${encodeURIComponent(t.id)}/cancel`, { method: 'POST' }))
  );
  return results.filter((r) => !r.ok).length;
}

function FinishedConfettiSvg() {
  return html`<svg class="dash-confetti" viewBox="0 0 680 68" preserveAspectRatio="none" aria-hidden="true">
    <path class="c-ribbon-teal" d="M-10,56 Q90,14 190,44 T390,26 T610,48 T700,18" fill="none" stroke-width="3" />
    <path class="c-ribbon-amber" d="M-10,16 Q120,56 260,22 T520,46 T700,12" fill="none" stroke-width="2.5" />
    <rect class="c-amber" x="38" y="10" width="7" height="4" rx="1" transform="rotate(24 38 10)" />
    <circle class="c-teal" cx="118" cy="14" r="3" />
    <rect class="c-cobalt" x="210" y="8" width="8" height="3.5" rx="1" transform="rotate(-18 210 8)" />
    <polygon class="c-ok" points="310,10 315,18 305,18" />
    <rect class="c-amber" x="372" y="14" width="7" height="4" rx="1" transform="rotate(35 372 14)" />
    <circle class="c-cobalt" cx="430" cy="11" r="3" />
    <rect class="c-teal" x="478" y="46" width="8" height="3.5" rx="1" transform="rotate(-25 478 46)" />
    <circle class="c-ok" cx="525" cy="16" r="2.8" />
    <rect class="c-amber" x="560" y="9" width="7" height="4" rx="1" transform="rotate(15 560 9)" />
    <polygon class="c-cobalt" points="622,48 627,55 617,55" />
    <circle class="c-amber" cx="652" cy="15" r="3.2" />
  </svg>`;
}

export function LiveCard({ summary, workflow, agents, onAgent, onWatch, onThread, onOpenDiscussion }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  // Pre-task Lead Workflow states (Clarify / Thinking / Pending Plan Approval)
  if (!summary && workflow && workflow.stage !== 'goal') {
    const isPlan = workflow.stage === 'plan';
    const isThinking = workflow.stage === 'thinking';
    const qCount = workflow.questions?.length || 0;
    const stepCount = workflow.plan?.steps?.length || 0;
    const p = workflow.planning;
    const meta = isThinking
      ? p
        ? `· Round ${p.round}/${p.maxRounds} · #${p.channel}`
        : '· Lead is drafting plan…'
      : isPlan
        ? `· Plan ready · ${stepCount} todos`
        : `· Clarify · ${qCount} ${qCount === 1 ? 'question' : 'questions'} waiting`;
    const note = isThinking
      ? p
        ? `All ${p.participants?.length || 0} workspace agents are planning in #${p.channel}.`
        : `Drafting execution plan for ${workflow.title}…`
      : isPlan
        ? `${workflow.title} — review and approve the plan in thread.`
        : `${workflow.title} — answer Lead's questions in thread to unlock the plan.`;
    return html`<section
      class=${'live-card ' + (isThinking ? 'st-live' : 'st-needs')}
      aria-label="Lead workflow in this thread"
    >
      <header class="live-head">
        ${isThinking
          ? html`<span class="live-badge" aria-hidden="true">●</span>`
          : html`<span class="live-amber-dot" aria-hidden="true"></span>`}
        <strong>${isThinking ? 'Drafting plan' : 'Needs you'}</strong>
        <span class="meta">${meta}</span>
        <span class="live-space"></span>
        ${onThread && html`<button type="button" class="btn small primary" onClick=${onThread}>Open thread</button>`}
      </header>
      <p class="live-wf-note">${note}</p>
    </section>`;
  }

  // Build synthetic summary when only a Goal-stage workflow exists (e.g. demo mode)
  const wfTasks = workflow?.tasks || [];
  const wfDone = wfTasks.filter((t) => t.status === 'done').length;
  const wfAllDone = wfTasks.length > 0 && wfDone === wfTasks.length;

  const effSummary = summary ?? {
    key: `wf-${workflow?.caseId || 'demo'}`,
    tasks: [],
    total: wfTasks.length,
    done: wfDone,
    failed: 0,
    open: wfTasks.length - wfDone,
    live: !wfAllDone,
    needs: false,
    startedAt: Date.now() - 4 * 60_000,
    endedAt: wfAllDone ? Date.now() : undefined,
    agents: wfTasks
      .filter((t) => t.status !== 'done')
      .map((t, idx) => ({ id: `worker-${idx}`, name: t.label.split('—')[0].trim(), state: 'working', doing: t.label })),
  };

  const { live, needs, total, done, failed, open, startedAt } = effSummary;
  const useWfCounts = workflow?.stage === 'goal' && wfTasks.length > 0;
  const showDone = useWfCounts ? wfDone : done;
  const showTotal = useWfCounts ? wfTasks.length : total;
  const isLive = useWfCounts ? !wfAllDone || live : live;
  const status = needs ? 'needs' : isLive ? 'live' : failed ? 'failed' : 'done';
  const head = { needs: 'Needs you', live: 'Live', failed: 'Finished with failures', done: 'Finished' }[status];

  const stop = async () => {
    if (!summary) {
      setAsking(false);
      return;
    }
    setBusy(true);
    setError('');
    const failedStops = await stopAll(summary);
    setBusy(false);
    setAsking(false);
    if (failedStops) setError(`${failedStops} task${failedStops === 1 ? '' : 's'} could not be stopped.`);
  };

  // Celebratory Finished Mini-Dashboard
  if (status === 'done') {
    return html`<${FinishedDashboard}
      summary=${effSummary}
      workflow=${workflow}
      agents=${agents}
      onAgent=${onAgent}
      onOpenDiscussion=${onOpenDiscussion}
    />`;
  }

  const activeTodoIdx = wfTasks.findIndex((t) => t.status !== 'done');
  const activeAgentCount = effSummary.agents.filter((a) => a.state === 'working' || a.state === 'needs').length;

  return html`<section class=${'live-card st-' + status} aria-label="Work in this thread">
    <header class="live-head">
      ${needs
        ? html`<span class="live-amber-dot" aria-hidden="true"></span>`
        : html`<span class="live-badge" aria-hidden="true">${isLive ? '●' : failed ? '!' : '✓'}</span>`}
      <strong>${head}</strong>
      <span class="meta">
        ${isLive ? `· ${elapsed(Date.now() - startedAt)} ` : ''}· ${showDone}/${showTotal}
        ${useWfCounts ? ' todos' : ' tasks'}
        done${failed ? ` · ${failed} failed` : ''}${workflow?.editedLabel ? ` · ${workflow.editedLabel}` : ''}
      </span>
      <span class="live-space"></span>
      ${onWatch &&
      html`<button
        type="button"
        class="btn small primary live-watch"
        aria-label=${needs ? 'Watch meeting, needs your approval' : undefined}
        disabled=${!(summary?.live || summary?.needs)}
        onClick=${onWatch}
      >
        ${summary && !summary.live && !summary.needs ? 'Meeting over' : 'Watch meeting'}
      </button>`}
      ${open > 0 &&
      !asking &&
      html`<button type="button" class="btn small live-stop" onClick=${() => setAsking(true)}>Stop all</button>`}
    </header>
    <div class="live-body">
      ${asking &&
      html`<div class="live-confirm" role="alertdialog" aria-label="Stop all work in this thread?">
        <span>Stop ${open} open task${open === 1 ? '' : 's'} in this thread? Agents stop where they are.</span>
        <button type="button" class="btn small" onClick=${() => setAsking(false)} disabled=${busy}>Keep working</button>
        <button type="button" class="btn small danger" onClick=${stop} disabled=${busy}>
          ${busy ? 'Stopping…' : 'Stop all'}
        </button>
      </div>`}
      ${error && html`<p class="live-error" role="alert">${error}</p>`}
      ${useWfCounts &&
      html`<div class="live-sec-title">Plan Checklist (Lead-managed)</div>
        <ul class="live-todos">
          ${wfTasks.map((t, idx) => {
            const isDone = t.status === 'done';
            const isActive = !isDone && idx === activeTodoIdx;
            return html`<li
              key=${t.id}
              class=${'live-todo' + (isDone ? ' done' : isActive ? (needs ? ' wait' : ' active') : '')}
            >
              <span class="live-todo-ic" aria-hidden="true">${isDone ? '✓' : isActive ? (needs ? '?' : '●') : ''}</span>
              <span class="live-todo-txt">${t.label}</span>
              ${isActive &&
              html`<span class=${'live-todo-pill ' + (needs ? 'wait' : 'now')}>
                ${needs ? 'Waiting you' : activeAgentCount > 1 ? `Now · ${activeAgentCount} agents` : 'Now'}
              </span>`}
            </li>`;
          })}
        </ul>`}
      ${isLive
        ? html`${useWfCounts && effSummary.agents.length > 0 && html`<div class="live-sec-title">Agents Working</div>`}
            <ul class="live-agents">
              ${effSummary.agents.map((a) => {
                const agent = agents.get(a.id) ?? { id: a.id, name: a.name || a.id };
                return html`<li key=${a.id} class=${'live-agent st-' + a.state}>
                  <img class="av" src=${agentAvatar(agent)} alt="" width="20" height="20" />
                  <button type="button" class="msg-who link live-name" onClick=${() => onAgent?.(a.id)}>
                    ${agent.name}
                  </button>
                  <span class=${'live-state st-' + a.state}>${STATE_LABEL[a.state]}</span>
                  ${a.doing && html`<span class="live-doing">${a.doing}</span>`}
                </li>`;
              })}
            </ul>`
        : html`<${Recap} summary=${effSummary} agents=${agents} onAgent=${onAgent} />`}
    </div>
  </section>`;
}

/**
 * Celebratory Finished Mini-Dashboard with Aurora ribbon & confetti banner, KPI tiles,
 * completed checklist chips, team avatars, Summary modal trigger, and Preview CTA.
 */
function FinishedDashboard({ summary, workflow, agents, onAgent, onOpenDiscussion }) {
  const recap = threadRecap(summary);
  const { tests, page, models, files } = recap;
  const origin = summary.tasks[0]?.origin;
  const workspace = origin?.workspace;
  const [tokens, setTokens] = useState(null);
  const [learned, setLearned] = useState(null);
  const [summaryOpen, setSummaryOpen] = useState(false);

  useEffect(() => {
    if (!origin) return;
    let alive = true;
    const at = [origin.workspace, origin.channel, origin.thread].map(encodeURIComponent);
    api(`api/workspaces/${at[0]}/channels/${at[1]}/threads/${at[2]}/token-budget`).then(
      (r) => alive && r.ok && setTokens(r.json.data)
    );
    api('api/agents/learned?limit=200').then((r) => alive && r.ok && setLearned(learnedInThread(r.json.data, summary)));
    return () => {
      alive = false;
    };
  }, [summary.key, summary.endedAt]);

  const wfTasks = workflow?.tasks || [];
  const totalCount = wfTasks.length || summary.total || 0;
  const doneCount = wfTasks.length ? wfTasks.filter((t) => t.status === 'done').length : summary.done || 0;
  const headline = workflow?.title || 'Goal completed';
  const subline = wfTasks.length
    ? `All ${doneCount} todos crossed off${workflow?.editedLabel ? ` · ${workflow.editedLabel}` : ''}`
    : `${doneCount}/${totalCount} tasks finished`;
  const breakdown = tokens?.breakdown;
  const unclassified = breakdown ? tokens.tokens - breakdown.input - breakdown.output : 0;
  const tokenStats = breakdown
    ? [
        ['Tokens In', breakdown.input],
        ['Tokens Out', breakdown.output],
        ...(unclassified > 0 ? [['Unclassified Tokens', unclassified]] : []),
      ]
    : [['Tokens Used', tokens?.tokens]];
  const teamIds = recap.agents.length > 0 ? recap.agents : [...agents.keys()].slice(0, 3);
  const modelText = models.length === 1 ? modelName(models[0]) : models.length > 1 ? `${models.length} models` : '';

  return html`<section class="live-card st-done st-done-dash" aria-label="Finished work summary">
    <div class="dash-banner">
      <${FinishedConfettiSvg} />
      <span class="dash-ribbon">✓ Goal Shipped</span>
      <div class="dash-headline">
        <strong>${headline}</strong>
        <span>${subline}</span>
      </div>
      <div class="dash-banner-right">
        <button type="button" class="btn small" onClick=${() => setSummaryOpen(true)}>Summary</button>
        ${page &&
        workspace &&
        html`<button type="button" class="btn small primary" title=${page} onClick=${() => openPreview(origin)}>
          Preview
        </button>`}
      </div>
    </div>

    <div class="dash-body">
      <div class="dash-kpis">
        <div class="dash-kpi ok">
          <span class="dash-kpi-val">${doneCount} / ${totalCount}</span>
          <span class="dash-kpi-lbl">${wfTasks.length ? 'Todos Done' : 'Tasks Done'}</span>
        </div>
        ${tests &&
        html`<div class=${'dash-kpi ' + (tests.failed ? 'bad' : 'ok')}>
          <span class="dash-kpi-val">${tests.passed}${tests.failed ? ` / ${tests.passed + tests.failed}` : ''}</span>
          <span class="dash-kpi-lbl">${tests.failed ? `${tests.failed} Failed` : 'Tests Passed'}</span>
        </div>`}
        <div class="dash-kpi">
          <span class="dash-kpi-val">${elapsed((summary.endedAt ?? Date.now()) - summary.startedAt)}</span>
          <span class="dash-kpi-lbl">Total Time</span>
        </div>
        ${tokenStats.map(
          ([label, count]) =>
            html`<div class="dash-kpi" key=${label}>
              <span class="dash-kpi-val" title=${count?.toLocaleString()}>
                ${count === undefined ? (origin ? '…' : '—') : count === 0 ? '0' : compactTokens(count)}
              </span>
              <span class="dash-kpi-lbl">${label}</span>
            </div>`
        )}
        ${learned !== null &&
        html`<div class="dash-kpi">
          <span class="dash-kpi-val">${learned > 0 ? `+${learned}` : '0'}</span>
          <span class="dash-kpi-lbl">${learned === 1 ? 'Skill Learned' : 'Skills Learned'}</span>
        </div>`}
      </div>

      ${wfTasks.length > 0 &&
      html`<div class="dash-chips">
        ${wfTasks.map(
          (t) =>
            html`<span class="dash-chip" key=${t.id}>
              <span class="dash-chip-ck" aria-hidden="true">✓</span> ${t.label}
            </span>`
        )}
      </div>`}

      <div class="dash-foot">
        <span class="live-team" aria-label="Agents in this work">
          ${teamIds.slice(0, 6).map((aid) => {
            const agent = agents.get(aid) ?? { id: aid, name: aid };
            return html`<button
              type="button"
              key=${aid}
              class="live-team-av"
              title=${agent.name}
              onClick=${() => onAgent?.(aid)}
            >
              <img class="av" src=${agentAvatar(agent)} alt=${agent.name} width="22" height="22" />
            </button>`;
          })}
          ${teamIds.length > 6 && html`<span class="meta">+${teamIds.length - 6}</span>`}
        </span>
        <span class="meta">
          ${teamIds.length}
          ${teamIds.length === 1 ? 'agent' : 'agents'}${modelText ? ` · ${modelText}` : ''}${files.length > 0
            ? ` · ${files.length} ${files.length === 1 ? 'file' : 'files'}`
            : ''}
        </span>
      </div>
    </div>
    ${summaryOpen &&
    html`<${GoalSummaryModal}
      origin=${origin}
      summary=${summary}
      workflow=${workflow}
      agents=${agents}
      tokens=${tokens?.tokens}
      learned=${learned}
      previewPage=${page}
      onClose=${() => setSummaryOpen(false)}
      onOpenDiscussion=${onOpenDiscussion}
      onPreview=${() => origin && openPreview(origin)}
    />`}
  </section>`;
}

function GoalSummaryModal({
  origin,
  summary,
  workflow,
  agents,
  tokens,
  learned,
  previewPage,
  onClose,
  onOpenDiscussion,
  onPreview,
}) {
  const dlgRef = useRef(null);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(Boolean(origin));

  useEffect(() => {
    const dlg = dlgRef.current;
    if (dlg && !dlg.open) dlg.showModal?.();
  }, []);

  useEffect(() => {
    if (!origin) return;
    let alive = true;
    setLoading(true);
    const at = [origin.workspace, origin.channel, origin.thread].map(encodeURIComponent);
    api(`api/workspaces/${at[0]}/channels/${at[1]}/threads/${at[2]}/summary`)
      .then((r) => {
        if (alive && r.ok) setData(r.json.data);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [origin?.workspace, origin?.channel, origin?.thread]);

  const recap = threadRecap(summary);
  const wfTasks = workflow?.tasks || [];
  const title = data?.title || workflow?.title || 'Goal Summary';
  const durationMs = data?.durationMs || Math.max(0, (summary.endedAt ?? Date.now()) - summary.startedAt);
  const totalTokens = data?.totalTokens ?? tokens;
  const tokenText =
    totalTokens === null || totalTokens === undefined
      ? '—'
      : compactTokens(totalTokens) === 'Tokens'
        ? '0'
        : `${compactTokens(totalTokens)} tokens`;

  const checklist = data?.checklist?.length
    ? data.checklist
    : wfTasks.length
      ? wfTasks
      : recap.rows.map((r) => ({
          id: r.id,
          label: r.title,
          status: r.state === 'done' ? 'done' : 'pending',
          agent: agents.get(r.agent)?.name ?? r.agent,
          summary: r.text,
        }));

  const clarifyAnswers =
    data?.clarifyAnswers ??
    (workflow?.questions ?? []).map((q) => {
      const a = workflow?.answers?.[q.id];
      const parts = [...(a?.selected ?? []), ...(a?.other?.trim() ? [a.other.trim()] : [])];
      return { question: q.question, answer: parts.length ? parts.join(', ') : '(skipped / default)' };
    });

  const planning = data?.planning ?? workflow?.planning ?? null;
  const filesChanged = data?.filesChanged ?? recap.files;
  const agentBreakdown =
    data?.agentBreakdown ??
    recap.agents.map((aid) => ({
      id: aid,
      name: agents.get(aid)?.name ?? aid,
      role: agents.get(aid)?.role ?? 'Agent',
      model: '—',
      tasksDone: summary.tasks.filter((t) => t.to === aid && t.state === 'done').length,
      tasksTotal: summary.tasks.filter((t) => t.to === aid).length,
    }));

  const doneCount = checklist.filter((i) => i.status === 'done').length;

  return html`<dialog
    ref=${dlgRef}
    class="modal-sheet goal-summary-modal"
    onCancel=${(e) => {
      e.preventDefault();
      onClose();
    }}
    onClick=${(e) => {
      if (e.target === dlgRef.current) onClose();
    }}
  >
    <div class="sum-banner">
      <div class="sum-banner-left">
        <span class="sum-ribbon">✓ Goal Shipped</span>
        <div class="sum-title">
          <strong>${title}</strong>
          <span>${elapsed(durationMs)} · ${tokenText} · ${doneCount}/${checklist.length} checklist items</span>
        </div>
      </div>
      <button type="button" class="icon-btn" aria-label="Close" onClick=${onClose}>×</button>
    </div>

    <div class="sum-body">
      ${loading && !data && html`<p class="meta">Loading detailed summary…</p>`}

      <div>
        <h4 class="sum-sec-title">Executive Summary</h4>
        <div class="sum-box">
          ${data?.executiveSummary || `${title} completed (${doneCount}/${checklist.length} steps done).`}
        </div>
      </div>

      ${data?.weeklyQuota &&
      html`<section class="sum-box" aria-labelledby="goal-weekly-quota">
        <h4 class="sum-sec-title" id="goal-weekly-quota">Weekly quota change</h4>
        ${data.weeklyQuota.length
          ? html`<p class="meta">Account-wide change between this goal’s quota snapshots.</p>
              <ul class="sum-list">
                ${data.weeklyQuota.map(
                  (row) =>
                    html`<li key=${row.source}>
                      <strong>${row.label}</strong>
                      <span>${row.beforePct}% → ${row.afterPct}% remaining · ${row.usedPoints} pp used</span>
                    </li>`
                )}
              </ul>`
          : html`<p class="meta">No comparable weekly quota readings were recorded for this goal.</p>`}
      </section>`}

      <div class="sum-grid-2">
        <div class="sum-box">
          <h4 class="sum-sec-title">Decisions &amp; Research</h4>
          <ul class="sum-list">
            ${clarifyAnswers.length > 0
              ? clarifyAnswers.map(
                  (c, idx) => html`<li key=${idx}><strong>${c.question}</strong> <span>→ ${c.answer}</span></li>`
                )
              : html`<li>No clarification questions required.</li>`}
            ${planning &&
            html`<li>
              <strong>Team Planning:</strong> ${planning.round}/${planning.maxRounds} rounds in${' '}
              ${onOpenDiscussion
                ? html`<button
                    type="button"
                    class="linkish"
                    onClick=${() => {
                      onClose();
                      onOpenDiscussion(planning.channel, planning.thread);
                    }}
                  >
                    #${planning.channel} →
                  </button>`
                : `#${planning.channel}`}
            </li>`}
          </ul>
        </div>

        <div class="sum-box">
          <h4 class="sum-sec-title">Files Changed (${filesChanged.length})</h4>
          ${filesChanged.length > 0
            ? html`<div class="sum-file-chips">
                ${filesChanged.map((f) => html`<span class="sum-file-chip" key=${f}>${f}</span>`)}
              </div>`
            : html`<span class="meta">No file changes recorded.</span>`}
        </div>
      </div>

      <div class="sum-box">
        <h4 class="sum-sec-title">Checklist &amp; Verification Evidence</h4>
        <ul class="sum-list">
          ${checklist.map(
            (item) =>
              html`<li class="sum-ev-row" key=${item.id}>
                <div>
                  <div class="sum-ev-title">${item.status === 'done' ? '✓ ' : ''}${item.label}</div>
                  ${(item.agent || item.summary || item.evidence?.length) &&
                  html`<div class="sum-ev-sub">
                    ${item.agent ? `${item.agent} · ` : ''}${item.evidence?.[0] || item.summary || ''}
                  </div>`}
                </div>
                <span class=${'sum-ev-badge ' + (item.status === 'done' ? 'ok' : '')}>
                  ${item.status === 'done' ? 'Verified' : item.status}
                </span>
              </li>`
          )}
        </ul>
      </div>

      ${agentBreakdown.length > 0 &&
      html`<div class="sum-box">
        <h4 class="sum-sec-title">
          Team Breakdown${learned ? ` (+${learned} ${learned === 1 ? 'skill' : 'skills'} learned)` : ''}
        </h4>
        <table class="sum-cost-table">
          <thead>
            <tr>
              <th>Agent</th>
              <th>Role</th>
              <th>Model</th>
              <th>Tasks</th>
            </tr>
          </thead>
          <tbody>
            ${agentBreakdown.map(
              (a) =>
                html`<tr key=${a.id}>
                  <td><strong>${a.name}</strong></td>
                  <td>${a.role}</td>
                  <td>${a.model}</td>
                  <td>${a.tasksDone}/${a.tasksTotal}</td>
                </tr>`
            )}
          </tbody>
        </table>
      </div>`}
    </div>

    <footer class="modal-foot">
      <button type="button" class="btn small" onClick=${onClose}>Close</button>
      ${previewPage &&
      origin &&
      html`<button
        type="button"
        class="btn small primary"
        onClick=${() => {
          onClose();
          onPreview();
        }}
      >
        Open Preview
      </button>`}
    </footer>
  </dialog>`;
}

/**
 * The finished card: stats only (tokens, time, model, skills learned, tests) and Preview. Each worker's full
 * report stays in the thread replies, so the card does not repeat it.
 */
function Recap({ summary, agents, onAgent }) {
  const recap = threadRecap(summary);
  const { tests, page, models } = recap;
  const origin = summary.tasks[0]?.origin;
  const workspace = origin?.workspace;
  const [tokens, setTokens] = useState(null);
  const [learned, setLearned] = useState(null);
  useEffect(() => {
    if (!origin) return;
    let live = true;
    const at = [origin.workspace, origin.channel, origin.thread].map(encodeURIComponent);
    api(`api/workspaces/${at[0]}/channels/${at[1]}/threads/${at[2]}/token-budget`).then(
      (r) => live && r.ok && setTokens(r.json.data.tokens)
    );
    api('api/agents/learned?limit=200').then((r) => live && r.ok && setLearned(learnedInThread(r.json.data, summary)));
    return () => {
      live = false;
    };
  }, [summary.key, summary.endedAt]);
  const stat = (value, label, title) =>
    html`<span class="live-stat" title=${title}><strong>${value}</strong> ${label}</span>`;
  return html`<div class="live-stats">
      ${stat(
        tokens === null ? '…' : compactTokens(tokens) === 'Tokens' ? '0' : compactTokens(tokens),
        'tokens',
        tokens?.toLocaleString()
      )}
      ${stat(elapsed((summary.endedAt ?? Date.now()) - summary.startedAt), 'total')}
      ${models.length > 0 &&
      stat(
        models.length === 1 ? modelName(models[0]) : `${models.length} models`,
        models.length === 1 ? 'model' : '',
        models.join('\n')
      )}
      ${stat(learned ?? '…', learned === 1 ? 'skill learned' : 'skills learned')}
      ${tests &&
      html`<span class=${'live-stat live-tests' + (tests.failed ? ' bad' : '')}>
        <strong>${tests.passed}</strong> passed${tests.failed ? ` · ${tests.failed} failed` : ''}
      </span>`}
    </div>
    <div class="live-actions">
      <span class="live-team" aria-label="Agents in this work">
        ${recap.agents.slice(0, 6).map((id) => {
          const agent = agents.get(id) ?? { id, name: id };
          return html`<button
            type="button"
            key=${id}
            class="live-team-av"
            title=${agent.name}
            onClick=${() => onAgent?.(id)}
          >
            <img class="av" src=${agentAvatar(agent)} alt=${agent.name} width="22" height="22" />
          </button>`;
        })}
        ${recap.agents.length > 6 && html`<span class="meta">+${recap.agents.length - 6}</span>`}
      </span>
      ${page &&
      workspace &&
      html`<button type="button" class="btn small primary" title=${page} onClick=${() => openPreview(origin)}>
        Preview
      </button>`}
    </div>`;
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
    title: failed ? 'Work finished with failures' : 'Work finished',
    body: `${mine.filter((t) => t.state === 'done').length}/${mine.length} tasks done${failed ? ` · ${failed} failed` : ''}`,
  };
}

/** Pure: the notice for a prompt waiting on the user in a thread's worker session, or null. */
export function approvalNotice(item, tasks, name = (id) => id) {
  if (!item || item.kind === 'idle') return null;
  const task = tasks.find((t) => t.origin && t.workerSessionId === item.sessionId && OPEN.has(t.state));
  return task ? { kind: 'needs', title: `${name(task.to)} needs you`, body: task.title, task } : null;
}
