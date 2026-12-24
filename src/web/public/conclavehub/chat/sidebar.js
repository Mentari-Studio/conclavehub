/**
 * @fileoverview Parts of the channel list: sections, their menus, and the edge that changes its width.
 */
import { html, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { useMenu } from '../page-controls.js';

/** A drag (or arrow-key) handle that sets one column width on the chat grid, remembered per device. */
// The range comes from the stylesheet (--lhs-min/max, --rhs-min/max), which sets Mattermost's
// limits per window width, so a drag and the layout always agree.
export function Resizer({ prop, from, label, onSet }) {
  const bounds = (root) => {
    const cs = getComputedStyle(root);
    const side = from === 'left' ? 'lhs' : 'rhs';
    return [parseFloat(cs.getPropertyValue(`--${side}-min`)), parseFloat(cs.getPropertyValue(`--${side}-max`))];
  };
  const set = (root, w) => {
    const [min, max] = bounds(root);
    w = Math.round(Math.max(min, Math.min(max, w)));
    root.style.setProperty(prop, w + 'px');
    return w;
  };
  const save = (w) => {
    localStorage.setItem('conclavehub' + prop, String(w));
    onSet(w);
  };
  const width = (root) => parseFloat(getComputedStyle(root).getPropertyValue(prop)) || undefined;
  const current = (el) => {
    const panel =
      from === 'left' ? el.parentElement.querySelector('.chat-side') : el.parentElement.querySelector('.chat-thread');
    return panel ? panel.getBoundingClientRect().width : bounds(el.parentElement)[0];
  };
  return html`<div
    class=${'resizer ' + from}
    role="separator"
    aria-orientation="vertical"
    aria-label=${label}
    tabindex="0"
    title="Drag to resize"
    onPointerDown=${(e) => {
      // Stops the browser starting a native drag of a link under the handle, which cancels ours.
      e.preventDefault();
      const el = e.currentTarget;
      const root = el.parentElement;
      const r = root.getBoundingClientRect();
      el.setPointerCapture(e.pointerId);
      root.classList.add('resizing');
      let w = current(el);
      const move = (ev) => (w = set(root, from === 'left' ? ev.clientX - r.left : r.right - ev.clientX));
      const up = () => {
        el.removeEventListener('pointermove', move);
        el.removeEventListener('pointerup', up);
        el.removeEventListener('pointercancel', up);
        root.classList.remove('resizing');
        save(w);
      };
      el.addEventListener('pointermove', move);
      el.addEventListener('pointerup', up);
      el.addEventListener('pointercancel', up);
    }}
    onKeyDown=${(e) => {
      const step = { ArrowLeft: -16, ArrowRight: 16 }[e.key];
      if (!step) return;
      e.preventDefault();
      const el = e.currentTarget;
      const w0 = width(el.parentElement) ?? current(el);
      save(set(el.parentElement, w0 + (from === 'left' ? step : -step)));
    }}
  ></div>`;
}

/** A sidebar section with the clone's caret toggle and a hover "+" action. */
export const SIDE_DRAG = 'application/x-conclavehub-side';

/** A sidebar section: folds (kept per user by the caller), takes dropped rows, and has a ⋯ menu. */
export function Section({ label, onNew, newLabel, open = true, onToggle, drop, menu, children }) {
  const [own, setOwn] = useState(true);
  const on = onToggle ? open : own;
  const [menuOn, setMenuOn] = useState(false);
  const menuRef = useRef(null);
  useMenu(menuOn, menuRef, () => setMenuOn(false));
  return html`<section class="side-sec" ...${drop ?? {}}>
    <div class="side-sec-head">
      <h2 class="side-label">
        <button class="side-caret" aria-expanded=${on} onClick=${() => (onToggle ? onToggle() : setOwn(!own))}>
          <span class=${on ? 'chev' : 'chev shut'} aria-hidden="true">⌄</span>${label}
        </button>
      </h2>
      ${menu &&
      html`<span class="row-menu-wrap" ref=${menuRef}>
        <button
          type="button"
          class="side-new"
          aria-label=${label + ' options'}
          title=${label + ' options'}
          aria-haspopup="menu"
          aria-expanded=${menuOn}
          onClick=${() => setMenuOn(!menuOn)}
        >
          ⋯
        </button>
        ${menuOn &&
        html`<div class="pop menu-pop side-pop" role="menu" onClick=${() => setMenuOn(false)}>${menu}</div>`}
      </span>`}
      ${onNew && html`<button class="side-new" onClick=${onNew} aria-label=${newLabel} title=${newLabel}>+</button>`}
    </div>
    ${on && children}
  </section>`;
}

/** The ⋯ menu of a sidebar section: mark read (with unreads), sort, new category, and rename/delete for a category. */
export function SectionMenu({ sort, onSort, onNewCategory, cat, onRename, onDelete, onMarkRead }) {
  return html`${onMarkRead &&
    html`<button type="button" role="menuitem" onClick=${onMarkRead}>Mark category as read</button>`}
    ${[
      ['manual', 'Sort: manually (drag)'],
      ['alpha', 'Sort: A–Z'],
      ['recent', 'Sort: recent activity'],
    ].map(
      ([v, l]) =>
        html`<button key=${v} type="button" role="menuitemradio" aria-checked=${sort === v} onClick=${() => onSort(v)}>
          ${sort === v ? '✓ ' : ''}${l}
        </button>`
    )}
    <button type="button" role="menuitem" onClick=${onNewCategory}>New category…</button>
    ${cat &&
    html`<button type="button" role="menuitem" onClick=${onRename}>Rename category…</button>
      <button type="button" role="menuitem" class="danger" onClick=${onDelete}>Delete category</button>`}`;
}

/** The ⋯ menu of one sidebar row. */
export function RowMenu({ x, label, c, onClose }) {
  const [sub, setSub] = useState(false);
  const run = (fn) => () => (onClose(), fn());
  const cat = c.catOf(x);
  const menuRef = useRef(null);
  // The row's wrapper holds the ⋯ trigger too, so pressing it again is not an outside press.
  useMenu(
    true,
    {
      get current() {
        return menuRef.current?.parentElement;
      },
    },
    onClose
  );
  return html`<div class="pop menu-pop row-pop" role="menu" ref=${menuRef}>
    ${c.unread(x) &&
    html`<button type="button" role="menuitem" onClick=${run(() => c.markRead(x))}>Mark as read</button>`}
    <button type="button" role="menuitem" onClick=${run(() => c.toggleFav(x))}>
      ${c.isFav(x) ? 'Remove from favorites' : 'Add to favorites'}
    </button>
    <button type="button" role="menuitem" onClick=${run(() => c.toggleMute(x))}>
      ${c.isMuted(x) ? 'Unmute' : 'Mute'} ${c.isChannel(x) ? 'channel' : 'conversation'}
    </button>
    <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded=${sub} onClick=${() => setSub(!sub)}>
      Move to… ›
    </button>
    ${sub &&
    html`<div class="sub-menu" role="menu" aria-label=${'Move ' + label}>
      ${cat &&
      html`<button type="button" role="menuitem" onClick=${run(() => c.moveTo(x, c.isChannel(x) ? 'channels' : 'dms'))}>
        ${c.isChannel(x) ? 'Channels' : 'Direct messages'}
      </button>`}
      ${!c.isFav(x) &&
      html`<button type="button" role="menuitem" onClick=${run(() => c.moveTo(x, 'favorites'))}>Favorites</button>`}
      ${c.categories
        .filter((k) => k.id !== cat?.id)
        .map(
          (k) =>
            html`<button key=${k.id} type="button" role="menuitem" onClick=${run(() => c.moveTo(x, k.id))}>
              ${k.name}
            </button>`
        )}
      <button type="button" role="menuitem" onClick=${run(() => c.newCategory(x))}>New category…</button>
    </div>`}
    <button type="button" role="menuitem" onClick=${run(() => c.copyLink(x))}>Copy link</button>
    ${c.isChannel(x) &&
    html`<button type="button" role="menuitem" onClick=${run(() => c.leave(x))}>Leave channel</button>`}
    ${c.canArchive(x) &&
    html`<button type="button" role="menuitem" class="danger" onClick=${run(() => c.archive(x))}>
      Archive channel
    </button>`}
  </div>`;
}
