/**
 * @fileoverview Learning page: what the agents learned, and the knowledge the team shares.
 */
import { html, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { ActionStatus, Empty, LoadStatus, PageHead, usePageAction } from '../page-controls.js';
import { PickButton, PickModal, agentItems } from '../pick.js';
import { BASE, link } from '../router.js';
import { agentAvatar } from '../avatar.js';
import { LearningToolsPanel } from './learning-tools.js';
import { Tabs, ago, enc, useAgents, useApi, useQueryTab, who } from './shared.js';
import { SkillModal, useAllSkills } from './skills.js';
import { roleTitle } from './agents.js';

/** One agent's knowledge graph: skills and memories on a circle, related / shared-keyword lines. */
function Graph({ agent, onOpenSkill }) {
  const [g] = useApi(`api/agents/${enc(agent.id)}/graph`, [agent.id]);
  const [picked, setPicked] = useState(null);
  if (!g || g.error) return html`<${LoadStatus} value=${g} />`;
  if (!g.nodes.length)
    return html`<${Empty} title=${`${agent.name} has learned nothing yet`}>
      Skills and memories appear here once ${agent.name} finishes a session and writes them down.
    <//>`;
  const R = 150;
  const pos = new Map(
    g.nodes.map((n, i) => [
      n.id,
      [200 + R * Math.cos((i / g.nodes.length) * 2 * Math.PI), 180 + R * Math.sin((i / g.nodes.length) * 2 * Math.PI)],
    ])
  );
  const selected = g.nodes.find((n) => n.id === picked) ?? null;
  const related = selected
    ? g.edges
        .filter((e) => e.from === selected.id || e.to === selected.id)
        .map((e) => ({ edge: e, other: g.nodes.find((n) => n.id === (e.from === selected.id ? e.to : e.from)) }))
        .filter((x) => x.other)
    : [];
  return html`<div class="stack">
    <svg class="pg-graph" viewBox="-70 -10 540 380" role="img" aria-label=${`Knowledge of ${agent.name}`}>
      ${g.edges.map((e, i) => {
        const [a, b] = [pos.get(e.from), pos.get(e.to)];
        return (
          a &&
          b &&
          html`<line key=${i} x1=${a[0]} y1=${a[1]} x2=${b[0]} y2=${b[1]} class=${e.kind === 'keywords' ? 'kw' : ''}
            ><title>${e.shared?.join(', ') ?? e.kind}</title></line
          >`
        );
      })}
      ${g.nodes.map((n) => {
        const [x, y] = pos.get(n.id);
        const on = picked === n.id;
        return html`<g
          key=${n.id}
          role="button"
          tabindex="0"
          aria-pressed=${on}
          aria-label=${`${n.label} (${n.kind})`}
          class=${on ? 'is-selected' : ''}
          onClick=${() => setPicked(on ? null : n.id)}
          onKeyDown=${(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), setPicked(on ? null : n.id))}
        >
          <circle cx=${x} cy=${y} r=${on ? 10 : 7} class=${n.kind}><title>${n.label}</title></circle>
          ${(() => {
            const dx = x - 200;
            const dy = y - 180;
            const d = Math.hypot(dx, dy) || 1;
            const anchor = dx > 20 ? 'start' : dx < -20 ? 'end' : 'middle';
            return html`<text x=${x + (dx / d) * 14} y=${y + (dy / d) * 14 + 3} text-anchor=${anchor}
              >${n.label.slice(0, 24)}</text
            >`;
          })()}
        </g>`;
      })}
    </svg>
    <label class="field pg-graph-picker">
      <span>Skill or memory</span>
      <select data-no-dirty value=${picked ?? ''} onChange=${(e) => setPicked(e.currentTarget.value || null)}>
        <option value="">Choose an item</option>
        ${g.nodes.map((n) => html`<option key=${n.id} value=${n.id}>${n.label} (${n.kind})</option>`)}
      </select>
    </label>
    ${selected &&
    html`<div class="pg-box">
      <div class="row-head">
        <strong>${selected.label}</strong>
        <span class="badge">${selected.kind}</span>
        <span class="spacer"></span>
        ${selected.kind === 'skill' && onOpenSkill
          ? html`<button
              type="button"
              class="btn small primary"
              onClick=${() => onOpenSkill({ name: selected.label, agent })}
            >
              View skill
            </button>`
          : html`<a
              class="btn small"
              href=${`${BASE}agents/${enc(agent.id)}?tab=Memory`}
              onClick=${link(`/agents/${enc(agent.id)}?tab=Memory`)}
            >
              Open Memory
            </a>`}
      </div>
      ${related.length > 0 && html`<p class="meta">Connected to: ${related.map((r) => r.other.label).join(', ')}</p>`}
    </div>`}
  </div>`;
}

function TeamKnowledge({ agents, directory, onPick, onOpenSkill }) {
  const [skills, , error] = useAllSkills(agents, directory);
  const shared = (skills ?? []).filter((s) => s.shared && s.status === 'active');
  const privateSkills = new Map();
  for (const s of skills ?? []) {
    if (!s.shared && s.status === 'active') privateSkills.set(s.agent.id, (privateSkills.get(s.agent.id) ?? 0) + 1);
  }
  return html`<section class="pg-box stack" aria-label="Team knowledge">
    <div class="pg-row-between">
      <div>
        <h2>Agents</h2>
        <p class="meta">Choose an agent to see how its skills and memories connect.</p>
      </div>
      <a class="btn small" href=${BASE + 'settings?tab=Your+profile'} onClick=${link('/settings?tab=Your+profile')}>
        Edit About You
      </a>
    </div>
    <ul class="pg-grid-3 plain" aria-label="Agents">
      ${agents.map(
        (a) =>
          html`<li key=${a.id}>
            <button type="button" class="panel agent-tile" onClick=${() => onPick(a.id)}>
              <img class="av" src=${agentAvatar(a)} alt="" width="36" height="36" />
              <span class="agent-tile-text">
                <strong>${a.name}</strong>
                <span class="meta" title=${a.role ?? ''}>${a.role ? roleTitle(a.role) : 'No role'}</span>
                <span class="meta">${skills ? skillCount(privateSkills.get(a.id) ?? 0) : '…'}</span>
              </span>
            </button>
          </li>`
      )}
    </ul>
    <section class="stack" aria-labelledby="lg-shared">
      <div class="pg-row-between">
        <h3 id="lg-shared" class="small-title">Shared skills (${shared.length})</h3>
      </div>
      <${LoadStatus} value=${skills} error=${error} />
      ${skills &&
      (shared.length
        ? html`<div class="pg-actions">
            ${shared.map(
              (s) =>
                html`<button key=${s.name} type="button" class="chip" onClick=${() => onOpenSkill(s)}>
                  ${s.name}
                </button>`
            )}
          </div>`
        : html`<p class="meta">No active shared skills yet.</p>`)}
    </section>
  </section>`;
}

const skillCount = (n) => `${n} skill${n === 1 ? '' : 's'}`;

/** Pick one agent, or the whole team, in the same kind of dialog as the harness and model pickers. */
const ALL_AGENTS = { title: 'All agents', meta: 'The whole team' };

const LEARNING_TABS = ['Knowledge', 'Learned', 'Memory'];

const LEARNED_PAGE = 10;

/** The learned feed as a table: one row per skill (its newest version), ten at a time. */
function LearnedTable({ agent, byId, learned, waitingCount, onOpenSkill }) {
  const [period, setPeriod] = useState(7);
  const [limit, setLimit] = useState(LEARNED_PAGE);
  const since = period ? Date.now() - period * 86_400_000 : 0;
  // The feed is newest first, so the first entry of a skill is its latest version.
  const seen = new Set();
  const shown = (Array.isArray(learned) ? learned : []).filter((e) => {
    const key = `${e.agentId}/${e.name}`;
    if (e.at < since || (agent && e.agentId !== agent.id) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return html`<section class="pg-box stack" aria-labelledby="lg-feed">
    <div class="pg-row-between">
      <div class="grow">
        <h2 id="lg-feed">${agent ? `What ${agent.name} learned` : 'What agents learned'} (${shown.length})</h2>
        <p class="meta">New and improved skills. Open one to read, approve or pin it.</p>
      </div>
      ${waitingCount > 0 && html`<span class="badge warn">${waitingCount} waiting for approval</span>`}
      <select
        aria-label="Period"
        data-no-dirty
        value=${period}
        onChange=${(e) => {
          setPeriod(Number(e.target.value));
          setLimit(LEARNED_PAGE);
        }}
      >
        <option value="1">Today</option>
        <option value="7">Last 7 days</option>
        <option value="30">Last 30 days</option>
        <option value="0">All time</option>
      </select>
    </div>
    <${LoadStatus} value=${learned} />
    ${Array.isArray(learned) &&
    (shown.length
      ? html`<div class="pg-table-wrap">
            <table class="pg-data-table">
              <thead>
                <tr>
                  <th scope="col">Skill</th>
                  ${!agent && html`<th scope="col">Agent</th>`}
                  <th scope="col">Updated</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                ${shown.slice(0, limit).map((e) => {
                  const owner = byId.get(e.agentId) ?? { id: e.agentId, name: who(byId, e.agentId) };
                  return html`<tr key=${`${e.agentId}/${e.name}`}>
                    <td class="trunc">
                      <button
                        type="button"
                        class="linkish"
                        onClick=${() =>
                          onOpenSkill({ name: e.name, agent: owner, status: e.status, version: e.version })}
                      >
                        ${e.name}
                      </button>
                      ${' '}<span class="meta">v${e.version}</span>
                    </td>
                    ${!agent && html`<td>${owner.name}</td>`}
                    <td>${ago(e.at)}</td>
                    <td title=${e.blocked ?? ''}>
                      <span class=${'badge' + (e.status === 'draft' ? ' warn' : '')}>
                        ${e.status === 'draft' ? 'Waiting for OK' : 'Active'}
                      </span>
                    </td>
                  </tr>`;
                })}
              </tbody>
            </table>
          </div>
          ${shown.length > limit &&
          html`<div class="pg-actions">
            <button type="button" class="btn small" onClick=${() => setLimit(limit + LEARNED_PAGE)}>
              Show more (${shown.length - limit} left)
            </button>
          </div>`}`
      : html`<p class="pg-none">Nothing learned in this period.</p>`)}
  </section>`;
}

export function LearningPage({ waitingCount }) {
  const [agents, byId, , agentData] = useAgents();
  const [tab, setTab] = useQueryTab('tab', 'Knowledge', LEARNING_TABS);
  const [pick, setPick] = useState('');
  const [picking, setPicking] = useState(false);
  const [learned, reloadLearned] = useApi('api/agents/learned?limit=200');
  const [openSkill, setOpenSkill] = useState(null);
  const action = usePageAction();
  const agent = byId.get(pick);
  return html`<main class="page wide">
    <${PageHead} title="Learning" lead="What your agents know, what they learned lately, and what they remember.">
      ${agents.length > 0 &&
      html`<${PickButton}
        label="Agent"
        title="Choose an agent"
        items=${agentItems(agents)}
        value=${pick}
        all=${ALL_AGENTS}
        onPick=${setPick}
      />`}
    <//>
    <${ActionStatus} action=${action} />
    ${agentData === null && html`<p class="hint pg-loading-tall">Loading…</p>`}<${LoadStatus}
      error=${agentData?.error}
    />
    ${Array.isArray(agentData) &&
    !agents.length &&
    html`<${Empty}
      title="No agents yet"
      action=${html`<a class="btn primary" href=${BASE + 'agents'} onClick=${link('/agents')}>Open Agents</a>`}
    >
      Agents' skills and memories appear here as they learn.
    <//>`}
    ${agents.length > 0 &&
    html`<${Tabs} tabs=${LEARNING_TABS} tab=${tab} setTab=${setTab} label="Learning" /> ${tab === 'Knowledge' &&
      (agent
        ? html`<section class="pg-graph-box" aria-label=${`Knowledge of ${agent.name}`}>
            <${Graph} key=${agent.id} agent=${agent} onOpenSkill=${setOpenSkill} />
            <p class="meta pg-legend">● skill · ○ memory · dashed line: shared words</p>
          </section>`
        : html`<${TeamKnowledge}
            agents=${agents}
            directory=${agentData}
            onPick=${setPick}
            onOpenSkill=${setOpenSkill}
          />`)}
      ${tab === 'Learned' &&
      html`<${LearnedTable}
        key=${pick}
        agent=${agent}
        byId=${byId}
        learned=${learned}
        waitingCount=${waitingCount}
        onOpenSkill=${setOpenSkill}
      />`}
      ${tab === 'Memory' &&
      (agent
        ? html`<${LearningToolsPanel} key=${agent.id} agent=${agent} />`
        : html`<${Empty}
            title="Choose an agent"
            action=${html`<button type="button" class="btn primary" onClick=${() => setPicking(true)}>
              Choose an agent
            </button>`}
          >
            Each agent has its own memory. Pick one to search or tidy it.
          <//>`)}`}
    ${picking &&
    html`<${PickModal}
      title="Choose an agent"
      items=${agentItems(agents)}
      value=${pick}
      all=${ALL_AGENTS}
      onPick=${setPick}
      onClose=${() => setPicking(false)}
    />`}
    ${openSkill &&
    html`<${SkillModal} s=${openSkill} reload=${reloadLearned} action=${action} onClose=${() => setOpenSkill(null)} />`}
  </main>`;
}
