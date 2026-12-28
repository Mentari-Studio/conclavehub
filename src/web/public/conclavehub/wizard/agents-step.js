/**
 * @fileoverview Setup step: the coding agents on this computer, installing one and signing in.
 */
import { html, useEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api, errorText } from '../api.js';
import { uiConfirm } from '../modal.js';
import { ActionStatus, actionRequest, usePageAction } from '../page-controls.js';
import { SettingList, SettingRow, SettingSection, Sheet, State, Steps } from '../settings-ui.js';
import { InstallCommand } from './models-step.js';
import { useLive } from '../pages/shared.js';

export const HARNESS_AUTH_LABELS = {
  'signed-in': 'Signed in',
  'signed-out': 'Sign-in required',
  'plan-required': 'Signed in',
  unknown: 'Login unverified',
};

function formatRelativeAgo(ts, now = Date.now()) {
  if (!ts) return '';
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 5) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

export function RefreshButton({ busy, onClick, label = 'Check again', small = false, updatedAt = null }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!updatedAt) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(t);
  }, [updatedAt]);
  const relText = updatedAt ? formatRelativeAgo(updatedAt, now) : '';
  const exactTime = updatedAt ? new Date(updatedAt).toLocaleTimeString() : '';
  return html`<div class="refresh-row">
    <button
      type="button"
      class=${'btn refresh-btn inline-row' + (small ? ' small' : '') + (busy ? ' is-spinning' : '')}
      disabled=${!!busy}
      onClick=${onClick}
    >
      <svg
        viewBox="0 0 24 24"
        width="14"
        height="14"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        aria-hidden="true"
      >
        <path d="M21 12a9 9 0 1 1-2.64-6.36" stroke-linecap="round" />
        <path d="M21 3v6h-6" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
      <span>${busy ? 'Checking…' : label}</span>
    </button>
    ${relText && html`<span class="meta refresh-updated" title=${exactTime}>Last updated ${relText}</span>`}
  </div>`;
}

export function TrainWarnPopover({ text }) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef(null);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onDoc);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDoc);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);
  return html`<span class="info-warn-wrap" ref=${wrapRef}>
    <button
      type="button"
      class="info-warn-btn"
      aria-label="Training privacy notice"
      aria-expanded=${open}
      title="Prompts may be used for training"
      onClick=${(e) => {
        e.stopPropagation();
        setOpen((v) => !v);
      }}
    >
      <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
        <path d="M8 4v4.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
        <circle cx="8" cy="11.5" r="1" fill="currentColor" />
      </svg>
    </button>
    ${open &&
    html`<div class="info-warn-popover" role="note">
      <strong>Privacy notice</strong>
      <p>${text || 'Prompts on this free tier may be used for training.'}</p>
    </div>`}
  </span>`;
}

export const CLI_LOGIN_COMMANDS = {
  claude: 'claude auth login',
  codex: 'codex login',
  antigravity: 'agy',
  copilot: 'copilot',
};

/** The coding CLIs of this computer: what is installed, and how to add the rest. */
export function AgentsStep({ inWizard = false }) {
  const [clis, setClis] = useState(null);
  const [updatedAt, setUpdatedAt] = useState(null);
  const [adding, setAdding] = useState(null);
  const action = usePageAction();
  const load = () =>
    action.run('Checking…', async () => {
      const r = await actionRequest('api/clis?readiness=1', undefined, 'Select Check again to retry.');
      setClis(r.json.data.filter((c) => c.kind === 'agent' && c.enabled !== false));
      setUpdatedAt(Date.now());
    });
  const installCli = async (c) => {
    const ok = await uiConfirm(
      `Install ${c.label} automatically on this computer?\n\nCommand: ${c.installCommand}`,
      { title: `Install ${c.label}`, confirmText: 'Install now' }
    );
    if (!ok) return;
    void action.run(`Installing ${c.label}…`, async () => {
      let r = await api(`api/clis/${encodeURIComponent(c.id)}/install`, { method: 'POST', body: {} });
      if (r.status === 403) {
        const enable = await api('api/settings', { method: 'PUT', body: { cliManagementEnabled: true } });
        if (!enable.ok) throw new Error(errorText(enable, 'Could not enable CLI installation in settings.'));
        r = await api(`api/clis/${encodeURIComponent(c.id)}/install`, { method: 'POST', body: {} });
      }
      if (!r.ok || r.json?.success === false) {
        throw new Error(errorText(r, `Could not install ${c.label}. Use the Terminal button to install manually.`));
      }
      const list = await actionRequest('api/clis?readiness=1', undefined, 'Select Check again to retry.');
      setClis(list.json.data.filter((x) => x.kind === 'agent' && x.enabled !== false));
      setUpdatedAt(Date.now());
      return `${c.label} installed.`;
    });
  };
  useEffect(() => void load(), []);
  useLive('api/clis', load);
  const installed = (clis ?? []).filter((c) => c.installed);
  const missing = (clis ?? []).filter((c) => !c.installed);
  return html`${inWizard &&
    html`<p class="lead">These programs run your agents. One is enough to start; you can add more later.</p>`}
    <${SettingSection}
      title="Installed"
      action=${html`<${RefreshButton} small busy=${!!action.busy} onClick=${load} updatedAt=${updatedAt} />`}
    >
      <${ActionStatus} action=${action} />
      ${clis &&
      (installed.length
        ? html`<${SettingList}>
            ${installed.map(
              (c) =>
                html`<${SettingRow} key=${c.id} title=${c.label} state=${html`<${State} tone="good">Installed<//>`} />`
            )}
          <//>`
        : html`<p class="pg-none">Nothing installed yet. Pick one below.</p>`)}
    <//>
    ${missing.length > 0 &&
    html`<${SettingSection} title="Add another" text="Optional. Each one brings its own models.">
      <${SettingList}>
        ${missing.map(
          (c) =>
            html`<${SettingRow} key=${c.id} title=${c.label}>
              ${c.installCommand
                ? html`<div class="pg-actions">
                    <button
                      type="button"
                      class="btn small primary"
                      disabled=${!!action.busy}
                      onClick=${() => void installCli(c)}
                    >
                      Install
                    </button>
                    <button type="button" class="btn small" onClick=${() => setAdding(c)}>Terminal</button>
                  </div>`
                : html`<span class="meta">Not installed</span>`}
            <//>`
        )}
      <//>
    <//>`}
    ${adding &&
    html`<${CommandSheet}
      title=${'Install ' + adding.label}
      cmd=${adding.installCommand}
      onClose=${() => setAdding(null)}
      onCheck=${load}
    />`}`;
}

/** One command to run in a terminal, then "Check again". */
export function CommandSheet({ title, cmd, onClose, onCheck }) {
  return html`<${Sheet} title=${title} onClose=${onClose}>
    <div class="stack">
      <${Steps}
        items=${[
          'Open a terminal on this computer.',
          html`Paste this and press Enter: <${InstallCommand} cmd=${cmd} />`,
          'When it is done, press Check again.',
        ]}
      />
      <div class="pg-actions">
        <button
          type="button"
          class="btn primary"
          onClick=${() => {
            onClose();
            void onCheck();
          }}
        >
          Check again
        </button>
      </div>
    </div>
  <//>`;
}
