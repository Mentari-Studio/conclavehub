/**
 * @fileoverview Settings, Models: embeddings, and which local models fit this computer.
 */
import { html, useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { uiConfirm } from '../modal.js';
import { ActionStatus, actionRequest, usePageAction } from '../page-controls.js';
import { State } from '../settings-ui.js';
import { useFetch } from './shared.js';

export function EmbeddingSettingsPanel() {
  const [cfg, reload] = useFetch('api/memory/embeddings');
  const action = usePageAction();
  const [enabled, setEnabled] = useState(false);
  const [provider, setProvider] = useState('ollama');
  const [baseUrl, setBaseUrl] = useState('http://127.0.0.1:11434');
  const [model, setModel] = useState('nomic-embed-text');
  const [apiKey, setApiKey] = useState('');

  useEffect(() => {
    if (!cfg) return;
    setEnabled(!!cfg.enabled);
    setProvider(cfg.provider || 'ollama');
    setBaseUrl(cfg.baseUrl || (cfg.provider === 'openai' ? 'https://api.openai.com/v1' : 'http://127.0.0.1:11434'));
    setModel(cfg.model || (cfg.provider === 'openai' ? 'text-embedding-3-small' : 'nomic-embed-text'));
  }, [cfg]);

  const save = (e) => {
    e.preventDefault();
    void action.run('Saving embedding settings…', async () => {
      await actionRequest(
        'api/memory/embeddings',
        {
          method: 'PUT',
          body: {
            enabled,
            provider,
            baseUrl: baseUrl.trim(),
            model: model.trim(),
            ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
          },
        },
        'Check the base URL and embedding model name.'
      );
      setApiKey('');
      await reload();
      return enabled ? 'Saved. Memory search now uses meaning too.' : 'Saved. Memory search uses words only.';
    });
  };

  return html`<form class="pg-box stack" onSubmit=${save} aria-labelledby="emb-h">
    <div class="pg-row-between">
      <h2 id="emb-h">Better memory search</h2>
      <${State} tone=${cfg?.enabled ? 'good' : 'off'}>${cfg?.enabled ? 'On' : 'Off'}<//>
    </div>
    <p class="hint">
      Finds memories by meaning, not only by the same words. Needs an embedding model (Ollama or an OpenAI-compatible
      API).
    </p>
    <label class="pg-check-label">
      <input type="checkbox" checked=${enabled} onChange=${(e) => setEnabled(e.currentTarget.checked)} />
      <span>Search agent memory by meaning</span>
    </label>
    <div class="pg-form-grid">
      <div class="field">
        <label for="emb-prov">Provider</label>
        <select
          id="emb-prov"
          value=${provider}
          onChange=${(e) => {
            const p = e.currentTarget.value;
            setProvider(p);
            if (p === 'openai' && baseUrl.includes('11434')) {
              setBaseUrl('https://api.openai.com/v1');
              setModel('text-embedding-3-small');
            } else if (p === 'ollama' && baseUrl.includes('openai.com')) {
              setBaseUrl('http://127.0.0.1:11434');
              setModel('nomic-embed-text');
            }
          }}
        >
          <option value="ollama">Ollama (local / LAN)</option>
          <option value="openai">OpenAI-compatible API</option>
        </select>
      </div>
      <div class="field">
        <label for="emb-model">Embedding model</label>
        <input
          id="emb-model"
          class="mono"
          value=${model}
          onInput=${(e) => setModel(e.currentTarget.value)}
          placeholder="nomic-embed-text"
          required
        />
      </div>
      <div class="field">
        <label for="emb-url">Endpoint base URL</label>
        <input
          id="emb-url"
          type="url"
          class="mono"
          value=${baseUrl}
          onInput=${(e) => setBaseUrl(e.currentTarget.value)}
          required
        />
      </div>
      <div class="field">
        <label for="emb-key">API key (optional for Ollama)</label>
        <input
          id="emb-key"
          type="password"
          placeholder=${cfg?.hasApiKey ? 'Saved (leave blank to keep)' : 'sk-…'}
          value=${apiKey}
          onInput=${(e) => setApiKey(e.currentTarget.value)}
        />
      </div>
    </div>
    <div class="pg-actions form-actions">
      <button type="submit" class="btn" disabled=${!!action.busy}>${action.busy || 'Save'}</button>
    </div>
    <${ActionStatus} action=${action} />
  </form>`;
}

export function LocalModelAdvisorPanel() {
  const [status, reload, err] = useFetch('api/local-model');
  const action = usePageAction();

  const installState = status?.install?.state || 'idle';

  useEffect(() => {
    if (installState !== 'installing') return;
    const timer = setInterval(() => void reload(), 1500);
    return () => clearInterval(timer);
  }, [installState, reload]);

  if (err) return null;
  if (!status) return html`<p class="hint">Checking local hardware for on-device models…</p>`;

  const hw = status.hardware ?? {};
  const rec = status.recommendation ?? {};
  const install = status.install ?? {};
  const candidates = [
    ...(rec.pick ? [{ ...rec.pick, recommended: true }] : []),
    ...(Array.isArray(rec.alternatives) ? rec.alternatives : []),
  ];
  const library = Array.isArray(install.library) ? install.library : [];

  const installModel = async (c) => {
    const id = c.modelId;
    if (c.library) {
      void action.run(`Switching to ${c.modelLabel || id}…`, async () => {
        await actionRequest(
          'api/local-model/use',
          { method: 'POST', body: { modelId: id } },
          'Could not switch model.'
        );
        await reload();
        return `Now using ${c.modelLabel || id}.`;
      });
      return;
    }
    const bytes = Number(c.installBytes ?? c.downloadBytes ?? 0);
    const gbText = c.downloadGb ? `${c.downloadGb} GB` : 'several GB';
    const ok = await uiConfirm(`Download and install ${c.modelLabel || id} (${gbText}) with ${c.cliLabel || c.cli}?`, {
      title: 'Install local model?',
      confirmText: 'Install model',
    });
    if (!ok) return;
    void action.run(`Starting install for ${c.modelLabel || id}…`, async () => {
      await actionRequest(
        'api/local-model/install',
        {
          method: 'POST',
          body: {
            modelId: id,
            cli: c.cli,
            context: c.context,
            acknowledgedBytes: bytes,
          },
        },
        'Install could not start.'
      );
      await reload();
      return `Started installing ${c.modelLabel || id}.`;
    });
  };

  const cancelInstall = () =>
    action.run('Cancelling install…', async () => {
      await actionRequest('api/local-model/cancel', { method: 'POST', body: {} }, 'Could not cancel install.');
      await reload();
      return 'Install cancelled.';
    });

  const resumeInstall = () =>
    action.run('Resuming install…', async () => {
      await actionRequest('api/local-model/resume', { method: 'POST', body: {} }, 'Could not resume install.');
      await reload();
      return 'Install resumed.';
    });

  const toggleRuntime = () => {
    const nextAction = install.running ? 'stop' : 'start';
    return action.run(nextAction === 'stop' ? 'Stopping runtime…' : 'Starting runtime…', async () => {
      await actionRequest(
        'api/local-model/runtime',
        { method: 'POST', body: { action: nextAction } },
        `Could not ${nextAction} local model runtime.`
      );
      await reload();
      return nextAction === 'stop' ? 'Local model stopped.' : 'Local model started.';
    });
  };

  const deleteModel = async (modelId) => {
    if (
      !(await uiConfirm(`Delete downloaded model ${modelId}?`, {
        title: 'Delete model?',
        tone: 'warn',
        confirmText: 'Delete',
      }))
    ) {
      return;
    }
    void action.run(`Deleting ${modelId}…`, async () => {
      await actionRequest('api/local-model/models', { method: 'DELETE', body: { modelId } }, 'Could not delete model.');
      await reload();
      return `Deleted ${modelId}.`;
    });
  };

  const useLibraryModel = (modelId) =>
    action.run(`Switching to ${modelId}…`, async () => {
      await actionRequest('api/local-model/use', { method: 'POST', body: { modelId } }, 'Could not switch model.');
      await reload();
      return `Now using ${modelId}.`;
    });

  const hwLine =
    [
      hw.chip,
      hw.memGb ? `${hw.memGb} GB RAM` : null,
      hw.platform && hw.arch ? `${hw.platform}/${hw.arch}` : null,
      install.state && install.state !== 'idle' ? `Status: ${install.state}` : null,
    ]
      .filter(Boolean)
      .join(' · ') || 'Hardware scanned';

  return html`<section class="pg-box stack" aria-labelledby="lm-adv-h">
    <div class="pg-row-between">
      <h2 id="lm-adv-h">Models that fit this computer</h2>
      <button type="button" class="btn small" onClick=${reload}>Check again</button>
    </div>
    <p class="meta">${hwLine}</p>
    <${ActionStatus} action=${action} />

    ${install.state === 'installing' &&
    html`<div class="pg-box stack">
      <div class="pg-row-between">
        <strong>Installing${install.model?.label ? ` ${install.model.label}` : '…'}</strong>
        <button type="button" class="btn small" disabled=${!!action.busy} onClick=${cancelInstall}>Cancel</button>
      </div>
      <p class="meta">
        ${[
          install.step ? `Step: ${install.step}` : null,
          install.progress?.percent != null ? `${Math.round(install.progress.percent)}%` : null,
          install.progress?.label || null,
        ]
          .filter(Boolean)
          .join(' · ') || 'Downloading and preparing runtime…'}
      </p>
    </div>`}
    ${(install.state === 'paused' || install.state === 'failed') &&
    html`<div class="pg-box stack">
      <p class="error" role="alert">${install.error?.message || 'The previous local model install stopped.'}</p>
      <div class="pg-actions">
        <button type="button" class="btn small primary" disabled=${!!action.busy} onClick=${resumeInstall}>
          Resume install
        </button>
      </div>
    </div>`}
    ${install.state === 'installed' &&
    html`<div class="pg-box stack">
      <div class="pg-row-between">
        <span class="grow">
          <strong>${install.model?.label || install.model?.id || 'Local model'}</strong>
          <span class="meta block">
            ${install.running ? 'Running' : 'Stopped'}${install.port ? ` · Port ${install.port}` : ''}
          </span>
        </span>
        <div class="pg-actions">
          <${State} tone=${install.running ? 'good' : 'off'}>${install.running ? 'Running' : 'Stopped'}<//>
          <button type="button" class="btn small" disabled=${!!action.busy} onClick=${toggleRuntime}>
            ${install.running ? 'Stop' : 'Start'}
          </button>
        </div>
      </div>
      ${library.length > 0 &&
      html`<ul class="list">
        ${library.map(
          (row) =>
            html`<li key=${row.id} class="panel pg-row-between">
              <span class="grow">
                <strong>${row.label || row.id}</strong>
                ${row.active && html` <span class="badge">Active</span>`}
                <span class="meta block">${row.sizeGb ? `${row.sizeGb} GB` : row.id}</span>
              </span>
              <div class="pg-actions">
                ${!row.active &&
                html`<button
                  type="button"
                  class="btn small"
                  disabled=${!!action.busy}
                  onClick=${() => void useLibraryModel(row.id)}
                >
                  Use
                </button>`}
                ${!row.active &&
                html`<button
                  type="button"
                  class="btn small"
                  disabled=${!!action.busy}
                  onClick=${() => void deleteModel(row.id)}
                >
                  Delete
                </button>`}
              </div>
            </li>`
        )}
      </ul>`}
    </div>`}
    ${candidates.length > 0
      ? html`<ul class="list">
          ${candidates.slice(0, 6).map(
            (c) =>
              html`<li key=${c.modelId} class="panel pg-row-between">
                <span class="grow">
                  <strong>${c.modelLabel || c.modelId}</strong>${' '}
                  ${c.recommended && html`<span class="badge">Recommended</span>`}
                  <span class="meta block">
                    ${[
                      c.paramsB ? `${c.paramsB}B` : null,
                      c.downloadGb ? `${c.downloadGb} GB download` : null,
                      c.cliLabel || c.cli || null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </span>
                <button
                  type="button"
                  class="btn small primary"
                  disabled=${!!action.busy || install.state === 'installing'}
                  onClick=${() => void installModel(c)}
                >
                  ${c.library ? 'Use' : 'Install'}
                </button>
              </li>`
          )}
        </ul>`
      : html`<p class="hint">
          ${rec.headline?.text ||
          (hw.platform && hw.platform !== 'darwin'
            ? 'Automatic local-model installation currently targets Apple Silicon Macs. On Linux or Windows, connect Ollama or an OpenAI-compatible server above in Model Providers.'
            : "No local model fits this computer's free memory.")}
        </p>`}
  </section>`;
}
