/**
 * @fileoverview Writes session records and gives them back to a rebuilt session.
 */
import { getDataDir } from '../../config/instance.js';
import { Session } from '../../session.js';
import type { SessionState } from '../../types.js';
import { getCli } from '../../config/cli-registry/registry.js';
import { readCustomModelHosts, resolveCustomModelContextLength } from '../../custom-model-hosts.js';
import { applyCustomModelInjection, type AppliedCustomModel } from '../../custom-model-injection-apply.js';
import type { CustomModelBookkeeping } from '../../types/session.js';
import { getLifecycleLog } from '../../session-lifecycle-log.js';
import { clampEnvOverridesForOwner } from '../../session-env-clamp.js';
import { guardSessionConfigDirHome } from '../routes/session-routes.js';
import { getErrorMessage } from '../../types.js';
import type { WebServer } from '../server.js';

/** What this file reads and calls on the server. */
type Host = Pick<
  WebServer,
  | '_persistSessionStateNow'
  | '_rebuildCustomModelEnv'
  | '_restoreCustomModel'
  | 'editHistorySync'
  | 'forgetEditHistory'
  | 'lastRecordedTokens'
  | 'persistDeb'
  | 'respawnControllers'
  | 'respawnTimers'
  | 'sessions'
  | 'store'
  | 'tabLayouts'
>;

/** Debounced wrapper — coalesces rapid persistSessionState calls per session */
export function persistSessionState(server: Host, session: Session): void {
  server.persistDeb.schedule(session.id, () => {
    // Session may have been removed during debounce
    if (server.sessions.has(session.id)) {
      server._persistSessionStateNow(session);
    }
  });
}

/**
 * Recovery half of Custom Model Endpoint Profiles: the env values a selection injects
 * are never persisted (they carry the API key), so they are computed again from the
 * endpoint store, through the SAME apply path the route uses. Undefined when the
 * endpoint is gone or the CLI is unregistered: the bookkeeping is still restored so
 * the selection can be cleared, and the pane keeps running on tmux's retained env.
 */
export async function rebuildCustomModelEnv(
  session: Session,
  saved: CustomModelBookkeeping,
  ownEnv: Record<string, string> = {}
): Promise<AppliedCustomModel | undefined> {
  const entry = getCli(session.mode);
  if (!entry) return undefined;
  const endpoint = (await readCustomModelHosts(getDataDir())).find((h) => h.id === saved.endpointId);
  if (!endpoint) {
    console.warn(`[WebServer] custom-model endpoint ${saved.endpointId} no longer exists; selection kept for clearing`);
    return undefined;
  }
  try {
    // Boot recovery omits `workingDir` (no reason to re-answer a trust dialog that already
    // fired once). The real-home lookup reads the record's own values, since the session's
    // overrides hold what the previous run injected. `linkRealHomeEntry()` keeps what is
    // there, so this only decides an entry that is missing, which an own home skips when it
    // does not hold one. With no own home, or one that does not answer (probed under the
    // bulk cap, this walks every saved session), a missing entry links from the SERVER's
    // `DSH_HOME` or `CLAUDE_CONFIG_DIR`, or their defaults (~/.dsh, ~/.claude).
    return applyCustomModelInjection(
      entry,
      endpoint,
      saved.modelId,
      session.id,
      resolveCustomModelContextLength(endpoint, saved.modelId),
      undefined,
      await guardSessionConfigDirHome(entry, (envVar) => ownEnv[envVar], {})
    );
  } catch (err) {
    console.warn('[WebServer] Failed to rebuild custom-model env on recovery:', err);
    return undefined;
  }
}

/**
 * Restore one persisted custom-model selection (both boot-recovery paths). The rebuilt
 * bookkeeping must come from the CURRENT recipe, not from the saved record: this is the
 * first feature where a shipped recipe changed KIND (deepseek: env redirect -> per-session
 * patch home), so a selection saved by an old build restores with e.g. no `configDir`
 * while the new recipe writes one, and clearing it later could then never delete the
 * generated dir. `envKeys` is the UNION of saved and applied keys: the tmux session may
 * still carry `setenv`s from both, and a clear has to unset every one.
 *
 * `ownEnv` is always passed, empty for a record saved before it existed: `_envOverrides`
 * holds what the previous run injected, and only this record says what was the session's
 * own. It meets the owner's grant again, like every other env override rebuilt from disk.
 */
export async function restoreCustomModel(server: Host, session: Session, saved: CustomModelBookkeeping): Promise<void> {
  const ownEnv = (await clampEnvOverridesForOwner(session.owner, saved.ownEnv)) ?? {};
  const applied = await server._rebuildCustomModelEnv(session, saved, ownEnv);
  if (!applied) {
    // Endpoint gone or CLI unregistered: restore the bookkeeping exactly as saved, which
    // is what a later clear needs.
    session.setCustomModel({ ...saved, ownEnv });
    return;
  }
  session.setCustomModel(
    {
      ...saved,
      ownEnv,
      homeEnvVar: applied.homeEnvVar ?? saved.homeEnvVar,
      // Prefer the current recipe's dir; keep the saved one when the recipe writes none,
      // so a clear can still delete a directory an older recipe created.
      configDir: applied.configDir ?? saved.configDir,
      launchModel: applied.launchModel,
      envKeys: [...new Set([...saved.envKeys, ...applied.envKeys])],
    },
    applied.envOverrides
  );
}

/** Persists full session state including respawn config to state.json */
export function persistSessionStateNow(server: Host, session: Session): void {
  // See session-manager.updateSessionState: __envOverrides is an internal disk-only
  // field kept off SessionState to avoid leaking via API broadcasts.
  const base = session.toState();
  const envOverrides = session.getEnvOverridesForPersist();
  // __attachmentHistory keeps the private (externalPath-bearing) history on disk,
  // separate from the sanitized public attachmentHistory in toState().
  const attachmentHistory = session.getAttachmentHistoryForPersist();
  // __customModel keeps the selection's bookkeeping (injected env KEYS, config dir, launch
  // model, the session's own home path; never an injected value or any other own value)
  // so recovery can restore and later clear it.
  const customModel = session.getCustomModelForPersist();
  const state = {
    ...base,
    ...(envOverrides ? { __envOverrides: envOverrides } : {}),
    ...(attachmentHistory ? { __attachmentHistory: attachmentHistory } : {}),
    ...(customModel ? { __customModel: customModel } : {}),
  } as SessionState;
  const controller = server.respawnControllers.get(session.id);
  if (controller) {
    const config = controller.getConfig();
    const timerInfo = server.respawnTimers.get(session.id);
    const durationMinutes = timerInfo ? Math.round((timerInfo.endAt - timerInfo.startedAt) / 60000) : undefined;
    state.respawnConfig = { ...config, durationMinutes };
    // Use config.enabled instead of controller.state - this way the respawn
    // will be restored on server restart even if it was temporarily stopped
    // due to errors. Intentional stops via /respawn/stop call clearRespawnConfig().
    state.respawnEnabled = config.enabled;
  } else {
    // Don't overwrite respawnConfig if it exists in state - preserve it for restart
    const existingState = server.store.getSession(session.id);
    if (existingState?.respawnConfig) {
      state.respawnConfig = existingState.respawnConfig;
      state.respawnEnabled = existingState.respawnConfig.enabled ?? false;
    } else {
      state.respawnEnabled = false;
    }
  }
  server.store.setSession(session.id, state);
}

/**
 * Cleans up stale sessions from state file that don't have active sessions.
 * Called on startup and can be called via API endpoint.
 * @returns Number of sessions cleaned up
 */
export async function cleanupStaleSessions(server: Host): Promise<number> {
  const activeSessionIds = new Set(server.sessions.keys());
  const result = await server.tabLayouts.runStaleSessionCleanup(activeSessionIds, (ids) =>
    server.store.cleanupSessionsByIds(ids)
  );
  const lifecycleLog = getLifecycleLog();
  for (const s of result.cleaned) {
    lifecycleLog.log({ event: 'stale_cleaned', sessionId: s.id, name: s.name });
    server.forgetEditHistory(s.id);
  }
  // History files no session owns (a crash between removing a record and deleting its file).
  const exists = (id: string) => server.sessions.has(id) || !!server.store.getSession(id);
  await server.editHistorySync.sweep(exists).catch((err) => {
    console.warn('[EditHistory] Sweeping orphaned histories failed:', getErrorMessage(err));
  });
  return result.count;
}

/**
 * Delete a session's edit history (diffs can hold secrets) once its record is gone: deleted
 * live (`cleanupSession`), deleted as a record only (DELETE route), or cleaned as stale
 * (startup, `POST /api/cleanup-state`).
 */
export function forgetEditHistory(server: Host, sessionId: string): void {
  void server.editHistorySync.remove(sessionId).catch((err) => {
    console.warn(`[EditHistory] Removing history of ${sessionId} failed:`, getErrorMessage(err));
  });
}

/**
 * Re-apply the persisted state that a `Session` constructor does not take.
 *
 * The reboot-restore route builds a session from a record rather than
 * attaching to a surviving pane, so everything the constructor has no
 * parameter for starts at its default. Persisting such a session writes
 * `toState()` wholesale, which would REPLACE the record with the reduced
 * version — and for a pinned session that is worse than losing a setting,
 * because `cleanupSessionsByIds()` keeps a record only while it is pinned, so
 * dropping the pin hands the record to the next stale sweep.
 *
 * Split in two phases because the two halves have opposite timing needs:
 *
 * - `before-spawn` shapes the pane itself, so it has to land before the CLI
 *   process starts, and before `setupSessionListeners()`, which reads the
 *   image-watcher flag. The custom-model selection is an environment injection
 *   and the nice priority is applied to the spawn.
 * - `after-spawn` is the session's own accumulated history. It must NOT land
 *   on a session whose pane failed to start: the totals would then belong to a
 *   session that never ran, and any later cleanup would add them to the
 *   lifetime figures a second time.
 *
 * Respawn and Ralph are deliberately NOT re-armed: a machine that just came up
 * is the worst moment to turn an autonomous run loose, and the user re-arms
 * what they want. Ralph's loop CONFIGURATION does not survive either, because
 * `toState()` reads `ralphEnabled` and the completion phrase off a live
 * tracker, and there is no way to hold them without arming the loop.
 */
export async function reapplyPersistedSessionState(
  server: Host,
  session: Session,
  saved: SessionState,
  phase: 'before-spawn' | 'after-spawn',
  options?: { rearmAutoResumeSchedule?: boolean }
): Promise<void> {
  if (phase === 'before-spawn') {
    // The custom-model env has to be rebuilt from the endpoint store: the persist
    // deliberately keeps the injected VALUES out of state.json, so only the
    // bookkeeping survives a restart and the values are re-derived here.
    const savedCustomModel = (saved as { __customModel?: CustomModelBookkeeping }).__customModel;
    if (savedCustomModel) {
      await server._restoreCustomModel(session, savedCustomModel);
    }
    if (saved.niceEnabled !== undefined || saved.niceValue !== undefined) {
      session.setNice({ enabled: saved.niceEnabled, niceValue: saved.niceValue });
    }
    // `setupSessionListeners()` READS this flag to decide whether to start the
    // watcher, so setting it later would leave the session reporting the feature
    // as on with nothing watching.
    if (saved.imageWatcherEnabled !== undefined) session.imageWatcherEnabled = saved.imageWatcherEnabled;
    return;
  }

  if (saved.pinned) session.restorePin(true, saved.pinnedAt);
  if (saved.autoCompactEnabled !== undefined || saved.autoCompactThreshold !== undefined) {
    session.setAutoCompact(saved.autoCompactEnabled ?? false, saved.autoCompactThreshold, saved.autoCompactPrompt);
  }
  if (saved.autoClearEnabled !== undefined || saved.autoClearThreshold !== undefined) {
    session.setAutoClear(saved.autoClearEnabled ?? false, saved.autoClearThreshold);
  }
  if (saved.gitFetchEnabled !== undefined || saved.gitFetchIntervalSeconds !== undefined) {
    session.setGitFetchSettings(saved.gitFetchEnabled, saved.gitFetchIntervalSeconds);
  }
  if (saved.autoResumeEnabled) {
    // The stamp is re-armed by default, because a ConclaveHub restart leaves the
    // limit footer un-reprinted and dropping it there would strand the pause.
    // A reboot restore opts out: that stamp predates the reboot, the pane is
    // new, and honouring it means every session the user restored types
    // `continue` into itself about a minute later, unattended. The setting
    // itself stays on either way, so it re-arms on the next limit message.
    const rearm = options?.rearmAutoResumeSchedule !== false;
    session.restoreAutoResume(true, rearm ? saved.autoResumeAt : undefined);
  }
  if (saved.inputTokens !== undefined || saved.outputTokens !== undefined || saved.totalCost !== undefined) {
    session.restoreTokens(saved.inputTokens ?? 0, saved.outputTokens ?? 0, saved.totalCost ?? 0);
    // Seed the daily-usage baseline, or the restored totals are counted again as new usage.
    server.lastRecordedTokens.set(session.id, {
      input: saved.inputTokens ?? 0,
      output: saved.outputTokens ?? 0,
    });
  }
  if (saved.color) session.setColor(saved.color);
  if (saved.flickerFilterEnabled !== undefined) session.flickerFilterEnabled = saved.flickerFilterEnabled;
}
