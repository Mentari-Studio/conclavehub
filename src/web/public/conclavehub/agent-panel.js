/**
 * @fileoverview ConclaveHub agent panel (BRAINSTORM L step 5): the right panel of a workspace for one
 * agent. Tabs: About (role, coding agent, model, computer, org, usage), Terminal (its chat session in
 * this workspace, the classic single-session window in a same-origin frame, so input, scrollback and
 * reconnects are the classic terminal's own), Tasks, Memory, Skills. Read-only here; editing stays
 * on the Agents screens. Everything renders as text.
 */
import { html, useEffect, useState } from './vendor/htm-preact-standalone-3.1.1.js';
import { api } from './api.js';
import { BASE, link } from './router.js';
import { subscribe } from './events.js';
import { agentAvatar } from './avatar.js';
import {
  EffortSlider,
  HarnessPickerModal,
  ModelPickerModal,
  formatSelectionSummary,
  getEffortLevelsForSelection,
} from './model-picker.js';

const enc = encodeURIComponent;
const TABS = ['About', 'Terminal', 'Tasks', 'Memory', 'Skills'];
const ago = (ts) => {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
};
const data = (r) => (r.ok ? (r.json?.data ?? r.json) : null);

function About({ agent, ws, agents }) {
  const [usage, setUsage] = useState([]);
  const [overview, setOverview] = useState(null);
  const [clis, setClis] = useState([]);
  const [endpoints, setEndpoints] = useState([]);
  const [harnessOpen, setHarnessOpen] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [cli, setCli] = useState(agent.preferredCli || 'claude');
  const [model, setModel] = useState(agent.preferredModel || '');
  const [effort, setEffort] = useState(agent.preferredEffort || '');
  const activeChainEndpoint =
    Array.isArray(agent.cliChain) && agent.cliChain.length > 0 && agent.cliChain[0]?.cli === cli
      ? agent.cliChain[0]?.endpoint || ''
      : '';
  const [endpoint, setEndpoint] = useState(activeChainEndpoint);
  useEffect(() => {
    setCli(agent.preferredCli || 'claude');
    setModel(agent.preferredModel || '');
    setEffort(agent.preferredEffort || '');
    setEndpoint(
      Array.isArray(agent.cliChain) &&
        agent.cliChain.length > 0 &&
        agent.cliChain[0]?.cli === (agent.preferredCli || 'claude')
        ? agent.cliChain[0]?.endpoint || ''
        : ''
    );
  }, [agent.id, agent.preferredCli, agent.preferredModel, agent.preferredEffort, agent.cliChain]);
  useEffect(() => {
    api('api/agents/usage').then((r) => setUsage(data(r) ?? []));
    api('api/agents/usage/overview').then((r) => setOverview(data(r)));
    api('api/clis?readiness=1').then((r) => setClis(data(r) ?? []));
    api('api/model-endpoints').then((r) => setEndpoints(data(r) ?? []));
  }, [agent.id]);
  const node = ws.org.nodes[agent.id] ?? {};
  const name = (id) => (id === 'human' || !id ? 'you' : (agents.get(id)?.name ?? id));
  const reports = ws.agents.filter((a) => ws.org.nodes[a]?.reportsTo === agent.id);
  const mine = usage.filter((u) => u.source === cli || u.source.startsWith(cli + ':'));
  const effortLevels = getEffortLevelsForSelection(cli, model, overview);
  const weeklyReset = provider?.weekly?.resetsAt
    ? `${provider.weekly.resetsIn ? `in ${provider.weekly.resetsIn} · ` : ''}${new Date(provider.weekly.resetsAt).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}`
    : '';
  const summary = formatSelectionSummary({ cli, endpoint, model, effort }, clis, endpoints);
  const saveQuick = async (patch) => {
    setSaving(true);
    await api(`api/agents/${enc(agent.id)}`, { method: 'PATCH', body: patch });
    setSaving(false);
  };
  return html`<dl class="facts">
      <dt>Role</dt>
      <dd>${agent.role || '—'}</dd>
      <dt>Harness</dt>
      <dd>
        <button type="button" class="engine-pick-card" disabled=${saving} onClick=${() => setHarnessOpen(true)}>
          <span class="engine-pick-main">
            <span class="engine-pick-kicker">Harness</span>
            <strong>${summary.cliLabel}</strong>
          </span>
          <span class="badge">Change</span>
        </button>
      </dd>
      <dt>Model</dt>
      <dd>
        <button type="button" class="engine-pick-card" disabled=${saving} onClick=${() => setModelOpen(true)}>
          <span class="engine-pick-main">
            <span class="engine-pick-kicker">${summary.sourceLabel}</span>
            <strong>${summary.modelLabel}</strong>
          </span>
          <span class="badge">Change</span>
        </button>
      </dd>
      <dt>Thinking</dt>
      <dd>
        <${EffortSlider}
          levels=${effortLevels}
          value=${effort}
          disabled=${saving}
          ariaLabel="Thinking effort"
          onChange=${(lvl) => {
            setEffort(lvl);
            void saveQuick({ preferredEffort: lvl || undefined });
          }}
        />
      </dd>
      <dt>Computer</dt>
      <dd>${!agent.host || agent.host === 'local' ? 'This computer' : agent.host}</dd>
      <dt>Reports to</dt>
      <dd>${name(node.reportsTo)}${ws.lead === agent.id ? ' (workspace lead)' : ''}</dd>
      <dt>Leads</dt>
      <dd>${reports.length ? reports.map(name).join(', ') : 'nobody'}</dd>
      <dt>Plan quota</dt>
      <dd>
        ${mine.length
          ? mine.map(
              (u) =>
                html`<div key=${u.source}>
                  ${u.label}: ${u.remainingPct === undefined ? 'unknown' : `${Math.round(u.remainingPct)}% left`}
                  ${u.resetsAt
                    ? ` · resets ${new Date(u.resetsAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
                    : ''}
                </div>`
            )
          : 'No reading yet'}
        ${weeklyReset && html`<div class="meta">Weekly reset: ${weeklyReset}</div>`}
      </dd>
    </dl>
    <${HarnessPickerModal}
      open=${harnessOpen}
      onClose=${() => setHarnessOpen(false)}
      title=${`Harness for ${agent.name}`}
      selectedCli=${cli}
      clis=${clis}
      onSelect=${(nextCli) => {
        const keepProvider = Boolean(endpoint) && nextCli.supportsCustomEndpoint !== false;
        const nextModel = keepProvider ? model : '';
        const nextLevels = getEffortLevelsForSelection(nextCli.id, nextModel, overview);
        const keepEffort = effort && nextLevels.includes(effort) ? effort : '';
        setCli(nextCli.id);
        if (!keepProvider) {
          setEndpoint('');
          setModel('');
        }
        setEffort(keepEffort);
        void saveQuick({
          preferredCli: nextCli.id,
          preferredEffort: keepEffort || undefined,
          ...(keepProvider ? {} : { preferredModel: undefined }),
        });
      }}
    />
    <${ModelPickerModal}
      open=${modelOpen}
      onClose=${() => setModelOpen(false)}
      showEffort=${false}
      title=${`Model for ${agent.name}`}
      cli=${cli}
      selectedEndpoint=${endpoint}
      selectedModel=${model}
      selectedEffort=${effort}
      clis=${clis}
      endpoints=${endpoints}
      onSelect=${({ endpoint: nextEp, model: nextModel }) => {
        const nextLevels = getEffortLevelsForSelection(cli, nextModel || '', overview);
        const keepEffort = effort && nextLevels.includes(effort) ? effort : '';
        setEndpoint(nextEp || '');
        setModel(nextModel || '');
        setEffort(keepEffort);
        void saveQuick({
          preferredCli: cli,
          preferredModel: nextModel || undefined,
          preferredEffort: keepEffort || undefined,
          ...(nextEp
            ? {
                cliChain: [
                  {
                    cli,
                    endpoint: nextEp,
                    ...(nextModel ? { model: nextModel } : {}),
                    ...(keepEffort ? { effort: keepEffort } : {}),
                  },
                ],
              }
            : endpoint
              ? { cliChain: [] }
              : {}),
        });
      }}
    />`;
}

/** The agent's terminals here: its chat session and every task it is working on (each its own session). */
function Terminal({ wsId, agent }) {
  const [st, setSt] = useState(null);
  const [tasks, setTasks] = useState([]);
  const [pick, setPick] = useState(null);
  useEffect(() => {
    let stop = false;
    const load = () => {
      api(`api/workspaces/${enc(wsId)}/agents/${enc(agent.id)}/session`).then((r) => !stop && setSt(data(r)));
      api('api/tasks').then(
        (r) =>
          !stop &&
          setTasks((data(r) ?? []).filter((t) => t.to === agent.id && t.state === 'running' && t.workerSessionId))
      );
    };
    load();
    const t = setInterval(load, 5000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [wsId, agent.id]);
  if (!st) return html`<p class="hint">Loading…</p>`;
  const options = [
    ...(st.sessionId ? [{ id: st.sessionId, label: 'Chat', working: st.working }] : []),
    ...tasks.map((t) => ({ id: t.workerSessionId, label: `Task: ${t.title}`, working: true })),
  ];
  if (!options.length)
    return html`<p class="hint">
      ${agent.name} has no chat session or running task in this workspace. Send them a message and it starts.
    </p>`;
  const cur = options.find((o) => o.id === pick) ?? options.find((o) => o.working) ?? options[0];
  return html`<div class="term-wrap">
    ${options.length > 1 &&
    html`<div class="row-btns start" role="group" aria-label="Which terminal">
      ${options.map(
        (o) =>
          html`<button
            type="button"
            key=${o.id}
            class=${'btn small' + (o.id === cur.id ? ' primary' : '')}
            aria-pressed=${o.id === cur.id}
            onClick=${() => setPick(o.id)}
          >
            ${o.label}
          </button>`
      )}
    </div>`}
    <p class="meta">
      ${cur.working ? 'Working' : 'Idle'} · typing here goes straight to ${agent.name}'s terminal ·
      <a href=${`session/${enc(cur.id)}`} target="_blank" rel="noopener">Open in new tab</a>
    </p>
    <iframe
      class="term-frame"
      title=${`Terminal of ${agent.name}`}
      src=${`session/${enc(cur.id)}`}
      key=${cur.id}
    ></iframe>
  </div>`;
}

function Tasks({ agent, agents }) {
  const [tasks, setTasks] = useState(null);
  const load = () =>
    api('api/tasks').then((r) =>
      setTasks(
        (data(r) ?? [])
          .filter((t) => t.to === agent.id || t.from === agent.id)
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .slice(0, 50)
      )
    );
  useEffect(() => {
    load();
    return subscribe('agent:task', ({ task }) => {
      if (task.to === agent.id || task.from === agent.id) load();
    });
  }, [agent.id]);
  if (!tasks) return html`<p class="hint">Loading…</p>`;
  if (!tasks.length) return html`<p class="hint">No tasks to or from ${agent.name} yet.</p>`;
  const name = (id) => (id === 'human' ? 'you' : (agents.get(id)?.name ?? id));
  return html`<ul class="list">
    ${tasks.map(
      (t) =>
        html`<li key=${t.id} class="row task">
          <span class=${'badge state-' + t.state}>${t.state}</span>
          <span class="grow">
            <span class="name">${t.title}</span>
            <span class="meta block">
              ${t.from === agent.id ? `to ${name(t.to)}` : `from ${name(t.from)}`}${t.caseName
                ? ` · ${t.caseName}`
                : ''}
              · ${ago(t.updatedAt)}
              ${t.result
                ? ` · ${t.result.status}: ${t.result.summary.slice(0, 140)}`
                : t.reason
                  ? ` · ${t.reason}`
                  : ''}
            </span>
          </span>
        </li>`
    )}
  </ul>`;
}

function Memory({ agent, ws }) {
  const [views, setViews] = useState(null);
  useEffect(() => {
    const get = (target) =>
      api(`api/agents/${enc(agent.id)}/memory?target=${target}&caseName=${enc(ws.caseName)}`).then((r) => [
        target,
        data(r),
      ]);
    Promise.all([get('memory'), get('project')]).then(setViews);
  }, [agent.id, ws.caseName]);
  if (!views) return html`<p class="hint">Loading…</p>`;
  return views.map(
    ([target, v]) =>
      html`<section key=${target} class="mem">
        <h3>${target === 'memory' ? 'What it remembers' : 'About this workspace'}</h3>
        ${v
          ? html`<p class="meta">${v.used} of ${v.cap} characters</p>
              ${v.entries.length
                ? html`<ul class="list">
                    ${v.entries.map((e, i) => html`<li key=${i} class="row mem-entry">${e.text}</li>`)}
                  </ul>`
                : html`<p class="hint">Nothing yet.</p>`}`
          : html`<p class="hint">Could not load.</p>`}
      </section>`
  );
}

function Skills({ agent }) {
  const [skills, setSkills] = useState(null);
  useEffect(() => {
    api(`api/agents/${enc(agent.id)}/skills`).then((r) => setSkills(data(r) ?? []));
  }, [agent.id]);
  if (!skills) return html`<p class="hint">Loading…</p>`;
  if (!skills.length) return html`<p class="hint">${agent.name} has no skills yet. It saves them as it learns.</p>`;
  return html`<ul class="list">
    ${skills.map(
      (s) =>
        html`<li key=${s.name} class="row">
          <span class="grow"><span class="name">${s.name}</span><span class="meta block">${s.description}</span></span>
          <span class="badge">${s.status}</span>
        </li>`
    )}
  </ul>`;
}

export function AgentPanel({ wsId, ws, agentId, agents, onClose }) {
  const [tab, setTab] = useState('About');
  const [err, setErr] = useState('');
  const agent = agents.get(agentId);
  useEffect(() => setErr(agent ? '' : 'Agent not found.'), [agent]);
  useEffect(() => {
    const onKey = (e) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  if (!agent) return html`<aside class="chat-thread agent-panel"><p class="error" role="alert">${err}</p></aside>`;
  const Body = { About, Terminal, Tasks, Memory, Skills }[tab];
  return html`<aside class="chat-thread agent-panel" aria-labelledby="ap-title">
    <header class="chat-head ap-head">
      <img class="av" src=${agentAvatar(agent)} alt="" width="24" height="24" />
      <h2 id="ap-title">${agent.name}</h2>
      ${agent.role && html`<span class="meta side-sub" title=${agent.role}>${agent.role.split(':')[0]}</span>`}
      <span class="spacer"></span>
      <a
        class="icon-btn"
        href=${`${BASE}agents/${enc(agent.id)}`}
        onClick=${link(`/agents/${enc(agent.id)}`)}
        aria-label=${`Edit ${agent.name}`}
        title="Edit agent"
      >
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
          <path
            d="M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linejoin="round"
          />
        </svg>
      </a>
      <button class="icon-btn" onClick=${onClose} aria-label="Close agent panel" title="Close">×</button>
    </header>
    <div class="tabs" role="tablist" aria-label=${`${agent.name} details`}>
      ${TABS.map(
        (t) =>
          html`<button
            key=${t}
            role="tab"
            id=${'ap-tab-' + t}
            aria-selected=${t === tab}
            aria-controls="ap-body"
            class=${t === tab ? 'on' : ''}
            onClick=${() => setTab(t)}
          >
            ${t}
          </button>`
      )}
    </div>
    <div class="ap-body" id="ap-body" role="tabpanel" aria-labelledby=${'ap-tab-' + tab}>
      <${Body} agent=${agent} ws=${ws} wsId=${wsId} agents=${agents} />
    </div>
  </aside>`;
}
