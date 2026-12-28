/**
 * @fileoverview The middle of a channel: messages, pins or files, and the composer.
 */
import { html } from '../vendor/htm-preact-standalone-3.1.1.js';
import { CH_VIEWS, Composer } from './composer.js';
import { AgentTerminal } from '../agent-panel.js';
import { ResultList } from './search.js';
import { FileLinks, draftPrefix } from './views.js';
import { PinBar } from './pin-bar.js';
import { directMessageNote } from '../pro-panels.js';
import { BASE, link } from '../router.js';
import { NO_AGENTS, enc } from './shared.js';
import { MessageList, withEphemeral } from './message-list.js';

/** Everything below the tabs of a channel. */
export function channelView({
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
}) {
  const autoLead =
    channel === 'general' &&
    !dm &&
    !peer &&
    !ch?.readOnly &&
    Boolean(ws.lead) &&
    (amAdmin || (!guest && ws.membersWakeAgents));
  return html`${CH_VIEWS.has(side?.kind)
    ? html`<div
        class=${'ch-view' + (side.kind === 'session' ? ' is-session' : '')}
        role="region"
        aria-label=${side.kind === 'pins'
          ? 'Pinned messages'
          : side.kind === 'session'
            ? 'Active session'
            : 'Files and links'}
      >
        ${side.kind === 'pins' &&
        html`<${ResultList}
          items=${results}
          c=${c}
          lists=${lists}
          empty="Nothing pinned yet. Use a message's ⋯ menu to pin it."
        />`}
        ${side.kind === 'files' &&
        html`<${FileLinks}
          items=${[...msgs.messages].reverse()}
          c=${c}
          lists=${lists}
          channel=${channel}
          empty="No files or links in this channel yet."
        />`}
        ${side.kind === 'session' &&
        dm &&
        !peer &&
        html`<${AgentTerminal} wsId=${id} agent=${agents.get(dm.agentId) ?? { id: dm.agentId, name: dm.name }} />`}
      </div>`
    : html`<${PinBar} key=${channel} pins=${pins} onJump=${c.jump} onList=${openPins} />`}
  ${err &&
  html`<div class="error chat-err" role="alert">
    <span>${err}</span>
    <button type="button" class="icon-btn" aria-label="Dismiss error" onClick=${() => setErr('')}>×</button>
  </div>`}
  ${!CH_VIEWS.has(side?.kind) &&
  html`${!msgs.loaded && !err
    ? html`<p class="hint chat-loading">Loading messages…</p>`
    : msgs.loaded && msgs.messages.length === 0
      ? html`<div class="ch-intro">
          <h2>${dm ? dm.name : `Beginning of ${title}`}</h2>
          <p>
            ${peer
              ? `This is the start of your conversation with ${peer.name}. ${directMessageNote(peer.name)}`
              : dm
                ? `This is your direct message with ${dm.name}. Anything you write here goes to them.`
                : channel === 'agent-chat'
                  ? 'Work agents hand to each other shows up here, one thread per task.'
                  : ch?.readOnly
                    ? 'Only you post here. Agents can read it but never answer or write.'
                    : autoLead
                      ? 'Messages you send here go to @Lead automatically unless you switch to Note only or @mention another agent.'
                      : `Write here to talk to the team. ${ws.lead ? '@Lead gives work to the team; ' : ''}@mention an agent to ask them directly. A message that names nobody wakes no agent.`}
          </p>
          ${!dm &&
          !ch?.archived &&
          html`<div class="row-btns start">
            ${amAdmin &&
            html`<a class="btn small" href=${`${BASE}w/${enc(id)}/settings`} onClick=${link(`/w/${enc(id)}/settings`)}
              >Add agents</a
            >`}
            ${!guest &&
            html`<button type="button" class="btn small" onClick=${() => editTopic(channel)}>
              ${ch?.topic ? 'Edit topic' : 'Set a topic'}
            </button>`}
          </div>`}
          ${!dm &&
          !ch?.archived &&
          !ch?.readOnly &&
          channel !== 'agent-chat' &&
          ws.agents.length > 0 &&
          html`<div class="starter-prompts" aria-label="Suggested prompts">
            ${[
              'Summarize this workspace and recent files',
              'List open tasks and suggest next steps',
              'Run a quick status check with the team',
            ].map(
              (prompt) =>
                html`<button
                  key=${prompt}
                  type="button"
                  class="starter-chip"
                  onClick=${() => send({ text: ws.lead ? `@Lead ${prompt}` : prompt })}
                >
                  ${prompt}
                </button>`
            )}
          </div>`}
          ${dm &&
          !peer &&
          html`<button type="button" class="btn small" onClick=${() => setSide({ kind: 'agent', id: dm.agentId })}>
            About ${dm.name}
          </button>`}
        </div>`
      : html`<${MessageList}
          messages=${withEphemeral(msgs.messages, ephemeral, channel)}
          c=${{ ...c, flash, active: thread }}
          label=${'Messages in ' + title}
          newIndex=${newIndex}
          follow=${!jumpTo}
          more=${msgs.more}
          onTop=${older}
        />`}
  ${renderTypingBar(channel, '', typing)}
  ${ch?.archived
    ? html`<p class="archived-note" role="status">
        You are viewing an archived channel. New messages cannot be posted.
        <button type="button" class="btn small" onClick=${() => setArchived(channel, false)}>Unarchive</button>
      </p>`
    : (leftNote ??
      html`<${Composer}
        id="compose-main"
        placeholder=${dm
          ? `Message ${dm.name}`
          : ch?.readOnly
            ? `Announce in #${chName(channel)} (agents read, never reply)`
            : !amAdmin && (guest || !ws.membersWakeAgents)
              ? `Message #${chName(channel)} (agents answer only admins here)`
              : autoLead
                ? `Message #${chName(channel)} (goes to @Lead automatically)`
                : `Message #${chName(channel)}${ws.lead ? ', @Lead to give work' : ''}`}
        wsId=${id}
        agents=${peer ? NO_AGENTS : agents}
        key=${'c-' + channel}
        draftKey=${draftPrefix(id) + channel}
        lead=${!dm && !peer && !!ws.lead}
        autoLead=${autoLead}
        crew=${!dm && !peer && !ch?.readOnly && !!ws.lead && ws.agents.length > 1}
        onEditLast=${() => {
          const last = [...msgs.messages]
            .reverse()
            .find((m) => !m.deleted && m.author.kind === 'human' && m.author.id === meName);
          if (last) setEditId(last.id);
        }}
        channels=${lists.channels.map((x) => x.id)}
        slash=${!peer && slashList}
        onSend=${(text, files, o) => send({ text, ...(files.length ? { files } : {}), ...o })}
        onTyping=${(active) => sendTyping(channel, '', active)}
      />`)}`}`;
}
