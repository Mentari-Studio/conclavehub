/** @fileoverview ConclaveHub live events: one EventSource with Last-Event-ID replay, exponential backoff, and online wakeup. */

import { api } from './api.js';

const listeners = new Map(); // name -> Set<fn>
const handlers = new Map(); // name -> the one EventSource listener for it
const random = crypto.getRandomValues(new Uint8Array(16));
random[6] = (random[6] & 0x0f) | 0x40;
random[8] = (random[8] & 0x3f) | 0x80;
const hex = Array.from(random, (byte) => byte.toString(16).padStart(2, '0')).join('');
export const eventClientId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
const connectionListeners = new Set();
const resyncers = new Set();
/** Calls fn when live events may have been missed: the stream came back, or the server dropped some for a slow tab. */
export function onResync(fn) {
  resyncers.add(fn);
  return () => resyncers.delete(fn);
}
const resync = () => {
  for (const fn of resyncers) fn();
};

/** Changes that arrive as an event of their own, on top of `data:<area>` (a write to /api/<area>/…, by anyone). */
const EXTRA_EVENTS = [
  [/^api\/tasks/, ['agent:task', 'data:workspaces', 'data:cases']],
  [/^api\/approvals/, ['approval:pending', 'approval:resolved']],
  [/^api\/agents\/(usage|quota)/, ['agent:usage']],
  [/^api\/agents\/(learned|own-skills|[^/]+\/(skills|insights|graph|memory))/, ['agent:skillLearned', 'agent:task']],
  [/^api\/(history\/)?sessions/, ['session:created', 'session:deleted', 'session:exit']],
  [/^api\/cron/, ['cron:jobsChanged', 'cron:jobDeleted', 'cron:runCreated', 'cron:runUpdated']],
  [/^api\/webviews/, ['webview:changed']],
  [/^api\/tunnel/, ['tunnel:started', 'tunnel:stopped']],
];
/** The events that change what this path returns. */
export const liveEvents = (path) => {
  const area = /^api\/([\w-]+)/.exec(path ?? '')?.[1];
  return area ? [`data:${area}`, ...EXTRA_EVENTS.filter(([re]) => re.test(path)).flatMap(([, names]) => names)] : [];
};

/**
 * Runs `load` again when one of these events arrives or events were missed: at most once per `wait` ms, and for a
 * hidden page once it is looked at. Returns an unsubscribe.
 */
export function reloadOn(names, load, wait = 1000) {
  let timer = null;
  let due = false;
  const run = () => {
    timer = null;
    if (document.hidden) return void (due = true);
    due = false;
    void load();
  };
  const ask = () => {
    timer ??= setTimeout(run, wait);
  };
  const seen = () => due && !document.hidden && ask();
  document.addEventListener('visibilitychange', seen);
  const offs = [onResync(ask), ...names.map((name) => subscribe(name, ask))];
  return () => {
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', seen);
    for (const off of offs) off();
  };
}

export function onEventConnection(fn) {
  connectionListeners.add(fn);
  fn(es?.readyState === EventSource.OPEN);
  return () => connectionListeners.delete(fn);
}

/** The server beats every 15 s. A stream silent for longer is dead even when the browser still calls it open. */
const SILENT_MS = 40_000;
/** A hidden tab gives its stream back after this long, unless it is the one that listens for all of them. */
const PARK_MS = 2000;

let es = null;
let retry = null;
let lastEventId = '';
let backoffMs = 1000;
let closed = false;
let opened = false;
let lastSeen = 0;
let serverVersion = '';
let updated = false;
let onState = () => {};

/** True once the server runs another version than this page: the next page the user opens is loaded fresh. */
export const appUpdated = () => updated;

// A browser allows six connections to a server without HTTP/2, over all tabs: with a stream in every tab the seventh
// tab never loads. So one tab (the holder of a lock) keeps its stream and passes events on to the hidden ones.
const tabs = typeof BroadcastChannel === 'function' && globalThis.navigator?.locks ? 'conclavehub-events' : null;
let relay = null;
let leader = false;

function deliver(name, data) {
  for (const fn of listeners.get(name) ?? []) fn(data);
  if (name === 'data:changed' && data?.area) for (const fn of listeners.get(`data:${data.area}`) ?? []) fn(data);
}

function handler(name) {
  if (!handlers.has(name))
    handlers.set(name, (e) => {
      lastSeen = Date.now();
      if (e.lastEventId) lastEventId = e.lastEventId;
      let data;
      try {
        data = JSON.parse(e.data);
      } catch {
        return;
      }
      deliver(name, data);
      if (leader) relay?.postMessage({ name, data });
    });
  return handlers.get(name);
}

function missed() {
  resync();
  if (leader) relay?.postMessage({ missed: true });
}

/**
 * Opens the stream and keeps it alive: retries with backoff (1 s to 30 s), notices a stream that died in silence (sleep,
 * another network), and reports 'live' / 'offline' / 'signed-out'. Returns a closer.
 */
export function connectEvents(stateFn) {
  onState = stateFn;
  closed = false;
  backoffMs = 1000;
  let parked = false;
  let park = null;

  const drop = () => {
    clearTimeout(retry);
    retry = null;
    es?.close();
    es = null;
  };

  const open = () => {
    if (closed) return;
    drop();
    parked = false;
    lastSeen = Date.now();
    // `sessions=none`: these pages draw terminals from their own socket. Without it every agent's terminal output comes
    // here too, and a tab that falls behind on it loses chat messages.
    const qs = `sessions=none&clientId=${eventClientId}${lastEventId ? `&lastEventId=${encodeURIComponent(lastEventId)}` : ''}`;
    const mine = new EventSource(`api/events?${qs}`);
    es = mine;
    for (const name of listeners.keys()) es.addEventListener(name, handler(name));
    es.addEventListener('data:changed', handler('data:changed'));
    es.addEventListener('sse:heartbeat', () => (lastSeen = Date.now()));
    es.addEventListener('session:needsRefresh', missed);
    es.addEventListener('init', (e) => {
      try {
        const { version = '' } = JSON.parse(e.data);
        updated ||= !!serverVersion && version !== serverVersion;
        serverVersion ||= version;
      } catch {
        /* not needed to work */
      }
    });
    es.onopen = () => {
      backoffMs = 1000;
      lastSeen = Date.now();
      if (opened) missed();
      opened = true;
      onState('live');
      for (const fn of connectionListeners) fn(true);
    };
    es.onerror = () => {
      if (es !== mine) return;
      onState('offline');
      for (const fn of connectionListeners) fn(false);
      drop();
      if (closed) return;
      // EventSource hides the status: ask, so an ended login shows the sign-in page and not an endless retry.
      void api('api/me').then((r) => r.status === 401 && !closed && onState('signed-out'));
      retry = setTimeout(open, backoffMs + Math.round(Math.random() * 500));
      backoffMs = Math.min(backoffMs * 2, 30_000);
    };
  };

  const wake = (e) => {
    clearTimeout(park);
    if (closed) return;
    if (document.visibilityState === 'hidden') {
      if (tabs)
        park = setTimeout(() => {
          if (leader || closed) return;
          drop();
          parked = true;
        }, PARK_MS);
      return;
    }
    // 'online' and a page restored from the browser's cache: the old connection is gone, whatever it says.
    if (e?.type !== 'online' && !e?.persisted && es && Date.now() - lastSeen < SILENT_MS) return;
    backoffMs = 1000;
    open();
  };

  const watch = setInterval(() => es && Date.now() - lastSeen > SILENT_MS && open(), 5000);
  let leave = () => {};
  if (tabs) {
    relay = new BroadcastChannel(tabs);
    relay.onmessage = ({ data: m }) => {
      if (!parked) return; // this tab hears the server itself
      if (m.missed) resync();
      else deliver(m.name, m.data);
    };
    const stop = new AbortController();
    leave = () => stop.abort();
    void navigator.locks
      .request(tabs, { signal: stop.signal }, () => {
        if (closed) return;
        leader = true;
        if (parked) open();
        return new Promise((done) => {
          leave = done;
        });
      })
      .catch(() => {}); // aborted: this page closed its stream before it was its turn
  }

  window.addEventListener('online', wake);
  window.addEventListener('pageshow', wake);
  document.addEventListener('visibilitychange', wake);
  // Opened in the background: wait to be looked at, or for the lock.
  if (tabs && document.visibilityState === 'hidden') parked = opened = true;
  else open();
  return () => {
    closed = true;
    clearInterval(watch);
    clearTimeout(park);
    window.removeEventListener('online', wake);
    window.removeEventListener('pageshow', wake);
    document.removeEventListener('visibilitychange', wake);
    leave();
    leader = false;
    relay?.close();
    relay = null;
    drop();
  };
}

/** Calls fn with the parsed payload of each `name` event. Returns an unsubscribe. */
export function subscribe(name, fn) {
  if (!listeners.has(name)) {
    listeners.set(name, new Set());
    es && es.addEventListener(name, handler(name));
  }
  listeners.get(name).add(fn);
  return () => listeners.get(name).delete(fn);
}
