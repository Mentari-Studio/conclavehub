/**
 * @fileoverview Answers the workspace-trust question while a CLI starts.
 */
import {
  isTrustDialogScreen,
  trustDialogNextKey,
  TRUST_KEY_CONFIRM,
  TRUST_DIALOG_WINDOW_MS,
  TRUST_DIALOG_RETRY_MS,
  TRUST_DIALOG_MAX_ATTEMPTS,
  TRUST_DIALOG_SCAN_BYTES,
} from '../session-trust-dialog.js';
import type { Session } from '../session.js';

/** What this file reads and calls on the session. */
type Host = Pick<
  Session,
  | '_adopt'
  | '_interactiveStartedAt'
  | '_isStopped'
  | '_lastTrustDialogScanAt'
  | '_maybeAcceptTrustDialog'
  | '_mux'
  | '_muxSession'
  | '_terminalBuffer'
  | '_trustDialogAccepted'
  | '_trustDialogAttempts'
  | '_trustDialogTimer'
  | 'id'
  | 'writeViaMux'
>;

/**
 * Answer Claude's workspace-trust dialog, which blocks a fresh case until
 * someone presses Enter. ConclaveHub sessions run permission-skipping or
 * classifier-guarded modes, so the answer is always "yes, I trust this folder".
 *
 * Reads the RENDERED SCREEN rather than the chunk that just arrived. tmux
 * repaints a row with cursor-forward escapes in place of spaces, so the wire
 * carries `I\x1b[Ctrust\x1b[Cthis\x1b[Cfolder` and the old
 * `data.includes('trust this folder')` could never match: the auto-accept had
 * been dead for every session that hit the dialog. The screen is also what
 * makes a retry safe, since the terminal buffer is append-only and keeps the
 * dialog in its tail long after it has been answered.
 *
 * ⚠️ **The keystroke is read off the screen, never assumed.** Claude Code
 * 2.1.252 dropped the option numbers, put "No, exit" first, and highlights IT
 * by default, so the bare `\r` this used to send now answers *exit*: a fresh
 * case died (`Pane is dead (status 1)`) about six seconds after spawning.
 * `trustDialogNextKey()` returns one step at a time — an arrow while the
 * cursor is on the wrong option, Enter only once the screen shows it on the
 * trust option — and this method re-reads the pane between the two, so a
 * dropped arrow costs a repaint instead of the session.
 *
 * Three guards keep an Enter press off a live session: a startup-only window,
 * a two-marker match (isTrustDialogScreen), and an attempt cap.
 */
export function maybeAcceptTrustDialog(session: Host): void {
  // Stopped: the kill itself produces PTY output, and the buffer tail still holds the
  // dialog, so without this a deleted session kept "answering" it for several seconds.
  if (session._trustDialogAccepted || session._isStopped) return;
  // ⚠️ Never answer a dialog in someone else's pane. An adopted session wraps a
  // claude the human started, and this scan reads the pane and SENDS KEYS for 90
  // seconds after `startInteractive()`, which boot recovery re-runs for every
  // wrapper, so it is not a one-time window at adoption.
  if (session._adopt) {
    session._trustDialogAccepted = true;
    return;
  }
  const now = Date.now();
  if (now - session._interactiveStartedAt > TRUST_DIALOG_WINDOW_MS) {
    session._trustDialogAccepted = true; // window closed; anything matching now is not the dialog
    return;
  }
  const sinceScan = now - session._lastTrustDialogScanAt;
  if (sinceScan < TRUST_DIALOG_RETRY_MS) {
    // ⚠️ Defer a throttled read, never drop it. The dialog's own paint is usually the
    // last output a launching pane produces, and it tends to land inside the throttle
    // of the read the blank screen before it triggered: dropped, nothing re-read the
    // screen and the session sat on the dialog for good (2 of 12 fresh launches on
    // Claude Code 2.1.294). A read already scheduled covers this one.
    if (!session._trustDialogTimer) rescanTrustDialogIn(session, TRUST_DIALOG_RETRY_MS - sinceScan + 100);
    return;
  }
  session._lastTrustDialogScanAt = now;

  // Prefer the pane; fall back to the buffer tail on a direct-PTY session,
  // where there is no screen to read.
  const screen =
    (session._mux && session._muxSession ? session._mux.capturePaneText?.(session._muxSession.muxName) : null) ??
    session._terminalBuffer.value.slice(-TRUST_DIALOG_SCAN_BYTES);
  if (!isTrustDialogScreen(screen)) return;

  // Null means the frame does not say which option is highlighted. Waiting for
  // the next repaint is the safe move; pressing Enter blind is the bug.
  const key = trustDialogNextKey(screen);
  if (key === null) return;

  session._trustDialogAttempts++;
  if (session._trustDialogAttempts > TRUST_DIALOG_MAX_ATTEMPTS) {
    session._trustDialogAccepted = true; // leave it to the user rather than keep typing
    console.warn(`[Session] Workspace trust dialog did not clear after retries: ${session.id}`);
    return;
  }
  const step = key === TRUST_KEY_CONFIRM ? 'confirming' : 'moving to the trust option';
  console.log(
    `[Session] Auto-accepting workspace trust dialog for: ${session.id} (attempt ${session._trustDialogAttempts}, ${step})`
  );
  session.writeViaMux(key);

  // ⚠️ Schedule the next read; do NOT wait for more PTY output. This scan only
  // ever ran from `onData`, which was enough while one Enter answered the
  // dialog. It is not enough now: the arrow that moves the cursor is the LAST
  // output the pane produces, so a dialog left sitting on the trust option
  // never gets its Enter and the worker stays parked on it forever (measured
  // on a live 2.1.252 spawn: cursor moved at 6 s, then nothing). The timer is
  // one-shot and self-rearming through this same path, and every exit route
  // goes through _clearAllTimers().
  // The +100ms puts the re-entry OUTSIDE the scan throttle above.
  rescanTrustDialogIn(session, TRUST_DIALOG_RETRY_MS + 100);
}

/** Re-run the trust-dialog scan after `delayMs`, replacing any read already scheduled. */
export function rescanTrustDialogIn(session: Host, delayMs: number): void {
  if (session._trustDialogTimer) clearTimeout(session._trustDialogTimer);
  session._trustDialogTimer = setTimeout(() => {
    session._trustDialogTimer = null;
    session._maybeAcceptTrustDialog();
  }, delayMs);
}
