/**
 * @fileoverview Your chat choices (favourites, muted channels, sections), shared by all parts of the page.
 */
import { useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api } from '../api.js';
import { refreshNotifyPrefs } from '../notify.js';
import { reloadOn } from '../events.js';

/** The user's prefs (status, rail order), per user on the server; loaded once, shared by every component. */
export let prefsCache = null;

let prefsLoad = null;

const prefsListeners = new Set();

const prefsChanged = () => prefsListeners.forEach((fn) => fn());

const loadPrefs = () =>
  api('api/me/prefs').then((r) => {
    if (!r.ok) return;
    prefsCache = r.json.data;
    prefsChanged();
    refreshNotifyPrefs();
  });

export function usePrefs() {
  const [, tick] = useState(0);
  useEffect(() => {
    const fn = () => tick((n) => n + 1);
    prefsListeners.add(fn);
    if (!prefsLoad) {
      prefsLoad = loadPrefs();
      reloadOn(['data:me'], loadPrefs); // changed on another device or tab
    }
    return () => prefsListeners.delete(fn);
  }, []);
  return prefsCache;
}

export function setPrefs(patch) {
  prefsCache = { ...(prefsCache ?? {}), ...patch };
  prefsChanged();
  refreshNotifyPrefs();
}
