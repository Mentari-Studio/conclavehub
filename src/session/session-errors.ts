/**
 * @fileoverview The errors a session throws that callers tell apart by class.
 */

/**
 * A write that a guarded submit's lease could not hold, because the per-lease hold
 * queue (`Session.MAX_GUARDED_HELD_INPUTS`) was full. Nothing was written; retry it.
 */
export class GuardedInputBusyError extends Error {
  constructor() {
    super('A guarded submit is in progress on this session; nothing was written. Retry the input.');
    this.name = 'GuardedInputBusyError';
  }
}

/**
 * The session's launch guard refused the start of a new agent process
 * (`Session.setLaunchGuard()`). Its message is the sentence for the user. A typed error, so a
 * start that was refused is told apart from a tmux failure and never falls back to a direct PTY.
 */
export class LaunchRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LaunchRefusedError';
  }
}
