/** @fileoverview The Live Room's keyboard: shortcuts, closing its small menus, and room for a phone's keyboard. */
import { useEffect, useLayoutEffect, useRef } from '../vendor/htm-preact-standalone-3.1.1.js';

/** [key, what it does], for the help dialog. */
export const SHORTCUTS = [
  ['M', 'Mute or unmute sound'],
  ['T', 'Toggle transcript'],
  ['L', 'Toggle agents list'],
  ['G', 'Switch grid and speaker layout'],
  ['C', 'Captions on or off'],
  ['J / K', 'Spotlight next or previous agent'],
  ['?', 'Show shortcuts'],
];

/** Runs `actions[key]` for a plain key press outside a field. `close` answers Escape while a panel is open. */
export function useRoomShortcuts({ actions, close, blocked }) {
  const handler = useRef(null);
  handler.current = (e) => {
    const target = e.target;
    if (e.key === 'Escape' && close && !e.defaultPrevented && !blocked() && target.closest?.('.meeting')) {
      close();
      e.preventDefault();
      return;
    }
    if (
      e.defaultPrevented ||
      e.isComposing ||
      e.repeat ||
      e.altKey ||
      e.ctrlKey ||
      e.metaKey ||
      (e.shiftKey && e.key !== '?') ||
      blocked() ||
      target.closest?.('.meeting-activity-details, .activity-tree, .screen-scroll') ||
      target.isContentEditable ||
      target.closest?.('input, textarea, select, [role="textbox"]')
    )
      return;
    const run = actions[e.key.toLowerCase()];
    if (!run) return;
    run(e);
    e.preventDefault();
  };
  useEffect(() => {
    const key = (e) => handler.current(e);
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, []);
}

/** Closes the toolbar's menus (`details.mpop`) on Escape, on a click elsewhere, or when a frame takes the focus. */
export function useMenuDismiss() {
  useEffect(() => {
    let frameFocus;
    const openMenus = () => document.querySelectorAll('details.mpop[open]');
    const dismissOutside = (target) => {
      for (const d of openMenus()) if (!d.contains(target)) d.open = false;
    };
    const onOutside = (e) => dismissOutside(e.target);
    const onFrameFocus = () => {
      clearTimeout(frameFocus);
      // A click in a shared terminal reaches only the iframe document.
      frameFocus = setTimeout(() => {
        if (document.activeElement?.matches('.term-frame')) dismissOutside(document.activeElement);
      });
    };
    const onEsc = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      for (const d of openMenus()) {
        const restoreFocus = d.contains(document.activeElement);
        d.open = false;
        if (restoreFocus) d.querySelector('summary')?.focus();
        e.preventDefault();
      }
    };
    document.addEventListener('keydown', onEsc);
    document.addEventListener('pointerdown', onOutside, true);
    document.addEventListener('click', onOutside, true);
    window.addEventListener('blur', onFrameFocus);
    return () => {
      document.removeEventListener('keydown', onEsc);
      document.removeEventListener('pointerdown', onOutside, true);
      document.removeEventListener('click', onOutside, true);
      window.removeEventListener('blur', onFrameFocus);
      clearTimeout(frameFocus);
    };
  }, []);
}

/** Keeps the thread panel above a phone's on-screen keyboard while its text box is in use. */
export function useKeyboardInset(root, deps) {
  useLayoutEffect(() => {
    const room = root.current;
    const viewport = window.visualViewport;
    if (!room || !viewport) return;
    let frame;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const panel = room.querySelector('.live-thread-panel');
        const editing =
          panel?.contains(document.activeElement) &&
          document.activeElement.matches('textarea, input, [contenteditable="true"]');
        const keyboard =
          viewport.scale === 1 &&
          window.innerHeight - viewport.height > 100 &&
          (editing || (panel && room.hasAttribute('data-live-keyboard')));
        room.toggleAttribute('data-live-keyboard', !!keyboard);
        if (keyboard) {
          const available = viewport.offsetTop + viewport.height - room.getBoundingClientRect().top;
          room.style.setProperty('--live-keyboard-height', `${Math.max(0, Math.floor(available))}px`);
        } else {
          room.style.removeProperty('--live-keyboard-height');
        }
      });
    };
    viewport.addEventListener('resize', update);
    viewport.addEventListener('scroll', update);
    room.addEventListener('focusin', update);
    room.addEventListener('focusout', update);
    update();
    return () => {
      cancelAnimationFrame(frame);
      viewport.removeEventListener('resize', update);
      viewport.removeEventListener('scroll', update);
      room.removeEventListener('focusin', update);
      room.removeEventListener('focusout', update);
    };
  }, deps);
}
