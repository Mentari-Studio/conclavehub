/**
 * @fileoverview Focused card-style popups for Harness selection and Model selection.
 * Rules:
 * - HarnessPickerModal shows only installed harnesses (`installed === true`), grouped by
 *   Active Subscriptions vs Installed (API / Custom Models).
 *   It is asked only for a provider model that several harnesses can run.
 * - ModelPickerModal comes first: the models of every signed-in harness and every configured provider.
 */
import { html, useEffect, useMemo, useRef, useState } from './vendor/htm-preact-standalone-3.1.1.js';
import { api } from './api.js';

const cliModelsCache = new Map();
const isTouch = () => matchMedia('(pointer: coarse)').matches;

const unwrap = (r) => (r?.ok ? (r.json?.data ?? r.json) : null);

const PARAM_SIZE_RE = /(?:^|[-_:\s(/])(\d+(?:\.\d+)?(?:x\d+(?:\.\d+)?)?[bt])(?=$|[-_:\s.)/])/i;

/** Split `vendor/model-name` for two-line cards and extract parameter size badge (4B, 27B, 1.1T, 8x7B). */
export function parseModelCardDisplay(id, label, fallbackMeta = '') {
  const raw = String(id || label || '').trim();
  const slashIdx = raw.lastIndexOf('/');
  const hasSlash = slashIdx > 0;
  const vendor = hasSlash ? raw.slice(0, slashIdx) : '';
  const title = hasSlash ? raw.slice(slashIdx + 1) || raw : String(label || id || '').trim() || 'Default model';
  const meta = vendor || fallbackMeta || (id && id !== title ? String(id) : '');
  const sizeMatch = title.match(PARAM_SIZE_RE) || raw.match(PARAM_SIZE_RE);
  const size = sizeMatch ? sizeMatch[1].replace(/x/i, 'x').replace(/[bt]$/i, (u) => u.toUpperCase()) : '';
  return { title, meta, size, fullId: raw || title };
}

export function isSubscriptionActive(cliObj, overview = null) {
  const st = cliObj?.auth?.state;
  if (st === 'signed-in' || st === 'plan-required') return true;
  if (overview && cliObj?.id) {
    const ov = (overview?.providers ?? []).find((p) => p.id === cliObj.id);
    if (ov?.tier === 'subscription') return true;
  }
  return false;
}

export function isLocalUrl(url) {
  const u = String(url || '').toLowerCase();
  return u.includes('localhost') || u.includes('127.0.0.1') || u.includes('::1') || u.includes('11434');
}

const EFFORT_ID_SUFFIX_RE = /^(.+)-(off|minimal|low|medium|high|xhigh|max|ultra)$/i;
const EFFORT_LABEL_SUFFIX_RE = /\s*\((off|minimal|low|medium|high|xhigh|max|ultra)\)\s*$/i;

export function getEffortLevelsForSelection(cli, model, overview) {
  const ovProv = (overview?.providers ?? []).find((p) => p.id === (cli || 'claude'));
  if (!ovProv) return [];
  const hasModelEfforts = Boolean(ovProv.modelEfforts && Object.keys(ovProv.modelEfforts).length > 0);
  if (hasModelEfforts) {
    const baseModel = model ? String(model).replace(EFFORT_ID_SUFFIX_RE, '$1') : '';
    if (!baseModel) return [];
    return Array.isArray(ovProv.modelEfforts[baseModel]) ? ovProv.modelEfforts[baseModel] : [];
  }
  if (ovProv.effort?.supported && Array.isArray(ovProv.effort.levels)) {
    return ovProv.effort.levels;
  }
  return [];
}

/**
 * Stepped range slider for Thinking/Effort levels (`Default` + CLI/model-specific stops).
 * Commits on release/keyboard change (`onChange`) while updating the label smoothly on drag (`onInput`).
 */
export function EffortSlider({
  levels = [],
  value = '',
  onChange,
  disabled = false,
  compact = false,
  ariaLabel = 'Thinking effort',
}) {
  const [dragIdx, setDragIdx] = useState(null);
  useEffect(() => {
    setDragIdx(null);
  }, [levels.length]);

  if (!Array.isArray(levels) || levels.length === 0) {
    if (compact) {
      return html`<div class="chain-pick-effort is-disabled">
        <div class="effort-slider-head">
          <span class="chain-pick-kicker">Effort</span>
          <span class="effort-slider-val is-muted">Auto</span>
        </div>
      </div>`;
    }
    return html`<span class="meta">CLI default</span>`;
  }

  const options = ['', ...levels];
  const committedIdx = Math.max(0, options.indexOf(value || ''));
  const idx = dragIdx !== null ? Math.min(dragIdx, options.length - 1) : committedIdx;
  const activeVal = options[idx] || '';
  const activeLabel = activeVal || 'Default';

  const commitIdx = (nextIdx) => {
    const clamped = Math.max(0, Math.min(nextIdx, options.length - 1));
    setDragIdx(null);
    const nextVal = options[clamped] || '';
    if (nextVal !== (value || '') && onChange) {
      onChange(nextVal);
    }
  };

  return html`<div
    class=${(compact ? 'chain-pick-effort ' : '') +
    'effort-slider' +
    (compact ? ' is-compact' : '') +
    (disabled ? ' is-disabled' : '')}
  >
    <div class="effort-slider-head">
      ${compact && html`<span class="chain-pick-kicker">Effort</span>`}
      <strong class=${'effort-slider-val' + (idx > 0 ? ' is-set' : '')}>${activeLabel}</strong>
    </div>
    <div class="effort-track-wrap">
      <input
        type="range"
        class="effort-range"
        min="0"
        max=${levels.length}
        step="1"
        value=${idx}
        disabled=${disabled}
        aria-label=${ariaLabel}
        aria-valuetext=${activeLabel}
        onInput=${(e) => setDragIdx(Number(e.currentTarget.value))}
        onChange=${(e) => commitIdx(Number(e.currentTarget.value))}
      />
      <div class="effort-dots" aria-hidden="true">
        ${options.map((lvl, i) => {
          const passed = i <= idx;
          const active = i === idx;
          return html`<button
            key=${lvl || 'default'}
            type="button"
            tabindex="-1"
            class=${'effort-dot' + (passed ? ' is-passed' : '') + (active ? ' is-active' : '')}
            title=${lvl || 'Default'}
            disabled=${disabled}
            onClick=${() => commitIdx(i)}
          ></button>`;
        })}
      </div>
    </div>
    ${!compact &&
    html`<div class="effort-slider-ticks" role="group" aria-label=${ariaLabel}>
      ${options.map((lvl, i) => {
        const active = idx === i;
        return html`<button
          key=${lvl || 'default'}
          type="button"
          class=${'effort-tick' + (active ? ' is-active' : '')}
          disabled=${disabled}
          onClick=${() => commitIdx(i)}
        >
          ${lvl || 'Default'}
        </button>`;
      })}
    </div>`}
  </div>`;
}

/** The CLI a choice really runs in: free models always run in OpenCode (`runsIn`, src/custom-model-hosts.ts). */
export function runningCli(sel, clis = [], endpoints = []) {
  const runsIn =
    sel?.endpoint && (Array.isArray(endpoints) ? endpoints : []).find((e) => e.id === sel.endpoint)?.runsIn;
  const usable = (Array.isArray(clis) ? clis : []).some((c) => c.id === runsIn && c.installed);
  return usable ? runsIn : sel?.cli || 'claude';
}

export function formatSelectionSummary(sel, clis = [], endpoints = []) {
  const cliId = runningCli(sel, clis, endpoints);
  const cliObj = (Array.isArray(clis) ? clis : []).find((c) => c.id === cliId);
  const cliLabel = cliObj?.label || cliObj?.name || cliId;
  const epObj = sel?.endpoint ? (Array.isArray(endpoints) ? endpoints : []).find((e) => e.id === sel.endpoint) : null;
  const sourceLabel = epObj ? epObj.label || epObj.id : 'Subscription';
  const modelLabel = sel?.model ? sel.model : 'Default model';
  const effortLabel = sel?.effort ? ` · ${sel.effort}` : '';
  return {
    cliLabel,
    sourceLabel,
    modelLabel,
    effortLabel,
    text: `${cliLabel} · ${modelLabel}${effortLabel}`,
  };
}

/**
 * The order an agent really runs on, and where it comes from. Mirrors `chainOf` in src/agents/auto-router.ts:
 * the agent's own order, else the Worker or Lead order from Settings, else its single preferred engine.
 */
export function effectiveChain(agent, quota, isLead) {
  if (agent.cliChain?.length) return { from: 'own', chain: agent.cliChain };
  if (!isLead && quota?.defaultWorkerCliChain?.length) return { from: 'worker', chain: quota.defaultWorkerCliChain };
  if (quota?.defaultCliChain?.length) return { from: 'lead', chain: quota.defaultCliChain };
  return {
    from: 'agent',
    chain: [{ cli: agent.preferredCli || 'claude', ...(agent.preferredModel ? { model: agent.preferredModel } : {}) }],
  };
}

/** Read-only engine order with the quota left on each step. */
export function EngineList({ chain, usage, clis, endpoints, effort }) {
  const readings = Array.isArray(usage) ? usage : [];
  return html`<ol class="pg-chain-list">
    ${chain.map((c, i) => {
      const src = c.endpoint || c.cli;
      const r = readings.find((x) => x.source === src || x.source.startsWith(src + ':'));
      const pct = r?.remainingPct === undefined ? null : Math.round(r.remainingPct);
      const s = formatSelectionSummary({ ...c, effort: c.effort || effort }, clis, endpoints);
      return html`<li key=${i} class="pg-chain">
        <span class="pg-chain-n">${i + 1}</span>
        <span class="grow engine-step">
          <strong>${s.cliLabel}</strong>
          <span class="meta">${s.modelLabel}${c.endpoint ? ` via ${s.sourceLabel}` : ''}${s.effortLabel}</span>
        </span>
        ${pct !== null && html`<span class=${'pg-left' + (pct < 20 ? ' low' : '')}>${pct}% left</span>`}
      </li>`;
    })}
  </ol>`;
}

export function HarnessPickerModal({
  open,
  onClose,
  onSelect,
  closeOnSelect = true,
  selectedCli = 'claude',
  title = 'Choose harness',
  clis: preloadedClis = null,
}) {
  const dialogRef = useRef(null);
  const searchRef = useRef(null);
  const [clis, setClis] = useState(() => (Array.isArray(preloadedClis) ? preloadedClis : []));
  const [overview, setOverview] = useState(null);
  const [query, setQuery] = useState('');

  useEffect(() => {
    if (Array.isArray(preloadedClis) && preloadedClis.length > 0) {
      setClis(preloadedClis);
    }
  }, [preloadedClis]);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open) {
      if (!dlg.open) dlg.showModal();
      setQuery('');
      setTimeout(() => searchRef.current?.focus(), 20);
    } else if (dlg.open) {
      dlg.close();
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    Promise.all([api('api/clis?readiness=1'), api('api/agents/usage/overview')]).then(([res, ovRes]) => {
      if (cancelled) return;
      const list = unwrap(res);
      if (Array.isArray(list)) setClis(list);
      const ov = unwrap(ovRes);
      if (ov) setOverview(ov);
    });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const installedHarnesses = useMemo(
    () =>
      (Array.isArray(clis) ? clis : []).filter(
        (c) => c.kind === 'agent' && c.installed === true && c.enabled !== false && c.supportsCustomEndpoint !== false
      ),
    [clis]
  );

  const q = query.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!q) return installedHarnesses;
    return installedHarnesses.filter((c) => {
      const label = (c.label || c.name || c.id || '').toLowerCase();
      return label.includes(q) || c.id.toLowerCase().includes(q);
    });
  }, [installedHarnesses, q]);

  const subGroup = useMemo(() => filtered.filter((c) => isSubscriptionActive(c, overview)), [filtered, overview]);
  const apiGroup = useMemo(() => filtered.filter((c) => !isSubscriptionActive(c, overview)), [filtered, overview]);

  const renderCard = (c) => {
    const active = isSubscriptionActive(c, overview);
    const selected = selectedCli === c.id;
    const capabilityMeta = c.supportsCustomEndpoint !== false ? 'Supports model providers' : 'Built-in models';
    return html`<button
      key=${c.id}
      type="button"
      class=${'picker-card' + (selected ? ' is-selected' : '')}
      aria-pressed=${selected}
      onClick=${() => {
        onSelect(c);
        if (closeOnSelect) onClose();
      }}
    >
      <span class="picker-card-title">${c.label || c.name || c.id}</span>
      <span class="picker-card-meta">${capabilityMeta}</span>
      <span class=${'picker-card-pill' + (active ? ' is-active' : '')}>
        ${active ? (c.auth?.access ? `Subscription · ${c.auth.access}` : 'Subscription active') : 'Installed'}
      </span>
    </button>`;
  };

  return html`<dialog
    ref=${dialogRef}
    class="modal-sheet picker-modal"
    aria-labelledby="harness-picker-title"
    onCancel=${(e) => {
      e.preventDefault();
      onClose();
    }}
    onClick=${(e) => {
      if (e.target === dialogRef.current) onClose();
    }}
  >
    <div class="modal-sheet-head">
      <h2 id="harness-picker-title">${title}</h2>
      <button type="button" class="btn small" aria-label="Close" onClick=${onClose}>×</button>
    </div>

    <div class="picker-search-wrap">
      <input
        ref=${searchRef}
        type="search"
        class="picker-search"
        placeholder="Search installed harnesses…"
        aria-label="Search installed harnesses"
        value=${query}
        onInput=${(e) => setQuery(e.currentTarget.value)}
      />
    </div>

    <div class="modal-sheet-body picker-body">
      ${filtered.length === 0
        ? html`<p class="meta">
            ${installedHarnesses.length === 0
              ? 'No coding harnesses installed yet.'
              : 'No installed harness matches your search.'}
          </p>`
        : html`${subGroup.length > 0 &&
          html`<section class="picker-group">
            <div class="picker-group-head">
              <h3>Active Subscriptions</h3>
              <span class="badge">${subGroup.length}</span>
            </div>
            <div class="picker-grid harnesses">${subGroup.map(renderCard)}</div>
          </section>`}
          ${apiGroup.length > 0 &&
          html`<section class="picker-group">
            <div class="picker-group-head">
              <h3>Installed (API / Custom Models)</h3>
              <span class="badge">${apiGroup.length}</span>
            </div>
            <div class="picker-grid harnesses">${apiGroup.map(renderCard)}</div>
          </section>`}`}
    </div>
  </dialog>`;
}

/** Shown per group until the user searches: every CLI and provider must stay in view. */
const GROUP_PREVIEW = 6;

/**
 * Every model of every usable source. `onSelect({ cli, endpoint, model })`: a CLI's own model names its CLI, a
 * provider's model only when that provider runs in one CLI (`runsIn`); otherwise `cli` is empty and the caller asks.
 */
export function ModelPickerModal({
  open,
  onClose,
  onSelect,
  selectedCli = '',
  selectedEndpoint = '',
  selectedModel = '',
  title = 'Choose model',
  clis = [],
  endpoints = [],
  overview = null,
}) {
  const dialogRef = useRef(null);
  const searchRef = useRef(null);
  const [discovered, setDiscovered] = useState(() => Object.fromEntries(cliModelsCache.entries()));
  const [fetching, setLoading] = useState(false);
  const loading = fetching || clis === null || endpoints === null;
  const [query, setQuery] = useState('');
  const [source, setSource] = useState(''); // one group's key; '' = every harness and provider

  const cliList = Array.isArray(clis) ? clis : [];
  const epList = Array.isArray(endpoints) ? endpoints : [];
  const usable = cliList.filter(
    (c) => c.kind === 'agent' && c.installed && c.enabled !== false && c.auth?.state !== 'signed-out'
  );
  const usableIds = usable.map((c) => c.id).join(',');

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open) {
      if (!dlg.open) dlg.showModal();
      setQuery('');
      setSource('');
      // A phone would open its keyboard over the list.
      if (!isTouch()) setTimeout(() => searchRef.current?.focus(), 20);
    } else if (dlg.open) {
      dlg.close();
    }
  }, [open]);

  useEffect(() => {
    const missing = usableIds.split(',').filter((id) => id && !cliModelsCache.has(id));
    if (!open || !missing.length) return;
    let cancelled = false;
    setLoading(true);
    api(`api/clis/models?ids=${encodeURIComponent(missing.join(','))}`)
      .then((r) => {
        for (const [k, v] of Object.entries(unwrap(r) ?? {})) cliModelsCache.set(k, v);
        if (!cancelled) setDiscovered(Object.fromEntries(cliModelsCache.entries()));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, usableIds]);

  // OpenCode also lists `openrouter/…` on its own key. A provider set up here has its own group with the key that is
  // managed here, so its models are not offered twice.
  const ownGroup = new Set(
    epList.flatMap((e) => [e.id, ...(URL.canParse(e.baseUrl) ? new URL(e.baseUrl).hostname.split('.') : [])])
  );
  const modelsOf = (cli) => {
    const ov = (overview?.providers ?? []).find((p) => p.id === cli);
    const stripEffort = cli === 'antigravity' || Object.keys(ov?.modelEfforts ?? {}).length > 0;
    const out = new Map([['', { id: '', label: 'Default', note: 'CLI default' }]]);
    const push = (id, label, note) => {
      let v = String(id || '').trim();
      let lbl = String(label || v).trim();
      if (stripEffort) {
        v = v.replace(EFFORT_ID_SUFFIX_RE, '$1');
        lbl = lbl.replace(EFFORT_LABEL_SUFFIX_RE, '').trim() || v;
      }
      if (v.includes('/') && ownGroup.has(v.split('/')[0])) return;
      if (v && !out.has(v)) out.set(v, { id: v, label: lbl || v, note });
    };
    for (const m of discovered[cli]?.models ?? []) push(m.id, m.label, m.group);
    for (const m of ov?.models ?? []) push(m, m);
    return [...out.values()];
  };

  const cliFor = (endpoint) => {
    const runsIn = epList.find((e) => e.id === endpoint)?.runsIn;
    return usable.some((c) => c.id === runsIn) ? runsIn : '';
  };
  const labelOf = (id) => cliList.find((c) => c.id === id)?.label || id;
  const groups = [
    ...usable.map((c) => ({
      key: `cli:${c.id}`,
      cli: c.id,
      title: c.label || c.id,
      tag: isSubscriptionActive(c, overview) ? 'Subscription' : 'Built-in models',
      models: modelsOf(c.id),
    })),
    ...epList.map((e) => {
      const kind = e.freeModelsOnly ? 'Free' : isLocalUrl(e.baseUrl) ? 'Local' : 'API';
      const only = cliFor(e.id);
      return {
        key: `ep:${e.id}`,
        endpoint: e.id,
        cli: only,
        title: e.label || e.id,
        tag: only ? `${kind} · runs in ${labelOf(only)}` : `${kind} · you choose the harness next`,
        models: (e.models?.length ? e.models : ['']).map((id) => ({ id, label: id || 'Default model', note: e.id })),
      };
    }),
  ];

  const q = query.trim().toLowerCase();
  const chosen = groups.find((g) => g.key === source);
  const shown = (chosen ? [chosen] : groups)
    .map((g) => {
      const whole = !q || (!chosen && (g.title.toLowerCase().includes(q) || g.tag.toLowerCase().includes(q)));
      const hits = whole ? g.models : g.models.filter((m) => `${m.id} ${m.label}`.toLowerCase().includes(q));
      return { ...g, total: hits.length, hits: hits.slice(0, q || chosen ? 60 : GROUP_PREVIEW) };
    })
    .filter((g) => g.total);

  const pick = (g, model) => {
    onClose();
    onSelect({ cli: g.cli || '', endpoint: g.endpoint || '', model });
  };
  const railItem = (key, name, count) =>
    html`<button
      key=${key}
      type="button"
      class=${source === key ? 'on' : ''}
      aria-pressed=${source === key}
      onClick=${() => {
        setSource(key);
        if (!isTouch()) searchRef.current?.focus();
      }}
    >
      <span>${name}</span><span class="n">${count}</span>
    </button>`;
  const railGroup = (label, list) =>
    list.length > 0 &&
    html`<h3>${label}</h3>
      ${list.map((g) => railItem(g.key, g.title, g.models.length))}`;

  const optGroup = (label, list) =>
    list.length > 0 &&
    html`<optgroup label=${label}>
      ${list.map((g) => html`<option key=${g.key} value=${g.key}>${g.title} (${g.models.length})</option>`)}
    </optgroup>`;
  // Named by where the models come from: a harness is not a kind of model.
  const apps = groups.filter((g) => !g.endpoint);
  const providers = groups.filter((g) => g.endpoint);
  const total = groups.reduce((n, g) => n + g.models.length, 0);

  return html`<dialog
    ref=${dialogRef}
    class="modal-sheet picker-modal has-rail"
    aria-labelledby="model-picker-title"
    onCancel=${(e) => {
      e.preventDefault();
      onClose();
    }}
    onClick=${(e) => {
      if (e.target === dialogRef.current) onClose();
    }}
  >
    <div class="modal-sheet-head">
      <h2 id="model-picker-title">${title}</h2>
      <button type="button" class="btn small" aria-label="Close" onClick=${onClose}>×</button>
    </div>
    <nav class="picker-rail" aria-label="Filter models">
      ${railItem('', 'All models', total)} ${railGroup('Subscription', apps)} ${railGroup('Provider', providers)}
    </nav>
    <div class="picker-search-wrap">
      <input
        ref=${searchRef}
        type="search"
        class="picker-search"
        placeholder=${chosen ? `Search in ${chosen.title}…` : 'Search every model…'}
        aria-label=${chosen ? `Search models in ${chosen.title}` : 'Search every model'}
        value=${query}
        onInput=${(e) => setQuery(e.currentTarget.value)}
      />
      <select
        class="picker-source"
        aria-label="Filter models"
        value=${source}
        onChange=${(e) => setSource(e.currentTarget.value)}
      >
        <option value="">All models (${total})</option>
        ${optGroup('Subscription', apps)} ${optGroup('Provider', providers)}
      </select>
    </div>
    <div class="modal-sheet-body picker-body">
      ${loading && html`<p class="meta" role="status">Loading models…</p>`}
      ${!shown.length &&
      !loading &&
      html`<p class="meta">
        ${q ? 'No models match your search.' : 'No models yet. Sign in to a CLI or add a provider in Settings.'}
      </p>`}
      ${shown.map(
        (g) =>
          html`<section key=${g.key} class="picker-group">
            <div class="picker-group-head">
              <h3>${g.title}</h3>
              <span class="badge"> ${g.tag}${g.total > g.hits.length ? ` · ${g.hits.length} of ${g.total}` : ''} </span>
            </div>
            <div class="picker-grid models">
              ${g.hits.map((m) => {
                const selected =
                  m.id === selectedModel &&
                  (g.endpoint ? g.endpoint === selectedEndpoint : !selectedEndpoint && g.cli === selectedCli);
                const card = parseModelCardDisplay(m.id, m.label, m.note || '');
                return html`<button
                  key=${g.key + m.id}
                  type="button"
                  class=${'picker-card' + (selected ? ' is-selected' : '')}
                  aria-pressed=${selected}
                  title=${card.fullId}
                  onClick=${() => pick(g, m.id)}
                >
                  <span class="picker-card-title">${card.title}</span>
                  <span class="picker-card-foot">
                    <span class="picker-card-meta">${card.meta}</span>
                    ${card.size && html`<span class="picker-card-size">${card.size}</span>`}
                  </span>
                </button>`;
              })}
            </div>
            ${g.total > g.hits.length &&
            html`<button
              type="button"
              class="linkish small picker-more"
              onClick=${() => (chosen ? searchRef.current?.focus() : setSource(g.key))}
            >
              ${chosen ? `Search to find the other ${g.total - g.hits.length}` : `Show all ${g.total}`}
            </button>`}
          </section>`
      )}
    </div>
  </dialog>`;
}
