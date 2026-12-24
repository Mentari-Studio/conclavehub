/**
 * @fileoverview What a reader can do with a message: open, react, edit, pin, save, forward, delete.
 */
import { threadKey } from '../live-room/thread-live.js';
import { BASE, navigate } from '../router.js';
import { enc, fileUrl } from './shared.js';
import { api, errorText } from '../api.js';
import { savedRef } from './views.js';
import { prefsCache, setPrefs } from './prefs.js';
import { markUnread } from './read-marks.js';
import { clockOpts } from '../appearance.js';
import { uiConfirm } from '../modal.js';
import { FULL_VIEWS } from './composer.js';

/** One object every message gets. */
export function messageActions({
  agents,
  live,
  threadWorkflows,
  id,
  meName,
  setSide,
  channel,
  setJumpTo,
  base,
  toast,
  sideRef,
  side,
  setViewer,
  images,
  setDoc,
  openPins,
  saved,
  putSaved,
  me,
  peer,
  editId,
  setEditId,
  follows,
  setNewAfter,
  setForwarding,
}) {
  const c = {
    agents,
    live,
    threadWorkflows,
    wsId: id,
    me: meName,
    onThread: (tid) => setSide({ kind: 'thread', id: tid, channel }),
    onWatch: (tid) => {
      const summary = live.get(threadKey({ workspace: id, channel, thread: tid }));
      if (summary?.live || summary?.needs) setSide({ kind: 'thread', id: tid, channel, live: true });
    },
    backToRoom: (r) => {
      if (r.channel !== channel) navigate(`/w/${enc(id)}/c/${enc(r.channel)}?m=${enc(r.thread)}`);
      setJumpTo(r.thread);
      setSide({ kind: 'thread', id: r.thread, channel: r.channel, live: true });
    },
    onAgent: (aid) => setSide({ kind: 'agent', id: aid }),
    onLeadWorkflowAction: async (m, action, payload = {}) => {
      const r = await api(`${base}/channels/${enc(m.channel)}/messages/${enc(m.id)}/workflow`, {
        method: 'POST',
        body: { action, ...payload },
      });
      if (!r.ok) toast(errorText(r, 'Could not update workflow.'));
    },
    onOpenDiscussion: (ch, tid) => {
      if (ch !== channel) navigate(`/w/${enc(id)}/c/${enc(ch)}?m=${enc(tid)}`);
      setJumpTo(tid);
      setSide({ kind: 'thread', id: tid, channel: ch });
    },
    onWatchMeeting: async (ch, tid) => {
      const r = await api(`${base}/channels/${enc(ch)}/threads/${enc(tid)}/discussion`);
      if (sideRef.current !== side) return;
      if (!r.ok) return toast(errorText(r, 'Could not open the Live Room.'));
      const discussion = r.json.data;
      if (!discussion || discussion.phase === 'ended') return toast('Room closed');
      setSide({ ...side, planningMeeting: discussion });
    },
    onImage: (url) => setViewer(images.findIndex((x) => x.url === url)),
    onDoc: (m, f) => setDoc({ url: fileUrl(id, f), name: f.name, size: f.size, author: m.author, ts: m.ts }),
    react: async (m, emoji) => {
      const r = await api(`${base}/channels/${enc(m.channel)}/messages/${enc(m.id)}/reactions`, {
        method: 'POST',
        body: { emoji },
      });
      if (!r.ok) toast(errorText(r, 'Could not react.'));
    },
    patch: async (m, body) => {
      const r = await api(`${base}/channels/${enc(m.channel)}/messages/${enc(m.id)}`, { method: 'PATCH', body });
      if (!r.ok) toast(errorText(r, 'Could not change the message.'));
      else if (body.pinned !== undefined) {
        toast(body.pinned ? 'Pinned to the channel' : 'Unpinned');
        if (sideRef.current?.kind === 'pins') openPins();
      }
      return r;
    },
    linkTo: (m) => `${location.origin}${BASE}w/${enc(id)}/c/${enc(m.channel)}?m=${enc(m.thread ?? m.id)}`,
    copy: async (text, done) => {
      try {
        await navigator.clipboard.writeText(text);
        toast(done);
      } catch {
        toast('Copy failed: the browser blocked the clipboard.');
      }
    },
    save: (m) => {
      const next = saved.some((x) => x.id === m.id) ? saved.filter((x) => x.id !== m.id) : [savedRef(m), ...saved];
      putSaved(next.slice(0, 200)).then((r) => !r.ok && toast(errorText(r, 'Could not save.')));
      toast(next.length > saved.length ? 'Saved' : 'Removed from saved');
    },
    admin: me?.role === 'admin' && !peer, // deletes anyone's message, but not another person's in a DM
    editId,
    setEditId,
    following: (m) =>
      follows[m.id] ??
      ((m.author.kind === 'human' && m.author.id === meName) ||
        (m.replies?.authors ?? []).some((a) => a.kind === 'human' && a.id === meName)),
    follow: async (m) => {
      const on = !c.following(m);
      setPrefs({ follows: { ...(prefsCache?.follows ?? {}), [id]: { ...follows, [m.id]: on } } });
      const r = await api('api/me/follows', { method: 'PUT', body: { ws: id, thread: m.id, follow: on } });
      toast(
        r.ok
          ? on
            ? 'Following the thread: replies show in Activity'
            : 'Not following the thread'
          : errorText(r, 'Could not change it.')
      );
    },
    markUnread: async (m) => {
      const r = await markUnread(id, m.channel, m.ts);
      if (!r.ok) return toast(errorText(r, 'Could not mark it unread.'));
      if (m.channel === channel) setNewAfter(m.ts - 1);
      toast('Marked as unread');
    },
    remind: async (m, due) => {
      const r = await api('api/me/reminders', { method: 'POST', body: { ws: id, channel: m.channel, id: m.id, due } });
      if (r.ok) window.dispatchEvent(new Event('conclavehub:reminders-changed'));
      toast(
        r.ok
          ? `I'll remind you ${new Date(due).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit', ...clockOpts() })} (in Activity)`
          : errorText(r, 'Could not set the reminder.')
      );
    },
    forward: (m) => setForwarding(m),
    ack: async (m) => {
      const r = await api(`${base}/channels/${enc(m.channel)}/messages/${enc(m.id)}/ack`, { method: 'POST' });
      if (!r.ok) toast(errorText(r, 'Could not acknowledge it.'));
    },
    del: async (m) => {
      if (!(await uiConfirm('Delete this message? This cannot be undone.'))) return;
      const r = await api(`${base}/channels/${enc(m.channel)}/messages/${enc(m.id)}`, { method: 'DELETE' });
      if (!r.ok) toast(errorText(r, 'Could not delete it.'));
    },
    isSaved: (m) => saved.some((x) => x.id === m.id),
    jump: (m) => {
      const target = m.thread ?? m.id;
      if (m.channel === channel) setJumpTo(target);
      else {
        navigate(`/w/${enc(id)}/c/${enc(m.channel)}?m=${enc(target)}`);
        setJumpTo(target);
      }
      if (m.thread) setSide({ kind: 'thread', id: m.thread, channel: m.channel });
      // A full view covers the channel, so it has to go or the jump happens behind it.
      else setSide((s) => (s && FULL_VIEWS.has(s.kind) ? null : s));
    },
  };
  return c;
}
