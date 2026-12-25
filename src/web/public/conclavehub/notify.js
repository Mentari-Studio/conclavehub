/**
 * @fileoverview Chat notifications (Mattermost parity C10): desktop notification and sound for a new message,
 * by the user's preferences (server: `notify` in /api/me/prefs), and the mention count on the favicon and the
 * tab title. `notifyReason()` is the pure rule; the rest is browser IO, started once after sign-in.
 */
import { api } from './api.js';
import { reloadOn, subscribe } from './events.js';
import { BASE, navigate } from './router.js';
import { NOTIFY0, notifyReason } from './chat/chat-text.js';
import { approvalNotice, taskNotice } from './live-room/thread-live.js';

export { NOTIFY0 };

let audio = null;
/** A short two-tone chime, no sound file. */
function chime() {
  try {
    audio ??= new AudioContext();
    const t = audio.currentTime;
    for (const [f, at] of [
      [880, 0],
      [1320, 0.12],
    ]) {
      const o = audio.createOscillator();
      const g = audio.createGain();
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t + at);
      g.gain.exponentialRampToValueAtTime(0.15, t + at + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + at + 0.25);
      o.connect(g).connect(audio.destination);
      o.start(t + at);
      o.stop(t + at + 0.3);
    }
  } catch {
    /* no audio: fine */
  }
}

let icon = null;
/** Favicon with a red count (Mattermost's), and "(n)" in the tab title. */
function badge(n) {
  const link = document.querySelector('link[rel="icon"]');
  if (!link) return;
  icon ??= { href: link.href, img: Object.assign(new Image(), { src: link.href }) };
  document.title = (n > 0 ? `(${n > 99 ? '99+' : n}) ` : '') + document.title.replace(/^\(\d+\+?\) /, '');
  if (!n) return void (link.href = icon.href);
  const draw = () => {
    const c = Object.assign(document.createElement('canvas'), { width: 32, height: 32 });
    const x = c.getContext('2d');
    x.drawImage(icon.img, 0, 0, 32, 32);
    x.fillStyle = '#d24b4e';
    x.beginPath();
    x.arc(22, 10, 10, 0, Math.PI * 2);
    x.fill();
    x.fillStyle = '#fff';
    x.font = 'bold 14px sans-serif';
    x.textAlign = 'center';
    x.textBaseline = 'middle';
    x.fillText(n > 9 ? '9+' : String(n), 22, 11);
    link.href = c.toDataURL('image/png');
  };
  icon.img.complete ? draw() : icon.img.addEventListener('load', draw, { once: true });
}

let prefs = null;
let prefsAt = 0;
/** Re-read preferences (after the user changes them here; otherwise at most every 30 s). */
export function refreshNotifyPrefs() {
  prefsAt = 0;
}
async function currentPrefs() {
  if (!prefs || Date.now() - prefsAt > 30_000) {
    const r = await api('api/me/prefs');
    if (r.ok) ((prefs = r.json.data), (prefsAt = Date.now()));
  }
  return prefs;
}

/** The channel open in this tab, from the URL: { ws, channel } or null. */
function openChannel() {
  const m = /\/w\/([^/]+)\/c\/([^/?#]+)/.exec(location.pathname);
  return m ? { ws: decodeURIComponent(m[1]), channel: decodeURIComponent(m[2]) } : null;
}

/** In-app notice: a small card at the bottom right, gone after 8 s or on click (which opens the thread). */
export function inAppNotice(title, body, open) {
  let box = document.querySelector('.app-notices');
  if (!box) {
    box = Object.assign(document.createElement('div'), { className: 'app-notices' });
    box.setAttribute('role', 'status');
    box.setAttribute('aria-live', 'polite');
    document.body.append(box);
  }
  const card = Object.assign(document.createElement('button'), { type: 'button', className: 'app-notice' });
  const head = Object.assign(document.createElement('strong'), { textContent: title });
  const text = Object.assign(document.createElement('span'), { textContent: body });
  card.append(head, text);
  const close = () => card.remove();
  card.addEventListener('click', () => (close(), open()));
  box.append(card);
  setTimeout(close, 8000);
}

const threadPath = (o) =>
  `/w/${encodeURIComponent(o.workspace)}/c/${encodeURIComponent(o.channel)}?m=${encodeURIComponent(o.thread)}`;

/**
 * Live Room notices (owner decision: browser and in-app): an agent in a thread's work needs the user,
 * a task failed, or the thread's work finished.
 */
function startLiveNotices() {
  let tasks = [];
  const names = new Map();
  const name = (id) => names.get(id) ?? id;
  const load = () => {
    api('api/tasks').then((r) => r.ok && (tasks = r.json.data));
    api('api/agents').then((r) => r.ok && r.json.data.forEach((a) => names.set(a.id, a.name)));
  };
  load();
  const seen = new Set();
  const tell = async (notice, origin, tag) => {
    if (!notice || seen.has(tag)) return;
    seen.add(tag);
    if (seen.size > 500) seen.delete(seen.values().next().value);
    const open = () => {
      window.focus();
      navigate(threadPath(origin));
    };
    const p = await currentPrefs();
    if ({ ...NOTIFY0, ...p?.notify }.sound) chime();
    inAppNotice(notice.title, notice.body, open);
    if (!('Notification' in window) || Notification.permission !== 'granted' || document.hasFocus()) return;
    const n = new Notification(notice.title, { body: notice.body, tag, icon: BASE + 'conclavehub/favicon.png' });
    n.onclick = () => (open(), n.close());
  };
  const offs = [
    reloadOn(['data:agents'], load),
    subscribe('agent:task', ({ task }) => {
      if (!task?.id) return;
      tasks = [task, ...tasks.filter((t) => t.id !== task.id)];
      const notice = taskNotice(task, tasks, name);
      if (notice)
        void tell(notice, task.origin, `${notice.kind}:${notice.kind === 'done' ? task.origin.thread : task.id}`);
    }),
    subscribe('approval:pending', (item) => {
      const notice = approvalNotice(item, tasks, name);
      if (notice) void tell(notice, notice.task.origin, `needs:${item.id}`);
    }),
  ];
  return () => offs.forEach((off) => off());
}

/** Starts notifications for the signed-in user; returns the stop function. */
export function startNotifications(me) {
  let timer = null;
  const seen = new Set(); // a message comes again on each reaction or pin: notify once
  const counts = () => {
    clearTimeout(timer);
    timer = setTimeout(
      () => api('api/mentions').then((r) => r.ok && badge(Object.values(r.json.data).reduce((a, b) => a + b, 0))),
      1500
    );
  };
  counts();
  const offMissed = reloadOn(['data:workspaces'], counts);
  const off = subscribe('chat:message', async ({ workspace: ws, message: m }) => {
    counts();
    if (m.editedAt || m.deleted || m.ts < Date.now() - 60_000 || seen.has(m.id)) return; // a change, not news
    const open = openChannel();
    const here = document.hasFocus() && open?.ws === ws && open.channel === m.channel && !m.thread;
    const p = await currentPrefs();
    const why = notifyReason(m, { me, ws, prefs: p, here });
    if (!why) return;
    seen.add(m.id);
    if (seen.size > 500) seen.delete(seen.values().next().value);
    if ({ ...NOTIFY0, ...p?.notify }.sound) chime();
    if (!('Notification' in window) || Notification.permission !== 'granted' || document.hasFocus()) return;
    const where = m.channel.startsWith('dm-') ? 'Direct message' : '#' + m.channel;
    const n = new Notification(`${m.author.name} · ${where}`, {
      body: (m.text ?? '').slice(0, 200) || 'Sent a file',
      tag: m.id,
      icon: BASE + 'conclavehub/favicon.png',
    });
    n.onclick = () => {
      window.focus();
      navigate(
        `/w/${encodeURIComponent(ws)}/c/${encodeURIComponent(m.channel)}?m=${encodeURIComponent(m.thread ?? m.id)}`
      );
      n.close();
    };
  });
  const offRead = subscribe('chat:read', counts);
  const offLive = startLiveNotices();
  return () => {
    clearTimeout(timer);
    off();
    offRead();
    offMissed();
    offLive();
    badge(0);
  };
}
