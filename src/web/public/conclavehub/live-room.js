/** Adapt the Calls room from 95b085b42 to workspace threads and delegated work. */
import { html, useEffect, useMemo, useRef, useState } from './vendor/htm-preact-standalone-3.1.1.js';
import { ActionDot } from './action-dot.js';
import { api } from './api.js';
import { subscribe } from './events.js';
import { agentAvatar } from './avatar.js';
import { LiveMeeting } from './live-meeting.js';
import { liveRoomId, roomSessions, stopAll } from './thread-live.js';

const enc = encodeURIComponent;
const EMPTY = [];
const STATE = {
  needs: 'Needs you',
  working: 'Working',
  queued: 'Queued',
  failed: 'Failed',
  done: 'Done',
  cancelled: 'Cancelled',
};
const publicMessage = (message) => !message.deleted && !message.ephemeral && message.text?.trim();

export function LiveRoom({
  origin,
  summary,
  agents,
  workspace,
  topic,
  threadSubtitle,
  me,
  profile,
  avatarUrl,
  messages = EMPTY,
  initialDiscussion,
  renderThread,
  threadControls,
  onClose,
  children,
}) {
  const [discussion, setDiscussion] = useState(initialDiscussion ?? null);
  const discussionRevision = useRef(0);
  const discussionPath =
    origin.thread && !origin.channel.startsWith('dm-')
      ? `api/workspaces/${enc(origin.workspace)}/channels/${enc(origin.channel)}/threads/${enc(origin.thread)}/discussion`
      : null;
  useEffect(() => {
    if (!discussionPath) return;
    let open = true;
    const load = async () => {
      const revision = ++discussionRevision.current;
      const r = await api(discussionPath);
      if (open && revision === discussionRevision.current && r.ok) setDiscussion(r.json.data);
    };
    void load();
    const timer = setInterval(load, 3000);
    return () => {
      open = false;
      clearInterval(timer);
    };
  }, [discussionPath]);

  const participants = useMemo(
    () => [
      ...new Set(
        [
          ...(discussion?.participants ?? []),
          ...[...summary.tasks].sort((a, b) => a.createdAt - b.createdAt).flatMap((task) => [task.from, task.to]),
        ].filter((id) => id && id !== 'human')
      ),
    ],
    [summary.tasks, discussion?.participants]
  );
  const who = participants.join(',');
  const [chatSessions, setChatSessions] = useState({});
  const [channelMessages, setChannelMessages] = useState([]);
  useEffect(() => {
    if (!origin.thread) return;
    let open = true;
    const load = () =>
      Promise.all(
        participants.map(async (id) => {
          const r = await api(`api/workspaces/${enc(origin.workspace)}/agents/${enc(id)}/session`);
          return [id, r.ok ? r.json.data : null];
        })
      ).then((pairs) => {
        if (open) setChatSessions(Object.fromEntries(pairs));
      });
    void load();
    const timer = setInterval(load, 4000);
    return () => {
      open = false;
      clearInterval(timer);
    };
  }, [origin.workspace, origin.thread, who]);
  useEffect(() => {
    if (origin.thread) return;
    const threads = new Set(summary.tasks.map((task) => task.origin.thread));
    return subscribe('chat:message', ({ workspace, message }) => {
      if (workspace !== origin.workspace || message.channel !== origin.channel || !threads.has(message.thread)) return;
      setChannelMessages((list) =>
        [...list.filter((item) => item.id !== message.id), ...(publicMessage(message) ? [message] : [])]
          .sort((a, b) => a.ts - b.ts)
          .slice(-100)
      );
    });
  }, [origin.workspace, origin.channel, origin.thread, summary.tasks]);
  const sessions = useMemo(() => roomSessions(summary.tasks, chatSessions), [summary.tasks, chatSessions]);
  const runningDiscussion = discussion && discussion.phase !== 'ended';
  const meeting = useMemo(
    () => ({
      id: liveRoomId(origin),
      workspace: origin.workspace,
      channel: origin.channel,
      topic: discussion?.topic ?? topic,
      mode: 'free',
      moderator: discussion?.summarizer,
      participants,
      limits: { maxRounds: discussion?.rounds ?? 1 },
      state: runningDiscussion || (summary.tasks.length > 0 && (summary.live || summary.needs)) ? 'running' : 'ended',
      round: discussion?.round ?? 0,
      queue: runningDiscussion
        ? discussion.queue
        : summary.tasks.filter((task) => task.state === 'queued').map((task) => task.to),
      waiting: [],
      discussionSpeaker: runningDiscussion ? discussion.current : undefined,
      turns: (origin.thread ? messages : channelMessages)
        .filter((message) => publicMessage(message) && (origin.thread ? message.thread === origin.thread : true))
        .map((message) => ({
          id: message.id,
          by: message.author.kind === 'human' ? 'human' : message.author.id,
          text: message.text,
          ts: message.ts,
          round: 0,
        })),
      summary:
        messages.findLast(
          (message) => message.thread === origin.thread && message.discussionSummary && publicMessage(message)
        )?.text ?? '',
      decisions: [],
      notes: {},
      createdAt: Math.min(summary.startedAt, discussion?.startedAt ?? Infinity),
      startedAt: Math.min(summary.startedAt, discussion?.startedAt ?? Infinity),
      endedAt: summary.endedAt ?? (discussion?.phase === 'ended' ? discussion.turnStartedAt : undefined),
    }),
    [
      origin.workspace,
      origin.channel,
      origin.thread,
      participants,
      topic,
      summary.tasks,
      summary.startedAt,
      summary.endedAt,
      summary.live,
      summary.needs,
      messages,
      channelMessages,
      discussion,
      runningDiscussion,
    ]
  );

  const onAction = async (action) => {
    if (action !== 'stop') return { ok: false, json: { error: 'This control is unavailable for the thread.' } };
    const [failures, stopped] = await Promise.all([
      stopAll(summary),
      runningDiscussion && discussionPath ? api(discussionPath + '/stop', { method: 'POST' }) : null,
    ]);
    if (stopped?.ok) {
      discussionRevision.current++;
      setDiscussion(stopped.json.data);
    }
    return failures || stopped?.ok === false
      ? { ok: false, json: { error: 'Some work in this room could not be stopped.' } }
      : { ok: true };
  };
  if (meeting.state === 'ended')
    return html`<header class="chat-head">
        <h2>Live Room</h2>
        <span class="spacer"></span>
        <button type="button" class="icon-btn" onClick=${onClose} aria-label="Close Live Room">×</button>
      </header>
      <p class="live-room-empty" role="status">Meeting over</p>`;
  return html`<${LiveMeeting}
    room=${{ meeting, workspace, agents, sessions, onAction, onClose, renderThread, threadControls, threadSubtitle }}
    me=${me}
    profile=${profile}
    avatarUrl=${avatarUrl}
    language=${profile?.language}
    >${children}<//
  >`;
}

export function LivePip({ summary, agents, where, onReturn, onClose }) {
  const status = summary.needs ? 'needs' : summary.live ? 'live' : summary.failed ? 'failed' : 'done';
  const label = { needs: 'Needs you', live: 'Live', failed: 'Finished with failures', done: 'Finished' }[status];
  return html`<aside class=${'live-pip st-' + status} aria-label="Live Room, minimized">
    <button
      type="button"
      class="live-pip-main"
      onClick=${onReturn}
      aria-label=${'Back to the Live Room: ' + where + (summary.needs ? ', needs your approval' : '')}
    >
      <span class="live-pip-head"
        >${summary.needs && html`<${ActionDot} />`} <b>${label}</b> <span class="meta">${where}</span></span
      >
      <span class="live-pip-agents">
        ${summary.agents.map((a) => {
          const agent = agents.get(a.id) ?? { id: a.id, name: a.id };
          return html`<span
            key=${a.id}
            class=${'live-pip-agent st-' + a.state}
            title=${agent.name + ': ' + STATE[a.state]}
          >
            <img class="av" src=${agentAvatar(agent)} alt=${agent.name} width="28" height="28" />
          </span>`;
        })}
      </span>
    </button>
    <button type="button" class="icon-btn live-pip-close" aria-label="Close the mini room" onClick=${onClose}>×</button>
  </aside>`;
}
