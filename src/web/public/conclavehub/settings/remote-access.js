/**
 * @fileoverview Settings, Remote access: reach this workspace from another device.
 */
import { html, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { LoadStatus } from '../page-controls.js';
import { SettingList, SettingRow, SettingSection, State } from '../settings-ui.js';
import { useApi } from '../pages/shared.js';
import { ConnectDevice } from './connect-device.js';

export function RemoteAccess() {
  const [t] = useApi('api/tunnel/status');
  const [copied, setCopied] = useState('');
  if (!t || t.error) return html`<${LoadStatus} value=${t} />`;
  // An address of this computer itself opens nothing on a phone, so the owner fills in the real one.
  const onlyHere = /^(localhost|127\.|\[::1\])/.test(location.hostname);
  const port = location.port ? ':' + location.port : '';
  const lanUrl = onlyHere ? `http://<this computer's IP address>${port}` : location.origin;
  const copyUrl = async (url) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(url);
      setTimeout(() => setCopied(''), 1500);
    } catch {
      /* ignore */
    }
  };
  const code = (url) =>
    html`<div class="code-copy-box">
      <code>${url}</code>
      <button type="button" class="btn small" onClick=${() => copyUrl(url)}>
        ${copied === url ? 'Copied' : 'Copy'}
      </button>
    </div>`;
  return html`<${SettingSection} title="Connect a phone or tablet"><${ConnectDevice} /><//>
    <${SettingList}>
      <${SettingRow}
        title="Open from the internet"
        state=${html`<${State} tone=${t.running ? 'good' : 'off'}>${t.running ? 'On' : 'Off'}<//>`}
        text=${t.running ? t.url : 'Only devices near this computer can reach it.'}
      >
        ${t.running &&
        t.url &&
        html`<button type="button" class="btn small" onClick=${() => copyUrl(t.url)}>
          ${copied === t.url ? 'Copied' : 'Copy link'}
        </button>`}
      <//>
      <${SettingRow}
        title="Password"
        state=${html`<${State} tone=${t.loginConfigured ? 'good' : 'warn'}
          >${t.loginConfigured ? 'Set' : 'Not set'}<//
        >`}
        text=${t.loginConfigured
          ? 'People must sign in first.'
          : 'Without one, anyone with the link could control your agents. To set it, start the server with CONCLAVEHUB_PASSWORD.'}
      />
    <//>
    <${SettingSection} title="Ways to connect" text="Pick the one that fits. You need only one.">
      <div class="pg-grid-3">
        <section class="pg-box stack">
          <h3>Same Wi-Fi</h3>
          <p class="meta">Free. Open this address on your phone while it is on the same Wi-Fi.</p>
          ${code(lanUrl)}
        </section>
        <section class="pg-box stack">
          <h3>From anywhere, with this computer</h3>
          <p class="meta">Free. Run this on this computer with Cloudflare Tunnel. It works while the computer is on.</p>
          ${code(`cloudflared tunnel --url http://127.0.0.1${port}`)}
        </section>
        <section class="pg-box stack">
          <h3>Always on, in the cloud</h3>
          <p class="meta">Paid. We run it for you, also when your computer is off.</p>
          <div class="pg-actions">
            <a
              class="btn small primary"
              href="https://conclavehub.com/#pricing"
              target="_blank"
              rel="noopener noreferrer"
            >
              See plans
            </a>
          </div>
        </section>
      </div>
    <//>`;
}
