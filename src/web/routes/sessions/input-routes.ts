/**
 * @fileoverview Send input, keys and sizes to a session, and wait for its output.
 */
import { isFreeCloudSession, paneDeathCache, paneDeathWatchers, type SessionRouteContext } from './shared.js';
import { z } from 'zod';
import { ApiErrorCode, createErrorResponse, type SessionStatus } from '../../../types.js';
import {
  resolveWaitSignals,
  sessionHookOptions,
  sessionWaits,
  signalForStatus,
  type SignalWaitResult,
  WaitCapacityError,
  type WaitSignal,
} from '../../session-wait-registry.js';
import { type InfraPort } from '../../ports/index.js';
import {
  abortOnClientHangUp,
  findSessionOrFail,
  getAuthUser,
  isPlainPromptInput,
  ownerFor,
  parseBody,
  waitCapacityResponse,
} from '../../route-helpers.js';
import {
  ResizeSchema,
  SessionInputWithLimitSchema,
  SessionWaitOutputQuerySchema,
  SessionWaitQuerySchema,
} from '../../schemas.js';
import { INTERNAL_HEADER, isInternalToken } from '../../conclavehub-auth.js';
import { openDialog } from '../../../agents/session-pulse.js';
import { checkCollabWriteAccess } from '../../session-collab.js';
import { MAX_INPUT_LENGTH } from '../../../config/terminal-limits.js';
import { sanitizeTextForFreeTier } from '../../../agents/free-providers.js';
import { clampWaitMs, MAX_BUFFER_SCAN_BYTES } from '../../../config/agent-wait.js';
import { type NewlineSequence } from '../../../config/cli-registry/types.js';
import { getCli } from '../../../config/cli-registry/registry.js';
import { GuardedInputBusyError } from '../../../session.js';
import { FastifyInstance } from 'fastify';
import { RemoteWakeRegistry } from '../../../remote-wake.js';

// ═══════════════════════════════════════════════════════════════
// Agent wait helpers (shared by GET /wait, GET /wait-output, POST /input)
// ═══════════════════════════════════════════════════════════════

/**
 * Validate a wait query WITHOUT throwing away the Zod issue.
 *
 * `parseBody`'s message argument REPLACES the issue text, so `?timeout=30s` came
 * back as a bare "Invalid wait parameters": the caller could not tell which of
 * `until`, `timeout` or `fresh` it got wrong, and its only move was to retry with
 * a different guess. These endpoints are driven by an LLM with no documentation in
 * context — the error message IS the documentation, which is why the signal parser
 * one line later goes to the trouble of naming the bad token and listing the valid
 * ones. This keeps the endpoint label AND names the offending field.
 */
function parseWaitQuery<T>(schema: z.ZodType<T>, query: unknown, label: string): T {
  const result = schema.safeParse(query);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const field = issue && issue.path.length > 0 ? issue.path.join('.') : '';
  const detail = issue?.message ?? 'validation failed';
  const message = field ? `Invalid ${label} parameter '${field}': ${detail}` : `Invalid ${label} parameters: ${detail}`;
  throw Object.assign(new Error(message), {
    statusCode: 400,
    body: createErrorResponse(ApiErrorCode.INVALID_INPUT, message),
  });
}

/**
 * The signal a session is ALREADY emitting, corrected for liveness.
 *
 * `signalForStatus` alone is not enough here, because `Session` parks a DEAD PTY at
 * `_status = 'idle'` (both `onExit` handlers do) and the object survives in the
 * session map until an explicit DELETE. Trusting the status therefore answers the
 * default wait with `{signal:"idle", immediate:true}` for a worker that has
 * crashed — HTTP 200, no error anywhere, and the agent types its next prompt into a
 * corpse — while `until=exit` blocks for the full timeout on an event that already
 * happened and can never happen again.
 *
 * `pid === null` means no process is behind this session: it exited, it was
 * detached, or it was created and never started. All three are `exit` from a
 * caller's point of view — nothing is running — and in all three the agent's
 * correct next move is to (re)start the worker rather than to type at it. The
 * response still carries the raw `status` alongside, so nothing is hidden.
 *
 * ⚠️ `pid` alone is NOT enough, and on the normal configuration it is never the
 * thing that fires — see `workerIsDead()`. `dead` carries the mux layer's answer.
 *
 * Fixing it HERE rather than in `signalForStatus` is deliberate: liveness is not
 * derivable from `SessionStatus`, and the registry holds no `Session` reference.
 */
function currentSignalFor(session: { pid: number | null; status: SessionStatus }, dead: boolean): WaitSignal | null {
  if (dead || session.pid === null || session.pid === undefined) return 'exit';
  return signalForStatus(session.status);
}

/**
 * `currentSignalFor`, answering `blocked` for a session whose pane is showing a dialog
 * its CLI is blocked on (`Session.screenBlocked`, read off the screen for a CLI with no
 * hook: codex) when the caller asked for it. A hook-raised `blocked` is an edge with no
 * history, but this one is a level the server is still looking at, so a caller that
 * asks after the dialog appeared is answered at once instead of waiting out its timeout
 * for an edge that already passed. Only when `blocked` was asked for: such a pane is also
 * `idle`, and a caller that asked for `idle` alone must keep getting `idle`. Used by
 * `GET .../wait` and by a DUPLICATE send-and-wait, every place a wait answers from the
 * session's current state.
 */
function currentSignalForWait(
  session: { pid: number | null; status: SessionStatus; screenBlocked?: boolean },
  dead: boolean,
  until: readonly WaitSignal[]
): WaitSignal | null {
  const signal = currentSignalFor(session, dead);
  if (signal !== 'exit' && session.screenBlocked && until.includes('blocked')) return 'blocked';
  return signal;
}

// ── Worker liveness for tmux-backed sessions ────────────────────────────────
//
// `session.pid` is the LOCAL `tmux attach` client, not the worker. ConclaveHub sets
// `remain-on-exit on` for every session it creates, so when the command inside the
// pane exits, tmux keeps the pane (`pane_dead=1`), the tmux session survives, the
// attach client keeps running and `pid` never goes null — no `exit` event is emitted
// and nothing in `Session` changes. Measured on a shell worker killed with `exit 42`:
// tmux reports `pane_dead=1 status=42` while ConclaveHub reports `pid=309406 status=idle`
// and the DEFAULT wait answers `{signal:"idle", immediate:true}` in 0 ms for a corpse.
// So the liveness check has to ask the mux layer. `pid === null` still matters: it is
// the right (and only) answer for a direct-PTY session, which has no pane to ask about.
//
// Cost control, because `isPaneDead()` is a synchronous `execSync` and `/wait` is
// polled in a loop by design:
//   1. Only mux-backed sessions are probed at all.
//   2. Only requests that actually wait probe — a plain `POST .../input` (the browser's
//      hot path, thousands per session) never touches tmux.
//   3. Results are cached per pane for PANE_DEATH_TTL_MS, so a poll loop cannot turn
//      into one exec per request.
//   4. The while-blocked watcher is ONE timer per session no matter how many waiters
//      are parked on it, and it exists only while at least one of them is.

/** How long a pane-liveness probe is reused. Long enough to absorb a poll loop. */
const PANE_DEATH_TTL_MS = 750;

/** How often a session with a parked waiter is re-checked for a dead worker. */
const PANE_DEATH_POLL_MS = 3_000;

type LivenessSession = { usesMux?: boolean; muxName?: string | null };

/**
 * Whether the worker inside this session's tmux pane has exited.
 *
 * False for anything not tmux-backed (nothing to ask), and false when the probe is
 * unavailable or throws — an unknown answer must never invent a death.
 */
function workerIsDead(mux: InfraPort['mux'], session: LivenessSession, now: number = Date.now()): boolean {
  const muxName = session.usesMux === false ? null : session.muxName;
  if (!muxName) return false;
  // Defensive: `TerminalMultiplexer` declares it, but route-test doubles may not.
  if (typeof mux?.isPaneDead !== 'function') return false;

  const cached = paneDeathCache.get(muxName);
  if (cached && now - cached.at < PANE_DEATH_TTL_MS) return cached.dead;

  let dead = false;
  try {
    dead = mux.isPaneDead(muxName) === true;
  } catch {
    dead = false;
  }
  paneDeathCache.set(muxName, { dead, at: now });
  return dead;
}

/**
 * Release every waiter on a session whose worker has died, in the documented order.
 *
 * The same pair the PTY-exit listener and the delete path use, for the same reason:
 * `until=exit` callers get their signal, everyone else gets `ended: true` instead of
 * burning the rest of their timeout on feeds that will never produce anything.
 */
function releaseWaitersForDeadWorker(sessionId: string): void {
  sessionWaits.notifySignal(sessionId, 'exit');
  sessionWaits.cancelAll(sessionId);
}

/**
 * While a wait is parked on a mux-backed session, poll for the worker dying.
 *
 * Without this, a worker that dies DURING a wait is invisible: no `exit` event fires
 * (the attach client is still alive), no output arrives, and the caller blocks for its
 * full timeout — the common orchestration case, "send a prompt and wait", where the
 * worker crashes mid-turn.
 *
 * @returns a release function; call it in a `finally`, or the timer outlives the wait.
 */
function watchForDeadWorker(mux: InfraPort['mux'], session: LivenessSession, sessionId: string): () => void {
  const muxName = session.usesMux === false ? null : session.muxName;
  if (!muxName || typeof mux?.isPaneDead !== 'function') return () => {};

  const existing = paneDeathWatchers.get(muxName);
  if (existing) {
    existing.refs++;
  } else {
    const timer = setInterval(() => {
      if (!workerIsDead(mux, session)) return;
      releaseWaitersForDeadWorker(sessionId);
    }, PANE_DEATH_POLL_MS);
    // Auxiliary to the waiter's own timer, which is deliberately NOT unref'd; this one
    // must never be the reason the process stays up.
    timer.unref();
    paneDeathWatchers.set(muxName, { timer, refs: 1 });
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const entry = paneDeathWatchers.get(muxName);
    if (!entry) return;
    entry.refs--;
    if (entry.refs <= 0) {
      clearInterval(entry.timer);
      paneDeathWatchers.delete(muxName);
    }
  };
}

export function registerSessionInputRoutes(
  app: FastifyInstance,
  ctx: SessionRouteContext,
  { remoteWake }: { remoteWake: RemoteWakeRegistry }
): void {
  // ========== Send Input ==========

  app.post('/api/sessions/:id/input', async (req, reply) => {
    const { id } = req.params as { id: string };
    const { input, useMux, seq, clientId, wait, waitTimeout } = parseBody(SessionInputWithLimitSchema, req.body);
    const session = findSessionOrFail(ctx, id, req);
    const authUser = getAuthUser(req);
    const collabWrite = checkCollabWriteAccess(id, { username: authUser.username, role: authUser.role });
    if (!collabWrite.allow) {
      reply.code(collabWrite.code === 'forbidden' ? 403 : 409);
      return createErrorResponse(
        collabWrite.code === 'forbidden' ? ApiErrorCode.FORBIDDEN : ApiErrorCode.SESSION_BUSY,
        collabWrite.reason
      );
    }

    let inputStr = String(input);
    if (inputStr.length > MAX_INPUT_LENGTH) {
      return createErrorResponse(
        ApiErrorCode.INVALID_INPUT,
        `Input exceeds maximum length (${MAX_INPUT_LENGTH} bytes)`
      );
    }
    if (inputStr.length >= 4 && !inputStr.startsWith('\x1b')) {
      if (await isFreeCloudSession(session)) {
        inputStr = sanitizeTextForFreeTier(inputStr);
      }
    }

    // What the server types by itself never goes into an open menu: its Enter would pick something there. People and
    // agents who type on purpose may answer it.
    if (
      isInternalToken(req.headers[INTERNAL_HEADER]) &&
      inputStr.endsWith('\r') &&
      !session.isWorking &&
      openDialog(session.paneScreenText())
    ) {
      reply.code(409);
      return createErrorResponse(
        ApiErrorCode.SESSION_BUSY,
        'A question is open in its terminal. Answer it there, then send the message again'
      );
    }

    // Send-and-wait (agent orchestration). This has to be ONE endpoint rather than a
    // POST followed by GET .../wait: between the write and the session flipping to
    // `working` there is a window in which a separate wait sees the session still
    // idle and returns instantly, reporting the PREVIOUS turn as this turn's answer.
    // Registering the waiter before the write closes that window.
    const wantsWait =
      wait === true || (typeof wait === 'string' && wait.trim().length > 0) || (Array.isArray(wait) && wait.length > 0);
    let until: readonly WaitSignal[] = [];
    if (wantsWait) {
      const resolved = resolveWaitSignals(wait === true ? undefined : wait, {
        mode: session.mode,
        ...sessionHookOptions(session),
      });
      if (resolved.error) return createErrorResponse(ApiErrorCode.INVALID_INPUT, resolved.error);
      until = resolved.until;
    }

    // Reliable delivery (POST fallback when the WebSocket is down): a 2xx IS the
    // client's ACK, so a tagged duplicate redelivery must still return 200 but
    // skip the write. Untagged requests (curl/legacy) always apply.
    const tagged = typeof clientId === 'string' && typeof seq === 'number';
    const duplicate = tagged && !session.shouldApplyInput(clientId as string, seq as number);
    if (duplicate && !wantsWait) {
      return {};
    }

    // Wake-on-LAN (remote-wake.ts): a wake-enabled remote host that suspended leaves
    // the local ssh pane STALLED, and `send-keys` succeeds against it — the bytes
    // would vanish with no error anywhere. Give the registry the chance to probe the
    // host, wake it, reattach, and own delivery before we write into nothing.
    //
    // Costs nothing for non-wake hosts (the `wakeCommand` guard) or while the host is
    // known reachable inside the probe throttle window; the probe itself is a bare
    // TCP connect on wake-enabled hosts only, at most once per
    // REMOTE_WAKE_PROBE_MIN_INTERVAL_MS.
    if (!duplicate && (await remoteWake.hasWakeTarget(session))) {
      if (wantsWait) {
        // Send-and-wait keeps the response open anyway, so blocking on the wake is
        // simpler and more correct than buffering (buffering would break the wait).
        // A host that never comes back is an error here, as on the create/attach
        // paths: writing into the stalled pane would answer `delivered:true` plus a
        // timeout, which is the combination the API docs send callers to the wrong
        // recovery for.
        if (!(await remoteWake.ensureAwake(session))) {
          return createErrorResponse(
            ApiErrorCode.OPERATION_FAILED,
            `${session.remote?.label ?? 'the remote host'} did not come back after a wake-on-LAN request — nothing was sent`
          );
        }
      } else {
        const outcome = await remoteWake.handleInput(session, inputStr);
        // The registry holds the bytes and flushes them in order once the pane is
        // reattached. The client's ACK is this 200 — a tagged retry is deduped
        // (`shouldApplyInput` above already consumed the seq), so nothing is lost.
        // `buffered` is additive to the historical bare `{}`; `dropped` says the chunk
        // was over the wake buffer's cap and is GONE (a 200 with no field could not
        // tell delivered from buffered from dropped).
        if (outcome === 'buffered') return { buffered: true };
        if (outcome === 'dropped') return { buffered: true, dropped: true };
      }
    }

    // A guarded submit (agent-staging.ts) holds the input lease for the few
    // milliseconds of its conditional Enter, and input that arrives meanwhile is held
    // and written in arrival order after it. A TAGGED request is refused for that span
    // (the lease plus the held input's drain) rather than overtake held input: say so
    // instead of answering 200 for bytes that were never written, and give the seq
    // back so the browser's durable queue (which keeps a frame on any 409, and whose
    // POST drainer sends one frame at a time) delivers it on its next retry. An
    // UNTAGGED request has no retry behind it (the phone accessory keys and the Stop
    // button's Ctrl+C are fire-and-forget POSTs that never read the answer), so it is
    // held instead, like a WebSocket frame: `writeViaMux` takes its own turn behind
    // the lease, and the raw write below is held explicitly. Nothing from here to the
    // write below awaits, so the lease cannot be taken in between.
    const refuseGuarded = () =>
      reply
        .code(409)
        .send(
          createErrorResponse(
            ApiErrorCode.CONFLICT,
            'A guarded submit is in progress on this session; nothing was written. Retry the input.'
          )
        );
    if (!duplicate && tagged && session.guardedInputHeld === true) {
      session.forgetInputSeq(clientId as string, seq as number);
      return refuseGuarded();
    }

    // Only a waiting request pays for the tmux probe: the browser's plain input path
    // (thousands of calls per session) must stay exec-free.
    const workerDead = wantsWait && workerIsDead(ctx.mux, session);

    const timeoutMs = clampWaitMs(waitTimeout ?? undefined);
    // Same slot leak as the GET routes: a client that gives up mid-wait would
    // otherwise hold a waiter for the full timeout. Response-side, always — see
    // abortOnClientHangUp: on THIS route a request-side listener fires the moment the
    // JSON body finishes streaming and aborts every send-and-wait before it starts.
    const abort = abortOnClientHangUp(reply);
    let waitPromise: Promise<SignalWaitResult> | null = null;
    if (wantsWait) {
      try {
        waitPromise = sessionWaits.waitForSignal(id, {
          until,
          timeoutMs,
          owner: ownerFor(req),
          abortSignal: abort.signal,
          // A FRESH delivery must not be satisfied by the state the session is already
          // in: it is idle right now, which is precisely why we are typing at it.
          // A DUPLICATE has no new turn coming, so it answers from the current state
          // instead of blocking for a transition that already happened.
          requireTransition: !duplicate,
          // The `...ForWait` variant, as on GET .../wait: a screen-read dialog the first
          // delivery raised is a level, and a retry asking for `blocked` must find it.
          currentSignal: duplicate ? currentSignalForWait(session, workerDead, until) : undefined,
        });
      } catch (err) {
        if (err instanceof WaitCapacityError) {
          // Nothing has been written yet, but `shouldApplyInput` already consumed the
          // seq. Give it back or the caller's retry is rejected as a duplicate and the
          // input is lost by the very mechanism meant to make delivery reliable.
          if (tagged && !duplicate) session.forgetInputSeq(clientId as string, seq as number);
          return waitCapacityResponse(err);
        }
        throw err;
      }
    }
    const stopDeathWatch = wantsWait ? watchForDeadWorker(ctx.mux, session, id) : () => {};

    // Write input to PTY. Direct write is synchronous; writeViaMux
    // (tmux paste + Enter) is fire-and-forget to avoid blocking the HTTP response.
    // Every write here is `fromUser`: this route carries a person's prompt, or an
    // agent's on their behalf, so it may name the tab (Ralph, respawn, cron and
    // approvals write through the session directly and never say so).
    //
    // Because the response has already been sent by then, a failure there is the
    // one case the caller can never learn about — so the dedup bookkeeping is
    // rolled back. Otherwise the seq stays recorded as applied and a retry, the
    // very mechanism reliable delivery exists for, is rejected as a duplicate.
    const undoOnFailure = () => {
      if (tagged) session.forgetInputSeq(clientId as string, seq as number);
    };

    // Whether the bytes actually reached a write path. Only meaningful on the wait
    // path (the fire-and-forget branches return before the response is built), and
    // reported there instead of the old `!duplicate`: a PTY that has exited fails
    // BOTH writes, and telling the caller "delivered, but it timed out" points it at
    // the wrong recovery — wait longer, when the truth is "restart the worker".
    let delivered = false;

    // A plain prompt (`<text>\r`) goes through the mux even when the caller did not
    // ask for it: written straight into the pane it arrives as one burst, and Claude
    // Code takes a long burst as a paste whose `\r` becomes a newline, so the prompt
    // sat unsent (see isPlainPromptInput). The mux path pastes the text, presses Enter
    // separately and arms the SubmitVerifier. An explicit `useMux: false` keeps the
    // raw write for a caller that really wants it.
    const autoMux = useMux === undefined && isPlainPromptInput(inputStr);

    if (duplicate) {
      // Redelivery of an already-applied input: skip the write, but still honor the
      // wait, since the caller's question ("tell me when this settles") is unanswered.
    } else if ((useMux || autoMux) && waitPromise) {
      // The response is already staying open for the wait, so the tmux write can be
      // awaited here. This is the ONE path where a writeViaMux failure is observable.
      const ok = await session.writeViaMux(inputStr, { fromUser: true }).catch(() => false);
      if (ok) {
        delivered = true;
      } else {
        console.warn(`[Server] writeViaMux failed for session ${id}, falling back to direct write`);
        delivered = session.write(inputStr, { fromUser: true });
        if (!delivered) undoOnFailure();
      }
    } else if (autoMux) {
      // Awaited, unlike the explicit useMux branch below. This shape also reaches here
      // from the browser's POST fallback, which sends its frames one at a time and
      // waits for each 2xx; answering only once Enter has gone out is what keeps the
      // next keystroke from overtaking it.
      const ok = await session.writeViaMux(inputStr, { fromUser: true }).catch(() => false);
      if (!ok) {
        console.warn(`[Server] writeViaMux failed for session ${id}, falling back to direct write`);
        if (!session.write(inputStr, { fromUser: true })) undoOnFailure();
      }
    } else if (useMux) {
      // Fire-and-forget: don't block the HTTP response on a tmux child process.
      // Fallback to a direct write on failure. Unchanged from before send-and-wait.
      session
        .writeViaMux(inputStr, { fromUser: true })
        .then((ok) => {
          if (ok) return;
          console.warn(`[Server] writeViaMux failed for session ${id}, falling back to direct write`);
          if (!session.write(inputStr, { fromUser: true })) undoOnFailure();
        })
        .catch(() => {
          if (!session.write(inputStr, { fromUser: true })) undoOnFailure();
        });
    } else {
      // Same rollback. NOT an error response, deliberately: a session can
      // legitimately have no PTY yet (created but not started), and callers have
      // always been able to write to one without a 4xx.
      //
      // During a guarded submit (untagged only: a tagged one was refused above) the
      // write is held and runs in arrival order once the lease is released. The answer
      // is a 200 once held; a send-and-wait reads `delivered` from the held write. Only
      // a full hold queue refuses, after releasing the waiter registered above.
      let heldWrite: Promise<boolean> | null = null;
      if (session.guardedInputHeld === true) {
        let settle!: (written: boolean) => void;
        const written = new Promise<boolean>((resolve) => {
          settle = resolve;
        });
        const held = session.holdForGuardedLease(
          () => {
            let ok = false;
            try {
              ok = session.write(inputStr, { fromUser: true });
            } finally {
              settle(ok);
            }
          },
          inputStr.length,
          inputStr
        );
        if (held === 'full') {
          abort.abort();
          stopDeathWatch();
          return refuseGuarded();
        }
        if (held === 'held') heldWrite = written;
      }
      if (heldWrite && !waitPromise) return {};
      delivered = heldWrite ? await heldWrite : session.write(inputStr, { fromUser: true });
      if (!delivered && tagged) {
        session.forgetInputSeq(clientId as string, seq as number);
      }
    }

    if (!waitPromise) return {};

    try {
      // `send-keys` SUCCEEDS against a dead pane — tmux is happy to write into a corpse
      // — so a truthful `delivered` cannot come from the write's return value alone.
      // This is the case the field exists for: "delivered, but it timed out" tells an
      // agent to wait longer when the truth is "restart the worker".
      if (delivered && workerDead) {
        delivered = false;
        // The bytes went nowhere, so the seq must not be recorded as applied or the
        // caller's retry against a restarted worker is refused as a duplicate.
        if (!duplicate) undoOnFailure();
      }

      // Nothing was written and nothing will be: no turn is coming, so blocking for the
      // full timeout would only delay the caller's real recovery by up to ten minutes.
      // Releasing the waiter also hands its slot back immediately.
      const selfReleased = !delivered && !duplicate;
      if (selfReleased) abort.abort();

      const result = await waitPromise;
      return {
        success: true,
        data: {
          delivered,
          duplicate,
          status: session.status,
          limitPaused: session.isLimitPaused,
          // Identical `wait` object to the two GET endpoints, so one client helper
          // reads all three, `timeoutMs` (post-clamp) included.
          //
          // `aborted` is the CLIENT-facing "you hung up, nobody is reading this", and
          // by that definition it is unobservable — which is exactly what the API
          // reference promises. The abort above is the server releasing its own waiter
          // on a delivery that failed, and the client IS reading this response, so
          // reporting `aborted: true` there would break that promise and hand an agent
          // a second, contradictory reason for the same outcome. `delivered: false`
          // already says what happened; `ended` says the wait was released early.
          wait: { ...result, aborted: selfReleased ? false : result.aborted, until: [...until] },
        },
      };
    } finally {
      stopDeathWatch();
    }
  });

  // ========== Wait For A Signal (agent orchestration) ==========
  //
  // A bounded long-poll: block until the session hits one of `until`, then answer.
  // This exists because SSE is the only "tell me when" channel ConclaveHub has, and an
  // agent driving the API from a shell tool cannot hold a stream and parse events
  // inline. See docs/agent-control-plan.md.
  //
  // A TIMEOUT IS A 200, not an error: callers are expected to loop over short waits
  // (proxies such as `tailscale serve` cut idle connections), and turning every poll
  // boundary into a 4xx would make that loop indistinguishable from a real failure.

  app.get('/api/sessions/:id/wait', async (req, reply) => {
    const { id } = req.params as { id: string };
    const query = parseWaitQuery(SessionWaitQuerySchema, req.query, 'wait');
    const session = findSessionOrFail(ctx, id, req);

    // An agent polls this URL in a loop with identical parameters. Any intermediary
    // applying heuristic freshness to the 200 would serve the stored `timedOut:true`
    // body to the next iteration instantly, turning the loop into a busy spin that
    // never observes the signal.
    reply.header('Cache-Control', 'no-store');

    // Shared with the `wait` field on POST .../input: unknown token is a 400,
    // hook-only signals are rejected explicitly but dropped from the default.
    const { until, error } = resolveWaitSignals(query.until, { mode: session.mode, ...sessionHookOptions(session) });
    if (error) return createErrorResponse(ApiErrorCode.INVALID_INPUT, error);

    // The value actually applied after clamping, echoed below: a caller that asked
    // for 30 minutes and silently got 10 could not otherwise tell a poll boundary
    // from a wedged worker, and would kill a session that was working fine.
    const timeoutMs = clampWaitMs(query.timeout);

    // Free the waiter when the caller hangs up; the response can no longer be sent by
    // then, so freeing the slot is the entire purpose.
    const abort = abortOnClientHangUp(reply);
    // A worker that dies while this request is parked emits nothing at all (the tmux
    // attach client survives it), so a wait would otherwise run to its full timeout.
    const stopDeathWatch = watchForDeadWorker(ctx.mux, session, id);

    try {
      const result = await sessionWaits.waitForSignal(id, {
        until,
        timeoutMs,
        owner: ownerFor(req),
        abortSignal: abort.signal,
        requireTransition: query.fresh === '1' || query.fresh === 'true',
        // Read BEFORE awaiting: this is the state the caller is asking about.
        currentSignal: currentSignalForWait(session, workerIsDead(ctx.mux, session), until),
      });

      return {
        success: true,
        data: {
          sessionId: id,
          // Post-wait status, so a caller that timed out still learns where things stand.
          status: session.status,
          // A session paused on a usage limit emits nothing until its reset, so a
          // timeout here is expected rather than a stall worth retrying hard.
          limitPaused: session.isLimitPaused,
          // One shape across all three endpoints, so a single `is_done(resp)` helper
          // works against any of them. `result.timeoutMs` is the value actually
          // applied after clamping, which is what makes the clamp observable.
          wait: { ...result, until: [...until] },
        },
      };
    } catch (err) {
      if (err instanceof WaitCapacityError) return waitCapacityResponse(err);
      throw err;
    } finally {
      stopDeathWatch();
    }
  });

  // ========== Wait For Output (agent orchestration) ==========
  //
  // The companion to /wait: block until a literal string appears in this session's
  // output. Same 200-on-timeout contract. Fed by the `terminal` listener in
  // session-listener-wiring.ts, so what this scans is byte-for-byte what the pane
  // printed, ANSI stripped.
  //
  // ⚠️ A tmux repaint replays text already on screen, so `from=now` can match
  // something printed before the request. Callers need a marker unique per call.

  app.get('/api/sessions/:id/wait-output', async (req, reply) => {
    const { id } = req.params as { id: string };

    // Reject `regex` loudly instead of ignoring it. Matching is deliberately literal
    // (no ReDoS surface on a caller-supplied pattern over a live stream), and an agent
    // that assumed otherwise would silently wait on the wrong thing.
    if (req.query && typeof req.query === 'object' && 'regex' in req.query) {
      return createErrorResponse(
        ApiErrorCode.INVALID_INPUT,
        'regex is not supported; use match=<literal substring> (optionally with nocase=1)'
      );
    }

    const query = parseWaitQuery(SessionWaitOutputQuerySchema, req.query, 'wait-output');
    const session = findSessionOrFail(ctx, id, req);

    // Same reason as /wait: this URL is polled in a loop with identical parameters.
    reply.header('Cache-Control', 'no-store');

    const timeoutMs = clampWaitMs(query.timeout);
    const abort = abortOnClientHangUp(reply);
    const owner = ownerFor(req);
    // Output waiters are the ones a dead worker strands hardest: the feed simply stops.
    const stopDeathWatch = watchForDeadWorker(ctx.mux, session, id);

    try {
      // Check the cap BEFORE touching the buffer. `session.terminalBuffer` is
      // `BufferAccumulator.value`, which joins the WHOLE accumulator (up to 32MB)
      // before the slice below takes its tail — so a request that is going to be
      // rejected anyway must not pay for a full materialization first, or the cap
      // provides no backpressure at all against a `from=buffer` loop.
      sessionWaits.assertCapacity(id, owner);

      // `from=buffer` scans what already scrolled past before blocking. Bounded to a
      // tail: the buffer runs to 32MB and this is a per-request ANSI strip.
      let initialText: string | undefined;
      if (query.from === 'buffer') {
        const buffer = session.terminalBuffer;
        initialText =
          buffer.length > MAX_BUFFER_SCAN_BYTES ? buffer.slice(buffer.length - MAX_BUFFER_SCAN_BYTES) : buffer;
      }

      const result = await sessionWaits.waitForOutput(id, {
        match: query.match,
        nocase: query.nocase === '1' || query.nocase === 'true',
        timeoutMs,
        owner,
        abortSignal: abort.signal,
        initialText,
      });

      return {
        success: true,
        data: {
          sessionId: id,
          status: session.status,
          limitPaused: session.isLimitPaused,
          // Same envelope as /wait; this one carries `matched`/`snippet`/`match`
          // where the signal wait carries `signal`/`until`.
          wait: { ...result, match: query.match },
        },
      };
    } catch (err) {
      if (err instanceof WaitCapacityError) return waitCapacityResponse(err);
      throw err;
    } finally {
      stopDeathWatch();
    }
  });

  // ========== Send Named Key (tmux send-keys -H) ==========
  // Sends raw hex bytes to tmux pane for keys like Shift+Enter / Ctrl+Enter.
  // Uses send-keys -H (hex) to inject a newline chord: 0x0a (line feed) by default, or the CLI's
  // own `capabilities.newline`. Claude Code's Ink input recognizes 0x0a as "insert newline" vs
  // 0x0d (carriage return = submit).

  app.post('/api/sessions/:id/send-key', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as Record<string, unknown>;
    const key = typeof body?.key === 'string' ? body.key : '';

    if (key !== 'S-Enter' && key !== 'C-Enter') {
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, `Key not allowed: ${key}`);
    }

    const session = findSessionOrFail(ctx, id, req);
    const muxName = session.muxName;
    if (!muxName) {
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'No tmux session');
    }

    // Key names map to hex byte sequences. Ctrl+Enter is always a line feed; Shift+Enter is the
    // CLI's own newline chord (`capabilities.newline`, default line feed), so a CLI that wants
    // Esc+Enter declares it in the registry instead of being special-cased here.
    const NEWLINE_HEX: Record<NewlineSequence, string[]> = {
      'line-feed': ['0a'], // \n
      'esc-enter': ['1b', '0d'], // ESC CR, the Alt/Option+Enter chord
    };
    const hex =
      key === 'C-Enter'
        ? NEWLINE_HEX['line-feed']
        : NEWLINE_HEX[getCli(session.mode)?.capabilities.newline ?? 'line-feed'];

    if (!ctx.mux.sendBytes) {
      return reply
        .code(501)
        .send(createErrorResponse(ApiErrorCode.INTERNAL_ERROR, 'Mux backend does not support sendBytes'));
    }
    const sendBytes = ctx.mux.sendBytes.bind(ctx.mux);

    try {
      await session.performAuxiliaryInput(() => sendBytes(muxName, hex));
    } catch (err) {
      // A guarded submit's lease holds the key until its Enter is out; only a full
      // hold queue refuses it, and that is a retryable conflict, not a tmux failure.
      if (err instanceof GuardedInputBusyError) {
        return reply.code(409).send(createErrorResponse(ApiErrorCode.CONFLICT, err.message));
      }
      console.error('[Server] send-key failed:', err);
      return createErrorResponse(ApiErrorCode.INTERNAL_ERROR, 'tmux send-keys failed');
    }
    // The bytes bypassed the session's write path, so tell the auto-name
    // tracker about them or the two lines of a prompt join with no separator.
    session.trackUserInput(hex.map((byte) => String.fromCharCode(parseInt(byte, 16))).join(''));
    return {};
  });

  // ========== Resize Terminal ==========

  app.post('/api/sessions/:id/resize', async (req) => {
    const { id } = req.params as { id: string };
    const { cols, rows, viewportType, force } = parseBody(ResizeSchema, req.body);
    const session = findSessionOrFail(ctx, id, req);

    session.resize(cols, rows, { viewportType, force });
    // Answer with the geometry the PTY ACTUALLY holds, which is not always the
    // one asked for: `Session.resize` declines small-viewport requests while a
    // desktop connection holds an active sizing claim. A browser terminal left
    // at a shape the PTY refused renders garbled output, not merely wrong-sized
    // output, so the client adopts this (issue #464). A session with no pane
    // reports nothing rather than the constructor defaults — see `ptyGeometry`.
    return session.ptyGeometry ?? {};
  });
}
