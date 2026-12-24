/**
 * @fileoverview Brings the sessions of the previous run back after a restart.
 */
import type { MuxSession } from '../../mux-interface.js';
import type { RemoteHost } from '../../types.js';
import { join } from 'node:path';
import { probeDir } from '../../agents/agent-store.js';
import { existsSync } from 'node:fs';
import { uptime as osUptime } from 'node:os';
import { looksLikeHostReboot, newestPersistedActivity, planRebootRestore } from '../../reboot-restore.js';
import { rebootRestoreRegistry } from '../reboot-restore-registry.js';
import { getDataDir } from '../../config/instance.js';
import { readRemoteHosts, rehydrateRemoteHostFields } from '../../remote-hosts.js';
import { Session, isExternalCliMode } from '../../session.js';
import type { SessionAttachmentHistoryItem, SessionState } from '../../types.js';
import { extractCompletionPhrase } from '../../ralph-config.js';
import type { CustomModelBookkeeping } from '../../types/session.js';
import { getLifecycleLog } from '../../session-lifecycle-log.js';
import { applyWorkspaceHooks } from '../../hooks-config.js';
import { agentInbox } from '../agent-inbox.js';
import { SseEvent } from '../sse-events.js';
import { resolveClaudeModeForUsername } from '../../user-store.js';
import { caseSessionSettled } from '../../case-rename.js';
import { STATS_COLLECTION_INTERVAL_MS } from '../../config/server-timing.js';
import type { WebServer } from '../server.js';

/** What this file reads and calls on the server. */
type Host = Pick<
  WebServer,
  | '_restoreCustomModel'
  | 'broadcast'
  | 'cleanupStaleSessions'
  | 'ensureHooksForRecoveredWorkspaces'
  | 'getClaudeModeConfig'
  | 'getWorkspaceHooksEnabled'
  | 'lastRecordedTokens'
  | 'mux'
  | 'noteRemoteReconnect'
  | 'persistSessionState'
  | 'respawnControllers'
  | 'restoreRespawnController'
  | 'sessions'
  | 'setupSessionListeners'
  | 'store'
  | 'tabLayouts'
>;

/**
 * Work out what a host reboot destroyed, and leave it on offer for the board.
 *
 * Runs inside `restoreMuxSessions()`, in the window after `reconcileSessions()`
 * has reported the dead sessions and before `finalizeRestoredState()` prunes
 * their records, so `state.json` is still the full picture here. That window is
 * the only place the plan can be built, which is why the boot pass builds it
 * even though nothing is rebuilt until a user clicks.
 *
 * Nothing is created here. The plan goes to `rebootRestoreRegistry`, the board
 * offers it as a banner, and `web/routes/reboot-restore-routes` rebuilds what
 * the user asks for. A wrong reboot guess therefore costs a line of text the
 * user dismisses, not N CLI processes nobody asked for.
 *
 * @returns how many sessions are on offer.
 */
export function planRebootRestoreOffer(server: Host, dead: string[], livePaneCount: number): number {
  if (dead.length === 0) return 0;

  const persisted = server.store.getSessions();
  if (
    !looksLikeHostReboot({
      livePaneCount,
      deadSessionCount: dead.length,
      uptimeSeconds: osUptime(),
      newestPersistedActivityAt: newestPersistedActivity(persisted),
      now: Date.now(),
    })
  ) {
    return 0;
  }

  const { restore, skipped } = planRebootRestore(
    dead.filter((id) => persisted[id]?.workingDir !== probeDir()),
    persisted,
    (workingDir) => existsSync(workingDir)
  );
  if (skipped.length > 0) {
    console.log(`[Server] Reboot restore is passing over ${skipped.length} dead session(s):`);
    for (const rejection of skipped) {
      console.log(`[Server]   ${rejection.sessionId}: ${rejection.reason}`);
    }
  }
  rebootRestoreRegistry.set(restore);
  if (restore.length > 0) {
    console.log(`[Server] Host reboot detected; offering ${restore.length} session(s) for restore`);
  }
  return restore.length;
}

export async function restoreMuxSessions(server: Host): Promise<boolean> {
  try {
    // Reconcile mux sessions to find which ones are still alive (also discovers unknown ones)
    const { alive, dead, discovered } = await server.mux.reconcileSessions();

    if (discovered.length > 0) {
      console.log(`[Server] Discovered ${discovered.length} unknown mux session(s)`);
    }

    // Build the reboot-restore offer HERE: `dead` is only known after
    // reconciliation, and the records it reads are pruned by
    // `cleanupStaleSessions()` as soon as `finalizeRestoredState()` runs.
    //
    // Guarded on its own, because this runs inside the try that decides whether
    // RECOVERY succeeded. A throw here would otherwise be caught below, report
    // restoration as failed, and block the stale cleanup and layout
    // reconciliation that follow — turning an optional convenience into a
    // failure of the thing it is supposed to help. An offer nobody gets is the
    // correct way for this to fail.
    try {
      planRebootRestoreOffer(server, dead, alive.length);
    } catch (err) {
      console.error('[Server] Building the reboot-restore offer failed; continuing recovery:', err);
    }

    if (alive.length > 0 || discovered.length > 0) {
      console.log(`[Server] Found ${alive.length + discovered.length} alive mux session(s) from previous run`);

      // For each alive mux session, create a Session object if it doesn't exist
      const muxSessions = server.mux.getSessions();
      // Host-level config lives in remote-hosts.json, not in the persisted session
      // snapshot, so refresh the fields that only exist there (see the helper).
      const remoteHostsById = new Map((await readRemoteHosts(getDataDir())).map((host) => [host.id, host]));
      for (const muxSession of muxSessions) {
        // A probe closes itself; one still here was cut off by the restart and nobody waits for it.
        if (muxSession.workingDir === probeDir()) {
          await server.mux.killSession(muxSession.sessionId);
          continue;
        }
        if (!server.sessions.has(muxSession.sessionId)) {
          await recoverSession(server, muxSession, remoteHostsById);
        }
      }

      // Sessions recovered from a previous run predate the create-path hook
      // install, and these are long-lived: by the time a server restart comes
      // round a session may be days old and has been running hook-blind the
      // whole time. Claude Code re-reads settings.local.json, so writing the
      // block now arms the RUNNING CLI, no session restart needed.
      await server.ensureHooksForRecoveredWorkspaces();

      // Start stats collection for mux sessions
      server.mux.startStatsCollection(STATS_COLLECTION_INTERVAL_MS);
    }

    // Start mouse mode sync (tmux only) — toggles mouse on/off based on pane count.
    // Mouse off = native xterm.js selection; mouse on = tmux pane clicking (split layouts).
    // Always start, even with no sessions — new sessions may be created later.
    if ('startMouseModeSync' in server.mux) {
      (server.mux as { startMouseModeSync: (ms?: number) => void }).startMouseModeSync();
    }

    // Mentari-Studio/conclavehub#446 — poll every pane for an exited agent. Always start,
    // even with no sessions, for the same reason as the two watchers around
    // it: sessions arrive later. Deliberately NOT folded into the stats
    // collector above, which the browser arms and disarms with the Monitor
    // panel and which boot skips entirely when nothing was recovered.
    if ('startPaneExitWatcher' in server.mux) {
      (server.mux as { startPaneExitWatcher: (ms?: number) => void }).startPaneExitWatcher();
    }

    // COD-108 — start the remote-session auto-reconnect watcher (tmux only).
    // Always-on (D3) with a `remoteAutoReconnect` kill-switch the watcher reads
    // each tick. Start even with no sessions — remote sessions may arrive later.
    if ('startRemoteReconnectWatcher' in server.mux) {
      (server.mux as { startRemoteReconnectWatcher: (ms?: number) => void }).startRemoteReconnectWatcher();
    }

    if (dead.length > 0) {
      console.log(`[Server] Cleaned up ${dead.length} dead mux session(s)`);
    }
    return true;
  } catch (err) {
    console.error('[Server] Failed to restore mux sessions:', err);
    return false;
  }
}

/** Recover one surviving mux session: object, saved settings, listeners, then attach. */
export async function recoverSession(
  server: Host,
  muxSession: MuxSession,
  remoteHostsById: Map<string, RemoteHost>
): Promise<void> {
  // Restore session settings from state.json (single source of truth)
  const { savedCustomModel, session, savedState } = await createRecoveredSession(server, muxSession, remoteHostsById);

  // Custom-model selection survives the restart. The tmux session still carries
  // the injected `setenv`s (that is what kept the pane on the endpoint across the
  // restart), but `_envOverrides` is rebuilt from a persist that deliberately
  // excludes them, so re-derive the values from the endpoint store and re-write
  // the isolated config dir; an endpoint that has since been deleted still gets
  // the bookkeeping restored, which is what a later clear needs to unset.
  if (savedCustomModel) {
    await server._restoreCustomModel(session, savedCustomModel);
  }

  // Update session name if it was a "Restored:" placeholder or doesn't match saved name
  if (savedState?.name && muxSession.name !== savedState.name) {
    server.mux.updateSessionName(muxSession.sessionId, savedState.name);
  }
  if (savedState) {
    applySavedSettings(server, savedState, session);
  }

  restoreFromFallbacks(server, session, muxSession);

  server.sessions.set(session.id, session);
  caseSessionSettled(session);
  await server.setupSessionListeners(session);

  // Auto-attach PTY to the surviving tmux session immediately.
  // This ensures ALL sessions resume capturing output right away,
  // not just the one the client happens to select first.
  try {
    await session.startInteractive();
    getLifecycleLog().log({
      event: 'recovered',
      sessionId: session.id,
      name: session.name,
    });
    console.log(`[Server] Restored and attached session ${session.id} from mux ${muxSession.muxName}`);
  } catch (attachErr) {
    console.error(`[Server] Failed to attach session ${session.id}, keeping as detached:`, attachErr);
    getLifecycleLog().log({
      event: 'recovered',
      sessionId: session.id,
      name: session.name,
    });
  }

  server.persistSessionState(session);
}

/** Build the Session object of a mux session that outlived the previous run. */
export async function createRecoveredSession(
  server: Host,
  muxSession: MuxSession,
  remoteHostsById: Map<string, RemoteHost>
) {
  const savedState = server.store.getSession(muxSession.sessionId);

  // Determine the correct session name (priority: savedState > muxSession > muxName)
  // This ensures renamed sessions keep their name after server restart
  const sessionName = savedState?.name || muxSession.name || muxSession.muxName;

  // Create a session object for this mux session
  // Owner round-trips like remote/docker: mux-sessions.json carries
  // MuxSession.owner, state.json carries SessionState.owner. Recovery must
  // re-resolve the permission mode with the RECOVERED owner or a reboot
  // would silently un-downgrade a non-granted user's restored session.
  const recoveredOwner = muxSession.owner ?? savedState?.owner;
  const recoveryClaudeModeConfig = await server.getClaudeModeConfig();
  const recoveryClaudeMode = {
    claudeMode: await resolveClaudeModeForUsername(recoveryClaudeModeConfig.claudeMode, recoveredOwner),
    allowedTools: recoveryClaudeModeConfig.allowedTools,
  };
  // Recover envOverrides from the internal __envOverrides field written by
  // session-manager (see updateSessionState). Cast to read the non-public field.
  // Note: a legacy CLAUDE_CODE_EFFORT_LEVEL entry is auto-migrated to `effort`
  // by the Session constructor (env var would hard-lock /effort switching).
  const savedEnvOverrides = (savedState as { __envOverrides?: Record<string, string> })?.__envOverrides;
  const savedCustomModel = (savedState as { __customModel?: CustomModelBookkeeping })?.__customModel;
  // Prefer the private (externalPath-bearing) history; fall back to the
  // sanitized public copy for sessions persisted before that split.
  const savedAttachmentHistory =
    (savedState as { __attachmentHistory?: SessionAttachmentHistoryItem[] })?.__attachmentHistory ??
    savedState?.attachmentHistory;
  const session = new Session({
    id: muxSession.sessionId, // Preserve the original session ID
    workingDir: muxSession.workingDir,
    mode: muxSession.mode,
    name: sessionName,
    nameSource: savedState?.nameSource,
    // When the session FIRST started, not when this server booted.
    // Without it every recovered session was restamped `Date.now()` on
    // each restart, so a week-old pane read as "created 2m ago" on the
    // home screens (and sorted as the newest thing in the unified list).
    // mux-sessions.json carries the tmux session's own birth time.
    createdAt: muxSession.createdAt || savedState?.createdAt,
    mux: server.mux,
    useMux: true,
    muxSession: muxSession, // Pass the existing session so startInteractive() can attach to it
    claudeMode: recoveryClaudeMode.claudeMode,
    allowedTools: recoveryClaudeMode.allowedTools,
    openCodeConfig: muxSession.mode === 'opencode' ? savedState?.openCodeConfig : undefined,
    codexConfig: muxSession.mode === 'codex' ? savedState?.codexConfig : undefined,
    geminiConfig: muxSession.mode === 'gemini' ? savedState?.geminiConfig : undefined,
    antigravityConfig: muxSession.mode === 'antigravity' ? savedState?.antigravityConfig : undefined,
    piConfig: muxSession.mode === 'pi' ? savedState?.piConfig : undefined,
    grokConfig: muxSession.mode === 'grok' ? savedState?.grokConfig : undefined,
    copilotConfig: muxSession.mode === 'copilot' ? savedState?.copilotConfig : undefined,
    jcodeConfig: muxSession.mode === 'jcode' ? savedState?.jcodeConfig : undefined,
    deepSeekConfig: muxSession.mode === 'deepseek' ? savedState?.deepSeekConfig : undefined,
    ompConfig: muxSession.mode === 'omp' ? savedState?.ompConfig : undefined,
    envOverrides: savedEnvOverrides,
    effort: savedState?.effort,
    model: savedState?.model,
    advisorModel: savedState?.advisorModel,
    attachmentHistory: savedAttachmentHistory,
    // The pane's last Enter. Without it the response viewer would show
    // the launch conversation until the user types again, even though
    // the re-attached CLI is on a post-`/clear` one.
    lastSubmitAt: savedState?.lastSubmitAt,
    // The keep-warm choice and its cap's clock; with the restored `promptCache`
    // below, a future `expiresAt` re-arms the timer once the pane is attached.
    lastRealPromptAt: savedState?.lastRealPromptAt,
    keepWarmEnabled: savedState?.keepWarmEnabled,
    // The session's own fetch switch and interval, carried over rather than reset to the app default:
    // the choice is the user's and outlives the run that made it. The scheduler reads them fresh
    // on its next tick, so a restored session is back on its own schedule without a restart.
    gitFetchEnabled: savedState?.gitFetchEnabled,
    gitFetchIntervalSeconds: savedState?.gitFetchIntervalSeconds,
    // Conversations this pane provably owned, oldest first. Its tail is
    // the conversation the CLI was on when the server stopped, which is
    // what a re-attach must point the viewer at instead of the launch id.
    claudeSessionChain: savedState?.claudeSessionChain,
    // What the previous run last observed of this pane's agent. Carried
    // over so the first persist after boot does not blank a record that
    // says the agent exited; the attach below drops it, and the
    // pane-exit watcher's own tick replaces it with a first-hand
    // reading (not the stats collector — see `startPaneExitWatcher`).
    paneExit: savedState?.paneExit,
    // The model the CLI last reported (statusline or its own footer), so a
    // tile header keeps naming it until the next report; an idle claude
    // session re-renders its statusline only on its next turn.
    displayModel: savedState?.displayModel,
    // The last prompt-cache report, restored for the same reason: an idle claude
    // session re-renders its statusline only on its next turn, so without this the
    // Session Options readout would read "not reported yet" after every restart. The
    // readout is time-aware, so a value past its expiry shows as cold, not stale-warm.
    promptCache: savedState?.promptCache,
    // A record rebuilt from the socket has no provenance, so its
    // apparent locality is a guess (see `MuxSession.discovered`).
    discoveredMuxSession: muxSession.discovered,
    // The pane's last output, previous run's value. Without it every
    // restart restamped all sessions "now" (constructor + the attach
    // repaint within the same second), flattening the home screens'
    // most-recently-quiet ordering to tab order after each deploy.
    lastActivityAt: savedState?.lastActivityAt,
    // Remote SSH metadata must round-trip on recovery: without it the
    // attach cwd falls back to the (nonexistent-locally) remote path and
    // respawn rebuilds a LOCAL command, breaking the pane and silently
    // erasing `remote` from state.json on the next persist. mux-sessions.json
    // round-trips MuxSession.remote; state.json carries SessionState.remote.
    // Host-level fields are refreshed from remote-hosts.json on top, or a
    // field added to the host config after launch would never arrive.
    remote: rehydrateRemoteHostFields(muxSession.remote ?? savedState?.remote, remoteHostsById),
    // Docker metadata round-trips the same way (mux-sessions.json carries
    // MuxSession.docker; state.json carries SessionState.docker), so recovery
    // rebuilds the `docker exec` launch instead of a broken local command.
    docker: muxSession.docker ?? savedState?.docker,
    // Adoption metadata round-trips for the same reason remote/docker do,
    // and one more: it is the ONLY thing that marks this session as
    // wrapping a process ConclaveHub never launched. Dropping it on recovery
    // silently re-enabled respawn, Ralph and hook-backed waits against
    // someone else's live tmux session after every server restart:
    // measured, not hypothetical. The mux record is preferred because it
    // is what `killSession`'s detach-not-kill guard already reads.
    adopt: muxSession.adopt ?? savedState?.adopt,
    owner: recoveredOwner,
    // Tab lineage survives a restart. It is only decoration, so a parent
    // that did NOT come back is harmless: the frontend draws an edge only
    // when both tabs are on screen.
    parentSessionId: savedState?.parentSessionId,
  });
  return { savedCustomModel, session, savedState };
}

/** Give a recovered session the settings of its saved record. */
export function applySavedSettings(server: Host, savedState: SessionState, session: Session): void {
  // Auto-compact
  if (savedState.autoCompactEnabled !== undefined || savedState.autoCompactThreshold !== undefined) {
    session.setAutoCompact(
      savedState.autoCompactEnabled ?? false,
      savedState.autoCompactThreshold,
      savedState.autoCompactPrompt
    );
  }
  // Auto-clear
  if (savedState.autoClearEnabled !== undefined || savedState.autoClearThreshold !== undefined) {
    session.setAutoClear(savedState.autoClearEnabled ?? false, savedState.autoClearThreshold);
  }
  // Auto-resume on usage limit (re-arms a pending schedule; an
  // overdue one fires shortly after boot — the limit footer won't
  // reprint on its own, so the pause would otherwise stall)
  if (savedState.autoResumeEnabled) {
    session.restoreAutoResume(true, savedState.autoResumeAt);
  }
  // Token tracking
  if (
    savedState.inputTokens !== undefined ||
    savedState.outputTokens !== undefined ||
    savedState.totalCost !== undefined
  ) {
    session.restoreTokens(savedState.inputTokens ?? 0, savedState.outputTokens ?? 0, savedState.totalCost ?? 0);
    // Initialize lastRecordedTokens to prevent re-counting restored tokens as new daily usage
    server.lastRecordedTokens.set(session.id, {
      input: savedState.inputTokens ?? 0,
      output: savedState.outputTokens ?? 0,
    });
    const totalTokens = (savedState.inputTokens ?? 0) + (savedState.outputTokens ?? 0);
    if (totalTokens > 0) {
      console.log(
        `[Server] Restored tokens for session ${session.id}: ${totalTokens} tokens, $${(savedState.totalCost ?? 0).toFixed(4)}`
      );
    }
  }
  // Ralph / Todo tracker (not supported for external-CLI sessions)
  if (!isExternalCliMode(session.mode)) {
    if (savedState.ralphAutoEnableDisabled) {
      session.ralphTracker.disableAutoEnable();
      console.log(`[Server] Restored Ralph auto-enable disabled for session ${session.id}`);
    } else if (savedState.ralphEnabled) {
      // If Ralph was enabled and not explicitly disabled, allow re-enabling on restart
      session.ralphTracker.enableAutoEnable();
    }
    if (savedState.ralphEnabled) {
      session.ralphTracker.enable();
      if (savedState.ralphCompletionPhrase) {
        session.ralphTracker.startLoop(savedState.ralphCompletionPhrase);
      }
      console.log(
        `[Server] Restored Ralph tracker for session ${session.id} (phrase: ${savedState.ralphCompletionPhrase || 'none'})`
      );
    }
  }
  // Nice priority config
  if (savedState.niceEnabled !== undefined) {
    session.setNice({
      enabled: savedState.niceEnabled,
      niceValue: savedState.niceValue,
    });
  }
  // Flicker filter (frontend-applied but persisted)
  if (savedState.flickerFilterEnabled !== undefined) {
    session.flickerFilterEnabled = savedState.flickerFilterEnabled;
  }
  // Tab colour, pin and the image watcher are user-set and persisted like the settings
  // above, but this path never read them back: after a restart every surviving pane came
  // back uncoloured and unpinned with its image watcher off, and the next persist
  // overwrote the saved values. `reapplyPersistedSessionState()` (the reboot-restore
  // path) already restores all three. The watcher flag has to be set before
  // `setupSessionListeners()` below, which reads it to decide whether to start one.
  if (savedState.color) session.setColor(savedState.color);
  if (savedState.pinned) session.restorePin(true, savedState.pinnedAt);
  if (savedState.imageWatcherEnabled !== undefined) {
    session.imageWatcherEnabled = savedState.imageWatcherEnabled;
  }
  // Respawn controller (not supported for external-CLI sessions)
  if (!isExternalCliMode(session.mode) && savedState.respawnEnabled && savedState.respawnConfig) {
    try {
      server.restoreRespawnController(session, savedState.respawnConfig, 'state.json');
    } catch (err) {
      console.error(`[Server] Failed to restore respawn for session ${session.id}:`, err);
    }
  }
}

/** Respawn and Ralph state from the older stores, when the saved record has none. */
export function restoreFromFallbacks(server: Host, session: Session, muxSession: MuxSession): void {
  // Fallback: restore respawn from mux-sessions.json if state.json didn't have it (not supported for external CLIs)
  if (
    !isExternalCliMode(session.mode) &&
    !server.respawnControllers.has(session.id) &&
    muxSession.respawnConfig?.enabled
  ) {
    try {
      server.restoreRespawnController(session, muxSession.respawnConfig, 'mux-sessions.json');
    } catch (err) {
      console.error(`[Server] Failed to restore respawn from mux-sessions.json for session ${session.id}:`, err);
    }
  }

  // Fallback: restore Ralph state from state-inner.json if not already set and not explicitly disabled
  // Ralph tracker is not supported for external-CLI sessions
  if (!isExternalCliMode(session.mode) && !session.ralphTracker.enabled && !session.ralphTracker.autoEnableDisabled) {
    const ralphState = server.store.getRalphState(muxSession.sessionId);
    if (ralphState?.loop?.enabled) {
      session.ralphTracker.restoreState(ralphState.loop, ralphState.todos);
      console.log(`[Server] Restored Ralph state from inner store for session ${session.id}`);
    }
  }

  // Fallback: auto-detect completion phrase from CLAUDE.md (not supported for external CLIs)
  if (
    !isExternalCliMode(session.mode) &&
    session.ralphTracker.enabled &&
    !session.ralphTracker.loopState.completionPhrase
  ) {
    const claudeMdPath = join(session.workingDir, 'CLAUDE.md');
    const completionPhrase = extractCompletionPhrase(claudeMdPath);
    if (completionPhrase) {
      session.ralphTracker.startLoop(completionPhrase);
      console.log(`[Server] Auto-detected completion phrase for session ${session.id}: ${completionPhrase}`);
    }
  }
}

/** Unlock destructive reconciliation only after mux restoration fully succeeds. */
export async function finalizeRestoredState(server: Host, restored: boolean): Promise<void> {
  if (!restored) {
    server.tabLayouts.markRestorationFailed();
    return;
  }
  server.tabLayouts.markRestorationComplete();
  await server.cleanupStaleSessions();
  await server.tabLayouts.reconcileAfterRestoration();
  // Same gate as the tab layouts: only a restore that succeeded may decide which
  // inboxes are orphans. A failed one returns above and leaves every message alone.
  // Kept: live sessions plus every record state.json still holds (a session that
  // was not re-adopted this boot but is kept for recovery keeps its mail), plus the
  // sessions on the reboot-restore offer. `cleanupStaleSessions()` above has already
  // pruned their records, and a rebuild reuses the old id, so without them a restored
  // session would come back to an empty inbox. The 12 h TTL bounds what is never rebuilt.
  const keep = new Set([
    ...server.sessions.keys(),
    ...Object.keys(server.store.getSessions()),
    ...rebootRestoreRegistry.list(() => true).map((entry) => entry.sessionId),
  ]);
  const pruned = agentInbox.pruneExcept(keep);
  if (pruned > 0) console.log(`[AgentInbox] dropped ${pruned} inbox(es) of sessions that did not come back`);
}

/**
 * Install ConclaveHub's hooks into the workspaces of the sessions just recovered.
 *
 * Deduped by workspace, because sessions in one repo share a single
 * `.claude/settings.local.json` and the write is otherwise repeated per tab.
 * Claude mode only (nothing else reads `.claude` hooks), never for remote
 * sessions (their `workingDir` is a path on ANOTHER host, so writing it here
 * would scaffold a stray directory locally), and never for a docker case that
 * opted out of hooks.
 *
 * Failures are swallowed per workspace: `ensureConclaveHubHooks` already refuses
 * unsafe targets with a warning, and a workspace we cannot write to must not
 * stop the rest of recovery.
 *
 * Skipped entirely when `workspaceHooksEnabled` is OFF: that setting exists so a
 * user can keep ConclaveHub out of their repos, and a boot-time sweep is the last
 * place that should ignore it.
 *
 * A workspace that no longer EXISTS is skipped by applyWorkspaceHooks: a tmux
 * session can outlive its deleted repo, and `ensureConclaveHubHooks` mkdir -p's, so
 * the sweep used to resurrect the directory as an empty tree holding only
 * `.claude/settings.local.json`.
 */
export async function ensureHooksForRecoveredWorkspaces(server: Host): Promise<void> {
  if (!(await server.getWorkspaceHooksEnabled())) return;
  const workspaces = new Set<string>();
  for (const session of server.sessions.values()) {
    if (session.mode !== 'claude' || session.remote) continue;
    // ⚠️ An ADOPTED session is not caught by the `remote` check above: its
    // connection facts live on `adopt.remote` / `adopt.docker`, so a session
    // wrapping someone's in-container or over-ssh claude looks local here.
    // Its workspace was never ConclaveHub's to begin with, so installing hooks
    // there writes `.claude/settings.local.json` into the human's own repo,
    // on EVERY restart, since this sweep runs from boot recovery.
    if (session.isAdopted) continue;
    if (session.docker && !session.docker.hooksEnabled) continue;
    if (session.workingDir) workspaces.add(session.workingDir);
  }
  for (const workspace of workspaces) {
    // install=true: the setting was already resolved ON above for the whole batch
    // (OFF skips the sweep wholesale, keeping its documented semantics).
    await applyWorkspaceHooks(workspace, true);
  }
}

/**
 * COD-108 — handle a `remoteSessionDropped` emit from the watcher: reattach
 * the dropped remote session and report the outcome back to the watcher so it
 * can reset/advance its backoff. Re-running the idempotent remote command
 * REATTACHES the durable remote tmux session (does NOT recreate it).
 */
export async function handleRemoteSessionDropped(server: Host, sessionId: string): Promise<void> {
  const session = server.sessions.get(sessionId);
  // No live Session object (e.g. detached/restored-but-not-attached) — nothing
  // to drive the reattach; report failure so the watcher backs off and retries.
  if (!session) {
    server.noteRemoteReconnect(sessionId, false);
    return;
  }
  let ok = false;
  try {
    ok = await session.reattachRemote();
  } catch (err) {
    console.error(`[Server] Remote reattach failed for ${sessionId}:`, err);
    ok = false;
  }
  server.noteRemoteReconnect(sessionId, ok);
  if (ok) {
    server.persistSessionState(session);
    server.broadcast(SseEvent.RemoteSessionReconnected, { sessionId });
  }
}

/** Forward a reattach outcome to the TmuxManager watcher (resets/clears backoff). */
export function noteRemoteReconnect(server: Host, sessionId: string, success: boolean): void {
  if ('noteRemoteReconnect' in server.mux) {
    (server.mux as { noteRemoteReconnect: (id: string, ok: boolean) => void }).noteRemoteReconnect(sessionId, success);
  }
}
