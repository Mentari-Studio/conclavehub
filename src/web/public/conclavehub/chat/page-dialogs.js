/**
 * @fileoverview Dialogs and small windows a channel can open.
 */
import { html } from '../vendor/htm-preact-standalone-3.1.1.js';
import { AskText, ForwardDialog } from './dialogs.js';
import { ChannelInfo, ChannelNotify } from './channel-info.js';
import { api, errorText } from '../api.js';
import { AddAgentsDialog } from '../workspace/agents.js';
import { NewDirectMessage } from '../pro-panels.js';
import { navigate } from '../router.js';
import { enc } from './shared.js';
import { BrowseChannels, Switcher } from './channel-dialogs.js';
import { LivePip } from '../live-room/live-room.js';

/** At most one of each is open. */
export function pageDialogs({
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
}) {
  return html`${ask && html`<${AskText} ...${ask} onClose=${() => setAsk(null)} />`}
  ${notifyCh &&
  html`<${ChannelNotify}
    wsId=${id}
    ch=${notifyCh}
    label=${notifyCh.startsWith('dm-')
      ? (lists.dms.find((d) => d.id === notifyCh)?.name ?? notifyCh)
      : '#' + chName(notifyCh)}
    prefs=${prefs}
    onClose=${() => setNotifyCh(null)}
  />`}
  ${side?.kind === 'info' &&
  ch &&
  html`<${ChannelInfo}
    ch=${ch}
    wsId=${id}
    agents=${agents}
    wsAgents=${ws.agents}
    status=${status}
    c=${{
      me: meName,
      admin: amAdmin,
      guest,
      muted: muted(channel),
      editTopic: () => editTopic(channel),
      rename: () => renameChannel(channel),
      toggleMute: () => sideApi.toggleMute(channel),
      onAgent: (a) => setSide({ kind: 'agent', id: a }),
      openPins,
      openFiles: () => setSide({ kind: 'files' }),
      copyLink: () => sideApi.copyLink(channel),
      leave: () => sideApi.leave(channel),
      canArchive: sideApi.canArchive(channel),
      archive: () => setArchived(channel, true),
      unarchive: () => setArchived(channel, false),
      reload: () =>
        api(`${base}/channels`).then((r) => r.ok && setLists((l) => ({ ...l, channels: r.json.data.channels }))),
    }}
    onClose=${() => setSide(null)}
  />`}
  ${addingAgents &&
  ws &&
  html`<${AddAgentsDialog}
    agents=${[...agents.values()]}
    ws=${ws}
    onClose=${() => setAddingAgents(false)}
    onAdd=${async (ids) => {
      const r = await api(base, { method: 'PUT', body: { agents: [...ws.agents, ...ids] } });
      if (!r.ok) return errorText(r, 'Could not add the agents.');
      setWs(r.json.data);
      const c = await api(base + '/channels');
      if (c.ok) setLists(c.json.data);
      toast(ids.length > 1 ? `${ids.length} agents added.` : 'Agent added.');
    }}
  />`}
  ${newDm &&
  html`<${NewDirectMessage}
    wsId=${id}
    onOpen=${async (x) => {
      const r = await api(base + '/channels');
      if (r.ok) setLists(r.json.data);
      setNewDm(false);
      setMenu(false);
      setSide(null);
      navigate(`/w/${enc(id)}/c/${enc(x)}`);
    }}
    onClose=${() => setNewDm(false)}
  />`}
  ${browse &&
  html`<${BrowseChannels}
    channels=${lists.channels}
    left=${sb.left}
    current=${channel}
    onView=${(x) => (setBrowse(false), navigate(`/w/${enc(id)}/c/${enc(x)}`))}
    onJoin=${(x) => (
      putSb({ left: sb.left.filter((y) => y !== x) }),
      setBrowse(false),
      navigate(`/w/${enc(id)}/c/${enc(x)}`)
    )}
    onUnarchive=${(x) => setArchived(x, false)}
    onClose=${() => setBrowse(false)}
  />`}
  ${switcher &&
  html`<${Switcher}
    items=${[
      ...lists.channels.filter((x) => !x.archived).map((x) => ({ id: x.id, label: x.name ?? x.id, icon: '#' })),
      ...lists.dms.map((d) => ({ id: d.id, label: d.name, icon: '@' })),
    ].map((x) => ({
      ...x,
      recent: lists.lastTs?.[x.id] ?? 0,
      unread: isUnread(x.id),
      mentions: unread[x.id] ?? 0,
    }))}
    onPick=${(x) => (setSwitcher(false), navigate(`/w/${enc(id)}/c/${enc(x)}`))}
    onClose=${() => setSwitcher(false)}
  />`}
  ${forwarding &&
  html`<${ForwardDialog}
    m=${forwarding}
    lists=${lists}
    wsId=${id}
    from=${title}
    onClose=${() => setForwarding(null)}
    onDone=${(to) => (setForwarding(null), toast('Forwarded to ' + to))}
  />`}
  ${(pipSummary?.live || pipSummary?.needs) &&
  !roomSummary &&
  html`<${LivePip}
    summary=${pipSummary}
    agents=${agents}
    where=${pip.channel.startsWith('dm-')
      ? (lists.dms.find((d) => d.id === pip.channel)?.name ?? pip.channel)
      : '#' + chName(pip.channel)}
    onReturn=${() => c.backToRoom(pip)}
    onClose=${() => setPip(null)}
  />`}`;
}
