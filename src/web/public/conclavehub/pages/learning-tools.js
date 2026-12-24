/**
 * @fileoverview Tools on the Learning page.
 */
import { html, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api, errorText } from '../api.js';
import { ActionStatus, actionRequest, usePageAction } from '../page-controls.js';
import { enc, unwrap, useFetch } from '../settings/shared.js';

export function LearningToolsPanel({ agent }) {
  const [q, setQ] = useState('');
  const [hits, setHits] = useState(null);
  const [dreams, reloadDreams] = useFetch(agent ? `api/agents/${enc(agent.id)}/dreams` : null, [agent?.id]);
  const [cases] = useFetch('api/cases');
  const [seedCase, setSeedCase] = useState('');
  const [allRuns, setAllRuns] = useState(false);
  const action = usePageAction();

  if (!agent) return null;
  const caseList = Array.isArray(cases) ? cases : [];
  const chosenCase = seedCase || caseList[0]?.name || '';

  const runSearch = (e) => {
    e.preventDefault();
    if (!q.trim()) return;
    void action.run('Searching memory & transcripts…', async () => {
      const r = await api(`api/agents/${enc(agent.id)}/search?q=${enc(q.trim())}&limit=8`);
      if (!r.ok) throw new Error(errorText(r, 'Search failed.'));
      const d = unwrap(r);
      setHits(Array.isArray(d?.hits) ? d.hits : Array.isArray(d) ? d : []);
      return '';
    });
  };

  const runDream = () =>
    action.run('Tidying memory…', async () => {
      await actionRequest(`api/agents/${enc(agent.id)}/dream`, { method: 'POST' }, 'Could not tidy memory.');
      await reloadDreams();
      return 'Memory tidied. See the latest entry under History.';
    });

  const runCurate = () =>
    action.run('Starting the review…', async () => {
      await actionRequest(`api/agents/${enc(agent.id)}/curate`, { method: 'POST' }, 'Could not start the review.');
      await reloadDreams();
      return 'Review started. It runs in the background.';
    });

  const runSeed = () =>
    action.run(`Importing from ${chosenCase || 'project'}…`, async () => {
      if (!chosenCase) throw new Error('Choose a project first.');
      await actionRequest(
        `api/agents/${enc(agent.id)}/seed`,
        { method: 'POST', body: { caseName: chosenCase } },
        'Could not import from this project.'
      );
      return `Imported what "${chosenCase}" already documents.`;
    });

  const entries = Array.isArray(dreams) ? dreams : Array.isArray(dreams?.entries) ? dreams.entries : [];

  const tool = (title, note, control) =>
    html`<li class="mem-tool">
      <span class="grow"><strong>${title}</strong><span class="meta block">${note}</span></span>
      ${control}
    </li>`;

  return html`<section class="pg-box stack" aria-labelledby="mem-search-h">
      <div>
        <h2 id="mem-search-h">Search ${agent.name}'s memory</h2>
        <p class="meta">Looks through past sessions, summaries and saved notes.</p>
      </div>
      <form class="mem-search" role="search" onSubmit=${runSearch}>
        <input
          type="search"
          aria-label="Search past sessions and memory"
          placeholder="For example: how do we deploy?"
          value=${q}
          onInput=${(e) => setQ(e.currentTarget.value)}
        />
        <button class="btn primary" disabled=${!!action.busy || !q.trim()}>Search</button>
      </form>
      ${Array.isArray(hits) &&
      (hits.length === 0
        ? html`<p class="pg-none">Nothing found. Try another word.</p>`
        : html`<ul class="mem-list plain">
            ${hits.map(
              (h, i) => html`<li key=${i}><span class="badge">${h.kind}</span> <span>${h.snippet}</span></li>`
            )}
          </ul>`)}
      <${ActionStatus} action=${action} />
    </section>
    <div class="pg-grid-2">
      <section class="pg-box stack" aria-labelledby="mem-tools-h">
        <h2 id="mem-tools-h">Maintenance</h2>
        <ul class="mem-list plain">
          ${tool(
            'Tidy memory',
            'Removes duplicates and keeps lasting facts and preferences.',
            html`<button type="button" class="btn small" disabled=${!!action.busy} onClick=${runDream}>
              Tidy now
            </button>`
          )}
          ${tool(
            'Review skills and memory',
            'The agent checks its own notes and skills in the background.',
            html`<button type="button" class="btn small" disabled=${!!action.busy} onClick=${runCurate}>
              Start review
            </button>`
          )}
          ${tool(
            'Import from a project',
            'Copies what the project already documents (CLAUDE.md, AGENTS.md) into memory.',
            caseList.length
              ? html`<div class="mem-import">
                  <select
                    aria-label="Project to import from"
                    value=${chosenCase}
                    onChange=${(e) => setSeedCase(e.currentTarget.value)}
                  >
                    ${caseList.map((c) => html`<option key=${c.name} value=${c.name}>${c.name}</option>`)}
                  </select>
                  <button type="button" class="btn small" disabled=${!!action.busy} onClick=${runSeed}>Import</button>
                </div>`
              : html`<span class="meta">No projects yet</span>`
          )}
        </ul>
      </section>
      <section class="pg-box stack" aria-labelledby="dream-diary-h">
        <h2 id="dream-diary-h">History</h2>
        ${entries.length === 0
          ? html`<p class="pg-none">Memory has not been tidied yet.</p>`
          : html`<ul class="mem-list plain">
                ${entries.slice(0, allRuns ? undefined : 3).map(
                  (d, i) =>
                    html`<li key=${i}>
                      <strong>${new Date(d.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</strong>
                      <span class="meta block">
                        ${d.lightCandidates} notes checked, ${d.dedupedOut} duplicates removed
                      </span>
                      <span class="block">${d.narrative}</span>
                    </li>`
                )}
              </ul>
              ${entries.length > 3 &&
              html`<div>
                <button type="button" class="btn small" onClick=${() => setAllRuns(!allRuns)}>
                  ${allRuns ? 'Show fewer' : `Show all ${entries.length}`}
                </button>
              </div>`}`}
      </section>
    </div>`;
}
