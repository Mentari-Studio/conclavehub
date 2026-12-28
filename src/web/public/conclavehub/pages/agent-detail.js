/**
 * @fileoverview One agent: overview, activity, results and roles. Its other tabs have their own files (agent-*.js).
 */
import { html, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { ActionStatus, LoadStatus, PageHead, actionRequest, usePageAction } from '../page-controls.js';
import { uiConfirm } from '../modal.js';
import { BASE, link, navigate } from '../router.js';
import { agentAvatar } from '../avatar.js';
import { RoleOptions, useRoles } from '../wizard/team-options.js';
import { Pager, SettingList, SettingRow, SettingSection, Sheet, State } from '../settings-ui.js';
import { AgentMcpAccess } from './agent-mcp-access.js';
import { AgentEngine } from './agent-engine.js';
import { AgentAppearance, AgentPersonality } from './agent-profile.js';
import { Tabs, ago, enc, useApi, useQueryTab } from './shared.js';
import { AgentMemory } from './agent-memory.js';
import { SkillList } from './skills.js';

const AGENT_TABS = ['Overview', 'Personality', 'Memory', 'Skills', 'Activity'];

const compactNumber = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

function RenameAgentForm({ a, onSaved }) {
  const [name, setName] = useState(a.name || '');
  const action = usePageAction();
  const save = (e) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    action.run('Saving…', async () => {
      await actionRequest(
        `api/agents/${enc(a.id)}`,
        { method: 'PATCH', body: { name: trimmed } },
        'Could not rename agent.'
      );
      await onSaved();
      return 'Agent renamed.';
    });
  };
  return html`<form class="stack" onSubmit=${save}>
    <div class="field">
      <label for="ag-rename-input">Agent name</label>
      <input
        id="ag-rename-input"
        type="text"
        maxlength="60"
        required
        value=${name}
        onInput=${(e) => setName(e.currentTarget.value)}
      />
    </div>
    <${ActionStatus} action=${action} />
    <div class="pg-actions">
      <button type="submit" class="btn primary" disabled=${!!action.busy || !name.trim()}>
        ${action.busy || 'Save name'}
      </button>
    </div>
  </form>`;
}

/** Four numbers, then one row per thing that can be changed. */
function AgentOverview({ a, onSaved, onAppearanceSaved, onDeleted, sheet, setSheet }) {
  const cat = useRoles();
  const role = cat.roles.find((r) => r.id === a.roleId);
  const delAction = usePageAction();
  const close = () => setSheet('');
  const remove = async () => {
    const ok = await uiConfirm(`Delete ${a.name}? This cannot be undone.`, {
      title: `Delete ${a.name}?`,
      tone: 'danger',
      confirmText: 'Delete agent',
    });
    if (!ok) return;
    void delAction.run('Deleting…', async () => {
      await actionRequest(`api/agents/${enc(a.id)}`, { method: 'DELETE' }, 'Could not delete agent.');
      onDeleted?.();
      navigate('/agents');
    });
  };
  return html`<${AgentNumbers} a=${a} />
    <${SettingSection} title=${`Set up ${a.name}`}>
      <${SettingList}>
        <${SettingRow} title="Name" text=${a.name}>
          <button type="button" class="btn small" aria-label="Rename agent" onClick=${() => setSheet('rename')}>
            Rename
          </button>
        <//>
        <${SettingRow}
          media=${html`<img class="av" src=${agentAvatar(a)} alt="" width="44" height="44" />`}
          title="Avatar"
          text="The face in chat, and the room in a Live Room."
        >
          <button type="button" class="btn small" aria-label="Change avatar" onClick=${() => setSheet('avatar')}>
            Change
          </button>
        <//>
        <${SettingRow} title="Role" text=${role?.does ?? a.role ?? 'No role yet.'}>
          <button type="button" class="btn small" aria-label="Change role" onClick=${() => setSheet('role')}>
            Change
          </button>
        <//>
        <${AgentMcpAccess} agent=${a} onSaved=${onSaved} />
      <//>
    <//>
    <${AgentEngine} a=${a} onSaved=${onSaved} />
    <${SettingSection} title="Danger zone" text="Removing an agent deletes its profile from this server.">
      <${SettingList}>
        <${SettingRow} title=${`Delete ${a.name}`} text="This cannot be undone.">
          <button type="button" class="btn small danger" disabled=${!!delAction.busy} onClick=${remove}>
            ${delAction.busy || 'Delete agent'}
          </button>
        <//>
      <//>
      <${ActionStatus} action=${delAction} />
    <//>
    <details class="st-more">
      <summary>Technical details</summary>
      <dl class="facts">
        <dt>ID</dt>
        <dd><code>${a.id}</code></dd>
        <dt>Computer</dt>
        <dd>${!a.host || a.host === 'local' ? 'This computer' : a.host}</dd>
        <dt>Tier</dt>
        <dd>${a.tier || '—'}</dd>
      </dl>
    </details>
    ${sheet === 'rename' &&
    html`<${Sheet} title="Rename agent" onClose=${close}>
      <${RenameAgentForm}
        a=${a}
        onSaved=${async () => {
          await onAppearanceSaved();
          close();
        }}
      />
    <//>`}
    ${sheet === 'avatar' &&
    html`<${Sheet} wide title=${`${a.name}'s avatar`} onClose=${close}>
      <div class="stack">
        <${AgentAppearance}
          a=${a}
          onSaved=${async () => {
            await onAppearanceSaved();
            close();
          }}
        />
      </div>
    <//>`}
    ${sheet === 'role' &&
    html`<${Sheet} title=${`${a.name}'s role`} onClose=${close}
      ><${RolePack} a=${a} cat=${cat} onSaved=${onSaved}
    /><//>`}`;
}

/** The short version of what an agent did; the Activity tab has the rest. */
function AgentNumbers({ a }) {
  const [v] = useApi(`api/agents/${enc(a.id)}/insights`, [a.id]);
  if (!v || v.error) return html`<${LoadStatus} value=${v} />`;
  const uses = [...(v.skills?.uses ?? [])].sort((x, y) => y.count - x.count).slice(0, 5);
  const tiles = [
    ['Sessions', v.sessions.total, v.sessions.live ? `${v.sessions.live} running now` : 'None running now'],
    ['Tokens', compactNumber.format(v.inputTokens + v.outputTokens), 'Text read and written'],
    ['Cost', `$${(v.totalCost ?? 0).toFixed(2)}`, 'As reported by its models'],
  ];
  return html`<div class="agent-stats">
    <div class="pg-grid-2">
      <${TaskResults} tasks=${v.tasks} />
      <section class="pg-box stack" aria-labelledby="ag-uses">
        <h2 id="ag-uses">Most used skills</h2>
        ${uses.length
          ? html`<ul class="agent-uses">
              ${uses.map(
                (u) =>
                  html`<li key=${u.name}>
                    <span class="ellipsis">${u.name}</span>
                    <span class="agent-use-bar" aria-hidden="true"
                      ><span style=${{ width: `${(u.count / uses[0].count) * 100}%` }}></span
                    ></span>
                    <span class="agent-use-n">${u.count}×</span>
                  </li>`
              )}
            </ul>`
          : html`<p class="hint">${a.name} has not used a skill yet.</p>`}
      </section>
    </div>
    <div class="home-stats">
      ${tiles.map(
        ([label, value, meta]) =>
          html`<div key=${label} class="stat-card">
            <span class="stat-label">${label}</span>
            <span class="stat-value">${value}</span>
            <span class="muted-small">${meta}</span>
          </div>`
      )}
    </div>
  </div>`;
}

const SESSIONS_SHOWN = 8;

/** How its tasks ended, the skills it leans on, and its sessions. */
function AgentActivityTab({ a }) {
  const [clis] = useApi('api/clis');
  const [page, setPage] = useState(0);
  const list = a.sessions ?? [];
  const label = (mode) => (Array.isArray(clis) && clis.find((c) => c.id === mode)?.label) || mode;
  return html`<${SettingSection} title="Sessions" text="Each time it was started to work.">
    ${list.length
      ? html`<${SettingList}>
          ${list
            .slice(page * SESSIONS_SHOWN, (page + 1) * SESSIONS_SHOWN)
            .map(
              (s) =>
                html`<${SettingRow}
                  key=${s.sessionId}
                  title=${(s.caseName || 'No workspace').replace(/-/g, ' ')}
                  text=${[s.goal, s.mode && `with ${label(s.mode)}`].filter(Boolean).join(' · ')}
                  state=${s.live && html`<${State} tone="good">Running now<//>`}
                >
                  ${s.live
                    ? html`<a
                        class="btn small"
                        href=${BASE + 'session/' + enc(s.sessionId)}
                        target="_blank"
                        rel="noopener"
                        >Watch</a
                      >`
                    : html`<span class="meta">${s.startedAt ? ago(s.startedAt) : ''}</span>`}
                <//>`
            )}
        <//>`
      : html`<p class="pg-none">No sessions yet. Press Start session to begin one.</p>`}
    <${Pager} page=${page} pages=${Math.ceil(list.length / SESSIONS_SHOWN)} onPage=${setPage} />
  <//>`;
}

function TaskResults({ tasks }) {
  const { done, failed, cancelled = 0, open = 0 } = tasks;
  const ended = done + failed;
  return html`<section class="pg-box stack" aria-labelledby="ag-res">
    <h2 id="ag-res">Task results</h2>
    <p class="agent-rate">
      <strong>${ended ? `${Math.round((done / ended) * 100)}%` : '–'}</strong>
      <span class="meta">${ended ? `of ${ended} ended tasks were completed` : 'No task has ended yet'}</span>
    </p>
    <div class="agent-split" aria-hidden="true">
      ${done > 0 && html`<span class="is-done" style=${{ flexGrow: done }}></span>`}
      ${failed > 0 && html`<span class="is-failed" style=${{ flexGrow: failed }}></span>`}
    </div>
    <ul class="agent-legend">
      <li><i class="is-done"></i>Completed <strong>${done}</strong></li>
      <li><i class="is-failed"></i>Failed <strong>${failed}</strong></li>
      ${open > 0 && html`<li><i></i>Open <strong>${open}</strong></li>`}
      ${cancelled > 0 && html`<li><i></i>Cancelled <strong>${cancelled}</strong></li>`}
    </ul>
  </section>`;
}

/** The role pack of an agent: which one, what it covers, and giving it another. Only ever adds. */
function RolePack({ a, cat, onSaved }) {
  const [pick, setPick] = useState(null);
  const action = usePageAction();
  const cur = pick ?? a.roleId ?? '';
  const role = cat.roles.find((r) => r.id === cur);
  const apply = () =>
    action.run('Saving…', async () => {
      const r = await actionRequest(
        `api/agents/${enc(a.id)}/role`,
        { method: 'POST', body: { roleId: cur } },
        'Choose a role and try again.'
      );
      const { skills, soul, kept } = r.json.data;
      setPick(null);
      await onSaved();
      return (
        `Added ${skills.length} skills${soul ? ' and a personality' : ''}.` +
        (kept.length ? ` Kept ${kept.length} skills already here.` : '') +
        (soul ? '' : ' Kept the personality.') +
        ' New sessions use it.'
      );
    });
  return html`<div class="stack">
    <p class="meta">A role brings skills and a personality. It adds what is missing and replaces nothing.</p>
    <div class="field">
      <label for="ag-role">Role</label>
      <select id="ag-role" value=${cur} onChange=${(e) => setPick(e.target.value)}>
        <option value="">None</option>
        <${RoleOptions} cat=${cat} />
      </select>
    </div>
    ${role &&
    html`<dl class="st-facts">
        ${[
          ['Does', role.does],
          ['Needs', role.needs],
          ['Gives back', role.produces],
          ['Done when', role.done],
        ].map(
          ([k, v]) =>
            html`<dt>${k}</dt>
              <dd>${v}</dd>`
        )}
      </dl>
      ${role.skills?.length > 0 &&
      html`<details class="st-more">
        <summary>${role.skills.length} skills come with it</summary>
        <div class="wrap-row">${role.skills.map((sk) => html`<span key=${sk} class="badge">${sk}</span>`)}</div>
      </details>`}`}
    <${ActionStatus} action=${action} />
    <div class="pg-actions">
      <button type="button" class="btn primary" disabled=${!cur || !!action.busy} onClick=${apply}>
        ${action.busy || 'Use this role'}
      </button>
    </div>
  </div>`;
}

/** Where this agent works: "Lead of Shop · Member of Docs". */
function AgentRoles({ a }) {
  const [wss] = useApi('api/workspaces');
  if (!wss) return null;
  const mine = (Array.isArray(wss) ? wss : []).filter((w) => w.agents.includes(a.id));
  if (!mine.length) return html`<p class="meta">In no workspace yet.</p>`;
  return html`<p class="pg-roles">
    ${mine.map(
      (w) =>
        html`<a key=${w.id} class="pg-role" href=${`${BASE}w/${enc(w.id)}`} onClick=${link(`/w/${enc(w.id)}`)}
          >${w.lead === a.id ? 'Lead of ' : 'In '}<strong>${w.name}</strong></a
        >`
    )}
  </p>`;
}

/** One agent: header (face, name, role, where it works, Start session), tabs, and a side column. */
export function AgentDetail({ id, initialTab, onChanged }) {
  const [a, reload] = useApi(`api/agents/${enc(id)}`, [id]);
  const mappedInit = initialTab === 'Appearance' || initialTab === 'Profile' ? 'Overview' : initialTab;
  const [tab, setTab] = useQueryTab('tab', mappedInit ?? 'Overview', AGENT_TABS);
  const [sheet, setSheet] = useState(initialTab === 'Appearance' ? 'avatar' : '');
  const action = usePageAction();
  if (!a || a.error) return html`<${LoadStatus} value=${a} />`;
  const Body =
    {
      Overview: AgentOverview,
      Personality: AgentPersonality,
      Memory: AgentMemory,
      Skills: SkillList,
      Activity: AgentActivityTab,
    }[tab] || AgentOverview;
  const start = () =>
    action.run('Starting…', async () => {
      await actionRequest(
        `api/agents/${enc(a.id)}/sessions`,
        { method: 'POST', body: {} },
        'Check the coding agent and try again.'
      );
      navigate('/sessions');
    });
  return html`<div class="pg-agent-head">
      <button
        class="pg-av-edit"
        onClick=${() => {
          setTab('Overview');
          setSheet('avatar');
        }}
        aria-label=${`Change ${a.name}'s avatar and background`}
      >
        <img class="av" src=${agentAvatar(a)} alt="" width="64" height="64" /><span aria-hidden="true">✎</span>
      </button>
      <div class="grow">
        <${PageHead} title=${a.name} lead=${a.role} />
        <${AgentRoles} a=${a} />
      </div>
      <div class="pg-actions pg-agent-actions" role="group" aria-label="Agent actions">
        <button
          class="btn primary"
          title="Open a live interactive chat and terminal with this agent"
          disabled=${!!action.busy}
          onClick=${start}
        >
          ${action.busy || 'Start session'}
        </button>
      </div>
    </div>
    <${ActionStatus} action=${action} />
    <${Tabs} tabs=${AGENT_TABS} tab=${tab} setTab=${setTab} label=${a.name} />
    <div class="pg-tab-body">
      <${Body}
        key=${tab}
        a=${a}
        sheet=${sheet}
        setSheet=${setSheet}
        onSaved=${reload}
        onDeleted=${onChanged}
        onAppearanceSaved=${async () => {
          await reload();
          onChanged();
        }}
      />
    </div>`;
}
