/**
 * @fileoverview Helpers for workspace pages: recently opened workspaces, folder names, loading.
 */
import { useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api } from '../api.js';
import { reloadOn } from '../events.js';

/** When this device last opened a workspace's chat ("opened 12 min ago"), kept per device. */
export function noteOpened(wsId) {
  try {
    localStorage.setItem('conclavehub-opened:' + wsId, String(Date.now()));
  } catch {
    /* storage blocked */
  }
}

export function opened(wsId) {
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

export const list = (r) => (Array.isArray(r.json) ? r.json : (r.json?.data ?? []));

export function useData(admin = true) {
  const [d, setD] = useState({ agents: [], cases: [], org: { nodes: {} }, endpoints: [], ready: false });
  useEffect(() => {
    // A member (multi-user) has none of these: their home is the workspaces they are in.
    if (!admin) return setD((x) => ({ ...x, ready: true }));
    const load = () =>
      Promise.all([api('api/agents'), api('api/cases'), api('api/org'), api('api/model-endpoints')]).then(
        ([a, c, o, e]) =>
          setD((old) => ({
            agents: a.ok ? list(a) : old.agents,
            cases: c.ok ? list(c) : old.cases,
            org: o.ok ? o.json.data : old.org,
            endpoints: e.ok ? list(e) : old.endpoints,
            ready: true,
          }))
      );
    void load();
    return reloadOn(['data:agents', 'data:cases', 'data:org', 'data:model-endpoints'], load);
  }, []);
  return d;
}
