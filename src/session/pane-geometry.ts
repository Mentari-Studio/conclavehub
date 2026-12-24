/**
 * @fileoverview The size of the pane, and which screen decides it.
 */
import { execFileSync } from 'node:child_process';
import type { Session } from '../session.js';
import { ResizeViewportType } from './session-types.js';
import { DESKTOP_CLAIM_IDLE_MS, FORCED_RESIZE_NUDGE_MS } from './limits.js';

/** What this file reads and calls on the session. */
type Host = Pick<
  Session,
  | '_desktopSizeClaims'
  | '_guardedGeometryRevision'
  | '_lastDesktopActivityAt'
  | '_lastDesktopDims'
  | '_mobileSizeOverride'
  | '_muxSession'
  | '_ptyCols'
  | '_ptyRows'
  | '_useMux'
  | 'applyResize'
  | 'ptyProcess'
>;

// Note: Claude CLI PATH resolution moved to session-cli-builder.ts (buildClaudeEnv)

/** PTY fallback geometry when tmux can't be queried (matches pre-#80 hardcoded values). */
export const DEFAULT_PTY_COLS = 120;

export const DEFAULT_PTY_ROWS = 40;

export const TMUX_DISPLAY_TIMEOUT_MS = 2000;

/**
 * Ask tmux for the current window geometry of `muxName` so a re-attaching PTY
 * client can spawn at the same size and avoid the resize-flicker / scrollback
 * loss documented in #80. Returns `{ cols: 120, rows: 40 }` on any failure
 * (tmux dead, muxName unknown, malformed output) — caller never has to
 * differentiate "tmux unreachable" from "size 120x40".
 *
 * `socket` MUST be the same dedicated socket the session lives on (`mux.muxSocket`);
 * querying the default server would never find the session and silently fall back.
 *
 * Argv form (execFileSync, not execSync) keeps `muxName` out of any shell so
 * a hostile session name can't inject options.
 */
export function queryTmuxWindowSize(muxName: string, socket: string): { cols: number; rows: number } {
  try {
    const sizeStr = execFileSync(
      'tmux',
      ['-L', socket, 'display', '-t', muxName, '-p', '#{window_width} #{window_height}'],
      {
        timeout: TMUX_DISPLAY_TIMEOUT_MS,
        encoding: 'utf8',
      }
    ).trim();
    const [w, h] = sizeStr.split(' ').map(Number);
    if (w > 0 && h > 0) {
      return { cols: w, rows: h };
    }
  } catch {
    /* fall back below */
  }
  return { cols: DEFAULT_PTY_COLS, rows: DEFAULT_PTY_ROWS };
}

/**
 * Resizes the PTY terminal dimensions.
 * Skips the resize if dimensions haven't changed to avoid triggering
 * unnecessary Ink full-screen redraws (visible flicker on tab switch).
 *
 * Arbitration: while a desktop connection holds a sizing claim AND has been
 * active within DESKTOP_CLAIM_IDLE_MS, resizes from small viewports
 * (mobile/tablet) are ignored — shrink AND grow would both reflow the
 * desktop view. Once the desktop goes idle, a phone may take the pane (the
 * desktop re-asserts its size on its next typed input via
 * noteDesktopActivity). Without a desktop connected, small viewports
 * control the PTY size freely.
 *
 * @param cols - Number of columns (width in characters)
 * @param rows - Number of rows (height in lines)
 */
export function resize(
  session: Host,
  cols: number,
  rows: number,
  options: { viewportType?: ResizeViewportType; force?: boolean } = {}
): void {
  const isSmallViewport = options.viewportType === 'mobile' || options.viewportType === 'tablet';
  if (options.viewportType === 'desktop') {
    session._lastDesktopDims = { cols, rows };
    session._lastDesktopActivityAt = Date.now();
    session._mobileSizeOverride = false;
  }
  if (isSmallViewport && session._desktopSizeClaims.size > 0) {
    if (Date.now() - session._lastDesktopActivityAt < DESKTOP_CLAIM_IDLE_MS) {
      // Declined. The caller is told nothing here on purpose — the decision
      // belongs to the session, not the socket — but the caller MUST report
      // `ptyGeometry` back afterwards so the asking client can adopt
      // the shape it did not get. Both transports do; see issue #464.
      return;
    }
    session._mobileSizeOverride = true;
  }
  const dimsChanged = cols !== session._ptyCols || rows !== session._ptyRows;
  if (session.ptyProcess && (dimsChanged || options.force)) {
    session._guardedGeometryRevision++;
    session._ptyCols = cols;
    session._ptyRows = rows;
    // ⚠️ A forced resize at an unchanged size is a device asking for the pane
    // back (the Redraw button, a closing pop-out window, the split pane). An
    // unchanged pty sends tmux no SIGWINCH, so tmux never counts this client
    // as the one used last, and while a `conclavehub tui` attach keeps the window
    // on `latest`, its follow hook (TUI_FOLLOW_HOOKS) hands the window back
    // to that terminal at its next key. A one-row nudge first makes this
    // client the latest one, as a real resize does. Under `manual` with no
    // attach the window ignores the client's pty, so the agent sees nothing.
    // Only for a tmux-backed session: on a direct PTY the process is the
    // agent itself, which would get two height changes for nothing (and
    // every height change costs Claude's inline renderer transcript lines).
    if (!dimsChanged && rows > 1 && session._useMux && session._muxSession) {
      nudgeThenResize(session, cols, rows);
      return;
    }
    session.applyResize(cols, rows);
  }
}

export function nudgeThenResize(session: Host, cols: number, rows: number): void {
  const revision = session._guardedGeometryRevision;
  session.ptyProcess?.resize(cols, rows - 1);
  const timer = setTimeout(() => {
    // A newer resize won: it set its own size, so this one has nothing left to do.
    if (revision !== session._guardedGeometryRevision || !session.ptyProcess) return;
    // The pane moves a second time, so guarded input read between the two
    // must see a new revision too.
    session._guardedGeometryRevision++;
    session.applyResize(cols, rows);
  }, FORCED_RESIZE_NUDGE_MS);
  timer.unref?.();
}
