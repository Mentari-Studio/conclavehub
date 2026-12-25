/**
 * @fileoverview What the channel sidebar shows: sections, their order, and what each row can do.
 */
import { BASE, navigate } from '../router.js';
import { enc } from './shared.js';
import { RowMenu, SIDE_DRAG } from './sidebar.js';
import { html } from '../vendor/htm-preact-standalone-3.1.1.js';
import { liveRoomId } from '../live-room/thread-live.js';
import { UNREAD_CAP, markRead } from './read-marks.js';
import { StatusDot, personIcon, statusOf } from './people.js';
import { agentAvatar } from '../avatar.js';

/** Sections with their rows, and the actions of a row menu. */
export function sidebarModel({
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
}) {
  const href = (x) => `${BASE}w/${enc(id)}/c/${enc(x)}`;
  const isUnread = (x) =>
    x !== channel && ((lists.lastTs?.[x] ?? 0) > (reads[x] ?? 0) || !!threadUnreadChannels?.has(x));
  const shown = (label) => !find || label.toLowerCase().includes(find.trim().toLowerCase());
  const muted = (x) => sb.muted.includes(x);
  const dropOn = (skey, before) => ({
    onDragOver: (e) => e.dataTransfer.types.includes(SIDE_DRAG) && e.preventDefault(),
    onDrop: (e) => {
      const x = e.dataTransfer.getData(SIDE_DRAG);
      if (!x) return;
      e.preventDefault();
      e.stopPropagation();
      moveItem(x, skey, before);
    },
  });
  const item = (x, label, extra, meta, skey) =>
    shown(label) &&
    html`<li key=${x} class=${'side-row' + (muted(x) ? ' muted' : '')} ...${dropOn(skey, x)}>
      <a
        href=${href(x)}
        draggable="true"
        onDragStart=${(e) => {
          e.dataTransfer.setData(SIDE_DRAG, x);
          e.dataTransfer.effectAllowed = 'move';
        }}
        onClick=${(e) => {
          setMenu(false);
          go(x)(e);
        }}
        aria-current=${x === channel ? 'page' : undefined}
        class=${(x === channel ? 'on' : '') + (isUnread(x) && !muted(x) ? ' unread' : '')}
      >
        ${extra}<span class="grow">${label}</span>
        ${channelRooms.get(liveRoomId({ workspace: id, channel: x }))?.needs &&
        html`<span class="action-dot" role="img" aria-label="Needs your approval"></span>`}
        ${muted(x) && html`<span class="side-meta" aria-label="muted" title="Muted">🔕</span>`}
        ${meta && html`<span class="side-meta">${meta}</span>`}
        ${unread[x] > 0 &&
        x !== channel &&
        !muted(x) &&
        html`<span class="count" aria-label=${unread[x] + (unread[x] === 1 ? ' mention' : ' mentions')}
          >${unread[x] >= UNREAD_CAP ? UNREAD_CAP + '+' : unread[x]}</span
        >`}
      </a>
      <span class="row-menu-wrap">
        <button
          type="button"
          class="row-menu-btn"
          aria-label=${'Options for ' + label}
          aria-haspopup="menu"
          aria-expanded=${rowMenu === x}
          onClick=${() => setRowMenu(rowMenu === x ? null : x)}
        >
          ⋯
        </button>
        ${rowMenu === x && html`<${RowMenu} x=${x} label=${label} c=${sideApi} onClose=${() => setRowMenu(null)} />`}
      </span>
    </li>`;
  const dmIcon = (d) =>
    d.username
      ? personIcon(d)
      : html`<span class="av-wrap"
          ><img
            class="av tiny"
            src=${agentAvatar(agents.get(d.agentId) ?? d)}
            alt=""
            width="20"
            height="20" /><${StatusDot} state=${statusOf(status[d.agentId])}
        /></span>`;
  const hashIcon = html`<span class="hash" aria-hidden="true">#</span>`;
  const archivedIcon = html`<span class="hash" aria-hidden="true">🗄</span>`;
  const lockIcon = html`<span class="hash" title="Private channel" aria-label="Private">🔒</span>`;
  // Where each item sits: favorites, else a category of the user's, else Channels / Direct messages.
  const visibleCh = lists.channels.filter((x) => x.id === channel || (!x.archived && !sb.left.includes(x.id)));
  const catOf = (x) => sb.categories.find((k) => k.items.includes(x));
  const label = (x) => (x.startsWith('dm-') ? (lists.dms.find((d) => d.id === x)?.name ?? x) : chName(x));
  const exists = (x) => visibleCh.some((y) => y.id === x) || lists.dms.some((d) => d.id === x);
  const sortItems = (ids, manual) => {
    const by =
      sb.sort === 'alpha'
        ? (a, b) => label(a).localeCompare(label(b))
        : sb.sort === 'recent'
          ? (a, b) => (lists.lastTs?.[b] ?? 0) - (lists.lastTs?.[a] ?? 0)
          : (a, b) => {
              const [i, j] = [manual.indexOf(a), manual.indexOf(b)];
              return (i < 0 ? 1e9 : i) - (j < 0 ? 1e9 : j);
            };
    return [...ids].sort(by);
  };
  const keep = (x) => !unreadsOnly || x === channel || isUnread(x) || unread[x] > 0;
  const render = (x, skey) => {
    const d = lists.dms.find((y) => y.id === x);
    if (d) return item(d.id, d.name, dmIcon(d), undefined, skey);
    const ch = lists.channels.find((y) => y.id === x);
    return item(x, ch?.name ?? x, ch?.archived ? archivedIcon : ch?.private ? lockIcon : hashIcon, null, skey);
  };
  const free = (x) => !favs.includes(x) && !catOf(x);
  const groups = [
    { key: 'favorites', label: 'Favorites', ids: favs.filter(exists), manual: favs },
    ...sb.categories.map((k) => ({ key: k.id, label: k.name, ids: k.items.filter(exists), manual: k.items, cat: k })),
    {
      key: 'channels',
      label: 'Channels',
      ids: visibleCh.map((x) => x.id).filter(free),
      manual: sb.order,
      always: true,
    },
    {
      key: 'dms',
      label: 'Direct messages',
      ids: lists.dms.map((d) => d.id).filter(free),
      manual: sb.order,
      always: true,
    },
  ].map((g) => ({ ...g, ids: sortItems(g.ids, g.manual).filter(keep) }));
  // Direct messages: people first (the unread ones on top), then the agents.
  const isPerson = (x) => lists.dms.some((d) => d.id === x && d.username);
  const dmRank = (x) => (!isPerson(x) ? 2 : isUnread(x) || unread[x] > 0 ? 0 : 1);
  groups.find((g) => g.key === 'dms').ids.sort((a, b) => dmRank(a) - dmRank(b));
  // What Alt+↑/↓ walks: the sidebar as drawn (folded sections still count).
  navRef.current = {
    order: groups.flatMap((g) => g.ids),
    unread: (x) => !muted(x) && (isUnread(x) || unread[x] > 0),
    current: channel,
    go: (x) => navigate(`/w/${enc(id)}/c/${enc(x)}`),
  };
  function moveItem(x, skey, before) {
    const strip = (list) => list.filter((y) => y !== x);
    const put = (list) => {
      const out = strip(list);
      const i = before && before !== x ? out.indexOf(before) : -1;
      i < 0 ? out.push(x) : out.splice(i, 0, x);
      return out;
    };
    const cats = sb.categories.map((k) => ({ ...k, items: k.id === skey ? put(k.items) : strip(k.items) }));
    const patch = {
      favs: skey === 'favorites' ? put(favs) : strip(favs),
      categories: cats,
      order: skey === 'channels' || skey === 'dms' ? put(sb.order) : sb.order,
    };
    if (before && sb.sort !== 'manual') patch.sort = 'manual';
    putSb(patch);
  }
  const newCategory = (x) =>
    setAsk({
      title: 'New category',
      label: 'Name',
      max: 40,
      onSave: (name) => name && addCategory(x, name),
    });
  const addCategory = (x, name) => {
    const k = { id: 'cat-' + Math.random().toString(36).slice(2, 10), name: name.trim().slice(0, 40), items: [] };
    const strip = (list) => list.filter((y) => y !== x);
    putSb({
      favs: x ? strip(favs) : favs,
      categories: [
        ...sb.categories.map((c) => ({ ...c, items: x ? strip(c.items) : c.items })),
        { ...k, items: x ? [x] : [] },
      ],
    });
  };
  const sideApi = {
    unread: (x) => isUnread(x) || unread[x] > 0,
    markRead: (x) => {
      markRead(id, x, lists.lastTs?.[x] ?? Date.now());
      setUnread((u) => ({ ...u, [x]: 0 }));
    },
    isFav: (x) => favs.includes(x),
    toggleFav,
    isMuted: muted,
    toggleMute: (x) => putSb({ muted: muted(x) ? sb.muted.filter((y) => y !== x) : [...sb.muted, x] }),
    categories: sb.categories,
    catOf,
    moveTo: (x, key) => moveItem(x, key),
    newCategory,
    copyLink: async (x) => {
      try {
        await navigator.clipboard.writeText(new URL(href(x), location.href).href);
        toast('Link copied');
      } catch {
        toast('Could not copy the link.');
      }
    },
    isChannel: (x) => !x.startsWith('dm-'),
    leave: (x) => {
      putSb({ left: [...sb.left.filter((y) => y !== x), x], favs: favs.filter((y) => y !== x) });
      toast(`You left #${x}. Find it again in Browse channels.`);
      if (x === channel) navigate(`/w/${enc(id)}/c/general`);
    },
    canArchive: (x) => amAdmin && !x.startsWith('dm-') && x !== 'general' && x !== 'agent-chat',
    archive: (x) => setArchived(x, true),
    rename: (x) => renameChannel(x),
    editTopic: (x) => editTopic(x),
  };
  return { href, isUnread, muted, dropOn, render, groups, isPerson, newCategory, sideApi };
}
