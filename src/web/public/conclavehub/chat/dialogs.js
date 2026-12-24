/**
 * @fileoverview Small dialogs of the chat: forward a message, ask for a text.
 */
import { html, useEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api, errorText } from '../api.js';
import { enc } from './shared.js';

/** Forward a message to another channel or DM, with an optional note; its files go along. */
export function ForwardDialog({ m, lists, wsId, from, onClose, onDone }) {
  const targets = [
    ...lists.channels.map((x) => ({ id: x.id, label: '#' + x.id })),
    ...lists.dms.filter((d) => d.canPost !== false).map((d) => ({ id: d.id, label: d.name })),
  ];
  const [to, setTo] = useState(targets.find((t) => t.id !== m.channel)?.id ?? '');
  const [note, setNote] = useState('');
  const [err, setErr] = useState('');
  const box = useRef(null);
  useEffect(() => box.current?.showModal?.(), []);
  async function send(e) {
    e.preventDefault();
    const quoted = (m.text || '')
      .split('\n')
      .map((l) => '> ' + l)
      .join('\n');
    const text = `${note.trim() ? note.trim() + '\n\n' : ''}> **${m.author.name}** in ${from}:\n${quoted}`.slice(
      0,
      8000
    );
    const files = (m.files ?? []).map((f) => f.path.split('/').pop());
    const r = await api(`api/workspaces/${enc(wsId)}/channels/${enc(to)}/messages`, {
      method: 'POST',
      body: { text, ...(files.length && { files }) },
    });
    if (r.ok) onDone(targets.find((t) => t.id === to)?.label ?? to);
    else setErr(errorText(r, 'Could not forward it.'));
  }
  return html`<dialog class="forward" ref=${box} onClose=${onClose} onCancel=${onClose} aria-labelledby="fw-title">
    <form onSubmit=${send}>
      <h2 id="fw-title">Forward message</h2>
      <label for="fw-to">To</label>
      <select id="fw-to" value=${to} onChange=${(e) => setTo(e.currentTarget.value)}>
        ${targets.map((t) => html`<option key=${t.id} value=${t.id}>${t.label}</option>`)}
      </select>
      <label for="fw-note">Add a note (optional)</label>
      <textarea
        id="fw-note"
        rows="2"
        maxlength="2000"
        value=${note}
        onInput=${(e) => setNote(e.currentTarget.value)}
      ></textarea>
      <blockquote class="fw-preview"><strong>${m.author.name}</strong> · ${(m.text || '').slice(0, 300)}</blockquote>
      ${err && html`<p class="error" role="alert">${err}</p>`}
      <div class="row-btns">
        <button type="button" class="btn" onClick=${onClose}>Cancel</button>
        <button class="btn primary" disabled=${!to}>Forward</button>
      </div>
    </form>
  </dialog>`;
}

/** A small dialog that asks for one line of text (rename, topic, category name). */
export function AskText({ title, label, value = '', max = 60, hint, onSave, onClose }) {
  const [v, setV] = useState(value);
  const [err, setErr] = useState('');
  const box = useRef(null);
  useEffect(() => box.current?.showModal?.(), []);
  return html`<dialog class="forward ask" ref=${box} onClose=${onClose} onCancel=${onClose} aria-labelledby="ask-title">
    <form
      onSubmit=${async (e) => {
        e.preventDefault();
        const r = await onSave(v.trim());
        if (r === true || r === undefined) onClose();
        else setErr(r);
      }}
    >
      <h2 id="ask-title">${title}</h2>
      <label for="ask-v">${label}</label>
      <input id="ask-v" value=${v} maxlength=${max} autofocus onInput=${(e) => setV(e.currentTarget.value)} />
      ${hint && html`<p class="meta">${hint}</p>`} ${err && html`<p class="error" role="alert">${err}</p>`}
      <div class="row-btns">
        <button type="button" class="btn" onClick=${onClose}>Cancel</button>
        <button class="btn primary">Save</button>
      </div>
    </form>
  </dialog>`;
}
