/**
 * @fileoverview Home: all workspaces, and what needs you.
 */
import { reloadOn } from '../events.js';
import { html, useEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api, errorText } from '../api.js';
import { Empty, LoadStatus, PageHead } from '../page-controls.js';
import { BASE, link } from '../router.js';
import { agentAvatar } from '../avatar.js';
import { readMarks, useReadMarks } from '../chat/read-marks.js';
import { WorkspaceLogo } from '../workspace/workspace-logo.js';
import { opened, useData } from '../workspace/shared.js';
import { NewWorkspace } from '../workspace/new-workspace.js';
import { useThreadLive } from '../live-room/thread-live.js';

export function Home({ admin = true }) {
  useReadMarks();
  const { agents, cases, org, endpoints, ready } = useData(admin);
  const [list_, setList] = useState(null);
  const [err, setErr] = useState('');
  const [creating, setCreating] = useState(false);
  const [member, setMember] = useState(null);
  const rooms = [...useThreadLive().live.values()].filter((room) => room.live);
  const [unreadCount, setUnreadCount] = useState({});
  const [me, setMe] = useState(null);
  const [hideGuide, setHideGuide] = useState(() => localStorage.getItem('conclavehub-hide-guide') === '1');
  useEffect(() => {
    const loadMe = () => {
      if (admin) api('api/member').then((r) => r.ok && setMember(r.json.data));
      api('api/conclavehub/profile').then((r) => r.ok && setMe(r.json.data.profile));
    };
    loadMe();
    const offMe = reloadOn(['data:member', 'data:conclavehub'], loadMe);
    const load = () =>
      api('api/workspaces').then((r) => {
        if (!r.ok) return setErr(errorText(r, 'Could not load workspaces.'));
        setList(r.json.data);
        for (const w of r.json.data)
          api(`api/workspaces/${encodeURIComponent(w.id)}/channels`).then((c) => {
            if (!c.ok) return;
            const marks = readMarks(w.id);
            const n = Object.entries(c.json.data.lastTs ?? {}).filter(([ch, ts]) => ts > (marks[ch] ?? 0)).length;
            setUnreadCount((x) => ({ ...x, [w.id]: n }));
          });
      });
    void load();
    const off = reloadOn(['data:workspaces', 'chat:message', 'chat:read'], load, 2000);
    return () => {
      off();
      offMe();
    };
  }, []);
  const byId = new Map(agents.map((a) => [a.id, a]));
  const pathOf = (name) => cases.find((c) => c.name === name)?.path;

  if (member?.configured)
    return html`<main class="page">
      <${PageHead}
        title="This computer works for a host"
        lead=${html`It is a member of the host at <code>${member.hostUrl}</code>. Your workspaces, agents and chat live
          there: open <a href=${member.hostUrl}>the host's page</a> to use them. Keep ConclaveHub running here so the
          host can send it work.`}
      />
    </main>`;
  const create =
    admin &&
    html`<button class="btn primary create-ws" disabled=${!ready} onClick=${() => setCreating(true)}>
      + Create a new workspace
    </button>`;
  const totalUnread = Object.values(unreadCount).reduce((sum, n) => sum + (n || 0), 0);
  const dismissGuide = () => {
    localStorage.setItem('conclavehub-hide-guide', '1');
    setHideGuide(true);
  };
  return html`<main class="page home-page">
    <${PageHead}
      title=${`Welcome back${me?.displayName ? `, ${me.displayName}` : ''}`}
      lead=${admin ? 'Open a workspace, or make a new one for another project.' : 'Open a workspace to chat.'}
      >${list_?.length > 0 && !creating && create}<//
    >
    <${LoadStatus} value=${list_} error=${err} />
    ${ready &&
    list_ &&
    (creating
      ? html`<${NewWorkspace}
          agents=${agents}
          cases=${cases}
          org=${org}
          endpoints=${endpoints}
          onCancel=${() => setCreating(false)}
        />`
      : !list_.length &&
        html`<${Empty} title="No workspaces yet" action=${create}>
          ${admin
            ? 'A workspace brings a project folder, agents and chat together.'
            : 'An admin adds you to a workspace; it shows up here.'}
        <//>`)}
    ${list_ &&
    list_.length > 0 &&
    !creating &&
    html`<section class="home-workspaces" aria-labelledby="home-ws">
      <h2 id="home-ws">Your workspaces</h2>
      <ul class="list">
        ${list_.map((w) => {
          const lead = byId.get(w.lead);
          return html`<li key=${w.id}>
            <a
              class="row ws-row"
              href=${BASE + 'w/' + encodeURIComponent(w.id)}
              onClick=${link('/w/' + encodeURIComponent(w.id))}
            >
              <span class="workspace-card-info">
                <${WorkspaceLogo} ws=${w} />
                <span class="grow">
                  <span class="name">${w.name}</span>
                  <span class="meta block"
                    >${w.agents.length} agent${w.agents.length === 1 ? '' : 's'}${lead ? ` · led by ${lead.name}` : ''}
                    · ${!w.host || w.host === 'local' ? 'this computer' : w.host}</span
                  ><span class="meta block ws-path" title=${pathOf(w.caseName)}>${w.caseName}</span>
                </span>
              </span>
              <span class="workspace-card-foot">
                ${opened(w.id) && html`<span class="meta">opened ${opened(w.id)}</span>`}
                ${rooms.some((room) => room.tasks[0].origin.workspace === w.id) &&
                html`<span class="badge live-badge">Live</span>`}
                ${unreadCount[w.id] > 0 &&
                html`<span class="badge unread-badge" aria-label=${unreadCount[w.id] + ' channels with unread messages'}
                  >${unreadCount[w.id]} unread</span
                >`}
                <span class="ws-faces">
                  ${w.agents.slice(0, 4).map((id) => {
                    const a = byId.get(id);
                    return a && html`<img key=${id} class="av" src=${agentAvatar(a)} alt="" width="28" height="28" />`;
                  })}
                </span>
                <span aria-hidden="true">→</span>
              </span>
            </a>
          </li>`;
        })}
      </ul>
    </section>`}
    ${admin &&
    ready &&
    list_ &&
    !creating &&
    html`<section class="home-stats" aria-label="Workspace overview">
      <div class="stat-card">
        <span class="stat-label">Workspaces</span>
        <strong class="stat-value">${list_.length}</strong>
        <span class="muted-small">${totalUnread > 0 ? `${totalUnread} unread` : 'All caught up'}</span>
      </div>
      <a class="stat-card stat-link" href=${BASE + 'agents'} onClick=${link('/agents')}>
        <span class="stat-label">Agents</span>
        <strong class="stat-value">${agents.length}</strong>
        <span class="muted-small">Manage team →</span>
      </a>
      <div class=${`stat-card${rooms.length > 0 ? ' is-live' : ''}`}>
        <span class="stat-label">Live Rooms</span>
        <strong class="stat-value">${rooms.length}</strong>
        <span class="muted-small">${rooms.length > 0 ? 'Active now' : 'None running'}</span>
      </div>
      <a class="stat-card stat-link" href=${BASE + 'tasks'} onClick=${link('/tasks')}>
        <span class="stat-label">Quick tools</span>
        <strong class="stat-value">Tasks</strong>
        <span class="muted-small">Open task board →</span>
      </a>
    </section>`}
    ${ready &&
    list_ &&
    !creating &&
    !hideGuide &&
    admin &&
    html`<section class="quick-guide" aria-label="Quick start guide">
      <div class="quick-guide-head">
        <strong>New to ConclaveHub? Start here in 3 steps</strong>
        <button type="button" class="linkish small" onClick=${dismissGuide}>Got it, hide</button>
      </div>
      <ol class="quick-guide-steps">
        <li>
          <strong>1. Open a workspace:</strong> Each workspace connects to a project folder and its own
          <code>#general</code> chat.
        </li>
        <li>
          <strong>2. Talk to your AI team:</strong> Message <code>#general</code> normally, or type
          <code>@name</code> to ask a specific agent.
        </li>
        <li>
          <strong>3. Watch the work:</strong> When an agent hands work out, the thread shows it live.
          ${' ' /* htm trims the newline before this, space included */}<strong>Watch live</strong> follows along;
          assign tasks in <strong>Agents</strong>.
        </li>
      </ol>
    </section>`}
  </main>`;
}

/**
 * A card's ⋯ menu: closes on a pick, a click outside or Escape. Fixed to the viewport (and moved on scroll),
 * because the org box scrolls sideways and would clip it.
 */
export function CardMenu({ name, items }) {
  const [at, setAt] = useState(null);
  const open = !!at;
  const setOpen = (on) => setAt(on ? wrap.current.getBoundingClientRect() : null);
  const wrap = useRef(null);
  useEffect(() => {
    if (!open) return;
    const close = () => setAt(null);
    const away = (e) => !wrap.current?.contains(e.target) && close();
    const esc = (e) => e.key === 'Escape' && close();
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', esc);
    const follow = () => wrap.current && setAt(wrap.current.getBoundingClientRect());
    window.addEventListener('scroll', follow, true);
    window.addEventListener('resize', follow);
    return () => {
      document.removeEventListener('pointerdown', away);
      document.removeEventListener('keydown', esc);
      window.removeEventListener('scroll', follow, true);
      window.removeEventListener('resize', follow);
    };
  }, [open]);
  return html`<span class=${'org-card-menu' + (open ? ' open' : '')} ref=${wrap}>
    <button
      type="button"
      class="org-card-more"
      aria-label=${`Options for ${name}`}
      title="Options"
      aria-haspopup="menu"
      aria-expanded=${open}
      onClick=${() => setOpen(!open)}
    >
      ⋯
    </button>
    ${open &&
    html`<div
      class="pop menu-pop is-fixed"
      role="menu"
      aria-label=${`Options for ${name}`}
      style=${{
        right: innerWidth - at.right + 'px',
        // Opens upward when the card sits near the bottom of the window.
        ...(at.bottom + 140 > innerHeight
          ? { top: 'auto', bottom: innerHeight - at.top + 4 + 'px' }
          : { top: at.bottom + 4 + 'px' }),
      }}
    >
      ${items.map(
        (it) =>
          html`<button
            type="button"
            role="menuitem"
            key=${it.label}
            class=${it.danger ? 'danger' : ''}
            disabled=${it.disabled}
            onClick=${() => (setOpen(false), it.run())}
          >
            <span>${it.label}${it.hint && html`<small class="menu-hint">${it.hint}</small>`}</span>
          </button>`
      )}
    </div>`}
  </span>`;
}
