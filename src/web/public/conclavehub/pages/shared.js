/**
 * @fileoverview Helpers every page uses: loading data (useApi), the agent list, relative times, tabs in the address bar.
 */
import { html, useEffect, useLayoutEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api, errorText } from '../api.js';

export const enc = encodeURIComponent;

export const data = (r) => (r.ok ? (r.json?.data ?? r.json) : null);

export const ago = (ts) => {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 7 * 86400) return `${Math.round(s / 86400)} d ago`;
  return new Date(ts).toLocaleDateString();
};

/** Loads `path` once (and again on `deps`), returns [value, reload]. null while loading; no path = nothing loads. */
export function useApi(path, deps = []) {
  const [v, setV] = useState(null);
  const load = async () => {
    if (!path) return;
    try {
      const r = await api(path);
      if (!r.ok || r.json?.success === false) throw new Error(errorText(r, 'Could not load.'));
      const value = data(r) ?? [];
      setV(value);
      return value;
    } catch (err) {
      setV({ error: err.message });
    }
  };
  useEffect(() => {
    load();
  }, deps);
  return [v, load];
}

export const PRIORITY_PATH = '/settings?tab=' + encodeURIComponent('Model priority');

export function useQueryTab(param, fallback, allowed) {
  const read = () => {
    const v = new URLSearchParams(location.search).get(param);
    if (!v) return fallback;
    if (!allowed) return v;
    // `?tab=memory` and `?tab=Memory` are the same tab; anything else falls back.
    return allowed.find((a) => a.toLowerCase() === v.toLowerCase()) ?? fallback;
  };
  const [val, setVal] = useState(read);
  // Sync before paint so the initial normalization cannot overwrite a quick selection.
  useLayoutEffect(() => {
    const u = new URL(location.href);
    const raw = u.searchParams.getAll(param);
    const want = !val || val === fallback ? [] : [val];
    if (raw.length === want.length && raw.every((r, i) => r === want[i])) return;
    u.searchParams.delete(param);
    if (want.length) u.searchParams.set(param, val);
    history.replaceState(null, '', u.pathname + u.search);
  }, [param, fallback, val]);
  // A link to another tab of the page that is already open.
  useLayoutEffect(() => setVal(read()), [location.search]);
  return [val, setVal];
}

export function useAgents() {
  const [list, reload] = useApi('api/agents');
  const arr = Array.isArray(list) ? list : [];
  return [arr, new Map(arr.map((a) => [a.id, a])), reload, list];
}

export const who = (agents, id) => (id === 'human' || !id ? 'you' : (agents.get(id)?.name ?? id));

export function Tabs({ tabs, tab, setTab, label }) {
  return html`<div class="pg-tabs" role="tablist" aria-label=${label}>
    ${tabs.map(
      (t) =>
        html`<button
          key=${t}
          role="tab"
          aria-selected=${t === tab}
          class=${t === tab ? 'on' : ''}
          onClick=${() => setTab(t)}
        >
          ${t}
        </button>`
    )}
  </div>`;
}

export function SideNav({ label, title, action, children }) {
  return html`<nav class="pg-nav" aria-label=${label}>
    <div class="pg-nav-head">
      <p class="pg-nav-title">${title}</p>
      ${action}
    </div>
    ${children}
  </nav>`;
}
