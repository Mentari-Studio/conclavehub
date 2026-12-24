/**
 * @fileoverview Starts a plain shell tab.
 */
import * as pty from 'node-pty';
import { spawnPtyWithHelperRepair, resolveLocalShell } from '../utils/index.js';
import { buildShellEnv } from '../session-cli-builder.js';
import type { Session } from '../session.js';
import { FOCUS_ESCAPE_FILTER } from './limits.js';
import { LaunchRefusedError } from './session-errors.js';

/** What this file reads and calls on the session. */
type Host = Pick<
  Session,
  | '_adopt'
  | '_closing'
  | '_docker'
  | '_envOverrides'
  | '_failAdoptedStart'
  | '_handleTerminalOutput'
  | '_isWorking'
  | '_mux'
  | '_muxSession'
  | '_name'
  | '_niceConfig'
  | '_notePtySpawnGeometry'
  | '_owner'
  | '_pid'
  | '_remote'
  | '_resetBuffers'
  | '_setupOrAttachMuxSession'
  | '_shellIdleTimer'
  | '_status'
  | '_terminalBuffer'
  | '_tmuxHistoryLimit'
  | '_useMux'
  | 'activityTimeout'
  | 'emit'
  | 'id'
  | 'ptyProcess'
  | 'workingDir'
>;

/**
 * Starts a plain shell session (bash/zsh) without Claude CLI.
 *
 * Useful for debugging, testing, or when you just need a terminal.
 * Uses the user's default shell from $SHELL or falls back to /bin/bash.
 *
 * @throws {Error} If a process is already running in this session
 *
 * @example
 * ```typescript
 * const session = new Session({ workingDir: '/project', mode: 'shell' });
 * await session.startShell();
 * session.write('ls -la\r');
 * ```
 */
export async function startShell(session: Host): Promise<void> {
  if (session.ptyProcess) {
    throw new Error('Session already has a running process');
  }
  if (session._closing) {
    throw new Error('Session is being closed');
  }

  session._resetBuffers();

  // Use user's default shell, falling back to a shell that actually exists.
  // Shared with the tmux pane command so both paths launch the same binary.
  const shell = resolveLocalShell();
  console.log(
    '[Session] Starting shell session with:',
    shell + (session._useMux ? ` (with ${session._mux!.backend})` : '')
  );

  await attachShellMux(session);

  // Fallback to direct PTY if mux is not used
  if (!session.ptyProcess) {
    if (session._adopt) session._failAdoptedStart(new Error('tmux is not available'));
    try {
      session.ptyProcess = spawnPtyWithHelperRepair(() =>
        pty.spawn(shell, [], {
          name: 'xterm-256color',
          cols: 120,
          rows: 40,
          cwd: session.workingDir,
          env: buildShellEnv(session.id),
        })
      );
      session._notePtySpawnGeometry(120, 40);
    } catch (spawnErr) {
      console.error('[Session] Failed to spawn shell PTY:', spawnErr);
      session._status = 'stopped';
      session.emit('error', `Failed to start shell: ${spawnErr}`);
      throw new Error(`Failed to spawn shell process: ${spawnErr}`);
    }
  }

  session._pid = session.ptyProcess.pid;
  console.log('[Session] Shell PTY spawned with PID:', session._pid);

  session.ptyProcess.onData((rawData: string) => {
    // Filter out focus escape sequences
    const data = rawData.replace(FOCUS_ESCAPE_FILTER, '');
    if (!data) return; // Skip if only focus sequences

    session._handleTerminalOutput(data);
  });

  session.ptyProcess.onExit(({ exitCode }) => {
    console.log('[Session] Shell PTY exited with code:', exitCode);
    session.ptyProcess = null;
    session._pid = null;
    session._status = 'idle';
    // Clear timers to prevent memory leaks
    if (session._shellIdleTimer) {
      clearTimeout(session._shellIdleTimer);
      session._shellIdleTimer = null;
    }
    if (session.activityTimeout) {
      clearTimeout(session.activityTimeout);
      session.activityTimeout = null;
    }
    // If using mux, mark the session as detached but don't kill it
    if (session._muxSession && session._mux) {
      session._mux.setAttached(session.id, false);
    }
    session.emit('exit', exitCode);
  });

  // Mark as idle after a short delay (shell is ready)
  session._shellIdleTimer = setTimeout(() => {
    session._shellIdleTimer = null;
    session._status = 'idle';
    session._isWorking = false;
    session.emit('idle');
  }, 500);
}

/** Creates or attaches the tmux session of a shell tab. */
export async function attachShellMux(session: Host): Promise<void> {
  // If mux wrapping is enabled, create or attach to a mux session
  if (session._useMux && session._mux) {
    try {
      const { isRestored } = await session._setupOrAttachMuxSession({
        respawnPaneOptions: {
          sessionId: session.id,
          workingDir: session.workingDir,
          mode: 'shell',
          niceConfig: session._niceConfig,
          envOverrides: session._envOverrides,
          historyLimit: session._tmuxHistoryLimit,
          remote: session._remote,
          docker: session._docker,
          adopt: session._adopt,
          owner: session._owner,
        },
        createSessionOptions: {
          sessionId: session.id,
          workingDir: session.workingDir,
          mode: 'shell',
          name: session._name,
          niceConfig: session._niceConfig,
          envOverrides: session._envOverrides,
          historyLimit: session._tmuxHistoryLimit,
          remote: session._remote,
          docker: session._docker,
          adopt: session._adopt,
          owner: session._owner,
        },
        spawnErrLabel: 'shell mux attachment',
      });

      // For NEW sessions: clear by sending 'clear' command to the shell
      // For RESTORED sessions: don't clear - we want to see the existing output
      // ⚠️ Never for an ADOPTED one: this pane is someone else's, so the write would land
      // on their half-typed command and submit it (measured), or in whatever is reading
      // stdin. `shell` is also the mode of anything the classifier cannot name.
      if (!isRestored && !session._adopt) {
        setTimeout(() => {
          if (session.ptyProcess) {
            session._terminalBuffer.clear();
            session.ptyProcess.write('clear\n');
          }
        }, 100);
      }
    } catch (err) {
      // As in startInteractive(): a refused launch never falls back to a direct PTY.
      if (err instanceof LaunchRefusedError) throw err;
      if (session._adopt) session._failAdoptedStart(err);
      console.error('[Session] Failed to create mux session, falling back to direct PTY:', err);
      session._useMux = false;
      session._muxSession = null;
    }
  }
}
