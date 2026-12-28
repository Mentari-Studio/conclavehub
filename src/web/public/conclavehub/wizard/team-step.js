/**
 * @fileoverview Setup step: the first team of agents.
 */
import { html, useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api, errorText } from '../api.js';
import { agentAvatar, avatarUrl } from '../avatar.js';
import { ActionStatus, actionRequest, usePageAction } from '../page-controls.js';
import { SettingList, SettingRow } from '../settings-ui.js';
import { RoleOptions, TEAM_PRESETS, TIERS, presetRows, teamOrg, tierOptions, useRoles } from './team-options.js';
import { Msg } from './role-step.js';

const TIER_HINT = {
  subscription: 'Your paid plans. ConclaveHub moves to the next one as quota runs out.',
  free: 'Free cloud models (OpenRouter, Groq, Gemini, NVIDIA, OpenCode Zen). Rate-limited; ConclaveHub rotates them. Workers only.',
  local: 'Models on this computer or your network. No quota, only speed.',
};

const MAX_AGENTS = 8;

let rowSeq = 0;

const newRow = (t) => ({ ...t, key: t.key ?? `r${++rowSeq}` });

/**
 * Team step. The wizard's Next creates the team (`onNext`), so there is one way forward; Skip moves on
 * without agents. Exactly one agent is the lead. A tier becomes the agent's whole chain of that tier;
 * the auto-router picks inside it by quota left.
 */
export function TeamStep({ onNext }) {
  const [clis, setClis] = useState(null);
  const [endpoints, setEndpoints] = useState([]);
  const [zenModels, setZenModels] = useState([]);
  const [existing, setExisting] = useState(null);
  const [rows, setRows] = useState(() => presetRows('software').map(newRow));
  const [preset, setPreset] = useState('software');
  const cat = useRoles();
  const roleOf = (id) => cat.roles.find((x) => x.id === id);
  const [naming, setNaming] = useState('');
  const [err, setErr] = useState('');
  const openCodeAction = usePageAction();

  const reloadInputs = () => {
    api('api/clis?readiness=1').then((r) =>
      setClis(r.ok ? r.json.data.filter((c) => c.kind === 'agent' && c.installed && c.enabled) : [])
    );
    api('api/model-endpoints').then((r) => r.ok && setEndpoints(r.json.data));
    api('api/model-endpoints/opencode-zen/models').then((r) => r.ok && setZenModels(r.json?.data?.models ?? []));
  };

  useEffect(() => {
    reloadInputs();
    api('api/agents').then((r) => setExisting(r.ok ? r.json.data : []));
  }, []);

  const options = tierOptions(clis ?? [], endpoints, zenModels, { verifiedSubscriptions: true });
  const allowFreeLead = options.subscription.length === 0 && options.local.length === 0;
  const openCodeInstalled = Boolean(clis?.some((c) => c.id === 'opencode'));

  useEffect(() => {
    if (clis === null) return;
    const bestFor = (position) => {
      if (options.subscription.length) return 'subscription';
      if (options.local.length) return 'local';
      if (options.free.length && (position !== 'lead' || allowFreeLead)) return 'free';
      return null;
    };
    setRows((rs) => {
      let changed = false;
      const next = rs.map((r) => {
        if (options[r.tier].length > 0 && !(r.position === 'lead' && r.tier === 'free' && !allowFreeLead)) return r;
        const pick = bestFor(r.position);
        if (!pick || pick === r.tier) return r;
        changed = true;
        return { ...r, tier: pick };
      });
      return changed ? next : rs;
    });
  }, [clis, endpoints, zenModels]);

  const installOpenCode = () =>
    openCodeAction.run('Installing OpenCode CLI…', async () => {
      const r = await api('api/clis/opencode/install', { method: 'POST', body: {} });
      if (!r.ok && r.status === 403) {
        await actionRequest('api/settings', { method: 'PUT', body: { cliManagementEnabled: true } });
        await actionRequest('api/clis/opencode/install', { method: 'POST', body: {} });
      } else if (!r.ok) {
        throw new Error(errorText(r, 'Could not install OpenCode CLI.'));
      }
      reloadInputs();
      return 'OpenCode CLI installed. Free and local models are now ready.';
    });

  const set = (key, patch) =>
    setRows((rs) =>
      rs.map((r) => {
        if (r.key === key) {
          const next = { ...r, ...patch };
          if (next.position === 'lead' && next.tier === 'free' && !allowFreeLead) {
            next.tier = options.subscription.length ? 'subscription' : 'local';
          }
          return next;
        }
        // One lead: picking Lead for a row makes the old lead a reviewer.
        return patch.position === 'lead' && r.position === 'lead' ? { ...r, position: 'reviewer' } : r;
      })
    );

  async function newName(key) {
    setNaming(key);
    const r = await api('api/conclavehub/random-name');
    setNaming('');
    if (r.ok) set(key, { name: r.json.data.name });
  }

  async function create() {
    setErr('');
    if (!rows.length) return true;
    const badLead = rows.find((r) => r.position === 'lead' && r.tier === 'free');
    if (badLead && !allowFreeLead)
      return (setErr(`${badLead.name || 'Lead'}: free-tier agents are workers only and cannot be the lead.`), false);
    const missing = rows.find((r) => !r.name.trim() || !options[r.tier].length);
    if (missing)
      return (
        setErr(
          !missing.name.trim()
            ? 'Every agent needs a name.'
            : `${missing.name}: nothing is set up for the ${missing.tier} tier. Pick another tier.`
        ),
        false
      );
    // The lead goes first: teamOrg makes the first id the one the others report to.
    const ordered = [...rows].sort((a, b) => (b.position === 'lead') - (a.position === 'lead'));
    const existingByName = new Map((existing || []).map((a) => [a.name.trim().toLowerCase(), a.id]));
    const ids = [];
    for (const row of ordered) {
      const existingId = existingByName.get(row.name.trim().toLowerCase());
      if (existingId) {
        ids.push(existingId);
        continue;
      }
      const chain = options[row.tier].map((o) => o.choice);
      const r = await api('api/agents', {
        method: 'POST',
        body: {
          name: row.name.trim(),
          ...(roleOf(row.position) ? { roleId: row.position } : { role: row.position }),
          preferredCli: chain[0].cli,
          preferredModel: chain[0].model,
          cliChain: chain,
          tier: row.tier === 'local' ? 'local' : 'premium',
          avatar: `notionists:${row.name.trim()}`,
        },
      });
      if (!r.ok) return (setErr(`${row.name}: ${errorText(r, 'could not be created.')}`), false);
      ids.push(r.json.data.id);
    }
    const org = await api('api/org');
    const put = await api('api/org', { method: 'PUT', body: teamOrg(org.ok ? org.json.data : {}, ids) });
    if (!put.ok) return (setErr(errorText(put, 'Agents created, but the org chart was not saved.')), false);
    return true;
  }

  const hasAgents = existing && existing.length > 0;
  // Every render: `create` closes over the current rows. The wizard keeps the function in a ref.
  useEffect(() => {
    onNext?.(hasAgents || existing === null ? null : { label: rows.length ? 'Create team' : 'Next', run: create });
  });
  useEffect(() => () => onNext?.(null), []);

  if (hasAgents) {
    return html`<p class="lead">You already have a team. Change it later on the Agents page.</p>
      <${SettingList}>
        ${existing.map(
          (a) =>
            html`<${SettingRow}
              key=${a.id}
              media=${html`<img class="av" src=${agentAvatar(a)} alt="" width="36" height="36" />`}
              title=${a.name}
              text=${a.role}
            />`
        )}
      <//>`;
  }
  return html`<div class="stack">
    <p class="lead">
      Start with a small team. The lead plans and hands work to the others. You can change all of it later.
    </p>
    ${clis &&
    !openCodeInstalled &&
    endpoints.length > 0 &&
    html`<div class="pg-box stack" role="status">
      <p class="hint flush">Free cloud and local models run through OpenCode CLI, which is not installed yet.</p>
      <div class="pg-actions">
        <button type="button" class="btn small primary" disabled=${!!openCodeAction.busy} onClick=${installOpenCode}>
          ${openCodeAction.busy || 'Install OpenCode'}
        </button>
      </div>
      <${ActionStatus} action=${openCodeAction} />
    </div>`}
    ${allowFreeLead &&
    options.free.length > 0 &&
    html`<p class="hint" role="status">
      Using free cloud models for your Lead agent (rate-limited). You can add a paid CLI or local model later in
      Settings.
    </p>`}
    ${clis &&
    options.subscription.length === 0 &&
    options.free.length === 0 &&
    options.local.length === 0 &&
    html`<p class="hint">Install and sign in to a coding CLI first, or connect a free/local model provider.</p>`}
    <div class="field">
      <label for="tm-preset">Kind of project</label>
      <select
        id="tm-preset"
        value=${preset}
        onChange=${(e) => {
          setPreset(e.currentTarget.value);
          setRows(presetRows(e.currentTarget.value).map(newRow));
        }}
      >
        ${TEAM_PRESETS.map(([v, label]) => html`<option key=${v} value=${v}>${label}</option>`)}
      </select>
      <p class="hint">Each role brings its own personality and skills.</p>
    </div>
    <ul class="team" aria-label="Agents">
      ${rows.map(
        (row) =>
          html`<li class="team-row" key=${row.key}>
            <img class="av" src=${avatarUrl('notionists', row.name || row.key)} alt="" width="44" height="44" />
            <div class="field">
              <label for=${'tm-n-' + row.key}>Name</label>
              <div class="name-row">
                <input
                  id=${'tm-n-' + row.key}
                  value=${row.name}
                  onInput=${(e) => set(row.key, { name: e.currentTarget.value })}
                  maxlength="60"
                  autocomplete="off"
                />
                <button
                  type="button"
                  class="icon-btn"
                  onClick=${() => newName(row.key)}
                  disabled=${naming === row.key}
                  aria-label=${'Suggest another name for ' + (row.name || 'this agent')}
                  title="Suggest a name"
                >
                  ${naming === row.key ? '…' : '↻'}
                </button>
              </div>
            </div>
            <div class="field">
              <label for=${'tm-p-' + row.key}>Role</label>
              <select
                id=${'tm-p-' + row.key}
                value=${row.position}
                onChange=${(e) => set(row.key, { position: e.currentTarget.value })}
              >
                ${!roleOf(row.position) && html`<option value=${row.position}>${row.position}</option>`}
                <${RoleOptions} cat=${cat} />
              </select>
            </div>
            <div class="field">
              <label for=${'tm-t-' + row.key}>Tier</label>
              <select
                id=${'tm-t-' + row.key}
                value=${row.tier}
                onChange=${(e) => set(row.key, { tier: e.currentTarget.value })}
              >
                ${TIERS.map(
                  ([v, label]) =>
                    html`<option
                      value=${v}
                      disabled=${options[v].length === 0 || (row.position === 'lead' && v === 'free' && !allowFreeLead)}
                    >
                      ${label}${row.position === 'lead' && v === 'free' && !allowFreeLead
                        ? ' (workers only)'
                        : options[v].length === 0
                          ? ' (not set up)'
                          : ''}
                    </option>`
                )}
              </select>
            </div>
            <button
              type="button"
              class="icon-btn remove"
              onClick=${() => setRows((rs) => rs.filter((r) => r.key !== row.key))}
              aria-label=${'Remove ' + (row.name || 'this agent')}
              title="Remove"
            >
              ×
            </button>
            <p class="team-note">${roleOf(row.position)?.does ?? ''} <span>${TIER_HINT[row.tier]}</span></p>
          </li>`
      )}
    </ul>
    ${rows.length < MAX_AGENTS &&
    html`<button
      type="button"
      class="add-row"
      onClick=${() =>
        setRows((rs) => [
          ...rs,
          newRow({
            name: '',
            position: rs.some((r) => r.position === 'lead') ? 'reviewer' : 'lead',
            tier: 'subscription',
          }),
        ])}
    >
      + Add agent
    </button>`}
    <${Msg} err=${err} />
  </div>`;
}
