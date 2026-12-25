/**
 * @fileoverview Usage page: limits that are left, quota floors, and token and cost statistics.
 */
import { html, useEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api, errorText } from '../api.js';
import {
  ActionStatus,
  Empty,
  LoadStatus,
  PageHead,
  SegmentedUsageBar,
  actionRequest,
  segmentsForWindow,
  usePageAction,
} from '../page-controls.js';
import { BASE, link } from '../router.js';
import { reloadOn } from '../events.js';
import { SettingList, SettingRow, SettingSection, State } from '../settings-ui.js';
import { ago, data, useApi } from './shared.js';
import { clockOpts } from '../appearance.js';
import { IdleQuotaAlertsBanner } from './activity.js';

/** Settings → Model priority: when work moves on to the next model, and the models resting now. */
export function QuotaFloors() {
  const [q, reload] = useApi('api/agents/quota');
  const [usageRes] = useApi('api/agents/usage');
  const usage = Array.isArray(usageRes) ? usageRes : [];
  const action = usePageAction();
  if (!q || q.error) return html`<${LoadStatus} value=${q} />`;
  const put = (body) =>
    action.run('Saving…', async () => {
      await actionRequest(
        'api/agents/quota',
        { method: 'PUT', body },
        'Enter a percentage from 0 to 100 and try again.'
      );
      await reload();
      return 'Saved.';
    });
  const setSource = (src, v) => {
    const sources = { ...q.sources };
    if (v === '') delete sources[src];
    else sources[src] = { minRemainingPct: Number(v) };
    put({ sources });
  };
  const resting = Object.entries(q.bench).filter(([, b]) => b.until > Date.now());
  const pct = (props) =>
    html`<span class="st-pct inline-row"
      ><input type="number" min="0" max="100" disabled=${!!action.busy} ...${props} /> %</span
    >`;
  return html`<${SettingSection} title="When to switch">
    <${SettingList}>
      <${SettingRow}
        title="Move on when a plan runs low"
        text="Agents go to the next model on the list when less than this is left."
      >
        ${pct({
          'aria-label': 'Move on when less than this percentage is left',
          step: 'any',
          required: true,
          value: q.minRemainingPct,
          onChange: (e) => e.currentTarget.reportValidity() && put({ minRemainingPct: e.currentTarget.valueAsNumber }),
        })}
      <//>
      ${resting.map(
        ([k, b]) =>
          html`<${SettingRow}
            key=${k}
            title=${k.split('#').pop()}
            state=${html`<${State} tone="warn">Resting<//>`}
            text=${`Not used until ${new Date(b.until).toLocaleString()}: ${b.reason.replace(/\s+/g, ' ').trim()}`}
          >
            <button class="btn small" disabled=${!!action.busy} onClick=${() => put({ unbench: [k] })}>
              Use again
            </button>
          <//>`
      )}
    <//>
    ${usage.length > 0 &&
    html`<details class="st-more">
      <summary>Different limit per plan</summary>
      <${SettingList}>
        ${usage.map(
          (u) =>
            html`<${SettingRow} key=${u.source} title=${u.label}>
              ${pct({
                'aria-label': `Limit for ${u.label}`,
                placeholder: String(q.minRemainingPct),
                value: q.sources[u.source]?.minRemainingPct ?? '',
                onChange: (e) => e.currentTarget.reportValidity() && setSource(u.source, e.currentTarget.value),
              })}
            <//>`
        )}
      <//>
    </details>`}
    <${ActionStatus} action=${action} />
  <//>`;
}

/** Settings → Model Providers: the balance of ConclaveHub Credits, once a key is set. */
export function CreditsBalance() {
  const [c] = useApi('api/credits/balance');
  if (!c || c.error || !c.configured) return null;
  return html`<${SettingList}>
    <${SettingRow}
      title="ConclaveHub Credits"
      state=${html`<${State} tone=${c.reachable ? 'good' : 'bad'}>${c.reachable ? 'Connected' : 'Not reachable'}<//>`}
      text=${c.reachable
        ? [c.plan, c.limitUsd !== null && `Spend cap $${c.limitUsd.toFixed(2)}`].filter(Boolean).join(' · ') ||
          'Balance left on your key.'
        : c.error}
    >
      ${c.reachable && c.balanceUsd !== null && html`<span class="pg-big">$${c.balanceUsd.toFixed(2)}</span>`}
      ${c.topUpUrl && html`<a class="btn small" href=${c.topUpUrl} target="_blank" rel="noopener">Top up</a>`}
    <//>
  <//>`;
}

/** Format large token counts concisely in K / M / B so bar rows stay compact. */
function fmtCompactTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(1).replace(/\.0$/, '')}B`;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(v >= 100_000 ? 0 : 1).replace(/\.0$/, '')}K`;
  return String(Math.round(v));
}

/** One coding agent's plan: shows individual 5-hour, weekly, monthly & model-group windows when available. */
function cleanProviderLabel(label) {
  return String(label || '')
    .replace('OpenRouter (free models)', 'OpenRouter Free')
    .replace('OpenCode Zen (free models)', 'OpenCode Zen');
}

function LimitCard({ u }) {
  const label = cleanProviderLabel(u.label);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  const benched = u.benchedUntil && u.benchedUntil > now;
  if (u.tier === 'local') {
    const up = u.remainingPct > 0;
    return html`<li class="pg-card pg-limit">
      <div class="pg-limit-top">
        <strong class="grow">${label}</strong>
        <span class="badge">Local</span>
        <span class=${'pg-state ' + (up ? 'up' : 'down')}>${up ? 'Running' : 'Not reachable'}</span>
      </div>
      <span class="meta">On this computer, no plan limit.${up ? '' : ' Start the model server to use it.'}</span>
    </li>`;
  }
  const fmtReset = (ts) => {
    if (!ts) return '';
    const diff = ts - now;
    let rel = '';
    if (diff > 60_000) {
      const mins = Math.floor(diff / 60_000);
      const days = Math.floor(mins / 1440);
      const hrs = Math.floor((mins % 1440) / 60);
      rel = days > 0 ? (hrs > 0 ? `${days}d ${hrs}h` : `${days}d`) : hrs > 0 ? `${hrs}h ${mins % 60}m` : `${mins}m`;
    } else if (diff > 1000) {
      rel = `${Math.ceil(diff / 1000)}s`;
    }
    const local = new Date(ts).toLocaleString([], {
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      ...clockOpts(),
    });
    return rel ? `resets in ${rel} (${local})` : `resets ${local}`;
  };
  if (u.tier === 'api' || u.tier === 'free') {
    const up = u.remainingPct === undefined ? true : u.remainingPct > 0;
    const badgeLabel = u.tier === 'free' ? 'Free API' : 'API';
    const windows = Array.isArray(u.windows) && u.windows.length > 0 ? u.windows : null;
    const noQuotaApi = !windows && (u.source === 'gemini' || u.source === 'nvidia');
    const pct = noQuotaApi || u.remainingPct === undefined ? null : Math.round(u.remainingPct);
    const noteText =
      noQuotaApi && up
        ? 'Quota not exposed by API — auto-rotates on 429'
        : u.note || (pct !== null ? `${pct}% remaining` : 'Configured');
    return html`<li class="pg-card pg-limit stack">
      <div class="pg-limit-top">
        <strong class="grow">${label}</strong>
        <span class="badge">${badgeLabel}</span>
        ${benched && html`<span class="badge warn">Benched</span>`}
        <span class=${'pg-state ' + (up && !benched ? 'up' : 'down')}>
          ${benched ? 'Benched' : up ? 'Ready' : 'Limit / Offline'}
        </span>
        ${pct !== null && html`<span class="pg-big">${pct}%</span>`}
      </div>
      ${windows
        ? html`<div class="limit-windows">
            ${windows.map((w) => {
              const wp = Math.round(w.remainingPct);
              return html`<div key=${w.id} class="limit-win-row">
                <div class="limit-win-head">
                  <span class="limit-win-label"><span>${w.label}</span></span>
                  <span class="mono">
                    <strong>${wp}%</strong> left${w.resetsAt ? ` · ${fmtReset(w.resetsAt)}` : ''}
                  </span>
                </div>
                <${SegmentedUsageBar} pct=${wp} segments=${segmentsForWindow(w)} />
              </div>`;
            })}
          </div>`
        : pct !== null &&
          html`<div class="limit-win-bar" aria-hidden="true">
            <span
              class=${pct < 15 ? 'low' : pct < 35 ? 'warn' : ''}
              style=${{ width: `${Math.max(0, Math.min(100, pct))}%` }}
            ></span>
          </div>`}
      <span class="meta">${noteText}</span>
    </li>`;
  }
  const pct = u.remainingPct === undefined ? null : Math.round(u.remainingPct);
  const windows = Array.isArray(u.windows) && u.windows.length > 0 ? u.windows : null;
  return html`<li class="pg-card pg-limit stack">
    <div class="pg-limit-top">
      <strong class="grow">${u.label}</strong>
      ${u.probing && html`<span class="badge">Checking…</span>`}
      ${benched && html`<span class="badge warn">Benched</span>`}
      ${!(u.probing && pct === null) && html`<span class="pg-big">${pct === null ? '—' : `${pct}%`}</span>`}
    </div>
    ${windows
      ? html`<div class="limit-windows">
          ${windows.map((w) => {
            const wp = Math.round(w.remainingPct);
            return html`<div key=${w.id} class="limit-win-row">
              <div class="limit-win-head">
                <span class="limit-win-label">
                  ${w.group && html`<span class="badge">${w.group}</span>`}
                  <span>${w.label}</span>
                </span>
                <span class="mono">
                  <strong>${wp}%</strong> left${w.resetsAt ? ` · ${fmtReset(w.resetsAt)}` : ''}
                </span>
              </div>
              <${SegmentedUsageBar} pct=${wp} segments=${segmentsForWindow(w)} />
            </div>`;
          })}
        </div>`
      : u.probing && pct === null
        ? html`<div class="stack" aria-busy="true">
            <span class="skeleton-line w-60"></span>
            <span class="skeleton-line w-90"></span>
          </div>`
        : html`<span class="pg-meter wide" aria-hidden="true"
              ><span style=${{ width: (pct ?? 0) + '%' }} class=${pct !== null && pct < 20 ? 'low' : ''}></span
            ></span>
            <span class="meta"
              >${pct === null ? 'No reading' : `${pct}% left`}${u.resetsAt ? ` · ${fmtReset(u.resetsAt)}` : ''}${u.note
                ? ` · ${u.note}`
                : ''}</span
            >`}
    ${windows && u.note && html`<span class="meta">${u.note}</span>`}
  </li>`;
}

const US_PERIODS = [
  ['today', 'Today'],
  ['24h', '24h'],
  ['7d', '7D'],
  ['30d', '30D'],
  ['60d', '60D'],
  ['all', 'All'],
];

const US_METRICS = [
  ['tokens', 'Tokens'],
  ['requests', 'Requests'],
  ['cost', 'Cost'],
];

const US_TABLES = [
  ['models', 'Model'],
  ['agents', 'Agent'],
  ['workspaces', 'Workspace'],
];

const usCost = (n) =>
  n === null
    ? 'No price'
    : n > 0 && n < 0.01
      ? '<$0.01'
      : `$${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const usTotal = (r) => r.input + r.cached + r.output;

/** Usage over time for the agents' coding CLIs that report dated tokens (see src/agents/usage-stats.ts). */
function UsageStatsSection() {
  const [period, setPeriod] = useState('7d');
  const [metric, setMetric] = useState('tokens');
  const [by, setBy] = useState('models');
  const [sort, setSort] = useState({ key: 'requests', dir: -1 });
  const [stats, setStats] = useState(null);
  const [pick, setPick] = useState(null);
  const seq = useRef(0);
  const load = async () => {
    const n = ++seq.current;
    const r = await api(`api/agents/usage/stats?period=${period}&tz=${new Date().getTimezoneOffset()}`);
    if (n !== seq.current) return;
    setStats(r.ok && r.json?.success !== false ? data(r) : { error: errorText(r, 'Could not load usage statistics.') });
  };
  useEffect(() => {
    setStats(null);
    setPick(null);
    load();
  }, [period]);
  useEffect(() => reloadOn(['agent:usage', 'agent:task'], load), [period]);

  const ok = stats && !stats.error;
  const t = ok ? stats.totals : null;
  // Fill the buckets that had no use, so a quiet day shows as a gap, not as a missing bar.
  const bars = (() => {
    if (!ok) return [];
    const have = new Map(stats.series.map((s) => [s.t, s]));
    const step = stats.bucket === 'hour' ? 3_600_000 : stats.bucket === 'day' ? 86_400_000 : 0;
    if (!step || !stats.series.length) return stats.series;
    const off = new Date().getTimezoneOffset() * 60_000;
    const first = Math.floor(((stats.since || stats.series[0].t) - off) / step) * step + off;
    const out = [];
    for (let at = first; at <= stats.until; at += step)
      out.push(have.get(at) ?? { t: at, requests: 0, tokens: 0, cost: 0 });
    return out;
  })();
  const value = (b) => b[metric];
  const fmtValue = (n) =>
    metric === 'cost' ? usCost(n) : metric === 'tokens' ? fmtCompactTokens(n) : n.toLocaleString();
  const peak = Math.max(1e-9, ...bars.map(value));
  const when = (at) =>
    new Date(at).toLocaleString(
      [],
      stats.bucket === 'hour'
        ? { month: 'short', day: 'numeric', hour: 'numeric' }
        : stats.bucket === 'month'
          ? { month: 'short', year: 'numeric' }
          : { month: 'short', day: 'numeric' }
    );
  const unit = { tokens: 'tokens', requests: 'requests', cost: 'estimated cost' }[metric];
  const readout =
    pick !== null && bars[pick]
      ? `${when(bars[pick].t)}: ${fmtValue(value(bars[pick]))} ${metric === 'cost' ? '' : unit}`
      : '';
  const onKey = (e) => {
    if (!bars.length || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const cur = pick ?? bars.length - 1;
    setPick(
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? bars.length - 1
          : Math.min(bars.length - 1, Math.max(0, cur + (e.key === 'ArrowRight' ? 1 : -1)))
    );
  };
  const onMove = (e) => {
    const box = e.currentTarget.getBoundingClientRect();
    setPick(Math.min(bars.length - 1, Math.max(0, Math.floor(((e.clientX - box.left) / box.width) * bars.length))));
  };

  const rows = ok
    ? [...stats[by]].sort((a, b) => {
        const k = sort.key;
        const v = (r) => (k === 'label' ? r.label.toLowerCase() : k === 'cost' ? (r.cost ?? -1) : r[k]);
        return v(a) < v(b) ? -sort.dir : v(a) > v(b) ? sort.dir : 0;
      })
    : [];
  const head = (key, text, num = true) =>
    html`<th
      class=${num ? 'num' : ''}
      aria-sort=${sort.key === key ? (sort.dir > 0 ? 'ascending' : 'descending') : 'none'}
    >
      <button
        type="button"
        class="us-sort"
        onClick=${() => setSort({ key, dir: sort.key === key ? -sort.dir : key === 'label' ? 1 : -1 })}
      >
        ${text}${sort.key === key ? (sort.dir > 0 ? ' ▲' : ' ▼') : ''}
      </button>
    </th>`;
  const barList = (list, empty) =>
    list.length
      ? html`<div class="pg-bars">
          ${list.slice(0, 8).map(
            (r) =>
              html`<div
                key=${r.key}
                class="pg-bar-row us-bar-row"
                title=${`${r.label}: ${usTotal(r).toLocaleString()} tokens, ${r.requests.toLocaleString()} requests`}
              >
                <span class="trunc">${r.label}</span>
                <span class="pg-meter wide" aria-hidden="true"
                  ><span style=${{ width: (usTotal(r) / usTotal(list[0])) * 100 + '%' }}></span
                ></span>
                <span class="meta">${fmtCompactTokens(usTotal(r))}</span>
              </div>`
          )}
        </div>`
      : html`<p class="pg-none">${empty}</p>`;
  const kpi = (name, val, sub) =>
    html`<div class="pg-box us-kpi">
      <span class="meta">${name}</span><strong class="pg-big">${val}</strong>${sub &&
      html`<span class="meta">${sub}</span>`}
    </div>`;

  return html`<section class="pg-sec us-stats" aria-labelledby="us-stats">
    <div class="row-head">
      <h2 id="us-stats">Usage statistics</h2>
      <span class="spacer"></span>
      <div class="pg-chips" role="group" aria-label="Period">
        ${US_PERIODS.map(
          ([k, name]) =>
            html`<button
              key=${k}
              type="button"
              class=${k === period ? 'on' : ''}
              aria-pressed=${k === period}
              onClick=${() => setPeriod(k)}
            >
              ${name}
            </button>`
        )}
      </div>
    </div>
    <p class="meta">
      Tokens your ConclaveHub agents used, read from their coding CLIs on this computer. Nothing you wrote is stored or
      sent anywhere.
    </p>
    ${stats === null
      ? html`<p class="hint pg-loading-row" role="status">Loading…</p>`
      : stats.error
        ? html`<p class="error" role="alert">
            ${stats.error} <button type="button" class="btn small" onClick=${load}>Try again</button>
          </p>`
        : html`<div class="us-kpis">
              ${kpi('Requests', t.requests.toLocaleString())}
              ${kpi('Input tokens', fmtCompactTokens(t.input), 'Not read from cache')}
              ${kpi('Cached tokens', fmtCompactTokens(t.cached), 'Read from cache')}
              ${kpi('Output tokens', fmtCompactTokens(t.output))}
              ${kpi(
                'Estimated cost',
                usCost(t.requests ? t.cost : 0),
                t.requests && t.unpriced
                  ? `Estimated, not actual billing. ${t.unpriced === t.requests ? 'No price for these models.' : `${t.unpriced.toLocaleString()} of ${t.requests.toLocaleString()} requests have no price, so this total is low.`}`
                  : 'Estimated, not actual billing'
              )}
            </div>
            ${t.requests === 0
              ? html`<${Empty} title="No usage in this period">
                  Usage shows up once your agents run Claude Code or Codex sessions. Try a longer period.
                <//>`
              : html`<div class="pg-box us-chart-box">
                    <div class="row-head">
                      <h3>Over time</h3>
                      <span class="spacer"></span>
                      <div class="pg-chips" role="group" aria-label="Chart shows">
                        ${US_METRICS.map(
                          ([k, name]) =>
                            html`<button
                              key=${k}
                              type="button"
                              class=${k === metric ? 'on' : ''}
                              aria-pressed=${k === metric}
                              onClick=${() => setMetric(k)}
                            >
                              ${name}
                            </button>`
                        )}
                      </div>
                    </div>
                    <p class="meta us-readout" aria-live="polite">
                      ${readout || 'Point at the chart, or focus it and use the arrow keys, to read a bar.'}
                    </p>
                    <div
                      class="us-chart"
                      tabindex="0"
                      role="group"
                      aria-label=${`${unit} over time, ${bars.length} bars. Use the left and right arrow keys to read each one.`}
                      onKeyDown=${onKey}
                      onMouseMove=${onMove}
                      onMouseLeave=${() => setPick(null)}
                      onBlur=${() => setPick(null)}
                    >
                      <svg
                        viewBox=${`0 0 ${bars.length * 10} 100`}
                        preserveAspectRatio="none"
                        aria-hidden="true"
                        focusable="false"
                      >
                        ${bars.map(
                          (b, i) =>
                            html`<rect
                              key=${b.t}
                              class=${i === pick ? 'on' : ''}
                              x=${i * 10 + 1.5}
                              width="7"
                              y=${100 - Math.max(value(b) > 0 ? 1.5 : 0, (value(b) / peak) * 100)}
                              height=${Math.max(value(b) > 0 ? 1.5 : 0, (value(b) / peak) * 100)}
                            />`
                        )}
                      </svg>
                    </div>
                    <div class="us-axis meta" aria-hidden="true">
                      <span>${when(bars[0].t)}</span><span>${when(bars[bars.length - 1].t)}</span>
                    </div>
                  </div>
                  <div class="pg-cols">
                    <section class="pg-box" aria-labelledby="us-prov">
                      <h3 id="us-prov">By provider</h3>
                      ${barList(stats.providers, 'No provider usage.')}
                    </section>
                    <section class="pg-box" aria-labelledby="us-top">
                      <h3 id="us-top">Top models</h3>
                      ${barList(stats.models, 'No model usage.')}
                    </section>
                  </div>
                  <div class="pg-box">
                    <div class="row-head">
                      <h3>Breakdown</h3>
                      <span class="spacer"></span>
                      <div class="pg-chips" role="group" aria-label="Break down by">
                        ${US_TABLES.map(
                          ([k, name]) =>
                            html`<button
                              key=${k}
                              type="button"
                              class=${k === by ? 'on' : ''}
                              aria-pressed=${k === by}
                              onClick=${() => setBy(k)}
                            >
                              ${name}
                            </button>`
                        )}
                      </div>
                    </div>
                    <div class="pg-table-wrap">
                      <table class="pg-data-table us-table" aria-label=${`Usage by ${by.slice(0, -1)}`}>
                        <thead>
                          <tr>
                            ${head('label', US_TABLES.find(([k]) => k === by)[1], false)}
                            ${head('requests', 'Requests')} ${head('input', 'Input')} ${head('cached', 'Cached')}
                            ${head('output', 'Output')} ${head('cost', 'Est. cost')}
                          </tr>
                        </thead>
                        <tbody>
                          ${rows.map(
                            (r) =>
                              html`<tr key=${r.key}>
                                <td class="trunc" title=${r.label}>${r.label}</td>
                                <td class="num">${r.requests.toLocaleString()}</td>
                                <td class="num">${fmtCompactTokens(r.input)}</td>
                                <td class="num">${fmtCompactTokens(r.cached)}</td>
                                <td class="num">${fmtCompactTokens(r.output)}</td>
                                <td
                                  class="num"
                                  title=${r.unpriced && r.cost !== null ? `${r.unpriced} requests have no price` : ''}
                                >
                                  ${usCost(r.cost)}${r.unpriced && r.cost !== null ? '*' : ''}
                                </td>
                              </tr>`
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>`}
            ${stats.notReported.length > 0 &&
            html`<div class="pg-box us-notrep">
              <h3>Not reported</h3>
              <p class="meta">
                These coding agents keep no usage numbers ConclaveHub can match to your agents, so they are not in the
                totals above (they are not
                zero):${' '}${stats.notReported
                  .map((n) => `${n.label} (${n.sessions} session${n.sessions === 1 ? '' : 's'})`)
                  .join(', ')}.
              </p>
            </div>`}
            <p class="meta">
              Cost uses Anthropic's published Claude API prices. Models without a listed price show "No price", and a *
              means part of that row has none.
            </p>`}
  </section>`;
}

export function UsagePage() {
  const [usage, reload] = useApi('api/agents/usage');
  const [overview, reloadOverview] = useApi('api/agents/usage/overview');
  const [ratingsData, reloadRatings] = useApi('api/agents/ratings');
  const [tasks] = useApi('api/tasks');
  const [updatedAt, setUpdatedAt] = useState(null);
  const [now, setNow] = useState(() => Date.now());
  const lastSyncRef = useRef(0);
  useEffect(() => {
    if (usage && !updatedAt) setUpdatedAt(Date.now());
  }, [usage]);
  useEffect(() => {
    if (!updatedAt) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(t);
  }, [updatedAt]);
  useEffect(() => {
    const syncLive = async (force = false) => {
      if (document.visibilityState !== 'visible') return;
      if (!force && Date.now() - lastSyncRef.current < 15_000) return;
      lastSyncRef.current = Date.now();
      await api('api/agents/usage/refresh', { method: 'POST', body: {} }).catch(() => null);
      await Promise.all([reload(), reloadOverview()]);
      setUpdatedAt(Date.now());
      window.dispatchEvent(new Event('conclavehub:usage-changed'));
    };
    const onFocus = () => void syncLive(false);
    const offSse = reloadOn(['agent:usage', 'agent:task'], () => {
      void Promise.all([reload(), reloadOverview()]);
      setUpdatedAt(Date.now());
    });
    const t = setInterval(() => void syncLive(true), 60_000);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      clearInterval(t);
      offSse();
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, []);
  const action = usePageAction();
  const refresh = () =>
    action.run('Reading…', async () => {
      lastSyncRef.current = Date.now();
      await actionRequest(
        'api/agents/usage/refresh',
        { method: 'POST', body: { force: true } },
        'Select Read again to retry.'
      );
      await reloadOverview();
      await reloadRatings();
      if (!(await reload())) throw new Error('Could not read plan limits. Select Read again to retry.');
      setUpdatedAt(Date.now());
      window.dispatchEvent(new Event('conclavehub:usage-changed'));
      return 'Plan limits refreshed.';
    });
  const reroutes = (Array.isArray(tasks) ? tasks : []).filter((t) => /reroute/i.test(t.reason ?? '')).slice(0, 15);
  const harnessSubs = Array.isArray(usage) ? usage.filter((u) => u.tier === 'subscription') : [];
  const modelProviders = Array.isArray(usage) ? usage.filter((u) => u.tier !== 'subscription') : [];
  const formatAgo = (ts) => {
    if (!ts) return '';
    const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
    if (diffSec < 5) return 'just now';
    if (diffSec < 60) return `${diffSec}s ago`;
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
    return `${Math.floor(diffSec / 86400)}d ago`;
  };
  const updatedText = updatedAt ? formatAgo(updatedAt) : '';
  const exactUpdated = updatedAt ? new Date(updatedAt).toLocaleTimeString() : '';
  return html`<main class="page wide">
    <${PageHead}
      title="Usage"
      lead="Harness subscriptions (5h/weekly CLI limits) and Model Providers (API keys, free cloud tiers, and local servers)."
    >
      <div class="refresh-row">
        ${updatedText &&
        html`<span class="meta refresh-updated" title=${exactUpdated}>Last updated ${updatedText}</span>`}
        <button
          type="button"
          class=${'btn refresh-btn inline-row' + (action.busy ? ' is-spinning' : '')}
          disabled=${!!action.busy}
          onClick=${refresh}
        >
          <svg
            viewBox="0 0 24 24"
            width="14"
            height="14"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            aria-hidden="true"
          >
            <path d="M21 12a9 9 0 1 1-2.64-6.36" stroke-linecap="round" />
            <path d="M21 3v6h-6" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          <span>${action.busy || 'Refresh'}</span>
        </button>
      </div>
    <//>
    <${ActionStatus} action=${action} />
    <${IdleQuotaAlertsBanner} overview=${overview} reloadOverview=${reloadOverview} />
    <section class="pg-sec" aria-labelledby="us-lim">
      <h2 id="us-lim">Harness Subscriptions (Coding CLIs)</h2>
      <${LoadStatus} value=${usage} />
      ${usage === null &&
      html`<div class="pg-grid-2 fill-last" aria-busy="true" aria-label="Loading usage">
        ${[0, 1, 2, 3].map(
          (i) =>
            html`<div key=${i} class="skeleton-card">
              <div class="skeleton-row">
                <span class="skeleton-line w-60"></span>
                <span class="skeleton-pill"></span>
              </div>
              <span class="skeleton-line w-40"></span>
              <span class="skeleton-line w-90"></span>
            </div>`
        )}
      </div>`}
      ${Array.isArray(usage) &&
      (harnessSubs.length
        ? html`<ul class="pg-grid-2 fill-last plain">
            ${harnessSubs.map((u) => html`<${LimitCard} key=${u.source} u=${u} />`)}
          </ul>`
        : html`<p class="pg-none">
            No subscription CLI readings yet. Sign in to a coding CLI in
            <a href=${BASE + 'settings?tab=Coding+CLIs'} onClick=${link('/settings?tab=Coding+CLIs')}>
              Settings → Coding CLIs</a
            >
            and click Refresh.
          </p>`)}
    </section>
    <section class="pg-sec" aria-labelledby="us-prov">
      <div class="row-head">
        <h2 id="us-prov">Model Providers (API & Local)</h2>
        <span class="spacer"></span>
        <a
          class="btn small"
          href=${BASE + 'settings?tab=Model+Providers'}
          onClick=${link('/settings?tab=Model+Providers')}
        >
          Manage Model Providers
        </a>
      </div>
      ${Array.isArray(usage) &&
      (modelProviders.length
        ? html`<ul class="pg-grid-2 fill-last plain">
            ${modelProviders.map((u) => html`<${LimitCard} key=${u.source} u=${u} />`)}
          </ul>`
        : html`<p class="pg-none">
            No API or local Model Providers configured yet. Add OpenRouter, NVIDIA, Groq, Ollama, or custom API keys in
            Settings → Model Providers.
          </p>`)}
    </section>
    <${UsageStatsSection} />
    ${reroutes.length > 0 &&
    html`<section class="pg-sec" aria-labelledby="us-rr">
      <h2 id="us-rr">Work that switched model</h2>
      <p class="meta">These tasks moved to the next model because the first one ran out or failed.</p>
      <ul class="pg-feed-cards">
        ${reroutes.map(
          (t) =>
            html`<li key=${t.id}>
              <span>${t.title}</span><span class="meta">${t.reason} · ${ago(t.updatedAt)}</span>
            </li>`
        )}
      </ul>
    </section>`}
    ${ratingsData?.summary?.totalRated > 0 &&
    html`<section class="pg-sec" aria-labelledby="us-qual">
      <div class="row-head">
        <h2 id="us-qual">Your 👍 and 👎 on answers</h2>
        <span class="spacer"></span>
        <button
          type="button"
          class="btn small"
          onClick=${async () => {
            const r = await api('api/agents/ratings/export');
            const payload = data(r);
            if (!payload) return;
            const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `conclavehub-ratings-${new Date().toISOString().slice(0, 10)}.json`;
            a.click();
            URL.revokeObjectURL(url);
          }}
        >
          Export JSON
        </button>
      </div>
      <p class="meta">How often you liked each model's answers in chat. Kept on this computer.</p>
      <div class="pg-box stack">
        <div class="row-head">
          <span class="pg-big">${ratingsData.summary.upRatePct}% 👍</span>
          <span class="meta">
            ${ratingsData.summary.up} up · ${ratingsData.summary.down} down
            ${ratingsData.summary.costPerUpUsd !== null
              ? ` · $${ratingsData.summary.costPerUpUsd.toFixed(4)} / 👍`
              : ''}
          </span>
        </div>
        ${ratingsData.summary.byModel.length > 0 &&
        html`<div class="pg-bars">
          ${ratingsData.summary.byModel.map(
            (m) =>
              html`<div key=${m.key} class="pg-bar-row">
                <span>${m.key}</span>
                <span class="pg-meter wide" aria-hidden="true"
                  ><span style=${{ width: m.upRatePct + '%' }}></span
                ></span>
                <span class="meta">${m.upRatePct}% (${m.up}/${m.total})</span>
              </div>`
          )}
        </div>`}
      </div>
    </section>`}
  </main>`;
}
