/**
 * @fileoverview The card of a running thread: who does what, with a button to watch.
 */
import { html, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api } from '../api.js';
import { agentAvatar } from '../avatar.js';
import { OPEN, STATE_LABEL, elapsed } from './thread-live.js';
import { FinishedDashboard, Recap } from './finished.js';

/** Cancels every open task of the thread, after the user confirms. Returns how many could not be cancelled. */
export async function stopAll(summary) {
  const open = summary.tasks.filter((t) => OPEN.has(t.state));
  const results = await Promise.all(
    open.map((t) => api(`api/tasks/${encodeURIComponent(t.id)}/cancel`, { method: 'POST' }))
  );
  return results.filter((r) => !r.ok).length;
}

export function FinishedConfettiSvg() {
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

  // Lead Workflow before the user's approval. The task that writes the tests is no finished work yet.
  const preparing = ['clarify', 'researching', 'thinking', 'plan'].includes(workflow?.stage);
  if (workflow && workflow.stage !== 'goal' && (!summary || preparing)) {
    const isPlan = workflow.stage === 'plan';
    const testsBy = isPlan && workflow.testing?.status === 'writing' ? workflow.testing.by || 'An agent' : '';
    const isThinking = workflow.stage === 'thinking' || !!testsBy;
    const qCount = workflow.questions?.length || 0;
    const stepCount = workflow.plan?.steps?.length || 0;
    const p = workflow.planning;
    const meta = testsBy
      ? `· ${stepCount} todos`
      : isThinking
        ? p
          ? `· Round ${p.round}/${p.maxRounds} · #${p.channel}`
          : '· Lead is drafting plan…'
        : isPlan
          ? `· Plan ready · ${stepCount} todos`
          : `· Clarify · ${qCount} ${qCount === 1 ? 'question' : 'questions'} waiting`;
    const note = testsBy
      ? `${testsBy} writes the tests for ${workflow.title}. You approve the checklist and its tests together.`
      : isThinking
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
        <strong>${testsBy ? 'Writing the tests' : isThinking ? 'Drafting plan' : 'Needs you'}</strong>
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

  const { live, needs, total, done, open, startedAt } = effSummary;
  // A plan that passed the final check has no failures left: what failed on the way was done again.
  const failed = workflow?.stage === 'completed' ? 0 : effSummary.failed;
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
        ${` ${useWfCounts ? 'todos' : 'tasks'} done`}${failed ? ` · ${failed} failed` : ''}${workflow?.editedLabel
          ? ` · ${workflow.editedLabel}`
          : ''}
      </span>
      <span class="live-space"></span>
      ${onWatch &&
      html`<button
        type="button"
        class="btn small primary live-watch"
        aria-label=${needs ? 'Watch live, needs your approval' : undefined}
        disabled=${!(summary?.live || summary?.needs)}
        onClick=${onWatch}
      >
        ${summary && !summary.live && !summary.needs ? 'Room closed' : 'Watch live'}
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
