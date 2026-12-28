/**
 * @fileoverview Lead Delegation Workflow UI (Clarify -> Plan -> Locked Checklist)
 * rendered natively inside ConclaveHub Channel and Thread message streams.
 */
import { html, useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';

function formatAnswer(ans) {
  const parts = [...(ans?.selected || [])];
  if (ans?.other?.trim()) parts.push(ans.other.trim());
  return parts.length ? parts.join(', ') : '(lead decides)';
}

function formatEditedAgo(editedAt, editedBy, fallback = '') {
  if (!editedAt) return fallback || '';
  const diffMin = Math.max(0, Math.floor((Date.now() - editedAt) / 60_000));
  const when =
    diffMin < 1
      ? 'edited just now'
      : diffMin < 60
        ? `edited ${diffMin}m ago`
        : `edited ${Math.floor(diffMin / 60)}h ago`;
  return editedBy ? `${when} by ${editedBy}` : when;
}

/** What the tests of one number (or of the finished work) expect, for people who do not program. */
function TestList({ tests, label = 'Tests' }) {
  if (!tests?.expects?.length) return null;
  return html`<details class="lw-tests">
    <summary>${label} (${tests.expects.length})</summary>
    <ul>
      ${tests.expects.map((x) => html`<li key=${x}>${x}</li>`)}
    </ul>
    <p class="lw-sub">${tests.files.join(', ')}</p>
  </details>`;
}

const waitsText = (s) =>
  !s.waitsFor ? '' : s.waitsFor.length ? `Waits for ${s.waitsFor.join(', ')}` : 'Runs on its own';

const AGENTS = (n) => `${n} agent${n === 1 ? '' : 's'}`;

/** What the card says at a glance: whose move it is, and one plain sentence. */
export function workflowStatus(workflow) {
  const tasks = workflow.tasks || [];
  const done = tasks.filter((t) => t.status === 'done').length;
  const next = tasks.find((t) => t.status !== 'done');
  switch (workflow.stage || 'clarify') {
    case 'clarify': {
      const n = workflow.questions?.length || 0;
      return {
        chip: 'Needs you',
        tone: 'needs',
        text: `Answer ${n === 1 ? '1 question' : `${n} questions`} to start.`,
      };
    }
    case 'researching':
      return { chip: 'Working', tone: 'run', text: 'The lead is checking docs and APIs.' };
    case 'thinking': {
      const p = workflow.planning;
      return {
        chip: 'Working',
        tone: 'run',
        text:
          p?.status === 'running'
            ? `The lead is planning with ${AGENTS(Math.max(1, (p.participants?.length || 1) - 1))}.`
            : 'The lead is writing the plan.',
      };
    }
    case 'plan':
      switch (workflow.testing?.status) {
        case 'writing':
          return {
            chip: 'Working',
            tone: 'run',
            text: `${workflow.testing.by ?? 'The reviewer'} is writing the tests.`,
          };
        case 'checking':
          return { chip: 'Working', tone: 'run', text: 'The lead is reading the tests before you do.' };
        case 'failed':
          return { chip: 'Needs you', tone: 'needs', text: 'The tests could not be written.' };
        case 'ready':
          return { chip: 'Needs you', tone: 'needs', text: 'Check the checklist and its tests, then approve both.' };
        default:
          return { chip: 'Needs you', tone: 'needs', text: 'Check the checklist, then approve it.' };
      }
    case 'completed':
      if (workflow.unproven?.length)
        return { chip: 'Done', tone: 'needs', text: 'All steps finished, but not everything is proven:' };
      return { chip: 'Done', tone: 'done', text: 'All steps finished and checked.' };
    case 'verifying':
      return { chip: 'Working', tone: 'run', text: 'All tests pass. The lead is checking the finished work.' };
    default:
      return {
        chip: 'Working',
        tone: 'run',
        text: next ? `Step ${done + 1} of ${tasks.length}: ${next.label}` : 'Running the final check.',
      };
  }
}

export function LeadWorkflowCard({ workflow, onAction, onOpenDiscussion, onWatchMeeting }) {
  if (!workflow) return null;
  const stage = workflow.stage || 'clarify';
  const questions = workflow.questions || [];
  const totalQ = questions.length;
  const [stepIdx, setStepIdx] = useState(0);
  const [busy, setBusy] = useState(false);
  const [fix, setFix] = useState(null); // null = not correcting a test
  const [localAnswers, setLocalAnswers] = useState(() => workflow.answers || {});
  const safeIdx = Math.min(Math.max(0, stepIdx), Math.max(0, totalQ - 1));
  const curQ = questions[safeIdx];
  const wfKey = workflow.title || 'wf';

  useEffect(() => {
    if (stage === 'clarify' && stepIdx >= totalQ) setStepIdx(0);
  }, [stage, totalQ, stepIdx]);

  useEffect(() => {
    if (workflow.answers) setLocalAnswers(workflow.answers);
  }, [workflow.answers]);

  const toggleOption = (q, value) => {
    const cur = localAnswers[q.id] || { selected: [], other: '' };
    let nextSelected;
    if (q.multiSelect) {
      nextSelected = cur.selected.includes(value) ? cur.selected.filter((v) => v !== value) : [...cur.selected, value];
    } else {
      nextSelected = [value];
    }
    setLocalAnswers({ ...localAnswers, [q.id]: { ...cur, selected: nextSelected } });
  };

  const setOther = (q, text) => {
    const cur = localAnswers[q.id] || { selected: [], other: '' };
    const trimmed = text.trim();
    const nextSelected = !q.multiSelect && trimmed ? [] : cur.selected;
    setLocalAnswers({ ...localAnswers, [q.id]: { selected: nextSelected, other: text } });
  };

  const isAnswered = (q) => {
    const a = localAnswers[q.id];
    return (a?.selected?.length || 0) > 0 || Boolean(a?.other?.trim());
  };

  const tasks = workflow.tasks || [];
  const doneTasks = tasks.filter((t) => t.status === 'done').length;
  const status = workflowStatus(workflow);
  const planning = workflow.planning;
  const isLastQ = safeIdx >= totalQ - 1;
  const curAns = curQ ? localAnswers[curQ.id] || { selected: [], other: '' } : { selected: [], other: '' };
  const otherActive = Boolean(curAns.other?.trim());
  const running = stage === 'goal' || stage === 'verifying' || stage === 'completed';
  const drafting = stage === 'researching' || stage === 'thinking';
  const testing = workflow.testing;
  const testsOf = (no) => testing?.tests?.find((t) => t.step === no);
  const editedText = formatEditedAgo(workflow.editedAt, workflow.editedBy);

  const runAction = async (action, payload = {}) => {
    if (!onAction || busy) return;
    setBusy(true);
    try {
      await onAction(action, payload);
    } finally {
      setBusy(false);
    }
  };

  const submitClarify = (skip = false) => runAction(skip ? 'skip' : 'answer', { answers: localAnswers });

  return html`<div class="lw-wrap">
    <section class=${`lw-card lw-tone-${status.tone}`} aria-label=${workflow.title}>
      <div class="lw-head">
        <span class="lw-title">${workflow.title}</span>
        <span class=${`lw-chip ${status.tone}`}>${status.chip}</span>
      </div>
      <p class="lw-now" role="status">${status.text}</p>
      ${stage === 'completed' &&
      workflow.unproven?.length > 0 &&
      html`<ul class="lw-receipt-list lw-gaps" aria-label="Not proven">
        ${workflow.unproven.map((g) => html`<li key=${g}>${g}</li>`)}
      </ul>`}
      ${running &&
      tasks.length > 1 &&
      html`<div class="lw-progress-track" aria-hidden="true">
        <span class="lw-progress-fill" style=${{ width: `${(doneTasks / tasks.length) * 100}%` }}></span>
      </div>`}
      ${stage === 'clarify' &&
      curQ &&
      html`<div class="lw-clarify-body">
        ${totalQ > 1 &&
        html`<div class="lw-wiz-dots" role="tablist" aria-label="Questions">
          ${questions.map((q, idx) => {
            const active = idx === safeIdx;
            return html`<button
              key=${q.id}
              type="button"
              role="tab"
              aria-selected=${active}
              aria-label=${`Question ${idx + 1} of ${totalQ}`}
              class=${'lw-wiz-dot' + (active ? ' active' : '') + (isAnswered(q) ? ' answered' : '')}
              onClick=${() => setStepIdx(idx)}
            >
              ${idx + 1}
            </button>`;
          })}
        </div>`}
        <div class="lw-q-list">
          <div class="lw-q-block" key=${curQ.id}>
            <div class="lw-q-head">
              <strong>${curQ.question}</strong>
              <span class="lw-q-mode">${curQ.multiSelect ? 'Pick any' : 'Pick one'}</span>
            </div>
            <div class="lw-opt-grid">
              ${curQ.options.map((opt) => {
                const checked = curAns.selected.includes(opt.value);
                const isRec = (curQ.recommended || []).includes(opt.value);
                return html`<label class=${'lw-opt' + (checked ? ' selected' : '')} key=${opt.value}>
                  <input
                    type=${curQ.multiSelect ? 'checkbox' : 'radio'}
                    name=${`${wfKey}-${curQ.id}`}
                    checked=${checked}
                    onChange=${() => toggleOption(curQ, opt.value)}
                  />
                  <span class="lw-opt-body">
                    <span class="lw-opt-label">
                      ${opt.value}${isRec && html` <span class="lw-rec">Suggested</span>`}
                    </span>
                    ${opt.desc && html`<span class="lw-opt-desc">${opt.desc}</span>`}
                  </span>
                </label>`;
              })}
              <label class=${'lw-opt lw-opt-other' + (otherActive ? ' selected' : '')}>
                <input
                  type=${curQ.multiSelect ? 'checkbox' : 'radio'}
                  name=${`${wfKey}-${curQ.id}`}
                  checked=${otherActive}
                  onChange=${(e) => {
                    if (!e.currentTarget.checked) setOther(curQ, '');
                  }}
                />
                <input
                  type="text"
                  class="lw-other-inline"
                  value=${curAns.other || ''}
                  placeholder="Other: type your own answer"
                  onInput=${(e) => setOther(curQ, e.currentTarget.value)}
                />
              </label>
            </div>
          </div>
        </div>

        <div class="lw-foot">
          <div class="lw-foot-left">
            ${safeIdx > 0 &&
            html`<button type="button" class="btn small lw-btn" onClick=${() => setStepIdx(safeIdx - 1)}>Back</button>`}
          </div>
          <div class="lw-foot-actions">
            <button type="button" class="btn small ghost lw-btn" disabled=${busy} onClick=${() => submitClarify(true)}>
              Skip
            </button>
            ${isLastQ
              ? html`<button
                  type="button"
                  class="btn small primary lw-btn"
                  disabled=${busy}
                  onClick=${() => submitClarify(false)}
                >
                  ${busy ? 'Sending…' : 'Send'}
                </button>`
              : html`<button type="button" class="btn small primary lw-btn" onClick=${() => setStepIdx(safeIdx + 1)}>
                  Next
                </button>`}
          </div>
        </div>
      </div>`}
      ${stage === 'plan' &&
      workflow.plan &&
      html`<div class="lw-plan-body">
        ${workflow.plan.subtitle && html`<p class="lw-sub lw-plan-sub">${workflow.plan.subtitle}</p>`}
        <ol class="lw-plan-steps">
          ${workflow.plan.steps.map(
            (s, idx) =>
              html`<li class="lw-plan-step" key=${idx}>
                <div>
                  ${s.point && html`<div class="lw-point">${s.point}</div>`}
                  <strong>${s.no ? `${s.no} ` : ''}${s.title}</strong>
                  ${s.detail && html`<div class="lw-sub">${s.detail}</div>`}
                  ${s.tests && html`<div class="lw-sub">Must hold: ${s.tests}</div>`}
                  ${(s.waitsFor || s.checks?.length > 0) &&
                  html`<div class="lw-sub">
                    ${[waitsText(s), s.checks?.length && `Checked with ${s.checks.join(', ')}`]
                      .filter(Boolean)
                      .join(' · ')}
                  </div>`}
                  <${TestList} tests=${testsOf(s.no ?? String(idx + 1))} />
                </div>
                ${s.worker && html`<span class="lw-worker-tag">${s.worker}</span>`}
              </li>`
          )}
        </ol>
        <${TestList} tests=${testsOf('final')} label="At the end of the project" />
        ${testing?.status === 'failed' && html`<p class="lw-sub lw-plan-sub">${testing.why}</p>`}
        ${workflow.plan.verify &&
        html`<p class="lw-sub lw-plan-sub">Every result is checked with <code>${workflow.plan.verify}</code></p>`}
        ${fix !== null &&
        html`<form
          class="lw-fix"
          onSubmit=${async (e) => {
            e.preventDefault();
            if (!fix.trim()) return;
            await runAction('write_tests', { note: fix.trim() });
            setFix(null);
          }}
        >
          <label for=${`${wfKey}-fix`}>Which test is wrong, and what should it expect?</label>
          <textarea
            id=${`${wfKey}-fix`}
            rows="3"
            value=${fix}
            placeholder="1.2: a refund of the full amount must be allowed too"
            onInput=${(e) => setFix(e.currentTarget.value)}
          ></textarea>
          <div class="lw-foot-actions">
            <button type="button" class="btn small ghost lw-btn" onClick=${() => setFix(null)}>Cancel</button>
            <button class="btn small primary lw-btn" disabled=${busy || !fix.trim()}>
              ${busy ? 'Sending…' : 'Have it corrected'}
            </button>
          </div>
        </form>`}
        <label class="lw-auto-approve">
          <input
            type="checkbox"
            checked=${Boolean(workflow.autoApprove)}
            disabled=${busy}
            onChange=${(e) => runAction('toggle_auto_approve', { autoApprove: e.currentTarget.checked })}
          />
          <span>Start without asking me</span>
        </label>
        <div class="lw-foot lw-foot-inline">
          ${totalQ > 0 &&
          html`<button type="button" class="btn small lw-btn" disabled=${busy} onClick=${() => runAction('revise')}>
            Change answers
          </button>`}
          ${testing?.status === 'ready' &&
          fix === null &&
          html`<button type="button" class="btn small lw-btn" disabled=${busy} onClick=${() => setFix('')}>
            Correct a test
          </button>`}
          ${testing?.status === 'failed'
            ? html`<button
                type="button"
                class="btn small primary lw-btn"
                disabled=${busy}
                onClick=${() => runAction('write_tests')}
              >
                Write the tests again
              </button>`
            : html`<button
                type="button"
                class="btn small primary lw-btn"
                disabled=${busy || testing?.status === 'writing'}
                onClick=${() => runAction('approve')}
              >
                ${busy ? 'Approving…' : testing ? 'Approve checklist and tests' : 'Approve checklist'}
              </button>`}
        </div>
      </div>`}
      ${drafting &&
      html`<div class="lw-planning-body lw-planning-card">
        ${planning &&
        onWatchMeeting &&
        html`<button
          type="button"
          class="btn small lw-btn"
          disabled=${planning.status === 'done'}
          onClick=${() => onWatchMeeting(planning.channel, planning.thread)}
        >
          ${planning.status === 'done' ? 'Room closed' : 'Watch live'}
        </button>`}
        <label class="lw-auto-approve">
          <input
            type="checkbox"
            checked=${Boolean(workflow.autoApprove)}
            disabled=${busy}
            onChange=${(e) => runAction('toggle_auto_approve', { autoApprove: e.currentTarget.checked })}
          />
          <span>Start without asking me</span>
        </label>
      </div>`}
      ${stage !== 'clarify' &&
      (totalQ > 0 || (running && tasks.length > 0) || planning) &&
      html`<details class="lw-details">
        <summary>Details</summary>
        ${running &&
        tasks.length > 0 &&
        html`<ul class="lw-todo-list" aria-label="Steps">
          ${tasks.map((t) => {
            const done = t.status === 'done';
            return html`<li class=${'lw-todo-item' + (done ? ' done' : '')} key=${t.id}>
              <div class="lw-todo-row">
                <span class="lw-todo-box" role="img" aria-label=${done ? 'Done' : 'Not done'}>${done ? '✓' : ''}</span>
                <span class="lw-todo-text">${t.label}</span>
              </div>
            </li>`;
          })}
        </ul>`}
        ${totalQ > 0 &&
        html`<ul class="lw-receipt-list" aria-label="Your answers">
          ${questions.map(
            (q) =>
              html`<li key=${q.id}>
                <strong>${q.question}</strong>
                <span> ${formatAnswer(localAnswers[q.id])}</span>
              </li>`
          )}
        </ul>`}
        <div class="lw-edited-meta">
          ${editedText && html`<span>${editedText}</span>`}
          ${planning &&
          onOpenDiscussion &&
          html`<button
            type="button"
            class="linkish lw-planning-link"
            onClick=${() => onOpenDiscussion(planning.channel, planning.thread)}
          >
            Read the team discussion
          </button>`}
        </div>
      </details>`}
    </section>
  </div>`;
}

/** 1-line sticky LiveCard mini bar at the top of a Thread panel while Goal is running. */
export function ThreadGoalMiniBar({ workflow, meeting, onWatch }) {
  if (!workflow || (workflow.stage !== 'goal' && workflow.stage !== 'verifying' && workflow.stage !== 'completed'))
    return null;
  const tasks = workflow.tasks || [];
  const done = tasks.filter((t) => t.status === 'done').length;
  const allDone = workflow.stage === 'completed' || (tasks.length > 0 && done >= tasks.length);
  const statusLabel =
    workflow.stage === 'completed'
      ? 'completed'
      : workflow.stage === 'verifying'
        ? 'verifying'
        : allDone
          ? 'done'
          : 'working';

  return html`<div class="lw-mini-bar" role="region" aria-label="Active goal summary">
    <span class=${'lw-mini-dot' + (allDone ? ' done' : '')} aria-hidden="true"></span>
    <span class="lw-mini-text"> <strong>${done}/${tasks.length}</strong> ${statusLabel} </span>
    ${onWatch &&
    html`<span class="lw-mini-actions">
      <button
        type="button"
        class="btn small primary lw-btn"
        disabled=${allDone || !(meeting?.live || meeting?.needs)}
        onClick=${onWatch}
      >
        ${allDone || (meeting && !meeting.live && !meeting.needs) ? 'Room closed' : 'Watch live'}
      </button>
    </span>`}
  </div>`;
}
