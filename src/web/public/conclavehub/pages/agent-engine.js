/**
 * @fileoverview An agent's engine tab: which model it uses, and which ones come next when that one is out.
 */
import { html, useEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { uiConfirm } from '../modal.js';
import {
  EffortSlider,
  HarnessPickerModal,
  ModelPickerModal,
  effectiveChain,
  formatSelectionSummary,
  getEffortLevelsForSelection,
  runningCli,
} from '../model-picker.js';
import { ActionStatus, LoadStatus, actionRequest, usePageAction } from '../page-controls.js';
import { BASE, link } from '../router.js';
import { SettingList, SettingRow, SettingSection } from '../settings-ui.js';
import { PRIORITY_PATH, data, enc, useApi } from './shared.js';

export function cleanChainEntries(items) {
  return items
    .filter((c) => c && c.cli)
    .map((c) => ({
      cli: String(c.cli).trim(),
      ...(c.endpoint ? { endpoint: String(c.endpoint).trim() } : {}),
      ...(c.model && String(c.model).trim() ? { model: String(c.model).trim() } : {}),
      ...(c.effort && String(c.effort).trim() ? { effort: String(c.effort).trim() } : {}),
    }))
    .slice(0, 12);
}

const RowIcon = ({ d }) =>
  html`<svg
    width="16"
    height="16"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d=${d} />
  </svg>`;

export function FallbackChainEditor({ chain, onChange, clis, endpoints, disabled, hideAddButton = false }) {
  const cliList = (Array.isArray(clis) ? clis : []).filter((c) => c.kind === 'agent');
  const epList = Array.isArray(endpoints) ? endpoints : [];
  const [overview, reloadOverview] = useApi('api/agents/usage/overview');
  useEffect(() => {
    const onUsageChanged = () => {
      void reloadOverview();
    };
    window.addEventListener('conclavehub:usage-changed', onUsageChanged);
    return () => window.removeEventListener('conclavehub:usage-changed', onUsageChanged);
  }, []);
  const [dragIdx, setDragIdx] = useState(-1);
  const [overIdx, setOverIdx] = useState(-1);
  const [picker, setPicker] = useState(null);
  const [openRow, setOpenRow] = useState(-1); // phones show one line per step and open one at a time
  // A CLI whose agents cannot post or report until the user adds ConclaveHub's tools to its own config.
  const [toolClis, reloadToolClis] = useApi('api/agents/cli-mcp');
  const lacksTools = (id) => Array.isArray(toolClis) && toolClis.some((t) => t.cli === id && !t.registered);
  const addTools = usePageAction();
  // Keyed by the choice itself, so a result stays with its row when the order changes.
  const [tests, setTests] = useState({});
  const testKey = (c) => `${c.cli}|${c.endpoint || ''}|${c.model || ''}`;
  const test = async (c) => {
    const put = (r) => setTests((all) => ({ ...all, [testKey(c)]: r }));
    put({ state: 'busy' });
    try {
      put(data(await actionRequest('api/agents/quota/test', { method: 'POST', body: c }, 'Could not run the test.')));
      window.dispatchEvent(new CustomEvent('conclavehub:usage-changed'));
    } catch (err) {
      put({ state: 'failed', reason: err.message });
    }
  };
  const listRef = useRef(null);
  const dragRef = useRef({ active: false, from: -1, over: -1 });

  const reorder = (from, to) => {
    if (from < 0 || to < 0 || from === to || from >= chain.length || to >= chain.length) return;
    const next = [...chain];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    onChange(next);
  };

  const move = (idx, dir) => {
    reorder(idx, idx + dir);
    setOpenRow(idx + dir);
  };

  const remove = (idx) => {
    onChange(chain.filter((_, i) => i !== idx));
    setOpenRow(-1);
  };

  const editingItem = picker?.mode === 'edit' ? chain[picker.idx] : null;
  /** Puts a choice in its row, or adds it; an effort the new model does not know is dropped. */
  const place = ({ mode, idx }, { cli, endpoint, model }) => {
    const levels = getEffortLevelsForSelection(cli, model || '', overview);
    const effort = mode === 'edit' && levels.includes(chain[idx]?.effort) ? chain[idx].effort : '';
    const next = { cli, ...(endpoint ? { endpoint } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
    if (mode === 'edit') onChange(chain.map((item, i) => (i === idx ? next : item)));
    else if (chain.length < 12) onChange([...chain, next]);
  };

  return html`<div class="stack">
    ${chain.length === 0
      ? html`<p class="meta">No priority steps yet. Add a model below.</p>`
      : html`<ol class="chain-list" ref=${listRef}>
          ${chain.map((c, i) => {
            const summary = formatSelectionSummary(c, cliList, epList);
            const cliNow = runningCli(c, cliList, epList);
            // The model decides the harness, except a provider model that several harnesses can run.
            const locked = !c.endpoint || epList.find((e) => e.id === c.endpoint)?.runsIn === cliNow;
            const tested = tests[testKey(c)];
            const dropDir =
              overIdx === i && dragIdx >= 0 && dragIdx !== i
                ? dragIdx > i
                  ? ' is-drag-over-top'
                  : ' is-drag-over-bottom'
                : '';
            const rowCls =
              'chain-row' + (openRow === i ? ' is-open' : '') + (dragIdx === i ? ' is-dragging' : '') + dropDir;

            const finishDrag = (e) => {
              if (!dragRef.current.active) return;
              if (e?.currentTarget?.hasPointerCapture?.(e.pointerId)) {
                e.currentTarget.releasePointerCapture(e.pointerId);
              }
              const { from, over } = dragRef.current;
              dragRef.current = { active: false, from: -1, over: -1 };
              setDragIdx(-1);
              setOverIdx(-1);
              reorder(from, over);
              setOpenRow(-1);
            };

            return html`<li key=${`${i}-${c.cli}-${c.endpoint || ''}-${c.model || ''}`} data-idx=${i} class=${rowCls}>
              <div class="chain-row-lead">
                <button
                  type="button"
                  class="chain-drag-handle"
                  disabled=${disabled}
                  aria-label=${`Drag priority #${i + 1} to reorder`}
                  title="Drag to reorder"
                  onPointerDown=${(e) => {
                    if (disabled || (e.pointerType === 'mouse' && e.button !== 0)) return;
                    e.preventDefault();
                    e.currentTarget.setPointerCapture?.(e.pointerId);
                    dragRef.current = { active: true, from: i, over: i };
                    setDragIdx(i);
                    setOverIdx(i);
                  }}
                  onPointerMove=${(e) => {
                    if (!dragRef.current.active) return;
                    const rows = [...(listRef.current?.querySelectorAll('.chain-row[data-idx]') ?? [])];
                    if (!rows.length) return;
                    let nextIdx = rows.length - 1;
                    for (let rIdx = 0; rIdx < rows.length; rIdx++) {
                      const rect = rows[rIdx].getBoundingClientRect();
                      if (e.clientY < rect.top + rect.height / 2) {
                        nextIdx = rIdx;
                        break;
                      }
                    }
                    if (nextIdx !== dragRef.current.over) {
                      dragRef.current.over = nextIdx;
                      setOverIdx(nextIdx);
                    }
                  }}
                  onPointerUp=${finishDrag}
                  onPointerCancel=${() => {
                    dragRef.current = { active: false, from: -1, over: -1 };
                    setDragIdx(-1);
                    setOverIdx(-1);
                  }}
                >
                  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                    <circle cx="5.5" cy="3.5" r="1.2" fill="currentColor" />
                    <circle cx="10.5" cy="3.5" r="1.2" fill="currentColor" />
                    <circle cx="5.5" cy="8" r="1.2" fill="currentColor" />
                    <circle cx="10.5" cy="8" r="1.2" fill="currentColor" />
                    <circle cx="5.5" cy="12.5" r="1.2" fill="currentColor" />
                    <circle cx="10.5" cy="12.5" r="1.2" fill="currentColor" />
                  </svg>
                </button>
                <span
                  class=${'chain-step-num' + (i === 0 ? ' primary' : '')}
                  title=${i === 0 ? 'Primary choice' : `Fallback #${i}`}
                >
                  #${i + 1}
                </span>
              </div>
              <button
                type="button"
                class="chain-sum"
                aria-expanded=${openRow === i}
                onClick=${() => setOpenRow(openRow === i ? -1 : i)}
              >
                <span class="chain-sum-text">
                  <strong>${summary.modelLabel}</strong>
                  <span>${summary.cliLabel}${c.effort ? ` · ${c.effort} effort` : ''}</span>
                </span>
                <${RowIcon} d="m6 9 6 6 6-6" />
              </button>
              <button
                type="button"
                class="chain-pick-card is-model"
                title="Change the model"
                aria-haspopup="dialog"
                disabled=${disabled}
                onClick=${() => setPicker({ kind: 'model', mode: 'edit', idx: i })}
              >
                <span class="chain-pick-kicker">Model · ${summary.sourceLabel}</span>
                <strong class="chain-pick-val">${summary.modelLabel}</strong>
                <${RowIcon} d="m7 15 5 5 5-5M7 9l5-5 5 5" />
              </button>
              <button
                type="button"
                class="chain-pick-card is-harness"
                disabled=${disabled || locked}
                title=${locked ? `This model runs in ${summary.cliLabel}` : 'Change the harness'}
                onClick=${() => setPicker({ kind: 'harness', mode: 'edit', idx: i })}
              >
                <span class="chain-pick-kicker">Harness</span>
                <strong class="chain-pick-val">${summary.cliLabel}</strong>
                ${!locked && html`<${RowIcon} d="m7 15 5 5 5-5M7 9l5-5 5 5" />`}
              </button>
              <${EffortSlider}
                compact=${true}
                levels=${getEffortLevelsForSelection(cliNow, c.model, overview)}
                value=${c.effort || ''}
                disabled=${disabled}
                ariaLabel=${`Effort for priority #${i + 1}`}
                onChange=${(nextEffort) =>
                  onChange(
                    chain.map((item, idx) => {
                      if (idx !== i) return item;
                      const { effort: _drop, ...rest } = item;
                      return nextEffort ? { ...rest, effort: nextEffort } : rest;
                    })
                  )}
              />
              <div class="chain-row-btns">
                <span class="chain-tools" role="group" aria-label=${`Priority #${i + 1}`}>
                  <button
                    type="button"
                    class="chain-test"
                    disabled=${tested?.state === 'busy'}
                    title="Send one tiny question to this model"
                    aria-label=${`Test priority #${i + 1}`}
                    onClick=${() => test(c)}
                  >
                    <${RowIcon} d="M7 4.5v15l12-7.5z" />
                    ${tested?.state === 'busy' ? 'Testing…' : 'Test'}
                  </button>
                  <button
                    type="button"
                    disabled=${disabled || i === 0}
                    title="Move up"
                    aria-label=${`Move priority #${i + 1} up`}
                    onClick=${() => move(i, -1)}
                  >
                    <${RowIcon} d="m6 15 6-6 6 6" />
                  </button>
                  <button
                    type="button"
                    disabled=${disabled || i === chain.length - 1}
                    title="Move down"
                    aria-label=${`Move priority #${i + 1} down`}
                    onClick=${() => move(i, 1)}
                  >
                    <${RowIcon} d="m6 9 6 6 6-6" />
                  </button>
                  <button
                    type="button"
                    class="is-remove"
                    disabled=${disabled}
                    title="Remove"
                    aria-label=${`Remove priority #${i + 1}`}
                    onClick=${() => remove(i)}
                  >
                    <${RowIcon}
                      d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M19 6l-1 14a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1L5 6M10 11v6M14 11v6"
                    />
                  </button>
                </span>
              </div>
              ${lacksTools(cliNow) &&
              html`<div class="chain-test-result pg-row-between">
                <span>
                  Skipped for now: agents in ${summary.cliLabel} need ConclaveHub's tools to post and report. Adding
                  them changes ${summary.cliLabel}'s own settings; a backup is kept.
                </span>
                <button
                  type="button"
                  class="btn small primary"
                  disabled=${!!addTools.busy}
                  onClick=${() =>
                    addTools.run('Adding…', async () => {
                      await actionRequest(
                        'api/agents/cli-mcp',
                        { method: 'POST', body: { cli: cliNow, on: true } },
                        'Could not add the tools.'
                      );
                      await reloadToolClis();
                      return `${summary.cliLabel} agents can post and report now.`;
                    })}
                >
                  ${addTools.busy || 'Add tools'}
                </button>
              </div>`}
              <p class=${'chain-test-result is-' + (tested?.state || 'none')} role="status">
                ${tested?.state === 'ok'
                  ? 'Works: it answered.'
                  : tested?.state === 'in-use'
                    ? `Not tested: ${tested.reason}.`
                    : tested?.state === 'failed'
                      ? `Failed. ${tested.reason}`
                      : tested && 'Asking one tiny question. This takes up to 90 seconds.'}
              </p>
            </li>`;
          })}
        </ol>`}
    <${ActionStatus} action=${addTools} />
    ${!hideAddButton &&
    html`<div class="pg-actions">
      <button
        type="button"
        class="btn small primary"
        disabled=${disabled || chain.length >= 12}
        onClick=${() => setPicker({ kind: 'model', mode: 'add' })}
      >
        + Add priority step
      </button>
    </div>`}
    <${ModelPickerModal}
      open=${picker?.kind === 'model'}
      onClose=${() => setPicker(null)}
      title=${picker?.mode === 'edit' ? `Model for priority #${(picker?.idx ?? 0) + 1}` : 'Choose model'}
      selectedCli=${editingItem?.cli || ''}
      selectedEndpoint=${editingItem?.endpoint || ''}
      selectedModel=${editingItem?.model || ''}
      clis=${clis}
      endpoints=${endpoints}
      overview=${overview}
      onSelect=${(choice) => {
        const target = { mode: picker.mode, idx: picker.idx };
        if (choice.cli) return place(target, choice);
        // Only one harness can run it, or the one in use still can: nothing to ask.
        const able = cliList.filter((c) => c.installed && c.enabled !== false && c.supportsCustomEndpoint !== false);
        const same = editingItem?.endpoint === choice.endpoint && able.some((c) => c.id === editingItem.cli);
        if (same || able.length === 1) return place(target, { ...choice, cli: same ? editingItem.cli : able[0].id });
        setPicker({ ...target, kind: 'harness', choice });
      }}
    />
    <${HarnessPickerModal}
      open=${picker?.kind === 'harness'}
      closeOnSelect=${false}
      onClose=${() => setPicker(null)}
      title=${`Harness for ${picker?.choice?.model || editingItem?.model || 'this model'}`}
      selectedCli=${editingItem?.cli || ''}
      clis=${clis}
      onSelect=${(nextCli) => {
        place(picker, { ...(picker.choice ?? editingItem), cli: nextCli.id });
        setPicker(null);
      }}
    />
  </div>`;
}

/**
 * Which model this agent uses. Team orders live on Usage and are only named here; the one thing this card changes is
 * the exception: an agent that must run on something else.
 */
export function AgentEngine({ a, onSaved }) {
  const [quota] = useApi('api/agents/quota');
  const [clis] = useApi('api/clis?readiness=1');
  const [endpoints] = useApi('api/model-endpoints');
  const [wss] = useApi('api/workspaces');
  const action = usePageAction();
  const hasOwn = a.cliChain?.length > 0;
  const [draft, setDraft] = useState(null);
  useEffect(() => setDraft(null), [a.id, JSON.stringify(a.cliChain ?? [])]);

  if (!quota || quota.error || !wss || wss.error) return html`<${LoadStatus} value=${quota?.error ? quota : wss} />`;

  const leads = a.roleId === 'lead' || !!a.permissions?.assistant || wss.some((w) => w.lead === a.id);
  const teamChain = effectiveChain({ ...a, cliChain: [] }, quota, leads).chain;

  const save = (body, done) =>
    action.run('Saving…', async () => {
      await actionRequest(`api/agents/${enc(a.id)}`, { method: 'PATCH', body }, 'Could not save the model.');
      await onSaved();
      setDraft(null);
      return done;
    });
  const saveOwn = () => {
    const cleaned = cleanChainEntries(draft);
    const [top] = cleaned;
    if (!top) return;
    void save(
      {
        cliChain: cleaned,
        preferredCli: top.cli,
        preferredModel: (!top.endpoint && top.model) || null,
        preferredEffort: null,
      },
      `Saved. Only ${a.name} uses this.`
    );
  };

  const own = hasOwn || !!draft;
  const choose = async (wantOwn) => {
    if (wantOwn === own || action.busy) return;
    if (wantOwn) return setDraft(teamChain.slice(0, 1)); // the team's first choice, to edit from there
    if (!hasOwn) return setDraft(null);
    if (await uiConfirm(`Follow the team again? ${a.name}'s own list is deleted.`))
      void save({ cliChain: [], preferredEffort: null }, `Saved. ${a.name} follows the team again.`);
  };
  const first = (draft ?? (hasOwn ? a.cliChain : teamChain))[0];
  return html`<${SettingSection} title="Model">
    <${SettingList}>
      <${SettingRow}
        title="Which models it uses"
        text=${first
          ? `Starts with ${formatSelectionSummary(first, clis ?? [], endpoints ?? []).modelLabel}. The next one takes over when it runs out.`
          : 'No model is set yet.'}
      >
        ${!own &&
        html`<a class="btn small" href=${BASE + PRIORITY_PATH.slice(1)} onClick=${link(PRIORITY_PATH)}
          >See the list</a
        >`}
        <select
          aria-label="Which models it uses"
          data-no-dirty
          disabled=${!!action.busy}
          value=${own ? 'own' : 'team'}
          onChange=${(e) => {
            const wantOwn = e.currentTarget.value === 'own';
            e.currentTarget.value = own ? 'own' : 'team'; // it moves once the choice is made
            void choose(wantOwn);
          }}
        >
          <option value="team">Same as the team</option>
          <option value="own">Its own list</option>
        </select>
      <//>
    <//>
    ${own &&
    html`<${FallbackChainEditor}
        chain=${draft ?? a.cliChain}
        onChange=${setDraft}
        clis=${clis}
        endpoints=${endpoints}
        disabled=${!!action.busy}
      />
      ${draft &&
      html`<div class="pg-actions choice-save">
        <span class="meta grow">
          ${hasOwn ? 'You have unsaved changes.' : `Not saved yet: ${a.name} still follows the team.`}
        </span>
        <button type="button" class="btn small" disabled=${!!action.busy} onClick=${() => setDraft(null)}>
          Cancel
        </button>
        <button type="button" class="btn small primary" disabled=${!!action.busy || !draft.length} onClick=${saveOwn}>
          ${action.busy || `Save for ${a.name}`}
        </button>
      </div>`}`}
    <${ActionStatus} action=${action} />
  <//>`;
}
