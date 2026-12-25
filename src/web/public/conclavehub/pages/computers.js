/**
 * @fileoverview Computers page: the machines in the team, adding one, and changing its role.
 */
import { html, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api, errorText } from '../api.js';
import { uiConfirm } from '../modal.js';
import { ActionStatus, LoadStatus, PageHead, actionRequest, usePageAction } from '../page-controls.js';
import { BASE, link } from '../router.js';
import { AddComputer } from '../wizard/computers-step.js';
import { ago, enc, useApi, useLive } from './shared.js';

/** Details of one member, opened from its card: what it reported, Wake-on-LAN, its job log. */
function MemberDetails({ m, reload }) {
  const [jobs, reloadJobs] = useApi(`api/host/members/${enc(m.id)}/jobs`, [m.id]);
  const [mac, setMac] = useState(m.wakeMac ?? '');
  const action = usePageAction();
  const save = () =>
    action.run('Saving…', async () => {
      await actionRequest(
        `api/host/members/${enc(m.id)}`,
        { method: 'PATCH', body: { wakeMac: mac } },
        'Check the MAC address and try again.'
      );
      await reload();
      return mac.trim() ? 'Saved. Use Wake when this computer is offline.' : 'Wake address cleared.';
    });
  return html`<div class="pg-card-more">
    <dl class="facts">
      <dt>Folders</dt>
      <dd>${m.cases?.join(', ') || '—'}</dd>
      <dt>Version</dt>
      <dd>${m.version || '—'}</dd>
      <dt>Emergency stop</dt>
      <dd>${m.estop ? 'on' : 'off'}</dd>
    </dl>
    <div class="field inline">
      <label for=${'mac-' + m.id}>Wake address (MAC)</label>
      <input
        id=${'mac-' + m.id}
        placeholder="aa:bb:cc:dd:ee:ff"
        value=${mac}
        onInput=${(e) => setMac(e.target.value)}
      />
      <button class="btn small" disabled=${!!action.busy} onClick=${save}>${action.busy || 'Save'}</button>
    </div>
    <p class="meta">Wake works when this computer and that one share a local network.</p>
    <${ActionStatus} action=${action} />
    <div class="pg-actions">
      <h3 class="grow">Log</h3>
      <button class="btn small" onClick=${reloadJobs}>Refresh</button>
    </div>
    <${LoadStatus} value=${jobs} />
    ${Array.isArray(jobs) &&
    (jobs.length
      ? html`<ul class="list">
          ${jobs.map(
            (j) =>
              html`<li key=${j.id} class="row">
                <span class="grow"
                  >${j.kind === 'start'
                    ? `Start ${j.agentName} (${j.cli})${j.caseName ? ` in ${j.caseName}` : ''}`
                    : 'Stop a session'}
                  <span class="meta block">${j.state}${j.reason ? ` · ${j.reason}` : ''}</span></span
                >
                <span class="meta">${ago(j.updatedAt)}</span>
              </li>`
          )}
        </ul>`
      : html`<p class="hint">No jobs since this host started.</p>`)}
  </div>`;
}

/** One computer as a card: state dot, name, host/member, its workspaces and coding agents, two actions. */
function ComputerCard({ name, role, online, state, workspaces, clis, children, more }) {
  return html`<li class="pg-card pg-pc">
    <div class="pg-card-head">
      <span class=${'dot ' + (online ? 'ok' : '')} aria-hidden="true"></span>
      <h2 class="grow">${name}</h2>
      <span class=${'tag ' + (role === 'host' ? 'pin' : 'blue')}>${role}</span>
    </div>
    <span class="meta">${state}</span>
    <dl class="pg-pc-facts">
      <dt>Workspaces</dt>
      <dd>${workspaces.length ? workspaces.join(', ') : 'none'}</dd>
      <dt>Coding agents</dt>
      <dd class="pg-tags">${clis.length ? clis.map((c) => html`<span key=${c} class="tag">${c}</span>`) : '—'}</dd>
    </dl>
    <div class="pg-actions">${children}</div>
    ${more}
  </li>`;
}

function MemberCard({ m, wss, reload }) {
  const [open, setOpen] = useState(false);
  const [msg, setMsg] = useState('');
  const wake = () =>
    api(`api/host/members/${enc(m.id)}/wake`, { method: 'POST', body: {} }).then((r) =>
      setMsg(
        r.ok
          ? r.json.data.sent
            ? 'Wake packet sent. It shows online once it says hello.'
            : 'The packet could not be sent from this computer.'
          : errorText(r, 'Not sent.')
      )
    );
  const remove = async () => {
    if (!(await uiConfirm(`Remove ${m.name}? It can no longer join this host with its token.`))) return;
    api(`api/host/members/${enc(m.id)}`, { method: 'DELETE' }).then((r) =>
      r.ok ? reload() : setMsg(errorText(r, 'Not removed.'))
    );
  };
  return html`<${ComputerCard}
    name=${m.name}
    role="member"
    online=${m.online}
    state=${m.online ? 'Online' : m.lastSeen ? `Offline · last seen ${ago(m.lastSeen)}` : 'Never seen'}
    workspaces=${wss.filter((w) => w.host === m.id).map((w) => w.name)}
    clis=${m.clis ?? []}
    more=${html`${msg && html`<p class=${msg.startsWith('Wake') ? 'ok' : 'error'} role="status">${msg}</p>`}
    ${open && html`<${MemberDetails} m=${m} reload=${reload} />`}`}
  >
    <button class="btn small" aria-expanded=${open} onClick=${() => setOpen(!open)}>
      ${open ? 'Hide details' : 'Details and log'}
    </button>
    ${!m.online && m.wakeMac && html`<button class="btn small primary" onClick=${wake}>Wake</button>`}
    <button class="btn small" onClick=${remove}>Remove</button>
  <//>`;
}

function ConvertToMember({ installedClis, localCases, onDone, onCancel }) {
  const [hostUrl, setHostUrl] = useState('');
  const [port, setPort] = useState('');
  const [token, setToken] = useState('');
  const [removeOldData, setRemoveOldData] = useState(true);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [ok, setOk] = useState(false);

  const detect = async () => {
    if (!hostUrl.trim()) return;
    setBusy(true);
    setMsg('');
    setOk(false);
    const r = await api('api/member/discover', {
      method: 'POST',
      body: {
        address: hostUrl.trim(),
        ...(port.trim() ? { port: port.trim() } : {}),
        ...(token.trim() ? { token: token.trim() } : {}),
      },
    });
    setBusy(false);
    const d = r.ok ? r.json.data : null;
    if (!d?.found) {
      setMsg(
        d?.hint || errorText(r, 'No host found on default ports. Enter a custom port or check the host firewall.')
      );
      return;
    }
    setHostUrl(d.hostUrl);
    setPort('');
    setOk(d.tokenValid !== false);
    setMsg(
      d.tokenValid === false
        ? `Found host at ${d.hostUrl}, but the member token was refused. Check your token.`
        : `Found the host at ${d.hostUrl}.`
    );
  };

  const submit = async (e) => {
    e.preventDefault();
    if (!hostUrl.trim() || !token.trim()) return;
    if (
      removeOldData &&
      !(await uiConfirm(
        'Sync all workspaces, agents, and chat history to the new host, convert this computer into a member, and remove the copied host data here once the new host confirms it? Uploaded files, session transcripts and 3D avatar files stay on this computer.'
      ))
    ) {
      return;
    }
    setBusy(true);
    setMsg('');
    setOk(false);
    const r = await api('api/member/convert-from-host', {
      method: 'POST',
      body: {
        hostUrl: hostUrl.trim(),
        ...(port.trim() ? { port: port.trim() } : {}),
        token: token.trim(),
        clis: installedClis,
        cases: localCases,
        removeOldData,
      },
    });
    setBusy(false);
    if (!r.ok) {
      setMsg(errorText(r, 'Migration failed. Local host data was not changed.'));
      return;
    }
    const imp = r.json.data?.imported ?? {};
    setOk(true);
    setMsg(
      `Synced ${imp.workspaces ?? 0} workspaces, ${imp.agentsWritten ?? 0} agent files, and ${imp.messages ?? 0} messages to ${r.json.data?.hostUrl}. This computer is now a member.`
    );
    onDone?.();
  };

  return html`<form class="panel pg-card space-below" onSubmit=${submit}>
    <h3>Convert this host to a member</h3>
    <p class="pg-note">
      Syncs your local agents, workspaces, messages, meetings, and tasks to a new host (such as Managed Cloud), pairs
      this computer as a member. Nothing changes here until the new host confirms it has every item. Uploaded files,
      session transcripts and 3D avatar files stay on this computer.
    </p>
    <div class="field">
      <label for="ctm-url">New host IP, hostname, or URL</label>
      <input
        id="ctm-url"
        type="text"
        required
        placeholder="192.168.1.50 or https://your-host.conclavehub.com"
        value=${hostUrl}
        onInput=${(e) => setHostUrl(e.target.value)}
      />
    </div>
    <div class="field">
      <label for="ctm-port">Port (optional — leave blank to auto-detect 3155 / 3000 / 443)</label>
      <input
        id="ctm-port"
        type="number"
        min="1"
        max="65535"
        placeholder="Auto (3155)"
        value=${port}
        onInput=${(e) => setPort(e.target.value)}
      />
    </div>
    <div class="field">
      <label for="ctm-token">Member token (from new host → Computers → Add a computer)</label>
      <input
        id="ctm-token"
        type="password"
        required
        placeholder="amm_..."
        value=${token}
        onInput=${(e) => setToken(e.target.value)}
      />
    </div>
    <label class="pg-check">
      <input type="checkbox" checked=${removeOldData} onChange=${(e) => setRemoveOldData(e.target.checked)} />
      <span>Remove the copied data here after the new host confirms it</span>
    </label>
    ${msg && html`<p class=${ok ? 'ok' : 'error'} role="status">${msg}</p>`}
    <div class="pg-actions">
      <button class="btn primary" type="submit" disabled=${busy}>
        ${busy ? 'Syncing & converting…' : 'Sync & convert to member'}
      </button>
      <button class="btn" type="button" onClick=${detect} disabled=${busy || !hostUrl.trim()}>Auto-detect port</button>
      <button class="btn" type="button" onClick=${onCancel} disabled=${busy}>Cancel</button>
    </div>
  </form>`;
}

function PromoteToHost({ currentHostUrl, onDone, onCancel }) {
  const [newHostUrl, setNewHostUrl] = useState(typeof window !== 'undefined' ? window.location.origin : '');
  const [oldHostName, setOldHostName] = useState('Previous host');
  const [removeOldData, setRemoveOldData] = useState(true);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [ok, setOk] = useState(false);

  const submit = async (e) => {
    e.preventDefault();
    if (!newHostUrl.trim()) return;
    if (
      !(await uiConfirm(
        `Pull all workspaces, agents, and chat history from ${currentHostUrl || 'the current host'} to this computer, make this computer the host, and redirect other paired computers to ${newHostUrl.trim()}?`
      ))
    ) {
      return;
    }
    setBusy(true);
    setMsg('');
    setOk(false);
    const r = await api('api/member/promote-to-host', {
      method: 'POST',
      body: {
        newHostUrl: newHostUrl.trim(),
        ...(oldHostName.trim() ? { oldHostName: oldHostName.trim() } : {}),
        removeOldData,
      },
    });
    setBusy(false);
    if (!r.ok) {
      setMsg(errorText(r, 'Could not promote this computer to host. Nothing was changed on the current host.'));
      return;
    }
    const d = r.json.data ?? {};
    const imp = d.imported ?? {};
    setOk(true);
    setMsg(
      `This computer is now the host (${imp.workspaces ?? 0} workspaces, ${imp.agentsWritten ?? 0} agent files, ${imp.messages ?? 0} messages).` +
        (d.reissuedCount ? ` ${d.reissuedCount} paired computer(s) will follow automatically.` : '')
    );
    onDone?.();
  };

  return html`<form class="panel pg-card space-below" onSubmit=${submit}>
    <h3>Make this computer the host</h3>
    <p class="pg-note">
      Pulls all workspaces, agents, messages, meetings, and tasks from ${currentHostUrl || 'the current host'} onto this
      computer, turns the previous host into a member, and redirects other paired computers here automatically.
    </p>
    <div class="field">
      <label for="pth-url">Reachable URL for this computer (used by other computers to follow)</label>
      <input
        id="pth-url"
        type="url"
        required
        placeholder="http://192.168.1.50:3155 or https://your-host.conclavehub.com"
        value=${newHostUrl}
        onInput=${(e) => setNewHostUrl(e.target.value)}
      />
    </div>
    <div class="field">
      <label for="pth-old-name">Label for the previous host once it becomes a member</label>
      <input
        id="pth-old-name"
        type="text"
        maxlength="60"
        placeholder="Previous host"
        value=${oldHostName}
        onInput=${(e) => setOldHostName(e.target.value)}
      />
    </div>
    <label class="pg-check">
      <input type="checkbox" checked=${removeOldData} onChange=${(e) => setRemoveOldData(e.target.checked)} />
      <span>Remove copied host data from the previous host once every item is verified here</span>
    </label>
    ${msg && html`<p class=${ok ? 'ok' : 'error'} role="status">${msg}</p>`}
    <div class="pg-actions">
      <button class="btn primary" type="submit" disabled=${busy}>
        ${busy ? 'Transferring host…' : 'Make this the host'}
      </button>
      <button class="btn" type="button" onClick=${onCancel} disabled=${busy}>Cancel</button>
    </div>
  </form>`;
}

export function ComputersPage() {
  const [member, reloadMember] = useApi('api/member');
  const [members, reload] = useApi('api/host/members');
  useLive('api/host', () => reload(true), 10_000);
  const [wss, reloadWss] = useApi('api/workspaces');
  const [clis] = useApi('api/clis');
  const [sessions] = useApi('api/sessions');
  const [license] = useApi('api/license');
  // Moving a host into another host is a ConclaveHub Pro feature.
  const canTransfer =
    !!license &&
    !license.error &&
    (!license.enforced || (license.active && license.features?.some((f) => f === '*' || f === 'host-transfer')));
  const [adding, setAdding] = useState(false);
  const [converting, setConverting] = useState(false);
  const [promoting, setPromoting] = useState(false);
  const ws = Array.isArray(wss) ? wss : [];
  const live = Array.isArray(sessions) ? sessions.filter((x) => x.pid).length : 0;
  const installedClis = (Array.isArray(clis) ? clis : [])
    .filter((c) => c.kind === 'agent' && c.installed && c.enabled !== false)
    .map((c) => c.id);
  const localCases = Array.from(
    new Set(
      ws
        .filter((w) => !w.host || w.host === 'local')
        .map((w) => w.caseName)
        .filter(Boolean)
    )
  );
  return html`<main class="page wide">
    <${PageHead}
      title="Computers"
      lead=${member?.configured
        ? 'This computer is paired as a member of a remote host.'
        : 'This computer is the host. Other computers join as members and host their own workspaces.'}
    >
      <button
        class="btn primary"
        aria-expanded=${adding}
        onClick=${() => {
          setAdding(!adding);
          setConverting(false);
          setPromoting(false);
        }}
      >
        Add a computer
      </button>
      ${!member?.configured &&
      canTransfer &&
      html`<button
        class="btn"
        aria-expanded=${converting}
        onClick=${() => {
          setConverting(!converting);
          setAdding(false);
          setPromoting(false);
        }}
      >
        Convert to member
      </button>`}
      ${member?.configured &&
      canTransfer &&
      html`<button
        class="btn"
        aria-expanded=${promoting}
        onClick=${() => {
          setPromoting(!promoting);
          setAdding(false);
          setConverting(false);
        }}
      >
        Make this the host
      </button>`}
    <//>
    ${member?.configured &&
    html`<p class="pg-note">
      This computer works for a host (${member.hostUrl}): ${member.status?.state ?? 'unknown'}.
    </p>`}
    <p class="pg-note">
      A member keeps working when the host is offline; its sessions rejoin the host when it comes back. Members connect
      over an encrypted outbound connection.
    </p>
    ${promoting &&
    html`<${PromoteToHost}
      currentHostUrl=${member?.hostUrl}
      onDone=${() => {
        setPromoting(false);
        reloadMember();
        reload();
        reloadWss();
      }}
      onCancel=${() => setPromoting(false)}
    />`}
    ${converting &&
    html`<${ConvertToMember}
      installedClis=${installedClis}
      localCases=${localCases}
      onDone=${() => {
        reloadMember();
        reload();
        reloadWss();
      }}
      onCancel=${() => setConverting(false)}
    />`}
    ${adding && html`<${AddComputer} onDone=${reload} members=${Array.isArray(members) ? members : []} />`}
    <${LoadStatus} value=${members} />
    <ul class="pg-cards grid wide-cards">
      <${ComputerCard}
        name="This computer"
        role=${member?.configured ? 'member' : 'host'}
        online=${true}
        state=${`Online · ${live} session${live === 1 ? '' : 's'}`}
        workspaces=${ws.filter((w) => !w.host || w.host === 'local').map((w) => w.name)}
        clis=${installedClis}
      >
        <a class="btn small" href=${BASE + 'sessions'} onClick=${link('/sessions')}>Sessions</a>
      <//>
      ${(Array.isArray(members) ? members : []).map(
        (m) => html`<${MemberCard} key=${m.id} m=${m} wss=${ws} reload=${reload} />`
      )}
    </ul>
  </main>`;
}
