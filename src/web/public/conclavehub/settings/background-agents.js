/**
 * @fileoverview Background agents (daemons): what runs on its own, with which model, and since when.
 */
import { html, useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api } from '../api.js';
import { ActionStatus, LoadStatus, actionRequest, usePageAction } from '../page-controls.js';
import { Pager, SettingList, SettingRow, SettingSection, Sheet, State, Toggle } from '../settings-ui.js';
import { enc, unwrap, useFetch } from './shared.js';
import { HISTORY_PAGE } from './automations.js';
import { useLive } from '../pages/shared.js';

const DAEMON_META = [
  {
    id: 'dreaming',
    title: 'Tidy up memory',
    desc: 'Agents sort what they learned and keep what matters.',
    hasAgent: true,
    options: true,
  },
  {
    id: 'curator',
    title: 'Tidy up skills',
    desc: 'Merges double skills and puts unused ones away.',
    hasAgent: true,
    options: true,
  },
  {
    id: 'heartbeat',
    title: 'Look for stuck work',
    desc: 'Finds failed tasks and questions that wait for you.',
    options: true,
  },
  {
    id: 'usageMonitor',
    title: 'Keep usage up to date',
    desc: 'Reads how much of each plan is left, every 10 minutes.',
  },
  {
    id: 'quotaFailover',
    title: 'Switch model when one runs out',
    desc: 'Moves agents to the next model in Model priority.',
  },
];

const DAEMON_CLI_FALLBACK = [
  { id: 'claude', name: 'Claude Code', installed: true },
  { id: 'codex', name: 'Codex', installed: true },
  { id: 'antigravity', name: 'Antigravity', installed: true },
  { id: 'opencode', name: 'OpenCode', installed: true },
  { id: 'copilot', name: 'GitHub Copilot', installed: false },
];

const daemonModelsCache = new Map();

const RUN_STATE = {
  success: ['good', 'Done'],
  prompt_sent: ['good', 'Started'],
  session_started: ['good', 'Started'],
  created: ['off', 'Starting'],
  failed: ['bad', 'Failed'],
  skipped: ['off', 'Skipped'],
};

const runState = (status) => {
  const [tone, text] = RUN_STATE[status] ?? ['off', status || 'Done'];
  return html`<${State} tone=${tone}>${text}<//>`;
};

function groupDaemonModels(models) {
  const groups = new Map();
  for (const m of models) {
    const key = m.group || '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(m);
  }
  return [...groups.entries()];
}

function DaemonModelPicker({
  idPrefix,
  cliValue,
  modelValue,
  onCliChange,
  onModelChange,
  cliOptions,
  discoveredMap,
  onRefreshModels,
  refreshing,
  disabled,
  leadingField = null,
}) {
  const info = cliValue ? discoveredMap[cliValue] : null;
  const models = Array.isArray(info?.models) ? info.models : [];
  const grouped = groupDaemonModels(models);
  const curModel = (modelValue || '').trim();
  const loading = Boolean(cliValue) && !info;
  const isKnown = !curModel || loading || models.some((m) => m.id === curModel);
  const [customMode, setCustomMode] = useState(false);
  const showCustom = Boolean(cliValue) && (customMode || (!loading && !isKnown));
  const selectVal = showCustom ? '__custom__' : curModel;

  return html`<div class="pg-form-grid">
    ${leadingField}
    <div class=${leadingField ? 'field' : 'field pg-col-full'}>
      <label for=${`${idPrefix}-cli`}>Run it with</label>
      <select
        id=${`${idPrefix}-cli`}
        disabled=${disabled}
        value=${cliValue}
        onChange=${(e) => {
          setCustomMode(false);
          onCliChange(e.currentTarget.value);
        }}
      >
        <option value="">Same as the agent uses</option>
        ${cliOptions.map(
          (c) =>
            html`<option key=${c.id} value=${c.id}>
              ${c.name || c.id}${c.installed === false ? ' (not installed)' : ''}
            </option>`
        )}
      </select>
    </div>
    <div class="field pg-col-full">
      <div class="pg-row-between">
        <label for=${`${idPrefix}-model`}>Model</label>
        ${cliValue &&
        html`<button
          type="button"
          class="btn small"
          disabled=${disabled || refreshing}
          onClick=${() => onRefreshModels(cliValue)}
        >
          ${refreshing ? 'Loading models…' : 'Refresh models'}
        </button>`}
      </div>
      ${!cliValue
        ? html`<input id=${`${idPrefix}-model`} class="mono" disabled=${true} value="Same as the agent uses" />`
        : html`<select
              id=${`${idPrefix}-model`}
              class="mono"
              disabled=${disabled}
              value=${selectVal}
              onChange=${(e) => {
                const v = e.currentTarget.value;
                if (v === '__custom__') {
                  setCustomMode(true);
                } else {
                  setCustomMode(false);
                  onModelChange(v);
                }
              }}
            >
              <option value="">${loading ? 'Loading models from CLI…' : 'CLI default model'}</option>
              ${grouped.map(([grp, list]) =>
                grp
                  ? html`<optgroup key=${grp} label=${grp}>
                      ${list.map((m) => html`<option key=${m.id} value=${m.id}>${m.label || m.id}</option>`)}
                    </optgroup>`
                  : list.map((m) => html`<option key=${m.id} value=${m.id}>${m.label || m.id}</option>`)
              )}
              <option value="__custom__">Custom model ID…</option>
            </select>
            ${showCustom &&
            html`<input
              class="mono"
              disabled=${disabled}
              placeholder="e.g. opencode/deepseek-v4.1-flash-free"
              value=${modelValue}
              onInput=${(e) => onModelChange(e.currentTarget.value)}
            />`}`}
    </div>
  </div>`;
}

export function CopyPathRow({ pathValue }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(pathValue);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      /* ignore */
    }
  };
  return html`<div class="code-copy-box">
    <code title=${pathValue}>${pathValue}</code>
    <button type="button" class="btn small" onClick=${copy}>${copied ? 'Copied' : 'Copy'}</button>
  </div>`;
}

export function BackgroundDaemonsSection({ cronRuns, jobNames }) {
  const [data, reload, loadErr] = useFetch('api/daemons?limit=60');
  useLive('api/daemons', () => reload(true), 30_000);
  const [clisRes] = useFetch('api/clis');
  const [agentsRes] = useFetch('api/agents');
  const action = usePageAction();

  // Form state synced from API
  const [dreamEnabled, setDreamEnabled] = useState(true);
  const [dreamMode, setDreamMode] = useState('llm');
  const [dreamHours, setDreamHours] = useState('24');
  const [dreamCli, setDreamCli] = useState('');
  const [dreamModel, setDreamModel] = useState('');

  const [curEnabled, setCurEnabled] = useState(true);
  const [curHours, setCurHours] = useState('24');
  const [curCli, setCurCli] = useState('');
  const [curModel, setCurModel] = useState('');

  const [hbEnabled, setHbEnabled] = useState(false);
  const [usageEnabled, setUsageEnabled] = useState(true);
  const [failoverEnabled, setFailoverEnabled] = useState(true);

  const [selectedAgent, setSelectedAgent] = useState('');
  const [hbMinutes, setHbMinutes] = useState('30');
  const [open, setOpen] = useState('');
  useEffect(() => void (open && action.clear()), [open]);
  const [runFilter, setRunFilter] = useState('main');
  const [page, setPage] = useState(0);
  const [discoveredMap, setDiscoveredMap] = useState(() => Object.fromEntries(daemonModelsCache.entries()));
  const [refreshingModels, setRefreshingModels] = useState(false);

  const agents = Array.isArray(agentsRes) ? agentsRes : [];
  const cliOptions = (() => {
    const raw = Array.isArray(clisRes) ? clisRes.filter((c) => c.kind === 'agent') : [];
    return raw.length ? raw : DAEMON_CLI_FALLBACK;
  })();

  useEffect(() => {
    if (!selectedAgent && agents.length > 0) setSelectedAgent(agents[0].id);
  }, [agentsRes]);

  useEffect(() => {
    if (!data?.config) return;
    const c = data.config;
    setDreamEnabled(c.dreaming?.enabled !== false);
    setDreamMode(c.dreaming?.mode === 'heuristic' ? 'heuristic' : 'llm');
    setDreamHours(String(c.dreaming?.intervalHours ?? 24));
    setDreamCli(c.dreaming?.cli ?? '');
    setDreamModel(c.dreaming?.model ?? '');

    setCurEnabled(c.curator?.enabled !== false);
    setCurHours(String(c.curator?.intervalHours ?? 24));
    setCurCli(c.curator?.cli ?? '');
    setCurModel(c.curator?.model ?? '');

    setUsageEnabled(c.usageMonitor?.enabled !== false);
    setFailoverEnabled(c.quotaFailover?.enabled !== false);
    if (data.heartbeat) {
      setHbEnabled(Boolean(data.heartbeat.enabled));
      setHbMinutes(String(data.heartbeat.intervalMinutes ?? 30));
    }
  }, [data]);

  const fetchModelsForCli = async (cliId, forceRefresh = false) => {
    if (!cliId) return;
    if (!forceRefresh && daemonModelsCache.has(cliId)) return;
    if (forceRefresh) setRefreshingModels(true);
    try {
      const q = `ids=${enc(cliId)}${forceRefresh ? '&refresh=1' : ''}`;
      const r = await api(`api/clis/models?${q}`);
      const payload = unwrap(r);
      if (payload && typeof payload === 'object') {
        for (const [k, v] of Object.entries(payload)) daemonModelsCache.set(k, v);
        setDiscoveredMap(Object.fromEntries(daemonModelsCache.entries()));
      }
    } finally {
      if (forceRefresh) setRefreshingModels(false);
    }
  };

  useEffect(() => {
    if (dreamCli) void fetchModelsForCli(dreamCli, false);
  }, [dreamCli]);

  useEffect(() => {
    if (curCli) void fetchModelsForCli(curCli, false);
  }, [curCli]);

  const hours = (v) => Math.max(1, Math.min(168, Number(v) || 24));
  const saveOptions = (e) => {
    e.preventDefault();
    void action
      .run('Saving…', async () => {
        if (open === 'heartbeat') {
          await actionRequest('api/heartbeat', {
            method: 'PUT',
            body: { enabled: hbEnabled, intervalMinutes: Math.max(5, Math.min(1440, Number(hbMinutes) || 30)) },
          });
        } else {
          const body =
            open === 'dreaming'
              ? {
                  dreaming: {
                    enabled: dreamEnabled,
                    mode: dreamMode,
                    intervalHours: hours(dreamHours),
                    cli: dreamCli,
                    model: dreamCli ? dreamModel : '',
                  },
                }
              : {
                  curator: {
                    enabled: curEnabled,
                    intervalHours: hours(curHours),
                    cli: curCli,
                    model: curCli ? curModel : '',
                  },
                };
          await actionRequest('api/daemons', { method: 'PUT', body }, 'Check the options and try again.');
        }
        await reload();
        return 'Saved.';
      })
      .then((ok) => ok && setOpen(''));
  };

  const quickToggle = (d, checked) =>
    void action.run('Saving…', async () => {
      if (d.id === 'heartbeat')
        await actionRequest('api/heartbeat', {
          method: 'PUT',
          body: { enabled: checked, intervalMinutes: data?.heartbeat?.intervalMinutes ?? 30 },
        });
      else await actionRequest('api/daemons', { method: 'PUT', body: { [d.id]: { enabled: checked } } });
      await reload();
      return `“${d.title}” is ${checked ? 'on' : 'off'}.`;
    });

  const runDaemonNow = (d) =>
    void action.run(`Running “${d.title}”…`, async () => {
      const body = d.hasAgent && selectedAgent ? { agentId: selectedAgent } : {};
      await actionRequest(`api/daemons/${enc(d.id)}/run`, { method: 'POST', body }, 'Try again.');
      await reload();
      return `“${d.title}” finished. The result is under History.`;
    });

  const runPaBriefNow = () =>
    action.run('Writing the summary…', async () => {
      const r = await actionRequest('api/agents/pa-brief', { method: 'POST', body: {} }, 'Try again.');
      const count = Array.isArray(r.json?.data) ? r.json.data.length : 0;
      return count
        ? `Posted in #general of ${count} workspace${count === 1 ? '' : 's'}.`
        : 'No workspace to post in yet.';
    });

  const latest = data?.latest ?? {};
  const titleOf = (id) => DAEMON_META.find((d) => d.id === id)?.title ?? id;
  const history = [
    ...(Array.isArray(data?.runs) ? data.runs : []).map((r) => ({ ...r, kind: r.daemon, title: titleOf(r.daemon) })),
    ...cronRuns.map((r, n) => ({
      id: r.id ?? `cron-${n}`,
      kind: 'cron',
      title: jobNames.get(r.cronJobId) || r.sessionName || 'Scheduled task',
      at: r.startedAt,
      status: r.status,
      summary: r.errorMessage ?? '',
    })),
  ].sort((x, y) => (y.at ?? 0) - (x.at ?? 0));
  // The usage check runs all day long and would push everything else off the list.
  const shown = history.filter((r) =>
    runFilter === 'main' ? r.kind !== 'usageMonitor' || r.status === 'failed' : r.kind === runFilter
  );
  const pages = Math.ceil(shown.length / HISTORY_PAGE);
  const at = Math.min(page, Math.max(0, pages - 1));

  const isEnabled = (id) => {
    if (id === 'dreaming') return dreamEnabled;
    if (id === 'curator') return curEnabled;
    if (id === 'heartbeat') return hbEnabled;
    if (id === 'usageMonitor') return usageEnabled;
    return failoverEnabled;
  };

  const opened = DAEMON_META.find((d) => d.id === open);
  const last = opened && latest[opened.id];
  const hoursField = (id, value, set) =>
    html`<div class="field">
      <label for=${id}>Every how many hours</label>
      <input
        id=${id}
        type="number"
        min="1"
        max="168"
        disabled=${!!action.busy}
        value=${value}
        onInput=${(e) => set(e.currentTarget.value)}
      />
    </div>`;
  const engine = (idPrefix, cli, setCli, model, setModel) =>
    html`<${DaemonModelPicker}
      idPrefix=${idPrefix}
      cliValue=${cli}
      modelValue=${model}
      onCliChange=${(v) => {
        setCli(v);
        setModel('');
      }}
      onModelChange=${setModel}
      cliOptions=${cliOptions}
      discoveredMap=${discoveredMap}
      onRefreshModels=${(id) => fetchModelsForCli(id, true)}
      refreshing=${refreshingModels}
      disabled=${!!action.busy}
    />`;

  return html`<${SettingSection}
      title="In the background"
      text="ConclaveHub does these for you. The defaults are fine."
    >
      <${LoadStatus} error=${loadErr} />
      ${!open && html`<${ActionStatus} action=${action} />`}
      <${SettingList}>
        ${DAEMON_META.map(
          (d) =>
            html`<${SettingRow}
              key=${d.id}
              title=${d.title}
              text=${d.desc}
              state=${latest[d.id]?.status === 'failed' && html`<${State} tone="bad">Last run failed<//>`}
            >
              <button
                type="button"
                class="btn small"
                aria-label=${`Details: ${d.title}`}
                onClick=${() => setOpen(d.id)}
              >
                Details
              </button>
              <${Toggle}
                label=${d.title}
                checked=${isEnabled(d.id)}
                disabled=${!data || !!action.busy}
                onChange=${(on) => quickToggle(d, on)}
              />
            <//>`
        )}
        <${SettingRow} title="Team summary" text="Posts a short status in #general of every workspace.">
          <button type="button" class="btn small" disabled=${!!action.busy} onClick=${runPaBriefNow}>Post now</button>
        <//>
      <//>
    <//>

    <${SettingSection}
      title="History"
      text="The latest runs. Older ones are removed by themselves."
      action=${html`<select
        aria-label="Show in history"
        data-no-dirty
        value=${runFilter}
        onChange=${(e) => {
          setRunFilter(e.currentTarget.value);
          setPage(0);
        }}
      >
        <option value="main">Everything important</option>
        <option value="cron">Scheduled tasks</option>
        ${DAEMON_META.map((d) => html`<option key=${d.id} value=${d.id}>${d.title}</option>`)}
      </select>`}
    >
      ${shown.length === 0
        ? html`<p class="pg-none">Nothing here yet.</p>`
        : html`<ul class="st-history plain">
              ${shown.slice(at * HISTORY_PAGE, (at + 1) * HISTORY_PAGE).map(
                (run) =>
                  html`<li key=${run.id}>
                    <details>
                      <summary>
                        ${runState(run.status)}
                        <strong>${run.title}</strong>
                        <span class="meta">${run.at ? new Date(run.at).toLocaleString() : ''}</span>
                      </summary>
                      ${(run.error || run.summary) && html`<p class="meta">${run.error || run.summary}</p>`}
                      ${run.agentId && html`<p class="meta">Agent: ${run.agentId}</p>`}
                      ${run.modelUsed && html`<p class="meta">Model: ${run.modelUsed}</p>`}
                      ${(run.outputPaths ?? []).map((p) => html`<${CopyPathRow} key=${p} pathValue=${p} />`)}
                    </details>
                  </li>`
              )}
            </ul>
            <${Pager} page=${at} pages=${pages} onPage=${setPage} />`}
    <//>

    ${opened &&
    html`<${Sheet} title=${opened.title} onClose=${() => setOpen('')}>
      <p>${opened.desc}</p>
      ${last
        ? html`<p class="meta">Last run ${new Date(last.at).toLocaleString()}: ${last.error || last.summary}</p>`
        : html`<p class="meta">It has not run yet.</p>`}
      ${opened.options &&
      html`<form class="stack" onSubmit=${saveOptions}>
        ${open === 'dreaming' &&
        html`<div class="pg-form-grid">
            <div class="field">
              <label for="dream-mode">How</label>
              <select
                id="dream-mode"
                disabled=${!!action.busy}
                value=${dreamMode}
                onChange=${(e) => setDreamMode(e.currentTarget.value)}
              >
                <option value="llm">With a model (better)</option>
                <option value="heuristic">Without a model (free)</option>
              </select>
            </div>
            ${hoursField('dream-hours', dreamHours, setDreamHours)}
          </div>
          ${dreamMode === 'llm' && engine('dream', dreamCli, setDreamCli, dreamModel, setDreamModel)}`}
        ${open === 'curator' &&
        html`${hoursField('cur-hours', curHours, setCurHours)}
        ${engine('cur', curCli, setCurCli, curModel, setCurModel)}`}
        ${open === 'heartbeat' &&
        html`<div class="field">
          <label for="hb-mins">Every how many minutes</label>
          <input
            id="hb-mins"
            type="number"
            min="5"
            max="1440"
            value=${hbMinutes}
            onInput=${(e) => setHbMinutes(e.currentTarget.value)}
          />
        </div>`}
        <div class="pg-actions">
          <button class="btn primary" disabled=${!!action.busy}>${action.busy || 'Save'}</button>
        </div>
      </form>`}
      <div class="st-run">
        ${opened.hasAgent &&
        agents.length > 0 &&
        html`<select
          aria-label="Agent to run it for"
          data-no-dirty
          value=${selectedAgent}
          onChange=${(e) => setSelectedAgent(e.currentTarget.value)}
        >
          ${agents.map((a) => html`<option key=${a.id} value=${a.id}>For ${a.name || a.id}</option>`)}
        </select>`}
        <button type="button" class="btn" disabled=${!!action.busy} onClick=${() => runDaemonNow(opened)}>
          Run now
        </button>
      </div>
      <${ActionStatus} action=${action} />
    <//>`}`;
}
