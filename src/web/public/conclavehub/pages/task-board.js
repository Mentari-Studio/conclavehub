/**
 * @fileoverview The Task board: titles only, the rest in a pop-up. Three views of the same tasks: Board (what needs you
 * first), Calendar (press a day, see its tasks) and Plans (linked tasks as numbered steps).
 */
import { html, useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { taskNeedsAction } from '../action-dot.js';
import { agentAvatar } from '../avatar.js';
import { preview } from '../chat/chat-text.js';
import { ActionStatus, Empty, LoadStatus, PageHead, actionRequest, usePageAction } from '../page-controls.js';
import { ago, useAgents, useApi, who } from './shared.js';
import { PickButton, agentItems, workspaceItems } from '../pick.js';
import { BASE, link } from '../router.js';
import { Sheet } from '../settings-ui.js';
import {
  COLUMNS,
  STATE,
  dayLabel,
  groupByDay,
  monthDays,
  planGroups,
  plainReason,
  splitOld,
} from './task-board-logic.js';
import { WorkspaceLogo } from '../workspace/workspace-logo.js';

const enc = encodeURIComponent;
const VIEWS = [
  ['Board', 'M4 5h4v14H4zM10 5h4v9h-4zM16 5h4v11h-4z'],
  ['Calendar', 'M4 6h16v14H4zM4 10h16M8 3v4M16 3v4'],
  ['Plans', 'M5 6h.01M5 12h.01M5 18h.01M9 6h11M9 12h11M9 18h11'],
];

const Chip = ({ state }) => html`<span class=${'tb-chip is-' + state}>${STATE[state]}</span>`;
const clock = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** A title, why it stands still if it does, and who has it: everything else is a press away. */
function TaskCard({ t, byId, agents, w, time, chip, onOpen }) {
  const to = agents.get(t.to);
  const why = t.state !== 'done' && t.state !== 'cancelled' && plainReason(t, byId);
  return html`<button type="button" class=${'tb-card is-' + t.state} onClick=${() => onOpen(t.id)}>
    ${(chip || taskNeedsAction(t)) && html`<${Chip} state=${t.state} />`}
    <span class="tb-title">${t.title}</span>
    ${why && html`<span class="tb-why">${why}</span>`}
    <span class="tb-meta">
      ${to && html`<img class="av" src=${agentAvatar(to)} alt="" width="22" height="22" loading="lazy" />`}
      <span class="tb-who">${who(agents, t.to)}</span>
      ${w && html`<span class="tb-ws"><${WorkspaceLogo} ws=${w} /><span>${w.name}</span></span>`}
      <span class="tb-when">${time ?? ago(t.updatedAt)}</span>
    </span>
  </button>`;
}

function BoardView({ list, card }) {
  const [older, setOlder] = useState(false);
  const [picked, setPicked] = useState(null); // phones show one column at a time
  const cols = COLUMNS.map(([name, test, hint]) => ({
    name,
    hint,
    key: name.split(' ')[0].toLowerCase(),
    items: list.filter(test).sort((a, b) => b.updatedAt - a.updatedAt),
  }));
  const shown = picked ?? (cols.find((c) => c.items.length) ?? cols[0]).name;
  return html`<div class="tb-tabs" role="group" aria-label="Column">
      ${cols.map(
        ({ name, items }) =>
          html`<button key=${name} type="button" aria-pressed=${name === shown} onClick=${() => setPicked(name)}>
            ${name} <span>${items.length}</span>
          </button>`
      )}
    </div>
    <div class="tb-board">
      ${cols.map(({ name, hint, key, items }) => {
        const [recent, old] = name === 'Done' && !older ? splitOld(items) : [items, []];
        return html`<section
          key=${name}
          class=${`tb-col is-${key}${name === shown ? ' is-shown' : ''}`}
          aria-label=${name}
        >
          <header>
            <h2>${name} <span class="tb-count">${items.length}</span></h2>
            <p class="meta">${hint}</p>
          </header>
          <div class="tb-scroll">
            ${items.length === 0 && html`<p class="tb-none">Nothing here</p>`} ${recent.map((t) => card(t))}
            ${old.length > 0 &&
            html`<button type="button" class="btn small" onClick=${() => setOlder(true)}>
              Show ${old.length} older than a week
            </button>`}
          </div>
        </section>`;
      })}
    </div>`;
}

/** A month to press on, and the pressed day's tasks beside it (under it on phones). */
function CalendarView({ list, card }) {
  const byDay = new Map(groupByDay(list));
  const [day, setDay] = useState([...byDay.keys()][0]);
  const [month, setMonth] = useState(day);
  const at = new Date(month);
  const move = (by) => setMonth(new Date(at.getFullYear(), at.getMonth() + by, 1).getTime());
  const today = new Date().setHours(0, 0, 0, 0);
  const days = monthDays(month);
  const items = byDay.get(day) ?? [];
  return html`<div class="tb-cal">
    <section class="tb-month" aria-label="Pick a day">
      <header>
        <h2>${at.toLocaleDateString([], { month: 'long', year: 'numeric' })}</h2>
        <p class="tb-legend">
          ${COLUMNS.map(
            ([name]) => html`<span key=${name} class=${'is-' + name.split(' ')[0].toLowerCase()}>${name}</span>`
          )}
        </p>
        <button type="button" class="btn small" aria-label="Month before" onClick=${() => move(-1)}>‹</button>
        <button type="button" class="btn small" aria-label="Month after" onClick=${() => move(1)}>›</button>
      </header>
      <div class="tb-grid">
        ${days
          .slice(0, 7)
          .map(
            (d) => html`<span key=${d} class="tb-wd">${new Date(d).toLocaleDateString([], { weekday: 'short' })}</span>`
          )}
        ${days.map((d) => {
          const tasks = byDay.get(d) ?? [];
          const date = new Date(d);
          return html`<button
            key=${d}
            type="button"
            class=${`tb-day${date.getMonth() === at.getMonth() ? '' : ' is-out'}${d === today ? ' is-today' : ''}`}
            aria-pressed=${d === day}
            aria-label=${`${dayLabel(d)}, ${tasks.length} ${tasks.length === 1 ? 'task' : 'tasks'}`}
            disabled=${tasks.length === 0}
            onClick=${() => setDay(d)}
          >
            <span class="tb-num">${date.getDate()}</span>
            <span class="tb-marks" aria-hidden="true">
              ${COLUMNS.map(([name, test]) => {
                const n = tasks.filter(test).length;
                return n > 0 && html`<span key=${name} class=${'is-' + name.split(' ')[0].toLowerCase()}>${n}</span>`;
              })}
            </span>
          </button>`;
        })}
      </div>
    </section>
    <section class="tb-dayview" aria-label="Tasks of the day">
      <h2>${dayLabel(day)} <span class="tb-count">${items.length}</span></h2>
      <div class="tb-scroll">${items.map((t) => card(t, clock(t.updatedAt), true))}</div>
    </section>
  </div>`;
}

const doneOf = (p) => p.tasks.filter((t) => t.state === 'done').length;

function Progress({ plan }) {
  const done = doneOf(plan);
  return html`<span class="tb-progress">
    <span class="tb-bar" aria-hidden="true"
      ><span style=${{ width: `${(100 * done) / plan.tasks.length}%` }}></span
    ></span>
    ${done} of ${plan.tasks.length} done
  </span>`;
}

/** Linked tasks: the plans on the left, the picked one as numbered steps. */
function PlansView({ list, byCase, card }) {
  const plans = planGroups(list);
  const [at, setAt] = useState(null); // null: the first on a wide screen, only the list on a phone
  const plan = plans.find((p) => p.id === at) ?? plans[0];
  if (!plan)
    return html`<${Empty} title="No plans yet">
      When one task must wait for another, they show up here together as numbered steps.
    <//>`;
  return html`<div class=${'tb-plans' + (at ? ' is-open' : '')}>
    <ul class="tb-planlist plain" aria-label="Plans">
      ${plans.map((p) => {
        const w = byCase.get(p.tasks[0].caseName);
        return html`<li key=${p.id}>
          <button type="button" class="tb-plan" aria-pressed=${p === plan} onClick=${() => setAt(p.id)}>
            <span class="tb-title">${p.title}</span>
            <${Progress} plan=${p} />
            <span class="tb-meta">
              ${w && html`<span class="tb-ws"><${WorkspaceLogo} ws=${w} /><span>${w.name}</span></span>`}
              <span class="tb-when">${ago(p.at)}</span>
            </span>
          </button>
        </li>`;
      })}
    </ul>
    <section class="tb-steps" aria-label=${plan.title}>
      <header>
        <button type="button" class="btn small tb-back" onClick=${() => setAt(null)}>‹ All plans</button>
        <h2>${plan.title}</h2>
        <${Progress} plan=${plan} />
      </header>
      <ol class="plain">
        ${plan.layers.map(
          (tasks, i) =>
            html`<li key=${i} class=${tasks.every((t) => t.state === 'done') ? 'is-done' : ''}>
              <span class="tb-step" aria-hidden="true">${i + 1}</span>
              <h3>
                ${`Step ${i + 1}`}
                ${tasks.length > 1 && html`<span class="meta">${tasks.length} tasks at the same time</span>`}
              </h3>
              <div class="tb-stepcards">${tasks.map((t) => card(t, undefined, true))}</div>
            </li>`
        )}
      </ol>
    </section>
  </div>`;
}

/** Everything about one task, and what can be done with it. */
function TaskSheet({ t, byId, agents, w, reload, onOpen, onFollowUp, onClose }) {
  const [reason, setReason] = useState(null); // null = not sending it back
  const action = usePageAction();
  const act = (verb, body = {}) =>
    action.run('Updating task…', async () => {
      await actionRequest(`api/tasks/${enc(t.id)}/${verb}`, { method: 'POST', body }, 'Check the task and try again.');
      setReason(null);
      await reload();
      return {
        cancel: 'Task cancelled.',
        retry: 'Task queued again.',
        accept: 'Task accepted.',
        reject: 'Task returned for revision.',
      }[verb];
    });
  const ref = t.threadId || t.messageId;
  const ch = t.origin?.channel || 'agent-chat';
  const path = w ? `/w/${enc(w.id)}/c/${enc(ch)}${ref ? `?m=${enc(ref)}` : ''}` : '';
  const waits = (t.dependsOn ?? []).map((id) => byId.get(id)).filter(Boolean);
  const evidence = t.result?.evidence ?? [];
  const busy = !!action.busy;
  return html`<${Sheet} title=${t.title} onClose=${onClose}>
    <div class="stack tb-sheet">
      <p class="tb-facts">
        <${Chip} state=${t.state} />
        <span class="meta">
          ${[`${who(agents, t.from)} → ${who(agents, t.to)}`, w?.name, t.cli, ago(t.updatedAt)]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </p>
      ${(t.reason || t.result?.summary) &&
      html`<section>
        <h3>${t.result?.summary ? 'Result' : 'Why'}</h3>
        <p class="tb-text">${t.result?.summary ? preview(t.result.summary) : plainReason(t, byId, true)}</p>
      </section>`}
      <section>
        <h3>What was asked</h3>
        <p class="tb-text">${t.brief}</p>
      </section>
      ${waits.length > 0 &&
      html`<section>
        <h3>Starts after</h3>
        <ul class="plain">
          ${waits.map(
            (d) =>
              html`<li key=${d.id}>
                <button type="button" class="linkish" onClick=${() => onOpen(d.id)}>${d.title}</button>
                <span class="meta"> ${STATE[d.state]}</span>
              </li>`
          )}
        </ul>
      </section>`}
      ${evidence.length > 0 &&
      html`<details class="st-more">
        <summary>Proof (${evidence.length})</summary>
        <pre class="tb-proof">${evidence.join('\n')}</pre>
      </details>`}
      ${reason !== null &&
      html`<form
        class="field"
        onSubmit=${(e) => {
          e.preventDefault();
          act('reject', { reason: reason.trim() || 'Needs revision' });
        }}
      >
        <label for="tb-reason">What should change?</label>
        <textarea id="tb-reason" rows="3" value=${reason} onInput=${(e) => setReason(e.currentTarget.value)}></textarea>
        <div class="pg-actions">
          <button class="btn small primary" disabled=${busy}>Send back</button>
          <button type="button" class="btn small" onClick=${() => setReason(null)}>Cancel</button>
        </div>
      </form>`}
      <${ActionStatus} action=${action} />
      ${reason === null &&
      html`<div class="pg-actions">
        ${t.state === 'review' &&
        html`<button type="button" class="btn small primary" disabled=${busy} onClick=${() => act('accept')}>
            Accept
          </button>
          <button type="button" class="btn small" disabled=${busy} onClick=${() => setReason('')}>Reject</button>`}
        ${t.waiting === 'budget' &&
        html`<button type="button" class="btn small primary" disabled=${busy} onClick=${() => act('retry')}>
          Add $${t.budgetUsd} and go on
        </button>`}
        ${(t.state === 'failed' || t.state === 'cancelled') &&
        html`<button type="button" class="btn small primary" disabled=${busy} onClick=${() => act('retry')}>
          Retry
        </button>`}
        ${path && html`<a class="btn small" href=${BASE + path.slice(1)} onClick=${link(path)}>Open thread</a>`}
        ${['blocked', 'queued', 'running'].includes(t.state) &&
        html`<button type="button" class="btn small" disabled=${busy} onClick=${() => act('cancel')}>
          Cancel task
        </button>`}
        ${['blocked', 'queued', 'running', 'review'].includes(t.state) &&
        html`<button type="button" class="btn small" onClick=${() => onFollowUp(t.id)}>Follow-up</button>`}
      </div>`}
    </div>
  <//>`;
}

function NewTask({ agentList, wsList, startCase, openTasks, after, reload, onClose }) {
  const [to, setTo] = useState(agentList[0]?.id ?? '');
  const [title, setTitle] = useState('');
  const [brief, setBrief] = useState('');
  const [caseName, setCaseName] = useState(startCase);
  const [worktree, setWorktree] = useState(true);
  const [deps, setDeps] = useState(after);
  const [minutes, setMinutes] = useState('');
  const action = usePageAction();
  const create = (e) => {
    e.preventDefault();
    const deadline = Math.floor(Number(minutes));
    void action.run('Creating task…', async () => {
      await actionRequest(
        'api/tasks',
        {
          method: 'POST',
          body: {
            to,
            title: title.trim(),
            brief: brief.trim(),
            ...(caseName && { caseName }),
            ...(caseName && worktree && { worktree: true }),
            ...(deps.length && { dependsOn: deps }),
            ...(deadline >= 1 && { deadlineMinutes: deadline }),
          },
        },
        'Check the fields and try again.'
      );
      await reload();
      onClose();
    });
  };
  return html`<${Sheet} title="New task" onClose=${onClose}>
    <form class="stack" onSubmit=${create}>
      <div class="field">
        <label for="nt-title">Title</label>
        <input
          id="nt-title"
          placeholder="For example: Add a dark theme"
          value=${title}
          onInput=${(e) => setTitle(e.currentTarget.value)}
          required
        />
      </div>
      <div class="field">
        <label for="nt-brief">What should be done?</label>
        <textarea
          id="nt-brief"
          rows="4"
          placeholder="What you want, and how you will know it is right."
          value=${brief}
          onInput=${(e) => setBrief(e.currentTarget.value)}
          required
        ></textarea>
      </div>
      <div class="pg-form-grid">
        <div class="field">
          <label for="nt-to">Who does it</label>
          <${PickButton} id="nt-to" title="Assign to" items=${agentItems(agentList)} value=${to} onPick=${setTo} />
        </div>
        <div class="field">
          <label for="nt-case">Workspace</label>
          <${PickButton}
            id="nt-case"
            title="Workspace of the task"
            items=${workspaceItems(wsList, 'caseName')}
            value=${caseName}
            onPick=${setCaseName}
          />
        </div>
      </div>
      <details class="st-more" open=${after.length > 0}>
        <summary>More options</summary>
        <div class="stack">
          <label class="pg-check">
            <input type="checkbox" checked=${worktree} onChange=${(e) => setWorktree(e.currentTarget.checked)} />
            <span>Work in a separate copy of the project (Git worktree)</span>
          </label>
          <div class="field">
            <label for="nt-dl">Should take about (minutes)</label>
            <input
              id="nt-dl"
              type="number"
              min="1"
              max="1440"
              placeholder="Worked out from the model"
              value=${minutes}
              onInput=${(e) => setMinutes(e.currentTarget.value)}
            />
          </div>
          ${openTasks.length > 0 &&
          html`<fieldset class="bare stack">
            <legend class="meta">Start only after these are done</legend>
            ${openTasks.map(
              (t) =>
                html`<label key=${t.id} class="pg-check">
                  <input
                    type="checkbox"
                    checked=${deps.includes(t.id)}
                    onChange=${() => setDeps(deps.includes(t.id) ? deps.filter((x) => x !== t.id) : [...deps, t.id])}
                  />
                  <span>${t.title}</span>
                </label>`
            )}
          </fieldset>`}
        </div>
      </details>
      <${ActionStatus} action=${action} />
      <div class="pg-actions">
        <button class="btn primary" disabled=${!!action.busy || !to || !title.trim() || !brief.trim()}>
          ${action.busy || 'Create task'}
        </button>
      </div>
    </form>
  <//>`;
}

export function TaskBoardPage() {
  const [agentList, agents] = useAgents();
  const [tasks, reload] = useApi('api/tasks');
  const [wss] = useApi('api/workspaces');
  const [ws, setWs] = useState([]); // case names; none = all
  const [view, setView] = useState('Board');
  const [openId, setOpenId] = useState(null);
  const [creating, setCreating] = useState(null); // ids the new task waits for; null = closed
  const wsList = Array.isArray(wss) ? wss : [];
  const all = Array.isArray(tasks) ? tasks : [];
  const byCase = new Map(wsList.map((w) => [w.caseName, w]));
  const byId = new Map(all.map((t) => [t.id, t]));
  const picked = ws.filter((name) => byCase.has(name)); // a workspace that was deleted leaves the filter
  const list = all.filter((t) => !picked.length || picked.includes(t.caseName));
  const open = byId.get(openId);
  const card = (t, time, chip) =>
    html`<${TaskCard}
      key=${t.id}
      t=${t}
      byId=${byId}
      agents=${agents}
      w=${byCase.get(t.caseName)}
      time=${time}
      chip=${chip}
      onOpen=${setOpenId}
    />`;
  const newButton = html`<button
    type="button"
    class="btn small primary"
    disabled=${agentList.length === 0}
    onClick=${() => setCreating([])}
  >
    New task
  </button>`;

  return html`<main class="page wide tb">
    <${PageHead} title="Task board">
      <div class="pg-actions">
        <div class="seg tb-views" role="group" aria-label="View">
          ${VIEWS.map(
            ([v, icon]) =>
              html`<button key=${v} type="button" aria-pressed=${v === view} onClick=${() => setView(v)}>
                <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d=${icon} /></svg>${v}
              </button>`
          )}
        </div>
        <${PickButton}
          label="Workspaces"
          title="Show tasks from"
          items=${workspaceItems(wsList, 'caseName')}
          value=${picked}
          multi
          all=${{ title: 'All workspaces', meta: 'Every task' }}
          onPick=${setWs}
        />
        ${newButton}
      </div>
    <//>
    <${LoadStatus} value=${tasks} />
    ${Array.isArray(tasks) &&
    (list.length === 0
      ? html`<${Empty} title="No tasks yet">Tasks given to agents in your workspaces appear here.<//>`
      : view === 'Board'
        ? html`<${BoardView} list=${list} card=${card} />`
        : view === 'Calendar'
          ? html`<${CalendarView} list=${list} card=${card} />`
          : html`<${PlansView} list=${list} byCase=${byCase} card=${card} />`)}
    ${open &&
    html`<${TaskSheet}
      key=${open.id}
      t=${open}
      byId=${byId}
      agents=${agents}
      w=${byCase.get(open.caseName)}
      reload=${reload}
      onOpen=${setOpenId}
      onFollowUp=${(id) => {
        setOpenId(null);
        setCreating([id]);
      }}
      onClose=${() => setOpenId(null)}
    />`}
    ${creating &&
    html`<${NewTask}
      agentList=${agentList}
      wsList=${wsList}
      startCase=${byId.get(creating[0])?.caseName ?? picked[0] ?? wsList[0]?.caseName ?? ''}
      openTasks=${all.filter((t) => ['blocked', 'queued', 'running', 'review'].includes(t.state))}
      after=${creating}
      reload=${reload}
      onClose=${() => setCreating(null)}
    />`}
  </main>`;
}
