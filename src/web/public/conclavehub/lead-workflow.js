/**
 * @fileoverview Lead Delegation Workflow UI (Clarify -> Plan -> Locked Checklist)
 * rendered natively inside ConclaveHub Channel and Thread message streams.
 */
import { html, useEffect, useState } from './vendor/htm-preact-standalone-3.1.1.js';
function formatAnswer(q, ans) {
  const parts = [...(ans?.selected || [])];
  if (ans?.other?.trim()) parts.push(ans.other.trim());
  return parts.length ? parts.join(', ') : '(default)';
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

export function LeadWorkflowCard({ workflow, onAction, onOpenDiscussion, onWatchMeeting }) {
  if (!workflow) return null;
  const stage = workflow.stage || 'clarify';
  const questions = workflow.questions || [];
  const totalQ = questions.length;
  const [stepIdx, setStepIdx] = useState(0);
  const [busy, setBusy] = useState(false);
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

  const doneTasks = (workflow.tasks || []).filter((t) => t.status === 'done').length;
  const totalTasks = (workflow.tasks || []).length || 1;
  const isLastQ = safeIdx >= totalQ - 1;
  const curAns = curQ ? localAnswers[curQ.id] || { selected: [], other: '' } : { selected: [], other: '' };
  const otherActive = Boolean(curAns.other?.trim());
  const locked = stage === 'goal' || stage === 'verifying' || stage === 'completed';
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
    ${stage === 'clarify' &&
    curQ &&
    html`<div class="lw-card lw-clarify">
      <div class="lw-head">
        <span class="lw-title">${workflow.title}</span>
        <div class="lw-wiz-dots" role="tablist" aria-label="Langkah pertanyaan">
          ${questions.map((q, idx) => {
            const active = idx === safeIdx;
            const answered = isAnswered(q);
            return html`<button
              key=${q.id}
              type="button"
              role="tab"
              aria-selected=${active}
              aria-label=${`Pertanyaan ${idx + 1} dari ${totalQ}`}
              class=${'lw-wiz-dot' + (active ? ' active' : '') + (answered ? ' answered' : '')}
              onClick=${() => setStepIdx(idx)}
            >
              ${idx + 1}
            </button>`;
          })}
        </div>
      </div>

      <div class="lw-q-list">
        <div class="lw-q-block" key=${curQ.id}>
          <div class="lw-q-head">
            <strong>${curQ.question}</strong>
            <span class="lw-q-mode">${curQ.multiSelect ? 'Multi' : '1 pilihan'}</span>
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
                  <span class="lw-opt-label"> ${opt.value}${isRec && html` <span class="lw-rec">Rec</span>`} </span>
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
                placeholder="Lainnya... tulis jawaban sendiri"
                onInput=${(e) => setOther(curQ, e.currentTarget.value)}
              />
            </label>
          </div>
        </div>
      </div>

      <div class="lw-foot">
        <div class="lw-foot-left">
          ${safeIdx > 0 &&
          html`<button type="button" class="btn small lw-btn" onClick=${() => setStepIdx(safeIdx - 1)}>← Back</button>`}
        </div>
        <div class="lw-foot-actions">
          <button type="button" class="btn small ghost lw-btn" disabled=${busy} onClick=${() => submitClarify(true)}>
            Lewati
          </button>
          ${isLastQ
            ? html`<button
                type="button"
                class="btn small primary lw-btn"
                disabled=${busy}
                onClick=${() => submitClarify(false)}
              >
                ${busy ? 'Mengirim…' : 'Kirim →'}
              </button>`
            : html`<button type="button" class="btn small primary lw-btn" onClick=${() => setStepIdx(safeIdx + 1)}>
                Next →
              </button>`}
        </div>
      </div>
    </div>`}
    ${stage !== 'clarify' &&
    questions.length > 0 &&
    html`<div class="lw-receipt">
      <div class="lw-receipt-head">
        <span>Jawaban terkirim (${questions.length})</span>
        ${!locked &&
        stage !== 'thinking' &&
        html`<button type="button" class="btn small ghost lw-btn" disabled=${busy} onClick=${() => runAction('revise')}>
          Ubah
        </button>`}
      </div>
      <ul class="lw-receipt-list">
        ${questions.map(
          (q) =>
            html`<li key=${q.id}>
              <strong>${q.question}</strong>
              <span> → ${formatAnswer(q, localAnswers[q.id])}</span>
            </li>`
        )}
      </ul>
    </div>`}
    ${stage === 'researching' &&
    html`<div class="lw-typing-row">
      <div class="lw-typing" role="status" aria-live="polite">
        <span class="lw-typing-dots" aria-hidden="true"><span></span><span></span><span></span></span>
        <span>Researching docs & APIs…</span>
      </div>
      <label class="lw-auto-approve">
        <input
          type="checkbox"
          checked=${Boolean(workflow.autoApprove)}
          disabled=${busy}
          onChange=${(e) => runAction('toggle_auto_approve', { autoApprove: e.currentTarget.checked })}
        />
        <span>Auto-approve plan</span>
      </label>
    </div>`}
    ${stage === 'thinking' &&
    (workflow.planning
      ? html`<div class="lw-planning-card" role="status" aria-live="polite">
          <div class="lw-planning-head">
            <span class="lw-plan-dot" aria-hidden="true"></span>
            <strong>Drafting plan</strong>
            <span class="lw-sub">
              · Round ${workflow.planning.round}/${workflow.planning.maxRounds} · All
              ${workflow.planning.participants?.length || 0} agents in #${workflow.planning.channel}
            </span>
          </div>
          <div class="lw-planning-body">
            ${onWatchMeeting &&
            html`<button
              type="button"
              class="btn small primary lw-btn"
              disabled=${workflow.planning.status === 'done'}
              onClick=${() => onWatchMeeting(workflow.planning.channel, workflow.planning.thread)}
            >
              ${workflow.planning.status === 'done' ? 'Meeting over' : 'Watch meeting'}
            </button>`}
            ${onOpenDiscussion &&
            html`<button
              type="button"
              class="linkish lw-planning-link"
              onClick=${() => onOpenDiscussion(workflow.planning.channel, workflow.planning.thread)}
            >
              View in #${workflow.planning.channel} →
            </button>`}
            <label class="lw-auto-approve">
              <input
                type="checkbox"
                checked=${Boolean(workflow.autoApprove)}
                disabled=${busy}
                onChange=${(e) => runAction('toggle_auto_approve', { autoApprove: e.currentTarget.checked })}
              />
              <span>Auto-approve plan</span>
            </label>
          </div>
        </div>`
      : html`<div class="lw-typing-row">
          <div class="lw-typing" role="status" aria-live="polite">
            <span class="lw-typing-dots" aria-hidden="true"><span></span><span></span><span></span></span>
            <span>Lead is typing plan…</span>
          </div>
          <label class="lw-auto-approve">
            <input
              type="checkbox"
              checked=${Boolean(workflow.autoApprove)}
              disabled=${busy}
              onChange=${(e) => runAction('toggle_auto_approve', { autoApprove: e.currentTarget.checked })}
            />
            <span>Auto-approve plan</span>
          </label>
        </div>`)}
    ${stage === 'plan' &&
    workflow.plan &&
    html`<div class="lw-card lw-plan">
      <div class="lw-head lw-plan-head">
        <span class="lw-title">Plan — ${workflow.title}</span>
        <span class="lw-worker-tag">
          ${workflow.planning?.status === 'done' ? 'Meeting over · Pending approval' : 'Pending approval'}
        </span>
      </div>
      <div class="lw-plan-body">
        ${workflow.plan.subtitle && html`<div class="lw-sub lw-plan-sub">${workflow.plan.subtitle}</div>`}
        <ul class="lw-plan-steps">
          ${workflow.plan.steps.map(
            (s, idx) =>
              html`<li class="lw-plan-step" key=${idx}>
                <div>
                  <strong>${s.title}</strong>
                  ${s.detail && html`<div class="lw-sub">${s.detail}</div>`}
                </div>
                ${s.worker && html`<span class="lw-worker-tag">${s.worker}</span>`}
              </li>`
          )}
        </ul>
        <div class="lw-foot lw-foot-inline">
          ${workflow.planning &&
          onOpenDiscussion &&
          html`<button
            type="button"
            class="linkish lw-planning-link"
            style="margin-right:auto"
            onClick=${() => onOpenDiscussion(workflow.planning.channel, workflow.planning.thread)}
          >
            View planning in #${workflow.planning.channel} →
          </button>`}
          ${questions.length > 0 &&
          html`<button type="button" class="btn small lw-btn" disabled=${busy} onClick=${() => runAction('revise')}>
            Revisi
          </button>`}
          <button type="button" class="btn small primary lw-btn" disabled=${busy} onClick=${() => runAction('approve')}>
            ${busy ? 'Menyetujui…' : 'Approve Plan →'}
          </button>
        </div>
      </div>
    </div>`}
    ${(stage === 'goal' || stage === 'verifying' || stage === 'completed') &&
    html`<div class="lw-card lw-goal">
      <div class="lw-head">
        <span class="lw-title">${workflow.title}</span>
        <span class="lw-worker-tag">
          ${stage === 'completed'
            ? 'Completed'
            : stage === 'verifying'
              ? 'Verifying…'
              : doneTasks === totalTasks
                ? 'Done'
                : `${doneTasks}/${totalTasks} · Locked`}
        </span>
      </div>
      <div class="lw-goal-body">
        <ul class="lw-todo-list" aria-label="Locked plan checklist (Lead-managed)">
          ${(workflow.tasks || []).map((t) => {
            const done = t.status === 'done';
            return html`<li class=${'lw-todo-item' + (done ? ' done' : '')} key=${t.id}>
              <div class="lw-todo-row">
                <span class="lw-todo-box" aria-hidden="true">${done ? '✓' : ''}</span>
                <span class="lw-todo-text">${t.label}</span>
              </div>
            </li>`;
          })}
        </ul>
        <div class="lw-edited-meta">
          <span>Read-only${editedText ? ` · ${editedText}` : ''}</span>
          ${workflow.planning &&
          onOpenDiscussion &&
          html`<button
            type="button"
            class="linkish lw-planning-link"
            style="margin-left:auto"
            onClick=${() => onOpenDiscussion(workflow.planning.channel, workflow.planning.thread)}
          >
            #${workflow.planning.channel} →
          </button>`}
        </div>
      </div>
    </div>`}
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
        ${allDone || (meeting && !meeting.live && !meeting.needs) ? 'Meeting over' : 'Watch meeting'}
      </button>
    </span>`}
  </div>`;
}
