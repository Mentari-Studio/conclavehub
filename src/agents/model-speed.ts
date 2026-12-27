/**
 * @fileoverview How fast each model writes (output tokens per second), measured on its own recent work, and how long a
 * task should therefore take. Time in which a command or a test runs is left out: that is not the model's speed.
 */
import { getDoc, putDoc } from './conclavehub-db.js';
import type { Pulse } from './session-pulse.js';

const KEEP = 20;
/** Until there is something to measure. */
const FIRST_TPS = 40;
const FIRST_TOKENS = 15_000;
const MARGIN = 2;

interface Numbers {
  values: number[];
}
const ALL_TASKS = 'task-tokens';
const speedOf = (key: string) => `tps:${key}`;
const testsOf = (caseName: string) => `tests:${caseName}`;

const read = (id: string): number[] => {
  try {
    return getDoc<Numbers>('model-speed', id)?.values ?? [];
  } catch {
    return []; // no database: nothing measured
  }
};
const add = (id: string, value: number) => {
  try {
    putDoc('model-speed', id, { values: [...read(id), value].slice(-KEEP) }, Date.now());
  } catch {
    /* no database: the next task measures again */
  }
};
const median = (values: number[]): number | undefined => {
  const s = [...values].sort((a, b) => a - b);
  return s.length ? (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2 : undefined;
};

interface Meter {
  at: number;
  tokens: number;
  /** Written while the model itself worked, and how long that took. */
  written: number;
  ms: number;
}
const meters = new Map<string, Meter>();

/** One reading of a running session. `tokens` = its output tokens so far. */
export function meterSession(sessionId: string, tokens: number, state: Pulse['state'], now = Date.now()): void {
  const m = meters.get(sessionId) ?? { at: now, tokens, written: tokens, ms: 0 };
  if (state === 'working' && meters.has(sessionId)) {
    m.written += Math.max(0, tokens - m.tokens);
    m.ms += now - m.at;
  }
  // What it wrote before the first reading took an unknown time.
  if (!meters.has(sessionId)) m.written = 0;
  meters.set(sessionId, { ...m, at: now, tokens });
}

/** The session is over: its speed counts for the model, and with `done` its size for what a task usually takes. */
export function closeMeter(sessionId: string, key: string, done: boolean): void {
  const m = meters.get(sessionId);
  meters.delete(sessionId);
  if (!m) return;
  if (m.ms >= 30_000 && m.written > 0) add(speedOf(key), m.written / (m.ms / 1000));
  if (done && m.tokens > 0) add(ALL_TASKS, m.tokens);
}

/** Output tokens per second of a model (`source#model`), the middle of its recent work. */
export const tokensPerSecond = (key: string): number | undefined => median(read(speedOf(key)));

/** How long a project's checks took last. */
export const noteTestTime = (caseName: string, ms: number): void => add(testsOf(caseName), ms);

/** How long a task should take on this model, with room to spare. Past it the task is slow, never stopped. */
export function expectedMs(key: string, caseName?: string): number {
  const tokens = median(read(ALL_TASKS)) ?? FIRST_TOKENS;
  const tests = caseName ? (median(read(testsOf(caseName))) ?? 0) : 0;
  return MARGIN * ((tokens / (tokensPerSecond(key) ?? FIRST_TPS)) * 1000 + tests);
}
