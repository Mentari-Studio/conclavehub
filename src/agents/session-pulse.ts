/**
 * @fileoverview Whether an agent's session is alive, and what it is doing right now, the same way for every CLI.
 *
 * A session is quiet only when nothing at all moves: the text on its screen (clocks, counters and spinners do not
 * count), its hooks, its files and its output tokens, while no command runs and the CLI does not say it works. A model
 * that thinks for long still works, up to THINKING_MS without a new token.
 */
import { stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gitSpawnAllowed } from '../utils/git-availability.js';

const execFileAsync = promisify(execFile);
const MIN = 60_000;
/** Quiet this long is silent; as long again after the one reminder is stuck. */
export const SILENT_MS = 2 * MIN;
const THINKING_MS = 10 * MIN;
/** Past this, a command that shows nothing counts as hanging. */
const COMMAND_MS = 30 * MIN;

/** What an agent does right now, as people see it. */
export type Activity =
  | 'free'
  | 'working'
  | 'running_command'
  | 'slow'
  | 'waiting_step'
  | 'waiting_provider'
  | 'waiting_quota'
  | 'waiting_answer'
  | 'silent'
  | 'stuck';

export interface Pulse {
  state: 'answer' | 'command' | 'working' | 'quiet';
  /** How long nothing moved; 0 unless quiet. */
  still: number;
}

const COMMAND_TOOL = /^(bash|shell|exec_command|run_command)$/i;
const hooks = new Map<string, { at: number; command: boolean }>();

/** Every hook report of a CLI is a sign of life; the last one says whether a command runs. */
export function noteHook(sessionId: string, event: string, tool = '', at = Date.now()): void {
  hooks.set(sessionId, { at, command: event === 'pre_tool' && COMMAND_TOOL.test(tool) });
}

/** The screen without what changes by itself: numbers, spinners, box lines. */
const frameOf = (screen: string) => screen.replace(/[\d\u2500-\u28FF✻✶✢✳✽·*.…|/\\-]/g, '').replace(/\s+/g, ' ');
const counterOf = (screen: string) => /([\d.,]+\s*k?)\s*tokens?\b/i.exec(screen)?.[1] ?? '';

/** The newest change among the files git calls changed; 0 when it cannot tell. */
async function filesChangedAt(dir: string): Promise<number> {
  if (!gitSpawnAllowed()) return 0;
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain', '-z', '--no-renames'], {
      cwd: dir,
      timeout: 5000,
      maxBuffer: 4 * 1024 * 1024,
    });
    // shortcut: the first 200 changed files, raise it when a task touches more.
    const names = stdout.split('\0').filter(Boolean).slice(0, 200);
    const times = await Promise.all(
      names.map((n) =>
        stat(join(dir, n.slice(3))).then(
          (s) => s.mtimeMs,
          () => 0
        )
      )
    );
    return Math.max(0, ...times);
  } catch {
    return 0;
  }
}

const DIALOG_KEYS =
  /\besc(?:ape)?\b.{0,8}\b(?:cancel|close|exit|dismiss|go back)\b|\b(?:enter|return)\b.{0,6}\b(?:confirm|select|save|submit|choose)\b/i;

/**
 * The menu or question open at the foot of a resting screen, told by its key hints; null when text can be typed.
 * Enter would pick something in it: a reminder once changed the user's default model this way.
 */
export function openDialog(screen: string | null | undefined): string | null {
  const lines = (screen ?? '').split('\n').filter((l) => /[\p{L}\p{N}]/u.test(l));
  return DIALOG_KEYS.test(lines.slice(-2).join('\n')) ? lines.slice(-14).join('\n') : null;
}

/** The CLI tries a failed request again and again: no sign of work. Read at the foot, where it reports its state. */
const isRetrying = (screen: string) =>
  /\bretrying\b/i.test(
    screen
      .split('\n')
      .filter((l) => /[\p{L}\p{N}]/u.test(l))
      .slice(-6)
      .join('\n')
  );

const seen = new Map<string, { frame: string; tokens: string; at: number }>();

export interface Signs {
  screen: string | null;
  /** The CLI shows its sign of work. */
  working: boolean;
  /** It waits for an answer: a dialog, a permission, a question. */
  asks: boolean;
  tokens?: number;
  /** Its worktree, to see files change. */
  dir?: string;
}

export async function readPulse(id: string, signs: Signs, now = Date.now()): Promise<Pulse> {
  const screen = signs.screen ?? '';
  const frame = frameOf(screen);
  const tokens = `${signs.tokens ?? ''}|${counterOf(screen)}`;
  const last = seen.get(id);
  const hook = hooks.get(id);
  let at = !last || last.frame !== frame || last.tokens !== tokens ? now : last.at;
  at = Math.max(at, hook?.at ?? 0);
  seen.set(id, { frame, tokens, at });
  if (signs.asks) return { state: 'answer', still: 0 };
  const still = now - at;
  if (signs.working && hook?.command && still < COMMAND_MS) return { state: 'command', still: 0 };
  if (signs.working && still < (isRetrying(screen) ? SILENT_MS : THINKING_MS)) return { state: 'working', still: 0 };
  if (still < SILENT_MS || !signs.dir) return { state: 'quiet', still };
  const files = await filesChangedAt(signs.dir);
  return { state: 'quiet', still: now - Math.max(at, Math.min(files, now)) };
}

export function forgetPulse(id: string): void {
  seen.delete(id);
  hooks.delete(id);
}
