/**
 * @fileoverview Loads messages of the open channel and thread, and keeps them current.
 */
import { useEffect } from '../vendor/htm-preact-standalone-3.1.1.js';
import { noteOpened } from '../workspace/shared.js';
import { UNREAD_CAP, markRead, readMarks, startReads } from './read-marks.js';
import { api, errorText } from '../api.js';
import { inAppNotice } from '../notify.js';
import { navigate } from '../router.js';
import { enc } from './shared.js';
import { mentionsMe, pendingRepliers } from './chat-text.js';
import { onResync, reloadOn, subscribe } from '../events.js';
import { isTalkModeEnabled, speakText } from '../voice/talk.js';

/** Workspace, channel, thread, agent state and typing: loaded once, then followed through live events. */
export function useChatFeed({
  id,
  chRef,
  base,
  meName,
  setUnread,
  amAdmin,
  setErr,
  setWs,
  setLists,
  setAgents,
  setStatus,
  setMsgs,
  lists,
  channel,
  agents,
  ws,
  msgs,
  status,
  view,
  setSide,
  setNewAfter,
  jumpTo,
  older,
  setJumpTo,
  toast,
  setFlash,
  setThreadMsgs,
  thread,
  setThreadNewAfter,
  sideRef,
  threadMsgs,
  readThreads,
  side,
  setThreadWide,
  setLiveTypers,
}) {
  useEffect(() => noteOpened(id), [id]);
  /** Mentions that came while the page was closed: per unread channel, the ones after the read mark (DMs count whole). */
  const seedUnread = async (lastTs) => {
    await startReads();
    const marks = readMarks(id);
    for (const [x, ts] of Object.entries(lastTs ?? {})) {
      if (x === chRef.current || ts <= (marks[x] ?? 0)) continue;
      api(`${base}/channels/${enc(x)}/messages?limit=${UNREAD_CAP}`).then((r) => {
        if (!r.ok) return;
        const n = r.json.data.messages.filter((m) => m.ts > (marks[x] ?? 0) && mentionsMe(m, meName, x)).length;
        if (n) setUnread((u) => (x === chRef.current ? u : { ...u, [x]: Math.max(u[x] ?? 0, n) }));
      });
    }
  };
  useEffect(() => {
    let first = true;
    let live = true;
    // A member who is not an admin cannot list every agent: only this workspace's (names, roles, avatars).
    const load = async () => {
      const [w, c, a] = await Promise.all([
        api(base),
        api(base + '/channels'),
        api(amAdmin ? 'api/agents' : base + '/agents'),
      ]);
      if (!live) return;
      if (!w.ok) {
        if (first) return setErr(errorText(w, 'Workspace not found.'));
        if (w.status !== 404 && w.status !== 403) return;
        inAppNotice('This workspace is gone', 'It was deleted, or you are no longer in it.', () => {});
        return navigate('/home', true);
      }
      first = false;
      setWs(w.json.data);
      if (c.ok) {
        setLists(c.json.data);
        seedUnread(c.json.data.lastTs);
      }
      if (!a.ok) return;
      const list = Array.isArray(a.json) ? a.json : (a.json.data ?? []);
      setAgents(new Map(list.map((x) => [x.id, x])));
    };
    void load();
    const off = reloadOn(['data:workspaces', 'data:agents'], load);
    return () => {
      live = false;
      off();
    };
  }, [id]);

  // Agent state for the sidebar dots: a task change moves it at once, the rest is asked every 10 s while visible.
  useEffect(() => {
    const load = () =>
      document.visibilityState === 'visible' &&
      api(`${base}/agents/status`).then((r) => r.ok && setStatus(r.json.data));
    load();
    const t = setInterval(load, 10_000);
    const off = reloadOn(['agent:task'], load, 500);
    return () => {
      clearInterval(t);
      off();
    };
  }, [id]);

  // Events were missed: read the open channel and thread again. A card that changed comes with the same id.
  useEffect(
    () =>
      onResync(async () => {
        const ch = chRef.current;
        const th = sideRef.current?.kind === 'thread' ? sideRef.current.id : null;
        const read = (q) => api(`${base}/channels/${enc(ch)}/messages?${q}`);
        const [r, t] = await Promise.all([read('limit=50'), th && read(`thread=${enc(th)}`)]);
        if (chRef.current !== ch) return;
        if (r.ok)
          setMsgs((cur) => {
            const fresh = new Map(r.json.data.messages.map((m) => [m.id, m]));
            const kept = cur.messages.map((m) => fresh.get(m.id) ?? m);
            const have = new Set(kept.map((m) => m.id));
            return { ...cur, messages: [...kept, ...[...fresh.values()].filter((m) => !have.has(m.id))] };
          });
        if (t?.ok && sideRef.current?.id === th) setThreadMsgs(t.json.data.messages);
      }),
    [id]
  );

  // A DM with a person (Pro; the entry names them) has no agent in it: nothing of the agents' shows there.
  const peer = lists.dms.find((d) => d.id === channel && d.username);
  const replyTo = {
    me: meName,
    agents: [...agents.values()],
    lead: ws?.lead,
    dmAgent: lists.dms.find((d) => d.id === channel)?.agentId,
  };
  const typing = peer ? [] : pendingRepliers(msgs.messages, { ...replyTo, working: (a) => !!status[a]?.working });
  const awaiting = !peer && pendingRepliers(msgs.messages, { ...replyTo, working: () => true }).length > 0;
  // While an agent owes me a reply, ask for its state every 3 s, so "is typing…" follows closely.
  useEffect(() => {
    if (!awaiting) return;
    const t = setInterval(() => api(`${base}/agents/status`).then((r) => r.ok && setStatus(r.json.data)), 3000);
    return () => clearInterval(t);
  }, [awaiting, id]);

  // Workspace settings, the code editor and the preview are pages of their own: close side panels on entry.
  useEffect(() => {
    if (view) setSide(null);
  }, [view]);

  useEffect(() => {
    setErr('');
    setMsgs({ messages: [], more: false, loaded: false });
    // A cross-channel jump opens its thread with the destination channel.
    setSide((s) => {
      if (s?.kind === 'thread') return s.channel === channel ? s : null;
      return ['channel-live', 'pins', 'files', 'session', 'notes', 'agent', 'info'].includes(s?.kind) ? null : s;
    });
    setUnread((u) => ({ ...u, [channel]: 0 }));
    startReads().then(() => setNewAfter(readMarks(id)[channel] ?? 0));
    let active = true;
    api(`${base}/channels/${enc(channel)}/messages?limit=50`).then((r) => {
      if (!active || chRef.current !== channel) return;
      if (r.ok) setMsgs({ ...r.json.data, loaded: true, channel });
      else setErr(errorText(r, 'Could not load messages.'));
    });
    return () => {
      active = false;
    };
  }, [id, channel]);

  // Everything on screen counts as read.
  const lastTs = msgs.messages[msgs.messages.length - 1]?.ts;
  useEffect(() => {
    if (!lastTs) return;
    markRead(id, channel, lastTs);
  }, [lastTs, channel]);

  // A linked message (?m=): load older pages until it is there, then scroll to it and flash it.
  useEffect(() => {
    // Wait for this channel's list: right after a switch `msgs` still holds the old channel's.
    if (!jumpTo || !msgs.loaded || msgs.channel !== channel) return;
    const hit = msgs.messages.find((m) => m.id === jumpTo);
    if (!hit) {
      if (msgs.more && msgs.messages.length < 500) older();
      else {
        // The link points at a message this channel no longer has: say so instead of ignoring it.
        setJumpTo(null);
        toast('That message is no longer in this channel.');
        if (location.search) history.replaceState(null, '', location.pathname);
      }
      return;
    }
    requestAnimationFrame(() => {
      document.getElementById('msg-' + jumpTo)?.scrollIntoView({ block: 'center' });
      setFlash(jumpTo);
      setTimeout(() => setFlash(''), 2000);
      setJumpTo(null);
      if (location.search) history.replaceState(null, '', location.pathname); // a reload should not jump again
    });
  }, [jumpTo, msgs]);

  useEffect(() => {
    setThreadMsgs([]);
    if (!thread) {
      setThreadNewAfter(null);
      return;
    }
    let active = true;
    const initialMark = readMarks(id)['t:' + thread] ?? 0;
    setThreadNewAfter(initialMark);
    startReads().then(() => {
      if (active && chRef.current === channel && sideRef.current?.id === thread) {
        setThreadNewAfter(readMarks(id)['t:' + thread] ?? 0);
      }
    });
    api(`${base}/channels/${enc(channel)}/messages?thread=${enc(thread)}`).then((r) => {
      if (!active || chRef.current !== channel || sideRef.current?.id !== thread) return;
      if (r.ok) setThreadMsgs(r.json.data.messages);
      else setErr(errorText(r, 'Could not load the thread.'));
    });
    return () => {
      active = false;
    };
  }, [thread, channel]);
  // An open thread is read up to its newest reply (the Threads view's unread count), only while visible.
  const threadLast = threadMsgs.length > 1 ? threadMsgs[threadMsgs.length - 1].ts : 0;
  useEffect(() => {
    if (!thread || !threadLast) return;
    const markIfVisible = () => {
      if (!document.hidden) readThreads({ [thread]: threadLast });
    };
    markIfVisible();
    document.addEventListener('visibilitychange', markIfVisible);
    return () => document.removeEventListener('visibilitychange', markIfVisible);
  }, [thread, threadLast]);
  useEffect(() => {
    if (side?.kind !== 'thread' && side?.kind !== 'threads') setThreadWide(false);
  }, [side?.kind]);

  useEffect(
    () =>
      subscribe('chat:typing', ({ workspace, channel: chId, thread: thId, typers }) => {
        if (workspace !== id) return;
        const k = `${chId}:${thId || ''}`;
        setLiveTypers((prev) => {
          const next = new Map(prev);
          if (typers?.length) next.set(k, typers);
          else next.delete(k);
          return next;
        });
      }),
    [id]
  );
  return { peer, typing };
}

/** Puts a message that just arrived or changed in its place. */
export function useNewMessages({
  id,
  listsRef,
  base,
  setLists,
  chRef,
  meName,
  setUnread,
  setThreadMsgs,
  sideRef,
  setMsgs,
  threadHas,
}) {
  useEffect(
    () =>
      subscribe('chat:message', ({ workspace, message: m }) => {
        if (workspace !== id) return;
        const known = [...listsRef.current.channels, ...listsRef.current.dms].some((c) => c.id === m.channel);
        if (!known) api(base + '/channels').then((r) => r.ok && setLists(r.json.data)); // added in another tab
        // A changed message (reaction, pin, edit) comes again with the same id: replace it where it is.
        const swap = (list) => list.map((x) => (x.id === m.id ? { ...m, replies: x.replies } : x));
        if (m.channel !== chRef.current) {
          if (!m.thread) {
            setLists((l) => ({
              ...l,
              lastTs: { ...l.lastTs, [m.channel]: Math.max(l.lastTs?.[m.channel] ?? 0, m.ts) },
            }));
            if (mentionsMe(m, meName)) setUnread((u) => ({ ...u, [m.channel]: (u[m.channel] ?? 0) + 1 }));
          }
          return;
        }
        setThreadMsgs((list) =>
          list.some((x) => x.id === m.id)
            ? swap(list)
            : sideRef.current?.kind === 'thread' && sideRef.current.id === m.thread
              ? [...list, m]
              : list
        );
        if (!m.thread) {
          setMsgs((s) => ({
            ...s,
            messages: s.messages.some((x) => x.id === m.id) ? swap(s.messages) : [...s.messages, m],
          }));
          if (m.author?.kind === 'agent' && m.text && isTalkModeEnabled()) {
            void speakText(m.text, m.id);
          }
        } else
          setMsgs((s) => ({
            ...s,
            messages: s.messages.map((x) => {
              if (x.id !== m.thread) return x;
              const nextWorkflow =
                m.leadWorkflow && !m.deleted ? { messageId: m.id, workflow: m.leadWorkflow } : x.threadWorkflow;
              const nextReplies = threadHas(x, m)
                ? x.replies
                : {
                    count: (x.replies?.count ?? 0) + 1,
                    lastTs: m.ts,
                    authors: [...(x.replies?.authors ?? []).filter((a) => a.id !== m.author.id), m.author].slice(-3),
                  };
              if (nextWorkflow === x.threadWorkflow && nextReplies === x.replies) return x;
              return { ...x, replies: nextReplies, ...(nextWorkflow ? { threadWorkflow: nextWorkflow } : {}) };
            }),
          }));
      }),
    [id]
  );
}
