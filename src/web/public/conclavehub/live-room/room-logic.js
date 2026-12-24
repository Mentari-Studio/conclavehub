/** Pure rules of the Live Room: what a person is doing, whose line is next, and how the tiles fit. */
const STATE = {
  needs: ['Needs approval', 'needs', '✋'],
  speaking: ['Speaking', 'listening', '💬'],
  working: ['Working', 'working', '💻'],
  waiting: ['Waiting for a turn', 'listening', '⌛'],
  done: ['Finished', 'done', '🎉'],
  idle: ['Idle', 'listening', '💭'],
  offline: ['Offline', 'listening'],
  rest: ['Not started', 'listening'],
};

/** How agent `id` looks in the room. `live` is its session, `speaker` who talks now, `activity` its last tool calls. */
export function tileState(room, id, live, approval, speaker, activity) {
  const mood = approval
    ? 'needs'
    : speaker === id
      ? 'speaking'
      : activity?.active
        ? 'working'
        : !live
          ? 'offline'
          : live.working
            ? 'working'
            : room.queue.includes(id)
              ? 'waiting'
              : !room.round && room.turns.some((turn) => turn.by === id)
                ? 'done'
                : live.sessionId
                  ? 'idle'
                  : 'rest';
  const [label, pose, thought] = STATE[mood];
  return { mood, pose: !activity?.active && pose === 'working' ? 'listening' : pose, thought, label };
}

const priority = Object.keys(STATE);

export function urgencyOrder(ids, states) {
  return [...ids].sort((a, b) => priority.indexOf(states[a].mood) - priority.indexOf(states[b].mood));
}

export function stepSpotlight(ids, current, step) {
  const index = ids.indexOf(current);
  const start = index < 0 ? (step > 0 ? -1 : 0) : index;
  return ids[(start + step + ids.length) % ids.length];
}

const good = /\b(fixed|passed|success|solved|excellent|berhasil|lulus|selesai|bagus)\b/iu;
const bad = /\b(failed|error|blocked|broken|regression|gagal|galat|rusak|terhambat)\b/iu;

export function news(text) {
  if (bad.test(text)) return 'bad';
  return good.test(text) ? 'good' : null;
}

const sentences = new Intl.Segmenter('en', { granularity: 'sentence' });

export function splitSpeech(text) {
  return text
    .split(/\n+/)
    .flatMap((line) => Array.from(sentences.segment(line), ({ segment }) => segment.trim()).filter(Boolean));
}

export const BREATH_MS = 360;
export const SETTLE_MS = 400;

/** At most this many bubbles wait, so speech never falls minutes behind the transcript. */
const MAX_QUEUED = 40;

export function speechLines(turn) {
  const lines = splitSpeech(turn.text);
  return lines.map((text, i) => ({
    by: turn.by,
    text,
    breath: i === 0,
    settle: i === lines.length - 1,
    ms: Math.max(1100, Math.min(6200, text.length * 55)),
  }));
}

export function enqueueSpeech(queue, turns, participants) {
  const next = [...queue, ...turns.filter((turn) => participants.includes(turn.by)).flatMap(speechLines)];
  return queue.length && next.length > MAX_QUEUED
    ? [next[0], ...next.slice(1 - MAX_QUEUED)]
    : next.slice(0, MAX_QUEUED);
}

export function listenerReaction(line, agent) {
  const words = new Set(line.toLowerCase().match(/[\p{L}\p{N}_-]+/gu));
  const named =
    words.has(agent.id.toLowerCase()) ||
    (agent.name &&
      new RegExp(
        `(?:^|[^\\p{L}\\p{N}_-])${agent.name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[^\\p{L}\\p{N}_-])`,
        'u'
      ).test(line.toLowerCase()));
  const tone = news(line);
  return { nod: !!named || tone === 'good', brows: tone === 'bad' };
}

/** Pure: the column count and tile width (px) that give the largest tiles of `ratio` in a w × h box. */
export function galleryLayout(n, w, h, gap, ratio) {
  let best = { cols: 1, width: 0 };
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols);
    const tw = Math.min((w - gap * (cols - 1)) / cols, ((h - gap * (rows - 1)) / rows) * ratio);
    if (tw > best.width) best = { cols, width: tw };
  }
  return { cols: best.cols, width: Math.max(0, Math.floor(best.width)) };
}

/**
 * Pure: the focus layout beside the camera, for `n` other tiles in a w × h gallery. A page holds as many
 * rows (1 to 3) as fit at 90px or more; side tiles stay 16:9 at their row height. Of 1 to `maxCols` side
 * columns it takes the one whose camera is nearest a 2:1 frame, counting it against a layout that has to
 * page the others when another would show them all, and against a camera under half the gallery (the
 * speaker stays the biggest thing on screen). The camera is never under 1.5 side tiles or 40% of the width.
 * Returns the column and row counts and the camera width in px.
 */
export function focusSideFit(n, w, h, gap, maxCols = 2) {
  const maxRows = Math.max(1, Math.min(3, Math.floor((h + gap) / (90 + gap))));
  let best = null;
  for (let cols = 1; cols <= Math.min(maxCols, Math.max(1, n)); cols++) {
    const rows = Math.max(1, Math.min(maxRows, Math.ceil(n / cols)));
    const tile = (((h - gap * (rows - 1)) / rows) * 16) / 9;
    const camera = w - cols * (tile + gap);
    if (camera < tile * 1.5 || camera < w * 0.4) continue;
    const score = Math.abs(Math.log(camera / h / 2)) + (cols * maxRows < n ? 1 : 0) + (camera < w / 2 ? 0.5 : 0);
    if (!best || score < best.score) best = { cols, rows: maxRows, camera, score };
  }
  return best
    ? { cols: best.cols, rows: best.rows, camera: Math.floor(best.camera) }
    : { cols: 1, rows: maxRows, camera: Math.floor((h * 16) / 9) };
}

/** Smallest tile heights the grid keeps (px); past these it pages instead of shrinking the tiles. */
export const MIN_TILE_H = { phone: 200, desktop: 150 };
/** Room the grid's page dots and arrows take under the tiles. */
export const GRID_PAGER_H = 38;

/**
 * Pure: how many of `n` tiles one grid page shows in a w × h gallery, so no tile drops under its minimum
 * height. Phones lay tiles out in 1 column up to 2 people and 2 columns beyond (the CSS grid); wider screens
 * use galleryLayout's 16:9 tiles. A page that does not hold everyone also leaves room for the pager.
 */
export function gridPageSize(n, w, h, gap, phone) {
  const fits = (k, height) => {
    if (!phone) return (galleryLayout(k, w, height, gap, 16 / 9).width * 9) / 16 >= MIN_TILE_H.desktop;
    // Two people alone stack; a page of a bigger room keeps two columns, so two still share a row.
    const cols = n <= 2 ? 1 : 2;
    const rows = Math.ceil(k / cols);
    return (height - gap * (rows - 1)) / rows >= MIN_TILE_H.phone;
  };
  if (n <= 1 || fits(n, h)) return Math.max(1, n);
  for (let k = n - 1; k > 1; k--) if (fits(k, h - GRID_PAGER_H)) return k;
  return 1;
}

/** Touch start of a page swipe: remembers where one finger went down (`ref` is a component ref). */
export function swipeStart(ref, e) {
  const t = e.touches[0];
  ref.current = e.touches.length === 1 ? { x: t.clientX, y: t.clientY } : null;
}

/** Touch end of a page swipe: a mostly sideways move of 50px or more turns the page (`go(1)` is next). */
export function swipeEnd(ref, e, go) {
  const start = ref.current;
  ref.current = null;
  const t = e.changedTouches[0];
  if (!start || !t) return;
  const dx = t.clientX - start.x;
  if (Math.abs(dx) >= 50 && Math.abs(dx) > Math.abs(t.clientY - start.y) * 1.5) go(dx < 0 ? 1 : -1);
}

/** A caption cut into chunks of up to `max` words, each as long as `fits` allows (always one word at least). */
export function captionChunks(text, fits = (chunk) => chunk.length <= 16, max = 3) {
  const words = String(text ?? '')
    .replace(/[*_`~#>]/g, '')
    .split(/\s+/)
    .filter(Boolean);
  const out = [];
  for (let i = 0; i < words.length; ) {
    let n = 1;
    while (n < max && i + n < words.length && fits(words.slice(i, i + n + 1).join(' '))) n++;
    out.push(words.slice(i, i + n).join(' '));
    i += n;
  }
  return out;
}

/** How long a caption chunk stays up: about the time it takes to read it (330 ms a word, 700 ms at least). */
export function captionChunkMs(chunk) {
  return Math.max(700, String(chunk).split(' ').length * 330);
}
