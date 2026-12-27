/**
 * @fileoverview Avatar and status dot of a person or an agent.
 */
import { html } from '../vendor/htm-preact-standalone-3.1.1.js';
import { agentAvatar, avatarUrl } from '../avatar.js';

export function Avatar({ author, agents, size = 36 }) {
  if (author.kind === 'agent') {
    const a = agents.get(author.id) ?? { name: author.name };
    return html`<img class="av" src=${agentAvatar(a)} alt="" width=${size} height=${size} />`;
  }
  const letter = author.kind === 'system' ? '!' : (author.name || '?').slice(0, 1).toUpperCase();
  return html`<span
    class=${'av letter ' + author.kind}
    aria-hidden="true"
    style=${size !== 36 ? `width:${size}px;height:${size}px;font-size:${size / 2.4}px` : undefined}
    >${letter}</span
  >`;
}

/** Agent state as a dot: working (amber, pulsing), session open (green), offline (hollow). */
/** What an agent does right now (server: session-pulse.ts Activity). */
export const STATUS_LABEL = {
  free: 'Free',
  working: 'Working',
  running_command: 'Running a command or test',
  slow: 'Slow, but still working',
  waiting_step: 'Waiting for another step',
  waiting_provider: 'Waiting for a free provider',
  waiting_quota: 'Waiting for quota',
  waiting_answer: 'Waiting for an answer',
  silent: 'Silent, was reminded',
  stuck: 'Stuck, changing model',
};

export const statusOf = (s) => s?.activity ?? (s?.working ? 'working' : 'free');

export function StatusDot({ state }) {
  return html`<span
    class=${'status-dot ' + state}
    role="img"
    aria-label=${STATUS_LABEL[state]}
    title=${STATUS_LABEL[state]}
  ></span>`;
}

/** The status as it stands now (an ended DND timer is online, a cleared custom status gone), like the server. */
export function liveStatus(st) {
  const now = Date.now();
  let s = st ?? { state: 'online' };
  if (s.until && s.until <= now) s = { ...s, state: 'online', until: undefined };
  if (s.clearAt && s.clearAt <= now) s = { ...s, emoji: undefined, text: undefined, clearAt: undefined };
  return s;
}

/** A person's picture in the sidebar (their profile's, else the first letter). */
export const personIcon = (d) =>
  d.avatar
    ? html`<img class="av tiny" src=${avatarUrl(d.avatar.style, d.avatar.seed)} alt="" width="20" height="20" />`
    : html`<${Avatar} author=${{ kind: 'human', name: d.name }} size=${20} />`;
