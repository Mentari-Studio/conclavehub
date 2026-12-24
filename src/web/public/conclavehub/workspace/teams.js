/**
 * @fileoverview Workspace settings: teams inside a workspace.
 */
import { html } from '../vendor/htm-preact-standalone-3.1.1.js';
import { uiConfirm } from '../modal.js';
import { ActionStatus, actionRequest, usePageAction } from '../page-controls.js';
import { SettingList, SettingRow, SettingSection } from '../settings-ui.js';
import { enc, useFetch } from '../settings/shared.js';

/** Ready-made teams. Applying one can make new agents and change the lead, so it says so and asks first. */
export function WorkspaceTeams({ ws, onApplied }) {
  const [res] = useFetch('api/topologies');
  const action = usePageAction();
  const teams = Array.isArray(res) ? res : Array.isArray(res?.topologies) ? res.topologies : [];
  if (!teams.length) return null;
  const apply = async (t) => {
    const roles = t.members.map((m) => m.label);
    const sure = await uiConfirm(
      `Adds ${roles.join(', ')} to ${ws.name}. Agents here with the same role are used again; missing ones are made. ${roles[0]} becomes the lead. Nobody is removed.`,
      { title: `Use the team "${t.name}"?`, tone: 'question', confirmText: 'Use team' }
    );
    if (!sure) return;
    await action.run(`Setting up ${t.name}…`, async () => {
      await actionRequest(
        `api/workspaces/${enc(ws.id)}/apply-topology`,
        { method: 'POST', body: { topologyId: t.id, setVerify: true } },
        'Could not set up this team.'
      );
      await onApplied();
      return `${t.name} is ready.`;
    });
  };
  return html`<${SettingSection} title="Ready-made teams" text="Not sure whom to add? Start with one of these.">
    <${ActionStatus} action=${action} />
    <${SettingList}>
      ${teams.map(
        (t) =>
          html`<${SettingRow}
            key=${t.id}
            title=${t.name}
            text=${html`Good for ${t.bestFor.charAt(0).toLowerCase() + t.bestFor.slice(1)}.<br />${t.members
                .map((m) => m.label)
                .join(' · ')}`}
          >
            <button
              type="button"
              class="btn small"
              aria-label=${`Use the team ${t.name}`}
              disabled=${!!action.busy}
              onClick=${() => apply(t)}
            >
              Use team
            </button>
          <//>`
      )}
    <//>
  <//>`;
}
