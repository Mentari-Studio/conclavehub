/**
 * @fileoverview Setup step: model providers and their keys.
 */
import { html, useEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { uiAlert, uiConfirm } from '../modal.js';
import { saveModelEndpoint } from '../model-setup.js';
import { ActionStatus, actionRequest, usePageAction } from '../page-controls.js';
import { SettingList, SettingRow, SettingSection, State } from '../settings-ui.js';
import {
  CLI_LOGIN_COMMANDS,
  CommandSheet,
  HARNESS_AUTH_LABELS,
  RefreshButton,
  TrainWarnPopover,
} from './agents-step.js';
import { FREE_CLOUD_PROVIDERS } from './team-options.js';
import { useLive } from '../pages/shared.js';

function modelNextStep(tier, inWizard) {
  if (inWizard) return `In First agents, choose the ${tier} tier for a new worker.`;
  return html`Open <a href="agents">Agents</a> and choose the ${tier} tier when creating a worker. OpenCode must be
    installed on this computer.`;
}

const modelBaseAddress = (value) => value.trim().replace(/\/+$/, '');

/** Providers paid per use with the person's own key. */
const PAID_PROVIDERS = [
  {
    id: 'conclavehub-credits',
    title: 'ConclaveHub Credits',
    intro: 'One prepaid key for Claude, GPT, Gemini and DeepSeek. It stops at your spend cap.',
    baseUrl: 'https://api.conclavehub.com/v1',
    keyLabel: 'Credits key',
    keyHint: 'sk-conclavehub-…',
    keyUrl: 'https://conclavehub.com/app',
  },
  {
    id: 'anthropic-api',
    title: 'Anthropic API (Claude)',
    intro: 'Claude, paid per use. Handy when your Claude plan runs out.',
    baseUrl: 'https://api.anthropic.com',
    keyLabel: 'Anthropic API key',
    keyHint: 'sk-ant-…',
    keyUrl: 'https://console.anthropic.com/settings/keys',
    authStyle: 'api-key',
  },
  {
    id: 'openai-api',
    title: 'OpenAI API (Codex / GPT)',
    intro: 'GPT and Codex models, paid per use.',
    baseUrl: 'https://api.openai.com',
    keyLabel: 'OpenAI API key',
    keyHint: 'sk-…',
    keyUrl: 'https://platform.openai.com/api-keys',
  },
  {
    id: 'openrouter-paid',
    title: 'OpenRouter (Paid)',
    intro: 'Almost every model with one key, paid from your OpenRouter credits.',
    baseUrl: 'https://openrouter.ai/api/v1',
    keyLabel: 'OpenRouter API key',
    keyHint: 'sk-or-v1-…',
    keyUrl: 'https://openrouter.ai/keys',
  },
];

function EndpointForm({
  idPrefix,
  title,
  free = false,
  trainWarn,
  intro,
  fields,
  onSave,
  onDelete,
  inWizard,
  tier,
  savedKeyAddress,
  keyUrl,
  configured = false,
  modelCount = 0,
}) {
  const [vals, setVals] = useState(Object.fromEntries(fields.map((f) => [f.key, f.value || ''])));
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState({});
  const [phase, setPhase] = useState('');
  const dlgRef = useRef(null);
  const lock = useRef(false);
  const secret = fields.some((f) => f.type === 'password');
  useEffect(() => {
    const dlg = dlgRef.current;
    if (!dlg) return;
    if (open) {
      if (!dlg.open) dlg.showModal();
    } else if (dlg.open) {
      dlg.close();
    }
  }, [open]);
  // A saved key can only be reused at the same address.
  const reuseKey =
    savedKeyAddress &&
    (vals.baseUrl === undefined || modelBaseAddress(vals.baseUrl) === modelBaseAddress(savedKeyAddress));
  const required = (field) => field.type !== 'password' || !reuseKey;
  async function submit(e) {
    e.preventDefault();
    if (lock.current) return;
    const missing = fields.find((f) => required(f) && !vals[f.key].trim());
    if (missing) {
      setResult({ error: `Enter ${missing.label.toLowerCase()}.` });
      return;
    }
    lock.current = true;
    setPhase('Saving…');
    setResult({});
    try {
      const res = await onSave(vals, () => setPhase(secret ? 'Checking the key…' : 'Checking the address…'));
      setResult({ error: res.err, ok: res.ok, count: res.count });
      if (!res.err && (res.ok || res.count > 0)) {
        if (secret) {
          setVals((cur) => Object.fromEntries(fields.map((f) => [f.key, f.type === 'password' ? '' : cur[f.key]])));
        }
        setOpen(false);
        void uiAlert(
          res.ok ||
            `Connected to ${title}${res.count > 0 ? ` — ${res.count} model${res.count === 1 ? '' : 's'} ready.` : '.'}`,
          { title: `${title} connected`, tone: 'success', confirmText: 'Done' }
        );
      }
    } finally {
      lock.current = false;
      setPhase('');
    }
  }
  const isConnected = configured || Boolean(savedKeyAddress) || modelCount > 0;
  return html`<${SettingRow}
      title=${title}
      text=${isConnected
        ? [
            free && 'Free',
            modelCount > 0 && `${modelCount} model${modelCount === 1 ? '' : 's'}`,
            savedKeyAddress && 'key saved',
          ]
            .filter(Boolean)
            .join(' · ')
        : intro}
      state=${html`${isConnected && html`<${State} tone="good">Connected<//>`}
      ${trainWarn && html`<${TrainWarnPopover} text=${trainWarn} />`}`}
    >
      <button
        type="button"
        class="btn small"
        aria-label=${`${isConnected ? 'Change' : 'Connect'} ${title}`}
        onClick=${() => {
          setResult({});
          setOpen(true);
        }}
      >
        ${isConnected ? 'Change' : 'Connect'}
      </button>
    <//>
    <dialog
      ref=${dlgRef}
      class="modal-sheet provider-modal"
      aria-labelledby=${idPrefix + '-modal-title'}
      onCancel=${(e) => {
        e.preventDefault();
        if (!phase) setOpen(false);
      }}
      onClick=${(e) => {
        if (e.target === dlgRef.current && !phase) setOpen(false);
      }}
    >
      <div class="modal-sheet-head">
        <div class="provider-card-title-row">
          <h2 id=${idPrefix + '-modal-title'}>${title}</h2>
        </div>
        <button type="button" class="btn small" aria-label="Close" disabled=${!!phase} onClick=${() => setOpen(false)}>
          ×
        </button>
      </div>
      <form class="modal-sheet-body" onSubmit=${submit}>
        <p class="provider-card-desc">${intro}</p>
        ${keyUrl &&
        html`<p class="hint flush">
          Need a key? <a href=${keyUrl} target="_blank" rel="noopener noreferrer">Get an API key ↗</a>
        </p>`}
        <div class="model-fields">
          ${fields.map(
            (f) =>
              html`<div class="field" key=${f.key}>
                <label for=${idPrefix + '-' + f.key}>${f.label}</label>
                <input
                  id=${idPrefix + '-' + f.key}
                  type=${f.type || 'text'}
                  value=${vals[f.key]}
                  placeholder=${f.type === 'password' && savedKeyAddress && !reuseKey
                    ? 'Enter key for new address'
                    : f.placeholder || ''}
                  onInput=${(e) => setVals({ ...vals, [f.key]: e.currentTarget.value })}
                  disabled=${!!phase}
                  autocomplete="off"
                  required=${required(f)}
                />
              </div>`
          )}
        </div>
        <${ActionStatus} action=${{ busy: phase, result }} />
        ${tier && result.count > 0 && html`<p class="hint flush">${modelNextStep(tier, inWizard)}</p>`}
        <div class="picker-footer">
          ${isConnected &&
          onDelete &&
          html`<button
            type="button"
            class="btn small danger"
            disabled=${!!phase}
            onClick=${async () => {
              const ok = await uiConfirm(
                `Disconnect ${title}? Saved API keys and discovered models for this provider will be removed.`,
                { title: `Disconnect ${title}?`, tone: 'warn', confirmText: 'Disconnect' }
              );
              if (!ok) return;
              setPhase('Disconnecting…');
              try {
                await onDelete();
                setOpen(false);
              } catch (err) {
                setResult({ error: err?.message || `Could not disconnect ${title}.` });
              } finally {
                setPhase('');
              }
            }}
          >
            Disconnect
          </button>`}
          <button type="button" class="btn small" disabled=${!!phase} onClick=${() => setOpen(false)}>Cancel</button>
          <button type="submit" class="btn small primary" disabled=${!!phase}>${phase || 'Save & test'}</button>
        </div>
      </form>
    </dialog>`;
}

/** An install command with a Copy button beside it. */
export function InstallCommand({ cmd }) {
  const [done, setDone] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(cmd);
      setDone(true);
      setTimeout(() => setDone(false), 1500);
    } catch {
      /* clipboard blocked: the command stays selectable */
    }
  };
  return html`<div class="engine-cmd">
    <code>${cmd}</code>
    <button type="button" class="linkish small" onClick=${copy} aria-label="Copy install command">
      ${done ? 'Copied' : 'Copy'}
    </button>
  </div>`;
}

/** Every place models can come from. What works is on top; the rest waits below with one button each. */
export function ModelsStep({ inWizard = false }) {
  const [list, setList] = useState(null);
  const [clis, setClis] = useState(null);
  const [zen, setZen] = useState(null);
  const [updatedAt, setUpdatedAt] = useState(null);
  const [signIn, setSignIn] = useState(null);
  const [openCodeInstalled, setOpenCodeInstalled] = useState(true);
  const listAction = usePageAction();
  const zenAction = usePageAction();
  const openCodeAction = usePageAction();
  const load = () =>
    listAction.run('Loading…', async () => {
      const [epRes, cliRes] = await Promise.all([
        actionRequest('api/model-endpoints', undefined, 'Reload the page to try again.'),
        actionRequest('api/clis?readiness=1', undefined, 'Reload the page to try again.').catch(() => null),
      ]);
      setList(Array.isArray(epRes.json) ? epRes.json : (epRes.json?.data ?? []));
      if (cliRes?.json?.data) {
        setOpenCodeInstalled(cliRes.json.data.some((c) => c.id === 'opencode' && c.installed && c.enabled !== false));
        setClis(
          cliRes.json.data.filter(
            (c) => c.kind === 'agent' && c.installed && c.enabled !== false && c.id !== 'opencode'
          )
        );
      }
      setUpdatedAt(Date.now());
    });
  const installOpenCode = () =>
    openCodeAction.run('Installing OpenCode CLI…', async () => {
      const r = await fetch('api/clis/opencode/install', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (r.status === 403) {
        await actionRequest('api/settings', { method: 'PUT', body: { cliManagementEnabled: true } });
        await actionRequest('api/clis/opencode/install', { method: 'POST', body: {} });
      } else if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        throw new Error(d.error || 'Could not install OpenCode CLI.');
      }
      await Promise.all([load(), loadZen()]);
      return 'OpenCode CLI installed. Free and local models are now ready.';
    });
  const removeEndpoint = async (id) => {
    await actionRequest(
      `api/model-endpoints/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
      'Could not disconnect provider.'
    );
    await load();
  };
  const loadZen = () =>
    zenAction.run('Checking…', async () => {
      const r = await actionRequest('api/model-endpoints/opencode-zen/models', undefined, 'Select Check to retry.');
      setZen(r.json.data ?? { installed: false, models: [] });
    });
  useEffect(() => {
    void load();
    void loadZen();
  }, []);
  useLive(['api/model-endpoints', 'api/clis'], () => Promise.all([load(), loadZen()]));
  const byId = new Map((list ?? []).map((h) => [h.id, h]));
  const save = (endpoint) => async (v, check) => {
    const res = await saveModelEndpoint(
      { ...endpoint(v), ...(v.apiKey?.trim() ? { apiKey: v.apiKey.trim() } : {}) },
      check
    );
    void load();
    return res;
  };

  const paid = PAID_PROVIDERS.map((p) => {
    const h = byId.get(p.id);
    return {
      on: Boolean(h?.apiKeySet),
      row: html`<${EndpointForm}
        key=${p.id}
        idPrefix=${'ep-' + p.id}
        title=${p.title}
        inWizard=${inWizard}
        configured=${Boolean(h?.apiKeySet)}
        modelCount=${h?.models?.length ?? 0}
        savedKeyAddress=${h?.apiKeySet ? h.baseUrl : undefined}
        keyUrl=${p.keyUrl}
        intro=${p.intro}
        fields=${[
          {
            key: 'apiKey',
            label: p.keyLabel,
            type: 'password',
            placeholder: h?.apiKeySet ? 'Saved key (optional)' : p.keyHint,
          },
          {
            key: 'baseUrl',
            label: 'Address (keep this unless you were given another)',
            value: h?.baseUrl || p.baseUrl,
          },
        ]}
        onSave=${save((v) => ({
          id: p.id,
          label: p.title,
          baseUrl: modelBaseAddress(v.baseUrl),
          authStyle: p.authStyle ?? 'bearer',
          freeModelsOnly: false,
        }))}
        onDelete=${() => removeEndpoint(p.id)}
      />`,
    };
  });

  const free = FREE_CLOUD_PROVIDERS.map((p) => {
    if (!p.needsKey) {
      const n = zen?.installed ? (zen.models?.length ?? 0) : 0;
      return {
        on: n > 0,
        row: html`<${SettingRow}
          key=${p.id}
          title=${p.label}
          text=${zenAction.result.error || (n > 0 ? `Free · ${n} models · no key needed` : p.intro)}
          state=${html`${n > 0
            ? html`<${State} tone="good">Connected<//>`
            : zen && !zen.installed && html`<${State}>Needs OpenCode<//>`}
          ${p.mayTrain && html`<${TrainWarnPopover} text=${p.trainNote} />`}`}
        >
          <button type="button" class="btn small" disabled=${!!zenAction.busy} onClick=${loadZen}>
            ${zenAction.busy || 'Check'}
          </button>
        <//>`,
      };
    }
    const h = byId.get(p.id);
    const keySaved = Boolean(h?.apiKeySet && modelBaseAddress(h.baseUrl) === modelBaseAddress(p.baseUrl));
    return {
      on: keySaved,
      row: html`<${EndpointForm}
        key=${p.id}
        idPrefix=${'ep-' + p.id}
        title=${p.label}
        tier="Free"
        free
        inWizard=${inWizard}
        configured=${keySaved}
        modelCount=${h?.models?.length ?? 0}
        trainWarn=${p.mayTrain ? p.trainNote : ''}
        intro=${p.intro}
        keyUrl=${p.keyUrl}
        savedKeyAddress=${keySaved ? p.baseUrl : undefined}
        fields=${[
          {
            key: 'apiKey',
            label: p.keyLabel,
            type: 'password',
            placeholder: keySaved ? 'Key saved (leave blank to keep it)' : p.keyPrefixHint,
          },
        ]}
        onSave=${save(() => ({
          id: p.id,
          label: p.label,
          baseUrl: p.baseUrl,
          authStyle: 'bearer',
          freeModelsOnly: p.freeModelsOnly,
        }))}
        onDelete=${() => removeEndpoint(p.id)}
      />`,
    };
  });
  const local = byId.get('local-llama');
  free.push({
    on: Boolean(local),
    row: html`<${EndpointForm}
      key="local-llama"
      idPrefix="ep-local"
      title="Local model server"
      tier="Local"
      free
      inWizard=${inWizard}
      configured=${Boolean(local)}
      modelCount=${local?.models?.length ?? 0}
      intro="Models on your own computer or network: llama.cpp, Ollama, or any OpenAI-compatible server."
      fields=${[{ key: 'baseUrl', label: 'Address', value: local?.baseUrl || 'http://127.0.0.1:8080' }]}
      onSave=${save((v) => ({
        id: 'local-llama',
        label: 'Local model',
        baseUrl: modelBaseAddress(v.baseUrl).replace(/\/v1$/, ''),
      }))}
      onDelete=${() => removeEndpoint('local-llama')}
    />`,
  });

  const signedIn = (c) => ['signed-in', 'plan-required'].includes(c.auth?.state);
  const plans = [...(clis ?? [])].sort((a, b) => signedIn(b) - signedIn(a));
  const known = new Set([...PAID_PROVIDERS, ...FREE_CLOUD_PROVIDERS].map((p) => p.id).concat('local-llama'));
  const others = (list ?? []).filter((h) => !known.has(h.id));
  const rows = (items) => items.map((x) => x.row);
  const connected = [...paid, ...free].filter((x) => x.on);
  const paidOff = paid.filter((x) => !x.on);
  const freeOff = free.filter((x) => !x.on);

  return html`${inWizard &&
    html`<p class="lead">Where your agents get their models. A plan you already pay for, or a free one, is enough.</p>`}
    <${SettingSection}
      title="Your plans"
      text="Subscriptions you signed in to on this computer."
      action=${html`<${RefreshButton} small busy=${!!listAction.busy} onClick=${load} updatedAt=${updatedAt} />`}
    >
      <${ActionStatus} action=${{ busy: list ? '' : listAction.busy, result: listAction.result }} />
      ${clis &&
      !plans.length &&
      html`<p class="pg-none">No plan found. Install a coding CLI first, or use a provider below.</p>`}
      ${plans.length > 0 &&
      html`<${SettingList}>
        ${plans.map((c) => {
          const auth = c.auth?.state ?? 'unknown';
          const noPlan = auth === 'plan-required';
          return html`<${SettingRow}
            key=${c.id}
            title=${c.label}
            text=${c.auth?.access ? `${c.auth.access} plan` : null}
            state=${html`<${State} tone=${noPlan || auth === 'signed-out' ? 'warn' : signedIn(c) ? 'good' : 'off'}
              >${noPlan ? 'Plan required' : HARNESS_AUTH_LABELS[auth]}<//
            >`}
          >
            ${auth !== 'signed-in' &&
            html`<button type="button" class="btn small" onClick=${() => setSignIn(c)}>Sign in</button>`}
          <//>`;
        })}
      <//>`}
    <//>
    ${list &&
    !openCodeInstalled &&
    (free.some((x) => x.on) || (zen && !zen.installed)) &&
    html`<div class="pg-box stack" role="status">
      <p class="hint flush">Free cloud and local models run through OpenCode CLI, which is not installed yet.</p>
      <div class="pg-actions">
        <button type="button" class="btn small primary" disabled=${!!openCodeAction.busy} onClick=${installOpenCode}>
          ${openCodeAction.busy || 'Install OpenCode'}
        </button>
      </div>
      <${ActionStatus} action=${openCodeAction} />
    </div>`}
    ${list &&
    html`${connected.length + others.length > 0 &&
    html`<${SettingSection} title="Connected" text="Ready for your agents.">
      <${SettingList}>
        ${rows(connected)}
        ${others.map(
          (h) =>
            html`<${SettingRow}
              key=${h.id}
              title=${h.label}
              text=${`${(h.models || []).length} models`}
              state=${html`<${State} tone="good">Connected<//>`}
            >
              <button
                type="button"
                class="btn small danger"
                onClick=${async () => {
                  const ok = await uiConfirm(`Disconnect ${h.label}?`, {
                    title: `Disconnect ${h.label}?`,
                    tone: 'warn',
                    confirmText: 'Disconnect',
                  });
                  if (ok) void removeEndpoint(h.id);
                }}
              >
                Disconnect
              </button>
            <//>`
        )}
      <//>
    <//>`}
    ${freeOff.length > 0 &&
    html`<${SettingSection} title="Add for free" text="No bill. Slower, and limited per day.">
      <${SettingList}>${rows(freeOff)}<//>
    <//>`}
    ${paidOff.length > 0 &&
    html`<${SettingSection} title="Add with your own key" text="You pay the provider for what you use.">
      <${SettingList}>${rows(paidOff)}<//>
    <//>`}`}
    ${signIn &&
    html`<${CommandSheet}
      title=${'Sign in to ' + signIn.label}
      cmd=${CLI_LOGIN_COMMANDS[signIn.id] || signIn.id}
      onClose=${() => setSignIn(null)}
      onCheck=${load}
    />`}`;
}
