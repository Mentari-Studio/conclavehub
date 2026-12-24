/**
 * @fileoverview How many tokens a thread may use, and how many it used.
 */
import { html, useEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { ActionDot } from '../action-dot.js';
import { api, errorText } from '../api.js';

export function compactTokens(n) {
  if (!Number.isFinite(n) || n <= 0) return 'Tokens';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k`;
  return String(n);
}

function TokenGaugeIcon() {
  return html`<svg
    width="15"
    height="15"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M12 2v4" />
    <path d="M4.93 4.93l2.83 2.83" />
    <path d="M2 12h4" />
    <path d="M19.07 4.93l-2.83 2.83" />
    <path d="M22 12h-4" />
    <path d="M12 12l3.5-3.5" />
    <circle cx="12" cy="12" r="2" />
    <path d="M5 19a9 9 0 0 1 14 0" />
  </svg>`;
}

function TokenBudgetModal({ usage, canEdit, draft, setDraft, saving, error, onSave, onClear, onClose }) {
  const ref = useRef(null);
  useEffect(() => {
    ref.current?.showModal?.();
  }, []);
  const pct = usage?.limit ? Math.min(100, Math.round((usage.tokens / usage.limit) * 100)) : 0;
  return html`<dialog
    class="modal-sheet"
    ref=${ref}
    aria-labelledby="token-modal-title"
    onClose=${onClose}
    onCancel=${onClose}
    onClick=${(e) => {
      if (e.target === ref.current) onClose();
    }}
  >
    <header class="modal-sheet-head">
      <h2 id="token-modal-title">Thread token budget</h2>
      <button type="button" class="icon-btn" onClick=${onClose} aria-label="Close token budget dialog" title="Close">
        ×
      </button>
    </header>
    <div class="modal-sheet-body">
      ${!usage
        ? html`<p class="meta">Loading token usage…</p>`
        : html`<div class="panel stack">
              <div class="pg-row-between">
                <strong>${usage.tokens.toLocaleString()} tokens used</strong>
                <span class=${'badge' + (usage.reached ? ' warn' : '')}>
                  ${usage.limit === null
                    ? 'Unlimited'
                    : usage.reached
                      ? `Limit reached (${usage.limit.toLocaleString()})`
                      : `Limit ${usage.limit.toLocaleString()} (${pct}%)`}
                </span>
              </div>
              ${usage.limit !== null &&
              html`<div
                class="token-meter"
                role="progressbar"
                aria-valuenow=${pct}
                aria-valuemin="0"
                aria-valuemax="100"
              >
                <div class=${'token-meter-fill' + (usage.reached ? ' is-warn' : '')} style=${`width:${pct}%`}></div>
              </div>`}
            </div>
            ${canEdit &&
            html`<form class="thread-token-form" onSubmit=${onSave}>
              <label for="thread-token-limit">Token limit</label>
              <div class="field">
                <input
                  id="thread-token-limit"
                  type="number"
                  min="1"
                  max=${Number.MAX_SAFE_INTEGER}
                  step="1"
                  placeholder="Unlimited"
                  value=${draft ?? usage.limit ?? ''}
                  onInput=${(event) => setDraft(event.currentTarget.value)}
                />
              </div>
              <button class="btn small primary" disabled=${saving || draft === null}>Save</button>
              ${usage.limit !== null &&
              html`<button type="button" class="btn small" disabled=${saving} onClick=${onClear}>Unlimited</button>`}
            </form>`}
            <p class="meta">Usage follows engine reports. Work can exceed the limit before the next report.</p>
            ${error && html`<p class="live-error" role="alert">${error}</p>`}`}
    </div>
  </dialog>`;
}

export function ThreadTokenBudget({ workspace, channel, thread, canEdit, mode = 'inline' }) {
  const path = `api/workspaces/${encodeURIComponent(workspace)}/channels/${encodeURIComponent(channel)}/threads/${encodeURIComponent(thread)}/token-budget`;
  const [usage, setUsage] = useState(null);
  const [draft, setDraft] = useState(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [open, setOpen] = useState(false);
  const revision = useRef(0);
  useEffect(() => {
    let closed = false;
    const read = async () => {
      const started = revision.current;
      const result = await api(path);
      if (!closed && result.ok && started === revision.current) setUsage(result.json.data);
    };
    read();
    const timer = setInterval(read, 8000);
    return () => {
      closed = true;
      clearInterval(timer);
    };
  }, [path]);
  const saveLimit = async (nextLimit) => {
    if (saving) return;
    ++revision.current;
    setSaving(true);
    setError('');
    const result = await api(path, { method: 'PUT', body: { limit: nextLimit } });
    ++revision.current;
    setSaving(false);
    if (!result.ok) return setError(errorText(result, 'Could not save the token limit.'));
    setUsage(result.json.data);
    setDraft(null);
  };
  const save = async (event) => {
    event.preventDefault();
    if (draft === null) return;
    await saveLimit(draft === '' ? null : Number(draft));
  };
  if (mode === 'corner') {
    const usedText = usage ? compactTokens(usage.tokens) : '0';
    const limitText = usage ? (usage.limit === null ? '∞' : compactTokens(usage.limit)) : '∞';
    const title = usage
      ? `Thread tokens: ${usage.tokens.toLocaleString()} / ${usage.limit === null ? 'Unlimited' : usage.limit.toLocaleString()} (click to manage budget)`
      : 'Thread token budget';
    return html`<button
        type="button"
        class=${'head-tool-btn' + (usage?.reached ? ' is-warn' : '')}
        aria-haspopup="dialog"
        aria-expanded=${open}
        aria-label=${title}
        title=${title}
        onClick=${() => setOpen(true)}
      >
        <span class="head-tool-icon" aria-hidden="true"><${TokenGaugeIcon} /></span>
        <span class="head-tool-label"
          >${usedText === 'Tokens' ? '0' : usedText} / ${limitText === 'Tokens' ? '∞' : limitText}</span
        >
        ${usage?.reached && html`<span class="head-tool-dot" aria-hidden="true"></span>`}
      </button>
      ${open &&
      html`<${TokenBudgetModal}
        usage=${usage}
        canEdit=${canEdit}
        draft=${draft}
        setDraft=${setDraft}
        saving=${saving}
        error=${error}
        onSave=${save}
        onClear=${() => saveLimit(null)}
        onClose=${() => setOpen(false)}
      />`}`;
  }
  if (mode === 'header') {
    const label = usage && usage.tokens > 0 ? compactTokens(usage.tokens) : 'Tokens';
    const title = usage
      ? `Tokens: ${usage.tokens.toLocaleString()} / ${usage.limit === null ? 'Unlimited' : usage.limit.toLocaleString()}`
      : 'Thread token budget';
    return html`<button
        type="button"
        class=${'head-tool-btn' + (usage?.reached ? ' is-warn' : open ? ' is-active' : '')}
        aria-haspopup="dialog"
        aria-expanded=${open}
        title=${title}
        onClick=${() => setOpen(true)}
      >
        <span class="head-tool-icon"><${TokenGaugeIcon} /></span>
        <span class="head-tool-label">${label}</span>
        ${usage?.reached && html`<span class="head-tool-dot" aria-hidden="true"></span>`}
      </button>
      ${open &&
      html`<${TokenBudgetModal}
        usage=${usage}
        canEdit=${canEdit}
        draft=${draft}
        setDraft=${setDraft}
        saving=${saving}
        error=${error}
        onSave=${save}
        onClear=${() => saveLimit(null)}
        onClose=${() => setOpen(false)}
      />`}`;
  }
  if (!usage) return null;
  return html`<details class="thread-token-budget">
    <summary>
      Tokens · ${usage.tokens.toLocaleString()} / ${usage.limit === null ? 'Unlimited' : usage.limit.toLocaleString()}
      ${usage.reached && html`<strong> · Limit reached ${canEdit && html`<${ActionDot} />`}</strong>`}
    </summary>
    ${canEdit &&
    html`<form class="thread-token-form" onSubmit=${save}>
      <label for="thread-token-limit">Token limit</label>
      <div class="field">
        <input
          id="thread-token-limit"
          type="number"
          min="1"
          max=${Number.MAX_SAFE_INTEGER}
          step="1"
          placeholder="Unlimited"
          value=${draft ?? usage.limit ?? ''}
          onInput=${(event) => setDraft(event.currentTarget.value)}
        />
      </div>
      <button class="btn small" disabled=${saving || draft === null}>Save</button>
    </form>`}
    <p class="meta">Usage follows engine reports. Work can exceed the limit before the next report.</p>
    ${error && html`<p class="live-error" role="alert">${error}</p>`}
  </details>`;
}
