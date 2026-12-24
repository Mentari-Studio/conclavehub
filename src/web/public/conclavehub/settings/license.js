/**
 * @fileoverview Settings, License and the comparison of the editions.
 */
import { html } from '../vendor/htm-preact-standalone-3.1.1.js';
import { SettingList, SettingRow, SettingSection } from '../settings-ui.js';

const LICENSE_COMPARISON_ROWS = [
  [
    'Hosting & Availability',
    'Self-hosted on your PC',
    'Self-hosted (VPS / Proxmox / server)',
    'Managed 24/7 Cloud Host',
  ],
  ['Runs while your PC is off', 'No (sleeps with PC)', 'Depends on your server', 'Yes · 24/7 Always On'],
  ['Users & RBAC', '1 owner', '5 or 15 users · RBAC', 'Team seats · RBAC'],
  ['Coding CLIs, Worktrees, MCP & 3D Avatars', '✓ Unlimited', '✓ Unlimited', '✓ Unlimited'],
  ['SSO / OAuth2 & Audit Log Export', '—', '✓ Google, GitHub, OIDC + JSONL', '✓ Included'],
  ['Encrypted S3 / R2 Backups & Push Relay', '—', '✓ S3/R2 + Zero-VPN Relay + FCM', '✓ Auto daily snapshots + Relay'],
  ['Shared Team Skills, Policy Hooks & PA Briefs', '—', '✓ Included', '✓ Included'],
  ['Teams / Google Chat Bridges & Sandboxes', '—', '✓ Included', '✓ Included'],
  ['ConclaveHub Credits Unified Gateway', 'Optional', 'Optional', '✓ Built-in billing'],
];

function renderCompareCell(val) {
  if (val === '—') return html`<span class="license-dash">—</span>`;
  if (val.startsWith('✓ ')) return html`<span class="license-check">✓</span> ${val.slice(2)}`;
  return val;
}

export function LicenseSettings() {
  const plans = (label, primary) =>
    html`<a
      class=${'btn small' + (primary ? ' primary' : '')}
      href="https://conclavehub.com/#pricing"
      target="_blank"
      rel="noopener noreferrer"
      >${label}</a
    >`;
  return html`<section class="st-hero is-good" aria-labelledby="lic-h">
      <span class="st-hero-icon" aria-hidden="true"
        ><svg viewBox="0 0 24 24" width="26" height="26"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg
      ></span>
      <div class="grow">
        <h2 id="lic-h">Community Edition</h2>
        <p>Free forever, for one person on their own computer. Agents and workspaces are unlimited.</p>
      </div>
    </section>
    <${SettingSection} title="When you need more">
      <${SettingList}>
        <${SettingRow}
          title="ConclaveHub Pro"
          text="For a team of 5 or 15 people, on your own server: sign-in with Google or GitHub, roles, encrypted backups."
        >
          ${plans('See Pro')}
        <//>
        <${SettingRow}
          title="ConclaveHub Cloud Host"
          text="We run it for you, so agents keep working while your computer is off. Everything in Pro is included."
        >
          ${plans('See Cloud Host', true)}
        <//>
      <//>
    <//>
    <details class="st-more">
      <summary>Compare all three</summary>
      <div class="license-compare-wrap">
        <table class="license-compare">
          <thead>
            <tr>
              <th scope="col">Feature</th>
              <th scope="col">Community (yours)</th>
              <th scope="col">Pro</th>
              <th scope="col" class="col-featured">Cloud Host</th>
            </tr>
          </thead>
          <tbody>
            ${LICENSE_COMPARISON_ROWS.map(
              ([feat, ce, pro, cloud]) =>
                html`<tr key=${feat}>
                  <th scope="row">${feat}</th>
                  <td>${renderCompareCell(ce)}</td>
                  <td>${renderCompareCell(pro)}</td>
                  <td class="col-featured">${renderCompareCell(cloud)}</td>
                </tr>`
            )}
          </tbody>
        </table>
      </div>
    </details>`;
}
