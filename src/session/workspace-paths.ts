/**
 * @fileoverview Where the pane works now, compared with where it was started.
 */
import { realpath } from 'node:fs/promises';
import { probePathKind } from '../utils/bounded-path-probe.js';
import { PATH_PROBE_TIMEOUT_MS, WORKSPACE_REALPATH_RETRY_MS } from '../config/path-probe.js';
import type { Session } from '../session.js';

/** What this file reads and calls on the session. */
type Host = Pick<
  Session,
  | '_paneCwd'
  | '_workspaceRealPath'
  | '_workspaceRealPathPending'
  | '_workspaceRealPathRetryAt'
  | '_workspaceSpelling'
  | 'paneExitApplies'
>;

/** Whether absolute `path` is `root` or lies under it (a lexical compare). */
export function isSameOrUnder(path: string, root: string): boolean {
  return path === root || path.startsWith(root === '/' ? '/' : `${root}/`);
}

/**
 * Rewrite `path` from under `from` to the same place under `to`; a path not at or
 * under `from` comes back unchanged. Exported for unit testing.
 */
export function rebasePath(path: string, from: string, to: string): string {
  if (path === from) return to;
  if (path.startsWith(`${from}/`)) return to + path.slice(from.length);
  return path;
}

/**
 * Record the pane's live directory. Returns whether it CHANGED, so the caller
 * broadcasts only on a real transition.
 *
 * Scoped by {@link paneExitApplies}, the same rule as the exit reading: a
 * remote session's local pane runs the ssh client and a docker case's runs a
 * `docker exec`, so their pane directory is a host directory the agent was
 * never in, and a direct-PTY or rediscovered session has no pane ConclaveHub can
 * vouch for. A relative value is refused rather than stored.
 *
 * tmux reads the pane's directory from the process cwd, which is always the
 * resolved path, while `workingDir` keeps the spelling the case was created
 * with. A workspace reached through a symlink would otherwise read as outside
 * itself, and the browser's preview routing (a lexical compare against
 * `workingDir`) would send every relative link to the attachment route. So a
 * reading at or under the workspace's resolved path is written back in
 * `workingDir`'s spelling. Until that resolution has settled, only a reading
 * lexically inside `workingDir` is accepted.
 */
export function setPaneCwd(session: Host, next: string | undefined): boolean {
  let resolved = session.paneExitApplies && next?.startsWith('/') ? next : undefined;
  if (resolved !== undefined) {
    if (
      session._workspaceRealPath === undefined ||
      (session._workspaceRealPathRetryAt !== 0 && Date.now() >= session._workspaceRealPathRetryAt)
    ) {
      resolveWorkspaceRealPath(session);
    }
    if (session._workspaceRealPath === undefined) {
      // The workspace's resolved path is not known yet. A reading outside
      // `workingDir` could be the workspace itself seen through its symlink, so
      // it waits for the next tick rather than mis-route links for one.
      if (!isSameOrUnder(resolved, session._workspaceSpelling())) return false;
    } else if (session._workspaceRealPath !== null) {
      resolved = rebasePath(resolved, session._workspaceRealPath, session._workspaceSpelling());
    }
  }
  if (resolved === session._paneCwd) return false;
  session._paneCwd = resolved;
  return true;
}

/**
 * Resolve `workingDir`'s symlinks in the background for {@link setPaneCwd}.
 *
 * Bounded: the folder can sit on a network mount that stopped answering, so it
 * is probed with `probePathKind()` first and the `realpath()` is raced against
 * the same timeout. An `unknown` probe, a failed or slow `realpath()` leave no
 * translation and allow one more try after `WORKSPACE_REALPATH_RETRY_MS`; a
 * folder that is absent or not a directory is settled for good.
 */
export function resolveWorkspaceRealPath(session: Host): void {
  if (session._workspaceRealPathPending) return;
  session._workspaceRealPathPending = true;
  const spelling = session._workspaceSpelling();
  void (async () => {
    let real: string | null = null;
    let retry = false;
    try {
      const kind = await probePathKind(spelling);
      if (kind === 'unknown') {
        retry = true;
      } else if (kind === 'directory') {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const answer = await Promise.race([
          realpath(spelling).catch(() => undefined),
          new Promise<undefined>((resolveTimeout) => {
            timer = setTimeout(() => resolveTimeout(undefined), PATH_PROBE_TIMEOUT_MS);
            timer.unref?.();
          }),
        ]).finally(() => clearTimeout(timer));
        if (answer === undefined) retry = true;
        else if (answer !== spelling && answer !== '/') real = answer;
      }
    } catch {
      retry = true;
    }
    session._workspaceRealPath = real;
    session._workspaceRealPathRetryAt = retry ? Date.now() + WORKSPACE_REALPATH_RETRY_MS : 0;
    session._workspaceRealPathPending = false;
  })();
}
