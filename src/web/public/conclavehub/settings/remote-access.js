/**
 * @fileoverview Settings, Remote access: reach this workspace from another device.
 */
import { html, useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api } from '../api.js';
import { uiConfirm } from '../modal.js';
import { ActionStatus, actionRequest, LoadStatus, usePageAction } from '../page-controls.js';
import { SettingList, SettingRow, SettingSection, State } from '../settings-ui.js';
import { ConnectDevice } from './connect-device.js';

export function RemoteAccess() {
  const [t, setT] = useState(null);
  const [qrSvg, setQrSvg] = useState('');
  const [copied, setCopied] = useState('');
  const action = usePageAction();

  const loadStatus = async () => {
    try {
      const r = await api('api/tunnel/status');
      const next = r.ok ? (r.json?.data ?? r.json) : { error: 'Could not read remote access status.' };
      setT(next);
      if (next?.running && next?.url) {
        const qr = await api('api/tunnel/qr').catch(() => null);
        setQrSvg(qr?.ok ? (qr.json?.svg ?? qr.json?.data?.svg ?? '') : '');
      } else {
        setQrSvg('');
      }
    } catch {
      setT({ error: 'Could not read remote access status.' });
    }
  };

  useEffect(() => {
    void loadStatus();
  }, []);

  if (!t || t.error) return html`<${LoadStatus} value=${t} />`;

  const onlyHere = /^(localhost|127\.|\[::1\])/.test(location.hostname);
  const port = location.port ? ':' + location.port : '';
  const detectedIp = Array.isArray(t.lanIps) && t.lanIps.length > 0 ? t.lanIps[0] : '';
  const lanUrl = onlyHere
    ? detectedIp
      ? `http://${detectedIp}${port}`
      : `http://<this computer's IP address>${port}`
    : location.origin;

  const copyUrl = async (url) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(url);
      setTimeout(() => setCopied(''), 1500);
    } catch {
      /* ignore */
    }
  };

  const toggleTunnel = async () => {
    const enabling = !t.running;
    if (enabling && !t.loginConfigured) {
      const ok = await uiConfirm(
        'No password is set. Anyone with the link could reach this server. Start public tunnel anyway?',
        { title: 'Start public tunnel without password?', tone: 'warn', confirmText: 'Start tunnel' }
      );
      if (!ok) return;
    }
    void action.run(enabling ? 'Starting tunnel…' : 'Stopping tunnel…', async () => {
      await actionRequest(
        'api/settings',
        {
          method: 'PUT',
          body: {
            tunnelEnabled: enabling,
            ...(enabling && !t.loginConfigured ? { acknowledgeUnauthTunnel: true } : {}),
          },
        },
        enabling
          ? 'Make sure cloudflared is installed or try again.'
          : 'Could not stop the tunnel. Try again.'
      );
      await loadStatus();
      return enabling ? 'Public tunnel started.' : 'Public tunnel stopped.';
    });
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
        text=${t.running ? t.url : 'Create a temporary HTTPS link powered by Cloudflare Tunnel.'}
      >
        ${t.running &&
        t.url &&
        html`<button type="button" class="btn small" onClick=${() => copyUrl(t.url)}>
          ${copied === t.url ? 'Copied' : 'Copy link'}
        </button>`}
        <button
          type="button"
          class=${'btn small' + (t.running ? '' : ' primary')}
          disabled=${!!action.busy}
          onClick=${toggleTunnel}
        >
          ${t.running ? 'Stop tunnel' : 'Start tunnel'}
        </button>
      <//>
      ${t.running &&
      qrSvg &&
      html`<${SettingRow}
        title="Scan tunnel QR code"
        text="Open this link directly on your phone from anywhere."
        below=${html`<img
          class="connect-qr"
          src=${'data:image/svg+xml,' + encodeURIComponent(qrSvg)}
          alt="QR code for public tunnel URL"
          width="180"
          height="180"
        />`}
      />`}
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
    <${ActionStatus} action=${action} />
    <${SettingSection} title="Ways to connect" text="Pick the one that fits. You need only one.">
      <div class="pg-grid-3">
        <section class="pg-box stack">
          <h3>Same Wi-Fi</h3>
          <p class="meta">Free. Open this address on your phone while it is on the same Wi-Fi.</p>
          ${code(lanUrl)}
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
    <//>
    <details class="pg-box">
      <summary>Advanced: manual CLI tunnel</summary>
      <div class="stack">
        <p class="meta">Run Cloudflare Tunnel manually from a terminal on this computer:</p>
        ${code(`cloudflared tunnel --url http://127.0.0.1${port}`)}
      </div>
    </details>`;
}
