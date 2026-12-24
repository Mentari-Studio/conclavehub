/**
 * @fileoverview Settings, Announcement: the bar on top of every page.
 */
import { html, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { ActionStatus, LoadStatus, actionRequest, usePageAction } from '../page-controls.js';
import { SettingList, SettingRow, State } from '../settings-ui.js';
import { useApi } from '../pages/shared.js';

/** The banner every person sees under the header (admin only); each person can close it on their device. */
export function AnnouncementSettings({ me }) {
  const [cur, reload] = useApi('api/announcement');
  const [text, setText] = useState(null);
  const action = usePageAction();
  const value = text ?? cur?.text ?? '';
  const save = (t) =>
    action.run('Saving…', async () => {
      await actionRequest('api/announcement', { method: 'PUT', body: { text: t } }, 'Try saving again.');
      await reload();
      setText(null);
      return t.trim() ? 'Shown to everyone. Reload a page to see it.' : 'Removed.';
    });
  if (me?.role && me.role !== 'admin') return html`<p class="hint">Only an admin can set the announcement.</p>`;
  if (!cur || cur.error) return html`<${LoadStatus} value=${cur} />`;
  return html`<${SettingList}>
      <${SettingRow}
        title="Banner"
        text="One line for everyone, for example planned downtime. Each person can close it."
        state=${html`<${State} tone=${cur.text ? 'good' : 'off'}>${cur.text ? 'Showing now' : 'Not showing'}<//>`}
        below=${html`<form
          class="st-add"
          onSubmit=${(e) => {
            e.preventDefault();
            save(value);
          }}
        >
          <input
            type="text"
            id="ann-text"
            aria-label="Banner text"
            placeholder="We restart tonight at 22:00."
            maxlength="300"
            disabled=${!!action.busy}
            value=${value}
            onInput=${(e) => setText(e.currentTarget.value)}
          />
          <button class="btn small primary" disabled=${!!action.busy || !value.trim() || text === null}>
            ${action.busy || 'Show it'}
          </button>
        </form>`}
      >
        ${cur.text &&
        html`<button type="button" class="btn small" disabled=${!!action.busy} onClick=${() => save('')}>
          Remove
        </button>`}
      <//>
    <//>
    <${ActionStatus} action=${action} />`;
}
