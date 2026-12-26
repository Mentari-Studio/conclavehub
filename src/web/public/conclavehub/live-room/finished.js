/**
 * @fileoverview What a finished thread shows: result, numbers, recap and notices.
 */
import { html, useEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api } from '../api.js';
import { agentAvatar } from '../avatar.js';
import { elapsed, learnedInThread, learnedSkillsInThread, modelName, openPreview, threadRecap } from './thread-live.js';
import { BASE, link } from '../router.js';
import { Body } from '../chat/message-body.js';
import { FinishedConfettiSvg } from './live-card.js';
import { compactTokens } from './token-budget.js';

/**
 * Celebratory Finished Mini-Dashboard with Aurora ribbon & confetti banner, KPI tiles,
 * completed checklist chips, team avatars, Summary modal trigger, and Preview CTA.
 */
export function FinishedDashboard({ summary, workflow, agents, onAgent, onOpenDiscussion }) {
  const recap = threadRecap(summary);
  const { tests, page, models, files } = recap;
  const origin = summary.tasks[0]?.origin;
  const workspace = origin?.workspace;
  const [tokens, setTokens] = useState(null);
  const [learnedSkills, setLearnedSkills] = useState(null);
  const [summaryOpen, setSummaryOpen] = useState(false);

  useEffect(() => {
    if (!origin) return;
    let alive = true;
    const at = [origin.workspace, origin.channel, origin.thread].map(encodeURIComponent);
    api(`api/workspaces/${at[0]}/channels/${at[1]}/threads/${at[2]}/token-budget`).then(
      (r) => alive && r.ok && setTokens(r.json.data)
    );
    api('api/agents/learned?limit=200').then(
      (r) => alive && r.ok && setLearnedSkills(learnedSkillsInThread(r.json.data, summary))
    );
    return () => {
      alive = false;
    };
  }, [summary.key, summary.endedAt]);
  const learned = learnedSkills === null ? null : learnedSkills.length;

  const wfTasks = workflow?.tasks || [];
  const totalCount = wfTasks.length || summary.total || 0;
  const doneCount = wfTasks.length ? wfTasks.filter((t) => t.status === 'done').length : summary.done || 0;
  const headline = workflow?.title || 'Goal completed';
  const gap = recap.checkRed ? 'Finished, check red' : workflow?.unproven?.length ? 'Finished, not fully proven' : '';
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
      <span class=${'dash-ribbon' + (gap ? ' bad' : '')}>${gap || '✓ Goal Shipped'}</span>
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
        html`<div
          class="dash-kpi"
          title=${learnedSkills?.length
            ? learnedSkills.map((s) => `${agents.get(s.agentId)?.name ?? s.agentId}: ${s.name}`).join('\n')
            : undefined}
        >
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
          ${`${teamIds.length} ${teamIds.length === 1 ? 'agent' : 'agents'}`}${modelText
            ? ` · ${modelText}`
            : ''}${files.length > 0 ? ` · ${files.length} ${files.length === 1 ? 'file' : 'files'}` : ''}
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
      learnedSkills=${learnedSkills}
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
  learnedSkills,
  previewPage,
  onClose,
  onOpenDiscussion,
  onPreview,
}) {
  const dlgRef = useRef(null);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(Boolean(origin));
  const [showAllFiles, setShowAllFiles] = useState(false);
  const MAX_SUMMARY_FILES = 6;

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
          <${Body}
            text=${data?.executiveSummary || `${title} completed (${doneCount}/${checklist.length} steps done).`}
            agents=${agents}
          />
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
            ? html`<div class="wrap-row">
                ${filesChanged
                  .slice(0, showAllFiles ? filesChanged.length : MAX_SUMMARY_FILES)
                  .map((f) => html`<span class="sum-file-chip" key=${f}>${f}</span>`)}
                ${filesChanged.length > MAX_SUMMARY_FILES &&
                html`<button type="button" class="linkish small" onClick=${() => setShowAllFiles(!showAllFiles)}>
                  ${showAllFiles ? 'Show fewer' : `+${filesChanged.length - MAX_SUMMARY_FILES} more`}
                </button>`}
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
        ${learnedSkills?.length > 0 &&
        html`<div class="wrap-row sum-learned-skills">
          ${learnedSkills.map((s) => {
            const agentName = agents.get(s.agentId)?.name ?? s.agentId;
            return html`<a
              key=${`${s.agentId}:${s.name}`}
              class="sum-file-chip"
              href=${`${BASE}skills`}
              onClick=${(e) => {
                onClose();
                link('/skills')(e);
              }}
            >
              ${agentName} · ${s.name}
            </a>`;
          })}
        </div>`}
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
export function Recap({ summary, agents, onAgent }) {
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
      ${recap.checkRed && html`<span class="live-stat live-tests bad">Accepted with a red check</span>`}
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
