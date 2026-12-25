/**
 * @fileoverview Setup step: add another computer to the team.
 */
import { html, useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { ActionStatus, actionRequest, usePageAction } from '../page-controls.js';
import { SettingList, SettingRow, Sheet, State } from '../settings-ui.js';
import { useLive } from '../pages/shared.js';
import { api } from '../api.js';

export function AddComputer({
  onDone,
  title = 'Add a computer',
  submit = 'Create its join token',
  linkToComputers = false,
  members,
}) {
  const [name, setName] = useState('');
  const [token, setToken] = useState(null);
  const [copyStatus, setCopyStatus] = useState('');
  const action = usePageAction();
  async function addComputer(e) {
    e.preventDefault();
    action.run('Creating token…', async () => {
      const r = await actionRequest(
        'api/host/members',
        { method: 'POST', body: { name: name.trim() } },
        'Check the computer name and try again.'
      );
      setToken(r.json.data);
      setCopyStatus('');
      setName('');
      void onDone();
    });
  }

  const computer = token && members?.find((m) => m.id === token.id);
  const hostUrl = new URL(document.baseURI);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(hostUrl.hostname);
  async function copyToken() {
    try {
      await navigator.clipboard.writeText(token.token);
      setCopyStatus('Token copied.');
    } catch {
      setCopyStatus('Select and copy the token below.');
    }
  }

  return html`<form class=${title ? 'panel' : 'stack'} onSubmit=${addComputer}>
    ${title && html`<h3>${title}</h3>`}
    <div class="field">
      <label for="mc-name">Computer name</label>
      <input
        id="mc-name"
        value=${name}
        onInput=${(e) => setName(e.currentTarget.value)}
        placeholder="e.g. office-pc"
        required
      />
    </div>
    <div class="pg-actions">
      <button class="btn primary" disabled=${!!action.busy || !name.trim()}>${action.busy || submit}</button>
    </div>
    ${token &&
    html`<section class="token pg-pairing" aria-label="Pairing details">
      <h4>Pair ${token.name}</h4>
      <div>
        <span class="meta block">Host address</span>
        <code>${hostUrl.href}</code>
        ${loopback &&
        html`<p class="hint">Use the host’s network address on the other computer. This address only works here.</p>`}
      </div>
      <div>
        <span class="meta block">Join token</span>
        <code class="secret">${token.token}</code>
      </div>
      <div class="pg-actions">
        <button type="button" class="btn small" onClick=${copyToken}>Copy token</button>
        ${members && html`<button type="button" class="btn small" onClick=${onDone}>Refresh connection</button>`}
      </div>
      ${copyStatus && html`<p class="hint" role="status">${copyStatus}</p>`}
      ${members &&
      html`<p class="meta" role="status">
        ${computer?.online
          ? 'Connected'
          : computer?.lastSeen
            ? 'Previously connected · offline'
            : 'Waiting for this computer to connect'}
      </p>`}
      <p class="hint">
        Open setup on the other computer, choose “Extra computer (joins a host)” and paste the host address and token.
        The token is only shown once. Copy it before leaving this panel.
      </p>
      ${linkToComputers && html`<a href="computers">Check the connection in Computers</a>`}
    </section>`}
    <${ActionStatus} action=${action} />
  </form>`;
}

export function ComputersStep({ inWizard = false }) {
  const [members, setMembers] = useState([]);
  const [adding, setAdding] = useState(false);
  const action = usePageAction();
  const load = () =>
    action.run('Loading…', async () => {
      const r = await actionRequest('api/host/members', undefined, 'Reload the page to try again.');
      setMembers(r.json.data);
    });
  useEffect(() => void load(), []);
  useLive('api/host', () => api('api/host/members').then((r) => r.ok && setMembers(r.json.data)), 10_000);
  return html`${inWizard &&
    html`<p class="lead">Optional: let other computers share the work. You can do this later too.</p>`}
    <${ActionStatus} action=${action} />
    <${SettingList}>
      <${SettingRow}
        title="This computer"
        text="Keeps your workspaces, agents and chat."
        state=${html`<${State} tone="good">Main computer<//>`}
      />
      ${members.map(
        (m) =>
          html`<${SettingRow}
            key=${m.id}
            title=${m.name}
            text="Runs work for this one."
            state=${html`<${State} tone=${m.online ? 'good' : 'off'}>${m.online ? 'Connected' : 'Offline'}<//>`}
          />`
      )}
      <${SettingRow} title="Add another computer" text="For example an office PC, or one with a big GPU.">
        <button type="button" class="btn small" onClick=${() => setAdding(true)}>Add</button>
      <//>
    <//>
    ${adding &&
    html`<${Sheet} title="Add another computer" onClose=${() => setAdding(false)}>
      <${AddComputer} onDone=${load} title="" submit="Create its token" linkToComputers=${true} />
    <//>`}`;
}
