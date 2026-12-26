/**
 * @fileoverview One message in the chat, with its card, replies and reactions.
 */
import { ActionDot } from '../action-dot.js';
import { html, useEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api, errorText } from '../api.js';
import { noticeReason, readNotice } from './notice.js';
import { useDismiss } from '../page-controls.js';
import { LiveCard } from '../live-room/live-card.js';
import { threadKey } from '../live-room/thread-live.js';
import { LeadWorkflowCard } from './lead-workflow.js';
import { mentionsMe } from './chat-text.js';
import { customOf, emojiFace } from '../custom-emoji.js';
import { URL_RE } from './views.js';
import { enc, time } from './shared.js';
import { Avatar } from './people.js';
import { Body, Files } from './message-body.js';
import { Icon } from './icons.js';
import { MessageActions } from './message-actions.js';
import { reloadOn } from '../events.js';

const previews = new Map();

// url -> Promise<preview|null>, for the page's life
const previewsOn = () => localStorage.getItem('conclavehub-link-previews') !== '0';

/** The first link of a message (outside code) as a card: title, description, site. */
function LinkCard({ text }) {
  const url = previewsOn()
    ? text
        .replace(/```[\s\S]*?```|`[^`]*`/g, ' ')
        .match(URL_RE)?.[0]
        ?.replace(/[.,;:!?'"]+$/, '')
    : null;
  const [p, setP] = useState(null);
  useEffect(() => {
    if (!url) return;
    if (!previews.has(url))
      previews.set(
        url,
        api(`api/link-preview?url=${enc(url)}`).then((r) => (r.ok ? r.json.data : null))
      );
    let live = true;
    previews.get(url).then((v) => live && setP(v));
    return () => (live = false);
  }, [url]);
  if (!url || !p) return null;
  return html`<a class="link-card" href=${p.url} target="_blank" rel="noopener noreferrer">
    <span class="meta">${p.site}</span>
    <strong>${p.title}</strong>
    ${p.description && html`<span class="link-card-desc">${p.description}</span>`}
  </a>`;
}

function Replies({ m, c }) {
  const r = m.replies;
  const info = c.threadUnreads?.get(m.id);
  const unread = info?.unread ?? 0;
  return html`<button class=${'msg-thread' + (unread > 0 ? ' has-unread' : '')} onClick=${() => c.onThread(m.id)}>
    <span class="msg-thread-avs" aria-hidden="true">
      ${(r.authors ?? []).slice(0, 3).map((a) => html`<${Avatar} author=${a} agents=${c.agents} size=${20} />`)}
    </span>
    <span class="msg-thread-n">${r.count} ${r.count === 1 ? 'reply' : 'replies'}</span>
    ${unread > 0 && html`<span class=${info.mentioned ? 'count' : 'view-new'}>${unread} new</span>`}
    <span class="msg-thread-last">Last reply ${time(r.lastTs)}</span>
    <span class="msg-thread-view">View thread</span>
    <span class="msg-thread-go" aria-hidden="true">›</span>
  </button>`;
}

function Reactions({ m, c }) {
  const list = Object.entries(m.reactions ?? {});
  if (!list.length) return null;
  return html`<div class="reactions">
    ${list.map(([emoji, ids]) => {
      const mine = ids.includes(c.me);
      return html`<button
        type="button"
        key=${emoji}
        class=${'reaction' + (mine ? ' mine' : '')}
        aria-pressed=${mine}
        title=${(customOf(emoji) ? emoji + ' ' : '') + ids.join(', ')}
        onClick=${() => c.react(m, emoji)}
      >
        <span aria-hidden="true">${emojiFace(emoji)}</span> ${ids.length}
      </button>`;
    })}
  </div>`;
}

/** "(edited)": a button that lists the earlier texts of the message. */
function Edited({ m }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useDismiss(open, ref, () => setOpen(false));
  return html`<span class="edited-wrap" ref=${ref}>
    <button
      type="button"
      class="edited"
      title=${'Edited ' + new Date(m.editedAt).toLocaleString()}
      aria-expanded=${open}
      onClick=${() => setOpen(!open)}
    >
      (edited)
    </button>
    ${open &&
    html`<div class="pop edit-history" role="dialog" aria-label="Edit history">
      <p class="meta">Edit history</p>
      <ol>
        ${(m.history ?? []).map(
          (h, i) =>
            html`<li key=${i}>
              <span class="meta">${new Date(h.at).toLocaleString()}</span>
              <p class="pre">${h.text}</p>
            </li>`
        )}
        <li>
          <span class="meta">Now · ${new Date(m.editedAt).toLocaleString()}</span>
          <p class="pre">${m.text}</p>
        </li>
      </ol>
    </div>`}
  </span>`;
}

const STATE_DOT = { online: 'Online', away: 'Away', dnd: 'Do not disturb', offline: 'Offline' };

/** A person's name in a message: a popover with their username and status (Mattermost's profile popover). */
function HumanName({ author }) {
  const [open, setOpen] = useState(false);
  const [st, setSt] = useState(null);
  const ref = useRef(null);
  useDismiss(open, ref, () => setOpen(false));
  const show = () => {
    setOpen(!open);
    if (!open) api(`api/users/${enc(author.id)}/status`).then((r) => r.ok && setSt(r.json.data));
  };
  return html`<span class="who-wrap" ref=${ref}>
    <button type="button" class="msg-who link" onClick=${show} aria-expanded=${open}>${author.name}</button>
    ${open &&
    html`<div class="pop profile-pop" role="dialog" aria-label=${'About ' + author.name}>
      <strong>${author.name}</strong>
      <span class="meta">@${author.id}</span>
      ${st &&
      html`<span><span class=${'st-dot st-' + st.state} aria-hidden="true"></span>${STATE_DOT[st.state]}</span>
        ${st.text && html`<span>${st.emoji} ${st.text}</span>`}`}
    </div>`}
  </span>`;
}

function EditBox({ m, c, onDone }) {
  const [text, setText] = useState(m.text);
  const [err, setErr] = useState('');
  const box = useRef(null);
  useEffect(() => {
    box.current?.focus();
    box.current?.setSelectionRange(text.length, text.length);
  }, []);
  async function save() {
    if (!text.trim()) return;
    if (text.trim() === m.text) return onDone();
    const r = await c.patch(m, { text: text.trim() });
    if (r.ok) onDone();
    else setErr(errorText(r, 'Could not save.'));
  }
  return html`<div class="edit-box">
    <label class="sr-only" for=${'edit-' + m.id}>Edit message</label>
    <textarea
      id=${'edit-' + m.id}
      ref=${box}
      rows="2"
      value=${text}
      maxlength="8000"
      onInput=${(e) => setText(e.currentTarget.value)}
      onKeyDown=${(e) => {
        if (e.key === 'Escape') (e.preventDefault(), onDone());
        else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) (e.preventDefault(), save());
      }}
    ></textarea>
    <div class="edit-bar">
      <span class="meta">Escape to cancel · Enter to save</span>
      <span class="spacer"></span>
      <button type="button" class="btn small" onClick=${onDone}>Cancel</button>
      <button type="button" class="btn small primary" onClick=${save}>Save</button>
    </div>
    ${err && html`<p class="error" role="alert">${err}</p>`}
  </div>`;
}

/** "Acknowledge" on a message that asks for it: who did, and my toggle. */
function AckBar({ m, c }) {
  const acks = m.acks ?? [];
  const mine = acks.includes(c.me);
  const requested = !!c.me && !mine && (m.author.kind !== 'human' || m.author.id !== c.me);
  return html`<div class="ack-bar">
    <button
      type="button"
      class=${'btn small' + (mine ? ' on' : '')}
      aria-pressed=${mine}
      aria-label=${requested ? 'Acknowledge, requested' : undefined}
      onClick=${() => c.ack(m)}
    >
      ✓ ${mine ? 'Acknowledged' : 'Acknowledge'} ${requested && html`<${ActionDot} />`}
    </button>
    ${acks.length > 0 && html`<span class="meta" title=${acks.join(', ')}>${acks.length} acknowledged</span>`}
  </div>`;
}

const TASK_STATE = {
  blocked: ['Waiting on another task', ''],
  queued: ['Waiting to start', ''],
  running: ['Working…', 'state-running'],
  review: ['Needs lead check', 'warn'],
  done: ['Done', 'good'],
  failed: ['Failed', 'state-failed'],
  cancelled: ['Cancelled', 'state-cancelled'],
};

/** A hand-off's brief, result evidence and files: what the chat line leaves out. */
function TaskBrief({ taskId, c, onClose }) {
  const ref = useRef(null);
  const [task, setTask] = useState(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    ref.current?.showModal?.();
    const load = () =>
      api(`api/tasks/${encodeURIComponent(taskId)}`).then((r) => (r.ok ? setTask(r.json.data) : setErr(errorText(r))));
    void load();
    return reloadOn(['agent:task'], load);
  }, [taskId]);
  const name = (id) => (id === 'human' ? 'You' : (c.agents.get?.(id)?.name ?? id));
  return html`<dialog
    class="modal-sheet task-brief"
    ref=${ref}
    aria-labelledby="task-brief-title"
    onClose=${onClose}
    onCancel=${onClose}
    onClick=${(e) => e.target === ref.current && onClose()}
  >
    <header class="modal-sheet-head">
      <div>
        <h2 id="task-brief-title">${task?.title ?? 'Task brief'}</h2>
        ${task && html`<p class="meta">${name(task.from)} → ${name(task.to)}</p>`}
      </div>
      <button type="button" class="icon-btn" onClick=${onClose} aria-label="Close brief" title="Close">×</button>
    </header>
    <div class="modal-sheet-body">
      ${err && html`<p class="error" role="alert">${err}</p>`} ${!task && !err && html`<p class="meta">Loading…</p>`}
      ${task &&
      html`<section class="task-brief-sec">
          <h3>Brief</h3>
          <${Body} text=${task.brief} agents=${c.agents} me=${c.me} full />
        </section>
        ${task.result?.files?.length > 0 &&
        html`<section class="task-brief-sec">
          <h3>Files (${task.result.files.length})</h3>
          <ul class="task-brief-list mono">
            ${task.result.files.map((f) => html`<li key=${f}>${f}</li>`)}
          </ul>
        </section>`}
        ${task.result?.evidence?.length > 0 &&
        html`<section class="task-brief-sec">
          <h3>Evidence</h3>
          <ul class="task-brief-list mono">
            ${task.result.evidence.map((e, i) => html`<li key=${i}>${e}</li>`)}
          </ul>
        </section>`}`}
    </div>
  </dialog>`;
}

/**
 * A #agent-chat thread root: the sender's line to the worker, with a card for the task's live state. Roots from
 * before the card carry the whole brief in their text, so only their first line shows; the brief opens apart.
 */
function TaskRoot({ m, c }) {
  const [brief, setBrief] = useState(false);
  const t = m.task;
  const text = t?.chat ? m.text : m.text.split('\n\n')[0];
  const [label, tone] = t?.checkRed ? ['Done, check red', 'warn'] : (TASK_STATE[t?.state] ?? []);
  const why = t?.reason && ['blocked', 'queued', 'review', 'failed', 'cancelled'].includes(t.state) ? t.reason : '';
  const open = html`<button
    type="button"
    class="linkish small task-card-brief push-end"
    onClick=${() => setBrief(true)}
  >
    View brief
  </button>`;
  return html`<${Body} text=${text} agents=${c.agents} me=${c.me} /> ${!t &&
    html`<div class="task-card bare">${open}</div>`}
    ${t &&
    html`<div class="task-card">
      ${label &&
      html`<span
        class=${'badge ' + tone}
        title=${t.checkRed ? 'Accepted although the automatic check failed' : t.reason || undefined}
        >${label}</span
      >`}
      ${t?.chat && html`<span class="task-card-title">${t.title}</span>`}
      ${t?.waiting > 0 &&
      html`<span class="badge warn" title="Messages ${t.toName} has not answered yet"
        >${t.waiting === 1 ? '1 message waiting' : `${t.waiting} messages waiting`}</span
      >`}
      ${open} ${why && html`<p class="meta task-card-why">${why}</p>`}
    </div>`}
    ${brief && html`<${TaskBrief} taskId=${m.taskId} c=${c} onClose=${() => setBrief(false)} />`}`;
}

const NOTICE_ICON = {
  ok: 'M22 11.1V12a10 10 0 1 1-5.9-9.1M22 4 12 14l-3-3',
  info: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20M12 16v-4M12 8h.01',
  warn: 'M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0zM12 9v4M12 17h.01',
  error: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20M15 9l-6 6M9 9l6 6',
};

/** One of ConclaveHub's own notices, laid out like a message: what happened, why, and what comes next (notice.js). */
function NoticeRow({ m, n, c, stamp }) {
  const why = noticeReason(n.why);
  return html`<li class=${'msg notice is-' + n.tone} id=${'msg-' + m.id}>
    <div class="msg-gutter">
      <span class="notice-icon"><${Icon} d=${NOTICE_ICON[n.tone]} size=${18} /></span>
    </div>
    <div class="msg-main">
      <div class="msg-head">
        <strong class="msg-who">${n.title}</strong>
        ${n.badge && html`<span class="notice-badge" title=${n.source}>${n.badge}</span>`}
      </div>
      ${why.line && html`<p class="notice-line">${why.line}</p>`}
      ${why.full &&
      html`<details>
        <summary>Details</summary>
        <pre class="pg-pre">${why.full}</pre>
      </details>`}
      ${n.body && html`<${Body} text=${n.body} agents=${c.agents} me=${c.me} />`}
      ${n.next && html`<p class="notice-line is-next">${n.next}</p>`}
      <div class="notice-time">${stamp}</div>
    </div>
  </li>`;
}

export function Message({ m, c, inThread, grouped, root }) {
  const [editing, setEditing] = useState(false);
  const isEditing = editing || c.editId === m.id;
  const endEdit = () => (setEditing(false), c.setEditId?.(null));
  const stamp = html`<time datetime=${new Date(m.ts).toISOString()} title=${new Date(m.ts).toLocaleString()}
    >${time(m.ts)}</time
  >`;
  // A deleted message stays only where its thread needs it.
  if (m.deleted && !(m.replies?.count > 0) && !root) return null;
  const notice = m.author.kind === 'system' && !m.ephemeral && readNotice(m.text);
  if (notice) return html`<${NoticeRow} m=${m} n=${notice} c=${c} stamp=${stamp} />`;
  if (m.author.kind === 'system')
    return html`<li class="msg system" id=${'msg-' + m.id}>
      <span class="sys-icon" aria-hidden="true">●</span>
      <${Body} text=${m.text} agents=${c.agents} me=${c.me} />
      ${m.ephemeral && html`<span class="meta eph-note">(Only visible to you)</span>`} ${stamp}
    </li>`;
  return html`<li
    class=${'msg ' +
    m.author.kind +
    (grouped ? ' grouped' : '') +
    (m.pinned ? ' pinned' : '') +
    (m.deleted ? ' deleted' : '') +
    (c.flash === m.id ? ' flash' : '') +
    (c.active === m.id ? ' active' : '') +
    (c.me && !m.channel?.startsWith('dm-') && mentionsMe(m, c.me) ? ' mentioned' : '')}
    id=${'msg-' + m.id}
  >
    ${(m.pinned || c.isSaved?.(m)) &&
    html`<div class="pin-mark">
      ${m.pinned && '📌 Pinned'}${m.pinned && c.isSaved?.(m) && ' · '}${c.isSaved?.(m) && '🔖 Saved'}
    </div>`}
    <div class="msg-gutter">${grouped ? stamp : html`<${Avatar} author=${m.author} agents=${c.agents} />`}</div>
    <div class="msg-main">
      ${!grouped &&
      html`<div class="msg-head">
        ${m.author.kind === 'agent'
          ? html`<button class="msg-who link" onClick=${() => c.onAgent(m.author.id)}>${m.author.name}</button>`
          : m.author.bot
            ? html`<span class="msg-who">${m.author.name}</span>`
            : html`<${HumanName} author=${m.author} />`}
        ${m.author.kind === 'agent' && html`<span class="tag">AI</span>`}
        ${m.author.bot && html`<span class="tag" title="Posted by an integration">BOT</span>`} ${stamp}
        ${m.oneAgent && html`<span class="tag" title="One agent does this, without a team plan">One agent</span>`}
        ${m.priority &&
        html`<span class=${'prio ' + m.priority}>${m.priority === 'urgent' ? 'Urgent' : 'Important'}</span>`}
      </div>`}
      ${grouped &&
      m.priority &&
      html`<span class=${'prio ' + m.priority}>${m.priority === 'urgent' ? 'Urgent' : 'Important'}</span>`}
      ${m.deleted
        ? html`<p class="meta deleted-text">(message deleted)</p>`
        : isEditing
          ? html`<${EditBox} m=${m} c=${c} onDone=${endEdit} />`
          : m.taskId && !m.thread && m.text
            ? html`<${TaskRoot} m=${m} c=${c} />`
            : m.text &&
              html`<${Body}
                  text=${m.text}
                  agents=${c.agents}
                  me=${c.me}
                  compact=${inThread && !m.discussionSummary}
                />${m.editedAt && html`<${Edited} m=${m} />`} <${LinkCard} text=${m.text} />`}
      ${m.files?.length > 0 && html`<${Files} m=${m} c=${c} />`}
      ${m.leadWorkflow &&
      !m.deleted &&
      html`<${LeadWorkflowCard}
        workflow=${m.leadWorkflow}
        onAction=${(action, payload) => c.onLeadWorkflowAction?.(m, action, payload)}
        onOpenDiscussion=${c.onOpenDiscussion}
        onWatchMeeting=${c.onWatchMeeting}
      />`}
      ${m.requestAck && !m.deleted && html`<${AckBar} m=${m} c=${c} />`}
      <${Reactions} m=${m} c=${c} />
      ${!inThread && m.replies?.count > 0 && html`<${Replies} m=${m} c=${c} />`}
      ${!m.thread &&
      !m.deleted &&
      (c.live?.has(threadKey({ workspace: c.wsId, channel: m.channel, thread: m.id })) ||
        c.threadWorkflows?.has(m.id)) &&
      html`<${LiveCard}
        summary=${c.live?.get(threadKey({ workspace: c.wsId, channel: m.channel, thread: m.id }))}
        workflow=${c.threadWorkflows?.get(m.id)}
        agents=${c.agents}
        onAgent=${c.onAgent}
        onWatch=${c.onWatch && (() => c.onWatch(m.id))}
        onThread=${c.onThread && (() => c.onThread(m.id))}
        onOpenDiscussion=${c.onOpenDiscussion}
      />`}
    </div>
    ${!isEditing &&
    !m.deleted &&
    html`<${MessageActions} m=${m} c=${c} inThread=${inThread} onEdit=${() => setEditing(true)} />`}
  </li>`;
}
