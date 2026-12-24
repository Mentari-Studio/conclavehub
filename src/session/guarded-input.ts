/**
 * @fileoverview Input that is held back while a submission another caller guards is in progress.
 */
import { getErrorMessage } from '../types.js';
import { getCli } from '../config/cli-registry/registry.js';
import {
  guardedComposerChrome,
  promptSha256,
  readGuardedSnapshotDetails,
  type GuardedInputSnapshot,
} from '../agent-staging.js';
import { stripAnsi } from '../utils/regex-patterns.js';
import type { Session } from '../session.js';
import { MAX_GUARDED_HELD_INPUTS, MAX_GUARDED_HELD_BYTES } from './limits.js';
import { GuardedInputBusyError } from './session-errors.js';

/** What this file reads and calls on the session. */
type Host = Pick<
  Session,
  | '_adopt'
  | '_closing'
  | '_emitSubmittedPrompt'
  | '_guardedHeld'
  | '_guardedHeldBytes'
  | '_guardedHeldDraining'
  | '_guardedInputRevision'
  | '_guardedPendingWrites'
  | '_guardedSubmitInFlight'
  | '_inGuardedTurn'
  | '_isStopped'
  | '_mux'
  | '_muxSession'
  | '_observeGuardedKeyboardInput'
  | '_paneAwaitsWorkers'
  | '_paneShowsBlocked'
  | '_submitVerifier'
  | '_trackSubmit'
  | '_workingLinePattern'
  | 'docker'
  | 'guardedInputGeneration'
  | 'guardedInputHeld'
  | 'guardedInputSnapshot'
  | 'holdForGuardedLease'
  | 'id'
  | 'mode'
  | 'paneExit'
  | 'paneLifecycleInFlight'
  | 'remote'
  | 'writeViaMux'
>;

/**
 * Hold input behind a guarded submit's lease instead of refusing it.
 *
 * `free`: nothing is held, so the caller writes inline as it always did. `held`: `run`
 * is queued and runs, in arrival order with every other held input, once the lease is
 * released (whatever the submit's outcome). `full`: the per-lease cap is reached and
 * nothing was queued; the caller must stop delivering from that source until it can
 * resend in order. Refusing instead lost input: the browser's WebSocket path does not
 * wait for ACKs, so a refused seq N was overtaken by N+1 and its redelivery was then
 * rejected as a duplicate. `data`, when given, is observed as input on arrival, so a
 * keystroke held during the lease still moves the input revision at once.
 */
export function holdForGuardedLease(
  session: Host,
  run: () => void | Promise<unknown>,
  bytes = 0,
  data?: string
): 'free' | 'held' | 'full' {
  if (!session.guardedInputHeld) return 'free';
  if (data !== undefined) session._observeGuardedKeyboardInput(data);
  if (
    session._guardedHeld.length >= MAX_GUARDED_HELD_INPUTS ||
    session._guardedHeldBytes + bytes > MAX_GUARDED_HELD_BYTES
  )
    return 'full';
  session._guardedHeld.push({ run, bytes });
  session._guardedHeldBytes += bytes;
  return 'held';
}

/**
 * Run an asynchronous write now, or in its turn behind a guarded submit's lease. The
 * turn lasts until the write settles, so later held input waits for it. Resolves
 * `whenFull` without running anything when the hold queue is full.
 */
export function inGuardedTurn<T>(session: Host, write: () => Promise<T>, whenFull: () => T): Promise<T> {
  if (!session.guardedInputHeld) return write();
  return new Promise<T>((resolve, reject) => {
    const held = session.holdForGuardedLease(() => {
      const running = write();
      running.then(resolve, reject);
      return running;
    });
    if (held === 'full') {
      try {
        resolve(whenFull());
      } catch (err) {
        reject(err);
      }
    }
  });
}

/** Run held input in arrival order until it is all written or a new lease is taken. */
export function drainGuardedHeld(session: Host): void {
  while (session._guardedHeld.length > 0 && !session._guardedSubmitInFlight && !session._guardedHeldDraining) {
    const entry = session._guardedHeld.shift()!;
    session._guardedHeldBytes -= entry.bytes;
    let running: void | Promise<unknown>;
    try {
      running = entry.run();
    } catch (err) {
      console.error(`[Session ${session.id}] held input failed after a guarded submit:`, getErrorMessage(err));
      continue;
    }
    if (running && typeof running.then === 'function') {
      session._guardedHeldDraining = true;
      void running
        .catch(() => {})
        .then(() => {
          session._guardedHeldDraining = false;
          drainGuardedHeld(session);
        });
    }
  }
}

export function readGuardedInputSnapshot(session: Host, allowLease: boolean): GuardedInputSnapshot | null {
  if (
    session._isStopped ||
    session._closing ||
    session.paneLifecycleInFlight ||
    session._guardedPendingWrites ||
    (!allowLease && session.guardedInputHeld) ||
    session.remote ||
    session.docker ||
    session._adopt ||
    session.paneExit ||
    !session._muxSession
  )
    return null;
  // Only a CLI whose registry entry describes its composer chrome takes guarded input.
  const chrome = guardedComposerChrome(getCli(session.mode));
  if (!chrome) return null;
  const capture: import('../mux-interface.js').PaneCaptureOptions = {};
  const screen = session._mux?.capturePaneBuffer?.(session._muxSession.muxName, undefined, capture);
  if (!screen) return null;
  // tmux's replay has CUP addresses rather than line breaks. Read the SAME
  // fresh frame for dialog/work chrome and exact composer/caret proof.
  // eslint-disable-next-line no-control-regex
  const plain = stripAnsi(screen.replace(/\x1b\[\d+;\d+H/g, '\n'));
  const working = session._workingLinePattern();
  working.lastIndex = 0;
  if (session._paneShowsBlocked(plain) || working.test(plain) || session._paneAwaitsWorkers(plain)) return null;
  const composer = readGuardedSnapshotDetails(screen, chrome);
  return composer === null
    ? null
    : {
        generation: session.guardedInputGeneration,
        revision: session._guardedInputRevision,
        composerSha: promptSha256(composer.composer),
        availableColumns: Number.isFinite(capture.capturedGeometry?.cols)
          ? capture.capturedGeometry!.cols - composer.prefixWidth
          : 0,
      };
}

/** Stage through ordinary delivery, after cancelling any older Enter retry timer. */
export async function stageGuardedInput(session: Host, message: string): Promise<boolean> {
  if (/[\r\n]/.test(message)) return false;
  if (session._guardedPendingWrites || session.guardedInputHeld) {
    session._guardedInputRevision++;
    return false;
  }
  session._submitVerifier?.cancel();
  return session.writeViaMux(message, { fromUser: true });
}

/** One conditional Enter. An ambiguous acknowledgement is never replayed. */
export async function submitGuardedInput(session: Host, expected: GuardedInputSnapshot): Promise<boolean> {
  const matches = (current: GuardedInputSnapshot | null): boolean =>
    !!current &&
    current.generation === expected.generation &&
    current.revision === expected.revision &&
    current.composerSha === expected.composerSha &&
    current.availableColumns === expected.availableColumns;
  if (!matches(session.guardedInputSnapshot()) || !session._mux || !session._muxSession) return false;
  session._guardedSubmitInFlight = true;
  let dispatched = false;
  try {
    const sent = await session._mux.sendInput(session.id, '\r', {
      beforeDispatch: () => {
        if (!matches(readGuardedInputSnapshot(session, true))) return false;
        session._guardedInputRevision++;
        dispatched = true;
        return true;
      },
    });
    if (sent && dispatched) session._emitSubmittedPrompt(session._trackSubmit('\r', { fromUser: true }));
    return sent && dispatched;
  } finally {
    session._guardedSubmitInFlight = false;
    drainGuardedHeld(session);
  }
}

/**
 * Lease/pending boundary for named keys whose bytes bypass the ordinary write methods.
 * During a guarded submit the operation waits for the lease like any other write;
 * only a full hold queue refuses it, with {@link GuardedInputBusyError}.
 */
export async function performAuxiliaryInput(session: Host, operation: () => Promise<void>): Promise<void> {
  session._guardedInputRevision++;
  return session._inGuardedTurn(
    async () => {
      session._guardedPendingWrites++;
      try {
        await operation();
      } finally {
        session._guardedPendingWrites--;
      }
    },
    () => {
      throw new GuardedInputBusyError();
    }
  );
}
