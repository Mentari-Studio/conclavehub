/**
 * @fileoverview What an agent remembers, as a list and as a graph.
 */
import { html, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { uiConfirm } from '../modal.js';
import { ActionStatus, LoadStatus, actionRequest, usePageAction } from '../page-controls.js';
import { Pager, SettingList, SettingRow, SettingSection, Sheet } from '../settings-ui.js';
import { ago, enc, useApi } from './shared.js';

const MEMORIES_SHOWN = 8;

export function AgentMemory({ a }) {
  const [v, reload] = useApi(`api/agents/${enc(a.id)}/memory?target=memory`, [a.id]);
  const [page, setPage] = useState(0);
  const [edit, setEdit] = useState(null); // { was, text }: `was` is the saved text, '' for a new one
  const action = usePageAction();
  if (!v || v.error) return html`<${LoadStatus} value=${v} />`;
  const change = (body, done) =>
    action.run('Saving…', async () => {
      await actionRequest(
        `api/agents/${enc(a.id)}/memory`,
        { method: 'POST', body: { target: 'memory', ...body } },
        'Check the memory and try again.'
      );
      await reload();
      setEdit(null);
      return done;
    });
  const remove = async (e) => {
    if (await uiConfirm('Forget this? It cannot be undone.'))
      void change({ op: 'remove', match: e.text }, 'Forgotten.');
  };
  const open = (was) => {
    action.clear();
    setEdit({ was, text: was });
  };
  const origin = (p) => {
    if (!p) return null;
    if (typeof p === 'string') return p;
    const at = p.time ?? p.at;
    return [p.writer === 'human' ? 'Added by you' : 'Learned while working', at && ago(at)].filter(Boolean).join(' · ');
  };
  const pages = Math.ceil(v.entries.length / MEMORIES_SHOWN);
  const at = Math.min(page, Math.max(0, pages - 1));
  const full = Math.min(100, Math.round((v.used / v.cap) * 100));
  return html`<${SettingSection}
      title=${`What ${a.name} remembers`}
      text="Facts it keeps between chats. It adds them while it works; you can too."
      action=${html`<button type="button" class="btn small primary" onClick=${() => open('')}>Add</button>`}
    >
      <div class="st-fill" title=${`${v.used} of ${v.cap} characters`}>
        <span class="pg-meter wide" aria-hidden="true"><span style=${{ width: full + '%' }}></span></span>
        <span class="meta">${full}% full</span>
      </div>
      ${!edit && html`<${ActionStatus} action=${action} />`}
      ${v.entries.length
        ? html`<${SettingList}>
            ${v.entries.slice(at * MEMORIES_SHOWN, (at + 1) * MEMORIES_SHOWN).map(
              (e) =>
                html`<li key=${e.text} class="st-row">
                  <div class="st-text">
                    <p class="st-fact">${e.text}</p>
                    <p class="meta">${origin(e.provenance)}</p>
                  </div>
                  <div class="st-control">
                    <button type="button" class="btn small" disabled=${!!action.busy} onClick=${() => open(e.text)}>
                      Edit
                    </button>
                    <button type="button" class="btn small" disabled=${!!action.busy} onClick=${() => remove(e)}>
                      Forget
                    </button>
                  </div>
                </li>`
            )}
          <//>`
        : html`<p class="pg-none">Nothing yet. ${a.name} fills this in while it works.</p>`}
      <${Pager} page=${at} pages=${pages} onPage=${setPage} />
    <//>
    <${MemoryGraph} a=${a} />
    ${edit &&
    html`<${Sheet} title=${edit.was ? 'Edit memory' : 'Add a memory'} onClose=${() => setEdit(null)}>
      <form
        class="stack"
        onSubmit=${(e) => {
          e.preventDefault();
          const text = edit.text.trim();
          void change(edit.was ? { op: 'replace', match: edit.was, text } : { op: 'add', text }, 'Saved.');
        }}
      >
        <div class="field">
          <label for="ag-mem">One fact</label>
          <textarea
            id="ag-mem"
            rows="4"
            placeholder="For example: we deploy on Fridays only."
            value=${edit.text}
            onInput=${(e) => setEdit({ ...edit, text: e.currentTarget.value })}
          ></textarea>
          <p class="hint">No passwords or keys.</p>
        </div>
        <${ActionStatus} action=${action} />
        <div class="pg-actions">
          <button class="btn primary" disabled=${!!action.busy || !edit.text.trim() || edit.text === edit.was}>
            ${action.busy || 'Save'}
          </button>
        </div>
      </form>
    <//>`}`;
}

/** Names and links the memory tidy-up found. For the curious, so it stays closed and loads only when opened. */
function MemoryGraph({ a }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [graph] = useApi(open ? `api/agents/${enc(a.id)}/memory-graph?q=${enc(q)}&limit=25` : null, [a.id, q, open]);
  const entities = Array.isArray(graph?.entities) ? graph.entities.slice(0, 18) : [];
  const relations = Array.isArray(graph?.relations) ? graph.relations.slice(0, 12) : [];
  return html`<details class="st-more" onToggle=${(e) => setOpen(e.currentTarget.open)}>
    <summary>Advanced: names and links it noticed</summary>
    <div class="stack">
      <div class="st-add">
        <input
          type="search"
          aria-label="Find a name or fact"
          placeholder="Find a name or fact"
          value=${q}
          onInput=${(e) => setQ(e.currentTarget.value)}
        />
      </div>
      <${LoadStatus} value=${graph} />
      ${graph &&
      !graph.error &&
      !entities.length &&
      !relations.length &&
      html`<p class="pg-none">Nothing here yet. It fills up when memory is tidied.</p>`}
      ${entities.length > 0 &&
      html`<ul class="chips">
        ${entities.map(
          (x) => html`<li key=${x.id} title=${x.summary || x.kind}>${x.name} <span class="meta">${x.kind}</span></li>`
        )}
      </ul>`}
      ${relations.length > 0 &&
      html`<${SettingList}>
        ${relations.map(
          (r) =>
            html`<${SettingRow}
              key=${r.id}
              title=${`${r.subject} ${r.predicate} ${r.object}`}
              text=${`${Math.round((r.confidence ?? 0.7) * 100)}% sure · ${r.source}`}
            />`
        )}
      <//>`}
    </div>
  </details>`;
}
