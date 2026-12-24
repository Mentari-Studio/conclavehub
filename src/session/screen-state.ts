/**
 * @fileoverview Reads the pane to tell working, idle, watching and blocked apart.
 */
import { isTrustDialogScreen, TRUST_DIALOG_WINDOW_MS } from '../session-trust-dialog.js';
import {
  trackActivityStreak,
  isSustainedActivity,
  isPaneQuiet,
  watchingLabel,
  isAwaitingWorkers,
  WATCHING_TAIL_LINES,
  BLOCKED_TAIL_LINES,
  BLOCKED_RECHECK_MS,
  BLOCKED_QUIET_RECHECK_MS,
  BLOCKED_CLEAR_READS,
  IDLE_RECHECK_MS,
  PANE_PROBE_MIN_INTERVAL_MS,
  PANE_PROBE_RECHECK_MS,
} from '../session-activity.js';
import { SPINNER_PATTERN, CLAUDE_WORKING_LINE_PATTERN } from '../utils/index.js';
import { getCli } from '../config/cli-registry/registry.js';
import { compileVersionRegex } from '../config/cli-registry/patterns.js';
import type { Session } from '../session.js';
import { isExternalCliMode } from './cli-traits.js';

/** What this file reads and calls on the session. */
type Host = Pick<
  Session,
  | '_activityStreak'
  | '_awaitingIdleConfirmation'
  | '_awaitingLineRe'
  | '_blockedGoneReads'
  | '_blockedLineRe'
  | '_blockedRecheckTimer'
  | '_blockedSeenAt'
  | '_blockedWindow'
  | '_clearScreenBlocked'
  | '_interactiveStartedAt'
  | '_isStopped'
  | '_isWorking'
  | '_lastActivityAt'
  | '_lastPaneProbeAt'
  | '_lastPaneProbeTrustDialog'
  | '_lastPaneProbeWorking'
  | '_lastPromptTime'
  | '_markWorking'
  | '_maybeCaptureOmpSessionId'
  | '_mux'
  | '_muxSession'
  | '_paneAwaitsWorkers'
  | '_paneShowsBlocked'
  | '_probePaneWorking'
  | '_promptCheckTimeout'
  | '_readScreenModel'
  | '_screenBlocked'
  | '_status'
  | '_watching'
  | '_watchingLineRe'
  | '_watchingWindow'
  | '_workingLinePattern'
  | '_workingLineRe'
  | 'activityTimeout'
  | 'emit'
  | 'id'
  | 'lastSubmitAt'
  | 'mode'
>;

/** Delay before declaring session idle after last output (2 seconds) */
export const IDLE_DETECTION_DELAY_MS = 2000;

/**
 * Per-chunk working/idle detection for an interactive pane. Split out of the
 * PTY `onData` handler so it can be unit tested without spawning one.
 *
 * @param data raw PTY chunk, ANSI included
 */
export function detectInteractiveActivity(session: Host, data: string): void {
  const workDetect = getCli(session.mode)?.capabilities.workDetect;
  // The composer row carries this glyph when the CLI is waiting for input. It only
  // ARMS the check and is NOT evidence the turn ended: a CLI redraws its composer
  // about once a second all the way through a turn, which is exactly how a working
  // session used to flip to idle two seconds in. _confirmIdle() waits for the pane to
  // actually go quiet before believing it. A CLI that declares no glyph keeps Claude's,
  // which is the glyph every such session has been armed by until now.
  if (data.includes(workDetect?.promptGlyph ?? '❯')) {
    // Only start a new timeout if we're not already awaiting idle confirmation.
    // This prevents status bar redraws (which include the prompt) from resetting it.
    if (!session._awaitingIdleConfirmation) {
      if (session.activityTimeout) clearTimeout(session.activityTimeout);
      session._awaitingIdleConfirmation = true;
      session.activityTimeout = setTimeout(() => confirmIdle(session), IDLE_DETECTION_DELAY_MS);
    }
  }

  // Detect when Claude starts working (thinking, writing, etc).
  // Fast path: spinner characters on raw data (Unicode, never inside ANSI sequences).
  if (SPINNER_PATTERN.test(data)) session._markWorking();

  // Activity fallback: current Claude Code animates `✻ Actualizing…` instead of a
  // braille spinner, so the fast path above misses entire turns, and matching the
  // new status line does not rescue it either (tmux repaints partially, so the
  // complete line reaches the PTY only every few tens of seconds). An unbroken run
  // of repaints is the signal that survives. See session-activity.ts for the
  // measurement. This needs a pane ConclaveHub can read: without a glyph to arm the idle
  // confirmation, a session latches busy forever. A CLI that declares work detection
  // supplies its own glyph, and the non-external modes keep the run they always had.
  if (workDetect || !isExternalCliMode(session.mode)) {
    session._activityStreak = trackActivityStreak(session._activityStreak, Date.now());
    // A streak is the TRIGGER to look, not the verdict: typing into the composer
    // also produces a steady stream of repaints. The screen settles it, and only
    // an explicit "no working line" vetoes; a probe that cannot read the pane
    // (null) leaves the streak in charge.
    if (!session._isWorking && isSustainedActivity(session._activityStreak) && session._probePaneWorking() !== false) {
      session._markWorking();
    }
  }
}

/**
 * Ask the pane what it is rendering right now.
 *
 * The PTY stream cannot answer this on its own: measured on a live worker,
 * Claude repaints roughly once a second for most of a turn but can then sit
 * completely silent for tens of seconds inside a single tool call, while the
 * `✻ Elucidating… (39s · ↓ 2.0k tokens)` line stays on screen the whole time.
 * Silence therefore proves nothing, and the rendered frame is the only cheap
 * source that is right in both directions.
 *
 * Costs one `capture-pane`, floored at PANE_PROBE_MIN_INTERVAL_MS per session
 * and only ever called at a transition, never on the output hot path.
 *
 * @returns true/false when the screen could be read, null when it could not
 *   (no mux, capture failed, tests). Callers must treat null as "no evidence"
 *   and fall back to their stream heuristics.
 */
export function probePaneWorking(session: Host): boolean | null {
  if (!session._mux || !session._muxSession) return null;
  const now = Date.now();
  if (now - session._lastPaneProbeAt < PANE_PROBE_MIN_INTERVAL_MS) return session._lastPaneProbeWorking;
  session._lastPaneProbeAt = now;
  const text = session._mux.capturePaneText?.(session._muxSession.muxName) ?? null;
  // A dialog the CLI is blocked on is not work, whatever else is on screen: codex's
  // question dialog carries `esc to interrupt` in its own key hints, which is codex's
  // working line, so without this a session waiting on the user's answer read as busy.
  // Decided from THIS capture, never from `_screenBlocked`, which lags a vanished dialog
  // by design (see `_noteBlockedReading`) and would otherwise call a resumed turn idle.
  const blockedOnScreen = text === null ? null : session._paneShowsBlocked(text);
  noteBlockedReading(session, blockedOnScreen, text);
  // A turn that ended by handing off to workers the CLI waits for is work too: the
  // composer is up and the pane is quiet, but the next turn starts without the user.
  session._lastPaneProbeWorking =
    text === null
      ? null
      : !blockedOnScreen && (session._workingLinePattern().test(text) || session._paneAwaitsWorkers(text));
  // A capture that failed proves nothing either way, so it keeps the last answer.
  if (text !== null) {
    const trustDialog = isTrustDialogScreen(text);
    if (
      trustDialog &&
      !session._lastPaneProbeTrustDialog &&
      now - session._interactiveStartedAt <= TRUST_DIALOG_WINDOW_MS
    ) {
      console.log(`[Session] Holding idle while the workspace trust dialog is on screen: ${session.id}`);
    }
    session._lastPaneProbeTrustDialog = trustDialog;
  }
  readWatching(session, text);
  session._readScreenModel(text);
  return session._lastPaneProbeWorking;
}

/**
 * Read the background-work chip off the same capture the working probe just took.
 *
 * The two questions are different. A turn that is running is work the user is waiting
 * for; a monitor, a backgrounded shell or a cloud session the agent started is work
 * the AGENT is waiting for, and it is the reason a pane can sit at its composer with
 * nothing to say and still not want anything from the user. `_confirmIdle` takes this
 * capture at exactly the moment the turn ends, which is the moment the answer starts
 * mattering.
 *
 * A capture that could not be read CLEARS the label rather than keeping the last one.
 * The two wrong answers are not symmetric: a stale label opens the next idle prompt
 * already acknowledged, so a failed capture would silence a real alert, while a dropped
 * label only costs a card and an alert that the next readable capture takes back.
 * Degrading toward the alert is the rule the whole signal is built on.
 */
export function readWatching(session: Host, paneText: string | null): void {
  const pattern = watchingLinePattern(session);
  if (!pattern) return;
  // `null` is "the screen could not be read". That is no evidence either way, so the
  // label falls to null (and the change is announced below like any other).
  const label = paneText === null ? null : watchingLabel(paneText, pattern, session._watchingWindow);
  if (label === session._watching) return;
  session._watching = label;
  // ⚠️ This CHANGES while the session's status does not, so it needs an event of its
  // own. The label is usually set on the idle transition, which broadcasts anyway, but
  // it CLEARS when the work ends — and for a CLI whose background work ends without
  // taking a turn (measured on codex: a background terminal finishing repaints the row
  // away and nothing else happens) the session is idle before and after. Without this,
  // the server knew the badge was gone and every open page went on drawing it until
  // some unrelated event arrived.
  session.emit('watchingChanged');
}

/**
 * The regex matching this CLI's background-work chip, or null for a CLI whose registry
 * entry declares none. Compiled once per session, like the working-line pattern, and
 * null rather than a fallback: no other CLI has been measured drawing such a chip, and
 * guessing one would badge sessions on the strength of an unread screen.
 */
export function watchingLinePattern(session: Host): RegExp | null {
  if (session._watchingLineRe === undefined) {
    // The pattern and the window it runs over are one decision, so they are resolved
    // together: how far up the screen a CLI's row can sit is as much a property of its
    // layout as the row itself. Claude writes on the last row and keeps the default,
    // Codex pins one above its composer and declares more.
    const detect = getCli(session.mode)?.capabilities.workDetect;
    session._watchingLineRe = detect?.watchingLine ? compileVersionRegex(detect.watchingLine) : null;
    session._watchingWindow = detect?.watchingLines ?? WATCHING_TAIL_LINES;
  }
  return session._watchingLineRe;
}

/**
 * Whether the newest turn on this screen ended waiting for workers the CLI started
 * (Claude's `✻ Waiting for 1 dynamic workflow to finish`). False for a CLI whose
 * registry entry declares no `awaitingLine`. See `isAwaitingWorkers()`.
 */
export function paneAwaitsWorkers(session: Host, paneText: string): boolean {
  if (session._awaitingLineRe === undefined) {
    const src = getCli(session.mode)?.capabilities.workDetect?.awaitingLine;
    session._awaitingLineRe = src ? compileVersionRegex(src) : null;
  }
  if (!session._awaitingLineRe) return false;
  const glyph = getCli(session.mode)?.capabilities.workDetect?.promptGlyph ?? '❯';
  return isAwaitingWorkers(paneText, session._awaitingLineRe, glyph);
}

/**
 * The regex matching the dialog this CLI blocks on, or null for a CLI whose registry
 * entry declares none (every CLI but codex today, Claude included: its dialogs arrive
 * as hook events). Compiled once per session through `compileVersionRegex()`, the same
 * guard the schema applies, so a pattern it refuses yields null rather than a throw.
 */
export function blockedLinePattern(session: Host): RegExp | null {
  if (session._blockedLineRe === undefined) {
    const detect = getCli(session.mode)?.capabilities.workDetect;
    session._blockedLineRe = detect?.blockedLine ? compileVersionRegex(detect.blockedLine) : null;
    session._blockedWindow = detect?.blockedLines ?? BLOCKED_TAIL_LINES;
  }
  return session._blockedLineRe;
}

/**
 * Fold one screen reading into the blocked state, announcing each transition with
 * `blockedChanged` (the web server turns it into the alert and the `blocked` signal).
 *
 * The two directions are deliberately unequal:
 * - RAISE on one reading. A match needs the dialog's own footer at the foot of the
 *   screen, which is only there when the dialog is fully drawn.
 * - CLEAR on BLOCKED_CLEAR_READS readings in a row. A single capture can land inside a
 *   full-frame repaint, and clearing on it would re-raise a moment later and send the
 *   alert, push and webhook twice for one dialog.
 * A capture that could not be read (`null`) is no evidence either way and changes
 * nothing, so a tmux hiccup can neither raise nor drop an alert. That is the opposite
 * of `_readWatching`, and for the same reason: each degrades toward the alert.
 *
 * While blocked, `_blockedRecheckTimer` keeps reading, since answering resumes the turn
 * and a busy pane never reaches the settle path that raised it.
 *
 * @param frame the capture the reading came from; rides the raise as the alert's context
 */
export function noteBlockedReading(session: Host, onScreen: boolean | null, frame: string | null): void {
  if (onScreen === null || !blockedLinePattern(session)) return;
  if (onScreen) {
    session._blockedGoneReads = 0;
    // Stamped after the capture returned: output processed later is newer than it.
    session._blockedSeenAt = Date.now();
    if (!session._screenBlocked) {
      session._screenBlocked = true;
      session.emit('blockedChanged', true, frame);
    }
    armBlockedRecheck(session);
    return;
  }
  if (!session._screenBlocked) return;
  if (++session._blockedGoneReads < BLOCKED_CLEAR_READS) {
    armBlockedRecheck(session);
    return;
  }
  session._clearScreenBlocked();
}

/** (Re)arm the while-blocked screen read. One-shot and self-rearming, like the trust scan. */
export function armBlockedRecheck(session: Host): void {
  if (session._blockedRecheckTimer) clearTimeout(session._blockedRecheckTimer);
  session._blockedRecheckTimer = setTimeout(() => {
    session._blockedRecheckTimer = null;
    // No pane left to read (detached): nothing can change until a re-attach, whose
    // `_resetBuffers()` clears the state and whose repaint reads the screen afresh.
    if (session._isStopped || !session._screenBlocked || !session._mux?.capturePaneText || !session._muxSession) return;
    // A dialog leaves the screen only through a repaint, and tmux sends every repaint
    // to this client as PTY output (`_markActivity`). So while the last reading saw
    // the dialog and nothing has been drawn since, it is still up: skip the capture
    // (synchronous, see BLOCKED_QUIET_RECHECK_MS) and look again next interval. Never
    // once a reading has missed it: the confirming read must happen on a quiet pane
    // too, or the clear would wait for output that may never come.
    if (
      session._blockedGoneReads === 0 &&
      session._lastActivityAt < session._blockedSeenAt &&
      Date.now() - session._blockedSeenAt < BLOCKED_QUIET_RECHECK_MS
    ) {
      armBlockedRecheck(session);
      return;
    }
    const text = session._mux.capturePaneText(session._muxSession.muxName) ?? null;
    // Unreadable this time: keep the state, keep looking (_noteBlockedReading ignores a null).
    if (text === null) {
      armBlockedRecheck(session);
      return;
    }
    noteBlockedReading(session, session._paneShowsBlocked(text), text);
  }, BLOCKED_RECHECK_MS);
}

/** Drop the blocked state (and its timer), announcing it when it was set. */
export function clearScreenBlocked(session: Host): void {
  session._blockedGoneReads = 0;
  if (session._blockedRecheckTimer) {
    clearTimeout(session._blockedRecheckTimer);
    session._blockedRecheckTimer = null;
  }
  if (!session._screenBlocked) return;
  session._screenBlocked = false;
  session.emit('blockedChanged', false, null);
}

/**
 * The regex matching this CLI's "a turn is running" status line.
 *
 * Compiled once per session and cached: `_probePaneWorking` runs it against a whole
 * pane capture on a timer, and the throttled text detector runs it against every
 * accumulated chunk. A CLI that declares no pattern falls back to Claude's, which is
 * the pattern every session used before the registry carried one.
 */
export function workingLinePattern(session: Host): RegExp {
  if (session._workingLineRe === undefined) {
    const src = getCli(session.mode)?.capabilities.workDetect?.workingLine;
    // Same guard the schema applies, not a second opinion: `compileVersionRegex()` is
    // what keeps a nested quantifier out of this pattern, and this one runs on the PTY
    // hot path. It returns null rather than throwing, and Claude's pattern is the
    // fallback every session used before the registry carried one.
    session._workingLineRe = (src ? compileVersionRegex(src) : null) ?? CLAUDE_WORKING_LINE_PATTERN;
  }
  return session._workingLineRe;
}

/**
 * Decide whether the armed idle confirmation is real.
 *
 * A ❯ sighting alone means nothing (Claude redraws the composer through the
 * whole turn), so the pane must ALSO have gone quiet. While output is still
 * flowing the check re-arms instead of concluding. That loop is a timestamp
 * compare every IDLE_RECHECK_MS and ends the moment the pane falls silent.
 */
export function confirmIdle(session: Host): void {
  if (session._isStopped) {
    session._awaitingIdleConfirmation = false;
    return;
  }
  if (!isPaneQuiet(session._lastActivityAt, Date.now())) {
    session.activityTimeout = setTimeout(() => confirmIdle(session), IDLE_RECHECK_MS);
    return; // stays _awaitingIdleConfirmation, so ❯ redraws do not pile up timers
  }
  // Quiet is necessary but NOT sufficient: a turn can go silent mid-tool-call.
  // Ask the screen before concluding, and keep asking on a slow cadence.
  if (session._probePaneWorking() === true) {
    session._markWorking();
    session.activityTimeout = setTimeout(() => confirmIdle(session), PANE_PROBE_RECHECK_MS);
    return;
  }
  // ⚠️ The workspace-trust dialog is not a composer, although its `❯` (on "No, exit")
  // arms this check and the dialog sits quiet. Calling it idle let an agent that waited
  // for idle send its prompt into the dialog, and the prompt's Enter answered *exit*.
  // Not working either, so the status stays where it is until the dialog is gone.
  // Bounded by the auto-accept's own startup window: later on, a screen that merely
  // quotes the dialog (an agent reading session-trust-dialog.ts) must not hold idle off.
  if (session._lastPaneProbeTrustDialog && Date.now() - session._interactiveStartedAt <= TRUST_DIALOG_WINDOW_MS) {
    session.activityTimeout = setTimeout(() => confirmIdle(session), PANE_PROBE_RECHECK_MS);
    return;
  }
  session._awaitingIdleConfirmation = false;
  session.activityTimeout = null;
  // Emit idle if either:
  // 1. Claude was working and is now at prompt (normal case)
  // 2. Session just started and is ready (status is 'busy' but _isWorking is false)
  const wasWorking = session._isWorking;
  if (wasWorking || session._status === 'busy') concludeIdle(session, wasWorking);
}

/**
 * The one place a pane is concluded idle: status, working flag and prompt stamp
 * change together, and the change is ANNOUNCED. The `idle` event is what the web
 * server turns into `session:idle` plus a state broadcast, so a path that flips
 * `_status` without it leaves every browser on the `busy` it was last sent. A fresh
 * codex pane used to stay "working" in the UI for its whole life that way.
 *
 * @param turnEnded a real turn just finished (not a pane becoming ready at launch)
 */
export function concludeIdle(session: Host, turnEnded: boolean): void {
  session._isWorking = false;
  session._status = 'idle';
  session._lastPromptTime = Date.now();
  // Only a finished turn proves omp has written its session file; a pane that is
  // merely ready has nothing to resolve yet and could claim a neighbour's file.
  if (turnEnded) session._maybeCaptureOmpSessionId();
  session.emit('idle');
}

/**
 * The launch settle: 3 s after a NEW external-CLI pane spawned, or after ANY pane of a
 * CLI without work detection was re-attached, its TUI is taken to have rendered. A pane
 * still in its spawn-time `busy` is concluded idle (announced, see `_concludeIdle`),
 * then, for a new pane, the browser is told to refetch the rendered screen.
 *
 * ⚠️ This used to set `_status = 'idle'` without an event. When the launch paint
 * never tripped `_markWorking()`, the later `_confirmIdle()` found the status
 * already idle and emitted nothing, so no browser ever learned the pane was ready.
 *
 * A pane is left to `_confirmIdle()` only when its CLI declares
 * `capabilities.workDetect` (its composer glyph arms that confirmation, which reads
 * the screen first) AND it is already working, or a prompt was submitted since the
 * timer was armed: a turn started 2.9 s in is not marked working before the deferred
 * parsers run, and an idle edge here would end a send-and-wait registered for it.
 * For every other CLI this timer is the only thing that ever settles a fresh pane,
 * so it settles it even if a stray spinner glyph in the launch paint latched
 * `_isWorking`.
 *
 * @param refreshScreen emit `needsRefresh` (a new pane; an attach refetches by itself)
 * @param armedAt when the timer was armed (a submit at or after it means a prompt)
 */
export function settlePaneStartup(session: Host, refreshScreen: boolean, armedAt: number): void {
  session._promptCheckTimeout = null;
  if (session._isStopped) return;
  const busyWithTurn = session._isWorking || session.lastSubmitAt >= armedAt;
  const leaveToConfirm = busyWithTurn && !!getCli(session.mode)?.capabilities.workDetect;
  if (session._status === 'busy' && !leaveToConfirm) concludeIdle(session, false);
  if (refreshScreen) session.emit('needsRefresh');
}
