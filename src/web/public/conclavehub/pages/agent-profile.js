/**
 * @fileoverview An agent's look (avatar, 3D avatar, office) and personality.
 */
import { html, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { ActionStatus, LoadStatus, actionRequest, usePageAction } from '../page-controls.js';
import { BASE } from '../router.js';
import { AVATAR_STYLES, avatarUrl } from '../avatar.js';
import { AnimatedAvatar, tileBackground } from '../live-room/tile.js';
import { AvatarKind, AvatarStudio, styleLabel } from '../avatar-studio.js';
import { SettingSection } from '../settings-ui.js';
import { CharacterEditor } from '../character/editor.js';
import { appearance, useReducedMotion } from '../appearance.js';
import { enc, useApi } from './shared.js';

const OFFICES = Array.from({ length: 10 }, (_, i) => `office-${String(i + 1).padStart(2, '0')}`);

/** The office photo a Live Room tile uses: the chosen one, else one picked from the id (as tile.js does). */
const officeOf = (a) =>
  a.background ?? OFFICES[[...a.id].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 0) % OFFICES.length];

export function AgentAppearance({ a, onSaved }) {
  const [type, setType] = useState(() => (a.avatar?.startsWith('character:') ? '3d' : '2d'));
  const reduced = useReducedMotion();
  const quality = reduced ? 'avatar' : appearance().characterQuality;
  return html`<${AvatarKind} value=${type} onChange=${setType} /> ${type === '3d'
      ? html`<${CharacterEditor} agent=${a} quality=${quality} onSaved=${onSaved} />`
      : html`<${DiceBearAppearance} a=${a} onSaved=${onSaved} />`}`;
}

function DiceBearAppearance({ a, onSaved }) {
  const [pick, setPick] = useState(null);
  const [more, setMore] = useState(0);
  const action = usePageAction();
  const [style, ...seed] = (a.avatar || '').split(':');
  const style0 = AVATAR_STYLES.includes(style) ? style : AVATAR_STYLES[0];
  const seed0 = AVATAR_STYLES.includes(style) && seed.length ? seed.join(':') : a.name;
  const cur = pick ?? { style: style0, seed: seed0, bg: officeOf(a) };
  const set = (p) => setPick({ ...cur, ...p });
  const seeds = [seed0, a.name, a.id, ...Array.from({ length: 7 + more * 8 }, (_, i) => a.name + (i + 1))].filter(
    (x, i, all) => all.indexOf(x) === i
  );
  const save = () =>
    action.run('Saving…', async () => {
      await actionRequest(
        `api/agents/${enc(a.id)}`,
        {
          method: 'PATCH',
          body: { avatar: `${cur.style}:${cur.seed}`, background: cur.bg },
        },
        'Check the avatar and background, then try again.'
      );
      await onSaved();
      setPick(null);
      return 'Saved. This appearance is used in chat and Live Rooms.';
    });
  return html`<${AvatarStudio}
    style=${cur.style}
    seed=${cur.seed}
    seeds=${seeds}
    onStyle=${(st) => set({ style: st })}
    onSeed=${(sd) => set({ seed: sd })}
    onMore=${() => setMore(more + 1)}
    background=${cur.bg}
    backgrounds=${OFFICES.map((id) => ({
      id,
      src: `${BASE}backgrounds/${id}.webp`,
      label: 'Office ' + id.slice(-2),
    }))}
    onBackground=${(bg) => set({ bg })}
    preview=${html`<div
        class="avatar-studio-stage"
        style=${{ backgroundImage: tileBackground(`${BASE}backgrounds/${cur.bg}.webp`) }}
      >
        <span role="img" aria-label=${`${a.name}'s avatar`}>
          <${AnimatedAvatar} src=${avatarUrl(cur.style, cur.seed)} mood="working" size=${96} />
        </span>
        <span class="pg-preview-name">${a.name} · ${styleLabel(cur.style)}</span>
      </div>
      <div class="pg-actions">
        <button
          type="button"
          class="btn small primary"
          disabled=${!!action.busy || (!pick && !a.avatar?.startsWith('character:'))}
          onClick=${save}
        >
          ${action.busy || 'Save'}
        </button>
        <button type="button" class="btn small" disabled=${!pick} onClick=${() => setPick(null)}>Reset</button>
      </div>
      <${ActionStatus} action=${action} />`}
  />`;
}

export function AgentPersonality({ a }) {
  const [v, reload] = useApi(`api/agents/${enc(a.id)}/soul`, [a.id]);
  const [text, setText] = useState(null);
  const action = usePageAction();
  if (!v || v.error) return html`<${LoadStatus} value=${v} />`;
  const saved = typeof v === 'string' ? v : (v.text ?? '');
  const cur = text ?? saved;
  const put = (next, after) =>
    action.run('Saving…', async () => {
      await actionRequest(
        `api/agents/${enc(a.id)}/soul`,
        { method: 'PUT', body: { text: next } },
        'Check the text and try again.'
      );
      await reload();
      after();
      return 'Saved. New sessions use it.';
    });
  return html`<${SettingSection}
      title="Personality"
      text=${`${a.name} reads this at the start of every session. Short answers, simple words, asking first and showing proof are already built in for every agent.`}
    >
      <div class="field">
        <textarea
          rows="14"
          maxlength="4000"
          aria-label="Personality"
          placeholder="For example: You are careful and friendly. You explain what you changed and why."
          value=${cur}
          onInput=${(e) => setText(e.target.value)}
        ></textarea>
      </div>
      <div class="pg-actions">
        <button
          type="button"
          class="btn primary"
          disabled=${!!action.busy || cur === saved}
          onClick=${() => put(cur, () => setText(null))}
        >
          Save
        </button>
        <button type="button" class="btn" disabled=${cur === saved} onClick=${() => setText(null)}>Undo changes</button>
      </div>
    <//>
    <${ActionStatus} action=${action} />`;
}
