/**
 * @fileoverview Settings, Model priority: the order in which the team uses its models.
 */
import { html, useEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { ActionStatus, actionRequest, usePageAction } from '../page-controls.js';
import { PickModal, agentItems } from '../pick.js';
import { navigate } from '../router.js';
import { data, enc, useAgents, useApi } from '../pages/shared.js';
import { FallbackChainEditor, cleanChainEntries } from '../pages/agent-engine.js';
import { QuotaFloors } from '../pages/usage.js';
import { SettingList, SettingRow, SettingSection } from '../settings-ui.js';

/** How far the server goes by itself with a task, and who decides after that. */
function TaskLimits() {
  const [q, reload] = useApi('api/agents/quota');
  const action = usePageAction();
  if (!q || q.error) return null;
  const put = (body) =>
    void action.run('Saving…', async () => {
      await actionRequest('api/agents/quota', { method: 'PUT', body }, 'Enter a whole number from 1 to 10.');
      await reload();
      return 'Saved.';
    });
  const count = (key, title, text) =>
    html`<${SettingRow} title=${title} text=${text}>
      <span class="st-pct"
        ><input
          type="number"
          min="1"
          max="10"
          required
          aria-label=${title}
          disabled=${!!action.busy}
          value=${q[key]}
          onChange=${(e) => e.currentTarget.reportValidity() && put({ [key]: e.currentTarget.valueAsNumber })}
      /></span>
    <//>`;
  return html`<${SettingSection} title="When work gets stuck">
    <${SettingList}>
      ${count(
        'tasksPerProvider',
        'Tasks per provider at the same time',
        'With 1, two agents never empty the same plan mid-work. The next task waits its turn.'
      )}
      ${count(
        'maxHandedOn',
        'Pass on half-finished work',
        'So many times the next model continues it. After that the lead writes what is wrong.'
      )}
      ${count(
        'maxRevisions',
        'Corrections by the lead',
        'So many times the lead writes where the fault is and how to solve it. A worker makes the change.'
      )}
      <${SettingRow}
        title="Still failing after that"
        text=${q.afterRevisions === 'lead'
          ? 'The lead keeps correcting until the tests pass. This can use a lot of quota.'
          : 'The task waits until you answer in its thread.'}
      >
        <select
          aria-label="Who decides when a task still fails"
          disabled=${!!action.busy}
          value=${q.afterRevisions}
          onChange=${(e) => put({ afterRevisions: e.currentTarget.value })}
        >
          <option value="user">Ask me</option>
          <option value="lead">Let the lead go on</option>
        </select>
      <//>
    <//>
    <${ActionStatus} action=${action} />
  <//>`;
}

/** The team's model order: a Settings tab, and with `onNext` a setup step whose Next button saves it. */
export function ModelPrioritySettings({ onNext }) {
  const [agents] = useAgents();
  const [quota, reloadQuota] = useApi('api/agents/quota');
  const [clis, reloadClis] = useApi('api/clis?readiness=1');
  const [endpoints, reloadEndpoints] = useApi('api/model-endpoints');
  const [showOwn, setShowOwn] = useState(false);
  const lastSyncRef = useRef(0);
  useEffect(() => {
    const sync = () => {
      if (document.visibilityState !== 'visible' || Date.now() - lastSyncRef.current < 15_000) return;
      lastSyncRef.current = Date.now();
      void reloadClis();
      void reloadEndpoints();
    };
    const onUsageChanged = () => {
      void reloadClis();
      void reloadQuota();
    };
    window.addEventListener('focus', sync);
    document.addEventListener('visibilitychange', sync);
    window.addEventListener('conclavehub:usage-changed', onUsageChanged);
    return () => {
      window.removeEventListener('focus', sync);
      document.removeEventListener('visibilitychange', sync);
      window.removeEventListener('conclavehub:usage-changed', onUsageChanged);
    };
  }, []);
  const action = usePageAction();
  const [activeTier, setActiveTier] = useState('lead');
  const [leadDraft, setLeadDraft] = useState(null);
  const [workerDraft, setWorkerDraft] = useState(null);

  const savedLead = Array.isArray(quota?.defaultCliChain) ? quota.defaultCliChain : [];
  const savedWorker = Array.isArray(quota?.defaultWorkerCliChain) ? quota.defaultWorkerCliChain : [];
  const currentLead = leadDraft ?? savedLead;
  const own = agents.filter((x) => x.cliChain?.length > 0);
  const currentWorker = workerDraft ?? savedWorker;

  const saveGlobal = () => {
    const cleanedLead = cleanChainEntries(currentLead);
    const cleanedWorker = cleanChainEntries(currentWorker);
    return action.run('Saving tiered priorities…', async () => {
      await actionRequest(
        'api/agents/quota',
        {
          method: 'PUT',
          body: {
            defaultCliChain: cleanedLead,
            defaultWorkerCliChain: cleanedWorker,
            autoAppendFreeFallback: false,
          },
        },
        'Could not save fallback priorities.'
      );
      setLeadDraft(null);
      setWorkerDraft(null);
      await reloadQuota();
      return `Saved Lead (${cleanedLead.length}) and Worker (${cleanedWorker.length}) priorities.`;
    });
  };

  const dirty = leadDraft !== null || workerDraft !== null;
  useEffect(() => {
    onNext?.(dirty ? { label: 'Save and continue', run: saveGlobal } : null);
  }, [leadDraft, workerDraft]);
  useEffect(() => () => onNext?.(null), []);

  const populateFree = () =>
    void action.run('Discovering free models…', async () => {
      const res = data(
        await actionRequest(
          'api/agents/quota/populate-free',
          { method: 'POST', body: { applyToAgents: false, forceRefresh: true } },
          'Could not populate free fallback models.'
        )
      );
      setLeadDraft(null);
      setWorkerDraft(null);
      await reloadQuota();
      return `Populated ${res?.discovered?.length ?? 0} discovered $0 free models into Worker Priority and Lead fallback tail.`;
    });

  return html`<section class="stack prio-page" aria-label="Model priority">
    <div class="prio-toolbar">
      <div class="prio-tier-tabs" role="tablist" aria-label="Fallback priority role">
        <button
          type="button"
          role="tab"
          aria-selected=${activeTier === 'lead'}
          class=${activeTier === 'lead' ? 'prio-tier-tab active' : 'prio-tier-tab'}
          onClick=${() => setActiveTier('lead')}
        >
          <span>Lead</span>
          <span class="prio-tier-count">${currentLead.length}</span>
          ${leadDraft !== null && html`<span class="prio-tier-dot" title="Unsaved changes" aria-hidden="true"></span>`}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected=${activeTier === 'worker'}
          class=${activeTier === 'worker' ? 'prio-tier-tab active' : 'prio-tier-tab'}
          onClick=${() => setActiveTier('worker')}
        >
          <span>Workers</span>
          <span class="prio-tier-count">${currentWorker.length}</span>
          ${workerDraft !== null &&
          html`<span class="prio-tier-dot" title="Unsaved changes" aria-hidden="true"></span>`}
        </button>
      </div>

      <div class="prio-toolbar-actions">
        <button type="button" class="btn small" disabled=${!!action.busy} onClick=${populateFree}>
          Add free models
        </button>
        ${own.length > 0 &&
        !onNext &&
        html`<button type="button" class="btn small" aria-haspopup="dialog" onClick=${() => setShowOwn(true)}>
          ${own.length === 1 ? '1 agent with its own list' : `${own.length} agents with their own list`}
        </button>`}
      </div>
    </div>

    <p class="meta flush">
      ${activeTier === 'lead'
        ? 'For the agent that leads a workspace. Put your best model first; the next one takes over when it runs out.'
        : 'For every other agent. Put fast or free models first, so your paid plan lasts longer.'}
    </p>
    <${FallbackChainEditor}
      key=${activeTier}
      chain=${activeTier === 'lead' ? currentLead : currentWorker}
      onChange=${activeTier === 'lead' ? setLeadDraft : setWorkerDraft}
      clis=${clis}
      endpoints=${endpoints}
      disabled=${!!action.busy}
    />

    ${showOwn &&
    html`<${PickModal}
      title="Agents with their own list"
      items=${agentItems(own)}
      onPick=${(id) => navigate('/agents/' + enc(id))}
      onClose=${() => setShowOwn(false)}
    />`}
    ${!onNext &&
    html`<div class="pg-actions prio-save">
      <button
        type="button"
        class="btn small primary"
        disabled=${!!action.busy || (!currentLead.length && !currentWorker.length)}
        onClick=${saveGlobal}
      >
        ${action.busy || 'Save priorities'}
      </button>
    </div>`}
    <${ActionStatus} action=${action} />
    ${!onNext && html`<${QuotaFloors} /><${TaskLimits} />`}
  </section>`;
}
