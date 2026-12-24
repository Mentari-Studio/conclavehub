/**
 * @fileoverview Saved messages and sidebar order of the signed-in person.
 */
import { prefsCache, setPrefs, usePrefs } from './prefs.js';
import { SIDEBAR0 } from './drafts.js';
import { api, errorText } from '../api.js';
import { useEffect } from '../vendor/htm-preact-standalone-3.1.1.js';
import { savedRef } from './views.js';

/** Reads and saves them; both follow the person across devices. */
export function useSidebarPrefs({ id, toast }) {
  const prefs = usePrefs();
  const saved = prefs?.saved?.[id] ?? [];
  // The sidebar follows the user (C4): favorites, muted, left, categories, sort, folded sections.
  const sb = { ...SIDEBAR0, ...(prefs?.sidebar?.[id] ?? {}) };
  const favs = sb.favs;
  const putSb = (patch) => {
    const next = { ...SIDEBAR0, ...(prefsCache?.sidebar?.[id] ?? {}), ...patch };
    setPrefs({ sidebar: { ...(prefsCache?.sidebar ?? {}), [id]: next } });
    return api('api/me/sidebar', { method: 'PUT', body: { ws: id, sidebar: next } }).then(
      (r) => r.ok || toast(errorText(r, 'Could not save the sidebar.'))
    );
  };
  const toggleFav = (x) => putSb({ favs: favs.includes(x) ? favs.filter((f) => f !== x) : [...favs, x] });
  // Favorites kept per device before 2026-12-02: merged once.
  useEffect(() => {
    if (!prefs) return;
    try {
      const key = 'conclavehub-fav:' + id;
      const local = JSON.parse(localStorage.getItem(key) || '[]');
      localStorage.removeItem(key);
      const add = local.filter((x) => typeof x === 'string' && !favs.includes(x));
      if (add.length) putSb({ favs: [...favs, ...add] });
    } catch {
      /* storage blocked */
    }
  }, [!!prefs, id]);
  return { prefs, saved, sb, favs, putSb, toggleFav };
}

/** Saves the list of kept messages; merges the list an old version kept on this device once. */
export function useSavedMessages({ id, prefs, saved }) {
  const putSaved = (list) => {
    setPrefs({ saved: { ...(prefsCache?.saved ?? {}), [id]: list } });
    return api('api/me/saved', { method: 'PUT', body: { ws: id, items: list } });
  };
  // Saved messages kept per device before 2026-12-02: merged into the user's list once, then dropped.
  useEffect(() => {
    if (!prefs) return;
    const key = 'conclavehub-saved:' + id;
    let local = [];
    try {
      local = JSON.parse(localStorage.getItem(key) || '[]');
      localStorage.removeItem(key);
    } catch {
      return;
    }
    const known = new Set(saved.map((x) => x.id));
    const add = local.filter((x) => x?.id && !known.has(x.id)).map(savedRef);
    if (add.length) putSaved([...saved, ...add].slice(0, 200));
  }, [!!prefs, id]);
  return putSaved;
}
