/**
 * @fileoverview Settings, Backups.
 */
import { html, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { uiConfirm } from '../modal.js';
import { ActionStatus, LoadStatus, actionRequest, usePageAction } from '../page-controls.js';
import { Pager, SettingList, SettingRow, SettingSection, State } from '../settings-ui.js';
import { enc, useApi } from '../pages/shared.js';

const BACKUPS_SHOWN = 8;

const BACKUP_REASONS = {
  startup: 'Made when ConclaveHub started',
  auto: 'Made after a setting changed',
  manual: 'Made by you',
  'pre-restore': 'Made before a restore',
};

export function Backups() {
  const [b, reload] = useApi('api/config-backups');
  const [s3, reloadS3] = useApi('api/config-backups/s3');
  const [page, setPage] = useState(0);
  const action = usePageAction();
  if (!b || b.error) return html`<${LoadStatus} value=${b} />`;
  const now = () =>
    action.run('Backing up…', async () => {
      const r = await actionRequest('api/config-backups', { method: 'POST', body: {} }, 'Try backing up again.');
      await reload();
      setPage(0);
      return r.json.data.status === 'empty'
        ? 'There are no settings files to back up yet.'
        : 'Backed up. The new copy is on top of the list.';
    });
  const uploadS3 = () =>
    action.run('Encrypting and uploading to S3…', async () => {
      const r = await actionRequest('api/config-backups/s3/upload', { method: 'POST', body: {} }, 'S3 upload failed.');
      await reloadS3();
      return `Uploaded ${r.json?.data?.key ?? 'backup'} (${r.json?.data?.fileCount ?? 0} files).`;
    });
  const restore = async (id, date) => {
    if (!(await uiConfirm(`Restore the settings from ${date}? A copy of the current ones is taken first.`))) return;
    void action.run('Restoring…', async () => {
      await actionRequest(
        `api/config-backups/${enc(id)}/restore`,
        { method: 'POST', body: {} },
        'Review the backup and try again.'
      );
      await reload();
      return `Restored the backup from ${date}. The previous settings were backed up first.`;
    });
  };
  const pages = Math.ceil(b.backups.length / BACKUPS_SHOWN);
  const at = Math.min(page, Math.max(0, pages - 1));
  const day = (t) => new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  return html`<${SettingList}>
      <${SettingRow}
        title="Automatic backup"
        text=${`Your settings are copied when they change. The last ${b.settings.keepCount} copies stay for ${b.settings.keepDays} days.`}
        state=${html`<${State} tone="good">On<//>`}
      >
        <button type="button" class="btn small primary" disabled=${!!action.busy} onClick=${now}>Back up now</button>
      <//>
      ${s3?.data?.configured &&
      html`<${SettingRow} title="Copy to S3" text=${`Encrypted. ${s3.data.objects?.length ?? 0} copies there now.`}>
        <button type="button" class="btn small" disabled=${!!action.busy} onClick=${uploadS3}>Upload</button>
      <//>`}
    <//>
    <${ActionStatus} action=${action} />
    <${SettingSection} title="Copies" text="Restore puts your settings back to how they were then.">
      ${b.backups.length
        ? html`<${SettingList}>
            ${b.backups.slice(at * BACKUPS_SHOWN, (at + 1) * BACKUPS_SHOWN).map((x) => {
              const date = day(x.createdAt);
              return html`<${SettingRow} key=${x.id} title=${date} text=${BACKUP_REASONS[x.reason] ?? x.reason}>
                <button
                  type="button"
                  class="btn small"
                  title=${x.files.map((f) => f.name).join(', ')}
                  disabled=${!!action.busy}
                  aria-label=${'Restore ' + date}
                  onClick=${() => restore(x.id, date)}
                >
                  Restore
                </button>
              <//>`;
            })}
          <//>`
        : html`<p class="pg-none">No copies yet. Use Back up now to make one.</p>`}
      <${Pager} page=${at} pages=${pages} onPage=${setPage} />
    <//>
    <details class="st-more">
      <summary>Where the copies are kept</summary>
      <p class="meta"><code>${b.dir}</code></p>
    </details>`;
}
