/**
 * @fileoverview What you have read in each channel, kept on the server and shared between tabs.
 */
import { useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api } from '../api.js';
import { reloadOn } from '../events.js';

/** Unread counted from the last 50 messages; that many or more shows as "50+". */
export const UNREAD_CAP = 50;

// Read marks live on the server per user (GET /api/reads), so a channel read on the phone is read on the
// PC too. This cache answers synchronously; `chat:read` (any of the user's devices moved a mark) reloads it.
let marksCache = {};

const marksListeners = new Set();

const marksChanged = () => marksListeners.forEach((fn) => fn());

function loadReads() {
  return api('api/reads').then((r) => {
    if (!r.ok) return;
    marksCache = r.json.data ?? {};
    marksChanged();
    migrateLocalMarks();
  });
}

/** Marks kept per device before 2026-12-01 (`conclavehub-read:<ws>`): sent up once, then dropped. */
function migrateLocalMarks() {
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith('conclavehub-read:')) continue;
    try {
      const ws = key.slice('conclavehub-read:'.length);
      for (const [ch, ts] of Object.entries(JSON.parse(localStorage.getItem(key) || '{}')))
        if (typeof ts === 'number') markRead(ws, ch, ts);
    } catch {
      /* unreadable: drop it */
    }
    localStorage.removeItem(key);
  }
}

let marksReady = null;

// the first load; started on first use, not at import (the login page has no session)

export function startReads() {
  if (!marksReady) {
    marksReady = loadReads();
    reloadOn(['chat:read'], loadReads, 100);
  }
  return marksReady;
}

export function readMarks(wsId) {
  return marksCache[wsId] ?? {};
}

export function markRead(wsId, channel, ts) {
  const marks = (marksCache[wsId] ??= {});
  if ((marks[channel] ?? 0) >= ts) return;
  marks[channel] = ts;
  marksChanged();
  api(`api/workspaces/${encodeURIComponent(wsId)}/reads`, { method: 'PUT', body: { channel, ts } });
}

/** Mark as unread: the mark goes back to just before `ts` (the server allows this one step back). */
export function markUnread(wsId, channel, ts) {
  (marksCache[wsId] ??= {})[channel] = ts - 1;
  marksChanged();
  return api(`api/workspaces/${encodeURIComponent(wsId)}/reads`, {
    method: 'PUT',
    body: { channel, ts, unread: true },
  });
}

/** Re-renders the caller whenever the read marks change (this device or another). */
export function useReadMarks() {
  const [, bump] = useState(0);
  useEffect(() => {
    startReads();
    const fn = () => bump((n) => n + 1);
    marksListeners.add(fn);
    return () => marksListeners.delete(fn);
  }, []);
}
