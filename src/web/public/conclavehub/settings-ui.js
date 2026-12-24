/**
 * @fileoverview The one look of every Settings page: a list of plain rows (name, one sentence, state, one control).
 * Anything technical opens in a `Sheet`, so a page never starts with a wall of fields.
 */
import { html, useEffect, useRef } from './vendor/htm-preact-standalone-3.1.1.js';

/** On/off switch. It moves only once the save lands, so a refused change never shows as saved. */
export function Toggle({ checked, onChange, label, disabled }) {
  return html`<input
    type="checkbox"
    role="switch"
    class="st-toggle"
    aria-label=${label}
    checked=${checked}
    disabled=${disabled}
    onChange=${(e) => {
      const next = e.currentTarget.checked;
      e.currentTarget.checked = checked;
      onChange(next);
    }}
  />`;
}

/** @param tone good | warn | bad | off */
export function State({ tone = 'off', children }) {
  return html`<span class=${'st-state is-' + tone}>${children}</span>`;
}

export function SettingSection({ title, text, action, children }) {
  return html`<section class="st-section" aria-label=${title}>
    ${title &&
    html`<div class="st-section-head">
      <div>
        <h2>${title}</h2>
        ${text && html`<p class="meta">${text}</p>`}
      </div>
      ${action}
    </div>`}
    ${children}
  </section>`;
}

export function SettingList({ children }) {
  return html`<ul class="st-list plain">
    ${children}
  </ul>`;
}

/**
 * `icon` is a 24x24 line path, `media` a picture instead of it; `children` are the controls on the right;
 * `below` takes the full width under them (a long text, a list of chips).
 */
export function SettingRow({ icon, media, title, text, state, below, children }) {
  return html`<li class=${'st-row' + (below ? ' has-below' : '')}>
    ${icon &&
    html`<span class="st-icon" aria-hidden="true"
      ><svg viewBox="0 0 24 24" width="20" height="20"><path d=${icon} /></svg
    ></span>`}
    ${media && html`<span class="st-media">${media}</span>`}
    <div class="st-text">
      <div class="st-title"><strong>${title}</strong>${state}</div>
      ${text && html`<p class="meta">${text}</p>`}
    </div>
    <div class="st-control">${children}</div>
    ${below && html`<div class="st-below">${below}</div>`}
  </li>`;
}

/** A pop-up for one setting. A press outside does not close it, so typed text is never lost by accident. */
export function Sheet({ title, onClose, wide, children }) {
  const ref = useRef(null);
  useEffect(() => ref.current?.showModal(), []);
  return html`<dialog
    ref=${ref}
    class=${'modal-sheet st-sheet' + (wide ? ' is-wide' : '')}
    aria-label=${title}
    onClose=${(e) => e.target === ref.current && onClose()}
  >
    <div class="modal-sheet-head">
      <h2>${title}</h2>
      <button type="button" class="btn small" aria-label="Close" onClick=${onClose}>×</button>
    </div>
    <div class="modal-sheet-body">${children}</div>
  </dialog>`;
}

/** Numbered steps for a setup that happens partly in another app. */
export function Steps({ items }) {
  return html`<ol class="st-steps">
    ${items.map((s, i) => html`<li key=${i}>${s}</li>`)}
  </ol>`;
}

const CHECK = 'M5 12.5l4.5 4.5L19 7.5';
const CROSS = 'M6 6l12 12M18 6L6 18';

/** A list with a green tick or a red cross in front of each line. */
export function MarkList({ yes, items }) {
  return html`<ul class=${'st-marks plain ' + (yes ? 'is-yes' : 'is-no')}>
    ${items.map(
      (x, i) =>
        html`<li key=${i}>
          <span class="st-mark"
            ><svg viewBox="0 0 24 24" width="14" height="14" role="img" aria-label=${yes ? 'Yes' : 'No'}>
              <path d=${yes ? CHECK : CROSS} /></svg
          ></span>
          <span>${x}</span>
        </li>`
    )}
  </ul>`;
}

export function Pager({ page, pages, onPage }) {
  if (pages < 2) return null;
  return html`<nav class="st-pager" aria-label="Pages">
    <button type="button" class="btn small" disabled=${page === 0} onClick=${() => onPage(page - 1)}>Previous</button>
    <span class="meta">Page ${page + 1} of ${pages}</span>
    <button type="button" class="btn small" disabled=${page >= pages - 1} onClick=${() => onPage(page + 1)}>
      Next
    </button>
  </nav>`;
}
