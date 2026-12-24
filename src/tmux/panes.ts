/**
 * @fileoverview Reads the pane list of tmux and works out which panes ended.
 */
import { type PaneExit } from '../types.js';
import { type MuxSession } from '../mux-interface.js';
import { isValidMuxName } from './names.js';

/** Regex to validate tmux pane targets (e.g., "%0", "%1", "0", "1") */
export const SAFE_PANE_TARGET_PATTERN = /^(%\d+|\d+)$/;

/**
 * Separator used in `tmux list-panes -F` output between session name and pid.
 *
 * Must NOT be a backslash-escape (e.g. `\t`, `\n`): under non-tty execution
 * contexts (launchd on macOS, systemd without TTYPath) tmux can emit such
 * escapes as the literal two characters `\` + letter rather than the control
 * byte, breaking the parser and causing every tracked session to be classified
 * as dead — which wipes state.json on restart. '|' is passed through verbatim
 * in every environment and is rejected by tmux's own session-name validation,
 * so it cannot appear inside `#{session_name}` and cause a false split.
 */
export const PANE_LIST_SEP = '|';

/**
 * Format string for `tmux list-panes -F`. Keep in sync with {@link parsePaneRows}.
 *
 * The four `pane_dead*` fields carry the agent-exit signal of Mentari-Studio/conclavehub#446.
 * Appending them is backward compatible in both directions. A tmux that does not
 * know a variable substitutes the empty string rather than failing, which is how
 * tmux 3.2a answers `#{pane_dead_signal}` (added in 3.4), and the parser reads a
 * short row as "pid known, deadness unknown" rather than discarding it.
 *
 * `#{pane_dead_time}` is what tells one exit from the next. tmux 3.8 prints a
 * blank `#{pane_pid}` once a pane's program has exited, so the pid cannot do it
 * there, and the time is stamped once per exit, so a respawned pane that exits
 * again reads as a new exit even with the same status. The stamp is in whole
 * seconds, so two exits with the same status in the same second read as one.
 *
 * `#{pane_current_path}` comes last on purpose: a directory name may contain the
 * separator, and only the final field can absorb it without ambiguity.
 */
export const PANE_LIST_FORMAT =
  `#{session_name}${PANE_LIST_SEP}#{pane_pid}` +
  `${PANE_LIST_SEP}#{pane_dead}${PANE_LIST_SEP}#{pane_dead_status}${PANE_LIST_SEP}#{pane_dead_signal}` +
  `${PANE_LIST_SEP}#{pane_dead_time}${PANE_LIST_SEP}#{pane_current_path}`;

/** One pane of one tmux session, as {@link parsePaneRows} reads it off the wire. */
export interface PaneRow {
  /** tmux session this pane belongs to. Repeats once per pane of a split session. */
  sessionName: string;
  /**
   * `#{pane_pid}` — the process tmux started in the pane. Absent only when tmux
   * printed it blank: tmux 3.8 does that once the pane's pty has closed, which
   * can be seconds before `#{pane_dead}` turns 1.
   */
  pid?: number;
  /** `#{pane_dead}` — true for 1, false for 0, undefined when tmux said nothing. */
  dead?: boolean;
  /** `#{pane_dead_status}` — the exit code, absent when tmux reported none. */
  exitStatus?: number;
  /** `#{pane_dead_signal}` — the killing signal, absent before tmux 3.4 and when unsignalled. */
  exitSignal?: number;
  /** `#{pane_dead_time}` — when the program exited (epoch seconds), absent while it runs. */
  deadTime?: number;
  /** `#{pane_current_path}` — the pane's current directory, absent when tmux reported none. */
  currentPath?: string;
}

/**
 * One pane-exit reading, with the pane pid and exit time that identify it.
 *
 * Neither leaves this module. Together they distinguish "the same dead pane,
 * seen again" from "a second command in the same pane that also exited with
 * the same status", so the `at` stamp can hold across the first and must not
 * across the second. Either may be absent: tmux 3.8 blanks the pid of a dead
 * pane, and a tmux that does not know `#{pane_dead_time}` prints it empty.
 * {@link PaneExit} itself stays free of both: the pid on the session record is
 * the attach client's, and a second pid there would invite exactly the
 * confusion Mentari-Studio/conclavehub#446 is about.
 */
export interface PaneExitObservation {
  /** `#{pane_pid}` of the pane this reading came from, when tmux reported one. */
  panePid?: number;
  /** `#{pane_dead_time}` of the exit this reading saw, when tmux reported one. */
  deadTime?: number;
  /** What to publish on the session record. */
  exit: PaneExit;
}

/**
 * A {@link PaneExitObservation} as the manager stores it, with a count of the
 * authoritative reads that have seen this same exit. The count is what lets
 * the exited-agent sweep act only on a death that more than one read agreed on
 * (`CLEAN_EXIT_CONFIRMING_READS` in `pane-exit-sweep.ts`). A failed or skipped
 * read never reaches {@link TmuxManager.applyPaneExits}, so it neither raises
 * the count nor resets it.
 */
export interface TrackedPaneExit extends PaneExitObservation {
  /** Authoritative reads that saw this exit, counting the first. */
  reads: number;
}

/** Read one optional numeric field; a blank or non-numeric value is "not reported". */
function paneField(fields: string[], index: number): number | undefined {
  const raw = fields[index];
  if (raw === undefined || raw === '') return undefined;
  const value = parseInt(raw, 10);
  return Number.isNaN(value) ? undefined : value;
}

/**
 * Parse the output of `tmux list-panes -a -F` under {@link PANE_LIST_FORMAT}
 * into one row per pane, in tmux's own order. Exported for unit testing.
 *
 * - Skips empty lines and lines without the separator.
 * - Skips entries with an empty name, and entries where tmux answered neither a
 *   pid nor `#{pane_dead}`, which is a bad read. tmux 3.8 blanks `#{pane_pid}`
 *   as soon as the pane's pty closes, while `#{pane_dead}` turns 1 only once
 *   tmux has collected the exit status. Collecting it took several seconds for
 *   some exits (measured on tmux 3.4, where the pid itself stays). A row with
 *   no pid and `pane_dead` 0 is that window, and dropping it would report a
 *   live session as gone.
 * - Leaves every field after the pid undefined when it is blank or absent, so a
 *   row from an older tmux still yields its pid.
 */
export function parsePaneRows(output: string): PaneRow[] {
  const rows: PaneRow[] = [];
  for (const line of output.split('\n')) {
    if (!line) continue;
    if (!line.includes(PANE_LIST_SEP)) continue;
    const fields = line.split(PANE_LIST_SEP);
    const sessionName = fields[0];
    const deadFlag = fields[2];
    const dead = deadFlag === '1' ? true : deadFlag === '0' ? false : undefined;
    const pid = paneField(fields, 1);
    if (!sessionName || (pid === undefined && dead === undefined)) continue;
    rows.push({
      sessionName,
      ...(pid !== undefined ? { pid } : {}),
      dead,
      exitStatus: paneField(fields, 3),
      exitSignal: paneField(fields, 4),
      deadTime: paneField(fields, 5),
      // Everything after the sixth separator, so a path containing `|` stays whole.
      currentPath: fields.slice(6).join(PANE_LIST_SEP) || undefined,
    });
  }
  return rows;
}

/** What {@link TmuxManager.killSession} reads about a pane before it signals anything. */
export interface PaneKillRead {
  /**
   * The pane's program exited, so no process is left to signal: `#{pane_dead}`
   * was 1 AND either the pid was blank or `#{pane_dead_time}` was set.
   */
  dead: boolean;
  /** `#{pane_pid}`, or null when tmux printed none (tmux 3.8 for a dead pane) or the read failed. */
  pid: number | null;
}

/**
 * Parse the kill path's `#{pane_dead}|#{pane_pid}|#{pane_dead_time}` read.
 * Exported for unit testing.
 *
 * Only an explicit `1` can be dead, and only with a second sign of an exit.
 * Before tmux 3.7 `#{pane_dead}` means only that the pane's pty is closed, so
 * a program that closed its tty and ignores SIGHUP reads as dead while it
 * still runs, with its pid printed and no exit time. Trusting the flag alone
 * would leave that program running after a close that used to kill it. tmux
 * 3.8 blanks the pid of an exited program and stamps `#{pane_dead_time}`, so
 * either one confirms the exit. Anything else keeps the old behaviour of
 * signalling the pid (or the recorded one when tmux printed none).
 */
export function parsePaneKillRead(output: string): PaneKillRead {
  const [deadFlag = '', pidField = '', deadTimeField = ''] = output.trim().split(PANE_LIST_SEP);
  const parsedPid = parseInt(pidField, 10);
  const pid = Number.isNaN(parsedPid) ? null : parsedPid;
  const exited = pid === null || !Number.isNaN(parseInt(deadTimeField, 10));
  return { dead: deadFlag === '1' && exited, pid };
}

/**
 * Decide, from every pane tmux listed, which tmux sessions have an exited agent.
 * Exported for unit testing. Returns one entry per session with a known answer;
 * a session absent from the map is UNKNOWN, which must never render as alive.
 *
 * Two rules make a positive answer trustworthy:
 *
 * A session answers only when tmux listed EXACTLY ONE pane for it. ConclaveHub
 * creates one pane per session and `isPaneDead()` reads one pane, so a session
 * the user has split by hand has no single "the agent" to report on, and
 * guessing which of its panes speaks for the session could report a live
 * session as exited.
 *
 * A pane answers only when `#{pane_dead}` said 1 or 0. An empty field is a tmux
 * that did not answer, not a live pane.
 *
 * `status` and `signal` stay absent when tmux did not report them. Measured on
 * tmux 3.2a, a SIGKILLed pane reports neither, so folding an absent status into
 * 0 would turn an unexplained death into a clean exit.
 */
export function derivePaneExits(rows: PaneRow[], now: number): Map<string, PaneExitObservation> {
  const panesPerSession = new Map<string, number>();
  for (const row of rows) {
    panesPerSession.set(row.sessionName, (panesPerSession.get(row.sessionName) ?? 0) + 1);
  }
  const exits = new Map<string, PaneExitObservation>();
  for (const row of rows) {
    if (panesPerSession.get(row.sessionName) !== 1) continue;
    if (row.dead !== true) continue;
    exits.set(row.sessionName, {
      ...(row.pid !== undefined ? { panePid: row.pid } : {}),
      ...(row.deadTime !== undefined ? { deadTime: row.deadTime } : {}),
      exit: {
        ...(row.exitStatus !== undefined ? { status: row.exitStatus } : {}),
        ...(row.exitSignal !== undefined ? { signal: row.exitSignal } : {}),
        at: now,
      },
    });
  }
  return exits;
}

/**
 * Decide, from every pane tmux listed, which directory each tmux session's pane
 * is in now (`#{pane_current_path}`). Exported for unit testing.
 *
 * This is what a relative path printed in the terminal is relative TO: a
 * session's `workingDir` is fixed at create time and never follows a `cd`.
 *
 * - Only sessions with EXACTLY ONE pane answer, for the reason
 *   {@link derivePaneExits} gives: a hand-split session has no single "the"
 *   pane to speak for it.
 * - Only absolute paths count. A blank field is a tmux that could not read the
 *   process cwd: usually a pane whose program exited under `remain-on-exit`
 *   (tmux 3.4 then reports it blank on every read), otherwise a read that
 *   failed that tick. Either way the directory is unknown, not gone, so a
 *   single-pane session with a blank field keeps its entry from `previous`.
 *   A session split into several panes, or one the read no longer lists, gets
 *   no entry: those are authoritative absences, not unanswered questions.
 *
 * The launch directory is NOT filtered here (unlike the rediscovery path): a
 * remote or docker pane that never leaves it is refused by `Session.setPaneCwd()`,
 * and a local pane reporting it really is there.
 */
export function derivePaneCurrentPaths(
  rows: PaneRow[],
  previous: ReadonlyMap<string, string> = new Map()
): Map<string, string> {
  const panesPerSession = new Map<string, number>();
  for (const row of rows) {
    panesPerSession.set(row.sessionName, (panesPerSession.get(row.sessionName) ?? 0) + 1);
  }
  const paths = new Map<string, string>();
  for (const row of rows) {
    if (panesPerSession.get(row.sessionName) !== 1) continue;
    const path = row.currentPath ?? previous.get(row.sessionName);
    if (!path || !path.startsWith('/')) continue;
    paths.set(row.sessionName, path);
  }
  return paths;
}

/**
 * Could any of these tmux sessions ever produce a pane-exit answer? Exported
 * for unit testing.
 *
 * Mirrors `Session.paneExitApplies`, which is where the rule is enforced. A
 * remote session's local pane holds the ssh client, a docker case's holds a
 * `docker exec` into the container's own tmux, an ADOPTED session's holds a
 * `tmux attach` to a session a human started rather than the agent itself, and
 * a record rebuilt from the socket carries no provenance at all, so the session
 * end forces all four to UNKNOWN whatever tmux reports. A tick that sees only those has nothing to
 * learn, and `refreshPaneExits()` skips its tmux read rather than paying for
 * the answer.
 *
 * ⚠ This gates the READ, never the watcher. The watcher is always-on by
 * design (see {@link TmuxManager.startPaneExitWatcher}), so it keeps ticking
 * with nothing to observe and picks the read straight back up as soon as one
 * local session exists.
 */
export function hasObservablePaneSession(sessions: Iterable<MuxSession>): boolean {
  for (const session of sessions) {
    if (session.remote) continue;
    if (session.docker) continue;
    if (session.adopt) continue;
    if (session.discovered === true) continue;
    return true;
  }
  return false;
}

/**
 * Which adopted wrappers have a dead pane with a tmux client still attached, from rows of
 * `#{pane_dead} #{session_attached} #{session_name}`. Exported for unit testing.
 */
export function endedAdoptedAttaches(rows: string, adopted: ReadonlySet<string>): string[] {
  const ended: string[] = [];
  for (const row of rows.split('\n')) {
    const [dead, attached, muxName] = row.trim().split(' ');
    if (dead === '1' && Number(attached) > 0 && adopted.has(muxName)) ended.push(muxName);
  }
  return ended;
}

/**
 * Resolve a target pane id from `tmux list-panes -F '#{pane_id}:#{pane_active}'`.
 * Prefers the active pane and falls back to the first valid pane.
 */
export function resolveTmuxPaneTarget(muxName: string, paneTarget?: string): string | null {
  if (!isValidMuxName(muxName)) {
    return null;
  }
  if (paneTarget === undefined || paneTarget === 'active') {
    return muxName;
  }
  if (!SAFE_PANE_TARGET_PATTERN.test(paneTarget)) {
    return null;
  }
  return `${muxName}.${paneTarget}`;
}

/**
 * Pick the active pane id from `tmux list-panes -F '#{pane_id}:#{pane_active}'`
 * output (lines like `%0:1`). Returns the pane id whose active flag is 1.
 */
export function resolveActivePaneTarget(output: string): string | null {
  for (const line of output.split('\n')) {
    const sep = line.indexOf(':');
    if (sep === -1) continue;
    const paneId = line.slice(0, sep).trim();
    const active = line.slice(sep + 1).trim();
    if (paneId && active === '1') return paneId;
  }
  return null;
}
