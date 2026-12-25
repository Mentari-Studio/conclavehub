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
 * The agent's harness as a view-only copy: resizes the tmux pane to fit the Live Room stage,
 * then fetches and draws the visible tmux frame in our own xterm. No keyboard input is sent.
 */
function HarnessView({ session, title }) {
  const box = useRef(null);
  const frame = useRef(null);
  const [state, setState] = useState('loading');
  useEffect(() => {
    let stop = false;
    let term;
    let timer;
    let resizeTimer;
    let last = '';
    let lastSent = null;
    const viewportMetrics = () => {
      const viewport = box.current;
      if (!viewport) return null;
      const padding = getComputedStyle(viewport);
      const availableWidth = viewport.clientWidth - parseFloat(padding.paddingLeft) - parseFloat(padding.paddingRight);
      const availableHeight =
        viewport.clientHeight - parseFloat(padding.paddingTop) - parseFloat(padding.paddingBottom);
      if (availableWidth <= 0 || availableHeight <= 0) return null;
      return { availableWidth, availableHeight };
    };
    const measureTargetSize = () => {
      const m = viewportMetrics();
      if (!m) return null;
      const el = term?.element;
      const cellW = el?.offsetWidth && term?.cols ? el.offsetWidth / term.cols : 7.8;
      const cellH = el?.offsetHeight && term?.rows ? el.offsetHeight / term.rows : 17;
      const cols = Math.max(40, Math.min(240, Math.floor(m.availableWidth / cellW)));
      const rows = Math.max(12, Math.min(80, Math.floor(m.availableHeight / cellH)));
      return { cols, rows };
    };
    const syncPtySize = async (force = false) => {
      const next = measureTargetSize();
      if (!next) return false;
      if (!force && lastSent && lastSent.cols === next.cols && lastSent.rows === next.rows) return false;
      lastSent = next;
      try {
        await api(`api/sessions/${encodeURIComponent(session)}/resize`, {
          method: 'POST',
          body: { cols: next.cols, rows: next.rows, force: true },
        });
        return true;
      } catch {
        return false;
      }
    };
    const fit = () => {
      const el = term?.element;
      const m = viewportMetrics();
      if (!el?.offsetWidth || !el.offsetHeight || !m || !frame.current) return;
      const { offsetWidth: width, offsetHeight: height } = el;
      const scale = Math.max(0.4, Math.min(m.availableWidth / width, m.availableHeight / height, 1.4));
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
    void (async () => {
      if (await syncPtySize()) await new Promise((r) => setTimeout(r, 80));
      if (!stop) void tick();
    })();
    const observer = new ResizeObserver(() => {
      fit();
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        void syncPtySize().then((resized) => {
          if (resized && !stop) {
            clearTimeout(timer);
            void tick();
          }
        });
      }, 180);
    });
    observer.observe(box.current);
    return () => {
      stop = true;
      clearTimeout(timer);
      clearTimeout(resizeTimer);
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
