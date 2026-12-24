/**
 * @fileoverview Sessions page: live terminals, a new session, and the history.
 */
import { html, useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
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
import { BASE } from '../router.js';
import { SessionCollabBar } from '../pro-panels.js';
import { SideNav, ago, enc, useApi } from './shared.js';

/** A plain session in a case folder, outside any agent. Agent sessions start from Agents → Goals. */
function NewSession({ onDone, onCancel }) {
  const [cases] = useApi('api/cases');
  const [clis] = useApi('api/clis');
  const [c, setC] = useState('');
  const [selected, setMode] = useState('');
  const action = usePageAction();
  const modes = (Array.isArray(clis) ? clis : []).filter((x) => x.kind === 'agent' && x.installed);
  const mode = selected || modes[0]?.id || '';
  const go = () =>
    action.run('Starting…', async () => {
      const r = await actionRequest(
        'api/quick-start',
        { method: 'POST', body: { ...(c ? { caseName: c } : {}), mode } },
        'Check the folder and coding agent, then try again.'
      );
      onDone(r.json?.data?.sessionId ?? r.json?.data?.session?.id);
    });
  return html`<section class="pg-box" aria-labelledby="ns-h">
    <h2 id="ns-h">Where and with what</h2>
    <p class="meta">A plain session in a folder. Agent sessions start from Agents → Goals.</p>
    <div class="pg-actions">
      <select aria-label="Folder" value=${c} onChange=${(e) => setC(e.target.value)}>
        <option value="">Default folder</option>
        ${(Array.isArray(cases) ? cases : []).map(
          (x) => html`<option key=${x.name} value=${x.name}>${x.name}</option>`
        )}
      </select>
      <select aria-label="Coding agent" value=${mode} onChange=${(e) => setMode(e.target.value)}>
        ${modes.map((x) => html`<option key=${x.id} value=${x.id}>${x.name ?? x.label ?? x.id}</option>`)}
      </select>
      <button class="btn small primary" disabled=${!!action.busy || !mode} onClick=${go}>
        ${action.busy || 'Start'}
      </button>
      ${onCancel && html`<button type="button" class="btn small" onClick=${onCancel}>Cancel</button>`}
    </div>
    <${LoadStatus} error=${cases?.error} /><${LoadStatus} value=${clis} />
    ${Array.isArray(clis) &&
    !modes.length &&
    html`<p class="hint">Install a coding agent on this computer, then try again.</p>`}
    <${ActionStatus} action=${action} />
  </section>`;
}

const sessionState = (s) =>
  !s.pid || s.paneExit ? 'stopped' : s.status === 'busy' || s.isWorking ? 'working' : 'idle';

const lastDir = (p) => (p || '').split('/').filter(Boolean).pop() || p;

/** Sessions: the live ones in their own column; the picked one's terminal, a new session, or the history. */
export function SessionsPage({ me }) {
  const [list, reload] = useApi('api/sessions');
  const [clis] = useApi('api/clis');
  const [hist] = useApi('api/history/sessions');
  const [historyQuery, setHistoryQuery] = useState('');
  const history = hist?.sessions ?? [];
  const query = historyQuery.trim().toLowerCase();
  const matchingHistory = query
    ? history.filter((h) =>
        [h.lastPrompt, h.firstPrompt, h.workingDir, h.gitBranch, h.sessionId].some((part) =>
          part?.toLowerCase().includes(query)
        )
      )
    : history;
  const action = usePageAction();
  const [view, setView] = useState(null); // session id, 'new' or 'history'
  const [layout, setLayout] = useState('Single');
  const [armedClose, setArmedClose] = useState(null);
  useEffect(() => {
    const t = setInterval(reload, 5000);
    return () => clearInterval(t);
  }, []);
  const sessions = Array.isArray(list) ? list : [];
  const open = view === 'new' || view === 'history' ? null : (sessions.find((x) => x.id === view) ?? sessions[0]);
  const count = layout === 'Grid' ? 4 : layout === 'Split' ? 2 : 1;
  const visible = open ? [open, ...sessions.filter((s) => s.id !== open.id)].slice(0, count) : [];
  const panes = sessions.filter((s) => visible.includes(s));
  const select = (next) => {
    setArmedClose(null);
    setView(next);
  };
  const close = (s) => {
    if (armedClose !== s.id) return setArmedClose(s.id);
    setArmedClose(null);
    return action.run('Closing…', async () => {
      await actionRequest(
        `api/sessions/${enc(s.id)}`,
        { method: 'DELETE' },
        'Check that the session is still open and try again.'
      );
      setView(null);
      await reload();
      return 'Session closed.';
    });
  };
  const interrupt = (s) =>
    action.run('Interrupting…', async () => {
      await actionRequest(
        `api/sessions/${enc(s.id)}/input`,
        { method: 'POST', body: { input: s.mode === 'shell' ? '\x03' : '\x1b' } },
        'Check the terminal and try again.'
      );
      return 'Interrupt sent. Check the terminal.';
    });
  const restart = (s) =>
    action.run('Restarting…', async () => {
      await actionRequest(
        `api/sessions/${enc(s.id)}/${s.mode === 'shell' ? 'shell' : 'interactive'}`,
        { method: 'POST', body: s.mode === 'shell' ? undefined : { clearBreaker: true } },
        'Check the terminal and try again.'
      );
      await reload();
      return 'Restart requested. Check the terminal.';
    });
  const cli = (s) => (Array.isArray(clis) && clis.find((c) => c.id === s.mode)?.label) || s.mode;
  // No list column until there is something to list: an empty column was wasted width.
  return html`<div class=${'pg-two pg-sessions' + (sessions.length ? '' : ' no-side')}>
    <${SideNav}
      label="Sessions"
      title="Sessions"
      action=${html`<button class="btn small primary" onClick=${() => select('new')}>New</button>`}
    >
      <ul class="pg-nav-list plain-list">
        ${sessions.map(
          (s) =>
            html`<li key=${s.id}>
              <button
                class=${open?.id === s.id ? 'on' : ''}
                aria-current=${open?.id === s.id ? 'true' : undefined}
                onClick=${() => select(s.id)}
              >
                <span class=${'dot st-' + sessionState(s)} aria-hidden="true"></span>
                <span class="grow"
                  ><span class="name">${s.name || s.id}</span
                  ><span class="sub">${cli(s)} · ${lastDir(s.workingDir)}</span></span
                >
              </button>
            </li>`
        )}
      </ul>
      <div class="ses-side-foot">
        <button class="btn small" aria-pressed=${view === 'history'} onClick=${() => select('history')}>History</button>
      </div>
    <//>
    <main class=${'pg-main' + (open ? ' is-term' : '')}>
      ${open
        ? html`<header class="ses-bar">
            <h1 class="sr-only">${open.name || open.id}</h1>
            <p class="ses-name" title=${open.workingDir}>
              <span class=${'dot st-' + sessionState(open)} aria-hidden="true"></span>
              <strong>${open.name || open.id}</strong>
              <span class="meta">${cli(open)} · ${lastDir(open.workingDir)} · ${sessionState(open)}</span>
            </p>
            <select
              class="ses-pick"
              aria-label="Session"
              data-no-dirty
              value=${open.id}
              onChange=${(e) => select(e.currentTarget.value)}
            >
              ${sessions.map(
                (s) => html`<option key=${s.id} value=${s.id}>${s.name || s.id} · ${sessionState(s)}</option>`
              )}
            </select>
            ${sessions.length > 1 &&
            html`<select
              class="ses-layout"
              aria-label="Terminals shown"
              data-no-dirty
              value=${layout}
              onChange=${(e) => setLayout(e.currentTarget.value)}
            >
              <option value="Single">1 terminal</option>
              <option value="Split">2 side by side</option>
              <option value="Grid">Up to 4</option>
            </select>`}
            ${sessionState(open) === 'stopped'
              ? html`<button class="btn small primary" disabled=${!!action.busy} onClick=${() => restart(open)}>
                  Restart
                </button>`
              : html`<button
                  class="btn small"
                  title="Stop what it is doing now. The session stays open."
                  disabled=${!!action.busy}
                  onClick=${() => interrupt(open)}
                >
                  Interrupt
                </button>`}
            <button
              class=${'btn small' + (armedClose === open.id ? ' danger' : '')}
              title="End this session"
              disabled=${!!action.busy}
              onClick=${() => close(open)}
            >
              ${armedClose === open.id ? 'Confirm close?' : 'Close'}
            </button>
            <span class="ses-more">
              <${RowMenu} label="More session actions">
                <button type="button" role="menuitem" onClick=${() => select('new')}>New session</button>
                <button type="button" role="menuitem" onClick=${() => select('history')}>History</button>
              <//>
            </span>
          </header>`
        : html`<${PageHead}
            title=${view === 'new' ? 'New session' : view === 'history' ? 'Session history' : 'Sessions'}
          >
            <div class="pg-actions">
              ${view
                ? html`<button class="btn small" onClick=${() => select(null)}>Back</button>`
                : html`<button class="btn small primary" onClick=${() => select('new')}>New session</button>
                    <button class="btn small" onClick=${() => select('history')}>History</button>`}
            </div>
          <//>`}
      ${open && html`<${SessionCollabBar} sessionId=${open.id} me=${me} />`}
      <${LoadStatus} value=${list} />
      <div class="ses-note" key=${action.busy + action.result.ok}><${ActionStatus} action=${action} /></div>
      ${view === 'new' &&
      html`<${NewSession}
        onCancel=${() => setView(null)}
        onDone=${(id) => {
          setView(id ?? null);
          reload();
        }}
      />`}
      ${view === 'history' &&
      html`<section class="pg-sec" aria-label="Session history">
        <${LoadStatus} value=${hist} />
        ${hist &&
        !hist.error &&
        (history.length
          ? html`<${ListSearch}
                label="Filter session history"
                value=${historyQuery}
                onInput=${(e) => setHistoryQuery(e.currentTarget.value)}
              />
              ${!matchingHistory.length
                ? html`<p class="pg-none" role="status">No conversations match your search.</p>`
                : html`<ul class="list pg-session-history">
                    ${matchingHistory.slice(0, 30).map((h) => {
                      const title = h.lastPrompt || h.firstPrompt || h.sessionId;
                      const location = h.workingDir + (h.gitBranch ? ` · ${h.gitBranch}` : '');
                      return html`<li key=${h.sessionId} class="row">
                        <span class="grow">
                          <span class="name" title=${title}>${title}</span>
                          <span class="meta block" title=${location}>${location}</span>
                        </span>
                        <span class="meta">${ago(Date.parse(h.lastModified))}</span>
                        <button
                          class="btn small"
                          disabled=${!!action.busy}
                          onClick=${() =>
                            action.run('Resuming…', async () => {
                              const r = await actionRequest(
                                'api/sessions',
                                {
                                  method: 'POST',
                                  body: { workingDir: h.workingDir, mode: 'claude', resumeSessionId: h.sessionId },
                                },
                                'Check the folder and try again.'
                              );
                              const id = r.json?.data?.session?.id ?? r.json?.session?.id;
                              if (!id) throw new Error('Did not resume.');
                              await actionRequest(
                                `api/sessions/${enc(id)}/interactive`,
                                { method: 'POST', body: {} },
                                'Check the terminal and try again.'
                              );
                              setView(id);
                              await reload();
                              return 'Session resumed.';
                            })}
                        >
                          Resume
                        </button>
                      </li>`;
                    })}
                  </ul>`}`
          : html`<${Empty} title="No earlier conversations">Past Claude conversations appear here.<//>`)}
      </section>`}
      ${open &&
      html`<div class=${`pg-term-box${panes.length > 1 ? ' multi' : ''}`}>
        ${panes.map(
          (s) =>
            html`<section key=${s.id} class="pg-term-pane">
              ${panes.length > 1 &&
              html`<button class="pg-term-pane-label" aria-pressed=${s.id === open.id} onClick=${() => select(s.id)}>
                ${s.name || s.id}
              </button>`}
              <iframe
                class="term-frame"
                title=${`Terminal of ${s.name || s.id}`}
                src=${BASE + 'session/' + enc(s.id) + '?embed=terminal'}
              ></iframe>
            </section>`
        )}
      </div>`}
      ${!open &&
      view !== 'new' &&
      view !== 'history' &&
      list &&
      !list.error &&
      html`<${Empty} title="No session is running">
        Start a plain session in a folder, or give an agent work in its workspace chat.
      <//>`}
    </main>
  </div>`;
}
