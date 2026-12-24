/**
 * @fileoverview Where every tile goes: the grid with its pages, the speaker view with the others beside or
 * below, and the slide of a tile that changes place.
 */
import { useEffect, useLayoutEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { GRID_PAGER_H, focusSideFit, galleryLayout, gridPageSize } from './room-logic.js';

/**
 * @param ids      everyone with a tile, in order
 * @param first    who gets the first place (the presenter or the pinned one), or ''
 * @param focus    speaker view instead of the grid
 * @param screen   a shared screen takes the room; the tiles become a small strip
 * @param panel    a side panel is open
 * @param motion   tiles may slide
 * @param layoutKey anything else that moves tiles, as a string
 */
export function useGallery({ ids, first, focus, screen, panel, motion, layoutKey }) {
  const gallery = useRef(null);
  const tiles = useRef(new Map()); // id -> element
  const positions = useRef(new Map());
  const [side, setSide] = useState(false);
  const [fit, setFit] = useState({ cols: 1, rows: 3 });
  const [participantPage, setParticipantPage] = useState(0);
  const [gridPer, setGridPer] = useState(100);
  const [gridPage, setGridPage] = useState(0);

  const order = [...ids];
  const at = first ? order.indexOf(first) : -1;
  if (at > 0) order.unshift(...order.splice(at, 1));

  // Speaker view: one large camera, the others in pages.
  const focusLayout = focus && !screen && order.length > 0;
  const otherCount = Math.max(0, order.length - 1);
  const columns = side && !panel ? Math.min(fit.cols, otherCount || 1) : 1;
  const perPage = columns * (side ? fit.rows : 3);
  const pageCount = Math.max(1, Math.ceil(otherCount / perPage));
  const page = Math.min(participantPage, pageCount - 1);
  const pageStart = page * perPage + 1;
  const pageEnd = Math.min(order.length, pageStart + perPage);

  // Grid view pages instead of shrinking tiles under their minimum height (gridPageSize).
  const gridLayout = !focus && !screen && order.length > 0;
  const gridPages = gridLayout ? Math.max(1, Math.ceil(order.length / gridPer)) : 1;
  const gridPageNow = Math.min(gridPage, gridPages - 1);
  const gridStart = gridPageNow * gridPer;
  const gridEnd = Math.min(order.length, gridStart + gridPer);
  const shownCount = gridPages > 1 ? gridEnd - gridStart : order.length;

  useLayoutEffect(() => {
    if (!focusLayout) return;
    const el = gallery.current;
    const measure = () => {
      const minSideWidth = panel && window.innerWidth > 900 ? 560 : 800;
      // A wide or landscape box puts the others beside the camera; a phone landscape is short, not narrow.
      const w = el.clientWidth;
      const h = el.clientHeight;
      setSide(w >= minSideWidth || (w >= 480 && w > h * 1.6));
      const gap = parseFloat(getComputedStyle(el).getPropertyValue('--focus-gap')) || 0;
      const next = focusSideFit(otherCount, w, h, gap, panel ? 1 : 2);
      setFit((old) => (old.cols === next.cols && old.rows === next.rows ? old : next));
      el.style.setProperty('--focus-camera-width', `${next.camera}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [focusLayout, panel, otherCount]);
  useEffect(() => {
    setParticipantPage((current) => (focus ? Math.min(current, pageCount - 1) : 0));
  }, [focus, pageCount]);

  const layout = JSON.stringify([order, focus, panel, !!screen, page, side, gridPageNow, gridPer, layoutKey]);
  // Zoom-style gallery: tiles take the size that fills the room for this many people. Runs before the slide below.
  useLayoutEffect(() => {
    const el = gallery.current;
    if (!el?.classList.contains('fit')) return;
    const fill = () => {
      const count = el.querySelectorAll(':scope > .tile:not([hidden])').length;
      if (!count) return;
      // Tiles keep 16:9, so a short screen gets smaller tiles (or one row) instead of stretched letterboxes.
      const gap = parseFloat(getComputedStyle(el).columnGap) || 0;
      const phone = matchMedia('(max-width: 768px)').matches;
      const per = gridPageSize(order.length, el.clientWidth, el.clientHeight, gap, phone);
      setGridPer(per);
      const height = el.clientHeight - (per < order.length ? GRID_PAGER_H : 0);
      const { cols, width } = galleryLayout(count, el.clientWidth, height, gap, 16 / 9);
      el.style.setProperty('--tile-w', `${width}px`);
      el.style.setProperty('--fit-cols', String(cols));
    };
    fill();
    const observer = new ResizeObserver(fill);
    observer.observe(el);
    return () => observer.disconnect();
  }, [layout]);
  useLayoutEffect(() => {
    const prior = positions.current;
    positions.current = new Map();
    const animations = [];
    for (const [a, el] of tiles.current) {
      if (el.hidden) continue;
      const rect = el.getBoundingClientRect();
      positions.current.set(a, rect);
      if (!motion || !el.animate || el.classList.contains('leaving')) continue;
      const old = prior.get(a);
      if (!old) {
        const from = { opacity: 0, scale: '.92' };
        animations.push(el.animate([from, { opacity: 1, scale: '1' }], 350));
        continue;
      }
      const dx = old.left - rect.left;
      const dy = old.top - rect.top;
      const sx = rect.width ? old.width / rect.width : 1;
      const sy = rect.height ? old.height / rect.height : 1;
      if (dx || dy || sx !== 1 || sy !== 1) {
        const from = { transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})` };
        animations.push(el.animate([from, { transform: 'none' }], { duration: 340, easing: 'ease-out' }));
      }
    }
    return () => animations.forEach((animation) => animation.cancel());
  }, [layout, motion]);

  const paged = gridPages > 1;
  const pager = paged
    ? { dots: true, page: gridPageNow, count: gridPages, go: (step) => setGridPage(gridPageNow + step) }
    : focusLayout && pageCount > 1
      ? { dots: false, page, count: pageCount, go: (step) => setParticipantPage(page + step) }
      : null;
  return {
    gallery,
    tiles,
    order,
    layout,
    /** Previous / next page of people, or null when everyone fits. */
    pager,
    turnPage: (step) => pager && pager.page + step >= 0 && pager.page + step < pager.count && pager.go(step),
    isHidden: (i) =>
      (focusLayout && i > 0 && (i < pageStart || i >= pageEnd)) || (paged && (i < gridStart || i >= gridEnd)),
    className:
      'gallery' +
      (screen ? ' small' : focus ? ' call-focus' : ' fit') +
      (focusLayout && side ? ' focus-side' : '') +
      (focusLayout && columns === 2 && (pageEnd - pageStart) % 2 === 1 ? ' focus-odd-row' : '') +
      (pager && !paged ? ' has-focus-pages' : '') +
      (paged ? ' grid-paged' : '') +
      ` n${Math.min(shownCount, 6)}`,
    style: {
      '--call-tiles': Math.max(1, focusLayout ? pageEnd - pageStart : otherCount),
      '--gallery-rows-wide': Math.ceil(shownCount / 3),
      '--gallery-rows-narrow': Math.ceil(shownCount / 2),
      '--focus-columns': columns,
      '--focus-rows': Math.max(1, Math.ceil((pageEnd - pageStart) / columns)),
    },
  };
}
