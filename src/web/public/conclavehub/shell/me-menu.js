/**
 * @fileoverview Your own menu: status, do not disturb, profile.
 */
import { html, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api } from '../api.js';
import { clockOpts } from '../appearance.js';
import { BASE, link } from '../router.js';
import { useDismiss } from '../page-controls.js';
import { ConnectDevice } from '../settings/connect-device.js';
import { Sheet } from '../settings-ui.js';
import { restartConclaveHubServer } from '../settings/system-health.js';
import { setPrefs, usePrefs } from '../chat/prefs.js';
import { liveStatus } from '../chat/people.js';
import { LIVE_LABEL } from '../chat/pin-bar.js';

const STATE_LABEL = { online: 'Online', away: 'Away', dnd: 'Do not disturb', offline: 'Offline' };

const HOUR = 3_600_000;

/** Time a status lasts: an end time from now, or the end of today. */
const ends = (k) => {
  if (k === 'today') return new Date().setHours(23, 59, 59, 0);
  if (k === 'tomorrow') return new Date(Date.now() + 86_400_000).setHours(9, 0, 0, 0);
  return k ? Date.now() + Number(k) * HOUR : undefined;
};

const DND_FOR = [
  ['0.5', '30 minutes'],
  ['1', '1 hour'],
  ['2', '2 hours'],
  ['tomorrow', 'Tomorrow 9:00'],
  ['', 'Until I turn it off'],
];

const CLEAR_AFTER = [
  ['', "Don't clear"],
  ['0.5', '30 minutes'],
  ['1', '1 hour'],
  ['4', '4 hours'],
  ['today', 'Today'],
];

/** Custom status: an emoji and a few words, cleared after a while if asked. */
function CustomStatus({ st, onSave, onDone }) {
  const [emoji, setEmoji] = useState(st.emoji ?? '💬');
  const [text, setText] = useState(st.text ?? '');
  const [after, setAfter] = useState('');
  return html`<form
    class="custom-status"
    onSubmit=${(e) => {
      e.preventDefault();
      onSave(text.trim() ? { emoji: emoji.trim() || '💬', text: text.trim(), clearAt: ends(after) } : {});
      onDone();
    }}
  >
    <div class="cs-row">
      <label class="sr-only" for="cs-emoji">Emoji</label>
      <input
        id="cs-emoji"
        class="cs-emoji"
        value=${emoji}
        maxlength="16"
        onInput=${(e) => setEmoji(e.currentTarget.value)}
      />
      <label class="sr-only" for="cs-text">Status</label>
      <input
        id="cs-text"
        placeholder="What's your status?"
        value=${text}
        maxlength="100"
        onInput=${(e) => setText(e.currentTarget.value)}
      />
    </div>
    <label class="cs-after">
      Clear after
      <select value=${after} onChange=${(e) => setAfter(e.currentTarget.value)}>
        ${CLEAR_AFTER.map(([k, l]) => html`<option key=${k} value=${k}>${l}</option>`)}
      </select>
    </label>
    <div class="cs-row">
      ${st.text &&
      html`<button type="button" class="btn small" onClick=${() => (onSave({}), onDone())}>Clear status</button>`}
      <span class="spacer"></span>
      <button type="button" class="btn small" onClick=${onDone}>Cancel</button>
      <button class="btn small primary">Set</button>
    </div>
  </form>`;
}

/**
 * The signed-in person, top right: avatar with a dot (the status while connected, else the connection),
 * and a menu: custom status, online / away / do not disturb (with a timer) / offline, sign out.
 */
export function MeMenu({ me, shell }) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState(''); // '' | 'custom' | 'dnd'
  const [connecting, setConnecting] = useState(false);
  const box = useRef(null);
  useDismiss(open, box, () => (setOpen(false), setView('')));
  const prefs = usePrefs();
  const st = liveStatus(prefs?.status);
  const live = shell?.live ?? 'connecting';
  const name = shell?.profile?.displayName || me?.username;
  const dot = live === 'live' ? 'st-' + st.state : live;
  async function save(next) {
    const body = { state: st.state, ...(st.until && { until: st.until }), ...next };
    for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
    const prev = prefs?.status;
    setPrefs({ status: body });
    const r = await api('api/me/status', { method: 'PUT', body });
    if (!r.ok) setPrefs({ status: prev });
  }
  const custom = (c) => {
    const { emoji: _e, text: _t, clearAt: _c, ...rest } = st;
    return save({ ...rest, ...c, emoji: c.emoji, text: c.text, clearAt: c.clearAt });
  };
  const setState = (state, until) => {
    const { until: _u, ...rest } = st;
    save({ ...rest, state, until });
    setOpen(false);
    setView('');
  };
  return html`<div class="me" ref=${box}>
    <button
      class="me-btn"
      aria-haspopup="menu"
      aria-expanded=${open}
      aria-label=${`${name}, ${live === 'live' ? STATE_LABEL[st.state] : LIVE_LABEL[live]}`}
      title=${st.text ? `${st.emoji ?? ''} ${st.text}` : undefined}
      onClick=${() => setOpen(!open)}
    >
      ${shell?.profile
        ? html`<img src=${shell.avatarUrl} alt="" width="28" height="28" />`
        : html`<span>${(me?.username || '?').charAt(0).toUpperCase()}</span>`}
      <span class=${'me-live ' + dot} aria-hidden="true"></span>
    </button>
    ${open &&
    html`<div class="pop menu-pop me-menu" role="menu">
      <p class="me-menu-who">
        <strong>${name}</strong>
        <span>${[me?.username, me?.role === 'admin' && 'admin', LIVE_LABEL[live]].filter(Boolean).join(' · ')}</span>
      </p>
      ${view === 'custom'
        ? html`<${CustomStatus} st=${st} onSave=${custom} onDone=${() => setView('')} />`
        : view === 'dnd'
          ? html`${DND_FOR.map(
                ([k, l]) =>
                  html`<button key=${k} role="menuitem" onClick=${() => setState('dnd', ends(k))}>${l}</button>`
              )} <button role="menuitem" onClick=${() => setView('')}>‹ Back</button>`
          : html`<button role="menuitem" class="me-custom" onClick=${() => setView('custom')}>
                ${st.text ? html`${st.emoji} ${st.text}` : html`<span class="meta">💬 Set a custom status</span>`}
              </button>
              ${['online', 'away'].map(
                (k) =>
                  html`<button
                    key=${k}
                    role="menuitemradio"
                    aria-checked=${st.state === k}
                    onClick=${() => setState(k)}
                  >
                    <span class=${'st-dot st-' + k} aria-hidden="true"></span>${STATE_LABEL[k]}
                  </button>`
              )}
              <button role="menuitemradio" aria-checked=${st.state === 'dnd'} onClick=${() => setView('dnd')}>
                <span class="st-dot st-dnd" aria-hidden="true"></span>Do not disturb
                ${st.state === 'dnd' &&
                html`<span class="meta"
                  >${st.until
                    ? 'until ' +
                      new Date(st.until).toLocaleString([], {
                        weekday: 'short',
                        hour: '2-digit',
                        minute: '2-digit',
                        ...clockOpts(),
                      })
                    : ''}</span
                >`}
                <span class="meta">›</span>
              </button>
              <button role="menuitemradio" aria-checked=${st.state === 'offline'} onClick=${() => setState('offline')}>
                <span class="st-dot st-offline" aria-hidden="true"></span>Offline
              </button>
              <hr class="g-me-sep" />
              <a
                role="menuitem"
                href=${BASE + 'settings'}
                onClick=${(e) => {
                  setOpen(false);
                  setView('');
                  link('/settings')(e);
                }}
              >
                Profile & settings
              </a>
              <button
                role="menuitem"
                onClick=${() => {
                  setOpen(false);
                  setView('');
                  setConnecting(true);
                }}
              >
                Connect phone or tablet
              </button>
              ${me?.role === 'admin' &&
              html`<button
                role="menuitem"
                onClick=${() => {
                  setOpen(false);
                  setView('');
                  void restartConclaveHubServer();
                }}
              >
                Restart server…
              </button>`}
              <button role="menuitem" class="danger-item" onClick=${() => shell?.onLogout?.()}>Sign out</button>`}
    </div>`}
    ${connecting &&
    html`<${Sheet} title="Connect a phone or tablet" onClose=${() => setConnecting(false)}><${ConnectDevice} /><//>`}
  </div>`;
}
