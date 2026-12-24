/**
 * @fileoverview Goals that agents are working on now.
 */
import { html } from '../vendor/htm-preact-standalone-3.1.1.js';
import { ActionStatus, actionRequest, usePageAction } from '../page-controls.js';
import { BASE } from '../router.js';
import { enc, useFetch } from '../settings/shared.js';

export function ActiveGoalsPanel() {
  const [sessionsRes, reload] = useFetch('api/sessions');
  const action = usePageAction();
  const list = Array.isArray(sessionsRes?.sessions)
    ? sessionsRes.sessions
    : Array.isArray(sessionsRes)
      ? sessionsRes
      : [];
  const activeGoals = list.filter((s) => s.ralphEnabled || s.respawnEnabled);
  if (activeGoals.length === 0) return null;

  const stopRespawn = (sid) =>
    action.run('Stopping autonomous respawn loop…', async () => {
      await actionRequest(`api/sessions/${enc(sid)}/respawn/stop`, { method: 'POST', body: {} });
      await reload();
      return 'Respawn loop stopped.';
    });

  return html`<section class="pg-box stack" aria-labelledby="ag-goals-h">
    <div class="pg-row-between">
      <h2 id="ag-goals-h">Active Autonomous Goals (${activeGoals.length})</h2>
      <button type="button" class="btn small" onClick=${reload}>Refresh</button>
    </div>
    <${ActionStatus} action=${action} />
    <ul class="list">
      ${activeGoals.map(
        (s) =>
          html`<li key=${s.id} class="panel pg-row-between">
            <span class="grow">
              <strong>${s.name || s.id}</strong>
              ${s.ralphEnabled && html` <span class="badge">Ralph</span>`}
              ${s.respawnEnabled && html` <span class="badge warn">Respawn</span>`}
              <span class="meta block mono"
                >${s.mode || 'claude'} · ${s.status || 'active'} · ${s.workingDir || ''}</span
              >
            </span>
            <div class="pg-actions">
              <a class="btn small primary" href=${`${BASE}session/${enc(s.id)}`}>Terminal</a>
              ${s.respawnEnabled &&
              html`<button type="button" class="btn small" disabled=${!!action.busy} onClick=${() => stopRespawn(s.id)}>
                Stop loop
              </button>`}
            </div>
          </li>`
      )}
    </ul>
  </section>`;
}
