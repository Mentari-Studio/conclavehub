/** @fileoverview The Live Room's side drawer: people, thread controls, one agent's activity, decisions, transcript. */
import { html } from '../vendor/htm-preact-standalone-3.1.1.js';
import { agentAvatar } from '../avatar.js';
import { Body } from '../chat/message-body.js';
import { BASE } from '../router.js';
import { ICON, Icon } from './icons.js';
import { ActivityDetails, DelegationTree } from './tile-activity.js';
import { initialsSvg } from './tile.js';

const TITLE = { Settings: 'Thread controls', Tree: 'Delegation tree' };

const faceOf = (ag) => (ag.still ? BASE + ag.still : agentAvatar(ag));

function PersonRow({ face, fallback, name, tag, state, pinned, onPin, onNote }) {
  return html`<li class="meet-person-row">
    <img
      class="meet-person-av"
      src=${face}
      onError=${fallback &&
      ((e) => {
        e.currentTarget.src = fallback;
      })}
      alt=""
      width="24"
      height="24"
    />
    <span class="meet-person-name">${name}${tag}</span>
    <span class="meet-person-state">${state}</span>
    <span class="meet-person-acts">
      <button
        type="button"
        class="meet-person-btn"
        aria-label=${'Pin ' + name}
        title=${pinned ? 'Unpin' : 'Pin'}
        aria-pressed=${pinned}
        onClick=${onPin}
      >
        <${Icon} d=${ICON.pin} size=${16} />
      </button>
      ${onNote &&
      html`<button
        type="button"
        class="meet-person-btn"
        aria-label=${'Private note to ' + name}
        title="Private note"
        onClick=${onNote}
      >
        <${Icon} d=${ICON.note} size=${16} />
      </button>`}
    </span>
  </li>`;
}

function People({ m, me, agents, name, states, pinned, onPin, onNote }) {
  return html`<div class="meet-drawer-people">
    <ol class="meet-people-list">
      <${PersonRow}
        key=${me.id}
        face=${me.avatarUrl || initialsSvg(me.name)}
        fallback=${initialsSvg(me.name)}
        name=${me.name}
        tag=${html` <span class="meet-person-you">(you)</span>`}
        state=${states[me.id].label}
        pinned=${pinned === me.id}
        onPin=${() => onPin(me.id)}
      />
      ${m.participants.map(
        (a) =>
          html`<${PersonRow}
            key=${a}
            face=${faceOf(agents.get(a) ?? { id: a, name: a })}
            name=${name(a)}
            tag=${m.moderator === a && html` <span class="meet-person-tag">Mod</span>`}
            state=${states[a].label}
            pinned=${pinned === a}
            onPin=${() => onPin(a)}
            onNote=${onNote && (() => onNote(a))}
          />`
      )}
    </ol>
  </div>`;
}

/** Every message as a Mattermost post: avatar, name and time, then the text with its Markdown. */
function Transcript({ turns, agents, name, copy }) {
  const copyAll = () => copy(turns.map((t) => `${name(t.by)}: ${t.text}`).join('\n\n'), 'Transcript');
  return html`<div class="meet-transcript">
    <button class="btn small meet-icon-btn" onClick=${copyAll}>
      <${Icon} d=${ICON.copy} size=${14} /><span>Copy transcript</span>
    </button>
    <ol class="turns">
      ${turns.map((t, i) => {
        const mine = t.by === 'human';
        return html`<li key=${i} class=${'turn' + (mine ? ' mine' : '')}>
          ${mine
            ? html`<span class="turn-av turn-av-me" aria-hidden="true">Y</span>`
            : html`<img
                class="turn-av"
                src=${faceOf(agents.get(t.by) ?? { id: t.by, name: t.by })}
                alt=""
                width="32"
                height="32"
              />`}
          <div class="turn-main">
            <div class="meet-message-meta">
              <strong class="msg-who">${name(t.by)}</strong>
              <span class="meta">${new Date(t.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
            </div>
            <${Body} text=${t.text} agents=${agents} />
          </div>
        </li>`;
      })}
    </ol>
  </div>`;
}

export function RoomDrawer({
  tab,
  detail,
  m,
  me,
  agents,
  name,
  states,
  feed,
  pinned,
  pageVisible,
  delegatedTo,
  onPin,
  onNote,
  copy,
  onClose,
  closeRef,
  children,
}) {
  const shown = feed.agents[detail];
  return html`<aside
    id="meeting-panel"
    class=${'meet-chat meet-drawer drawer-' + tab.toLowerCase()}
    aria-labelledby="mt-chat"
  >
    <div class="meet-drawer-head">
      <h2 id="mt-chat">${tab === 'Agents' ? `People (${m.participants.length + 1})` : (TITLE[tab] ?? tab)}</h2>
      <button
        type="button"
        ref=${closeRef}
        class="btn small meet-icon-btn meet-drawer-close"
        aria-label="Close panel"
        onClick=${onClose}
      >
        <${Icon} d=${ICON.close} size=${18} />
      </button>
    </div>
    ${tab === 'Agents' &&
    html`<${People}
      m=${m}
      me=${me}
      agents=${agents}
      name=${name}
      states=${states}
      pinned=${pinned}
      onPin=${onPin}
      onNote=${onNote}
    />`}
    ${tab === 'Settings' && html`<div class="meet-settings live-room-thread-settings">${children}</div>`}
    ${tab === 'Activity' &&
    detail &&
    html`<${ActivityDetails}
      activity=${shown && { ...shown, prompt: undefined, thought: undefined }}
      name=${name(detail)}
      visible=${pageVisible}
      delegated=${delegatedTo(detail)}
    />`}
    ${tab === 'Tree' && html`<${DelegationTree} tasks=${feed.tasks} name=${name} />`}
    ${tab === 'Decisions' &&
    html`<section class="meet-decisions">
      ${m.summary
        ? html`<div class="dec-card">
            <h3 class="dec-label">Summary</h3>
            <${Body} text=${m.summary} agents=${agents} />
          </div>`
        : html`<p class="meta">Summaries and decisions posted in the thread appear here.</p>`}
    </section>`}
    ${tab === 'Transcript' && html`<${Transcript} turns=${m.turns} agents=${agents} name=${name} copy=${copy} />`}
  </aside>`;
}
