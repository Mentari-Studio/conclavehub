/**
 * @fileoverview Unified ConclaveHub v2 panels: Decision Gates, Automations (Cron), External Channels
 * (Discord, Telegram, Webhooks, Web Push), MCP & ACP Integrations, Local Model Advisor, System
 * Health (Doctor), Agent MCP Access, Memory Dreaming & Search, Skill Workshop, and Workspace
 * Verification / Worktree Diff-Merge / Team Topologies.
 */
import { html, useEffect, useRef, useState } from './vendor/htm-preact-standalone-3.1.1.js';
import { api, errorText } from './api.js';
import { uiAlert, uiConfirm, uiProgress } from './modal.js';
import { ActionStatus, actionRequest, LoadStatus, usePageAction } from './page-controls.js';
import { subscribe } from './events.js';
import { BASE, navigate } from './router.js';

const enc = encodeURIComponent;
const unwrap = (r) => (r.ok ? (r.json?.data ?? r.json) : null);

function useFetch(path, deps = []) {
  const [val, setVal] = useState(null);
  const [err, setErr] = useState('');
  const load = async () => {
    if (!path) return;
    setErr('');
    const r = await api(path);
    if (r.ok) setVal(unwrap(r));
    else setErr(errorText(r, 'Could not load data.'));
  };
  useEffect(() => {
    void load();
  }, [path, ...deps]);
  return [val, load, err];
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Structured Blocking Decision Gates (Activity & Thread)
// ─────────────────────────────────────────────────────────────────────────────

function CodeCopyBox({ label, value }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* ignore */
    }
  };
  return html`<div class="field">
    <span class="meta" style="font-weight:600">${label}</span>
    <div class="code-copy-box">
      <code title=${value}>${value}</code>
      <button type="button" class="btn small" onClick=${copy}>${copied ? 'Copied' : 'Copy'}</button>
    </div>
  </div>`;
}

function DecisionGatesModal({ items, drafts, setDrafts, action, respond, dismiss, onClose }) {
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
        onClose=${() => setModalOpen(false)}
      />`}`;
  }

  return html`<section class="pg-box stack" aria-label="Pending agent decisions">
    <div class="pg-row-between">
      <h2>Waiting for your decision (${items.length})</h2>
      <span class="badge warn">Blocking agent turn</span>
    </div>
    <${ActionStatus} action=${action} />
    <ul class="pg-grid-2 fill-last plain">
      ${items.map((d) => {
        const draft = drafts[d.id] ?? '';
        return html`<li key=${d.id} class="panel stack">
          <div class="pg-row-between">
            <strong>${d.agentName}</strong>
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

// ─────────────────────────────────────────────────────────────────────────────
// 2. Settings → Automations (Background Daemons, Cron Jobs, Heartbeat, Hooks)
// ─────────────────────────────────────────────────────────────────────────────

const DAEMON_META = [
  {
    id: 'dreaming',
    title: 'Memory Dreaming',
    desc: '3-phase memory consolidation (Light → REM → Deep Sleep) writing DREAMS.md, dreams.json & MEMORY.md.',
    hasAgent: true,
    defaultOutput: '~/.conclavehub/agents/<agent>/DREAMS.md',
  },
  {
    id: 'curator',
    title: 'Skill Curator',
    desc: 'Idle skill maintenance: merges duplicates, rewrites vague skills, and archives stale ones.',
    hasAgent: true,
    defaultOutput: '~/.conclavehub/agents/<agent>/skills/',
  },
  {
    id: 'heartbeat',
    title: 'Proactive Heartbeat',
    desc: 'Checks pending decisions, failed tasks, and review queue quietly on an interval.',
    hasAgent: false,
    defaultOutput: 'conclavehub.db (heartbeat)',
  },
  {
    id: 'usageMonitor',
    title: 'Usage Monitor',
    desc: 'Refreshes CLI subscription & quota usage windows every 10 minutes.',
    hasAgent: false,
    defaultOutput: 'conclavehub.db (quota)',
  },
  {
    id: 'quotaFailover',
    title: 'Quota Failover Watcher',
    desc: 'Detects quota/rate limits every 15s and switches Lead & workers to fallback/free models.',
    hasAgent: false,
    defaultOutput: 'conclavehub.db (quota, tasks)',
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

function daemonStatusBadge(status) {
  if (status === 'success') return { cls: 'badge state-done', label: 'Success' };
  if (status === 'failed') return { cls: 'badge state-failed', label: 'Failed' };
  if (status === 'skipped') return { cls: 'badge warn', label: 'Skipped' };
  return { cls: 'badge', label: 'Idle' };
}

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
      <label for=${`${idPrefix}-cli`}>CLI engine</label>
      <select
        id=${`${idPrefix}-cli`}
        disabled=${disabled}
        value=${cliValue}
        onChange=${(e) => {
          setCustomMode(false);
          onCliChange(e.currentTarget.value);
        }}
      >
        <option value="">Agent default (each agent's review CLI)</option>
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
        ? html`<input
            id=${`${idPrefix}-model`}
            class="mono"
            disabled=${true}
            value="Uses each agent's own configured model"
          />`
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

function CopyPathRow({ pathValue }) {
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

function BackgroundDaemonsSection({ onHeartbeatChange }) {
  const [data, reload, loadErr] = useFetch('api/daemons?limit=30');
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
  const [runFilter, setRunFilter] = useState('all');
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
    if (data.heartbeat) setHbEnabled(Boolean(data.heartbeat.enabled));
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

  const saveConfig = (e) => {
    e?.preventDefault?.();
    void action.run('Saving daemon settings…', async () => {
      await actionRequest(
        'api/daemons',
        {
          method: 'PUT',
          body: {
            dreaming: {
              enabled: dreamEnabled,
              mode: dreamMode,
              intervalHours: Math.max(1, Math.min(168, Number(dreamHours) || 24)),
              cli: dreamCli,
              model: dreamCli ? dreamModel : '',
            },
            curator: {
              enabled: curEnabled,
              intervalHours: Math.max(1, Math.min(168, Number(curHours) || 24)),
              cli: curCli,
              model: curCli ? curModel : '',
            },
            usageMonitor: { enabled: usageEnabled },
            quotaFailover: { enabled: failoverEnabled },
          },
        },
        'Could not save daemon settings.'
      );
      if (data?.heartbeat && Boolean(data.heartbeat.enabled) !== hbEnabled) {
        await actionRequest(
          'api/heartbeat',
          {
            method: 'PUT',
            body: { enabled: hbEnabled, intervalMinutes: data.heartbeat.intervalMinutes ?? 30 },
          },
          'Could not save Heartbeat toggle.'
        );
        onHeartbeatChange?.();
      }
      await reload();
      return 'Background daemon settings saved.';
    });
  };

  const quickToggle = (daemonId, checked) => {
    if (daemonId === 'dreaming') setDreamEnabled(checked);
    else if (daemonId === 'curator') setCurEnabled(checked);
    else if (daemonId === 'heartbeat') setHbEnabled(checked);
    else if (daemonId === 'usageMonitor') setUsageEnabled(checked);
    else if (daemonId === 'quotaFailover') setFailoverEnabled(checked);

    void action.run(`${checked ? 'Enabling' : 'Disabling'} ${daemonId}…`, async () => {
      if (daemonId === 'heartbeat') {
        await actionRequest('api/heartbeat', {
          method: 'PUT',
          body: { enabled: checked, intervalMinutes: data?.heartbeat?.intervalMinutes ?? 30 },
        });
        onHeartbeatChange?.();
      } else {
        await actionRequest('api/daemons', {
          method: 'PUT',
          body: { [daemonId]: { enabled: checked } },
        });
      }
      await reload();
      return `${daemonId} ${checked ? 'enabled' : 'disabled'}.`;
    });
  };

  const runDaemonNow = (daemonId, label) => {
    void action.run(`Running ${label}…`, async () => {
      const body =
        (daemonId === 'dreaming' || daemonId === 'curator') && selectedAgent ? { agentId: selectedAgent } : {};
      await actionRequest(`api/daemons/${enc(daemonId)}/run`, { method: 'POST', body }, `${label} run failed.`);
      await reload();
      if (daemonId === 'heartbeat') onHeartbeatChange?.();
      return `${label} finished. Check Recent Daemon Runs for model & output.`;
    });
  };

  const latest = data?.latest ?? {};
  const allRuns = Array.isArray(data?.runs) ? data.runs : [];
  const filteredRuns = runFilter === 'all' ? allRuns : allRuns.filter((r) => r.daemon === runFilter);

  const isEnabled = (id) => {
    if (id === 'dreaming') return dreamEnabled;
    if (id === 'curator') return curEnabled;
    if (id === 'heartbeat') return hbEnabled;
    if (id === 'usageMonitor') return usageEnabled;
    return failoverEnabled;
  };

  const configuredModelLabel = (id) => {
    if (id === 'dreaming') {
      if (dreamMode === 'heuristic') return 'heuristic (no LLM, $0)';
      if (dreamCli) return `${dreamCli}${dreamModel ? ` · ${dreamModel}` : ' · default'}`;
      return 'Agent default CLI/model';
    }
    if (id === 'curator') {
      if (curCli) return `${curCli}${curModel ? ` · ${curModel}` : ' · default'}`;
      return 'Agent default CLI/model';
    }
    if (id === 'heartbeat') return 'system (no LLM)';
    if (id === 'usageMonitor') return 'system (quota poll)';
    return 'system (failover watcher)';
  };

  return html`<section class="pg-box stack" aria-labelledby="daemons-h">
    <div class="pg-row-between">
      <h2 id="daemons-h">Background Daemons</h2>
      <div class="pg-actions">
        ${agents.length > 0 &&
        html`<select
          aria-label="Target agent for manual Dreaming or Curator runs"
          value=${selectedAgent}
          onChange=${(e) => setSelectedAgent(e.currentTarget.value)}
        >
          ${agents.map((a) => html`<option key=${a.id} value=${a.id}>Agent: ${a.name || a.id}</option>`)}
        </select>`}
        <button type="button" class="btn small" disabled=${!!action.busy} onClick=${reload}>Refresh</button>
      </div>
    </div>
    <p class="hint">
      Enable or disable ConclaveHub background loops, choose exact CLI & model for Dreaming / Skill Curator, and track
      every run's status, model used, and output files.
    </p>

    <${ActionStatus} action=${action} />
    <${LoadStatus} error=${loadErr} />

    <ul class="pg-grid-2 fill-last plain">
      ${DAEMON_META.map((d) => {
        const last = latest[d.id];
        const enabled = isEnabled(d.id);
        const st = daemonStatusBadge(last?.status);
        return html`<li key=${d.id} class="panel stack">
          <div class="pg-row-between">
            <strong>${d.title}</strong>
            <div class="pg-actions">
              <span class=${st.cls}>${st.label}</span>
              <span class=${'badge' + (enabled ? '' : ' warn')}>${enabled ? 'On' : 'Off'}</span>
            </div>
          </div>
          <p class="meta">${d.desc}</p>
          <div class="stack">
            <span class="meta">
              <strong>Configured:</strong> <code class="mono">${configuredModelLabel(d.id)}</code>
            </span>
            ${last
              ? html`<span class="meta">
                    <strong>Last model:</strong> <code class="mono">${last.modelUsed}</code>
                    ${last.agentId ? ` · agent ${last.agentId}` : ''} · ${new Date(last.at).toLocaleString()} ·
                    ${last.durationMs}ms
                  </span>
                  <span class="meta"><strong>Result:</strong> ${last.summary}</span>
                  ${last.error && html`<span class="meta"><strong>Error:</strong> ${last.error}</span>`}
                  ${Array.isArray(last.outputPaths) &&
                  last.outputPaths.length > 0 &&
                  html`<span class="meta">
                    <strong>Output:</strong> <code class="mono">${last.outputPaths[0]}</code>${last.outputPaths.length >
                    1
                      ? ` (+${last.outputPaths.length - 1} more in log)`
                      : ''}
                  </span>`}`
              : html`<span class="meta">
                  No recorded run yet. Output location: <code class="mono">${d.defaultOutput}</code>
                </span>`}
          </div>
          <div class="pg-row-between">
            <label class="pg-check-chip">
              <input
                type="checkbox"
                checked=${enabled}
                disabled=${!!action.busy}
                onChange=${(e) => quickToggle(d.id, e.currentTarget.checked)}
              />
              <span>${enabled ? 'Enabled' : 'Disabled'}</span>
            </label>
            <button
              type="button"
              class="btn small primary"
              disabled=${!!action.busy}
              onClick=${() => runDaemonNow(d.id, d.title)}
            >
              Run now
            </button>
          </div>
        </li>`;
      })}
    </ul>

    <form class="stack" onSubmit=${saveConfig}>
      <div class="panel stack">
        <div class="pg-row-between">
          <strong>Memory Dreaming model & schedule</strong>
          <span class="badge mono">${dreamMode === 'heuristic' ? '$0 Heuristic' : dreamCli || 'Agent default'}</span>
        </div>
        <div class="pg-form-grid">
          <div class="field">
            <label for="dream-mode">Consolidation mode</label>
            <select
              id="dream-mode"
              disabled=${!!action.busy}
              value=${dreamMode}
              onChange=${(e) => setDreamMode(e.currentTarget.value)}
            >
              <option value="llm">LLM synthesis (falls back to heuristic on error)</option>
              <option value="heuristic">Heuristic only ($0, no LLM call)</option>
            </select>
          </div>
          <div class="field">
            <label for="dream-hours">Interval (hours)</label>
            <input
              id="dream-hours"
              type="number"
              min="1"
              max="168"
              disabled=${!!action.busy}
              value=${dreamHours}
              onInput=${(e) => setDreamHours(e.currentTarget.value)}
            />
          </div>
        </div>
        ${dreamMode === 'llm' &&
        html`<${DaemonModelPicker}
          idPrefix="dream"
          cliValue=${dreamCli}
          modelValue=${dreamModel}
          onCliChange=${(v) => {
            setDreamCli(v);
            setDreamModel('');
          }}
          onModelChange=${setDreamModel}
          cliOptions=${cliOptions}
          discoveredMap=${discoveredMap}
          onRefreshModels=${(id) => fetchModelsForCli(id, true)}
          refreshing=${refreshingModels}
          disabled=${!!action.busy}
        />`}
      </div>

      <div class="panel stack">
        <div class="pg-row-between">
          <strong>Skill Curator model & schedule</strong>
          <span class="badge mono">${curCli || 'Agent default'}</span>
        </div>
        <${DaemonModelPicker}
          idPrefix="cur"
          cliValue=${curCli}
          modelValue=${curModel}
          onCliChange=${(v) => {
            setCurCli(v);
            setCurModel('');
          }}
          onModelChange=${setCurModel}
          cliOptions=${cliOptions}
          discoveredMap=${discoveredMap}
          onRefreshModels=${(id) => fetchModelsForCli(id, true)}
          refreshing=${refreshingModels}
          disabled=${!!action.busy}
          leadingField=${html`<div class="field">
            <label for="cur-hours">Interval (hours)</label>
            <input
              id="cur-hours"
              type="number"
              min="1"
              max="168"
              disabled=${!!action.busy}
              value=${curHours}
              onInput=${(e) => setCurHours(e.currentTarget.value)}
            />
          </div>`}
        />
      </div>

      <div class="pg-actions">
        <button class="btn primary" disabled=${!!action.busy}>${action.busy || 'Save daemon settings'}</button>
      </div>
    </form>

    <div class="stack">
      <div class="pg-row-between">
        <h3>Recent Daemon Runs & Output Log (${filteredRuns.length})</h3>
        <select
          aria-label="Filter daemon runs"
          value=${runFilter}
          onChange=${(e) => setRunFilter(e.currentTarget.value)}
        >
          <option value="all">All daemons</option>
          ${DAEMON_META.map((d) => html`<option key=${d.id} value=${d.id}>${d.title}</option>`)}
        </select>
      </div>
      ${filteredRuns.length === 0
        ? html`<p class="pg-none">No daemon runs recorded yet. Click "Run now" on any daemon above to test it.</p>`
        : html`<ul class="list">
            ${filteredRuns.slice(0, 20).map((run) => {
              const st = daemonStatusBadge(run.status);
              const meta = DAEMON_META.find((d) => d.id === run.daemon);
              return html`<li key=${run.id} class="panel stack">
                <div class="pg-row-between">
                  <div class="pg-actions">
                    <strong>${meta?.title || run.daemon}</strong>
                    ${run.agentId && html`<span class="badge mono">${run.agentId}</span>`}
                    <span class=${st.cls}>${st.label}</span>
                  </div>
                  <span class="meta">${new Date(run.at).toLocaleString()} · ${run.durationMs}ms</span>
                </div>
                <div class="meta"><strong>Model used:</strong> <code class="mono">${run.modelUsed}</code></div>
                <p class="meta">${run.summary}</p>
                ${run.error && html`<p class="meta"><strong>Error:</strong> ${run.error}</p>`}
                ${Array.isArray(run.outputPaths) &&
                run.outputPaths.length > 0 &&
                html`<div class="stack">
                  <span class="meta"><strong>Output location:</strong></span>
                  ${run.outputPaths.map((p) => html`<${CopyPathRow} key=${p} pathValue=${p} />`)}
                </div>`}
              </li>`;
            })}
          </ul>`}
    </div>
  </section>`;
}

export function CronSettings() {
  const [jobsRes, reloadJobs, err] = useFetch('api/cron/jobs');
  const [runsRes, reloadRuns] = useFetch('api/cron/runs');
  const [cases] = useFetch('api/cases');
  const [hbRes, reloadHb] = useFetch('api/heartbeat');
  const [hooksRes, reloadHooks] = useFetch('api/lifecycle-hooks');
  const action = usePageAction();
  const [name, setName] = useState('');
  const [schedule, setSchedule] = useState('0 9 * * 1-5');
  const [prompt, setPrompt] = useState('');
  const [caseName, setCaseName] = useState('');
  const [cli, setCli] = useState('claude');
  // Heartbeat state
  const [hbEnabled, setHbEnabled] = useState(false);
  const [hbMins, setHbMins] = useState('30');
  // Lifecycle hook form
  const [hkName, setHkName] = useState('');
  const [hkEvent, setHkEvent] = useState('task:done');
  const [hkKind, setHkKind] = useState('webhook');
  const [hkTarget, setHkTarget] = useState('');

  useEffect(() => {
    if (!hbRes?.config) return;
    setHbEnabled(!!hbRes.config.enabled);
    setHbMins(String(hbRes.config.intervalMinutes ?? 30));
  }, [hbRes]);

  const hooks = Array.isArray(hooksRes) ? hooksRes : [];

  const saveHeartbeat = (e) => {
    e.preventDefault();
    void action.run('Saving heartbeat…', async () => {
      await actionRequest('api/heartbeat', {
        method: 'PUT',
        body: { enabled: hbEnabled, intervalMinutes: Math.max(5, Math.min(1440, Number(hbMins) || 30)) },
      });
      await reloadHb();
      return 'Heartbeat settings saved.';
    });
  };

  const runHeartbeatNow = () =>
    action.run('Running heartbeat check…', async () => {
      const r = await actionRequest('api/heartbeat/run', { method: 'POST', body: {} }, 'Heartbeat failed.');
      await reloadHb();
      const rep = r.json?.data;
      return rep?.status === 'HEARTBEAT_OK'
        ? 'HEARTBEAT_OK — all quiet.'
        : `Heartbeat found ${rep?.findings?.length ?? 0} actionable item(s).`;
    });

  const runPaBriefNow = () =>
    action.run('Generating workspace PA briefs…', async () => {
      const r = await actionRequest('api/agents/pa-brief', { method: 'POST', body: {} }, 'PA brief failed.');
      const count = Array.isArray(r.json?.data) ? r.json.data.length : 0;
      return count ? `Posted PA brief to ${count} workspace(s).` : 'No workspaces with #general found.';
    });

  const addHook = (e) => {
    e.preventDefault();
    if (!hkName.trim() || !hkTarget.trim()) return;
    void action.run('Adding lifecycle hook…', async () => {
      await actionRequest(
        'api/lifecycle-hooks',
        { method: 'POST', body: { name: hkName.trim(), event: hkEvent, kind: hkKind, target: hkTarget.trim() } },
        'Check hook event and target URL/command.'
      );
      setHkName('');
      setHkTarget('');
      await reloadHooks();
      return 'Lifecycle hook registered.';
    });
  };

  const deleteHook = (id) =>
    action.run('Removing hook…', async () => {
      await actionRequest(`api/lifecycle-hooks/${enc(id)}`, { method: 'DELETE' });
      await reloadHooks();
      return 'Lifecycle hook removed.';
    });

  const jobs = Array.isArray(jobsRes?.jobs) ? jobsRes.jobs : Array.isArray(jobsRes) ? jobsRes : [];
  const runs = Array.isArray(runsRes?.runs) ? runsRes.runs : Array.isArray(runsRes) ? runsRes : [];
  const caseList = Array.isArray(cases) ? cases : [];
  const jobNameById = new Map(jobs.map((j) => [j.id, j.name]));

  const createJob = (e) => {
    e.preventDefault();
    if (!name.trim() || !prompt.trim()) return;
    const pickedCase = caseList.find((c) => c.name === caseName) ?? caseList[0];
    const workingDir = pickedCase?.path || pickedCase?.workingDir || '';
    if (!workingDir) {
      action.fail('Create or link a project folder before adding a scheduled job.');
      return;
    }
    void action.run('Creating scheduled job…', async () => {
      await actionRequest(
        'api/cron/jobs',
        {
          method: 'POST',
          body: {
            name: name.trim(),
            agentType: cli,
            workingDir,
            promptMode: 'inline_text',
            promptText: prompt.trim().replace(/[\r\n]+/g, ' '),
            inputMode: 'paste',
            scheduleType: 'cron',
            cronExpr: schedule.trim(),
            concurrencyPolicy: 'skip_if_same_agent_running',
            enabled: true,
          },
        },
        'Check the 5-field cron expression (e.g. "0 9 * * 1-5") and single-line prompt.'
      );
      setName('');
      setPrompt('');
      await reloadJobs();
      return 'Scheduled job created.';
    });
  };

  const toggleJob = (job) =>
    action.run('Updating job…', async () => {
      await actionRequest(`api/cron/jobs/${enc(job.id)}/enabled`, {
        method: 'PUT',
        body: { enabled: !job.enabled },
      });
      await reloadJobs();
      return job.enabled ? 'Job paused.' : 'Job enabled.';
    });

  const runNow = (job) =>
    action.run(`Running ${job.name}…`, async () => {
      await actionRequest(`api/cron/jobs/${enc(job.id)}/run`, { method: 'POST' }, 'Could not trigger job.');
      await Promise.all([reloadJobs(), reloadRuns()]);
      return `Triggered "${job.name}".`;
    });

  const deleteJob = (job) =>
    action.run('Removing job…', async () => {
      await actionRequest(`api/cron/jobs/${enc(job.id)}`, { method: 'DELETE' });
      await reloadJobs();
      return `Deleted "${job.name}".`;
    });

  return html`<div class="stack">
    <${BackgroundDaemonsSection} onHeartbeatChange=${reloadHb} />

    <section class="pg-box stack" aria-labelledby="cron-new-h">
      <h2 id="cron-new-h">New scheduled automation</h2>
      <p class="hint">Run recurring agent prompts on a cron schedule (local time).</p>
      <form class="stack" onSubmit=${createJob}>
        <div class="pg-form-grid">
          <div class="field">
            <label for="cron-name">Name</label>
            <input
              id="cron-name"
              placeholder="Daily repo health check"
              value=${name}
              onInput=${(e) => setName(e.currentTarget.value)}
              required
            />
          </div>
          <div class="field">
            <label for="cron-expr">Cron schedule (5-field)</label>
            <input
              id="cron-expr"
              class="mono"
              value=${schedule}
              onInput=${(e) => setSchedule(e.currentTarget.value)}
              required
            />
          </div>
          <div class="field">
            <label for="cron-case">Folder</label>
            <select id="cron-case" value=${caseName} onChange=${(e) => setCaseName(e.currentTarget.value)}>
              <option value="">Default folder</option>
              ${(Array.isArray(cases) ? cases : []).map(
                (c) => html`<option key=${c.name} value=${c.name}>${c.name}</option>`
              )}
            </select>
          </div>
          <div class="field">
            <label for="cron-cli">Engine</label>
            <select id="cron-cli" value=${cli} onChange=${(e) => setCli(e.currentTarget.value)}>
              <option value="claude">Claude</option>
              <option value="codex">Codex</option>
              <option value="antigravity">Antigravity</option>
              <option value="opencode">OpenCode</option>
            </select>
          </div>
          <div class="field pg-col-full">
            <label for="cron-prompt">Prompt</label>
            <textarea
              id="cron-prompt"
              rows="3"
              placeholder="Run tests, summarize regressions, and post to #general."
              value=${prompt}
              onInput=${(e) => setPrompt(e.currentTarget.value)}
              required
            />
          </div>
        </div>
        <div class="pg-actions">
          <button class="btn primary" disabled=${!!action.busy}>${action.busy || 'Create automation'}</button>
        </div>
      </form>
      <${ActionStatus} action=${action} />
      <${LoadStatus} error=${err} />
    </section>

    <section class="pg-box stack" aria-labelledby="cron-list-h">
      <div class="pg-row-between">
        <h2 id="cron-list-h">Scheduled jobs (${jobs.length})</h2>
        <button type="button" class="btn small" onClick=${() => Promise.all([reloadJobs(), reloadRuns()])}>
          Refresh
        </button>
      </div>
      ${jobs.length === 0
        ? html`<p class="pg-none">No scheduled jobs yet.</p>`
        : html`<ul class="pg-grid-2 fill-last plain">
            ${jobs.map(
              (j) =>
                html`<li key=${j.id} class="panel stack">
                  <div class="pg-row-between">
                    <strong>${j.name}</strong>
                    <span class=${'badge' + (j.enabled ? '' : ' warn')}>${j.enabled ? 'Enabled' : 'Paused'}</span>
                  </div>
                  <span class="meta mono"
                    >${j.cronExpr ??
                    j.dailyTime ??
                    j.weeklyTime ??
                    (j.intervalMinutes ? `every ${j.intervalMinutes}m` : (j.scheduleType ?? 'scheduled'))}
                    · ${j.agentType ?? j.mode ?? 'claude'}${j.workingDir ? ` · ${j.workingDir}` : ''}</span
                  >
                  <p class="meta">${(j.promptText || j.promptFilePath || j.prompt || '').slice(0, 180)}</p>
                  <div class="pg-actions">
                    <button
                      type="button"
                      class="btn small primary"
                      disabled=${!!action.busy}
                      onClick=${() => runNow(j)}
                    >
                      Run now
                    </button>
                    <button type="button" class="btn small" disabled=${!!action.busy} onClick=${() => toggleJob(j)}>
                      ${j.enabled ? 'Pause' : 'Enable'}
                    </button>
                    <button type="button" class="btn small" disabled=${!!action.busy} onClick=${() => deleteJob(j)}>
                      Delete
                    </button>
                  </div>
                </li>`
            )}
          </ul>`}
    </section>

    ${runs.length > 0 &&
    html`<section class="pg-box stack" aria-labelledby="cron-runs-h">
      <h2 id="cron-runs-h">Recent runs</h2>
      <ul class="list">
        ${runs.slice(0, 12).map(
          (r, i) =>
            html`<li key=${r.id ?? i} class="panel pg-row-between">
              <span class="grow">
                <strong>${jobNameById.get(r.cronJobId) || r.sessionName || r.jobName || r.cronJobId || r.jobId}</strong>
                <span class="meta block">${r.startedAt ? new Date(r.startedAt).toLocaleString() : ''}</span>
              </span>
              <span class=${'badge' + (r.status === 'error' ? ' warn' : '')}>${r.status || 'done'}</span>
            </li>`
        )}
      </ul>
    </section>`}

    <div class="pg-grid-2 fill-last">
      <section class="pg-box stack" aria-labelledby="hb-h">
        <div class="pg-row-between">
          <h2 id="hb-h">Proactive Heartbeat & PA Briefs</h2>
          <span class="badge">${hbRes?.lastReport?.status || (hbEnabled ? 'Armed' : 'Off')}</span>
        </div>
        <p class="hint">
          Checks pending Decision Gates, failed tasks, and review items on a quiet interval (stays silent on
          <code>HEARTBEAT_OK</code>). Also lets you trigger a workspace PA brief on demand.
        </p>
        <form class="stack" onSubmit=${saveHeartbeat}>
          <div class="pg-form-grid">
            <label class="pg-check-chip">
              <input type="checkbox" checked=${hbEnabled} onChange=${(e) => setHbEnabled(e.currentTarget.checked)} />
              <span>Enable Heartbeat</span>
            </label>
            <div class="field">
              <label for="hb-mins">Interval (minutes)</label>
              <input
                id="hb-mins"
                type="number"
                min="5"
                max="1440"
                value=${hbMins}
                onInput=${(e) => setHbMins(e.currentTarget.value)}
              />
            </div>
          </div>
          <div class="pg-actions">
            <button class="btn small primary" disabled=${!!action.busy}>Save</button>
            <button type="button" class="btn small" disabled=${!!action.busy} onClick=${runHeartbeatNow}>
              Run Heartbeat now
            </button>
            <button type="button" class="btn small" disabled=${!!action.busy} onClick=${runPaBriefNow}>
              Post PA Brief
            </button>
          </div>
        </form>
      </section>

      <section class="pg-box stack" aria-labelledby="hk-h">
        <h2 id="hk-h">Extensible Lifecycle Hooks (${hooks.length})</h2>
        <p class="hint">Trigger webhooks or shell commands automatically on task, decision, or session events.</p>
        <form class="stack" onSubmit=${addHook}>
          <div class="pg-form-grid">
            <div class="field">
              <label for="hk-name">Hook name</label>
              <input
                id="hk-name"
                placeholder="Notify CI"
                value=${hkName}
                onInput=${(e) => setHkName(e.currentTarget.value)}
                required
              />
            </div>
            <div class="field">
              <label for="hk-event">Event</label>
              <select id="hk-event" value=${hkEvent} onChange=${(e) => setHkEvent(e.currentTarget.value)}>
                <option value="task:done">task:done</option>
                <option value="task:failed">task:failed</option>
                <option value="task:review">task:review</option>
                <option value="decision:created">decision:created</option>
                <option value="session:ended">session:ended</option>
              </select>
            </div>
            <div class="field">
              <label for="hk-kind">Kind</label>
              <select id="hk-kind" value=${hkKind} onChange=${(e) => setHkKind(e.currentTarget.value)}>
                <option value="webhook">Webhook URL</option>
                <option value="command">Shell Command</option>
              </select>
            </div>
            <div class="field">
              <label for="hk-target">Target</label>
              <input
                id="hk-target"
                class="mono"
                placeholder=${hkKind === 'webhook'
                  ? 'https://example.com/hook'
                  : 'echo "$CONCLAVEHUB_HOOK_EVENT" >> /tmp/hooks.log'}
                value=${hkTarget}
                onInput=${(e) => setHkTarget(e.currentTarget.value)}
                required
              />
            </div>
          </div>
          <div class="pg-actions">
            <button class="btn small" disabled=${!!action.busy}>Add hook</button>
          </div>
        </form>
        ${hooks.length > 0 &&
        html`<ul class="list">
          ${hooks.map(
            (h) =>
              html`<li key=${h.id} class="panel pg-row-between">
                <span class="grow">
                  <strong>${h.name}</strong> <span class="badge mono">${h.event}</span>
                  <span class="badge">${h.kind}</span>
                  <span class="meta block mono">${h.target}</span>
                </span>
                <button type="button" class="btn small" disabled=${!!action.busy} onClick=${() => deleteHook(h.id)}>
                  Delete
                </button>
              </li>`
          )}
        </ul>`}
      </section>
    </div>
  </div>`;
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Settings → Channels (Discord, Telegram, Webhooks)
// ─────────────────────────────────────────────────────────────────────────────

export function ChannelsSettings() {
  const [tg, reloadTg] = useFetch('api/messaging/telegram');
  const [sl, reloadSl] = useFetch('api/messaging/slack');
  const [wa, reloadWa] = useFetch('api/messaging/whatsapp');
  const [mx, reloadMx] = useFetch('api/messaging/matrix');
  const [dc, reloadDc] = useFetch('api/discord');
  const [wh, reloadWh] = useFetch('api/webhook');
  const [wss] = useFetch('api/workspaces');
  const action = usePageAction();

  // WhatsApp Cloud API + DM pairing state
  const [waEnabled, setWaEnabled] = useState(false);
  const [waToken, setWaToken] = useState('');
  const [waAppSecret, setWaAppSecret] = useState('');
  const [waPhoneId, setWaPhoneId] = useState('');
  const [waVerify, setWaVerify] = useState('');
  const [waNumbers, setWaNumbers] = useState('');
  const [waWorkspaceId, setWaWorkspaceId] = useState('');
  const [waChannel, setWaChannel] = useState('general');
  const [waPairCode, setWaPairCode] = useState('');
  useEffect(() => {
    if (!wa?.config) return;
    setWaEnabled(!!wa.config.enabled);
    setWaPhoneId(wa.config.phoneNumberId ?? '');
    setWaVerify(wa.config.verifyToken ?? '');
    setWaNumbers((wa.config.allowedNumbers ?? []).join(', '));
    setWaWorkspaceId(wa.config.workspaceId ?? '');
    setWaChannel(wa.config.channel ?? 'general');
  }, [wa]);

  const saveWhatsApp = (e) => {
    e.preventDefault();
    void action.run('Saving WhatsApp gateway…', async () => {
      await actionRequest('api/messaging/whatsapp', {
        method: 'PUT',
        body: {
          enabled: waEnabled,
          accessToken: waToken.trim() ? waToken.trim() : '__KEEP__',
          appSecret: waAppSecret.trim() ? waAppSecret.trim() : '__KEEP__',
          phoneNumberId: waPhoneId.trim(),
          verifyToken: waVerify.trim(),
          allowedNumbers: waNumbers,
          workspaceId: waWorkspaceId.trim(),
          channel: waChannel.trim() || 'general',
        },
      });
      setWaToken('');
      setWaAppSecret('');
      await reloadWa();
      return 'WhatsApp Cloud gateway saved.';
    });
  };

  const approveWaPair = (code) =>
    action.run(`Pairing WhatsApp code ${code}…`, async () => {
      await actionRequest('api/messaging/whatsapp/pair', { method: 'POST', body: { code } }, 'Invalid pairing code.');
      setWaPairCode('');
      await reloadWa();
      return 'WhatsApp number paired and added to allowlist.';
    });

  // Matrix bridge state
  const [mxEnabled, setMxEnabled] = useState(false);
  const [mxUrl, setMxUrl] = useState('');
  const [mxToken, setMxToken] = useState('');
  const [mxRooms, setMxRooms] = useState('');
  const [mxWs, setMxWs] = useState('');
  const [mxChan, setMxChan] = useState('general');
  useEffect(() => {
    if (!mx?.config) return;
    setMxEnabled(!!mx.config.enabled);
    setMxUrl(mx.config.homeserverUrl ?? '');
    setMxRooms((mx.config.roomIds ?? []).join(', '));
    setMxWs(mx.config.workspaceId ?? '');
    setMxChan(mx.config.channel ?? 'general');
  }, [mx]);

  const saveMatrix = (e) => {
    e.preventDefault();
    void action.run('Saving Matrix bridge…', async () => {
      await actionRequest('api/messaging/matrix', {
        method: 'PUT',
        body: {
          enabled: mxEnabled,
          homeserverUrl: mxUrl.trim(),
          accessToken: mxToken.trim() ? mxToken.trim() : '__KEEP__',
          roomIds: mxRooms,
          workspaceId: mxWs.trim(),
          channel: mxChan.trim() || 'general',
        },
      });
      setMxToken('');
      await reloadMx();
      return 'Matrix bridge saved.';
    });
  };

  // Slack form state
  const [slEnabled, setSlEnabled] = useState(false);
  const [slToken, setSlToken] = useState('');
  const [slSecret, setSlSecret] = useState('');
  const [slChannel, setSlChannel] = useState('');
  const [slWs, setSlWs] = useState('');
  const [slWsChan, setSlWsChan] = useState('general');
  const [slScope, setSlScope] = useState('attention');

  useEffect(() => {
    if (!sl?.config) return;
    setSlEnabled(!!sl.config.enabled);
    setSlChannel(sl.config.channelId ?? '');
    setSlWs(sl.config.workspaceId ?? '');
    setSlWsChan(sl.config.channel ?? 'general');
    setSlScope(sl.config.scope ?? 'attention');
  }, [sl]);

  const saveSlack = (e) => {
    e.preventDefault();
    void action.run('Saving Slack gateway…', async () => {
      await actionRequest('api/messaging/slack', {
        method: 'PUT',
        body: {
          enabled: slEnabled,
          token: slToken.trim() ? slToken.trim() : '__KEEP__',
          signingSecret: slSecret.trim() ? slSecret.trim() : '__KEEP__',
          channelId: slChannel.trim(),
          workspaceId: slWs.trim(),
          channel: slWsChan.trim() || 'general',
          scope: slScope,
        },
      });
      setSlToken('');
      setSlSecret('');
      await reloadSl();
      return 'Slack gateway saved.';
    });
  };

  // Telegram form state
  const [tgEnabled, setTgEnabled] = useState(false);
  const [tgToken, setTgToken] = useState('');
  const [tgChats, setTgChats] = useState('');
  const [tgWs, setTgWs] = useState('');
  const [tgChan, setTgChan] = useState('general');
  const [tgScope, setTgScope] = useState('attention');

  useEffect(() => {
    if (!tg?.config) return;
    setTgEnabled(!!tg.config.enabled);
    setTgChats((tg.config.allowedChatIds ?? []).join(', '));
    setTgWs(tg.config.workspaceId ?? '');
    setTgChan(tg.config.channel ?? 'general');
    setTgScope(tg.config.scope ?? 'attention');
  }, [tg]);

  // Discord form state
  const [dcEnabled, setDcEnabled] = useState(false);
  const [dcToken, setDcToken] = useState('');
  const [dcGuild, setDcGuild] = useState('');
  const [dcChannel, setDcChannel] = useState('');
  const [dcUsers, setDcUsers] = useState('');

  useEffect(() => {
    if (!dc) return;
    setDcEnabled(!!dc.enabled);
    setDcGuild(dc.guildId ?? '');
    setDcChannel(dc.parentChannelId ?? '');
    setDcUsers((dc.allowedUserIds ?? []).join(', '));
  }, [dc]);

  // Webhook form state
  const [whEnabled, setWhEnabled] = useState(false);
  const [whUrl, setWhUrl] = useState('');
  const [whFormat, setWhFormat] = useState('generic');

  useEffect(() => {
    if (!wh) return;
    setWhEnabled(!!wh.enabled);
    setWhUrl('');
    setWhFormat(wh.kind ?? 'generic');
  }, [wh]);

  const saveTelegram = (e) => {
    e.preventDefault();
    void action.run('Saving Telegram settings…', async () => {
      await actionRequest('api/messaging/telegram', {
        method: 'PUT',
        body: {
          enabled: tgEnabled,
          token: tgToken.trim() ? tgToken.trim() : '__KEEP__',
          allowedChatIds: tgChats,
          workspaceId: tgWs,
          channel: tgChan.trim() || 'general',
          scope: tgScope,
        },
      });
      setTgToken('');
      await reloadTg();
      return 'Telegram gateway saved.';
    });
  };

  const saveDiscord = (e) => {
    e.preventDefault();
    void action.run('Saving Discord bridge…', async () => {
      const body = {
        enabled: dcEnabled,
        guildId: dcGuild.trim(),
        parentChannelId: dcChannel.trim(),
        allowedUserIds: dcUsers
          .split(/[\s,]+/)
          .map((s) => s.trim())
          .filter(Boolean),
      };
      if (dcToken.trim()) body.token = dcToken.trim();
      await actionRequest('api/discord', { method: 'PUT', body });
      setDcToken('');
      await reloadDc();
      return 'Discord bridge saved.';
    });
  };

  const saveWebhook = (e) => {
    e.preventDefault();
    void action.run('Saving webhook…', async () => {
      const body = { enabled: whEnabled, kind: whFormat };
      if (whUrl.trim()) body.url = whUrl.trim();
      await actionRequest('api/webhook', {
        method: 'PUT',
        body,
      });
      setWhUrl('');
      await reloadWh();
      return 'Webhook saved.';
    });
  };

  return html`<div class="stack">
    <${ActionStatus} action=${action} />

    <div class="pg-grid-2 fill-last">
      <section class="pg-box stack" aria-labelledby="ch-tg-h">
        <div class="pg-row-between">
          <h2 id="ch-tg-h">Telegram Bot Gateway</h2>
          <span class=${'badge' + (tg?.status?.polling ? '' : ' warn')}>
            ${tg?.status?.polling ? 'Connected (polling)' : tg?.config?.enabled ? 'Idle' : 'Off'}
          </span>
        </div>
        <p class="hint">
          Two-way alerts and replies via Telegram Bot API. Replies answer pending Decision Gates or post to your
          workspace. Token is encrypted at rest.
        </p>
        <form class="stack" onSubmit=${saveTelegram}>
          <label class="pg-check">
            <input type="checkbox" checked=${tgEnabled} onChange=${(e) => setTgEnabled(e.currentTarget.checked)} />
            <span>Enable Telegram gateway</span>
          </label>
          <div class="pg-form-grid">
            <div class="field pg-col-full">
              <label for="tg-tok">Bot token ${tg?.config?.hasToken ? `(saved: ${tg.config.maskedToken})` : ''}</label>
              <input
                id="tg-tok"
                type="password"
                placeholder="123456:ABC-DEF… (leave blank to keep)"
                value=${tgToken}
                onInput=${(e) => setTgToken(e.currentTarget.value)}
              />
            </div>
            <div class="field pg-col-full">
              <label for="tg-chats">Allowed chat IDs (comma-separated)</label>
              <input
                id="tg-chats"
                class="mono"
                placeholder="123456789"
                value=${tgChats}
                onInput=${(e) => setTgChats(e.currentTarget.value)}
              />
            </div>
            <div class="field">
              <label for="tg-ws">Target workspace</label>
              <select id="tg-ws" value=${tgWs} onChange=${(e) => setTgWs(e.currentTarget.value)}>
                <option value="">First workspace</option>
                ${(Array.isArray(wss) ? wss : []).map(
                  (w) => html`<option key=${w.id} value=${w.id}>${w.name}</option>`
                )}
              </select>
            </div>
            <div class="field">
              <label for="tg-chan">Channel</label>
              <input id="tg-chan" value=${tgChan} onInput=${(e) => setTgChan(e.currentTarget.value)} />
            </div>
            <div class="field pg-col-full">
              <label for="tg-scope">Scope</label>
              <select id="tg-scope" value=${tgScope} onChange=${(e) => setTgScope(e.currentTarget.value)}>
                <option value="attention">Attention only</option>
                <option value="all">All events</option>
              </select>
            </div>
          </div>
          <div class="pg-actions">
            <button class="btn primary" disabled=${!!action.busy}>Save Telegram</button>
            <button
              type="button"
              class="btn"
              disabled=${!!action.busy}
              onClick=${() =>
                action.run('Sending Telegram test…', async () => {
                  await actionRequest('api/messaging/telegram/test', { method: 'POST' }, 'Telegram test failed.');
                  return 'Test message sent to Telegram.';
                })}
            >
              Send test
            </button>
          </div>
        </form>
      </section>

      <section class="pg-box stack" aria-labelledby="ch-dc-h">
        <div class="pg-row-between">
          <h2 id="ch-dc-h">Discord Bridge</h2>
          <span class=${'badge' + (dc?.gateway === 'connected' ? '' : ' warn')}>${dc?.gateway || 'off'}</span>
        </div>
        <p class="hint">
          One Discord thread per active session, with alerts out and allowlisted replies typed back in.
        </p>
        <form class="stack" onSubmit=${saveDiscord}>
          <label class="pg-check">
            <input type="checkbox" checked=${dcEnabled} onChange=${(e) => setDcEnabled(e.currentTarget.checked)} />
            <span>Enable Discord bridge</span>
          </label>
          <div class="pg-form-grid">
            <div class="field pg-col-full">
              <label for="dc-tok">Bot token ${dc?.hasToken ? `(saved: ${dc.tokenMasked})` : ''}</label>
              <input
                id="dc-tok"
                type="password"
                placeholder="Leave blank to keep saved token"
                value=${dcToken}
                onInput=${(e) => setDcToken(e.currentTarget.value)}
              />
            </div>
            <div class="field pg-col-full">
              <label for="dc-users">Allowed Discord user IDs</label>
              <input id="dc-users" class="mono" value=${dcUsers} onInput=${(e) => setDcUsers(e.currentTarget.value)} />
            </div>
            <div class="field">
              <label for="dc-guild">Server (Guild) ID</label>
              <input id="dc-guild" class="mono" value=${dcGuild} onInput=${(e) => setDcGuild(e.currentTarget.value)} />
            </div>
            <div class="field">
              <label for="dc-chan">Parent channel ID</label>
              <input
                id="dc-chan"
                class="mono"
                value=${dcChannel}
                onInput=${(e) => setDcChannel(e.currentTarget.value)}
              />
            </div>
          </div>
          <div class="pg-actions">
            <button class="btn" disabled=${!!action.busy}>Save Discord</button>
            <button
              type="button"
              class="btn"
              disabled=${!!action.busy}
              onClick=${() =>
                action.run('Sending Discord test…', async () => {
                  await actionRequest('api/discord/test', { method: 'POST' }, 'Discord test failed.');
                  return 'Discord test message sent.';
                })}
            >
              Send test
            </button>
          </div>
        </form>
      </section>

      <section class="pg-box stack" aria-labelledby="ch-wh-h">
        <h2 id="ch-wh-h">Webhook Notifier (ntfy / Slack / Generic)</h2>
        <form class="stack" onSubmit=${saveWebhook}>
          <label class="pg-check">
            <input type="checkbox" checked=${whEnabled} onChange=${(e) => setWhEnabled(e.currentTarget.checked)} />
            <span>Enable outbound webhook</span>
          </label>
          <div class="pg-form-grid">
            <div class="field pg-col-full">
              <label for="wh-url">Webhook URL</label>
              <input
                id="wh-url"
                type="url"
                placeholder=${wh?.hasUrl ? wh.urlMasked || 'Saved (leave blank to keep)' : 'https://ntfy.sh/my-topic'}
                value=${whUrl}
                onInput=${(e) => setWhUrl(e.currentTarget.value)}
              />
            </div>
            <div class="field pg-col-full">
              <label for="wh-fmt">Format</label>
              <select id="wh-fmt" value=${whFormat} onChange=${(e) => setWhFormat(e.currentTarget.value)}>
                <option value="generic">Generic JSON</option>
                <option value="ntfy">ntfy</option>
                <option value="slack">Slack</option>
                <option value="discord">Discord Webhook</option>
              </select>
            </div>
          </div>
          <div class="pg-actions">
            <button class="btn" disabled=${!!action.busy}>Save webhook</button>
            <button
              type="button"
              class="btn"
              disabled=${!!action.busy}
              onClick=${() =>
                action.run('Sending webhook test…', async () => {
                  await actionRequest('api/webhook/test', { method: 'POST' }, 'Webhook test failed.');
                  return 'Webhook test sent.';
                })}
            >
              Send test
            </button>
          </div>
        </form>
      </section>

      <section class="pg-box stack" aria-labelledby="ch-sl-h">
        <div class="pg-row-between">
          <h2 id="ch-sl-h">Slack Bot Gateway</h2>
          <span class=${'badge' + (sl?.status?.connected ? '' : ' warn')}>
            ${sl?.status?.connected ? 'Connected' : sl?.config?.enabled ? 'Idle' : 'Off'}
          </span>
        </div>
        <p class="hint">
          Two-way alerts and inbound Events API replies (<code>/api/webhooks/slack</code>) using a Bot OAuth token and
          Signing Secret (encrypted at rest).
        </p>
        <form class="stack" onSubmit=${saveSlack}>
          <label class="pg-check">
            <input type="checkbox" checked=${slEnabled} onChange=${(e) => setSlEnabled(e.currentTarget.checked)} />
            <span>Enable Slack gateway</span>
          </label>
          <div class="pg-form-grid">
            <div class="field">
              <label for="sl-tok">Bot Token (xoxb-…)</label>
              <input
                id="sl-tok"
                type="password"
                placeholder=${sl?.config?.hasToken ? 'Saved (leave blank to keep)' : 'xoxb-…'}
                value=${slToken}
                onInput=${(e) => setSlToken(e.currentTarget.value)}
              />
            </div>
            <div class="field">
              <label for="sl-sec">Signing Secret (Events API HMAC)</label>
              <input
                id="sl-sec"
                type="password"
                placeholder=${sl?.config?.hasSigningSecret ? 'Saved (leave blank to keep)' : 'Slack Signing Secret'}
                value=${slSecret}
                onInput=${(e) => setSlSecret(e.currentTarget.value)}
              />
            </div>
            <div class="field">
              <label for="sl-ch">Slack Channel ID</label>
              <input
                id="sl-ch"
                class="mono"
                placeholder="C0123456789"
                value=${slChannel}
                onInput=${(e) => setSlChannel(e.currentTarget.value)}
              />
            </div>
            <div class="field">
              <label for="sl-sc">Alert scope</label>
              <select id="sl-sc" value=${slScope} onChange=${(e) => setSlScope(e.currentTarget.value)}>
                <option value="attention">Attention & approvals</option>
                <option value="all">All events</option>
              </select>
            </div>
            <div class="field">
              <label for="sl-ws">Target Workspace (inbound)</label>
              <select id="sl-ws" value=${slWs} onChange=${(e) => setSlWs(e.currentTarget.value)}>
                <option value="">None (outbound only)</option>
                ${(Array.isArray(wss) ? wss : []).map(
                  (w) => html`<option key=${w.id} value=${w.id}>${w.name}</option>`
                )}
              </select>
            </div>
            <div class="field">
              <label for="sl-wsch">Workspace Channel</label>
              <input id="sl-wsch" class="mono" value=${slWsChan} onInput=${(e) => setSlWsChan(e.currentTarget.value)} />
            </div>
          </div>
          <div class="pg-actions">
            <button class="btn" disabled=${!!action.busy}>Save Slack</button>
            <button
              type="button"
              class="btn"
              disabled=${!!action.busy}
              onClick=${() =>
                action.run('Sending Slack test…', async () => {
                  await actionRequest('api/messaging/slack/test', { method: 'POST' }, 'Slack test failed.');
                  return 'Slack test message sent.';
                })}
            >
              Send test
            </button>
          </div>
        </form>
      </section>

      <section class="pg-box stack" aria-labelledby="ch-wa-h">
        <div class="pg-row-between">
          <h2 id="ch-wa-h">WhatsApp Business Cloud API</h2>
          <span class=${'badge' + (wa?.status?.connected ? '' : ' warn')}>
            ${wa?.status?.connected ? 'Connected' : wa?.config?.enabled ? 'Idle' : 'Off'}
          </span>
        </div>
        <p class="hint">
          Two-way alerts and DM pairing via Meta Graph API webhook (<code>/api/webhooks/whatsapp</code>). Unknown
          senders receive a 6-digit pairing code to approve here.
        </p>
        <form class="stack" onSubmit=${saveWhatsApp}>
          <label class="pg-check">
            <input type="checkbox" checked=${waEnabled} onChange=${(e) => setWaEnabled(e.currentTarget.checked)} />
            <span>Enable WhatsApp Cloud gateway</span>
          </label>
          <div class="pg-form-grid">
            <div class="field">
              <label for="wa-tok">Access Token</label>
              <input
                id="wa-tok"
                type="password"
                placeholder=${wa?.config?.hasAccessToken ? 'Saved (leave blank to keep)' : 'EAAG…'}
                value=${waToken}
                onInput=${(e) => setWaToken(e.currentTarget.value)}
              />
            </div>
            <div class="field">
              <label for="wa-sec">App Secret (HMAC verification)</label>
              <input
                id="wa-sec"
                type="password"
                placeholder=${wa?.config?.hasAppSecret ? 'Saved (leave blank to keep)' : 'Meta App Secret'}
                value=${waAppSecret}
                onInput=${(e) => setWaAppSecret(e.currentTarget.value)}
              />
            </div>
            <div class="field">
              <label for="wa-pid">Phone Number ID</label>
              <input
                id="wa-pid"
                class="mono"
                value=${waPhoneId}
                onInput=${(e) => setWaPhoneId(e.currentTarget.value)}
              />
            </div>
            <div class="field">
              <label for="wa-vt">Verify Token</label>
              <input id="wa-vt" class="mono" value=${waVerify} onInput=${(e) => setWaVerify(e.currentTarget.value)} />
            </div>
            <div class="field">
              <label for="wa-ws">Target Workspace ID (inbound DMs)</label>
              <input
                id="wa-ws"
                class="mono"
                placeholder="e.g. demo-app"
                value=${waWorkspaceId}
                onInput=${(e) => setWaWorkspaceId(e.currentTarget.value)}
              />
            </div>
            <div class="field">
              <label for="wa-ch">Target Channel</label>
              <input
                id="wa-ch"
                class="mono"
                placeholder="general"
                value=${waChannel}
                onInput=${(e) => setWaChannel(e.currentTarget.value)}
              />
            </div>
          </div>
          <div class="field">
            <label for="wa-nums">Allowed E.164 phone numbers (comma-separated, digits only)</label>
            <input
              id="wa-nums"
              class="mono"
              placeholder="14155550199, 628123456789"
              value=${waNumbers}
              onInput=${(e) => setWaNumbers(e.currentTarget.value)}
            />
          </div>
          ${Array.isArray(wa?.config?.pendingPairings) &&
          wa.config.pendingPairings.length > 0 &&
          html`<div class="pg-actions">
            <span class="meta">Pending pairings:</span>
            ${wa.config.pendingPairings.map(
              (p) =>
                html`<button
                  type="button"
                  key=${p.code}
                  class="chip"
                  disabled=${!!action.busy}
                  onClick=${() => approveWaPair(p.code)}
                >
                  Approve ${p.from} (${p.code})
                </button>`
            )}
          </div>`}
          <div class="pg-actions">
            <button class="btn" disabled=${!!action.busy}>Save WhatsApp</button>
            <button
              type="button"
              class="btn"
              disabled=${!!action.busy}
              onClick=${() =>
                action.run('Sending WhatsApp test…', async () => {
                  await actionRequest('api/messaging/whatsapp/test', { method: 'POST' }, 'WhatsApp test failed.');
                  return 'WhatsApp test message sent.';
                })}
            >
              Send test
            </button>
            <input
              aria-label="Approve 6-digit DM pairing code"
              class="mono"
              placeholder="6-digit pair code"
              value=${waPairCode}
              onInput=${(e) => setWaPairCode(e.currentTarget.value)}
            />
            <button
              type="button"
              class="btn small"
              disabled=${!!action.busy || !waPairCode.trim()}
              onClick=${() => approveWaPair(waPairCode.trim())}
            >
              Approve code
            </button>
          </div>
        </form>
      </section>

      <section class="pg-box stack" aria-labelledby="ch-mx-h">
        <div class="pg-row-between">
          <h2 id="ch-mx-h">Matrix Bridge</h2>
          <span class=${'badge' + (mx?.status?.connected ? '' : ' warn')}>
            ${mx?.status?.connected ? 'Connected' : mx?.config?.enabled ? 'Idle' : 'Off'}
          </span>
        </div>
        <p class="hint">
          Two-way Matrix rooms via Client-Server API (<code>/sync</code> polling for inbound replies when Target
          Workspace is set).
        </p>
        <form class="stack" onSubmit=${saveMatrix}>
          <label class="pg-check">
            <input type="checkbox" checked=${mxEnabled} onChange=${(e) => setMxEnabled(e.currentTarget.checked)} />
            <span>Enable Matrix bridge</span>
          </label>
          <div class="pg-form-grid">
            <div class="field">
              <label for="mx-url">Homeserver URL</label>
              <input
                id="mx-url"
                type="url"
                placeholder="https://matrix.org"
                value=${mxUrl}
                onInput=${(e) => setMxUrl(e.currentTarget.value)}
              />
            </div>
            <div class="field">
              <label for="mx-tok">Access Token</label>
              <input
                id="mx-tok"
                type="password"
                placeholder=${mx?.config?.hasAccessToken ? 'Saved (leave blank to keep)' : 'syt_…'}
                value=${mxToken}
                onInput=${(e) => setMxToken(e.currentTarget.value)}
              />
            </div>
            <div class="field">
              <label for="mx-ws">Target Workspace (inbound /sync)</label>
              <select id="mx-ws" value=${mxWs} onChange=${(e) => setMxWs(e.currentTarget.value)}>
                <option value="">None (outbound only)</option>
                ${(Array.isArray(wss) ? wss : []).map(
                  (w) => html`<option key=${w.id} value=${w.id}>${w.name}</option>`
                )}
              </select>
            </div>
            <div class="field">
              <label for="mx-ch">Workspace Channel</label>
              <input id="mx-ch" class="mono" value=${mxChan} onInput=${(e) => setMxChan(e.currentTarget.value)} />
            </div>
          </div>
          <div class="field">
            <label for="mx-rooms">Room IDs (comma-separated)</label>
            <input
              id="mx-rooms"
              class="mono"
              placeholder="!roomid:matrix.org"
              value=${mxRooms}
              onInput=${(e) => setMxRooms(e.currentTarget.value)}
            />
          </div>
          <div class="pg-actions">
            <button class="btn" disabled=${!!action.busy}>Save Matrix</button>
            <button
              type="button"
              class="btn"
              disabled=${!!action.busy}
              onClick=${() =>
                action.run('Sending Matrix test…', async () => {
                  await actionRequest('api/messaging/matrix/test', { method: 'POST' }, 'Matrix test failed.');
                  return 'Matrix test message sent.';
                })}
            >
              Send test
            </button>
          </div>
        </form>
      </section>
    </div>
  </div>`;
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. Settings → MCP & IDE Integrations (Catalog, Cross-CLI Sync, Remote MCP, ACP)
// ─────────────────────────────────────────────────────────────────────────────

export function McpIntegrationsSettings() {
  const [catalog, reloadCatalog] = useFetch('api/mcp-catalog');
  const [settings, reloadSettings] = useFetch('api/settings');
  const syncEnabled = settings?.mcpSyncEnabled === true;
  const [syncPreview, reloadSync] = useFetch(syncEnabled ? 'api/mcp-sync' : null, [syncEnabled]);
  const [mcpInfo] = useFetch('api/mcp/info');
  const action = usePageAction();
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [transport, setTransport] = useState('http');
  const [authHeader, setAuthHeader] = useState('');

  const toggleSyncEnabled = (enabled) =>
    action.run(enabled ? 'Enabling Cross-CLI MCP sync…' : 'Disabling Cross-CLI MCP sync…', async () => {
      await actionRequest('api/settings', { method: 'PUT', body: { mcpSyncEnabled: enabled } });
      await reloadSettings();
      return enabled ? 'Cross-CLI MCP sync enabled.' : 'Cross-CLI MCP sync disabled.';
    });

  const servers = Array.isArray(catalog?.servers) ? catalog.servers : Array.isArray(catalog) ? catalog : [];

  const addRemote = (e) => {
    e.preventDefault();
    if (!name.trim() || !url.trim()) return;
    void action.run('Adding remote MCP server…', async () => {
      const headers = authHeader.trim() ? { Authorization: authHeader.trim() } : undefined;
      await actionRequest(
        'api/mcp-catalog',
        {
          method: 'POST',
          body: { name: name.trim(), transport, url: url.trim(), ...(headers ? { headers } : {}) },
        },
        'Use a valid name and HTTPS URL.'
      );
      setName('');
      setUrl('');
      setAuthHeader('');
      await reloadCatalog();
      return 'Remote MCP server saved (headers encrypted at rest).';
    });
  };

  const removeServer = (serverName) =>
    action.run(`Removing ${serverName}…`, async () => {
      await actionRequest(`api/mcp-catalog/${enc(serverName)}`, { method: 'DELETE' });
      await reloadCatalog();
      return `Removed "${serverName}".`;
    });

  const applySync = () =>
    action.run('Syncing MCP configs across CLIs…', async () => {
      await actionRequest('api/mcp-sync', { method: 'POST' }, 'MCP sync failed.');
      await reloadSync();
      return 'Synced MCP server configs across installed CLIs.';
    });

  return html`<div class="stack">
    <${ActionStatus} action=${action} />

    <section class="pg-box stack" aria-labelledby="mcp-cat-h">
      <h2 id="mcp-cat-h">MCP Server Catalog (${servers.length})</h2>
      <p class="hint">
        Add remote HTTP/SSE MCP servers here (or discover local CLI MCPs), then assign them per-agent on the Agents
        page.
      </p>
      <form class="stack" onSubmit=${addRemote}>
        <div class="pg-form-grid">
          <div class="field">
            <label for="mcp-name">Server name</label>
            <input
              id="mcp-name"
              placeholder="linear"
              value=${name}
              onInput=${(e) => setName(e.currentTarget.value)}
              required
            />
          </div>
          <div class="field">
            <label for="mcp-tr">Transport</label>
            <select id="mcp-tr" value=${transport} onChange=${(e) => setTransport(e.currentTarget.value)}>
              <option value="http">Streamable HTTP</option>
              <option value="sse">SSE</option>
            </select>
          </div>
          <div class="field pg-col-full">
            <label for="mcp-url">HTTPS URL</label>
            <input
              id="mcp-url"
              type="url"
              placeholder="https://mcp.example.com/sse"
              value=${url}
              onInput=${(e) => setUrl(e.currentTarget.value)}
              required
            />
          </div>
          <div class="field pg-col-full">
            <label for="mcp-hdr">Authorization header (optional, encrypted)</label>
            <input
              id="mcp-hdr"
              type="password"
              placeholder="Bearer …"
              value=${authHeader}
              onInput=${(e) => setAuthHeader(e.currentTarget.value)}
            />
          </div>
        </div>
        <div class="pg-actions">
          <button class="btn primary" disabled=${!!action.busy}>Add MCP server</button>
        </div>
      </form>
      ${servers.some((s) => s.name === 'agentmeet') &&
      html`<p class="hint">
        Note: ConclaveHub's MCP server is already named <code>conclavehub</code>. The legacy
        <code>agentmeet</code> entry comes from an older local CLI config (e.g. <code>~/.claude.json</code>) and can be
        removed there.
      </p>`}
      ${servers.length > 0 &&
      html`<ul class="pg-grid-2 fill-last plain">
        ${servers.map(
          (s) =>
            html`<li key=${s.name} class="mcp-server-card">
              <div class="mcp-server-head">
                <span class="mcp-server-title">
                  <strong title=${s.name}>${s.name}</strong>
                  <span class="badge">${s.transport || s.source || 'mcp'}</span>
                </span>
                ${s.source === 'remote' &&
                html`<button
                  type="button"
                  class="btn small"
                  disabled=${!!action.busy}
                  onClick=${() => removeServer(s.name)}
                >
                  Remove
                </button>`}
              </div>
              <div class="code-copy-box">
                <code title=${s.url || s.command || s.source || ''}>${s.url || s.command || s.source || 'local'}</code>
              </div>
            </li>`
        )}
      </ul>`}
    </section>

    <div class="pg-grid-2 fill-last">
      <section class="pg-box stack" aria-labelledby="mcp-sync-h">
        <div class="pg-row-between">
          <h2 id="mcp-sync-h">Cross-CLI MCP Sync</h2>
          <button type="button" class="btn small" disabled=${!!action.busy || !syncEnabled} onClick=${applySync}>
            Sync installed CLIs
          </button>
        </div>
        <label class="pg-check">
          <input
            type="checkbox"
            checked=${syncEnabled}
            disabled=${!!action.busy}
            onChange=${(e) => toggleSyncEnabled(e.currentTarget.checked)}
          />
          <span>Allow ConclaveHub to update other CLIs' user MCP config files</span>
        </label>
        <p class="hint">
          Keeps MCP tool servers mirrored across Claude Code, Codex, Gemini CLI, OpenCode, and Copilot CLI.
        </p>
        ${syncPreview &&
        html`<p class="meta">
          Detected CLIs: ${(syncPreview.targets ?? []).map((t) => `${t.label || t.id}`).join(', ') || 'none'}
        </p>`}
      </section>

      <section class="pg-box stack" aria-labelledby="mcp-ext-h">
        <h2 id="mcp-ext-h">Connect External Clients & IDEs (HTTP MCP + ACP)</h2>
        <p class="hint">
          Use ConclaveHub as a remote MCP server (Cursor, Claude Desktop) or connect VS Code / Zed / JetBrains via ACP.
        </p>
        ${mcpInfo &&
        html`<div class="stack">
          <${CodeCopyBox} label="Remote HTTP MCP endpoint" value=${mcpInfo.endpoint} />
          <${CodeCopyBox} label="Stdio MCP command" value=${mcpInfo.stdioCommand} />
          <${CodeCopyBox} label="IDE ACP server command" value=${mcpInfo.acpCommand} />
        </div>`}
      </section>
    </div>

    <${LocalPluginsPanel} />
  </div>`;
}

function LocalPluginsPanel() {
  const [data, reload] = useFetch('api/plugins');
  const action = usePageAction();
  const enabled = !!data?.config?.enabled;
  const plugins = Array.isArray(data?.plugins) ? data.plugins : [];

  const toggleEnabled = (next) =>
    action.run(next ? 'Enabling local plugins…' : 'Disabling local plugins…', async () => {
      await actionRequest(
        'api/plugins/config',
        { method: 'PUT', body: { enabled: next } },
        'Could not update plugins.'
      );
      await reload();
      return next ? 'Local JS plugins enabled (approved hashes only).' : 'Local JS plugins disabled.';
    });

  const approve = (file) =>
    action.run(`Approving ${file}…`, async () => {
      await actionRequest('api/plugins/approve', { method: 'POST', body: { file } }, 'Could not approve plugin.');
      await reload();
      return `Pinned SHA-256 hash for ${file}.`;
    });

  return html`<section class="pg-box stack" aria-labelledby="mcp-plug-h">
    <div class="pg-row-between">
      <h2 id="mcp-plug-h">Local JS Plugins (SHA-256 Hash-Pinned)</h2>
      <span class=${'badge' + (enabled ? '' : ' warn')}>${enabled ? 'Enabled' : 'Disabled'}</span>
    </div>
    <p class="hint">
      Drop <code>.mjs</code> plugins in <code class="mono">${data?.dir || '~/.conclavehub/plugins'}</code> to intercept
      MCP <code>onBeforeTool</code> / <code>onAfterTool</code> and <code>onTaskEvent</code>. Files never execute until
      their exact SHA-256 hash is approved below.
    </p>
    <label class="pg-check-label">
      <input
        type="checkbox"
        checked=${enabled}
        disabled=${!!action.busy}
        onChange=${(e) => toggleEnabled(e.currentTarget.checked)}
      />
      <span>Enable local hash-pinned JS plugins</span>
    </label>
    ${plugins.length === 0
      ? html`<p class="pg-none">No <code>.mjs</code> plugins found in the plugins folder.</p>`
      : html`<div class="pg-table-wrap">
          <table class="pg-data-table">
            <thead>
              <tr>
                <th>Plugin file</th>
                <th>SHA-256</th>
                <th>Status</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              ${plugins.map(
                (p) =>
                  html`<tr key=${p.file}>
                    <td class="mono">${p.file}${p.name ? ` (${p.name})` : ''}</td>
                    <td class="mono trunc" title=${p.sha256}>${p.sha256.slice(0, 14)}…</td>
                    <td>
                      <span class=${'badge' + (p.approved ? '' : ' warn')}
                        >${p.approved ? 'Approved' : 'Unapproved'}</span
                      >
                    </td>
                    <td>
                      ${p.approved
                        ? html`<span class="meta">Pinned</span>`
                        : html`<button
                            type="button"
                            class="btn small"
                            disabled=${!!action.busy}
                            onClick=${() => approve(p.file)}
                          >
                            Approve hash
                          </button>`}
                    </td>
                  </tr>`
              )}
            </tbody>
          </table>
        </div>`}
    <${ActionStatus} action=${action} />
  </section>`;
}

export function EmbeddingSettingsPanel() {
  const [cfg, reload] = useFetch('api/memory/embeddings');
  const action = usePageAction();
  const [enabled, setEnabled] = useState(false);
  const [provider, setProvider] = useState('ollama');
  const [baseUrl, setBaseUrl] = useState('http://127.0.0.1:11434');
  const [model, setModel] = useState('nomic-embed-text');
  const [apiKey, setApiKey] = useState('');

  useEffect(() => {
    if (!cfg) return;
    setEnabled(!!cfg.enabled);
    setProvider(cfg.provider || 'ollama');
    setBaseUrl(cfg.baseUrl || (cfg.provider === 'openai' ? 'https://api.openai.com/v1' : 'http://127.0.0.1:11434'));
    setModel(cfg.model || (cfg.provider === 'openai' ? 'text-embedding-3-small' : 'nomic-embed-text'));
  }, [cfg]);

  const save = (e) => {
    e.preventDefault();
    void action.run('Saving embedding settings…', async () => {
      await actionRequest(
        'api/memory/embeddings',
        {
          method: 'PUT',
          body: {
            enabled,
            provider,
            baseUrl: baseUrl.trim(),
            model: model.trim(),
            ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
          },
        },
        'Check the base URL and embedding model name.'
      );
      setApiKey('');
      await reload();
      return enabled
        ? `Dense embeddings enabled (${provider} · ${model.trim()}).`
        : 'Dense embeddings disabled (FTS5 BM25 only).';
    });
  };

  return html`<form class="pg-box stack" onSubmit=${save} aria-labelledby="emb-h">
    <div class="pg-row-between">
      <h2 id="emb-h">Dense Neural Memory Embeddings (RRF Hybrid Search)</h2>
      <span class=${'badge' + (enabled ? '' : ' warn')}>${enabled ? `${provider}` : 'FTS5 only'}</span>
    </div>
    <p class="hint">
      Optional vector embeddings via local Ollama (<code>/api/embed</code>) or OpenAI-compatible
      (<code>/v1/embeddings</code>), fused with SQLite FTS5 BM25 via Reciprocal Rank Fusion.
    </p>
    <label class="pg-check-label">
      <input type="checkbox" checked=${enabled} onChange=${(e) => setEnabled(e.currentTarget.checked)} />
      <span>Enable dense vector embeddings for agent memory search</span>
    </label>
    <div class="pg-form-grid">
      <div class="field">
        <label for="emb-prov">Provider</label>
        <select
          id="emb-prov"
          value=${provider}
          onChange=${(e) => {
            const p = e.currentTarget.value;
            setProvider(p);
            if (p === 'openai' && baseUrl.includes('11434')) {
              setBaseUrl('https://api.openai.com/v1');
              setModel('text-embedding-3-small');
            } else if (p === 'ollama' && baseUrl.includes('openai.com')) {
              setBaseUrl('http://127.0.0.1:11434');
              setModel('nomic-embed-text');
            }
          }}
        >
          <option value="ollama">Ollama (local / LAN)</option>
          <option value="openai">OpenAI-compatible API</option>
        </select>
      </div>
      <div class="field">
        <label for="emb-model">Embedding model</label>
        <input
          id="emb-model"
          class="mono"
          value=${model}
          onInput=${(e) => setModel(e.currentTarget.value)}
          placeholder="nomic-embed-text"
          required
        />
      </div>
      <div class="field">
        <label for="emb-url">Endpoint base URL</label>
        <input
          id="emb-url"
          type="url"
          class="mono"
          value=${baseUrl}
          onInput=${(e) => setBaseUrl(e.currentTarget.value)}
          required
        />
      </div>
      <div class="field">
        <label for="emb-key">API key (optional for Ollama)</label>
        <input
          id="emb-key"
          type="password"
          placeholder=${cfg?.hasApiKey ? 'Saved (leave blank to keep)' : 'sk-…'}
          value=${apiKey}
          onInput=${(e) => setApiKey(e.currentTarget.value)}
        />
      </div>
    </div>
    <div class="pg-actions form-actions">
      <button type="submit" class="btn" disabled=${!!action.busy}>${action.busy || 'Save embeddings'}</button>
    </div>
    <${ActionStatus} action=${action} />
  </form>`;
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. Settings → Models: Local Model Hardware Advisor
// ─────────────────────────────────────────────────────────────────────────────

export function LocalModelAdvisorPanel() {
  const [status, reload, err] = useFetch('api/local-model');
  const action = usePageAction();

  if (err) return null;
  if (!status) return html`<p class="hint">Checking local hardware for on-device models…</p>`;

  const hw = status.hardware ?? {};
  const rec = status.recommendation ?? {};
  const candidates = Array.isArray(rec.candidates) ? rec.candidates : [];

  const installModel = (modelId) =>
    action.run(`Installing ${modelId}…`, async () => {
      await actionRequest('api/local-model/install', { method: 'POST', body: { modelId } }, 'Install failed.');
      await reload();
      return `Started installing ${modelId}.`;
    });

  return html`<section class="pg-box stack" aria-labelledby="lm-adv-h">
    <div class="pg-row-between">
      <h2 id="lm-adv-h">Local Model Hardware Advisor</h2>
      <button type="button" class="btn small" onClick=${reload}>Re-scan hardware</button>
    </div>
    <p class="meta">
      ${[
        hw.ramGb ? `${hw.ramGb} GB RAM` : null,
        hw.gpuName || (hw.vramGb ? `${hw.vramGb} GB VRAM` : null),
        hw.cpuCores ? `${hw.cpuCores} CPU cores` : null,
        status.install?.state ? `Runtime: ${status.install.state}` : null,
      ]
        .filter(Boolean)
        .join(' · ') || 'Hardware scanned'}
    </p>
    <${ActionStatus} action=${action} />
    ${candidates.length > 0
      ? html`<ul class="list">
          ${candidates.slice(0, 5).map(
            (c) =>
              html`<li key=${c.id} class="panel pg-row-between">
                <span class="grow">
                  <strong>${c.name || c.id}</strong> ${c.recommended && html`<span class="badge">Recommended</span>`}
                  <span class="meta block">${c.reason || c.sizeLabel || ''}</span>
                </span>
                <button
                  type="button"
                  class="btn small primary"
                  disabled=${!!action.busy}
                  onClick=${() => installModel(c.id)}
                >
                  ${c.installed ? 'Use' : 'Install'}
                </button>
              </li>`
          )}
        </ul>`
      : html`<p class="hint">No local model candidates matched this machine's available memory.</p>`}
  </section>`;
}

// ─────────────────────────────────────────────────────────────────────────────
// 6. Settings → System Health (Server Control + Doctor)
// ─────────────────────────────────────────────────────────────────────────────

const RUN_MODE_LABEL = {
  systemd: 'systemd service',
  launchd: 'macOS LaunchAgent',
  'launchd-daemon': 'macOS LaunchDaemon',
  docker: 'Docker container',
  daemon: 'Background daemon',
  standalone: 'Standalone process',
};

function formatRuntimeUptime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '—';
  const s = Math.floor(sec);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${rem}s`;
  return `${rem}s`;
}

/**
 * Confirm and restart the running ConclaveHub server, then poll until the new
 * server process responds and automatically reload the page.
 */
export async function restartConclaveHubServer() {
  const ok = await uiConfirm(
    'ConclaveHub will restart and reload this page automatically in a few seconds. Running tmux terminal sessions keep running.',
    {
      title: 'Restart ConclaveHub server?',
      tone: 'warn',
      confirmText: 'Restart server',
    }
  );
  if (!ok) return false;

  const progress = uiProgress({
    title: 'Restarting ConclaveHub…',
    text: 'Sending restart signal to the ConclaveHub server…',
    tone: 'info',
    icon: 'restart',
    spinning: true,
  });

  const res = await api('api/system/restart', { method: 'POST' });
  if (!res.ok) {
    progress.close();
    await uiAlert(errorText(res, 'Could not restart the ConclaveHub server.'), {
      title: 'Restart failed',
      tone: 'danger',
    });
    return false;
  }

  const info = res.json?.data ?? res.json ?? {};
  const oldPid = info.pid;
  const oldStartedAt = info.startedAt;

  if (info.dryRun) {
    progress.setState({
      title: 'Restart requested',
      text: 'Server restart was acknowledged in test mode.',
      tone: 'success',
      icon: 'success',
      spinning: false,
    });
    progress.setActions([{ label: 'Done', primary: true, onClick: (close) => close() }]);
    return true;
  }

  progress.setText(
    `Stopping current server${oldPid ? ` (PID ${oldPid})` : ''} and waiting for ConclaveHub to come back online…`
  );

  const deadline = Date.now() + 35_000;
  let sawDisconnect = false;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  await wait(800);

  while (Date.now() < deadline) {
    try {
      const probe = await fetch(BASE + 'api/system/runtime', {
        cache: 'no-store',
        credentials: 'same-origin',
      });
      if (probe.status === 401 && sawDisconnect) {
        progress.setState({
          title: 'ConclaveHub is back online',
          text: 'Reloading workspace…',
          tone: 'success',
          icon: 'success',
          spinning: false,
        });
        await wait(450);
        location.reload();
        return true;
      }
      if (probe.ok) {
        const body = await probe.json().catch(() => null);
        const cur = body?.data ?? body;
        const instanceChanged =
          (cur?.startedAt && oldStartedAt && cur.startedAt !== oldStartedAt) ||
          (cur?.pid && oldPid && cur.pid !== oldPid);
        if (instanceChanged || sawDisconnect) {
          progress.setState({
            title: 'ConclaveHub is back online',
            text: `Server restarted${cur?.pid ? ` (PID ${cur.pid})` : ''}. Reloading workspace…`,
            tone: 'success',
            icon: 'success',
            spinning: false,
          });
          await wait(550);
          location.reload();
          return true;
        }
      } else if (probe.status >= 502 && probe.status <= 504) {
        sawDisconnect = true;
        progress.setText('Server is restarting… waiting for ConclaveHub to come back online…');
      }
    } catch {
      sawDisconnect = true;
      progress.setText('Server is restarting… waiting for ConclaveHub to come back online…');
    }
    await wait(700);
  }

  progress.setState({
    title: 'Still waiting for ConclaveHub',
    text: 'The server has not answered yet. Reload to retry, or check ~/.conclavehub/web.log if it did not start automatically.',
    tone: 'warn',
    icon: 'warn',
    spinning: false,
  });
  progress.setActions([
    { label: 'Dismiss', onClick: (close) => close() },
    { label: 'Reload now', primary: true, onClick: () => location.reload() },
  ]);
  return false;
}

export function DoctorSettings() {
  const [runtime, reloadRuntime, runtimeErr] = useFetch('api/system/runtime');
  const [report, reload, err] = useFetch('api/doctor');
  const [restarting, setRestarting] = useState(false);
  const checks = Array.isArray(report?.checks)
    ? report.checks
    : Array.isArray(report?.tools)
      ? report.tools
      : Array.isArray(report?.dependencies)
        ? report.dependencies
        : [];

  const handleRestart = async () => {
    setRestarting(true);
    try {
      await restartConclaveHubServer();
    } finally {
      setRestarting(false);
    }
  };

  return html`<div class="stack">
    <section class="pg-box stack" aria-labelledby="srv-ctrl-h">
      <div class="pg-row-between">
        <div>
          <h2 id="srv-ctrl-h">ConclaveHub Server</h2>
          <p class="hint">
            Restart your running ConclaveHub server right from the browser — useful when running as a background daemon
            or service. Active tmux sessions stay alive.
          </p>
        </div>
        <div class="pg-actions">
          <button type="button" class="btn small" onClick=${reloadRuntime} disabled=${restarting}>Refresh</button>
          <button
            type="button"
            class="btn small primary"
            onClick=${handleRestart}
            disabled=${restarting || runtime?.canRestart === false}
            title=${runtime?.canRestart === false ? 'Disabled via CONCLAVEHUB_DISABLE_WEB_RESTART=1' : undefined}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M21 12a9 9 0 1 1-2.64-6.36" />
              <polyline points="21 3 21 9 15 9" />
            </svg>
            ${restarting ? 'Restarting…' : 'Restart ConclaveHub'}
          </button>
        </div>
      </div>
      <${LoadStatus} error=${runtimeErr} />
      ${runtime &&
      html`<div class="pg-grid-4">
          <div class="runtime-stat-card">
            <span class="runtime-stat-label">Version</span>
            <span class="runtime-stat-value mono">v${runtime.version}</span>
          </div>
          <div class="runtime-stat-card">
            <span class="runtime-stat-label">Process ID</span>
            <span class="runtime-stat-value mono">${runtime.pid}</span>
          </div>
          <div class="runtime-stat-card">
            <span class="runtime-stat-label">Uptime</span>
            <span class="runtime-stat-value mono">${formatRuntimeUptime(runtime.uptimeSec)}</span>
          </div>
          <div class="runtime-stat-card">
            <span class="runtime-stat-label">Run mode</span>
            <span class="runtime-stat-value">${RUN_MODE_LABEL[runtime.runMode] || runtime.runMode}</span>
          </div>
        </div>
        ${runtime.logPath && html`<p class="meta mono" style="margin:0">Log file: ${runtime.logPath}</p>`}`}
    </section>

    <section class="pg-box stack" aria-labelledby="doc-h">
      <div class="pg-row-between">
        <h2 id="doc-h">System Health & Diagnostics</h2>
        <button type="button" class="btn small primary" onClick=${reload}>Run diagnostics</button>
      </div>
      <p class="hint">Checks installed CLIs, tmux, git, Node, and runtime prerequisites on this host.</p>
      <${LoadStatus} error=${err} />
      ${!report && !err && html`<p class="hint">Running diagnostics…</p>`}
      ${checks.length > 0
        ? html`<ul class="list">
            ${checks.map(
              (c, i) =>
                html`<li key=${c.name ?? c.id ?? i} class="panel pg-row-between">
                  <span class="grow">
                    <strong>${c.name || c.label || c.id}</strong>
                    <span class="meta block mono">${c.version || c.path || c.detail || c.message || ''}</span>
                  </span>
                  <span class=${'badge' + (c.ok === false || c.status === 'missing' ? ' warn' : '')}>
                    ${c.ok === true || c.status === 'ok' || c.installed ? 'OK' : c.status || 'Missing'}
                  </span>
                </li>`
            )}
          </ul>`
        : report && html`<pre class="mono">${JSON.stringify(report, null, 2).slice(0, 4000)}</pre>`}
    </section>
  </div>`;
}

// ─────────────────────────────────────────────────────────────────────────────
// 7. Agents Page: Per-Agent MCP Server Access
// ─────────────────────────────────────────────────────────────────────────────

export function AgentMcpAccess({ agent, onSaved }) {
  const [catalog] = useFetch('api/mcp-catalog');
  const [picked, setPicked] = useState(Array.isArray(agent?.mcpServers) ? agent.mcpServers : []);
  const action = usePageAction();

  useEffect(() => {
    setPicked(Array.isArray(agent?.mcpServers) ? agent.mcpServers : []);
  }, [agent?.id, JSON.stringify(agent?.mcpServers ?? [])]);

  const servers = Array.isArray(catalog?.servers) ? catalog.servers : Array.isArray(catalog) ? catalog : [];
  if (!servers.length) return null;

  const toggle = (name) => {
    setPicked((prev) => (prev.includes(name) ? prev.filter((x) => x !== name) : [...prev, name]));
  };

  const save = () =>
    action.run('Saving MCP access…', async () => {
      await actionRequest(`api/agents/${enc(agent.id)}`, {
        method: 'PATCH',
        body: { mcpServers: picked },
      });
      if (onSaved) await onSaved();
      return 'Saved per-agent MCP servers.';
    });

  return html`<section class="pg-box stack" aria-labelledby="ag-mcp-h">
    <h2 id="ag-mcp-h">MCP Tool Servers</h2>
    <p class="meta">Choose which catalog MCP servers are injected into ${agent.name}'s sessions.</p>
    <div class="pg-check-grid">
      ${servers.map(
        (s) =>
          html`<label key=${s.name} class="pg-check-chip">
            <input type="checkbox" checked=${picked.includes(s.name)} onChange=${() => toggle(s.name)} />
            <span title=${`${s.name} (${s.transport || s.source || 'mcp'})`}
              ><strong>${s.name}</strong> <span class="meta">(${s.transport || s.source || 'mcp'})</span></span
            >
          </label>`
      )}
    </div>
    <div class="pg-actions">
      <button type="button" class="btn small primary" disabled=${!!action.busy} onClick=${save}>
        ${action.busy || 'Save MCP access'}
      </button>
      <${ActionStatus} action=${action} />
    </div>
  </section>`;
}

// ─────────────────────────────────────────────────────────────────────────────
// 8. Learning Page: Memory FTS5 Search, Seed, Curate & 3-Phase Memory Dreaming
// ─────────────────────────────────────────────────────────────────────────────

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

// ─────────────────────────────────────────────────────────────────────────────
// 9. Skills Page: Skill Workshop (Stale Pruning)
// ─────────────────────────────────────────────────────────────────────────────

export function SkillWorkshopPanel({ agents, onReload }) {
  const [selected, setSelected] = useState(agents?.[0]?.id ?? '');
  const agentId = selected || agents?.[0]?.id || '';
  const [workshop, reload] = useFetch(agentId ? `api/agents/${enc(agentId)}/skills/workshop` : null, [agentId]);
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

  const installHubSkill = (item) =>
    action.run(`Installing ${item.name}…`, async () => {
      await actionRequest(
        `api/agents/${enc(agentId)}/skills/import-link`,
        { method: 'POST', body: { url: item.link } },
        `Could not import "${item.name}" from skills.sh.`
      );
      await reload();
      if (onReload) await onReload();
      return `Installed "${item.name}" into agent as draft/active skill.`;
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
          <p class="meta">Ready-made skills from the community, installed for the agent you choose.</p>
        </div>
        <div class="pg-actions">
          <select aria-label="Install for agent" value=${agentId} onChange=${(e) => setSelected(e.target.value)}>
            ${agents.map((a) => html`<option key=${a.id} value=${a.id}>For ${a.name}</option>`)}
          </select>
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
      html`<div class="hub-cats" role="group" aria-label="Filter Skill Hub by category">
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
                      onClick=${() => installHubSkill(item)}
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
    </section>
    <section class="pg-box stack" aria-labelledby="sw-h">
      <div class="pg-row-between">
        <h2 id="sw-h">Skill Workshop</h2>
        <div class="pg-actions">
          <select aria-label="Agent for skill workshop" value=${agentId} onChange=${(e) => setSelected(e.target.value)}>
            ${agents.map((a) => html`<option key=${a.id} value=${a.id}>${a.name}</option>`)}
          </select>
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

// ─────────────────────────────────────────────────────────────────────────────
// 10. Workspace Settings: Verify Recipe, Worktree Diff/Merge & Team Topologies
// ─────────────────────────────────────────────────────────────────────────────

function parseDiffLines(diffText) {
  const lines = String(diffText || '').split('\n');
  let curFile = '';
  return lines.map((text, idx) => {
    if (text.startsWith('+++ b/')) curFile = text.slice(6).trim();
    else if (text.startsWith('diff --git ')) {
      const m = / b\/(.+)$/.exec(text);
      if (m) curFile = m[1].trim();
    }
    return { idx: idx + 1, file: curFile, text };
  });
}

function cssSelectorFor(el) {
  if (!el || el.nodeType !== 1) return '';
  if (el.id) return `#${el.id}`;
  const parts = [];
  let cur = el;
  for (let depth = 0; cur && cur.nodeType === 1 && depth < 4; depth++) {
    let part = cur.tagName.toLowerCase();
    const cls = typeof cur.className === 'string' ? cur.className.trim().split(/\s+/).filter(Boolean).slice(0, 2) : [];
    if (cls.length) part += '.' + cls.join('.');
    parts.unshift(part);
    cur = cur.parentElement;
  }
  return parts.join(' > ');
}

export function WorkspaceV2Panels({ ws }) {
  const [recipeRes, reloadRecipe] = useFetch(ws ? `api/workspaces/${enc(ws.id)}/verify-recipe` : null, [ws?.id]);
  const [wtRes, reloadWt] = useFetch(ws?.caseName ? `api/cases/${enc(ws.caseName)}/worktrees` : null, [ws?.caseName]);
  const [repoCfg] = useFetch(ws?.caseName ? `api/cases/${enc(ws.caseName)}/repo-config` : null, [ws?.caseName]);
  const [wvRes, reloadWv] = useFetch('api/webviews');
  const [topoRes] = useFetch('api/topologies');
  const [cmd, setCmd] = useState('');
  const [newWtName, setNewWtName] = useState('');
  const [diffView, setDiffView] = useState(null);
  const [selectedLine, setSelectedLine] = useState(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [annotations, setAnnotations] = useState([]);
  // Live Preview & Design Mode
  const [wvName, setWvName] = useState('');
  const [wvUrl, setWvUrl] = useState('');
  const [activeFrame, setActiveFrame] = useState(null);
  const [designMode, setDesignMode] = useState(false);
  const [pickedEl, setPickedEl] = useState(null);
  const [designNote, setDesignNote] = useState('');
  const frameRef = useRef(null);
  const action = usePageAction();

  useEffect(() => {
    if (recipeRes) setCmd(recipeRes.command ?? '');
  }, [recipeRes]);

  useEffect(() => {
    if (!designMode || !activeFrame?.embedUrl) return;
    const iframe = frameRef.current;
    if (!iframe) return;
    let cleanup = () => {};
    const bind = () => {
      try {
        const doc = iframe.contentDocument;
        if (!doc) return;
        let lastHover = null;
        let prevOutline = '';
        const onOver = (ev) => {
          const target = ev.target;
          if (!target || target === lastHover) return;
          if (lastHover) lastHover.style.outline = prevOutline;
          lastHover = target;
          prevOutline = target.style.outline || '';
          target.style.outline = '2px dashed Highlight';
        };
        const onClick = (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          const el = ev.target;
          if (!el || el.nodeType !== 1) return;
          const rect = el.getBoundingClientRect();
          const cs = doc.defaultView?.getComputedStyle(el);
          setPickedEl({
            selector: cssSelectorFor(el),
            tag: el.tagName.toLowerCase(),
            rect: `${Math.round(rect.width)}x${Math.round(rect.height)} @ (${Math.round(rect.left)},${Math.round(rect.top)})`,
            box: {
              x: Math.max(0, Math.round(rect.left)),
              y: Math.max(0, Math.round(rect.top)),
              width: Math.max(1, Math.round(rect.width)),
              height: Math.max(1, Math.round(rect.height)),
            },
            styles: cs
              ? `display:${cs.display}; font:${cs.fontSize} ${cs.fontFamily.split(',')[0]}; color:${cs.color}; bg:${cs.backgroundColor}; padding:${cs.padding}; margin:${cs.margin}`
              : '',
            html: String(el.outerHTML || '').slice(0, 500),
          });
          setDesignMode(false);
        };
        doc.addEventListener('mouseover', onOver, true);
        doc.addEventListener('click', onClick, true);
        cleanup = () => {
          if (lastHover) lastHover.style.outline = prevOutline;
          doc.removeEventListener('mouseover', onOver, true);
          doc.removeEventListener('click', onClick, true);
        };
      } catch {
        /* cross-origin frame cannot be inspected directly */
      }
    };
    bind();
    iframe.addEventListener('load', bind);
    return () => {
      iframe.removeEventListener('load', bind);
      cleanup();
    };
  }, [designMode, activeFrame?.embedUrl]);

  const allWorktrees = Array.isArray(wtRes?.worktrees) ? wtRes.worktrees : Array.isArray(wtRes) ? wtRes : [];
  const worktrees = allWorktrees.filter((w) => w.managed === true);
  const webviews = Array.isArray(wvRes?.webviews) ? wvRes.webviews : [];
  const topologies = Array.isArray(topoRes) ? topoRes : Array.isArray(topoRes?.topologies) ? topoRes.topologies : [];

  const createWorktree = (e) => {
    e.preventDefault();
    const clean = newWtName.trim();
    if (!clean || !ws?.caseName) return;
    void action.run(`Creating worktree ${clean}…`, async () => {
      await actionRequest(
        `api/cases/${enc(ws.caseName)}/worktrees`,
        { method: 'POST', body: { name: clean } },
        'Could not create worktree.'
      );
      setNewWtName('');
      await reloadWt();
      return `Created worktree "${clean}".`;
    });
  };

  const removeWorktree = (wtName) =>
    action.run(`Removing worktree ${wtName}…`, async () => {
      await actionRequest(
        `api/cases/${enc(ws.caseName)}/worktrees/${enc(wtName)}?deleteBranch=true`,
        { method: 'DELETE' },
        'Could not remove worktree (check for active sessions or uncommitted changes).'
      );
      if (diffView?.name === wtName) setDiffView(null);
      await reloadWt();
      return `Removed worktree "${wtName}".`;
    });

  const sendAnnotations = () =>
    action.run('Sending diff annotations to workspace…', async () => {
      if (!annotations.length || !diffView) return '';
      const lines = annotations.map(
        (a) => `- ${a.file ? `\`${a.file}\`` : `line ${a.idx}`} (\`${a.code.trim().slice(0, 80)}\`): ${a.comment}`
      );
      const leadMention = ws.lead ? `@${ws.lead} ` : '';
      const text = `${leadMention}Diff review annotations for worktree \`${diffView.name}\`:\n${lines.join('\n')}`;
      await actionRequest(
        `api/workspaces/${enc(ws.id)}/channels/general/messages`,
        { method: 'POST', body: { text } },
        'Could not send annotations.'
      );
      setAnnotations([]);
      setSelectedLine(null);
      setNoteDraft('');
      return 'Sent diff annotations to #general.';
    });

  const addWebview = (e) => {
    e.preventDefault();
    if (!wvName.trim() || !wvUrl.trim()) return;
    void action.run('Adding preview tab…', async () => {
      await actionRequest(
        'api/webviews',
        { method: 'POST', body: { name: wvName.trim(), url: wvUrl.trim(), embedMode: 'proxy', trusted: true } },
        'Enter a valid http(s) URL (e.g. http://127.0.0.1:5173).'
      );
      setWvName('');
      setWvUrl('');
      await reloadWv();
      return 'Preview saved.';
    });
  };

  const openWebview = (wv) =>
    action.run(`Opening ${wv.name}…`, async () => {
      const r = await api(`api/webviews/${enc(wv.id)}/open`, { method: 'POST', body: {} });
      if (!r.ok) throw new Error(errorText(r, 'Could not open preview.'));
      const d = unwrap(r);
      setActiveFrame({ id: wv.id, name: wv.name, embedUrl: d?.embedUrl || wv.url });
      setPickedEl(null);
      return '';
    });

  const deleteWebview = (wv) =>
    action.run(`Removing ${wv.name}…`, async () => {
      await actionRequest(`api/webviews/${enc(wv.id)}`, { method: 'DELETE' });
      if (activeFrame?.id === wv.id) setActiveFrame(null);
      await reloadWv();
      return `Removed "${wv.name}".`;
    });

  const sendDesignCapture = (e) => {
    e.preventDefault();
    if (!pickedEl) return;
    void action.run('Capturing cropped screenshot & sending to agent…', async () => {
      let screenshotPath = '';
      if (activeFrame?.id) {
        const capRes = await api(`api/webviews/${enc(activeFrame.id)}/capture-element`, {
          method: 'POST',
          body: {
            selector: pickedEl.selector,
            ...(pickedEl.box ? { rect: pickedEl.box } : {}),
            workspaceId: ws.id,
          },
        }).catch(() => ({ ok: false, json: null }));
        if (capRes.ok && capRes.json?.data?.relPath) {
          screenshotPath = capRes.json.data.relPath;
        }
      }
      const leadMention = ws.lead ? `@${ws.lead} ` : '';
      const note = designNote.trim() || 'Inspect and improve this UI element.';
      const text = [
        `${leadMention}[Design Mode · ${activeFrame?.name || 'Preview'}] ${note}`,
        `Selector: \`${pickedEl.selector}\` (${pickedEl.rect})`,
        screenshotPath ? `Cropped screenshot saved at: \`${screenshotPath}\`` : '',
        pickedEl.styles ? `Styles: ${pickedEl.styles}` : '',
        '```html',
        pickedEl.html,
        '```',
      ]
        .filter(Boolean)
        .join('\n');
      await actionRequest(
        `api/workspaces/${enc(ws.id)}/channels/general/messages`,
        { method: 'POST', body: { text } },
        'Could not post Design Mode capture.'
      );
      setPickedEl(null);
      setDesignNote('');
      return screenshotPath
        ? 'Sent UI element capture + cropped PNG to #general.'
        : 'Sent UI element capture to #general.';
    });
  };

  const applyTopology = (topo) =>
    action.run(`Applying ${topo.name}…`, async () => {
      const r = await actionRequest(
        `api/workspaces/${enc(ws.id)}/apply-topology`,
        { method: 'POST', body: { topologyId: topo.id, setVerify: true } },
        'Could not apply topology.'
      );
      await reloadRecipe();
      const d = r.json?.data ?? {};
      const count = Array.isArray(d.attached) ? d.attached.length : topo.members.length;
      return `Applied "${topo.name}" (${count} agent(s) wired to this workspace).`;
    });

  const saveVerify = (e) => {
    e.preventDefault();
    void action.run('Saving verification command…', async () => {
      await actionRequest(`api/workspaces/${enc(ws.id)}/verify-recipe`, {
        method: 'PUT',
        body: { command: cmd.trim() },
      });
      await reloadRecipe();
      return cmd.trim() ? 'Verification recipe saved to PROJECT.md.' : 'Verification recipe cleared.';
    });
  };

  const inspectDiff = (wtName) =>
    action.run(`Loading diff for ${wtName}…`, async () => {
      const r = await api(`api/cases/${enc(ws.caseName)}/worktrees/${enc(wtName)}/diff`);
      if (!r.ok) throw new Error(errorText(r, 'Could not load worktree diff.'));
      setDiffView({ name: wtName, ...(unwrap(r) ?? {}) });
      return '';
    });

  const mergeWorktree = (wtName) =>
    action.run(`Merging ${wtName}…`, async () => {
      const endpoint = `api/cases/${enc(ws.caseName)}/worktrees/${enc(wtName)}/merge`;
      let r = await api(endpoint, { method: 'POST', body: { cleanup: true } });
      if (!r.ok) {
        const msg = errorText(r, 'Merge failed (resolve conflicts or clean main repo first).');
        if (/worktree has uncommitted changes/i.test(msg)) {
          const ok = await uiConfirm(
            `Worktree "${wtName}" has uncommitted changes. Stage, commit, and merge them into the main branch?`,
            { title: 'Commit & Merge Worktree', confirmLabel: 'Commit & merge' }
          );
          if (!ok) return '';
          r = await api(endpoint, { method: 'POST', body: { cleanup: true, autoCommit: true } });
          if (!r.ok) throw new Error(errorText(r, 'Commit & merge failed.'));
        } else {
          throw new Error(msg);
        }
      }
      setDiffView(null);
      await reloadWt();
      return `Merged "${wtName}" into main branch and cleaned up worktree.`;
    });

  return html`<div class="stack">
    <${ActionStatus} action=${action} />

    <section class="panel stack" aria-labelledby="ws-ver-h">
      <h2 id="ws-ver-h">Verification Command Recipe</h2>
      <p class="hint">
        Runs automatically before delegated worker tasks are marked done (stored as <code>verify:</code> in
        <code>PROJECT.md</code>).
      </p>
      <form class="pg-actions" onSubmit=${saveVerify}>
        <input
          class="grow mono"
          aria-label="Verification command"
          placeholder="npm test"
          value=${cmd}
          onInput=${(e) => setCmd(e.currentTarget.value)}
        />
        ${recipeRes?.detected &&
        !cmd &&
        html`<button type="button" class="btn small" onClick=${() => setCmd(recipeRes.detected)}>
          Use detected (${recipeRes.detected})
        </button>`}
        <button class="btn small primary" disabled=${!!action.busy}>Save</button>
      </form>
    </section>

    <section class="panel stack" aria-labelledby="ws-wt-h">
      <div class="pg-row-between">
        <h2 id="ws-wt-h">Parallel Git Worktrees (${worktrees.length})</h2>
        <div class="pg-actions">
          ${repoCfg &&
          html`<span class="badge mono" title="Loaded declarative repo config"
            >${repoCfg.sourceFile}${repoCfg.worktree?.sharedPaths?.length
              ? ` · ${repoCfg.worktree.sharedPaths.length} shared`
              : ''}</span
          >`}
          <button type="button" class="btn small" onClick=${reloadWt}>Refresh</button>
        </div>
      </div>
      ${ws?.caseName &&
      html`<form class="pg-actions" onSubmit=${createWorktree}>
        <input
          class="grow mono"
          aria-label="New worktree name"
          placeholder="feature-auth"
          value=${newWtName}
          onInput=${(e) => setNewWtName(e.currentTarget.value)}
        />
        <button class="btn small" disabled=${!!action.busy || !newWtName.trim()}>Create worktree</button>
      </form>`}
      ${worktrees.length === 0
        ? html`<p class="hint">No active worker worktrees for this repository.</p>`
        : html`<ul class="list">
            ${worktrees.map((w) => {
              const wtName = w.name || w.branch || w.path?.split('/').pop();
              return html`<li key=${wtName} class="panel pg-row-between">
                <span class="grow">
                  <strong class="mono">${wtName}</strong>
                  <span class="meta block mono">${w.branch || w.path || ''}</span>
                </span>
                <div class="pg-actions">
                  <button
                    type="button"
                    class="btn small"
                    disabled=${!!action.busy}
                    onClick=${() => {
                      setAnnotations([]);
                      setSelectedLine(null);
                      void inspectDiff(wtName);
                    }}
                  >
                    Review diff
                  </button>
                  <button
                    type="button"
                    class="btn small primary"
                    disabled=${!!action.busy}
                    onClick=${() => mergeWorktree(wtName)}
                  >
                    Merge & cleanup
                  </button>
                  <button
                    type="button"
                    class="btn small"
                    disabled=${!!action.busy}
                    onClick=${() => removeWorktree(wtName)}
                  >
                    Delete
                  </button>
                </div>
              </li>`;
            })}
          </ul>`}
      ${diffView &&
      html`<div class="pg-box stack">
        <div class="pg-row-between">
          <strong class="mono"
            >Diff: ${diffView.name}
            (${Array.isArray(diffView.commits) ? diffView.commits.length : (diffView.commitsAhead ?? 0)} commits
            ahead)</strong
          >
          <div class="pg-actions">
            ${annotations.length > 0 &&
            html`<button type="button" class="btn small primary" disabled=${!!action.busy} onClick=${sendAnnotations}>
              Send ${annotations.length} annotation(s) to agent
            </button>`}
            <button type="button" class="btn small" onClick=${() => setDiffView(null)}>Close</button>
          </div>
        </div>
        ${diffView.stat && html`<pre class="mono">${diffView.stat}</pre>`}
        <p class="hint">Click any diff line below to drop an inline review annotation for the agent.</p>
        <div class="stack" style=${{ maxHeight: '280px', overflow: 'auto' }}>
          ${parseDiffLines(diffView.diff || 'No changes.')
            .slice(0, 250)
            .map(
              (ln) =>
                html`<button
                  key=${ln.idx}
                  type="button"
                  class="btn small mono"
                  style=${{
                    textAlign: 'left',
                    justifyContent: 'flex-start',
                    whiteSpace: 'pre',
                    overflow: 'hidden',
                  }}
                  onClick=${() => setSelectedLine(ln)}
                >
                  ${String(ln.idx).padStart(3, ' ')} | ${ln.text}
                </button>`
            )}
        </div>
        ${selectedLine &&
        html`<form
          class="pg-actions"
          onSubmit=${(e) => {
            e.preventDefault();
            if (!noteDraft.trim()) return;
            setAnnotations((prev) => [
              ...prev,
              { idx: selectedLine.idx, file: selectedLine.file, code: selectedLine.text, comment: noteDraft.trim() },
            ]);
            setNoteDraft('');
            setSelectedLine(null);
          }}
        >
          <input
            class="grow"
            aria-label="Diff annotation comment"
            placeholder=${`Comment on ${selectedLine.file || 'line ' + selectedLine.idx}…`}
            value=${noteDraft}
            onInput=${(e) => setNoteDraft(e.currentTarget.value)}
          />
          <button class="btn small primary" disabled=${!noteDraft.trim()}>Add note</button>
        </form>`}
        ${annotations.length > 0 &&
        html`<ul class="list">
          ${annotations.map(
            (a, i) =>
              html`<li key=${i} class="panel pg-row-between">
                <span class="meta"><strong>${a.file || `L${a.idx}`}:</strong> ${a.comment}</span>
                <button
                  type="button"
                  class="btn small"
                  onClick=${() => setAnnotations((prev) => prev.filter((_, idx) => idx !== i))}
                >
                  ×
                </button>
              </li>`
          )}
        </ul>`}
      </div>`}
    </section>

    <section class="panel stack" aria-labelledby="ws-preview-h">
      <div class="pg-row-between">
        <h2 id="ws-preview-h">Live Preview & Design Mode (${webviews.length})</h2>
        ${activeFrame &&
        html`<div class="pg-actions">
          <button
            type="button"
            class=${'btn small' + (designMode ? ' primary' : '')}
            onClick=${() => setDesignMode((v) => !v)}
          >
            ${designMode ? 'Picking element… (click in preview)' : 'Design Mode: Pick UI element'}
          </button>
          <button type="button" class="btn small" onClick=${() => setActiveFrame(null)}>Close preview</button>
        </div>`}
      </div>
      <p class="hint">
        Proxy a local dev server inside ConclaveHub and toggle Design Mode to click UI elements and send their selector,
        styles, and HTML directly to your agent.
      </p>
      <form class="pg-actions" onSubmit=${addWebview}>
        <input
          aria-label="Preview label"
          placeholder="App Dev Server"
          value=${wvName}
          onInput=${(e) => setWvName(e.currentTarget.value)}
        />
        <input
          class="grow mono"
          type="url"
          aria-label="Local server URL"
          placeholder="http://127.0.0.1:5173"
          value=${wvUrl}
          onInput=${(e) => setWvUrl(e.currentTarget.value)}
        />
        <button class="btn small" disabled=${!!action.busy || !wvName.trim() || !wvUrl.trim()}>Add preview</button>
      </form>
      ${webviews.length > 0 &&
      html`<ul class="list">
        ${webviews.map(
          (wv) =>
            html`<li key=${wv.id} class="panel pg-row-between">
              <span class="grow">
                <strong>${wv.name}</strong>
                <span class="meta block mono">${wv.url}</span>
              </span>
              <div class="pg-actions">
                <button
                  type="button"
                  class="btn small primary"
                  disabled=${!!action.busy}
                  onClick=${() => openWebview(wv)}
                >
                  Open
                </button>
                <button type="button" class="btn small" disabled=${!!action.busy} onClick=${() => deleteWebview(wv)}>
                  Remove
                </button>
              </div>
            </li>`
        )}
      </ul>`}
      ${activeFrame &&
      html`<div class="stack">
        <iframe
          ref=${frameRef}
          title=${activeFrame.name}
          src=${activeFrame.embedUrl}
          style=${{ width: '100%', height: '380px', border: '1px solid var(--ui-border)' }}
        />
        ${pickedEl &&
        html`<form class="pg-box stack" onSubmit=${sendDesignCapture}>
          <div class="pg-row-between">
            <strong class="mono">Picked: ${pickedEl.selector} (${pickedEl.rect})</strong>
            <button type="button" class="btn small" onClick=${() => setPickedEl(null)}>Clear</button>
          </div>
          ${pickedEl.styles && html`<span class="meta mono">${pickedEl.styles}</span>`}
          <div class="pg-actions">
            <input
              class="grow"
              aria-label="What should the agent change on this element?"
              placeholder="Fix spacing, alignment, or color on this element…"
              value=${designNote}
              onInput=${(e) => setDesignNote(e.currentTarget.value)}
            />
            <button class="btn small primary" disabled=${!!action.busy}>Send to agent</button>
          </div>
        </form>`}
      </div>`}
    </section>

    ${topologies.length > 0 &&
    html`<section class="panel stack" aria-labelledby="ws-topo-h">
      <h2 id="ws-topo-h">Team Topologies (Reusable Presets)</h2>
      <p class="hint">Recommended squad structures and verification recipes for this workspace.</p>
      <ul class="pg-cards grid narrow">
        ${topologies.map(
          (t) =>
            html`<li key=${t.id} class="panel pg-card topo-card">
              <strong>${t.name}</strong>
              ${t.suggestedVerify && html`<span class="badge mono">${t.suggestedVerify}</span>`}
              <p class="meta">${t.tagline} — ${t.bestFor}</p>
              <p class="meta">Roles: ${t.members.map((m) => m.label).join(', ')}</p>
              <div class="pg-actions topo-foot">
                <button type="button" class="btn small" disabled=${!!action.busy} onClick=${() => applyTopology(t)}>
                  Apply preset
                </button>
              </div>
            </li>`
        )}
      </ul>
    </section>`}
  </div>`;
}

// ─────────────────────────────────────────────────────────────────────────────
// 11. Global Cmd+K / Ctrl+K Search Palette (GET /api/search + Quick Navigation)
// ─────────────────────────────────────────────────────────────────────────────

const QUICK_ROUTES = [
  { label: 'Home / Workspaces', path: '/home', keywords: 'home workspaces' },
  { label: 'Activity & Approvals', path: '/activity', keywords: 'activity approvals decisions goals' },
  { label: 'Task Board & DAGs', path: '/tasks', keywords: 'tasks board dag kanban' },
  { label: 'Agents', path: '/agents', keywords: 'agents team profiles' },
  { label: 'Skills & Skill Hub', path: '/skills', keywords: 'skills hub workshop' },
  { label: 'Learning & Memory', path: '/learning', keywords: 'learning memory dream diary search' },
  { label: 'Sessions', path: '/sessions', keywords: 'sessions terminals' },
  { label: 'Usage & Quotas', path: '/usage', keywords: 'usage cost quota tokens' },
  {
    label: 'Settings',
    path: '/settings',
    keywords: 'settings cron channels slack telegram mcp hooks privacy voice backups',
  },
];

export function GlobalSearchPalette() {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [results, setResults] = useState(null);
  const [catalog, setCatalog] = useState({ workspaces: [], agents: [], tasks: [] });
  const [activeIdx, setActiveIdx] = useState(0);
  const [canvas, setCanvas] = useState(null);
  const [canvasEvents, setCanvasEvents] = useState(0);
  const inputRef = useRef(null);

  useEffect(() => {
    const onOpenCanvas = (e) => {
      const detail = e?.detail;
      if (!detail?.url) return;
      e.preventDefault();
      setCanvas({ url: detail.url, title: detail.title || 'Live Canvas', workspaceId: detail.workspaceId });
      setCanvasEvents(0);
    };
    window.addEventListener('conclavehub:open-canvas', onOpenCanvas);
    return () => window.removeEventListener('conclavehub:open-canvas', onOpenCanvas);
  }, []);

  useEffect(() => {
    const onMsg = (e) => {
      const d = e?.data;
      if (!d || typeof d !== 'object' || d.type !== 'conclavehub-canvas-action') return;
      if (typeof d.cap !== 'string' || typeof d.action !== 'string') return;
      setCanvasEvents((n) => n + 1);
      void api(`api/html-view/${enc(d.cap)}/action`, {
        method: 'POST',
        body: {
          action: d.action.slice(0, 80),
          payload: d.payload && typeof d.payload === 'object' ? d.payload : {},
          ...(typeof d.workspaceId === 'string' ? { workspaceId: d.workspaceId } : {}),
        },
      }).catch(() => {});
    };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, []);

  useEffect(() => {
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen((v) => !v);
      } else if (e.key === 'Escape') {
        setOpen(false);
        setCanvas(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    if (open) {
      setActiveIdx(0);
      setTimeout(() => inputRef.current?.focus(), 20);
      Promise.all([api('api/workspaces'), api('api/agents'), api('api/tasks')])
        .then(([ws, ag, tk]) => {
          setCatalog({
            workspaces: Array.isArray(unwrap(ws)) ? unwrap(ws) : [],
            agents: Array.isArray(unwrap(ag)) ? unwrap(ag) : [],
            tasks: Array.isArray(unwrap(tk)) ? unwrap(tk) : [],
          });
        })
        .catch(() => {});
    } else {
      setQ('');
      setResults(null);
      setActiveIdx(0);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const trimmed = q.trim();
    if (trimmed.length < 2) {
      setResults(null);
      return;
    }
    const timer = setTimeout(async () => {
      const r = await api(`api/search?q=${enc(trimmed)}&limit=12`);
      if (r.ok) setResults(unwrap(r));
    }, 180);
    return () => clearTimeout(timer);
  }, [open, q]);

  if (!open && !canvas) return null;

  if (!open && canvas) {
    return html`<div
      class="v2-canvas-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label=${canvas.title}
      onClick=${(e) => {
        if (e.target === e.currentTarget) setCanvas(null);
      }}
    >
      <div class="v2-canvas-modal panel">
        <div class="pg-row-between">
          <div class="pg-actions">
            <strong>${canvas.title}</strong>
            <span class="badge">Live Canvas${canvasEvents > 0 ? ` · ${canvasEvents} event(s)` : ''}</span>
          </div>
          <div class="pg-actions">
            <a class="btn small" href=${canvas.url} target="_blank" rel="noopener noreferrer">Open in new tab</a>
            <button type="button" class="btn small" onClick=${() => setCanvas(null)}>Close</button>
          </div>
        </div>
        <iframe
          class="v2-canvas-frame"
          src=${canvas.url}
          sandbox="allow-scripts allow-forms"
          title=${canvas.title}
        ></iframe>
      </div>
    </div>`;
  }

  const ql = q.trim().toLowerCase();
  const matchedPages = QUICK_ROUTES.filter((r) => !ql || r.label.toLowerCase().includes(ql) || r.keywords.includes(ql));
  const matchedWorkspaces = catalog.workspaces
    .filter((w) => !ql || `${w.name || ''} ${w.id} ${w.caseName || ''}`.toLowerCase().includes(ql))
    .slice(0, 5);
  const matchedAgents = catalog.agents
    .filter((a) => !ql || `${a.name || ''} ${a.id} ${a.role || ''}`.toLowerCase().includes(ql))
    .slice(0, 5);
  const matchedTasks = ql
    ? catalog.tasks
        .filter((t) => `${t.title || ''} ${t.brief || ''} ${t.to || ''}`.toLowerCase().includes(ql))
        .slice(0, 5)
    : [];
  const groups = Array.isArray(results?.groups) ? results.groups : [];

  const go = (path) => {
    setOpen(false);
    navigate(path);
  };

  const navItems = [
    ...matchedWorkspaces.map((w) => ({
      key: `ws:${w.id}`,
      badge: 'Workspace',
      title: w.name || w.id,
      sub: w.caseName || w.id,
      run: () => go(`/w/${enc(w.id)}`),
    })),
    ...matchedAgents.map((a) => ({
      key: `ag:${a.id}`,
      badge: 'Agent',
      title: a.name || a.id,
      sub: a.role || a.preferredCli || a.id,
      run: () => go(`/agents?agent=${enc(a.id)}`),
    })),
    ...matchedTasks.map((t) => ({
      key: `tk:${t.id}`,
      badge: `Task · ${t.state}`,
      title: t.title || t.id,
      sub: `Assigned to ${t.to}`,
      run: () => go('/tasks'),
    })),
    ...groups.flatMap((g) =>
      (Array.isArray(g.results) ? g.results.slice(0, 4) : []).map((item, i) => {
        const sid = item.sessionId || item.id;
        return {
          key: `sr:${g.type}:${sid || i}`,
          badge: g.type,
          title: item.title || item.name || item.path || sid,
          sub: (item.snippet || item.workingDir || item.details || '').slice(0, 120),
          run: () => {
            setOpen(false);
            if (sid) location.assign(`${BASE}session/${enc(sid)}`);
          },
        };
      })
    ),
    ...matchedPages.slice(0, 6).map((p) => ({
      key: `pg:${p.path}`,
      badge: 'Page',
      title: p.label,
      sub: p.path,
      run: () => go(p.path),
    })),
  ];

  const safeIdx = navItems.length ? Math.min(activeIdx, navItems.length - 1) : 0;

  const onInputKeyDown = (e) => {
    if (!navItems.length) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIdx((i) => (i + 1) % navItems.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIdx((i) => (i - 1 + navItems.length) % navItems.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      navItems[safeIdx]?.run();
    }
  };

  return html`<div
    role="dialog"
    aria-modal="true"
    aria-label="Global search"
    style=${{
      position: 'fixed',
      inset: 0,
      zIndex: 9999,
      display: 'flex',
      alignItems: 'flex-start',
      justifyContent: 'center',
      paddingTop: '10vh',
      background: 'color-mix(in srgb, var(--ui-text) 38%, transparent)',
    }}
    onClick=${(e) => {
      if (e.target === e.currentTarget) setOpen(false);
    }}
  >
    <div
      class="panel stack"
      style=${{
        width: 'min(640px, 92vw)',
        maxHeight: '72vh',
        overflow: 'auto',
        background: 'var(--ui-surface)',
        border: '1px solid var(--ui-border)',
        padding: '16px',
      }}
    >
      <div class="pg-actions">
        <input
          ref=${inputRef}
          class="grow"
          aria-label="Search workspaces, agents, tasks, sessions, and pages"
          placeholder="Search workspaces, agents, tasks, sessions, or pages… (↑↓ Enter · Esc)"
          value=${q}
          onInput=${(e) => {
            setQ(e.currentTarget.value);
            setActiveIdx(0);
          }}
          onKeyDown=${onInputKeyDown}
        />
        <button type="button" class="btn small" onClick=${() => setOpen(false)}>Close</button>
      </div>
      ${navItems.length === 0
        ? html`<p class="pg-none">No matching workspaces, agents, tasks, sessions, or pages.</p>`
        : html`<ul class="list" role="listbox" aria-label="Search results">
            ${navItems.map(
              (item, idx) =>
                html`<li key=${item.key} role="option" aria-selected=${idx === safeIdx}>
                  <button
                    type="button"
                    class=${'v2-tree-btn' + (idx === safeIdx ? ' active' : '')}
                    onMouseEnter=${() => setActiveIdx(idx)}
                    onClick=${item.run}
                  >
                    <span class="grow">
                      <strong>${item.title}</strong>
                      ${item.sub && html`<span class="meta block">${item.sub}</span>`}
                    </span>
                    <span class="badge">${item.badge}</span>
                  </button>
                </li>`
            )}
          </ul>`}
    </div>
  </div>`;
}

// ─────────────────────────────────────────────────────────────────────────────
// 12. Voice Dictation Mic Button (/api/voice/status + /ws/voice/stream)
// ─────────────────────────────────────────────────────────────────────────────

function downsampleTo16kPcm(float32, inputRate) {
  const ratio = inputRate / 16000;
  const outLen = Math.max(1, Math.round(float32.length / ratio));
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const idx = Math.min(float32.length - 1, Math.floor(i * ratio));
    const s = Math.max(-1, Math.min(1, float32[idx]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

const TALK_MODE_KEY = 'conclavehub-talk-mode';
let activeAudioEl = null;
const spokenMessageIds = new Set();

export function isTalkModeEnabled() {
  try {
    return localStorage.getItem(TALK_MODE_KEY) === '1';
  } catch {
    return false;
  }
}

export function stopSpeaking() {
  try {
    if (activeAudioEl) {
      activeAudioEl.pause();
      activeAudioEl.src = '';
      activeAudioEl = null;
    }
    if (typeof window !== 'undefined' && window.speechSynthesis) {
      window.speechSynthesis.cancel();
    }
  } catch {
    /* ignore */
  }
}

/** Speak text aloud via server TTS (/api/voice/tts) with seamless browser SpeechSynthesis fallback. */
export async function speakText(rawText, messageId) {
  const clean = String(rawText || '')
    .replace(/```[\s\S]*?```/g, ' code block ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/[#*_~>\[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1200);
  if (!clean) return;
  if (messageId) {
    if (spokenMessageIds.has(messageId)) return;
    spokenMessageIds.add(messageId);
    if (spokenMessageIds.size > 200) spokenMessageIds.clear();
  }
  stopSpeaking();
  try {
    const res = await fetch(`${BASE}api/voice/tts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: clean }),
    });
    if (res.ok) {
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      activeAudioEl = audio;
      audio.onended = () => URL.revokeObjectURL(url);
      audio.onerror = () => URL.revokeObjectURL(url);
      await audio.play();
      return;
    }
  } catch {
    /* fall back to browser Web Speech API */
  }
  if (typeof window !== 'undefined' && window.speechSynthesis && typeof SpeechSynthesisUtterance !== 'undefined') {
    const u = new SpeechSynthesisUtterance(clean);
    u.rate = 1.04;
    window.speechSynthesis.speak(u);
  }
}

export function TalkModeButton() {
  const [on, setOn] = useState(isTalkModeEnabled);
  const toggle = () => {
    const next = !on;
    setOn(next);
    try {
      localStorage.setItem(TALK_MODE_KEY, next ? '1' : '0');
    } catch {
      /* ignore */
    }
    if (!next) stopSpeaking();
  };
  return html`<button
    type="button"
    class=${'icon-btn' + (on ? ' on' : '')}
    aria-pressed=${on}
    aria-label=${on ? 'Disable Talk Mode (auto-read agent replies)' : 'Enable Talk Mode (auto-read agent replies)'}
    title=${on ? 'Talk Mode ON — reading agent replies aloud' : 'Talk Mode OFF — click to auto-speak agent replies'}
    onClick=${toggle}
  >
    ${on ? '🔊' : '🔈'}
  </button>`;
}

import { createLocalAgreementState, stepLocalAgreement } from './voice-stt-merge.js';

export const STT_LANGUAGES = [
  ['auto', 'Auto-detect'],
  ['id', 'Indonesian (Bahasa Indonesia)'],
  ['en', 'English'],
  ['ms', 'Malay (Bahasa Melayu)'],
  ['jv', 'Javanese (Basa Jawa)'],
  ['su', 'Sundanese (Basa Sunda)'],
  ['ja', 'Japanese'],
  ['ko', 'Korean'],
  ['zh', 'Chinese'],
  ['ar', 'Arabic'],
  ['de', 'German'],
  ['es', 'Spanish'],
  ['fr', 'French'],
  ['hi', 'Hindi'],
  ['it', 'Italian'],
  ['nl', 'Dutch'],
  ['pt', 'Portuguese'],
  ['ru', 'Russian'],
  ['th', 'Thai'],
  ['tr', 'Turkish'],
  ['vi', 'Vietnamese'],
];

const ID_TIMEZONES = new Set(['Asia/Jakarta', 'Asia/Pontianak', 'Asia/Makassar', 'Asia/Jayapura']);

function inferBrowserSttLanguage() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    if (ID_TIMEZONES.has(tz)) return 'id';
    const langs = navigator.languages?.length ? navigator.languages : [navigator.language || ''];
    for (const raw of langs) {
      const base = String(raw || '')
        .toLowerCase()
        .split('-')[0];
      if (base && base !== 'en') return base;
    }
  } catch {
    /* ignore */
  }
  return '';
}

const CUSTOM_STT_SAMPLE_RATE = 16000;
const CUSTOM_STT_MIN_START_SAMPLES = 16000; // 1.0s initial buffer for fast first word
const CUSTOM_STT_MIN_HOP_SAMPLES = 11200; // 0.7s hop between live updates
const CUSTOM_STT_MAX_BUF_SEC = 10.0;
const CUSTOM_STT_HARD_BUF_SEC = 20.0; // headroom above soft trim so in-flight hops never double-drop audio
const CUSTOM_STT_HARD_BUF_SAMPLES = CUSTOM_STT_SAMPLE_RATE * CUSTOM_STT_HARD_BUF_SEC;
const CUSTOM_STT_PREROLL_SAMPLES = 4096; // keep tiny pre-roll when trimming silence/noise

function chunkStats(int16) {
  let sum = 0;
  let peak = 0;
  for (let i = 0; i < int16.length; i++) {
    const f = Math.abs(int16[i] / 32768);
    sum += f * f;
    if (f > peak) peak = f;
  }
  return { rms: Math.sqrt(sum / Math.max(1, int16.length)), peak };
}

export function VoiceDictationButton({
  onTranscript,
  onLiveStart,
  onLiveText,
  onLiveEnd,
  onLiveState,
  configuredLanguage,
}) {
  const [status] = useFetch('api/voice/status');
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [flushing, setFlushing] = useState(false);
  const [detectedLanguage, setDetectedLanguage] = useState('');
  const [languageSource, setLanguageSource] = useState('');
  const stateRef = useRef({ ws: null, stream: null, ctx: null, proc: null, recog: null, flushTail: null });
  const cbRef = useRef({ onTranscript, onLiveStart, onLiveText, onLiveEnd, onLiveState });
  cbRef.current = { onTranscript, onLiveStart, onLiveText, onLiveEnd, onLiveState };
  const effectiveConfiguredLang = (
    configuredLanguage !== undefined ? configuredLanguage : typeof status?.language === 'string' ? status.language : ''
  )
    .trim()
    .toLowerCase();
  const busyTranscribing = transcribing || flushing;

  useEffect(() => {
    cbRef.current.onLiveState?.({ recording, transcribing: busyTranscribing, detectedLanguage, languageSource });
  }, [recording, busyTranscribing, detectedLanguage, languageSource]);

  const stopAudioCapture = () => {
    const s = stateRef.current;
    try {
      s.recog?.stop();
      s.proc?.disconnect();
      s.ctx?.close();
      s.stream?.getTracks().forEach((t) => t.stop());
      if (s.ws && s.ws.readyState <= 1) s.ws.close(1000, 'done');
    } catch {
      /* ignore teardown errors */
    }
    const flushTail = s.flushTail;
    stateRef.current = { ws: null, stream: null, ctx: null, proc: null, recog: null, flushTail: null };
    setRecording(false);
    return flushTail;
  };

  const stop = () => {
    stopAudioCapture();
  };

  useEffect(() => stop, []);

  const SpeechRec = typeof window !== 'undefined' ? window.SpeechRecognition || window.webkitSpeechRecognition : null;
  const useServerStt = Boolean(status?.available);
  const isCustomStt = status?.provider === 'custom';
  if (!status || (isCustomStt && !useServerStt) || (!useServerStt && !SpeechRec)) return null;

  const toggle = async () => {
    if (recording) {
      const hasFlush = typeof stateRef.current.flushTail === 'function';
      if (hasFlush) setFlushing(true);
      const flushTail = stopAudioCapture();
      if (typeof flushTail === 'function') {
        try {
          await flushTail();
        } finally {
          setFlushing(false);
          cbRef.current.onLiveEnd?.();
        }
      }
      return;
    }
    if (!useServerStt && SpeechRec) {
      try {
        const recog = new SpeechRec();
        recog.continuous = true;
        recog.interimResults = false;
        recog.onresult = (ev) => {
          let spoken = '';
          for (let i = ev.resultIndex; i < ev.results.length; i++) {
            if (ev.results[i]?.isFinal) spoken += ' ' + (ev.results[i][0]?.transcript || '');
          }
          if (spoken.trim()) onTranscript?.(spoken.trim());
        };
        recog.onerror = stop;
        recog.onend = () => setRecording(false);
        recog.start();
        stateRef.current = { ws: null, stream: null, ctx: null, proc: null, recog, flushTail: null };
        setRecording(true);
      } catch {
        stop();
      }
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const ctx = new AudioCtx();
      if (ctx.state === 'suspended') await ctx.resume();
      const src = ctx.createMediaStreamSource(stream);
      const proc = ctx.createScriptProcessor(4096, 1, 1);

      if (isCustomStt) {
        let buf = new Int16Array(0);
        let newSamplesSinceSend = 0;
        let droppedSinceSend = 0;
        let hopHasSpeech = false;
        let hadSpeechInBuf = false;
        let noiseFloorRms = 0.008;
        let speechStreak = 0;
        let inFlight = false;
        let inFlightPromise = null;
        let stopped = false;
        let prompt = '';
        const agreement = createLocalAgreementState();
        const initialLang =
          effectiveConfiguredLang && effectiveConfiguredLang !== 'auto' ? effectiveConfiguredLang : '';
        setDetectedLanguage(initialLang);
        setLanguageSource(initialLang ? 'manual' : '');
        cbRef.current.onLiveStart?.();

        const runStep = (isFinal) => {
          if (inFlight || buf.length === 0) return Promise.resolve();
          if (!hopHasSpeech && !isFinal) {
            newSamplesSinceSend = 0;
            return Promise.resolve();
          }
          if (isFinal && !hadSpeechInBuf && agreement.prevWords.length === 0) {
            buf = new Int16Array(0);
            newSamplesSinceSend = 0;
            return Promise.resolve();
          }
          const sendLen = buf.length;
          const payload = buf.slice();
          newSamplesSinceSend = 0;
          droppedSinceSend = 0;
          hopHasSpeech = false;
          inFlight = true;
          setTranscribing(true);
          const p = (async () => {
            try {
              const qs = new URLSearchParams({
                sampleRate: String(CUSTOM_STT_SAMPLE_RATE),
                timestamps: '1',
              });
              const hint = inferBrowserSttLanguage();
              if (hint) qs.set('langHint', hint);
              if (prompt) qs.set('prompt', prompt);
              const res = await fetch(`${BASE}api/voice/transcribe?${qs.toString()}`, {
                method: 'POST',
                headers: { 'content-type': 'application/octet-stream' },
                body: payload.buffer,
              });
              if (res.ok) {
                const json = await res.json();
                const data = json?.data || {};
                if (typeof data.language === 'string' && data.language.trim()) {
                  setDetectedLanguage(data.language.trim());
                  if (typeof data.languageSource === 'string' && data.languageSource) {
                    setLanguageSource(data.languageSource);
                  }
                }
                const step = stepLocalAgreement(
                  agreement,
                  data,
                  sendLen / CUSTOM_STT_SAMPLE_RATE,
                  isFinal,
                  CUSTOM_STT_MAX_BUF_SEC
                );
                prompt = step.prompt;
                if (cbRef.current.onLiveText) {
                  if (step.fullText) cbRef.current.onLiveText(step.fullText);
                } else if (step.confirmedDelta) {
                  cbRef.current.onTranscript?.(step.confirmedDelta);
                }
                if (isFinal) {
                  buf = new Int16Array(0);
                  hadSpeechInBuf = false;
                } else if (step.trimSec > 0) {
                  const rawTrimSamples = Math.min(sendLen, Math.floor(step.trimSec * CUSTOM_STT_SAMPLE_RATE));
                  const trimSamples = Math.max(0, rawTrimSamples - droppedSinceSend);
                  if (trimSamples > 0 && trimSamples <= buf.length) {
                    buf = buf.subarray(trimSamples).slice();
                  }
                }
              }
            } catch {
              /* ignore transient transcription errors */
            } finally {
              inFlight = false;
              inFlightPromise = null;
              setTranscribing(false);
              if (!stopped && newSamplesSinceSend >= CUSTOM_STT_MIN_HOP_SAMPLES && hopHasSpeech) {
                void runStep(false);
              }
            }
          })();
          inFlightPromise = p;
          return p;
        };

        proc.onaudioprocess = (ev) => {
          const pcm = downsampleTo16kPcm(ev.inputBuffer.getChannelData(0), ctx.sampleRate);
          const { rms, peak } = chunkStats(pcm);
          const speechThreshold = Math.max(0.015, noiseFloorRms * 2.5);
          if (rms >= speechThreshold && peak >= 0.04) {
            speechStreak++;
            if (speechStreak >= 2) {
              hopHasSpeech = true;
              hadSpeechInBuf = true;
            }
          } else {
            speechStreak = 0;
            noiseFloorRms = Math.min(0.03, Math.max(0.005, noiseFloorRms * 0.9 + rms * 0.1));
          }

          if (!hadSpeechInBuf && agreement.prevWords.length === 0) {
            // Keep only a tiny pre-roll while waiting for real voice (drops pure silence/noise)
            const keep = buf.subarray(Math.max(0, buf.length - CUSTOM_STT_PREROLL_SAMPLES));
            const next = new Int16Array(keep.length + pcm.length);
            next.set(keep, 0);
            next.set(pcm, keep.length);
            buf = next;
            return;
          }

          const totalLen = buf.length + pcm.length;
          if (totalLen > CUSTOM_STT_HARD_BUF_SAMPLES) {
            const drop = totalLen - CUSTOM_STT_HARD_BUF_SAMPLES;
            if (inFlight) droppedSinceSend += drop;
            const kept = buf.subarray(Math.min(buf.length, drop));
            const next = new Int16Array(kept.length + pcm.length);
            next.set(kept, 0);
            next.set(pcm, kept.length);
            buf = next;
          } else {
            const next = new Int16Array(totalLen);
            next.set(buf, 0);
            next.set(pcm, buf.length);
            buf = next;
          }
          newSamplesSinceSend += pcm.length;

          const readyThreshold =
            agreement.prevWords.length === 0 && agreement.confirmedBeforeAnchor.length === 0
              ? CUSTOM_STT_MIN_START_SAMPLES
              : CUSTOM_STT_MIN_HOP_SAMPLES;
          if (!inFlight && buf.length >= readyThreshold && newSamplesSinceSend >= readyThreshold && hopHasSpeech) {
            void runStep(false);
          }
        };

        src.connect(proc);
        proc.connect(ctx.destination);
        stateRef.current = {
          ws: null,
          stream,
          ctx,
          proc,
          recog: null,
          flushTail: async () => {
            stopped = true;
            if (inFlightPromise) {
              await inFlightPromise;
            }
            if (buf.length > 0 && (hopHasSpeech || agreement.prevWords.length > 0)) {
              await runStep(true);
            }
          },
        };
        setRecording(true);
        return;
      }

      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const base = BASE.replace(/^\/+|\/+$/g, '');
      const wsUrl = `${proto}//${location.host}/${base ? `${base}/` : ''}ws/voice/stream`;
      const ws = new WebSocket(wsUrl);

      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data || '{}'));
          if (msg.t === 'transcript' && msg.final && typeof msg.text === 'string' && msg.text.trim()) {
            onTranscript?.(msg.text.trim());
          }
        } catch {
          /* ignore non-json frames */
        }
      };
      ws.onerror = stop;
      ws.onclose = () => setRecording(false);

      proc.onaudioprocess = (ev) => {
        if (ws.readyState !== 1) return;
        const pcm = downsampleTo16kPcm(ev.inputBuffer.getChannelData(0), ctx.sampleRate);
        ws.send(pcm.buffer);
      };
      src.connect(proc);
      proc.connect(ctx.destination);
      stateRef.current = { ws, stream, ctx, proc, recog: null, flushTail: null };
      setRecording(true);
    } catch {
      stop();
    }
  };

  const micSvg = html`<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
    <path
      d="M12 14a3 3 0 0 0 3-3V6a3 3 0 1 0-6 0v5a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11h-2z"
    />
  </svg>`;
  const stopSvg = html`<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true">
    <rect x="6" y="6" width="12" height="12" rx="2" />
  </svg>`;

  return html`<button
    type="button"
    class=${'icon-btn voice-mic-btn' + (recording ? ' on' : '')}
    disabled=${busyTranscribing && !recording}
    aria-pressed=${recording}
    aria-label=${busyTranscribing && !recording
      ? 'Transcribing audio'
      : recording
        ? 'Stop voice dictation'
        : 'Voice dictation'}
    title=${busyTranscribing && !recording
      ? 'Transcribing audio…'
      : recording
        ? 'Stop voice dictation'
        : isCustomStt
          ? 'Voice dictation (Custom STT — live)'
          : useServerStt
            ? 'Voice dictation (Claude STT)'
            : 'Voice dictation (Browser Speech)'}
    onClick=${toggle}
  >
    ${recording ? stopSvg : micSvg}
  </button>`;
}

// ─────────────────────────────────────────────────────────────────────────────
// 13. Activity Page: Active Goals Monitor (Ralph Loop & Respawn)
// ─────────────────────────────────────────────────────────────────────────────

export function ActiveGoalsPanel() {
  const [sessionsRes, reload] = useFetch('api/sessions');
  const action = usePageAction();
  const list = Array.isArray(sessionsRes?.sessions)
    ? sessionsRes.sessions
    : Array.isArray(sessionsRes)
      ? sessionsRes
      : [];
  const activeGoals = list.filter((s) => s.ralphEnabled || s.respawnEnabled);
  if (activeGoals.length === 0) return null;

  const stopRespawn = (sid) =>
    action.run('Stopping autonomous respawn loop…', async () => {
      await actionRequest(`api/sessions/${enc(sid)}/respawn/stop`, { method: 'POST', body: {} });
      await reload();
      return 'Respawn loop stopped.';
    });

  return html`<section class="pg-box stack" aria-labelledby="ag-goals-h">
    <div class="pg-row-between">
      <h2 id="ag-goals-h">Active Autonomous Goals (${activeGoals.length})</h2>
      <button type="button" class="btn small" onClick=${reload}>Refresh</button>
    </div>
    <${ActionStatus} action=${action} />
    <ul class="list">
      ${activeGoals.map(
        (s) =>
          html`<li key=${s.id} class="panel pg-row-between">
            <span class="grow">
              <strong>${s.name || s.id}</strong>
              ${s.ralphEnabled && html` <span class="badge">Ralph</span>`}
              ${s.respawnEnabled && html` <span class="badge warn">Respawn</span>`}
              <span class="meta block mono"
                >${s.mode || 'claude'} · ${s.status || 'active'} · ${s.workingDir || ''}</span
              >
            </span>
            <div class="pg-actions">
              <a class="btn small primary" href=${`${BASE}session/${enc(s.id)}`}>Terminal</a>
              ${s.respawnEnabled &&
              html`<button type="button" class="btn small" disabled=${!!action.busy} onClick=${() => stopRespawn(s.id)}>
                Stop loop
              </button>`}
            </div>
          </li>`
      )}
    </ul>
  </section>`;
}

// ─────────────────────────────────────────────────────────────────────────────
// 14. Settings → Users (Multi-User Admin CRUD via /api/admin/users)
// ─────────────────────────────────────────────────────────────────────────────

export function AdminUsersSettings() {
  const [usersRes, reload, err] = useFetch('api/admin/users');
  const action = usePageAction();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState('user');
  const [spendCap, setSpendCap] = useState('');

  const users = Array.isArray(usersRes) ? usersRes : [];

  const createUser = (e) => {
    e.preventDefault();
    if (!username.trim()) return;
    const cap = Number(spendCap);
    void action.run(`Creating user ${username.trim()}…`, async () => {
      const r = await actionRequest(
        'api/admin/users',
        {
          method: 'POST',
          body: {
            username: username.trim(),
            role,
            ...(password.trim() ? { password: password.trim() } : {}),
            ...(Number.isFinite(cap) && cap > 0 ? { monthlySpendCapUsd: cap } : {}),
          },
        },
        'Could not create user.'
      );
      setUsername('');
      setPassword('');
      setSpendCap('');
      await reload();
      const otp = r.json?.data?.oneTimePassword;
      return otp ? `Created user. One-time password: ${otp}` : 'User created.';
    });
  };

  const toggleDisabled = (u) =>
    action.run(`${u.disabled ? 'Enabling' : 'Disabling'} ${u.username}…`, async () => {
      await actionRequest(`api/admin/users/${enc(u.username)}`, {
        method: 'PATCH',
        body: { disabled: !u.disabled },
      });
      await reload();
      return u.disabled ? `Enabled ${u.username}.` : `Disabled ${u.username}.`;
    });

  const forceLogout = (u) =>
    action.run(`Signing out ${u.username}…`, async () => {
      await actionRequest(`api/admin/users/${enc(u.username)}/logout`, { method: 'POST', body: {} });
      await reload();
      return `Revoked active sessions for ${u.username}.`;
    });

  const removeUser = async (u) => {
    if (!(await uiConfirm(`Delete user "${u.username}"?`))) return;
    void action.run(`Deleting ${u.username}…`, async () => {
      await actionRequest(`api/admin/users/${enc(u.username)}`, { method: 'DELETE', body: {} });
      await reload();
      return `Deleted ${u.username}.`;
    });
  };

  return html`<div class="stack">
    <${ActionStatus} action=${action} />
    <${LoadStatus} error=${err} />
    <section class="pg-box stack" aria-labelledby="adm-u-new">
      <h2 id="adm-u-new">Add User Account</h2>
      <form class="stack" onSubmit=${createUser}>
        <div class="pg-form-grid">
          <div class="field">
            <label for="adm-u-name">Username</label>
            <input
              id="adm-u-name"
              placeholder="username"
              value=${username}
              onInput=${(e) => setUsername(e.currentTarget.value)}
              required
            />
          </div>
          <div class="field">
            <label for="adm-u-pass">Password (optional)</label>
            <input
              id="adm-u-pass"
              type="password"
              placeholder="Generates one-time password if blank"
              value=${password}
              onInput=${(e) => setPassword(e.currentTarget.value)}
            />
          </div>
          <div class="field">
            <label for="adm-u-role">Role</label>
            <select id="adm-u-role" value=${role} onChange=${(e) => setRole(e.currentTarget.value)}>
              <option value="user">User</option>
              <option value="admin">Admin</option>
              <option value="viewer">Viewer</option>
            </select>
          </div>
          <div class="field">
            <label for="adm-u-cap">Monthly spend cap (USD)</label>
            <input
              id="adm-u-cap"
              type="number"
              min="0"
              step="1"
              placeholder="No cap"
              value=${spendCap}
              onInput=${(e) => setSpendCap(e.currentTarget.value)}
            />
          </div>
        </div>
        <div class="pg-actions">
          <button class="btn small primary" disabled=${!!action.busy}>Add user</button>
        </div>
      </form>
    </section>

    <section class="pg-box stack" aria-labelledby="adm-u-list">
      <div class="pg-row-between">
        <h2 id="adm-u-list">Users & Seats (${users.length})</h2>
        <button type="button" class="btn small" onClick=${reload}>Refresh</button>
      </div>
      ${users.length === 0
        ? html`<p class="pg-none">No users found.</p>`
        : html`<ul class="list">
            ${users.map(
              (u) =>
                html`<li key=${u.username} class="panel pg-row-between">
                  <span class="grow">
                    <strong>${u.username}</strong> <span class="badge">${u.role}</span>
                    ${u.disabled && html` <span class="badge warn">Disabled</span>`}
                    <span class="meta block">
                      ${u.stats
                        ? `${u.stats.liveSessions} live sessions · ${u.stats.caseCount} folders`
                        : ''}${u.monthlySpendCapUsd ? ` · Cap $${u.monthlySpendCapUsd}/mo` : ''}
                    </span>
                  </span>
                  <div class="pg-actions">
                    <button
                      type="button"
                      class="btn small"
                      disabled=${!!action.busy}
                      onClick=${() => toggleDisabled(u)}
                    >
                      ${u.disabled ? 'Enable' : 'Disable'}
                    </button>
                    <button type="button" class="btn small" disabled=${!!action.busy} onClick=${() => forceLogout(u)}>
                      Sign out
                    </button>
                    <button type="button" class="btn small" disabled=${!!action.busy} onClick=${() => removeUser(u)}>
                      Delete
                    </button>
                  </div>
                </li>`
            )}
          </ul>`}
    </section>
  </div>`;
}
