/**
 * @fileoverview The one avatar chooser, for agents (Agents → Overview) and for people (Settings → Your profile):
 * a preview on the left; on the right the style, then the faces of that style, then an optional background.
 */
import { html } from './vendor/htm-preact-standalone-3.1.1.js';
import { AVATAR_STYLES, avatarUrl } from './avatar.js';

export const styleLabel = (s) => s.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase());

/** The switch between the two kinds of avatar. */
export function AvatarKind({ value, onChange }) {
  return html`<div class="prio-tier-tabs avatar-kind" role="radiogroup" aria-label="Kind of avatar">
    ${[
      ['2d', 'Avatar'],
      ['3d', '3D avatar'],
    ].map(
      ([v, label]) =>
        html`<button
          key=${v}
          type="button"
          role="radio"
          aria-checked=${value === v}
          class=${'prio-tier-tab' + (value === v ? ' active' : '')}
          onClick=${() => onChange(v)}
        >
          ${label}
        </button>`
    )}
  </div>`;
}

/**
 * @param preview what stands on the left (the caller draws it, with its own buttons under it)
 * @param seeds the faces on offer, each a seed
 * @param backgrounds `[{ id, src, label }]`, only where a background means something
 */
export function AvatarStudio({
  preview,
  style,
  seed,
  seeds,
  onStyle,
  onSeed,
  onMore,
  backgrounds,
  background,
  onBackground,
}) {
  const tile = (key, on, label, pick, src, text, extra = '') =>
    html`<button
      key=${key}
      type="button"
      role="radio"
      aria-checked=${on}
      aria-label=${label}
      class=${'avatar-studio-tile' + extra + (on ? ' on' : '')}
      onClick=${pick}
    >
      <img src=${src} alt="" width="52" height="52" loading="lazy" />
      ${text && html`<span>${text}</span>`}
    </button>`;
  return html`<div class="avatar-studio">
    <div class="avatar-studio-preview" aria-label="Avatar preview">${preview}</div>
    <div class="avatar-studio-steps">
      <div>
        <h3>Style</h3>
        <div class="avatar-studio-grid is-styles" role="radiogroup" aria-label="Avatar style">
          ${AVATAR_STYLES.map((s) =>
            tile(s, s === style, styleLabel(s), () => onStyle(s), avatarUrl(s, seed), styleLabel(s))
          )}
        </div>
      </div>
      <div>
        <div class="pg-row-between">
          <h3>Face</h3>
          <button type="button" class="btn small" onClick=${onMore}>More faces</button>
        </div>
        <div class="avatar-studio-grid" role="radiogroup" aria-label="Face">
          ${seeds.map((s, i) => tile(s, s === seed, 'Face ' + (i + 1), () => onSeed(s), avatarUrl(style, s)))}
        </div>
      </div>
      ${backgrounds &&
      html`<div>
        <h3>Live Room background</h3>
        <div class="avatar-studio-grid" role="radiogroup" aria-label="Live Room background">
          ${backgrounds.map((b) =>
            tile(b.id, b.id === background, b.label, () => onBackground(b.id), b.src, null, ' bg-tile')
          )}
        </div>
      </div>`}
    </div>
  </div>`;
}
