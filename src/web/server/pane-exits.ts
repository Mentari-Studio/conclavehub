/**
 * @fileoverview Reacts to agents that ended in their pane, and tracks the worktree a pane works in.
 */
import { CLEAN_EXIT_CLOSE_REASON, shouldCloseCleanlyExitedSession } from '../../pane-exit-sweep.js';
import { findLiveWorktree, type OutsideWorktreeOptions } from '../../live-worktree.js';
import { Session } from '../../session.js';
import { folderAllowedForUser } from '../../folder-listing.js';
import { isOutsideWorktreeRootRefused, loadAttachmentGuardConfig } from '../../config/attachment-guard.js';
import { defaultDockerWorkspaces } from '../routes/git-status-routes.js';
import { isMultiUserMode } from '../../config/multiuser.js';
import { findUser } from '../../user-store.js';
import type { WebServer } from '../server.js';

/** What this file reads and calls on the server. */
type Host = Pick<
  WebServer,
  | 'broadcastSessionStateDebounced'
  | 'cleanExitCloseAttempts'
  | 'cleaningUp'
  | 'cleanupSession'
  | 'mux'
  | 'persistSessionState'
  | 'sessions'
>;

/**
 * Fold the latest pane readings into the sessions they belong to
 * (Mentari-Studio/conclavehub#446). A reading that changes a session's answer persists the
 * record and pushes a `session:updated`, which is how the tab learns; a read
 * that repeats what the last one said costs nothing.
 *
 * The answer is pulled per session from the mux rather than taken off a
 * broadcast payload. The mux reports the RAW pane reading, which for a remote
 * or docker session is the death of an ssh client or a `docker exec` rather
 * than of the agent, so it must not travel to a browser at all;
 * `Session.setPaneExit()` is where that scoping is applied.
 *
 * Nothing here touches `status` or `pid`. `status: 'error'` belongs to the
 * PTY-exit breaker and makes the browser offer a restart, and a null `pid` is
 * what makes the browser re-attach and launch a fresh CLI.
 *
 * Once the records are current, {@link closeCleanlyExitedSessions} closes the
 * sessions whose agent the user ended.
 */
export function applyPaneExits(server: Host): void {
  const getPaneExit = server.mux.getPaneExit?.bind(server.mux);
  if (!getPaneExit) return;
  const getPaneCurrentPath = server.mux.getPaneCurrentPath?.bind(server.mux);
  for (const session of server.sessions.values()) {
    const muxName = session.muxName;
    // No pane, so nothing to report — and `setPaneExit()` would force UNKNOWN
    // for such a session anyway.
    if (!muxName) continue;
    // The pane's live directory rides the same read: it is the base a relative
    // path printed in the terminal resolves against. The manager's answer is
    // applied as given, `undefined` included: it keeps its map across a failed
    // or empty read and carries a blank `#{pane_current_path}` forward, so an
    // `undefined` here means an authoritative read listed no single directory
    // for the session (split into several panes, or gone from the socket).
    const paneCwdChanged = getPaneCurrentPath ? session.setPaneCwd(getPaneCurrentPath(muxName)) : false;
    if (paneCwdChanged) void refreshLiveWorktree(server, session);
    if (session.setPaneExit(getPaneExit(muxName))) {
      server.persistSessionState(session);
    } else if (!paneCwdChanged) {
      continue;
    }
    server.broadcastSessionStateDebounced(session.id);
  }
  closeCleanlyExitedSessions(server);
}

/**
 * Work out which linked worktree a session's pane moved into (#765). In the background, since
 * it reads the folder, and only after the directory changed, so an idle pane costs nothing.
 * A reading newer than the one this lookup started from owns the answer.
 */
export async function refreshLiveWorktree(server: Host, session: Session): Promise<void> {
  const cwd = session.paneCwd;
  const worktree = await findLiveWorktree(session.workingDir, cwd, outsideWorktreeOptions(session));
  if (session.paneCwd !== cwd) return;
  if (session.setLiveWorktree(worktree)) server.broadcastSessionStateDebounced(session.id);
}

/**
 * The rules a worktree OUTSIDE the session's folder must pass to be followed (#765 follow-up):
 *
 * - none in a Docker case workspace (the list is read only when a candidate needs it, and an
 *   unreadable list follows nothing);
 * - none while attachment workspace confinement is on (`attachmentConfineToWorkspace` /
 *   `CONCLAVEHUB_ATTACHMENT_CONFINE`), since an outside worktree is a second served root;
 * - none at, inside or around an attachment blocked tree (`attachmentBlockedPaths` /
 *   `CONCLAVEHUB_ATTACHMENT_BLOCKED_PATHS`, plus the defaults), or at a sensitive path;
 * - in multi-user mode, only inside the owner's space or `workingDir`.
 *
 * ConclaveHub judges these rules when the pane moves. The file routes judge the two guard rules
 * again on every request (`isOutsideWorktreeRootRefused()`), so a setting changed later applies
 * at once. The Docker and multi-user rules are judged only when the pane moves. Undefined for a remote, Docker or
 * adopted session, whose pane directory is not a path the agent works in on this host (an
 * adopted session's pane runs our tmux attach client). None of the three gets a `paneCwd`
 * either (`paneExitApplies`), so this is belt and braces; an adopted session needs its own
 * test because `session.remote` and `session.docker` are undefined on one.
 */
export function outsideWorktreeOptions(session: Session): OutsideWorktreeOptions | undefined {
  if (session.remote || session.docker || session.isAdopted) return undefined;
  return {
    dockerWorkspaces: defaultDockerWorkspaces,
    allowRoot: async (root: string): Promise<boolean> => {
      if (isOutsideWorktreeRootRefused(root, await loadAttachmentGuardConfig())) return false;
      if (!isMultiUserMode()) return true;
      const owner = session.owner ? await findUser(session.owner) : undefined;
      return folderAllowedForUser(root, owner ? { username: owner.username, role: owner.role } : undefined, {
        workingDir: session.workingDir,
      });
    },
  };
}

export function closeCleanlyExitedSessions(server: Host): void {
  const readCount = server.mux.getPaneExitReadCount?.bind(server.mux);
  if (!readCount) return;
  // Forget attempts for sessions that are gone, so the set stays bounded.
  for (const key of server.cleanExitCloseAttempts) {
    if (!server.sessions.has(key.slice(0, key.lastIndexOf(':')))) server.cleanExitCloseAttempts.delete(key);
  }
  for (const session of [...server.sessions.values()]) {
    const muxName = session.muxName;
    if (!muxName) continue;
    const close = shouldCloseCleanlyExitedSession({
      paneExit: session.paneExit,
      confirmingReads: readCount(muxName),
      paneLifecycleInFlight: session.paneLifecycleInFlight,
      closing: server.cleaningUp.has(session.id),
      paneStartedAt: session.paneStartedAt,
    });
    if (!close) continue;
    const attempt = `${session.id}:${session.paneExit?.at ?? 0}`;
    if (server.cleanExitCloseAttempts.has(attempt)) continue;
    server.cleanExitCloseAttempts.add(attempt);
    console.log(`[Server] Closing session ${session.id} (${session.name}): ${CLEAN_EXIT_CLOSE_REASON}`);
    void server.cleanupSession(session.id, true, CLEAN_EXIT_CLOSE_REASON).catch((err) => {
      console.error(`[Server] Failed to close cleanly exited session ${session.id}:`, err);
    });
  }
}
