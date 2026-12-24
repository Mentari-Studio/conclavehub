/**
 * @fileoverview Parts of the shared screen: terminal, editor, test run, tasks, and which of them to show.
 */
import { html, useEffect, useMemo, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { parseTestOutput, parseUnifiedDiff, screenCandidate, screenDelay, screenKey } from './screen-logic.js';

export const SCREEN_LABELS = {
  live: 'Harness',
  terminal: 'Terminal',
  editor: 'Editor',
  tests: 'Test run',
  tasks: 'Tasks',
};

export function useSharedScreen({ participants, shared }, feed, live, visible) {
  const [pin, setPin] = useState(null);
  const [automatic, setAutomatic] = useState({ view: null, since: 0 });
  const session = shared && live[shared]?.sessionId;
  const valid = (view) =>
    !view?.agent ||
    (participants.includes(view.agent) &&
      (!live[view.agent]?.sessionId || live[view.agent].sessionId === view.session));
  const pinned =
    pin &&
    (!pin.agent || participants.includes(pin.agent)) &&
    (pin.kind !== 'live' || live[pin.agent]?.sessionId === pin.session);
  const manual = pinned
    ? pin
    : session && participants.includes(shared)
      ? { kind: 'live', agent: shared, session }
      : null;
  const next = useMemo(
    () =>
      visible
        ? screenCandidate(
            participants,
            feed.agents,
            live,
            feed.tasks.some((t) => t.state === 'queued' || t.state === 'running'),
            Date.now()
          )
        : null,
    [visible, participants, feed.agents, feed.tasks, live]
  );
  const key = screenKey(next);
  const autoKey = screenKey(automatic.view);
  const manualKey = screenKey(manual);
  useEffect(() => {
    if (pin && !pinned) setPin(null);
  }, [pin, pinned]);
  useEffect(() => {
    if (!visible) return;
    // The next automatic cut also observes the dwell of the manually displayed view.
    if (manualKey) {
      if (manualKey !== autoKey) setAutomatic({ view: manual, since: performance.now() });
      return;
    }
    if (autoKey === key) return;
    const switchView = () => {
      if (!document.hidden) setAutomatic({ view: next, since: performance.now() });
    };
    const wait = screenDelay(
      automatic.view?.kind === 'live' ? null : automatic.view,
      next,
      automatic.since,
      performance.now()
    );
    if (!wait) switchView();
    else {
      const timer = setTimeout(switchView, wait);
      return () => clearTimeout(timer);
    }
  }, [visible, manualKey, autoKey, key, automatic.since]);
  const fallback = automatic.view?.kind === 'live' ? next : automatic.view;
  let view = manual ?? (valid(fallback) ? (key === autoKey ? next : fallback) : null);
  if (view?.call) {
    const data = feed.agents[view.agent];
    if (data && data.sessionId === view.session) {
      const call =
        view.kind === 'tasks'
          ? data.calls?.findLast((entry) => entry.screen?.kind === 'tasks')
          : data.calls?.find((entry) => entry.call === view.call.call);
      if (call) view = { ...view, call };
    }
  }
  if (view?.kind === 'tasks' && !view.agent) {
    let plan;
    for (const agent of participants) {
      const data = feed.agents[agent];
      if (!data || !valid({ agent, session: data.sessionId })) continue;
      const call = data.calls?.findLast((entry) => entry.screen?.kind === 'tasks');
      if (call && (!plan || call.at > plan.at)) plan = call;
    }
    view = { ...view, call: plan };
  }
  return { view, pinned: !!pinned, setPin };
}

export function TerminalPreview({ call, agent }) {
  const output = call.output?.trimEnd();
  const prompt = html`<span class="term-prompt"
    ><span class="term-user">${agent || 'agent'}</span>:<span class="term-dir">~</span>${'$ '}</span
  >`;
  return html`<pre class="screen-term"><code>${prompt}<span class="term-cmd">${call.detail}</span>${output &&
    '\n' + output}${call.end !== undefined && [
      '\n',
      prompt,
    ]}<span class="term-caret" aria-hidden="true"></span></code></pre>
    ${!output && html`<p class="meta">${call.end === undefined ? 'Waiting for output…' : 'No output recorded.'}</p>`} `;
}

export function Editor({ preview }) {
  const { file, patch, text } = preview;
  const files = parseUnifiedDiff(patch, file);
  if (!files.length && (text || patch)) {
    files.push({
      path: file,
      rows: (text || patch)
        .split('\n')
        .slice(0, 160)
        .map((line, i) => ({ after: text ? i + 1 : undefined, text: line })),
    });
  }
  return files.length
    ? files.map(
        ({ path, rows }, i) =>
          html`<section key=${i}>
            ${path && html`<h3>${path}</h3>`}
            <pre>
${rows.map(
                (row, index) =>
                  html`<span class="screen-line" data-change=${row.kind} key=${index}
                    ><span class="meta">${row.before}</span><span class="meta">${row.after}</span
                    ><code>${row.text}</code></span
                  >`
              )}</pre
            >
          </section>`
      )
    : html`<p class="meta">${file || 'Edit'} · No preview available.</p>`;
}

export function TestRun({ call }) {
  const result = parseTestOutput(call.output);
  if (!result) return html`<${TerminalPreview} call=${call} />`;
  const { passed, failed, skipped, unit, names } = result;
  const total = passed + failed + skipped;
  return html`<p><strong>${unit} · ${total}</strong></p>
    <div class="screen-test-bar" aria-hidden="true">
      ${passed > 0 && html`<span class="test-passed" style=${{ flexGrow: passed }}></span>`}
      ${failed > 0 && html`<span class="test-failed" style=${{ flexGrow: failed }}></span>`}
      ${skipped > 0 && html`<span class="test-skipped" style=${{ flexGrow: skipped }}></span>`}
    </div>
    <p>${passed} passed · ${failed} failed · ${skipped} skipped</p>
    ${names.length > 0 &&
    html`<h3>Failures</h3>
      <ul>
        ${names.map((name) => html`<li key=${name}>${name}</li>`)}
      </ul>`} `;
}

const taskStatus = {
  pending: 'Pending',
  in_progress: 'In progress',
  completed: 'Done',
  queued: 'Queued',
  running: 'Running',
  done: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

let xtermLoad;

// The main app's vendored xterm, loaded on first use: it only draws captures, it never gets a PTY.
export function loadXterm() {
  xtermLoad ??= new Promise((resolve, reject) => {
    if (window.Terminal) return resolve(window.Terminal);
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = 'vendor/xterm.css';
    const script = document.createElement('script');
    script.src = 'vendor/xterm.min.js';
    script.onload = () => resolve(window.Terminal);
    script.onerror = () => {
      xtermLoad = null;
      reject(new Error('xterm failed to load'));
    };
    document.head.append(css, script);
  });
  return xtermLoad;
}

export const HARNESS_POLL_MS = 1500;

const planIcon = { completed: '✓', in_progress: '●', pending: '' };

export function Tasks({ items, tasks, name }) {
  const done = items?.filter((item) => item.status === 'completed').length ?? 0;
  return html`<div class="screen-tasks">
    ${items?.length > 0 &&
    html`<section class="task-block">
      <header class="task-head">
        <h3>Plan</h3>
        <span class="meta">${done} of ${items.length} done</span>
        <progress max=${items.length} value=${done}></progress>
      </header>
      <ol class="task-list">
        ${items.map((item, i) => {
          const status = Object.hasOwn(taskStatus, item.status) ? item.status : 'pending';
          return html`<li key=${i} class=${'task-row st-' + status}>
            <span class="task-check" aria-hidden="true">${planIcon[status] ?? ''}</span>
            <span class="task-title">${item.title}</span>
            <span class=${'task-badge st-' + status}>${taskStatus[status]}</span>
          </li>`;
        })}
      </ol>
    </section>`}
    ${tasks.length > 0 &&
    html`<section class="task-block">
      <header class="task-head"><h3>Delegated tasks</h3></header>
      <ul class="task-list">
        ${tasks.map(
          (task) =>
            html`<li key=${task.id} class=${'task-row st-' + task.state}>
              <span class="task-title">${task.title ?? 'Task'}</span>
              <span class="task-route">
                ${name(task.from)}
                <span aria-hidden="true">→</span>
                ${name(task.to)}
              </span>
              <span class=${'task-badge st-' + task.state}>${taskStatus[task.state]}</span>
            </li>`
        )}
      </ul>
    </section>`}
    ${!items?.length && !tasks.length && html`<p class="meta">No tasks in this room yet.</p>`}
  </div>`;
}

// One tab per kind the presenter can show: its harness (view only) and its last command, test run and edit.
export function screenTabs(agent, data, session) {
  if (!agent) return [];
  const tabs = session ? [{ kind: 'live', agent, session }] : [];
  if (!data || (session && data.sessionId !== session)) return tabs;
  const view = (kind, call) => call && tabs.push({ kind, agent, session: data.sessionId, call });
  const calls = data.calls ?? [];
  view(
    'terminal',
    calls.findLast((c) => c.screen?.kind === 'terminal' && !parseTestOutput(c.output))
  );
  view(
    'editor',
    calls.findLast((c) => c.screen?.kind === 'editor')
  );
  view(
    'tests',
    calls.findLast((c) => c.screen?.kind === 'terminal' && parseTestOutput(c.output))
  );
  return tabs;
}
