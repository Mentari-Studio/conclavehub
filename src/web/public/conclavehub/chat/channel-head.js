/**
 * @fileoverview The top of a channel: name menu, topic, tools and tabs.
 */
import { html } from '../vendor/htm-preact-standalone-3.1.1.js';
import { directMessageNote } from '../pro-panels.js';
import { STATUS_LABEL, StatusDot } from './people.js';
import { inline } from './message-body.js';
import { BASE, link } from '../router.js';
import { enc } from './shared.js';
import { ICON, Icon } from './icons.js';
import { CH_VIEWS } from './composer.js';

/** Header row and the Messages / Files / Pins tabs. */
export function channelHead({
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
  dmSession,
  agents,
  meName,
  previewBtn,
  onStartMeeting,
  channelRoom,
  amAdmin,
  id,
  ws,
  pins,
  openPins,
  side,
}) {
  return html`<header class="chat-head">
      <button class="btn menu-btn" aria-expanded=${menu} onClick=${() => setMenu(!menu)}>Channels</button>
      <span class="row-menu-wrap" ref=${nameMenuRef}>
        <h1 id="ch-title">
          <button
            type="button"
            class="ch-name-btn"
            aria-haspopup="menu"
            aria-expanded=${nameMenu}
            onClick=${() => setNameMenu(!nameMenu)}
          >
            ${title} <span aria-hidden="true">⌄</span>
          </button>
        </h1>
        ${nameMenu &&
        html`<div class="pop menu-pop name-pop" role="menu" onClick=${() => setNameMenu(false)}>
          ${!peer &&
          html`<button
            type="button"
            role="menuitem"
            onClick=${() => (dm ? setSide({ kind: 'agent', id: dm.agentId }) : setSide({ kind: 'info' }))}
          >
            ${dm ? `About ${dm.name}` : 'View info'}
          </button>`}
          ${ch &&
          !ch.archived &&
          !guest &&
          html`<button type="button" role="menuitem" onClick=${() => renameChannel(channel)}>Rename channel…</button>
            <button type="button" role="menuitem" onClick=${() => editTopic(channel)}>Edit topic…</button>
            ${sideApi.canArchive(channel) &&
            html`<button type="button" role="menuitem" onClick=${() => setReadOnly(channel, !ch.readOnly)}>
              ${ch.readOnly ? 'Let agents post here' : 'Make read-only…'}
            </button>`}`}
          <button type="button" role="menuitem" onClick=${() => (setNameMenu(false), setNotifyCh(channel))}>
            Notification preferences…
          </button>
          <button type="button" role="menuitem" onClick=${() => sideApi.toggleMute(channel)}>
            ${muted(channel) ? 'Unmute' : 'Mute'} ${dm ? 'conversation' : 'channel'}
          </button>
          <button type="button" role="menuitem" onClick=${() => toggleFav(channel)}>
            ${isFav ? 'Remove from favorites' : 'Add to favorites'}
          </button>
          <button type="button" role="menuitem" onClick=${() => sideApi.copyLink(channel)}>Copy link</button>
          ${ch &&
          !ch.archived &&
          html`<button type="button" role="menuitem" onClick=${() => sideApi.leave(channel)}>Leave channel</button>`}
          ${ch &&
          (ch.archived
            ? html`<button type="button" role="menuitem" onClick=${() => setArchived(channel, false)}>
                Unarchive channel
              </button>`
            : sideApi.canArchive(channel) &&
              html`<button type="button" role="menuitem" class="danger" onClick=${() => setArchived(channel, true)}>
                Archive channel
              </button>`)}
        </div>`}
      </span>
      ${ch?.archived && html`<span class="tag">Archived</span>`}
      ${ch?.readOnly &&
      !ch.archived &&
      html`<span class="tag" title="Only you post here. Agents read it but never answer.">Read-only</span>`}
      <button
        class=${'fav-btn' + (isFav ? ' on' : '')}
        aria-pressed=${isFav}
        onClick=${() => toggleFav(channel)}
        title=${isFav ? 'Remove from favorites' : 'Add to favorites'}
        aria-label=${isFav ? 'Remove from favorites' : 'Add to favorites'}
      >
        ${isFav ? '★' : '☆'}
      </button>
      <span class="meta">
        ${peer
          ? directMessageNote(peer.name)
          : dm
            ? html`<${StatusDot} state=${dmState} /> ${STATUS_LABEL[dmState]}`
            : ch?.topic
              ? html`<span class="ch-topic ellipsis">${inline(ch.topic, agents, meName)}</span>`
              : ch &&
                !ch.archived &&
                !guest &&
                html`<button type="button" class="linkish small" onClick=${() => editTopic(channel)}>
                  Add a topic
                </button>`}
      </span>
      <span class="spacer"></span>
      ${!dm && !guest && previewBtn()}
      ${!dm &&
      !peer &&
      !ch?.archived &&
      !ch?.readOnly &&
      onStartMeeting &&
      ws.agents.length >= 2 &&
      (amAdmin || (!guest && ws.membersWakeAgents)) &&
      html`<button
        type="button"
        class="head-tool-btn"
        title="Start a structured meeting with your agents"
        aria-label="Start meeting"
        onClick=${onStartMeeting}
      >
        <span class="head-tool-icon" aria-hidden="true">
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.75"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
            <circle cx="9" cy="7" r="4" />
            <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
            <path d="M16 3.13a4 4 0 0 1 0 7.75" />
          </svg>
        </span>
        <span class="head-tool-label">Meet</span>
      </button>`}
      ${!dm &&
      (() => {
        const canWatch = Boolean(channelRoom?.live || channelRoom?.needs);
        const cls = 'head-tool-btn' + (channelRoom?.needs ? ' is-warn' : canWatch ? ' is-live' : '');
        return html`<button
          type="button"
          class=${cls}
          disabled=${!canWatch}
          title=${canWatch ? 'Watch the live work in this channel' : 'Nothing active in this channel'}
          aria-label=${channelRoom?.needs ? 'Watch live, needs your approval' : 'Watch live'}
          onClick=${() => canWatch && setSide({ kind: 'channel-live' })}
        >
          <span class="head-tool-icon" aria-hidden="true">
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
              <circle cx="12" cy="12" r="3" />
            </svg>
          </span>
          <span class="head-tool-label">Watch live</span>
          ${(channelRoom?.needs || canWatch) && html`<span class="head-tool-dot" aria-hidden="true"></span>`}
        </button>`;
      })()}
      ${!dm &&
      amAdmin &&
      html`<a
        class="head-count"
        href=${`${BASE}w/${enc(id)}/settings`}
        onClick=${link(`/w/${enc(id)}/settings`)}
        title="Team"
        aria-label=${`${ws.agents.length} agents in this workspace`}
        ><${Icon} d=${ICON.team} size=${16} />${ws.agents.length}</a
      >`}
      ${dm &&
      !peer &&
      html`<button class="btn small" onClick=${() => setSide({ kind: 'agent', id: dm.agentId })}>
        About ${dm.name}
      </button>`}
    </header>
    <div class="ch-tabs" role="toolbar" aria-label="Channel views">
      ${[
        ['', 'Messages', () => setSide(null)],
        ['files', 'Files', () => setSide({ kind: 'files' })],
        ['pins', `Pins${pins.length ? ` (${pins.length})` : ''}`, openPins],
        ...(dm && !peer
          ? [['session', dmSession?.cli ? `Session (${dmSession.cli})` : 'Session', () => setSide({ kind: 'session' })]]
          : []),
      ].map(
        ([k, label, fn]) =>
          html`<button
            key=${k}
            type="button"
            class=${(side?.kind ?? '') === k || (!k && !CH_VIEWS.has(side?.kind)) ? 'on' : ''}
            aria-pressed=${(side?.kind ?? '') === k}
            onClick=${fn}
          >
            ${label}
          </button>`
      )}
    </div>`;
}
