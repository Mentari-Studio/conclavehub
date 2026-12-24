/**
 * @fileoverview Skill workshop: write, test and improve a skill.
 */
import { html, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { ActionStatus, actionRequest, usePageAction } from '../page-controls.js';
import { PickButton, PickModal, agentItems } from '../pick.js';
import { enc, useFetch } from '../settings/shared.js';

const SHARED = '*shared';

export function SkillWorkshopPanel({ agents, onReload }) {
  const [selected, setSelected] = useState(agents?.[0]?.id ?? '');
  const agentId = selected || agents?.[0]?.id || '';
  const [workshop, reload] = useFetch(agentId ? `api/agents/${enc(agentId)}/skills/workshop` : null, [agentId]);
  const [installing, setInstalling] = useState(null);
  const [hubQuery, setHubQuery] = useState('');
  const [hubCat, setHubCat] = useState('All');
  const [hubSort, setHubSort] = useState('recommended');
  const [liveHub, setLiveHub] = useState(false);
  const [hubItems] = useFetch(`api/skills/hub?q=${enc(hubQuery)}${liveHub ? '&live=1' : ''}`, [hubQuery, liveHub]);
  const [updates, setUpdates] = useState(null);
  const [scanText, setScanText] = useState('');
  const [scanResult, setScanResult] = useState(null);
  const [evalResult, setEvalResult] = useState(null);
  const action = usePageAction();

  if (!agents?.length) return null;
  const stale = Array.isArray(workshop?.stale) ? workshop.stale : [];
  const proposals = Array.isArray(workshop?.proposals) ? workshop.proposals : [];
  const hubList = Array.isArray(hubItems) ? hubItems : [];
  const counts = workshop?.counts ?? {};
  const activeCount = counts.active ?? workshop?.active ?? 0;
  const draftCount = counts.draft ?? workshop?.draft ?? 0;
  const archivedCount = counts.archived ?? 0;
  const totalCount = workshop?.total ?? activeCount + draftCount + archivedCount;

  /** `ids` are agents, or SHARED for the library every agent reads. */
  const installHubSkill = (item, ids) =>
    action.run(`Installing ${item.name}…`, async () => {
      const failed = [];
      for (const target of ids) {
        const shared = target === SHARED;
        try {
          await actionRequest(`api/agents/${enc(shared ? agents[0].id : target)}/skills/import-link`, {
            method: 'POST',
            body: { url: item.link, shared },
          });
        } catch (err) {
          failed.push(`${shared ? 'Shared library' : agents.find((a) => a.id === target)?.name}: ${err.message}`);
        }
      }
      await reload();
      if (onReload) await onReload();
      if (failed.length) throw new Error(`Not installed for ${failed.join(' · ')}`);
      return `${item.name} is waiting for your OK in Library.`;
    });

  const archiveStale = () =>
    action.run('Archiving stale skills…', async () => {
      const r = await actionRequest(
        `api/agents/${enc(agentId)}/skills/archive-stale`,
        { method: 'POST', body: { staleDays: 30 } },
        'Could not archive stale skills.'
      );
      await reload();
      if (onReload) await onReload();
      const count = r.json?.data?.archived?.length ?? 0;
      return count ? `Archived ${count} stale skill(s).` : 'No stale unpinned skills to archive.';
    });

  const checkUpdates = () =>
    action.run('Checking upstream skill updates…', async () => {
      const r = await actionRequest(
        `api/agents/${enc(agentId)}/skills/updates`,
        undefined,
        'Could not check upstream skill updates.'
      );
      const list = Array.isArray(r.json?.data) ? r.json.data : [];
      setUpdates(list);
      const avail = list.filter((u) => u.hasUpdate).length;
      return avail
        ? `${avail} upstream skill update(s) available.`
        : `Checked ${list.length} imported skill(s) — all up to date.`;
    });

  const runSkillScan = (e) => {
    e.preventDefault();
    if (!scanText.trim()) return;
    void action.run('Scanning skill content…', async () => {
      const r = await actionRequest(
        'api/skills/scan',
        { method: 'POST', body: { files: { 'SKILL.md': scanText } } },
        'Could not run static skill scan.'
      );
      const rep = r.json?.data;
      setScanResult(rep);
      return rep?.safe
        ? 'Skill scan clean (low risk).'
        : `Skill scan flagged ${rep?.risk} risk (${rep?.findings?.length ?? 0} finding(s)).`;
    });
  };

  const evalSkill = (name) =>
    action.run(`Evaluating ${name}…`, async () => {
      const r = await actionRequest(
        `api/agents/${enc(agentId)}/skills/${enc(name)}/eval`,
        { method: 'POST', body: {} },
        `Could not evaluate "${name}".`
      );
      const res = r.json?.data;
      setEvalResult(res);
      return `${name}: Grade ${res?.grade} (${res?.score}/100)`;
    });

  const cats = ['All', ...new Set(hubList.map((i) => i.category).filter(Boolean))];
  const inCat = cats.includes(hubCat) ? hubCat : 'All';
  const visibleHub = hubList
    .filter((i) => inCat === 'All' || i.category === inCat)
    .filter((i) => hubSort === 'installs' || liveHub || hubQuery.trim() || i.recommended)
    .sort((a, b) => (hubSort === 'installs' ? (b.installs ?? 0) - (a.installs ?? 0) : 0));
  const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

  return html`<section class="pg-box stack" aria-labelledby="hub-h">
      <div class="hub-toolbar">
        <div>
          <h2 id="hub-h">Skill Hub</h2>
          <p class="meta">Ready-made skills from the community, installed for the agents you choose.</p>
        </div>
        <div class="pg-actions">
          <input
            type="search"
            aria-label="Search Skill Hub"
            placeholder="Search skills…"
            value=${hubQuery}
            onInput=${(e) => setHubQuery(e.currentTarget.value)}
          />
          <label class="pg-check-chip hub-live">
            <input type="checkbox" checked=${liveHub} onChange=${(e) => setLiveHub(e.currentTarget.checked)} />
            <span>Include skills.sh</span>
          </label>
        </div>
      </div>
      <div class="pg-row-between">
        <div class="pg-chips" role="group" aria-label="Show skills">
          ${[
            ['recommended', 'Recommended'],
            ['installs', 'Most installed'],
          ].map(
            ([k, name]) =>
              html`<button
                key=${k}
                type="button"
                class=${hubSort === k ? 'on' : ''}
                aria-pressed=${hubSort === k}
                onClick=${() => setHubSort(k)}
              >
                ${name}
              </button>`
          )}
        </div>
        <a class="btn small" href="https://skills.sh/trending" target="_blank" rel="noopener noreferrer">
          Trending on skills.sh ↗
        </a>
      </div>
      ${cats.length > 2 &&
      html`<div class="wrap-row" role="group" aria-label="Filter Skill Hub by category">
        ${cats.map(
          (cat) =>
            html`<button
              key=${cat}
              type="button"
              class=${'chip' + (inCat === cat ? ' on' : '')}
              aria-pressed=${inCat === cat}
              onClick=${() => setHubCat(cat)}
            >
              ${cat}
            </button>`
        )}
      </div>`}
      ${visibleHub.length > 0
        ? html`<ul class="pg-grid-3 plain">
            ${visibleHub.slice(0, 18).map(
              (item) =>
                html`<li key=${item.link} class="hub-card">
                  <div class="pg-row-between">
                    <strong>${item.name}</strong>
                    <span class="badge">${item.category || 'Skill'}</span>
                  </div>
                  <p class="hub-card-summary">${item.summary}</p>
                  <div class="hub-card-foot">
                    <a class="meta" href=${item.link} target="_blank" rel="noopener noreferrer">
                      ${item.installs ? `${compact.format(item.installs)} installs` : 'View source'}
                    </a>
                    <button
                      type="button"
                      class="btn small primary"
                      aria-label=${`Install ${item.name}`}
                      disabled=${!!action.busy}
                      onClick=${() => setInstalling(item)}
                    >
                      Install
                    </button>
                  </div>
                </li>`
            )}
          </ul>`
        : html`<p class="pg-none">
            ${hubItems === null
              ? 'Loading…'
              : inCat !== 'All' && hubSort !== 'installs'
                ? 'None of our picks are in this category. Try Most installed.'
                : 'No skills match. Try another word or turn on "Include skills.sh".'}
          </p>`}
      <p class="meta">
        Install counts are all-time totals from skills.sh. Built-in entries were counted on 23 Dec 2026.
      </p>
      <${ActionStatus} action=${action} />
      ${installing &&
      html`<${PickModal}
        title=${`Install ${installing.name} for`}
        items=${[{ id: SHARED, title: 'Shared library', meta: 'Every agent can use it' }, ...agentItems(agents)]}
        value=${[]}
        multi
        apply="Install"
        onPick=${(ids) => installHubSkill(installing, ids)}
        onClose=${() => setInstalling(null)}
      />`}
    </section>
    <section class="pg-box stack" aria-labelledby="sw-h">
      <div class="pg-row-between">
        <h2 id="sw-h">Skill Workshop</h2>
        <div class="pg-actions">
          <${PickButton}
            label="Agent"
            title="Whose skills?"
            items=${agentItems(agents)}
            value=${agentId}
            onPick=${setSelected}
          />
          <button type="button" class="btn small" disabled=${!!action.busy} onClick=${checkUpdates}>
            Check updates
          </button>
          <button type="button" class="btn small" disabled=${!!action.busy} onClick=${archiveStale}>
            Archive stale (>30d)
          </button>
        </div>
      </div>
      <p class="meta">
        ${workshop
          ? `Total: ${totalCount} · Active: ${activeCount} · Drafts: ${draftCount} · Archived: ${archivedCount} · Stale (>30d unpinned): ${stale.length}`
          : 'Checking skill health…'}
      </p>
      ${proposals.length > 0 &&
      html`<ul class="list">
        ${proposals.slice(0, 6).map(
          (p) =>
            html`<li key=${p.name} class="panel pg-row-between">
              <span><strong>${p.name}</strong> <span class="meta">${p.description || ''}</span></span>
              <div class="pg-actions">
                <button type="button" class="btn small" disabled=${!!action.busy} onClick=${() => evalSkill(p.name)}>
                  Evaluate
                </button>
                <span class="badge warn">Draft</span>
              </div>
            </li>`
        )}
      </ul>`}
      ${evalResult &&
      html`<div class="panel stack">
        <div class="pg-row-between">
          <strong>Skill Eval: ${evalResult.skill}</strong>
          <span class=${'badge' + (evalResult.pass ? '' : ' warn')}>
            Grade ${evalResult.grade} · ${evalResult.score}/100
          </span>
        </div>
        ${Array.isArray(evalResult.suggestions) &&
        evalResult.suggestions.length > 0 &&
        html`<ul class="list">
          ${evalResult.suggestions.map((s, idx) => html`<li key=${idx} class="meta">• ${s}</li>`)}
        </ul>`}
      </div>`}
      ${stale.length > 0 &&
      html`<ul class="list">
        ${stale.slice(0, 6).map(
          (s) =>
            html`<li key=${s.name} class="panel pg-row-between">
              <span><strong>${s.name}</strong> <span class="meta">Unused >30d</span></span>
              <span class="badge">Stale</span>
            </li>`
        )}
      </ul>`}
      ${Array.isArray(updates) &&
      updates.length > 0 &&
      html`<ul class="list">
        ${updates.map(
          (u) =>
            html`<li key=${u.name} class="panel pg-row-between">
              <span><strong>${u.name}</strong> <span class="meta mono">${u.sourceUrl || ''}</span></span>
              <span class=${'badge' + (u.hasUpdate ? ' warn' : '')}
                >${u.hasUpdate ? 'Update available' : 'Up to date'}</span
              >
            </li>`
        )}
      </ul>`}
      <form class="stack" onSubmit=${runSkillScan}>
        <div class="pg-row-between">
          <strong>Static Skill Security Scanner</strong>
          <button type="submit" class="btn small" disabled=${!!action.busy || !scanText.trim()}>Scan markdown</button>
        </div>
        <textarea
          rows="2"
          aria-label="Paste SKILL.md content to scan for threats"
          placeholder="Paste SKILL.md content to check for prompt injection, curl|sh, bidi unicode, or cred exfil…"
          value=${scanText}
          onInput=${(e) => setScanText(e.currentTarget.value)}
        ></textarea>
        ${scanResult &&
        html`<p class="meta">
          Risk: <strong>${scanResult.risk}</strong> ·
          ${scanResult.safe ? 'Safe' : `${scanResult.findings?.length ?? 0} finding(s)`}
          ${scanResult.findings?.length ? ` — ${scanResult.findings.map((f) => f.code).join(', ')}` : ''}
        </p>`}
      </form>
    </section>`;
}
