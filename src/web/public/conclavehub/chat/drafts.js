/**
 * @fileoverview Unsent text and small choices, kept in the browser.
 */
import { api } from '../api.js';
import { prefsCache, setPrefs } from './prefs.js';

export const DRAFT_PREFIX = 'conclavehub-draft:';

export const SIDEBAR0 = { favs: [], muted: [], left: [], categories: [], sort: 'manual', order: [], collapsed: [] };

export const UNREADS_KEY = 'conclavehub-unreads-only';

export function localDraft(key) {
  try {
    return localStorage.getItem(DRAFT_PREFIX + key) || '';
  } catch {
    return '';
  }
}

/** Saves one draft for the user on the server (Drafts follow the user, like Mattermost). */
export function saveDraft(key, text) {
  const drafts = { ...(prefsCache?.drafts ?? {}) };
  if (text.trim()) drafts[key] = { text, at: Date.now() };
  else delete drafts[key];
  setPrefs({ drafts });
  return api('api/me/drafts', { method: 'PUT', body: { key, text } });
}

export const CTRL_ENTER_KEY = 'conclavehub-ctrl-enter';

export const FMT_BAR_KEY = 'conclavehub-fmt-bar';

export const lsGet = (k) => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};

export const lsSet = (k, v) => {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* storage blocked: this page only */
  }
};
