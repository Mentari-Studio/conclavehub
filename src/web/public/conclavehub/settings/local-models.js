/**
 * @fileoverview Settings, Models: embeddings, and which local models fit this computer.
 */
import { html, useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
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

  if (err) return null;
  if (!status) return html`<p class="hint">Checking local hardware for on-device models…</p>`;

  const hw = status.hardware ?? {};
  const rec = status.recommendation ?? {};
  const candidates = Array.isArray(rec.candidates) ? rec.candidates : [];

  const installModel = (modelId) =>
    action.run(`Installing ${modelId}…`, async () => {
      await actionRequest('api/local-model/install', { method: 'POST', body: { modelId } }, 'Install failed.');
      await reload();
      return `Started installing ${modelId}.`;
    });

  return html`<section class="pg-box stack" aria-labelledby="lm-adv-h">
    <div class="pg-row-between">
      <h2 id="lm-adv-h">Models that fit this computer</h2>
      <button type="button" class="btn small" onClick=${reload}>Check again</button>
    </div>
    <p class="meta">
      ${[
        hw.ramGb ? `${hw.ramGb} GB RAM` : null,
        hw.gpuName || (hw.vramGb ? `${hw.vramGb} GB VRAM` : null),
        hw.cpuCores ? `${hw.cpuCores} CPU cores` : null,
        status.install?.state ? `Runtime: ${status.install.state}` : null,
      ]
        .filter(Boolean)
        .join(' · ') || 'Hardware scanned'}
    </p>
    <${ActionStatus} action=${action} />
    ${candidates.length > 0
      ? html`<ul class="list">
          ${candidates.slice(0, 5).map(
            (c) =>
              html`<li key=${c.id} class="panel pg-row-between">
                <span class="grow">
                  <strong>${c.name || c.id}</strong> ${c.recommended && html`<span class="badge">Recommended</span>`}
                  <span class="meta block">${c.reason || c.sizeLabel || ''}</span>
                </span>
                <button
                  type="button"
                  class="btn small primary"
                  disabled=${!!action.busy}
                  onClick=${() => installModel(c.id)}
                >
                  ${c.installed ? 'Use' : 'Install'}
                </button>
              </li>`
          )}
        </ul>`
      : html`<p class="hint">No local model fits this computer's free memory.</p>`}
  </section>`;
}
