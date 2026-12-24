/**
 * @fileoverview Limits and small checks that several parts of a session share.
 */

// How long after construction a RECOVERED session's wire activity stamp keeps
// its restored previous-run value. Recovery attaches every pane at boot and the
// attach repaint arrives as ordinary PTY output; without this window that
// repaint would overwrite every restored stamp within the same second, which is
// exactly the restart flattening the restore exists to prevent. Real actions
// (input, task assignment, respawn) always stamp through it.
export const WIRE_ACTIVITY_SETTLE_MS = 15_000;

// Filter out terminal focus escape sequences (focus in/out reports)
// ^[[I (focus in), ^[[O (focus out), and the enable/disable sequences
// eslint-disable-next-line no-control-regex
export const FOCUS_ESCAPE_FILTER = /\x1b\[\?1004[hl]|\x1b\[[IO]/g;

export const IS_TEST_MODE = !!process.env.VITEST;

/** Held entries per lease. A lease lasts milliseconds; past this the caller backs off. */
export const MAX_GUARDED_HELD_INPUTS = 256;

/** Held bytes per lease (16 browser frames at the 64 KiB frame cap). */
export const MAX_GUARDED_HELD_BYTES = 16 * 64 * 1024;

/**
 * A desktop sizing claim only blocks small-viewport resizes while the
 * desktop is RECENTLY ACTIVE (claim registration or typed input within this
 * window). An abandoned-but-connected desktop tab (left open at home, screen
 * locked) must not hold a phone's view hostage: without this, the phone
 * renders a desktop-width stream in a narrow xterm — mid-word wraps, tmux
 * dot-fill, and Ink overdraw soup (the 0.9.8–0.9.12 mobile regression).
 */
export const DESKTOP_CLAIM_IDLE_MS = 90_000;

/** How long tmux gets to read the nudged size before the real one. */
export const FORCED_RESIZE_NUDGE_MS = 60;
