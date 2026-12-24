/**
 * Live Room, phase 2: the recap of a thread's work. When the last open task that started from a chat
 * thread ends, the thread gets one message saying how it went: time, tasks, each agent's summary and the
 * files touched. Pure text building here; chat-service posts it.
 */
import { TERMINAL, type Task, type TaskOrigin } from './task-store.js';

/** Marks a recap message (first line), so one is never posted twice for the same end. */
export const RECAP_PREFIX = '**Work ';

const sameOrigin = (a: TaskOrigin | undefined, b: TaskOrigin) =>
  !!a && a.workspace === b.workspace && a.channel === b.channel && a.thread === b.thread;

/** The tasks of a thread, when every one of them has ended; else null (work still open, or none). */
export function endedThreadTasks(all: readonly Task[], origin: TaskOrigin): Task[] | null {
  const mine = all.filter((t) => sameOrigin(t.origin, origin));
  return mine.length && mine.every((t) => TERMINAL.has(t.state)) ? mine : null;
}

function duration(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ''}`;
}

const oneLine = (s: string, n: number) => {
  const line = s.replace(/\s+/g, ' ').trim();
  return line.length > n ? `${line.slice(0, n - 1)}…` : line;
};

/** The recap text. `name` turns an agent id into its display name. */
export function recapText(
  tasks: readonly Task[],
  name: (id: string) => string,
  /** A plan's recap lists who did what; the Lead's closing message says what came of it. */
  plan = false
): string {
  const done = tasks.filter((t) => t.state === 'done').length;
  const failed = tasks.filter((t) => t.state === 'failed').length;
  const cancelled = tasks.filter((t) => t.state === 'cancelled').length;
  const start = Math.min(...tasks.map((t) => t.createdAt));
  const end = Math.max(...tasks.map((t) => t.endedAt ?? t.updatedAt));
  const head =
    cancelled === tasks.length
      ? 'stopped'
      : failed
        ? 'finished with failures'
        : cancelled
          ? 'finished, some stopped'
          : 'finished';
  const counts = [
    `${done}/${tasks.length} tasks done`,
    failed && `${failed} failed`,
    cancelled && `${cancelled} stopped`,
  ]
    .filter(Boolean)
    .join(' · ');
  const lines = [`${RECAP_PREFIX}${head}** · ${duration(end - start)} · ${counts}`, ''];
  for (const t of [...tasks].sort((a, b) => a.createdAt - b.createdAt)) {
    const what =
      t.state === 'done'
        ? (t.result?.summary ?? 'Done.')
        : t.state === 'failed'
          ? `Failed${t.reason ? `: ${t.reason}` : t.result?.summary ? `: ${t.result.summary}` : '.'}`
          : 'Stopped.';
    lines.push(
      `- **${name(t.to)}** · ${oneLine(t.title, 80)}${plan && t.state === 'done' ? '' : `: ${oneLine(what, 300)}`}`
    );
  }
  // By name: the same file has another path in every step's worktree.
  const files = [...new Set(tasks.flatMap((t) => t.result?.files ?? []).map((f) => f.split('/').pop()))];
  if (files.length) {
    const shown = files.slice(0, 12).map((f) => `\`${f}\``);
    lines.push(
      '',
      `Files: ${shown.join(', ')}${files.length > shown.length ? ` and ${files.length - shown.length} more` : ''}`
    );
  }
  return lines.join('\n');
}
