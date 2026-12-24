/**
 * @fileoverview Makes 3D avatars off the page's thread and remembers the ones made for meetings.
 * Before this every meeting tile was drawn again on every page
 * load, on the page's own thread, which froze it.
 */
/** Pixels per layout unit for meeting avatars: a picture about 375 wide. Smaller looks blurred, also on a phone. */
const MEETING_RES = 0.375;
/** What the saved avatars were drawn with. A test fails with the new value when the drawing code changes. */
export const ART_VERSION = '36d0a9ef3d97';
const KEEP = 60; // about 70 KB each
const IDLE_MS = 5000;

const waiting = new Map(); // id → { resolve, reject }
let workers = [];
let nextId = 0;
let idleTimer = 0;
let noWorker = typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined';

function stopWorkers() {
  clearTimeout(idleTimer);
  workers.forEach(({ worker }) => worker.terminate());
  workers = [];
}

function startWorker() {
  // By its address, not relative to this file: the build moves this code into a shared chunk.
  const url = new URL('conclavehub/character/bake-worker.js', document.baseURI);
  const slot = { worker: new Worker(url, { type: 'module' }), jobs: 0 };
  slot.worker.onmessage = ({ data: { id, result, error } }) => {
    const job = waiting.get(id);
    waiting.delete(id);
    slot.jobs--;
    if (error) job?.reject(new Error(error));
    else job?.resolve(result);
    clearTimeout(idleTimer);
    if (!waiting.size) idleTimer = setTimeout(stopWorkers, IDLE_MS); // each holds a WebGL context
  };
  // The worker could not start (an old browser, a strict page policy): everything goes back to the page's thread.
  slot.worker.onerror = () => {
    noWorker = true;
    stopWorkers();
    for (const { reject } of waiting.values()) reject(new Error('No background drawing in this browser.'));
    waiting.clear();
  };
  workers.push(slot);
  return slot;
}

/** `bakeCharacter` in a worker, or here when the browser cannot do that. */
export async function bake(recipe, options = {}) {
  if (!noWorker) {
    try {
      const limit = (navigator.hardwareConcurrency ?? 2) >= 8 ? 2 : 1;
      let slot = workers.find((w) => !w.jobs);
      if (!slot) slot = workers.length < limit ? startWorker() : workers.reduce((a, b) => (b.jobs < a.jobs ? b : a));
      slot.jobs++;
      const id = ++nextId;
      return await new Promise((resolve, reject) => {
        waiting.set(id, { resolve, reject });
        slot.worker.postMessage({ id, recipe, options });
      });
    } catch {
      // No WebGL in workers (Safari before 17), or no worker at all.
    }
  }
  const { bakeCharacter } = await import('./maker.js');
  return bakeCharacter(recipe, options);
}

const request = (r) =>
  new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });

let opening = null;
function store() {
  opening ??= (async () => {
    const open = indexedDB.open('conclavehub-avatars', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('made', { keyPath: 'key' }).createIndex('at', 'at');
    return request(open);
  })();
  return opening;
}

async function save(entry) {
  const made = (await store()).transaction('made', 'readwrite').objectStore('made');
  await request(made.put(entry));
  const extra = (await request(made.count())) - KEEP;
  if (extra <= 0) return;
  for (const key of await request(made.index('at').getAllKeys(null, extra))) made.delete(key);
}

/** FNV-1a, twice for 64 bits: `crypto.subtle` is missing on a plain-http page. */
const shortHash = (text) =>
  [0x811c9dc5, 0x050c5d1f]
    .map((seed) => {
      let h = seed;
      for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
      return h.toString(16).padStart(8, '0');
    })
    .join('');

/** A character for a meeting tile: from this browser's store when it was made before, else made now and stored.
 * `version` names what it was drawn from, for the copy on the server. */
export async function meetingCharacter(recipe, { meetingCamera }) {
  const res = MEETING_RES;
  const key = JSON.stringify([ART_VERSION, res, meetingCamera, Object.entries(recipe).sort()]);
  // The store is only a shortcut: private windows and full disks refuse it.
  const old = await store()
    .then((db) => request(db.transaction('made').objectStore('made').get(key)))
    .catch(() => null);
  const version = shortHash(key);
  if (old) return { ...old.result, version };
  const result = await bake(recipe, { meetingCamera, res });
  void save({ key, at: Date.now(), result }).catch(() => {});
  return { ...result, version };
}
