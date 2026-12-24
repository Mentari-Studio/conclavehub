/**
 * @fileoverview The look the user chose (theme, density, clock, motion): stored in the browser and applied to the page at import.
 */
import { useEffect, useState } from './vendor/htm-preact-standalone-3.1.1.js';
import { markSaved } from './router.js';
import { AVATAR_STYLES } from './avatar.js';
import { QUALITY } from './character/player.js';
import { meetingSound } from './live-room/room-audio.js';

/** Per device: text size and the face new agents get. */
export const APPEARANCE_KEY = 'conclavehub-appearance';

export function appearance() {
  const defaults = {
    zoom: 1,
    avatarStyle: AVATAR_STYLES[0],
    characterQuality: 'medium',
    meetingSound: meetingSound(),
    clock: 'auto',
    messageDisplay: 'standard',
    theme: 'light',
  };
  try {
    const value = { ...defaults, ...JSON.parse(localStorage.getItem(APPEARANCE_KEY) || '{}') };
    if (!Object.hasOwn(QUALITY, value.characterQuality)) value.characterQuality = defaults.characterQuality;
    value.meetingSound = meetingSound(value.meetingSound);
    return value;
  } catch {
    return defaults;
  }
}

/** Time options for the chosen clock (Settings → Appearance): {} follows the language, else 12- or 24-hour. */
export function clockOpts() {
  const c = appearance().clock;
  return c === '12' ? { hour: 'numeric', hourCycle: 'h12' } : c === '24' ? { hour: '2-digit', hourCycle: 'h23' } : {};
}

export function saveAppearance(changes) {
  const current = appearance();
  const next = { ...current, ...changes, meetingSound: { ...current.meetingSound, ...changes.meetingSound } };
  try {
    localStorage.setItem(APPEARANCE_KEY, JSON.stringify(next));
  } catch {
    // The control still works for this visit when storage is blocked.
  }
  markSaved();
  return next;
}

export function useReducedMotion() {
  const query = '(prefers-reduced-motion: reduce)';
  const [reduced, setReduced] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const media = matchMedia(query);
    const sync = () => setReduced(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);
  return reduced;
}

export const applyAppearance = (value = appearance()) => {
  document.body.style.zoom = String(value.zoom);
  document.body.classList.toggle('msg-compact', value.messageDisplay === 'compact');
  // theme.js painted it before load and follows the system setting; this applies a change made here.
  const dark =
    value.theme === 'dark' || (value.theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
};

applyAppearance();
