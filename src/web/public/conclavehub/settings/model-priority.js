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
        disabled=${!!action.busy || !currentLead.length}
        onClick=${saveGlobal}
      >
        ${action.busy || 'Save priorities'}
      </button>
    </div>`}
    <${ActionStatus} action=${action} />
    ${!onNext && html`<${QuotaFloors} />`}
  </section>`;
}
