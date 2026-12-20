/**
 * @fileoverview Format PTY daemon headless-xterm captures to match
 * `TmuxManager.capturePaneBuffer` output and metadata.
 *
 * @module pty-daemon/capture-format
 */

import type { PaneCaptureOptions } from '../mux-interface.js';
import { formatCursorRestore, formatPaneSnapshot, hasVisibleContent, normalizeScrollbackEol } from '../tmux-manager.js';
import type { SessionCaptureResult } from './session-host.js';

/**
 * Format a daemon capture result into the ANSI replay string expected by
 * ConclaveHub's terminal replay and response viewer, populating `opts`
 * geometry/history/alternate metadata when provided.
 */
export function formatDaemonCaptureBuffer(cap: SessionCaptureResult, opts?: PaneCaptureOptions): string {
  const geometry = {
    cols: cap.cols,
    rows: cap.rows,
    cursorX: cap.cursorX,
    cursorY: cap.cursorY,
    historyLines: cap.historyLines,
    alternateOn: cap.alternateOn,
  };

  if (opts) {
    opts.capturedGeometry = { cols: cap.cols, rows: cap.rows };
    opts.capturedHistoryLines = cap.historyLines;
    opts.capturedAlternateOn = cap.alternateOn;
  }

  const normalized = cap.text.replace(/\r\n/g, '\n');

  if (opts?.fullHistory === true) {
    const trimmed = normalized.replace(/\n$/, '');
    if (!hasVisibleContent(trimmed)) return '';
    return `${normalizeScrollbackEol(trimmed)}\x1b[0m${formatCursorRestore(geometry)}`;
  }

  const buffer = normalized.replace(/\n+$/g, '');
  return formatPaneSnapshot(buffer.split('\n'), geometry);
}
