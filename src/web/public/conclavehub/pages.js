/**
 * @fileoverview ConclaveHub global pages, reached from the workspace bar (docs/conclavehub/UI_MAPPING.md, pages
 * 10-18): Activity (approvals + recent events), Task board, Agents (list + one agent's tabs), Skills,
 * Learning, Usage, Computers, Settings, Sessions. Every page reads the existing API (quota floors use
 * GET/PUT /api/agents/quota). Everything an agent or a pane supplied renders as text.
 */
import { html, useEffect, useLayoutEffect, useRef, useState } from './vendor/htm-preact-standalone-3.1.1.js';
import { ActionDot, actionLabel, taskNeedsAction } from './action-dot.js';
import { api, errorText } from './api.js';
import { uiAlert, uiConfirm } from './modal.js';
import {
  EffortSlider,
  EngineList,
  HarnessPickerModal,
  ModelPickerModal,
  effectiveChain,
  formatSelectionSummary,
  getEffortLevelsForSelection,
} from './model-picker.js';
import {
  ActionStatus,
  actionRequest,
  Empty,
  ListSearch,
  LoadStatus,
  PageHead,
  RowMenu,
  SegmentedUsageBar,
  segmentsForWindow,
  usePageAction,
} from './page-controls.js';
import { BASE, link, markSaved, navigate } from './router.js';
import { subscribe } from './events.js';
import { NOTIFY0, refreshNotifyPrefs } from './notify.js';
import { AVATAR_STYLES, agentAvatar, avatarUrl } from './avatar.js';
import { CUSTOM_NAME, customImg, loadCustomEmoji } from './custom-emoji.js';
import { emojiFor } from './emoji.js';
import {
  AddComputer,
  AgentsStep,
  ComputersStep,
  ModelsStep,
  ProfileStep,
  RoleOptions,
  tierOptions,
  TIERS,
  isFreeTierAgent,
  useRoles,
} from './wizard.js';
import { AnimatedAvatar, tileBackground } from './meeting.js';
import { CharacterEditor } from './character/editor.js';
import { QUALITY } from './character/player.js';
import { meetingSound } from './meeting-audio.js';
import {
  ActiveGoalsPanel,
  AdminUsersSettings,
  AgentMcpAccess,
  ChannelsSettings,
  CronSettings,
  DecisionGatesBanner,
  DoctorSettings,
  EmbeddingSettingsPanel,
  LearningToolsPanel,
  LocalModelAdvisorPanel,
  McpIntegrationsSettings,
  STT_LANGUAGES,
  SkillWorkshopPanel,
} from './v2-panels.js';
import * as proPanels from './pro-panels.js';
import {
  PRO_SETTINGS_GROUPS,
  PRO_SETTINGS_LEADS,
  PRO_SETTINGS_TABS,
  ProLicensePanel,
  renderProSettingsTab,
  SessionCollabBar,
} from './pro-panels.js';

const enc = encodeURIComponent;
const data = (r) => (r.ok ? (r.json?.data ?? r.json) : null);
const ago = (ts) => {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 7 * 86400) return `${Math.round(s / 86400)} d ago`;
  return new Date(ts).toLocaleDateString();
};

/** Loads `path` once (and again on `deps`), returns [value, reload]. null while loading; no path = nothing loads. */
function useApi(path, deps = []) {
  const [v, setV] = useState(null);
  const load = async () => {
    if (!path) return;
    try {
      const r = await api(path);
      if (!r.ok || r.json?.success === false) throw new Error(errorText(r, 'Could not load.'));
      const value = data(r) ?? [];
      setV(value);
      return value;
    } catch (err) {
      setV({ error: err.message });
    }
  };
  useEffect(() => {
    load();
  }, deps);
  return [v, load];
}

function useQueryTab(param, fallback, allowed) {
  const read = () => {
    const v = new URLSearchParams(location.search).get(param);
    if (!v) return fallback;
    if (!allowed) return v;
    // `?tab=memory` and `?tab=Memory` are the same tab; anything else falls back.
    return allowed.find((a) => a.toLowerCase() === v.toLowerCase()) ?? fallback;
  };
  const [val, setVal] = useState(read);
  // Sync before paint so the initial normalization cannot overwrite a quick selection.
  useLayoutEffect(() => {
    const u = new URL(location.href);
    const raw = u.searchParams.getAll(param);
    const want = !val || val === fallback ? [] : [val];
    if (raw.length === want.length && raw.every((r, i) => r === want[i])) return;
    u.searchParams.delete(param);
    if (want.length) u.searchParams.set(param, val);
    history.replaceState(null, '', u.pathname + u.search);
  }, [param, fallback, val]);
  return [val, setVal];
}

function useAgents() {
  const [list, reload] = useApi('api/agents');
  const arr = Array.isArray(list) ? list : [];
  return [arr, new Map(arr.map((a) => [a.id, a])), reload, list];
}
const who = (agents, id) => (id === 'human' || !id ? 'you' : (agents.get(id)?.name ?? id));

function Tabs({ tabs, tab, setTab, label }) {
  return html`<div class="pg-tabs" role="tablist" aria-label=${label}>
    ${tabs.map(
      (t) =>
        html`<button
          key=${t}
          role="tab"
          aria-selected=${t === tab}
          class=${t === tab ? 'on' : ''}
          onClick=${() => setTab(t)}
        >
          ${t}
        </button>`
    )}
  </div>`;
}

function SideNav({ label, title, action, children }) {
  return html`<nav class="pg-nav" aria-label=${label}>
    <div class="pg-nav-head">
      <p class="pg-nav-title">${title}</p>
      ${action}
    </div>
    ${children}
  </nav>`;
}

// ------------------------------------------------------------------------------------------- Activity

/** One approval: what the agent asks, its options (only those the server parsed), open its terminal. */
function ApprovalCard({ a, onDone }) {
  const action = usePageAction();
  const respond = (verb, body) =>
    action.run(verb === 'answer' ? 'Sending answer…' : 'Dismissing…', async () => {
      await actionRequest(
        `api/approvals/${enc(a.id)}/${verb}`,
        { method: 'POST', body },
        'Check the terminal before trying again.'
      );
      await onDone();
    });
  const answer = (body) => respond('answer', body);
  return html`<li class="pg-card pg-ask">
    <div class="pg-card-head">
      <strong><${ActionDot} /> ${a.sessionName}</strong>
      <span class="meta"
        >${a.kind === 'permission' ? 'Permission' : a.kind === 'question' ? 'Question' : 'Waiting'} ·
        ${ago(a.createdAt)}${a.cwd ? ` · ${a.cwd}` : ''}</span
      >
    </div>
    ${(a.toolName || a.toolSummary || a.message) &&
    html`<code class="pg-cmd">${[a.toolName, a.toolSummary || a.message].filter(Boolean).join(': ')}</code>`}
    ${a.context &&
    html`<details>
      <summary>What the terminal shows</summary>
      <pre class="pg-pre">${a.context}</pre>
    </details>`}
    <div class="pg-actions">
      ${a.answerInTerminal
        ? html`<span class="meta">Answer this one in its terminal.</span>`
        : a.options?.length
          ? a.options.map(
              (o) =>
                html`<button
                  key=${o.n}
                  class=${'btn small' + (o.n === 1 ? ' primary' : '')}
                  disabled=${!!action.busy}
                  onClick=${() => answer({ action: 'option', option: o.n })}
                >
                  ${o.label}
                </button>`
            )
          : a.kind !== 'idle' &&
            html`<button
                class="btn small primary"
                disabled=${!!action.busy}
                onClick=${() => answer({ action: 'approve' })}
              >
                Approve
              </button>
              <button class="btn small" disabled=${!!action.busy} onClick=${() => answer({ action: 'deny' })}>
                Deny
              </button>`}
      <a
        class=${'btn small' + (a.answerInTerminal ? ' primary' : '')}
        href=${BASE + 'session/' + enc(a.sessionId)}
        target="_blank"
        rel="noopener"
        >Open its terminal</a
      >
      <button class="btn small" disabled=${!!action.busy} onClick=${() => respond('dismiss', {})}>Dismiss</button>
    </div>
    <${ActionStatus} action=${action} />
  </li>`;
}

/** Dismissible idle plan quota alert banners (<=3d left, >=40% weekly remaining). */
function IdleQuotaAlertsBanner({ overview, reloadOverview }) {
  const [dismissed, setDismissed] = useState(() => new Set());
  const alerts = (overview?.idleQuotaAlerts ?? []).filter((a) => !dismissed.has(a.id));
  if (!alerts.length) return null;
  const dismiss = async (id) => {
    setDismissed((prev) => new Set([...prev, id]));
    await api('api/agents/usage/alerts/dismiss', { method: 'POST', body: { id } });
    reloadOverview?.();
  };
  return html`<section class="pg-sec" aria-label="Idle plan quota alerts">
    <ul class="pg-feed-cards plain">
      ${alerts.map(
        (a) =>
          html`<li key=${a.id} class="pg-box row-head">
            <span class="badge warn">Idle quota</span>
            <span class="grow">
              <strong>${a.message}</strong>
              <span class="meta">
                · resets
                ${new Date(a.resetsAt).toLocaleString([], {
                  weekday: 'short',
                  month: 'short',
                  day: 'numeric',
                  hour: '2-digit',
                  minute: '2-digit',
                  ...clockOpts(),
                })}</span
              >
            </span>
            <button type="button" class="btn small" onClick=${() => dismiss(a.id)}>Dismiss</button>
          </li>`
      )}
    </ul>
  </section>`;
}

export function ActivityPage() {
  const [, agents] = useAgents();
  const [appr, reloadAppr] = useApi('api/approvals');
  const [usageOverview, reloadUsageOverview] = useApi('api/agents/usage/overview');
  const [tasks, reloadTasks] = useApi('api/tasks');
  const [learned] = useApi('api/agents/learned?limit=30');
  const [reminders, reloadReminders] = useApi('api/me/reminders');
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(t);
  }, []);
  const due = (Array.isArray(reminders) ? reminders : []).filter((r) => r.due <= now).sort((a, b) => b.due - a.due);
  const later = (Array.isArray(reminders) ? reminders : []).filter((r) => r.due > now).sort((a, b) => a.due - b.due);
  const doneReminder = async (rid) => {
    const r = await api(`api/me/reminders/${enc(rid)}`, { method: 'DELETE' });
    if (r.ok) window.dispatchEvent(new Event('conclavehub:reminders-changed'));
    return reloadReminders();
  };
  const [chat, setChat] = useState([]); // agents' answers in DMs + meetings, every workspace
  useEffect(() => {
    api('api/workspaces').then(async (r) => {
      if (!r.ok) return;
      const out = [];
      await Promise.all(
        r.json.data.map(async (w) => {
          const base = `api/workspaces/${enc(w.id)}`;
          const [c, m, rp] = await Promise.all([
            api(base + '/channels'),
            api(base + '/meetings'),
            api(base + '/replies?limit=15'),
          ]);
          for (const msg of rp.ok ? rp.json.data : [])
            out.push({
              kind: 'mention',
              at: msg.ts,
              text: `${msg.author.name} replied in your thread in ${w.name}${msg.channel.startsWith('dm-') ? '' : ` #${msg.channel}`}`,
              extra: msg.text,
              href: `/w/${enc(w.id)}/c/${enc(msg.channel)}`,
            });
          for (const mt of (m.ok ? m.json.data : []).slice(0, 10))
            out.push({
              kind: 'meet',
              at: mt.updatedAt ?? mt.createdAt,
              text: `Meeting "${mt.topic}" ${mt.state === 'ended' ? 'ended' : mt.state} in ${w.name}`,
              extra: mt.summary,
              href: `/w/${enc(w.id)}/m/${enc(mt.id)}`,
            });
          const dms = c.ok ? c.json.data.dms : [];
          await Promise.all(
            dms.map((d) =>
              api(`${base}/channels/${enc(d.id)}/messages?limit=5`).then((x) => {
                for (const msg of x.ok ? x.json.data.messages : [])
                  if (msg.author.kind !== 'human')
                    out.push({
                      kind: 'mention',
                      at: msg.ts,
                      text: `${msg.author.name} answered you in ${w.name}`,
                      extra: msg.text,
                      href: `/w/${enc(w.id)}/c/${enc(d.id)}`,
                    });
              })
            )
          );
        })
      );
      setChat(out);
    });
  }, []);
  useEffect(() => {
    const t = setInterval(reloadAppr, 5000);
    const off = subscribe('agent:task', reloadTasks);
    return () => {
      clearInterval(t);
      off();
    };
  }, []);
  const items = appr?.approvals?.filter((a) => a.kind !== 'idle') ?? [];
  const feed = [
    ...(Array.isArray(tasks) ? tasks : []).map((t) => ({
      kind: t.state === 'done' ? 'done' : t.state === 'failed' ? 'failed' : 'task',
      at: t.updatedAt,
      text: `${who(agents, t.to)} ${t.state === 'running' ? 'is working on' : t.state} "${t.title}"${t.from ? ` (from ${who(agents, t.from)})` : ''}`,
      extra: t.reason || t.result?.summary,
      href: '/tasks',
    })),
    ...(Array.isArray(learned) ? learned : []).map((e) => ({
      kind: 'skill',
      at: e.at,
      text: `${who(agents, e.agentId)} ${e.status === 'draft' ? 'wrote a skill that waits for your OK' : 'learned'}: ${e.name} v${e.version}`,
      extra: e.blocked,
      href: '/skills',
    })),
    ...chat,
  ]
    .sort((a, b) => b.at - a.at)
    .slice(0, 40);
  return html`<main class="page wide">
    <${PageHead}
      title="Activity"
      lead="Everything that needs you, from every workspace. Decisions and approvals first."
    />
    <${DecisionGatesBanner} />
    <${ActiveGoalsPanel} />
    <${IdleQuotaAlertsBanner} overview=${usageOverview} reloadOverview=${reloadUsageOverview} />
    <h2>
      ${items.length > 0 && html`<${ActionDot} />`} Needs your approval${items.length ? ` · ${items.length}` : ''}
    </h2>
    <${LoadStatus} value=${appr} />
    ${appr &&
    !appr.error &&
    (items.length
      ? html`<ul class="pg-cards grid">
          ${items.map((a) => html`<${ApprovalCard} key=${a.id} a=${a} onDone=${reloadAppr} />`)}
        </ul>`
      : due.length || later.length || feed.length
        ? html`<p class="pg-none">Nothing waits for your approval.</p>`
        : html`<${Empty} title="Nothing waits for your approval">
            Approvals from agents across your workspaces appear here.
          <//>`)}
    ${(due.length > 0 || later.length > 0) &&
    html`<h2>Reminders</h2>
      <ul class="list">
        ${[...due, ...later].map(
          (r) =>
            html`<li key=${r.rid} class=${'row reminder' + (r.due <= now ? ' due' : '')}>
              <a
                href=${`${BASE}w/${enc(r.ws)}/c/${enc(r.channel)}?m=${enc(r.thread ?? r.id)}`}
                onClick=${link(`/w/${enc(r.ws)}/c/${enc(r.channel)}?m=${enc(r.thread ?? r.id)}`)}
              >
                <span class="name"
                  >${r.due <= now && html`<${ActionDot} />`}
                  ${r.due <= now
                    ? '⏰ Reminder'
                    : '⏰ ' +
                      new Date(r.due).toLocaleString([], {
                        weekday: 'short',
                        hour: '2-digit',
                        minute: '2-digit',
                        ...clockOpts(),
                      })}:
                  ${r.author.name}</span
                >
                <span class="meta">${(r.text || '').slice(0, 160)}</span>
              </a>
              <button
                type="button"
                class="btn small"
                aria-label=${`${r.due <= now ? 'Done' : 'Cancel'} reminder from ${r.author.name}`}
                onClick=${() => doneReminder(r.rid)}
              >
                ${r.due <= now ? 'Done' : 'Cancel'}
              </button>
            </li>`
        )}
      </ul>`}
    <h2>Mentions and updates</h2>
    ${feed.length
      ? html`<ul class="pg-feed">
          ${feed.map(
            (f, i) =>
              html`<li key=${i}>
                <span class=${'pg-kind k-' + f.kind} aria-hidden="true"></span>
                <span class="grow"
                  ><span class="name"
                    >${f.href
                      ? html`<a href=${BASE + f.href.slice(1)} onClick=${link(f.href)}>${f.text}</a>`
                      : f.text}</span
                  >${f.extra && html`<span class="meta block">${f.extra.slice(0, 200)}</span>`}</span
                >
                <span class="meta">${ago(f.at)}</span>
              </li>`
          )}
        </ul>`
      : html`<${Empty}
          title="No recent updates"
          action=${html`<a class="btn small primary" href=${BASE + 'home'} onClick=${link('/home')}>
            Open a workspace
          </a>`}
        >
          Mentions, task changes and meeting updates will appear here.
        <//>`}
  </main>`;
}

// ------------------------------------------------------------------------------------------- Task board

const COLUMNS = [
  ['Blocked', (t) => t.state === 'blocked'],
  ['Queued', (t) => t.state === 'queued'],
  ['Running', (t) => t.state === 'running'],
  ['Needs you', taskNeedsAction],
  ['Done', (t) => t.state === 'done' || t.state === 'cancelled'],
];

function BoardTask({ t, agents, w, reload, action, active, setActive }) {
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const act = (verb, body = {}) => {
    setActive(t.id);
    return action.run('Updating task…', async () => {
      await actionRequest(`api/tasks/${enc(t.id)}/${verb}`, { method: 'POST', body }, 'Check the task and try again.');
      setRejecting(false);
      setReason('');
      await reload();
      return {
        cancel: 'Task cancelled.',
        retry: 'Task queued again.',
        accept: 'Task accepted.',
        reject: 'Task returned for revision.',
      }[verb];
    });
  };
  const threadRef = t.threadId || t.messageId;
  const threadPath = w ? `/w/${enc(w.id)}/c/tasks${threadRef ? `?m=${enc(threadRef)}` : ''}` : '';
  return html`<article key=${t.id} class="pg-card">
    <div class="row-head">
      <strong>${taskNeedsAction(t) && html`<${ActionDot} />`} ${t.title}</strong>
      ${t.state === 'blocked' && html`<span class="badge warn">Blocked (${(t.dependsOn ?? []).length} dep)</span>`}
      ${t.state === 'review' && html`<span class="badge warn">Needs lead check</span>`}
      ${t.state === 'cancelled' && html`<span class="badge">Cancelled</span>`}
    </div>
    <span class="meta block"
      >${[`${who(agents, t.from)} → ${who(agents, t.to)}`, t.cli, w?.name, ago(t.updatedAt)]
        .filter(Boolean)
        .join(' · ')}</span
    >
    ${(t.reason || t.result?.summary) && html`<p class="meta">${(t.result?.summary || t.reason).slice(0, 160)}</p>`}
    <div class="pg-actions">
      ${w && html`<a class="btn small" href=${BASE + threadPath.slice(1)} onClick=${link(threadPath)}>Open thread</a>`}
      ${(t.state === 'blocked' || t.state === 'queued' || t.state === 'running') &&
      html`<button class="btn small" disabled=${!!action.busy} onClick=${() => act('cancel')}>Cancel</button>`}
      ${t.state === 'review' &&
      !rejecting &&
      html`<button class="btn small primary" disabled=${!!action.busy} onClick=${() => act('accept')}>Accept</button>
        <button class="btn small" disabled=${!!action.busy} onClick=${() => setRejecting(true)}>Reject</button>`}
      ${t.state === 'failed' &&
      html`<button class="btn small primary" disabled=${!!action.busy} onClick=${() => act('retry')}>Retry</button>`}
    </div>
    ${rejecting &&
    html`<form
      class="pg-actions"
      onSubmit=${(e) => {
        e.preventDefault();
        act('reject', { reason: reason.trim() || 'Needs revision' });
      }}
    >
      <input
        class="grow"
        aria-label="Rejection reason"
        placeholder="Reason for revision…"
        value=${reason}
        onInput=${(e) => setReason(e.currentTarget.value)}
      />
      <button class="btn small primary" disabled=${!!action.busy}>Send</button>
      <button type="button" class="btn small" onClick=${() => setRejecting(false)}>Cancel</button>
    </form>`}
    ${active === t.id && html`<${ActionStatus} action=${action} />`}
  </article>`;
}

function TaskDagGraph({ list, agents, byCase, onAddChild, onAct }) {
  const [selectedId, setSelectedId] = useState(null);
  const [zoom, setZoom] = useState(1);
  const byId = new Map(list.map((t) => [t.id, t]));
  const depthMemo = new Map();
  const depthOf = (id, seen = new Set()) => {
    if (depthMemo.has(id)) return depthMemo.get(id);
    if (seen.has(id)) return 0;
    seen.add(id);
    const t = byId.get(id);
    const deps = Array.isArray(t?.dependsOn) ? t.dependsOn.filter((d) => byId.has(d)) : [];
    const d = deps.length === 0 ? 0 : 1 + Math.max(...deps.map((p) => depthOf(p, new Set(seen))));
    depthMemo.set(id, d);
    return d;
  };
  const layers = new Map();
  for (const t of list) {
    const d = depthOf(t.id);
    if (!layers.has(d)) layers.set(d, []);
    layers.get(d).push(t);
  }
  const sortedDepths = [...layers.keys()].sort((a, b) => a - b);
  const NODE_W = 220;
  const NODE_H = 88;
  const COL_GAP = 64;
  const ROW_GAP = 20;
  const PAD = 20;
  const pos = new Map();
  let maxRows = 1;
  sortedDepths.forEach((depth, colIdx) => {
    const col = layers.get(depth);
    if (col.length > maxRows) maxRows = col.length;
    col.forEach((t, rowIdx) => {
      pos.set(t.id, {
        x: PAD + colIdx * (NODE_W + COL_GAP),
        y: PAD + rowIdx * (NODE_H + ROW_GAP),
      });
    });
  });
  const totalW = Math.max(640, PAD * 2 + sortedDepths.length * (NODE_W + COL_GAP) - COL_GAP);
  const totalH = Math.max(240, PAD * 2 + maxRows * (NODE_H + ROW_GAP) - ROW_GAP);
  const edges = [];
  for (const t of list) {
    const toPos = pos.get(t.id);
    if (!toPos || !Array.isArray(t.dependsOn)) continue;
    for (const depId of t.dependsOn) {
      const fromPos = pos.get(depId);
      if (!fromPos) continue;
      const x1 = fromPos.x + NODE_W;
      const y1 = fromPos.y + NODE_H / 2;
      const x2 = toPos.x;
      const y2 = toPos.y + NODE_H / 2;
      const cx = (x1 + x2) / 2;
      const active = selectedId === t.id || selectedId === depId;
      edges.push({ key: `${depId}->${t.id}`, d: `M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}`, active });
    }
  }
  const selectedTask = selectedId ? byId.get(selectedId) : null;
  return html`<section class="pg-box stack" aria-label="Task dependency graph">
    <div class="pg-row-between">
      <span class="meta">Click a task node to inspect details, highlight dependencies, or add a follow-up task.</span>
      <div class="pg-actions">
        <button type="button" class="btn small" onClick=${() => setZoom((z) => Math.max(0.6, +(z - 0.15).toFixed(2)))}>
          -
        </button>
        <button type="button" class="btn small" onClick=${() => setZoom(1)}>${Math.round(zoom * 100)}%</button>
        <button type="button" class="btn small" onClick=${() => setZoom((z) => Math.min(1.4, +(z + 0.15).toFixed(2)))}>
          +
        </button>
        ${selectedTask &&
        html`<button type="button" class="btn small" onClick=${() => onAddChild(selectedTask.id)}>
          + Add dependent task
        </button>`}
      </div>
    </div>
    <div class="v2-dag-wrap">
      <div
        class="v2-dag-canvas"
        style=${{
          width: `${Math.round(totalW * zoom)}px`,
          height: `${Math.round(totalH * zoom)}px`,
        }}
      >
        <div
          style=${{
            width: `${totalW}px`,
            height: `${totalH}px`,
            transform: `scale(${zoom})`,
            transformOrigin: 'top left',
            position: 'relative',
          }}
        >
          <svg class="v2-dag-svg" width=${totalW} height=${totalH} aria-hidden="true">
            ${edges.map(
              (e) =>
                html`<path key=${e.key} d=${e.d} class=${'v2-dag-edge' + (e.active ? ' active' : '')} fill="none" />`
            )}
          </svg>
          ${list.map((t) => {
            const p = pos.get(t.id);
            const w = byCase.get(t.caseName);
            return html`<button
              key=${t.id}
              type="button"
              class=${'v2-dag-node' + (selectedId === t.id ? ' selected' : '')}
              style=${{ left: `${p.x}px`, top: `${p.y}px`, width: `${NODE_W}px`, height: `${NODE_H}px` }}
              onClick=${() => setSelectedId((cur) => (cur === t.id ? null : t.id))}
            >
              <div class="pg-row-between">
                <span
                  class=${'badge' +
                  (t.state === 'blocked' || t.state === 'failed' || t.state === 'review' ? ' warn' : '')}
                >
                  ${t.state}
                </span>
                <span class="meta">${who(agents, t.to)}</span>
              </div>
              <strong class="v2-dag-title">${t.title}</strong>
              <span class="meta">${w?.name || t.caseName || 'default'}</span>
            </button>`;
          })}
        </div>
      </div>
    </div>
    ${selectedTask &&
    html`<div class="panel stack" role="region" aria-label="Selected task details">
      <div class="pg-row-between">
        <div>
          <strong>${selectedTask.title}</strong>
          <span class="meta block">
            Assigned to ${who(agents, selectedTask.to)} · State: ${selectedTask.state}
            ${selectedTask.dependsOn?.length ? ` · Depends on ${selectedTask.dependsOn.length} task(s)` : ''}
          </span>
        </div>
        <div class="pg-actions">
          ${selectedTask.state === 'review' &&
          onAct &&
          html`<button type="button" class="btn small" onClick=${() => onAct(selectedTask, 'accept')}>Accept</button>
            <button type="button" class="btn small" onClick=${() => onAct(selectedTask, 'reject')}>Reject</button>`}
          ${(selectedTask.state === 'failed' || selectedTask.state === 'cancelled') &&
          onAct &&
          html`<button type="button" class="btn small" onClick=${() => onAct(selectedTask, 'retry')}>Retry</button>`}
          ${(selectedTask.state === 'queued' || selectedTask.state === 'running' || selectedTask.state === 'blocked') &&
          onAct &&
          html`<button type="button" class="btn small" onClick=${() => onAct(selectedTask, 'cancel')}>Cancel</button>`}
        </div>
      </div>
      <p class="meta">${selectedTask.brief}</p>
      ${selectedTask.result?.summary &&
      html`<p class="meta"><strong>Result:</strong> ${selectedTask.result.summary}</p>`}
    </div>`}
  </section>`;
}

export function TaskBoardPage() {
  const [agentList, agents] = useAgents();
  const [tasks, reload] = useApi('api/tasks');
  const [wss] = useApi('api/workspaces');
  const [ws, setWs] = useState('');
  const [viewMode, setViewMode] = useState('board');
  const [active, setActive] = useState(null);
  const [creating, setCreating] = useState(false);
  const [toAgent, setToAgent] = useState('');
  const [title, setTitle] = useState('');
  const [brief, setBrief] = useState('');
  const [taskCase, setTaskCase] = useState('');
  const [useWorktree, setUseWorktree] = useState(true);
  const [dependsOn, setDependsOn] = useState([]);
  const [deadlineMin, setDeadlineMin] = useState('');
  const action = usePageAction();
  useEffect(() => subscribe('agent:task', reload), []);
  const wsList = Array.isArray(wss) ? wss : [];
  const byCase = new Map(wsList.map((w) => [w.caseName, w]));
  const list = (Array.isArray(tasks) ? tasks : []).filter((t) => !ws || t.caseName === ws);
  const openTasks = (Array.isArray(tasks) ? tasks : []).filter(
    (t) => t.state === 'blocked' || t.state === 'queued' || t.state === 'running' || t.state === 'review'
  );

  const toggleDep = (id) => setDependsOn((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  const createNewTask = (e) => {
    e.preventDefault();
    const target = toAgent || agentList[0]?.id || '';
    if (!target || !title.trim() || !brief.trim()) return;
    const chosenCase = taskCase || ws || wsList[0]?.caseName || '';
    const deadline = Number(deadlineMin);
    void action.run('Creating task…', async () => {
      await actionRequest(
        'api/tasks',
        {
          method: 'POST',
          body: {
            to: target,
            title: title.trim(),
            brief: brief.trim(),
            ...(chosenCase ? { caseName: chosenCase } : {}),
            ...(chosenCase && useWorktree ? { worktree: true } : {}),
            ...(dependsOn.length ? { dependsOn } : {}),
            ...(Number.isFinite(deadline) && deadline >= 1 ? { deadlineMinutes: Math.floor(deadline) } : {}),
          },
        },
        'Check task fields and agent permissions.'
      );
      setTitle('');
      setBrief('');
      setDependsOn([]);
      setCreating(false);
      await reload();
      return 'Task added to board.';
    });
  };

  return html`<main class="page wide">
    <${PageHead}
      title="Task board"
      lead="Blocked = waiting on DAG dependencies · Queued = waiting · Running = agent working · Needs you = check or retry."
    >
      <div class="pg-actions">
        <div class="field inline">
          <label for="tb-ws">Workspace</label>
          <select id="tb-ws" value=${ws} onChange=${(e) => setWs(e.target.value)}>
            <option value="">All workspaces</option>
            ${wsList.map((w) => html`<option key=${w.id} value=${w.caseName}>${w.name}</option>`)}
          </select>
        </div>
        <button
          type="button"
          class="btn small"
          aria-pressed=${viewMode === 'dag'}
          onClick=${() => setViewMode((m) => (m === 'board' ? 'dag' : 'board'))}
        >
          ${viewMode === 'dag' ? 'Kanban view' : 'DAG graph'}
        </button>
        <button
          type="button"
          class=${creating ? 'btn small' : 'btn small primary'}
          onClick=${() => setCreating((v) => !v)}
          disabled=${agentList.length === 0}
        >
          ${creating ? 'Cancel' : 'New task'}
        </button>
      </div>
    <//>
    ${creating &&
    html`<section class="pg-box stack" aria-label="Create delegated task">
      <h2>Create Task & DAG Dependencies</h2>
      <form class="stack" onSubmit=${createNewTask}>
        <div class="pg-form-grid">
          <div class="field pg-col-full">
            <label for="nt-title">Title</label>
            <input
              id="nt-title"
              placeholder="Implement OAuth refresh flow"
              value=${title}
              onInput=${(e) => setTitle(e.currentTarget.value)}
              required
            />
          </div>
          <div class="field">
            <label for="nt-to">Assign to agent</label>
            <select id="nt-to" value=${toAgent || agentList[0]?.id || ''} onChange=${(e) => setToAgent(e.target.value)}>
              ${agentList.map((a) => html`<option key=${a.id} value=${a.id}>${a.name}</option>`)}
            </select>
          </div>
          <div class="field">
            <label for="nt-case">Workspace</label>
            <select id="nt-case" value=${taskCase || ws} onChange=${(e) => setTaskCase(e.target.value)}>
              <option value="">Default</option>
              ${wsList.map((w) => html`<option key=${w.id} value=${w.caseName}>${w.name}</option>`)}
            </select>
          </div>
          <div class="field">
            <label for="nt-dl">Deadline (min)</label>
            <input
              id="nt-dl"
              type="number"
              min="1"
              max="1440"
              placeholder="60"
              value=${deadlineMin}
              onInput=${(e) => setDeadlineMin(e.currentTarget.value)}
            />
          </div>
          <label class="pg-check" style="align-self:end;padding-bottom:8px">
            <input type="checkbox" checked=${useWorktree} onChange=${(e) => setUseWorktree(e.currentTarget.checked)} />
            <span>Isolated git worktree</span>
          </label>
          <div class="field pg-col-full">
            <label for="nt-brief">Brief</label>
            <textarea
              id="nt-brief"
              rows="3"
              placeholder="Describe acceptance criteria, files to touch, and verification expected…"
              value=${brief}
              onInput=${(e) => setBrief(e.currentTarget.value)}
              required
            />
          </div>
        </div>
        ${openTasks.length > 0 &&
        html`<div class="stack">
          <span class="meta">Wait for prerequisites (DAG dependsOn — optional)</span>
          <div class="pg-actions">
            ${openTasks.slice(0, 10).map(
              (ot) =>
                html`<label key=${ot.id} class="pg-check">
                  <input type="checkbox" checked=${dependsOn.includes(ot.id)} onChange=${() => toggleDep(ot.id)} />
                  <span class="meta">${ot.title} (${ot.state})</span>
                </label>`
            )}
          </div>
        </div>`}
        <div class="pg-actions">
          <button class="btn primary" disabled=${!!action.busy || !title.trim() || !brief.trim()}>
            ${action.busy || 'Create task'}
          </button>
        </div>
      </form>
      <${ActionStatus} action=${action} />
    </section>`}
    <${LoadStatus} value=${tasks} />
    ${Array.isArray(tasks) && tasks.length === 0
      ? html`<${Empty}
          title="No tasks yet"
          action=${html`<a class="btn small primary" href=${BASE + 'agents'} onClick=${link('/agents')}>
            Assign a goal
          </a>`}
        >
          Tasks assigned to agents in your workspaces appear here.
        <//>`
      : viewMode === 'dag'
        ? html`<${TaskDagGraph}
            list=${list}
            agents=${agents}
            byCase=${byCase}
            onAct=${async (task, verb) => {
              const r = await api(`api/tasks/${enc(task.id)}/${verb}`, {
                method: 'POST',
                body: verb === 'reject' ? { reason: 'Needs revision' } : {},
              });
              if (r.ok) reload();
            }}
            onAddChild=${(parentId) => {
              setDependsOn((prev) => (prev.includes(parentId) ? prev : [...prev, parentId]));
              setCreating(true);
            }}
          />`
        : html`<div class="pg-board">
            ${COLUMNS.map(([name, test]) => {
              const col = list.filter(test).sort((a, b) => b.updatedAt - a.updatedAt);
              return html`<section
                key=${name}
                class=${'pg-col col-' + name.split(' ')[0].toLowerCase()}
                aria-label=${name}
              >
                <h2>${test === taskNeedsAction && col.length > 0 && html`<${ActionDot} />`} ${name} · ${col.length}</h2>
                ${Array.isArray(tasks) && col.length === 0 && html`<p class="hint">No tasks here.</p>`}
                ${col.map(
                  (t) =>
                    html`<${BoardTask}
                      key=${t.id}
                      t=${t}
                      agents=${agents}
                      w=${byCase.get(t.caseName)}
                      reload=${reload}
                      action=${action}
                      active=${active}
                      setActive=${setActive}
                    />`
                )}
              </section>`;
            })}
          </div>`}
  </main>`;
}

// ------------------------------------------------------------------------------------------- Agents

function Backup({ reload }) {
  const action = usePageAction();
  const download = () =>
    action.run('Backing up…', async () => {
      const r = await actionRequest('api/agents/backup', undefined, 'Try backing up again.');
      const url = URL.createObjectURL(new Blob([JSON.stringify(r.json.data)], { type: 'application/json' }));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'conclavehub-agents.json';
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      return 'Backup ready. Find conclavehub-agents.json in your downloads.';
    });
  const restore = (e) => {
    const f = e.currentTarget.files?.[0];
    if (!f) return;
    e.currentTarget.value = '';
    action.run('Importing…', async () => {
      let body;
      try {
        const parsed = JSON.parse(await f.text());
        body = parsed?.data ?? parsed;
      } catch {
        throw new Error('That file is not an agents backup. Choose a ConclaveHub agents backup JSON file.');
      }
      await actionRequest(
        'api/agents/backup',
        { method: 'POST', body },
        'Choose a ConclaveHub agents backup JSON file and try again.'
      );
      await reload();
      return 'Imported. Existing files were kept.';
    });
  };
  return html`<hr class="pg-nav-hr" />
    <div class="pg-nav-utils" role="group" aria-label="Agent backup and import">
      <button
        type="button"
        class="pg-util-btn"
        disabled=${!!action.busy}
        title="Download all agents as JSON backup"
        onClick=${download}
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
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <polyline points="7 10 12 15 17 10" />
          <line x1="12" y1="15" x2="12" y2="3" />
        </svg>
        <span>Backup</span>
      </button>
      <label class="pg-util-btn" title="Import agents from JSON backup">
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
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <polyline points="17 8 12 3 7 8" />
          <line x1="12" y1="3" x2="12" y2="15" />
        </svg>
        <span>Import</span>
        <input type="file" accept=".json,application/json" hidden disabled=${!!action.busy} onChange=${restore} />
      </label>
    </div>
    <${ActionStatus} action=${action} />`;
}

/** A new agent: name, role, coding agent. The rest (memory, skills, look) is set on its own page. */
function NewAgent({ onDone, canCancel = true }) {
  const [clis] = useApi('api/clis');
  const cat = useRoles();
  const [f, setF] = useState({ name: '', role: '', roleId: '', preferredCli: 'claude' });
  const [endpoints] = useApi('api/model-endpoints');
  const [zen] = useApi('api/model-endpoints/opencode-zen/models');
  const [tier, setTier] = useState('subscription');
  const action = usePageAction();
  const list = (Array.isArray(clis) ? clis : []).filter(
    (c) => c.kind === 'agent' && c.installed && c.enabled !== false
  );
  const tiers = tierOptions(list, Array.isArray(endpoints) ? endpoints : [], zen?.models);
  const preferred = list.find((c) => c.id === f.preferredCli)?.id ?? list[0]?.id ?? f.preferredCli;
  const chain = tier === 'subscription' ? [] : tiers[tier].map((item) => item.choice);
  const create = (e) => {
    e.preventDefault();
    const name = f.name.trim();
    if (!name || (tier !== 'subscription' && !chain.length)) return;
    action.run('Creating…', async () => {
      const body = {
        name,
        role: f.role.trim(),
        ...(f.roleId && { roleId: f.roleId }),
        preferredCli: chain[0]?.cli ?? preferred,
        ...(chain.length && {
          preferredModel: chain[0].model,
          cliChain: chain,
          tier: tier === 'local' ? 'local' : 'premium',
        }),
        avatar: `${appearance().avatarStyle}:${name}`,
      };
      const r = await actionRequest(
        'api/agents',
        { method: 'POST', body },
        'Check the name and coding agent, then try again.'
      );
      onDone();
      navigate('/agents/' + enc(r.json.data.id));
    });
  };
  return html`<form class="pg-box stack" onSubmit=${create}>
    <div class="pg-form-grid">
      <div class="field">
        <label for="na-n">Name</label
        ><input
          id="na-n"
          required
          maxlength="40"
          value=${f.name}
          onInput=${(e) => setF({ ...f, name: e.target.value })}
        />
      </div>
      <div class="field">
        <label for="na-p">Role</label>
        <select id="na-p" value=${f.roleId} onChange=${(e) => setF({ ...f, roleId: e.target.value })}>
          <option value="">My own (no starter skills)</option>
          <${RoleOptions} cat=${cat} />
        </select>
        ${f.roleId && html`<p class="hint">${cat.roles.find((r) => r.id === f.roleId)?.does}</p>`}
      </div>
      <div class="field pg-col-full">
        <label for="na-r">${f.roleId ? 'Role text (optional)' : 'Role text'}</label
        ><input
          id="na-r"
          maxlength="200"
          placeholder=${f.roleId ? 'Empty: the text of the role above' : 'Developer: writes and tests code'}
          value=${f.role}
          onInput=${(e) => setF({ ...f, role: e.target.value })}
        />
      </div>
      ${(tiers.free.length > 0 || tiers.local.length > 0) &&
      html`<div class="field">
        <label for="na-tier">Tier</label>
        <select id="na-tier" value=${tier} disabled=${!!action.busy} onChange=${(e) => setTier(e.currentTarget.value)}>
          ${TIERS.filter(([id]) => id === 'subscription' || tiers[id].length).map(
            ([id, label]) => html`<option key=${id} value=${id}>${label}</option>`
          )}
        </select>
        ${tier === 'free' &&
        html`<p class="hint">Free-tier agents are workers only and never run in sensitive workspaces.</p>`}
      </div>`}
      ${tier === 'subscription' &&
      html`<div class="field">
        <label for="na-c">AI Engine</label>
        <select
          id="na-c"
          disabled=${tier !== 'subscription' || !!action.busy}
          value=${preferred}
          onChange=${(e) => setF({ ...f, preferredCli: e.target.value })}
        >
          ${(list.length ? list : [{ id: 'claude', name: 'Claude Code' }]).map(
            (c) => html`<option key=${c.id} value=${c.id}>${c.name ?? c.label ?? c.id}</option>`
          )}
        </select>
      </div>`}
    </div>
    <div class="pg-actions">
      <button class="btn primary small" disabled=${!!action.busy}>${action.busy || 'Create'}</button>
      ${canCancel && html`<button type="button" class="btn small" onClick=${onDone}>Cancel</button>`}
    </div>
    <${ActionStatus} action=${action} />
  </form>`;
}

/** Agents: the list in its own column (search, new agent, backup), one agent's page beside it. */
/** "Lead: Turns the user's request into tasks…" → "Lead", for lists and pickers. */
const roleTitle = (role) => role.split(':')[0].trim();

export function AgentsPage({ id, tab }) {
  const [list, , reload, raw] = useAgents();
  const [q, setQ] = useState('');
  const [adding, setAdding] = useState(false);
  const shown = list.filter((a) => `${a.name} ${a.role ?? ''}`.toLowerCase().includes(q.toLowerCase()));
  const cur = id ?? list[0]?.id;
  const missing = id && Array.isArray(raw) && !list.some((a) => a.id === id);
  return html`<div class="pg-two pg-agents">
    <${SideNav}
      label="Agents"
      title="Agents"
      action=${html`<button class="btn small primary" onClick=${() => setAdding(true)}>New agent</button>`}
    >
      ${(raw === null || list.length > 0) &&
      html`<div class="field pg-section-picker">
        <label for="agent-picker">Agent</label>
        <select
          id="agent-picker"
          disabled=${raw === null}
          value=${adding ? '' : (cur ?? '')}
          onChange=${(e) => {
            setAdding(false);
            navigate('/agents/' + enc(e.currentTarget.value));
          }}
        >
          <option value="" disabled>Select an agent</option>
          ${list.map(
            (a) => html`<option key=${a.id} value=${a.id}>${a.name}${a.role ? ' · ' + roleTitle(a.role) : ''}</option>`
          )}
        </select>
      </div>`}
      <input
        class="pg-nav-search"
        type="search"
        placeholder="Name or role"
        aria-label="Find an agent"
        value=${q}
        onInput=${(e) => setQ(e.target.value)}
      />
      <ul class="pg-nav-list">
        ${shown.length === 0 && list.length > 0 && html`<li class="pg-none">No matching agents.</li>`}
        ${shown.map(
          (a) =>
            html`<li key=${a.id}>
              <a
                class=${!adding && a.id === cur ? 'on' : ''}
                aria-current=${!adding && a.id === cur ? 'page' : undefined}
                href=${`${BASE}agents/${enc(a.id)}`}
                onClick=${(e) => {
                  setAdding(false);
                  link(`/agents/${enc(a.id)}`)(e);
                }}
              >
                <img class="av" src=${agentAvatar(a)} alt="" width="32" height="32" />
                <span class="grow"
                  ><span class="name">${a.name}</span><span class="sub">${a.role ? roleTitle(a.role) : ''}</span></span
                >
              </a>
            </li>`
        )}
      </ul>
      <span class="pg-nav-fill"></span>
      <${Backup} reload=${reload} />
    <//>
    <main class="pg-main">
      ${raw === null || raw.error
        ? html`<${LoadStatus} value=${raw} />`
        : adding || !list.length
          ? html`<${PageHead} title="New agent" />
              <${NewAgent}
                canCancel=${list.length > 0}
                onDone=${() => {
                  setAdding(false);
                  reload();
                }}
              />`
          : missing
            ? html`<${PageHead}
                  title="Agent not found"
                  lead="It may have been renamed or removed. Pick one from the list, or make a new agent."
                />
                <div class="pg-actions">
                  <a class="btn primary" href=${BASE + 'agents'} onClick=${link('/agents')}>Back to Agents</a>
                </div>`
            : cur && html`<${AgentDetail} key=${cur} id=${cur} initialTab=${tab} onChanged=${reload} />`}
    </main>
  </div>`;
}

const AGENT_TABS = ['Overview', 'Personality', 'Memory', 'Skills', 'Activity'];

function AgentOverview({ a, onSaved, onAppearanceSaved }) {
  return html`<div class="stack">
    <${AgentProfile} a=${a} onSaved=${onSaved} />
    <${AgentEngine} a=${a} onSaved=${onSaved} />
    <${RolePack} a=${a} onSaved=${onSaved} />
    <${AgentMcpAccess} agent=${a} onSaved=${onSaved} />
    <section class="pg-box stack">
      <h2>Appearance</h2>
      <${AgentAppearance} a=${a} onSaved=${onAppearanceSaved} />
    </section>
  </div>`;
}

function AgentActivityTab({ a }) {
  return html`<div class="stack">
    <${AgentGoals} a=${a} />
    <${AgentSessions} a=${a} />
    <${AgentUsage} a=${a} />
  </div>`;
}

function AgentProfile({ a, onSaved }) {
  return html`<div class="pg-grid-2 fill-last">
    <section class="pg-box stack">
      <h2>Profile</h2>
      <dl class="facts">
        <dt>Role</dt>
        <dd>${a.role || '—'}</dd>
        <dt>Computer</dt>
        <dd>${!a.host || a.host === 'local' ? 'This computer' : a.host}</dd>
        <dt>Tier</dt>
        <dd>${a.tier || '—'}</dd>
      </dl>
    </section>
    <${AssistantSwitch} a=${a} onSaved=${onSaved} />
  </div>`;
}

/** Personal assistant: what the agent may read beyond its own workspace. The user's grant, off by default. */
function AssistantSwitch({ a, onSaved }) {
  const [endpoints] = useApi('api/model-endpoints');
  const action = usePageAction();
  const freeWorker = Array.isArray(endpoints) && isFreeTierAgent(a, endpoints);
  const set = (assistant) =>
    action.run('Saving…', async () => {
      await actionRequest(
        `api/agents/${enc(a.id)}`,
        { method: 'PATCH', body: { permissions: { assistant } } },
        'Check this agent’s permissions and try again.'
      );
      await onSaved();
      return 'Saved.';
    });
  return html`<section class="pg-box">
    <h2>Personal assistant</h2>
    <label class="pg-switch">
      <input
        type="checkbox"
        checked=${!!a.permissions?.assistant}
        disabled=${freeWorker || !!action.busy}
        onChange=${(e) => {
          const next = e.currentTarget.checked;
          e.currentTarget.checked = !!a.permissions?.assistant;
          set(next);
        }}
      />
      <span class="grow"
        >Reads across workspaces and sets reminders<span class="meta block"
          >${freeWorker
            ? 'Free-tier agents are workers only and cannot be a Personal assistant.'
            : 'Sees chat, direct messages with agents, and tasks of every workspace except those with sensitive data. It cannot write in other workspaces. Reminders arrive in its direct message with you.'}</span
        ></span
      >
    </label>
    <${ActionStatus} action=${action} />
  </section>`;
}

/** The role pack of an agent: which one, what it covers, and giving it another. Only ever adds. */
function RolePack({ a, onSaved }) {
  const cat = useRoles();
  const [pick, setPick] = useState(null);
  const action = usePageAction();
  const cur = pick ?? a.roleId ?? '';
  const role = cat.roles.find((r) => r.id === cur);
  const apply = () =>
    action.run('Applying…', async () => {
      const r = await actionRequest(
        `api/agents/${enc(a.id)}/role`,
        { method: 'POST', body: { roleId: cur } },
        'Choose a starter role and try again.'
      );
      const { skills, soul, kept } = r.json.data;
      const message =
        `Added ${skills.length} skills${soul ? ' and a personality' : ''}.` +
        (kept.length ? ` Kept ${kept.length} skills already here.` : '') +
        (soul ? '' : ' Kept the personality.') +
        ' New sessions use it.';
      setPick(null);
      await onSaved();
      return message;
    });
  return html`<section class="pg-box stack">
    <div class="pg-row-between">
      <div>
        <h2>Starter role</h2>
        <p class="meta">
          A role brings a personality and starter skills. Applying adds what is missing and replaces nothing.
        </p>
      </div>
      <button
        class=${'btn small' + (pick !== null ? ' primary' : '')}
        disabled=${!cur || !!action.busy}
        onClick=${apply}
      >
        ${action.busy || 'Apply role'}
      </button>
    </div>
    <div class="field">
      <label for="ag-role">Role pack</label>
      <select id="ag-role" value=${cur} onChange=${(e) => setPick(e.target.value)}>
        <option value="">None</option>
        <${RoleOptions} cat=${cat} />
      </select>
    </div>
    ${role &&
    html`<div class="role-spec-grid">
        <div class="role-spec-tile">
          <span class="role-spec-label">Does</span>
          <p class="role-spec-text">${role.does}</p>
        </div>
        <div class="role-spec-tile">
          <span class="role-spec-label">Needs</span>
          <p class="role-spec-text">${role.needs}</p>
        </div>
        <div class="role-spec-tile">
          <span class="role-spec-label">Produces</span>
          <p class="role-spec-text">${role.produces}</p>
        </div>
        <div class="role-spec-tile">
          <span class="role-spec-label">Done means</span>
          <p class="role-spec-text">${role.done}</p>
        </div>
      </div>
      ${role.skills?.length > 0 &&
      html`<div class="stack" style="gap:6px">
        <span class="role-spec-label">Starter skills (${role.skills.length})</span>
        <div class="role-skill-chips">${role.skills.map((sk) => html`<span key=${sk} class="badge">${sk}</span>`)}</div>
      </div>`}`}
    <${ActionStatus} action=${action} />
  </section>`;
}

function cleanChainEntries(items) {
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

function FallbackChainEditor({ chain, onChange, clis, endpoints, disabled, hideAddButton = false }) {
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
  const listRef = useRef(null);
  const dragRef = useRef({ active: false, from: -1, over: -1 });

  const reorder = (from, to) => {
    if (from < 0 || to < 0 || from === to || from >= chain.length || to >= chain.length) return;
    const next = [...chain];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    onChange(next);
  };

  const move = (idx, dir) => reorder(idx, idx + dir);

  const remove = (idx) => {
    onChange(chain.filter((_, i) => i !== idx));
  };

  const editingItem = picker?.mode === 'edit' ? chain[picker.idx] : null;
  const defaultAddCli =
    cliList.find((c) => c.installed && c.enabled !== false)?.id ||
    cliList.find((c) => c.enabled !== false)?.id ||
    'claude';

  return html`<div class="stack">
    ${chain.length === 0
      ? html`<p class="meta">No priority steps yet. Add a harness or model provider below.</p>`
      : html`<ol class="chain-list" ref=${listRef}>
          ${chain.map((c, i) => {
            const summary = formatSelectionSummary(c, cliList, epList);
            const dropDir =
              overIdx === i && dragIdx >= 0 && dragIdx !== i
                ? dragIdx > i
                  ? ' is-drag-over-top'
                  : ' is-drag-over-bottom'
                : '';
            const rowCls = 'chain-row' + (dragIdx === i ? ' is-dragging' : '') + dropDir;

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
                  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" style="pointer-events:none">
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
                class="chain-pick-card is-harness"
                disabled=${disabled}
                onClick=${() => setPicker({ kind: 'harness', mode: 'edit', idx: i })}
              >
                <span class="chain-pick-kicker">Harness</span>
                <strong class="chain-pick-val">${summary.cliLabel}</strong>
              </button>
              <button
                type="button"
                class="chain-pick-card is-model"
                disabled=${disabled}
                onClick=${() => setPicker({ kind: 'model', mode: 'edit', idx: i })}
              >
                <span class="chain-pick-kicker">${summary.sourceLabel}</span>
                <strong class="chain-pick-val">${summary.modelLabel}</strong>
              </button>
              <${EffortSlider}
                compact=${true}
                levels=${getEffortLevelsForSelection(c.cli, c.model, overview)}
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
                <button
                  type="button"
                  class="btn small"
                  disabled=${disabled || i === 0}
                  title="Move up"
                  aria-label=${`Move priority #${i + 1} up`}
                  onClick=${() => move(i, -1)}
                >
                  ↑
                </button>
                <button
                  type="button"
                  class="btn small"
                  disabled=${disabled || i === chain.length - 1}
                  title="Move down"
                  aria-label=${`Move priority #${i + 1} down`}
                  onClick=${() => move(i, 1)}
                >
                  ↓
                </button>
                <button
                  type="button"
                  class="btn small"
                  disabled=${disabled}
                  title="Remove step"
                  aria-label=${`Remove priority #${i + 1}`}
                  onClick=${() => remove(i)}
                >
                  ×
                </button>
              </div>
            </li>`;
          })}
        </ol>`}
    ${!hideAddButton &&
    html`<div class="pg-actions">
      <button
        type="button"
        class="btn small primary"
        disabled=${disabled || chain.length >= 12}
        onClick=${() => setPicker({ kind: 'harness', mode: 'add' })}
      >
        + Add priority step
      </button>
    </div>`}
    <${HarnessPickerModal}
      open=${picker?.kind === 'harness'}
      closeOnSelect=${picker?.mode !== 'add'}
      onClose=${() => setPicker(null)}
      title=${picker?.mode === 'edit' ? `Harness for priority #${(picker?.idx ?? 0) + 1}` : 'Step 1: Choose harness'}
      selectedCli=${editingItem?.cli || defaultAddCli}
      clis=${clis}
      onSelect=${(nextCli) => {
        if (picker?.mode === 'edit') {
          onChange(
            chain.map((item, idx) => {
              if (idx !== picker.idx) return item;
              const keepProvider = Boolean(item.endpoint) && nextCli.supportsCustomEndpoint !== false;
              const nextModel = keepProvider ? item.model || '' : '';
              const nextLevels = getEffortLevelsForSelection(nextCli.id, nextModel, overview);
              const keepEffort = item.effort && nextLevels.includes(item.effort) ? item.effort : '';
              return {
                cli: nextCli.id,
                ...(keepProvider ? { endpoint: item.endpoint, ...(item.model ? { model: item.model } : {}) } : {}),
                ...(keepEffort ? { effort: keepEffort } : {}),
              };
            })
          );
          setPicker(null);
        } else {
          setPicker({ kind: 'model', mode: 'add', cli: nextCli.id });
        }
      }}
    />
    <${ModelPickerModal}
      open=${picker?.kind === 'model'}
      onClose=${() => setPicker(null)}
      showEffort=${false}
      title=${picker?.mode === 'edit' ? `Model for priority #${(picker?.idx ?? 0) + 1}` : 'Step 2: Choose model'}
      cli=${picker?.mode === 'add' ? picker.cli : editingItem?.cli || defaultAddCli}
      selectedEndpoint=${editingItem?.endpoint || ''}
      selectedModel=${editingItem?.model || ''}
      selectedEffort=${editingItem?.effort || ''}
      clis=${clis}
      endpoints=${endpoints}
      onSelect=${({ endpoint, model }) => {
        if (picker?.mode === 'edit') {
          onChange(
            chain.map((item, idx) => {
              if (idx !== picker.idx) return item;
              const nextLevels = getEffortLevelsForSelection(item.cli, model || '', overview);
              const keepEffort = item.effort && nextLevels.includes(item.effort) ? item.effort : '';
              return {
                cli: item.cli,
                ...(endpoint ? { endpoint } : {}),
                ...(model ? { model } : {}),
                ...(keepEffort ? { effort: keepEffort } : {}),
              };
            })
          );
        } else if (picker?.mode === 'add' && chain.length < 12) {
          onChange([
            ...chain,
            {
              cli: picker.cli,
              ...(endpoint ? { endpoint } : {}),
              ...(model ? { model } : {}),
            },
          ]);
        }
      }}
    />
  </div>`;
}

/** What this agent runs on: the team default owned by Usage, or an order of its own. The only place to change it. */
function AgentEngine({ a, onSaved }) {
  const [usage] = useApi('api/agents/usage');
  const [quota] = useApi('api/agents/quota');
  const [clis] = useApi('api/clis?readiness=1');
  const [endpoints] = useApi('api/model-endpoints');
  const [wss] = useApi('api/workspaces');
  const action = usePageAction();
  const hasOwn = a.cliChain?.length > 0;
  const [own, setOwn] = useState(hasOwn);
  const [draft, setDraft] = useState(null);
  useEffect(() => {
    setOwn(hasOwn);
    setDraft(null);
  }, [a.id, JSON.stringify(a.cliChain ?? [])]);

  if (!quota || quota.error || !wss || wss.error)
    return html`<section class="pg-box stack">
      <h2>AI engine</h2>
      <${LoadStatus} value=${quota?.error ? quota : wss} />
    </section>`;

  const alwaysLead = a.roleId === 'lead' || !!a.permissions?.assistant;
  const leads = wss.filter((w) => w.lead === a.id);
  const team = { ...a, cliChain: [] };
  const asLead = effectiveChain(team, quota, true);
  const asWorker = effectiveChain(team, quota, false);
  const orders = alwaysLead
    ? [asLead]
    : leads.length && asWorker.from === 'worker'
      ? [{ ...asLead, where: `In ${leads.map((w) => w.name).join(', ')}, where ${a.name} leads` }, asWorker]
      : [asWorker];
  const NOTE = {
    lead: 'Lead order from Usage',
    worker: 'Worker order from Usage',
    agent: 'No team order is set on Usage yet, so this agent runs on one engine',
  };
  const chain = draft ?? (hasOwn ? a.cliChain : orders[0].chain);

  const save = (body, done) =>
    action.run('Saving…', async () => {
      await actionRequest(`api/agents/${enc(a.id)}`, { method: 'PATCH', body }, 'Could not save the AI engine.');
      await onSaved();
      return done;
    });
  const saveOwn = () => {
    const cleaned = cleanChainEntries(chain);
    const [first] = cleaned;
    if (!first) return;
    void save(
      {
        cliChain: cleaned,
        preferredCli: first.cli,
        preferredModel: (!first.endpoint && first.model) || null,
        preferredEffort: null,
      },
      `Saved. ${a.name} now uses its own order.`
    );
  };

  return html`<section class="pg-box stack" aria-labelledby="ag-engine">
    <div class="pg-row-between">
      <div class="grow">
        <h2 id="ag-engine">AI engine</h2>
        <p class="meta">What ${a.name} runs on. Work starts on 1 and moves down when a plan runs out.</p>
      </div>
      <div class="pg-chips" role="group" aria-label="Engine order">
        <button type="button" class=${own ? '' : 'on'} aria-pressed=${!own} onClick=${() => setOwn(false)}>
          Team default
        </button>
        <button type="button" class=${own ? 'on' : ''} aria-pressed=${own} onClick=${() => setOwn(true)}>
          Only for ${a.name}
        </button>
      </div>
    </div>
    ${own
      ? html`<${FallbackChainEditor}
            chain=${chain}
            onChange=${setDraft}
            clis=${clis}
            endpoints=${endpoints}
            disabled=${!!action.busy}
          />
          <div class="pg-actions">
            <button
              type="button"
              class="btn small primary"
              disabled=${!!action.busy || !chain.length || (hasOwn && !draft)}
              onClick=${saveOwn}
            >
              ${action.busy || `Save for ${a.name}`}
            </button>
          </div>`
      : html`${orders.map(
            (o) =>
              html`<div key=${o.from}>
                <p class="meta">
                  ${o.where ? `${o.where}: ` : orders.length > 1 ? 'Everywhere else: ' : ''}${NOTE[o.from]}
                </p>
                <${EngineList}
                  chain=${o.chain}
                  usage=${usage}
                  clis=${clis}
                  endpoints=${endpoints}
                  effort=${a.preferredEffort}
                />
              </div>`
          )}
          <div class="pg-actions">
            ${hasOwn &&
            html`<button
              type="button"
              class="btn small primary"
              disabled=${!!action.busy}
              onClick=${() =>
                save({ cliChain: [], preferredEffort: null }, `Saved. ${a.name} now follows the team default.`)}
            >
              ${action.busy || 'Use team default'}
            </button>`}
            <a class="btn small" href=${BASE + 'usage'} onClick=${link('/usage')}>Edit team default on Usage</a>
          </div>`}
    <${ActionStatus} action=${action} />
  </section>`;
}

const OFFICES = Array.from({ length: 10 }, (_, i) => `office-${String(i + 1).padStart(2, '0')}`);
/** The office photo a meeting tile uses: the chosen one, else one picked from the id (as meeting.js does). */
const officeOf = (a) =>
  a.background ?? OFFICES[[...a.id].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 0) % OFFICES.length];
const styleLabel = (s) => s.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase());

function AgentAppearance({ a, onSaved }) {
  const [type, setType] = useState(() => (a.avatar?.startsWith('character:') ? 'character' : 'dicebear'));
  const reduced = useReducedMotion();
  const quality = reduced ? 'avatar' : appearance().characterQuality;
  return html` <fieldset class="bare pg-avatar-kind">
      <legend>Look</legend>
      ${[
        ['dicebear', 'Avatar'],
        ['character', '3D avatar'],
      ].map(
        ([value, label]) =>
          html` <label class="radio" key=${value}>
            <input type="radio" name="avatar-type" checked=${type === value} onChange=${() => setType(value)} />
            ${label}
          </label>`
      )}
    </fieldset>
    ${type === 'character'
      ? html`<${CharacterEditor} agent=${a} quality=${quality} onSaved=${onSaved} />`
      : html`<${DiceBearAppearance} a=${a} onSaved=${onSaved} />`}`;
}

function DiceBearAppearance({ a, onSaved }) {
  const [pick, setPick] = useState(null);
  const [more, setMore] = useState(0);
  const [section, setSection] = useState('Face');
  const action = usePageAction();
  const [style, ...seed] = (a.avatar || '').split(':');
  const style0 = AVATAR_STYLES.includes(style) ? style : AVATAR_STYLES[0];
  const seed0 = AVATAR_STYLES.includes(style) && seed.length ? seed.join(':') : a.name;
  const cur = pick ?? { style: style0, seed: seed0, bg: officeOf(a) };
  const set = (p) => setPick({ ...cur, ...p });
  const seeds = [seed0, a.name, a.id, ...Array.from({ length: 7 + more * 8 }, (_, i) => a.name + (i + 1))].filter(
    (x, i, all) => all.indexOf(x) === i
  );
  const save = () =>
    action.run('Saving…', async () => {
      await actionRequest(
        `api/agents/${enc(a.id)}`,
        {
          method: 'PATCH',
          body: { avatar: `${cur.style}:${cur.seed}`, background: cur.bg },
        },
        'Check the avatar and background, then try again.'
      );
      await onSaved();
      setPick(null);
      return 'Saved. This appearance is used in chat and meetings.';
    });
  return html`<div class="avatar-studio">
    <div class="avatar-studio-preview" aria-label="Avatar preview">
      <div
        class="avatar-studio-stage"
        style=${{ backgroundImage: tileBackground(`${BASE}backgrounds/${cur.bg}.webp`) }}
      >
        <span role="img" aria-label=${`${a.name}'s avatar`}>
          <${AnimatedAvatar} src=${avatarUrl(cur.style, cur.seed)} mood="working" size=${96} />
        </span>
        <span class="pg-preview-name">${a.name} · ${styleLabel(cur.style)}</span>
      </div>
      <div class="pg-actions">
        <button
          type="button"
          class="btn small primary"
          disabled=${!!action.busy || (!pick && !a.avatar?.startsWith('character:'))}
          onClick=${save}
        >
          ${action.busy || 'Save'}
        </button>
        <button type="button" class="btn small" disabled=${!pick} onClick=${() => setPick(null)}>Reset</button>
      </div>
      <${ActionStatus} action=${action} />
    </div>
    <div class="stack">
      <div class="avatar-studio-tabs" role="tablist" aria-label="Avatar appearance sections">
        ${['Face', 'Style', 'Background'].map(
          (tabName) =>
            html`<button
              key=${tabName}
              type="button"
              role="tab"
              aria-selected=${section === tabName}
              class=${'btn small' + (section === tabName ? ' primary' : '')}
              onClick=${() => setSection(tabName)}
            >
              ${tabName}
            </button>`
        )}
      </div>
      ${section === 'Style' &&
      html`<div class="avatar-studio-grid" role="radiogroup" aria-label="Avatar style">
        ${AVATAR_STYLES.map(
          (st) =>
            html`<button
              key=${st}
              type="button"
              role="radio"
              aria-checked=${st === cur.style}
              class=${'avatar-studio-tile' + (st === cur.style ? ' on' : '')}
              onClick=${() => set({ style: st })}
            >
              <img src=${avatarUrl(st, cur.seed)} alt="" width="52" height="52" />
              <span>${styleLabel(st)}</span>
            </button>`
        )}
      </div>`}
      ${section === 'Face' &&
      html`<div class="stack">
        <div class="avatar-studio-grid" role="radiogroup" aria-label="Face">
          ${seeds.map(
            (sd, i) =>
              html`<button
                key=${sd}
                type="button"
                role="radio"
                aria-checked=${sd === cur.seed}
                aria-label=${'Face ' + (i + 1)}
                class=${'avatar-studio-tile' + (sd === cur.seed ? ' on' : '')}
                onClick=${() => set({ seed: sd })}
              >
                <img src=${avatarUrl(cur.style, sd)} alt="" width="52" height="52" />
              </button>`
          )}
        </div>
        <div class="pg-actions">
          <button type="button" class="btn small" onClick=${() => setMore(more + 1)}>More faces</button>
        </div>
      </div>`}
      ${section === 'Background' &&
      html`<div class="avatar-studio-grid" role="radiogroup" aria-label="Meeting background">
        ${OFFICES.map(
          (bg) =>
            html`<button
              key=${bg}
              type="button"
              role="radio"
              aria-checked=${bg === cur.bg}
              aria-label=${'Office ' + bg.slice(-2)}
              class=${'avatar-studio-tile bg-tile' + (bg === cur.bg ? ' on' : '')}
              onClick=${() => set({ bg })}
            >
              <img src=${`${BASE}backgrounds/${bg}.webp`} alt="" loading="lazy" />
              <span>#${bg.slice(-2)}</span>
            </button>`
        )}
      </div>`}
    </div>
  </div>`;
}

function AgentPersonality({ a }) {
  const [v] = useApi(`api/agents/${enc(a.id)}/soul`, [a.id]);
  const [text, setText] = useState(null);
  const action = usePageAction();
  if (!v || v.error) return html`<${LoadStatus} value=${v} />`;
  const cur = text ?? (typeof v === 'string' ? v : (v.text ?? ''));
  const save = () =>
    action.run('Saving…', async () => {
      await actionRequest(
        `api/agents/${enc(a.id)}/soul`,
        { method: 'PUT', body: { text: cur } },
        'Check the personality text and try again.'
      );
      return 'Saved. New sessions use this personality.';
    });
  return html`<div class="pg-box">
    <p class="meta">Instructions for how ${a.name} talks and works. Read at the start of every session.</p>
    <textarea rows="12" aria-label="Personality" value=${cur} onInput=${(e) => setText(e.target.value)}></textarea>
    <div class="pg-actions">
      <button class=${'btn small' + (text !== null ? ' primary' : '')} disabled=${!!action.busy} onClick=${save}>
        ${action.busy || 'Save'}
      </button>
    </div>
    <${ActionStatus} action=${action} />
  </div>`;
}

function AgentMemory({ a }) {
  const [v, reload] = useApi(`api/agents/${enc(a.id)}/memory?target=memory`, [a.id]);
  const [graphQ, setGraphQ] = useState('');
  const [graph, reloadGraph] = useApi(`api/agents/${enc(a.id)}/memory-graph?q=${enc(graphQ)}&limit=25`, [a.id, graphQ]);
  const action = usePageAction();
  if (!v || v.error) return html`<${LoadStatus} value=${v} />`;
  const remove = async (e) => {
    if (!(await uiConfirm('Remove this memory?'))) return;
    void action.run('Removing…', async () => {
      await actionRequest(
        `api/agents/${enc(a.id)}/memory`,
        {
          method: 'POST',
          body: { target: 'memory', op: 'remove', match: e.text },
        },
        'Check the memory and try again.'
      );
      await reload();
      return 'Memory removed.';
    });
  };
  const entities = Array.isArray(graph?.entities) ? graph.entities : [];
  const relations = Array.isArray(graph?.relations) ? graph.relations : [];
  return html`<div class="stack">
    <${ActionStatus} action=${action} />
    <p class="meta">Facts ${a.name} remembers across chats (e.g. repo rules and your preferences).</p>
    <p class="meta">${v.used} of ${v.cap} characters</p>
    <span class="pg-meter wide" aria-hidden="true"
      ><span style=${{ width: Math.min(100, (v.used / v.cap) * 100) + '%' }}></span
    ></span>
    ${v.entries.length
      ? html`<ul class="list">
          ${v.entries.map(
            (e, i) =>
              html`<li key=${i} class="row">
                <span class="grow"
                  ><span>${e.text}</span>${e.provenance &&
                  html`<span class="meta block"
                    >${typeof e.provenance === 'string'
                      ? e.provenance
                      : [
                          e.provenance.writer,
                          (e.provenance.time ?? e.provenance.at) && ago(e.provenance.time ?? e.provenance.at),
                        ]
                          .filter(Boolean)
                          .join(' · ')}</span
                  >`}</span
                >
                <button class="btn small" disabled=${!!action.busy} onClick=${() => remove(e)}>Remove</button>
              </li>`
          )}
        </ul>`
      : html`<p class="hint">${a.name} remembers nothing yet.</p>`}

    <section class="pg-box stack" aria-labelledby="ag-graph-h">
      <div class="pg-row-between">
        <h3 id="ag-graph-h">Entity & User-Modeling Graph</h3>
        <div class="pg-actions">
          <input
            aria-label="Filter memory graph"
            placeholder="Filter entities or facts…"
            value=${graphQ}
            onInput=${(e) => setGraphQ(e.currentTarget.value)}
          />
          <button type="button" class="btn small" onClick=${reloadGraph}>Refresh</button>
        </div>
      </div>
      ${entities.length === 0 && relations.length === 0
        ? html`<p class="meta">
            No extracted entities yet — facts appear automatically as memory entries and Dreaming cycles run.
          </p>`
        : html`<div class="stack">
            ${entities.length > 0 &&
            html`<div class="pg-actions">
              ${entities
                .slice(0, 18)
                .map(
                  (ent) =>
                    html`<span key=${ent.id} class="chip" title=${ent.summary || ent.kind}>
                      ${ent.name} <span class="meta">(${ent.kind} · ${ent.mentions})</span>
                    </span>`
                )}
            </div>`}
            ${relations.length > 0 &&
            html`<ul class="list">
              ${relations.slice(0, 12).map(
                (rel) =>
                  html`<li key=${rel.id} class="row">
                    <span class="grow">
                      <strong>${rel.subject}</strong> <span class="badge">${rel.predicate}</span>
                      <span> ${rel.object}</span>
                    </span>
                    <span class="meta">${Math.round((rel.confidence ?? 0.7) * 100)}% · ${rel.source}</span>
                  </li>`
              )}
            </ul>`}
          </div>`}
    </section>
  </div>`;
}

function AgentSessions({ a }) {
  const [v] = useApi(`api/agents/${enc(a.id)}`, [a.id]);
  if (!v || v.error) return html`<${LoadStatus} value=${v} />`;
  const list = v.sessions ?? [];
  return list.length
    ? html`<ul class="list">
        ${list.map(
          (s) =>
            html`<li key=${s.sessionId} class="row">
              <span class=${'dot ' + (s.live ? 'ok' : '')} aria-hidden="true"></span>
              <span class="grow"
                ><span class="name">${s.sessionName || s.sessionId}</span
                ><span class="meta block"
                  >${s.caseName || ''}${s.startedAt ? ` · ${ago(s.startedAt)}` : ''}${s.goal
                    ? ` · goal: ${s.goal}`
                    : ''}</span
                ></span
              >
              ${s.live &&
              html`<a class="btn small" href=${BASE + 'session/' + enc(s.sessionId)} target="_blank" rel="noopener"
                >Terminal</a
              >`}
            </li>`
        )}
      </ul>`
    : html`<p class="hint">No sessions yet.</p>`;
}

function AgentGoals({ a }) {
  const [wss] = useApi('api/workspaces');
  const [goal, setGoal] = useState('');
  const [finish, setFinish] = useState('');
  const [ws, setWs] = useState('');
  const action = usePageAction();
  const start = (withGoal) =>
    action.run('Starting…', async () => {
      const body = {
        ...(ws ? { caseName: ws } : {}),
        ...(withGoal ? { goal: goal.trim(), ...(finish.trim() ? { finishLine: finish.trim() } : {}) } : {}),
      };
      await actionRequest(
        `api/agents/${enc(a.id)}/sessions`,
        { method: 'POST', body },
        'Check the coding agent and try again.'
      );
      return withGoal ? 'Started. It works until the finish line or the deadline.' : 'Session started.';
    });
  return html`<div class="pg-box">
    <div class="field">
      <label for="g-ws">Workspace</label>
      <select id="g-ws" value=${ws} onChange=${(e) => setWs(e.target.value)}>
        <option value="">Its default</option>
        ${(Array.isArray(wss) ? wss : []).map((w) => html`<option key=${w.id} value=${w.caseName}>${w.name}</option>`)}
      </select>
    </div>
    <div class="field">
      <label for="g-goal">Goal</label
      ><textarea id="g-goal" rows="4" value=${goal} onInput=${(e) => setGoal(e.target.value)}></textarea>
    </div>
    <div class="field">
      <label for="g-fin">Finish line (optional)</label
      ><input id="g-fin" value=${finish} onInput=${(e) => setFinish(e.target.value)} />
    </div>
    <div class="pg-actions">
      <button class="btn primary small" disabled=${!!action.busy || !goal.trim()} onClick=${() => start(true)}>
        Give the goal
      </button>
      <button class="btn small" disabled=${!!action.busy} onClick=${() => start(false)}>
        Start a session without a goal
      </button>
    </div>
    <${ActionStatus} action=${action} />
  </div>`;
}

function AgentUsage({ a }) {
  const [v] = useApi(`api/agents/${enc(a.id)}/insights`, [a.id]);
  if (!v || v.error) return html`<${LoadStatus} value=${v} />`;
  return html`<dl class="facts">
    <dt>Sessions</dt>
    <dd>${v.sessions.total} (${v.sessions.live} live)</dd>
    <dt>Tokens</dt>
    <dd>${v.inputTokens.toLocaleString()} in · ${v.outputTokens.toLocaleString()} out</dd>
    <dt>Cost</dt>
    <dd>$${(v.totalCost ?? 0).toFixed(2)}</dd>
    <dt>Tasks given</dt>
    <dd>${v.tasks.given} · done ${v.tasks.done} · failed ${v.tasks.failed}</dd>
    <dt>Skills</dt>
    <dd>${v.skills.active} active · ${v.skills.draft} waiting</dd>
    <dt>Reviews</dt>
    <dd>${v.reviews.total}${v.reviews.lastAt ? ` · last ${ago(v.reviews.lastAt)}` : ''}</dd>
    ${v.promptCache &&
    html`<dt>Prompt cache</dt>
      <dd>
        ${Math.round((v.promptCache.hitRate ?? 0) * 100)}% prefix hits
        (${v.promptCache.prefixHits ?? 0}/${v.promptCache.builds ?? 0} builds)
      </dd>`}
  </dl>`;
}

/** Where this agent works: "Lead of Shop · Member of Docs". */
function AgentRoles({ a }) {
  const [wss] = useApi('api/workspaces');
  const mine = (Array.isArray(wss) ? wss : []).filter((w) => w.agents.includes(a.id));
  if (!mine.length) return html`<p class="meta">In no workspace yet.</p>`;
  return html`<p class="pg-roles">
    ${mine.map(
      (w) =>
        html`<a key=${w.id} class="pg-role" href=${`${BASE}w/${enc(w.id)}`} onClick=${link(`/w/${enc(w.id)}`)}
          >${w.lead === a.id ? 'Lead of ' : 'In '}<strong>${w.name}</strong></a
        >`
    )}
  </p>`;
}

/** One agent: header (face, name, role, where it works, Give a goal, Start session), tabs, and a side column. */
function AgentDetail({ id, initialTab, onChanged }) {
  const [a, reload] = useApi(`api/agents/${enc(id)}`, [id]);
  const mappedInit = initialTab === 'Appearance' || initialTab === 'Profile' ? 'Overview' : initialTab;
  const [tab, setTab] = useQueryTab('tab', mappedInit ?? 'Overview', AGENT_TABS);
  const action = usePageAction();
  if (!a || a.error) return html`<${LoadStatus} value=${a} />`;
  const Body =
    {
      Overview: AgentOverview,
      Personality: AgentPersonality,
      Memory: AgentMemory,
      Skills: SkillList,
      Activity: AgentActivityTab,
    }[tab] || AgentOverview;
  const start = () =>
    action.run('Starting…', async () => {
      await actionRequest(
        `api/agents/${enc(a.id)}/sessions`,
        { method: 'POST', body: {} },
        'Check the coding agent and try again.'
      );
      navigate('/sessions');
    });
  return html`<div class="pg-agent-head">
      <button
        class="pg-av-edit"
        onClick=${() => setTab('Overview')}
        aria-label=${`Change ${a.name}'s avatar and background`}
      >
        <img class="av" src=${agentAvatar(a)} alt="" width="64" height="64" /><span aria-hidden="true">✎</span>
      </button>
      <div class="grow">
        <${PageHead} title=${a.name} lead=${a.role} />
        <${AgentRoles} a=${a} />
      </div>
      <div class="pg-actions pg-agent-actions" role="group" aria-label="Agent actions">
        <button
          class="btn"
          title="Assign a background task the agent finishes on its own"
          onClick=${() => setTab('Activity')}
        >
          Give a goal
        </button>
        <button
          class="btn primary"
          title="Open a live interactive chat and terminal with this agent"
          disabled=${!!action.busy}
          onClick=${start}
        >
          ${action.busy || 'Start session'}
        </button>
      </div>
    </div>
    <${ActionStatus} action=${action} />
    <${Tabs} tabs=${AGENT_TABS} tab=${tab} setTab=${setTab} label=${a.name} />
    <div class="pg-tab-body">
      <${Body}
        key=${tab}
        a=${a}
        onSaved=${reload}
        onAppearanceSaved=${() => {
          reload();
          onChanged();
        }}
      />
    </div>`;
}

// ------------------------------------------------------------------------------------------- Skills

/** Every skill of every agent (own + shared, shared ones once), with the agent it belongs to. */
function useAllSkills(agents, directory, waitingCount) {
  const [all, setAll] = useState(null);
  const [error, setError] = useState('');
  const load = async () => {
    try {
      const lists = await Promise.all(
        agents.map(async (a) => {
          const r = await actionRequest(`api/agents/${enc(a.id)}/skills`, undefined, 'Reload the page to try again.');
          return r.json.data.map((s) => ({ ...s, agent: a }));
        })
      );
      const seen = new Set();
      setAll(lists.flat().filter((s) => (s.shared ? !seen.has(s.name) && seen.add(s.name) : true)));
      setError('');
    } catch (err) {
      setError(err.message);
    }
  };
  useEffect(() => {
    if (Array.isArray(directory)) void load();
  }, [directory, waitingCount]);
  return [all, load, error];
}

function skillActions(s, reload, action) {
  const path = `api/agents/${enc(s.agent.id)}/skills/${enc(s.name)}`;
  const state = (body) =>
    action.run('Updating skill…', async () => {
      await actionRequest(`${path}/state`, { method: 'POST', body }, 'Review the skill and try again.');
      window.dispatchEvent(new Event('conclavehub:skills-changed'));
      await reload();
      if (body.status === 'active') return `${s.name} is active. Agents can use it now.`;
      if (body.status === 'archived') return `${s.name} was archived. Find it under Archived.`;
      return body.pinned ? `${s.name} was pinned.` : `${s.name} was unpinned.`;
    });
  const revert = () =>
    action.run('Checking versions…', async () => {
      const r = await actionRequest(`${path}/history`, undefined, 'Select Revert to try again.');
      const prev = r.json.data.find((x) => x.version < s.version);
      if (!prev) return 'There is no earlier version.';
      if (!(await uiConfirm(`Go back to version ${prev.version}?`))) return;
      await actionRequest(
        `${path}/revert`,
        { method: 'POST', body: { version: prev.version } },
        'Check the version and try again.'
      );
      await reload();
      return `${s.name} was reverted to version ${prev.version}.`;
    });
  return { state, revert };
}

function SkillModal({ s, onClose, reload, action }) {
  const ref = useRef(null);
  const [v] = useApi(`api/agents/${enc(s.agent.id)}/skills/${enc(s.name)}`, [s.agent.id, s.name]);
  useEffect(() => {
    ref.current?.showModal?.();
  }, []);
  const { state, revert } = reload && action ? skillActions(s, reload, action) : {};
  return html`<dialog
    class="modal-sheet"
    ref=${ref}
    aria-labelledby="skill-modal-title"
    onClose=${onClose}
    onCancel=${onClose}
    onClick=${(e) => {
      if (e.target === ref.current) onClose();
    }}
  >
    <header class="modal-sheet-head">
      <div>
        <h2 id="skill-modal-title">${s.name}</h2>
        <p class="meta" style="margin:2px 0 0">
          ${s.shared ? 'Shared skill' : s.agent?.name || s.agent?.id}${s.version ? ` · v${s.version}` : ''}
          ${s.status ? ` · ${s.status}` : ''}
        </p>
      </div>
      <button type="button" class="icon-btn" onClick=${onClose} aria-label="Close skill details" title="Close">
        ×
      </button>
    </header>
    <div class="modal-sheet-body">
      <${LoadStatus} value=${v} />
      ${v &&
      !v.error &&
      html`${v.description && html`<p class="meta">${v.description}</p>`}
        ${v.sourceUrl &&
        html`<p class="meta">
          <a href=${v.sourceUrl} target="_blank" rel="noopener noreferrer">Source version on GitHub ↗</a>
        </p>`}
        <pre class="pg-pre">${v.body}</pre>
        ${(v.files ?? []).map((f) => html`<${SkillFile} key=${f} s=${s} file=${f} />`)}
        ${state &&
        html`<div class="pg-actions">
          ${s.status === 'draft' &&
          html`<button
            type="button"
            class="btn small primary"
            disabled=${!!action.busy}
            onClick=${async () => {
              await state({ status: 'active' });
              onClose();
            }}
          >
            Approve
          </button>`}
          ${s.status === 'active' &&
          html`<button
              type="button"
              class="btn small"
              disabled=${!!action.busy}
              onClick=${() => state({ pinned: !s.pinned })}
            >
              ${s.pinned ? 'Unpin' : 'Pin'}
            </button>
            <button
              type="button"
              class="btn small"
              disabled=${!!action.busy}
              onClick=${async () => {
                await state({ status: 'archived' });
                onClose();
              }}
            >
              Archive
            </button>`}
          ${s.status === 'archived' &&
          html`<button
            type="button"
            class="btn small primary"
            disabled=${!!action.busy}
            onClick=${async () => {
              await state({ status: 'active' });
              onClose();
            }}
          >
            Restore
          </button>`}
          ${s.version > 1 &&
          html`<button type="button" class="btn small" disabled=${!!action.busy} onClick=${revert}>Revert</button>`}
        </div>`}`}
    </div>
  </dialog>`;
}

function SkillView({ s, onClose }) {
  const [v] = useApi(`api/agents/${enc(s.agent.id)}/skills/${enc(s.name)}`, [s.name]);
  return html`<div class="pg-box">
    <div class="pg-actions">
      <strong class="grow">${s.name}</strong><button class="btn small" onClick=${onClose}>Close</button>
    </div>
    <${LoadStatus} value=${v} />
    ${v &&
    !v.error &&
    html`${v.sourceUrl &&
      html`<p class="meta">
        <a href=${v.sourceUrl} target="_blank" rel="noopener noreferrer">Source version on GitHub</a>
      </p>`}
      <pre class="pg-pre">${v.body}</pre>
      ${(v.files ?? []).map((f) => html`<${SkillFile} key=${f} s=${s} file=${f} />`)}`}
  </div>`;
}

function SkillList({ a }) {
  const [list, reload] = useApi(`api/agents/${enc(a.id)}/skills`, [a.id]);
  const action = usePageAction();
  if (!list || list.error) return html`<${LoadStatus} value=${list} />`;
  return html`<${ActionStatus} action=${action} /><${SkillTable}
      action=${action}
      skills=${list.map((s) => ({ ...s, agent: a }))}
      reload=${reload}
    />`;
}

/** One support file of a skill, so a script can be read before it is approved. */
function SkillFile({ s, file }) {
  const [v] = useApi(`api/agents/${enc(s.agent.id)}/skills/${enc(s.name)}/file?file=${enc(file)}`, [s.name, file]);
  return html`<details>
    <summary class="mono">${file}</summary>
    <${LoadStatus} value=${v} /> ${v && !v.error && html`<pre class="pg-pre">${v.content}</pre>`}
  </details>`;
}

/** A skill that waits for the user's OK: what it says, why the scan held it, and the three answers. */
function WaitingCard({ s, reload, action }) {
  const path = `api/agents/${enc(s.agent.id)}/skills/${enc(s.name)}`;
  const [open, setOpen] = useState(false);
  const [edit, setEdit] = useState(null);
  const [v, reloadDetail] = useApi(open ? path : null, [open, path, s.version]);
  const { state } = skillActions(s, reload, action);
  const fields = edit ?? v;
  const dirty = !!edit && (edit.description !== v?.description || edit.body !== v?.body);
  const saveEdit = () =>
    action.run('Saving…', async () => {
      await actionRequest(
        path,
        { method: 'PATCH', body: edit },
        'Check the description and skill text, then try again.'
      );
      await reloadDetail();
      setEdit(null);
      await reload();
      return `Saved ${s.name}. Review it before approving.`;
    });
  return html`<li class="pg-card">
    <div class="pg-card-head">
      <strong>${s.name}</strong><span class="meta">${s.shared ? 'shared' : s.agent.name} · v${s.version}</span>
      <span class=${'badge ' + (s.blocked ? 'state-failed' : 'state-done')}>
        ${s.blocked ? 'Scan held' : 'Scan clean'}
      </span>
    </div>
    <p class="meta">${s.description}</p>
    ${s.sourceUrl &&
    html`<p class="meta">
      <a href=${s.sourceUrl} target="_blank" rel="noopener noreferrer">Source version on GitHub</a>
    </p>`}
    ${s.blocked && html`<p class="pg-note">${s.blocked}</p>`}
    <div class="pg-actions">
      <button class="btn small" aria-expanded=${open} onClick=${() => setOpen(!open)}>
        ${open ? 'Hide review' : 'Read and edit'} ${!open && html`<${ActionDot} />`}
      </button>
    </div>
    ${open &&
    html`<${LoadStatus} value=${v} /> ${v &&
      !v.error &&
      html`<div class="pg-skill-review">
        <label class="field">
          <span>Description</span>
          <input
            value=${fields.description}
            disabled=${!!action.busy}
            onInput=${(e) => setEdit({ description: e.currentTarget.value, body: fields.body })}
          />
        </label>
        <label class="field">
          <span>Skill instructions</span>
          <textarea
            rows="8"
            value=${fields.body}
            disabled=${!!action.busy}
            onInput=${(e) => setEdit({ description: fields.description, body: e.currentTarget.value })}
          ></textarea>
        </label>
        ${(v.files ?? []).map((f) => html`<${SkillFile} key=${f} s=${s} file=${f} />`)}
        <div class="pg-actions">
          ${dirty &&
          html`<button class="btn small primary" disabled=${!!action.busy} onClick=${saveEdit}>Save changes</button>
            <button class="btn small" disabled=${!!action.busy} onClick=${() => setEdit(null)}>Discard edits</button>`}
          <button
            class=${'btn small' + (dirty ? '' : ' primary')}
            disabled=${dirty || !!action.busy}
            onClick=${() => state({ status: 'active' })}
          >
            Approve
          </button>
          <button class="btn small" disabled=${dirty || !!action.busy} onClick=${() => state({ status: 'archived' })}>
            Reject
          </button>
        </div>
        ${dirty && html`<p class="meta">Save or discard your edits before deciding.</p>`}
      </div>`}`}
  </li>`;
}

function SkillTable({ skills, reload, action, uses = {}, emptyText = 'No skills here.' }) {
  const [open, setOpen] = useState(null);
  if (!skills.length) return html`<p class="pg-none" role="status">${emptyText}</p>`;
  const keyOf = (s) => s.agent.id + s.name;
  return html`<div class="pg-table-scroll">
    <table class="pg-table" aria-label="Skill library">
      <thead>
        <tr>
          <th>Skill</th>
          <th class="opt">Agent</th>
          <th class="num">Times used</th>
          <th class="num opt">Version</th>
          <th><span class="sr-only">Actions</span></th>
        </tr>
      </thead>
      <tbody>
        ${skills.map((s) => {
          const { state, revert } = skillActions(s, reload, action);
          const isOpen = open === keyOf(s);
          // The skill opens in a row right under the one clicked, so it reads as that row's detail.
          return html`<tr key=${keyOf(s)} class=${isOpen ? 'open' : ''}>
              <td>
                <button class="linkish" aria-expanded=${isOpen} onClick=${() => setOpen(isOpen ? null : keyOf(s))}>
                  ${s.name}
                </button>
                ${s.pinned && html` <span class="tag pin">pinned</span>`}
                ${s.status !== 'active' &&
                html` <span class="tag">${s.status === 'draft' ? 'waiting' : s.status}</span>`}
                <span class="meta block">${s.description}</span>
              </td>
              <td class="opt">${s.shared ? 'shared' : s.agent.name}</td>
              <td class="num">${uses[s.name] ?? 0}</td>
              <td class="num opt">v${s.version}</td>
              <td class="row-end">
                <${RowMenu} label=${'Options for ' + s.name}>
                  ${s.status === 'draft' &&
                  html`<button role="menuitem" disabled=${!!action.busy} onClick=${() => state({ status: 'active' })}>
                    Approve
                  </button>`}
                  <button role="menuitem" disabled=${!!action.busy} onClick=${() => state({ pinned: !s.pinned })}>
                    ${s.pinned ? 'Unpin' : 'Pin to the top'}
                  </button>
                  ${s.version > 1 &&
                  html`<button role="menuitem" disabled=${!!action.busy} onClick=${revert}>
                    Revert to v${s.version - 1}
                  </button>`}
                  ${s.status !== 'archived'
                    ? html`<button
                        role="menuitem"
                        class="danger"
                        disabled=${!!action.busy}
                        onClick=${() => state({ status: 'archived' })}
                      >
                        ${s.status === 'draft' ? 'Reject' : 'Archive'}
                      </button>`
                    : html`<button
                        role="menuitem"
                        disabled=${!!action.busy}
                        onClick=${() => state({ status: 'active' })}
                      >
                        Restore
                      </button>`}
                <//>
              </td>
            </tr>
            ${isOpen &&
            html`<tr key=${keyOf(s) + ':detail'} class="skill-detail-row">
              <td colspan="5"><${SkillView} s=${s} onClose=${() => setOpen(null)} /></td>
            </tr>`}`;
        })}
      </tbody>
    </table>
  </div>`;
}

const SKILL_FILTERS = {
  All: (s) => s.status !== 'archived',
  'Waiting for OK': (s) => s.status === 'draft',
  Active: (s) => s.status === 'active',
  Pinned: (s) => s.pinned,
  Archived: (s) => s.status === 'archived',
};

function TeachSkill({ agents, onDone, onClose }) {
  const [agent, setAgent] = useState('');
  const [text, setText] = useState('');
  const action = usePageAction();
  const go = () =>
    action.run('Starting…', async () => {
      await actionRequest(
        `api/agents/${enc(agent || agents[0]?.id)}/learn`,
        { method: 'POST', body: { text } },
        'Check the agent and try again.'
      );
      setText('');
      setTimeout(onDone, 4000);
      return 'Learning in the background. The skill shows up under "Waiting for OK".';
    });
  return html`<section class="pg-box" aria-label="Teach a skill">
    <h2>Teach a skill</h2>
    <div class="field">
      <label for="ts-a">Agent</label>
      <select id="ts-a" value=${agent} onChange=${(e) => setAgent(e.target.value)}>
        ${agents.map((a) => html`<option key=${a.id} value=${a.id}>${a.name}</option>`)}
      </select>
    </div>
    <div class="field">
      <label for="ts-t">How to do it</label
      ><textarea id="ts-t" rows="5" value=${text} onInput=${(e) => setText(e.target.value)}></textarea>
    </div>
    <div class="pg-actions">
      <button class="btn primary small" disabled=${!agents.length || !text.trim() || !!action.busy} onClick=${go}>
        ${action.busy || 'Teach'}</button
      ><button class="btn small" onClick=${onClose}>Close</button>
    </div>
    <${ActionStatus} action=${action} />
  </section>`;
}

function ImportSkillLink({ agents, action, onDone, onClose }) {
  const [url, setUrl] = useState('');
  const [destination, setDestination] = useState(agents[0]?.id ?? '');
  const agent = agents.find((a) => a.id === destination) ?? agents[0];
  return html`<form
    class="pg-box"
    aria-label="Import from Skills.sh"
    onSubmit=${(event) => {
      event.preventDefault();
      if (!agent) return;
      void action.run('Importing skill…', async () => {
        const r = await actionRequest(`api/agents/${enc(agent.id)}/skills/import-link`, {
          method: 'POST',
          body: { url: url.trim(), shared: destination === '' },
        });
        await onDone();
        return `${r.json.data.name} is waiting for your OK.`;
      });
    }}
  >
    <h2>Import from Skills.sh</h2>
    <div class="pg-form-grid">
      <label class="field">
        <span>Skill link</span>
        <input
          type="url"
          required
          maxlength="250"
          placeholder="https://skills.sh/owner/repo/skill"
          value=${url}
          onInput=${(event) => setUrl(event.currentTarget.value)}
        />
      </label>
      <label class="field">
        <span>Save to</span>
        <select value=${destination} onChange=${(event) => setDestination(event.currentTarget.value)}>
          ${agents.map((a) => html`<option key=${a.id} value=${a.id}>${a.name}</option>`)}
          <option value="">Shared Library</option>
        </select>
      </label>
    </div>
    <div class="pg-actions">
      <button class="btn primary small" disabled=${!agent || !url.trim() || !!action.busy}>Import draft</button>
      <button type="button" class="btn small" disabled=${!!action.busy} onClick=${onClose}>Close</button>
    </div>
  </form>`;
}

export function SkillsPage({ waitingCount }) {
  const [agents, , , directory] = useAgents();
  const action = usePageAction();
  const [all, reload, error] = useAllSkills(agents, directory, waitingCount);
  const [viewTab, setViewTab] = useState('Library');
  const [filter, setFilter] = useState('All');
  const [teach, setTeach] = useState(false);
  const [importing, setImporting] = useState(false);
  const [viewing, setViewing] = useState(null);
  const [uses, setUses] = useState({});
  useEffect(() => {
    if (!agents.length) return;
    Promise.all(agents.map((a) => api(`api/agents/${enc(a.id)}/insights`).then(data))).then((all) => {
      const out = {};
      for (const v of all) for (const u of v?.skills?.uses ?? []) out[u.name] = (out[u.name] ?? 0) + u.count;
      setUses(out);
    });
  }, [agents.length]);
  const skills = all ?? [];
  const [q, setQ] = useState('');
  const needle = q.trim().toLowerCase();
  const matches = (s) =>
    !needle || `${s.name} ${s.description ?? ''} ${s.agent?.name ?? ''}`.toLowerCase().includes(needle);
  const waiting = skills.filter((s) => s.status === 'draft' && matches(s));
  const library = skills
    .filter(SKILL_FILTERS[filter])
    .filter((s) => filter !== 'All' || s.status !== 'draft')
    .filter(matches);
  const showWaiting = filter === 'All' || filter === 'Waiting for OK';
  return html`<main class="page wide">
    <${PageHead}
      title="Skills"
      lead="Reusable procedures your agents follow. Approve newly learned drafts, teach new skills, or install from Skill Hub."
    >
      ${(agents.length > 0 || all === null || skills.length > 0) &&
      html`<div class="pg-actions" role="group" aria-label="Skill actions">
        ${agents.length > 0 &&
        html`<button
          class=${'btn' + (importing ? ' primary' : '')}
          aria-expanded=${importing}
          onClick=${() => (setImporting(!importing), setTeach(false))}
        >
          Import from Skills.sh
        </button>`}
        ${(all === null || skills.length > 0) &&
        html`<button
          class=${'btn' + (teach ? ' primary' : '')}
          aria-expanded=${teach}
          onClick=${() => (setTeach(!teach), setImporting(false))}
        >
          Teach a skill (/learn)
        </button>`}
      </div>`}
    <//>
    <${Tabs} tabs=${['Library', 'Hub & Workshop']} tab=${viewTab} setTab=${setViewTab} label="Skills sections" />
    <${ActionStatus} action=${action} />
    <${LoadStatus} error=${directory?.error} /> <${LoadStatus} error=${error} />
    ${importing &&
    html`<${ImportSkillLink}
      agents=${agents}
      action=${action}
      onClose=${() => setImporting(false)}
      onDone=${async () => {
        setImporting(false);
        setViewTab('Library');
        setQ('');
        setFilter('Waiting for OK');
        await reload();
      }}
    />`}
    ${teach && html`<${TeachSkill} agents=${agents} onDone=${reload} onClose=${() => setTeach(false)} />`}
    ${viewTab === 'Hub & Workshop'
      ? html`<${SkillWorkshopPanel} agents=${agents} onReload=${reload} />`
      : html`${(all === null || skills.length > 0) &&
        html`<div class="pg-chips" role="group" aria-label="Skill filter">
          ${Object.entries(SKILL_FILTERS).map(
            ([k, test]) =>
              html`<button
                key=${k}
                class=${k === filter ? 'on' : ''}
                aria-pressed=${k === filter}
                onClick=${() => setFilter(k)}
              >
                ${k} <span class="n">${skills.filter(test).length}</span>
                ${k === 'Waiting for OK' && skills.some(test) && html`<${ActionDot} />`}
              </button>`
          )}
          <${ListSearch} label="Filter skills" value=${q} onInput=${(e) => setQ(e.currentTarget.value)} />
        </div>`}
        ${all === null
          ? !error && !directory?.error && html`<${LoadStatus} value=${all} />`
          : !skills.length
            ? html`<${Empty}
                title="No skills yet"
                action=${agents.length
                  ? !teach && html`<button class="btn primary" onClick=${() => setTeach(true)}>Teach a skill</button>`
                  : html`<a class="btn primary" href=${BASE + 'agents'} onClick=${link('/agents')}>Open Agents</a>`}
              >
                An agent writes a skill when it works out how to do something, and asks your OK before using it. You can
                also teach one yourself or browse Skill Hub.
              <//>`
            : html`${showWaiting &&
              html`<section class="pg-sec" aria-labelledby="sk-wait">
                <h2 id="sk-wait">${waiting.length > 0 && html`<${ActionDot} />`} Waiting for your OK</h2>
                ${waiting.length
                  ? html`<ul class="pg-cards grid pg-skill-waiting">
                      ${waiting.map(
                        (s) =>
                          html`<${WaitingCard} key=${s.agent.id + s.name} s=${s} reload=${reload} action=${action} />`
                      )}
                    </ul>`
                  : html`<p class="pg-none">
                      ${needle
                        ? 'No waiting skills match your search.'
                        : 'New skills that need approval will appear here.'}
                    </p>`}
              </section>`}
              ${filter !== 'Waiting for OK' &&
              html`<section class="pg-sec" aria-labelledby="sk-lib">
                <h2 id="sk-lib">Library (${library.length})</h2>
                <${SkillTable}
                  skills=${library}
                  reload=${reload}
                  uses=${uses}
                  action=${action}
                  emptyText=${needle
                    ? 'No skills match your search.'
                    : {
                        Active: 'Approved skills appear here.',
                        Pinned: 'Pin a skill to keep it here.',
                        Archived: 'Archived and rejected skills appear here.',
                      }[filter]}
                />
              </section>`}`}`}
    ${viewing &&
    html`<${SkillModal} s=${viewing} reload=${reload} action=${action} onClose=${() => setViewing(null)} />`}
  </main>`;
}

// ------------------------------------------------------------------------------------------- Learning

/** One agent's knowledge graph: skills and memories on a circle, related / shared-keyword lines. */
function Graph({ agent, onOpenSkill }) {
  const [g] = useApi(`api/agents/${enc(agent.id)}/graph`, [agent.id]);
  const [picked, setPicked] = useState(null);
  if (!g || g.error) return html`<${LoadStatus} value=${g} />`;
  if (!g.nodes.length)
    return html`<${Empty} title=${`${agent.name} has learned nothing yet`}>
      Skills and memories appear here once ${agent.name} finishes a session and writes them down.
    <//>`;
  const R = 150;
  const pos = new Map(
    g.nodes.map((n, i) => [
      n.id,
      [200 + R * Math.cos((i / g.nodes.length) * 2 * Math.PI), 180 + R * Math.sin((i / g.nodes.length) * 2 * Math.PI)],
    ])
  );
  const selected = g.nodes.find((n) => n.id === picked) ?? null;
  const related = selected
    ? g.edges
        .filter((e) => e.from === selected.id || e.to === selected.id)
        .map((e) => ({ edge: e, other: g.nodes.find((n) => n.id === (e.from === selected.id ? e.to : e.from)) }))
        .filter((x) => x.other)
    : [];
  return html`<div class="stack">
    <svg class="pg-graph" viewBox="-70 -10 540 380" role="img" aria-label=${`Knowledge of ${agent.name}`}>
      ${g.edges.map((e, i) => {
        const [a, b] = [pos.get(e.from), pos.get(e.to)];
        return (
          a &&
          b &&
          html`<line key=${i} x1=${a[0]} y1=${a[1]} x2=${b[0]} y2=${b[1]} class=${e.kind === 'keywords' ? 'kw' : ''}
            ><title>${e.shared?.join(', ') ?? e.kind}</title></line
          >`
        );
      })}
      ${g.nodes.map((n) => {
        const [x, y] = pos.get(n.id);
        const on = picked === n.id;
        return html`<g
          key=${n.id}
          role="button"
          tabindex="0"
          aria-pressed=${on}
          aria-label=${`${n.label} (${n.kind})`}
          class=${on ? 'is-selected' : ''}
          onClick=${() => setPicked(on ? null : n.id)}
          onKeyDown=${(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), setPicked(on ? null : n.id))}
        >
          <circle cx=${x} cy=${y} r=${on ? 10 : 7} class=${n.kind}><title>${n.label}</title></circle>
          ${(() => {
            const dx = x - 200;
            const dy = y - 180;
            const d = Math.hypot(dx, dy) || 1;
            const anchor = dx > 20 ? 'start' : dx < -20 ? 'end' : 'middle';
            return html`<text x=${x + (dx / d) * 14} y=${y + (dy / d) * 14 + 3} text-anchor=${anchor}
              >${n.label.slice(0, 24)}</text
            >`;
          })()}
        </g>`;
      })}
    </svg>
    <label class="field pg-graph-picker">
      <span>Skill or memory</span>
      <select data-no-dirty value=${picked ?? ''} onChange=${(e) => setPicked(e.currentTarget.value || null)}>
        <option value="">Choose an item</option>
        ${g.nodes.map((n) => html`<option key=${n.id} value=${n.id}>${n.label} (${n.kind})</option>`)}
      </select>
    </label>
    ${selected &&
    html`<div class="pg-box">
      <div class="row-head">
        <strong>${selected.label}</strong>
        <span class="badge">${selected.kind}</span>
        <span class="spacer"></span>
        ${selected.kind === 'skill' && onOpenSkill
          ? html`<button
              type="button"
              class="btn small primary"
              onClick=${() => onOpenSkill({ name: selected.label, agent })}
            >
              View skill
            </button>`
          : html`<a
              class="btn small"
              href=${`${BASE}agents/${enc(agent.id)}?tab=Memory`}
              onClick=${link(`/agents/${enc(agent.id)}?tab=Memory`)}
            >
              Open Memory
            </a>`}
      </div>
      ${related.length > 0 && html`<p class="meta">Connected to: ${related.map((r) => r.other.label).join(', ')}</p>`}
    </div>`}
  </div>`;
}

function TeamKnowledge({ agents, directory, onPick, onOpenSkill }) {
  const [skills, , error] = useAllSkills(agents, directory);
  const shared = (skills ?? []).filter((s) => s.shared && s.status === 'active');
  const privateSkills = new Map();
  for (const s of skills ?? []) {
    if (!s.shared && s.status === 'active') privateSkills.set(s.agent.id, (privateSkills.get(s.agent.id) ?? 0) + 1);
  }
  return html`<section class="pg-box stack" aria-label="Team knowledge">
    <div class="pg-row-between">
      <div>
        <h2>Agents</h2>
        <p class="meta">Choose an agent to see how its skills and memories connect.</p>
      </div>
      <a class="btn small" href=${BASE + 'settings?tab=Your+profile'} onClick=${link('/settings?tab=Your+profile')}>
        Edit About You
      </a>
    </div>
    <ul class="pg-grid-3 plain" aria-label="Agents">
      ${agents.map(
        (a) =>
          html`<li key=${a.id}>
            <button type="button" class="panel agent-tile" onClick=${() => onPick(a.id)}>
              <img class="av" src=${agentAvatar(a)} alt="" width="36" height="36" />
              <span class="agent-tile-text">
                <strong>${a.name}</strong>
                <span class="meta" title=${a.role ?? ''}>${a.role ? roleTitle(a.role) : 'No role'}</span>
                <span class="meta">${skills ? skillCount(privateSkills.get(a.id) ?? 0) : '…'}</span>
              </span>
            </button>
          </li>`
      )}
    </ul>
    <section class="stack" aria-labelledby="lg-shared">
      <div class="pg-row-between">
        <h3 id="lg-shared" style="margin:0;font-size:14px">Shared skills (${shared.length})</h3>
      </div>
      <${LoadStatus} value=${skills} error=${error} />
      ${skills &&
      (shared.length
        ? html`<div class="pg-actions">
            ${shared.map(
              (s) =>
                html`<button key=${s.name} type="button" class="chip" onClick=${() => onOpenSkill(s)}>
                  ${s.name}
                </button>`
            )}
          </div>`
        : html`<p class="meta">No active shared skills yet.</p>`)}
    </section>
  </section>`;
}

const skillCount = (n) => `${n} skill${n === 1 ? '' : 's'}`;

/** Pick one agent, or the whole team, in the same kind of dialog as the harness and model pickers. */
function AgentPickerModal({ agents, selected, onSelect, onClose }) {
  const ref = useRef(null);
  const [q, setQ] = useState('');
  useEffect(() => ref.current?.showModal(), []);
  const words = q.trim().toLowerCase();
  const shown = agents.filter((a) => `${a.name} ${a.role ?? ''}`.toLowerCase().includes(words));
  const pick = (id) => {
    onSelect(id);
    onClose();
  };
  return html`<dialog
    ref=${ref}
    class="modal-sheet picker-modal"
    aria-labelledby="agent-picker-title"
    onClose=${onClose}
    onClick=${(e) => e.target === ref.current && onClose()}
  >
    <div class="modal-sheet-head">
      <h2 id="agent-picker-title">Choose an agent</h2>
      <button type="button" class="btn small" aria-label="Close" onClick=${onClose}>×</button>
    </div>
    <div class="picker-search-wrap">
      <input
        type="search"
        class="picker-search"
        placeholder="Search by name or role…"
        aria-label="Search agents"
        autofocus
        value=${q}
        onInput=${(e) => setQ(e.currentTarget.value)}
      />
    </div>
    <div class="modal-sheet-body picker-body">
      <div class="picker-grid agents">
        ${!words &&
        html`<button
          type="button"
          class=${'picker-card' + (selected ? '' : ' is-selected')}
          aria-pressed=${!selected}
          onClick=${() => pick('')}
        >
          <span class="picker-card-title">All agents</span>
          <span class="picker-card-meta">The whole team</span>
        </button>`}
        ${shown.map(
          (a) =>
            html`<button
              key=${a.id}
              type="button"
              class=${'picker-card with-av' + (selected === a.id ? ' is-selected' : '')}
              aria-pressed=${selected === a.id}
              onClick=${() => pick(a.id)}
            >
              <img class="av" src=${agentAvatar(a)} alt="" width="32" height="32" />
              <span class="agent-tile-text">
                <span class="picker-card-title">${a.name}</span>
                <span class="picker-card-meta">${a.role ? roleTitle(a.role) : 'No role'}</span>
              </span>
            </button>`
        )}
      </div>
      ${!shown.length && html`<p class="pg-none">No agent matches your search.</p>`}
    </div>
  </dialog>`;
}

const LEARNING_TABS = ['Knowledge', 'Learned', 'Memory'];
const LEARNED_PAGE = 10;

/** The learned feed as a table: one row per skill (its newest version), ten at a time. */
function LearnedTable({ agent, byId, learned, waitingCount, onOpenSkill }) {
  const [period, setPeriod] = useState(7);
  const [limit, setLimit] = useState(LEARNED_PAGE);
  const since = period ? Date.now() - period * 86_400_000 : 0;
  // The feed is newest first, so the first entry of a skill is its latest version.
  const seen = new Set();
  const shown = (Array.isArray(learned) ? learned : []).filter((e) => {
    const key = `${e.agentId}/${e.name}`;
    if (e.at < since || (agent && e.agentId !== agent.id) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return html`<section class="pg-box stack" aria-labelledby="lg-feed">
    <div class="pg-row-between">
      <div class="grow">
        <h2 id="lg-feed">${agent ? `What ${agent.name} learned` : 'What agents learned'} (${shown.length})</h2>
        <p class="meta">New and improved skills. Open one to read, approve or pin it.</p>
      </div>
      ${waitingCount > 0 && html`<span class="badge warn">${waitingCount} waiting for approval</span>`}
      <select
        aria-label="Period"
        data-no-dirty
        value=${period}
        onChange=${(e) => {
          setPeriod(Number(e.target.value));
          setLimit(LEARNED_PAGE);
        }}
      >
        <option value="1">Today</option>
        <option value="7">Last 7 days</option>
        <option value="30">Last 30 days</option>
        <option value="0">All time</option>
      </select>
    </div>
    <${LoadStatus} value=${learned} />
    ${Array.isArray(learned) &&
    (shown.length
      ? html`<div class="pg-table-wrap">
            <table class="pg-data-table">
              <thead>
                <tr>
                  <th scope="col">Skill</th>
                  ${!agent && html`<th scope="col">Agent</th>`}
                  <th scope="col">Updated</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                ${shown.slice(0, limit).map((e) => {
                  const owner = byId.get(e.agentId) ?? { id: e.agentId, name: who(byId, e.agentId) };
                  return html`<tr key=${`${e.agentId}/${e.name}`}>
                    <td class="trunc">
                      <button
                        type="button"
                        class="linkish"
                        onClick=${() =>
                          onOpenSkill({ name: e.name, agent: owner, status: e.status, version: e.version })}
                      >
                        ${e.name}
                      </button>
                      ${' '}<span class="meta">v${e.version}</span>
                    </td>
                    ${!agent && html`<td>${owner.name}</td>`}
                    <td>${ago(e.at)}</td>
                    <td title=${e.blocked ?? ''}>
                      <span class=${'badge' + (e.status === 'draft' ? ' warn' : '')}>
                        ${e.status === 'draft' ? 'Waiting for OK' : 'Active'}
                      </span>
                    </td>
                  </tr>`;
                })}
              </tbody>
            </table>
          </div>
          ${shown.length > limit &&
          html`<div class="pg-actions">
            <button type="button" class="btn small" onClick=${() => setLimit(limit + LEARNED_PAGE)}>
              Show more (${shown.length - limit} left)
            </button>
          </div>`}`
      : html`<p class="pg-none">Nothing learned in this period.</p>`)}
  </section>`;
}

export function LearningPage({ waitingCount }) {
  const [agents, byId, , agentData] = useAgents();
  const [tab, setTab] = useQueryTab('tab', 'Knowledge', LEARNING_TABS);
  const [pick, setPick] = useState('');
  const [picking, setPicking] = useState(false);
  const [learned, reloadLearned] = useApi('api/agents/learned?limit=200');
  const [openSkill, setOpenSkill] = useState(null);
  const action = usePageAction();
  const agent = byId.get(pick);
  return html`<main class="page wide">
    <${PageHead} title="Learning" lead="What your agents know, what they learned lately, and what they remember.">
      ${agents.length > 0 &&
      html`<button type="button" class="btn agent-pick" aria-haspopup="dialog" onClick=${() => setPicking(true)}>
        ${agent && html`<img class="av" src=${agentAvatar(agent)} alt="" width="24" height="24" />`}
        <span>${agent ? agent.name : 'All agents'}</span>
        <span class="meta">Change</span>
      </button>`}
    <//>
    <${ActionStatus} action=${action} />
    ${agentData === null && html`<p class="hint pg-loading-tall">Loading…</p>`}<${LoadStatus}
      error=${agentData?.error}
    />
    ${Array.isArray(agentData) &&
    !agents.length &&
    html`<${Empty}
      title="No agents yet"
      action=${html`<a class="btn primary" href=${BASE + 'agents'} onClick=${link('/agents')}>Open Agents</a>`}
    >
      Agents' skills and memories appear here as they learn.
    <//>`}
    ${agents.length > 0 &&
    html`<${Tabs} tabs=${LEARNING_TABS} tab=${tab} setTab=${setTab} label="Learning" /> ${tab === 'Knowledge' &&
      (agent
        ? html`<section class="pg-graph-box" aria-label=${`Knowledge of ${agent.name}`}>
            <${Graph} key=${agent.id} agent=${agent} onOpenSkill=${setOpenSkill} />
            <p class="meta pg-legend">● skill · ○ memory · dashed line: shared words</p>
          </section>`
        : html`<${TeamKnowledge}
            agents=${agents}
            directory=${agentData}
            onPick=${setPick}
            onOpenSkill=${setOpenSkill}
          />`)}
      ${tab === 'Learned' &&
      html`<${LearnedTable}
        key=${pick}
        agent=${agent}
        byId=${byId}
        learned=${learned}
        waitingCount=${waitingCount}
        onOpenSkill=${setOpenSkill}
      />`}
      ${tab === 'Memory' &&
      (agent
        ? html`<${LearningToolsPanel} key=${agent.id} agent=${agent} />`
        : html`<${Empty}
            title="Choose an agent"
            action=${html`<button type="button" class="btn primary" onClick=${() => setPicking(true)}>
              Choose an agent
            </button>`}
          >
            Each agent has its own memory. Pick one to search or tidy it.
          <//>`)}`}
    ${picking &&
    html`<${AgentPickerModal}
      agents=${agents}
      selected=${agent?.id ?? ''}
      onSelect=${setPick}
      onClose=${() => setPicking(false)}
    />`}
    ${openSkill &&
    html`<${SkillModal} s=${openSkill} reload=${reloadLearned} action=${action} onClose=${() => setOpenSkill(null)} />`}
  </main>`;
}

// ------------------------------------------------------------------------------------------- Usage

/** The floor under which the router stops sending work to a source, and the sources benched now. */
function QuotaFloors({ usage }) {
  const [q, reload] = useApi('api/agents/quota');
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
      return 'Saved. New work uses the updated quota rules.';
    });
  const setSource = (src, v) => {
    const sources = { ...q.sources };
    if (v === '') delete sources[src];
    else sources[src] = { minRemainingPct: Number(v) };
    put({ sources });
  };
  const benched = Object.entries(q.bench).filter(([, b]) => b.until > Date.now());
  return html`<section class="pg-box pg-quota">
    <h2>Quota floor</h2>
    <p class="meta">Below this much left, work moves to the next coding agent in the chain.</p>
    <div class="field inline">
      <label for="qf-all">Every source</label>
      <input
        id="qf-all"
        type="number"
        min="0"
        max="100"
        step="any"
        required
        disabled=${!!action.busy}
        value=${q.minRemainingPct}
        onChange=${(e) => e.currentTarget.reportValidity() && put({ minRemainingPct: e.currentTarget.valueAsNumber })}
      /><span aria-hidden="true">%</span>
    </div>
    ${usage.map(
      (u) =>
        html`<div key=${u.source} class="field inline">
          <label for=${'qf-' + u.source}>${u.label}</label>
          <input
            id=${'qf-' + u.source}
            type="number"
            min="0"
            max="100"
            placeholder=${String(q.minRemainingPct)}
            value=${q.sources[u.source]?.minRemainingPct ?? ''}
            onChange=${(e) => e.currentTarget.reportValidity() && setSource(u.source, e.currentTarget.value)}
          /><span aria-hidden="true">%</span>
        </div>`
    )}
    ${benched.length > 0 &&
    html`<h3>Benched now</h3>
      <ul class="list">
        ${benched.map(
          ([k, b]) =>
            html`<li key=${k} class="row">
              <span class="grow"
                >${k}<span class="meta block">until ${new Date(b.until).toLocaleString()} · ${b.reason}</span></span
              >
              <button class="btn small" disabled=${!!action.busy} onClick=${() => put({ unbench: [k] })}>
                Let it run
              </button>
            </li>`
        )}
      </ul>`}
    <${ActionStatus} action=${action} />
  </section>`;
}

/** Global fallback priority chain: #1 -> #2 -> #3 whenever usage runs dry. */
function GlobalPriorityCard({ agents }) {
  const [quota, reloadQuota] = useApi('api/agents/quota');
  const [clis, reloadClis] = useApi('api/clis?readiness=1');
  const [endpoints, reloadEndpoints] = useApi('api/model-endpoints');
  const [freeData, reloadFree] = useApi('api/agents/free-models');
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
  const freeModels = Array.isArray(freeData?.models) ? freeData.models : [];
  const currentLead = leadDraft ?? savedLead;
  const currentWorker = workerDraft ?? savedWorker;

  const saveGlobal = () => {
    const cleanedLead = cleanChainEntries(currentLead);
    const cleanedWorker = cleanChainEntries(currentWorker);
    void action.run('Saving tiered priorities…', async () => {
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

  const populateFree = (applyToAgents) => {
    const run = async () => {
      if (applyToAgents) {
        const ok = await uiConfirm(
          `Populate all ${freeModels.length || 'available'} discovered $0 free models into Worker Priority and Lead fallback tail, set Lead agents to flagship #1, and switch subagent workers to fast/free models?`,
          { title: 'Apply tiered Lead vs Worker defaults?', confirmText: 'Apply tiered defaults' }
        );
        if (!ok) return;
      }
      void action.run(applyToAgents ? 'Applying tiered defaults to team…' : 'Discovering free models…', async () => {
        const res = await actionRequest(
          'api/agents/quota/populate-free',
          { method: 'POST', body: { applyToAgents, forceRefresh: true } },
          'Could not populate free fallback models.'
        );
        setLeadDraft(null);
        setWorkerDraft(null);
        await Promise.all([reloadQuota(), reloadFree()]);
        const count = res?.discovered?.length ?? 0;
        return applyToAgents
          ? `Populated ${count} free models and applied smart Lead (flagship) vs Worker (free/fast) tiering to ${res?.updatedAgents ?? agents.length} agents.`
          : `Populated ${count} discovered $0 free models into Worker Priority and Lead fallback tail.`;
      });
    };
    void run();
  };

  return html`<section class="pg-box stack" aria-labelledby="us-prio-h">
    <div class="pg-row-between">
      <div>
        <h2 id="us-prio-h">Tiered Fallback Priority (Lead vs Workers)</h2>
        <p class="meta">
          Keep flagship models for the <strong>Lead</strong> (architecture, review, coordination) and route${' '}
          <strong>Workers</strong> to fast, cheap, or $0 free models first so your paid 5-hour quota lasts.
        </p>
      </div>
      <span class="badge">${freeModels.length} free model${freeModels.length === 1 ? '' : 's'} ready</span>
    </div>

    <div class="stack">
      <div class="prio-toolbar">
        <div class="prio-tier-tabs" role="tablist" aria-label="Fallback priority role">
          <button
            type="button"
            role="tab"
            aria-selected=${activeTier === 'lead'}
            class=${activeTier === 'lead' ? 'prio-tier-tab active' : 'prio-tier-tab'}
            onClick=${() => setActiveTier('lead')}
          >
            <span>Lead / Architect</span>
            <span class="prio-tier-count">${currentLead.length}</span>
            ${leadDraft !== null &&
            html`<span class="prio-tier-dot" title="Unsaved changes" aria-hidden="true"></span>`}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected=${activeTier === 'worker'}
            class=${activeTier === 'worker' ? 'prio-tier-tab active' : 'prio-tier-tab'}
            onClick=${() => setActiveTier('worker')}
          >
            <span>Worker / Subagent</span>
            <span class="prio-tier-count">${currentWorker.length}</span>
            ${workerDraft !== null &&
            html`<span class="prio-tier-dot" title="Unsaved changes" aria-hidden="true"></span>`}
          </button>
        </div>

        <div class="prio-toolbar-actions">
          <button type="button" class="btn small" disabled=${!!action.busy} onClick=${() => populateFree(false)}>
            Populate free models
          </button>
          ${agents.length > 0 &&
          html`<button type="button" class="btn small" disabled=${!!action.busy} onClick=${() => populateFree(true)}>
            Apply tiered defaults to ${agents.length} agents
          </button>`}
        </div>
      </div>

      ${activeTier === 'lead'
        ? html`<div class="pg-card stack" role="tabpanel">
            <div class="pg-row-between">
              <strong>Lead / Architect Priority</strong>
              <span class="badge">High-end first</span>
            </div>
            <p class="meta">
              Used by Workspace Leads (e.g. Mira). Falls back down the chain and into $0 free models if paid quota hits
              0%.
            </p>
            <${FallbackChainEditor}
              key="lead"
              chain=${currentLead}
              onChange=${setLeadDraft}
              clis=${clis}
              endpoints=${endpoints}
              disabled=${!!action.busy}
            />
          </div>`
        : html`<div class="pg-card stack" role="tabpanel">
            <div class="pg-row-between">
              <strong>Worker / Subagent Priority</strong>
              <span class="badge">Fast & $0 free first</span>
            </div>
            <p class="meta">
              Used by teammates (Arun, Lena, Nova, Theo). Rotates across free models automatically to avoid rate limits.
            </p>
            <${FallbackChainEditor}
              key="worker"
              chain=${currentWorker}
              onChange=${setWorkerDraft}
              clis=${clis}
              endpoints=${endpoints}
              disabled=${!!action.busy}
            />
          </div>`}
    </div>

    <div class="pg-actions">
      <button
        type="button"
        class="btn small primary"
        disabled=${!!action.busy || !currentLead.length}
        onClick=${saveGlobal}
      >
        ${action.busy || 'Save priorities'}
      </button>
    </div>
    <${ActionStatus} action=${action} />
  </section>`;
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
              const barCls = wp < 15 ? 'low' : wp < 35 ? 'warn' : '';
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
            const barCls = wp < 15 ? 'low' : wp < 35 ? 'warn' : '';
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
  useEffect(() => subscribe('agent:usage', () => void load()), [period]);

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
  const [agents] = useAgents();
  const [usage, reload] = useApi('api/agents/usage');
  const [overview, reloadOverview] = useApi('api/agents/usage/overview');
  const [ratingsData, reloadRatings] = useApi('api/agents/ratings');
  const [credits, reloadCredits] = useApi('api/credits/balance');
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
      await Promise.all([reload(), reloadOverview(), reloadCredits()]);
      setUpdatedAt(Date.now());
      window.dispatchEvent(new Event('conclavehub:usage-changed'));
    };
    const onFocus = () => void syncLive(false);
    const offSse = subscribe('agent:usage', () => {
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
      await reloadCredits();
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
          class=${'btn refresh-btn' + (action.busy ? ' is-spinning' : '')}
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
            and click Read again.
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
    <${GlobalPriorityCard} agents=${agents} />
    <${UsageStatsSection} />
    <div class="pg-cols">
      <section class="pg-sec" aria-labelledby="us-rr">
        <h2 id="us-rr">Recent reroutes</h2>
        ${reroutes.length
          ? html`<ul class="pg-feed-cards">
              ${reroutes.map(
                (t) =>
                  html`<li key=${t.id}>
                    <span>${t.title}</span><span class="meta">${t.reason} · ${ago(t.updatedAt)}</span>
                  </li>`
              )}
            </ul>`
          : html`<p class="pg-none">No work was moved to another coding agent.</p>`}
      </section>
    </div>
    <div class="pg-cols">
      ${credits &&
      !credits.error &&
      html`<section class="pg-box" aria-labelledby="us-cred">
        <div class="row-head">
          <h2 id="us-cred">ConclaveHub Credits (Unified Gateway)</h2>
          ${credits.configured &&
          credits.reachable &&
          credits.balanceUsd !== null &&
          html`<span class="pg-big">$${credits.balanceUsd.toFixed(2)}</span>`}
          <span class="spacer"></span>
          ${credits.topUpUrl &&
          html`<a class="btn small primary" href=${credits.topUpUrl} target="_blank" rel="noopener">Top up</a>`}
          <a class="btn small" href=${BASE + 'settings?tab=Models'} onClick=${link('/settings?tab=Models')}>
            ${credits.configured ? 'Manage key' : 'Set up gateway'}
          </a>
        </div>
        ${!credits.configured
          ? html`<p class="hint">
              Optional: add one ConclaveHub Credits key in Settings → Models to use Claude, GPT, Gemini, and DeepSeek
              without separate provider keys.
            </p>`
          : credits.reachable
            ? html`<p class="meta">
                ${credits.plan ? `${credits.plan} · ` : ''}${credits.limitUsd !== null
                  ? `Spend cap $${credits.limitUsd.toFixed(2)} · `
                  : ''}${credits.baseUrl}
              </p>`
            : html`<p class="hint">
                Gateway configured (${credits.baseUrl}), currently unreachable: ${credits.error}.
              </p>`}
      </section>`}
      <${QuotaFloors} usage=${Array.isArray(usage) ? usage : []} />
    </div>
    <section class="pg-sec" aria-labelledby="us-qual">
      <div class="row-head">
        <h2 id="us-qual">Answer Quality (Local R&D)</h2>
        <span class="spacer"></span>
        ${ratingsData?.summary?.totalRated > 0 &&
        html`<button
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
        </button>`}
      </div>
      ${!ratingsData?.summary?.totalRated
        ? html`<p class="pg-none">
            No answer ratings yet. Click 👍 or 👎 on any agent reply in chat — stored locally only.
          </p>`
        : html`<div class="pg-box stack">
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
          </div>`}
    </section>
  </main>`;
}

// ------------------------------------------------------------------------------------------- Computers

/** Details of one member, opened from its card: what it reported, Wake-on-LAN, its job log. */
function MemberDetails({ m, reload }) {
  const [jobs, reloadJobs] = useApi(`api/host/members/${enc(m.id)}/jobs`, [m.id]);
  const [mac, setMac] = useState(m.wakeMac ?? '');
  const action = usePageAction();
  const save = () =>
    action.run('Saving…', async () => {
      await actionRequest(
        `api/host/members/${enc(m.id)}`,
        { method: 'PATCH', body: { wakeMac: mac } },
        'Check the MAC address and try again.'
      );
      await reload();
      return mac.trim() ? 'Saved. Use Wake when this computer is offline.' : 'Wake address cleared.';
    });
  return html`<div class="pg-card-more">
    <dl class="facts">
      <dt>Folders</dt>
      <dd>${m.cases?.join(', ') || '—'}</dd>
      <dt>Version</dt>
      <dd>${m.version || '—'}</dd>
      <dt>Emergency stop</dt>
      <dd>${m.estop ? 'on' : 'off'}</dd>
    </dl>
    <div class="field inline">
      <label for=${'mac-' + m.id}>Wake address (MAC)</label>
      <input
        id=${'mac-' + m.id}
        placeholder="aa:bb:cc:dd:ee:ff"
        value=${mac}
        onInput=${(e) => setMac(e.target.value)}
      />
      <button class="btn small" disabled=${!!action.busy} onClick=${save}>${action.busy || 'Save'}</button>
    </div>
    <p class="meta">Wake works when this computer and that one share a local network.</p>
    <${ActionStatus} action=${action} />
    <div class="pg-actions">
      <h3 class="grow">Log</h3>
      <button class="btn small" onClick=${reloadJobs}>Refresh</button>
    </div>
    <${LoadStatus} value=${jobs} />
    ${Array.isArray(jobs) &&
    (jobs.length
      ? html`<ul class="list">
          ${jobs.map(
            (j) =>
              html`<li key=${j.id} class="row">
                <span class="grow"
                  >${j.kind === 'start'
                    ? `Start ${j.agentName} (${j.cli})${j.caseName ? ` in ${j.caseName}` : ''}`
                    : 'Stop a session'}
                  <span class="meta block">${j.state}${j.reason ? ` · ${j.reason}` : ''}</span></span
                >
                <span class="meta">${ago(j.updatedAt)}</span>
              </li>`
          )}
        </ul>`
      : html`<p class="hint">No jobs since this host started.</p>`)}
  </div>`;
}

/** One computer as a card: state dot, name, host/member, its workspaces and coding agents, two actions. */
function ComputerCard({ name, role, online, state, workspaces, clis, children, more }) {
  return html`<li class="pg-card pg-pc">
    <div class="pg-card-head">
      <span class=${'dot ' + (online ? 'ok' : '')} aria-hidden="true"></span>
      <h2 class="grow">${name}</h2>
      <span class=${'tag ' + (role === 'host' ? 'pin' : 'blue')}>${role}</span>
    </div>
    <span class="meta">${state}</span>
    <dl class="pg-pc-facts">
      <dt>Workspaces</dt>
      <dd>${workspaces.length ? workspaces.join(', ') : 'none'}</dd>
      <dt>Coding agents</dt>
      <dd class="pg-tags">${clis.length ? clis.map((c) => html`<span key=${c} class="tag">${c}</span>`) : '—'}</dd>
    </dl>
    <div class="pg-actions">${children}</div>
    ${more}
  </li>`;
}

function MemberCard({ m, wss, reload }) {
  const [open, setOpen] = useState(false);
  const [msg, setMsg] = useState('');
  const wake = () =>
    api(`api/host/members/${enc(m.id)}/wake`, { method: 'POST', body: {} }).then((r) =>
      setMsg(
        r.ok
          ? r.json.data.sent
            ? 'Wake packet sent. It shows online once it says hello.'
            : 'The packet could not be sent from this computer.'
          : errorText(r, 'Not sent.')
      )
    );
  const remove = async () => {
    if (!(await uiConfirm(`Remove ${m.name}? It can no longer join this host with its token.`))) return;
    api(`api/host/members/${enc(m.id)}`, { method: 'DELETE' }).then((r) =>
      r.ok ? reload() : setMsg(errorText(r, 'Not removed.'))
    );
  };
  return html`<${ComputerCard}
    name=${m.name}
    role="member"
    online=${m.online}
    state=${m.online ? 'Online' : m.lastSeen ? `Offline · last seen ${ago(m.lastSeen)}` : 'Never seen'}
    workspaces=${wss.filter((w) => w.host === m.id).map((w) => w.name)}
    clis=${m.clis ?? []}
    more=${html`${msg && html`<p class=${msg.startsWith('Wake') ? 'ok' : 'error'} role="status">${msg}</p>`}
    ${open && html`<${MemberDetails} m=${m} reload=${reload} />`}`}
  >
    <button class="btn small" aria-expanded=${open} onClick=${() => setOpen(!open)}>
      ${open ? 'Hide details' : 'Details and log'}
    </button>
    ${!m.online && m.wakeMac && html`<button class="btn small primary" onClick=${wake}>Wake</button>`}
    <button class="btn small" onClick=${remove}>Remove</button>
  <//>`;
}

function ConvertToMember({ installedClis, localCases, onDone, onCancel }) {
  const [hostUrl, setHostUrl] = useState('');
  const [port, setPort] = useState('');
  const [token, setToken] = useState('');
  const [removeOldData, setRemoveOldData] = useState(true);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [ok, setOk] = useState(false);

  const detect = async () => {
    if (!hostUrl.trim()) return;
    setBusy(true);
    setMsg('');
    setOk(false);
    const r = await api('api/member/discover', {
      method: 'POST',
      body: {
        address: hostUrl.trim(),
        ...(port.trim() ? { port: port.trim() } : {}),
        ...(token.trim() ? { token: token.trim() } : {}),
      },
    });
    setBusy(false);
    const d = r.ok ? r.json.data : null;
    if (!d?.found) {
      setMsg(
        d?.hint || errorText(r, 'No host found on default ports. Enter a custom port or check the host firewall.')
      );
      return;
    }
    setHostUrl(d.hostUrl);
    setPort('');
    setOk(d.tokenValid !== false);
    setMsg(
      d.tokenValid === false
        ? `Found host at ${d.hostUrl}, but the member token was refused. Check your token.`
        : `Found the host at ${d.hostUrl}.`
    );
  };

  const submit = async (e) => {
    e.preventDefault();
    if (!hostUrl.trim() || !token.trim()) return;
    if (
      removeOldData &&
      !(await uiConfirm(
        'Sync all workspaces, agents, meetings, and chat history to the new host, convert this computer into a member, and remove the copied host data here once the new host confirms it? Uploaded files, session transcripts and 3D avatar files stay on this computer.'
      ))
    ) {
      return;
    }
    setBusy(true);
    setMsg('');
    setOk(false);
    const r = await api('api/member/convert-from-host', {
      method: 'POST',
      body: {
        hostUrl: hostUrl.trim(),
        ...(port.trim() ? { port: port.trim() } : {}),
        token: token.trim(),
        clis: installedClis,
        cases: localCases,
        removeOldData,
      },
    });
    setBusy(false);
    if (!r.ok) {
      setMsg(errorText(r, 'Migration failed. Local host data was not changed.'));
      return;
    }
    const imp = r.json.data?.imported ?? {};
    setOk(true);
    setMsg(
      `Synced ${imp.workspaces ?? 0} workspaces, ${imp.agentsWritten ?? 0} agent files, and ${imp.messages ?? 0} messages to ${r.json.data?.hostUrl}. This computer is now a member.`
    );
    onDone?.();
  };

  return html`<form class="panel pg-card" onSubmit=${submit} style="margin-bottom: 16px">
    <h3>Convert this host to a member</h3>
    <p class="pg-note">
      Syncs your local agents, workspaces, messages, meetings, and tasks to a new host (such as Managed Cloud), pairs
      this computer as a member. Nothing changes here until the new host confirms it has every item. Uploaded files,
      session transcripts and 3D avatar files stay on this computer.
    </p>
    <div class="field">
      <label for="ctm-url">New host IP, hostname, or URL</label>
      <input
        id="ctm-url"
        type="text"
        required
        placeholder="192.168.1.50 or https://your-host.conclavehub.com"
        value=${hostUrl}
        onInput=${(e) => setHostUrl(e.target.value)}
      />
    </div>
    <div class="field">
      <label for="ctm-port">Port (optional — leave blank to auto-detect 3155 / 3000 / 443)</label>
      <input
        id="ctm-port"
        type="number"
        min="1"
        max="65535"
        placeholder="Auto (3155)"
        value=${port}
        onInput=${(e) => setPort(e.target.value)}
      />
    </div>
    <div class="field">
      <label for="ctm-token">Member token (from new host → Computers → Add a computer)</label>
      <input
        id="ctm-token"
        type="password"
        required
        placeholder="amm_..."
        value=${token}
        onInput=${(e) => setToken(e.target.value)}
      />
    </div>
    <label class="pg-check">
      <input type="checkbox" checked=${removeOldData} onChange=${(e) => setRemoveOldData(e.target.checked)} />
      <span>Remove the copied data here after the new host confirms it</span>
    </label>
    ${msg && html`<p class=${ok ? 'ok' : 'error'} role="status">${msg}</p>`}
    <div class="pg-actions">
      <button class="btn primary" type="submit" disabled=${busy}>
        ${busy ? 'Syncing & converting…' : 'Sync & convert to member'}
      </button>
      <button class="btn" type="button" onClick=${detect} disabled=${busy || !hostUrl.trim()}>Auto-detect port</button>
      <button class="btn" type="button" onClick=${onCancel} disabled=${busy}>Cancel</button>
    </div>
  </form>`;
}

function PromoteToHost({ currentHostUrl, onDone, onCancel }) {
  const [newHostUrl, setNewHostUrl] = useState(typeof window !== 'undefined' ? window.location.origin : '');
  const [oldHostName, setOldHostName] = useState('Previous host');
  const [removeOldData, setRemoveOldData] = useState(true);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [ok, setOk] = useState(false);

  const submit = async (e) => {
    e.preventDefault();
    if (!newHostUrl.trim()) return;
    if (
      !(await uiConfirm(
        `Pull all workspaces, agents, meetings, and chat history from ${currentHostUrl || 'the current host'} to this computer, make this computer the host, and redirect other paired computers to ${newHostUrl.trim()}?`
      ))
    ) {
      return;
    }
    setBusy(true);
    setMsg('');
    setOk(false);
    const r = await api('api/member/promote-to-host', {
      method: 'POST',
      body: {
        newHostUrl: newHostUrl.trim(),
        ...(oldHostName.trim() ? { oldHostName: oldHostName.trim() } : {}),
        removeOldData,
      },
    });
    setBusy(false);
    if (!r.ok) {
      setMsg(errorText(r, 'Could not promote this computer to host. Nothing was changed on the current host.'));
      return;
    }
    const d = r.json.data ?? {};
    const imp = d.imported ?? {};
    setOk(true);
    setMsg(
      `This computer is now the host (${imp.workspaces ?? 0} workspaces, ${imp.agentsWritten ?? 0} agent files, ${imp.messages ?? 0} messages).` +
        (d.reissuedCount ? ` ${d.reissuedCount} paired computer(s) will follow automatically.` : '')
    );
    onDone?.();
  };

  return html`<form class="panel pg-card" onSubmit=${submit} style="margin-bottom: 16px">
    <h3>Make this computer the host</h3>
    <p class="pg-note">
      Pulls all workspaces, agents, messages, meetings, and tasks from ${currentHostUrl || 'the current host'} onto this
      computer, turns the previous host into a member, and redirects other paired computers here automatically.
    </p>
    <div class="field">
      <label for="pth-url">Reachable URL for this computer (used by other computers to follow)</label>
      <input
        id="pth-url"
        type="url"
        required
        placeholder="http://192.168.1.50:3155 or https://your-host.conclavehub.com"
        value=${newHostUrl}
        onInput=${(e) => setNewHostUrl(e.target.value)}
      />
    </div>
    <div class="field">
      <label for="pth-old-name">Label for the previous host once it becomes a member</label>
      <input
        id="pth-old-name"
        type="text"
        maxlength="60"
        placeholder="Previous host"
        value=${oldHostName}
        onInput=${(e) => setOldHostName(e.target.value)}
      />
    </div>
    <label class="pg-check">
      <input type="checkbox" checked=${removeOldData} onChange=${(e) => setRemoveOldData(e.target.checked)} />
      <span>Remove copied host data from the previous host once every item is verified here</span>
    </label>
    ${msg && html`<p class=${ok ? 'ok' : 'error'} role="status">${msg}</p>`}
    <div class="pg-actions">
      <button class="btn primary" type="submit" disabled=${busy}>
        ${busy ? 'Transferring host…' : 'Make this the host'}
      </button>
      <button class="btn" type="button" onClick=${onCancel} disabled=${busy}>Cancel</button>
    </div>
  </form>`;
}

export function ComputersPage() {
  const [member, reloadMember] = useApi('api/member');
  const [members, reload] = useApi('api/host/members');
  const [wss, reloadWss] = useApi('api/workspaces');
  const [clis] = useApi('api/clis');
  const [sessions] = useApi('api/sessions');
  const [license] = useApi('api/license');
  // Moving a host into another host is a ConclaveHub Pro feature.
  const canTransfer =
    !!license &&
    !license.error &&
    (!license.enforced || (license.active && license.features?.some((f) => f === '*' || f === 'host-transfer')));
  const [adding, setAdding] = useState(false);
  const [converting, setConverting] = useState(false);
  const [promoting, setPromoting] = useState(false);
  const ws = Array.isArray(wss) ? wss : [];
  const live = Array.isArray(sessions) ? sessions.filter((x) => x.pid).length : 0;
  const installedClis = (Array.isArray(clis) ? clis : [])
    .filter((c) => c.kind === 'agent' && c.installed && c.enabled !== false)
    .map((c) => c.id);
  const localCases = Array.from(
    new Set(
      ws
        .filter((w) => !w.host || w.host === 'local')
        .map((w) => w.caseName)
        .filter(Boolean)
    )
  );
  return html`<main class="page wide">
    <${PageHead}
      title="Computers"
      lead=${member?.configured
        ? 'This computer is paired as a member of a remote host.'
        : 'This computer is the host. Other computers join as members and host their own workspaces.'}
    >
      <button
        class="btn primary"
        aria-expanded=${adding}
        onClick=${() => {
          setAdding(!adding);
          setConverting(false);
          setPromoting(false);
        }}
      >
        Add a computer
      </button>
      ${!member?.configured &&
      canTransfer &&
      html`<button
        class="btn"
        aria-expanded=${converting}
        onClick=${() => {
          setConverting(!converting);
          setAdding(false);
          setPromoting(false);
        }}
      >
        Convert to member
      </button>`}
      ${member?.configured &&
      canTransfer &&
      html`<button
        class="btn"
        aria-expanded=${promoting}
        onClick=${() => {
          setPromoting(!promoting);
          setAdding(false);
          setConverting(false);
        }}
      >
        Make this the host
      </button>`}
    <//>
    ${member?.configured &&
    html`<p class="pg-note">
      This computer works for a host (${member.hostUrl}): ${member.status?.state ?? 'unknown'}.
    </p>`}
    <p class="pg-note">
      A member keeps working when the host is offline; its sessions rejoin the host when it comes back. Members connect
      over an encrypted outbound connection.
    </p>
    ${promoting &&
    html`<${PromoteToHost}
      currentHostUrl=${member?.hostUrl}
      onDone=${() => {
        setPromoting(false);
        reloadMember();
        reload();
        reloadWss();
      }}
      onCancel=${() => setPromoting(false)}
    />`}
    ${converting &&
    html`<${ConvertToMember}
      installedClis=${installedClis}
      localCases=${localCases}
      onDone=${() => {
        reloadMember();
        reload();
        reloadWss();
      }}
      onCancel=${() => setConverting(false)}
    />`}
    ${adding && html`<${AddComputer} onDone=${reload} members=${Array.isArray(members) ? members : []} />`}
    <${LoadStatus} value=${members} />
    <ul class="pg-cards grid wide-cards">
      <${ComputerCard}
        name="This computer"
        role=${member?.configured ? 'member' : 'host'}
        online=${true}
        state=${`Online · ${live} session${live === 1 ? '' : 's'}`}
        workspaces=${ws.filter((w) => !w.host || w.host === 'local').map((w) => w.name)}
        clis=${installedClis}
      >
        <a class="btn small" href=${BASE + 'sessions'} onClick=${link('/sessions')}>Sessions</a>
      <//>
      ${(Array.isArray(members) ? members : []).map(
        (m) => html`<${MemberCard} key=${m.id} m=${m} wss=${ws} reload=${reload} />`
      )}
    </ul>
  </main>`;
}

// ------------------------------------------------------------------------------------------- Settings

/** One on/off setting. The box moves only once the save lands, so a refused change never shows as saved. */
function SwitchRow({ checked, onChange, label, note, disabled = false }) {
  return html`<label class="pg-switch">
    <input
      type="checkbox"
      checked=${checked}
      disabled=${disabled}
      onChange=${(e) => {
        const next = e.currentTarget.checked;
        e.currentTarget.checked = checked;
        onChange(next);
      }}
    />
    <span class="grow">${label}<span class="meta block">${note}</span></span>
  </label>`;
}

function Safety() {
  const [agents, reloadAgents] = useApi('api/agents');
  const [estop, reloadEstop] = useApi('api/agents/estop');
  const action = usePageAction();
  const list = Array.isArray(agents) ? agents : [];
  const holdSkills = list.length > 0 && list.every((a) => a.permissions?.autoApproveSkills === false);
  const setHold = (on) =>
    action.run('Saving…', async () => {
      const bad = [];
      for (const a of list) {
        try {
          await actionRequest(`api/agents/${enc(a.id)}`, {
            method: 'PATCH',
            body: { permissions: { ...a.permissions, autoApproveSkills: !on } },
          });
        } catch {
          bad.push(a.name);
        }
      }
      await reloadAgents();
      if (bad.length) throw new Error(`Not saved for ${bad.join(', ')}. Try saving again.`);
      return on
        ? 'Saved. New skills will wait under Skills → Waiting for OK.'
        : 'Saved. New skills can be used immediately.';
    });
  const setStop = async (on) => {
    // Cancelled: the switch springs back, so nothing on this page is waiting to be saved.
    if (on && !(await uiConfirm('Stop every agent now? Meetings pause and no new work starts until you turn it off.')))
      return markSaved();
    action.run(on ? 'Stopping…' : 'Resuming…', async () => {
      await actionRequest('api/agents/estop', { method: 'POST', body: { on } }, 'Try again.');
      await reloadEstop();
      return on
        ? 'Agents stopped. Turn off Emergency stop to allow work again.'
        : 'Emergency stop is off. Agents can work again.';
    });
  };
  const row = (checked, onChange, label, note, disabled = false) =>
    html`<${SwitchRow}
      checked=${checked}
      onChange=${onChange}
      label=${label}
      note=${note}
      disabled=${disabled || !!action.busy}
    />`;
  return html`<${LoadStatus} value=${agents} /><${LoadStatus} error=${estop?.error} />
    <div class="grid2">
      ${row(
        holdSkills,
        setHold,
        'New skills stay off until I approve them',
        'Every agent: a skill it writes waits under Skills → Waiting for OK. Set per agent on its page.',
        !list.length
      )}
      ${row(
        true,
        () => {},
        'Agents may delegate only inside their org chart',
        'Always on: the server refuses a hand-off to anyone the chart does not allow.',
        true
      )}
      ${row(
        !!estop?.active,
        setStop,
        'Emergency stop',
        'Stops every agent until you turn it off.',
        !estop || !!estop.error
      )}
    </div>
    <${ActionStatus} action=${action} />`;
}

/** Voice dictation and the speech-to-text server behind it. */
function VoiceSettings() {
  const [settings, reloadSettings] = useApi('api/settings');
  const action = usePageAction();
  const setVoice = (on) =>
    action.run('Saving…', async () => {
      await actionRequest('api/settings', { method: 'PUT', body: { claudeVoiceEnabled: on } }, 'Try saving again.');
      await reloadSettings();
      return on ? 'Saved. Voice dictation is on.' : 'Saved. Voice dictation is off.';
    });
  const [sttProvider, setSttProvider] = useState(null);
  const [sttUrl, setSttUrl] = useState(null);
  const [sttModel, setSttModel] = useState(null);
  const [sttLanguage, setSttLanguage] = useState(null);
  const [sttApiKey, setSttApiKey] = useState('');
  const effSttProvider = sttProvider ?? settings?.voiceSttProvider ?? 'claude';
  const effSttUrl = sttUrl ?? settings?.voiceSttUrl ?? '';
  const effSttModel = sttModel ?? settings?.voiceSttModel ?? 'Systran/faster-whisper-base';
  const effSttLanguage = sttLanguage ?? settings?.voiceSttLanguage ?? '';
  const saveStt = (e) => {
    e.preventDefault();
    action.run('Saving voice STT settings…', async () => {
      const normLang = effSttLanguage.trim().toLowerCase();
      const body = {
        voiceSttProvider: effSttProvider,
        voiceSttUrl: effSttUrl.trim(),
        voiceSttModel: effSttModel.trim() || 'Systran/faster-whisper-base',
        voiceSttLanguage: normLang === 'auto' ? '' : normLang,
      };
      if (sttApiKey.trim()) body.voiceSttApiKey = sttApiKey.trim();
      await actionRequest('api/settings', { method: 'PUT', body }, 'Try saving again.');
      setSttApiKey('');
      await reloadSettings();
      return effSttProvider === 'custom' ? 'Saved. Custom STT is active.' : 'Saved. Voice STT settings updated.';
    });
  };
  return html`<${LoadStatus} error=${settings?.error} />
    <${SwitchRow}
      checked=${!!settings?.claudeVoiceEnabled}
      onChange=${setVoice}
      label="Voice dictation through Claude"
      note="Off for security unless you need it."
      disabled=${!settings || !!settings.error || !!action.busy}
    />
    <form class="pg-box stack" onSubmit=${saveStt}>
      <div class="stack-xs">
        <h3>Speech-to-Text (STT) Backend</h3>
        <p class="meta">
          Use Claude OAuth stream or an OpenAI-compatible <code>/v1/audio/transcriptions</code> server (e.g.
          faster-whisper).
        </p>
      </div>
      <div class="pg-form-grid">
        <label class="field">
          <span>STT Provider</span>
          <select value=${effSttProvider} onChange=${(e) => setSttProvider(e.currentTarget.value)}>
            <option value="claude">Claude OAuth Voice</option>
            <option value="custom">Custom OpenAI-compatible STT</option>
          </select>
        </label>
        ${effSttProvider === 'custom' &&
        html`<label class="field">
            <span>Language (optional)</span>
            <input
              type="text"
              list="stt-lang-list"
              value=${effSttLanguage}
              placeholder="Search language or code (auto, id, en)"
              onInput=${(e) => setSttLanguage(e.currentTarget.value)}
            />
            <datalist id="stt-lang-list">
              ${STT_LANGUAGES.map(([code, name]) => html`<option key=${code} value=${code}>${name}</option>`)}
            </datalist>
          </label>
          <label class="field pg-col-full">
            <span>STT Server URL</span>
            <input
              type="url"
              value=${effSttUrl}
              placeholder="http://10.77.0.80:8000 or https://cloud.conclavehub.com"
              onInput=${(e) => setSttUrl(e.currentTarget.value)}
            />
          </label>
          <label class="field">
            <span>Model</span>
            <input
              type="text"
              value=${effSttModel}
              placeholder="Systran/faster-whisper-tiny"
              onInput=${(e) => setSttModel(e.currentTarget.value)}
            />
          </label>
          <label class="field">
            <span>API Key (optional${settings?.voiceSttApiKey ? ' — set' : ''})</span>
            <input
              type="password"
              value=${sttApiKey}
              placeholder="Leave blank to keep existing"
              onInput=${(e) => setSttApiKey(e.currentTarget.value)}
            />
          </label>`}
      </div>
      <div class="pg-actions">
        <button type="submit" class="btn primary small" disabled=${!!action.busy || !settings || !!settings.error}>
          Save STT Settings
        </button>
      </div>
    </form>
    <${ActionStatus} action=${action} />`;
}

/**
 * The switch the privacy policy promises (section 5, "Help Improve ConclaveHub"). It only stores the choice:
 * no code collects or sends this data yet, so an unset choice shows as off.
 */
function PrivacySettings() {
  const [settings, reloadSettings] = useApi('api/settings');
  const action = usePageAction();
  const set = (on) =>
    action.run('Saving…', async () => {
      await actionRequest('api/settings', { method: 'PUT', body: { improvementSharing: on } }, 'Try saving again.');
      await reloadSettings();
      return on ? 'Saved as on. Nothing is sent yet.' : 'Saved as off.';
    });
  return html`<${LoadStatus} error=${settings?.error} />
    <section class="pg-box stack" aria-labelledby="priv-h">
      <div class="pg-row-between">
        <h2 id="priv-h">Help improve ConclaveHub</h2>
        <span class="badge">Not started</span>
      </div>
      <${SwitchRow}
        checked=${settings?.improvementSharing === true}
        onChange=${set}
        label="Share data for research and development"
        note="Helps us pick the right model for each task and make Leads delegate better."
        disabled=${!settings || !!settings.error || !!action.busy}
      />
      <p>
        <strong>Nothing is collected or sent today.</strong> This saves your preference. Before the program starts, we
        will announce it at least 30 days ahead and ask you here again.
      </p>
      <div class="pg-grid-2">
        <div>
          <h3>What it may include</h3>
          <ul>
            <li>Task text and agent answers, after secrets and personal data are removed on this computer</li>
            <li>Ratings, the model used, tokens, cost, speed and errors</li>
            <li>Whether checks passed or a change was kept</li>
          </ul>
        </div>
        <div>
          <h3>What it never includes</h3>
          <ul>
            <li>Passwords, keys and <code>.env</code> files</li>
            <li>Files that were not part of the conversation</li>
            <li>Repository names, file paths, your name or email</li>
          </ul>
        </div>
      </div>
      <p class="meta">
        Removal is best effort and cannot catch everything. ConclaveHub Credits keeps its own usage records, without
        your conversations; this switch does not change those.${' '}
        <a href="https://conclavehub.com/privacy" target="_blank" rel="noopener noreferrer">Privacy policy</a>
      </p>
      <${ActionStatus} action=${action} />
    </section>`;
}

/** Per device: text size and the face new agents get. */
export const APPEARANCE_KEY = 'conclavehub-appearance';
export function appearance() {
  const defaults = {
    zoom: 1,
    avatarStyle: AVATAR_STYLES[0],
    characterQuality: 'medium',
    meetingSound: meetingSound(),
    clock: 'auto',
    messageDisplay: 'standard',
    theme: 'light',
  };
  try {
    const value = { ...defaults, ...JSON.parse(localStorage.getItem(APPEARANCE_KEY) || '{}') };
    if (!Object.hasOwn(QUALITY, value.characterQuality)) value.characterQuality = defaults.characterQuality;
    value.meetingSound = meetingSound(value.meetingSound);
    return value;
  } catch {
    return defaults;
  }
}

/** Time options for the chosen clock (Settings → Appearance): {} follows the language, else 12- or 24-hour. */
export function clockOpts() {
  const c = appearance().clock;
  return c === '12' ? { hour: 'numeric', hourCycle: 'h12' } : c === '24' ? { hour: '2-digit', hourCycle: 'h23' } : {};
}

export function saveAppearance(changes) {
  const current = appearance();
  const next = { ...current, ...changes, meetingSound: { ...current.meetingSound, ...changes.meetingSound } };
  try {
    localStorage.setItem(APPEARANCE_KEY, JSON.stringify(next));
  } catch {
    // The control still works for this visit when storage is blocked.
  }
  markSaved();
  return next;
}

export function useReducedMotion() {
  const query = '(prefers-reduced-motion: reduce)';
  const [reduced, setReduced] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const media = matchMedia(query);
    const sync = () => setReduced(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);
  return reduced;
}

const applyAppearance = (value = appearance()) => {
  document.body.style.zoom = String(value.zoom);
  document.body.classList.toggle('msg-compact', value.messageDisplay === 'compact');
  // theme.js painted it before load and follows the system setting; this applies a change made here.
  const dark =
    value.theme === 'dark' || (value.theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
};
applyAppearance();

function Appearance() {
  const [v, setV] = useState(appearance);
  const [saved, setSaved] = useState(false);
  const reduced = useReducedMotion();
  const set = (changes) => {
    const next = saveAppearance(changes);
    setV(next);
    applyAppearance(next);
    setSaved(true);
  };
  const sound = v.meetingSound;
  const setMuted = (e) => set({ meetingSound: { muted: !e.currentTarget.checked } });
  const setVoice = (e) => set({ meetingSound: { voice: e.currentTarget.value } });
  const setVolume = (e) => set({ meetingSound: { volume: e.currentTarget.valueAsNumber } });
  return html`<p class="meta" role="status">${saved ? 'Saved on this device.' : 'Kept on this device.'}</p>
    <div class="grid2 preference-grid">
      <fieldset class="panel">
        <legend>Text size</legend>
        ${[
          [0.9, 'Small'],
          [1, 'Normal'],
          [1.15, 'Large'],
        ].map(
          ([z, l]) =>
            html`<label class="radio" key=${z}
              ><input type="radio" name="zoom" checked=${v.zoom === z} onChange=${() => set({ zoom: z })} />${l}</label
            >`
        )}
      </fieldset>
      <fieldset class="panel">
        <legend>Theme</legend>
        ${[
          ['light', 'Light'],
          ['dark', 'Dark'],
          ['system', 'Follow system'],
        ].map(
          ([t, l]) =>
            html`<label class="radio" key=${t}
              ><input
                type="radio"
                name="theme"
                checked=${v.theme === t}
                onChange=${() => set({ theme: t })}
              />${l}</label
            >`
        )}
      </fieldset>
      <fieldset class="panel">
        <legend>Message display</legend>
        ${[
          ['standard', 'Standard'],
          ['compact', 'Compact'],
        ].map(
          ([d, l]) =>
            html`<label class="radio" key=${d}
              ><input
                type="radio"
                name="message-display"
                checked=${v.messageDisplay === d}
                onChange=${() => set({ messageDisplay: d })}
              />${l}</label
            >`
        )}
      </fieldset>
      <fieldset class="panel">
        <legend>Clock</legend>
        ${[
          ['auto', 'Automatic (your language)'],
          ['12', '12-hour (4:00 PM)'],
          ['24', '24-hour (16:00)'],
        ].map(
          ([c, l]) =>
            html`<label class="radio" key=${c}
              ><input
                type="radio"
                name="clock"
                checked=${v.clock === c}
                onChange=${() => set({ clock: c })}
              />${l}</label
            >`
        )}
      </fieldset>
      <fieldset class="panel">
        <legend>Messages</legend>
        ${[
          ['conclavehub-link-previews', 'Show link previews', '0', true],
          ['conclavehub-images-collapsed', 'Collapse image previews by default', '1', false],
        ].map(
          ([k, l, on, inverted]) =>
            html`<label class="check" key=${k}
              ><input
                type="checkbox"
                defaultChecked=${inverted ? localStorage.getItem(k) !== on : localStorage.getItem(k) === on}
                onChange=${(e) => {
                  if (e.currentTarget.checked === inverted) localStorage.removeItem(k);
                  else localStorage.setItem(k, on);
                  markSaved();
                  setSaved(true);
                }}
              />${l}</label
            >`
        )}
      </fieldset>
      <fieldset class="panel" disabled=${reduced}>
        <legend>3D avatar quality</legend>
        ${[
          ['ultra', 'Ultra (60 fps)'],
          ['high', 'High (30 fps)'],
          ['medium', 'Medium (15 fps)'],
          ['low', 'Low (5 fps)'],
          ['avatar', 'Still picture (no motion)'],
        ].map(
          ([quality, label]) =>
            html` <label class="radio" key=${quality}>
              <input
                type="radio"
                name="character-quality"
                checked=${(reduced ? 'avatar' : v.characterQuality) === quality}
                onChange=${() => set({ characterQuality: quality })}
              />
              ${label}
            </label>`
        )}
        ${reduced && html`<p class="meta">Reduced motion is on.</p>`}
      </fieldset>
      <fieldset class="panel">
        <legend>Meeting sound</legend>
        <label class="check">
          <input type="checkbox" checked=${!sound.muted} onChange=${setMuted} /> Play meeting sound
        </label>
        <div class="pick-row">
          <label for="appearance-voice">Voice</label>
          <select id="appearance-voice" value=${sound.voice} onChange=${setVoice}>
            <option value="babble">Babble</option>
            <option value="browser">Browser (local)</option>
          </select>
        </div>
        <div class="pick-row">
          <label for="appearance-volume">Volume</label>
          <input
            id="appearance-volume"
            type="range"
            min="0"
            max="1"
            step="0.05"
            value=${sound.volume}
            onInput=${setVolume}
          />
        </div>
      </fieldset>
    </div>
    <section class="pg-sec" aria-labelledby="appearance-face">
      <h2 id="appearance-face">Face style for new agents</h2>
      <div class="pg-faces">
        ${AVATAR_STYLES.map(
          (st) =>
            html`<button
              key=${st}
              class=${'pg-face' + (st === v.avatarStyle ? ' on' : '')}
              aria-pressed=${st === v.avatarStyle}
              onClick=${() => set({ avatarStyle: st })}
            >
              <img src=${avatarUrl(st, 'ConclaveHub')} alt=${st} width="56" height="56" />
            </button>`
        )}
      </div>
    </section>`;
}

/** Notifications (Mattermost parity C10): the levels follow the user; the browser permission is per device. */
/** Custom emoji (Mattermost parity Phase 4): upload, list, delete. Used as `:name:` in messages and reactions. */
function CustomEmojiSettings() {
  const [list, setList] = useState(null);
  const [name, setName] = useState('');
  const [file, setFile] = useState(null);
  const action = usePageAction();
  const reload = async () => setList(await loadCustomEmoji(true));
  useEffect(() => void reload(), []);
  const n = name.trim().toLowerCase();
  const nameErr = !n
    ? ''
    : !CUSTOM_NAME.test(n)
      ? 'Use 1 to 32 lowercase letters, digits, - or _.'
      : emojiFor(n)
        ? `:${n}: is already a built-in emoji.`
        : list?.some((e) => e.name === n)
          ? `:${n}: already exists.`
          : '';
  const add = (e) => {
    e.preventDefault();
    if (!n || nameErr || !file) return;
    action.run('Uploading…', async () => {
      const form = new FormData();
      form.append('name', n);
      form.append('file', file);
      let r;
      try {
        r = await fetch('api/emoji', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'x-conclavehub-login': '1' },
          body: form,
        });
      } catch {
        throw new Error('Connection lost. Check your connection to ConclaveHub and try again.');
      }
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Error(j?.error || 'Could not add it.');
      setName('');
      setFile(null);
      e.target.reset();
      await reload();
      return `Added :${n}:. Type it in a message or pick it from the emoji picker.`;
    });
  };
  const del = async (x) => {
    if (!(await uiConfirm(`Delete :${x}:? Messages and reactions that use it show the name instead.`))) return;
    void action.run('Deleting…', async () => {
      await actionRequest(`api/emoji/${encodeURIComponent(x)}`, { method: 'DELETE' }, 'Try again.');
      await reload();
      return `Deleted :${x}:.`;
    });
  };
  return html`<p class="meta">Your own emoji for every workspace. Agents can use them too by writing :name:.</p>
    <form class="panel stack" onSubmit=${add}>
      <h2>Add an emoji</h2>
      <div class="field">
        <label for="ce-name">Name</label>
        <input
          id="ce-name"
          maxlength="32"
          placeholder="party-parrot"
          value=${name}
          aria-invalid=${!!nameErr}
          aria-describedby="ce-name-hint"
          onInput=${(e) => setName(e.currentTarget.value)}
        />
        <p class=${nameErr ? 'error' : 'hint'} id="ce-name-hint">
          ${nameErr || 'Lowercase letters, digits, - and _. You type it as :name:.'}
        </p>
      </div>
      <div class="field">
        <label for="ce-file">Image</label>
        <input
          id="ce-file"
          type="file"
          accept="image/png,image/gif,image/jpeg,image/webp"
          onChange=${(e) => setFile(e.currentTarget.files?.[0] ?? null)}
        />
        <p class="hint">PNG, GIF, JPEG or WebP, up to 512 KB. A square image looks best.</p>
      </div>
      <div class="pg-actions">
        <button class="btn primary" disabled=${!!action.busy || !n || !!nameErr || !file}>Add emoji</button>
      </div>
      <${ActionStatus} action=${action} />
    </form>
    <section class="panel">
      <h2>Your emoji${list?.length ? ` (${list.length})` : ''}</h2>
      ${!list
        ? html`<p class="hint">Loading…</p>`
        : !list.length
          ? html`<p class="hint">No custom emoji yet.</p>`
          : html`<ul class="plain custom-emoji-list">
              ${list.map(
                (e) =>
                  html`<li key=${e.name}>
                    ${customImg(e.name)}<span class="grow">:${e.name}:</span>
                    <button
                      type="button"
                      class="btn small"
                      disabled=${!!action.busy}
                      aria-label=${'Delete :' + e.name + ':'}
                      onClick=${() => del(e.name)}
                    >
                      Delete
                    </button>
                  </li>`
              )}
            </ul>`}
    </section>`;
}

/** User groups (Pro): `@name` notifies every member of the group, never an agent. */
function GroupsSettings() {
  const [data, setData] = useState(null);
  const [group, setGroup] = useState('');
  const [person, setPerson] = useState('');
  const action = usePageAction();
  useEffect(() => {
    api('api/groups').then((r) => r.ok && setData(r.json.data));
  }, []);
  const call = (path, method, done) =>
    action.run('Saving…', async () => {
      const r = await actionRequest(path, { method }, 'Try again.');
      setData(r.json.data);
      return done;
    });
  const g = group.trim().toLowerCase().replace(/^@/, '');
  const add = (e) => {
    e.preventDefault();
    if (!g || !person.trim()) return;
    call(
      `api/groups/${encodeURIComponent(g)}/members/${encodeURIComponent(person.trim())}`,
      'PUT',
      `Added ${person.trim()} to @${g}.`
    ).then(() => setPerson(''));
  };
  return html`<p class="meta">
      A group is a name for several people, like @design. Writing @design in any workspace notifies everyone in it who
      can see that channel. Agents are never woken by a group.
    </p>
    <form class="panel stack" onSubmit=${add}>
      <h2>Add someone to a group</h2>
      <div class="field">
        <label for="grp-name">Group</label>
        <input
          id="grp-name"
          maxlength="33"
          placeholder="design"
          list="grp-names"
          value=${group}
          onInput=${(e) => setGroup(e.currentTarget.value)}
        />
        <datalist id="grp-names">${(data?.groups ?? []).map((x) => html`<option value=${x.name} />`)}</datalist>
        <p class="hint">A new name makes a new group: 2 to 32 lowercase letters, digits, - or _.</p>
      </div>
      <div class="field">
        <label for="grp-person">Username</label>
        <input id="grp-person" placeholder="ana" value=${person} onInput=${(e) => setPerson(e.currentTarget.value)} />
      </div>
      <div class="pg-actions">
        <button class="btn primary" disabled=${!!action.busy || !g || !person.trim()}>Add</button>
      </div>
      <${ActionStatus} action=${action} />
    </form>
    <section class="panel">
      <h2>Groups${data?.groups.length ? ` (${data.groups.length})` : ''}</h2>
      ${!data
        ? html`<p class="hint">Loading…</p>`
        : !data.groups.length
          ? html`<p class="hint">No groups yet.</p>`
          : data.groups.map(
              (x) =>
                html`<div class="stack" key=${x.name}>
                  <div class="row-btns">
                    <strong class="grow">@${x.name}</strong>
                    <button
                      type="button"
                      class="btn small danger"
                      disabled=${!!action.busy}
                      onClick=${async () => {
                        if (!(await uiConfirm(`Delete @${x.name}? Its members stay; the name stops notifying them.`)))
                          return;
                        void call(`api/groups/${encodeURIComponent(x.name)}`, 'DELETE', `Deleted @${x.name}.`);
                      }}
                    >
                      Delete group
                    </button>
                  </div>
                  <ul class="ch-members">
                    ${(x.members ?? []).map(
                      (u) =>
                        html`<li key=${u}>
                          <span class="grow">${u}</span>
                          <button
                            type="button"
                            class="linkish small"
                            aria-label=${`Remove ${u} from @${x.name}`}
                            disabled=${!!action.busy}
                            onClick=${() =>
                              call(
                                `api/groups/${encodeURIComponent(x.name)}/members/${encodeURIComponent(u)}`,
                                'DELETE',
                                `Removed ${u} from @${x.name}.`
                              )}
                          >
                            Remove
                          </button>
                        </li>`
                    )}
                  </ul>
                </div>`
            )}
    </section>`;
}

/** Pro: email for mentions while away. Shows nothing where the build has no email (Community Edition). */
function MailMe() {
  const [m] = useApi('api/mail/me');
  const [v, setV] = useState(null);
  const action = usePageAction();
  if (!m || m.error || !m.available) return null;
  const cur = v ?? { email: m.email, enabled: m.enabled };
  const save = (e) => {
    e.preventDefault();
    action.run('Saving…', async () => {
      const r = await actionRequest('api/mail/me', { method: 'PUT', body: cur }, 'Try saving again.');
      setV({ email: r.json.data.email, enabled: r.json.data.enabled });
      return cur.enabled ? 'Saved. Mentions you miss will be emailed.' : 'Saved.';
    });
  };
  return html`<form class="panel stack" onSubmit=${save}>
    <h2>Email</h2>
    <p class="hint">
      When ConclaveHub is closed on all your devices, mentions you have not read after 10 minutes are emailed to you,
      several at once in one email.
    </p>
    ${!m.ready && html`<p class="hint">An admin has not set up the email server yet, so nothing is sent.</p>`}
    <div class="field">
      <label for="mail-me">Your email address</label>
      <input
        id="mail-me"
        type="email"
        maxlength="320"
        autocomplete="email"
        value=${cur.email}
        onInput=${(e) => setV({ ...cur, email: e.currentTarget.value })}
      />
    </div>
    <label class="radio"
      ><input
        type="checkbox"
        checked=${cur.enabled}
        onChange=${(e) => setV({ ...cur, enabled: e.currentTarget.checked })}
      />
      Email me mentions while I'm away</label
    >
    <div class="pg-actions">
      <button class="btn primary" disabled=${!!action.busy || (cur.enabled && !cur.email.trim())}>Save</button>
    </div>
    <${ActionStatus} action=${action} />
  </form>`;
}

const SMTP0 = { host: '', port: 587, security: 'starttls', username: '', password: '', from: '', siteUrl: '' };

/** Pro, admin: the SMTP server mention emails go out through. */
function MailServerSettings() {
  const [d] = useApi('api/mail/smtp');
  const [v, setV] = useState(null);
  const action = usePageAction();
  if (!d || d.error) return html`<${LoadStatus} value=${d} />`;
  const cur = v ?? { ...SMTP0, siteUrl: new URL(BASE, location.origin).href, ...(d ?? {}), password: '' };
  const set = (k, num) => (e) => setV({ ...cur, [k]: num ? Number(e.currentTarget.value) : e.currentTarget.value });
  const body = () => {
    const { hasPassword, last, ...rest } = cur;
    return rest;
  };
  const save = (e) => {
    e.preventDefault();
    action.run('Saving…', async () => {
      await actionRequest('api/mail/smtp', { method: 'PUT', body: body() }, 'Try saving again.');
      setV({ ...cur, password: '', hasPassword: cur.hasPassword || !!cur.password });
      return 'Saved.';
    });
  };
  const test = () =>
    action.run('Sending…', async () => {
      const r = await actionRequest('api/mail/test', { method: 'POST' }, 'Check the settings.');
      return `Sent a test email to ${r.json.data.to}.`;
    });
  const last = d?.last;
  const field = (id, label, input, hint) =>
    html`<div class="field">
      <label for=${id}>${label}</label>${input}${hint && html`<p class="hint">${hint}</p>`}
    </div>`;
  return html`<p class="meta">
      People who turn it on in Notifications get mentions they missed by email, through this server.
    </p>
    <form class="panel stack" onSubmit=${save}>
      <h2>Email server (SMTP)</h2>
      <div class="pg-form-grid">
        ${field(
          'smtp-host',
          'Server',
          html`<input id="smtp-host" placeholder="smtp.example.com" value=${cur.host} onInput=${set('host')} />`
        )}
        ${field(
          'smtp-port',
          'Port',
          html`<input
            id="smtp-port"
            type="number"
            min="1"
            max="65535"
            value=${cur.port}
            onInput=${set('port', true)}
          />`
        )}
        ${field(
          'smtp-sec',
          'Security',
          html`<select id="smtp-sec" value=${cur.security} onChange=${set('security')}>
            <option value="starttls">STARTTLS (usually port 587)</option>
            <option value="tls">TLS (usually port 465)</option>
            <option value="none">None (only for a server on this machine)</option>
          </select>`
        )}
        ${field(
          'smtp-from',
          'Send from',
          html`<input
            id="smtp-from"
            type="email"
            placeholder="conclavehub@example.com"
            value=${cur.from}
            onInput=${set('from')}
          />`
        )}
        ${field(
          'smtp-user',
          'Username',
          html`<input id="smtp-user" autocomplete="off" value=${cur.username} onInput=${set('username')} />`,
          'Leave empty if the server needs no login.'
        )}
        ${field(
          'smtp-pass',
          'Password',
          html`<input
            id="smtp-pass"
            type="password"
            autocomplete="new-password"
            placeholder=${cur.hasPassword ? 'Saved (type to replace)' : ''}
            value=${cur.password}
            onInput=${set('password')}
          />`,
          'Stored encrypted. Only sent over TLS or STARTTLS.'
        )}
        <div class="field pg-col-full">
          <label for="smtp-site">ConclaveHub address</label>
          <input id="smtp-site" type="url" value=${cur.siteUrl} onInput=${set('siteUrl')} />
          <p class="hint">Links in emails open this address.</p>
        </div>
      </div>
      <div class="pg-actions">
        <button class="btn primary" disabled=${!!action.busy || !cur.host.trim() || !cur.from.trim()}>Save</button>
        <button type="button" class="btn" disabled=${!!action.busy || !d} onClick=${test}>Send a test email</button>
      </div>
      <${ActionStatus} action=${action} />
      ${last &&
      html`<p class="hint">
        Last mention email ${new Date(last.at).toLocaleString()}: ${last.ok ? 'sent' : 'failed: ' + last.error}
      </p>`}
    </form>`;
}

function NotifySettings() {
  const [p] = useApi('api/me/prefs');
  const [v, setV] = useState(null);
  const [kw, setKw] = useState('');
  const action = usePageAction();
  const [perm, setPerm] = useState(() => ('Notification' in window ? Notification.permission : 'unsupported'));
  if (!p || p.error) return html`<${LoadStatus} value=${p} />`;
  const n = v ?? { ...NOTIFY0, ...p.notify };
  const save = (next) =>
    action.run('Saving…', async () => {
      const saved = await actionRequest('api/me/notify', { method: 'PUT', body: next }, 'Try saving again.');
      setV(saved.json.data);
      void refreshNotifyPrefs();
      return 'Saved. Your notification preferences apply on every device.';
    });
  const w = kw.trim();
  const canAdd =
    w.length >= 2 && n.keywords.length < 20 && !n.keywords.some((k) => k.toLowerCase() === w.toLowerCase());
  const addKw = async (e) => {
    e.preventDefault();
    if (canAdd && (await save({ ...n, keywords: [...n.keywords, w] }))) setKw('');
  };
  const levels = { all: 'Every new message', mentions: 'Mentions, direct messages and keywords', none: 'Nothing' };
  const own = Object.entries(n.channels);
  return html`<p class="meta">
      These follow you on every device. Do not disturb (your status menu) silences everything.
    </p>
    <section class="panel">
      <h2>Desktop notifications on this device</h2>
      ${perm === 'granted'
        ? html`<p>Allowed in this browser.</p>`
        : perm === 'denied'
          ? html`<p class="hint">
              Blocked in this browser. Allow notifications for this site in the browser's site settings.
            </p>`
          : perm === 'unsupported'
            ? html`<p class="hint">This browser cannot show notifications.</p>`
            : html`<button class="btn primary" onClick=${async () => setPerm(await Notification.requestPermission())}>
                Allow desktop notifications
              </button>`}
    </section>
    <${MailMe} />
    <fieldset class="panel stack" disabled=${!!action.busy}>
      <legend>Notify me about</legend>
      ${Object.entries(levels).map(
        ([k, l]) =>
          html`<label class="radio" key=${k}
            ><input
              type="radio"
              name="nt-level"
              checked=${n.desktop === k}
              onChange=${() => save({ ...n, desktop: k })}
            />${l}</label
          >`
      )}
      <label class="check"
        ><input
          type="checkbox"
          checked=${n.sound}
          onChange=${(e) => save({ ...n, sound: e.currentTarget.checked })}
        />Play a sound</label
      >
    </fieldset>
    <section class="panel">
      <h2>Keywords</h2>
      <p class="hint">
        A message with one of these words notifies you like a mention (any case, whole word). Add 2–40 characters per
        keyword, up to 20 keywords.
      </p>
      <form class="pg-actions field" onSubmit=${addKw}>
        <label class="sr-only" for="nt-kw">New keyword</label>
        <input
          id="nt-kw"
          maxlength="40"
          disabled=${!!action.busy}
          value=${kw}
          placeholder="deploy"
          onInput=${(e) => setKw(e.currentTarget.value)}
        />
        <button class="btn" disabled=${!!action.busy || !canAdd}>Add</button>
      </form>
      <ul class="chips">
        ${n.keywords.map(
          (w) =>
            html`<li key=${w}>
              ${w}
              <button
                type="button"
                class="linkish small"
                disabled=${!!action.busy}
                aria-label=${'Remove ' + w}
                onClick=${() => save({ ...n, keywords: n.keywords.filter((x) => x !== w) })}
              >
                ×
              </button>
            </li>`
        )}
      </ul>
    </section>
    ${own.length > 0 &&
    html`<h2>Channels with their own setting</h2>
      <ul class="plain">
        ${own.map(
          ([k, lv]) =>
            html`<li key=${k}>
              ${k.replace(':', ' · ')}: ${levels[lv]}
              <button
                type="button"
                class="linkish small"
                disabled=${!!action.busy}
                onClick=${() => {
                  const channels = { ...n.channels };
                  delete channels[k];
                  save({ ...n, channels });
                }}
              >
                Use default
              </button>
            </li>`
        )}
      </ul>`}
    <${ActionStatus} action=${action} />`;
}

function RemoteAccess() {
  const [t] = useApi('api/tunnel/status');
  const [copied, setCopied] = useState(false);
  if (!t || t.error) return html`<${LoadStatus} value=${t} />`;
  const localUrl = location.origin;
  const copyUrl = async (url) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* ignore */
    }
  };
  return html`<div class="stack">
    <section class="pg-box stack" aria-labelledby="ra-status-h">
      <div class="pg-row-between">
        <div>
          <h2 id="ra-status-h">Current Remote Access Status</h2>
          <p class="meta">
            Remote access lets you open this ConclaveHub workspace from your phone, tablet, or laptop outside your local
            machine without opening router ports.
          </p>
        </div>
        <span class=${'badge' + (t.running ? '' : ' warn')}>${t.running ? 'Tunnel live' : 'Local only'}</span>
      </div>
      <div class="pg-form-grid">
        <div class="panel stack">
          <strong>Public Tunnel</strong>
          ${t.running && t.url
            ? html`<div class="code-copy-box">
                <code>${t.url}</code>
                <button type="button" class="btn small" onClick=${() => copyUrl(t.url)}>
                  ${copied ? 'Copied' : 'Copy'}
                </button>
              </div>`
            : html`<p class="meta">Off — ConclaveHub is only reachable at <code>${localUrl}</code>.</p>`}
        </div>
        <div class="panel stack">
          <strong>Login Protection</strong>
          <p class="meta">
            ${t.loginConfigured
              ? 'Password login is active. Visitors must sign in before viewing workspaces.'
              : 'No password set yet. Always enable login protection before exposing ConclaveHub remotely.'}
          </p>
        </div>
      </div>
    </section>

    <div class="pg-grid-3">
      <section class="pg-box stack">
        <h2>1. Local Wi-Fi (LAN)</h2>
        <p class="hint">
          Open ConclaveHub from your phone or tablet on the same Wi-Fi using this computer's LAN IP and port. Free, zero
          latency, works offline.
        </p>
        <div class="code-copy-box"><code>${localUrl}</code></div>
      </section>
      <section class="pg-box stack">
        <h2>2. Cloudflare Tunnel / Tailscale</h2>
        <p class="hint">
          Expose your home or campus PC behind NAT/firewall over outbound HTTPS with zero open firewall ports. Works as
          long as this PC stays powered on.
        </p>
        <div class="code-copy-box"><code>cloudflared tunnel --url ${localUrl}</code></div>
      </section>
      <section class="pg-box stack">
        <h2>3. ConclaveHub Cloud Host (24/7)</h2>
        <p class="hint">
          Always online 24/7 even when your PC sleeps or shuts down. Instant HTTPS URL + Zero-VPN relay + mobile push
          out of the box.
        </p>
        <div class="pg-actions">
          <a
            class="btn small primary"
            href="https://conclavehub.com/#pricing"
            target="_blank"
            rel="noopener noreferrer"
          >
            Explore Cloud Host ↗
          </a>
        </div>
      </section>
    </div>
  </div>`;
}

function Backups() {
  const [b, reload] = useApi('api/config-backups');
  const [s3, reloadS3] = useApi('api/config-backups/s3');
  const action = usePageAction();
  if (!b || b.error) return html`<${LoadStatus} value=${b} />`;
  const now = () =>
    action.run('Backing up…', async () => {
      const r = await actionRequest('api/config-backups', { method: 'POST', body: {} }, 'Try backing up again.');
      await reload();
      return r.json.data.status === 'empty'
        ? 'There are no settings files to back up yet.'
        : 'Backed up. The new copy appears below.';
    });
  const uploadS3 = () =>
    action.run('Encrypting and uploading to S3…', async () => {
      const r = await actionRequest('api/config-backups/s3/upload', { method: 'POST', body: {} }, 'S3 upload failed.');
      await reloadS3();
      return `Uploaded ${r.json?.data?.key ?? 'backup'} (${r.json?.data?.fileCount ?? 0} files).`;
    });
  const restore = async (id, date) => {
    if (!(await uiConfirm(`Restore the settings from ${date}? A copy of the current ones is taken first.`))) return;
    void action.run('Restoring…', async () => {
      await actionRequest(
        `api/config-backups/${enc(id)}/restore`,
        { method: 'POST', body: {} },
        'Review the backup and try again.'
      );
      await reload();
      return `Restored the backup from ${date}. The previous settings were backed up first.`;
    });
  };
  return html`<p class="meta">
      Settings are copied to ${b.dir} when they change. Keeps ${b.settings.keepCount} copies, ${b.settings.keepDays}
      days.
    </p>
    <div class="pg-actions">
      <button class="btn small primary" disabled=${!!action.busy} onClick=${now}>Back up now</button>
      ${s3?.data?.configured &&
      html`<button class="btn small" disabled=${!!action.busy} onClick=${uploadS3}>
        Upload encrypted to S3 (${s3.data.objects?.length ?? 0})
      </button>`}
    </div>
    <${ActionStatus} action=${action} />
    ${!b.backups.length &&
    html`<p class="pg-none">No backups yet. Use Back up now to save a copy of your settings.</p>`}
    <ul class="list grid2">
      ${b.backups.slice(0, 20).map((x) => {
        const date = new Date(x.createdAt).toLocaleString();
        return html`<li key=${x.id} class="panel">
          <span class="grow"
            >${date}<span class="meta block">${x.reason} · ${x.files.map((f) => f.name).join(', ')}</span></span
          >
          <div class="pg-actions">
            <button
              class="btn small"
              disabled=${!!action.busy}
              aria-label=${'Restore ' + date}
              onClick=${() => restore(x.id, date)}
            >
              Restore
            </button>
          </div>
        </li>`;
      })}
    </ul>`;
}

/** The banner every person sees under the header (admin only); each person can close it on their device. */
function AnnouncementSettings({ me }) {
  const [cur, reload] = useApi('api/announcement');
  const [text, setText] = useState(null);
  const action = usePageAction();
  const value = text ?? cur?.text ?? '';
  const save = (t) =>
    action.run('Saving…', async () => {
      await actionRequest('api/announcement', { method: 'PUT', body: { text: t } }, 'Try saving again.');
      await reload();
      setText(null);
      return t.trim() ? 'Shown to everyone. Reload a page to see it.' : 'Removed.';
    });
  if (me?.role && me.role !== 'admin') return html`<p class="hint">Only an admin can set the announcement.</p>`;
  if (!cur || cur.error) return html`<${LoadStatus} value=${cur} />`;
  return html`<form
    class="panel"
    onSubmit=${(e) => {
      e.preventDefault();
      save(value);
    }}
  >
    <div class="field">
      <label for="ann-text"><strong>Announcement banner</strong></label>
      <p id="ann-hint" class="hint">
        One line under the header for everyone, for example planned downtime. Empty removes it.
      </p>
      <input
        id="ann-text"
        aria-describedby="ann-hint"
        maxlength="300"
        disabled=${!!action.busy}
        value=${value}
        onInput=${(e) => setText(e.currentTarget.value)}
      />
    </div>
    <div class="pg-actions">
      <button class="btn primary" disabled=${!!action.busy}>${action.busy || 'Save'}</button>
      ${cur?.text &&
      html`<button type="button" class="btn" disabled=${!!action.busy} onClick=${() => save('')}>Remove</button>`}
    </div>
    <${ActionStatus} action=${action} />
  </form>`;
}

const LICENSE_COMPARISON_ROWS = [
  [
    'Hosting & Availability',
    'Self-hosted on your PC',
    'Self-hosted (VPS / Proxmox / server)',
    'Managed 24/7 Cloud Host',
  ],
  ['Runs while your PC is off', 'No (sleeps with PC)', 'Depends on your server', 'Yes · 24/7 Always On'],
  ['Users & RBAC', '1 owner', '5 or 15 users · RBAC', 'Team seats · RBAC'],
  ['Coding CLIs, Worktrees, MCP & 3D Avatars', '✓ Unlimited', '✓ Unlimited', '✓ Unlimited'],
  ['SSO / OAuth2 & Audit Log Export', '—', '✓ Google, GitHub, OIDC + JSONL', '✓ Included'],
  ['Encrypted S3 / R2 Backups & Push Relay', '—', '✓ S3/R2 + Zero-VPN Relay + FCM', '✓ Auto daily snapshots + Relay'],
  ['Shared Team Skills, Policy Hooks & PA Briefs', '—', '✓ Included', '✓ Included'],
  ['Teams / Google Chat Bridges & Sandboxes', '—', '✓ Included', '✓ Included'],
  ['ConclaveHub Credits Unified Gateway', 'Optional', 'Optional', '✓ Built-in billing'],
];

function renderCompareCell(val) {
  if (val === '—') return html`<span class="license-dash">—</span>`;
  if (val.startsWith('✓ ')) return html`<span class="license-check">✓</span> ${val.slice(2)}`;
  return val;
}

function LicenseSettings() {
  return html`<div class="stack">
    <section class="license-hero" aria-labelledby="lic-h">
      <div class="stack" style="gap:6px;max-width:600px">
        <span class="license-pill">Community Edition · Active</span>
        <h2 id="lic-h" style="margin:4px 0 0;font-size:22px">Free forever for solo builders</h2>
        <p class="meta" style="margin:0">
          You are running <strong>ConclaveHub Community Edition (AGPL-3.0)</strong> — unlimited agents, workspaces,
          worktrees, MCP tools, and 3D avatars on your own machine (1 owner).
        </p>
      </div>
      <div class="pg-actions">
        <a class="btn primary" href="https://conclavehub.com/#pricing" target="_blank" rel="noopener noreferrer">
          Compare Pro & Cloud Host ↗
        </a>
      </div>
    </section>

    <div class="pg-grid-2">
      <section class="license-tier" aria-labelledby="lic-pro-h">
        <div class="pg-row-between">
          <h3 id="lic-pro-h" style="margin:0">ConclaveHub Pro (Self-Hosted)</h3>
          <span class="badge">For teams</span>
        </div>
        <div class="license-price">Self-hosted <small>· 5 or 15 users</small></div>
        <p class="hint">Run on your own VPS, garage server, or Proxmox node with full enterprise controls.</p>
        <ul class="license-perks">
          <li><span>Multi-user RBAC, Admin / Member / Viewer roles & per-seat spend caps</span></li>
          <li><span>SSO / OAuth2 (Google, GitHub, OIDC) & Admin Audit Log JSONL export</span></li>
          <li><span>Zero-VPN TLS Relay & Firebase Android Push Notifications</span></li>
          <li><span>Encrypted S3 / Cloudflare R2 automatic config & memory backups</span></li>
          <li><span>Org-wide Shared Skills Library, Policy Hooks & Scheduled PA Briefs</span></li>
          <li><span>Microsoft Teams & Google Chat enterprise gateways + Cloud Sandboxes</span></li>
        </ul>
        <div class="pg-actions">
          <a class="btn" href="https://conclavehub.com/#pricing" target="_blank" rel="noopener noreferrer">
            Get ConclaveHub Pro License ↗
          </a>
        </div>
      </section>

      <section class="license-tier featured" aria-labelledby="lic-cloud-h">
        <div class="pg-row-between">
          <h3 id="lic-cloud-h" style="margin:0">ConclaveHub Cloud Host</h3>
          <span class="license-pill">Recommended · 24/7</span>
        </div>
        <div class="license-price">Always On <small>· Zero setup, managed cloud</small></div>
        <p class="hint">
          Self-hosting stops when your laptop sleeps or shuts down. Cloud Host keeps your agents, automations, and
          Telegram/Slack bridges running 24/7.
        </p>
        <ul class="license-perks">
          <li>
            <span
              ><strong>24/7 always-on host</strong> — cron jobs, heartbeats & replies run even while your PC is
              off</span
            >
          </li>
          <li><span>Instant HTTPS workspace accessible from phone, tablet & desktop anywhere</span></li>
          <li><span>Everything in ConclaveHub Pro included (RBAC, SSO, Relay, S3 backups)</span></li>
          <li><span>Prepaid ConclaveHub Credits gateway for Claude, GPT, Gemini & DeepSeek</span></li>
          <li><span>Automatic zero-downtime updates & encrypted daily snapshots</span></li>
        </ul>
        <div class="pg-actions">
          <a class="btn primary" href="https://conclavehub.com/#pricing" target="_blank" rel="noopener noreferrer">
            Launch 24/7 Cloud Host ↗
          </a>
        </div>
      </section>
    </div>

    <section class="pg-box stack" aria-labelledby="lic-cmp-h">
      <div class="pg-row-between">
        <div>
          <h3 id="lic-cmp-h" style="margin:0">Compare Plans Side by Side</h3>
          <p class="meta" style="margin:4px 0 0">
            See what stays free in Community Edition vs what unlocks with ConclaveHub Pro and 24/7 Cloud Host.
          </p>
        </div>
      </div>
      <div class="license-compare-wrap">
        <table class="license-compare">
          <thead>
            <tr>
              <th scope="col">Feature</th>
              <th scope="col">Community (Current)</th>
              <th scope="col">ConclaveHub Pro</th>
              <th scope="col" class="col-featured">Cloud Host (24/7)</th>
            </tr>
          </thead>
          <tbody>
            ${LICENSE_COMPARISON_ROWS.map(
              ([feat, ce, pro, cloud]) =>
                html`<tr key=${feat}>
                  <th scope="row">${feat}</th>
                  <td>${renderCompareCell(ce)}</td>
                  <td>${renderCompareCell(pro)}</td>
                  <td class="col-featured">${renderCompareCell(cloud)}</td>
                </tr>`
            )}
          </tbody>
        </table>
      </div>
    </section>
  </div>`;
}

function AuditLogSettings() {
  const [res, reload] = useApi('api/admin/audit?limit=100');
  const rows = res?.data;
  return html`
    <section class="pg-box" aria-labelledby="aud-h">
      <div class="pg-row-between">
        <h2 id="aud-h">Admin audit log</h2>
        <div class="pg-actions">
          <button class="btn small" onClick=${reload}>Refresh</button>
          <a class="btn small primary" href=${BASE + 'api/admin/audit?limit=1000&format=jsonl'} download>
            Download JSONL
          </a>
        </div>
      </div>
      ${res?.error
        ? html`<p class="err">${res.error}</p>`
        : !rows
          ? html`<p class="hint">Loading audit entries…</p>`
          : !rows.length
            ? html`<p class="pg-none">No admin audit entries recorded yet.</p>`
            : html`<ul class="list">
                ${rows
                  .slice()
                  .reverse()
                  .map(
                    (e, i) =>
                      html`<li key=${`${e.ts}-${i}`} class="panel">
                        <span class="grow">
                          <strong>${e.action}</strong> ${e.target ? `→ ${e.target}` : ''}
                          <span class="meta block">by ${e.admin} · ${new Date(e.ts).toLocaleString()}</span>
                        </span>
                      </li>`
                  )}
              </ul>`}
    </section>
  `;
}

const SETTINGS_GROUPS = [
  ['You', ['Your profile', 'Appearance', 'Notifications']],
  ['AI & Agents', ['Coding CLIs', 'Model Providers', 'MCP & IDEs', 'Automations', 'Voice']],
  ['Connections', ['Computers', 'Remote access', 'Messaging apps']],
  ['Workspace', ['Announcement', 'Custom emoji', 'Users', 'Groups', 'Email server']],
  ['Security & Privacy', ['Safety', 'Privacy', 'Backups', 'Audit log']],
  ['System', ['License', 'System health', 'Setup']],
];

/** Old tab names still in links and bookmarks. */
const SETTINGS_TAB_ALIASES = {
  'AI Engines': 'Coding CLIs',
  Models: 'Model Providers',
  Channels: 'Messaging apps',
};

/** 24x24 line icons, one per tab; a Pro tab brings its own through PRO_SETTINGS_ICONS. */
const SETTINGS_ICONS = {
  'Your profile': 'M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8',
  Appearance: 'M12 3a9 9 0 1 0 0 18zM12 3a9 9 0 0 1 0 18',
  Notifications: 'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 0 1-3.4 0',
  'Coding CLIs': 'M4 17l6-6-6-6M12 19h8',
  'Model Providers': 'M12 2l9 5v10l-9 5-9-5V7zM3 7l9 5 9-5M12 12v10',
  'MCP & IDEs': 'M9 2v6M15 2v6M6 8h12v3a6 6 0 0 1-12 0zM12 17v5',
  Automations: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20M12 6v6l4 2',
  Voice: 'M12 15a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v7a3 3 0 0 0 3 3M19 11a7 7 0 0 1-14 0M12 18v4',
  Computers: 'M3 4h18v12H3zM8 20h8M12 16v4',
  'Remote access': 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20M2 12h20M12 2c6 6 6 14 0 20M12 2c-6 6-6 14 0 20',
  'Messaging apps': 'M21 11.5a8.5 8.5 0 0 1-12.3 7.6L3 21l1.9-5.7A8.5 8.5 0 1 1 21 11.5',
  Announcement: 'M3 11l15-6v14L3 13zM7 14.5V19a2 2 0 0 0 4 0v-3M21 10v4',
  'Custom emoji': 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20M8 14s1.5 2 4 2 4-2 4-2M9 9h.01M15 9h.01',
  Users: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M19 8v6M22 11h-6',
  Groups:
    'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75',
  'Email server': 'M3 5h18v14H3zM3 6l9 7 9-7',
  Safety: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10M9 12l2 2 4-4',
  Privacy: 'M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4',
  Backups: 'M3 4h18v5H3zM5 9v11h14V9M10 13h4',
  'Audit log': 'M14 2H6v20h12V6zM14 2v4h4M9 12h6M9 16h6',
  License: 'M12 15a6 6 0 1 0 0-12 6 6 0 0 0 0 12M8.5 14L7 22l5-3 5 3-1.5-8',
  'System health': 'M22 12h-4l-3 9L9 3l-3 9H2',
  Setup: 'M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5',
};
const SETTINGS_ICON_FALLBACK = 'M12 2l9 5v10l-9 5-9-5V7z';

const SETTINGS_LEADS = {
  'Your profile': 'Your name, avatar and what agents should know about you.',
  Appearance: 'Theme, text size and avatar style on this device.',
  Notifications: 'What reaches you, and where.',
  'Coding CLIs': 'The coding agents installed on this computer. Subscriptions and API keys are under Model Providers.',
  'Model Providers':
    'CLI subscriptions, direct API keys (Anthropic, OpenAI, ConclaveHub Credits), free cloud APIs, and local model servers.',
  'MCP & IDEs': 'Connect remote MCP tool servers, sync across installed CLIs, and link external IDEs.',
  Automations: 'Recurring cron jobs, proactive heartbeat checks, PA briefs, and lifecycle hooks.',
  Voice: 'Dictate messages, and choose the service that turns speech into text.',
  Computers: 'The computers your agents can run on.',
  'Remote access': 'How to reach your ConclaveHub workspace securely from mobile, tablet, or outside your local Wi-Fi.',
  'Messaging apps': 'Talk to your agents from Telegram, Discord, Slack, WhatsApp, Matrix, or webhooks.',
  Announcement: 'A banner everyone sees at the top of the app.',
  'Custom emoji': 'Your own emoji for messages and reactions.',
  Users: 'Who can sign in, and what they may do.',
  Groups: 'Mention several people at once with one name.',
  'Email server': 'The mail server that sends notifications and invitations.',
  Safety: 'Limits on what agents may do, and the emergency stop.',
  Privacy: 'What you share with us, and what stays on this computer.',
  Backups: 'Save a copy of your data, or restore one.',
  'Audit log': 'Who changed which admin setting, and when.',
  License: 'Your current edition and upgrade paths to ConclaveHub Pro and 24/7 ConclaveHub Cloud Host.',
  'System health': 'Server runtime status, one-click restart, and host dependency diagnostics.',
  Setup: 'Run the first-run setup again. Nothing is deleted; every step can be skipped.',
};

export function SettingsPage({ me, multiUser }) {
  const allGroups = [...SETTINGS_GROUPS, ...PRO_SETTINGS_GROUPS];
  const allSettings = allGroups.flatMap(([, items]) => items);
  const icons = { ...SETTINGS_ICONS, ...proPanels.PRO_SETTINGS_ICONS };
  const proTabSet = new Set(PRO_SETTINGS_TABS);
  // A non-admin (multi-user, Pro) only has their own settings; the rest are admin routes.
  const visible = allSettings.filter((t) =>
    t === 'Audit log' || t === 'Users' || t === 'Groups' || t === 'Email server'
      ? multiUser && me.role === 'admin'
      : proTabSet.has(t)
        ? me.role === 'admin'
        : me.role === 'admin' || ['Your profile', 'Appearance', 'Notifications'].includes(t)
  );
  const rawParam = new URLSearchParams(location.search).get('tab');
  const aliased = rawParam && SETTINGS_TAB_ALIASES[rawParam] ? SETTINGS_TAB_ALIASES[rawParam] : null;
  const [tab, setTab] = useQueryTab('tab', aliased || 'Your profile', visible);
  const visibleSet = new Set(visible);
  return html`<div class="pg-two pg-settings-frame">
    <${SideNav} label="Settings sections" title="Settings">
      ${allGroups.map(([heading, items]) => {
        const shown = items.filter((t) => visibleSet.has(t));
        if (!shown.length) return null;
        return html`<div class="pg-nav-group" key=${heading}>
          <div class="pg-nav-heading">${heading}</div>
          <ul class="pg-nav-list plain">
            ${shown.map(
              (t) =>
                html`<li key=${t}>
                  <button
                    class=${t === tab ? 'on' : ''}
                    aria-current=${t === tab ? 'true' : undefined}
                    onClick=${() => setTab(t)}
                  >
                    <svg class="pg-nav-ico" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
                      <path d=${icons[t] ?? SETTINGS_ICON_FALLBACK} />
                    </svg>
                    ${t}
                  </button>
                </li>`
            )}
          </ul>
        </div>`;
      })}
    <//>
    <main class="pg-main pg-settings">
      <${PageHead} title=${tab} lead=${SETTINGS_LEADS[tab] ?? PRO_SETTINGS_LEADS[tab] ?? null}>
        ${tab === 'Setup' &&
        me.role === 'admin' &&
        html`<a class="btn primary" href=${BASE + 'setup'} onClick=${link('/setup')}>Open setup</a>`}
      <//>
      <div class="field pg-section-picker">
        <label for="settings-picker">Settings section</label>
        <select id="settings-picker" data-no-dirty value=${tab} onChange=${(e) => setTab(e.currentTarget.value)}>
          ${allGroups.map(([heading, items]) => {
            const shown = items.filter((item) => visibleSet.has(item));
            return (
              shown.length > 0 &&
              html`<optgroup key=${heading} label=${heading}>
                ${shown.map((item) => html`<option key=${item} value=${item}>${item}</option>`)}
              </optgroup>`
            );
          })}
        </select>
      </div>
      ${tab === 'Your profile' && html`<${ProfileStep} me=${me} onSaved=${() => {}} />`}
      ${tab === 'Coding CLIs' && html`<${AgentsStep} />`}
      ${tab === 'Model Providers' &&
      html`<div class="stack">
        <${ModelsStep} />
        <${EmbeddingSettingsPanel} />
        <${LocalModelAdvisorPanel} />
      </div>`}
      ${tab === 'MCP & IDEs' && html`<${McpIntegrationsSettings} />`}
      ${tab === 'Automations' && html`<${CronSettings} />`} ${tab === 'Messaging apps' && html`<${ChannelsSettings} />`}
      ${tab === 'Voice' && html`<${VoiceSettings} />`} ${tab === 'Privacy' && html`<${PrivacySettings} />`}
      ${tab === 'Computers' && html`<${ComputersStep} />`} ${tab === 'Remote access' && html`<${RemoteAccess} />`}
      ${tab === 'Backups' && html`<${Backups} />`} ${tab === 'Safety' && html`<${Safety} />`}
      ${tab === 'Appearance' && html`<${Appearance} />`}
      ${tab === 'Announcement' && html`<${AnnouncementSettings} me=${me} />`}
      ${tab === 'Notifications' && html`<${NotifySettings} />`}
      ${tab === 'License' && html`<${ProLicensePanel ?? LicenseSettings} />`}
      ${tab === 'Audit log' && html`<${AuditLogSettings} />`}
      ${tab === 'Custom emoji' && html`<${CustomEmojiSettings} />`}
      ${tab === 'Users' && html`<${AdminUsersSettings} />`} ${tab === 'Groups' && html`<${GroupsSettings} />`}
      ${tab === 'Email server' && html`<${MailServerSettings} />`}
      ${tab === 'System health' && html`<${DoctorSettings} />`}
      ${tab === 'Setup' && me.role !== 'admin' && html`<p class="hint">Only an admin can open setup.</p>`}
      ${renderProSettingsTab(tab, { me, multiUser })}
    </main>
  </div>`;
}

// ------------------------------------------------------------------------------------------- Sessions

/** A plain session in a case folder, outside any agent. Agent sessions start from Agents → Goals. */
function NewSession({ onDone, onCancel }) {
  const [cases] = useApi('api/cases');
  const [clis] = useApi('api/clis');
  const [c, setC] = useState('');
  const [selected, setMode] = useState('');
  const action = usePageAction();
  const modes = (Array.isArray(clis) ? clis : []).filter((x) => x.kind === 'agent' && x.installed);
  const mode = selected || modes[0]?.id || '';
  const go = () =>
    action.run('Starting…', async () => {
      const r = await actionRequest(
        'api/quick-start',
        { method: 'POST', body: { ...(c ? { caseName: c } : {}), mode } },
        'Check the folder and coding agent, then try again.'
      );
      onDone(r.json?.data?.sessionId ?? r.json?.data?.session?.id);
    });
  return html`<section class="pg-box" aria-labelledby="ns-h">
    <h2 id="ns-h">New session</h2>
    <p class="meta">A plain session in a folder. Agent sessions start from Agents → Goals.</p>
    <div class="pg-actions">
      <select aria-label="Folder" value=${c} onChange=${(e) => setC(e.target.value)}>
        <option value="">Default folder</option>
        ${(Array.isArray(cases) ? cases : []).map(
          (x) => html`<option key=${x.name} value=${x.name}>${x.name}</option>`
        )}
      </select>
      <select aria-label="Coding agent" value=${mode} onChange=${(e) => setMode(e.target.value)}>
        ${modes.map((x) => html`<option key=${x.id} value=${x.id}>${x.name ?? x.label ?? x.id}</option>`)}
      </select>
      <button class="btn small primary" disabled=${!!action.busy || !mode} onClick=${go}>
        ${action.busy || 'Start'}
      </button>
      ${onCancel && html`<button type="button" class="btn small" onClick=${onCancel}>Cancel</button>`}
    </div>
    <${LoadStatus} error=${cases?.error} /><${LoadStatus} value=${clis} />
    ${Array.isArray(clis) &&
    !modes.length &&
    html`<p class="hint">Install a coding agent on this computer, then try again.</p>`}
    <${ActionStatus} action=${action} />
  </section>`;
}

/** Reopens a past Claude conversation in its folder (POST /api/sessions with resumeSessionId). */
async function resume(h, onDone) {
  const r = await api('api/sessions', {
    method: 'POST',
    body: { workingDir: h.workingDir, mode: 'claude', resumeSessionId: h.sessionId },
  });
  const id = r.json?.data?.session?.id ?? r.json?.session?.id;
  if (!r.ok || !id)
    return uiAlert(errorText(r, 'Did not resume.'), { title: 'Could not resume session', tone: 'danger' });
  await api(`api/sessions/${enc(id)}/interactive`, { method: 'POST', body: {} });
  onDone();
}

const sessionState = (s) =>
  !s.pid || s.paneExit ? 'stopped' : s.status === 'busy' || s.isWorking ? 'working' : 'idle';
const lastDir = (p) => (p || '').split('/').filter(Boolean).pop() || p;

/** Sessions: the live ones in their own column; the picked one's terminal, a new session, or the history. */
export function SessionsPage({ me }) {
  const [list, reload] = useApi('api/sessions');
  const [hist] = useApi('api/history/sessions');
  const [historyQuery, setHistoryQuery] = useState('');
  const history = hist?.sessions ?? [];
  const query = historyQuery.trim().toLowerCase();
  const matchingHistory = query
    ? history.filter((h) =>
        [h.lastPrompt, h.firstPrompt, h.workingDir, h.gitBranch, h.sessionId].some((part) =>
          part?.toLowerCase().includes(query)
        )
      )
    : history;
  const action = usePageAction();
  const [view, setView] = useState(null); // session id, 'new' or 'history'
  const [layout, setLayout] = useState('Single');
  const [armedClose, setArmedClose] = useState(null);
  useEffect(() => {
    const t = setInterval(reload, 5000);
    return () => clearInterval(t);
  }, []);
  const sessions = Array.isArray(list) ? list : [];
  const open = view === 'new' || view === 'history' ? null : (sessions.find((x) => x.id === view) ?? sessions[0]);
  const count = layout === 'Grid' ? 4 : layout === 'Split' ? 2 : 1;
  const visible = open ? [open, ...sessions.filter((s) => s.id !== open.id)].slice(0, count) : [];
  const panes = sessions.filter((s) => visible.includes(s));
  const select = (next) => {
    setArmedClose(null);
    setView(next);
  };
  const close = (s) => {
    if (armedClose !== s.id) return setArmedClose(s.id);
    setArmedClose(null);
    return action.run('Closing…', async () => {
      await actionRequest(
        `api/sessions/${enc(s.id)}`,
        { method: 'DELETE' },
        'Check that the session is still open and try again.'
      );
      setView(null);
      await reload();
      return 'Session closed.';
    });
  };
  const interrupt = (s) =>
    action.run('Interrupting…', async () => {
      await actionRequest(
        `api/sessions/${enc(s.id)}/input`,
        { method: 'POST', body: { input: s.mode === 'shell' ? '\x03' : '\x1b' } },
        'Check the terminal and try again.'
      );
      return 'Interrupt sent. Check the terminal.';
    });
  const restart = (s) =>
    action.run('Restarting…', async () => {
      await actionRequest(
        `api/sessions/${enc(s.id)}/${s.mode === 'shell' ? 'shell' : 'interactive'}`,
        { method: 'POST', body: s.mode === 'shell' ? undefined : { clearBreaker: true } },
        'Check the terminal and try again.'
      );
      await reload();
      return 'Restart requested. Check the terminal.';
    });
  // No list column until there is something to list: an empty column was wasted width.
  return html`<div class=${'pg-two pg-sessions' + (sessions.length ? '' : ' no-side')}>
    <${SideNav} label="Sessions" title="Sessions">
      <ul class="pg-nav-list">
        ${sessions.map(
          (s) =>
            html`<li key=${s.id}>
              <button
                class=${open?.id === s.id ? 'on' : ''}
                aria-current=${open?.id === s.id ? 'true' : undefined}
                onClick=${() => select(s.id)}
              >
                <span class=${'dot st-' + sessionState(s)} aria-hidden="true"></span>
                <span class="grow"
                  ><span class="name">${s.name || s.id}</span
                  ><span class="sub">${s.mode} · ${lastDir(s.workingDir)} · ${sessionState(s)}</span></span
                >
              </button>
            </li>`
        )}
      </ul>
    <//>
    <main class="pg-main">
      <header class="pg-term-head">
        <${PageHead}
          title=${open ? open.name || open.id : 'Sessions'}
          lead=${open && `${open.mode} · ${open.workingDir} · ${sessionState(open)}`}
        >
          <div class="pg-actions" role="group" aria-label="Session controls">
            <button class="btn small primary" onClick=${() => select('new')}>New session</button>
            <button class="btn small" aria-pressed=${view === 'history'} onClick=${() => select('history')}>
              History
            </button>
            <a class="btn small" href=${BASE + 'index.html'}>Classic view</a>
          </div>
        <//>
        ${sessions.length > 0 &&
        html`<label class="pg-term-picker field">
          <span>Active session</span>
          <select data-no-dirty value=${open?.id ?? ''} onChange=${(e) => select(e.currentTarget.value)}>
            ${!open && html`<option value="" disabled>Choose a session</option>`}
            ${sessions.map(
              (s) => html`<option key=${s.id} value=${s.id}>${s.name || s.id} · ${sessionState(s)}</option>`
            )}
          </select>
        </label>`}
        ${open &&
        html`<div class="pg-actions pg-term-controls" role="group" aria-label="Terminal controls">
          <div class="pg-actions" role="group" aria-label="Terminal layout">
            ${['Single', 'Split', 'Grid'].map(
              (item) =>
                html`<button
                  key=${item}
                  class="btn small"
                  aria-pressed=${item === layout}
                  disabled=${item !== 'Single' && sessions.length < 2}
                  onClick=${() => setLayout(item)}
                >
                  ${item}
                </button>`
            )}
          </div>
          <button class="btn small" disabled=${!!action.busy} onClick=${() => interrupt(open)}>Interrupt</button>
          ${sessionState(open) === 'stopped' &&
          html`<button class="btn small" disabled=${!!action.busy} onClick=${() => restart(open)}>Restart</button>`}
          <button class="btn small" disabled=${!!action.busy} onClick=${() => close(open)}>
            ${armedClose === open.id ? 'Confirm close?' : 'Close'}
          </button>
        </div>`}
        ${open && html`<${SessionCollabBar} sessionId=${open.id} me=${me} />`}
      </header>
      <${LoadStatus} value=${list} />
      <${ActionStatus} action=${action} />
      ${view === 'new' &&
      html`<${NewSession}
        onCancel=${() => setView(null)}
        onDone=${(id) => {
          setView(id ?? null);
          reload();
        }}
      />`}
      ${view === 'history' &&
      html`<section class="pg-sec" aria-labelledby="session-history">
        <h2 id="session-history">History</h2>
        <${LoadStatus} value=${hist} />
        ${hist &&
        !hist.error &&
        (history.length
          ? html`<${ListSearch}
                label="Filter session history"
                value=${historyQuery}
                onInput=${(e) => setHistoryQuery(e.currentTarget.value)}
              />
              ${!matchingHistory.length
                ? html`<p class="pg-none" role="status">No conversations match your search.</p>`
                : html`<ul class="list pg-session-history">
                    ${matchingHistory.slice(0, 30).map((h) => {
                      const title = h.lastPrompt || h.firstPrompt || h.sessionId;
                      const location = h.workingDir + (h.gitBranch ? ` · ${h.gitBranch}` : '');
                      return html`<li key=${h.sessionId} class="row">
                        <span class="grow">
                          <span class="name" title=${title}>${title}</span>
                          <span class="meta block" title=${location}>${location}</span>
                        </span>
                        <span class="meta">${ago(Date.parse(h.lastModified))}</span>
                        <button
                          class="btn small"
                          disabled=${!!action.busy}
                          onClick=${() =>
                            action.run('Resuming…', async () => {
                              const r = await actionRequest(
                                'api/sessions',
                                {
                                  method: 'POST',
                                  body: { workingDir: h.workingDir, mode: 'claude', resumeSessionId: h.sessionId },
                                },
                                'Check the folder and try again.'
                              );
                              const id = r.json?.data?.session?.id ?? r.json?.session?.id;
                              if (!id) throw new Error('Did not resume.');
                              await actionRequest(
                                `api/sessions/${enc(id)}/interactive`,
                                { method: 'POST', body: {} },
                                'Check the terminal and try again.'
                              );
                              setView(id);
                              await reload();
                              return 'Session resumed.';
                            })}
                        >
                          Resume
                        </button>
                      </li>`;
                    })}
                  </ul>`}`
          : html`<${Empty} title="No earlier conversations">Past Claude conversations appear here.<//>`)}
      </section>`}
      ${open &&
      html`<div class=${`pg-term-box${panes.length > 1 ? ' multi' : ''}`}>
        ${panes.map(
          (s) =>
            html`<section key=${s.id} class="pg-term-pane">
              ${panes.length > 1 &&
              html`<button class="pg-term-pane-label" aria-pressed=${s.id === open.id} onClick=${() => select(s.id)}>
                ${s.name || s.id}
              </button>`}
              <iframe
                class="term-frame"
                title=${`Terminal of ${s.name || s.id}`}
                src=${BASE + 'session/' + enc(s.id) + '?embed=terminal'}
              ></iframe>
            </section>`
        )}
      </div>`}
      ${!open &&
      view !== 'new' &&
      view !== 'history' &&
      list &&
      !list.error &&
      html`<${Empty} title="No session is running">
        Start a plain session in a folder, or give an agent a goal from Agents.
      <//>`}
    </main>
  </div>`;
}

/** The workspace bar's global entries: [path, label, svg path]. */
export const NAV = [
  ['/activity', 'Activity', 'M22 12h-4l-3 9L9 3l-3 9H2'],
  ['/assistant', 'Assistant', 'M12 2a4 4 0 0 1 4 4v1a4 4 0 0 1-8 0V6a4 4 0 0 1 4-4zM5 20a7 7 0 0 1 14 0'],
  ['/tasks', 'Task board', 'M3 3h7v18H3zM14 3h7v10h-7z'],
  [
    '/agents',
    'Agents',
    'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75',
  ],
  ['/sessions', 'Sessions', 'M3 4h18v16H3zM7 9l3 3-3 3M12 15h5'],
  ['/skills', 'Skills', 'M12 2l3 7h7l-5.5 4.5 2 7.5-6.5-4.5-6.5 4.5 2-7.5L2 9h7z'],
  [
    '/learning',
    'Learning',
    'M5 12a2 2 0 1 0 0-4 2 2 0 0 0 0 4M19 8a2 2 0 1 0 0-4 2 2 0 0 0 0 4M19 20a2 2 0 1 0 0-4 2 2 0 0 0 0 4M7 10l10-4M7 11l10 7',
  ],
  ['/usage', 'Usage', 'M4 20V10M10 20V4M16 20v-7M22 20H2'],
  ['/traces', 'Traces', 'M3 12h4l3-8 4 16 3-8h4'],
  ['/computers', 'Computers', 'M3 4h18v12H3zM8 20h8M12 16v4'],
  [
    '/settings',
    'Settings',
    'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z',
  ],
];
