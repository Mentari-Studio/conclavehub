/**
 * @fileoverview Settings, Audit log.
 */
import { html, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { LoadStatus } from '../page-controls.js';
import { BASE } from '../router.js';
import { Pager, SettingList, SettingRow, SettingSection } from '../settings-ui.js';
import { useApi } from '../pages/shared.js';

const AUDIT_SHOWN = 15;

export function AuditLogSettings() {
  const [res, reload] = useApi('api/admin/audit?limit=100');
  const [page, setPage] = useState(0);
  const rows = Array.isArray(res) ? res : res?.data;
  const pages = Math.ceil((rows?.length ?? 0) / AUDIT_SHOWN);
  return html`<${SettingSection}
    title="Latest changes"
    action=${html`<div class="pg-actions">
      <button type="button" class="btn small" onClick=${reload}>Refresh</button>
      <a class="btn small" href=${BASE + 'api/admin/audit?limit=1000&format=jsonl'} download>Download</a>
    </div>`}
  >
    ${res?.error || !rows
      ? html`<${LoadStatus} value=${res} />`
      : !rows.length
        ? html`<p class="pg-none">Nothing recorded yet.</p>`
        : html`<${SettingList}>
            ${[...rows]
              .reverse()
              .slice(page * AUDIT_SHOWN, (page + 1) * AUDIT_SHOWN)
              .map(
                (e, i) =>
                  html`<${SettingRow}
                    key=${`${e.ts}-${i}`}
                    title=${e.target ? `${e.action} → ${e.target}` : e.action}
                    text=${`by ${e.admin}`}
                  >
                    <span class="meta">${new Date(e.ts).toLocaleString()}</span>
                  <//>`
              )}
          <//>`}
    <${Pager} page=${page} pages=${pages} onPage=${setPage} />
  <//>`;
}
