/**
 * @fileoverview Writes input into the pane and checks that it was submitted.
 */
import { getErrorMessage, type SessionWriteOptions } from '../types.js';
import { getCli } from '../config/cli-registry/registry.js';
import { SubmitVerifier } from '../session-submit-verifier.js';
import { KEEP_WARM_NUDGE } from '../prompt-cache-keepwarm.js';
import type { Session } from '../session.js';

/** What this file reads and calls on the session. */
type Host = Pick<
  Session,
  | '_acceptsPrompts'
  | '_appliedInputSeq'
  | '_currentTaskId'
  | '_emitSubmittedPrompt'
  | '_guardedInputRevision'
  | '_guardedPendingWrites'
  | '_inGuardedTurn'
  | '_isStopped'
  | '_keepAliveTurnUntil'
  | '_lastHumanInputAt'
  | '_markActivity'
  | '_mux'
  | '_muxSession'
  | '_observeGuardedKeyboardInput'
  | '_stampSubmit'
  | '_status'
  | '_submitVerifier'
  | '_submittedPromptTracker'
  | '_trackSubmit'
  | 'emit'
  | 'guardedInputHeld'
  | 'id'
  | 'mode'
  | 'ptyProcess'
  | 'runPrompt'
  | 'writeViaMux'
>;

/**
 * Whether a programmatic write leaves the keep-alive turn running: the nudge itself, or a bare
 * Enter (which submits nothing new). Anything else carrying an Enter starts a turn of its own.
 */
export function isKeepAliveWrite(data: string): boolean {
  const text = data.replace(/[\r\n]/g, '').trim();
  return text === '' || text === KEEP_WARM_NUDGE;
}

// Process at most every 150ms

export const MAX_INPUT_DEDUP_CLIENTS = 256;

/**
 * Stamps the pane's last Enter for EVERY write, and feeds the auto-name
 * tracker only for user-originated input on a prompt-taking CLI. Ralph
 * kick-starts, respawn `/clear`s, cron launches, approval answers and the
 * trust-dialog keys all arrive without `fromUser` and so can never name a tab.
 */
export function trackSubmit(session: Host, data: string, options: SessionWriteOptions): string[] {
  const submitted = options.fromUser && session._acceptsPrompts ? session._submittedPromptTracker.feed(data) : [];
  const hasEnter = data.includes('\r') || data.includes('\n');
  if (options.fromUser) {
    session._lastHumanInputAt = Date.now();
    // A person is here: whatever turn follows is theirs, not the keep-alive's.
    session._keepAliveTurnUntil = 0;
  } else if (hasEnter && !isKeepAliveWrite(data)) {
    // Anything else submitted (an agent, respawn, auto-resume) starts a turn of its own.
    session._keepAliveTurnUntil = 0;
  }
  if (hasEnter) session._stampSubmit();
  return submitted;
}

export function shouldApplyInput(session: Host, clientId: string, seq: number): boolean {
  const last = session._appliedInputSeq.get(clientId);
  if (last !== undefined && seq <= last) return false;
  // Re-insert to move this client to the MRU end for fair eviction.
  if (last !== undefined) session._appliedInputSeq.delete(clientId);
  session._appliedInputSeq.set(clientId, seq);
  if (session._appliedInputSeq.size > MAX_INPUT_DEDUP_CLIENTS) {
    const oldest = session._appliedInputSeq.keys().next().value;
    if (oldest !== undefined) session._appliedInputSeq.delete(oldest);
  }
  return true;
}

/**
 * Sends input via the terminal multiplexer's direct input mechanism.
 *
 * More reliable than direct PTY write for programmatic input, especially
 * with Claude CLI which uses Ink (React for terminals).
 * Uses tmux to inject the text (one bracketed paste) + Enter.
 *
 * @param data - Input data with optional `\r` for Enter
 * @returns true if input was sent, false if no mux session or PTY
 *
 * @example
 * ```typescript
 * session.writeViaMux('/clear\r');  // Send /clear command
 * session.writeViaMux('/init\r');   // Send /init command
 * ```
 */
export async function writeViaMux(session: Host, data: string, options: SessionWriteOptions = {}): Promise<boolean> {
  session._observeGuardedKeyboardInput(data);
  // A guarded submit's lease lasts for its Enter only: wait for it, in arrival order,
  // rather than refusing, so an approval answer or a programmatic prompt is not
  // dropped. Without a lease the write starts synchronously, so the pending count
  // rises before any await and no lease can be taken while it is in flight.
  return session._inGuardedTurn(
    () => writeViaMuxNow(session, data, options),
    () => false
  );
}

export async function writeViaMuxNow(session: Host, data: string, options: SessionWriteOptions): Promise<boolean> {
  session._guardedPendingWrites++;
  try {
    const submittedPrompt = session._trackSubmit(data, options);
    if (session._mux && session._muxSession) {
      const sent = await session._mux.sendInput(session.id, data);
      if (sent) {
        session._emitSubmittedPrompt(submittedPrompt);
        verifySubmitted(session, data);
      }
      return sent;
    }
    // Fallback to PTY write
    if (session.ptyProcess) {
      session.ptyProcess.write(data);
      session._emitSubmittedPrompt(submittedPrompt);
      return true;
    }
    return false;
  } finally {
    session._guardedPendingWrites--;
  }
}

/**
 * Arm the composer check for a write that carried Enter (session-submit-verifier.ts):
 * Claude Code 2.1.277+ ignores Enter for the first 30-50 s after the composer paints,
 * so the pair `sendInput` just sent can leave the text stranded. Only a mux session
 * can read its pane, only text can be stranded, and the glyph is the CLI's own.
 */
export function verifySubmitted(session: Host, data: string): void {
  if (!data.includes('\r') || !session._mux?.capturePaneText || !session._muxSession) return;
  const text = data.replace(/[\r\n]/g, '').trimEnd();
  if (!text) return;
  session._submitVerifier ??= new SubmitVerifier({
    capture: () =>
      session._isStopped || !session._mux || !session._muxSession
        ? null
        : session._mux.capturePaneText?.(session._muxSession.muxName),
    sendEnter: () => {
      // A retry Enter is never held behind a guarded submit: once that submit's
      // Enter went out, a re-press would submit whatever is on the composer next.
      if (session.guardedInputHeld) {
        session._guardedInputRevision++;
        session._submitVerifier?.cancel();
        return Promise.resolve(false);
      }
      return session.writeViaMux('\r');
    },
    // ⚠ NO fallback glyph here, unlike the screen-reading probe elsewhere in this file.
    // Only claude, codex, pi, opencode, omp, gemini and antigravity declare a promptGlyph; the other modes would fall back
    // to claude's `❯`, which is ALSO starship's default shell prompt (and pure's, and
    // spaceship's, and p10k lean's). On a shell session the line `❯ npm run build` sits
    // on screen for as long as the command runs, promptStillInComposer() reads that as
    // "still unsubmitted", and the verifier presses Enter into the running program's
    // stdin on its 2s..60s schedule. Mostly a stray blank line; not harmless against a
    // y/N prompt, `read -p`, an installer or a pager, where it takes the default.
    // promptStillInComposer() returns undefined for an empty glyph, so this makes the
    // verifier inert for every CLI that does not declare one, which is what the Claude
    // Code 2.1.277 defect it exists for actually calls for.
    glyph: () => getCli(session.mode)?.capabilities.workDetect?.promptGlyph ?? '',
    log: (m) => console.log(`[Session ${session.id.slice(0, 8)}] ${m}`),
  });
  session._submitVerifier.arm(text);
}

// Legacy method for sending input - wraps runPrompt
export async function sendInput(session: Host, input: string): Promise<void> {
  if (session.guardedInputHeld) {
    session._guardedInputRevision++;
    throw new Error('Guarded submission in progress');
  }
  session._status = 'busy';
  session._markActivity(true);
  session.runPrompt(input).catch((err) => {
    const errorMsg = getErrorMessage(err);
    // Clean up task state so the task queue doesn't get stuck
    if (session._currentTaskId) {
      const taskId = session._currentTaskId;
      session._currentTaskId = null;
      session._status = 'idle';
      session._markActivity(true);
      session.emit('taskError', taskId, errorMsg);
    } else {
      session._status = 'idle';
    }
    session.emit('error', errorMsg);
  });
}
