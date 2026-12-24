/**
 * @fileoverview Connects a session's events, transcript and respawn controller to the server.
 */
import { Session, isExternalCliMode } from '../../session.js';
import { type SessionPlacementHint } from '../../tab-layout-service.js';
import type { TabLayout } from '../../tab-layout.js';
import { ownerLayoutKey } from '../../tab-layout-persistence.js';
import { imageWatcher } from '../../image-watcher.js';
import { attachmentRegistry, registerExternalAttachment } from '../../attachment-registry.js';
import { registerGeneratedArtifactAttachment } from '../../generated-artifact-attachments.js';
import { buildExternalAttachmentHistoryItem } from '../../session-attachment-history.js';
import { TranscriptWatcher } from '../../transcript-watcher.js';
import { RunSummaryTracker } from '../../run-summary.js';
import { createSessionListeners, attachSessionListeners, detachSessionListeners } from '../session-listener-wiring.js';
import { intentStore } from '../../intent-store.js';
import { type ApprovalItem } from '../approval-inbox.js';
import { getLocalModelService } from '../../local-model/install-job.js';
import { type RespawnWiringDeps } from '../respawn-event-wiring.js';
import { SseEvent } from '../sse-events.js';
import { caseSessionSettled } from '../../case-rename.js';
import { taskForWorker } from '../../agents/task-store.js';
import { getWorkspace, workspaceForCase } from '../../agents/workspace-store.js';
import type { WebServer } from '../server.js';

/** What this file reads and calls on the server. */
type Host = Pick<
  WebServer,
  | 'batchTaskUpdate'
  | 'batchTerminalData'
  | 'broadcast'
  | 'broadcastSessionStateDebounced'
  | 'captureIntentPrompt'
  | 'chatService'
  | 'getSessionStateWithRespawn'
  | 'isImageWatcherEnabled'
  | 'keepWarmService'
  | 'mux'
  | 'pendingRespawnStarts'
  | 'persistDeb'
  | 'persistSessionState'
  | 'readSettings'
  | 'registerAttachment'
  | 'respawnControllers'
  | 'respawnTimers'
  | 'runSummaryTrackers'
  | 'sendPushNotifications'
  | 'serverStartTime'
  | 'sessionListenerRefs'
  | 'sessions'
  | 'sse'
  | 'stopTranscriptWatcher'
  | 'store'
  | 'tabLayouts'
  | 'teamWatcher'
  | 'transcriptWatchers'
>;

/**
 * Add a tentative session only after its owner layout accepts the creation.
 * The session enters the live map inside the layout service's owner lock, so
 * the placement it asked for (`tabGroupId`, else its case's default group)
 * lands in the same versioned write that first records it.
 */
export async function registerSessionWithLayout(
  server: Host,
  session: Session,
  placement?: SessionPlacementHint
): Promise<TabLayout> {
  return server.tabLayouts.sessionCreated(ownerLayoutKey(session.owner), session.id, placement, () => {
    server.sessions.set(session.id, session);
    // In the map now, so a case rename lists (and on request stops) it instead of refusing the move.
    caseSessionSettled(session);
    return () => {
      if (server.sessions.get(session.id) === session) server.sessions.delete(session.id);
    };
  });
}

/**
 * Start a transcript watcher for a session.
 * Creates a new watcher or updates an existing one with the new transcript path.
 */
export function startTranscriptWatcher(server: Host, sessionId: string, transcriptPath: string): void {
  let watcher = server.transcriptWatchers.get(sessionId);

  if (!watcher) {
    watcher = new TranscriptWatcher();

    // Wire up transcript events to the respawn controller
    watcher.on('transcript:complete', () => {
      const controller = server.respawnControllers.get(sessionId);
      if (controller) {
        controller.signalTranscriptComplete();
      }
      server.broadcast(SseEvent.TranscriptComplete, { sessionId, timestamp: Date.now() });
    });

    watcher.on('transcript:plan_mode', () => {
      const controller = server.respawnControllers.get(sessionId);
      if (controller) {
        controller.signalTranscriptPlanMode();
      }
      server.broadcast(SseEvent.TranscriptPlanMode, { sessionId, timestamp: Date.now() });
    });

    watcher.on('transcript:tool_start', (toolName: string) => {
      server.broadcast(SseEvent.TranscriptToolStart, { sessionId, toolName, timestamp: Date.now() });
    });

    watcher.on('transcript:tool_end', (toolName: string, isError: boolean) => {
      server.broadcast(SseEvent.TranscriptToolEnd, {
        sessionId,
        toolName,
        isError,
        timestamp: Date.now(),
      });
    });

    watcher.on('transcript:error', (error: Error) => {
      console.error(`[Transcript] Error for session ${sessionId}:`, error.message);
    });

    watcher.on('transcript:user_prompt', (text: string) => {
      void server.captureIntentPrompt(sessionId, text);
    });

    server.transcriptWatchers.set(sessionId, watcher);
  }

  // Start or update the watcher with the transcript path
  watcher.updatePath(transcriptPath);
}

/**
 * Read My Mind intent capture: fold one transcript user prompt into the
 * case's intent profile (docs/readmymind-plan.md). Opt-in via
 * `readMyMindEnabled` (default OFF) and claude-only; the mode gate is
 * belt-and-braces since only hook-fed sessions have a transcript watcher.
 */
export async function captureIntentPrompt(server: Host, sessionId: string, text: string): Promise<void> {
  const session = server.sessions.get(sessionId);
  // `mode === 'claude'` directly: the intent profile is fed from Claude's own
  // transcript, so this is a claude question, not a hooks-available one (which
  // `deepseek` now answers yes to).
  if (!session || session.mode !== 'claude') return;
  try {
    const settings = await server.readSettings();
    if (settings.readMyMindEnabled !== true) return;
    intentStore.recordPrompt(session.owner, session.workingDir, sessionId, text);
  } catch (err) {
    console.warn(`[IntentStore] Capture failed for session ${sessionId}:`, err);
  }
}

/**
 * Stop the transcript watcher for a session.
 */
export function stopTranscriptWatcher(server: Host, sessionId: string): void {
  const watcher = server.transcriptWatchers.get(sessionId);
  if (watcher) {
    watcher.removeAllListeners(); // Prevent memory leaks from attached listeners
    watcher.stop();
    server.transcriptWatchers.delete(sessionId);
  }
}

export async function setupSessionListeners(server: Host, session: Session): Promise<void> {
  // First keep-warm evaluation: publishes the effective opt-in for the Session Options
  // readout even before any cache report arrives.
  void server.keepWarmService.schedule(session.id);
  // Before every start of a NEW agent process the session asks this (a fresh pane, the
  // respawn of a dead one, a restart in place; never an attach to an agent that runs).
  // The model ConclaveHub runs on this Mac is the one endpoint with something to say: no agent
  // is started on it while its runtime is down or its model is not the one that was
  // installed. Every other session, and every other endpoint, is answered `undefined`.
  // Set on every call, above the idempotency return: it holds no state of its own.
  session.setLaunchGuard(async () => {
    const selection = session.customModel;
    if (!selection) return undefined;
    return getLocalModelService().launchRefusalMessage(selection.endpointId, selection.modelId);
  });
  // Idempotent: the wiring exit handler detaches ALL listeners on every PTY exit
  // (removeSessionListenerRefs), so the re-attach routes (/interactive,
  // /interactive-respawn, /shell) call this again to restore observability
  // (terminal SSE, error/exit broadcasts, the COD-118 respawnBreakerTripped
  // handler). Skip when the refs are still attached to avoid double-wiring.
  if (server.sessionListenerRefs.has(session.id)) return;

  // Create run summary tracker for this session
  const summaryTracker = new RunSummaryTracker(session.id, session.name);
  server.runSummaryTrackers.set(session.id, summaryTracker);
  summaryTracker.recordSessionStarted(session.mode, session.workingDir);

  // Set working directory for Ralph tracker to auto-load @fix_plan.md (not supported for external CLIs).
  // A remote session's workingDir is a path on the remote host, and the watcher reads and
  // fs.watch()es it on the LOCAL disk, so a remote session only records the path: the fix plan stays
  // authoritative as for a local session (keeping the output-based completion guessers off), and its
  // file is read over ssh only on an explicit import (fix-plan/read).
  // ⚠️ An ADOPTED session is skipped outright: Ralph is refused for one anyway, and its
  // `workingDir` is the neutral wrapper folder, not the foreign pane's work.
  if (!isExternalCliMode(session.mode) && !session.isAdopted) {
    if (session.remote) {
      session.ralphTracker.setRemoteWorkingDir(session.workingDir);
    } else {
      session.ralphTracker.setWorkingDir(session.workingDir);
    }
  }

  // Start watching for new images in this session's working directory (if enabled globally and per-session).
  // A remote session's workingDir is a path on the remote host, and the watcher watches it on the LOCAL
  // disk, so it is skipped there (the per-session and app-wide toggles skip it too). An ADOPTED session
  // is skipped for the same reason as the Ralph watcher above: nothing in its wrapper folder is the
  // foreign pane's work.
  if ((await server.isImageWatcherEnabled()) && session.imageWatcherEnabled && !session.remote && !session.isAdopted) {
    imageWatcher.watchSession(session.id, session.workingDir);
  }

  // Create and attach all listener handlers via dependency injection
  const listeners = createSessionListeners(session, buildSessionListenerDeps(server));
  server.sessionListenerRefs.set(session.id, listeners);
  attachSessionListeners(session, listeners);
}

/** Build the deps object for session listener wiring. */
export function buildSessionListenerDeps(server: Host) {
  return {
    broadcast: server.broadcast.bind(server),
    keepWarmSchedule: (id: string) => void server.keepWarmService.schedule(id),
    batchTerminalData: server.batchTerminalData.bind(server),
    batchTaskUpdate: server.batchTaskUpdate.bind(server),
    broadcastSessionStateDebounced: server.broadcastSessionStateDebounced.bind(server),
    sendPushNotifications: server.sendPushNotifications.bind(server),
    persistSessionState: server.persistSessionState.bind(server),
    getSessionStateWithRespawn: server.getSessionStateWithRespawn.bind(server),
    getRunSummaryTracker: (id: string) => server.runSummaryTrackers.get(id),
    stopTranscriptWatcher: server.stopTranscriptWatcher.bind(server),
    cleanupSessionBatches: (id: string) => server.sse.cleanupSessionBatches(id),
    cancelPersistDebounce: (id: string) => server.persistDeb.cancelKey(id),
    removeRunSummaryTracker: (id: string) => {
      const tracker = server.runSummaryTrackers.get(id);
      if (tracker) {
        tracker.recordSessionStopped();
        tracker.stop();
        server.runSummaryTrackers.delete(id);
      }
    },
    removeSessionListenerRefs: (id: string) => {
      const refs = server.sessionListenerRefs.get(id);
      const sess = server.sessions.get(id);
      if (refs && sess) {
        detachSessionListeners(sess, refs);
      }
      server.sessionListenerRefs.delete(id);
    },
    cleanupRespawnOnExit: (id: string) => {
      const controller = server.respawnControllers.get(id);
      if (controller) {
        controller.stop();
        controller.removeAllListeners();
        server.respawnControllers.delete(id);
      }
      const timerInfo = server.respawnTimers.get(id);
      if (timerInfo) {
        clearTimeout(timerInfo.timer);
        server.respawnTimers.delete(id);
      }
    },
    getStore: () => server.store,
    registerAttachment: (id: string, filePath: string, source: 'external' | 'codex-generated') =>
      server.registerAttachment(id, filePath, source),
    updateSessionName: (id: string, name: string) => server.mux.updateSessionName(id, name),
    // Opt-in: the first prompt lands in the tab name, mux-sessions.json, every
    // session:updated broadcast and /api/search, so it is a choice, not a default.
    isAutoNameEnabled: async () => (await server.readSettings()).autoNameSessions === true,
  };
}

/**
 * Register a terminal-requested external file as a live attachment and
 * broadcast it. Triggered by the session's `attachmentRequested` event
 * (conclavehub://attach magic links). Because terminal output is
 * attacker-influenceable (a prompt-injected session can print an arbitrary
 * `conclavehub://attach?path=` link), the scanned path is FORCE-confined to the
 * session workspace — passive magic links can't expose arbitrary host files.
 * Deliberate cross-workspace attachment goes through the explicit,
 * Origin-guarded `POST /attachments` route (and `conclavehub attach`, which POSTs
 * directly inside a managed session). Codex-mode `Saved to:` requests
 * (`source: 'codex-generated'`) instead go through
 * registerGeneratedArtifactAttachment, which stays force-confined unless the
 * realpath-resolved target is inside the workspace or a home-anchored
 * `~/.codex*` generated-artifact directory. Registration also enforces the
 * COD-53 blocklist as defense-in-depth.
 */
export async function registerAttachment(
  server: Host,
  sessionId: string,
  filePath: string,
  source: 'external' | 'codex-generated'
): Promise<void> {
  const session = server.sessions.get(sessionId);
  if (!session) return;
  // ⚠️ A link scanned from an adopted pane was printed by a process on another host or in a
  // container, while confinement here would be to this host's `/tmp`, the wrapper's folder.
  if (session.isAdopted) return;
  const event =
    source === 'codex-generated'
      ? await registerGeneratedArtifactAttachment({
          sessionId,
          filePath,
          sessionWorkingDir: session.workingDir,
          remote: session.remote,
        })
      : await registerExternalAttachment(sessionId, filePath, {
          sessionWorkingDir: session.workingDir,
          forceWorkspaceConfinement: true,
          remote: session.remote,
        });
  const record = attachmentRegistry.get(sessionId, event.attachmentId);
  if (record) {
    session.upsertAttachmentHistory(
      buildExternalAttachmentHistoryItem({
        sessionId,
        externalPath: record.filePath,
        fileName: record.fileName,
        extension: record.extension,
        size: record.size,
        mtimeMs: record.mtimeMs,
        timestamp: event.timestamp,
      })
    );
    server.persistSessionState(session);
  }
  server.broadcast(SseEvent.AttachmentDetected, event);
}

export function buildRespawnWiringDeps(server: Host): RespawnWiringDeps {
  return {
    broadcast: server.broadcast.bind(server),
    sendPushNotifications: server.sendPushNotifications.bind(server),
    persistSessionState: server.persistSessionState.bind(server),
    getSession: (id) => server.sessions.get(id),
    sessionExists: (id) => server.sessions.has(id),
    getRunSummaryTracker: (id) => server.runSummaryTrackers.get(id),
    getRespawnControllers: () => server.respawnControllers,
    getRespawnTimers: () => server.respawnTimers,
    getPendingRespawnStarts: () => server.pendingRespawnStarts,
    teamWatcher: server.teamWatcher,
    serverStartTime: server.serverStartTime,
    respawnRestoreGracePeriodMs: 2 * 60 * 1000,
    mux: server.mux,
  };
}

// Whether a Claude session installs ConclaveHub's hooks block into its workspace
// (synced `workspaceHooksEnabled` setting). Default ON — an absent key means a
// user who has never seen this setting, and OFF for them would mean no tab
// alerts, no Approvals Inbox and no respawn idle signals in every workspace
// ConclaveHub did not scaffold itself.
/**
 * Forward an interactive non-idle CLI prompt from a running delegated worker
 * to the workspace Lead so the Lead can answer routine prompts or escalate to
 * the human.
 */
export async function forwardWorkerPromptToLead(server: Host, item: ApprovalItem): Promise<void> {
  if (item.kind === 'idle' || !server.chatService) return;
  const task = await taskForWorker(item.sessionId).catch(() => undefined);
  if (!task) return;
  const ws = task.origin
    ? await getWorkspace(task.origin.workspace).catch(() => undefined)
    : await workspaceForCase(task.caseName).catch(() => undefined);
  if (!ws) return;
  if (item.answerInTerminal) {
    server.chatService.notifyWorkerTerminalPrompt(ws, item, task);
    return;
  }
  if (!ws.lead || ws.lead === task.to) return;
  server.chatService.notifyWorkerPrompt(ws, item, task);
}
