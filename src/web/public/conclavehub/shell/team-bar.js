/**
 * @fileoverview The bar on the left: workspaces and pages.
 */
import { ActionDot, actionLabel } from '../action-dot.js';
import { html, useEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api } from '../api.js';
import { NAV } from '../nav.js';
import { reloadOn, subscribe } from '../events.js';
import { BASE, link, navigate } from '../router.js';
import { WorkspaceLogo } from '../workspace/workspace-logo.js';
import { useDismiss } from '../page-controls.js';
import { readMarks, useReadMarks } from '../chat/read-marks.js';
import { usePrefs } from '../chat/prefs.js';
import { enc } from '../chat/shared.js';
import { hasUnread } from './nav-badges.js';
import { StopButton } from '../chat/stop-button.js';

/**
 * The workspace bar (after Mattermost's team sidebar): one tile per workspace, the open one marked, a red
 * dot on any other with unread messages, and the emergency stop at the bottom.
 */
const RAIL_SHORT = {
  '/activity': 'Activity',
  '/assistant': 'Assist',
  '/tasks': 'Tasks',
  '/agents': 'Agents',
  '/sessions': 'Sess',
  '/skills': 'Skills',
  '/learning': 'Learn',
  '/usage': 'Usage',
  '/traces': 'Traces',
  '/computers': 'Nodes',
};

function RailLink({ p, label, d, badges, path, short }) {
  const n = badges[p] ?? 0;
  const on = path === p || path.startsWith(p + '/');
  return html`<li key=${p}>
    <a
      class=${'team-nav-item' + (on ? ' on' : '')}
      href=${BASE + p.slice(1)}
      onClick=${link(p)}
      aria-current=${on ? 'page' : undefined}
      aria-label=${actionLabel(label, n)}
      title=${label}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d=${d} /></svg>
      <span class="team-nav-label">${short || label}</span>
      ${n > 0 && html`<${ActionDot} />`}
    </a>
  </li>`;
}

// The rail's workspaces from the last answer, so a page (re)mount draws them at once instead of
// pushing the nav icons down when the request returns. sessionStorage covers a reload of the tab.
const RAIL_KEY = 'conclavehub:rail-workspaces';

let railCache = null;

export function cachedRail() {
  if (railCache) return railCache;
  try {
    railCache = JSON.parse(sessionStorage.getItem(RAIL_KEY) || 'null');
  } catch {
    /* blocked storage: no cache */
  }
  return railCache;
}

function rememberRail(list) {
  railCache = list;
  try {
    // Ids and names only: an uploaded logo can be a large data URL.
    sessionStorage.setItem(RAIL_KEY, JSON.stringify(list.map(({ id, name }) => ({ id, name }))));
  } catch {
    /* blocked or full storage */
  }
}

export function TeamBar({ id, path = '', admin = true, badges = {} }) {
  useReadMarks();
  const prefs = usePrefs();
  const [list, setList] = useState(cachedRail);
  const [moreOpen, setMoreOpen] = useState(false);
  const [morePos, setMorePos] = useState({ top: 120, left: 72 });
  const moreRef = useRef(null);
  useDismiss(moreOpen, moreRef, () => setMoreOpen(false));
  const [wsOpen, setWsOpen] = useState(false);
  const [wsPos, setWsPos] = useState({ top: 48, left: 72 });
  const [wsQuery, setWsQuery] = useState('');
  const wsRef = useRef(null);
  const wsSearchRef = useRef(null);
  useDismiss(wsOpen, wsRef, () => setWsOpen(false));
  const railRef = useRef(null);
  const [railHeight, setRailHeight] = useState(() =>
    typeof window !== 'undefined' ? Math.max(320, window.innerHeight - 48) : 720
  );
  useEffect(() => {
    const el = railRef.current;
    if (!el) return;
    const measure = () => {
      if (el.clientHeight > 0) setRailHeight(el.clientHeight);
    };
    measure();
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);
  const [mentions, setMentions] = useState({}); // workspace -> mentions of me since my read marks
  const [last, setLast] = useState({}); // workspace -> { channel -> newest message ts }
  useEffect(() => {
    let live = true;
    const load = () =>
      api('api/workspaces').then((r) => {
        if (!r.ok || !live) return;
        setList(r.json.data);
        rememberRail(r.json.data);
        for (const w of r.json.data)
          api(`api/workspaces/${enc(w.id)}/channels`).then(
            (c) => c.ok && live && setLast((x) => ({ ...x, [w.id]: c.json.data.lastTs ?? {} }))
          );
      });
    void load();
    const offList = reloadOn(['data:workspaces'], load);
    // Mention counts come from the server (it holds the read marks); asked again, at most every 2 s, after
    // a message or a read anywhere.
    let timer = null;
    const counts = () => {
      clearTimeout(timer);
      timer = setTimeout(() => api('api/mentions').then((r) => r.ok && live && setMentions(r.json.data)), 2000);
    };
    api('api/mentions').then((r) => r.ok && live && setMentions(r.json.data));
    const off = subscribe('chat:message', ({ workspace, message: m }) => {
      counts();
      setLast((x) => {
        const ws = x[workspace] ?? {};
        return m.ts > (ws[m.channel] ?? 0) ? { ...x, [workspace]: { ...ws, [m.channel]: m.ts } } : x;
      });
    });
    const offRead = subscribe('chat:read', counts);
    const updateLogo = ({ detail }) =>
      setList((current) => current?.map((ws) => (ws.id === detail.id ? { ...ws, logo: detail.logo } : ws)) ?? current);
    window.addEventListener('conclavehub:workspace-logo', updateLogo);
    return () => {
      window.removeEventListener('conclavehub:workspace-logo', updateLogo);
      live = false;
      clearTimeout(timer);
      off();
      offRead();
      offList();
    };
  }, []);
  // The person's own order (dragged), then the rest as the server lists them.
  const order = prefs?.teamOrder ?? [];
  const rank = (w) => (order.includes(w.id) ? order.indexOf(w.id) : order.length);
  const shown = [...(list ?? (id ? [{ id, name: id }] : []))].sort((a, b) => rank(a) - rank(b));
  const activeWs = shown.find((w) => w.id === id) || shown[0] || null;
  const otherWorkspaces = shown.filter((w) => w.id !== activeWs?.id);
  const otherMentions = otherWorkspaces.reduce((n, w) => n + (mentions[w.id] ?? 0), 0);
  const otherUnread = otherWorkspaces.some((w) => hasUnread(last[w.id], readMarks(w.id)));
  const allNav = NAV.filter(([p]) => p !== '/settings');
  const topWsHeight = shown.length <= 2 ? Math.max(1, shown.length) * 52 + 52 : 108;
  const reservedHeight = topWsHeight + (admin ? 142 : 88);
  const navSlots = Math.max(1, Math.floor((railHeight - reservedHeight) / 46));
  const primaryNav = navSlots >= allNav.length ? allNav : allNav.slice(0, Math.max(1, navSlots - 1));
  const more = navSlots >= allNav.length ? [] : allNav.slice(Math.max(1, navSlots - 1));
  const moreWaiting = more.reduce((n, [p]) => n + (badges[p] ?? 0), 0);
  const filteredWs = wsQuery.trim()
    ? shown.filter((w) => (w.name || w.id).toLowerCase().includes(wsQuery.trim().toLowerCase()))
    : shown;
  // Ctrl+Alt+↑/↓: the workspace above / below in the bar.
  const shownRef = useRef(shown);
  shownRef.current = shown;
  useEffect(() => {
    const key = (e) => {
      if (!(e.ctrlKey && e.altKey) || !['ArrowUp', 'ArrowDown'].includes(e.key)) return;
      const ws = shownRef.current;
      if (!ws.length) return;
      e.preventDefault();
      const i = ws.findIndex((w) => w.id === id);
      const next = ws[(i + (e.key === 'ArrowUp' ? -1 : 1) + ws.length) % ws.length];
      navigate(`/w/${enc(next.id)}`);
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [id]);
  const waiting =
    (badges['/activity'] ?? 0) + Object.entries(mentions).reduce((n, [w, k]) => n + (w === id ? 0 : k), 0);
  useEffect(() => {
    const base = document.title.replace(/^\(\d+\) /, '');
    document.title = waiting ? `(${waiting}) ${base}` : base;
  }, [waiting]);
  return html`<nav class="team-bar" ref=${railRef} aria-label="Workspaces">
    ${shown.length <= 2
      ? html`<ul>
            ${shown.map((w) => {
              const unread = w.id !== id && hasUnread(last[w.id], readMarks(w.id));
              const n = w.id === id ? 0 : (mentions[w.id] ?? 0);
              return html`<li key=${w.id}>
                <a
                  class=${'team-tile' + (w.id === id ? ' on' : '')}
                  href=${`${BASE}w/${enc(w.id)}`}
                  onClick=${link(`/w/${enc(w.id)}`)}
                  aria-current=${w.id === id ? 'page' : undefined}
                  aria-label=${w.name + (n ? `, ${n} mentions` : unread ? ', unread messages' : '')}
                  title=${w.name}
                >
                  <${WorkspaceLogo} ws=${w} variant="rail" />
                  ${n > 0
                    ? html`<span class="team-count" aria-hidden="true">${n > 99 ? '99+' : n}</span>`
                    : unread && html`<span class="team-dot" aria-hidden="true"></span>`}
                </a>
              </li>`;
            })}
          </ul>
          <a
            class="team-add"
            href=${BASE + 'home'}
            onClick=${link('/home')}
            title="All workspaces"
            aria-label="All workspaces"
          >
            +
          </a>`
      : html`<div class="team-ws-stack">
          ${activeWs &&
          html`<a
            class=${'team-tile' + (activeWs.id === id ? ' on' : '')}
            href=${`${BASE}w/${enc(activeWs.id)}`}
            onClick=${link(`/w/${enc(activeWs.id)}`)}
            aria-current=${activeWs.id === id ? 'page' : undefined}
            aria-label=${activeWs.name}
            title=${activeWs.name}
          >
            <${WorkspaceLogo} ws=${activeWs} variant="rail" />
          </a>`}
          <div class="team-ws-wrap" ref=${wsRef}>
            <button
              type="button"
              class=${'team-folder-btn' + (wsOpen ? ' on' : '')}
              aria-haspopup="menu"
              aria-expanded=${wsOpen}
              aria-label=${`Other workspaces (${otherWorkspaces.length})`}
              title=${`All workspaces (${shown.length})`}
              onClick=${(e) => {
                if (!wsOpen) {
                  const r = e.currentTarget.getBoundingClientRect();
                  setWsPos({ top: Math.max(8, Math.min(r.top, window.innerHeight - 380)), left: r.right + 8 });
                  setWsQuery('');
                  setTimeout(() => wsSearchRef.current?.focus(), 20);
                }
                setWsOpen(!wsOpen);
              }}
            >
              <span class="team-folder-grid" aria-hidden="true">
                ${otherWorkspaces.slice(0, 4).map((w) => html`<${WorkspaceLogo} key=${w.id} ws=${w} variant="mini" />`)}
              </span>
              ${otherMentions > 0
                ? html`<span class="team-count" aria-hidden="true">${otherMentions > 99 ? '99+' : otherMentions}</span>`
                : otherUnread && html`<span class="team-dot" aria-hidden="true"></span>`}
            </button>
            ${wsOpen &&
            html`<div
              class="pop team-ws-pop is-fixed"
              role="menu"
              aria-label="Workspaces"
              style=${{ top: `${wsPos.top}px`, left: `${wsPos.left}px` }}
            >
              <div class="team-ws-head">
                <strong>Workspaces</strong>
                <span class="badge">${shown.length}</span>
              </div>
              ${shown.length > 4 &&
              html`<input
                ref=${wsSearchRef}
                type="search"
                class="team-ws-search"
                placeholder="Filter workspaces…"
                aria-label="Filter workspaces"
                value=${wsQuery}
                onInput=${(e) => setWsQuery(e.currentTarget.value)}
              />`}
              <div class="team-ws-list">
                ${filteredWs.length === 0
                  ? html`<p class="meta">No workspaces match.</p>`
                  : filteredWs.map((w) => {
                      const unread = w.id !== id && hasUnread(last[w.id], readMarks(w.id));
                      const n = w.id === id ? 0 : (mentions[w.id] ?? 0);
                      const on = w.id === id;
                      return html`<a
                        key=${w.id}
                        role="menuitem"
                        class=${'team-ws-item' + (on ? ' on' : '')}
                        href=${`${BASE}w/${enc(w.id)}`}
                        onClick=${(e) => {
                          setWsOpen(false);
                          link(`/w/${enc(w.id)}`)(e);
                        }}
                      >
                        <${WorkspaceLogo} ws=${w} variant="side" />
                        <span class="team-ws-name">${w.name}</span>
                        ${n > 0
                          ? html`<span class="badge">${n > 99 ? '99+' : n}</span>`
                          : unread
                            ? html`<span class="team-ws-unread" aria-label="Unread"></span>`
                            : on && html`<span class="meta">Active</span>`}
                      </a>`;
                    })}
              </div>
              <div class="team-ws-foot">
                <a
                  role="menuitem"
                  class="team-ws-item"
                  href=${BASE + 'home'}
                  onClick=${(e) => {
                    setWsOpen(false);
                    link('/home')(e);
                  }}
                >
                  <span class="team-ws-plus" aria-hidden="true">+</span>
                  <span>All / New workspace</span>
                </a>
              </div>
            </div>`}
          </div>
        </div>`}
    ${admin &&
    html`<ul class="team-nav" aria-label="ConclaveHub">
      ${primaryNav.map(
        ([p, label, d]) =>
          html`<${RailLink}
            key=${p}
            p=${p}
            label=${label}
            short=${RAIL_SHORT[p]}
            d=${d}
            badges=${badges}
            path=${path}
          />`
      )}
      ${more.length > 0 &&
      html`<li class="team-more-wrap" ref=${moreRef}>
        <button
          type="button"
          class=${'team-nav-item' +
          (moreOpen || more.some(([p]) => path === p || path.startsWith(p + '/')) ? ' on' : '')}
          aria-haspopup="menu"
          aria-expanded=${moreOpen}
          aria-label=${actionLabel('More tools', moreWaiting)}
          title=${actionLabel('More tools', moreWaiting)}
          onClick=${(e) => {
            if (!moreOpen) {
              const r = e.currentTarget.getBoundingClientRect();
              setMorePos({ top: Math.min(r.top, window.innerHeight - 240), left: r.right + 8 });
            }
            setMoreOpen(!moreOpen);
          }}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="5" cy="12" r="1.5" />
            <circle cx="12" cy="12" r="1.5" />
            <circle cx="19" cy="12" r="1.5" />
          </svg>
          <span class="team-nav-label">More</span>
          ${moreWaiting > 0 && html`<${ActionDot} />`}
        </button>
        ${moreOpen &&
        html`<div
          class="pop team-more-pop is-fixed"
          role="menu"
          aria-label="More tools"
          style=${{ top: `${morePos.top}px`, left: `${morePos.left}px` }}
        >
          ${more.map(
            ([p, label, d]) =>
              html`<a
                key=${p}
                role="menuitem"
                aria-label=${actionLabel(label, badges[p])}
                class=${path === p || path.startsWith(p + '/') ? 'on' : ''}
                href=${BASE + p.slice(1)}
                onClick=${(e) => {
                  setMoreOpen(false);
                  link(p)(e);
                }}
              >
                <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d=${d} /></svg>
                <span>${label}</span> ${badges[p] > 0 && html`<${ActionDot} />`}
              </a>`
          )}
        </div>`}
      </li>`}
    </ul>`}
    <span class="spacer"></span>
    ${(() => {
      const s = NAV.find(([p]) => p === '/settings');
      return s
        ? html`<ul class="team-nav team-nav-bottom" aria-label="Settings">
            <${RailLink} p=${s[0]} label=${s[1]} short="Settings" d=${s[2]} badges=${badges} path=${path} />
          </ul>`
        : null;
    })()}
    ${admin && html`<${StopButton} />`}
  </nav>`;
}
