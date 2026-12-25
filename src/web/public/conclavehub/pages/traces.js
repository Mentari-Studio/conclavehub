/**
 * @fileoverview Flight Recorder Trace Viewer page (`/traces`).
 * Lists recorded runs and renders a chronological, phase-filterable timeline with
 * JSON bundle export for smoke-test debugging.
 */
import { reloadOn } from '../events.js';
import { html, useEffect, useMemo, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api } from '../api.js';
import { uiConfirm } from '../modal.js';
import { ActionStatus, Empty, PageHead, actionRequest, usePageAction, ListSearch } from '../page-controls.js';
import { Pager } from '../settings-ui.js';
import { BASE } from '../router.js';

const PHASES = ['all', 'ingress', 'routing', 'launch', 'sop', 'delegation', 'runtime', 'finish', 'errors'];

const unwrap = (r) => (r?.ok ? (r.json?.data ?? r.json) : null);

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${d.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })}.${ms}`;
}

function fmtAgo(ts) {
  if (!ts) return '';
  const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diff < 5) return 'just now';
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

function fmtDelta(ms) {
  if (!ms || ms < 0) return '+0ms';
  if (ms < 1000) return `+${Math.round(ms)}ms`;
  if (ms < 60_000) return `+${(ms / 1000).toFixed(1)}s`;
  return `+${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
}

const PAGE = 8;

export function TracesPage() {
  const [traces, setTraces] = useState(null);
  const [selectedId, setSelectedId] = useState('');
  const [events, setEvents] = useState(null);
  const [query, setQuery] = useState('');
  const [phaseFilter, setPhaseFilter] = useState('all');
  const [loadingList, setLoadingList] = useState(false);
  const [loadingEvents, setLoadingEvents] = useState(false);
  const [copied, setCopied] = useState(false);
  const action = usePageAction();

  const loadTraces = async (keepSelection = true, quiet = false) => {
    setLoadingList(!quiet);
    try {
      const r = await api('api/traces?limit=80');
      const list = unwrap(r) ?? [];
      setTraces(list);
      if (!keepSelection || (!selectedId && list.length > 0)) {
        setSelectedId(list[0]?.traceId || '');
      } else if (selectedId && !list.some((t) => t.traceId === selectedId)) {
        setSelectedId(list[0]?.traceId || '');
      }
    } finally {
      setLoadingList(false);
    }
  };

  useEffect(() => {
    void loadTraces(false);
  }, []);
  const latest = useRef(loadTraces);
  latest.current = loadTraces;
  useEffect(() => reloadOn(['agent:task', 'chat:message'], () => latest.current(true, true), 3000), []);

  const shownFor = useRef('');
  const selectedCount = traces?.find((t) => t.traceId === selectedId)?.eventCount;
  useEffect(() => {
    if (!selectedId) {
      setEvents(null);
      return;
    }
    let cancelled = false;
    setLoadingEvents(shownFor.current !== selectedId); // new events of the same trace come in without a flash
    shownFor.current = selectedId;
    api(`api/traces/${encodeURIComponent(selectedId)}`)
      .then((r) => {
        if (cancelled) return;
        const payload = unwrap(r);
        setEvents(Array.isArray(payload?.events) ? payload.events : []);
      })
      .finally(() => {
        if (!cancelled) setLoadingEvents(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId, selectedCount]);

  const filteredTraces = useMemo(() => {
    if (!Array.isArray(traces)) return [];
    const q = query.trim().toLowerCase();
    if (!q) return traces;
    return traces.filter(
      (t) =>
        t.traceId.toLowerCase().includes(q) ||
        (t.firstSummary || '').toLowerCase().includes(q) ||
        (t.lastSummary || '').toLowerCase().includes(q)
    );
  }, [traces, query]);

  const filteredEvents = useMemo(() => {
    if (!Array.isArray(events)) return [];
    if (phaseFilter === 'all') return events;
    if (phaseFilter === 'errors') return events.filter((e) => e.level === 'error' || e.level === 'warn');
    return events.filter((e) => e.phase === phaseFilter);
  }, [events, phaseFilter]);

  const [listPage, setListPage] = useState(0);
  const [eventPage, setEventPage] = useState(0);
  useEffect(() => setListPage(0), [query]);
  useEffect(() => setEventPage(0), [selectedId, phaseFilter]);
  const cut = (list, page) => {
    const pages = Math.ceil(list.length / PAGE);
    const at = Math.min(page, Math.max(0, pages - 1));
    return { at, pages, shown: list.slice(at * PAGE, (at + 1) * PAGE) };
  };
  const list = cut(filteredTraces, listPage);
  const timeline = cut(filteredEvents, eventPage);

  const t0 = Array.isArray(events) && events.length > 0 ? events[0].ts : 0;

  const copyBundle = () =>
    action.run('Copying debug bundle…', async () => {
      const r = await api(`api/traces/${encodeURIComponent(selectedId)}/dump`);
      if (!r.ok) throw new Error('Could not build trace bundle.');
      await navigator.clipboard.writeText(JSON.stringify(r.json, null, 2));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
      return 'Copied trace bundle JSON to clipboard.';
    });

  const removeTrace = async () => {
    if (!selectedId) return;
    const ok = await uiConfirm(`Delete trace "${selectedId}" from disk?`, {
      title: 'Delete trace?',
      confirmText: 'Delete',
      danger: true,
    });
    if (!ok) return;
    void action.run('Deleting trace…', async () => {
      await actionRequest(`api/traces/${encodeURIComponent(selectedId)}`, { method: 'DELETE' }, 'Could not delete.');
      setSelectedId('');
      await loadTraces(false);
      return 'Trace deleted.';
    });
  };

  return html`<main class="page wide">
    <${PageHead}
      title="Traces"
      lead="Flight recorder timeline from user prompt through routing, launch, delegation, and completion."
    >
      <button
        type="button"
        class=${'btn refresh-btn inline-row' + (loadingList ? ' is-spinning' : '')}
        disabled=${loadingList}
        onClick=${() => void loadTraces(true)}
      >
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M21 12a9 9 0 1 1-2.64-6.36" stroke-linecap="round" />
          <path d="M21 3v6h-6" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
        <span>${loadingList ? 'Refreshing…' : 'Refresh'}</span>
      </button>
    <//>
    <${ActionStatus} action=${action} />

    ${traces === null
      ? html`<div class="pg-box"><p class="meta">Loading recorded traces…</p></div>`
      : traces.length === 0
        ? html`<${Empty} title="No traces recorded yet">
            Send a message or run a task to capture end-to-end flight recorder events.
          <//>`
        : html`<div class="traces-layout">
            <aside class="pg-box stack traces-sidebar" aria-label="Recorded runs">
              <${ListSearch} label="Search traces" value=${query} onInput=${(e) => setQuery(e.currentTarget.value)} />
              <ul class="plain trace-list">
                ${list.shown.map((t) => {
                  const active = t.traceId === selectedId;
                  return html`<li key=${t.traceId}>
                    <button
                      type="button"
                      class=${'trace-list-item' + (active ? ' is-active' : '')}
                      aria-current=${active ? 'true' : undefined}
                      onClick=${() => setSelectedId(t.traceId)}
                    >
                      <div class="pg-row-between">
                        <strong class="mono trace-id-label">${t.traceId}</strong>
                        <span class="meta">${fmtAgo(t.updatedAt)}</span>
                      </div>
                      <span class="trace-list-summary">${t.firstSummary || t.lastSummary}</span>
                      <div class="trace-list-badges">
                        <span class="badge">${t.eventCount} events</span>
                        ${t.errorCount > 0 && html`<span class="badge bad">${t.errorCount} err</span>`}
                        ${t.warnCount > 0 && html`<span class="badge warn">${t.warnCount} warn</span>`}
                      </div>
                    </button>
                  </li>`;
                })}
              </ul>
              <${Pager} page=${list.at} pages=${list.pages} onPage=${setListPage} />
            </aside>

            <section class="pg-box stack traces-detail" aria-label="Trace timeline">
              ${!selectedId
                ? html`<p class="meta">Select a trace on the left to inspect its timeline.</p>`
                : html`<div class="pg-row-between">
                      <div>
                        <h2 class="mono">${selectedId}</h2>
                        <p class="meta">
                          ${Array.isArray(events) ? `${events.length} recorded events` : 'Loading events…'}
                        </p>
                      </div>
                      <div class="pg-actions">
                        <button type="button" class="btn small" disabled=${!!action.busy} onClick=${copyBundle}>
                          ${copied ? 'Copied!' : 'Copy JSON'}
                        </button>
                        <a
                          class="btn small primary"
                          href=${`${BASE}api/traces/${encodeURIComponent(selectedId)}/dump?download=1`}
                          download=${`trace-${selectedId}.json`}
                        >
                          Download Bundle
                        </a>
                        <button type="button" class="btn small" disabled=${!!action.busy} onClick=${removeTrace}>
                          Delete
                        </button>
                      </div>
                    </div>

                    <div class="trace-phase-filters" role="group" aria-label="Filter by phase">
                      ${PHASES.map(
                        (p) =>
                          html`<button
                            key=${p}
                            type="button"
                            class=${'btn small' + (phaseFilter === p ? ' primary' : '')}
                            onClick=${() => setPhaseFilter(p)}
                          >
                            ${p}
                          </button>`
                      )}
                    </div>

                    ${loadingEvents
                      ? html`<p class="meta">Loading timeline…</p>`
                      : filteredEvents.length === 0
                        ? html`<p class="meta">No events match the selected phase filter.</p>`
                        : html`<ol class="plain trace-timeline">
                              ${timeline.shown.map(
                                (ev, i) =>
                                  html`<li
                                    key=${`${ev.ts}-${i}`}
                                    class=${'trace-event' +
                                    (ev.level === 'error' ? ' is-error' : ev.level === 'warn' ? ' is-warn' : '')}
                                  >
                                    <div class="trace-event-head">
                                      <span class="mono trace-time">${fmtTime(ev.ts)}</span>
                                      <span class="meta mono">${fmtDelta(ev.ts - t0)}</span>
                                      <span class=${`badge trace-phase trace-phase-${ev.phase}`}>${ev.phase}</span>
                                      <strong class="mono trace-kind">${ev.kind}</strong>
                                      ${ev.agentId && html`<span class="badge">${ev.agentId}</span>`}
                                    </div>
                                    <div class="trace-event-summary">${ev.summary}</div>
                                    ${ev.data &&
                                    Object.keys(ev.data).length > 0 &&
                                    html`<details class="trace-event-data">
                                      <summary class="meta">Payload</summary>
                                      <pre class="mono">${JSON.stringify(ev.data, null, 2)}</pre>
                                    </details>`}
                                  </li>`
                              )}
                            </ol>
                            <${Pager} page=${timeline.at} pages=${timeline.pages} onPage=${setEventPage} />`}`}
            </section>
          </div>`}
  </main>`;
}
