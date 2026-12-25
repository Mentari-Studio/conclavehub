/**
 * @fileoverview Skills page: the skills agents have, import, teach, approve and edit.
 */
import { reloadOn } from '../events.js';
import { html, useEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { ActionDot } from '../action-dot.js';
import { api } from '../api.js';
import { uiConfirm } from '../modal.js';
import {
  ActionStatus,
  Empty,
  ListSearch,
  LoadStatus,
  PageHead,
  RowMenu,
  actionRequest,
  usePageAction,
} from '../page-controls.js';
import { PickButton, agentItems } from '../pick.js';
import { BASE, link } from '../router.js';
import { Pager, SettingList, SettingRow, SettingSection, State, Toggle } from '../settings-ui.js';
import { SkillWorkshopPanel } from './skill-workshop.js';
import { Tabs, data, enc, useAgents, useApi } from './shared.js';

/** Every skill of every agent (own + shared, shared ones once), with the agent it belongs to. */
export function useAllSkills(agents, directory, waitingCount) {
  const [all, setAll] = useState(null);
  const [error, setError] = useState('');
  const load = async () => {
    try {
      const lists = await Promise.all(
        agents.map(async (a) => {
          const r = await actionRequest(`api/agents/${enc(a.id)}/skills`, undefined, 'Reload the page to try again.');
          return r.json.data.map((s) => ({ ...s, agent: a }));
        })
      );
      const seen = new Set();
      setAll(lists.flat().filter((s) => (s.shared ? !seen.has(s.name) && seen.add(s.name) : true)));
      setError('');
    } catch (err) {
      setError(err.message);
    }
  };
  useEffect(() => {
    if (Array.isArray(directory)) void load();
  }, [directory, waitingCount]);
  const latest = useRef(load);
  latest.current = load;
  useEffect(() => reloadOn(['agent:skillLearned'], () => latest.current()), []);
  return [all, load, error];
}

function skillActions(s, reload, action) {
  const path = `api/agents/${enc(s.agent.id)}/skills/${enc(s.name)}`;
  const state = (body) =>
    action.run('Updating skill…', async () => {
      await actionRequest(`${path}/state`, { method: 'POST', body }, 'Review the skill and try again.');
      window.dispatchEvent(new Event('conclavehub:skills-changed'));
      await reload();
      if (body.status === 'active') return `${s.name} is active. Agents can use it now.`;
      if (body.status === 'archived') return `${s.name} was archived. Find it under Archived.`;
      return body.pinned ? `${s.name} was pinned.` : `${s.name} was unpinned.`;
    });
  const revert = () =>
    action.run('Checking versions…', async () => {
      const r = await actionRequest(`${path}/history`, undefined, 'Select Revert to try again.');
      const prev = r.json.data.find((x) => x.version < s.version);
      if (!prev) return 'There is no earlier version.';
      if (!(await uiConfirm(`Go back to version ${prev.version}?`))) return;
      await actionRequest(
        `${path}/revert`,
        { method: 'POST', body: { version: prev.version } },
        'Check the version and try again.'
      );
      await reload();
      return `${s.name} was reverted to version ${prev.version}.`;
    });
  return { state, revert };
}

export function SkillModal({ s, onClose, reload, action }) {
  const ref = useRef(null);
  const [v] = useApi(`api/agents/${enc(s.agent.id)}/skills/${enc(s.name)}`, [s.agent.id, s.name]);
  useEffect(() => {
    ref.current?.showModal?.();
  }, []);
  const { state, revert } = reload && action ? skillActions(s, reload, action) : {};
  return html`<dialog
    class="modal-sheet"
    ref=${ref}
    aria-labelledby="skill-modal-title"
    onClose=${onClose}
    onCancel=${onClose}
    onClick=${(e) => {
      if (e.target === ref.current) onClose();
    }}
  >
    <header class="modal-sheet-head">
      <div>
        <h2 id="skill-modal-title">${s.name}</h2>
        <p class="meta block flush-below">
          ${s.shared ? 'Shared skill' : s.agent?.name || s.agent?.id}${s.version ? ` · v${s.version}` : ''}
          ${s.status ? ` · ${s.status}` : ''}
        </p>
      </div>
      <button type="button" class="icon-btn" onClick=${onClose} aria-label="Close skill details" title="Close">
        ×
      </button>
    </header>
    <div class="modal-sheet-body">
      <${LoadStatus} value=${v} />
      ${v &&
      !v.error &&
      html`${v.description && html`<p class="meta">${v.description}</p>`}
        ${v.sourceUrl &&
        html`<p class="meta">
          <a href=${v.sourceUrl} target="_blank" rel="noopener noreferrer">Source version on GitHub ↗</a>
        </p>`}
        <pre class="pg-pre">${v.body}</pre>
        ${(v.files ?? []).map((f) => html`<${SkillFile} key=${f} s=${s} file=${f} />`)}
        ${state &&
        html`<div class="pg-actions">
          ${s.status === 'draft' &&
          html`<button
              type="button"
              class="btn small primary"
              disabled=${!!action.busy}
              onClick=${async () => {
                await state({ status: 'active' });
                onClose();
              }}
            >
              Approve
            </button>
            <button
              type="button"
              class="btn small"
              disabled=${!!action.busy}
              onClick=${async () => {
                await state({ status: 'archived' });
                onClose();
              }}
            >
              Reject
            </button>`}
          ${s.status === 'active' &&
          html`<button
              type="button"
              class="btn small"
              disabled=${!!action.busy}
              onClick=${() => state({ pinned: !s.pinned })}
            >
              ${s.pinned ? 'Unpin' : 'Pin'}
            </button>
            <button
              type="button"
              class="btn small"
              disabled=${!!action.busy}
              onClick=${async () => {
                await state({ status: 'archived' });
                onClose();
              }}
            >
              Archive
            </button>`}
          ${s.status === 'archived' &&
          html`<button
            type="button"
            class="btn small primary"
            disabled=${!!action.busy}
            onClick=${async () => {
              await state({ status: 'active' });
              onClose();
            }}
          >
            Restore
          </button>`}
          ${s.version > 1 &&
          html`<button type="button" class="btn small" disabled=${!!action.busy} onClick=${revert}>Revert</button>`}
        </div>`}`}
    </div>
  </dialog>`;
}

function SkillView({ s, onClose }) {
  const [v] = useApi(`api/agents/${enc(s.agent.id)}/skills/${enc(s.name)}`, [s.name]);
  return html`<div class="pg-box">
    <div class="pg-actions">
      <strong class="grow">${s.name}</strong><button class="btn small" onClick=${onClose}>Close</button>
    </div>
    <${LoadStatus} value=${v} />
    ${v &&
    !v.error &&
    html`${v.sourceUrl &&
      html`<p class="meta">
        <a href=${v.sourceUrl} target="_blank" rel="noopener noreferrer">Source version on GitHub</a>
      </p>`}
      <pre class="pg-pre">${v.body}</pre>
      ${(v.files ?? []).map((f) => html`<${SkillFile} key=${f} s=${s} file=${f} />`)}`}
  </div>`;
}

/** The skills of one agent: a switch each. Off is "archived", so nothing is lost. */
export function SkillList({ a }) {
  const [list, reload] = useApi(`api/agents/${enc(a.id)}/skills`, [a.id]);
  const [open, setOpen] = useState('');
  const [q, setQ] = useState('');
  const action = usePageAction();
  if (!list || list.error) return html`<${LoadStatus} value=${list} />`;
  const all = list.map((s) => ({ ...s, agent: a }));
  const word = q.trim().toLowerCase();
  const waiting = all.filter((s) => s.status === 'draft');
  const rest = all
    .filter((s) => s.status !== 'draft' && `${s.name} ${s.description}`.toLowerCase().includes(word))
    .sort((x, y) => (x.status === 'archived') - (y.status === 'archived') || !!y.pinned - !!x.pinned);
  const viewing = all.find((s) => s.name === open);
  const flip = async (s, on) => {
    if (s.shared && !on && !(await uiConfirm(`Turn off ${s.name} for every agent? They all share it.`))) return;
    void skillActions(s, reload, action).state({ status: on ? 'active' : 'archived' });
  };
  const read = (s, label = 'Open') =>
    html`<button type="button" class="btn small" aria-label=${`${label} ${s.name}`} onClick=${() => setOpen(s.name)}>
      ${label}
    </button>`;
  return html`<${ActionStatus} action=${action} />
    ${waiting.length > 0 &&
    html`<${SettingSection} title="Waiting for your OK" text=${`${a.name} wrote these. Read one before you allow it.`}>
      <${SettingList}>
        ${waiting.map(
          (s) =>
            html`<${SettingRow}
              key=${s.name}
              title=${s.name}
              text=${s.blocked || s.description}
              state=${s.blocked && html`<${State} tone="warn">Needs a closer look<//>`}
              >${read(s, 'Review')}<//
            >`
        )}
      <//>
    <//>`}
    <${SettingSection}
      title=${`What ${a.name} can do`}
      text="A skill is a short guide it follows for one kind of work. Turn off what it should not use."
      action=${html`<a class="btn small" href=${BASE + 'skills'} onClick=${link('/skills')}>All skills</a>`}
    >
      ${all.length > 8 &&
      html`<${ListSearch} label="Find a skill" value=${q} onInput=${(e) => setQ(e.currentTarget.value)} />`}
      ${rest.length
        ? html`<${SettingList}>
            ${rest.map(
              (s) =>
                html`<${SettingRow}
                  key=${s.name}
                  title=${s.name}
                  text=${s.description}
                  state=${html`${s.pinned && html`<span class="tag pin">pinned</span>`}
                  ${s.shared && html`<span class="tag">all agents</span>`}`}
                >
                  ${read(s)}
                  <${Toggle}
                    label=${s.name}
                    checked=${s.status === 'active'}
                    disabled=${!!action.busy}
                    onChange=${(on) => flip(s, on)}
                  />
                <//>`
            )}
          <//>`
        : html`<p class="pg-none">${word ? 'No skill matches.' : 'No skills yet. A role brings some.'}</p>`}
    <//>
    ${viewing && html`<${SkillModal} s=${viewing} reload=${reload} action=${action} onClose=${() => setOpen('')} />`}`;
}

/** One support file of a skill, so a script can be read before it is approved. */
function SkillFile({ s, file }) {
  const [v] = useApi(`api/agents/${enc(s.agent.id)}/skills/${enc(s.name)}/file?file=${enc(file)}`, [s.name, file]);
  return html`<details>
    <summary class="mono">${file}</summary>
    <${LoadStatus} value=${v} /> ${v && !v.error && html`<pre class="pg-pre">${v.content}</pre>`}
  </details>`;
}

/** A skill that waits for the user's OK: what it says, why the scan held it, and the three answers. */
function WaitingCard({ s, reload, action }) {
  const path = `api/agents/${enc(s.agent.id)}/skills/${enc(s.name)}`;
  const [open, setOpen] = useState(false);
  const [edit, setEdit] = useState(null);
  const [v, reloadDetail] = useApi(open ? path : null, [open, path, s.version]);
  const { state } = skillActions(s, reload, action);
  const fields = edit ?? v;
  const dirty = !!edit && (edit.description !== v?.description || edit.body !== v?.body);
  const saveEdit = () =>
    action.run('Saving…', async () => {
      await actionRequest(
        path,
        { method: 'PATCH', body: edit },
        'Check the description and skill text, then try again.'
      );
      await reloadDetail();
      setEdit(null);
      await reload();
      return `Saved ${s.name}. Review it before approving.`;
    });
  return html`<li class="pg-card">
    <div class="pg-card-head">
      <strong>${s.name}</strong><span class="meta">${s.shared ? 'shared' : s.agent.name} · v${s.version}</span>
      <span class=${'badge ' + (s.blocked ? 'state-failed' : 'state-done')}>
        ${s.blocked ? 'Scan held' : 'Scan clean'}
      </span>
    </div>
    <p class="meta">${s.description}</p>
    ${s.sourceUrl &&
    html`<p class="meta">
      <a href=${s.sourceUrl} target="_blank" rel="noopener noreferrer">Source version on GitHub</a>
    </p>`}
    ${s.blocked && html`<p class="pg-note">${s.blocked}</p>`}
    <div class="pg-actions">
      <button class="btn small" aria-expanded=${open} onClick=${() => setOpen(!open)}>
        ${open ? 'Hide review' : 'Read and edit'} ${!open && html`<${ActionDot} />`}
      </button>
    </div>
    ${open &&
    html`<${LoadStatus} value=${v} /> ${v &&
      !v.error &&
      html`<div class="pg-skill-review">
        <label class="field">
          <span>Description</span>
          <input
            value=${fields.description}
            disabled=${!!action.busy}
            onInput=${(e) => setEdit({ description: e.currentTarget.value, body: fields.body })}
          />
        </label>
        <label class="field">
          <span>Skill instructions</span>
          <textarea
            rows="8"
            value=${fields.body}
            disabled=${!!action.busy}
            onInput=${(e) => setEdit({ description: fields.description, body: e.currentTarget.value })}
          ></textarea>
        </label>
        ${(v.files ?? []).map((f) => html`<${SkillFile} key=${f} s=${s} file=${f} />`)}
        <div class="pg-actions">
          ${dirty &&
          html`<button class="btn small primary" disabled=${!!action.busy} onClick=${saveEdit}>Save changes</button>
            <button class="btn small" disabled=${!!action.busy} onClick=${() => setEdit(null)}>Discard edits</button>`}
          <button
            class=${'btn small' + (dirty ? '' : ' primary')}
            disabled=${dirty || !!action.busy}
            onClick=${() => state({ status: 'active' })}
          >
            Approve
          </button>
          <button class="btn small" disabled=${dirty || !!action.busy} onClick=${() => state({ status: 'archived' })}>
            Reject
          </button>
        </div>
        ${dirty && html`<p class="meta">Save or discard your edits before deciding.</p>`}
      </div>`}`}
  </li>`;
}

function SkillTable({ skills, reload, action, uses = {}, emptyText = 'No skills here.' }) {
  const [open, setOpen] = useState(null);
  if (!skills.length) return html`<p class="pg-none" role="status">${emptyText}</p>`;
  const keyOf = (s) => s.agent.id + s.name;
  return html`<div class="pg-table-scroll">
    <table class="pg-table" aria-label="Skill library">
      <thead>
        <tr>
          <th>Skill</th>
          <th class="opt">Agent</th>
          <th class="num">Times used</th>
          <th class="num opt">Version</th>
          <th><span class="sr-only">Actions</span></th>
        </tr>
      </thead>
      <tbody>
        ${skills.map((s) => {
          const { state, revert } = skillActions(s, reload, action);
          const isOpen = open === keyOf(s);
          // The skill opens in a row right under the one clicked, so it reads as that row's detail.
          return html`<tr key=${keyOf(s)} class=${isOpen ? 'open' : ''}>
              <td>
                <button class="linkish" aria-expanded=${isOpen} onClick=${() => setOpen(isOpen ? null : keyOf(s))}>
                  ${s.name}
                </button>
                ${s.pinned && html` <span class="tag pin">pinned</span>`}
                ${s.status !== 'active' &&
                html` <span class="tag">${s.status === 'draft' ? 'waiting' : s.status}</span>`}
                <span class="meta block">${s.description}</span>
              </td>
              <td class="opt">${s.shared ? 'shared' : s.agent.name}</td>
              <td class="num">${uses[s.name] ?? 0}</td>
              <td class="num opt">v${s.version}</td>
              <td class="row-end">
                <${RowMenu} label=${'Options for ' + s.name}>
                  ${s.status === 'draft' &&
                  html`<button role="menuitem" disabled=${!!action.busy} onClick=${() => state({ status: 'active' })}>
                    Approve
                  </button>`}
                  <button role="menuitem" disabled=${!!action.busy} onClick=${() => state({ pinned: !s.pinned })}>
                    ${s.pinned ? 'Unpin' : 'Pin to the top'}
                  </button>
                  ${s.version > 1 &&
                  html`<button role="menuitem" disabled=${!!action.busy} onClick=${revert}>
                    Revert to v${s.version - 1}
                  </button>`}
                  ${s.status !== 'archived'
                    ? html`<button
                        role="menuitem"
                        class="danger"
                        disabled=${!!action.busy}
                        onClick=${() => state({ status: 'archived' })}
                      >
                        ${s.status === 'draft' ? 'Reject' : 'Archive'}
                      </button>`
                    : html`<button
                        role="menuitem"
                        disabled=${!!action.busy}
                        onClick=${() => state({ status: 'active' })}
                      >
                        Restore
                      </button>`}
                <//>
              </td>
            </tr>
            ${isOpen &&
            html`<tr key=${keyOf(s) + ':detail'} class="skill-detail-row">
              <td colspan="5"><${SkillView} s=${s} onClose=${() => setOpen(null)} /></td>
            </tr>`}`;
        })}
      </tbody>
    </table>
  </div>`;
}

const SKILL_FILTERS = {
  All: (s) => s.status !== 'archived',
  'Waiting for OK': (s) => s.status === 'draft',
  Active: (s) => s.status === 'active',
  Pinned: (s) => s.pinned,
  Archived: (s) => s.status === 'archived',
};

function TeachSkill({ agents, onDone, onClose }) {
  const [agent, setAgent] = useState('');
  const [text, setText] = useState('');
  const action = usePageAction();
  const go = () =>
    action.run('Starting…', async () => {
      await actionRequest(
        `api/agents/${enc(agent || agents[0]?.id)}/learn`,
        { method: 'POST', body: { text } },
        'Check the agent and try again.'
      );
      setText('');
      setTimeout(onDone, 4000);
      return 'Learning in the background. The skill shows up under "Waiting for OK".';
    });
  return html`<section class="pg-box form-box" aria-label="Teach a skill">
    <h2>Teach a skill</h2>
    <div class="field">
      <label for="ts-a">Agent</label>
      <${PickButton}
        id="ts-a"
        title="Teach which agent?"
        items=${agentItems(agents)}
        value=${agent || agents[0]?.id || ''}
        onPick=${setAgent}
      />
    </div>
    <div class="field">
      <label for="ts-t">How to do it</label
      ><textarea id="ts-t" rows="5" value=${text} onInput=${(e) => setText(e.target.value)}></textarea>
    </div>
    <div class="pg-actions">
      <button class="btn primary small" disabled=${!agents.length || !text.trim() || !!action.busy} onClick=${go}>
        ${action.busy || 'Teach'}</button
      ><button class="btn small" onClick=${onClose}>Close</button>
    </div>
    <${ActionStatus} action=${action} />
  </section>`;
}

/** The picker's card for a skill every agent may use. */
const SHARED_LIBRARY = { title: 'Shared library', meta: 'Every agent can use it' };

function ImportSkillLink({ agents, action, onDone, onClose }) {
  const [url, setUrl] = useState('');
  const [destination, setDestination] = useState(agents[0]?.id ?? '');
  const agent = agents.find((a) => a.id === destination) ?? agents[0];
  return html`<form
    class="pg-box"
    aria-label="Import from Skills.sh"
    onSubmit=${(event) => {
      event.preventDefault();
      if (!agent) return;
      void action.run('Importing skill…', async () => {
        const r = await actionRequest(`api/agents/${enc(agent.id)}/skills/import-link`, {
          method: 'POST',
          body: { url: url.trim(), shared: destination === '' },
        });
        await onDone();
        return `${r.json.data.name} is waiting for your OK.`;
      });
    }}
  >
    <h2>Import from Skills.sh</h2>
    <div class="pg-form-grid">
      <label class="field">
        <span>Skill link</span>
        <input
          type="url"
          required
          maxlength="250"
          placeholder="https://skills.sh/owner/repo/skill"
          value=${url}
          onInput=${(event) => setUrl(event.currentTarget.value)}
        />
      </label>
      <div class="field">
        <label for="is-to">Save to</label>
        <${PickButton}
          id="is-to"
          title="Who gets this skill?"
          items=${agentItems(agents)}
          value=${destination}
          all=${SHARED_LIBRARY}
          onPick=${setDestination}
        />
      </div>
    </div>
    <div class="pg-actions">
      <button class="btn primary small" disabled=${!agent || !url.trim() || !!action.busy}>Import draft</button>
      <button type="button" class="btn small" disabled=${!!action.busy} onClick=${onClose}>Close</button>
    </div>
  </form>`;
}

/** Skills in the user's own CLIs. Agents do not see them until one is picked here. */
function ImportOwnSkill({ agents, action, onDone }) {
  const [own] = useApi('api/agents/own-skills');
  const [name, setName] = useState('');
  const [destination, setDestination] = useState(agents[0]?.id ?? '');
  const agent = agents.find((a) => a.id === destination) ?? agents[0];
  if (!own?.length) return null;
  return html`<form
    class="pg-box"
    aria-label="Use one of your own skills"
    onSubmit=${(event) => {
      event.preventDefault();
      if (!agent || !name) return;
      void action.run('Importing skill…', async () => {
        const r = await actionRequest(`api/agents/${enc(agent.id)}/skills/import-own`, {
          method: 'POST',
          body: { name, shared: destination === '' },
        });
        await onDone();
        const { leftOut } = r.json.data;
        return `${name} is waiting for your OK.${leftOut ? ` ${leftOut} of its files were left out: agents take notes and scripts only.` : ''}`;
      });
    }}
  >
    <h2>Use one of your own skills</h2>
    <p class="meta">
      Agents do not see what you installed in Claude Code, Codex, OpenCode or Antigravity. Pick a skill to give them a
      copy.
    </p>
    <div class="pg-form-grid">
      <div class="field">
        <label for="io-name">Skill</label>
        <select id="io-name" required value=${name} onChange=${(e) => setName(e.currentTarget.value)}>
          <option value="">Choose a skill</option>
          ${own.map((s) => html`<option key=${s.name} value=${s.name}>${s.name}</option>`)}
        </select>
      </div>
      <div class="field">
        <label for="io-to">Save to</label>
        <${PickButton}
          id="io-to"
          title="Who gets this skill?"
          items=${agentItems(agents)}
          value=${destination}
          all=${SHARED_LIBRARY}
          onPick=${setDestination}
        />
      </div>
    </div>
    ${name && html`<p class="meta">${own.find((s) => s.name === name)?.description}</p>`}
    <div class="pg-actions">
      <button class="btn primary small" disabled=${!agent || !name || !!action.busy}>Import draft</button>
    </div>
  </form>`;
}

const SKILLS_SHOWN = 8;

export function SkillsPage({ waitingCount }) {
  const [agents, , , directory] = useAgents();
  const action = usePageAction();
  const [all, reload, error] = useAllSkills(agents, directory, waitingCount);
  const [viewTab, setViewTab] = useState('Library');
  const [filter, setFilter] = useState('All');
  const [teach, setTeach] = useState(false);
  const [importing, setImporting] = useState(false);
  const imported = async () => {
    setImporting(false);
    setViewTab('Library');
    setQ('');
    setFilter('Waiting for OK');
    await reload();
  };
  const [viewing, setViewing] = useState(null);
  const [uses, setUses] = useState({});
  useEffect(() => {
    if (!agents.length) return;
    Promise.all(agents.map((a) => api(`api/agents/${enc(a.id)}/insights`).then(data))).then((all) => {
      const out = {};
      for (const v of all) for (const u of v?.skills?.uses ?? []) out[u.name] = (out[u.name] ?? 0) + u.count;
      setUses(out);
    });
  }, [agents.length]);
  const skills = all ?? [];
  const [q, setQ] = useState('');
  const [page, setPage] = useState(0);
  useEffect(() => setPage(0), [q, filter]);
  const needle = q.trim().toLowerCase();
  const matches = (s) =>
    !needle || `${s.name} ${s.description ?? ''} ${s.agent?.name ?? ''}`.toLowerCase().includes(needle);
  const waiting = skills.filter((s) => s.status === 'draft' && matches(s));
  const library = skills
    .filter(SKILL_FILTERS[filter])
    .filter((s) => filter !== 'All' || s.status !== 'draft')
    .filter(matches);
  const pages = Math.ceil(library.length / SKILLS_SHOWN);
  const at = Math.min(page, Math.max(0, pages - 1));
  const showWaiting = filter === 'All' || filter === 'Waiting for OK';
  return html`<main class="page wide">
    <${PageHead} title="Skills" lead="Step-by-step know-how your agents follow.">
      ${(agents.length > 0 || all === null || skills.length > 0) &&
      html`<div class="pg-actions" role="group" aria-label="Skill actions">
        ${agents.length > 0 &&
        html`<button
          class=${'btn' + (importing ? ' primary' : '')}
          aria-expanded=${importing}
          onClick=${() => (setImporting(!importing), setTeach(false))}
        >
          Import
        </button>`}
        ${(all === null || skills.length > 0) &&
        html`<button
          class=${'btn' + (teach ? ' primary' : '')}
          aria-expanded=${teach}
          onClick=${() => (setTeach(!teach), setImporting(false))}
        >
          Teach a skill
        </button>`}
      </div>`}
    <//>
    <${ActionStatus} action=${action} />
    <${LoadStatus} error=${directory?.error} /> <${LoadStatus} error=${error} />
    ${importing &&
    html`<${ImportOwnSkill} agents=${agents} action=${action} onDone=${imported} />
      <${ImportSkillLink} agents=${agents} action=${action} onClose=${() => setImporting(false)} onDone=${imported} />`}
    ${teach && html`<${TeachSkill} agents=${agents} onDone=${reload} onClose=${() => setTeach(false)} />`}
    <${Tabs} tabs=${['Library', 'Hub & Workshop']} tab=${viewTab} setTab=${setViewTab} label="Skills sections" />
    ${viewTab === 'Hub & Workshop'
      ? html`<${SkillWorkshopPanel} agents=${agents} onReload=${reload} />`
      : html`${(all === null || skills.length > 0) &&
        html`<div class="pg-chips" role="group" aria-label="Skill filter">
          ${Object.entries(SKILL_FILTERS).map(
            ([k, test]) =>
              html`<button
                key=${k}
                class=${k === filter ? 'on' : ''}
                aria-pressed=${k === filter}
                onClick=${() => setFilter(k)}
              >
                ${k} <span class="n">${skills.filter(test).length}</span>
                ${k === 'Waiting for OK' && skills.some(test) && html`<${ActionDot} />`}
              </button>`
          )}
          <${ListSearch} label="Filter skills" value=${q} onInput=${(e) => setQ(e.currentTarget.value)} />
        </div>`}
        ${all === null
          ? !error && !directory?.error && html`<${LoadStatus} value=${all} />`
          : !skills.length
            ? html`<${Empty}
                title="No skills yet"
                action=${agents.length
                  ? !teach && html`<button class="btn primary" onClick=${() => setTeach(true)}>Teach a skill</button>`
                  : html`<a class="btn primary" href=${BASE + 'agents'} onClick=${link('/agents')}>Open Agents</a>`}
              >
                An agent writes a skill when it works out how to do something, and asks your OK before using it. You can
                also teach one yourself or browse Skill Hub.
              <//>`
            : html`${showWaiting &&
              html`<section class="pg-sec" aria-labelledby="sk-wait">
                <h2 id="sk-wait">${waiting.length > 0 && html`<${ActionDot} />`} Waiting for your OK</h2>
                ${waiting.length
                  ? html`<ul class="pg-cards grid pg-skill-waiting">
                      ${waiting.map(
                        (s) =>
                          html`<${WaitingCard} key=${s.agent.id + s.name} s=${s} reload=${reload} action=${action} />`
                      )}
                    </ul>`
                  : html`<p class="pg-none">
                      ${needle
                        ? 'No waiting skills match your search.'
                        : 'New skills that need approval will appear here.'}
                    </p>`}
              </section>`}
              ${filter !== 'Waiting for OK' &&
              html`<section class="pg-sec" aria-labelledby="sk-lib">
                <h2 id="sk-lib">Library (${library.length})</h2>
                <${SkillTable}
                  skills=${library.slice(at * SKILLS_SHOWN, (at + 1) * SKILLS_SHOWN)}
                  reload=${reload}
                  uses=${uses}
                  action=${action}
                  emptyText=${needle
                    ? 'No skills match your search.'
                    : {
                        Active: 'Approved skills appear here.',
                        Pinned: 'Pin a skill to keep it here.',
                        Archived: 'Archived and rejected skills appear here.',
                      }[filter]}
                />
                <${Pager} page=${at} pages=${pages} onPage=${setPage} />
              </section>`}`}`}
    ${viewing &&
    html`<${SkillModal} s=${viewing} reload=${reload} action=${action} onClose=${() => setViewing(null)} />`}
  </main>`;
}
