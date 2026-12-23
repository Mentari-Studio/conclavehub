/**
 * @fileoverview Focused card-style popups for Harness selection and Model selection.
 * Rules:
 * - HarnessPickerModal shows only installed harnesses (`installed === true`), grouped by
 *   Active Subscriptions vs Installed (API / Custom Models).
 * - ModelPickerModal shows models valid for the selected harness:
 *   - Harness subscription models ONLY if subscription is active (`signed-in` | `plan-required`).
 *   - Configured Model Providers (API / Free / Local) whenever `supportsCustomEndpoint !== false`.
 */
import { html, useEffect, useMemo, useRef, useState } from './vendor/htm-preact-standalone-3.1.1.js';
import { api } from './api.js';

const cliModelsCache = new Map();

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

export function formatSelectionSummary(sel, clis = [], endpoints = []) {
  const cliId = sel?.cli || 'claude';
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
 * the agent's own order, else the Worker or Lead order from Usage, else its single preferred engine.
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
        (c) => c.kind === 'agent' && c.installed === true && c.enabled !== false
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

export function ModelPickerModal({
  open,
  onClose,
  onSelect,
  cli = 'claude',
  selectedEndpoint = '',
  selectedModel = '',
  selectedEffort = '',
  showEffort = false,
  title,
  clis: preloadedClis = null,
  endpoints: preloadedEndpoints = null,
}) {
  const dialogRef = useRef(null);
  const searchRef = useRef(null);

  const [clis, setClis] = useState(() => (Array.isArray(preloadedClis) ? preloadedClis : []));
  const [endpoints, setEndpoints] = useState(() => (Array.isArray(preloadedEndpoints) ? preloadedEndpoints : []));
  const [overview, setOverview] = useState(null);
  const [discoveredMap, setDiscoveredMap] = useState(() => Object.fromEntries(cliModelsCache.entries()));
  const [loadingModels, setLoadingModels] = useState(false);

  const [query, setQuery] = useState('');
  const [draftEndpoint, setDraftEndpoint] = useState(selectedEndpoint || '');
  const [draftModel, setDraftModel] = useState(selectedModel || '');
  const [draftEffort, setDraftEffort] = useState(selectedEffort || '');
  const [customModel, setCustomModel] = useState('');

  useEffect(() => {
    if (Array.isArray(preloadedClis) && preloadedClis.length > 0) {
      setClis(preloadedClis);
    }
  }, [preloadedClis]);

  useEffect(() => {
    if (Array.isArray(preloadedEndpoints) && preloadedEndpoints.length > 0) {
      setEndpoints(preloadedEndpoints);
    }
  }, [preloadedEndpoints]);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open) {
      if (!dlg.open) dlg.showModal();
      setQuery('');
      setDraftEndpoint(selectedEndpoint || '');
      setDraftModel(selectedModel || '');
      setDraftEffort(selectedEffort || '');
      setCustomModel('');
      setTimeout(() => searchRef.current?.focus(), 20);
    } else if (dlg.open) {
      dlg.close();
    }
  }, [open, selectedEndpoint, selectedModel, selectedEffort]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    Promise.all([api('api/clis?readiness=1'), api('api/model-endpoints'), api('api/agents/usage/overview')]).then(
      ([cRes, eRes, oRes]) => {
        if (cancelled) return;
        const cData = unwrap(cRes);
        if (Array.isArray(cData)) setClis(cData);
        const eData = unwrap(eRes);
        if (Array.isArray(eData)) setEndpoints(eData);
        const oData = unwrap(oRes);
        if (oData) setOverview(oData);
      }
    );
    return () => {
      cancelled = true;
    };
  }, [open]);

  const activeHarness = useMemo(() => {
    const hit = (Array.isArray(clis) ? clis : []).find((c) => c.id === cli);
    return hit || { id: cli || 'claude', label: cli || 'Claude Code', supportsCustomEndpoint: true };
  }, [clis, cli]);

  const effectiveCli = activeHarness.id || cli || 'claude';
  const subActive = isSubscriptionActive(activeHarness, overview);
  const allowBuiltInModels = subActive || activeHarness?.auth?.state !== 'signed-out';
  const canUseProviders = activeHarness.supportsCustomEndpoint !== false;
  const harnessLabel = activeHarness.label || activeHarness.name || effectiveCli;

  useEffect(() => {
    if (!open || !effectiveCli || !allowBuiltInModels) return;
    if (cliModelsCache.has(effectiveCli)) return;
    let cancelled = false;
    setLoadingModels(true);
    api(`api/clis/models?ids=${encodeURIComponent(effectiveCli)}`)
      .then((r) => {
        if (cancelled) return;
        const payload = unwrap(r);
        if (payload && typeof payload === 'object') {
          for (const [k, v] of Object.entries(payload)) cliModelsCache.set(k, v);
          setDiscoveredMap(Object.fromEntries(cliModelsCache.entries()));
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingModels(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, effectiveCli, allowBuiltInModels]);

  const subscriptionModels = useMemo(() => {
    if (!allowBuiltInModels) return [];
    const seen = new Set();
    const out = [];
    const ovProv = (overview?.providers ?? []).find((p) => p.id === effectiveCli);
    const stripEffort =
      effectiveCli === 'antigravity' || Boolean(ovProv?.modelEfforts && Object.keys(ovProv.modelEfforts).length > 0);
    const push = (id, label, note) => {
      let v = String(id || '').trim();
      if (!v) return;
      let lbl = String(label || v).trim();
      if (stripEffort) {
        v = v.replace(EFFORT_ID_SUFFIX_RE, '$1');
        lbl = lbl.replace(EFFORT_LABEL_SUFFIX_RE, '').trim() || v;
      }
      if (seen.has(v)) return;
      seen.add(v);
      out.push({ id: v, label: lbl || v, note });
    };
    const disc = discoveredMap[effectiveCli];
    for (const m of disc?.models ?? []) push(m.id, m.label, m.group);
    for (const m of ovProv?.models ?? []) push(m, m);
    return out;
  }, [allowBuiltInModels, discoveredMap, overview, effectiveCli]);

  const effortLevels = useMemo(() => {
    if (!showEffort) return [];
    const ovProv = (overview?.providers ?? []).find((p) => p.id === effectiveCli);
    return (draftModel && ovProv?.modelEfforts?.[draftModel]) || ovProv?.effort?.levels || [];
  }, [showEffort, overview, effectiveCli, draftModel]);

  const q = query.trim().toLowerCase();

  const filteredSubModels = useMemo(() => {
    if (!allowBuiltInModels) return [];
    if (!subActive && subscriptionModels.length === 0) return [];
    const list = [{ id: '', label: 'Default', note: 'CLI default' }, ...subscriptionModels];
    if (!q || harnessLabel.toLowerCase().includes(q) || 'subscription'.includes(q)) return list;
    return list.filter((m) => m.label.toLowerCase().includes(q) || m.id.toLowerCase().includes(q));
  }, [allowBuiltInModels, subActive, subscriptionModels, harnessLabel, q]);

  const filteredProviderGroups = useMemo(() => {
    if (!canUseProviders) return [];
    return (Array.isArray(endpoints) ? endpoints : [])
      .map((ep) => {
        const epLabel = (ep.label || ep.id || '').toLowerCase();
        const models = Array.isArray(ep.models) && ep.models.length ? ep.models : [''];
        const epMatch = !q || epLabel.includes(q) || (ep.freeModelsOnly && 'free'.includes(q));
        const matchedModels = epMatch ? models : models.filter((m) => String(m).toLowerCase().includes(q));
        if (!matchedModels.length) return null;
        const tag = ep.freeModelsOnly ? 'Free' : isLocalUrl(ep.baseUrl) ? 'Local' : 'API';
        return { ep, tag, models: matchedModels };
      })
      .filter(Boolean);
  }, [canUseProviders, endpoints, q]);

  const commit = (endpoint, model, effort = draftEffort) => {
    onSelect({
      ...(endpoint ? { endpoint } : {}),
      model: model || '',
      ...(showEffort ? { effort: effort || '' } : {}),
    });
    onClose();
  };

  const handleModelCardClick = (endpoint, model) => {
    setDraftEndpoint(endpoint || '');
    setDraftModel(model || '');
    if (!showEffort) {
      commit(endpoint || '', model || '');
    }
  };

  const handleCustomApply = () => {
    const val = customModel.trim();
    if (!val) return;
    if (!showEffort) {
      commit(draftEndpoint, val);
    } else {
      setDraftModel(val);
      setCustomModel('');
    }
  };

  const modalTitle = title || `Choose model for ${harnessLabel}`;

  return html`<dialog
    ref=${dialogRef}
    class="modal-sheet picker-modal"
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
      <h2 id="model-picker-title">${modalTitle}</h2>
      <button type="button" class="btn small" aria-label="Close" onClick=${onClose}>×</button>
    </div>

    <div class="picker-search-wrap">
      <input
        ref=${searchRef}
        type="search"
        class="picker-search"
        placeholder="Search providers or models…"
        aria-label="Search providers or models"
        value=${query}
        onInput=${(e) => setQuery(e.currentTarget.value)}
      />
    </div>

    <div class="modal-sheet-body picker-body">
      ${allowBuiltInModels &&
      filteredSubModels.length > 0 &&
      html`<section class="picker-group">
        <div class="picker-group-head">
          <h3>${harnessLabel} ${subActive ? 'Subscription' : 'Models'}</h3>
          <span class="badge">
            ${loadingModels
              ? 'Loading…'
              : !q && filteredSubModels.length > 48
                ? `48 of ${filteredSubModels.length} (search to filter)`
                : `${filteredSubModels.length} options`}
          </span>
        </div>
        <div class="picker-grid models">
          ${(!q ? filteredSubModels.slice(0, 48) : filteredSubModels).map((m) => {
            const normalizedDraft = draftModel ? draftModel.replace(EFFORT_ID_SUFFIX_RE, '$1') : '';
            const selected = !draftEndpoint && (draftModel === m.id || (m.id && normalizedDraft === m.id));
            const card = parseModelCardDisplay(m.id, m.label, m.id ? m.note || '' : 'CLI default');
            return html`<button
              key=${'sub:' + (m.id || 'default')}
              type="button"
              class=${'picker-card' + (selected ? ' is-selected' : '')}
              aria-pressed=${selected}
              title=${card.fullId}
              onClick=${() => handleModelCardClick('', m.id)}
              onDblClick=${() => showEffort && commit('', m.id)}
            >
              <span class="picker-card-title">${card.title}</span>
              <span class="picker-card-foot">
                <span class="picker-card-meta">${card.meta || 'CLI default'}</span>
                ${card.size && html`<span class="picker-card-size">${card.size}</span>`}
              </span>
            </button>`;
          })}
        </div>
      </section>`}
      ${canUseProviders &&
      filteredProviderGroups.map(
        ({ ep, tag, models }) =>
          html`<section key=${'ep:' + ep.id} class="picker-group">
            <div class="picker-group-head">
              <h3>${ep.label || ep.id}</h3>
              <span class="badge">${tag}</span>
            </div>
            <div class="picker-grid models">
              ${(!q ? models.slice(0, 48) : models).map((mId) => {
                const selected = draftEndpoint === ep.id && draftModel === mId;
                const card = parseModelCardDisplay(mId, mId || 'Default model', ep.label || ep.id);
                return html`<button
                  key=${ep.id + ':' + (mId || 'default')}
                  type="button"
                  class=${'picker-card' + (selected ? ' is-selected' : '')}
                  aria-pressed=${selected}
                  title=${card.fullId}
                  onClick=${() => handleModelCardClick(ep.id, mId)}
                  onDblClick=${() => showEffort && commit(ep.id, mId)}
                >
                  <span class="picker-card-title">${card.title}</span>
                  <span class="picker-card-foot">
                    <span class="picker-card-meta">${card.meta}</span>
                    ${card.size && html`<span class="picker-card-size">${card.size}</span>`}
                  </span>
                </button>`;
              })}
            </div>
          </section>`
      )}
      ${!loadingModels &&
      filteredSubModels.length === 0 &&
      filteredProviderGroups.length === 0 &&
      html`<p class="meta">
        ${q
          ? 'No models match your search.'
          : !subActive && !canUseProviders
            ? `Sign in to ${harnessLabel} in Settings / Models to use its subscription models.`
            : `No subscription or Model Providers configured for ${harnessLabel} yet. Add an API/Free/Local provider in Settings or type a custom model ID below.`}
      </p>`}
      ${showEffort &&
      (effortLevels.length > 0
        ? html`<section class="picker-group">
            <div class="picker-group-head">
              <h3>Thinking / Effort</h3>
            </div>
            <div class="picker-effort-row" role="group" aria-label="Thinking level">
              ${['', ...effortLevels].map((lvl) => {
                const active = draftEffort === lvl;
                return html`<button
                  key=${lvl || 'default'}
                  type="button"
                  class=${'btn small' + (active ? ' primary' : '')}
                  aria-pressed=${active}
                  onClick=${() => setDraftEffort(lvl)}
                >
                  ${lvl || 'Default'}
                </button>`;
              })}
            </div>
          </section>`
        : html`<p class="meta">Thinking / Effort: CLI default (no per-level flags for this model).</p>`)}

      <div class="picker-custom-row">
        <input
          type="text"
          class="field"
          placeholder="Or type custom model ID…"
          aria-label="Custom model ID"
          value=${customModel}
          onInput=${(e) => setCustomModel(e.currentTarget.value)}
          onKeyDown=${(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              handleCustomApply();
            }
          }}
        />
        <button type="button" class="btn small" disabled=${!customModel.trim()} onClick=${handleCustomApply}>
          Use custom
        </button>
      </div>
    </div>

    ${showEffort &&
    html`<div class="picker-footer">
      <button type="button" class="btn small" onClick=${onClose}>Cancel</button>
      <button type="button" class="btn small primary" onClick=${() => commit(draftEndpoint, draftModel, draftEffort)}>
        Apply
      </button>
    </div>`}
  </dialog>`;
}
