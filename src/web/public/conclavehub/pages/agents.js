/**
 * @fileoverview Agents page: the list, a new agent, and the backup of all agents.
 */
import { html, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { ActionStatus, LoadStatus, PageHead, actionRequest, usePageAction } from '../page-controls.js';
import { BASE, link, navigate } from '../router.js';
import { agentAvatar } from '../avatar.js';
import { RoleOptions, TIERS, tierOptions, useRoles } from '../wizard/team-options.js';
import { SideNav, enc, useAgents, useApi } from './shared.js';
import { appearance } from '../appearance.js';
import { AgentDetail } from './agent-detail.js';

function Backup({ reload }) {
  const action = usePageAction();
  const download = () =>
    action.run('Backing up…', async () => {
      const r = await actionRequest('api/agents/backup', undefined, 'Try backing up again.');
      const url = URL.createObjectURL(new Blob([JSON.stringify(r.json.data)], { type: 'application/json' }));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'conclavehub-agents.json';
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      return 'Backup ready. Find conclavehub-agents.json in your downloads.';
    });
  const restore = (e) => {
    const f = e.currentTarget.files?.[0];
    if (!f) return;
    e.currentTarget.value = '';
    action.run('Importing…', async () => {
      let body;
      try {
        const parsed = JSON.parse(await f.text());
        body = parsed?.data ?? parsed;
      } catch {
        throw new Error('That file is not an agents backup. Choose a ConclaveHub agents backup JSON file.');
      }
      await actionRequest(
        'api/agents/backup',
        { method: 'POST', body },
        'Choose a ConclaveHub agents backup JSON file and try again.'
      );
      await reload();
      return 'Imported. Existing files were kept.';
    });
  };
  return html`<hr class="pg-nav-hr" />
    <div class="pg-nav-utils" role="group" aria-label="Agent backup and import">
      <button
        type="button"
        class="pg-util-btn"
        disabled=${!!action.busy}
        title="Download all agents as JSON backup"
        onClick=${download}
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <polyline points="7 10 12 15 17 10" />
          <line x1="12" y1="15" x2="12" y2="3" />
        </svg>
        <span>Backup</span>
      </button>
      <label class="pg-util-btn" title="Import agents from JSON backup">
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <polyline points="17 8 12 3 7 8" />
          <line x1="12" y1="3" x2="12" y2="15" />
        </svg>
        <span>Import</span>
        <input type="file" accept=".json,application/json" hidden disabled=${!!action.busy} onChange=${restore} />
      </label>
    </div>
    <${ActionStatus} action=${action} />`;
}

/** A new agent: name, role, coding agent. The rest (memory, skills, look) is set on its own page. */
function NewAgent({ onDone, canCancel = true }) {
  const [clis] = useApi('api/clis');
  const cat = useRoles();
  const [f, setF] = useState({ name: '', role: '', roleId: '', preferredCli: 'claude' });
  const [endpoints] = useApi('api/model-endpoints');
  const [zen] = useApi('api/model-endpoints/opencode-zen/models');
  const [tier, setTier] = useState('subscription');
  const action = usePageAction();
  const list = (Array.isArray(clis) ? clis : []).filter(
    (c) => c.kind === 'agent' && c.installed && c.enabled !== false
  );
  const tiers = tierOptions(list, Array.isArray(endpoints) ? endpoints : [], zen?.models);
  const preferred = list.find((c) => c.id === f.preferredCli)?.id ?? list[0]?.id ?? f.preferredCli;
  const chain = tier === 'subscription' ? [] : tiers[tier].map((item) => item.choice);
  const create = (e) => {
    e.preventDefault();
    const name = f.name.trim();
    if (!name || (tier !== 'subscription' && !chain.length)) return;
    action.run('Creating…', async () => {
      const body = {
        name,
        role: f.role.trim(),
        ...(f.roleId && { roleId: f.roleId }),
        preferredCli: chain[0]?.cli ?? preferred,
        ...(chain.length && {
          preferredModel: chain[0].model,
          cliChain: chain,
          tier: tier === 'local' ? 'local' : 'premium',
        }),
        avatar: `${appearance().avatarStyle}:${name}`,
      };
      const r = await actionRequest(
        'api/agents',
        { method: 'POST', body },
        'Check the name and coding agent, then try again.'
      );
      onDone();
      navigate('/agents/' + enc(r.json.data.id));
    });
  };
  return html`<form class="pg-box stack" onSubmit=${create}>
    <div class="pg-form-grid">
      <div class="field">
        <label for="na-n">Name</label
        ><input
          id="na-n"
          required
          maxlength="40"
          value=${f.name}
          onInput=${(e) => setF({ ...f, name: e.target.value })}
        />
      </div>
      <div class="field">
        <label for="na-p">Role</label>
        <select id="na-p" value=${f.roleId} onChange=${(e) => setF({ ...f, roleId: e.target.value })}>
          <option value="">My own (no starter skills)</option>
          <${RoleOptions} cat=${cat} />
        </select>
        ${f.roleId && html`<p class="hint">${cat.roles.find((r) => r.id === f.roleId)?.does}</p>`}
      </div>
      <div class="field pg-col-full">
        <label for="na-r">${f.roleId ? 'Role text (optional)' : 'Role text'}</label
        ><input
          id="na-r"
          maxlength="200"
          placeholder=${f.roleId ? 'Empty: the text of the role above' : 'Developer: writes and tests code'}
          value=${f.role}
          onInput=${(e) => setF({ ...f, role: e.target.value })}
        />
      </div>
      ${(tiers.free.length > 0 || tiers.local.length > 0) &&
      html`<div class="field">
        <label for="na-tier">Tier</label>
        <select id="na-tier" value=${tier} disabled=${!!action.busy} onChange=${(e) => setTier(e.currentTarget.value)}>
          ${TIERS.filter(([id]) => id === 'subscription' || tiers[id].length).map(
            ([id, label]) => html`<option key=${id} value=${id}>${label}</option>`
          )}
        </select>
        ${tier === 'free' &&
        html`<p class="hint">Free-tier agents are workers only and never run in sensitive workspaces.</p>`}
      </div>`}
      ${tier === 'subscription' &&
      html`<div class="field">
        <label for="na-c">AI Engine</label>
        <select
          id="na-c"
          disabled=${tier !== 'subscription' || !!action.busy}
          value=${preferred}
          onChange=${(e) => setF({ ...f, preferredCli: e.target.value })}
        >
          ${(list.length ? list : [{ id: 'claude', name: 'Claude Code' }]).map(
            (c) => html`<option key=${c.id} value=${c.id}>${c.name ?? c.label ?? c.id}</option>`
          )}
        </select>
      </div>`}
    </div>
    <div class="pg-actions">
      <button class="btn primary small" disabled=${!!action.busy}>${action.busy || 'Create'}</button>
      ${canCancel && html`<button type="button" class="btn small" onClick=${onDone}>Cancel</button>`}
    </div>
    <${ActionStatus} action=${action} />
  </form>`;
}

/** Agents: the list in its own column (search, new agent, backup), one agent's page beside it. */
/** "Lead: Turns the user's request into tasks…" → "Lead", for lists and pickers. */
export const roleTitle = (role) => role.split(':')[0].trim();

export function AgentsPage({ id, tab }) {
  const [list, , reload, raw] = useAgents();
  const [q, setQ] = useState('');
  const [adding, setAdding] = useState(false);
  const shown = list.filter((a) => `${a.name} ${a.role ?? ''}`.toLowerCase().includes(q.toLowerCase()));
  const cur = id ?? list[0]?.id;
  const missing = id && Array.isArray(raw) && !list.some((a) => a.id === id);
  return html`<div class="pg-two pg-agents">
    <${SideNav}
      label="Agents"
      title="Agents"
      action=${html`<button class="btn small primary" onClick=${() => setAdding(true)}>New agent</button>`}
    >
      ${(raw === null || list.length > 0) &&
      html`<div class="field pg-section-picker">
        <label for="agent-picker">Agent</label>
        <select
          id="agent-picker"
          disabled=${raw === null}
          value=${adding ? '' : (cur ?? '')}
          onChange=${(e) => {
            setAdding(false);
            navigate('/agents/' + enc(e.currentTarget.value));
          }}
        >
          <option value="" disabled>Select an agent</option>
          ${list.map(
            (a) => html`<option key=${a.id} value=${a.id}>${a.name}${a.role ? ' · ' + roleTitle(a.role) : ''}</option>`
          )}
        </select>
      </div>`}
      <input
        class="pg-nav-search"
        type="search"
        placeholder="Name or role"
        aria-label="Find an agent"
        value=${q}
        onInput=${(e) => setQ(e.target.value)}
      />
      <ul class="pg-nav-list plain-list">
        ${shown.length === 0 && list.length > 0 && html`<li class="pg-none">No matching agents.</li>`}
        ${shown.map(
          (a) =>
            html`<li key=${a.id}>
              <a
                class=${!adding && a.id === cur ? 'on' : ''}
                aria-current=${!adding && a.id === cur ? 'page' : undefined}
                href=${`${BASE}agents/${enc(a.id)}`}
                onClick=${(e) => {
                  setAdding(false);
                  link(`/agents/${enc(a.id)}`)(e);
                }}
              >
                <img class="av" src=${agentAvatar(a)} alt="" width="32" height="32" />
                <span class="grow"
                  ><span class="name">${a.name}</span><span class="sub">${a.role ? roleTitle(a.role) : ''}</span></span
                >
              </a>
            </li>`
        )}
      </ul>
      <span class="pg-nav-fill"></span>
      <${Backup} reload=${reload} />
    <//>
    <main class="pg-main">
      ${raw === null || raw.error
        ? html`<${LoadStatus} value=${raw} />`
        : adding || !list.length
          ? html`<${PageHead} title="New agent" />
              <${NewAgent}
                canCancel=${list.length > 0}
                onDone=${() => {
                  setAdding(false);
                  reload();
                }}
              />`
          : missing
            ? html`<${PageHead}
                  title="Agent not found"
                  lead="It may have been renamed or removed. Pick one from the list, or make a new agent."
                />
                <div class="pg-actions">
                  <a class="btn primary" href=${BASE + 'agents'} onClick=${link('/agents')}>Back to Agents</a>
                </div>`
            : cur && html`<${AgentDetail} key=${cur} id=${cur} initialTab=${tab} onChanged=${reload} />`}
    </main>
  </div>`;
}
