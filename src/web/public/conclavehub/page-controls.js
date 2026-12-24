import { html, useLayoutEffect, useRef, useState } from './vendor/htm-preact-standalone-3.1.1.js';
import { api, errorText } from './api.js';
import { markSaved } from './dirty.js';

/** Page title with its one-line lead on the left and the page's own buttons or filters on the right. */
export function PageHead({ title, lead, id, children }) {
  return html`<div class="pg-head">
    <div class="pg-head-text">
      <h1 id=${id}>${title}</h1>
      ${lead && html`<p class="lead">${lead}</p>`}
    </div>
    ${children}
  </div>`;
}

/** A page or section with nothing to show yet: what goes here, and the one thing to do about it. */
export function Empty({ title, children, action }) {
  return html`<div class="pg-empty">
    <strong>${title}</strong>
    ${children && html`<p>${children}</p>`} ${action}
  </div>`;
}

/** Feedback for API-backed content while it loads or when it cannot be shown. */
export function LoadStatus({ value, error = value?.error, loadingText = 'Loading…' }) {
  if (error) return html`<p class="error" role="alert">${error}</p>`;
  if (value === null) return html`<p class="hint" role="status">${loadingText}</p>`;
  return null;
}

export function PromptChips({ label, prompts, onPick, disabled }) {
  return html`<div class="prompt-chips" role="group" aria-label=${label}>
    ${prompts.map(
      ([name, text]) =>
        html`<button key=${name} type="button" class="chip" disabled=${disabled} onClick=${() => onPick(text)}>
          ${name}
        </button>`
    )}
  </div>`;
}

export function ListSearch({ label, value, onInput }) {
  return html`<div class="field list-search">
    <input type="search" aria-label=${label} placeholder=${label + '…'} value=${value} onInput=${onInput} />
  </div>`;
}

export function usePageAction() {
  const locked = useRef(false);
  const [busy, setBusy] = useState('');
  const [result, setResult] = useState({});
  async function run(label, work) {
    if (locked.current) return false;
    locked.current = true;
    setBusy(label);
    setResult({});
    try {
      setResult({ ok: await work() });
      markSaved();
      return true;
    } catch (err) {
      setResult({ error: err.message });
      return false;
    } finally {
      locked.current = false;
      setBusy('');
    }
  }
  return { busy, result, run, clear: () => setResult({}) };
}

export async function actionRequest(path, options, recovery) {
  let r;
  try {
    r = await api(path, options);
  } catch {
    throw new Error('Connection lost. Check your connection to ConclaveHub and try again.');
  }
  if (!r.ok || r.json?.success === false) {
    const message = errorText(r, 'Request failed.');
    throw new Error(recovery ? `${message} ${recovery}` : message);
  }
  return r;
}

export function ActionStatus({ action }) {
  if (action.result.error) return html`<p class="error" role="alert">${action.result.error}</p>`;
  if (action.busy || action.result.ok)
    return html`<p class="hint" role="status">${action.busy || action.result.ok}</p>`;
  return null;
}

/** Closes a popover on Escape or a press outside `ref`. */
export function useDismiss(open, ref, close) {
  useLayoutEffect(() => {
    if (!open) return;
    const down = (e) => ref.current && !ref.current.contains(e.target) && close();
    const key = (e) => e.key === 'Escape' && (e.stopPropagation(), close());
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('click', down, true);
    document.addEventListener('keydown', key, true);
    return () => {
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('click', down, true);
      document.removeEventListener('keydown', key, true);
    };
  }, [open]);
}

/**
 * A menu button's popover: light dismiss (useDismiss), focus on the first item when it
 * opens, Up/Down/Home/End between items, and focus back on the trigger when it closes.
 * `ref` wraps BOTH the trigger and the menu, so a press on the trigger is not "outside".
 */
export function useMenu(open, ref, close) {
  useDismiss(open, ref, close);
  useLayoutEffect(() => {
    const root = ref.current;
    if (!open || !root) return;
    const items = () => [...root.querySelectorAll('[role^="menuitem"]')];
    items()[0]?.focus();
    const nav = (e) => {
      const list = items();
      const i = list.indexOf(document.activeElement);
      const to = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: list.length - 1 }[e.key];
      if (to === undefined || !list.length) return;
      e.preventDefault();
      list[(to + list.length) % list.length].focus();
    };
    root.addEventListener('keydown', nav);
    return () => {
      root.removeEventListener('keydown', nav);
      const a = document.activeElement;
      if (a === document.body || root.contains(a)) root.querySelector('[aria-haspopup="menu"]')?.focus();
    };
  }, [open]);
}

/** A row's ⋯ menu: one button per table row instead of a strip of buttons (docs/LAYOUT_RULES.md). */
export function RowMenu({ label, children }) {
  const [on, setOn] = useState(false);
  const [up, setUp] = useState(false);
  const ref = useRef(null);
  useMenu(on, ref, () => setOn(false));
  const toggle = (e) => {
    // Near the bottom of the window the menu opens upward, or the scroll area cuts it off.
    setUp(innerHeight - e.currentTarget.getBoundingClientRect().bottom < 180);
    setOn(!on);
  };
  return html`<span class="row-menu-wrap table-menu" ref=${ref}>
    <button
      type="button"
      class="row-menu-btn"
      aria-label=${label}
      title=${label}
      aria-haspopup="menu"
      aria-expanded=${on}
      onClick=${toggle}
    >
      ⋯
    </button>
    ${on &&
    html`<div class=${'pop menu-pop' + (up ? ' up' : '')} role="menu" onClick=${() => setOn(false)}>${children}</div>`}
  </span>`;
}

export function segmentsForWindow(w) {
  const id = w?.id || '';
  const lbl = w?.label || '';
  if (id === 'sevenDay' || id === 'sevenDaySonnet' || id === 'sevenDayOpus' || /week|7\s*day/i.test(lbl)) return 7;
  if (id === 'fiveHour' || /5[\s-]*h|\bhour\b/i.test(lbl)) return 5;
  return 0;
}

export function SegmentedUsageBar({ pct, segments = 0, compact = false }) {
  const v = Math.max(0, Math.min(100, Number(pct) || 0));
  const tone = v < 15 ? 'low' : v < 35 ? 'warn' : '';
  if (!segments || segments <= 1) {
    return html`<div class=${compact ? 'usage-pop-bar' : 'limit-win-bar'} aria-hidden="true">
      <span class=${tone} style=${{ width: `${v}%` }}></span>
    </div>`;
  }
  const step = 100 / segments;
  return html`<div
    class=${'seg-bar' + (compact ? ' is-compact' : '')}
    style=${{ gridTemplateColumns: `repeat(${segments}, minmax(0, 1fr))` }}
    aria-hidden="true"
  >
    ${Array.from({ length: segments }, (_, i) => {
      const fill = Math.max(0, Math.min(100, ((v - i * step) / step) * 100));
      return html`<span key=${i} class="seg-cell">
        <span class=${tone} style=${{ width: `${fill}%` }}></span>
      </span>`;
    })}
  </div>`;
}
