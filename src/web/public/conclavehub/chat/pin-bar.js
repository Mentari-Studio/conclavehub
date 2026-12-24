/**
 * @fileoverview The bar with the newest pinned message.
 */
import { html, useState } from '../vendor/htm-preact-standalone-3.1.1.js';

export const LIVE_LABEL = { live: 'Connected', offline: 'Reconnecting', connecting: 'Connecting' };

/** The first line of a message as plain words, for one-line previews. */
export function firstLine(text) {
  const line = (text ?? '').split('\n').find((l) => l.trim() && !l.trim().startsWith('```')) ?? '';
  return line
    .replace(/^\s*(#{1,6}|>|[-*]|\d+\.)\s+/, '')
    .replace(/[*_`~]/g, '')
    .trim();
}

/**
 * The pinned bar: stuck between the channel header and the messages, so it stays while you scroll.
 * It shows one pin's first line; a click jumps to it and moves on to the next pin (newest first).
 */
export function PinBar({ pins, onJump, onList }) {
  const [at, setAt] = useState(0);
  if (!pins.length) return null;
  const i = at % pins.length;
  const m = pins[i];
  return html`<div class="pin-bar">
    ${pins.length > 1 &&
    html`<span class="pin-bar-ticks" aria-hidden="true">
      ${pins.slice(0, 6).map((_, k) => html`<i class=${k === Math.min(i, 5) ? 'on' : ''}></i>`)}
    </span>`}
    <button
      class="pin-bar-main"
      onClick=${() => {
        onJump(m);
        setAt(i + 1);
      }}
      title="Go to the pinned message"
    >
      <span class="pin-bar-ico" aria-hidden="true">📌</span>
      <span class="pin-bar-txt">
        <strong>Pinned message${pins.length > 1 ? ` ${i + 1} of ${pins.length}` : ''}</strong>
        <span class="pin-bar-line"
          ><b>${m.author.name}:</b> ${firstLine(m.text) || (m.files?.length ? m.files[0].name : '…')}</span
        >
      </span>
    </button>
    <button
      class="icon-btn"
      onClick=${onList}
      aria-label=${`All pinned messages (${pins.length})`}
      title="All pinned messages"
    >
      ☰
    </button>
  </div>`;
}
