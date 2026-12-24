/**
 * @fileoverview Workspace settings: the command that must pass before work counts as done.
 */
import { html, useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { ActionStatus, actionRequest, usePageAction } from '../page-controls.js';
import { SettingRow, State } from '../settings-ui.js';
import { enc, useFetch } from '../settings/shared.js';

/** The command that must pass before an agent's task counts as done (`verify:` in PROJECT.md). */
export function WorkspaceCheck({ ws }) {
  const url = `api/workspaces/${enc(ws.id)}/verify-recipe`;
  const [recipe, reload] = useFetch(url, [ws.id]);
  const [cmd, setCmd] = useState('');
  const action = usePageAction();
  useEffect(() => {
    if (recipe) setCmd(recipe.command ?? '');
  }, [recipe]);
  const saved = recipe?.command ?? '';
  const save = (e) => {
    e.preventDefault();
    void action.run('Saving…', async () => {
      await actionRequest(url, { method: 'PUT', body: { command: cmd.trim() } });
      await reload();
      return cmd.trim() ? 'Saved. It runs before a task is marked done.' : 'Check turned off.';
    });
  };
  return html`<${SettingRow}
    title="Check the work before it counts as done"
    state=${recipe && html`<${State} tone=${saved ? 'good' : 'off'}>${saved ? 'On' : 'Off'}<//>`}
    text="A command that must pass, for example your tests. Leave it empty for no check."
    below=${html`<form class="st-add" onSubmit=${save}>
        <input
          class="mono"
          aria-label="Check command"
          placeholder=${recipe?.detected || 'npm test'}
          value=${cmd}
          onInput=${(e) => setCmd(e.currentTarget.value)}
        />
        ${recipe?.detected &&
        !cmd &&
        html`<button type="button" class="btn" onClick=${() => setCmd(recipe.detected)}>
          Use ${recipe.detected}
        </button>`}
        <button class="btn" disabled=${!!action.busy || cmd.trim() === saved}>Save</button>
      </form>
      <${ActionStatus} action=${action} />`}
  />`;
}
