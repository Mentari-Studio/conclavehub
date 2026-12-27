/**
 * @fileoverview ConclaveHub's own notices in a thread, read back into the parts a card needs. The message stays one
 * plain sentence, because agents, the CLI and phone notifications read it too. The sentences are written in
 * src/web/chat-service.ts; one that is not known here is shown as before, as a plain line.
 */

/** An error as the CLI printed it: long, sometimes a dump. Kept whole behind "Details". */
const long = (s) => s.length > 160;

/** @returns {{ tone: 'warn'|'error'|'info'|'ok', title: string, badge?: string, source?: string, why?: string, next?: string, body?: string } | null} */
export function readNotice(text) {
  const t = String(text ?? '').trim();
  let m =
    /^(.+?) did not answer on (.+?): ([a-zA-Z ]+), ([\s\S]*?)\. ((?:Its key or login needs fixing\. )?(?:Starting it once more|Trying the next model on the priority list))\.$/.exec(
      t
    );
  if (m)
    return { tone: 'warn', title: `${m[1]} did not answer`, badge: m[3], source: m[2], why: m[4], next: `${m[5]}.` };
  m = /^The discussion goes on without (.+?): ([\s\S]*?)\.*$/.exec(t);
  if (m) return { tone: 'info', title: `The discussion goes on without ${m[1]}`, why: m[2] };
  m = /^(.+?) couldn't finish: ([\s\S]*?)\.*$/.exec(t);
  if (m) return { tone: 'error', title: `${m[1]} couldn't finish`, why: m[2] };
  m = /^(.+?) (.+) on `(.+?)` and could not start a fallback harness: ([\s\S]*)$/.exec(t);
  if (m)
    return { tone: 'error', title: `${m[1]} ${m[2]}`, source: m[3], why: m[4], next: 'No other model could start.' };
  m = /^(.+?) waits for a model: ([\s\S]*?)\. (The message is kept and goes out by itself[\s\S]*)$/.exec(t);
  if (m) return { tone: 'warn', title: `${m[1]} waits for a model`, why: m[2], next: m[3] };
  m = /^Could not reach (.+?): ([\s\S]*)$/.exec(t);
  if (m) return { tone: 'error', title: `Could not reach ${m[1]}`, why: m[2] };
  m = /^(.+? stopped before the work was finished, also after \d+ reminders)\. (.+)$/.exec(t);
  if (m) return { tone: 'warn', title: m[1], next: m[2] };
  m = /^Worker \*\*@(.+?)\*\* (is still waiting on a CLI prompt|is paused on a terminal-only CLI prompt)(.*)$/.exec(t);
  if (m)
    return {
      tone: 'warn',
      title: `${m[1]} ${m[2]}`,
      next: m[3].replace(/^.*— /, '').replace(/^./, (c) => c.toUpperCase()),
    };
  m = /^\*\*(Work finished|Pekerjaan selesai)\*\* · ([^\n]+)\n*([\s\S]*)$/.exec(t);
  if (m) return { tone: 'ok', title: m[1], badge: m[2], body: m[3] };
  m =
    /^\*\*(Work finished(?:, but not fully proven| with failures)|Pekerjaan selesai, (?:tapi belum semua terbukti|ada yang gagal))\*\* · ([^\n]+)\n*([\s\S]*)$/.exec(
      t
    );
  if (m) return { tone: 'warn', title: m[1], badge: m[2], body: m[3] };
  return null;
}

/** The reason in one line, and the full text only when that line leaves something out. */
export function noticeReason(why = '') {
  const flat = why.replace(/\s+/g, ' ').trim();
  return long(flat) ? { line: `${flat.slice(0, 157).trimEnd()}…`, full: why.trim() } : { line: flat };
}
