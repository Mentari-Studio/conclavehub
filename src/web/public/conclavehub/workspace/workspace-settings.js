/**
 * @fileoverview Workspace settings page and its tabs.
 */
import { html, useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api, errorText } from '../api.js';
import { uiConfirm } from '../modal.js';
import { LoadStatus, PageHead } from '../page-controls.js';
import { BASE, link, markSaved, navigate } from '../router.js';
import { freeProviderForEndpoint, isFreeTierAgent } from '../wizard/team-options.js';
import { LogoPicker, WorkspaceLogo } from './workspace-logo.js';
import { WorkspaceAdvanced } from './advanced.js';
import { WorkspaceCheck } from './check.js';
import { WorkspaceTeams } from './teams.js';
import { SettingList, SettingRow, SettingSection, Sheet, State, Toggle } from '../settings-ui.js';
import { Tabs, useQueryTab, useLive } from '../pages/shared.js';
import { useData } from './shared.js';
import { OrgChart } from './org-chart.js';
import { AddAgentsDialog, confirmRemoveAgent, orgWithLead } from './agents.js';
import { FolderPicker } from './new-workspace.js';
import { BotAccounts, IncomingWebhooks, OutgoingWebhooks, SlashCommands } from './connections.js';

const WS_TABS = ['General', 'Team', 'Folders', 'Cost and safety', 'Connections', 'Advanced'];

export function WorkspacePage({ id, onLogoChange }) {
  const { agents, cases, endpoints, ready } = useData();
  const [ws, setWs] = useState(null);
  // Multi-user (Pro) only: whether members who are not admins may wake this workspace's agents.
  const [multiUser, setMultiUser] = useState(false);
  useEffect(() => {
    api('api/me').then((r) => r.ok && setMultiUser(!!r.json?.data?.multiUser));
  }, []);
  const [logoDraft, setLogoDraft] = useState(null);
  const [logoBusy, setLogoBusy] = useState(false);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [folder, setFolder] = useState({ path: '', access: 'read' });
  const [tab, setTab] = useQueryTab('tab', 'General', WS_TABS);
  // Webhooks and bots are Pro; without them the tab would be empty.
  const [connections, setConnections] = useState(false);
  const [editLogo, setEditLogo] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [addingAgents, setAddingAgents] = useState(false);
  const [addFolder, setAddFolder] = useState(false);
  const [browsingFolder, setBrowsingFolder] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const reload = async (quiet) => {
    const r = await api('api/workspaces/' + encodeURIComponent(id));
    if (!r.ok) return quiet === true || setErr(errorText(r, 'Workspace not found.'));
    setWs(r.json.data);
    setNameDraft(r.json.data.name || '');
  };
  useEffect(() => {
    setWs(null);
    setLogoDraft(null);
    void reload();
    api(`api/workspaces/${encodeURIComponent(id)}/webhooks`).then((r) => setConnections(r.ok));
  }, [id]);
  // The chat page around this one handles a deleted workspace.
  useLive('api/workspaces', () => reload(true));

  async function save(patch, done) {
    setErr('');
    setMsg('');
    const r = await api('api/workspaces/' + encodeURIComponent(id), { method: 'PUT', body: patch });
    if (!r.ok) {
      const back = await api('api/workspaces/' + encodeURIComponent(id));
      if (back.ok) setWs(back.json.data);
      return setErr(errorText(r, 'Could not save.'));
    }
    setWs(r.json.data);
    setMsg(done);
    markSaved();
    return true;
  }
  async function saveLogo() {
    if (!logoDraft || logoBusy) return;
    setLogoBusy(true);
    setErr('');
    setMsg('');
    try {
      const r = await api(
        `api/workspaces/${encodeURIComponent(id)}/logo`,
        logoDraft.kind === 'initials' ? { method: 'DELETE' } : { method: 'PUT', body: logoDraft }
      );
      if (!r.ok) return setErr(errorText(r, 'Could not save the logo.'));
      const saved = r.json.data;
      setWs((current) => (current?.id === saved.id ? { ...current, logo: saved.logo } : current));
      setLogoDraft(null);
      setEditLogo(false);
      setMsg('Logo saved.');
      markSaved();
      onLogoChange(saved.logo);
      window.dispatchEvent(new CustomEvent('conclavehub:workspace-logo', { detail: saved }));
    } catch {
      setErr('Could not save the logo.');
    } finally {
      setLogoBusy(false);
    }
  }
  async function remove() {
    if (deleting) return;
    const sure = await uiConfirm(
      'The workspace and its chat go away, and work still running in it stops. Its folders, files and agents stay.',
      {
        title: `Delete ${ws.name}?`,
        tone: 'danger',
        confirmText: 'Delete workspace',
      }
    );
    if (!sure) return;
    setDeleting(true);
    const r = await api('api/workspaces/' + encodeURIComponent(id), { method: 'DELETE' });
    setDeleting(false);
    if (!r.ok) return setErr(errorText(r, 'Could not delete the workspace.'));
    navigate('/home', true);
  }

  if (!ws)
    return html`<main class="page">
      <${LoadStatus} value=${ws} error=${err} />
      <a class="btn self-start" href=${BASE + 'home'} onClick=${link('/home')}>All workspaces</a>
    </main>`;

  const byId = new Map(agents.map((a) => [a.id, a]));
  const main = cases.find((c) => c.name === ws.caseName);
  const tabs = WS_TABS.filter((t) => t !== 'Connections' || connections);
  const at = tabs.includes(tab) ? tab : 'General';
  const set = (patch, done = 'Saved.') => save(patch, done);

  const general = () =>
    html`<${SettingList}>
        <${SettingRow} media=${html`<${WorkspaceLogo} ws=${ws} />`} title="Logo" text="Shown in the workspace list.">
          <button type="button" class="btn small" onClick=${() => setEditLogo(true)}>Change</button>
        <//>
        <${SettingRow}
          title=${html`<label for="ws-rename">Name</label>`}
          below=${html`<form
            class="st-add"
            onSubmit=${(e) => {
              e.preventDefault();
              const n = nameDraft.trim();
              if (n && n !== ws.name) save({ name: n }, 'Name saved.');
            }}
          >
            <input
              id="ws-rename"
              value=${nameDraft}
              maxlength="60"
              onInput=${(e) => setNameDraft(e.currentTarget.value)}
              required
            />
            <button class="btn" disabled=${!nameDraft.trim() || nameDraft.trim() === ws.name}>Save</button>
          </form>`}
        />
        <${SettingRow}
          title="Runs on"
          text=${`${ws.host === 'local' ? 'This computer' : ws.host}. Every agent and folder of this workspace lives there.`}
        />
      <//>
      <${SettingList}>
        <${SettingRow}
          title="Delete this workspace"
          text="Only the workspace and its chat. Its folders, files and agents stay."
        >
          <button type="button" class="btn small danger-btn" disabled=${deleting} onClick=${remove}>
            ${deleting ? 'Deleting…' : 'Delete'}
          </button>
        <//>
      <//>
      ${editLogo &&
      html`<${Sheet}
        title="Workspace logo"
        onClose=${() => {
          setEditLogo(false);
          setLogoDraft(null);
        }}
      >
        <${LogoPicker}
          ws=${{ ...ws, logo: logoDraft || ws.logo }}
          onChange=${setLogoDraft}
          busy=${logoBusy}
          onBusy=${setLogoBusy}
        />
        ${err && html`<p class="error" role="alert">${err}</p>`}
        <div class="pg-actions">
          <button type="button" class="btn primary" disabled=${!logoDraft || logoBusy} onClick=${saveLogo}>
            Save logo
          </button>
        </div>
      <//>`}`;

  const team = () =>
    html`<${SettingSection}
        title="Who works here"
        text="The lead takes your request and hands parts of it to the others. Press ⋯ on an agent to change its place."
        action=${html`<button type="button" class="btn" onClick=${() => setAddingAgents(true)}>Add agents</button>`}
      >
        <div class="pg-box org-box">
          ${ready
            ? html`<${OrgChart}
                ws=${ws}
                byId=${byId}
                onAdd=${() => setAddingAgents(true)}
                menuFor=${(aid, name) => {
                  const isLead = ws.lead === aid;
                  const free = isFreeTierAgent(byId.get(aid), endpoints);
                  const remove = async () => {
                    if (!(await confirmRemoveAgent(name, ws.name))) return;
                    const patch = { agents: ws.agents.filter((x) => x !== aid) };
                    await save(isLead ? { ...patch, lead: null } : patch, `${name} removed.`);
                  };
                  return isLead
                    ? [
                        {
                          label: 'Step down as lead',
                          run: async () =>
                            (await uiConfirm(
                              `${name} stays in the team but no longer hands out the work. Until you pick a new lead, every agent reports to you.`,
                              { title: `Remove ${name} as lead?`, tone: 'warn', confirmText: 'Step down' }
                            )) && save({ lead: null, org: orgWithLead(ws, null) }, `${name} is no longer the lead.`),
                        },
                        { label: 'Remove from workspace', danger: true, run: remove },
                      ]
                    : [
                        {
                          label: 'Make lead',
                          disabled: free,
                          hint: free ? 'Free-tier agents can only be workers' : undefined,
                          run: async () =>
                            (await uiConfirm(
                              `${name} takes the work first and hands it to the others.${ws.lead ? ` ${byId.get(ws.lead)?.name ?? ws.lead} stays in the team.` : ''}`,
                              { title: `Make ${name} the lead?`, tone: 'question', confirmText: 'Make lead' }
                            )) && save({ lead: aid, org: orgWithLead(ws, aid) }, `${name} is now the lead.`),
                        },
                        { label: 'Remove from workspace', danger: true, run: remove },
                      ];
                }}
              />`
            : html`<p class="meta" role="status">Loading team…</p>`}
        </div>
      <//>
      <${WorkspaceTeams} ws=${ws} onApplied=${reload} />
      ${addingAgents &&
      html`<${AddAgentsDialog}
        agents=${agents}
        ws=${ws}
        onClose=${() => setAddingAgents(false)}
        onAdd=${async (ids) => {
          await save({ agents: [...ws.agents, ...ids] }, ids.length > 1 ? 'Agents added.' : 'Agent added.');
        }}
      />`}`;

  const folders = () =>
    html`<${SettingSection}
      title="Folders your agents can use"
      text="Add one when the work needs files from outside the project."
      action=${html`<button type="button" class="btn" onClick=${() => setAddFolder(true)}>Add folder</button>`}
    >
      <${SettingList}>
        <${SettingRow}
          title="Project folder"
          state=${html`<${State} tone="good">Can change files<//>`}
          text=${html`<code>${main?.path || ws.caseName}</code>`}
        />
        ${ws.folders.map(
          (f, i) =>
            html`<${SettingRow}
              key=${f.path}
              title=${f.path.split('/').filter(Boolean).pop() || f.path}
              text=${html`<code>${f.path}</code>`}
            >
              <select
                aria-label=${`What agents may do in ${f.path}`}
                value=${f.access}
                onChange=${(e) =>
                  save(
                    { folders: ws.folders.map((x, j) => (j === i ? { ...x, access: e.currentTarget.value } : x)) },
                    'Access saved.'
                  )}
              >
                <option value="read">Only read</option>
                <option value="edit">Can change files</option>
              </select>
              <button
                type="button"
                class="btn small"
                aria-label=${'Remove ' + f.path}
                onClick=${() => save({ folders: ws.folders.filter((_, j) => j !== i) }, 'Folder removed.')}
              >
                Remove
              </button>
            <//>`
        )}
      <//>
      <p class="meta">
        "Only read" is blocked by Claude Code itself. Other coding agents are asked to follow it, but nothing stops
        them.
      </p>
      ${addFolder &&
      html`<${Sheet}
        title="Add a folder"
        onClose=${() => {
          setAddFolder(false);
          setBrowsingFolder(false);
        }}
      >
        <form
          class="stack"
          onSubmit=${async (e) => {
            e.preventDefault();
            if (
              !(await save(
                { folders: [...ws.folders, { path: folder.path.trim(), access: folder.access }] },
                'Folder added.'
              ))
            )
              return;
            setFolder({ path: '', access: 'read' });
            setAddFolder(false);
          }}
        >
          <div class="field">
            <label for="wf-path">Folder</label>
            <div class="name-row">
              <input
                id="wf-path"
                class="mono"
                value=${folder.path}
                onInput=${(e) => setFolder({ ...folder, path: e.currentTarget.value })}
                placeholder="/home/you/data"
                required
              />
              <button type="button" class="btn" onClick=${() => setBrowsingFolder(!browsingFolder)}>Browse…</button>
            </div>
            ${browsingFolder &&
            html`<${FolderPicker}
              start=${folder.path.trim() || undefined}
              onPick=${(p) => {
                setFolder({ ...folder, path: p });
                setBrowsingFolder(false);
              }}
              onClose=${() => setBrowsingFolder(false)}
            />`}
          </div>
          <div class="field">
            <label for="wf-access">Agents may</label>
            <select
              id="wf-access"
              value=${folder.access}
              onChange=${(e) => setFolder({ ...folder, access: e.currentTarget.value })}
            >
              <option value="read">Only read</option>
              <option value="edit">Change files</option>
            </select>
          </div>
          ${err && html`<p class="error" role="alert">${err}</p>`}
          <div class="pg-actions"><button class="btn primary">Add folder</button></div>
        </form>
      <//>`}
    <//>`;

  const costAndSafety = () => {
    const clis = [
      ...new Set(
        ws.agents
          .filter((aid) => aid !== ws.lead)
          .flatMap((aid) => {
            const a = byId.get(aid);
            return a ? (a.cliChain?.length ? a.cliChain : [{ cli: a.preferredCli }]).map((c) => c.cli) : [];
          })
          .filter(Boolean)
      ),
    ];
    const freeSources = ws.freeSources || [];
    const isFreeEndpointId = (src) => {
      const ep = endpoints.find((e) => e.id === src);
      return !!ep && !!freeProviderForEndpoint(ep);
    };
    const sources = [
      ...new Set([
        ...ws.agents.flatMap((aid) => {
          const a = byId.get(aid);
          return a ? (a.cliChain?.length ? a.cliChain : [{ cli: a.preferredCli }]).map((c) => c.endpoint || c.cli) : [];
        }),
        ...(ws.allowedSources || []),
      ]),
    ].filter((src) => src && !isFreeEndpointId(src));
    const allowed = ws.allowedSources || [];
    const chips = (list, picked, key) =>
      html`<div class="pg-check-grid">
        ${list.map(
          (src) =>
            html`<label class="pg-check-chip" key=${src}
              ><input
                type="checkbox"
                checked=${picked.includes(src)}
                onChange=${(e) =>
                  set({
                    [key]: e.currentTarget.checked ? [...new Set([...picked, src])] : picked.filter((x) => x !== src),
                  })}
              />
              <span>${src}</span></label
            >`
        )}
      </div>`;
    return html`<${SettingSection} title="Cost">
        <${SettingList}>
          <${SettingRow}
            title="Free mode"
            text="Saves money: only the lead uses your paid plans. The others use free or local models. Running sessions finish as they are."
            below=${ws.freeMode &&
            clis.length > 0 &&
            html`<fieldset class="bare">
              <legend class="meta">These cost me nothing, so the others may use them too:</legend>
              ${chips(clis, freeSources, 'freeSources')}
            </fieldset>`}
          >
            <${Toggle} label="Free mode" checked=${!!ws.freeMode} onChange=${(freeMode) => set({ freeMode })} />
          <//>
          <${SettingRow}
            title="No free cloud models"
            text="Free services such as OpenRouter or Groq may keep what you send. On: they are not used here."
          >
            <${Toggle}
              label="No free cloud models"
              checked=${!!ws.noFreeCloudTiers}
              onChange=${(noFreeCloudTiers) => set({ noFreeCloudTiers })}
            />
          <//>
        <//>
      <//>
      <${SettingSection} title="Safety">
        <${SettingList}>
          <${SettingRow}
            title="This project holds private data"
            text="Only models on your own computer, and the services you tick, may see it. What agents learn stays in this project. Close running sessions after you change this."
            below=${ws.sensitive &&
            sources.length > 0 &&
            html`<fieldset class="bare">
              <legend class="meta">These may see the data too. Free cloud models never can.</legend>
              ${chips(sources, allowed, 'allowedSources')}
            </fieldset>`}
          >
            <${Toggle}
              label="This project holds private data"
              checked=${!!ws.sensitive}
              onChange=${(sensitive) => set({ sensitive })}
            />
          <//>
          <${WorkspaceCheck} ws=${ws} />
          ${multiUser &&
          html`<${SettingRow}
            title="Members can ask agents"
            text="Off: only admins wake agents here. On: other members can too, on this computer's accounts."
          >
            <${Toggle}
              label="Members can ask agents"
              checked=${!!ws.membersWakeAgents}
              onChange=${(membersWakeAgents) => set({ membersWakeAgents })}
            />
          <//>`}
        <//>
      <//>`;
  };

  return html`<main class="page wide pg-settings ws-settings">
    <${PageHead} title="Workspace settings" lead=${ws.name} />
    <${Tabs} label="Workspace settings" tabs=${tabs} tab=${at} setTab=${(t) => (setMsg(''), setErr(''), setTab(t))} />
    ${err && !editLogo && !addFolder && html`<p class="error" role="alert">${err}</p>`}
    ${msg && html`<p class="ok" role="status">${msg}</p>`}
    ${at === 'General'
      ? general()
      : at === 'Team'
        ? team()
        : at === 'Folders'
          ? folders()
          : at === 'Cost and safety'
            ? costAndSafety()
            : at === 'Advanced'
              ? html`<${WorkspaceAdvanced} ws=${ws} />`
              : html`<div class="stack">
                  <${IncomingWebhooks} ws=${ws} />
                  <${OutgoingWebhooks} ws=${ws} />
                  <${SlashCommands} ws=${ws} />
                  <${BotAccounts} ws=${ws} />
                </div>`}
  </main>`;
}
