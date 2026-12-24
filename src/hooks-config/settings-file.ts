/**
 * @fileoverview Safe reads and writes of a CLI settings file.
 */
import { lstat, realpath } from 'node:fs/promises';
import { isNearStalledPath, probePath } from '../utils/index.js';
import { join } from 'node:path';

/**
 * Existence check for a WRITER. Unlike the bounded read-side probe (`probePath`),
 * which gives up after a timeout and answers "unknown", this waits for the real
 * answer: only ENOENT reads as absent, anything else throws, so a
 * stalled or unreadable workspace can never be mistaken for an empty one and
 * have its settings recreated over the top. It is async, so a dead mount ties
 * up a threadpool worker rather than the event loop.
 */
export async function pathExistsForWrite(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/**
 * Probe a path a per-spawn helper is about to touch. An "unknown" that is NOT near a
 * stalled probe (the bulk cap refused it, or the stat failed with something other
 * than ENOENT) gets ONE more bounded probe past the bulk cap, so a healthy path still
 * answers while unrelated mounts are dead. Whatever is still "unknown" after that
 * must be skipped by the caller, never touched with an unbounded `lstat`/`readFile`:
 * on a dead mount those never settle, and each would hold a threadpool worker the
 * probe's ceiling does not count.
 */
export async function probeBeforeTouching(path: string) {
  const state = await probePath(path);
  if (state !== 'unknown' || isNearStalledPath(path)) return state;
  return probePath(path, { pastCap: true });
}

/**
 * Whether a READ-side helper should leave `path` alone: it is definitely absent, or
 * it did not answer (a mount that is not responding, a refused probe, an unreadable
 * path). See `probeBeforeTouching` for why "unknown" is a skip.
 */
export async function absentOrUnreachable(path: string): Promise<'absent' | 'unreachable' | false> {
  const state = await probeBeforeTouching(path);
  if (state === 'absent') return 'absent';
  if (state === 'unknown') return 'unreachable';
  return false;
}

/**
 * Serializes read-modify-write access to a `settings.local.json` path. Every
 * writer in this module (hooks, env, model, statusLine) shares this map, so
 * concurrent updates to the SAME file — e.g. session-create writing hooks/model
 * while an App-Settings toggle injects the statusLine into the same repo — can't
 * lose each other's changes through interleaved read-then-write. Per-path chains
 * are independent; the map self-prunes when a path's chain goes idle.
 *
 * The agent-skill injector keys the same map on its skill DIRECTORY, which can never
 * collide with a settings-file path, so those writers serialize against each other too.
 */
const settingsWriteLocks = new Map<string, Promise<unknown>>();

export function withSettingsLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const prev = settingsWriteLocks.get(path) ?? Promise.resolve();
  const run = prev.then(fn, fn); // run after the prior writer, regardless of its outcome
  // Tail never rejects, so a failed write doesn't poison subsequent writers.
  const tail = run.then(
    () => {},
    () => {}
  );
  settingsWriteLocks.set(path, tail);
  void tail.then(() => {
    if (settingsWriteLocks.get(path) === tail) settingsWriteLocks.delete(path);
  });
  return run;
}

/**
 * Why writing into `<casePath>/.claude/settings.local.json` must NOT proceed,
 * or null when it is safe.
 *
 * Case contents can be FOREIGN (a freshly cloned repository, an imported
 * tree): `.claude` or the settings file itself can arrive as a symlink
 * pointing anywhere on this machine, and `writeFile` follows links, so a
 * scaffold write would land outside the case, up to and including replacing
 * the user's own `~/.claude/settings.json` (#251 review). Any symlink in the
 * chain, or a `.claude` that resolves outside the case, refuses the write.
 * A missing `.claude` is fine (the writer creates it).
 */
export async function settingsWriteBlocker(casePath: string): Promise<string | null> {
  const claudeDir = join(casePath, '.claude');
  try {
    const dirStat = await lstat(claudeDir).catch(() => null);
    if (dirStat?.isSymbolicLink()) return 'its .claude is a symlink';
    if (dirStat && !dirStat.isDirectory()) return 'its .claude is a file, not a directory';
    if (dirStat && (await realpath(claudeDir)) !== join(await realpath(casePath), '.claude')) {
      return 'its .claude directory resolves outside the case';
    }
    const settingsStat = await lstat(join(claudeDir, 'settings.local.json')).catch(() => null);
    if (settingsStat?.isSymbolicLink()) return 'its .claude/settings.local.json is a symlink';
  } catch (err) {
    return `its .claude paths could not be verified (${String(err)})`;
  }
  return null;
}

/**
 * The ONE gate for writing `<casePath>/.claude/settings.local.json`.
 *
 * Serializes writers per path (withSettingsLock) and, INSIDE the lock, refuses
 * the write when `settingsWriteBlocker` reports the target unsafe. Every
 * settings writer in this module must go through here rather than calling
 * `writeFile` on the settings path itself, so a repository-controlled symlink
 * can never redirect ANY of them outside the case (#251 review: the guard
 * originally covered only two writers, and applyStatusLineConfig was shown
 * writing through a symlinked settings file). Refusal is a console.warn, not
 * a throw: hooks/statusline degrade gracefully and the session still runs.
 */
export async function withSafeSettingsWrite(
  casePath: string,
  purpose: string,
  fn: (claudeDir: string, settingsPath: string) => Promise<void>
): Promise<void> {
  const claudeDir = join(casePath, '.claude');
  const settingsPath = join(claudeDir, 'settings.local.json');
  await withSettingsLock(settingsPath, async () => {
    const blocker = await settingsWriteBlocker(casePath);
    if (blocker) {
      console.warn(`[hooks-config] Refusing to write ${purpose} for ${casePath}: ${blocker}`);
      return;
    }
    await fn(claudeDir, settingsPath);
  });
}
