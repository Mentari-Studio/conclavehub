/**
 * @fileoverview Choosing, adding and removing the agents of a workspace, and its lead.
 */
import { html, useEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { uiConfirm } from '../modal.js';
import { BASE, link } from '../router.js';
import { agentAvatar } from '../avatar.js';
import { isFreeTierAgent } from '../wizard/team-options.js';

export function AgentPicker({ agents, picked, lead, onChange, idPrefix }) {
  if (agents.length === 0) return html`<p class="hint">No agents yet. Create them on the Agents page or in setup.</p>`;
  return html`<fieldset class="bare">
    <legend>Agents in this workspace</legend>
    <div class="agent-picks">
      ${agents.map(
        (a) =>
          html`<label class="check pick-agent" key=${a.id}>
            <input
              type="checkbox"
              id=${idPrefix + a.id}
              checked=${picked.includes(a.id)}
              disabled=${a.id === lead}
              onChange=${(e) =>
                onChange(e.currentTarget.checked ? [...picked, a.id] : picked.filter((x) => x !== a.id))}
            />
            <img class="av" src=${agentAvatar(a)} alt="" width="32" height="32" />
            <span class="name">${a.name}</span>
            <span class="meta">${a.role ? a.role.split(':')[0].trim() : 'Agent'}</span>
            ${a.id === lead && html`<span class="badge">Lead</span>`}
          </label>`
      )}
    </div>
  </fieldset>`;
}

/**
 * The org after the lead changes to `next` (or to nobody): the new lead reports to you, and whoever reported to
 * the old lead (the old lead too) reports to the new one, or to you when there is none.
 */
export function orgWithLead(ws, next) {
  const old = ws.lead;
  const boss = next || 'human';
  const nodes = Object.fromEntries(Object.entries(ws.org.nodes).map(([k, v]) => [k, { ...v }]));
  for (const [k, v] of Object.entries(nodes)) {
    if (k === next) continue;
    if (old ? v.reportsTo === old || k === old : v.reportsTo === 'human') v.reportsTo = boss;
  }
  if (next) nodes[next] = { ...nodes[next], reportsTo: 'human' };
  return { ...ws.org, nodes };
}

/** Asks before an agent leaves a workspace; true when the person said yes. */
export function confirmRemoveAgent(agentName, wsName) {
  return uiConfirm(
    `${agentName} stops getting work in ${wsName} and leaves its org chart (anyone reporting to ${agentName} moves to the lead). Past messages stay, and you can add ${agentName} back anytime.`,
    { title: `Remove ${agentName}?`, tone: 'danger', confirmText: 'Remove' }
  );
}

/** Picks agents not yet in the workspace; `onAdd(ids)` saves them. Shared by Workspace settings and the chat sidebar. */
export function AddAgentsDialog({ agents, ws, onAdd, onClose }) {
  const box = useRef(null);
  const [picked, setPicked] = useState([]);
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  useEffect(() => box.current?.showModal?.(), []);
  const outside = agents.filter((a) => !ws.agents.includes(a.id));
  const roleOf = (a) => (a.role ? a.role.split(':')[0].trim() : '');
  const needle = q.trim().toLowerCase();
  const shown = outside.filter((a) => [a.name, roleOf(a)].some((x) => x?.toLowerCase().includes(needle)));
  const toggle = (aid) => setPicked(picked.includes(aid) ? picked.filter((x) => x !== aid) : [...picked, aid]);
  return html`<dialog class="add-agents" ref=${box} onClose=${onClose} onCancel=${onClose} aria-labelledby="aa-title">
    <form
      onSubmit=${async (e) => {
        e.preventDefault();
        if (!picked.length) return;
        setBusy(true);
        setErr('');
        const problem = await onAdd(picked);
        setBusy(false);
        if (problem) setErr(problem);
        else onClose();
      }}
    >
      <header class="aa-head">
        <h2 id="aa-title">Add agents to ${ws.name}</h2>
        <p class="meta">Pick who joins. They report to the lead; change that later in the org chart.</p>
      </header>
      ${outside.length === 0
        ? html`<div class="aa-empty">
            <p>Every agent is already in this workspace.</p>
            <a class="btn" href=${BASE + 'agents'} onClick=${link('/agents')}>Create a new agent</a>
          </div>`
        : html`${outside.length > 6 &&
            html`<input
              class="aa-search"
              type="search"
              placeholder="Search by name, role or CLI"
              aria-label="Search agents"
              value=${q}
              onInput=${(e) => setQ(e.currentTarget.value)}
            />`}
            <ul class="aa-grid" role="list">
              ${shown.map((a) => {
                const on = picked.includes(a.id);
                return html`<li key=${a.id}>
                  <button type="button" class="aa-card" aria-pressed=${on} onClick=${() => toggle(a.id)}>
                    <img class="av" src=${agentAvatar(a)} alt="" width="40" height="40" />
                    <span class="aa-info">
                      <strong>${a.name}</strong>
                      <span class="meta">${roleOf(a) || 'Agent'}</span>
                    </span>
                    <span class="aa-tick" aria-hidden="true">${on ? '✓' : ''}</span>
                  </button>
                </li>`;
              })}
              ${shown.length === 0 && html`<li class="meta aa-none">No agent matches “${q}”.</li>`}
            </ul>`}
      ${err && html`<p class="error" role="alert">${err}</p>`}
      <footer class="aa-foot">
        <span class="meta grow">${picked.length ? `${picked.length} selected` : ''}</span>
        <button type="button" class="btn" onClick=${onClose}>Cancel</button>
        <button class="btn primary" disabled=${!picked.length || busy}>
          ${picked.length > 1 ? `Add ${picked.length} agents` : 'Add agent'}
        </button>
      </footer>
    </form>
  </dialog>`;
}

/** Suggested lead: whoever leads in the company org (under the human, with people under them). */
export function suggestLead(agents, org, endpoints = []) {
  const eligible = agents.filter((a) => !isFreeTierAgent(a, endpoints));
  const n = org?.nodes || {};
  return (
    (eligible.find((a) => n[a.id]?.reportsTo === 'human' && n[a.id]?.canDelegateTo?.length) ?? eligible[0])?.id ?? ''
  );
}
