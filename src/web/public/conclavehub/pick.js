/**
 * @fileoverview The one way to choose an agent or a workspace: a button that opens a searchable sheet of cards
 * (never a dropdown). One choice closes the sheet; with `multi` the choices are kept until Apply.
 */
import { html, useEffect, useRef, useState } from './vendor/htm-preact-standalone-3.1.1.js';
import { agentAvatar } from './avatar.js';
import { WorkspaceLogo } from './workspace/workspace-logo.js';

export const agentItems = (agents) =>
  agents.map((a) => ({
    id: a.id,
    title: a.name,
    meta: a.role ? a.role.split(':')[0].trim() : 'No role',
    icon: html`<img class="av" src=${agentAvatar(a)} alt="" width="32" height="32" />`,
  }));

/** Tasks and folders name a workspace by its case, everything else by its id: `key` says which one to hand back. */
export const workspaceItems = (list, key = 'id') =>
  list.map((w) => ({
    id: w[key],
    title: w.name,
    meta: `${w.agents?.length ?? 0} agents`,
    icon: html`<${WorkspaceLogo} ws=${w} />`,
  }));

/**
 * @param items `{ id, title, meta?, icon? }`
 * @param value the chosen id, or with `multi` the list of chosen ids
 * @param all the card that stands for "no choice" (`{ title, meta }`): picks '' or, with `multi`, []
 */
export function PickModal({ title, items, value, multi, all, apply = 'Apply', onPick, onClose }) {
  const ref = useRef(null);
  const [q, setQ] = useState('');
  const [draft, setDraft] = useState(() => (multi ? value : []));
  useEffect(() => ref.current?.showModal(), []);
  const words = q.trim().toLowerCase();
  const shown = items.filter((i) => `${i.title} ${i.meta ?? ''}`.toLowerCase().includes(words));
  const isOn = (id) => (multi ? (id === '' ? !draft.length : draft.includes(id)) : (value ?? '') === id);
  const done = (v) => {
    onPick(v);
    onClose();
  };
  const press = (id) => {
    if (!multi) return done(id);
    setDraft(id === '' ? [] : draft.includes(id) ? draft.filter((x) => x !== id) : [...draft, id]);
  };
  const card = (i) =>
    html`<button
      key=${i.id}
      type="button"
      class=${'picker-card with-av' + (isOn(i.id) ? ' is-selected' : '')}
      aria-pressed=${isOn(i.id)}
      onClick=${() => press(i.id)}
    >
      ${i.icon}
      <span class="agent-tile-text">
        <span class="picker-card-title">${i.title}</span>
        ${i.meta && html`<span class="picker-card-meta">${i.meta}</span>`}
      </span>
    </button>`;
  return html`<dialog
    ref=${ref}
    class="modal-sheet picker-modal"
    aria-label=${title}
    onClose=${onClose}
    onClick=${(e) => e.target === ref.current && onClose()}
  >
    <div class="modal-sheet-head">
      <h2>${title}</h2>
      <button type="button" class="btn small" aria-label="Close" onClick=${onClose}>×</button>
    </div>
    <div class="picker-search-wrap">
      <input
        type="search"
        class="picker-search"
        placeholder="Search…"
        aria-label=${`Search: ${title}`}
        autofocus=${!matchMedia('(pointer: coarse)').matches}
        value=${q}
        onInput=${(e) => setQ(e.currentTarget.value)}
      />
    </div>
    <div class="modal-sheet-body picker-body">
      <div class="picker-grid thirds">${!words && all && card({ id: '', ...all })} ${shown.map(card)}</div>
      ${!shown.length && html`<p class="pg-none">Nothing matches your search.</p>`}
    </div>
    ${multi &&
    html`<div class="picker-footer">
      <span class="meta grow">${draft.length ? `${draft.length} chosen` : (all?.title ?? 'Choose at least one')}</span>
      <button type="button" class="btn small" onClick=${onClose}>Cancel</button>
      <button type="button" class="btn small primary" disabled=${!all && !draft.length} onClick=${() => done(draft)}>
        ${apply}
      </button>
    </div>`}
  </dialog>`;
}

/** The button that shows the current choice and opens the sheet. Give it `label` or point a <label> at `id`. */
export function PickButton({ id, label, title, items, value, multi, all, onPick, disabled }) {
  const [open, setOpen] = useState(false);
  const chosen = items.filter((i) => (multi ? value.includes(i.id) : i.id === value));
  const text = !chosen.length
    ? (all?.title ?? 'Choose…')
    : chosen.length > 1
      ? `${chosen.length} chosen`
      : chosen[0].title;
  return html`<button
      id=${id}
      type="button"
      class="btn agent-pick"
      aria-haspopup="dialog"
      aria-label=${label && `${label}: ${text}`}
      title=${chosen.length > 1 ? chosen.map((i) => i.title).join(', ') : undefined}
      disabled=${disabled}
      onClick=${() => setOpen(true)}
    >
      ${chosen.length === 1 && chosen[0].icon}
      <span class="agent-pick-name ellipsis min-0">${text}</span>
      <svg
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="m8 9 4-4 4 4M8 15l4 4 4-4" />
      </svg>
    </button>
    ${open &&
    html`<${PickModal}
      title=${title}
      items=${items}
      value=${value}
      multi=${multi}
      all=${all}
      onPick=${onPick}
      onClose=${() => setOpen(false)}
    />`}`;
}
