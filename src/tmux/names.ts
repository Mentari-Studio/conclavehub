/**
 * @fileoverview Valid tmux names and paths, the tmux socket, and shell quoting.
 */
import { SAFE_PATH_PATTERN } from '../utils/index.js';
import { defaultTmuxSocket, resolveTmuxSocketName, SAFE_TMUX_SOCKET_PATTERN } from '../config/instance.js';

/** Regex to validate tmux session names (only allow safe characters) */
const SAFE_MUX_NAME_PATTERN = /^conclavehub-[a-f0-9-]+$/;

/** Legacy pattern for pre-rename sessions (claudeman- prefix) */
const LEGACY_MUX_NAME_PATTERN = /^claudeman-[a-f0-9-]+$/;

/** Characters unsafe in paths — shell metacharacters, quotes, and control chars */
const UNSAFE_PATH_CHARS = /[;&|$`(){}<>'"\n\r]/;

/**
 * Validates that a session name contains only safe characters.
 * Prevents command injection via malformed session IDs.
 */
export function isValidMuxName(name: string): boolean {
  return SAFE_MUX_NAME_PATTERN.test(name) || LEGACY_MUX_NAME_PATTERN.test(name);
}

export function isValidTerminalDimension(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= 1000;
}

/**
 * Validates that a path contains only safe characters.
 * Prevents command injection via malformed paths.
 */
export function isValidPath(path: string): boolean {
  if (UNSAFE_PATH_CHARS.test(path)) {
    return false;
  }
  if (path.includes('..')) {
    return false;
  }
  return SAFE_PATH_PATTERN.test(path);
}

// ===========================================================================
// Single-socket architecture: ALL ConclaveHub sessions live on one dedicated tmux
// socket (`tmux -L conclavehub`), isolated from the user's default tmux server.
// The socket name is a process-wide constant (env-overridable for test/multi-
// instance isolation) — it is never stored per-session, so it cannot drift.
// ===========================================================================

/**
 * Resolve the process-wide ConclaveHub tmux socket name. Always returns a valid
 * name: `CONCLAVEHUB_TMUX_SOCKET` env override if safe, else the built-in default.
 */
export function resolveConfiguredTmuxSocket(): string {
  const raw = process.env.CONCLAVEHUB_TMUX_SOCKET ?? defaultTmuxSocket();
  if (!SAFE_TMUX_SOCKET_PATTERN.test(raw)) {
    console.warn(`[TmuxManager] Ignoring invalid CONCLAVEHUB_TMUX_SOCKET: ${JSON.stringify(raw)}`);
  }
  return resolveTmuxSocketName();
}

/** Build the `tmux -L <socket>` command prefix. Socket name is shell-escaped. */
export function tmuxCommand(socket: string): string {
  return `tmux -L ${shellescape(socket)}`;
}

/**
 * The `bash -c` argument of a pane launch (`respawn-pane … bash -c <arg>`, run through the
 * local sh). A remote, docker or adopted command is already quoted for the shell at the far
 * end and must reach bash verbatim, so it goes in single quotes. Double quotes
 * (JSON.stringify) let the local sh expand every `$` first: the PATH bootstrap of
 * `withRemoteTmuxPath` (`$HOME/.local/bin:…:$PATH`) arrived on the remote host as this
 * host's home and PATH, so a remote user with another home found no tmux and every new
 * remote pane exited 127. `${SHELL:-/bin/sh}` in the remote launch was the local shell for
 * the same reason, and an adopted ssh attach carries the same bootstrap, so a tmux in the
 * remote `~/.local/bin` was found by discovery and then missed by the attach. Single quotes
 * also keep a real newline, which JSON escaping left as the two characters `\n`.
 * An adopted attach goes verbatim at all three locations, the local one included: every
 * value in it is already quoted by `foreign-tmux.ts`, and nothing in it is for this shell.
 * An agent launched on this host keeps its double-quoted form.
 *
 * ⚠️ So nothing in a verbatim launch is expanded on this host any more, the docker client's
 * own arguments included: a bare `$VAR` in `extraCreateArgs`/`extraExecArgs` reaches docker
 * as those literal characters.
 */
export function bashCArg(launchCmd: string, verbatim: boolean): string {
  return verbatim ? shellescape(launchCmd) : JSON.stringify(launchCmd);
}

/**
 * Shell-escape a string for use as a single argument.
 * Wraps in single quotes, escaping any embedded single quotes.
 */
export function shellescape(str: string): string {
  // Replace single quotes with '\'' (end quote, escaped quote, restart quote)
  return "'" + str.replace(/'/g, "'\\''") + "'";
}
