/**
 * @fileoverview The chat page: loads a workspace, listens for changes and puts the parts together.
 */
import { html, useEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api, errorText } from '../api.js';
import { onResync, reloadOn } from '../events.js';
import { BASE, link, navigate } from '../router.js';
import { NewDirectMessage } from '../pro-panels.js';
import { WorkspacePage } from '../workspace/workspace-settings.js';
import { ActionStatus, actionRequest, useDismiss, useMenu, usePageAction } from '../page-controls.js';
import { Sheet } from '../settings-ui.js';
import { WorkspaceCodeEditor } from '../workspace/code-editor.js';
import { PreviewPage } from '../workspace/preview-pane.js';
import { AgentPanel } from '../agent-panel.js';
import { liveRoomId, threadKey, useThreadLive } from '../live-room/thread-live.js';
import { LiveRoom } from '../live-room/live-room.js';
import { DecisionGatesBanner } from '../decision-gates.js';
import { firstNewIndex, mdBlocks, setUserGroups } from './chat-text.js';
import { useCustomEmoji } from '../custom-emoji.js';
import { statusOf } from './people.js';
import { enc, fileUrl, isImage } from './shared.js';
import { PlainThread, SLASH_HELP } from './side-panel.js';
import { readMarks, useReadMarks } from './read-marks.js';
import { prefsCache } from './prefs.js';
import { UNREADS_KEY, lsGet, lsSet } from './drafts.js';
import { draftPrefix } from './views.js';
import { CH_VIEWS, FULL_VIEWS } from './composer.js';
import { Blocks, setChannelPath } from './message-body.js';
import { Resizer } from './sidebar.js';
import { GlobalHeader } from '../shell/global-header.js';
import { ICON, Icon } from './icons.js';
import { TeamBar } from '../shell/team-bar.js';
import { DocViewer, Lightbox, stripHtmlComments } from './file-viewer.js';
import { useSavedMessages, useSidebarPrefs } from './use-sidebar-prefs.js';
import { useChatFeed, useNewMessages } from './use-chat-feed.js';
import { messageActions } from './message-api.js';
import { runSlashCommand } from './slash-commands.js';
import { channelActions } from './channel-actions.js';
import { sidebarModel } from './sidebar-model.js';
import { threadPanel, threadParts } from './thread-panel.js';
import { searchBoxView } from './search-box.js';
import { chatSidebar } from './chat-sidebar.js';
import { channelHead } from './channel-head.js';
import { channelView } from './channel-view.js';
import { pageDialogs } from './page-dialogs.js';
import { sideViews } from './side-views.js';

export function ChatPage({ id, channel, me, shell, view }) {
  useCustomEmoji(); // re-render messages and reactions once the list arrives or changes
  const { live, channels: channelRooms } = useThreadLive();
  const [ws, setWs] = useState(null);
  const [lists, setLists] = useState({ channels: [], dms: [], lastTs: {} });
  const [agents, setAgents] = useState(new Map());
  const [status, setStatus] = useState({});
  const [msgs, setMsgs] = useState({ messages: [], more: false, loaded: false });
  // Answers to `/` commands: shown in the channel to this user only, never stored (Mattermost's ephemeral posts).
  const [ephemeral, setEphemeral] = useState([]);
  const [liveTypers, setLiveTypers] = useState(() => new Map());
  // Custom slash commands (Pro): an admin's /name that calls a URL. Community Edition lists none.
  const [commands, setCommands] = useState([]);
  useEffect(() => {
    const load = () => api(`api/workspaces/${enc(id)}/commands`).then((r) => r.ok && setCommands(r.json.data.commands));
    void load();
    return reloadOn(['data:workspaces'], load);
  }, [id]);
  const slashList = [
    ...SLASH_HELP,
    ...commands.map((c) => ['/' + c.trigger + (c.hint ? ' ' + c.hint : ''), c.description || 'custom command']),
  ];
  const [sideState, setSide] = useState(null);
  const side = sideState?.kind === 'thread' && sideState.channel !== channel ? null : sideState;
  const [threadMsgs, setThreadMsgs] = useState([]);
  const [results, setResults] = useState(null);
  const [unread, setUnread] = useState({});
  useReadMarks();
  const reads = readMarks(id);
  useEffect(() => {
    setUnread((u) => {
      const next = { ...u };
      for (const x of Object.keys(u)) if ((reads[x] ?? 0) >= (lists.lastTs?.[x] ?? Infinity)) next[x] = 0;
      return next;
    });
  }, [JSON.stringify(reads)]);
  const [newAfter, setNewAfter] = useState(0);
  const [err, setErr] = useState('');
  const [note, setNote] = useState('');
  const toast = (t) => {
    setNote(t);
    setTimeout(() => setNote((n) => (n === t ? '' : n)), 2200);
  };
  const [adding, setAdding] = useState(false);
  const [newCh, setNewCh] = useState('');
  const [menu, setMenu] = useState(false);
  const [query, setQuery] = useState('');
  const [find, setFind] = useState('');
  const [widths, setWidths] = useState(() => ({
    side: +localStorage.getItem('conclavehub--side-w') || 0,
    thread: +localStorage.getItem('conclavehub--thread-w') || 0,
  }));
  const searchBox = useRef(null);
  const [viewer, setViewer] = useState(-1);
  const [doc, setDoc] = useState(null);
  // A workspace path in a message (chat-format.js) opens here first; the viewer links on to the Code editor.
  useEffect(() => {
    const open = (e) => {
      const { path, line, editor } = e.detail;
      setDoc({ ws: id, wsPath: path, path, line, name: path.split('/').pop(), editor });
    };
    window.addEventListener('conclavehub:open-file', open);
    return () => window.removeEventListener('conclavehub:open-file', open);
  }, [id]);
  const [jumpTo, setJumpTo] = useState(() => new URLSearchParams(location.search).get('m'));
  const [pins, setPins] = useState([]);
  const [flash, setFlash] = useState('');
  const [alsoSend, setAlsoSend] = useState(false);
  const [newMenu, setNewMenu] = useState(false);
  const newMenuRef = useRef(null);
  useMenu(newMenu, newMenuRef, () => setNewMenu(false));
  const [taskWorker, setTaskWorker] = useState('');
  const { prefs, saved, sb, favs, putSb, toggleFav } = useSidebarPrefs({ id, toast });
  const [unreadsOnly, setUnreadsOnly] = useState(() => lsGet(UNREADS_KEY) === '1');
  const [rowMenu, setRowMenu] = useState(null);
  const [browse, setBrowse] = useState(false);
  const [addingAgents, setAddingAgents] = useState(false);
  const [newDm, setNewDm] = useState(false);
  const [switcher, setSwitcher] = useState(false);
  const [meetingDraft, setMeetingDraft] = useState(null);
  const [ask, setAsk] = useState(null); // AskText props
  const [threadTab, setThreadTab] = useState('all');
  const [notifyCh, setNotifyCh] = useState(null);
  const [searchTab, setSearchTab] = useState('messages');
  const [fileKind, setFileKind] = useState('');
  const [suggestOn, setSuggestOn] = useState(false);
  const [suggestPick, setSuggestPick] = useState(-1);
  const recentKey = 'conclavehub-recent-search:' + id;
  const recentSearches = (() => {
    try {
      return JSON.parse(localStorage.getItem(recentKey) || '[]');
    } catch {
      return [];
    }
  })();
  const [threadWide, setThreadWide] = useState(false);
  const [threadUnread, setThreadUnread] = useState(0);
  const [threadUnreads, setThreadUnreads] = useState(() => new Map());
  const [threadUnreadChannels, setThreadUnreadChannels] = useState(() => new Set());
  const [threadNewAfter, setThreadNewAfter] = useState(null);
  const [nameMenu, setNameMenu] = useState(false);
  const nameMenuRef = useRef(null);
  useMenu(nameMenu, nameMenuRef, () => setNameMenu(false));
  const navRef = useRef({ order: [], unread: () => false, go: () => {} });
  const follows = prefs?.follows?.[id] ?? {};
  const [editId, setEditId] = useState(null);
  const [forwarding, setForwarding] = useState(null);
  const putSaved = useSavedMessages({ id, prefs, saved });
  const base = `api/workspaces/${enc(id)}`;
  const chRef = useRef(channel);
  const sideRef = useRef(side);
  chRef.current = channel;
  sideRef.current = side;
  const listsRef = useRef(lists);
  listsRef.current = lists;
  const thread = side?.kind === 'thread' ? side.id : null;
  // Live Room: the thread panel watches the thread's work while it has any (closing it only stops watching).
  const threadSummary = thread ? live.get(threadKey({ workspace: id, channel, thread })) : undefined;
  const roomSummary = side?.live ? threadSummary : undefined;
  const planningMeeting = side?.planningMeeting;
  const watchingChannel = side?.kind === 'channel-live';
  const viewingLive = !!planningMeeting || !!roomSummary || watchingChannel;
  const ThreadLayout = roomSummary ? LiveRoom : PlainThread;
  const channelRoom = channelRooms.get(liveRoomId({ workspace: id, channel }));
  // Live Room phase 5: leaving the room (closing it, another thread, another channel) leaves a mini room.
  // shortcut: it lives in this page, so leaving the chat for another page drops it; lift it to the shell then.
  const [pip, setPip] = useState(null); // { channel, thread }
  const roomRef = useRef(null);
  useEffect(() => {
    if (roomSummary) {
      roomRef.current = { channel, thread };
      setPip(null);
    } else if (roomRef.current) {
      setPip(roomRef.current);
      roomRef.current = null;
    }
  }, [!!roomSummary, channel, thread]);
  const pipSummary = pip ? live.get(threadKey({ workspace: id, ...pip })) : undefined;
  const meName = me?.username ?? '';
  const amAdmin = me?.role === 'admin'; // a member in a multi-user (Pro) build only uses the chat
  const canDm = !!NewDirectMessage && !!lists.canDm;
  const guest = !!lists.guest; // Pro: a guest only reads and posts in the channels they are added to
  const [, setGroupsLoaded] = useState(false);
  useEffect(() => {
    // User groups (Pro): @group mentions. The route is not there in Community Edition.
    const load = () =>
      api('api/groups').then((r) => {
        if (!r.ok) return;
        const g = r.json.data.groups;
        setUserGroups(
          g,
          g.filter((x) => x.mine).map((x) => x.name)
        );
        setGroupsLoaded(true);
      });
    void load();
    return reloadOn(['data:groups'], load);
  }, []);

  // The open side list follows too: pins, mentions, scheduled messages.
  useEffect(
    () =>
      reloadOn(['chat:message', 'data:me'], async () => {
        const kind = sideRef.current?.kind;
        const path = {
          pins: `${base}/channels/${enc(chRef.current)}/pins`,
          mentions: `${base}/mentions`,
          scheduled: `api/me/scheduled?ws=${enc(id)}`,
        }[kind];
        const r = path && (await api(path));
        if (r?.ok && sideRef.current?.kind === kind) setResults(r.json.data);
      }),
    [id]
  );

  const readThreads = async (roots) => {
    if (!Object.keys(roots).length) return;
    setThreadUnreads((prev) => {
      const next = new Map(prev);
      for (const k of Object.keys(roots)) next.delete(k);
      return next;
    });
    const r = await api(`${base}/threads/read`, { method: 'PUT', body: { roots } });
    if (!r.ok) return;
    setResults((list) =>
      side?.kind === 'threads' && Array.isArray(list)
        ? list.map((t) => (roots[t.root.id] ? { ...t, unread: 0, mentioned: false } : t))
        : list
    );
    loadThreadCount();
  };
  const loadThreadCount = () =>
    api(`${base}/threads`).then((r) => {
      if (!r.ok) return;
      const unreadList = r.json.data.filter((t) => t.unread > 0);
      setThreadUnread(unreadList.length);
      setThreadUnreads(new Map(unreadList.map((t) => [t.root.id, { unread: t.unread, mentioned: !!t.mentioned }])));
      setThreadUnreadChannels(new Set(unreadList.map((t) => t.root.channel)));
      if (sideRef.current?.kind === 'threads') setResults(r.json.data);
    });
  // A changed reply is re-sent too; it must not count as a new reply. Its ts is older than the summary's.
  const threadHas = (root, m) => (root.replies?.lastTs ?? 0) >= m.ts;

  const { peer, typing } = useChatFeed({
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
  });

  const sendTyping = (chId, thId, active) => {
    void api(`${base}/channels/${enc(chId)}/typing`, {
      method: 'POST',
      body: { ...(thId ? { thread: thId } : {}), active },
    });
  };

  const renderTypingBar = (chId, thId = '', extraAgentIds = []) => {
    const k = `${chId}:${thId || ''}`;
    const sseTypers = (liveTypers.get(k) ?? []).filter((t) => !(t.kind === 'human' && t.id === meName));
    const seen = new Set(sseTypers.map((t) => t.id));
    const combined = [...sseTypers];
    for (const aid of extraAgentIds) {
      if (seen.has(aid)) continue;
      seen.add(aid);
      combined.push({ id: aid, name: agents.get(aid)?.name ?? aid, kind: 'agent' });
    }
    if (!combined.length) return null;
    const label =
      combined.length === 1
        ? `${combined[0].name} is typing…`
        : combined.length === 2
          ? `${combined[0].name} and ${combined[1].name} are typing…`
          : `${combined[0].name}, ${combined[1].name}, and ${combined.length - 2} ${
              combined.length - 2 === 1 ? 'other' : 'others'
            } are typing…`;
    return html`<div class="typing-bar" aria-live="polite">
      <span class="typing-dots" aria-hidden="true"><span></span><span></span><span></span></span>
      <span>${label}</span>
    </div>`;
  };

  useNewMessages({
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
  });
  // #agent-chat: the thread's root names its task; the reply hint names who works on it.
  const rootTask = channel === 'agent-chat' ? threadMsgs[0]?.taskId : null;
  useEffect(() => {
    setTaskWorker('');
    if (rootTask && amAdmin) api(`api/tasks/${enc(rootTask)}`).then((r) => r.ok && setTaskWorker(r.json.data.to ?? ''));
  }, [rootTask]);

  /** The last 100 messages of every channel and DM of this workspace, newest first (Threads, Files). */
  async function gather() {
    const all = [...listsRef.current.channels.map((x) => x.id), ...listsRef.current.dms.map((d) => d.id)];
    const got = await Promise.all(
      all.map((ch) =>
        api(`${base}/channels/${enc(ch)}/messages?limit=100`).then((r) => (r.ok ? r.json.data.messages : []))
      )
    );
    return got.flat().sort((a, b) => b.ts - a.ts);
  }
  async function openWide(kind) {
    setMenu(false);
    setSide({ kind });
    setResults(null);
    if (kind === 'threads') {
      const r = await api(`${base}/threads`);
      const list = r.ok ? r.json.data : [];
      setThreadUnread(list.filter((t) => t.unread > 0).length);
      return setResults(list);
    }
    setResults(await gather());
  }
  const people = [
    ...(meName ? [{ value: meName, label: meName + ' (you)' }] : []),
    ...lists.dms.filter((d) => d.username).map((d) => ({ value: d.username, label: d.name })),
    ...[...agents.values()].map((a) => ({ value: a.id, label: a.name })),
  ];
  const places = [
    ...lists.channels.map((x) => ({ value: x.id, label: '#' + (x.name ?? x.id) })),
    ...lists.dms.map((d) => ({ value: d.agentId ?? d.username, label: '@' + d.name + ' (DM)' })),
  ];
  function pickSuggest(x) {
    setQuery(x.apply);
    setSuggestPick(-1);
    if (x.run) search(null, x.apply);
  }
  useEffect(() => {
    loadThreadCount();
    return reloadOn(['chat:message', 'chat:read'], () => {
      loadThreadCount();
      if (sideRef.current?.kind === 'wsfiles')
        void gather().then((all) => sideRef.current?.kind === 'wsfiles' && setResults(all));
    });
  }, [id]);
  async function openScheduled() {
    setMenu(false);
    setResults(null);
    setSide({ kind: 'scheduled' });
    const r = await api(`api/me/scheduled?ws=${enc(id)}`);
    setResults(r.ok ? r.json.data : []);
  }

  function openDrafts() {
    setMenu(false);
    const pre = draftPrefix(id);
    const out = Object.entries(prefsCache?.drafts ?? {})
      .filter(([k]) => k.startsWith(pre))
      .sort((a, b) => b[1].at - a[1].at)
      .map(([k, d]) => ({ ch: k.slice(pre.length), text: d.text, at: d.at }));
    setResults(out);
    setSide({ kind: 'drafts' });
  }

  async function older() {
    const first = msgs.messages[0];
    if (!first) return;
    const r = await api(`${base}/channels/${enc(channel)}/messages?limit=50&before=${first.ts}`);
    if (r.ok) setMsgs((s) => ({ ...s, messages: [...r.json.data.messages, ...s.messages], more: r.json.data.more }));
  }
  const post = (body) => api(`${base}/channels/${enc(channel)}/messages`, { method: 'POST', body });
  // Comments made in the preview go back where it was opened from.
  const previewPath = (t) => `/w/${enc(id)}/preview?channel=${enc(channel)}${t ? `&thread=${enc(t)}` : ''}`;
  const previewBtn = (t) =>
    html`<button
      type="button"
      class="head-tool-btn"
      title="See the app and comment on it for an agent"
      aria-label="Preview the app"
      onClick=${() => navigate(previewPath(t))}
    >
      <span class="head-tool-icon" aria-hidden="true">▶</span>
      <span class="head-tool-label">Preview</span>
    </button>`;
  async function addChannel(e) {
    e.preventDefault();
    const r = await api(base + '/channels', { method: 'POST', body: { id: newCh.trim().toLowerCase() } });
    if (!r.ok) return setErr(errorText(r, 'Could not add the channel.'));
    setLists((l) => ({ ...l, channels: r.json.data }));
    setAdding(false);
    setNewCh('');
  }
  useEffect(() => {
    const key = (e) => {
      const k = e.key.toLowerCase();
      if (k === 'j' && (e.ctrlKey || e.metaKey) && !e.shiftKey) {
        e.preventDefault();
        setSwitcher((v) => !v);
      } else if (k === 'f' && (e.ctrlKey || e.metaKey) && e.shiftKey) {
        e.preventDefault();
        searchBox.current?.focus();
      } else if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        // Alt+↑/↓: previous / next channel in the sidebar; with Shift, the previous / next unread one.
        const { order, unread, go: open, current } = navRef.current;
        const list = e.shiftKey ? order.filter((x) => x === current || unread(x)) : order;
        const i = list.indexOf(current);
        if (list.length < 2) return;
        e.preventDefault();
        const step = e.key === 'ArrowDown' ? 1 : -1;
        open(list[(i + step + list.length) % list.length]);
      }
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, []);

  async function search(e, text = query, tab = searchTab) {
    e?.preventDefault();
    const q = text.trim();
    if (!q) return;
    setSuggestOn(false);
    lsSet(recentKey, JSON.stringify([q, ...recentSearches.filter((x) => x !== q)].slice(0, 5)));
    setSide({ kind: 'search', q });
    setSearchTab(tab);
    setResults(null);
    const r = await api(`${base}/search?q=${enc(q)}${tab === 'files' ? '&files=1' : ''}`);
    setResults(r.ok ? r.json.data : []);
    if (!r.ok) setErr(errorText(r, 'Search failed.'));
  }
  async function openMentions() {
    setMenu(false);
    setSide({ kind: 'mentions' });
    setResults(null);
    const r = await api(`${base}/mentions`);
    setResults(r.ok ? r.json.data : []);
  }
  async function openPins() {
    setSide({ kind: 'pins' });
    setResults(null);
    const r = await api(`${base}/channels/${enc(channel)}/pins`);
    setResults(r.ok ? r.json.data : []);
  }

  // What every message needs, in one object.
  const threadWorkflows = new Map();
  for (const m of msgs.messages) {
    if (m.threadWorkflow?.workflow) threadWorkflows.set(m.id, m.threadWorkflow.workflow);
  }
  for (const m of threadMsgs) {
    if (m.thread && m.leadWorkflow && !m.deleted) threadWorkflows.set(m.thread, m.leadWorkflow);
  }
  for (const e of ephemeral) {
    if (e.channel === channel && e.thread && e.leadWorkflow) {
      threadWorkflows.set(e.thread, e.leadWorkflow);
    }
  }

  // The image viewer steps through the images of the channel, then the open thread.
  const images = [...msgs.messages, ...threadMsgs.slice(1)].flatMap((m) =>
    (m.files ?? []).filter(isImage).map((f) => ({ url: fileUrl(id, f), name: f.name, author: m.author, ts: m.ts }))
  );
  const c = {
    ...messageActions({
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
    }),
    threadUnreads,
  };

  // Re-read the channel's pins when it changes or a loaded message is pinned or unpinned.
  const pinKey = msgs.messages
    .filter((m) => m.pinned)
    .map((m) => m.id)
    .join();
  useEffect(() => {
    let live = true;
    const load = () =>
      api(`api/workspaces/${enc(id)}/channels/${enc(channel)}/pins`).then(
        (r) => live && setPins((old) => (r.ok ? r.json.data : old))
      );
    setPins([]);
    void load();
    const off = onResync(load);
    return () => {
      live = false;
      off();
    };
  }, [id, channel, pinKey]);
  /** `/` commands typed in a composer. Returns a response when the text was a command (nothing is posted). */
  async function slash(text) {
    return runSlashCommand({
      text,
      agents,
      setEphemeral,
      channel,
      slashList,
      commands,
      base,
      setQuery,
      setSide,
      setResults,
      ws,
      openMeeting: (topic) => setMeetingDraft({ topic }),
    });
  }
  const send = async (body) =>
    body.text.startsWith('/') && !body.files && !body.at && !peer
      ? ((await slash(body.text)) ?? post(body))
      : post(body);

  if (!ws)
    return html`<main class="page">
      ${err ? html`<p class="error" role="alert">${err}</p>` : html`<p class="lead">Loading…</p>`}
      <a class="btn self-start" href=${BASE + 'home'} onClick=${link('/home')}>All workspaces</a>
    </main>`;

  const dm = lists.dms.find((d) => d.id === channel);
  const ch = lists.channels.find((x) => x.id === channel);
  const chName = (x) => lists.channels.find((y) => y.id === x)?.name ?? x;
  const title = dm ? dm.name : `#${chName(channel)}`;
  // A channel click leaves a full view (Threads, All files, Drafts, Scheduled, Saved), even onto the same channel.
  const go = (x) => (e) => {
    if (!(e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0))
      setSide((s) => (s && FULL_VIEWS.has(s.kind) ? null : s));
    return link(`/w/${enc(id)}/c/${enc(x)}`)(e);
  };
  setChannelPath((n) => (lists.channels.some((x) => x.id === n) ? `/w/${enc(id)}/c/${enc(n)}` : null));
  const { editTopic, renameChannel, setArchived, setReadOnly } = channelActions({
    base,
    setLists,
    setAsk,
    chName,
    lists,
    toast,
  });
  const { href, isUnread, muted, dropOn, render, groups, isPerson, newCategory, sideApi } = sidebarModel({
    id,
    channel,
    lists,
    reads,
    threadUnreadChannels,
    find,
    sb,
    setMenu,
    go,
    channelRooms,
    unread,
    rowMenu,
    setRowMenu,
    agents,
    status,
    chName,
    unreadsOnly,
    favs,
    navRef,
    putSb,
    setAsk,
    setUnread,
    toggleFav,
    toast,
    amAdmin,
    setArchived,
    renameChannel,
    editTopic,
  });
  const newIndex = newAfter ? firstNewIndex(msgs.messages, newAfter, meName) : -1;
  const threadNewIndex =
    thread && threadNewAfter !== null && threadMsgs.length > 1
      ? threadMsgs.findIndex(
          (m, i) =>
            i > 0 && m.ts > threadNewAfter && !m.deleted && !(m.author.kind === 'human' && m.author.id === meName)
        )
      : -1;
  const dmState = dm ? statusOf(status[dm.agentId]) : null;

  const gridVars =
    (widths.side ? `--side-w:${widths.side}px;` : '') + (widths.thread ? `--thread-w:${widths.thread}px;` : '');
  const [wsMenu, setWsMenu] = useState(false);
  const wsMenuRef = useRef(null);
  useDismiss(wsMenu, wsMenuRef, () => setWsMenu(false));
  if (view !== 'settings' && lists.channels.length > 0 && !ch && !dm)
    return html`<main class="page" aria-labelledby="missing-channel-title">
      <h1 id="missing-channel-title">Channel not found</h1>
      <p>This channel is no longer available in this workspace.</p>
      <a class="btn self-start" href=${href('general')} onClick=${go('general')}>Open #general</a>
    </main>`;
  const { threadControls, threadHeaderActions, leftNote, renderThread } = threadParts({
    thread,
    peer,
    threadMsgs,
    threadNewIndex,
    id,
    channel,
    amAdmin,
    previewBtn,
    ephemeral,
    threadSummary,
    c,
    renderTypingBar,
    sendTyping,
    meName,
    setEditId,
    taskWorker,
    agents,
    lists,
    base,
    post,
    alsoSend,
    dm,
    setAlsoSend,
  });
  const isFav = favs.includes(channel);
  return html`<div class="ws-shell">
    <${GlobalHeader} me=${me} shell=${shell}>
      ${searchBoxView({
        search,
        ws,
        searchBox,
        query,
        suggestOn,
        suggestPick,
        setSuggestOn,
        setSuggestPick,
        setQuery,
        recentSearches,
        people,
        places,
        pickSuggest,
      })}
      <button
        class=${'g-icon g-at' + (side?.kind === 'mentions' ? ' on' : '')}
        onClick=${openMentions}
        aria-label="Recent mentions"
        title="Recent mentions"
      >
        @
      </button>
      <button
        class=${'g-icon' + (side?.kind === 'saved' ? ' on' : '')}
        onClick=${() => (setMenu(false), setSide({ kind: 'saved' }))}
        aria-label="Saved messages"
        title="Saved messages"
      >
        <${Icon} d=${ICON.saved} size=${18} />
      </button>
    <//>
    <div class="ws-body">
      <${TeamBar} id=${id} admin=${amAdmin} badges=${shell?.badges} />
      <div
        class=${'chat' +
        (side && !CH_VIEWS.has(side.kind) ? ' with-thread' : '') +
        (side && (viewingLive || threadWide || FULL_VIEWS.has(side.kind)) ? ' thread-wide' : '') +
        (viewingLive ? ' with-live' : '') +
        (menu ? ' menu-open' : '')}
        style=${gridVars}
      >
        ${chatSidebar({
          wsMenuRef,
          wsMenu,
          setWsMenu,
          ws,
          setAdding,
          setBrowse,
          amAdmin,
          id,
          view,
          newMenuRef,
          newMenu,
          setNewMenu,
          canDm,
          setNewDm,
          lists,
          href,
          go,
          find,
          setFind,
          unreadsOnly,
          setUnreadsOnly,
          openWide,
          setMenu,
          previewPath,
          openDrafts,
          openScheduled,
          setSide,
          side,
          channel,
          saved,
          threadUnread,
          groups,
          sb,
          putSb,
          dropOn,
          sideApi,
          newCategory,
          setAsk,
          guest,
          isPerson,
          render,
          adding,
          addChannel,
          newCh,
          setNewCh,
          setAddingAgents,
        })}
        ${menu &&
        html`<button
          type="button"
          class="drawer-scrim"
          aria-label="Close channels"
          onClick=${() => setMenu(false)}
        ></button>`}
        <${Resizer}
          prop="--side-w"
          from="left"
          label="Resize the sidebar"
          onSet=${(w) => setWidths((x) => ({ ...x, side: w }))}
        />

        ${view === 'settings'
          ? html`<div class="chat-main ws-settings-main">
              <${WorkspacePage}
                key=${id}
                id=${id}
                onLogoChange=${(logo) => setWs((current) => (current?.id === id ? { ...current, logo } : current))}
              />
            </div>`
          : view === 'preview'
            ? html`<main class="chat-main ws-preview-main" aria-label="Preview">
                ${ws &&
                html`<${PreviewPage}
                  key=${id + location.search}
                  ws=${ws}
                  ...${Object.fromEntries(
                    ['file', 'channel', 'thread'].map((k) => [k, new URLSearchParams(location.search).get(k) ?? ''])
                  )}
                />`}
              </main>`
            : view === 'code'
              ? html`<main class="chat-main ws-code-main" aria-label="Code editor">
                  ${ws &&
                  html`<${WorkspaceCodeEditor}
                    key=${id}
                    ws=${ws}
                    leadName=${agents.get(ws.lead)?.name}
                    renderMarkdown=${(text) =>
                      html`<div class="msg-text md">
                        <${Blocks} blocks=${mdBlocks(stripHtmlComments(text))} agents=${agents} />
                      </div>`}
                  />`}
                </main>`
              : html`<main class="chat-main" aria-labelledby="ch-title">
                  ${channelHead({
                    menu,
                    setMenu,
                    nameMenuRef,
                    nameMenu,
                    setNameMenu,
                    title,
                    peer,
                    dm,
                    setSide,
                    ch,
                    guest,
                    renameChannel,
                    channel,
                    editTopic,
                    sideApi,
                    setReadOnly,
                    setNotifyCh,
                    muted,
                    toggleFav,
                    isFav,
                    setArchived,
                    dmState,
                    dmSession: dm && !peer ? status[dm.agentId] : null,
                    agents,
                    meName,
                    previewBtn,
                    onStartMeeting: () => setMeetingDraft({ topic: '' }),
                    channelRoom,
                    amAdmin,
                    id,
                    ws,
                    pins,
                    openPins,
                    side,
                  })}
                  <${DecisionGatesBanner} workspaceId=${id} compact=${true} />
                  ${channelView({
                    side,
                    results,
                    c,
                    lists,
                    msgs,
                    channel,
                    pins,
                    openPins,
                    err,
                    setErr,
                    dm,
                    title,
                    peer,
                    ch,
                    ws,
                    amAdmin,
                    id,
                    guest,
                    editTopic,
                    send,
                    setSide,
                    ephemeral,
                    flash,
                    thread,
                    newIndex,
                    jumpTo,
                    older,
                    renderTypingBar,
                    typing,
                    setArchived,
                    leftNote,
                    chName,
                    agents,
                    meName,
                    setEditId,
                    slashList,
                    sendTyping,
                  })}
                </main>`}
        ${pageDialogs({
          ask,
          setAsk,
          notifyCh,
          id,
          lists,
          chName,
          prefs,
          setNotifyCh,
          side,
          ch,
          agents,
          ws,
          status,
          meName,
          amAdmin,
          guest,
          muted,
          channel,
          editTopic,
          renameChannel,
          sideApi,
          setSide,
          openPins,
          setArchived,
          base,
          setLists,
          addingAgents,
          setAddingAgents,
          setWs,
          toast,
          newDm,
          setNewDm,
          setMenu,
          browse,
          sb,
          setBrowse,
          putSb,
          switcher,
          isUnread,
          unread,
          setSwitcher,
          forwarding,
          title,
          setForwarding,
          pipSummary,
          roomSummary,
          pip,
          c,
          setPip,
        })}
        ${side?.kind === 'agent' &&
        html`<${AgentPanel}
          wsId=${id}
          ws=${ws}
          agentId=${side.id}
          agents=${agents}
          initialTab=${side.tab}
          onClose=${() => setSide(null)}
        />`}
        ${threadPanel({
          watchingChannel,
          title,
          setSide,
          channelRoom,
          channel,
          id,
          agents,
          ws,
          me,
          shell,
          c,
          side,
          planningMeeting,
          roomSummary,
          threadMsgs,
          threadWide,
          setThreadWide,
          threadHeaderActions,
          ThreadLayout,
          thread,
          renderThread,
          threadControls,
        })}
        ${sideViews({
          side,
          setSide,
          searchTab,
          search,
          results,
          c,
          lists,
          fileKind,
          setFileKind,
          threadTab,
          setThreadTab,
          readThreads,
          saved,
          setResults,
          toast,
          id,
        })}
        ${doc && html`<${DocViewer} doc=${doc} onClose=${() => setDoc(null)} agents=${agents} />`}
        ${viewer >= 0 &&
        html`<${Lightbox}
          images=${images}
          index=${viewer}
          setIndex=${setViewer}
          onClose=${() => setViewer(-1)}
          agents=${agents}
        />`}
        ${side &&
        html`<${Resizer}
          prop="--thread-w"
          from="right"
          label="Resize the side panel"
          onSet=${(w) => setWidths((x) => ({ ...x, thread: w }))}
        />`}
        ${note && html`<div class="toast" role="status">${note}</div>`}
        ${meetingDraft &&
        html`<${StartMeetingModal}
          initialTopic=${meetingDraft.topic}
          ws=${ws}
          agents=${agents}
          base=${base}
          channel=${channel}
          onClose=${() => setMeetingDraft(null)}
          onStarted=${(rootId) => {
            setMeetingDraft(null);
            setSide({ kind: 'thread', id: rootId, channel });
            toast('Meeting started');
          }}
        />`}
      </div>
    </div>
  </div>`;
}

function StartMeetingModal({ initialTopic, ws, agents, base, channel, onClose, onStarted }) {
  const available = (ws.agents || []).filter((id) => agents.has(id));
  const defaultPicked = (() => {
    const ordered = ws.lead && available.includes(ws.lead)
      ? [ws.lead, ...available.filter((id) => id !== ws.lead)]
      : available;
    return ordered.slice(0, 4);
  })();
  const [topic, setTopic] = useState(initialTopic || '');
  const [picked, setPicked] = useState(defaultPicked);
  const [rounds, setRounds] = useState(2);
  const action = usePageAction();

  const toggle = (aid) =>
    setPicked((prev) =>
      prev.includes(aid) ? prev.filter((x) => x !== aid) : prev.length < 6 ? [...prev, aid] : prev
    );

  const submit = (e) => {
    e.preventDefault();
    const cleanTopic = topic.trim();
    action.run('Starting meeting…', async () => {
      if (!cleanTopic) throw new Error('Enter a meeting topic.');
      if (picked.length < 2) throw new Error('Pick at least 2 participants.');
      const posted = await actionRequest(
        `${base}/channels/${enc(channel)}/messages`,
        { method: 'POST', body: { text: `Meeting: ${cleanTopic}` } },
        'Could not create meeting thread.'
      );
      const rootId = posted.json?.data?.id;
      if (!rootId) throw new Error('Server did not return a thread ID.');
      await actionRequest(
        `${base}/channels/${enc(channel)}/threads/${enc(rootId)}/discussion`,
        { method: 'POST', body: { topic: cleanTopic, participants: picked, rounds: Number(rounds) || 2 } },
        'Could not start meeting discussion.'
      );
      onStarted(rootId);
    });
  };

  return html`<${Sheet} title="Start a team meeting" onClose=${onClose}>
    <form class="stack" onSubmit=${submit}>
      <div class="field">
        <label for="mt-topic">Topic</label>
        <input
          id="mt-topic"
          type="text"
          maxlength="500"
          required
          placeholder="e.g. Plan authentication refactor"
          value=${topic}
          onInput=${(e) => setTopic(e.currentTarget.value)}
        />
      </div>
      <div class="field">
        <span class="field-label">Participants (${picked.length} selected · 2–6)</span>
        <div class="stack">
          ${available.map((aid) => {
            const ag = agents.get(aid);
            return html`<label key=${aid} class="pg-check-label">
              <input
                type="checkbox"
                checked=${picked.includes(aid)}
                disabled=${!picked.includes(aid) && picked.length >= 6}
                onChange=${() => toggle(aid)}
              />
              <span>${ag?.name || aid}${ws.lead === aid ? ' (Lead)' : ''}</span>
            </label>`;
          })}
        </div>
      </div>
      <div class="field">
        <label for="mt-rounds">Rounds</label>
        <select id="mt-rounds" value=${rounds} onChange=${(e) => setRounds(Number(e.currentTarget.value))}>
          <option value="1">1 — Quick check-in</option>
          <option value="2">2 — Standard discussion</option>
          <option value="3">3 — Deep review</option>
        </select>
      </div>
      <${ActionStatus} action=${action} />
      <div class="pg-actions">
        <button type="button" class="btn small" disabled=${!!action.busy} onClick=${onClose}>Cancel</button>
        <button
          type="submit"
          class="btn small primary"
          disabled=${!!action.busy || !topic.trim() || picked.length < 2}
        >
          ${action.busy || 'Start meeting'}
        </button>
      </div>
    </form>
  <//>`;
}
