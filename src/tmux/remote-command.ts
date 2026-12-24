/**
 * @fileoverview Commands that start, attach to and stop a session on another computer over SSH.
 */
import { type ClaudeMode, type OmpConfig, type SessionAdopt, type SessionMode, type SessionRemote } from '../types.js';
import {
  buildSshConnectionArgs,
  defaultRemoteCommandForMode,
  remoteLoginShellCommand,
  remoteSshTarget,
  withRemoteTmuxPath,
} from '../remote-hosts.js';
import { getCli } from '../config/cli-registry/registry.js';
import { buildSpawnCommandFromRegistry } from '../session-cli-registry-bridge.js';
import { NESTED_TMUX_PREFIX, nestedPrefixTableResetCommands } from '../tmux-prefix-table.js';
import {
  buildForeignAttachCommand,
  buildForeignDockerAttachCommand,
  buildForeignRemoteAttachCommand,
  foreignViewSessionName,
} from '../foreign-tmux.js';
import { buildDockerBaseArgs } from '../docker-hosts.js';
import { buildClaudePermissionFlags, RESUME_ID_SAFE } from './spawn-command.js';
import { shellescape } from './names.js';

/**
 * Dedicated socket for ConclaveHub-launched REMOTE tmux servers, distinct from the
 * canonical local `-L conclavehub` socket. A remote host that runs its OWN ConclaveHub
 * would otherwise share the `-L conclavehub` socket AND the `conclavehub-<hex>` discovery
 * name, so its `reconcileSessions()` would ADOPT our session (attach a PTY,
 * resize, respawn-pane it locally) — the cross-machine form of the "2nd instance
 * attaches live sessions" hazard. A private socket keeps our remote sessions off
 * that instance's radar entirely.
 */
const REMOTE_TMUX_SOCKET = 'conclavehub-remote';

/**
 * Deterministic, reattach-stable remote tmux session name for a ConclaveHub session.
 *
 * Derived from the same stable field the LOCAL muxName uses (the first 8 chars of
 * the sessionId), so reconnecting (which re-issues the exact same
 * `ssh … new-session -A`) lands back in the SAME remote session. Must NOT be
 * random/time-based — it has to be stable across reconnects.
 *
 * The `conclavehub-ssh-` prefix is deliberately chosen to FAIL a remote ConclaveHub's
 * `SAFE_MUX_NAME_PATTERN` (`^conclavehub-[a-f0-9-]+$`) — the `s`/`h` letters mean a
 * remote instance's discovery never treats this as one of its own sessions (belt
 * to the dedicated-socket suspenders above).
 */
export function remoteTmuxSessionName(sessionId: string): string {
  return `conclavehub-ssh-${sessionId.slice(0, 8)}`;
}

/**
 * The remote tmux socket and session a remote ConclaveHub session's pane is attached
 * to, matching the command that attached it: an owned session is the one
 * `buildRemoteLaunchCommand` created on the private socket, a non-owned one is the
 * discovered session `buildRemoteAttachCommand` joined on `-L conclavehub`.
 */
export function remoteTmuxLocation(remote: SessionRemote, sessionId: string): { socket: string; sessionName: string } {
  if (remote.owned === false) {
    return { socket: 'conclavehub', sessionName: remote.remoteSessionName || remoteTmuxSessionName(sessionId) };
  }
  return { socket: REMOTE_TMUX_SOCKET, sessionName: remoteTmuxSessionName(sessionId) };
}

/**
 * COD-104 — build the SSH command that launches (or reattaches) a remote
 * session INSIDE a tmux server on the remote host, so the remote agent survives
 * an SSH drop.
 *
 * Emits:
 *   ssh -o BatchMode=yes -t [<COD-107 connection opts>] user@host \
 *     'tmux -L conclavehub-remote new-session -A -s conclavehub-ssh-<id> -c <path> /bin/sh -c <pane-command> \
 *        \; set -t conclavehub-ssh-<id> status off \; set -t conclavehub-ssh-<id> mouse off \
 *        \; set -t conclavehub-ssh-<id> prefix C-q \; set -s escape-time 0 \; \
 *        bind-key -T prefix C-q send-prefix \; unbind-key -a -T prefix \; \
 *        bind-key -T prefix C-q send-prefix \; set -t conclavehub-ssh-<id> remain-on-exit failed'
 *
 * `<pane-command>` is `cd <path> && exec <cli>`, quoted as one token. A per-host `commands.*`
 * override is that one token alone, with no `/bin/sh -c` in front of it.
 *
 * COD-107 — the connection options (`-p`, `-i`, `-J`, SOCKS `-o ProxyCommand`,
 * arbitrary `-o`) come from the shared `buildSshConnectionArgs(remote)`, so the
 * prereq tmux probe and this launch connect with identical options.
 *
 * - `new-session -A -s conclavehub-ssh-<id>` = attach-if-exists-else-create
 *   (idempotent), so reconnect re-runs the same command and reattaches the
 *   still-running agent.
 * - `-L conclavehub-remote` = a DEDICATED socket, NOT the canonical `-L conclavehub` a
 *   remote ConclaveHub would use, so our session never collides with / gets adopted by
 *   an instance running on the remote host.
 * - The `set` options are scoped per-session (`set -t <name>` / server-level
 *   `set -s`), never `-g`, so they never mutate other sessions' prefix/mouse.
 * - The whole tmux invocation is a SINGLE ssh argument (the remote login shell
 *   runs it), so it is shell-quoted as one unit. The `cd && exec` command is the
 *   pane command: ConclaveHub's own text goes to `/bin/sh -c` as separate tmux
 *   arguments, and a per-host `commands.*` override stays one argument, which
 *   tmux hands to the remote default-shell (see the comment at `paneCommand`).
 *   Each is shell-quoted, so escaping stays correct through every layer even
 *   when the remote path contains spaces.
 */
export function buildRemoteLaunchCommand(options: {
  mode: SessionMode;
  remote: SessionRemote;
  sessionId: string;
  claudeMode?: ClaudeMode;
  allowedTools?: string;
  /** OMP only — resume/continue overrides for the remote omp relaunch (dead-pane respawn). */
  ompConfig?: OmpConfig;
  resumeSessionId?: string;
}): string {
  const { mode, remote, sessionId, claudeMode, allowedTools, ompConfig, resumeSessionId } = options;
  // §6.3: honor the session's EFFECTIVE claude permission mode on remote instead of
  // hardcoding --dangerously-skip-permissions, so a non-granted multi-user user's
  // downgraded 'auto' actually reaches the remote agent (the default command otherwise
  // ignored claudeMode). A per-host `commands.claude` override stays authoritative
  // (admin's explicit choice). Wrapped in the login shell (`remoteLoginShellCommand`) for
  // the same reason as `defaultRemoteCommandForMode`: `claude` lives under a per-user PATH
  // entry that only an interactive login shell resolves (see that function's comment).
  const override = remote.commands?.[mode];
  let modeCommand: string;
  if (override) {
    modeCommand = override;
  } else if (mode === 'claude') {
    // Deterministic conversation pinning for SSH-remote claude (mirrors the
    // docker-claude shape in claudeDockerPaneCommand, INCLUDING the distinct
    // resumeId branch it declares — this used to only mirror the same-id
    // fallback shape, silently dropping an explicit resumeSessionId that
    // differs from sessionId, e.g. a resume-from-history launch): the FIRST
    // run creates the conversation under --session-id <sessionId>; a respawn
    // / reattach re-runs the same idempotent command, --session-id exits
    // non-zero ("already in use"), and the `||` fallback RESUMES that same
    // conversation. Without a pinned id, every reattach relaunched a bare
    // `claude` and started a NEW conversation (found live 2026-08-29: remote
    // claude ctrl-d / ctrl-c relaunched a fresh session). A per-host
    // `commands.claude` override stays authoritative (admin's explicit
    // choice) and skips this entirely.
    const permFlags = buildClaudePermissionFlags(claudeMode, allowedTools);
    const cmd = `claude${permFlags}`;
    // Defense in depth, mirroring claudeDockerPaneCommand's own belt-and-braces check:
    // sessionId is server-minted and always safe in practice, but this command is built
    // as a single shellescaped string and then executed as shell code on the remote
    // host, so an unsafe value here is validated rather than trusted.
    if (!RESUME_ID_SAFE.test(sessionId)) {
      modeCommand = remoteLoginShellCommand(cmd);
    } else {
      const rid = resumeSessionId && RESUME_ID_SAFE.test(resumeSessionId) ? resumeSessionId : undefined;
      modeCommand = remoteLoginShellCommand(
        rid && rid !== sessionId
          ? `${cmd} --resume ${rid} || ${cmd} --session-id ${sessionId}`
          : `${cmd} --session-id ${sessionId} || ${cmd} --resume ${sessionId}`
      );
    }
  } else if (mode === 'omp') {
    // Remote OMP respawn must RESUME the same conversation instead of
    // relaunching fresh (found live 2026-08-29: remote ctrl-c/ctrl-d relaunched
    // a brand-new omp session). The pinned id, when known, is passed as an
    // explicit --resume; otherwise fall back to omp's own "most recent"
    // --continue so a dead-pane respawn still lands back in the conversation.
    // Rendered through the CLI registry (buildSpawnCommandFromRegistry), the
    // SAME mode-agnostic path local/docker spawns use — not appendResumeFlag(),
    // which would hand the id to the login shell as $0 after the quoted `-c
    // 'omp'`, and not a raw buildOmpCommand() call, which the registry refactor
    // (#347) deleted. Gives every registry CLI with a resume form this
    // behaviour for free, and the flags can't drift from the local builder.
    const ompEntry = getCli('omp');
    const ompCmd = ompEntry
      ? (buildSpawnCommandFromRegistry(ompEntry, {
          mode: 'omp',
          sessionId,
          ompConfig: {
            ...ompConfig,
            resumeSessionId: resumeSessionId || ompConfig?.resumeSessionId,
          },
        }) ?? 'omp')
      : 'omp';
    modeCommand = remoteLoginShellCommand(ompCmd);
  } else {
    modeCommand = defaultRemoteCommandForMode(mode);
  }
  const remoteName = remoteTmuxSessionName(sessionId);

  // Innermost: the command tmux runs in the new pane. `exec` replaces the shell
  // with the CLI so the pane PID is the agent itself.
  //
  // tmux runs a ONE-argument command through the remote default-shell, which is
  // the user's login shell, and bypasses it for two or more arguments (both
  // measured on tmux 3.4). ConclaveHub's own text is POSIX (`"${SHELL:-/bin/sh}"` is
  // a parse error in fish, status 127, a dead pane on every new session), so it
  // goes to `/bin/sh -c` as separate arguments and no login shell has to parse it.
  // An override is the user's own text for THEIR shell: it stays one argument,
  // because `source` and `[[` work in bash and zsh and die in a dash `/bin/sh`.
  const paneCommand = `cd ${shellescape(remote.remotePath)} && ${modeCommand}`;
  const paneArgv = `${override ? '' : '/bin/sh -c '}${shellescape(paneCommand)}`;

  // The tmux command line, with `\;` separating commands so the config `set`s
  // apply on the SAME connection (and are idempotent on reattach). Options are
  // scoped per-session (`set -t <name>` / server `set -s`), NEVER `-g`, so a
  // shared remote tmux server's other sessions keep their own prefix/mouse.
  const tmuxInvocation = [
    `tmux -L ${REMOTE_TMUX_SOCKET} new-session -A -s ${remoteName} -c ${shellescape(remote.remotePath)} ${paneArgv}`,
    `set -t ${remoteName} status off`,
    `set -t ${remoteName} mouse off`,
    `set -t ${remoteName} prefix ${NESTED_TMUX_PREFIX}`,
    'set -s escape-time 0',
    // COD-106 — shared/collaborative sessions: tmux defaults to sizing a window
    // to the SMALLEST attached client, so two ConclaveHubs at different viewports
    // would fight (clamp to the smaller). `window-size latest` sizes to the
    // most-recently-active client instead, so concurrent clients coexist.
    // Per-session scoped (`set -t <name>`, matching #145's hardening) so a shared
    // remote tmux server's other sessions keep their own sizing behavior.
    `set -t ${remoteName} window-size latest`,
    // The prefix TABLE is server-global (unlike `prefix C-q`, which is per
    // session). This socket is dedicated to ConclaveHub's owned sessions, so the
    // same reduction as the local socket applies: Ctrl+Q then )/(/s/w/L must
    // not switch-client / choose-tree onto a sibling. Bind, then unbind-all,
    // then bind again: a user config that left the prefix table empty makes
    // `unbind-key -a -T prefix` fail and abort the rest of this chain.
    // BEFORE remain-on-exit, which stays last because an old remote tmux
    // rejects `failed` and aborts the rest of the chain.
    ...nestedPrefixTableResetCommands(),
    // #210: keep a CRASHED pane so the failure is still on screen. Without this,
    // tmux destroys the pane -> window -> session (and, being the only session,
    // the whole remote server) the instant the pane command exits, which tears the
    // local `ssh -t` attach down with it; reconnect's `-A` then builds a fresh
    // session and the cycle can repeat as a flap loop with no evidence surviving.
    // That is how the exit-127 PATH bug fixed above stayed invisible.
    //
    // `failed`, NOT `on`: `on` keeps the pane on a CLEAN exit too, so typing
    // `exit` in a remote shell leaves a dead pane behind, the session outlives it,
    // and the next launch's `-A` reattaches to that corpse ("Pane is dead (status
    // 0)") instead of starting a shell — verified against a real tmux. `failed`
    // keeps the pane only on a non-zero exit, which is exactly the diagnostic case.
    //
    // LAST in the chain on purpose: tmux aborts the remaining commands of a `\;`
    // sequence once one errors (also verified), and `failed` needs tmux >= 3.2 on
    // the REMOTE host. Trailing, a rejection costs only this option; leading, it
    // would silently drop status/mouse/prefix/escape-time/window-size and the
    // prefix-table reduction with it.
    `set -t ${remoteName} remain-on-exit failed`,
  ].join(' \\; ');

  // ssh runs its trailing args through the remote login shell, so the entire
  // tmux invocation is passed as one shell-quoted argument.
  //
  // COD-107 — connection options (port, identity, SOCKS ProxyCommand, jump host,
  // arbitrary -o) come from the shared `buildSshConnectionArgs` so the launch and
  // the tmux-prereq probe connect IDENTICALLY. `-t` is inserted right after
  // `ssh -o BatchMode=yes` (preserving the historical token order), then the rest
  // of the connection args, then the target and the quoted tmux invocation.
  const [ssh, batchMode, ...connectionArgs] = buildSshConnectionArgs(remote);
  const sshParts = [
    ssh,
    batchMode,
    '-t',
    ...connectionArgs,
    remoteSshTarget(remote),
    shellescape(withRemoteTmuxPath(tmuxInvocation)),
  ];
  return sshParts.join(' ');
}

/**
 * Build the SSH command that kills the durable remote tmux session created by
 * `buildRemoteLaunchCommand`. Because that session lives on a private socket
 * (`-L conclavehub-remote`) under a stable name, killing the LOCAL ssh wrapper alone
 * would orphan the remote agent forever (invisible to ConclaveHub, still burning plan
 * quota). This is fired best-effort on session kill; the shared connection args
 * carry the default `-o ConnectTimeout=10` so an unreachable host fails fast.
 */
export function buildRemoteKillCommand(options: { remote: SessionRemote; sessionId: string }): string {
  const { remote, sessionId } = options;
  const remoteName = remoteTmuxSessionName(sessionId);
  const killCmd = `tmux -L ${REMOTE_TMUX_SOCKET} kill-session -t ${shellescape(remoteName)}`;
  const [ssh, ...connectionArgs] = buildSshConnectionArgs(remote);
  return [ssh, ...connectionArgs, remoteSshTarget(remote), shellescape(withRemoteTmuxPath(killCmd))].join(' ');
}

/**
 * COD-105 — build the SSH command that ATTACHES to an EXISTING `conclavehub-*` tmux
 * session on the remote host (one this ConclaveHub didn't create — discovered via
 * `listRemoteConclaveHubSessions`). Sibling of `buildRemoteLaunchCommand`.
 *
 * Emits:
 *   ssh -o BatchMode=yes -t [<COD-107 connection opts>] user@host \
 *     'tmux -L conclavehub attach -t <session>'
 *
 * - `attach` (NOT `new-session -A`) so we only join an existing session; the
 *   remote session keeps running independent of us, which is exactly why the
 *   resulting ConclaveHub session is NON-OWNED (see `SessionRemote.owned`): closing
 *   the local tab must detach, never `kill-session` the remote.
 * - The remote session name is shell-escaped so a value with metachars stays a
 *   single token inside the quoted tmux invocation.
 * - COD-107 — connection options (`-p`, `-i`, `-J`, SOCKS `-o ProxyCommand`,
 *   arbitrary `-o`) come from the shared `buildSshConnectionArgs`, so attach
 *   connects identically to launch / discovery / the prereq probe. `-t` sits
 *   right after `ssh -o BatchMode=yes` (a PTY is required for interactive tmux).
 */
export function buildRemoteAttachCommand(remote: SessionRemote, remoteSessionName: string): string {
  const tmuxInvocation = `tmux -L conclavehub attach -t ${shellescape(remoteSessionName)}`;
  const [ssh, batchMode, ...connectionArgs] = buildSshConnectionArgs(remote);
  const sshParts = [
    ssh,
    batchMode,
    '-t',
    ...connectionArgs,
    remoteSshTarget(remote),
    shellescape(withRemoteTmuxPath(tmuxInvocation)),
  ];
  return sshParts.join(' ');
}

/**
 * COD-105 — choose the right remote ssh command for a session's ownership:
 *   - NON-owned (`remote.owned === false`): ATTACH to a discovered remote tmux
 *     session by its EXISTING name (`remote.remoteSessionName`, falling back to
 *     this session's deterministic name). We only join — never create.
 *   - owned (default): LAUNCH/attach-or-create via `buildRemoteLaunchCommand`
 *     (COD-104), which we then own and may explicitly kill.
 */
export function buildRemoteSessionCommand(options: {
  mode: SessionMode;
  remote: SessionRemote;
  sessionId: string;
  claudeMode?: ClaudeMode;
  allowedTools?: string;
  /** OMP only — resume/continue overrides for a remote omp relaunch. */
  ompConfig?: OmpConfig;
  resumeSessionId?: string;
}): string {
  const { remote, sessionId } = options;
  if (remote.owned === false) {
    const target = remote.remoteSessionName || remoteTmuxSessionName(sessionId);
    return buildRemoteAttachCommand(remote, target);
  }
  return buildRemoteLaunchCommand(options);
}

/**
 * ADOPTION: the pane command for a wrapper session around a tmux session a
 * human started. Sibling of `buildRemoteSessionCommand` and
 * `buildDockerLaunchCommand`, and the same shape of decision: the wrapper is an
 * ordinary `conclavehub-<8hex>` session on OUR socket, and only what runs INSIDE its
 * pane differs per location.
 *
 * That indirection is what makes adoption safe by construction rather than by
 * discipline: `killSession` only ever kills the wrapper on our own socket, so
 * there is no shape of caller bug that reaches the foreign server with a
 * `kill-session`. It is the same reasoning that keeps a non-owned REMOTE session
 * safe (see the detach-not-kill early return in `killSession`).
 */
export function buildAdoptSessionCommand(adopt: SessionAdopt, sessionId: string): string {
  const target = {
    socketPath: adopt.socketPath,
    targetSession: adopt.targetSession,
    // Derived rather than required: the view name is a function of the ConclaveHub
    // session id, so a record that predates it (or one whose creator filled it in
    // after construction) still produces the right name instead of an empty `-s`.
    viewSession: adopt.viewSession || foreignViewSessionName(sessionId),
  };
  if (adopt.location === 'docker' && adopt.docker) {
    return buildForeignDockerAttachCommand({
      ...target,
      dockerBase: buildDockerBaseArgs(adopt.docker).join(' '),
      containerName: adopt.docker.containerName,
    });
  }
  if (adopt.location === 'remote' && adopt.remote) {
    return buildForeignRemoteAttachCommand({
      ...target,
      sshArgs: buildSshConnectionArgs(adopt.remote),
      sshTarget: remoteSshTarget(adopt.remote),
    });
  }
  return buildForeignAttachCommand(target);
}
