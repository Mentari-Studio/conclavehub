/**
 * @fileoverview Navigation on a phone: the bottom bar and its menu.
 */
import { ActionDot, actionLabel } from '../action-dot.js';
import { html, useEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api } from '../api.js';
import { NAV } from '../nav.js';
import { BASE, currentPath, link } from '../router.js';
import { WorkspaceLogo } from '../workspace/workspace-logo.js';
import { useDismiss } from '../page-controls.js';
import { cachedRail } from './team-bar.js';
import { Icon } from '../chat/icons.js';
import { enc } from '../chat/shared.js';
import { StopButton } from '../chat/stop-button.js';

const PHONE_HOME = ['/home', 'Home', 'M3 11l9-8 9 8M5 9.5V21h5v-6h4v6h5V9.5'];

const PHONE_SUPPORT = [
  '/support',
  'Support',
  'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3M12 17h.01',
];

const PHONE_TABS = [['/activity'], ['/tasks', 'Tasks'], ['/agents']];

// the rest is one tap away under More
const isHere = (p) => currentPath() === p || currentPath().startsWith(p + '/');

const PHONE_MENU = 'conclavehub:phone-menu';

/** Phones hide the workspace bar; this side panel carries it instead: workspaces, every page, stop. */
export function PhoneNav({ badges = {}, admin }) {
  const waiting = Object.values(badges).reduce((n, count) => n + count, 0);
  const [open, setOpen] = useState(false);
  const [spaces, setSpaces] = useState(null);
  const ref = useRef(null);
  useEffect(() => {
    const show = () => setOpen(true);
    window.addEventListener(PHONE_MENU, show);
    return () => window.removeEventListener(PHONE_MENU, show);
  }, []);
  useEffect(() => {
    if (!open) return;
    ref.current?.showModal();
    setSpaces(cachedRail());
    api('api/workspaces').then((r) => r.ok && setSpaces(r.json.data));
  }, [open]);
  const close = () => setOpen(false);
  const row = (p, label, icon, count) =>
    html`<li key=${p}>
      <a
        href=${BASE + p.slice(1)}
        aria-label=${actionLabel(label, count)}
        aria-current=${isHere(p) ? 'page' : undefined}
        onClick=${(e) => {
          close();
          link(p)(e);
        }}
        >${icon}<span>${label}</span>${count > 0 && html`<${ActionDot} />`}</a
      >
    </li>`;
  const page = ([p, label, d]) => row(p, label, html`<${Icon} d=${d} />`, badges[p]);
  return html`<div class="g-phone">
    <button
      class="g-phone-btn"
      aria-haspopup="dialog"
      aria-expanded=${open}
      aria-label=${actionLabel('Menu', waiting)}
      onClick=${() => setOpen(true)}
    >
      ☰ ${waiting > 0 && html`<${ActionDot} />`}
    </button>
    ${open &&
    html`<dialog
      ref=${ref}
      class="phone-menu"
      aria-label="Menu"
      onClose=${close}
      onClick=${(e) => e.target === ref.current && close()}
    >
      <div class="phone-menu-head">
        <img src="conclavehub/logo.png" alt="" width="24" height="24" />
        <strong>ConclaveHub</strong>
        <button type="button" aria-label="Close menu" onClick=${close}>×</button>
      </div>
      <nav aria-label="Menu">
        <h2>Workspaces</h2>
        <ul>
          ${(spaces ?? []).map((w) => row('/w/' + enc(w.id), w.name, html`<${WorkspaceLogo} ws=${w} />`))}
          ${page(['/home', 'All workspaces', PHONE_HOME[2]])}
        </ul>
        <h2>Pages</h2>
        <ul>
          ${NAV.filter(([p]) => p !== '/settings').map(page)}
        </ul>
        <hr />
        <ul>
          ${page(PHONE_SUPPORT)} ${page(NAV.find(([p]) => p === '/settings'))}
        </ul>
      </nav>
      ${admin && html`<div class="phone-menu-foot"><${StopButton} /></div>`}
    </dialog>`}
  </div>`;
}

/** Phones, on every page but a chat (its composer needs the room): the main places under the thumb; More opens the bar upward. */
export function PhoneTabs({ badges = {}, admin = false }) {
  const [open, setOpen] = useState(false);
  const [spaces, setSpaces] = useState(null);
  const ref = useRef(null);
  const sheet = useRef(null);
  const close = () => {
    if (sheet.current?.contains(document.activeElement)) ref.current.querySelector('.phone-more').focus();
    setOpen(false);
  };
  useDismiss(open, ref, close);
  useEffect(() => {
    if (!open) return;
    sheet.current?.focus();
    setSpaces(cachedRail());
    api('api/workspaces').then((r) => r.ok && setSpaces(r.json.data));
  }, [open]);
  const tabs = [
    PHONE_HOME,
    ...PHONE_TABS.map(([p, short]) => {
      const [, label, d] = NAV.find(([x]) => x === p);
      return [p, short ?? label, d];
    }),
  ];
  const elsewhere = Object.entries(badges).reduce((n, [p, k]) => n + (tabs.some(([t]) => t === p) ? 0 : k), 0);
  const go = (p) => (e) => {
    close();
    link(p)(e);
  };
  const tile = (p, label, icon) =>
    html`<li key=${p}>
      <a
        href=${BASE + p.slice(1)}
        aria-label=${actionLabel(label, badges[p])}
        aria-current=${isHere(p) ? 'page' : undefined}
        onClick=${go(p)}
        >${icon}<span class="phone-tile-name">${label}</span>${badges[p] > 0 && html`<${ActionDot} />`}</a
      >
    </li>`;
  const rest = [...NAV.filter(([p]) => p !== '/settings'), PHONE_SUPPORT, NAV.find(([p]) => p === '/settings')];
  return html`<nav class="phone-tabs" aria-label="Main" ref=${ref}>
    ${open &&
    html`<div class="phone-scrim" onClick=${close}></div>
      <div class="phone-sheet" id="phone-sheet" role="group" aria-label="More" tabindex="-1" ref=${sheet}>
        ${spaces?.length > 0 &&
        html`<h2>Workspaces</h2>
          <ul>
            ${spaces.map((w) => tile('/w/' + enc(w.id), w.name, html`<${WorkspaceLogo} ws=${w} />`))}
          </ul>`}
        <h2>Pages</h2>
        <ul>
          ${rest
            .filter(([p]) => !tabs.some(([t]) => t === p))
            .map(([p, label, d]) => tile(p, label, html`<${Icon} d=${d} size=${22} />`))}
        </ul>
        ${admin && html`<div class="phone-sheet-foot"><${StopButton} /></div>`}
      </div>`}
    ${tabs.map(
      ([p, label, d]) =>
        html`<a
          key=${p}
          href=${BASE + p.slice(1)}
          onClick=${go(p)}
          aria-current=${isHere(p) ? 'page' : undefined}
          aria-label=${actionLabel(label, badges[p])}
          ><${Icon} d=${d} size=${22} /><span>${label}</span>${badges[p] > 0 && html`<${ActionDot} />`}</a
        >`
    )}
    <button
      type="button"
      aria-expanded=${open}
      aria-controls="phone-sheet"
      aria-label=${actionLabel('More', elsewhere)}
      class=${'phone-more' + (open || !tabs.some(([p]) => isHere(p)) ? ' on' : '')}
      onClick=${() => (open ? close() : setOpen(true))}
    >
      <${Icon} d=${open ? 'M6 9l6 6 6-6' : 'M4 6h16M4 12h16M4 18h16'} size=${22} /><span>More</span>${elsewhere > 0 &&
      html`<${ActionDot} />`}
    </button>
  </nav>`;
}
