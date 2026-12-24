/** @fileoverview The Live Room's shared screen: the presenter, its tabs, and what is on it (screen-parts.js). */
import {
  Editor,
  HARNESS_POLL_MS,
  SCREEN_LABELS,
  Tasks,
  TerminalPreview,
  TestRun,
  loadXterm,
  screenTabs,
} from './screen-parts.js';
import { html, useEffect, useLayoutEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { agentAvatar } from '../avatar.js';
import { api } from '../api.js';
import { screenKey } from './screen-logic.js';

/**
 * The agent's harness as a copy: the visible tmux frame is fetched and drawn in our own xterm.
 * Nothing is ever sent back (no input, no resize), so the agent's terminal is never touched.
 */
function HarnessView({ session, title }) {
  const box = useRef(null);
  const frame = useRef(null);
  const [state, setState] = useState('loading');
  useEffect(() => {
    let stop = false;
    let term;
    let timer;
    let last = '';
    const fit = () => {
      const el = term?.element;
      const viewport = box.current;
      if (!el?.offsetWidth || !el.offsetHeight || !viewport || !frame.current) return;
      const { offsetWidth: width, offsetHeight: height } = el;
      const padding = getComputedStyle(viewport);
      const availableWidth = viewport.clientWidth - parseFloat(padding.paddingLeft) - parseFloat(padding.paddingRight);
      const availableHeight =
        viewport.clientHeight - parseFloat(padding.paddingTop) - parseFloat(padding.paddingBottom);
      const scale = Math.max(0.85, Math.min(availableWidth / width, availableHeight / height, 1.4));
      frame.current.style.width = `${Math.ceil(width * scale)}px`;
      frame.current.style.height = `${Math.ceil(height * scale)}px`;
      el.style.transform = `scale(${scale})`;
    };
    const tick = async () => {
      const r = await api(`api/sessions/${encodeURIComponent(session)}/terminal`);
      if (stop) return;
      const data = r.ok && r.json?.data;
      if (!data) setState('gone');
      else {
        try {
          const Terminal = await loadXterm();
          if (stop) return;
          const cols = data.captureCols || 120;
          const rows = data.captureRows || 40;
          if (!term) {
            term = new Terminal({
              cols,
              rows,
              disableStdin: true,
              cursorBlink: false,
              scrollback: 0,
              fontFamily: "'JetBrains Mono', ui-monospace, monospace",
              fontSize: 13,
              theme: { background: '#0b1014' },
            });
            term.open(frame.current);
            term.textarea?.setAttribute('tabindex', '-1');
          } else if (term.cols !== cols || term.rows !== rows) {
            term.resize(cols, rows);
          }
          if (data.terminalBuffer !== last) {
            last = data.terminalBuffer;
            // An in-stream reset, so the old frame stays up until the new one is parsed.
            term.write('\x1bc' + last, fit);
          }
          setState('live');
        } catch {
          setState('gone');
        }
      }
      timer = setTimeout(tick, HARNESS_POLL_MS);
    };
    tick();
    const observer = new ResizeObserver(fit);
    observer.observe(box.current);
    return () => {
      stop = true;
      clearTimeout(timer);
      observer.disconnect();
      term?.dispose();
    };
  }, [session]);
  return html`<div class="term-view">
    <div class="harness-box" ref=${box} role="region" tabindex="0" aria-label=${`Harness of ${title}, view only`}>
      <div class="harness-frame" ref=${frame}></div>
    </div>
    ${state === 'gone' && html`<p class="harness-note meta">The harness is not running.</p>`}
    <span class="term-readonly">View only</span>
  </div>`;
}

/** One screen's content (the harness copy, a terminal, an edit, a test run or the tasks), for any stage. */
export function ScreenBody({ view, name, tasks, motion }) {
  const scroll = useRef(null);
  const { kind, call, agent, session } = view;
  const title = agent ? name(agent) : '';
  const key = screenKey(view);
  useLayoutEffect(() => {
    if (scroll.current) scroll.current.scrollTop = 0;
  }, [key]);
  return html`<div class="screen-body">
    ${kind === 'live'
      ? html`<${HarnessView} key=${key} session=${session} title=${title} />`
      : html`<div class="screen-scroll" tabindex="0" role="region" aria-label=${SCREEN_LABELS[kind]} ref=${scroll}>
          <div class=${motion ? 'screen-slide' : ''} key=${key}>
            ${kind === 'terminal'
              ? html`<${TerminalPreview} call=${call} agent=${title.toLowerCase()} />`
              : kind === 'editor'
                ? html`<${Editor} preview=${call.screen} />`
                : kind === 'tests'
                  ? html`<${TestRun} call=${call} />`
                  : html`<${Tasks} items=${call?.screen.items} tasks=${tasks} name=${name} />`}
          </div>
        </div>`}
  </div>`;
}

export function SharedScreen({ view, presenter, name, tasks, pinned, setPin, motion, stopShare, data, live }) {
  const pinButton = useRef(null);
  const { kind, agent } = view;
  const title = agent ? name(agent) : '';
  const tabs = screenTabs(agent, data, live?.[agent]?.sessionId);
  return html`<section class="stage" aria-label="Shared screen">
    <div class="stage-head">
      ${presenter && html`<img class="stage-camera" src=${agentAvatar(presenter)} width="40" height="28" alt="" />`}
      <div class="screen-caption" role="status">
        <strong>${title || SCREEN_LABELS[kind]}</strong>
        ${title && html`<span class="meta">${SCREEN_LABELS[kind]}</span>`}
      </div>
      ${tabs.length > 1 &&
      html`<div class="screen-tabs" role="tablist" aria-label="Screen">
        ${tabs.map(
          (tab) =>
            html`<button
              key=${tab.kind}
              role="tab"
              class=${'screen-tab' + (tab.kind === kind ? ' on' : '')}
              aria-selected=${tab.kind === kind}
              onClick=${() => setPin(tab)}
            >
              ${SCREEN_LABELS[tab.kind]}
            </button>`
        )}
      </div>`}
      <div class="screen-stage-controls">
        ${kind !== 'tasks' &&
        html`<button
          class="btn small"
          onClick=${() => {
            pinButton.current?.focus();
            setPin({ kind: 'tasks' });
          }}
        >
          Tasks
        </button>`}
        <button class="btn small" ref=${pinButton} onClick=${() => setPin(pinned ? null : view)}>
          ${pinned ? 'Unpin' : 'Pin'}
        </button>
      </div>
    </div>
    <${ScreenBody} view=${view} name=${name} tasks=${tasks} motion=${motion} />
    ${kind === 'live' &&
    !pinned &&
    html`<div class="stage-actions">
      <button class="btn small" onClick=${stopShare}>Stop sharing</button>
    </div>`}
  </section>`;
}
