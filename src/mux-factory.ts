/**
 * @fileoverview Factory for creating the terminal multiplexer (`tmux` or `pty-daemon`).
 *
 * @module mux-factory
 */

import type { TerminalMultiplexer } from './mux-interface.js';
import { PtyDaemonMux } from './pty-daemon/mux.js';
import { TmuxManager } from './tmux-manager.js';

export interface SelectMuxBackendOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

/**
 * Pick which multiplexer backend to instantiate.
 *
 * `CONCLAVEHUB_MUX=pty` (or `pty-daemon`) forces the PTY daemon on any OS so
 * Linux CI and local dev can exercise it; `CONCLAVEHUB_MUX=tmux` forces tmux.
 * Otherwise Windows uses `pty-daemon` and POSIX/WSL uses `tmux`.
 */
export function selectMuxBackend(opts: SelectMuxBackendOptions = {}): 'tmux' | 'pty-daemon' {
  const override = (opts.env ?? process.env).CONCLAVEHUB_MUX?.trim().toLowerCase();
  if (override === 'pty' || override === 'pty-daemon') {
    return 'pty-daemon';
  }
  if (override === 'tmux') {
    return 'tmux';
  }
  return (opts.platform ?? process.platform) === 'win32' ? 'pty-daemon' : 'tmux';
}

/**
 * Create a TerminalMultiplexer instance.
 *
 * Requires tmux to be installed when using the tmux backend.
 */
export function createMultiplexer(opts: SelectMuxBackendOptions = {}): TerminalMultiplexer {
  const backend = selectMuxBackend(opts);
  if (backend === 'pty-daemon') {
    console.log('[MuxFactory] Using pty-daemon backend');
    return new PtyDaemonMux();
  }

  if (!TmuxManager.isTmuxAvailable()) {
    throw new Error('tmux not found. Install: sudo apt install tmux');
  }

  console.log('[MuxFactory] Using tmux backend');
  return new TmuxManager();
}
