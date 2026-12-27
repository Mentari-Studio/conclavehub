/**
 * Live Room, phase 2: the recap of a thread's work. When the last open task that started from a chat
 * thread ends, the thread gets one message saying how it went: time, tasks, each agent's summary and the
 * files touched. Pure text building here; chat-service posts it.
 */
import { TERMINAL, type Task, type TaskOrigin } from './task-store.js';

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

/** What a thread's finished work does not prove, one line each: the user must not have to dig for it. */
export function unproven(tasks: readonly Task[]): string[] {
  const done = tasks.filter((t) => t.state === 'done');
  const out: string[] = [];
  for (const t of done) {
    const title = `"${oneLine(t.title, 80)}"`;
    // A later step's green check ran over this work too.
    const greenLater = done.some((o) => o.check?.ok && (o.endedAt ?? 0) > (t.endedAt ?? 0));
    if (t.check && !t.check.ok && !greenLater)
      out.push(`${title} was accepted while its automatic check was red (${oneLine(t.check.what, 80)}).`);
    else if (!greenLater && (t.result?.status === 'partial' || t.result?.status === 'blocked'))
      out.push(`${title} was accepted although its worker reported it as ${t.result.status}.`);
    const wrote = tasks.filter((w) => t.planStepId && w.testsFor === t.planStepId);
    if (wrote.some((w) => w.state === 'failed') && !wrote.some((w) => w.state === 'done'))
      out.push(`${title} has no tests from another agent, only what its own maker tested.`);
  }
  return [...new Set(out)].slice(0, 10);
}

/** The recap text. `name` turns an agent id into its display name. */
export function recapText(
  tasks: readonly Task[],
  name: (id: string) => string,
  /** A plan's recap lists who did what; the Lead's closing message says what came of it. */
  plan = false,
  gaps: readonly string[] = unproven(tasks),
  indonesian = false
): string {
  const say = (en: string, id: string) => (indonesian ? id : en);
  const done = tasks.filter((t) => t.state === 'done').length;
  const failed = tasks.filter((t) => t.state === 'failed').length;
  const cancelled = tasks.filter((t) => t.state === 'cancelled').length;
  const start = Math.min(...tasks.map((t) => t.createdAt));
  const end = Math.max(...tasks.map((t) => t.endedAt ?? t.updatedAt));
  const head =
    cancelled === tasks.length
      ? say('Work stopped', 'Pekerjaan dihentikan')
      : failed
        ? say('Work finished with failures', 'Pekerjaan selesai, ada yang gagal')
        : cancelled
          ? say('Work finished, some stopped', 'Pekerjaan selesai, sebagian dihentikan')
          : gaps.length
            ? say('Work finished, but not fully proven', 'Pekerjaan selesai, tapi belum semua terbukti')
            : say('Work finished', 'Pekerjaan selesai');
  const counts = [
    `${done}/${tasks.length} ${say('tasks done', 'tugas selesai')}`,
    failed && `${failed} ${say('failed', 'gagal')}`,
    cancelled && `${cancelled} ${say('stopped', 'dihentikan')}`,
  ]
    .filter(Boolean)
    .join(' · ');
  const lines = [`**${head}** · ${duration(end - start)} · ${counts}`, ''];
  if (gaps.length) lines.push(`**${say('Not proven', 'Belum terbukti')}:**`, ...gaps.map((g) => `- ${g}`), '');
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
