/**
 * @fileoverview Settings, Notifications.
 */
import { html, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { ActionStatus, LoadStatus, actionRequest, usePageAction } from '../page-controls.js';
import { NOTIFY0, refreshNotifyPrefs } from '../notify.js';
import { SettingList, SettingRow, SettingSection, State, Toggle } from '../settings-ui.js';
import { useApi } from '../pages/shared.js';
import { MailMe } from './email.js';
import { RecoveryAddress } from '../password-reset.js';

export function NotifySettings() {
  const [p] = useApi('api/me/prefs');
  const [v, setV] = useState(null);
  const [kw, setKw] = useState('');
  const action = usePageAction();
  const [perm, setPerm] = useState(() => ('Notification' in window ? Notification.permission : 'unsupported'));
  if (!p || p.error) return html`<${LoadStatus} value=${p} />`;
  const n = v ?? { ...NOTIFY0, ...p.notify };
  const save = (next) =>
    action.run('Saving…', async () => {
      const saved = await actionRequest('api/me/notify', { method: 'PUT', body: next }, 'Try saving again.');
      setV(saved.json.data);
      void refreshNotifyPrefs();
      return 'Saved for all your devices.';
    });
  const w = kw.trim();
  const canAdd =
    w.length >= 2 && n.keywords.length < 20 && !n.keywords.some((k) => k.toLowerCase() === w.toLowerCase());
  const addKw = async (e) => {
    e.preventDefault();
    if (canAdd && (await save({ ...n, keywords: [...n.keywords, w] }))) setKw('');
  };
  const levels = { all: 'Every new message', mentions: 'Only what is for me', none: 'Nothing' };
  const own = Object.entries(n.channels);
  const [tone, state, help] = {
    granted: ['good', 'On', 'Pop-ups on this device.'],
    denied: [
      'warn',
      'Blocked',
      "Your browser blocks them. Allow notifications for this site in the browser's settings.",
    ],
    unsupported: ['off', 'Not available', 'This browser cannot show notifications.'],
    default: ['off', 'Off', 'Pop-ups on this device.'],
  }[perm];
  return html`<${SettingSection} title="Messages">
      <${SettingList}>
        <${SettingRow} title="Desktop notifications" text=${help} state=${html`<${State} tone=${tone}>${state}<//>`}>
          ${perm === 'default' &&
          html`<button
            type="button"
            class="btn small primary"
            onClick=${async () => setPerm(await Notification.requestPermission())}
          >
            Turn on
          </button>`}
        <//>
        <${SettingRow}
          title="Tell me about"
          text=${n.desktop === 'mentions' ? 'Your name, direct messages and your keywords.' : null}
        >
          <select
            aria-label="Tell me about"
            data-no-dirty
            disabled=${!!action.busy}
            value=${n.desktop}
            onChange=${(e) => save({ ...n, desktop: e.currentTarget.value })}
          >
            ${Object.entries(levels).map(([k, l]) => html`<option key=${k} value=${k}>${l}</option>`)}
          </select>
        <//>
        <${SettingRow} title="Sound">
          <${Toggle}
            label="Sound"
            checked=${n.sound}
            disabled=${!!action.busy}
            onChange=${(sound) => save({ ...n, sound })}
          />
        <//>
        <${SettingRow}
          title="Keywords"
          text="A message with one of these words notifies you, as if it had your name."
          below=${html`<form class="st-add" onSubmit=${addKw}>
              <input
                type="text"
                aria-label="New keyword"
                maxlength="40"
                disabled=${!!action.busy}
                value=${kw}
                placeholder="for example: deploy"
                onInput=${(e) => setKw(e.currentTarget.value)}
              />
              <button class="btn small" disabled=${!!action.busy || !canAdd}>Add</button>
            </form>
            ${n.keywords.length > 0 &&
            html`<ul class="chips">
              ${n.keywords.map(
                (word) =>
                  html`<li key=${word}>
                    ${word}
                    <button
                      type="button"
                      class="linkish small"
                      disabled=${!!action.busy}
                      aria-label=${'Remove ' + word}
                      onClick=${() => save({ ...n, keywords: n.keywords.filter((x) => x !== word) })}
                    >
                      ×
                    </button>
                  </li>`
              )}
            </ul>`}`}
        />
      <//>
      <p class="meta">These follow you on every device. Do not disturb, in your status menu, silences everything.</p>
    <//>
    <${MailMe} />
    <${RecoveryAddress} />
    ${own.length > 0 &&
    html`<${SettingSection} title="Channels with their own setting">
      <${SettingList}>
        ${own.map(
          ([k, lv]) =>
            html`<${SettingRow} key=${k} title=${k.replace(':', ' · ')} text=${levels[lv]}>
              <button
                type="button"
                class="btn small"
                disabled=${!!action.busy}
                onClick=${() => {
                  const channels = { ...n.channels };
                  delete channels[k];
                  save({ ...n, channels });
                }}
              >
                Same as the rest
              </button>
            <//>`
        )}
      <//>
    <//>`}
    <${ActionStatus} action=${action} />`;
}
