/**
 * @fileoverview Search everything (Ctrl+K).
 */
import { html, useEffect, useRef, useState } from './vendor/htm-preact-standalone-3.1.1.js';
import { api } from './api.js';
import { BASE, navigate } from './router.js';
import { enc, unwrap } from './settings/shared.js';

const QUICK_ROUTES = [
  { label: 'Home / Workspaces', path: '/home', keywords: 'home workspaces' },
  { label: 'Activity & Approvals', path: '/activity', keywords: 'activity approvals decisions goals' },
  { label: 'Task Board & DAGs', path: '/tasks', keywords: 'tasks board dag kanban' },
  { label: 'Agents', path: '/agents', keywords: 'agents team profiles' },
  { label: 'Skills & Skill Hub', path: '/skills', keywords: 'skills hub workshop' },
  { label: 'Learning & Memory', path: '/learning', keywords: 'learning memory dream diary search' },
  { label: 'Sessions', path: '/sessions', keywords: 'sessions terminals' },
  { label: 'Usage & Quotas', path: '/usage', keywords: 'usage cost quota tokens' },
  {
    label: 'Settings',
    path: '/settings',
    keywords: 'settings cron channels slack telegram mcp hooks privacy voice backups',
  },
];

export function GlobalSearchPalette() {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [results, setResults] = useState(null);
  const [catalog, setCatalog] = useState({ workspaces: [], agents: [], tasks: [] });
  const [activeIdx, setActiveIdx] = useState(0);
  const [canvas, setCanvas] = useState(null);
  const [canvasEvents, setCanvasEvents] = useState(0);
  const inputRef = useRef(null);

  useEffect(() => {
    const onOpenCanvas = (e) => {
      const detail = e?.detail;
      if (!detail?.url) return;
      e.preventDefault();
      setCanvas({ url: detail.url, title: detail.title || 'Live Canvas', workspaceId: detail.workspaceId });
      setCanvasEvents(0);
    };
    window.addEventListener('conclavehub:open-canvas', onOpenCanvas);
    return () => window.removeEventListener('conclavehub:open-canvas', onOpenCanvas);
  }, []);

  useEffect(() => {
    const onMsg = (e) => {
      const d = e?.data;
      if (!d || typeof d !== 'object' || d.type !== 'conclavehub-canvas-action') return;
      if (typeof d.cap !== 'string' || typeof d.action !== 'string') return;
      setCanvasEvents((n) => n + 1);
      void api(`api/html-view/${enc(d.cap)}/action`, {
        method: 'POST',
        body: {
          action: d.action.slice(0, 80),
          payload: d.payload && typeof d.payload === 'object' ? d.payload : {},
          ...(typeof d.workspaceId === 'string' ? { workspaceId: d.workspaceId } : {}),
        },
      }).catch(() => {});
    };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, []);

  useEffect(() => {
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen((v) => !v);
      } else if (e.key === 'Escape') {
        setOpen(false);
        setCanvas(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    if (open) {
      setActiveIdx(0);
      setTimeout(() => inputRef.current?.focus(), 20);
      Promise.all([api('api/workspaces'), api('api/agents'), api('api/tasks')])
        .then(([ws, ag, tk]) => {
          setCatalog({
            workspaces: Array.isArray(unwrap(ws)) ? unwrap(ws) : [],
            agents: Array.isArray(unwrap(ag)) ? unwrap(ag) : [],
            tasks: Array.isArray(unwrap(tk)) ? unwrap(tk) : [],
          });
        })
        .catch(() => {});
    } else {
      setQ('');
      setResults(null);
      setActiveIdx(0);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const trimmed = q.trim();
    if (trimmed.length < 2) {
      setResults(null);
      return;
    }
    const timer = setTimeout(async () => {
      const r = await api(`api/search?q=${enc(trimmed)}&limit=12`);
      if (r.ok) setResults(unwrap(r));
    }, 180);
    return () => clearTimeout(timer);
  }, [open, q]);

  if (!open && !canvas) return null;

  if (!open && canvas) {
    return html`<div
      class="v2-canvas-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label=${canvas.title}
      onClick=${(e) => {
        if (e.target === e.currentTarget) setCanvas(null);
      }}
    >
      <div class="v2-canvas-modal panel">
        <div class="pg-row-between">
          <div class="pg-actions">
            <strong>${canvas.title}</strong>
            <span class="badge">Live Canvas${canvasEvents > 0 ? ` · ${canvasEvents} event(s)` : ''}</span>
          </div>
          <div class="pg-actions">
            <a class="btn small" href=${canvas.url} target="_blank" rel="noopener noreferrer">Open in new tab</a>
            <button type="button" class="btn small" onClick=${() => setCanvas(null)}>Close</button>
          </div>
        </div>
        <iframe
          class="v2-canvas-frame"
          src=${canvas.url}
          sandbox="allow-scripts allow-forms"
          title=${canvas.title}
        ></iframe>
      </div>
    </div>`;
  }

  const ql = q.trim().toLowerCase();
  const matchedPages = QUICK_ROUTES.filter((r) => !ql || r.label.toLowerCase().includes(ql) || r.keywords.includes(ql));
  const matchedWorkspaces = catalog.workspaces
    .filter((w) => !ql || `${w.name || ''} ${w.id} ${w.caseName || ''}`.toLowerCase().includes(ql))
    .slice(0, 5);
  const matchedAgents = catalog.agents
    .filter((a) => !ql || `${a.name || ''} ${a.id} ${a.role || ''}`.toLowerCase().includes(ql))
    .slice(0, 5);
  const matchedTasks = ql
    ? catalog.tasks
        .filter((t) => `${t.title || ''} ${t.brief || ''} ${t.to || ''}`.toLowerCase().includes(ql))
        .slice(0, 5)
    : [];
  const groups = Array.isArray(results?.groups) ? results.groups : [];

  const go = (path) => {
    setOpen(false);
    navigate(path);
  };

  const navItems = [
    ...matchedWorkspaces.map((w) => ({
      key: `ws:${w.id}`,
      badge: 'Workspace',
      title: w.name || w.id,
      sub: w.caseName || w.id,
      run: () => go(`/w/${enc(w.id)}`),
    })),
    ...matchedAgents.map((a) => ({
      key: `ag:${a.id}`,
      badge: 'Agent',
      title: a.name || a.id,
      sub: a.role || a.preferredCli || a.id,
      run: () => go(`/agents?agent=${enc(a.id)}`),
    })),
    ...matchedTasks.map((t) => ({
      key: `tk:${t.id}`,
      badge: `Task · ${t.state}`,
      title: t.title || t.id,
      sub: `Assigned to ${t.to}`,
      run: () => go('/tasks'),
    })),
    ...groups.flatMap((g) =>
      (Array.isArray(g.results) ? g.results.slice(0, 4) : []).map((item, i) => {
        const sid = item.sessionId || item.id;
        return {
          key: `sr:${g.type}:${sid || i}`,
          badge: g.type,
          title: item.title || item.name || item.path || sid,
          sub: (item.snippet || item.workingDir || item.details || '').slice(0, 120),
          run: () => {
            setOpen(false);
            if (sid) location.assign(`${BASE}session/${enc(sid)}`);
          },
        };
      })
    ),
    ...matchedPages.slice(0, 6).map((p) => ({
      key: `pg:${p.path}`,
      badge: 'Page',
      title: p.label,
      sub: p.path,
      run: () => go(p.path),
    })),
  ];

  const safeIdx = navItems.length ? Math.min(activeIdx, navItems.length - 1) : 0;

  const onInputKeyDown = (e) => {
    if (!navItems.length) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIdx((i) => (i + 1) % navItems.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIdx((i) => (i - 1 + navItems.length) % navItems.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      navItems[safeIdx]?.run();
    }
  };

  return html`<div
    class="search-palette"
    role="dialog"
    aria-modal="true"
    aria-label="Global search"
    onClick=${(e) => {
      if (e.target === e.currentTarget) setOpen(false);
    }}
  >
    <div class="search-palette-box panel stack">
      <div class="pg-actions">
        <input
          ref=${inputRef}
          class="grow"
          aria-label="Search workspaces, agents, tasks, sessions, and pages"
          placeholder="Search workspaces, agents, tasks, sessions, or pages… (↑↓ Enter · Esc)"
          value=${q}
          onInput=${(e) => {
            setQ(e.currentTarget.value);
            setActiveIdx(0);
          }}
          onKeyDown=${onInputKeyDown}
        />
        <button type="button" class="btn small" onClick=${() => setOpen(false)}>Close</button>
      </div>
      ${navItems.length === 0
        ? html`<p class="pg-none">No matching workspaces, agents, tasks, sessions, or pages.</p>`
        : html`<ul class="list" role="listbox" aria-label="Search results">
            ${navItems.map(
              (item, idx) =>
                html`<li key=${item.key} role="option" aria-selected=${idx === safeIdx}>
                  <button
                    type="button"
                    class=${'v2-tree-btn' + (idx === safeIdx ? ' active' : '')}
                    onMouseEnter=${() => setActiveIdx(idx)}
                    onClick=${item.run}
                  >
                    <span class="grow">
                      <strong>${item.title}</strong>
                      ${item.sub && html`<span class="meta block">${item.sub}</span>`}
                    </span>
                    <span class="badge">${item.badge}</span>
                  </button>
                </li>`
            )}
          </ul>`}
    </div>
  </div>`;
}
