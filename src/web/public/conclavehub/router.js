/** @fileoverview ConclaveHub client router: paths relative to <base href>, history API, link handler. */

import { isDirty, markSaved } from './dirty.js';
import { appUpdated } from './events.js';
import { uiConfirm } from './modal.js';
export { markSaved };

export const BASE = new URL(document.baseURI).pathname; // always ends with '/'

/** App path ('/login') from the address bar, without the mount prefix. */
export function currentPath() {
  const p = location.pathname;
  return p.startsWith(BASE) ? '/' + p.slice(BASE.length) : p;
}

let rerender = () => {};
/** App sets this to its own re-render. */
export function onNavigate(fn) {
  rerender = fn;
}

let here = globalThis.location?.href ?? '';

async function mayLeave() {
  if (isDirty()) {
    const ok = await uiConfirm('You have unsaved changes. Leave this page and lose them?', {
      title: 'Unsaved changes',
      tone: 'warn',
      confirmText: 'Leave page',
      cancelText: 'Stay',
    });
    if (!ok) return false;
  }
  markSaved();
  return true;
}

export function navigate(path, replace = false) {
  const url = BASE + path.replace(/^\//, '');
  // A replace is a redirect the app makes on its own (after a save, a login), never a user leaving.
  const go = () => {
    if (appUpdated() && !replace) return location.assign(url); // the server was updated: load its pages, not our old ones
    history[replace ? 'replaceState' : 'pushState'](null, '', url);
    here = location.href;
    rerender();
  };
  if (replace || !isDirty()) {
    if (!replace) markSaved();
    go();
    return;
  }
  void mayLeave().then((ok) => ok && go());
}
window.addEventListener('popstate', () => {
  if (!isDirty()) {
    here = location.href;
    rerender();
    return;
  }
  const dest = location.href;
  history.pushState(null, '', here);
  void mayLeave().then((ok) => {
    if (!ok) return;
    history.replaceState(null, '', dest);
    here = dest;
    rerender();
  });
});

/** onClick for an in-app <a>: keeps ctrl/cmd-click as a new tab. */
export function link(path) {
  return (e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    navigate(path);
  };
}
