/**
 * @fileoverview Read a session and start work in it: run, interactive, shell, reachability and wake.
 */
import { type SessionRouteContext } from './shared.js';
import { autoConfigureRalph, findSessionOrFail, parseBody } from '../../route-helpers.js';
import { RunSummaryTracker } from '../../../run-summary.js';
import { InteractiveStartSchema, RunPromptSchema } from '../../schemas.js';
import { ApiErrorCode, createErrorResponse, getErrorMessage } from '../../../types.js';
import { SseEvent } from '../../sse-events.js';
import { isExternalCliMode } from '../../../session.js';
import { getLifecycleLog } from '../../../session-lifecycle-log.js';
import { isProbeable, REMOTE_WAKE_REQUEST_READY_TIMEOUT_MS, RemoteWakeRegistry } from '../../../remote-wake.js';
import { FastifyInstance } from 'fastify';

export function registerSessionRunRoutes(
  app: FastifyInstance,
  ctx: SessionRouteContext,
  { remoteWake }: { remoteWake: RemoteWakeRegistry }
): void {
  // ========== Get Session Detail ==========

  app.get('/api/sessions/:id', async (req) => {
    const { id } = req.params as { id: string };
    const session = findSessionOrFail(ctx, id, req);

    // Use light state (no full buffers) — terminal buffer available via /terminal endpoint.
    // Full buffers were 2-3MB and caused slowness when polled frequently (e.g. Ralph wizard).
    return ctx.getSessionStateWithRespawn(session);
  });

  // ═══════════════════════════════════════════════════════════════
  // Session Data (output, ralph state, run summary, active tools)
  // ═══════════════════════════════════════════════════════════════

  // ========== Get Session Output ==========

  app.get('/api/sessions/:id/output', async (req) => {
    const { id } = req.params as { id: string };
    const session = findSessionOrFail(ctx, id, req);

    return {
      success: true,
      data: {
        textOutput: session.textOutput,
        messages: session.messages,
        errorBuffer: session.errorBuffer,
      },
    };
  });

  // ========== Get Ralph State ==========

  app.get('/api/sessions/:id/ralph-state', async (req) => {
    const { id } = req.params as { id: string };
    const session = findSessionOrFail(ctx, id, req);

    return {
      success: true,
      data: {
        loop: session.ralphLoopState,
        todos: session.ralphTodos,
        todoStats: session.ralphTodoStats,
      },
    };
  });

  // ========== Get Run Summary ==========

  app.get('/api/sessions/:id/run-summary', async (req) => {
    const { id } = req.params as { id: string };
    const session = findSessionOrFail(ctx, id, req);

    const tracker = ctx.runSummaryTrackers.get(id);
    if (!tracker) {
      // Create a fresh tracker if one doesn't exist (shouldn't happen normally)
      const newTracker = new RunSummaryTracker(id, session.name);
      ctx.runSummaryTrackers.set(id, newTracker);
      return { summary: newTracker.getSummary() };
    }

    // Update session name in case it changed
    tracker.setSessionName(session.name);

    return { summary: tracker.getSummary() };
  });

  // ========== Get Active Tools ==========

  app.get('/api/sessions/:id/active-tools', async (req) => {
    const { id } = req.params as { id: string };
    const session = findSessionOrFail(ctx, id, req);

    return {
      success: true,
      data: {
        tools: session.activeTools,
      },
    };
  });

  // ═══════════════════════════════════════════════════════════════
  // Session Execution (run prompt, interactive mode, shell mode)
  // ═══════════════════════════════════════════════════════════════

  // ========== Run Prompt ==========

  app.post('/api/sessions/:id/run', async (req) => {
    const { id } = req.params as { id: string };
    const { prompt } = parseBody(RunPromptSchema, req.body);
    const session = findSessionOrFail(ctx, id, req);

    // Its own check: `runPrompt` starts a new local claude, and the answer has to say so
    // here rather than as a `session:error` after a success.
    if (session.isAdopted) {
      return createErrorResponse(
        ApiErrorCode.INVALID_INPUT,
        'One-shot prompts are not available for adopted sessions: ConclaveHub did not start this agent'
      );
    }

    if (session.isBusy()) {
      return createErrorResponse(ApiErrorCode.SESSION_BUSY, 'Session is busy');
    }

    // Run async, don't wait
    session.runPrompt(prompt).catch((err) => {
      ctx.broadcast(SseEvent.SessionError, { id, error: err.message });
    });

    ctx.broadcast(SseEvent.SessionRunning, { id, prompt });
    return {};
  });

  // ========== Start Interactive Mode ==========

  app.post('/api/sessions/:id/interactive', async (req) => {
    const { id } = req.params as { id: string };
    // Body is optional (auto-reattach callers send none) — same idiom as /interactive-respawn.
    const bodyResult = req.body
      ? InteractiveStartSchema.safeParse(req.body)
      : { success: true as const, data: {} as { clearBreaker?: boolean } };
    if (!bodyResult.success) {
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Invalid request body');
    }
    const { clearBreaker } = bodyResult.data;
    const session = findSessionOrFail(ctx, id, req);

    if (session.isBusy()) {
      return createErrorResponse(ApiErrorCode.SESSION_BUSY, 'Session is busy');
    }

    try {
      // Auto-detect completion phrase from CLAUDE.md BEFORE starting (only if globally
      // enabled and not explicitly disabled by user).
      //
      // `isExternalCliMode()` is what the eight-mode `!==` chain this replaces was FOR: its
      // own comment asked the next person to keep the list in step with that predicate by
      // hand. Calling it instead is byte-identical today (claude and shell are the two
      // non-external modes, exactly what the chain admitted) and cannot drift.
      //
      // ⚠️ Deliberately NOT `capabilities.ralph`, which the quick-start path below reads:
      // that capability is claude-only, so using it here would stop auto-enabling Ralph for
      // SHELL sessions, which this path has always done. The two paths genuinely disagree
      // about shell, and they disagree upstream too — reconciling them is a behaviour change
      // and belongs in its own PR, not in a refactor that is meant to change nothing.
      if (
        !isExternalCliMode(session.mode) &&
        // ⚠️ And never for an adopted session, whose mode can be claude while the
        // agent in that pane belongs to someone else. Kept as its own clause for
        // the same reason the respawn and Ralph routes keep theirs separate.
        !session.isAdopted &&
        ctx.store.getConfig().ralphEnabled &&
        !session.ralphTracker.autoEnableDisabled
      ) {
        autoConfigureRalph(session, session.workingDir, ctx);
        if (!session.ralphTracker.enabled) {
          session.ralphTracker.enable();
        }
      }

      // COD-118: ONLY an explicit user-initiated restart (body {clearBreaker:true})
      // clears a tripped PTY-exit circuit breaker. This endpoint is ALSO the frontend's
      // automatic re-attach path (selectSession auto-POSTs it for any pid===null
      // session), so an unconditional reset here would re-arm the exact crash loop
      // the breaker exists to stop — auto-reattach sends no body and must not clear.
      if (clearBreaker) {
        session.resetRespawnBreaker();
      }
      // Re-attach listener wiring if a prior PTY exit detached it: the wiring exit
      // handler removes ALL session listeners (incl. respawnBreakerTripped), and only
      // session-create/boot-recovery paths ran setupSessionListeners before this fix —
      // without this, a re-attached session's SSE/terminal/trip events go unobserved.
      // setupSessionListeners is idempotent (no-op while refs are still attached).
      await ctx.setupSessionListeners(session);
      await session.startInteractive();
      getLifecycleLog().log({
        event: 'started',
        sessionId: id,
        name: session.name,
        mode: session.mode,
      });
      // Persist, not just broadcast. Starting a command in the pane changes
      // `pid` and retracts any `paneExit` (Mentari-Studio/conclavehub#446), and the pane-exit
      // watcher cannot write that retraction to disk for us: its next tick finds
      // the in-memory field already cleared, reports no change and persists
      // nothing, so `state.json` would keep saying the agent had exited.
      ctx.persistSessionState(session);
      ctx.broadcast(SseEvent.SessionInteractive, { id });
      ctx.broadcast(SseEvent.SessionUpdated, { session: ctx.getSessionStateWithRespawn(session) });

      return {};
    } catch (err) {
      return createErrorResponse(ApiErrorCode.OPERATION_FAILED, getErrorMessage(err));
    }
  });

  // ========== Start Shell Mode ==========

  app.post('/api/sessions/:id/shell', async (req) => {
    const { id } = req.params as { id: string };
    const session = findSessionOrFail(ctx, id, req);

    if (session.isBusy()) {
      return createErrorResponse(ApiErrorCode.SESSION_BUSY, 'Session is busy');
    }

    try {
      // Re-attach listener wiring if a prior PTY exit detached it (see /interactive).
      await ctx.setupSessionListeners(session);
      await session.startShell();
      getLifecycleLog().log({
        event: 'started',
        sessionId: id,
        name: session.name,
        mode: 'shell',
      });
      // Persist for the same reason /interactive does: a started pane retracts
      // `paneExit`, and the watcher's next tick cannot write that retraction.
      ctx.persistSessionState(session);
      ctx.broadcast(SseEvent.SessionInteractive, { id, mode: 'shell' });
      ctx.broadcast(SseEvent.SessionUpdated, { session: ctx.getSessionStateWithRespawn(session) });
      return {};
    } catch (err) {
      return createErrorResponse(ApiErrorCode.OPERATION_FAILED, getErrorMessage(err));
    }
  });

  // ═══════════════════════════════════════════════════════════════
  // Terminal I/O (input, resize, buffer)
  // ═══════════════════════════════════════════════════════════════

  // ========== Wake-on-LAN: state + manual trigger ==========
  //
  // Both routes are session-scoped (not host-scoped) because the wake flow needs the
  // SESSION: a woken host whose pane is not reattached is still a dead terminal, and an
  // exhausted COD-108 backoff never retries on its own. The probe in `/reachability` is
  // the same cheap TCP connect the input path uses and it NEVER wakes a host — the UI
  // decides that, with the button.

  app.get('/api/sessions/:id/reachability', async (req) => {
    const { id } = req.params as { id: string };
    const session = findSessionOrFail(ctx, id, req);
    const remote = session.remote;
    if (!remote) {
      return { success: true, data: { reachable: true, probeable: true, wakeConfigured: 'none' as const } };
    }
    const force = (req.query as { force?: string })?.force === '1';
    // `reachable: null` + `probeable: false` for a host behind a jump host / SOCKS proxy:
    // the probe cannot reach it, so the UI shows no banner and stops polling.
    const reachable = await remoteWake.checkReachable(session, { force });
    return {
      success: true,
      data: {
        reachable,
        probeable: isProbeable(remote),
        wakeConfigured: await remoteWake.wakeConfigured(session),
        host: remote.host,
        label: remote.label,
      },
    };
  });

  app.post('/api/sessions/:id/wake', async (req) => {
    const { id } = req.params as { id: string };
    const session = findSessionOrFail(ctx, id, req);
    if (!session.remote) {
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Not a remote session');
    }
    // The UI uses this to route to the host config dialog instead of a dead button.
    if (!(await remoteWake.hasWakeTarget(session))) {
      return createErrorResponse(
        ApiErrorCode.INVALID_INPUT,
        'No wake-on-LAN target configured for this host (set a MAC address or a wake command)'
      );
    }
    // The button is pressed from the SAME dashboard the create/attach paths are, under
    // the same reverse proxy — so it holds the request open the same way and needs the
    // same request budget, not the 90 s session default (see remote-wake.ts).
    const woke = await remoteWake.ensureAwake(session, {
      force: true,
      timeoutMs: REMOTE_WAKE_REQUEST_READY_TIMEOUT_MS,
    });
    return {
      success: true,
      data: {
        woke,
        reachable: await remoteWake.checkReachable(session),
        wakeConfigured: await remoteWake.wakeConfigured(session),
      },
    };
  });
}
