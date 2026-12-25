/**
 * @fileoverview Activity page: approvals that wait for you, and the feed of recent events.
 */
import { html, useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { ActionDot } from '../action-dot.js';
import { api } from '../api.js';
import {
  ActionStatus,
  Empty,
  ListSearch,
  LoadStatus,
  PageHead,
  actionRequest,
  usePageAction,
} from '../page-controls.js';
import { PickButton, workspaceItems } from '../pick.js';
import { BASE, link } from '../router.js';
import { reloadOn } from '../events.js';
import { preview } from '../chat/chat-text.js';
import { Pager } from '../settings-ui.js';
import { ActiveGoalsPanel } from './active-goals.js';
import { DecisionGatesBanner } from '../decision-gates.js';
import { ago, enc, useAgents, useApi, who } from './shared.js';
import { clockOpts } from '../appearance.js';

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
export function IdleQuotaAlertsBanner({ overview, reloadOverview }) {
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

const TASK_VERB = {
  running: 'is working on',
  done: 'finished',
  review: 'handed in',
  queued: 'will start',
  blocked: 'waits to start',
};

const FEED_SHOWN = 8;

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
  const doneReminder = async (rid) => {
    const r = await api(`api/me/reminders/${enc(rid)}`, { method: 'DELETE' });
    if (r.ok) window.dispatchEvent(new Event('conclavehub:reminders-changed'));
    return reloadReminders();
  };
  const [wss] = useApi('api/workspaces');
  const [only, setOnly] = useState([]); // workspace ids; none = all
  const wsList = Array.isArray(wss) ? wss : [];
  const inWs = (wsId) => !only.length || only.includes(wsId);
  const idOfCase = (name) => wsList.find((w) => w.caseName === name)?.id;
  // An approval knows only its folder: the workspace's own, or a worktree inside it.
  const idOfFolder = (cwd = '') => wsList.find((w) => w.caseName && cwd.split(/[\\/]/).includes(w.caseName))?.id;
  const [find, setFind] = useState('');
  const [page, setPage] = useState(0);
  const [chat, setChat] = useState([]); // agents' answers and replies to me, every workspace
  useEffect(() => {
    const load = () =>
      api('api/workspaces').then(async (r) => {
        if (!r.ok) return;
        const out = [];
        await Promise.all(
          r.json.data.map(async (w) => {
            const base = `api/workspaces/${enc(w.id)}`;
            const [c, rp] = await Promise.all([api(base + '/channels'), api(base + '/replies?limit=15')]);
            for (const msg of rp.ok ? rp.json.data : [])
              out.push({
                ws: w.id,
                kind: 'mention',
                at: msg.ts,
                text:
                  msg.channel.startsWith('dm--') && !msg.thread
                    ? `${msg.author.name} sent you a message in ${w.name}`
                    : `${msg.author.name} replied in your thread in ${w.name}${msg.channel.startsWith('dm-') ? '' : ` #${msg.channel}`}`,
                extra: msg.text,
                href: `/w/${enc(w.id)}/c/${enc(msg.channel)}`,
              });
            const dms = c.ok ? c.json.data.dms : [];
            await Promise.all(
              dms.map((d) =>
                api(`${base}/channels/${enc(d.id)}/messages?limit=5`).then((x) => {
                  for (const msg of x.ok ? x.json.data.messages : [])
                    if (msg.author.kind !== 'human')
                      out.push({
                        ws: w.id,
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
    void load();
    return reloadOn(['chat:message'], load, 5000);
  }, []);
  useEffect(() => {
    const t = setInterval(reloadAppr, 5000);
    return () => clearInterval(t);
  }, []);
  const due = (Array.isArray(reminders) ? reminders : [])
    .filter((r) => r.due <= now && inWs(r.ws))
    .sort((a, b) => b.due - a.due);
  const later = (Array.isArray(reminders) ? reminders : [])
    .filter((r) => r.due > now && inWs(r.ws))
    .sort((a, b) => a.due - b.due);
  const waiting = appr?.approvals?.filter((a) => a.kind !== 'idle') ?? [];
  const items = waiting.filter((a) => inWs(idOfFolder(a.cwd)));
  const elsewhere = waiting.length - items.length;
  const feed = [
    ...(Array.isArray(tasks) ? tasks : []).map((t) => ({
      ws: idOfCase(t.caseName),
      kind: t.state === 'done' ? 'done' : t.state === 'failed' ? 'failed' : 'task',
      at: t.updatedAt,
      text: `${who(agents, t.to)} ${TASK_VERB[t.state] ?? t.state} "${t.title}"${t.from ? ` (from ${who(agents, t.from)})` : ''}`,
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
    .filter((f) => inWs(f.ws))
    .filter((f) => `${f.text} ${f.extra ?? ''}`.toLowerCase().includes(find.trim().toLowerCase()))
    .sort((a, b) => b.at - a.at);
  const pages = Math.ceil(feed.length / FEED_SHOWN);
  const at = Math.min(page, Math.max(0, pages - 1)); // the list can get shorter under the open page
  return html`<main class="page wide">
    <${PageHead}
      title="Activity"
      lead="Everything that needs you, from every workspace. Decisions and approvals first."
    >
      ${wsList.length > 1 &&
      html`<${PickButton}
        label="Workspaces"
        title="Show activity from"
        items=${workspaceItems(wsList)}
        value=${only}
        multi
        all=${{ title: 'All workspaces', meta: 'Everything' }}
        onPick=${setOnly}
      />`}
    <//>
    <${DecisionGatesBanner} />
    <${ActiveGoalsPanel} />
    <${IdleQuotaAlertsBanner} overview=${usageOverview} reloadOverview=${reloadUsageOverview} />
    <h2>
      ${items.length > 0 && html`<${ActionDot} />`} Needs your approval${items.length ? ` · ${items.length}` : ''}
    </h2>
    <${LoadStatus} value=${appr} />
    ${elsewhere > 0 &&
    html`<p class="pg-none">
      ${elsewhere === 1 ? '1 approval waits' : `${elsewhere} approvals wait`} in another workspace.${' '}
      <button type="button" class="linkish" onClick=${() => setOnly([])}>Show all workspaces</button>
    </p>`}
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
    <div class="act-head">
      <h2>Mentions and updates</h2>
      <${ListSearch}
        label="Search updates"
        value=${find}
        onInput=${(e) => {
          setFind(e.currentTarget.value);
          setPage(0);
        }}
      />
    </div>
    ${feed.length
      ? html`<ul class="pg-feed plain-list">
            ${feed.slice(at * FEED_SHOWN, (at + 1) * FEED_SHOWN).map(
              (f, i) =>
                html`<li key=${i}>
                  <span class=${'pg-kind k-' + f.kind} aria-hidden="true"></span>
                  <span class="grow"
                    ><span class="name"
                      >${f.href
                        ? html`<a href=${BASE + f.href.slice(1)} onClick=${link(f.href)}>${f.text}</a>`
                        : f.text}</span
                    >${f.extra && html`<span class="meta block">${preview(f.extra).slice(0, 200)}</span>`}</span
                  >
                  <span class="meta">${ago(f.at)}</span>
                </li>`
            )}
          </ul>
          <${Pager} page=${at} pages=${pages} onPage=${setPage} />`
      : find.trim()
        ? html`<p class="pg-none">Nothing matches “${find.trim()}”.</p>`
        : html`<${Empty}
            title="No recent updates"
            action=${html`<a class="btn small primary" href=${BASE + 'home'} onClick=${link('/home')}>
              Open a workspace
            </a>`}
          >
            Mentions and task changes will appear here.
          <//>`}
  </main>`;
}
