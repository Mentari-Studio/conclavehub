/**
 * @fileoverview Raw terminal screen control.
 */

const ALT_SCREEN_ON = '\x1b[?1049h';

const ALT_SCREEN_OFF = '\x1b[?1049l';

export const CURSOR_HIDE = '\x1b[?25l';

export const CURSOR_SHOW = '\x1b[?25h';

/** DECSET 2026: terminals that know it show the frame atomically, the rest ignore it. */
export const SYNC_BEGIN = '\x1b[?2026h';

export const SYNC_END = '\x1b[?2026l';

/** One BEL when a prompt starts waiting on a human, and never for a repaint. */
export const BELL = '\x07';

// ─────────────────────────────────────────────────────────────────────────────
// Terminal
// ─────────────────────────────────────────────────────────────────────────────

/** The slices of stdin/stdout the TUI uses; `process.stdin`/`stdout` satisfy both. */
export interface TuiStdin extends NodeJS.EventEmitter {
  isTTY?: boolean;
  setRawMode?(mode: boolean): unknown;
  resume(): unknown;
  pause(): unknown;
}

export interface TuiStdout {
  isTTY?: boolean;
  columns?: number;
  rows?: number;
  write(chunk: string): unknown;
  on(event: 'resize', listener: () => void): unknown;
  off(event: 'resize', listener: () => void): unknown;
}

/**
 * Alternate screen + raw mode, entered and left as one unit. `leave()` is
 * idempotent and safe to call from a signal handler, an exit hook and the
 * normal path in any order.
 */
export class TerminalScreen {
  private entered = false;

  constructor(
    private readonly stdin: TuiStdin,
    private readonly stdout: TuiStdout,
    private readonly onResize: () => void
  ) {}

  get active(): boolean {
    return this.entered;
  }

  enter(): void {
    if (this.entered) return;
    this.entered = true;
    this.stdout.write(`${ALT_SCREEN_ON}${CURSOR_HIDE}`);
    if (this.stdin.isTTY) this.stdin.setRawMode?.(true);
    this.stdin.resume();
    this.stdout.on('resize', this.onResize);
  }

  leave(): void {
    if (!this.entered) return;
    this.entered = false;
    this.stdout.off('resize', this.onResize);
    if (this.stdin.isTTY) this.stdin.setRawMode?.(false);
    this.stdin.pause();
    this.stdout.write(`${CURSOR_SHOW}${ALT_SCREEN_OFF}`);
  }
}
