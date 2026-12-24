/**
 * @fileoverview New workspace: name, folder and team.
 */
import { html, useEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api, errorText } from '../api.js';
import { navigate } from '../router.js';
import { isFreeTierAgent } from '../wizard/team-options.js';
import { LogoPicker } from './workspace-logo.js';
import { AgentPicker, suggestLead } from './agents.js';
import { caseSlug } from './shared.js';

/** Folders only, one level at a time, through the server's path picker (its roots and blocked trees). */
export function FolderPicker({ start, onPick, onClose }) {
  const [at, setAt] = useState(null);
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(false);
  const open = async (path) => {
    setLoading(true);
    const r = await api('api/filesystem/browse' + (path ? '?path=' + encodeURIComponent(path) : ''));
    setLoading(false);
    if (!r.ok) return setErr(errorText(r, 'Could not open that folder.'));
    setErr('');
    setAt(r.json.data);
  };
  useEffect(() => {
    void open(start);
    const onKey = (e) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const dirs = at ? at.entries.filter((e) => e.type === 'directory') : [];
  return html`<div class="picker" role="group" aria-label="Choose a folder">
    <div class="picker-head">
      <button
        type="button"
        class="icon-btn"
        disabled=${loading || !at?.parent}
        onClick=${() => open(at.parent)}
        aria-label="Up one folder"
        title="Up"
      >
        ↑
      </button>
      <code class="picker-path">${loading && !at ? 'Loading…' : at ? at.path : 'Loading…'}</code>
    </div>
    ${err && html`<p class="error" role="alert">${err}</p>`}
    <ul class="picker-list">
      ${dirs.map(
        (d) =>
          html`<li key=${d.path}>
            <button type="button" disabled=${loading} onClick=${() => open(d.path)}>
              <span aria-hidden="true">📁</span> ${d.name}
            </button>
          </li>`
      )}
      ${at && dirs.length === 0 && html`<li class="hint">No folders inside.</li>`}
    </ul>
    <div class="picker-foot">
      <button type="button" class="btn" onClick=${onClose}>Cancel</button>
      <span class="spacer"></span>
      <button type="button" class="btn primary" disabled=${loading || !at} onClick=${() => onPick(at.path)}>
        Use this folder
      </button>
    </div>
  </div>`;
}

export function NewWorkspace({ agents, cases, org, endpoints, onCancel }) {
  const lead0 = suggestLead(agents, org, endpoints);
  const [f, setF] = useState({
    name: '',
    folder: 'new',
    path: '',
    lead: lead0,
    picked: agents.map((a) => a.id),
  });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [logo, setLogo] = useState();
  const [readingLogo, setReadingLogo] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const set = (k) => (e) => setF({ ...f, [k]: e.currentTarget.value });
  const path = f.path.trim().replace(/\/+$/, '');
  const known = cases.find((c) => c.path === path);

  // A ref, not only state: two clicks in one frame both see the old `busy` and post twice.
  const sending = useRef(false);
  async function submit(e) {
    e.preventDefault();
    if (sending.current || busy || readingLogo) return;
    const name = f.name.trim();
    if (!name) return setErr('Workspace name is required.');
    sending.current = true;
    try {
      await create(name);
    } finally {
      sending.current = false;
    }
  }

  async function create(name) {
    setBusy(true);
    setErr('');
    let caseName = known?.name;
    if (f.folder === 'existing' && !known) {
      if (!path) {
        setBusy(false);
        return setErr('Choose a folder, or pick "A new folder".');
      }
      // A folder outside the cases folder becomes a linked case named after the workspace.
      caseName = caseSlug(name || path.split('/').pop());
      const c = await api('api/cases/link', { method: 'POST', body: { name: caseName, path } });
      if (!c.ok && c.status !== 409) {
        setBusy(false);
        return setErr(errorText(c, 'Could not use that folder.'));
      }
    }
    if (f.folder === 'new') {
      caseName = caseSlug(name);
      if (!cases.some((x) => x.name === caseName)) {
        const c = await api('api/cases', { method: 'POST', body: { name: caseName } });
        if (!c.ok && c.status !== 409) {
          setBusy(false);
          return setErr(errorText(c, 'Could not create the folder.'));
        }
      }
    }
    const team = f.lead ? [...new Set([f.lead, ...f.picked])] : f.picked;
    const r = await api('api/workspaces', {
      method: 'POST',
      body: { name, caseName, ...(f.lead ? { lead: f.lead } : {}), agents: team, logo },
    });
    setBusy(false);
    if (!r.ok) return setErr(errorText(r, 'Could not create the workspace.'));
    navigate('/w/' + encodeURIComponent(r.json.data.id));
  }

  return html`<form class="panel stack" onSubmit=${submit} aria-labelledby="nw-h">
    <h2 id="nw-h">New workspace</h2>
    <div class="pg-form-grid">
      <div class="field">
        <label for="nw-name">Name</label>
        <input
          id="nw-name"
          value=${f.name}
          onInput=${set('name')}
          maxlength="60"
          required
          placeholder="e.g. Shop app"
        />
      </div>
      <div class="field">
        <label for="nw-lead">Workspace lead</label>
        <select
          id="nw-lead"
          value=${f.lead}
          onChange=${(e) => {
            const lead = e.currentTarget.value;
            setF({ ...f, lead, picked: lead ? [...new Set([lead, ...f.picked])] : f.picked });
          }}
          aria-describedby="nw-lead-hint"
        >
          <option value="">No lead yet</option>
          ${agents.map((a) => {
            const free = isFreeTierAgent(a, endpoints);
            return html`<option value=${a.id} disabled=${free}>
              ${a.name}${free ? ' (free tier — worker only)' : ''}
            </option>`;
          })}
        </select>
        <span id="nw-lead-hint" class="hint"
          >The lead reports to you, leads discussions and hands work to the others.</span
        >
      </div>
    </div>
    <${LogoPicker}
      ws=${{ name: f.name, logo }}
      onChange=${setLogo}
      busy=${busy || readingLogo}
      onBusy=${setReadingLogo}
    />
    <fieldset class="bare">
      <legend>Main folder</legend>
      <label class="check"
        ><input type="radio" name="nw-folder" value="new" checked=${f.folder === 'new'} onChange=${set('folder')} /> A
        new folder</label
      >
      ${f.folder === 'new' &&
      html`<span class="hint"
        >Created as <code>${caseSlug(f.name.trim() || 'workspace')}</code> in your cases folder.</span
      >`}
      <label class="check"
        ><input
          type="radio"
          name="nw-folder"
          value="existing"
          checked=${f.folder === 'existing'}
          onChange=${set('folder')}
        />
        A folder you already have</label
      >
      ${f.folder === 'existing' &&
      html`<div class="field">
          <label for="nw-path">Folder</label>
          <div class="name-row">
            <input
              id="nw-path"
              value=${f.path}
              onInput=${set('path')}
              placeholder="/home/you/projects/shop-app"
              autocomplete="off"
              spellcheck="false"
            />
            <button type="button" class="btn" onClick=${() => setBrowsing(true)}>Browse…</button>
          </div>
          ${known && html`<span class="hint">Already a case: <code>${known.name}</code>.</span>`}
        </div>
        ${browsing &&
        html`<${FolderPicker}
          start=${path || undefined}
          onPick=${(p) => (setF({ ...f, path: p }), setBrowsing(false))}
          onClose=${() => setBrowsing(false)}
        />`}
        ${cases.length > 0 &&
        html`<div class="chips" aria-label="Your cases">
          ${cases.map(
            (c) =>
              html`<button
                type="button"
                class=${'chip' + (known?.name === c.name ? ' on' : '')}
                onClick=${() => setF({ ...f, path: c.path })}
                title=${c.path}
              >
                ${c.name}
              </button>`
          )}
        </div>`}`}
    </fieldset>
    <${AgentPicker}
      agents=${agents}
      picked=${f.picked}
      lead=${f.lead}
      idPrefix="nw-a-"
      onChange=${(picked) => setF({ ...f, picked })}
    />
    ${err && html`<p class="error" role="alert">${err}</p>`}
    <div class="wz-foot">
      ${onCancel && html`<button type="button" class="btn" onClick=${onCancel}>Cancel</button>`}
      <span class="spacer"></span>
      <button class="btn primary" disabled=${busy || readingLogo}>${busy ? 'Creating…' : 'Create workspace'}</button>
    </div>
  </form>`;
}
