/**
 * @fileoverview Setup step: is this computer the host, or does it join a team.
 */
import { html, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { ActionStatus, actionRequest, usePageAction } from '../page-controls.js';
import { SettingSection } from '../settings-ui.js';

export function Msg({ err, ok }) {
  if (err) return html`<p class="error" role="alert">${err}</p>`;
  if (ok) return html`<p class="ok" role="status">${ok}</p>`;
  return null;
}

export function RoleStep({ role, setRole, member, onJoined }) {
  const [join, setJoin] = useState({ hostUrl: '', port: '', token: '' });
  const [probeMsg, setProbeMsg] = useState('');
  const [probeOk, setProbeOk] = useState(false);
  const action = usePageAction();
  function detectHost() {
    if (!join.hostUrl.trim()) return;
    action.run('Detecting host…', async () => {
      setProbeMsg('');
      const r = await actionRequest(
        'api/member/discover',
        {
          method: 'POST',
          body: {
            address: join.hostUrl.trim(),
            ...(join.port.trim() ? { port: join.port.trim() } : {}),
            ...(join.token.trim() ? { token: join.token.trim() } : {}),
          },
        },
        'Could not check the host address.'
      );
      const d = r.json.data;
      if (!d?.found) {
        setProbeOk(false);
        setProbeMsg(d?.hint || 'Host not found on default ports. Enter a custom port or check the host firewall.');
        return '';
      }
      setJoin((prev) => ({ ...prev, hostUrl: d.hostUrl, port: '' }));
      setProbeOk(true);
      setProbeMsg(
        d.tokenValid === false
          ? `Found host at ${d.hostUrl}, but the member token was refused. Check your token.`
          : `Found the host at ${d.hostUrl}.`
      );
      return '';
    });
  }
  function joinHost(e) {
    e.preventDefault();
    action.run('Joining…', async () => {
      setProbeMsg('');
      await actionRequest(
        'api/member',
        {
          method: 'PUT',
          body: {
            hostUrl: join.hostUrl.trim(),
            ...(join.port.trim() ? { port: join.port.trim() } : {}),
            token: join.token.trim(),
          },
        },
        'Host not reachable. Enter a custom port, check the host firewall, or verify your member token.'
      );
      setJoin({ hostUrl: '', port: '', token: '' });
      await onJoined();
      return 'This computer is now a member. It connects to the host in a moment.';
    });
  }
  if (member?.configured)
    return html`<${ActionStatus} action=${action} />
      <p class="lead">
        This computer is a <strong>member</strong> of the host at <code>${member.hostUrl}</code>. Agents and chat live
        on the host; this computer runs the work it is given.
      </p>`;
  const choice = (value, title, text) =>
    html`<label class=${'st-choice' + (role === value ? ' on' : '')}>
      <input type="radio" name="role" value=${value} checked=${role === value} onChange=${() => setRole(value)} />
      <span><strong>${title}</strong><span class="meta block">${text}</span></span>
    </label>`;
  const input = (key) => ({ value: join[key], onInput: (e) => setJoin({ ...join, [key]: e.currentTarget.value }) });
  return html`<p class="lead">Is this your main ConclaveHub computer, or an extra one that works for it?</p>
    <div class="st-choices is-two" role="radiogroup" aria-label="Role of this computer">
      ${choice('host', 'Main computer', 'Keeps your workspaces, agents and chat. Pick this if it is your first one.')}
      ${choice(
        'member',
        'Extra computer',
        'Runs work for a main computer you already set up. You need a token from it.'
      )}
    </div>
    ${role === 'member' &&
    html`<form class="stack" onSubmit=${joinHost}>
      <${SettingSection}
        title="Join your main computer"
        text="On the main computer, open Settings → Computers → Add. It gives you both values."
      >
        <div class="pg-box stack">
          <div class="field">
            <label for="jh-url">Address of the main computer</label>
            <input
              id="jh-url"
              placeholder="192.168.1.50 or https://host.conclavehub.com"
              required
              ...${input('hostUrl')}
            />
          </div>
          <div class="field">
            <label for="jh-token">Token</label>
            <input id="jh-token" type="password" autocomplete="off" required ...${input('token')} />
          </div>
          <details class="st-more">
            <summary>It uses another port</summary>
            <div class="field">
              <label for="jh-port">Port (empty: found for you)</label>
              <input id="jh-port" type="number" min="1" max="65535" placeholder="3155" ...${input('port')} />
            </div>
          </details>
          ${probeMsg && html`<p class=${probeOk ? 'ok' : 'error'} role="status">${probeMsg}</p>`}
          <div class="pg-actions">
            <button class="btn primary" disabled=${!!action.busy}>${action.busy || 'Join'}</button>
            <button class="btn" type="button" onClick=${detectHost} disabled=${!!action.busy || !join.hostUrl.trim()}>
              Check the address
            </button>
          </div>
        </div>
      <//>
    </form>`}
    <${ActionStatus} action=${action} />`;
}
