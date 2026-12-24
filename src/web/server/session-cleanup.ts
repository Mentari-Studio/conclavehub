/**
 * @fileoverview Removes a session, its helpers and its files.
 */
import { pasteImageDirInUseByOtherSession, uploadDirs } from '../paste-image-gc.js';
import fs from 'node:fs/promises';
import { Session } from '../../session.js';
import { fileStreamManager } from '../../file-stream-manager.js';
import { subagentWatcher } from '../../subagent-watcher.js';
import { imageWatcher } from '../../image-watcher.js';
import { attachmentRegistry } from '../../attachment-registry.js';
import { folderGrants } from '../../folder-listing.js';
import { customModelConfigDir, removeConfigDir } from '../../custom-model-injection-apply.js';
import { getLifecycleLog } from '../../session-lifecycle-log.js';
import { removeAgentSessionPreamble } from '../../hooks-config.js';
import { detachSessionListeners } from '../session-listener-wiring.js';
import { sessionWaits } from '../session-wait-registry.js';
import { agentInbox } from '../agent-inbox.js';
import { approvalInbox } from '../approval-inbox.js';
import { getErrorMessage } from '../../types.js';
import { SseEvent } from '../sse-events.js';
import { updateAgentSession } from '../../agents/agent-store.js';
import { removeSnapshot } from '../../agents/snapshot.js';
import { forgetAgentSession } from '../../agents/review.js';
import type { WebServer } from '../server.js';

/** What this file reads and calls on the server. */
type Host = Pick<
  WebServer,
  | '_customModelDisplacedNotified'
  | '_doCleanupSession'
  | 'broadcast'
  | 'cleaningUp'
  | 'closeThreadTokenSession'
  | 'discordBridge'
  | 'forgetEditHistory'
  | 'gitFetchScheduler'
  | 'keepWarmService'
  | 'killingSessions'
  | 'lastRecordedTokens'
  | 'mux'
  | 'pendingRespawnStarts'
  | 'persistDeb'
  | 'remoteWake'
  | 'respawnControllers'
  | 'respawnTimers'
  | 'runSummaryTrackers'
  | 'saveRespawnConfig'
  | 'sessionListenerRefs'
  | 'sessions'
  | 'sse'
  | 'stopTranscriptWatcher'
  | 'store'
  | 'tabLayouts'
>;

export async function cleanupSession(
  server: Host,
  sessionId: string,
  killMux: boolean = true,
  reason?: string
): Promise<void> {
  // Guard against concurrent cleanup of the same session
  if (server.cleaningUp.has(sessionId)) return;
  server.cleaningUp.add(sessionId);
  if (killMux) server.killingSessions.add(sessionId);
  // Refuse a start or attach from here on (Mentari-Studio/conclavehub#446): a start that
  // raced this cleanup would launch a CLI in a tmux session whose record is
  // about to be deleted, leaving an orphan the next boot rediscovers.
  const session = server.sessions.get(sessionId);
  session?.markClosing(true);

  try {
    if (killMux) await server.closeThreadTokenSession?.(sessionId).catch(() => {});
    await server._doCleanupSession(sessionId, killMux, reason);
  } finally {
    server.cleaningUp.delete(sessionId);
    server.killingSessions.delete(sessionId);
    // A cleanup that failed leaves the session on the board, so it must be
    // startable again.
    if (server.sessions.get(sessionId) === session) session?.markClosing(false);
  }
}

export async function doCleanupSession(
  server: Host,
  sessionId: string,
  killMux: boolean,
  reason?: string,
  coordinateLayout = true
): Promise<void> {
  const session = server.sessions.get(sessionId);
  server.keepWarmService.remove(sessionId);
  // A closed session takes its place in the fetch schedule with it: otherwise a detached-and-forgotten id
  // would still count as tracked, and its next run would land on a session that no longer exists.
  server.gitFetchScheduler.remove(sessionId);
  const pinned = session?.pinned === true || server.store.getSession(sessionId)?.pinned === true;
  if (coordinateLayout && session && killMux && !pinned) {
    return server.tabLayouts.runSessionDeletion([{ id: sessionId, owner: session.owner }], () =>
      server._doCleanupSession(sessionId, killMux, reason, false)
    );
  }
  const lifecycleLog = getLifecycleLog();
  lifecycleLog.log({
    event: killMux ? 'deleted' : 'detached',
    sessionId,
    name: session?.name,
    mode: session?.mode,
    reason: reason || 'unknown',
  });

  // Stop watching @fix_plan.md for this session
  if (session) {
    session.ralphTracker.stopWatchingFixPlan();
  }

  // Custom Model Endpoint Profiles: drop this session's swap-displacement notify flag
  // (see _checkCustomModelSwapDisplacements below) so it can't linger in that Set forever.
  server._customModelDisplacedNotified.delete(sessionId);

  // Kill all subagents spawned by this session (scoped to sessionId to avoid cross-session kills)
  if (session && killMux) {
    try {
      await subagentWatcher.killSubagentsForSession(session.workingDir, sessionId);
    } catch (err) {
      console.error(`[Server] Failed to kill subagents for session ${sessionId}:`, err);
    }
  }

  stopSessionHelpers(server, sessionId);

  // Clear pending persist-debounce timer (prevents stale closure holding session ref)
  server.persistDeb.cancelKey(sessionId);

  // Clear batches, per-session timers, and pending state updates
  server.sse.cleanupSessionBatches(sessionId);

  // Reset Ralph tracker on the session before cleanup
  if (session) {
    session.ralphTracker.fullReset();
  }

  // Clear Ralph state from store
  server.store.removeRalphState(sessionId);

  // Broadcast Ralph cleared to update UI
  server.broadcast(SseEvent.SessionRalphLoopUpdate, {
    sessionId,
    state: {
      enabled: false,
      active: false,
      completionPhrase: null,
      startedAt: null,
      cycleCount: 0,
      maxIterations: null,
      lastActivity: Date.now(),
      elapsedHours: null,
    },
  });
  server.broadcast(SseEvent.SessionRalphTodoUpdate, {
    sessionId,
    todos: [],
    stats: { total: 0, pending: 0, inProgress: 0, completed: 0 },
  });

  // Stop session and remove listeners
  if (session) {
    await releaseSessionResources(server, killMux, session, sessionId);
  }

  // Release anything blocked on this session, in the documented order: 'exit'
  // first so an until=exit caller gets its signal, then cancelAll so everyone
  // else resolves with ended:true instead of timing out.
  //
  // The 'exit' here is NOT redundant with the PTY-exit listener: listeners are
  // detached a few lines above, before `session.stop()`, so on a delete the
  // session's own exit event never reaches the registry.
  // The agent inbox goes with a DELETED session only. killMux=false is shutdown or
  // detach: mail posted before that is still there when the session is re-attached
  // (while detached, the routes answer 404, so nothing new arrives). Before
  // cancelAll, so a reader released by it reads an empty inbox.
  if (killMux) {
    agentInbox.drop(sessionId);
    // A real delete only: a detach (killMux=false) leaves the session running and re-attachable.
    void server.discordBridge.sessionDeleted(sessionId).catch(() => undefined);
  }
  sessionWaits.notifySignal(sessionId, 'exit');
  sessionWaits.cancelAll(sessionId);
  approvalInbox.resolveForSession(sessionId, 'session_ended');
  // Wake state goes with the session on EVERY cleanup path (delete routes, the cron
  // and admin paths, scheduled-run teardown, error paths) — that is why it lives here
  // rather than in the two delete routes, where it left an entry behind, including up
  // to 4 KB of the user's buffered keystrokes.
  server.remoteWake?.drop(sessionId);

  server.broadcast(SseEvent.SessionDeleted, { id: sessionId });
}

/** Respawn, timers, transcript watcher and run summary of a session that is going away. */
export function stopSessionHelpers(server: Host, sessionId: string): void {
  // Stop and remove respawn controller - but save config first for restart recovery
  const controller = server.respawnControllers.get(sessionId);
  if (controller) {
    // Save the config BEFORE removing controller, so it can be restored on restart
    const config = controller.getConfig();
    const timerInfo = server.respawnTimers.get(sessionId);
    const durationMinutes = timerInfo ? Math.round((timerInfo.endAt - timerInfo.startedAt) / 60000) : undefined;
    server.saveRespawnConfig(sessionId, config, durationMinutes);

    controller.stop();
    controller.removeAllListeners();
    server.respawnControllers.delete(sessionId);
    // Notify UI that respawn is stopped for this session
    server.broadcast(SseEvent.RespawnStopped, { sessionId, reason: 'session_cleanup' });
  }

  // Clear respawn timer
  const timerInfo = server.respawnTimers.get(sessionId);
  if (timerInfo) {
    clearTimeout(timerInfo.timer);
    server.respawnTimers.delete(sessionId);
  }

  // Clear pending respawn start timer (from restoration grace period)
  const pendingStart = server.pendingRespawnStarts.get(sessionId);
  if (pendingStart) {
    clearTimeout(pendingStart);
    server.pendingRespawnStarts.delete(sessionId);
  }

  // Stop transcript watcher
  server.stopTranscriptWatcher(sessionId);

  // Stop and remove run summary tracker
  const summaryTracker = server.runSummaryTrackers.get(sessionId);
  if (summaryTracker) {
    summaryTracker.recordSessionStopped();
    summaryTracker.stop();
    server.runSummaryTrackers.delete(sessionId);
  }
}

/** Totals, listeners, files and records of a session that is going away, then the session itself. */
export async function releaseSessionResources(
  server: Host,
  killMux: boolean,
  session: Session,
  sessionId: string
): Promise<void> {
  // Accumulate tokens to global stats before removing session
  // This preserves lifetime usage even after sessions are deleted
  if (killMux && (session.inputTokens > 0 || session.outputTokens > 0 || session.totalCost > 0)) {
    server.store.addToGlobalStats(session.inputTokens, session.outputTokens, session.totalCost);
    // Record to daily stats (for what hasn't been recorded yet via periodic recording)
    const lastRecorded = server.lastRecordedTokens.get(sessionId) || { input: 0, output: 0 };
    const deltaInput = session.inputTokens - lastRecorded.input;
    const deltaOutput = session.outputTokens - lastRecorded.output;
    if (deltaInput > 0 || deltaOutput > 0) {
      server.store.recordDailyUsage(deltaInput, deltaOutput, sessionId);
    }
    server.lastRecordedTokens.delete(sessionId);
    console.log(
      `[Server] Added to global stats: ${session.inputTokens + session.outputTokens} tokens, $${session.totalCost.toFixed(4)} from session ${sessionId}`
    );
  }

  // Explicitly remove stored listeners to break closure references (prevents memory leak)
  const listeners = server.sessionListenerRefs.get(sessionId);
  if (listeners) {
    detachSessionListeners(session, listeners);
    server.sessionListenerRefs.delete(sessionId);
  }

  session.removeAllListeners();
  // Close any active file streams for this session
  fileStreamManager.closeSessionStreams(sessionId);
  // Drop live external attachment registrations for this session
  attachmentRegistry.clearSession(sessionId);
  folderGrants.clearSession(sessionId);
  // Stop watching for images in this session's directory
  imageWatcher.unwatchSession(sessionId);
  // Clean up pasted images directory for this session. The dir belongs to the
  // working directory rather than the session, so it stays while another live
  // session in the same case still uses it (Mentari-Studio/conclavehub#446).
  if (
    killMux &&
    session.workingDir &&
    !pasteImageDirInUseByOtherSession({
      live: server.sessions.values(),
      persisted: Object.entries(server.store.getSessions()).map(([id, record]) => ({
        id,
        workingDir: record.workingDir,
        status: record.status,
      })),
      closingId: sessionId,
      workingDir: session.workingDir,
      killing: server.killingSessions,
    })
  ) {
    // Both upload dirs, the pre-move one too; uploadDirs() lists only real
    // directories that are not the data dir and do not contain it, none for a
    // remote session, and nothing on a workspace whose bounded probe did not
    // answer (pastCap: this acts on one path at the user's request).
    for (const uploadDir of await uploadDirs(session, { pastCap: true })) {
      try {
        await fs.rm(uploadDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup
      }
    }
  }
  // Drop the agent skill's preamble cache for this session (seeded at create).
  // killMux only: a detach leaves the session recoverable, and its agent would
  // come back to a loader whose file we deleted.
  if (killMux) {
    void removeAgentSessionPreamble(sessionId);
    // The per-session custom-model config dir carries the endpoint's API key (pi and
    // omp embed it literally); it must not outlive the session it was written for.
    removeConfigDir(customModelConfigDir(sessionId));
  }
  if (killMux) {
    // ConclaveHub insights: the session's record leaves state.json below, so keep its counters
    // on the agent's session entry (a no-op for a session that is not an agent's).
    void updateAgentSession(sessionId, {
      usage: {
        inputTokens: session.inputTokens,
        outputTokens: session.outputTokens,
        totalCost: session.totalCost,
        endedAt: Date.now(),
      },
    }).catch(() => {});
    void removeSnapshot(sessionId).catch(() => {});
    forgetAgentSession(sessionId);
  }
  await session.stop(killMux);
  server.sessions.delete(sessionId);
  // Only remove from state.json if we're also killing the mux session.
  // When killMux=false (server shutdown), preserve state for recovery.
  if (killMux) {
    // The edit history goes with the record; a pinned session's demoted record keeps it.
    if (server.store.demoteOrRemoveSession(sessionId) !== 'preserved') server.forgetEditHistory(sessionId);
  }
}

/**
 * Undo a session that was registered but never got a working pane.
 *
 * Deliberately NOT `cleanupSession()`, which is the user-initiated delete: that
 * path adds the session's token totals to the lifetime figures, demotes a
 * pinned record to `stopped` (the durable marker of an intentional kill, which
 * would make the session permanently ineligible for a reboot restore), drops
 * the persisted Ralph state, and recursively removes the upload dirs from the
 * WORKING DIRECTORY, which belongs to the workspace rather than to this session
 * and may hold another live session's pasted images.
 *
 * Everything else `_doCleanupSession()` does, this has to do as well. It is the
 * inverse of `registerSessionWithLayout()` plus `setupSessionListeners()`, and
 * every registration those two make has to come back out — above all
 * `sessionListenerRefs`, whose presence makes `setupSessionListeners()` return
 * early. Leaving that entry behind is worse than the leak this function exists
 * to prevent: the retry reuses the same session id, wires no listeners at all,
 * and the user gets a tab that never shows output.
 *
 * The persisted record, the lifetime totals, the stored Ralph state and the
 * workspace's own files are left exactly as they were, so the session stays
 * restorable on the next attempt.
 */
export async function discardPartiallyBuiltSession(server: Host, sessionId: string): Promise<void> {
  const session = server.sessions.get(sessionId);
  if (!session) return;
  server.sessions.delete(sessionId);

  // --- the inverse of setupSessionListeners(), in reverse order ---
  // Listeners first: while they are attached, one of them can still reach a
  // tracker this is about to stop.
  const listeners = server.sessionListenerRefs.get(sessionId);
  if (listeners) {
    detachSessionListeners(session, listeners);
    server.sessionListenerRefs.delete(sessionId);
  }
  // An FSWatcher on the workspace that nothing else closes.
  imageWatcher.unwatchSession(sessionId);
  // An fs.watch on the workspace (or on @fix_plan.md), likewise.
  session.ralphTracker.stopWatchingFixPlan();
  const summaryTracker = server.runSummaryTrackers.get(sessionId);
  if (summaryTracker) {
    // Closes the run's own record before the tracker goes, the way
    // `_doCleanupSession()` does. Cosmetic rather than load-bearing, but a
    // run left open reads as still going in the away digest.
    summaryTracker.recordSessionStopped();
    summaryTracker.stop();
    server.runSummaryTrackers.delete(sessionId);
  }
  // Also mirrors `_doCleanupSession()`. The PERSISTED Ralph state is left
  // alone on purpose (that is one of the things separating this from
  // cleanupSession); this only clears the in-memory tracker the failed
  // construction built, which the retry reuses the id of.
  session.ralphTracker.fullReset();

  // --- what anything else may have attached to this id in the meantime ---
  // A rebuild can fail AFTER startInteractive() resolved, and a restored
  // workspace still carries ConclaveHub's hooks, so the CLI can post a hook event
  // within milliseconds. Each of these outlives the listeners and would
  // otherwise meet the retry, which reuses the same session id by design.
  server.stopTranscriptWatcher(sessionId);
  attachmentRegistry.clearSession(sessionId);
  folderGrants.clearSession(sessionId);
  sessionWaits.notifySignal(sessionId, 'exit');
  sessionWaits.cancelAll(sessionId);
  approvalInbox.resolveForSession(sessionId, 'session_ended');

  // --- the inverse of the construction itself ---
  server.sse.cleanupSessionBatches(sessionId);
  server.persistDeb.cancelKey(sessionId);
  fileStreamManager.closeSessionStreams(sessionId);
  // `lastRecordedTokens` is deliberately NOT deleted: the `after-spawn` phase
  // seeds it as the daily-usage baseline for these restored totals, and the
  // retry reuses the id, so dropping it would count them as new usage.
  // The per-session custom-model config dir carries the endpoint's API key, and
  // `before-spawn` may already have written it. Nothing else would ever remove
  // it: the stale sweep only touches state.json. A retry rewrites it.
  removeConfigDir(customModelConfigDir(sessionId));
  try {
    session.removeAllListeners();
    await session.stop(true);
  } catch (err) {
    console.warn(`[Server] stopping a partially built session failed: ${getErrorMessage(err)}`);
    // `stop()` kills the mux session in its last block, after destroying its
    // trackers, so a throw on the way there leaves the pane running.
    await server.mux.killSession(sessionId).catch(() => {});
  }
  try {
    await server.tabLayouts.sessionsRemoved([{ id: sessionId, owner: session.owner }]);
  } catch (err) {
    console.warn(`[Server] releasing the tab layout slot failed: ${getErrorMessage(err)}`);
  }
  // Per-tab bridge state only: a reboot-restore rebuild reuses the old id and stays on offer for a
  // retry, so its thread must survive the discard.
  server.discordBridge.forgetTab(sessionId);
  // Any `session:updated` the half-built session emitted before it failed left a
  // tab on every other open board, and the client's handler is an upsert.
  server.broadcast(SseEvent.SessionDeleted, { id: sessionId });
}
