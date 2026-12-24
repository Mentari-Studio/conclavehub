/**
 * @fileoverview Settings, Voice: speech to text and reading aloud.
 */
import { html, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { ActionStatus, LoadStatus, actionRequest, usePageAction } from '../page-controls.js';
import { STT_LANGUAGES } from '../voice/dictation.js';
import { useApi } from '../pages/shared.js';

/** Voice dictation: off, through Claude, or through a speech server of your own. */
export function VoiceSettings() {
  const [settings, reloadSettings] = useApi('api/settings');
  const action = usePageAction();
  const [draft, setDraft] = useState({});
  const saved = {
    choice: settings?.voiceSttProvider === 'custom' ? 'custom' : settings?.claudeVoiceEnabled ? 'claude' : 'off',
    url: settings?.voiceSttUrl ?? '',
    model: settings?.voiceSttModel ?? 'Systran/faster-whisper-base',
    language: settings?.voiceSttLanguage ?? '',
    apiKey: '',
  };
  const v = { ...saved, ...draft };
  const set = (patch) => setDraft({ ...draft, ...patch });
  const input = (key) => ({ value: v[key], onInput: (e) => set({ [key]: e.currentTarget.value }) });
  if (!settings || settings.error) return html`<${LoadStatus} value=${settings} />`;
  const save = (e) => {
    e.preventDefault();
    action.run('Saving…', async () => {
      const lang = v.language.trim().toLowerCase();
      const body =
        v.choice === 'custom'
          ? {
              voiceSttProvider: 'custom',
              voiceSttUrl: v.url.trim(),
              voiceSttModel: v.model.trim() || 'Systran/faster-whisper-base',
              voiceSttLanguage: lang === 'auto' ? '' : lang,
              ...(v.apiKey.trim() ? { voiceSttApiKey: v.apiKey.trim() } : {}),
            }
          : { voiceSttProvider: 'claude', claudeVoiceEnabled: v.choice === 'claude' };
      await actionRequest('api/settings', { method: 'PUT', body }, 'Try saving again.');
      await reloadSettings();
      setDraft({});
      return v.choice === 'off' ? 'Saved. The microphone is off.' : 'Saved. Use the microphone in the message box.';
    });
  };
  return html`<form class="stack" onSubmit=${save}>
    <div class="st-choices" role="radiogroup" aria-label="Voice typing">
      ${[
        ['off', 'Off', 'No microphone in the message box.'],
        ['claude', 'Claude', 'Nothing to set up. Uses the Claude plan signed in on this computer.'],
        ['custom', 'My own speech server', 'For a Whisper server you run yourself.'],
      ].map(
        ([id, title, text]) =>
          html`<label key=${id} class=${'st-choice' + (v.choice === id ? ' on' : '')}>
            <input type="radio" name="voice" checked=${v.choice === id} onChange=${() => set({ choice: id })} />
            <span><strong>${title}</strong><span class="meta block">${text}</span></span>
          </label>`
      )}
    </div>
    ${v.choice === 'claude' &&
    html`<p class="meta">Everyone who can open this ConclaveHub then uses your Claude plan for voice typing.</p>`}
    ${v.choice === 'custom' &&
    html`<div class="pg-box pg-form-grid">
      <label class="field pg-col-full">
        <span>Server address</span>
        <input type="url" required placeholder="http://192.168.1.20:8000" ...${input('url')} />
      </label>
      <label class="field">
        <span>Language you speak</span>
        <input type="text" list="stt-lang-list" placeholder="Detect it for me" ...${input('language')} />
        <datalist id="stt-lang-list">
          ${STT_LANGUAGES.map(([code, name]) => html`<option key=${code} value=${code}>${name}</option>`)}
        </datalist>
      </label>
      <label class="field">
        <span>Key (only if the server asks for one)</span>
        <input
          type="password"
          placeholder=${settings.voiceSttApiKey ? 'Saved. Leave empty to keep it' : ''}
          ...${input('apiKey')}
        />
      </label>
      <label class="field pg-col-full">
        <span>Model</span>
        <input type="text" class="mono" placeholder="Systran/faster-whisper-base" ...${input('model')} />
      </label>
    </div>`}
    <div class="pg-actions">
      <button type="submit" class="btn primary" disabled=${!!action.busy || !Object.keys(draft).length}>
        ${action.busy || 'Save'}
      </button>
    </div>
    <${ActionStatus} action=${action} />
  </form>`;
}
