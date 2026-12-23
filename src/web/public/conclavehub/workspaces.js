/**
 * @fileoverview ConclaveHub Home (workspace picker + create) and the workspace overview (BRAINSTORM L
 * step 3, M). The workspace's chat is chat.js. All server text renders as text, never HTML.
 */
import { html, useEffect, useRef, useState } from './vendor/htm-preact-standalone-3.1.1.js';
import { api, errorText } from './api.js';
import { uiConfirm } from './modal.js';
import { Empty, LoadStatus, PageHead } from './page-controls.js';
import { BASE, link, markSaved, navigate } from './router.js';
import { agentAvatar } from './avatar.js';
import { freeProviderForEndpoint, isFreeTierAgent, useRoles } from './wizard.js';
import { readMarks, useReadMarks } from './chat.js';
import { LogoPicker, WorkspaceLogo } from './workspace-logo.js';
import { WorkspaceV2Panels } from './v2-panels.js';

/** When this device last opened a workspace's chat ("opened 12 min ago"), kept per device. */
export function noteOpened(wsId) {
  try {
    localStorage.setItem('conclavehub-opened:' + wsId, String(Date.now()));
  } catch {
    /* storage blocked */
  }
}
function opened(wsId) {
  const t = +(localStorage.getItem('conclavehub-opened:' + wsId) || 0);
  if (!t) return '';
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString();
}

/** Case names allow letters, digits, - and _ only. */
export function caseSlug(name) {
  return (
    name
      .normalize('NFKD')
      .replace(/[^a-zA-Z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'workspace'
  );
}

const list = (r) => (Array.isArray(r.json) ? r.json : (r.json?.data ?? []));

function useData(admin = true) {
  const [d, setD] = useState({ agents: [], cases: [], org: { nodes: {} }, endpoints: [], ready: false });
  useEffect(() => {
    // A member (multi-user) has none of these: their home is the workspaces they are in.
    if (!admin) return setD((x) => ({ ...x, ready: true }));
    Promise.all([api('api/agents'), api('api/cases'), api('api/org'), api('api/model-endpoints')]).then(
      ([a, c, o, e]) =>
        setD({
          agents: a.ok ? list(a) : [],
          cases: c.ok ? list(c) : [],
          org: o.ok ? o.json.data : { nodes: {} },
          endpoints: e.ok ? list(e) : [],
          ready: true,
        })
    );
  }, []);
  return d;
}

function AgentPicker({ agents, picked, lead, onChange, idPrefix }) {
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
function orgWithLead(ws, next) {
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

// ---------------------------------------------------------------- folder picker

/** Folders only, one level at a time, through the server's path picker (its roots and blocked trees). */
function FolderPicker({ start, onPick, onClose }) {
  const [at, setAt] = useState(null);
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(false);
  const open = async (path) => {
    setLoading(true);
    const r = await api('api/filesystem/browse' + (path ? '?path=' + encodeURIComponent(path) : ''));
    setLoading(false);
    if (!r.ok) return setErr(errorText(r, 'Could not open that folder.'));
    setErr('');
    setAt(r.json.data);
  };
  useEffect(() => {
    void open(start);
    const onKey = (e) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const dirs = at ? at.entries.filter((e) => e.type === 'directory') : [];
  return html`<div class="picker" role="group" aria-label="Choose a folder">
    <div class="picker-head">
      <button
        type="button"
        class="icon-btn"
        disabled=${loading || !at?.parent}
        onClick=${() => open(at.parent)}
        aria-label="Up one folder"
        title="Up"
      >
        ↑
      </button>
      <code class="picker-path">${loading && !at ? 'Loading…' : at ? at.path : 'Loading…'}</code>
    </div>
    ${err && html`<p class="error" role="alert">${err}</p>`}
    <ul class="picker-list">
      ${dirs.map(
        (d) =>
          html`<li key=${d.path}>
            <button type="button" disabled=${loading} onClick=${() => open(d.path)}>
              <span aria-hidden="true">📁</span> ${d.name}
            </button>
          </li>`
      )}
      ${at && dirs.length === 0 && html`<li class="hint">No folders inside.</li>`}
    </ul>
    <div class="picker-foot">
      <button type="button" class="btn" onClick=${onClose}>Cancel</button>
      <span class="spacer"></span>
      <button type="button" class="btn primary" disabled=${loading || !at} onClick=${() => onPick(at.path)}>
        Use this folder
      </button>
    </div>
  </div>`;
}

// ---------------------------------------------------------------- create

/** Suggested lead: whoever leads in the company org (under the human, with people under them). */
export function suggestLead(agents, org, endpoints = []) {
  const eligible = agents.filter((a) => !isFreeTierAgent(a, endpoints));
  const n = org?.nodes || {};
  return (
    (eligible.find((a) => n[a.id]?.reportsTo === 'human' && n[a.id]?.canDelegateTo?.length) ?? eligible[0])?.id ?? ''
  );
}

function NewWorkspace({ agents, cases, org, endpoints, onCancel }) {
  const lead0 = suggestLead(agents, org, endpoints);
  const [f, setF] = useState({
    name: '',
    folder: 'new',
    path: '',
    lead: lead0,
    picked: agents.map((a) => a.id),
  });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [logo, setLogo] = useState();
  const [readingLogo, setReadingLogo] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const set = (k) => (e) => setF({ ...f, [k]: e.currentTarget.value });
  const path = f.path.trim().replace(/\/+$/, '');
  const known = cases.find((c) => c.path === path);

  // A ref, not only state: two clicks in one frame both see the old `busy` and post twice.
  const sending = useRef(false);
  async function submit(e) {
    e.preventDefault();
    if (sending.current || busy || readingLogo) return;
    const name = f.name.trim();
    if (!name) return setErr('Workspace name is required.');
    sending.current = true;
    try {
      await create(name);
    } finally {
      sending.current = false;
    }
  }

  async function create(name) {
    setBusy(true);
    setErr('');
    let caseName = known?.name;
    if (f.folder === 'existing' && !known) {
      if (!path) {
        setBusy(false);
        return setErr('Choose a folder, or pick "A new folder".');
      }
      // A folder outside the cases folder becomes a linked case named after the workspace.
      caseName = caseSlug(name || path.split('/').pop());
      const c = await api('api/cases/link', { method: 'POST', body: { name: caseName, path } });
      if (!c.ok && c.status !== 409) {
        setBusy(false);
        return setErr(errorText(c, 'Could not use that folder.'));
      }
    }
    if (f.folder === 'new') {
      caseName = caseSlug(name);
      if (!cases.some((x) => x.name === caseName)) {
        const c = await api('api/cases', { method: 'POST', body: { name: caseName } });
        if (!c.ok && c.status !== 409) {
          setBusy(false);
          return setErr(errorText(c, 'Could not create the folder.'));
        }
      }
    }
    const team = f.lead ? [...new Set([f.lead, ...f.picked])] : f.picked;
    const r = await api('api/workspaces', {
      method: 'POST',
      body: { name, caseName, ...(f.lead ? { lead: f.lead } : {}), agents: team, logo },
    });
    setBusy(false);
    if (!r.ok) return setErr(errorText(r, 'Could not create the workspace.'));
    navigate('/w/' + encodeURIComponent(r.json.data.id));
  }

  return html`<form class="panel stack" onSubmit=${submit} aria-labelledby="nw-h">
    <h2 id="nw-h">New workspace</h2>
    <div class="pg-form-grid">
      <div class="field">
        <label for="nw-name">Name</label>
        <input
          id="nw-name"
          value=${f.name}
          onInput=${set('name')}
          maxlength="60"
          required
          placeholder="e.g. Shop app"
        />
      </div>
      <div class="field">
        <label for="nw-lead">Workspace lead</label>
        <select
          id="nw-lead"
          value=${f.lead}
          onChange=${(e) => {
            const lead = e.currentTarget.value;
            setF({ ...f, lead, picked: lead ? [...new Set([lead, ...f.picked])] : f.picked });
          }}
          aria-describedby="nw-lead-hint"
        >
          <option value="">No lead yet</option>
          ${agents.map((a) => {
            const free = isFreeTierAgent(a, endpoints);
            return html`<option value=${a.id} disabled=${free}>
              ${a.name}${free ? ' (free tier — worker only)' : ''}
            </option>`;
          })}
        </select>
        <span id="nw-lead-hint" class="hint">The lead reports to you, runs meetings and hands work to the others.</span>
      </div>
    </div>
    <${LogoPicker}
      ws=${{ name: f.name, logo }}
      onChange=${setLogo}
      busy=${busy || readingLogo}
      onBusy=${setReadingLogo}
    />
    <fieldset class="bare">
      <legend>Main folder</legend>
      <label class="check"
        ><input type="radio" name="nw-folder" value="new" checked=${f.folder === 'new'} onChange=${set('folder')} /> A
        new folder</label
      >
      ${f.folder === 'new' &&
      html`<span class="hint"
        >Created as <code>${caseSlug(f.name.trim() || 'workspace')}</code> in your cases folder.</span
      >`}
      <label class="check"
        ><input
          type="radio"
          name="nw-folder"
          value="existing"
          checked=${f.folder === 'existing'}
          onChange=${set('folder')}
        />
        A folder you already have</label
      >
      ${f.folder === 'existing' &&
      html`<div class="field">
          <label for="nw-path">Folder</label>
          <div class="name-row">
            <input
              id="nw-path"
              value=${f.path}
              onInput=${set('path')}
              placeholder="/home/you/projects/shop-app"
              autocomplete="off"
              spellcheck="false"
            />
            <button type="button" class="btn" onClick=${() => setBrowsing(true)}>Browse…</button>
          </div>
          ${known && html`<span class="hint">Already a case: <code>${known.name}</code>.</span>`}
        </div>
        ${browsing &&
        html`<${FolderPicker}
          start=${path || undefined}
          onPick=${(p) => (setF({ ...f, path: p }), setBrowsing(false))}
          onClose=${() => setBrowsing(false)}
        />`}
        ${cases.length > 0 &&
        html`<div class="chips" aria-label="Your cases">
          ${cases.map(
            (c) =>
              html`<button
                type="button"
                class=${'chip' + (known?.name === c.name ? ' on' : '')}
                onClick=${() => setF({ ...f, path: c.path })}
                title=${c.path}
              >
                ${c.name}
              </button>`
          )}
        </div>`}`}
    </fieldset>
    <${AgentPicker}
      agents=${agents}
      picked=${f.picked}
      lead=${f.lead}
      idPrefix="nw-a-"
      onChange=${(picked) => setF({ ...f, picked })}
    />
    ${err && html`<p class="error" role="alert">${err}</p>`}
    <div class="wz-foot">
      ${onCancel && html`<button type="button" class="btn" onClick=${onCancel}>Cancel</button>`}
      <span class="spacer"></span>
      <button class="btn primary" disabled=${busy || readingLogo}>${busy ? 'Creating…' : 'Create workspace'}</button>
    </div>
  </form>`;
}

// ---------------------------------------------------------------- home

export function Home({ admin = true }) {
  useReadMarks();
  const { agents, cases, org, endpoints, ready } = useData(admin);
  const [list_, setList] = useState(null);
  const [err, setErr] = useState('');
  const [creating, setCreating] = useState(false);
  const [member, setMember] = useState(null);
  const [live, setLive] = useState({});
  const [unreadCount, setUnreadCount] = useState({});
  const [me, setMe] = useState(null);
  const [hideGuide, setHideGuide] = useState(() => localStorage.getItem('conclavehub-hide-guide') === '1');
  useEffect(() => {
    if (admin) api('api/member').then((r) => r.ok && setMember(r.json.data));
    api('api/conclavehub/profile').then((r) => r.ok && setMe(r.json.data.profile));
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
      for (const w of admin ? r.json.data : [])
        api(`api/workspaces/${encodeURIComponent(w.id)}/meetings`).then(
          (m) =>
            m.ok &&
            setLive((x) => ({
              ...x,
              [w.id]: (m.json.data ?? []).some((mt) => mt.state === 'running' || mt.state === 'paused'),
            }))
        );
    });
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
  const liveCount = Object.values(live).filter(Boolean).length;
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
                ${live[w.id] && html`<span class="badge live-badge">Meeting live</span>`}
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
        <span class="stat-meta">${totalUnread > 0 ? `${totalUnread} unread` : 'All caught up'}</span>
      </div>
      <a class="stat-card stat-link" href=${BASE + 'agents'} onClick=${link('/agents')}>
        <span class="stat-label">Agents</span>
        <strong class="stat-value">${agents.length}</strong>
        <span class="stat-meta">Manage team →</span>
      </a>
      <div class=${`stat-card${liveCount > 0 ? ' is-live' : ''}`}>
        <span class="stat-label">Live meetings</span>
        <strong class="stat-value">${liveCount}</strong>
        <span class="stat-meta">${liveCount > 0 ? 'Active now' : 'None running'}</span>
      </div>
      <a class="stat-card stat-link" href=${BASE + 'tasks'} onClick=${link('/tasks')}>
        <span class="stat-label">Quick tools</span>
        <strong class="stat-value">Tasks</strong>
        <span class="stat-meta">Open task board →</span>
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

// ---------------------------------------------------------------- workspace overview

/**
 * A card's ⋯ menu: closes on a pick, a click outside or Escape. Fixed to the viewport (and moved on scroll),
 * because the org box scrolls sideways and would clip it.
 */
function CardMenu({ name, items }) {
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
      class="pop menu-pop"
      role="menu"
      aria-label=${`Options for ${name}`}
      style=${{
        position: 'fixed',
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
function OrgChart({ ws, byId, menuFor, onAdd }) {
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

/**
 * Incoming webhooks (Pro): a secret URL another service posts to, landing in one channel as a bot that never
 * wakes an agent. Shows nothing in Community Edition, where the route does not exist.
 */
function IncomingWebhooks({ ws }) {
  const [hooks, setHooks] = useState(null);
  const [name, setName] = useState('');
  const [channel, setChannel] = useState('general');
  const [made, setMade] = useState(null);
  const [err, setErr] = useState('');
  const url = `api/workspaces/${encodeURIComponent(ws.id)}/webhooks`;
  useEffect(() => {
    api(url).then((r) => r.ok && setHooks(r.json.data));
  }, [ws.id]);
  if (!hooks) return null;
  const channels = ws.channels.filter((c) => !c.archived);
  const add = async (e) => {
    e.preventDefault();
    setErr('');
    const r = await api(url, { method: 'POST', body: { name: name.trim(), channel } });
    if (!r.ok) return setErr(errorText(r, 'Could not make it.'));
    setMade({ name: r.json.data.hook.name, url: new URL(BASE + r.json.data.path, location.origin).href });
    setHooks([...hooks, r.json.data.hook]);
    setName('');
  };
  const del = async (h) => {
    if (!(await uiConfirm(`Delete the webhook "${h.name}"? Anything still posting to it gets an error.`))) return;
    const r = await api(`${url}/${encodeURIComponent(h.id)}`, { method: 'DELETE' });
    if (!r.ok) return setErr(errorText(r, 'Could not delete it.'));
    setHooks(r.json.data);
  };
  return html`<section class="panel stack" aria-labelledby="ws-hooks">
    <h2 id="ws-hooks">Incoming webhooks</h2>
    <p class="hint">
      Another service (CI, monitoring, a script) posts to a secret URL and the message shows up in a channel, marked
      BOT. Send <code>{"text": "..."}</code> as JSON. Agents are never woken by it.
    </p>
    ${made &&
    html`<div class="panel stack" role="status">
      <p><strong>${made.name}</strong>: copy this URL now. It is shown only once; anyone who has it can post.</p>
      <div class="row-btns start">
        <input
          class="grow mono"
          readonly
          value=${made.url}
          aria-label="Webhook URL"
          onFocus=${(e) => e.currentTarget.select()}
        />
        <button type="button" class="btn small" onClick=${() => navigator.clipboard?.writeText(made.url)}>Copy</button>
        <button type="button" class="btn small" onClick=${() => setMade(null)}>Done</button>
      </div>
    </div>`}
    ${hooks.length > 0 &&
    html`<ul class="ch-members">
      ${hooks.map(
        (h) =>
          html`<li key=${h.id}>
            <span class="grow"
              >${h.name} → #${h.channel} ·
              <span class="meta"
                >${h.lastUsed ? 'last used ' + new Date(h.lastUsed).toLocaleString() : 'not used yet'}</span
              ></span
            >
            <button type="button" class="linkish small" onClick=${() => del(h)}>Delete</button>
          </li>`
      )}
    </ul>`}
    <form class="row-btns start" onSubmit=${add}>
      <label class="sr-only" for="hook-name">Webhook name</label>
      <input
        id="hook-name"
        placeholder="Name, e.g. CI"
        maxlength="60"
        value=${name}
        onInput=${(e) => setName(e.currentTarget.value)}
      />
      <label class="sr-only" for="hook-ch">Channel</label>
      <select id="hook-ch" value=${channel} onChange=${(e) => setChannel(e.currentTarget.value)}>
        ${channels.map((c) => html`<option value=${c.id}>#${c.name ?? c.id}</option>`)}
      </select>
      <button class="btn" disabled=${!name.trim()}>Make webhook</button>
    </form>
    ${err && html`<p class="error" role="alert">${err}</p>`}
  </section>`;
}

/**
 * Outgoing webhooks (Pro): a person's message in a channel (or one starting with a trigger word) is POSTed to a
 * URL; a `{"text"}` answer comes back as a bot reply. Shows nothing in Community Edition.
 */
function OutgoingWebhooks({ ws }) {
  const [hooks, setHooks] = useState(null);
  const [f, setF] = useState({ name: '', channel: 'general', url: '', triggers: '' });
  const [err, setErr] = useState('');
  const url = `api/workspaces/${encodeURIComponent(ws.id)}/webhooks/outgoing`;
  useEffect(() => {
    api(url).then((r) => r.ok && setHooks(r.json.data));
  }, [ws.id]);
  if (!hooks) return null;
  const set = (k) => (e) => setF({ ...f, [k]: e.currentTarget.value });
  const add = async (e) => {
    e.preventDefault();
    setErr('');
    const triggers = f.triggers.split(/[\s,]+/).filter(Boolean);
    const r = await api(url, {
      method: 'POST',
      body: { name: f.name.trim(), channel: f.channel, url: f.url.trim(), triggers },
    });
    if (!r.ok) return setErr(errorText(r, 'Could not make it.'));
    setHooks([...hooks, r.json.data]);
    setF({ ...f, name: '', url: '', triggers: '' });
  };
  const del = async (h) => {
    if (!(await uiConfirm(`Delete the outgoing webhook "${h.name}"?`))) return;
    const r = await api(`${url}/${encodeURIComponent(h.id)}`, { method: 'DELETE' });
    if (!r.ok) return setErr(errorText(r, 'Could not delete it.'));
    setHooks(r.json.data);
  };
  const last = (h) => {
    if (!h.lastStatus) return 'not sent yet';
    const [at, ...what] = h.lastStatus.split(' ');
    return `last sent ${new Date(Number(at)).toLocaleString()}: ${what.join(' ')}`;
  };
  return html`<section class="panel stack" aria-labelledby="ws-hooks-out">
    <h2 id="ws-hooks-out">Outgoing webhooks</h2>
    <p class="hint">
      When a person posts in the channel, ConclaveHub sends the message as JSON to your URL (with the token below, so
      your service can check it). With trigger words, only messages that start with one are sent. If your service
      answers
      <code>{"text": "..."}</code>, that answer is posted in the thread, marked BOT. Agents' and bots' messages are
      never sent.
    </p>
    ${hooks.length > 0 &&
    html`<ul class="ch-members">
      ${hooks.map(
        (h) =>
          html`<li key=${h.id}>
            <span class="grow"
              >${h.name}: #${h.channel}${h.triggers.length ? ' starting with ' + h.triggers.join(', ') : ''}
              ${' → ' + h.url}<br /><span class="meta">token <code>${h.token}</code> · ${last(h)}</span></span
            >
            <button type="button" class="linkish small" onClick=${() => del(h)}>Delete</button>
          </li>`
      )}
    </ul>`}
    <form class="stack" onSubmit=${add}>
      <div class="row-btns start">
        <label class="sr-only" for="out-name">Name</label>
        <input id="out-name" placeholder="Name, e.g. Deployer" maxlength="60" value=${f.name} onInput=${set('name')} />
        <label class="sr-only" for="out-ch">Channel</label>
        <select id="out-ch" value=${f.channel} onChange=${set('channel')}>
          ${ws.channels.filter((c) => !c.archived).map((c) => html`<option value=${c.id}>#${c.name ?? c.id}</option>`)}
        </select>
        <label class="sr-only" for="out-trig">Trigger words</label>
        <input id="out-trig" placeholder="Trigger words (optional)" value=${f.triggers} onInput=${set('triggers')} />
      </div>
      <div class="row-btns start">
        <label class="sr-only" for="out-url">Callback URL</label>
        <input
          id="out-url"
          class="grow"
          type="url"
          placeholder="https://example.com/hook"
          value=${f.url}
          onInput=${set('url')}
        />
        <button class="btn" disabled=${!f.name.trim() || !f.url.trim()}>Make webhook</button>
      </div>
    </form>
    ${err && html`<p class="error" role="alert">${err}</p>`}
  </section>`;
}

/** Custom slash commands (Pro): `/name` in this workspace calls a URL. Admins only; nothing in Community Edition. */
function SlashCommands({ ws }) {
  const [cmds, setCmds] = useState(null);
  const [f, setF] = useState({ trigger: '', url: '', description: '', hint: '' });
  const [err, setErr] = useState('');
  const url = `api/workspaces/${encodeURIComponent(ws.id)}/commands`;
  useEffect(() => {
    api(url).then((r) => r.ok && r.json.data.canManage && setCmds(r.json.data.commands));
  }, [ws.id]);
  if (!cmds) return null;
  const set = (k) => (e) => setF({ ...f, [k]: e.currentTarget.value });
  const add = async (e) => {
    e.preventDefault();
    setErr('');
    const r = await api(url, { method: 'POST', body: f });
    if (!r.ok) return setErr(errorText(r, 'Could not make it.'));
    setCmds([...cmds, r.json.data]);
    setF({ trigger: '', url: '', description: '', hint: '' });
  };
  const del = async (c) => {
    if (!(await uiConfirm(`Delete /${c.trigger}?`))) return;
    const r = await api(`${url}/${encodeURIComponent(c.id)}`, { method: 'DELETE' });
    if (!r.ok) return setErr(errorText(r, 'Could not delete it.'));
    setCmds(r.json.data.commands);
  };
  return html`<section class="panel stack" aria-labelledby="ws-cmds">
    <h2 id="ws-cmds">Slash commands</h2>
    <p class="hint">
      Typing <code>/name</code> in a channel here sends it, with the rest of the line, to your URL (Mattermost's form
      fields and the token below). The answer <code>{"text": "..."}</code> is shown only to the person who typed it; add
      <code>"response_type": "in_channel"</code> to post it in the channel, marked BOT.
    </p>
    ${cmds.length > 0 &&
    html`<ul class="ch-members">
      ${cmds.map(
        (c) =>
          html`<li key=${c.id}>
            <span class="grow"
              >/${c.trigger}${c.hint ? ' ' + c.hint : ''}${c.description ? ': ' + c.description : ''}
              ${' → ' + c.url}<br /><span class="meta">token <code>${c.token}</code></span></span
            >
            <button type="button" class="linkish small" onClick=${() => del(c)}>Delete</button>
          </li>`
      )}
    </ul>`}
    <form class="stack" onSubmit=${add}>
      <div class="row-btns start">
        <label class="sr-only" for="cmd-trigger">Command</label>
        <input id="cmd-trigger" placeholder="/deploy" maxlength="33" value=${f.trigger} onInput=${set('trigger')} />
        <label class="sr-only" for="cmd-hint">Arguments hint</label>
        <input id="cmd-hint" placeholder="Hint, e.g. [service]" maxlength="60" value=${f.hint} onInput=${set('hint')} />
        <label class="sr-only" for="cmd-desc">Description</label>
        <input
          id="cmd-desc"
          class="grow"
          placeholder="What it does"
          maxlength="100"
          value=${f.description}
          onInput=${set('description')}
        />
      </div>
      <div class="row-btns start">
        <label class="sr-only" for="cmd-url">Request URL</label>
        <input
          id="cmd-url"
          class="grow"
          type="url"
          placeholder="https://example.com/command"
          value=${f.url}
          onInput=${set('url')}
        />
        <button class="btn" disabled=${!f.trigger.trim() || !f.url.trim()}>Make command</button>
      </div>
    </form>
    ${err && html`<p class="error" role="alert">${err}</p>`}
  </section>`;
}

/** Bot accounts (Pro): a token another program uses to read and post here. Nothing in Community Edition. */
function BotAccounts({ ws }) {
  const [bots, setBots] = useState(null);
  const [name, setName] = useState('');
  const [made, setMade] = useState(null);
  const [err, setErr] = useState('');
  const url = `api/workspaces/${encodeURIComponent(ws.id)}/bots`;
  useEffect(() => {
    api(url).then((r) => r.ok && setBots(r.json.data));
  }, [ws.id]);
  if (!bots) return null;
  const add = async (e) => {
    e.preventDefault();
    setErr('');
    const r = await api(url, { method: 'POST', body: { name: name.trim() } });
    if (!r.ok) return setErr(errorText(r, 'Could not make it.'));
    setMade(r.json.data);
    setBots([...bots, r.json.data.bot]);
    setName('');
  };
  const del = async (b) => {
    if (!(await uiConfirm(`Delete the bot "${b.name}"? Its token stops working at once; its messages stay.`))) return;
    const r = await api(`${url}/${encodeURIComponent(b.id)}`, { method: 'DELETE' });
    if (!r.ok) return setErr(errorText(r, 'Could not delete it.'));
    setBots(r.json.data);
  };
  const api_ = new URL(BASE + 'api/bot/channels/general/messages', location.origin).href;
  return html`<section class="panel stack" aria-labelledby="ws-bots">
    <h2 id="ws-bots">Bot accounts</h2>
    <p class="hint">
      A bot reads and posts in this workspace's channels from another program, marked BOT. It never wakes an agent. Send
      <code>${'Authorization: Bearer <token>'}</code> to <code>${api_}</code> (GET to read, POST
      <code>{"text": "..."}</code> to post; any channel in place of general).
    </p>
    ${made &&
    html`<div class="panel stack" role="status">
      <p><strong>${made.bot.name}</strong>: copy this token now. It is shown only once.</p>
      <div class="row-btns start">
        <input
          class="grow mono"
          readonly
          value=${made.token}
          aria-label="Bot token"
          onFocus=${(e) => e.currentTarget.select()}
        />
        <button type="button" class="btn small" onClick=${() => navigator.clipboard?.writeText(made.token)}>
          Copy
        </button>
        <button type="button" class="btn small" onClick=${() => setMade(null)}>Done</button>
      </div>
    </div>`}
    ${bots.length > 0 &&
    html`<ul class="ch-members">
      ${bots.map(
        (b) =>
          html`<li key=${b.id}>
            <span class="grow"
              >${b.name + ' · '}
              <span class="meta"
                >${b.lastUsed ? 'last posted ' + new Date(b.lastUsed).toLocaleString() : 'not used yet'}</span
              ></span
            >
            <button type="button" class="linkish small" onClick=${() => del(b)}>Delete</button>
          </li>`
      )}
    </ul>`}
    <form class="row-btns start" onSubmit=${add}>
      <label class="sr-only" for="bot-name">Bot name</label>
      <input
        id="bot-name"
        placeholder="Name, e.g. Release bot"
        maxlength="60"
        value=${name}
        onInput=${(e) => setName(e.currentTarget.value)}
      />
      <button class="btn" disabled=${!name.trim()}>Make bot</button>
    </form>
    ${err && html`<p class="error" role="alert">${err}</p>`}
  </section>`;
}

export function WorkspacePage({ id, onLogoChange }) {
  const { agents, cases, endpoints, ready } = useData();
  const [ws, setWs] = useState(null);
  // Multi-user (Pro) only: whether members who are not admins may wake this workspace's agents.
  const [multiUser, setMultiUser] = useState(false);
  useEffect(() => {
    api('api/me').then((r) => r.ok && setMultiUser(!!r.json?.data?.multiUser));
  }, []);
  const [logoDraft, setLogoDraft] = useState(null);
  const [logoBusy, setLogoBusy] = useState(false);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [folder, setFolder] = useState({ path: '', access: 'read' });
  const [asking, setAsking] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [addingAgents, setAddingAgents] = useState(false);
  const [addFolder, setAddFolder] = useState(false);
  const [browsingFolder, setBrowsingFolder] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  useEffect(() => {
    setWs(null);
    setLogoDraft(null);
    api('api/workspaces/' + encodeURIComponent(id)).then((r) => {
      if (r.ok) {
        setWs(r.json.data);
        setNameDraft(r.json.data.name || '');
      } else setErr(errorText(r, 'Workspace not found.'));
    });
  }, [id]);

  async function save(patch, done) {
    setErr('');
    setMsg('');
    const r = await api('api/workspaces/' + encodeURIComponent(id), { method: 'PUT', body: patch });
    if (!r.ok) {
      const back = await api('api/workspaces/' + encodeURIComponent(id));
      if (back.ok) setWs(back.json.data);
      return setErr(errorText(r, 'Could not save.'));
    }
    setWs(r.json.data);
    setMsg(done);
    markSaved();
  }
  async function saveLogo() {
    if (!logoDraft || logoBusy) return;
    setLogoBusy(true);
    setErr('');
    setMsg('');
    try {
      const r = await api(
        `api/workspaces/${encodeURIComponent(id)}/logo`,
        logoDraft.kind === 'initials' ? { method: 'DELETE' } : { method: 'PUT', body: logoDraft }
      );
      if (!r.ok) return setErr(errorText(r, 'Could not save the logo.'));
      const saved = r.json.data;
      setWs((current) => (current?.id === saved.id ? { ...current, logo: saved.logo } : current));
      setLogoDraft(null);
      setMsg('Logo saved.');
      markSaved();
      onLogoChange(saved.logo);
      window.dispatchEvent(new CustomEvent('conclavehub:workspace-logo', { detail: saved }));
    } catch {
      setErr('Could not save the logo.');
    } finally {
      setLogoBusy(false);
    }
  }
  async function remove() {
    if (deleting) return;
    setDeleting(true);
    const r = await api('api/workspaces/' + encodeURIComponent(id), { method: 'DELETE' });
    setDeleting(false);
    if (!r.ok) return setErr(errorText(r, 'Could not delete the workspace.'));
    navigate('/home', true);
  }

  if (!ws)
    return html`<main class="page">
      <${LoadStatus} value=${ws} error=${err} />
      <a class="btn" href=${BASE + 'home'} onClick=${link('/home')} style="align-self:flex-start">All workspaces</a>
    </main>`;

  const byId = new Map(agents.map((a) => [a.id, a]));
  const main = cases.find((c) => c.name === ws.caseName);
  return html`<main class="page wide ws-settings">
    <${PageHead}
      title="Workspace settings"
      lead=${`${ws.name} · site: ${ws.host === 'local' ? 'this computer' : ws.host} (every agent and folder of this workspace lives there)`}
    />
    ${err && html`<p class="error" role="alert">${err}</p>`} ${msg && html`<p class="ok" role="status">${msg}</p>`}

    <section class="panel">
      <div class="ws-identity">
        <form
          class="field ws-identity-name"
          onSubmit=${(e) => {
            e.preventDefault();
            const n = nameDraft.trim();
            if (n && n !== ws.name) save({ name: n }, 'Name saved.');
          }}
        >
          <label for="ws-rename">Workspace name</label>
          <div class="ws-identity-row">
            <input
              id="ws-rename"
              value=${nameDraft}
              maxlength="60"
              onInput=${(e) => setNameDraft(e.currentTarget.value)}
              required
            />
            <button class="btn" disabled=${!nameDraft.trim() || nameDraft.trim() === ws.name}>Save name</button>
          </div>
        </form>
        <div class="ws-identity-logo">
          <${LogoPicker}
            ws=${{ ...ws, logo: logoDraft || ws.logo }}
            onChange=${setLogoDraft}
            busy=${logoBusy}
            onBusy=${setLogoBusy}
          />
          <div class="pg-actions">
            <button type="button" class="btn" disabled=${!logoDraft || logoBusy} onClick=${saveLogo}>Save logo</button>
          </div>
        </div>
      </div>
    </section>

    <section class="pg-sec org-section" aria-labelledby="ws-team">
      <div class="pg-sec-head">
        <h2 id="ws-team">Team and org chart</h2>
        <span class="meta grow">Who reports to whom. Agents hand work along this chart.</span>
        <button class="btn" onClick=${() => setAddingAgents(true)}>+ Add agents</button>
      </div>
      <div class="pg-box org-box">
        ${ready
          ? html`<${OrgChart}
              ws=${ws}
              byId=${byId}
              onAdd=${() => setAddingAgents(true)}
              menuFor=${(aid, name) => {
                const isLead = ws.lead === aid;
                const free = isFreeTierAgent(byId.get(aid), endpoints);
                const remove = async () => {
                  if (!(await confirmRemoveAgent(name, ws.name))) return;
                  const patch = { agents: ws.agents.filter((x) => x !== aid) };
                  await save(isLead ? { ...patch, lead: null } : patch, `${name} removed.`);
                };
                return isLead
                  ? [
                      {
                        label: 'Step down as lead',
                        run: async () =>
                          (await uiConfirm(
                            `${name} stays in the team but no longer hands out the work. Until you pick a new lead, every agent reports to you.`,
                            { title: `Remove ${name} as lead?`, tone: 'warn', confirmText: 'Step down' }
                          )) && save({ lead: null, org: orgWithLead(ws, null) }, `${name} is no longer the lead.`),
                      },
                      { label: 'Remove from workspace', danger: true, run: remove },
                    ]
                  : [
                      {
                        label: 'Make lead',
                        disabled: free,
                        hint: free ? 'Free-tier agents can only be workers' : undefined,
                        run: async () =>
                          (await uiConfirm(
                            `${name} takes the work first and hands it to the others.${ws.lead ? ` ${byId.get(ws.lead)?.name ?? ws.lead} stays in the team.` : ''}`,
                            { title: `Make ${name} the lead?`, tone: 'question', confirmText: 'Make lead' }
                          )) && save({ lead: aid, org: orgWithLead(ws, aid) }, `${name} is now the lead.`),
                      },
                      { label: 'Remove from workspace', danger: true, run: remove },
                    ];
              }}
            />`
          : html`<p class="meta" role="status">Loading team…</p>`}
      </div>
      ${addingAgents &&
      html`<${AddAgentsDialog}
        agents=${agents}
        ws=${ws}
        onClose=${() => setAddingAgents(false)}
        onAdd=${async (ids) => {
          await save({ agents: [...ws.agents, ...ids] }, ids.length > 1 ? 'Agents added.' : 'Agent added.');
        }}
      />`}
    </section>

    <section class="pg-sec workspace-folders" aria-labelledby="ws-folders">
      <div class="pg-sec-head">
        <h2 id="ws-folders">Folders</h2>
        <span class="meta grow">Agents of this workspace can see these. Read-only or editable per folder.</span>
        <button class="btn" aria-expanded=${addFolder} onClick=${() => setAddFolder(!addFolder)}>Add folder</button>
      </div>
      ${addFolder &&
      html`<form
        class="folder-add pg-box"
        onSubmit=${(e) => {
          e.preventDefault();
          save({ folders: [...ws.folders, { path: folder.path.trim(), access: folder.access }] }, 'Folder added.').then(
            () => setFolder({ path: '', access: 'read' })
          );
        }}
      >
        <div class="field grow">
          <label for="wf-path">Folder path</label>
          <div class="name-row">
            <input
              id="wf-path"
              value=${folder.path}
              onInput=${(e) => setFolder({ ...folder, path: e.currentTarget.value })}
              placeholder="/home/you/data"
              required
            />
            <button type="button" class="btn" onClick=${() => setBrowsingFolder(!browsingFolder)}>Browse…</button>
          </div>
          ${browsingFolder &&
          html`<${FolderPicker}
            start=${folder.path.trim() || undefined}
            onPick=${(p) => {
              setFolder({ ...folder, path: p });
              setBrowsingFolder(false);
            }}
            onClose=${() => setBrowsingFolder(false)}
          />`}
        </div>
        <div class="field">
          <label for="wf-access">Access</label>
          <select
            id="wf-access"
            value=${folder.access}
            onChange=${(e) => setFolder({ ...folder, access: e.currentTarget.value })}
          >
            <option value="read">Read only</option>
            <option value="edit">Editable</option>
          </select>
        </div>
        <button class="btn">Add</button>
      </form>`}
      <ul class="list">
        <li class="row">
          <code class="grow">${main?.path || ws.caseName}</code>
          <span class="tag pin">main · sessions start here</span>
          <span class="badge">Editable</span>
        </li>
        ${ws.folders.map(
          (f, i) =>
            html`<li key=${f.path} class="row">
              <code class="grow">${f.path}</code>
              <label class="field inline bare"
                >Access
                <select
                  value=${f.access}
                  onChange=${(e) =>
                    save(
                      { folders: ws.folders.map((x, j) => (j === i ? { ...x, access: e.currentTarget.value } : x)) },
                      'Access saved.'
                    )}
                >
                  <option value="edit">Editable</option>
                  <option value="read">Read only</option>
                </select></label
              >
              <button
                class="btn small"
                aria-label=${'Remove ' + f.path}
                onClick=${() => save({ folders: ws.folders.filter((_, j) => j !== i) }, 'Folder removed.')}
              >
                Remove
              </button>
            </li>`
        )}
      </ul>
      <p class="pg-note">
        Read-only is enforced where the coding agent supports a deny rule (Claude Code). Elsewhere it is a request in
        the agent's instructions, not a sandbox.
      </p>
    </section>

    <div class="stack">
      <section class="panel stack" aria-labelledby="ws-cost">
        <h2 id="ws-cost">Cost & usage guardrails</h2>
        <div class="pg-form-grid">
          <div class="pg-toggle-card">
            <label class="check"
              ><input
                type="checkbox"
                checked=${!!ws.freeMode}
                aria-describedby="ws-free-hint"
                onChange=${(e) => {
                  const freeMode = e.currentTarget.checked;
                  setWs({ ...ws, freeMode });
                  save({ freeMode }, 'Free mode saved.');
                }}
              />
              Free mode: only lead uses paid plans</label
            >
            <p id="ws-free-hint" class="hint">
              Worker agents use free cloud tiers, local models, or free CLIs ticked below. Running sessions stay until
              they end.
            </p>
          </div>
          <div class="pg-toggle-card">
            <label class="check"
              ><input
                type="checkbox"
                checked=${!!ws.noFreeCloudTiers}
                aria-describedby="ws-nofreecloud-hint"
                onChange=${(e) => {
                  const noFreeCloudTiers = e.currentTarget.checked;
                  setWs({ ...ws, noFreeCloudTiers });
                  save({ noFreeCloudTiers }, 'Saved.');
                }}
              />
              No free cloud tiers here</label
            >
            <p id="ws-nofreecloud-hint" class="hint">
              Blocks OpenRouter, Groq, Gemini, NVIDIA Build, and Zen -free tiers here. Local and paid models still run.
            </p>
          </div>
          ${multiUser &&
          html`<div class="pg-toggle-card pg-col-full">
            <label class="check"
              ><input
                type="checkbox"
                checked=${!!ws.membersWakeAgents}
                aria-describedby="ws-wake-hint"
                onChange=${(e) => {
                  const membersWakeAgents = e.currentTarget.checked;
                  setWs({ ...ws, membersWakeAgents });
                  save({ membersWakeAgents }, 'Saved.');
                }}
              />
              Members can ask agents</label
            >
            <p id="ws-wake-hint" class="hint">
              Off: only admins wake agents here. On: non-admin members can trigger agents on this computer's accounts.
            </p>
          </div>`}
        </div>
        ${(() => {
          const clis = [
            ...new Set(
              ws.agents
                .filter((aid) => aid !== ws.lead)
                .flatMap((aid) => {
                  const a = byId.get(aid);
                  return a ? (a.cliChain?.length ? a.cliChain : [{ cli: a.preferredCli }]).map((c) => c.cli) : [];
                })
                .filter(Boolean)
            ),
          ];
          if (!clis.length) return null;
          const freeSources = ws.freeSources || [];
          return html`<fieldset class="bare" aria-describedby="ws-free-src-hint">
            <legend>Coding agents that cost you nothing</legend>
            <p id="ws-free-src-hint" class="hint">
              Tick any CLI you use on a free plan (e.g. Antigravity on a personal Google account) so Free mode can use
              it.
            </p>
            <div class="pg-check-grid">
              ${clis.map(
                (cli) =>
                  html`<label class="pg-check-chip" key=${cli}
                    ><input
                      type="checkbox"
                      checked=${freeSources.includes(cli)}
                      onChange=${(e) => {
                        const next = e.currentTarget.checked
                          ? [...new Set([...freeSources, cli])]
                          : freeSources.filter((x) => x !== cli);
                        setWs({ ...ws, freeSources: next });
                        save({ freeSources: next }, 'Saved.');
                      }}
                    />
                    <span>${cli}</span></label
                  >`
              )}
            </div>
          </fieldset>`;
        })()}
      </section>

      <section class="panel stack" aria-labelledby="ws-sensitive">
        <h2 id="ws-sensitive">Sensitive data</h2>
        <div class="pg-toggle-card">
          <label class="check"
            ><input
              type="checkbox"
              checked=${!!ws.sensitive}
              aria-describedby="ws-sensitive-hint"
              onChange=${(e) => {
                const sensitive = e.currentTarget.checked;
                setWs({ ...ws, sensitive });
                save({ sensitive }, 'Saved.');
              }}
            />
            This workspace holds sensitive data
          </label>
          <p id="ws-sensitive-hint" class="hint">
            Only local models or explicitly allowed sources below run here. Memory stays isolated in project memory.
            Close running sessions after toggling.
          </p>
        </div>
        ${ws.sensitive &&
        (() => {
          const isFreeEndpointId = (src) => {
            const ep = endpoints.find((e) => e.id === src);
            return !!ep && !!freeProviderForEndpoint(ep);
          };
          const sources = [
            ...new Set([
              ...ws.agents.flatMap((aid) => {
                const a = byId.get(aid);
                return a
                  ? (a.cliChain?.length ? a.cliChain : [{ cli: a.preferredCli }]).map((c) => c.endpoint || c.cli)
                  : [];
              }),
              ...(ws.allowedSources || []),
            ]),
          ].filter((src) => src && !isFreeEndpointId(src));
          const allowed = ws.allowedSources || [];
          return (
            sources.length > 0 &&
            html`<fieldset class="bare stack" aria-describedby="ws-allowed-hint">
              <legend>Also allowed here</legend>
              <p id="ws-allowed-hint" class="hint">
                Tick a source only if its provider may see this data. Local models are always allowed; free cloud tiers
                never run here.
              </p>
              <div class="pg-check-grid">
                ${sources.map(
                  (src) =>
                    html`<label class="pg-check-chip" key=${src}
                      ><input
                        type="checkbox"
                        checked=${allowed.includes(src)}
                        onChange=${(e) => {
                          const next = e.currentTarget.checked
                            ? [...new Set([...allowed, src])]
                            : allowed.filter((x) => x !== src);
                          setWs({ ...ws, allowedSources: next });
                          save({ allowedSources: next }, 'Saved.');
                        }}
                      />
                      <span>${src}</span></label
                    >`
                )}
              </div>
            </fieldset>`
          );
        })()}
      </section>
    </div>

    <${WorkspaceV2Panels} ws=${ws} />

    <div class="pg-grid-2 fill-last">
      <${IncomingWebhooks} ws=${ws} />
      <${OutgoingWebhooks} ws=${ws} />
      <${SlashCommands} ws=${ws} />
      <${BotAccounts} ws=${ws} />
    </div>

    <section class="panel danger" aria-labelledby="ws-del">
      <h2 id="ws-del">Delete workspace</h2>
      <p class="hint">Removes the workspace only. Its folders, files and agents stay.</p>
      ${asking
        ? html`<div class="wz-foot">
            <button class="btn" disabled=${deleting} onClick=${() => setAsking(false)}>Cancel</button>
            <button class="btn danger-btn" disabled=${deleting} onClick=${remove}>
              ${deleting ? 'Deleting…' : `Delete ${ws.name}`}
            </button>
          </div>`
        : html`<button class="btn" style="align-self:flex-start" onClick=${() => setAsking(true)}>
            Delete workspace…
          </button>`}
    </section>
  </main>`;
}
