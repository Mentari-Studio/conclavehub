/**
 * @fileoverview Find a channel: browse all, or jump to one (quick switcher).
 */
import { html, useEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';

/** Every channel of the workspace, the left and archived ones too: view, join again, unarchive. */
export function BrowseChannels({ channels, left, current, onView, onJoin, onUnarchive, onClose }) {
  const [q, setQ] = useState('');
  const [archived, setArchived] = useState(false);
  const box = useRef(null);
  useEffect(() => box.current?.showModal?.(), []);
  const list = channels
    .filter((c) => !!c.archived === archived)
    .filter(
      (c) =>
        !q.trim() ||
        (c.id + ' ' + (c.name ?? '') + ' ' + (c.topic ?? '')).toLowerCase().includes(q.trim().toLowerCase())
    );
  return html`<dialog class="browse" ref=${box} onClose=${onClose} onCancel=${onClose} aria-labelledby="br-title">
    <div class="dlg-head">
      <h2 id="br-title">Browse channels</h2>
      <button class="icon-btn" onClick=${onClose} aria-label="Close" title="Close">×</button>
    </div>
    <div class="browse-tools">
      <label class="sr-only" for="br-q">Search channels</label>
      <input
        id="br-q"
        type="search"
        placeholder="Search channels"
        value=${q}
        onInput=${(e) => setQ(e.currentTarget.value)}
      />
      <button
        type="button"
        class="browse-archived"
        aria-pressed=${archived}
        title=${archived ? 'Show open channels' : 'Show archived channels'}
        onClick=${() => setArchived(!archived)}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M3 4h18v4H3zM5 8v12h14V8M10 12h4" />
        </svg>
        Archived
      </button>
    </div>
    ${list.length === 0
      ? html`<p class="empty">${archived ? 'No archived channels.' : 'No channels match.'}</p>`
      : html`<ul class="browse-list">
          ${list.map(
            (c) =>
              html`<li key=${c.id}>
                <div class="grow">
                  <strong>#${c.name ?? c.id}</strong>
                  ${left.includes(c.id) && html`<span class="tag">Left</span>`}
                  ${c.id === current && html`<span class="tag">Open</span>`}
                  <span class="meta">${c.topic || 'No topic'}</span>
                </div>
                <button type="button" class="btn small" onClick=${() => onView(c.id)}>View</button>
                ${c.archived
                  ? html`<button type="button" class="btn small" onClick=${() => onUnarchive(c.id)}>Unarchive</button>`
                  : left.includes(c.id) &&
                    html`<button type="button" class="btn small primary" onClick=${() => onJoin(c.id)}>Join</button>`}
              </li>`
          )}
        </ul>`}
  </dialog>`;
}

/** Ctrl+K: type to find a channel or DM of this workspace, arrows to move, Enter to open. */
export function Switcher({ items, onPick, onClose }) {
  const [q, setQ] = useState('');
  const [i, setI] = useState(0);
  const box = useRef(null);
  useEffect(() => box.current?.showModal?.(), []);
  const t = q
    .trim()
    .toLowerCase()
    .replace(/^[#~@]/, '');
  const list = items
    .filter((x) => !t || x.label.toLowerCase().includes(t))
    .sort(
      (a, b) => (t ? a.label.toLowerCase().indexOf(t) - b.label.toLowerCase().indexOf(t) : 0) || b.recent - a.recent
    )
    .slice(0, 12);
  useEffect(() => setI(0), [t]);
  return html`<dialog class="switcher" ref=${box} onClose=${onClose} onCancel=${onClose} aria-label="Jump to">
    <label class="sr-only" for="sw-q">Jump to a channel or conversation</label>
    <input
      id="sw-q"
      type="search"
      autofocus
      placeholder="Jump to…"
      value=${q}
      role="combobox"
      aria-expanded="true"
      aria-controls="sw-list"
      aria-activedescendant=${list.length ? 'sw-' + i : undefined}
      onInput=${(e) => setQ(e.currentTarget.value)}
      onKeyDown=${(e) => {
        if (e.key === 'ArrowDown') (e.preventDefault(), setI((i + 1) % Math.max(list.length, 1)));
        else if (e.key === 'ArrowUp') (e.preventDefault(), setI((i - 1 + list.length) % Math.max(list.length, 1)));
        else if (e.key === 'Enter' && list[i]) (e.preventDefault(), onPick(list[i].id));
      }}
    />
    <ul id="sw-list" role="listbox" class="switch-list">
      ${list.map(
        (x, n) =>
          html`<li
            key=${x.id}
            id=${'sw-' + n}
            role="option"
            aria-selected=${n === i}
            class=${(n === i ? 'on' : '') + (x.unread ? ' unread' : '')}
            onPointerDown=${(e) => (e.preventDefault(), onPick(x.id))}
          >
            <span class="hash" aria-hidden="true">${x.icon}</span><span class="grow">${x.label}</span>
            ${x.mentions > 0 && html`<span class="count">${x.mentions}</span>`}
          </li>`
      )}
      ${list.length === 0 && html`<li class="meta">Nothing called “${q}”.</li>`}
    </ul>
    <p class="meta switch-hint">↑ ↓ to move · Enter to open · Esc to close</p>
  </dialog>`;
}
