/**
 * @fileoverview Emoji picker, skin tone and recently used emoji.
 */
import { html, useEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { customImg, customOf, emojiFace, searchCustom, useCustomEmoji } from '../custom-emoji.js';
import { EMOJI, EMOJI_CATS, SKIN_TONES, searchEmoji, withTone } from '../emoji.js';

/**
 * The emoji picker (reactions and the composer), as Mattermost's: a category bar (jumps, follows the scroll),
 * search by name with the skin tone beside it, the ones used last, then every category. Escape closes it.
 */
export function EmojiPicker({ onPick, onClose, label = 'Pick an emoji' }) {
  const [q, setQ] = useState('');
  const [tone, setTone] = useState(savedTone);
  const [toneOpen, setToneOpen] = useState(false);
  const [cat, setCat] = useState('');
  const box = useRef(null);
  const scroll = useRef(null);
  useEffect(() => box.current?.querySelector('input')?.focus(), []);
  const custom = [...useCustomEmoji()].sort();
  const recent = recentEmoji()
    .filter((e) => !e.startsWith(':') || customOf(e))
    .slice(0, 9);
  const found = q.trim() ? searchEmoji(q, 80) : null;
  const foundCustom = q.trim() ? searchCustom(q) : [];
  const tabs = [
    ...(recent.length > 0 ? [['recent', 'Recently used', '🕘']] : []),
    ...EMOJI_CATS.map((c) => [c, c, EMOJI.find((e) => e.cat === c).emoji]),
    ...(custom.length > 0 ? [['custom', 'Custom', customImg(custom[0])]] : []),
  ];
  const pickTone = (t) => {
    setTone(t);
    setToneOpen(false);
    try {
      localStorage.setItem(TONE_KEY, t);
    } catch {
      /* kept for this visit */
    }
  };
  const jump = (id) => {
    setQ('');
    setCat(id);
    requestAnimationFrame(() => {
      const h = scroll.current?.querySelector(`[data-cat="${id}"]`);
      if (h) scroll.current.scrollTop = h.offsetTop;
    });
  };
  const follow = () => {
    const s = scroll.current;
    let cur = '';
    const heads = [...s.querySelectorAll('[data-cat]')];
    for (const h of heads) if (h.offsetTop <= s.scrollTop + 8) cur = h.dataset.cat;
    // At the bottom a short last section (Custom) can never reach the top: it is the one in view.
    if (heads.length && s.scrollTop + s.clientHeight >= s.scrollHeight - 2) cur = heads[heads.length - 1].dataset.cat;
    setCat(cur);
  };
  const cell = (e) => {
    const shown = withTone(e.emoji, tone);
    return html`<button
      type="button"
      key=${e.emoji}
      class="emoji-cell"
      title=${':' + e.name + ':'}
      aria-label=${e.name}
      onClick=${() => onPick(shown)}
    >
      ${shown}
    </button>`;
  };
  const customCell = (n) =>
    html`<button
      type="button"
      key=${':' + n}
      class="emoji-cell"
      title=${':' + n + ':'}
      aria-label=${n}
      onClick=${() => onPick(':' + n + ':')}
    >
      ${customImg(n)}
    </button>`;
  const head = (id, text) => html`<p class="emoji-cat" key=${'h' + id} data-cat=${id}>${text}</p>`;
  return html`<div
    class="pop emoji-pop"
    role="dialog"
    aria-label=${label}
    ref=${box}
    onKeyDown=${(e) => e.key === 'Escape' && (e.preventDefault(), e.stopPropagation(), onClose())}
  >
    <div class="emoji-tabs" role="toolbar" aria-label="Emoji categories">
      ${tabs.map(
        ([id, name, icon]) =>
          html`<button
            type="button"
            key=${id}
            class=${'emoji-tab' + (!found && (cat || tabs[0][0]) === id ? ' on' : '')}
            title=${name}
            aria-label=${name}
            onClick=${() => jump(id)}
          >
            ${icon}
          </button>`
      )}
    </div>
    <div class="emoji-search">
      <label class="sr-only" for="emoji-q">Search emoji</label>
      <input
        id="emoji-q"
        type="search"
        placeholder="Search emoji"
        value=${q}
        onInput=${(e) => setQ(e.currentTarget.value)}
      />
      <button
        type="button"
        class="emoji-tone"
        aria-label="Skin tone"
        title="Skin tone"
        aria-expanded=${toneOpen}
        onClick=${() => setToneOpen(!toneOpen)}
      >
        ${withTone('✋', tone)}
      </button>
    </div>
    ${toneOpen &&
    html`<div class="emoji-tones" role="radiogroup" aria-label="Skin tone">
      ${SKIN_TONES.map(
        (t, i) =>
          html`<button
            type="button"
            key=${i}
            role="radio"
            aria-checked=${t === tone}
            aria-label=${TONE_NAMES[i]}
            title=${TONE_NAMES[i]}
            class=${'emoji-cell' + (t === tone ? ' on' : '')}
            onClick=${() => pickTone(t)}
          >
            ${withTone('✋', t)}
          </button>`
      )}
    </div>`}
    <div class="emoji-scroll" ref=${scroll} onScroll=${found ? undefined : follow}>
      ${found
        ? found.length + foundCustom.length
          ? html`<div class="emoji-grid">${foundCustom.map(customCell)}${found.map(cell)}</div>`
          : html`<p class="empty">No emoji called “${q}”.</p>`
        : html`${recent.length > 0 &&
          html`${head('recent', 'Recently used')}
            <div class="emoji-grid">
              ${recent.map(
                (e) =>
                  html`<button type="button" key=${e} class="emoji-cell" aria-label=${e} onClick=${() => onPick(e)}>
                    ${emojiFace(e)}
                  </button>`
              )}
            </div>`}
          ${EMOJI_CATS.map(
            (c) =>
              html`${head(c, c)}
                <div class="emoji-grid" key=${c}>${EMOJI.filter((e) => e.cat === c).map(cell)}</div>`
          )}
          ${custom.length > 0 &&
          html`${head('custom', 'Custom')}
            <div class="emoji-grid" key="custom">${custom.map(customCell)}</div>`}`}
    </div>
  </div>`;
}

/** The skin tone this device picked last (Mattermost keeps it per user). */
const TONE_KEY = 'conclavehub-emoji-tone';

const TONE_NAMES = ['Default', 'Light', 'Medium light', 'Medium', 'Medium dark', 'Dark'];

const savedTone = () => {
  try {
    const t = localStorage.getItem(TONE_KEY) ?? '';
    return SKIN_TONES.includes(t) ? t : '';
  } catch {
    return '';
  }
};

/** The last reactions this device used, newest first (the hover bar offers three). */
const RECENT_KEY = 'conclavehub-recent-emoji';

export const recentEmoji = () => {
  try {
    return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
  } catch {
    return [];
  }
};

export const noteEmoji = (e) => {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify([e, ...recentEmoji().filter((x) => x !== e)].slice(0, 12)));
  } catch {
    /* storage full */
  }
};
