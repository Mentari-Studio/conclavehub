/**
 * @fileoverview Creates, attaches and relaunches the tmux pane of a session.
 */
import { tmpdir } from 'node:os';
import * as pty from 'node-pty';
import { type SessionRemote, type SessionDocker, type SessionAdopt } from '../types.js';
import { claudeTranscriptExists } from '../utils/claude-transcript.js';
import { matchesPattern } from '../config/cli-registry/patterns.js';
import { spawnPtyWithHelperRepair } from '../utils/index.js';
import { getCli } from '../config/cli-registry/registry.js';
import { buildMuxAttachEnv } from '../session-cli-builder.js';
import type { Session } from '../session.js';
import { IS_TEST_MODE } from './limits.js';
import { cliExportsTruecolor } from './cli-traits.js';
import { DEFAULT_PTY_COLS, DEFAULT_PTY_ROWS } from './pane-geometry.js';

/** What this file reads and calls on the session. */
type Host = Pick<
  Session,
  | '_adopt'
  | '_advisorModel'
  | '_allowedTools'
  | '_antigravityConfig'
  | '_assertLaunchAllowed'
  | '_buildRespawnPaneOptions'
  | '_buildRespawnPaneOptionsWithResumePin'
  | '_claudeMode'
  | '_claudeSessionChain'
  | '_codexConfig'
  | '_copilotConfig'
  | '_deepSeekConfig'
  | '_docker'
  | '_effort'
  | '_envOverrides'
  | '_geminiConfig'
  | '_grokConfig'
  | '_jcodeConfig'
  | '_keepWarmEnabled'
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
  | '_pendingEnvUnsets'
  | '_piConfig'
  | '_pinOmpRespawnId'
  | '_refreshCliNamePin'
  | '_remote'
  | '_resumeSessionId'
  | '_tmuxHistoryLimit'
  | '_useMux'
  | '_withCustomModelLaunchModel'
  | '_withPaneLifecycle'
  | 'claudeConfigDir'
  | 'clearPaneExitForNewPane'
  | 'cliPinnedName'
  | 'emit'
  | 'id'
  | 'mode'
  | 'ptyProcess'
  | 'workingDir'
>;

// ============================================================================
// Timing Constants
// ============================================================================

/** Delay after mux session creation before sending commands (300ms) */
export const MUX_STARTUP_DELAY_MS = 300;

/**
 * Echo transport for the test-mode PTY attach. Raw mode disables the tty line
 * discipline, so each input byte flows back exactly once and immediately; without
 * it, tty echo doubles every line and canonical buffering holds bytes until Enter.
 */
export const TEST_PTY_SCRIPT =
  'if (process.stdin.isTTY) process.stdin.setRawMode(true); process.stdin.pipe(process.stdout);';

export function resolveMuxAttachCwd(
  workingDir: string,
  remote?: SessionRemote,
  docker?: SessionDocker,
  adopt?: SessionAdopt
): string {
  // Remote and docker sessions run the CLI elsewhere (ssh / docker exec); the LOCAL
  // wrapper pane never needs the workspace as its cwd, so launch it in /tmp.
  //
  // ⚠️ An ADOPTED session needs the same treatment and does NOT get it from the
  // two checks above: its connection facts live on `adopt.docker`/`adopt.remote`,
  // so `session.docker` is undefined even for an in-container adoption. Its pane
  // only attaches, so no folder on this host means anything to it. Measured against
  // a real container, when `workingDir` still held the foreign pane's cwd: the local
  // PTY spawn inherited `/workspace/pythonserver`, and the session came up with
  // `pid: null` and a blank terminal while the wrapper tmux session and the
  // in-container grouped view had both been created successfully, so it looked
  // half-alive rather than failed.
  return remote || docker || adopt ? tmpdir() : workingDir;
}

/**
 * Starts an interactive Claude CLI session with full terminal support.
 *
 * This spawns Claude CLI in interactive mode with the configured permission
 * mode (default: `--dangerously-skip-permissions`). If mux wrapping is enabled,
 * the session runs inside a tmux session for persistence across disconnects.
 *
 * @throws {Error} If a process is already running in this session
 *
 * @example
 * ```typescript
 * const session = new Session({ workingDir: '/project', useMux: true });
 * await session.startInteractive();
 * session.on('terminal', (data) => process.stdout.write(data));
 * session.write('help me with this code\r');
 * ```
 */
export async function setupOrAttachMuxSession(
  session: Host,
  options: {
    respawnPaneOptions: import('../mux-interface.js').RespawnPaneOptions;
    createSessionOptions: import('../mux-interface.js').CreateSessionOptions;
    spawnErrLabel: string;
  }
): Promise<{ isRestored: boolean; respawnedResumeId?: string; respawnedDeadPane: boolean }> {
  return session._withPaneLifecycle(() => doSetupOrAttachMuxSession(session, options));
}

export async function doSetupOrAttachMuxSession(
  session: Host,
  options: {
    respawnPaneOptions: import('../mux-interface.js').RespawnPaneOptions;
    createSessionOptions: import('../mux-interface.js').CreateSessionOptions;
    spawnErrLabel: string;
  }
): Promise<{ isRestored: boolean; respawnedResumeId?: string; respawnedDeadPane: boolean }> {
  const mux = session._mux!;

  // Verify stale mux session — tmux may have been destroyed (e.g., killed externally).
  // A session that HAD a mux session relaunches its CLI below just like a failed
  // respawn does (tmux kill-server, a tmux crash, an external kill-session), so
  // its transcript collides with the bare `--session-id` the same way. A
  // genuinely new session starts with `_muxSession` null and never sets this.
  let muxSessionVanished = false;
  if (session._muxSession && !mux.muxSessionExists(session._muxSession.muxName)) {
    console.log('[Session] Stale mux session detected (tmux gone):', session._muxSession.muxName);
    session._muxSession = null;
    muxSessionVanished = true;
  }

  // Check if session exists but pane is dead (remain-on-exit keeps it alive)
  // Respawn the pane instead of creating a whole new session — preserves tmux scrollback
  let needsNewSession = false;
  let respawnedDeadPane = false;
  let respawnedResumeId: string | undefined;
  if (session._muxSession && mux.isPaneDead(session._muxSession.muxName)) {
    console.log('[Session] Dead pane detected, respawning:', session._muxSession.muxName);
    // A new agent process: asked first (see `_launchGuard`). A refusal leaves the pane as it is.
    await session._assertLaunchAllowed();
    // Confirmed dead — safe to resolve/pin now (see `_pinOmpRespawnId()`).
    // `options.respawnPaneOptions` was built eagerly before this dead-pane
    // check ran, so it still carries the pre-pin ompConfig; rebuild it.
    session._pinOmpRespawnId();
    const respawnOptions = await session._buildRespawnPaneOptionsWithResumePin();
    const newPid = await mux.respawnPane(respawnOptions);
    if (!newPid) {
      console.error('[Session] Failed to respawn pane, will create new session');
      needsNewSession = true;
    } else {
      respawnedDeadPane = true;
      respawnedResumeId = respawnOptions.resumeSessionId;
      session._pendingEnvUnsets.clear();
      // Wait a moment for the respawned process to fully start
      await new Promise((resolve) => setTimeout(resolve, MUX_STARTUP_DELAY_MS));
    }
  }

  // Whatever the last reading said about the OLD command in this pane is now
  // history: the branch above either respawned the pane or found it alive, and
  // the branch below creates a new one. The paths that reach here are boot
  // recovery and an explicit start, NOT a click on an exited tab — the browser
  // re-attaches only on a null pid, and the premise of Mentari-Studio/conclavehub#446 is
  // that an exited pane keeps its pid. `restartCli()` clears separately.
  session.clearPaneExitForNewPane();

  // Check if we already have a mux session (restored session)
  const isRestored = session._muxSession !== null && !needsNewSession;
  if (isRestored) {
    console.log('[Session] Attaching to existing mux session:', session._muxSession!.muxName);
  } else {
    // Create a new mux session. When this is the FALLBACK after a failed
    // respawn, the eagerly-built create options still carry the unpinned
    // launch seed, so a session whose transcript exists would meet the same
    // `--session-id ... already in use` refusal the respawn just lost to —
    // the recovery of last resort failing for the very reason it was needed.
    // A genuinely new session has no transcript under any of its candidate
    // ids, so nothing is pinned and its command shape is unchanged.
    //
    // `_resumeSessionId` is written alongside, not just the create options:
    // this branch leaves `isRestored` false, so the block that sets
    // `_claudeSessionId` below reads that field and would otherwise settle on
    // `this.id` while the CLI resumes the chain tail. The response viewer,
    // Read My Mind and the unified-list alias map all read `_claudeSessionId`
    // until the next first-hand hook, so the two have to name the same
    // conversation. The vanished-tmux-session branch above relaunches for the
    // same reason and takes the same pin.
    if (needsNewSession || muxSessionVanished) {
      const pinned = (await session._buildRespawnPaneOptionsWithResumePin()).resumeSessionId;
      if (pinned) {
        options.createSessionOptions.resumeSessionId = pinned;
        session._resumeSessionId = pinned;
      }
    }
    // A new agent process: asked first (see `_launchGuard`).
    await session._assertLaunchAllowed();
    session._muxSession = await mux.createSession(options.createSessionOptions);
    console.log('[Session] Created mux session:', session._muxSession.muxName);
    // No extra sleep — createSession() already waits for tmux readiness
  }

  // Integration tests need a live input/output transport without attaching to
  // the host's tmux server or agent CLI. Production still uses the real mux.
  if (!IS_TEST_MODE) {
    // Prevent tmux from letting the newest browser attach dictate global window
    // size; accepted ConclaveHub resize events update it explicitly below.
    mux.setManualWindowSize?.(session._muxSession!.muxName);
  }
  const { cols: ptyCols, rows: ptyRows } = IS_TEST_MODE
    ? { cols: DEFAULT_PTY_COLS, rows: DEFAULT_PTY_ROWS }
    : (mux.getWindowSize?.(session._muxSession!.muxName) ?? { cols: DEFAULT_PTY_COLS, rows: DEFAULT_PTY_ROWS });
  const attachCwd = resolveMuxAttachCwd(session.workingDir, session._remote, session._docker, session._adopt);
  // COD-75: a CLI that declares `export COLORTERM=truecolor` gets it on the ATTACH
  // client too. Both sides read the same registry entry, which is what stops the
  // attach client and the tmux session from disagreeing — they used to be two
  // hand-maintained lists of mode names that had to be edited in lockstep.
  const attachEnv = buildMuxAttachEnv(cliExportsTruecolor(session.mode));
  try {
    session.ptyProcess = IS_TEST_MODE
      ? spawnPtyWithHelperRepair(() =>
          pty.spawn(process.execPath, ['-e', TEST_PTY_SCRIPT], {
            name: 'xterm-256color',
            cols: ptyCols,
            rows: ptyRows,
            cwd: attachCwd,
            env: attachEnv,
          })
        )
      : mux.attach(session._muxSession!.muxName, {
          cols: ptyCols,
          rows: ptyRows,
          cwd: attachCwd,
          env: attachEnv,
        });
    session._notePtySpawnGeometry(ptyCols, ptyRows);
  } catch (spawnErr) {
    console.error(`[Session] Failed to spawn PTY for ${options.spawnErrLabel}:`, spawnErr);
    session.emit('error', `Failed to attach to mux session: ${spawnErr}`);
    throw spawnErr;
  }

  return { isRestored, respawnedResumeId, respawnedDeadPane };
}

/**
 * COD-108 — re-establish a dropped REMOTE session. Triggered by the
 * `TmuxManager` remote-reconnect watcher (via `remoteSessionDropped`): the
 * watcher detects a dead remote pane, the session owner reassembles the SAME
 * `RespawnPaneOptions` used for Claude-idle respawns and calls
 * `respawnPane()` directly. For a remote session that re-runs
 * `buildRemoteSessionCommand` (owned → `new-session -A`, non-owned →
 * `attach`), which idempotently REATTACHES the still-running durable remote
 * tmux session — scrollback + agent intact (proven COD-104/105).
 *
 * Deliberately does NOT route through the Claude-idle respawn-controller —
 * this is a transport re-establish, not a `/clear`/`/compact` cycle.
 *
 * @returns true if the pane was respawned (reattach issued), false otherwise.
 */
export async function reattachRemote(session: Host): Promise<boolean> {
  if (!session._remote) return false; // not a remote session
  if (!session._useMux || !session._mux || !session._muxSession) return false;
  const mux = session._mux;

  // If tmux lost the whole session (not just a dead pane), there is nothing to
  // respawn into — a genuine death, leave it for normal recovery/reconcile.
  if (!mux.muxSessionExists(session._muxSession.muxName)) {
    console.log('[Session] reattachRemote: mux session gone, skipping:', session._muxSession.muxName);
    return false;
  }

  // Confirmed the mux session (and thus the pane) exists but this reattach
  // is about to respawn it — safe to resolve/pin now.
  session._pinOmpRespawnId();
  const newPid = await mux.respawnPane(session._buildRespawnPaneOptions());
  if (!newPid) {
    console.error('[Session] reattachRemote: respawnPane failed for', session._muxSession.muxName);
    return false;
  }
  // No-op for the record (a remote session's field is always UNKNOWN), but the
  // mux layer's cache is keyed by muxName and this pane now runs a new client.
  session.clearPaneExitForNewPane();
  console.log('[Session] reattachRemote: reattached remote session', session._muxSession.muxName, 'pid', newPid);
  return true;
}

export async function doRestartCli(session: Host): Promise<boolean> {
  if (!session._useMux || !session._mux || !session._muxSession) return false;
  const mux = session._mux;

  if (!mux.muxSessionExists(session._muxSession.muxName)) {
    console.log('[Session] restartCli: mux session gone, skipping:', session._muxSession.muxName);
    return false;
  }

  // A new agent process: asked first (see `_launchGuard`). A refusal rejects, and the pane
  // keeps what runs in it.
  await session._assertLaunchAllowed();
  session._pinOmpRespawnId();
  const newPid = await mux.respawnPane(await session._buildRespawnPaneOptionsWithResumePin());
  if (!newPid) {
    console.error('[Session] restartCli: respawnPane failed for', session._muxSession.muxName);
    return false;
  }
  session._pendingEnvUnsets.clear();
  // A relaunch in the same pane, so any exit observed of the previous command
  // is history. Without this the caller's persist-and-broadcast writes the old
  // exit straight back onto a session that is running again.
  session.clearPaneExitForNewPane();
  console.log('[Session] restartCli: restarted CLI for', session._muxSession.muxName, 'pid', newPid);
  return true;
}

/**
 * Assemble the {@link RespawnPaneOptions} for this session. Single source of
 * truth shared by interactive start, shell start (via their inline copies),
 * {@link reattachRemote}, and {@link restartCli} so no respawn path can drift from
 * the spawn path.
 */
export function buildRespawnPaneOptions(session: Host): import('../mux-interface.js').RespawnPaneOptions {
  const options: import('../mux-interface.js').RespawnPaneOptions = {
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
    // OMP resolution/pinning does NOT happen here. This object is built
    // EAGERLY — including on every boot-recovery reattach, before anyone
    // knows whether the pane is actually dead — so resolving here mutated
    // `_ompConfig`/`_claudeSessionId` even for a pane that was simply being
    // reattached to, not respawned; with two omp tabs in the same case dir
    // that mis-pinned the ALIVE session onto whichever file happened to be
    // newest on disk (reported live in the Mentari-Studio/conclavehub#353 review). The
    // real pin now happens in `_pinOmpRespawnId()`, called by callers ONLY
    // once they've confirmed an actual respawn is about to happen.
    ompConfig: session._ompConfig,
    resumeSessionId: session._resumeSessionId,
    envOverrides: session._envOverrides,
    unsetEnvKeys: session._pendingEnvUnsets.size > 0 ? [...session._pendingEnvUnsets] : undefined,
    effort: session._effort,
    advisorModel: session._advisorModel,
    keepWarm: session._keepWarmEnabled,
    spawnedByAgent: !!session._parentSessionId,
    historyLimit: session._tmuxHistoryLimit,
    remote: session._remote,
    docker: session._docker,
    adopt: session._adopt,
    owner: session._owner,
  };
  return session._withCustomModelLaunchModel(options);
}

/**
 * Respawn options for a pane whose command is being REPLACED, with the
 * conversation pinned so the relaunch resumes rather than collides.
 *
 * A CLI that launches with `--session-id <id>` refuses an id that is already
 * in use (claude: `Error: Session ID ... is already in use.`), and every
 * session whose agent has been prompted owns a transcript under that id. So
 * relaunching such a pane with the bare launch line fails, the pane dies
 * again immediately, and the user's conversation is stranded. A launch that
 * declares a `fallback` chain renders `resume || new` once a resume id is
 * set, which is the shape that survives both cases.
 *
 * Three candidates are tried in priority order — the conversation chain's
 * tail, the launch seed, then the session's own id — and the first one a
 * transcript backs is pinned. Four conditions gate that walk, each protecting
 * against a way of resuming the WRONG conversation or of making a working
 * relaunch fail.
 *
 * ⚠️ **A remote or docker session is never pinned.** Unlike `restartCli()`,
 * whose route refuses both, the dead-pane respawn is reached by every session
 * shape. Their pane commands (`buildRemoteLaunchCommand`,
 * `claudeDockerPaneCommand`) already render a SELF-HEALING
 * `--session-id <sid> || --resume <sid>`, and both flip to resume-first the
 * moment the resume id differs from the session id. The conversation lives on
 * the far side, so a local id pinned onto it resolves to nothing there, the
 * resume fails, and the `--session-id` fallback then collides with the
 * transcript the far side really does hold — both branches fail and the pane
 * dies. `_pinOmpRespawnId()` refuses remote for the same reason.
 *
 * ⚠️ **The candidates come from the conversation CHAIN, never from
 * `_claudeSessionId`.** That field holds either a first-hand id from the
 * CLI's own hook payload or a history correlation, which is a guess keyed on
 * the working directory. `_recordClaudeSessionInChain()` refuses a guess
 * precisely so it cannot "write a foreign conversation into this pane's
 * permanent record", and launching from one would do worse than the display
 * bug that rule exists to prevent: the relaunched CLI would open and WRITE to
 * a conversation that was never this pane's. The chain's tail is the live
 * conversation and is hook-vouched, so it leads the walk, ahead of the launch
 * seed, which is written once at construction and never moves off a `/clear`.
 *
 * ⚠️ **Every candidate must be backed by a transcript, the session's own id
 * included, and a candidate that has none is passed over rather than ending
 * the walk.** A pin that differs from the session id leaves
 * `--session-id <this.id>` in the fallback branch, so a resume that finds
 * nothing collides there and the pane dies exactly as it did before this
 * pinning existed. Pinning `this.id` renders the self-healing
 * `--resume <id> || --session-id <id>`, which is correct whether or not a
 * transcript exists, but a pane that has none pays for the shape twice:
 * claude prints "No conversation found" into the scrollback of a session that
 * is brand new, and `wrapWithNice()` prefixes only the FIRST branch of the
 * rendered `a || b`, so the branch that actually runs loses its priority for
 * the life of the session. Falling off the end of the walk therefore adds
 * no pin (the options keep any launch seed they already carried), which is
 * the right answer: with no transcript anywhere there is nothing for the
 * bare `--session-id <this.id>` to collide with.
 *
 * The create route pre-validates a resume id for the same reason, though it
 * additionally requires the transcript be substantial — here mere existence
 * is the question, because a one-line transcript still makes `--session-id`
 * collide.
 *
 * The registry shape is the last gate, not the CLI's name: an entry whose
 * resume id is minted by the CLI itself (codex/pi/omp/grok) declares no
 * `fallback` chain and reads its resume field from its own `<Mode>Config`.
 *
 * `reattachRemote()` deliberately does NOT call this. It re-runs the remote
 * session command, which attaches to the durable remote tmux with the agent
 * still inside it and renders no local `--session-id` to collide.
 */
export async function buildRespawnPaneOptionsWithResumePin(
  session: Host
): Promise<import('../mux-interface.js').RespawnPaneOptions> {
  await session._refreshCliNamePin();
  const options = session._buildRespawnPaneOptions();
  if (session._remote || session._docker) return options;
  const entry = getCli(session.mode);
  if (entry?.launch.chain !== 'fallback') return options;

  const resumeIdPattern = entry.launch.params?.resumeId;
  const configDir = session.claudeConfigDir();
  const chainTail = session._claudeSessionChain[session._claudeSessionChain.length - 1];
  const candidates = [chainTail, options.resumeSessionId, session.id].filter((v): v is string => !!v);
  for (const candidate of candidates) {
    // A session ConclaveHub DISCOVERED on the socket rather than created carries a
    // synthetic `restored-<fragment>` id, which fails claude's `uuid` token
    // pattern. The renderer would silently drop the resume flag and emit the
    // unpinned command, so say so here rather than letting the caller believe
    // the pane was pinned.
    if (resumeIdPattern?.type === 'token' && !matchesPattern(resumeIdPattern.pattern, candidate)) {
      console.log(`[Session] Not pinning resume id ${candidate} for relaunch: the CLI cannot accept that id shape`);
      continue;
    }
    if (!(await claudeTranscriptExists(candidate, configDir))) continue;
    options.resumeSessionId = candidate;
    return options;
  }
  // Nothing on disk to collide with, so the bare `--session-id <this.id>` the
  // unpinned options already carry is the correct command.
  return options;
}
