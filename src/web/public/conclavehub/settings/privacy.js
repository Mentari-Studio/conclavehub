/**
 * @fileoverview Settings, Privacy.
 */
import { html } from '../vendor/htm-preact-standalone-3.1.1.js';
import { ActionStatus, LoadStatus, actionRequest, usePageAction } from '../page-controls.js';
import { MarkList, SettingList, SettingRow, State, Toggle } from '../settings-ui.js';
import { useApi } from '../pages/shared.js';

/**
 * The switch the privacy policy promises (section 5, "Help Improve ConclaveHub"). It only stores the choice:
 * no code collects or sends this data yet, so an unset choice shows as off.
 */
export function PrivacySettings() {
  const [settings, reloadSettings] = useApi('api/settings');
  const action = usePageAction();
  const set = (on) =>
    action.run('Saving…', async () => {
      await actionRequest('api/settings', { method: 'PUT', body: { improvementSharing: on } }, 'Try saving again.');
      await reloadSettings();
      return on ? 'Saved as on. Nothing is sent yet.' : 'Saved as off.';
    });
  return html`<${LoadStatus} error=${settings?.error} />
    <${SettingList}>
      <${SettingRow}
        title="Help improve ConclaveHub"
        state=${html`<${State}>Not started<//>`}
        text="Nothing is sent today. We will tell you 30 days before it starts, and ask again."
      >
        <${Toggle}
          label="Help improve ConclaveHub"
          checked=${settings?.improvementSharing === true}
          onChange=${set}
          disabled=${!settings || !!settings.error || !!action.busy}
        />
      <//>
    <//>
    <${ActionStatus} action=${action} />
    <div class="pg-grid-2">
      <section class="pg-box">
        <h2>May be shared</h2>
        <${MarkList}
          yes=${true}
          items=${[
            'Tasks and answers, cleaned first',
            'Your 👍 and 👎',
            'Model, speed and cost',
            'If the tests passed',
          ]}
        />
      </section>
      <section class="pg-box">
        <h2>Never shared</h2>
        <${MarkList}
          items=${['Passwords and keys', 'Your name or email', 'File and project names', 'Files you did not discuss']}
        />
      </section>
    </div>
    <p class="meta">
      Cleaning happens on this computer. It is careful, but cannot catch everything. ConclaveHub Credits keeps its own
      usage records, without your conversations.${' '}
      <a href="https://conclavehub.com/privacy" target="_blank" rel="noopener noreferrer">Privacy policy</a>
    </p>`;
}
