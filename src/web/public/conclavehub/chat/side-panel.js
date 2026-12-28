/**
 * @fileoverview The panel on the right of the chat: thread, tasks, details.
 */
import { html } from '../vendor/htm-preact-standalone-3.1.1.js';

export const SLASH_HELP = [
  ['/meeting [topic]', 'start a multi-agent meeting in this channel'],
  ['/goal @agent text', 'give an agent a goal'],
  ['/learn @agent text', 'teach an agent a skill'],
  ['/search words', 'search this workspace'],
  ['/stop', 'emergency stop: every agent'],
  ['/help', 'this list'],
];

export const NO_ROOM_TASKS = Object.freeze([]);

export const PlainThread = ({ children }) => children;

export function SidePanel({ title, sub, onClose, closeRef, wide, onWide, actions, cls = '', children }) {
  if (cls === 'is-live') return html`<aside class="chat-thread is-live" aria-label="Live Room">${children}</aside>`;
  const useLabeledTools = Boolean(onWide || actions);
  return html`<aside class=${'chat-thread ' + cls} aria-labelledby="side-title">
    <header class="chat-head">
      <h2 id="side-title">${title}</h2>
      ${sub && html`<span class="meta side-sub">${sub}</span>`}
      <span class="spacer"></span>
      ${actions}
      ${onWide &&
      html`<button
        type="button"
        class="head-tool-btn thread-width-toggle"
        onClick=${onWide}
        aria-pressed=${!!wide}
        aria-label=${wide ? 'Back to side panel' : 'Open full width'}
        title=${wide ? 'Back to side panel' : 'Open full width'}
      >
        <span class="head-tool-icon" aria-hidden="true">${wide ? '⇥' : '⤢'}</span>
        <span class="head-tool-label">${wide ? 'Side' : 'Full'}</span>
      </button>`}
      ${useLabeledTools
        ? html`<button
            type="button"
            class="head-tool-btn"
            ref=${closeRef}
            onClick=${onClose}
            aria-label=${'Close ' + title}
            title="Close"
          >
            <span class="head-tool-icon" aria-hidden="true">×</span>
            <span class="head-tool-label">Close</span>
          </button>`
        : html`<button class="icon-btn" ref=${closeRef} onClick=${onClose} aria-label=${'Close ' + title} title="Close">
            ×
          </button>`}
    </header>
    ${children}
  </aside>`;
}
