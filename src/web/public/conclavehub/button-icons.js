/**
 * @fileoverview Every text button gets its icon here, by its first word, so the same action looks the same on every
 * page and a new button needs nothing extra. A button that already holds an icon or other markup is left alone.
 */
import { h, options } from './vendor/htm-preact-standalone-3.1.1.js';

const PATHS = {
  check: 'M5 12.5l4.5 4.5L19 7.5',
  cross: 'M6 6l12 12M18 6L6 18',
  plus: 'M12 5v14M5 12h14',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5',
  pencil: 'M4 20l1-4L16 5l3 3L8 19zM14 7l3 3',
  redo: 'M20 11a8 8 0 1 0-2 6M20 4v7h-7',
  undo: 'M4 11a8 8 0 1 1 2 6M4 4v7h7',
  copy: 'M9 9h11v11H9zM5 15H4V4h11v1',
  download: 'M12 4v11M7 10l5 5 5-5M5 20h14',
  upload: 'M12 15V4M7 9l5-5 5 5M5 20h14',
  play: 'M8 5l11 7-11 7z',
  stop: 'M6 6h12v12H6z',
  open: 'M7 17L17 7M9 7h8v8',
  eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6',
  send: 'M4 12l16-8-6 16-3-7z',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14M16 16l4 4',
  back: 'M19 12H5M11 6l-6 6 6 6',
  next: 'M5 12h14M13 6l6 6-6 6',
  box: 'M4 5h16v4H4zM6 9v10h12V9M10 13h4',
  pin: 'M9 4h6l-1 6 3 3H7l3-3zM12 13v7',
  chat: 'M4 5h16v11H10l-4 4v-4H4z',
  pause: 'M8 5v14M16 5v14',
  merge: 'M6 4v16M18 9a5 5 0 0 1-5 5H6M18 9a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5',
  clock: 'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16M12 8v4l3 2',
};
const WORDS = {
  check: 'accept approve approved save use apply done set turn yes copied',
  cross: 'reject deny cancel close dismiss clear discard block',
  plus: 'add new create make follow-up teach',
  trash: 'delete remove forget',
  pencil: 'edit rename change',
  redo: 'retry refresh restart try check redo repair reset',
  undo: 'undo restore revert unarchive',
  copy: 'copy',
  download: 'download install export back-up',
  upload: 'upload import share',
  play: 'start run wake resume',
  stop: 'stop',
  pause: 'interrupt pause',
  open: 'open join manage go sessions',
  eye: 'see view preview review show summary details all',
  send: 'send post forward',
  search: 'search browse browse… choose',
  back: 'back',
  next: 'next continue skip',
  box: 'archive',
  pin: 'pin unpin pinned',
  chat: 'answer thread',
  clock: 'history',
  merge: 'merge',
};
const ICON_OF = new Map(Object.entries(WORDS).flatMap(([icon, words]) => words.split(' ').map((w) => [w, icon])));

/** The icon for a button's words, or undefined. "+ Add" and "‹ Back" carry a typed sign that the icon replaces. */
export function iconFor(label) {
  const text = label.trim().toLowerCase();
  if (text === 'open thread') return 'chat';
  if (text.startsWith('back up')) return 'download';
  return ICON_OF.get(text.replace(/^[+‹]\s*/, '').split(/\s/)[0]);
}

const before = options.vnode;
options.vnode = (v) => {
  before?.(v);
  if ((v.type !== 'button' && v.type !== 'a') || !/(^| )btn( |$)/.test(v.props.class ?? '')) return;
  const parts = [v.props.children].flat().filter((c) => c != null && c !== false && c !== true);
  if (!parts.length || !parts.every((c) => typeof c === 'string' || typeof c === 'number')) return;
  const label = parts.join('');
  const icon = iconFor(label);
  if (!icon) return;
  v.props.children = [
    h(
      'svg',
      { class: 'btn-icon', viewBox: '0 0 24 24', width: 16, height: 16, 'aria-hidden': 'true' },
      h('path', { d: PATHS[icon] })
    ),
    h('span', null, label.trim().replace(/^[+‹]\s*/, '')),
  ];
};
