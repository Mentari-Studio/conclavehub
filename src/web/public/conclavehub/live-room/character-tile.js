/** @fileoverview A person in a room tile: the 3D character (baked, loaded two at a time), its caption, and who has the spotlight. */
import { html, useEffect, useLayoutEffect, useMemo, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api } from '../api.js';
import { blobToBase64, characterAssetUrl } from '../character/assets.js';
import { meetingCharacter } from '../character/bake.js';
import { create, SIZE } from '../character/player.js';
import { recipeForId } from '../character/presets.js';
import { agentAvatar } from '../avatar.js';
import { captionChunkMs, captionChunks, listenerReaction } from './room-logic.js';

const queue = [];
let loading = 0;

/** Module-level cache of client-baked real Three.js 3D characters (so 3D <-> 2D toggle is instant; bake.js keeps them between visits). */
const bakedCache = new Map();

const uploaded = new Set();
/** Gives the server this meeting character when it holds another, for the Android app. In the background, once per person. */
async function uploadMeeting(id, isAgent, recipe, { version, layout, sheet, room }) {
  if (uploaded.has(id)) return;
  uploaded.add(id);
  try {
    const path = isAgent
      ? `api/agents/${encodeURIComponent(id)}/character/meeting`
      : 'api/conclavehub/profile/character/meeting';
    const r = await api(path);
    if (!r.ok || r.json?.data?.key === version) return;
    const body = { key: version, recipe, layout, sheet: await blobToBase64(sheet), room: await blobToBase64(room) };
    await api(path, { method: 'PUT', body });
  } catch {
    // Only the app misses it, and the next visit tries again.
  }
}

function bakeForParticipant(id, meetingCamera, saved, isAgent) {
  const key = JSON.stringify([id, meetingCamera, saved?.assets.still]);
  if (bakedCache.has(key)) return bakedCache.get(key);
  const job = (async () => {
    const recipe = saved?.recipe ?? recipeForId(id);
    const result = await meetingCharacter(recipe, { meetingCamera });
    if (meetingCamera) void uploadMeeting(id, isAgent, recipe, result);
    return {
      recipe,
      layout: result.layout,
      assets: {
        sheet: URL.createObjectURL(result.sheet),
        room: URL.createObjectURL(result.room),
        still: URL.createObjectURL(result.still),
      },
      baked: true,
    };
  })();
  bakedCache.set(key, job);
  job.catch(() => bakedCache.delete(key));
  return job;
}

function loadSheets() {
  while (loading < 2 && queue.length) {
    const job = queue.shift();
    loading++;
    job().finally(() => {
      loading--;
      loadSheets();
    });
  }
}

export function useTileVisibility(tile) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
    observer.observe(tile.current);
    return () => observer.disconnect();
  }, []);
  return visible;
}

/** Phones held upright and narrow windows have no room for a bubble inside a tile: captions stay on there. */
const CAPTIONS_ONLY = '(max-width: 768px), (hover: none) and (orientation: portrait)';
export function useCaptionsForced() {
  const [forced, setForced] = useState(() => matchMedia(CAPTIONS_ONLY).matches);
  useEffect(() => {
    const query = matchMedia(CAPTIONS_ONLY);
    const update = () => setForced(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return forced;
}

/** Who the spotlight shows: a new speaker takes it only once the last one has held it `hold` ms, people
 * (you, the admin, members) never take it on their own, and when nobody talks the last speaker stays. */
export function useStickySpeaker(candidate, eligible, hold = 3000) {
  const [shown, setShown] = useState('');
  const since = useRef(0);
  const ok = Boolean(candidate) && candidate !== shown && eligible(candidate);
  useEffect(() => {
    if (!ok) return;
    const take = () => {
      since.current = Date.now();
      setShown(candidate);
    };
    const wait = since.current + hold - Date.now();
    if (wait <= 0) return void take();
    const timer = setTimeout(take, wait);
    return () => clearTimeout(timer);
  }, [ok, candidate, hold]);
  return shown;
}

let measureCtx;
/** The caption in a tile's name bar, a chip centred between the name and the host: the whole line when it
 * fits, else as many words as fit (up to seven) at a time, each chunk shown for longer the more words it
 * holds. */
export function TileCaption({ text, rich }) {
  const ref = useRef(null);
  const [fit, setFit] = useState(null); // null while measuring, else { full, width, font }
  const [at, setAt] = useState(0);
  useLayoutEffect(() => {
    setFit(null);
    setAt(0);
  }, [text]);
  useLayoutEffect(() => {
    if (fit) return;
    const box = ref.current;
    const line = box?.firstElementChild;
    if (!line) return;
    // The box spans the whole gap between the name and the host; the chip inside holds the full line.
    const style = getComputedStyle(line);
    const pad = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
    setFit({
      full: line.scrollWidth <= line.clientWidth + 1,
      width: box.clientWidth - pad - 2,
      font: `600 ${style.fontSize} ${style.fontFamily}`,
    });
  }, [fit]);
  useEffect(() => {
    const box = ref.current;
    if (!box) return;
    let width = box.clientWidth;
    const observer = new ResizeObserver(() => {
      if (box.clientWidth === width) return;
      width = box.clientWidth;
      setFit(null);
    });
    observer.observe(box);
    return () => observer.disconnect();
  }, []);
  const parts = useMemo(() => {
    if (!fit || fit.full) return [];
    measureCtx ??= document.createElement('canvas').getContext('2d');
    measureCtx.font = fit.font;
    return captionChunks(text, (chunk) => measureCtx.measureText(chunk).width <= fit.width, 7);
  }, [fit, text]);
  const wordMode = parts.length > 0;
  useEffect(() => {
    if (!wordMode || at >= parts.length - 1) return;
    const timer = setTimeout(() => setAt(at + 1), captionChunkMs(parts[at]));
    return () => clearTimeout(timer);
  }, [wordMode, at, parts]);
  return html`<span ref=${ref} class=${wordMode ? 'call-bubble call-words' : 'call-bubble'} aria-hidden="true"
    >${wordMode ? html`<span key=${at}>${parts[at]}</span>` : html`<span>${rich}</span>`}</span
  >`;
}

export function CharacterTile({
  agent,
  fitFrame = false,
  isHuman = false,
  fallbackSrc = '',
  visible,
  leaving,
  quality,
  pose,
  speech,
  talking = false,
  speaker,
  tiles,
  motion,
  mouthLevel,
  glance,
  layout,
}) {
  const canvas = useRef(null);
  const player = useRef(null);
  const seen = useRef(false);
  const lastVisible = useRef(false);
  const talkingRef = useRef(false);
  lastVisible.current = visible;
  talkingRef.current = Boolean(talking);
  seen.current ||= visible;
  const [bundle, setBundle] = useState(undefined);
  const [status, setStatus] = useState('loading');
  const ready = status === 'ready';
  const [fallback, setFallback] = useState(fallbackSrc);
  const lastNod = useRef(-Infinity);
  const lastBrows = useRef(-Infinity);
  const id = agent.id;
  const hasSavedCharacter = !isHuman && /^character:[a-f0-9]{64}$/.test(agent.avatar ?? '');

  useEffect(() => {
    if (!seen.current || leaving) return;
    let active = true;
    const loadBundle = async () => {
      if (hasSavedCharacter) {
        try {
          const r = await api(`api/agents/${encodeURIComponent(id)}/character`);
          const data = r.ok ? (r.json?.data ?? null) : null;
          if (data && agent.avatar === `character:${data.assets?.still}`) {
            const bundle = fitFrame ? await bakeForParticipant(id, true, data, true).catch(() => data) : data;
            if (active) setBundle(bundle);
            return;
          }
        } catch {
          /* fall through to real-time Three.js 3D bake */
        }
      }
      try {
        const baked = await bakeForParticipant(id, fitFrame, undefined, !isHuman);
        if (active) setBundle(baked);
      } catch {
        if (active) setBundle(null);
      }
    };
    void loadBundle();
    return () => {
      active = false;
    };
  }, [id, hasSavedCharacter, agent.avatar, seen.current, leaving, fitFrame]);

  useEffect(() => {
    if (leaving || bundle === undefined) return;
    if (!bundle) {
      setFallback(fallbackSrc || agentAvatar(agent));
      setStatus('fallback');
      return;
    }
    setStatus('loading');
    const abort = new AbortController();
    const signal = abort.signal;
    const assets = bundle.baked
      ? bundle.assets
      : Object.fromEntries(
          Object.entries(bundle.assets).map(([name, hash]) => [name, characterAssetUrl(id, name, hash)])
        );
    const still = () => {
      if (!signal.aborted) {
        player.current = null;
        setFallback(assets.still || fallbackSrc);
        setStatus('fallback');
      }
    };
    const load = async () => {
      if (signal.aborted) return;
      try {
        const next = await create(canvas.current, {
          ...bundle,
          assets,
          cameraFrame: fitFrame ? canvas.current.parentElement : undefined,
          quality,
          signal,
          paused: true,
          onError: still,
          mouthLevel: () =>
            talkingRef.current ? 0.35 + 0.65 * Math.abs(Math.sin(performance.now() / 85)) : (mouthLevel?.(id) ?? 0),
        });
        if (signal.aborted) return next.destroy();
        player.current = next;
        next.pause(!lastVisible.current);
        setStatus('ready');
        setFallback('');
      } catch {
        still();
      }
    };
    if (quality === 'avatar') void load();
    else {
      queue.push(load);
      loadSheets();
    }
    return () => {
      abort.abort();
      const i = queue.indexOf(load);
      if (i >= 0) queue.splice(i, 1);
      player.current?.destroy();
      player.current = null;
    };
  }, [bundle, id, quality, leaving, fitFrame]);

  useLayoutEffect(() => {
    player.current?.pause(!visible);
  }, [visible, ready]);
  useLayoutEffect(() => {
    player.current?.setState(pose);
  }, [pose, ready]);

  const cue = speech?.by === id ? speech : null;
  useLayoutEffect(() => {
    const p = player.current;
    if (!p || !visible || !motion) return;
    if (cue?.phase === 'breath') p.inhale();
    if (cue?.phase === 'line' || talking) p.speak();
    return () => p.hush();
  }, [cue, talking, visible, motion, ready]);

  useEffect(() => {
    const p = player.current;
    if (!p || !visible || !motion || leaving) return;
    if (!speaker || speaker === id) {
      p.lookAt();
      return;
    }
    const timer = setTimeout(
      () => {
        const from = tiles.current.get(id)?.getBoundingClientRect();
        const to = tiles.current.get(speaker)?.getBoundingClientRect();
        if (!from || !to) return p.lookAt();
        p.lookAt(
          (to.left + to.width / 2 - from.left - from.width / 2) / 200,
          (to.top + to.height / 2 - from.top - from.height / 2) / 200
        );
      },
      250 + Math.random() * 450
    );
    return () => clearTimeout(timer);
  }, [speaker, visible, motion, ready, leaving, layout]);

  useEffect(() => {
    if (glance?.id === id && visible && motion) player.current?.glance();
  }, [glance]);

  const line = speech?.phase === 'line' && speech.by !== id ? speech : null;
  useEffect(() => {
    const p = player.current;
    if (!p || !line || !visible || !motion || leaving) return;
    const reaction = listenerReaction(line.text, agent);
    if (!reaction.nod && !reaction.brows) return;
    const timer = setTimeout(
      () => {
        const now = performance.now();
        if (reaction.nod && now - lastNod.current >= 8000) {
          p.nod();
          lastNod.current = now;
        }
        if (reaction.brows && now - lastBrows.current >= 8000) {
          p.brows();
          lastBrows.current = now;
        }
      },
      250 + Math.random() * 450
    );
    return () => clearTimeout(timer);
  }, [line, visible, motion, ready, leaving]);

  const pending = status === 'loading' && !leaving;
  // While the 3D avatar loads, its pre-rendered still (saved characters), else the 2D avatar, stands in.
  const poster =
    (bundle?.baked && bundle.assets.still) ||
    (hasSavedCharacter ? characterAssetUrl(id, 'still', agent.avatar.slice('character:'.length)) : fallbackSrc);
  const src = leaving
    ? fallbackSrc || agentAvatar(agent)
    : status === 'fallback'
      ? fallback || fallbackSrc
      : pending
        ? poster
        : '';
  return html`<canvas
      class=${fitFrame ? 'tile-character tile-camera-frame' : 'tile-character'}
      ref=${canvas}
      width=${SIZE}
      height=${SIZE}
      hidden=${!ready || leaving}
      aria-hidden="true"
    ></canvas>
    ${pending &&
    visible &&
    html`<span class="tile-avatar-loading" role="status" aria-label="Loading 3D avatar"></span>`}
    ${src &&
    html`<img
      class=${'tile-character tile-character-fallback' + (pending ? ' tile-character-poster' : '')}
      src=${src}
      alt=""
      loading="lazy"
      decoding="async"
      onError=${(e) => {
        const backup = fallbackSrc || agentAvatar({ ...agent, avatar: '' });
        if (e.currentTarget.getAttribute('src') !== backup) e.currentTarget.src = backup;
      }}
    />`}`;
}
