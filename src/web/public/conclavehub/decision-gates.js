/**
 * @fileoverview Decisions agents wait for: the banner and the dialog to answer them.
 */
import { html, useEffect, useRef, useState } from './vendor/htm-preact-standalone-3.1.1.js';
import { ActionStatus, actionRequest, usePageAction } from './page-controls.js';
import { subscribe } from './events.js';
import { BASE, link } from './router.js';
import { enc, useFetch } from './settings/shared.js';

function DecisionGatesModal({
  items,
  drafts,
  setDrafts,
  action,
  respond,
  dismiss,
  onClose,
  wsNameById,
  showWorkspace,
}) {
  const ref = useRef(null);
  useEffect(() => {
    ref.current?.showModal?.();
  }, []);
  return html`<dialog
    class="modal-sheet"
    ref=${ref}
    aria-labelledby="decision-modal-title"
    onClose=${onClose}
    onCancel=${onClose}
    onClick=${(e) => {
      if (e.target === ref.current) onClose();
    }}
  >
    <header class="modal-sheet-head">
      <h2 id="decision-modal-title">Waiting for your decision (${items.length})</h2>
      <button type="button" class="icon-btn" onClick=${onClose} aria-label="Close decisions dialog" title="Close">
        ×
      </button>
    </header>
    <div class="modal-sheet-body">
      <${ActionStatus} action=${action} />
      <ul class="list">
        ${items.map((d) => {
          const draft = drafts[d.id] ?? '';
          return html`<li key=${d.id} class="panel stack">
            <div class="pg-row-between">
              <div class="pg-actions">
                <strong>${d.agentName}</strong>
                ${showWorkspace &&
                d.workspaceId &&
                html`<a
                  class="badge"
                  href=${BASE + 'w/' + enc(d.workspaceId)}
                  onClick=${link('/w/' + enc(d.workspaceId))}
                >
                  ${wsNameById.get(d.workspaceId) || d.workspaceId}
                </a>`}
                ${d.approver === 'lead'
                  ? html`<span class="badge">Routed to Lead${d.leadAgentId ? ` (${d.leadAgentId})` : ''}</span>`
                  : html`<span class="badge">Needs you</span>`}
              </div>
              <span class="meta">${new Date(d.createdAt).toLocaleTimeString()}</span>
            </div>
            <p>${d.question}</p>
            ${Array.isArray(d.options) &&
            d.options.length > 0 &&
            html`<div class="pg-actions">
              ${d.options.map(
                (opt) =>
                  html`<button
                    key=${opt}
                    type="button"
                    class="btn small primary"
                    disabled=${!!action.busy}
                    onClick=${() => respond(d.id, opt)}
                  >
                    ${opt}
                  </button>`
              )}
            </div>`}
            <form
              class="pg-actions"
              onSubmit=${(e) => {
                e.preventDefault();
                if (draft.trim()) void respond(d.id, draft.trim());
              }}
            >
              <input
                class="grow"
                aria-label="Custom decision answer"
                placeholder="Or type a custom answer…"
                value=${draft}
                onInput=${(e) => setDrafts((p) => ({ ...p, [d.id]: e.currentTarget.value }))}
              />
              <button class="btn small primary" disabled=${!!action.busy || !draft.trim()}>Answer</button>
              <button type="button" class="btn small" disabled=${!!action.busy} onClick=${() => dismiss(d.id)}>
                Dismiss
              </button>
            </form>
          </li>`;
        })}
      </ul>
    </div>
  </dialog>`;
}

export function DecisionGatesBanner({ workspaceId = '', compact = false }) {
  const path = workspaceId
    ? `api/decisions?status=pending&workspaceId=${enc(workspaceId)}`
    : 'api/decisions?status=pending';
  const [data, reload] = useFetch(path, [workspaceId]);
  const [wss] = useFetch(workspaceId ? null : 'api/workspaces');
  const wsNameById = new Map((Array.isArray(wss) ? wss : []).map((w) => [w.id, w.name]));
  const [drafts, setDrafts] = useState({});
  const [modalOpen, setModalOpen] = useState(false);
  const action = usePageAction();

  useEffect(() => {
    const off1 = subscribe('approval:pending', reload);
    const off2 = subscribe('approval:resolved', reload);
    const off3 = subscribe('decision:pending', reload);
    const off4 = subscribe('decision:answered', reload);
    const t = setInterval(reload, 8000);
    return () => {
      off1();
      off2();
      off3();
      off4();
      clearInterval(t);
    };
  }, [path]);

  const items = Array.isArray(data) ? data : Array.isArray(data?.decisions) ? data.decisions : [];
  if (!items.length) return null;

  const respond = (id, answer) =>
    action.run('Sending decision…', async () => {
      await actionRequest(
        `api/decisions/${enc(id)}/answer`,
        { method: 'POST', body: { answer } },
        'Could not send decision.'
      );
      await reload();
      return 'Decision sent to waiting agent.';
    });

  const dismiss = (id) =>
    action.run('Dismissing…', async () => {
      await actionRequest(`api/decisions/${enc(id)}/dismiss`, { method: 'POST' }, 'Could not dismiss decision.');
      await reload();
      return 'Decision dismissed.';
    });

  if (compact) {
    const first = items[0];
    return html`<div class="decision-strip" role="status" aria-label="Pending agent decisions">
        <strong>Decision needed (${items.length})</strong>
        <span class="grow">${first.agentName}: ${first.question}</span>
        <button type="button" class="btn small primary" onClick=${() => setModalOpen(true)}>Review</button>
      </div>
      ${modalOpen &&
      html`<${DecisionGatesModal}
        items=${items}
        drafts=${drafts}
        setDrafts=${setDrafts}
        action=${action}
        respond=${respond}
        dismiss=${dismiss}
        wsNameById=${wsNameById}
        showWorkspace=${!workspaceId}
        onClose=${() => setModalOpen(false)}
      />`}`;
  }

  return html`<section class="pg-box stack" aria-label="Pending agent decisions">
    <div class="pg-row-between">
      <h2>Waiting for your decision (${items.length})</h2>
      <span class="badge warn">Waiting on you</span>
    </div>
    <${ActionStatus} action=${action} />
    <ul class="pg-grid-2 fill-last plain">
      ${items.map((d) => {
        const draft = drafts[d.id] ?? '';
        return html`<li key=${d.id} class="panel stack">
          <div class="pg-row-between">
            <div class="pg-actions">
              <strong>${d.agentName}</strong>
              ${!workspaceId &&
              d.workspaceId &&
              html`<a
                class="badge"
                href=${BASE + 'w/' + enc(d.workspaceId)}
                onClick=${link('/w/' + enc(d.workspaceId))}
              >
                ${wsNameById.get(d.workspaceId) || d.workspaceId}
              </a>`}
            </div>
            <span class="meta">${new Date(d.createdAt).toLocaleTimeString()}</span>
          </div>
          <p>${d.question}</p>
          ${Array.isArray(d.options) &&
          d.options.length > 0 &&
          html`<div class="pg-actions">
            ${d.options.map(
              (opt) =>
                html`<button
                  key=${opt}
                  type="button"
                  class="btn small primary"
                  disabled=${!!action.busy}
                  onClick=${() => respond(d.id, opt)}
                >
                  ${opt}
                </button>`
            )}
          </div>`}
          <form
            class="pg-actions"
            onSubmit=${(e) => {
              e.preventDefault();
              if (draft.trim()) void respond(d.id, draft.trim());
            }}
          >
            <input
              class="grow"
              aria-label="Custom decision answer"
              placeholder="Or type a custom answer…"
              value=${draft}
              onInput=${(e) => setDrafts((p) => ({ ...p, [d.id]: e.currentTarget.value }))}
            />
            <button class="btn small primary" disabled=${!!action.busy || !draft.trim()}>Answer</button>
            <button type="button" class="btn small" disabled=${!!action.busy} onClick=${() => dismiss(d.id)}>
              Dismiss
            </button>
          </form>
        </li>`;
      })}
    </ul>
  </section>`;
}
