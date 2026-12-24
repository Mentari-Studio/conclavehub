/**
 * @fileoverview The team of a workspace as a chart: who leads whom.
 */
import { html } from '../vendor/htm-preact-standalone-3.1.1.js';
import { agentAvatar } from '../avatar.js';
import { useRoles } from '../wizard/team-options.js';
import { CardMenu } from '../pages/home.js';

function OrgCard({ name, role, avatar, lead, menu }) {
  return html`<span class="org-card">
    <span class="org-card-avatar">
      ${avatar
        ? html`<img src=${avatar} alt="" width="40" height="40" />`
        : html`<svg
            viewBox="0 0 24 24"
            width="22"
            height="22"
            fill="none"
            stroke="currentColor"
            stroke-width="1.75"
            stroke-linecap="round"
            aria-hidden="true"
          >
            <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
            <circle cx="12" cy="7" r="4" />
          </svg>`}
    </span>
    <span class="org-card-info">
      <span class="org-card-name">
        <strong>${name}</strong>${lead && html`<span class="badge org-card-lead">Lead</span>`}
      </span>
      <span class="meta">${role}</span>
    </span>
    ${menu?.length > 0 && html`<${CardMenu} name=${name} items=${menu} />`}
  </span>`;
}

/**
 * The workspace's org chart as groups, one per manager: who reports to you, then who reports to each agent.
 * Cards wrap in a grid, so a wide team never scrolls sideways. An agent whose manager is not here sits under you.
 */
export function OrgChart({ ws, byId, menuFor, onAdd }) {
  const { roles } = useRoles();
  const roleLabels = new Map(roles.map(({ id, label }) => [id, label]));
  const boss = (aid) => {
    const to = ws.org.nodes[aid]?.reportsTo;
    return !to || to === 'human' || !ws.agents.includes(to) ? 'human' : to;
  };
  const nameOf = (aid) => byId.get(aid)?.name ?? aid;
  // New agents report to the lead, so the add card sits among the lead's reports (under you when there is no lead).
  const addHere = ws.lead && ws.agents.includes(ws.lead) ? ws.lead : 'human';
  const groups = [];
  const seen = new Set();
  const queue = ['human'];
  while (queue.length) {
    const m = queue.shift();
    const kids = ws.agents.filter((x) => x !== m && !seen.has(x) && boss(x) === m);
    kids.forEach((k) => seen.add(k));
    if (kids.length || (m === addHere && onAdd)) groups.push({ m, kids });
    queue.push(...kids);
  }
  const card = (aid) => {
    const a = byId.get(aid);
    // A free-text role may carry a description after a colon; the card shows the title only.
    const role =
      roleLabels.get(a?.roleId) || a?.role?.split(':')[0].trim() || a?.roleId?.replaceAll('-', ' ') || 'Agent';
    return html`<li key=${aid}>
      <${OrgCard}
        name=${nameOf(aid)}
        role=${role}
        avatar=${a && agentAvatar(a)}
        lead=${ws.lead === aid}
        menu=${menuFor?.(aid, nameOf(aid))}
      />
    </li>`;
  };
  const addCard =
    onAdd &&
    html`<li key="+add">
      <button type="button" class="org-card org-card-add" onClick=${onAdd}>
        <span class="org-card-avatar" aria-hidden="true">+</span>
        <span class="org-card-info"><strong>Add agents</strong><span class="meta">Join this team</span></span>
      </button>
    </li>`;
  return html`<div class="org-groups">
    ${groups.map(
      ({ m, kids }) =>
        html`<section
          class="org-group"
          key=${m}
          aria-label=${m === 'human' ? 'Reports to you' : `Reports to ${nameOf(m)}`}
        >
          <h3 class="org-group-title">${m === 'human' ? 'Reports to you' : `Reports to ${nameOf(m)}`}</h3>
          <ul class="org-grid">
            ${kids.map(card)} ${m === addHere && addCard}
          </ul>
        </section>`
    )}
  </div>`;
}
