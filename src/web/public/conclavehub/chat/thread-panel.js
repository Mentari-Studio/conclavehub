/**
 * @fileoverview A thread beside the channel, and the Live Room of a thread or channel.
 */
import { html } from '../vendor/htm-preact-standalone-3.1.1.js';
import { ThreadTokenBudget } from '../live-room/token-budget.js';
import { ThreadGoalMiniBar } from './lead-workflow.js';
import { MessageList, withThreadEphemeral } from './message-list.js';
import { Composer } from './composer.js';
import { draftPrefix } from './views.js';
import { NO_AGENTS, enc } from './shared.js';
import { api } from '../api.js';
import { firstLine } from './pin-bar.js';
import { NO_ROOM_TASKS, SidePanel } from './side-panel.js';
import { LiveRoom } from '../live-room/live-room.js';

/** What the thread panel and the Live Room both show of a thread. */
export function threadParts({
  thread,
  peer,
  threadMsgs,
  threadNewIndex = -1,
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
}) {
  const threadControls = (mode = 'inline') =>
    html`${thread &&
    !peer &&
    threadMsgs.length > 0 &&
    html`<${ThreadTokenBudget}
      key=${`tokens-${mode}-${thread}`}
      mode=${mode}
      workspace=${id}
      channel=${channel}
      thread=${thread}
      canEdit=${amAdmin}
    />`}`;
  const threadHeaderActions = () => !peer && html`${threadControls('corner')} ${previewBtn(thread)}`;
  const leftNote =
    peer?.canPost === false
      ? html`<p class="archived-note" role="status">
          ${peer.name} is no longer in this workspace. You can read this conversation but not write in it.
        </p>`
      : null;
  const activeThreadGoal = thread
    ? ([...threadMsgs].reverse().find((m) => !m.deleted && m.leadWorkflow)?.leadWorkflow ??
      [...ephemeral]
        .reverse()
        .find((e) => e.channel === channel && e.thread === thread && e.leadWorkflow?.stage === 'goal')?.leadWorkflow)
    : null;
  const renderThread = ({ noteTo, clearNote, onPublished, inlineControls = true } = {}) =>
    html`${inlineControls && threadControls('inline')}
      ${activeThreadGoal &&
      html`<${ThreadGoalMiniBar}
        workflow=${activeThreadGoal}
        meeting=${threadSummary}
        onWatch=${() => c.onWatch(thread)}
      />`}
      <div class="thread-stage">
        <${MessageList}
          messages=${withThreadEphemeral(threadMsgs, ephemeral, channel, thread)}
          c=${c}
          inThread=${true}
          label=${'Thread messages ' + (thread ?? '')}
          newIndex=${threadNewIndex}
          follow=${threadNewIndex < 0}
          rootDivider=${true}
        />
      </div>
      ${renderTypingBar(channel, thread)}
      ${leftNote ??
      html`<${Composer}
        id="compose-thread"
        key=${'t-' + thread + (noteTo ? '/note/' + noteTo : '')}
        draftKey=${draftPrefix(id) + channel + ':' + thread + (noteTo ? ':note:' + noteTo : '')}
        onTyping=${noteTo ? undefined : (active) => sendTyping(channel, thread, active)}
        onEditLast=${noteTo
          ? undefined
          : () => {
              const last = [...threadMsgs]
                .reverse()
                .find((m) => !m.deleted && m.author.kind === 'human' && m.author.id === meName);
              if (last) setEditId(last.id);
            }}
        placeholder=${noteTo
          ? 'Write a private note…'
          : channel === 'agent-chat'
            ? `Your reply goes to ${taskWorker ? (agents.get(taskWorker)?.name ?? taskWorker) : 'the worker'} as an instruction…`
            : 'Reply to thread…'}
        wsId=${id}
        agents=${peer ? NO_AGENTS : agents}
        channels=${lists.channels.map((x) => x.id)}
        onSend=${async (text, files, o) => {
          if (noteTo) {
            return api(`${base}/channels/${enc('dm-' + noteTo)}/messages`, {
              method: 'POST',
              body: {
                text: `${text}\n\nAbout this thread: ${c.linkTo({ channel, id: thread })}`,
                ...(files.length ? { files } : {}),
                ...o,
              },
            });
          }
          const r = await post({ text, thread, ...(files.length ? { files } : {}), ...o });
          if (r.ok && !o.at) onPublished?.(text);
          if (r.ok && alsoSend && !dm && !o.at) {
            const root = firstLine(threadMsgs[0]?.text ?? '').slice(0, 120);
            await post({ text: `> ${threadMsgs[0]?.author.name ?? ''}: ${root}\n\n${text}` });
          }
          return r;
        }}
      >
        ${noteTo &&
        html`<p class="live-thread-note meta">
          Private note to <strong>${agents.get(noteTo)?.name ?? noteTo}</strong>
          <button class="linkish" type="button" onClick=${clearNote}>Back to thread reply</button>
        </p>`}
        ${!dm &&
        !noteTo &&
        html`<label class="also-send">
          <input type="checkbox" checked=${alsoSend} onChange=${(e) => setAlsoSend(e.currentTarget.checked)} />
          Also send to #${channel}
        </label>`}
      <//>`}`;
  return { threadControls, threadHeaderActions, leftNote, renderThread };
}

/** Live Room of the channel, or the open thread. */
export function threadPanel({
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
}) {
  return html`${watchingChannel &&
  html`<${SidePanel} title="Live Room" sub=${title} cls="is-live" onClose=${() => setSide(null)}>
    ${channelRoom
      ? html`<${LiveRoom}
          key=${channel}
          origin=${{ workspace: id, channel }}
          summary=${channelRoom}
          agents=${agents}
          workspace=${ws}
          topic=${title}
          me=${me}
          profile=${shell?.profile}
          avatarUrl=${shell?.avatarUrl}
          onClose=${() => setSide(null)}
        >
          <ul class="live-agents live-channel-tasks" aria-label="Active work across threads">
            ${channelRoom.tasks.map(
              (task) =>
                html`<li class="live-agent" key=${task.id}>
                  <button type="button" class="linkish" onClick=${() => c.onWatch(task.origin.thread)}>
                    ${task.title}
                  </button>
                  <span class="meta">${agents.get(task.to)?.name ?? task.to}</span>
                </li>`
            )}
          </ul>
        <//>`
      : html`<header class="chat-head">
            <h2>Live Room</h2>
            <span class="spacer"></span>
            <button class="icon-btn" onClick=${() => setSide(null)} aria-label="Close Live Room">×</button>
          </header>
          <p class="live-room-empty" role="status">Room closed</p>`}
  <//>`}
  ${side?.kind === 'thread' &&
  html`<${SidePanel}
    title=${planningMeeting || roomSummary ? 'Live Room' : 'Thread'}
    sub=${roomSummary ? `${title} › ${firstLine(threadMsgs[0]?.text ?? '').slice(0, 60)}` : title}
    cls=${planningMeeting || roomSummary ? 'is-live' : ''}
    onClose=${() => (planningMeeting ? setSide({ ...side, planningMeeting: undefined }) : setSide(null))}
    wide=${threadWide}
    onWide=${() => setThreadWide(!threadWide)}
    actions=${!planningMeeting && !roomSummary && threadHeaderActions()}
  >
    ${planningMeeting
      ? html`<${LiveRoom}
          key=${planningMeeting.thread}
          origin=${{ workspace: id, channel: planningMeeting.channel, thread: planningMeeting.thread }}
          summary=${{ tasks: NO_ROOM_TASKS, startedAt: planningMeeting.startedAt }}
          initialDiscussion=${planningMeeting}
          agents=${agents}
          workspace=${ws}
          topic=${planningMeeting.topic}
          me=${me}
          profile=${shell?.profile}
          avatarUrl=${shell?.avatarUrl}
          onClose=${() => setSide({ ...side, planningMeeting: undefined })}
        />`
      : html`<${ThreadLayout}
          key=${thread}
          origin=${{ workspace: id, channel, thread }}
          summary=${roomSummary}
          agents=${agents}
          messages=${threadMsgs}
          workspace=${ws}
          topic=${firstLine(threadMsgs[0]?.text ?? '') || title}
          threadSubtitle=${title}
          me=${me}
          profile=${shell?.profile}
          avatarUrl=${shell?.avatarUrl}
          onClose=${() => setSide(null)}
          renderThread=${renderThread}
          threadControls=${() => threadControls('inline')}
        >
          ${roomSummary ? null : renderThread({ inlineControls: false })}
        <//>`}
  <//>`}`;
}
