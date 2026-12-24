/**
 * @fileoverview Ends a session and clears its timers.
 */
import { waitForProcessesExit } from '../utils/index.js';
import { caseSessionSettled } from '../case-rename.js';
import type { Session } from '../session.js';

/** What this file reads and calls on the session. */
type Host = Pick<
  Session,
  | '_autoOps'
  | '_blockedRecheckTimer'
  | '_currentTaskId'
  | '_desktopSizeClaims'
  | '_expensiveProcessTimer'
  | '_isStopped'
  | '_lineBufferFlushTimer'
  | '_mux'
  | '_muxSession'
  | '_pendingCleanData'
  | '_pid'
  | '_promptCheckInterval'
  | '_promptCheckTimeout'
  | '_promptResolved'
  | '_shellIdleTimer'
  | '_status'
  | '_submitVerifier'
  | '_trustDialogTimer'
  | '_watching'
  | 'activityTimeout'
  | 'cleanupTrackerListeners'
  | 'id'
  | 'ptyProcess'
  | 'rejectPromise'
  | 'resolvePromise'
>;

// Note: Auto-compact/clear timing constants moved to session-auto-ops.ts

/**
 * Longest the PTY process gets to exit on SIGTERM before SIGKILL when stopping a
 * session. A deadline, not a sleep: stop() moves on as soon as it has exited.
 */
export const GRACEFUL_SHUTDOWN_DELAY_MS = 100;

export function clearAllTimers(session: Host): void {
  // Stop re-sending Enter for a prompt this session will never take now
  session._submitVerifier?.cancel();
  session._submitVerifier = null;
  // Clear the workspace-trust follow-up read
  if (session._trustDialogTimer) {
    clearTimeout(session._trustDialogTimer);
    session._trustDialogTimer = null;
  }
  // Clear the while-blocked screen read (the state itself is left to its owner)
  if (session._blockedRecheckTimer) {
    clearTimeout(session._blockedRecheckTimer);
    session._blockedRecheckTimer = null;
  }

  // Clear activity timeout to prevent memory leak
  if (session.activityTimeout) {
    clearTimeout(session.activityTimeout);
    session.activityTimeout = null;
  }

  // Clear line buffer flush timer
  if (session._lineBufferFlushTimer) {
    clearTimeout(session._lineBufferFlushTimer);
    session._lineBufferFlushTimer = null;
  }

  // Destroy auto-compact/auto-clear automation (clears its timers)
  session._autoOps.destroy();

  // Clear prompt check timers
  if (session._promptCheckInterval) {
    clearInterval(session._promptCheckInterval);
    session._promptCheckInterval = null;
  }
  if (session._promptCheckTimeout) {
    clearTimeout(session._promptCheckTimeout);
    session._promptCheckTimeout = null;
  }

  // Clear shell idle timer
  if (session._shellIdleTimer) {
    clearTimeout(session._shellIdleTimer);
    session._shellIdleTimer = null;
  }

  // Clear expensive processing timer
  if (session._expensiveProcessTimer) {
    clearTimeout(session._expensiveProcessTimer);
    session._expensiveProcessTimer = null;
  }
  session._pendingCleanData = '';
}

/**
 * Stops the session and cleans up resources.
 *
 * This kills the PTY process and optionally the associated tmux session.
 * All buffers are cleared and the session is marked as stopped.
 *
 * @param killMux - Whether to also kill the mux session (default: true)
 *
 * @example
 * ```typescript
 * // Stop and kill everything
 * await session.stop();
 *
 * // Stop but keep mux session running for later reattachment
 * await session.stop(false);
 * ```
 */
export async function stop(session: Host, killMux: boolean = true): Promise<void> {
  // Set stopped flag first to prevent new timers from being created
  session._isStopped = true;
  // A session stopped before it was registered (a create that failed) no longer holds up a case rename.
  caseSessionSettled(session);
  // A pane that is gone is watching nothing. Nothing probes a stopped session, so
  // without this the last chip it drew would ride along on its row forever.
  session._watching = null;

  clearAllTimers(session);

  // Drop desktop sizing claims defensively. Sockets normally release their
  // own claim on close, but a hung client's close event can lag the session
  // teardown by up to a ping cycle — don't let a stale claim suppress
  // mobile resizes if this Session object sees any further use.
  session._desktopSizeClaims.clear();

  // Immediately cleanup Promise callbacks to prevent orphaned references
  // during the rest of stop() processing (e.g., if mux kill times out)
  if (session.rejectPromise && !session._promptResolved) {
    session._promptResolved = true;
    session.rejectPromise(new Error('Session stopped'));
  }
  session.resolvePromise = null;
  session.rejectPromise = null;

  // Remove event listeners from trackers to prevent memory leaks
  session.cleanupTrackerListeners();

  if (session.ptyProcess) {
    if (killMux) {
      // Full kill: SIGTERM → wait → SIGKILL the PTY and its children
      const pid = session.ptyProcess.pid;

      // First try graceful SIGTERM
      try {
        session.ptyProcess.kill();
      } catch (err) {
        console.warn('[Session] Failed to send SIGTERM to PTY process (may already be dead):', err);
      }

      // Give it a moment to terminate gracefully. For a tmux-backed session this
      // is the attach client, gone within a few ms of SIGTERM, and this used to be
      // a fixed 100ms sleep on every close.
      if (pid) await waitForProcessesExit([pid], { timeoutMs: GRACEFUL_SHUTDOWN_DELAY_MS });

      // Force kill with SIGKILL if still alive
      try {
        if (pid) {
          process.kill(pid, 'SIGKILL');
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ESRCH') {
          console.warn('[Session] Failed to send SIGKILL to process:', err);
        }
      }

      // Also try to kill any child processes in the process group
      try {
        if (pid) {
          process.kill(-pid, 'SIGKILL');
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ESRCH') {
          console.warn('[Session] Failed to send SIGKILL to process group:', err);
        }
      }
    } else {
      // Server shutdown: just detach — the process lives on inside tmux
      console.log('[Session] Detaching from PTY (server shutdown) — mux session preserved');
    }

    session.ptyProcess = null;
  }
  session._pid = null;
  session._status = killMux ? 'stopped' : 'idle';
  session._currentTaskId = null;

  // Kill the associated mux session if requested
  if (killMux && session._mux) {
    // Try to kill mux session even if _muxSession is not set (e.g., restored sessions)
    try {
      const killed = await session._mux.killSession(session.id);
      if (killed) {
        console.log('[Session] Killed mux session for:', session.id);
      }
    } catch (err) {
      console.error('[Session] Failed to kill mux session:', err);
    }
    session._muxSession = null;
  } else if (session._muxSession && !killMux) {
    console.log('[Session] Keeping mux session alive:', session._muxSession.muxName);
    session._muxSession = null; // Detach but don't kill
  }
}
