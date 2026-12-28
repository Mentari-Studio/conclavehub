/**
 * @fileoverview Help menu and the list of keyboard shortcuts.
 */
import { html, useEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { BASE, link } from '../router.js';
import { useDismiss } from '../page-controls.js';
import { ICON, Icon } from '../chat/icons.js';

const IS_MAC = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent || '');
const MOD = IS_MAC ? '⌘' : 'Ctrl';

/** Keyboard shortcuts that work now (Ctrl+/ opens this list). */
const SHORTCUTS = [
  [`${MOD} K`, 'Global search & jump anywhere'],
  [`${MOD} J`, 'Jump to a channel or DM in this workspace'],
  [`${MOD} Shift F`, 'Search this workspace'],
  ['Alt ↑ / ↓', 'Previous / next channel'],
  ['Alt Shift ↑ / ↓', 'Previous / next unread channel'],
  [`${MOD} /`, 'Show keyboard shortcuts'],
  [`${MOD} Alt ↑ / ↓`, 'Previous / next workspace'],
  ['Enter', 'Send the message'],
  ['Shift Enter', 'New line in the message'],
  ['↑ / ↓, Enter, Esc', 'Move, pick and close in the @mention list'],
  ['Esc', 'Cancel an edit, close a viewer'],
];

function ShortcutsDialog({ onClose }) {
  const box = useRef(null);
  useEffect(() => {
    box.current?.showModal?.();
  }, []);
  return html`<dialog class="shortcuts" ref=${box} onClose=${onClose} onCancel=${onClose} aria-labelledby="sc-title">
    <div class="dlg-head">
      <h2 id="sc-title">Keyboard shortcuts</h2>
      <button class="icon-btn" onClick=${onClose} aria-label="Close" title="Close">×</button>
    </div>
    <table>
      <tbody>
        ${SHORTCUTS.map(
          ([k, what]) =>
            html`<tr key=${k}>
              <td>${what}</td>
              <td>${k.split(' ').map((x) => (x === '/' ? ' / ' : html`<kbd>${x}</kbd>`))}</td>
            </tr>`
        )}
      </tbody>
    </table>
  </dialog>`;
}

/** The help button: keyboard shortcuts for everyone, the Support agent for an admin. */
export function HelpMenu({ me }) {
  const [open, setOpen] = useState(false);
  const [keys, setKeys] = useState(false);
  const box = useRef(null);
  useDismiss(open, box, () => setOpen(false));
  useEffect(() => {
    const key = (e) => {
      if (e.key === '/' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        setKeys((k) => !k);
      }
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, []);
  return html`<div class="help-menu" ref=${box}>
    <button
      class="g-icon"
      aria-haspopup="menu"
      aria-expanded=${open}
      aria-label="Help"
      title="Help"
      onClick=${() => setOpen(!open)}
    >
      <${Icon} d=${ICON.help} size=${18} />
    </button>
    ${open &&
    html`<div class="pop menu-pop me-menu" role="menu">
      <div class="help-cheat" role="presentation">
        <strong>Quick basics</strong>
        <span><code>#general</code> — talk to team</span>
        <span><code>@name</code> — ask one agent</span>
        <span><code>/help</code> — list slash commands</span>
      </div>
      <button role="menuitem" onClick=${() => (setOpen(false), setKeys(true))}>Keyboard shortcuts</button>
      ${me?.role === 'admin' &&
      html`<a role="menuitem" href=${BASE + 'support'} onClick=${(e) => (setOpen(false), link('/support')(e))}
        >Ask Support to change ConclaveHub</a
      >`}
    </div>`}
    ${keys && html`<${ShortcutsDialog} onClose=${() => setKeys(false)} />`}
  </div>`;
}
