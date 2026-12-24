/**
 * @fileoverview Lends the keep-warm and git-fetch services the facts they need about sessions.
 */
import { Session } from '../../session.js';
import { getCli } from '../../config/cli-registry/registry.js';
import { readGitFetchSettings, readKeepWarmSettingsOrThrow } from '../../hooks-config.js';
import { sessionWaits } from '../session-wait-registry.js';
import { approvalInbox } from '../approval-inbox.js';
import { PromptCacheKeepWarmService } from '../../prompt-cache-keepwarm.js';
import { fetchWorkspaceOnce } from '../../git-fetch.js';
import { GitFetchScheduler } from '../../git-fetch-scheduler.js';
import { probePathKind } from '../../utils/bounded-path-probe.js';
import { defaultDockerWorkspaces } from '../routes/git-status-routes.js';
import { composerIsEmpty, plainFrame } from '../../session-submit-verifier.js';
import { detectUsageLimitPause } from '../../usage-limit-patterns.js';
import { SseEvent } from '../sse-events.js';
import type { WebServer } from '../server.js';

type Host = Pick<
  WebServer,
  'broadcast' | 'getSessionStateWithRespawn' | 'mux' | 'persistSessionState' | 'respawnControllers' | 'sessions'
>;

// Prompt-cache keep-warm (prompt-cache-keepwarm.ts): the rulebook and timers live in the
// service; the server only lends it the facts a decision needs. A field initializer, not a
// setupRoutes() step: cleanup and listener wiring reach it on servers that never set up routes
// (the pane-exit and discard tests build a bare WebServer), and every port reads `this.*` lazily.
export function createKeepWarmService(server: Host): PromptCacheKeepWarmService {
  return new PromptCacheKeepWarmService({
    getSession: (id) => server.sessions.get(id),
    sessionIds: () => server.sessions.keys(),
    readSettings: readKeepWarmSettingsOrThrow,
    isAutomationActive: (id) => {
      const session = server.sessions.get(id);
      if (!session) return true;
      return (
        (server.respawnControllers.get(id)?.isRunning ?? false) ||
        session.ralphTracker.loopState.active ||
        session.currentTaskId !== null ||
        sessionWaits.signalWaiterCount(id) > 0
      );
    },
    hasPendingApproval: (id) =>
      approvalInbox.listPending().some((item) => item.sessionId === id && item.kind !== 'idle'),
    readPane: (view) => {
      const session = view as Session;
      const muxName = session.muxName;
      // `capture-pane -p -e`: the visible frame with its styles, which is how `composerIsEmpty()`
      // tells Claude Code's faint prompt suggestion from a typed draft.
      const text = muxName ? (server.mux.capturePaneText?.(muxName, undefined, { styles: true }) ?? null) : null;
      if (!text) return { composerEmpty: null, limitShown: false };
      const limit = detectUsageLimitPause(plainFrame(text));
      return {
        composerEmpty: composerIsEmpty(text, getCli(session.mode)?.capabilities.workDetect?.promptGlyph ?? '') ?? null,
        limitShown: limit !== null && limit.resetAt > Date.now(),
      };
    },
    publish: (id, status) => {
      const session = server.sessions.get(id);
      if (!session?.setKeepWarmStatus(status)) return;
      server.broadcast(SseEvent.SessionKeepWarm, { sessionId: id, ...status });
      // Change-only, so one line per transition names whichever guard holds it now.
      if (status.state !== 'off' || status.reason !== 'off') {
        console.log(`[KeepWarm] ${id.slice(0, 8)}: ${status.state}${status.reason ? ` (${status.reason})` : ''}`);
      }
    },
    log: (message) => console.log(message),
  });
}

// Git fetch on an interval (git-fetch-scheduler.ts): the due-tracking lives in the service; the server
// lends it the facts a decision needs and stores what it reports on the session. A field initializer for
// the same reason as the keep-warm one above, and the scheduler reads the app setting FRESH on every tick:
// that is what makes a live toggle take effect on the next tick, and what makes turning it off actually
// stop the fetching. Default OFF, so an install that never enabled it spawns nothing at all.
export function createGitFetchScheduler(server: Host): GitFetchScheduler {
  return new GitFetchScheduler({
    sessionIds: () => server.sessions.keys(),
    getSession: (id) => server.sessions.get(id),
    readSettings: readGitFetchSettings,
    // The same Docker list the panel's Fetch button uses: the rule has to be one rule. It rejects on a list
    // that cannot be read, and the tick then fetches nothing (fail closed).
    dockerWorkspaces: defaultDockerWorkspaces,
    // Bounded probe, DEFAULT options (rule #516): a tick is a bulk scan, so it keeps the stall cap and must
    // never be handed `pastCap`. A folder on a mount that stopped answering is skipped, not fetched.
    probePath: (path) => probePathKind(path),
    // Through the join, so the tick and the panel's Fetch button are the same run: a click on a folder the
    // tick is already fetching joins it rather than starting a second `git fetch` in the same clone, and the
    // run that gets published is the one that ran, with its own trigger.
    fetch: (cwd, opts, trigger) => fetchWorkspaceOnce(cwd, opts, trigger),
    publish: (id, status) => {
      const session = server.sessions.get(id);
      if (!session?.setGitFetchStatus(status)) return;
      // No new SSE event: the status rides the session state the page already listens for, and the Git
      // panel polls on its own clock. It is written to disk with the rest of the record, but the restore
      // copies only the fields its own config lists and this is not one of them (src/types/session.ts), so
      // what a run found is the panel's truth for the life of the session, not across a restart.
      server.persistSessionState(session);
      server.broadcast(SseEvent.SessionUpdated, server.getSessionStateWithRespawn(session));
    },
    log: (message) => console.log(message),
  });
}
