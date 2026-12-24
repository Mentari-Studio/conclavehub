/**
 * @fileoverview The buttons on a message: react, reply, save, remind, rate, more.
 */
import { html, useLayoutEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api, errorText } from '../api.js';
import { uiAlert } from '../modal.js';
import { useDismiss } from '../page-controls.js';
import { speakText } from '../voice/talk.js';
import { REACTIONS } from './chat-text.js';
import { customOf, emojiFace } from '../custom-emoji.js';
import { isOneEmoji } from '../emoji.js';
import { EmojiPicker, noteEmoji, recentEmoji } from './emoji-picker.js';

const REMIND = [
  ['30 minutes', () => Date.now() + 30 * 60_000],
  ['1 hour', () => Date.now() + 3_600_000],
  ['2 hours', () => Date.now() + 7_200_000],
  ['Tomorrow 9:00', () => new Date(Date.now() + 86_400_000).setHours(9, 0, 0, 0)],
];

/**
 * The hover bar: three recent emoji, react, reply in thread, and a menu (follow, mark unread, remind, forward,
 * copy, link, pin, save, edit, delete).
 */
const RATING_REASON_CHOICES = [
  ['wrong', 'Wrong answer'],
  ['incomplete', 'Incomplete'],
  ['too_slow', 'Too slow'],
  ['too_expensive', 'Too expensive'],
  ['ignored_instructions', 'Ignored instructions'],
];

export function MessageActions({ m, c, inThread, onEdit }) {
  const [open, setOpen] = useState(''); // '' | 'react' | 'more' | 'remind' | 'rate'
  const [rated, setRated] = useState('');
  const [rateNote, setRateNote] = useState('');
  const ref = useRef(null);
  useDismiss(!!open, ref, () => setOpen(''));
  useLayoutEffect(() => {
    const actions = ref.current;
    const panel = open && actions?.closest('.live-thread-panel');
    const menu = panel && actions.querySelector('.pop');
    if (!menu) return;

    const place = () => {
      const anchor = actions.getBoundingClientRect();
      const top = panel.getBoundingClientRect().top + panel.clientTop;
      const limit = panel.clientHeight - menu.offsetHeight - 8;
      const below = anchor.bottom - top + 4;
      const above = anchor.top - top - menu.offsetHeight - 4;
      const preferred = below <= limit ? below : above;
      menu.style.setProperty('--live-message-menu-top', `${Math.max(8, Math.min(limit, preferred))}px`);
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(panel);
    observer.observe(menu);
    panel.addEventListener('scroll', place, true);
    return () => {
      observer.disconnect();
      panel.removeEventListener('scroll', place, true);
    };
  }, [open]);
  const mine = m.author.kind === 'human' && m.author.id === c.me;
  const run = (fn) => () => {
    setOpen('');
    fn();
  };
  const react = (e) => {
    noteEmoji(e);
    c.react(m, e);
  };
  const sendRating = async (rating, reason, note) => {
    setOpen('');
    setRated(rating);
    const body = {
      workspaceId: c.wsId,
      channelId: m.channel,
      messageId: m.id,
      ...(m.taskId ? { taskId: m.taskId } : {}),
      agentId: m.author.id,
      rating,
      ...(reason ? { reason } : {}),
      ...(note ? { note } : {}),
    };
    const r = await api('api/agents/ratings', { method: 'POST', body });
    if (!r.ok) {
      setRated('');
      void uiAlert(errorText(r, 'Could not save rating.'));
    } else {
      setRateNote('');
    }
  };
  const root = !m.thread;
  const quick = [...new Set([...recentEmoji().filter((e) => isOneEmoji(e) || customOf(e)), ...REACTIONS])].slice(0, 3);
  return html`<div class=${'msg-actions' + (open ? ' open' : '')} ref=${ref}>
    ${quick.map(
      (e) =>
        html`<button
          type="button"
          key=${e}
          class="icon-btn quick-emoji"
          aria-label=${'React ' + e}
          onClick=${() => react(e)}
        >
          ${emojiFace(e)}
        </button>`
    )}
    <button
      type="button"
      class="icon-btn"
      aria-label="Add reaction"
      title="Add reaction"
      aria-expanded=${open === 'react'}
      onClick=${() => setOpen(open === 'react' ? '' : 'react')}
    >
      ☺
    </button>
    ${m.author.kind === 'agent' &&
    html`<button
        type="button"
        class=${'icon-btn' + (rated === 'up' ? ' active' : '')}
        aria-label="Rate answer helpful"
        title="Helpful (thumbs up)"
        aria-pressed=${rated === 'up'}
        onClick=${() => void sendRating('up')}
      >
        👍
      </button>
      <button
        type="button"
        class=${'icon-btn' + (rated === 'down' ? ' active' : '')}
        aria-label="Rate answer unhelpful"
        title="Needs work (thumbs down)"
        aria-expanded=${open === 'rate'}
        onClick=${() => setOpen(open === 'rate' ? '' : 'rate')}
      >
        👎
      </button>`}
    ${!inThread &&
    html`<button
      type="button"
      class="icon-btn"
      onClick=${() => c.onThread(m.id)}
      aria-label=${'Reply in thread to ' + m.author.name}
      title="Reply in thread"
    >
      ↩
    </button>`}
    <button
      type="button"
      class="icon-btn"
      aria-label="More actions"
      title="More actions"
      aria-haspopup="menu"
      aria-expanded=${open === 'more'}
      onClick=${() => setOpen(open === 'more' ? '' : 'more')}
    >
      ⋯
    </button>
    ${open === 'react' &&
    html`<${EmojiPicker} label="Add reaction" onPick=${(e) => (setOpen(''), react(e))} onClose=${() => setOpen('')} />`}
    ${open === 'rate' &&
    html`<div class="pop menu-pop" role="dialog" aria-label="What went wrong?">
      ${RATING_REASON_CHOICES.map(
        ([key, label]) =>
          html`<button type="button" key=${key} role="menuitem" onClick=${() => void sendRating('down', key, rateNote)}>
            ${label}
          </button>`
      )}
      <div class="row-btns rate-note">
        <input
          class="field"
          type="text"
          placeholder="Optional note…"
          value=${rateNote}
          onInput=${(e) => setRateNote(e.target.value)}
        />
        <button type="button" class="btn small primary" onClick=${() => void sendRating('down', undefined, rateNote)}>
          Send
        </button>
      </div>
    </div>`}
    ${open === 'remind' &&
    html`<div class="pop menu-pop" role="menu" aria-label="Remind me">
      ${REMIND.map(
        ([label, due]) =>
          html`<button type="button" key=${label} role="menuitem" onClick=${run(() => c.remind(m, due()))}>
            ${label}
          </button>`
      )}
      <button type="button" role="menuitem" onClick=${() => setOpen('more')}>‹ Back</button>
    </div>`}
    ${open === 'more' &&
    html`<div class="pop menu-pop" role="menu">
      ${root &&
      html`<button type="button" role="menuitem" onClick=${run(() => c.follow(m))}>
        ${c.following(m) ? 'Unfollow thread' : 'Follow thread'}
      </button>`}
      ${root &&
      !m.channel === 'agent-chat' &&
      html`<button type="button" role="menuitem" onClick=${run(() => c.markUnread(m))}>Mark as unread</button>`}
      <button type="button" role="menuitem" onClick=${() => setOpen('remind')}>Remind me… ›</button>
      <button type="button" role="menuitem" onClick=${run(() => c.forward(m))}>Forward…</button>
      <button type="button" role="menuitem" onClick=${run(() => c.copy(m.text, 'Text copied'))}>Copy text</button>
      <button type="button" role="menuitem" onClick=${run(() => void speakText(m.text))}>Read aloud</button>
      <button type="button" role="menuitem" onClick=${run(() => c.copy(c.linkTo(m), 'Link copied'))}>Copy link</button>
      <button type="button" role="menuitem" onClick=${run(() => c.patch(m, { pinned: !m.pinned }))}>
        ${m.pinned ? 'Unpin' : 'Pin to channel'}
      </button>
      ${c.save &&
      html`<button type="button" role="menuitem" onClick=${run(() => c.save(m))}>
        ${c.isSaved(m) ? 'Remove from saved' : 'Save'}
      </button>`}
      ${mine && html`<button type="button" role="menuitem" onClick=${run(onEdit)}>Edit message</button>`}
      ${(mine || c.admin) &&
      html`<button type="button" role="menuitem" class="danger" onClick=${run(() => c.del(m))}>Delete message</button>`}
    </div>`}
  </div>`;
}
