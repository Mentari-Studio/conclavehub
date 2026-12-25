/**
 * @fileoverview Setup step: your name and avatar.
 */
import { html, useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { ActionStatus, actionRequest, usePageAction } from '../page-controls.js';
import { avatarUrl } from '../avatar.js';
import { AvatarKind, AvatarStudio, styleLabel } from '../avatar-studio.js';
import { CharacterEditor } from '../character/editor.js';
import { SettingList, SettingRow, SettingSection, Sheet } from '../settings-ui.js';
import { LANGUAGES } from './team-options.js';
import { useLive } from '../pages/shared.js';

function randomSeeds(base) {
  return Array.from({ length: 6 }, (_, i) => (i === 0 ? base : `${base}-${Math.random().toString(36).slice(2, 7)}`));
}

export function ProfileStep({ me, onSaved, saveLabel = 'Save profile', firstTime = false }) {
  const isAdmin = me.role === 'admin';
  const tzs = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  const [p, setP] = useState({
    displayName: me.username,
    avatar: { style: 'notionists', seed: me.username },
    language: LANGUAGES.some(([v]) => v === navigator.language)
      ? navigator.language
      : (navigator.language || 'en').split('-')[0],
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
  });
  const [seeds, setSeeds] = useState(randomSeeds(me.username));
  const [about, setAbout] = useState('');
  const [saved, setSaved] = useState(null);
  const [draft, setDraft] = useState(null); // the avatar being picked; the pop-up is open while it is set
  const [kind, setKind] = useState('2d');
  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState('');
  const action = usePageAction();

  async function loadProfile() {
    setLoadError('');
    try {
      const [profile, shared] = await Promise.all([
        actionRequest('api/conclavehub/profile'),
        isAdmin ? actionRequest('api/agents/user-profile') : null,
      ]);
      const stored = profile.json.data.profile;
      if (stored) {
        setSaved(stored);
        setP(stored);
        setSeeds(randomSeeds(stored.avatar.seed));
      }
      if (shared) setAbout(shared.json.data.entries.map((e) => e.text).join('\n\n'));
      setReady(true);
    } catch (err) {
      setLoadError(err.message);
    }
  }

  useEffect(() => {
    void loadProfile();
  }, []);
  useLive(['api/conclavehub', isAdmin && 'api/agents'], loadProfile);

  if (!ready)
    return loadError
      ? html`<div class="stack">
          <p class="error" role="alert">${loadError}</p>
          <button type="button" class="btn" onClick=${loadProfile}>Retry loading profile</button>
        </div>`
      : html`<p class="hint" role="status">Loading profile…</p>`;

  const langs = LANGUAGES.some(([v]) => v === p.language) ? LANGUAGES : [...LANGUAGES, [p.language, p.language]];

  function save(e) {
    e.preventDefault();
    action.run('Saving…', async () => {
      const r = await actionRequest(
        'api/conclavehub/profile',
        { method: 'PUT', body: p },
        'Check your display name and try again.'
      );
      if (isAdmin) {
        const entries = about
          .split(/\n\s*\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        try {
          await actionRequest(
            'api/agents/user-profile',
            { method: 'PUT', body: { entries } },
            'Check the About you text and try again.'
          );
        } catch (err) {
          throw new Error(`Display profile saved. ${err.message}`);
        }
      }
      setSaved(r.json.data.profile);
      await onSaved(r.json.data.profile);
      return 'Profile saved. Agents will use these preferences.';
    });
  }

  // The avatar saves on its own, on top of the last saved profile: a half-typed name is not saved with it.
  const saveAvatar = () =>
    action.run('Saving…', async () => {
      const { characterHash: _drop, ...rest } = saved ?? p;
      const r = await actionRequest(
        'api/conclavehub/profile',
        { method: 'PUT', body: { ...rest, avatar: draft } },
        'Pick a face and try again.'
      );
      const next = r.json.data.profile;
      setSaved(next);
      setP(({ characterHash: _old, ...cur }) => ({ ...cur, avatar: next.avatar }));
      setDraft(null);
      return 'Avatar saved.';
    });
  const openAvatar = () => {
    setDraft(p.avatar);
    setKind(p.characterHash ? '3d' : '2d');
  };

  const row = (id, title, text, control) =>
    html`<${SettingRow} title=${html`<label for=${id}>${title}</label>`} text=${text}>${control}<//>`;
  const field = (key) => ({ value: p[key], onChange: (e) => setP({ ...p, [key]: e.currentTarget.value }) });

  // First time: the picker is on the page, and a pick goes into the form and is saved with the rest.
  const shown = draft ?? p.avatar;
  const pick = (avatar) =>
    firstTime ? setP(({ characterHash: _old, ...cur }) => ({ ...cur, avatar })) : setDraft(avatar);
  const picker = html`<div class="stack">
    <${AvatarKind} value=${kind} onChange=${setKind} />
    ${kind === '3d'
      ? html`<${CharacterEditor}
          agent=${{
            id: me.username || 'user',
            name: p.displayName || me.username || 'You',
            avatar: p.characterHash ? `character:${p.characterHash}` : '',
          }}
          apiBase="api/conclavehub/profile/character"
          assetUrlFn=${(asset, hash) => `api/conclavehub/profile/character/${asset}/${hash}.webp`}
          quality="avatar"
          onSaved=${async () => {
            const r = await actionRequest('api/conclavehub/profile');
            const next = r.json.data.profile;
            setSaved(next);
            setP((cur) => ({ ...cur, avatar: next.avatar, characterHash: next.characterHash }));
            setDraft(null);
          }}
        />`
      : html`<${AvatarStudio}
            style=${shown.style}
            seed=${shown.seed}
            seeds=${seeds}
            onStyle=${(style) => pick({ ...shown, style })}
            onSeed=${(seed) => pick({ ...shown, seed })}
            onMore=${() => setSeeds(randomSeeds(shown.seed))}
            preview=${html`<div class="avatar-studio-stage">
              <img class="av big" src=${avatarUrl(shown.style, shown.seed)} alt="" width="96" height="96" />
              <span class="pg-preview-name">${p.displayName || 'You'} · ${styleLabel(shown.style)}</span>
            </div>`}
          />
          ${!firstTime &&
          html`<${ActionStatus} action=${action} />
            <div class="pg-actions">
              <button type="button" onClick=${saveAvatar} class="btn primary" disabled=${!!action.busy}>
                ${action.busy || 'Use this avatar'}
              </button>
            </div>`}`}
  </div>`;

  return html`${firstTime &&
    html`<${SettingSection} title="Your avatar" text="Shown next to your messages and in Live Rooms.">${picker}<//>`}
    <form onSubmit=${save} class="stack">
      <${SettingSection} title="About you">
        <${SettingList}>
          ${!firstTime &&
          html`<${SettingRow}
            media=${html`<img
              class="av"
              src=${p.characterHash
                ? `api/conclavehub/profile/character/still/${p.characterHash}.webp`
                : avatarUrl(p.avatar.style, p.avatar.seed)}
              alt="Your avatar"
              width="56"
              height="56"
            />`}
            title="Avatar"
            text="Shown next to your messages and in Live Rooms."
          >
            <button type="button" class="btn small" onClick=${openAvatar}>Change</button>
          <//>`}
          ${row(
            'pf-name',
            'Name',
            'How agents and other people see you.',
            html`<input
              id="pf-name"
              type="text"
              value=${p.displayName}
              onInput=${(e) => setP({ ...p, displayName: e.currentTarget.value })}
              maxlength="60"
              required
            />`
          )}
          ${row(
            'pf-lang',
            'Language',
            'Agents answer you in this language.',
            html`<select id="pf-lang" ...${field('language')}>
              ${langs.map(([v, l]) => html`<option value=${v}>${l}</option>`)}
            </select>`
          )}
          ${row(
            'pf-tz',
            'Time zone',
            'For schedules and message times.',
            tzs.length
              ? html`<select id="pf-tz" ...${field('timezone')}>
                  ${(tzs.includes(p.timezone) ? tzs : [p.timezone, ...tzs]).map(
                    (z) => html`<option value=${z}>${z}</option>`
                  )}
                </select>`
              : html`<input id="pf-tz" type="text" ...${field('timezone')} />`
          )}
          ${isAdmin &&
          html`<${SettingRow}
            title=${html`<label for="pf-about">How agents should work with you</label>`}
            text="Every agent reads this. One fact per paragraph. No passwords or keys."
            below=${html`<div class="field">
              <textarea
                id="pf-about"
                rows="5"
                maxlength="1300"
                value=${about}
                onInput=${(e) => setAbout(e.currentTarget.value)}
                placeholder="e.g. Backend developer. Explain trade-offs briefly. Never push without asking."
              ></textarea>
            </div>`}
          />`}
        <//>
      <//>
      <${ActionStatus} action=${action} />
      <div class="pg-actions">
        <button class="btn primary" disabled=${!!action.busy}>${action.busy || saveLabel}</button>
      </div>
    </form>
    ${draft && html`<${Sheet} wide title="Your avatar" onClose=${() => setDraft(null)}> ${picker} <//>`}`;
}
