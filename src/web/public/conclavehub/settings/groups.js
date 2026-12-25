/**
 * @fileoverview Settings, Groups: names that mention several agents or people at once.
 */
import { html, useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api } from '../api.js';
import { uiConfirm } from '../modal.js';
import { ActionStatus, actionRequest, usePageAction } from '../page-controls.js';
import { SettingList, SettingRow, SettingSection, Sheet } from '../settings-ui.js';
import { reloadOn } from '../events.js';

/** User groups (Pro): `@name` notifies every member of the group, never an agent. */
export function GroupsSettings() {
  const [data, setData] = useState(null);
  const [group, setGroup] = useState('');
  const [person, setPerson] = useState('');
  const [adding, setAdding] = useState(false);
  const action = usePageAction();
  useEffect(() => {
    const load = () => api('api/groups').then((r) => r.ok && setData(r.json.data));
    void load();
    return reloadOn(['data:groups'], load);
  }, []);
  const call = (path, method, done) =>
    action.run('Saving…', async () => {
      const r = await actionRequest(path, { method }, 'Try again.');
      setData(r.json.data);
      return done;
    });
  const g = group.trim().toLowerCase().replace(/^@/, '');
  const add = (e) => {
    e.preventDefault();
    if (!g || !person.trim()) return;
    call(
      `api/groups/${encodeURIComponent(g)}/members/${encodeURIComponent(person.trim())}`,
      'PUT',
      `Added ${person.trim()} to @${g}.`
    ).then((ok) => {
      if (!ok) return;
      setPerson('');
      setAdding(false);
    });
  };
  const open = (name) => {
    action.clear();
    setGroup(name);
    setPerson('');
    setAdding(true);
  };
  return html`<${SettingSection}
      title=${data?.groups.length ? `Groups (${data.groups.length})` : 'Groups'}
      text="Writing @design in a workspace notifies everyone in that group. It never wakes an agent."
      action=${html`<button type="button" class="btn small primary" onClick=${() => open('')}>New group</button>`}
    >
      ${!data
        ? html`<p class="hint">Loading…</p>`
        : !data.groups.length
          ? html`<p class="pg-none">No groups yet.</p>`
          : html`<${SettingList}>
              ${data.groups.map(
                (x) =>
                  html`<${SettingRow}
                    key=${x.name}
                    title=${'@' + x.name}
                    text=${x.members?.length ? null : 'Nobody in it yet.'}
                    below=${x.members?.length > 0 &&
                    html`<ul class="chips">
                      ${x.members.map(
                        (u) =>
                          html`<li key=${u}>
                            ${u}
                            <button
                              type="button"
                              class="linkish small"
                              aria-label=${`Remove ${u} from @${x.name}`}
                              disabled=${!!action.busy}
                              onClick=${() =>
                                call(
                                  `api/groups/${encodeURIComponent(x.name)}/members/${encodeURIComponent(u)}`,
                                  'DELETE',
                                  `Removed ${u} from @${x.name}.`
                                )}
                            >
                              ×
                            </button>
                          </li>`
                      )}
                    </ul>`}
                  >
                    <button type="button" class="btn small" onClick=${() => open(x.name)}>Add person</button>
                    <button
                      type="button"
                      class="btn small"
                      aria-label=${`Delete @${x.name}`}
                      disabled=${!!action.busy}
                      onClick=${async () => {
                        if (!(await uiConfirm(`Delete @${x.name}? Its members stay; the name stops notifying them.`)))
                          return;
                        void call(`api/groups/${encodeURIComponent(x.name)}`, 'DELETE', `Deleted @${x.name}.`);
                      }}
                    >
                      Delete
                    </button>
                  <//>`
              )}
            <//>`}
      ${!adding && html`<${ActionStatus} action=${action} />`}
    <//>
    ${adding &&
    html`<${Sheet} title="Add someone to a group" onClose=${() => setAdding(false)}>
      <form class="stack" onSubmit=${add}>
        <div class="field">
          <label for="grp-name">Group</label>
          <input
            id="grp-name"
            maxlength="33"
            placeholder="design"
            value=${group}
            onInput=${(e) => setGroup(e.currentTarget.value)}
          />
          <p class="hint">A new name makes a new group: 2 to 32 lowercase letters, digits, - or _.</p>
        </div>
        <div class="field">
          <label for="grp-person">Username</label>
          <input id="grp-person" placeholder="ana" value=${person} onInput=${(e) => setPerson(e.currentTarget.value)} />
        </div>
        <${ActionStatus} action=${action} />
        <div class="pg-actions">
          <button class="btn primary" disabled=${!!action.busy || !g || !person.trim()}>Add</button>
        </div>
      </form>
    <//>`}`;
}
