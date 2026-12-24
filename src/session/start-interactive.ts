/**
 * @fileoverview Starts the agent CLI, in tmux or in a PTY of its own.
 */
import * as pty from 'node-pty';
import { probeDockerCliVersion } from '../docker-hosts.js';
import { probeRemoteCliVersion } from '../remote-hosts.js';
import { getClaudeCliVersion, getClaudeBinaryPath, spawnPtyWithHelperRepair } from '../utils/index.js';
import { getCli } from '../config/cli-registry/registry.js';
import { resolveSessionCliVersion } from '../utils/cli-resolver.js';
import { buildInteractiveArgs, buildClaudeEnv } from '../session-cli-builder.js';
import type { Session } from '../session.js';
import { FOCUS_ESCAPE_FILTER } from './limits.js';
import { isExternalCliMode, getModeLabel, cliNeedsVersionProbe } from './cli-traits.js';
import { LaunchRefusedError } from './session-errors.js';

/** What this file reads and calls on the session. */
type Host = Pick<
  Session,
  | '_activityStreak'
  | '_adopt'
  | '_advisorModel'
  | '_allowedTools'
  | '_antigravityConfig'
  | '_armPaneSettle'
  | '_assertLaunchAllowed'
  | '_awaitingIdleConfirmation'
  | '_buildRespawnPaneOptions'
  | '_claudeMode'
  | '_claudeSessionChain'
  | '_claudeSessionId'
  | '_clearScreenBlocked'
  | '_cliAccountType'
  | '_cliLatestVersion'
  | '_cliModel'
  | '_cliVersion'
  | '_closing'
  | '_codexConfig'
  | '_copilotConfig'
  | '_deepSeekConfig'
  | '_detectInteractiveActivity'
  | '_docker'
  | '_effort'
  | '_envOverrides'
  | '_expensiveProcessTimer'
  | '_failAdoptedStart'
  | '_geminiConfig'
  | '_grokConfig'
  | '_handleTerminalOutput'
  | '_interactiveStartedAt'
  | '_isStopped'
  | '_jcodeConfig'
  | '_keepWarmEnabled'
  | '_lastExpensiveProcessTime'
  | '_lastPaneProbeTrustDialog'
  | '_lastTrustDialogScanAt'
  | '_maybeAcceptTrustDialog'
  | '_model'
  | '_mux'
  | '_muxSession'
  | '_name'
  | '_niceConfig'
  | '_notePtySpawnGeometry'
  | '_ompConfig'
  | '_openCodeConfig'
  | '_owner'
  | '_parentSessionId'
  | '_pendingCleanData'
  | '_piConfig'
  | '_pid'
  | '_processExpensiveParsers'
  | '_promptCheckInterval'
  | '_promptCheckTimeout'
  | '_ptyExitBreaker'
  | '_refreshCliNamePin'
  | '_remote'
  | '_resetBuffers'
  | '_respawnBlocked'
  | '_resumeSessionId'
  | '_setupOrAttachMuxSession'
  | '_status'
  | '_terminalBuffer'
  | '_tmuxHistoryLimit'
  | '_trustDialogAttempts'
  | '_trustDialogTimer'
  | '_useMux'
  | '_withCustomModelLaunchModel'
  | 'activityTimeout'
  | 'cliPinnedName'
  | 'emit'
  | 'id'
  | 'mode'
  | 'ptyProcess'
  | 'workingDir'
>;

// Pre-compiled patterns for hot paths (avoid regex compilation per call)
/** Pattern to strip leading ANSI escapes and whitespace from terminal buffer */
// eslint-disable-next-line no-control-regex
export const LEADING_ANSI_WHITESPACE_PATTERN = /^(\x1b\[\??[\d;]*[A-Za-z]|[\s\r\n])+/;

/** Pattern to match Ctrl+L (form feed) characters */
// eslint-disable-next-line no-control-regex
export const CTRL_L_PATTERN = /\x0c/g;

/** Delay before the in-container Claude CLI version probe (lets the container start). */
export const DOCKER_CLI_VERSION_PROBE_DELAY_MS = 3000;

/** Delay before the over-ssh Claude CLI version probe (keeps session start off the ssh round-trip). */
export const REMOTE_CLI_VERSION_PROBE_DELAY_MS = 3000;

/**
 * Event signatures emitted by the Session class.
 * Subscribe using `session.on('eventName', handler)`.
 */

export const EXPENSIVE_PROCESS_INTERVAL_MS = 150;

export async function startInteractive(session: Host): Promise<void> {
  if (session.ptyProcess) {
    throw new Error('Session already has a running process');
  }
  if (session._closing) {
    throw new Error('Session is being closed');
  }

  await session._refreshCliNamePin();

  // Bounds the workspace-trust scan (see _maybeAcceptTrustDialog). Stamped here
  // rather than at PTY spawn so a slow mux attach still counts as startup.
  session._interactiveStartedAt = Date.now();
  session._trustDialogAttempts = 0;
  session._lastTrustDialogScanAt = 0;
  session._lastPaneProbeTrustDialog = false; // the last pane's verdict, not this one's
  if (session._trustDialogTimer) {
    clearTimeout(session._trustDialogTimer);
    session._trustDialogTimer = null;
  }

  // COD-118: if the PTY exit breaker has tripped (repeated non-zero exits in a
  // short window), refuse to respawn. This is the uniform choke point that stops
  // automatic recovery/reconnect callers from re-creating a crash-looping PTY.
  // An explicit user restart clears it via resetRespawnBreaker().
  if (session._respawnBlocked) {
    throw new Error(
      'Respawn blocked: interactive PTY exited non-zero too many times in a short window (circuit breaker tripped). Restart the session to clear it.'
    );
  }

  session._resetBuffers();

  const modeLabel = getModeLabel(session.mode);
  console.log(
    `[Session] Starting interactive ${modeLabel} session` + (session._useMux ? ` (with ${session._mux!.backend})` : '')
  );

  probeCliVersion(session);

  // ⚠️ Kept here, because the "third reset point" below runs unconditionally
  // AFTER the mux branch and would otherwise stomp the restored conversation
  // straight back to the launch id.
  const restoredConversation = await attachInteractiveMux(session);

  // Fallback to direct PTY if mux is not used
  const ptyProcess = session.ptyProcess ?? (await spawnDirectClaudePty(session));

  // Set claudeSessionId — when resuming, the Claude conversation ID is the resumed one.
  // Mirrors the mux branch above and must not clobber it: this line runs
  // unconditionally after both the mux and direct-PTY paths, so it also needs
  // the ompConfig and codexConfig fallbacks or it stomps the mux branch's
  // correctly-resolved OMP/codex alias back to this.id on every mux/plain-
  // reattach boot recovery (the "third reset point" — see DECISIONS.md).
  // For the same reason it needs `restoredConversation`: on a RESTORED mux
  // attach the CLI never stopped and may have `/clear`ed before the restart,
  // so the launch id is a lie and the chain's tail is the live conversation.
  // It is empty on every other path, so those paths keep the alias chain.
  session._claudeSessionId =
    restoredConversation ||
    session._resumeSessionId ||
    session._ompConfig?.resumeSessionId ||
    session._codexConfig?.resumeSessionId ||
    session.id;

  session._pid = ptyProcess.pid;
  console.log('[Session] Interactive PTY spawned with PID:', session._pid);

  ptyProcess.onData((rawData) => onInteractiveData(session, rawData));
  ptyProcess.onExit(({ exitCode }) => onInteractiveExit(session, exitCode));
}

/** Asks the CLI for its version when its banner cannot be trusted to show it. */
export function probeCliVersion(session: Host): void {
  // Seed the CLI version deterministically for LOCAL Claude sessions. The
  // banner scrape in parseClaudeCodeInfo() is unreliable — newer Claude Code
  // builds don't print "Claude Code vX.Y.Z" at startup and resumed sessions
  // never show it — which left cliVersion undefined and silently disabled
  // wheel-forwarding to Claude's own transcript (the only route to history in
  // repaint/alt-screen mode; issue #154). Remote sessions run claude on
  // another host, so a local probe wouldn't reflect their version; they get
  // their own over-ssh probe below. Cached process-wide, best-effort. An adopted
  // session's agent is a process someone else started, possibly elsewhere, so
  // the local binary says nothing about it either.
  if (
    cliNeedsVersionProbe(session.mode) &&
    !session._remote &&
    !session._docker &&
    !session._adopt &&
    !session._cliVersion
  ) {
    const probedVersion = resolveSessionCliVersion(session.mode);
    if (probedVersion) {
      session._cliVersion = probedVersion;
      session.emit('cliInfoUpdated', {
        version: session._cliVersion,
        model: session._cliModel,
        accountType: session._cliAccountType,
        latestVersion: session._cliLatestVersion,
      });
    }
  }

  // Docker sessions run claude INSIDE the container, so the local probe above
  // reports the HOST claude (wrong version, and leaving cliVersion undefined
  // silently disables wheel-forwarding, #154). Probe the IN-CONTAINER version
  // instead — deferred so the container is up after the mux attach below.
  if (cliNeedsVersionProbe(session.mode) && session._docker && !session._cliVersion) {
    const dockerMeta = session._docker;
    setTimeout(() => {
      if (session._isStopped || session._cliVersion) return;
      void probeDockerCliVersion(dockerMeta, session.mode)
        .then((version) => {
          if (!version || session._isStopped || session._cliVersion) return;
          session._cliVersion = version;
          session.emit('cliInfoUpdated', {
            version: session._cliVersion,
            model: session._cliModel,
            accountType: session._cliAccountType,
            latestVersion: session._cliLatestVersion,
          });
        })
        .catch(() => {
          /* best-effort */
        });
    }, DOCKER_CLI_VERSION_PROBE_DELAY_MS);
  }

  // Remote sessions run claude on ANOTHER HOST, so neither the local nor the
  // docker probe applies, and the banner-scrape fallback they were left with
  // is the unreliable path #154 was filed for, so remote Claude cases silently
  // never got wheel-forwarding (noted in the #205 analysis). Probe over ssh,
  // deferred so session start never waits on the ssh round-trip.
  if (cliNeedsVersionProbe(session.mode) && session._remote && !session._cliVersion) {
    const remoteMeta = session._remote;
    setTimeout(() => {
      if (session._isStopped || session._cliVersion) return;
      void probeRemoteCliVersion(remoteMeta, session.mode)
        .then((version) => {
          if (!version || session._isStopped || session._cliVersion) return;
          session._cliVersion = version;
          session.emit('cliInfoUpdated', {
            version: session._cliVersion,
            model: session._cliModel,
            accountType: session._cliAccountType,
            latestVersion: session._cliLatestVersion,
          });
        })
        .catch(() => {
          /* best-effort */
        });
    }, REMOTE_CLI_VERSION_PROBE_DELAY_MS);
  }
}

/**
 * Creates or attaches the tmux session of an interactive CLI.
 * @returns the conversation the pane was already on, or undefined for a fresh start.
 */
export async function attachInteractiveMux(session: Host): Promise<string | undefined> {
  let restoredConversation: string | undefined;

  // If mux wrapping is enabled, create or attach to a mux session
  if (session._useMux && session._mux) {
    try {
      const { isRestored, respawnedResumeId, respawnedDeadPane } = await session._setupOrAttachMuxSession({
        // Single source of truth shared with reattachRemote() (COD-108).
        respawnPaneOptions: session._buildRespawnPaneOptions(),
        createSessionOptions: session._withCustomModelLaunchModel({
          sessionId: session.id,
          workingDir: session.workingDir,
          mode: session.mode,
          name: session._name,
          cliName: session.cliPinnedName,
          niceConfig: session._niceConfig,
          model: session._model,
          claudeMode: session._claudeMode,
          allowedTools: session._allowedTools,
          openCodeConfig: session._openCodeConfig,
          codexConfig: session._codexConfig,
          geminiConfig: session._geminiConfig,
          antigravityConfig: session._antigravityConfig,
          piConfig: session._piConfig,
          grokConfig: session._grokConfig,
          copilotConfig: session._copilotConfig,
          jcodeConfig: session._jcodeConfig,
          deepSeekConfig: session._deepSeekConfig,
          ompConfig: session._ompConfig,
          resumeSessionId: session._resumeSessionId,
          envOverrides: session._envOverrides,
          effort: session._effort,
          advisorModel: session._advisorModel,
          keepWarm: session._keepWarmEnabled,
          spawnedByAgent: !!session._parentSessionId,
          historyLimit: session._tmuxHistoryLimit,
          remote: session._remote,
          docker: session._docker,
          adopt: session._adopt,
          owner: session._owner,
        }),
        spawnErrLabel: 'mux attachment',
      });

      // Set claudeSessionId — when resuming, the Claude conversation ID is the
      // resumed one. `_pinOmpRespawnId()` (called just above, inside
      // `_setupOrAttachMuxSession()`'s dead-pane branch) may have JUST aliased
      // this to omp's own session uuid — that already-resolved id must win
      // over the generic `this.id` fallback, or this line clobbers it back
      // to the ConclaveHub id
      // on every single respawn. codex needs the same fallback for the same
      // reason: its thread id lives in `_codexConfig`, so without it every
      // respawn drops a resumed codex session's alias and its Past-Sessions
      // row springs back as a duplicate that still resumes.
      // ⚠️ A RESTORED mux session is the one case where the launch id is a
      // lie: the CLI never stopped, so a `/clear` before the ConclaveHub restart
      // already moved it to a conversation `this.id` knows nothing about. The
      // persisted chain's tail is that conversation, reported first-hand by
      // the CLI's own hook, so it outranks every fallback here. A NEW pane has
      // an empty chain and falls through to the resume/alias fallbacks.
      //
      // A dead-pane respawn is NOT that case for a CLI whose relaunch the resume
      // pin walk governs (`launch.chain === 'fallback'`): the CLI did stop, and
      // the walk may have passed over a chain tail with no transcript behind it,
      // so the conversation is whatever the respawn actually resumed. Undefined
      // there means the pane launched unpinned, which the fallbacks below name.
      const pinGovernsRespawn = respawnedDeadPane && getCli(session.mode)?.launch.chain === 'fallback';
      restoredConversation = pinGovernsRespawn
        ? respawnedResumeId
        : isRestored
          ? session._claudeSessionChain[session._claudeSessionChain.length - 1]
          : undefined;
      session._claudeSessionId =
        restoredConversation ||
        session._resumeSessionId ||
        session._ompConfig?.resumeSessionId ||
        session._codexConfig?.resumeSessionId ||
        session.id;

      // For NEW mux sessions: wait for readiness then clean buffer
      // For RESTORED mux sessions: leave the buffer alone - client will fetch it on tab switch
      if (!isRestored) {
        if (isExternalCliMode(session.mode)) {
          // External CLIs use custom TUIs — no ❯ prompt to detect.
          // Wait for TUI to stabilize (output stops changing), then mark ready.
          // Don't clear the buffer — the TUI's initial render IS the useful content.
          // Emit needsRefresh so the client fetches the full buffer once the TUI has rendered.
          session._armPaneSettle(false);
        } else {
          // Claude mode: wait for ❯ prompt
          session._promptCheckInterval = setInterval(() => {
            // Wait for the prompt character (❯) which means Claude is fully initialized
            const bufferValue = session._terminalBuffer.value;
            if (bufferValue.includes('❯') || bufferValue.includes('\u276f')) {
              if (session._promptCheckInterval) {
                clearInterval(session._promptCheckInterval);
                session._promptCheckInterval = null;
              }
              if (session._promptCheckTimeout) {
                clearTimeout(session._promptCheckTimeout);
                session._promptCheckTimeout = null;
              }
              // Clean the buffer - remove mux init junk before actual content
              // Strip: cursor movement (\x1b[nA/B/C/D), positioning (\x1b[n;nH),
              // clear screen (\x1b[2J), scroll region (\x1b[n;nr), and whitespace
              session._terminalBuffer.set(bufferValue.replace(LEADING_ANSI_WHITESPACE_PATTERN, ''));
              // Signal client to refresh
              session.emit('clearTerminal');
            }
          }, 50);
          // Timeout after 5 seconds if prompt not found
          session._promptCheckTimeout = setTimeout(() => {
            if (session._promptCheckInterval) {
              clearInterval(session._promptCheckInterval);
              session._promptCheckInterval = null;
            }
            session._promptCheckTimeout = null;
          }, 5000);
        }
      } else {
        session._armPaneSettle(true);
      }
    } catch (err) {
      // A refused launch is an answer, not a tmux failure: it must not fall through to
      // the direct PTY below, which would start the very process that was refused.
      if (err instanceof LaunchRefusedError) throw err;
      if (session._adopt) session._failAdoptedStart(err);
      console.error('[Session] Failed to create mux session, falling back to direct PTY:', err);
      session._useMux = false;
      session._muxSession = null;
    }
  }
  return restoredConversation;
}

/** Starts Claude in a PTY of its own, for a machine without tmux. */
export async function spawnDirectClaudePty(session: Host): Promise<pty.IPty> {
  // Every external CLI requires tmux and has NO direct-PTY fallback, because its
  // secrets are injected with socket-scoped `tmux setenv` and so must never touch a
  // spawn command line. DeepSeek additionally needs it for the HERDR_* status-bridge
  // triple, without which the mode silently loses its definitive idle/blocked signals.
  //
  // Refusing is the only safe answer: falling back to a direct PTY would start the CLI
  // unauthenticated (or, worse, tempt a future change into passing the key as an
  // argument, where every process on the box can read it).
  if (getCli(session.mode)?.capabilities.requiresMux) {
    throw new Error(`${getModeLabel(session.mode)} sessions require tmux. Direct PTY fallback is not supported.`);
  }
  if (session._adopt) session._failAdoptedStart(new Error('tmux is not available'));
  // A new agent process on this path too: asked first (see `_launchGuard`).
  await session._assertLaunchAllowed();
  try {
    // Pass --session-id to use the SAME ID as the ConclaveHub session
    // This ensures subagents can be directly matched to the correct tab.
    // No plan-usage statusLine exporter on this path: the ephemeral
    // `--settings` injection (resolveStatusLineCliCommand, hooks-config.ts)
    // is wired into the tmux spawn builders only, so a direct-PTY session
    // has no Claude telemetry in the header chip. Documented in
    // architecture-invariants (Plan-usage chip); tmux is the supported path.
    const args = buildInteractiveArgs(
      session.id,
      session._claudeMode,
      session._model,
      session._allowedTools,
      session._effort,
      session.cliPinnedName,
      getClaudeCliVersion(),
      session._advisorModel
    );
    session.ptyProcess = spawnPtyWithHelperRepair(() =>
      pty.spawn(getClaudeBinaryPath(), args, {
        name: 'xterm-256color',
        cols: 120,
        rows: 40,
        cwd: session.workingDir,
        // Merge envOverrides after buildClaudeEnv so user settings shadow defaults.
        env: { ...buildClaudeEnv(session.id), ...(session._envOverrides ?? {}) },
      })
    );
    session._notePtySpawnGeometry(120, 40);
    return session.ptyProcess;
  } catch (spawnErr) {
    console.error('[Session] Failed to spawn Claude PTY:', spawnErr);
    session._status = 'stopped';
    session.emit('error', `Failed to start Claude: ${spawnErr}`);
    throw new Error(`Failed to spawn Claude process: ${spawnErr}`);
  }
}

export function onInteractiveData(session: Host, rawData: string): void {
  // Filter out focus escape sequences and Ctrl+L (form feed)
  const data = rawData.replace(FOCUS_ESCAPE_FILTER, '').replace(CTRL_L_PATTERN, ''); // Remove Ctrl+L
  if (!data) return; // Skip if only filtered sequences

  session._handleTerminalOutput(data);

  // === Auto-accept workspace trust dialog ===
  session._maybeAcceptTrustDialog();

  // === Idle/working detection runs on every chunk (latency-sensitive) ===
  session._detectInteractiveActivity(data);

  // === Expensive processing (ANSI strip, Ralph, bash parser) is throttled ===
  // Instead of running regex-heavy parsers on every PTY chunk, we accumulate
  // raw data and process at most every EXPENSIVE_PROCESS_INTERVAL_MS.
  // This dramatically reduces CPU load with multiple busy sessions.
  const now = Date.now();
  const elapsed = now - session._lastExpensiveProcessTime;
  if (elapsed >= EXPENSIVE_PROCESS_INTERVAL_MS) {
    // Process immediately — include any previously accumulated data
    session._lastExpensiveProcessTime = now;
    const accumulated = session._pendingCleanData ? session._pendingCleanData + data : data;
    session._pendingCleanData = '';
    if (session._expensiveProcessTimer) {
      clearTimeout(session._expensiveProcessTimer);
      session._expensiveProcessTimer = null;
    }
    session._processExpensiveParsers(accumulated);
  } else {
    // Accumulate for deferred processing
    session._pendingCleanData += data;
    // Cap accumulated size to prevent unbounded growth
    if (session._pendingCleanData.length > 64 * 1024) {
      session._pendingCleanData = session._pendingCleanData.slice(-32 * 1024);
    }
    // Schedule deferred processing if not already scheduled
    if (!session._expensiveProcessTimer) {
      session._expensiveProcessTimer = setTimeout(() => {
        session._expensiveProcessTimer = null;
        session._lastExpensiveProcessTime = Date.now();
        const pending = session._pendingCleanData;
        session._pendingCleanData = '';
        if (pending) {
          session._processExpensiveParsers(pending);
        }
      }, EXPENSIVE_PROCESS_INTERVAL_MS - elapsed);
    }
  }
}

export function onInteractiveExit(session: Host, exitCode: number): void {
  console.log('[Session] Interactive PTY exited with code:', exitCode);
  // COD-118: record the exit in the circuit breaker BEFORE status bookkeeping.
  // A clean (0) exit resets the counter; rapid non-zero repeats trip it.
  const breakerResult = session._ptyExitBreaker.recordExit(exitCode, Date.now());
  session.ptyProcess = null;
  session._pid = null;
  session._status = 'idle';
  session._awaitingIdleConfirmation = false;
  session._activityStreak = null;
  // Clear all timers to prevent memory leaks
  if (session.activityTimeout) {
    clearTimeout(session.activityTimeout);
    session.activityTimeout = null;
  }
  if (session._promptCheckInterval) {
    clearInterval(session._promptCheckInterval);
    session._promptCheckInterval = null;
  }
  if (session._promptCheckTimeout) {
    clearTimeout(session._promptCheckTimeout);
    session._promptCheckTimeout = null;
  }
  // Clear expensive processing timer and flush any pending data
  if (session._expensiveProcessTimer) {
    clearTimeout(session._expensiveProcessTimer);
    session._expensiveProcessTimer = null;
  }
  session._pendingCleanData = '';
  // Nothing reads this pane any more, so a dialog on it can no longer be seen to
  // close: drop the state (and its timer) while the listeners are still attached.
  // A re-attach re-reads the screen and raises it again if the dialog is still up.
  session._clearScreenBlocked();
  // If using mux, mark the session as detached but don't kill it
  if (session._muxSession && session._mux) {
    session._mux.setAttached(session.id, false);
  }
  // COD-118: if the breaker tripped, surface an error state and block the NEXT
  // respawn so recovery/reconnect callers stop looping. Still emit 'exit' below
  // for normal cleanup. Cleared by an explicit user restart (resetRespawnBreaker()).
  if (breakerResult.tripped && !session._respawnBlocked) {
    session._respawnBlocked = true;
    session._status = 'error';
    console.error(
      `[Session] PTY exit circuit breaker tripped for ${session.id} (${breakerResult.count} non-zero exits within window); blocking respawn.`
    );
    session.emit('respawnBreakerTripped', { count: breakerResult.count });
  }
  session.emit('exit', exitCode);
}
