/**
 * @fileoverview Reads tmux sessions, sizes, options and follow hooks.
 */
import { promisify } from 'node:util';
import { execFile as execFileCb, execFileSync } from 'node:child_process';
import { EXEC_TIMEOUT_MS } from '../../config/exec-timeout.js';
import { readFileSync } from 'node:fs';
import { dataPath, resolveTmuxSocketName } from '../../config/instance.js';
import { type TuiExecFile, type TuiTmuxSession } from './types.js';

// ─────────────────────────────────────────────────────────────────────────────
// Degraded mode
// ─────────────────────────────────────────────────────────────────────────────

const execFileAsync = promisify(execFileCb);

export const defaultExecFile: TuiExecFile = async (file, args) => {
  const { stdout, stderr } = await execFileAsync(file, [...args], {
    timeout: EXEC_TIMEOUT_MS,
    encoding: 'utf-8',
    maxBuffer: 1024 * 1024,
  });
  return { stdout, stderr };
};

/**
 * Session names ConclaveHub owns on this socket. Remote (`conclavehub-ssh-…`) and
 * docker (`conclavehub-dkr-…`) names deliberately fail this pattern (they live on
 * their own sockets and must never be adopted), and the letters they use are
 * outside `[a-f0-9-]`, so this is the same fence `tmux-manager.ts` draws.
 */
export const MUX_NAME_PATTERN = /^(?:conclavehub|claudeman)-([a-f0-9-]+)$/;

/** Field separator for `list-sessions -F`. Session names cannot contain a tab. */
const TMUX_FIELD_SEPARATOR = '\t';

const TMUX_LIST_FORMAT = ['#{session_name}', '#{session_attached}', '#{session_created}', '#{session_windows}'].join(
  TMUX_FIELD_SEPARATOR
);

/** Names/dirs from `state.json`, keyed by full session id. Read-only, tolerant. */
function readStateSessions(statePath: string): Map<string, { name?: string; workingDir?: string; mode?: string }> {
  const sessions = new Map<string, { name?: string; workingDir?: string; mode?: string }>();
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf-8')) as {
      sessions?: Record<string, { name?: string; workingDir?: string; mode?: string }>;
    };
    for (const [id, value] of Object.entries(parsed.sessions ?? {})) {
      if (value && typeof value === 'object') sessions.set(id, value);
    }
  } catch {
    /* no state file, or mid-write garbage: degraded mode is best-effort */
  }
  return sessions;
}

/** Parse `list-sessions -F` output. Pure, so the format string is unit-testable. */
export function parseTmuxSessionList(stdout: string): TuiTmuxSession[] {
  const rows: TuiTmuxSession[] = [];
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const [muxName = '', attached = '', created = '', windows = ''] = line.split(TMUX_FIELD_SEPARATOR);
    const match = MUX_NAME_PATTERN.exec(muxName);
    if (!match) continue;
    const createdSeconds = Number.parseInt(created, 10);
    const windowCount = Number.parseInt(windows, 10);
    rows.push({
      muxName,
      sessionIdPrefix: match[1],
      attached: attached.trim() !== '' && attached.trim() !== '0',
      ...(Number.isSafeInteger(createdSeconds) && createdSeconds > 0 ? { createdAt: createdSeconds * 1000 } : {}),
      ...(Number.isSafeInteger(windowCount) && windowCount > 0 ? { windows: windowCount } : {}),
    });
  }
  return rows;
}

/**
 * How tmux is sizing a session's window, as `readWindowSizing()` found it.
 *
 * ConclaveHub pins every window it owns to the size the BROWSER dictates
 * (`window-size manual` plus an explicit `resize-window`, see
 * `tmux-manager.ts`), which is what stops a stray attach from shrinking the web
 * terminal. The cost is paid by the terminal: a client of any other shape
 * attaches to a window that does not fill it, and tmux pads the difference with
 * dots. The attach path therefore brackets the handoff with `latest` and puts
 * this snapshot back afterwards.
 */
export interface TuiWindowSizing {
  cols: number;
  rows: number;
  /** tmux's `window-size` option: `manual`, `latest`, `largest` or `smallest`. */
  mode: string;
}

export const TMUX_SIZING_FORMAT = ['#{window_width}', '#{window_height}', '#{window-size}'].join(TMUX_FIELD_SEPARATOR);

/** Parse the sizing format above. Pure, so the format string is unit-testable. */
export function parseWindowSizing(stdout: string): TuiWindowSizing | null {
  const [width = '', height = '', mode = ''] = stdout.trim().split(TMUX_FIELD_SEPARATOR);
  const cols = Number.parseInt(width, 10);
  const rows = Number.parseInt(height, 10);
  if (!Number.isSafeInteger(cols) || !Number.isSafeInteger(rows) || cols <= 0 || rows <= 0) return null;
  const value = mode.trim();
  return { cols, rows, ...(value ? { mode: value } : { mode: 'manual' }) };
}

/**
 * Session-level tmux options, as `readSessionOptions()` found them. `null` is
 * "not set on this session", which restores by UNSETTING rather than by writing
 * a value back: writing tmux's inherited value would pin an option the session
 * never had, and ConclaveHub's own `status off` is exactly such a session-level
 * option that must survive the round trip.
 */
export type TuiSessionOptions = Record<string, string | null>;

/**
 * Parse `show-options -t <session>` (session-level options only, one `key value`
 * per line) for the keys asked about. Values tmux quotes are unquoted here, so
 * what comes back can be handed straight to `set-option` as an argv element.
 */
export function parseSessionOptions(stdout: string, keys: readonly string[]): TuiSessionOptions {
  const found = new Map<string, string>();
  for (const line of stdout.split('\n')) {
    const trimmed = line.trimEnd();
    if (!trimmed) continue;
    const space = trimmed.indexOf(' ');
    const key = space === -1 ? trimmed : trimmed.slice(0, space);
    const raw = space === -1 ? '' : trimmed.slice(space + 1);
    found.set(key, unquoteTmuxValue(raw));
  }
  const options: TuiSessionOptions = {};
  for (const key of keys) {
    const base = arrayOptionBase(key);
    if (base === null) {
      options[key] = found.get(key) ?? null;
      continue;
    }
    // An array option is captured WHOLE: restoring `status-format[0]` alone
    // would silently drop a second status line the user configured.
    options[key] = found.get(key) ?? null;
    for (const [name, value] of found) {
      if (arrayOptionBase(name) === base) options[name] = value;
    }
  }
  return options;
}

/**
 * What `list-keys -T prefix` says a single key is bound to, or null when the
 * key appears nowhere in the table. The command is returned verbatim, so a
 * caller can insist on an exact match rather than a prefix of one.
 */
export function parsePrefixBinding(stdout: string, key: string, table: TuiKeyTable = 'prefix'): string | null {
  const pattern = new RegExp(`^bind-key\\s+(?:-\\S+\\s+)*?-T\\s+${table}\\s+(\\S+)\\s+(.+)$`);
  for (const line of stdout.split('\n')) {
    const match = pattern.exec(line.trim());
    if (!match) continue;
    if (unquoteTmuxValue(match[1] ?? '') !== key) continue;
    return (match[2] ?? '').trim();
  }
  return null;
}

/**
 * User option holding the tmux client pid of the TUI attach that owns M-1..M-9.
 * Set by `TUI_SWITCH_ATTACH_HOOK` when that client attaches, read by the
 * `if-shell -F` guard on those keys. A dead pid matches no live client.
 */
export const TUI_SWITCH_CLIENT_PID = '@conclavehub-tui-pid';

/**
 * Indexed so it does not replace a user's own `client-attached` hook. High
 * index to stay clear of `[0]`. One-shot: the hook unsets itself after it
 * records the pid, so a later client that reuses the pty does not re-arm it.
 */
export const TUI_SWITCH_ATTACH_HOOK = 'client-attached[90]';

/** The keys `bindSwitchKey` binds. The key is interpolated into the binding's `send-keys` else command. */
export const TUI_SWITCH_KEY = /^M-[1-9]$/;

/** Linux `/dev/pts/N` and macOS `/dev/ttysNNN`. Anything else is not a client tty we will interpolate into a format. */
const TUI_CLIENT_TTY = /^\/dev\/(?:pts\/[0-9]+|ttys[0-9]+)$/;

export function isTuiClientTty(value: string): boolean {
  return TUI_CLIENT_TTY.test(value);
}

/**
 * The terminal this process is attached to, when it is a safe tmux client tty.
 * `conclavehub tui` inherits that tty into `tmux attach-session`, which is how the
 * guard knows its own client before the client exists. A pipe (tests, no TTY)
 * is null: callers then must not bind `switch-client` for every client.
 */
export function readControllingTty(): string | null {
  try {
    const out = execFileSync('tty', { encoding: 'utf8', stdio: ['inherit', 'pipe', 'ignore'] }).trim();
    return isTuiClientTty(out) ? out : null;
  } catch {
    return null;
  }
}

/**
 * `if-shell -F` guard for a TUI switch key. True only for the client whose tty
 * is `tty` AND whose pid is the one the attach hook stored. Evaluated when the
 * key is pressed, against the client that pressed it.
 */
export function tuiSwitchGuard(tty: string): string {
  return `#{&&:#{==:#{client_tty},${tty}},#{==:#{client_pid},#{${TUI_SWITCH_CLIENT_PID}}}}`;
}

/**
 * `set-hook` command for `TUI_SWITCH_ATTACH_HOOK`. `\#{client_pid}` is
 * defensive. On tmux 3.4 both this form and a bare `#{client_pid}` are stored
 * verbatim and both record the attaching client's pid. The escape stays so a
 * tmux that expands formats while the hook is stored (no client exists yet)
 * cannot save an empty pid.
 */
export function tuiSwitchAttachHook(tty: string): string {
  return (
    `if-shell -F "#{==:#{client_tty},${tty}}" ` +
    `"set -Fg ${TUI_SWITCH_CLIENT_PID} \\"\\#{client_pid}\\"; set-hook -gu ${TUI_SWITCH_ATTACH_HOOK}"`
  );
}

/**
 * Session option naming the tty of the `conclavehub tui` attach that owns the
 * window size of this session. The follow hook below reads it, so a hook whose
 * owner is gone does nothing.
 */
export const TUI_FOLLOW_OWNER = '@conclavehub-tui-follow';

/**
 * Session option holding the pid of the `conclavehub tui` process that set
 * `TUI_FOLLOW_OWNER`. The startup sweep reads it to tell a leak from a live
 * attach. A tty cannot do that: Linux hands out the lowest free pty, so a new
 * terminal (or a browser tab's attach client) usually gets the number of the
 * one that just closed.
 */
export const TUI_FOLLOW_PID = '@conclavehub-tui-follow-pid';

/** The event `TUI_FOLLOW_HOOKS` hooks, without its index. */
const FOLLOW_HOOK_EVENT = 'client-active';

/**
 * The session hook that keeps a window following the attach's terminal, the
 * way plain tmux follows whichever client was used last.
 *
 * Why it is needed: the attach sets `window-size latest`, but ConclaveHub's web
 * resize (`resizeWindow()` in tmux-manager.ts) runs `resize-window`, and
 * ConclaveHub's own attach (`setManualWindowSize()`) sets `manual`. Either puts
 * the window back on `manual` at the browser's size. A phone opening the
 * session mid-attach therefore pinned the window to the phone, and typing or
 * pasting in the terminal changed nothing until a detach and a fresh attach.
 *
 * `client-active[91]` puts `latest` back when the TUI's own client becomes the
 * latest one again: typing, pasting or resizing the terminal after another
 * client was used (measured on tmux 3.8). A browser resize makes the tab's
 * client the latest one, because ConclaveHub resizes that client's pty first. A
 * forced resize at an unchanged size (the browser's Redraw, a closing pop-out
 * window, the split pane) would not, so `Session.resize()` nudges the pty
 * there; see its comment. The window then stays on `manual` at the browser's
 * size until the terminal is used again.
 *
 * Cost: the first browser resize after the terminal was used changes the
 * agent's height twice where master changes it once. The window is on
 * `latest` then, so the tab's pty resize moves it (one row short, for the
 * attach's status bar), and `resize-window` moves it again. Later resizes
 * from the same tab find the window on `manual` and cost one change, as
 * without an attach. Height changes cost Claude's inline renderer transcript
 * lines (#672). A second hook on `after-resize-window` used to keep the
 * window on `latest` through every browser resize, which cost three.
 *
 * Indexed so it does not replace a user's own hook, next to the switch
 * guard's `[90]`, and set per session (`set-hook -t`), never globally.
 *
 * ⚠️ Constant string: the tty is read from `TUI_FOLLOW_OWNER` when the hook
 * runs, never interpolated. And no `-t` on `set-window-option`: tmux parses a
 * hook's command when the hook is set, and an unquoted `#{session_name}`
 * there starts a comment (measured: "-t expects an argument"). Without `-t`
 * the command targets the window the hook fired for.
 */
export const TUI_FOLLOW_HOOKS: Readonly<Record<string, string>> = {
  [`${FOLLOW_HOOK_EVENT}[91]`]: `if-shell -F "#{==:#{client_tty},#{${TUI_FOLLOW_OWNER}}}" "set-window-option window-size latest"`,
};

/** What `show-hooks` lists for one follow hook. */
export interface FollowHookState {
  /** Our index: `ours`, `theirs` (a hook of the user's), or absent. */
  slot?: 'ours' | 'theirs';
  /** Entries at any other index of the same event. */
  others: number;
}

/**
 * For each follow hook name, what a `show-hooks` listing holds for its event:
 * our index and how many other entries there are.
 */
export function parseFollowHooks(stdout: string): Record<string, FollowHookState> {
  const found: Record<string, FollowHookState> = {};
  for (const name of Object.keys(TUI_FOLLOW_HOOKS)) found[name] = { others: 0 };
  for (const line of stdout.split('\n')) {
    const text = line.trim();
    for (const name of Object.keys(TUI_FOLLOW_HOOKS)) {
      const event = name.slice(0, name.indexOf('['));
      if (text.startsWith(`${name} `)) {
        found[name].slot = text.includes(`#{${TUI_FOLLOW_OWNER}}`) ? 'ours' : 'theirs';
      } else if (text.startsWith(`${event}[`)) {
        found[name].others += 1;
      }
    }
  }
  return found;
}

/** Between the global and the session listing in one `show-hooks` read. */
export const FOLLOW_READ_SPLIT = '@@conclavehub-follow-split@@';

/** Sessions this process armed, by socket: the sweep never takes them for a leak. */
export const armedHere = new Set<string>();

/** True when `pid` is a process of this user other than this one. */
export function isOtherLiveProcess(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const LEGACY_TUI_SWITCH = /^switch-client -t (\S+?)(?: \\; set-window-option -t \1 window-size latest)?$/;

/**
 * A root binding this TUI installed: the guarded `if-shell` form, or the
 * pre-guard `switch-client -t <mux>` form a killed TUI can leave behind.
 * A user's own `switch-client -n` or a target that is not a ConclaveHub session
 * is not ours.
 */
export function isTuiSwitchBinding(command: string): boolean {
  const text = command.trim();
  if (text.includes(TUI_SWITCH_CLIENT_PID) && text.includes('#{client_tty}') && text.includes('switch-client -t ')) {
    return true;
  }
  const legacy = LEGACY_TUI_SWITCH.exec(text);
  return legacy !== null && MUX_NAME_PATTERN.test(legacy[1] ?? '');
}

/** The tty embedded in a guarded switch binding, or null for a legacy one. */
export function tuiSwitchBindingTty(command: string): string | null {
  const match = /#\{==:#\{client_tty\},(\/dev\/(?:pts\/[0-9]+|ttys[0-9]+))\}/.exec(command);
  return match?.[1] ?? null;
}

/**
 * The phrase the attach status bar carries. It doubles as the marker that tells
 * OUR bar apart from a user's own when sweeping one that leaked, so
 * `buildAttachBanner()` composes its text from this constant rather than
 * repeating the words.
 */
export const ATTACH_BANNER_MARKER = 'back to the conclavehub dashboard';

/**
 * The tmux key tables an attach touches. `root` is the one without a prefix:
 * a key bound there is delivered on its own, which is what makes a one-key way
 * out possible at all.
 */
export type TuiKeyTable = 'prefix' | 'root';

/**
 * The key bound to a bare `detach-client` in `list-keys -T prefix` output, or
 * null when nothing there detaches.
 *
 * ⚠️ Read rather than assumed because the two candidates differ only by case:
 * tmux ships `d` as `detach-client` and `D` as `choose-client`, and advertising
 * the wrong one leaves a tester attached with the way out on screen. Bindings
 * that pass ARGUMENTS to `detach-client` (`-a`, `-P`) are skipped: those act on
 * other clients or kill the pane's process, which is not what the bar promises.
 * A single-character binding wins over a named key, since that is what a status
 * line can print literally.
 */
export function parseDetachKey(stdout: string): string | null {
  const candidates: string[] = [];
  for (const line of stdout.split('\n')) {
    const match = /^bind-key\s+(?:-\S+\s+)*?-T\s+prefix\s+(\S+)\s+detach-client\s*$/.exec(line.trim());
    const key = match?.[1];
    if (key) candidates.push(unquoteTmuxValue(key));
  }
  return candidates.find((key) => key.length === 1) ?? candidates[0] ?? null;
}

/** `status-format[0]` → `status-format`; a plain option name → null. */
export function arrayOptionBase(key: string): string | null {
  const match = /^([^[\]]+)\[\d+\]$/.exec(key);
  return match ? (match[1] ?? null) : null;
}

/** tmux quotes a value only when it has to; `"a \"b\""` comes back as `a "b"`. */
function unquoteTmuxValue(value: string): string {
  if (value.length < 2 || !value.startsWith('"') || !value.endsWith('"')) return value;
  return value.slice(1, -1).replace(/\\(["\\])/g, '$1');
}

/**
 * List ConclaveHub's tmux sessions without a server, decorating them with whatever
 * `state.json` remembers. Attach is all this supports: there are no states, no
 * approvals and no previews when nothing is running the classification.
 *
 * The tmux call is `execFile` with an argv array (never a shell string), and
 * the socket comes from the instance config, so a beta TUI sees only the beta
 * instance's sessions.
 */
export async function enumerateTmuxSessions(
  options: { exec?: TuiExecFile; socket?: string; statePath?: string } = {}
): Promise<TuiTmuxSession[]> {
  const exec = options.exec ?? defaultExecFile;
  const socket = options.socket ?? resolveTmuxSocketName();
  let stdout = '';
  try {
    ({ stdout } = await exec('tmux', ['-L', socket, 'list-sessions', '-F', TMUX_LIST_FORMAT]));
  } catch {
    // "no server running on ..." exits non-zero, which is simply an empty list.
    return [];
  }

  const rows = parseTmuxSessionList(stdout);
  if (rows.length === 0) return rows;

  const state = readStateSessions(options.statePath ?? dataPath('state.json'));
  for (const row of rows) {
    const matches = [...state.entries()].filter(([id]) => id.startsWith(row.sessionIdPrefix));
    // Ambiguity is meaningless here: two ids sharing an 8-char prefix cannot both
    // own one mux name, and guessing would put the wrong name on a row.
    if (matches.length !== 1) continue;
    const [id, entry] = matches[0];
    row.sessionId = id;
    if (entry.name) row.name = entry.name;
    if (entry.workingDir) row.workingDir = entry.workingDir;
    if (entry.mode) row.mode = entry.mode;
  }
  return rows;
}
