/**
 * @fileoverview A QR code that signs the Android app in: nobody types an address or a password.
 */
import { html, useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api, errorText } from '../api.js';
import { LoadStatus } from '../page-controls.js';
import { Steps } from '../settings-ui.js';

const KIND = { here: 'The address open now', internet: 'From anywhere', wifi: 'Same Wi-Fi', tailscale: 'Tailscale' };

export function ConnectDevice({ proMode = false } = {}) {
  const [pair, setPair] = useState(null);
  const [url, setUrl] = useState('');
  useEffect(() => {
    let timer;
    let closed = false;
    async function load() {
      const r = await api('api/auth/pair', { method: 'POST', body: { origin: location.origin } });
      if (closed) return;
      const next = r.ok ? r.json.data : { error: errorText(r, 'Could not make a QR code.') };
      setPair(next);
      // The code works once and for a short time, so a fresh one replaces it while this stays open.
      if (next.expiresInMs) timer = setTimeout(load, next.expiresInMs);
    }
    void load();
    return () => {
      closed = true;
      clearTimeout(timer);
    };
  }, []);
  if (!pair || pair.error) return html`<${LoadStatus} value=${pair} />`;
  if (!pair.addresses.length)
    return proMode
      ? html`<div class="stack">
          <p>
            Connect Zero-VPN Relay above (or start Cloudflare Quick Tunnel under Advanced) to generate a phone QR code
            automatically &mdash; no terminal needed.
          </p>
        </div>`
      : html`<div class="stack">
          <p>
            Turn on <strong>Cloudflare Quick Tunnel</strong> in <strong>Settings &rarr; Remote access</strong> to
            generate a QR code with no terminal needed.
          </p>
          <details class="st-more">
            <summary>Terminal / Tailscale options</summary>
            <ul class="st-steps">
              <li>
                <strong>Same Wi-Fi:</strong> set <code>CONCLAVEHUB_PASSWORD</code>, then start ConclaveHub with${' '}
                <code>--host 0.0.0.0</code>.
              </li>
              <li>
                <strong>From anywhere:</strong> install Tailscale on both devices, run${' '}
                <code>tailscale serve --bg ${location.port || '3155'}</code>, then open the address it prints and come
                back here.
              </li>
            </ul>
          </details>
        </div>`;
  const shown = pair.addresses.find((a) => a.url === url) ?? pair.addresses[0];
  return html`<div class="connect-device">
    <img
      class="connect-qr"
      src=${'data:image/svg+xml,' + encodeURIComponent(shown.svg)}
      alt="QR code to connect the ConclaveHub app"
      width="220"
      height="220"
    />
    <div class="stack">
      <${Steps}
        items=${[
          'Open the ConclaveHub app on your phone or tablet.',
          'Tap Scan QR code.',
          'Point the camera at this code. You are signed in.',
        ]}
      />
      ${pair.addresses.length > 1 &&
      html`<div class="field">
        <label for="connect-address">Not connecting? Try another address</label>
        <select id="connect-address" data-no-dirty value=${shown.url} onChange=${(e) => setUrl(e.currentTarget.value)}>
          ${pair.addresses.map((a) => html`<option key=${a.url} value=${a.url}>${KIND[a.kind]}: ${a.url}</option>`)}
        </select>
      </div>`}
      <p class="meta">
        ${shown.kind === 'wifi' ? 'Both devices must be on the same Wi-Fi. ' : ''}The code signs in as you and works
        once. Do not share it.
      </p>
    </div>
  </div>`;
}
