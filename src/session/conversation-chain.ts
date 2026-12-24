/**
 * @fileoverview Which conversation the CLI in this pane is on.
 */
import { resolveAndClaimOmpSessionId } from '../utils/omp-session-resolver.js';
import { getCli } from '../config/cli-registry/registry.js';
import type { Session } from '../session.js';

/** What this file reads and calls on the session. */
type Host = Pick<
  Session,
  | '_claudeSessionChain'
  | '_claudeSessionId'
  | '_claudeSessionIdIsFirstHand'
  | '_contextReport'
  | '_muxSession'
  | '_ompConfig'
  | '_promptCache'
  | '_remote'
  | 'id'
  | 'mode'
  | 'workingDir'
>;

// Conversations kept in a pane's chain. A pane that /clears repeatedly would
// otherwise grow state.json without bound; 32 covers any real session's history
// and the oldest entries are the ones whose transcripts Claude Code has pruned.
export const MAX_CLAUDE_SESSION_CHAIN = 32;

// Adopt a Claude conversation ID observed from an external source (e.g. hook
// payload). In interactive PTY mode Claude CLI emits no JSON to stdout, so
// `_handleJsonMessage` never sees `session_id`; hooks are the only signal
// that conveys a post-/clear conversation switch.
//
// `firstHand` marks an id that came from the CLI process itself — a hook
// payload whose delivery was keyed on this pane's $CONCLAVEHUB_SESSION_ID. Only
// those extend the chain: a history-correlated guess must never be able to
// write a foreign conversation into this pane's permanent record.
export function adoptClaudeSessionId(session: Host, newId: string, options: { firstHand?: boolean } = {}): void {
  if (!newId) return;
  if (options.firstHand) {
    session._claudeSessionIdIsFirstHand = true;
    recordClaudeSessionInChain(session, newId);
  }
  if (newId === session._claudeSessionId) return;
  session._claudeSessionId = newId;
  // The conversation itself changed (a post-/clear switch), so the old prefix's cache
  // report and its compaction baseline belong to a conversation that is gone. Drop them
  // rather than show the previous conversation's "warm until" against the new one; the
  // next statusline render repopulates. A same-id reattach returned above, untouched.
  session._promptCache = null;
  session._contextReport = null;
}

/**
 * Append to the conversation chain, oldest first. A repeat of the current tail
 * is a no-op (every prompt in a conversation reports the same id), and an id
 * already in the chain moves to the tail rather than duplicating, which is
 * what a `/resume` back to an earlier conversation does.
 */
export function recordClaudeSessionInChain(session: Host, id: string): void {
  if (session._claudeSessionChain[session._claudeSessionChain.length - 1] === id) return;
  const existing = session._claudeSessionChain.indexOf(id);
  if (existing !== -1) session._claudeSessionChain.splice(existing, 1);
  session._claudeSessionChain.push(id);
  // A pane that /clears in a loop must not grow this without bound.
  if (session._claudeSessionChain.length > MAX_CLAUDE_SESSION_CHAIN) {
    session._claudeSessionChain.splice(0, session._claudeSessionChain.length - MAX_CLAUDE_SESSION_CHAIN);
  }
}

/**
 * OMP-only: resolve and PIN the exact conversation to continue when
 * respawning a dead pane, so every later respawn reuses the same id
 * instead of re-resolving (and re-risking picking up a DIFFERENT
 * conversation that happened to touch this directory more recently). See
 * the comment at the call site in {@link _buildRespawnPaneOptions} for why
 * "newest file on disk" is safe here specifically. Non-omp modes and a
 * session that already carries an explicit id pass through untouched.
 */
export function pinOmpRespawnId(session: Host): void {
  // The omp-jsonl transcript reader is what this pin exists to feed, so ask for the
  // reader rather than for the CLI's name.
  if (getCli(session.mode)?.capabilities.transcript !== 'omp-jsonl') return;
  if (session._ompConfig?.resumeSessionId) return;
  // Callers MUST call this only immediately before an ACTUAL respawn (a
  // confirmed-dead pane, or a genuine remote reattach) — never while merely
  // building options that might not lead to a respawn. A fresh "Run OMP"
  // click has no _muxSession yet and must never inherit whatever omp
  // conversation happens to be newest on disk for this working directory
  // (reported live 2026-08-27, fixed in 13a19f79); this guard keeps that
  // fix intact now that resolution has moved out of the eager options build.
  if (!session._muxSession) return;
  // `resolveAndClaimOmpSessionId` scans THIS HOST's `~/.omp/agent/sessions/`, which is
  // meaningless for a remote session — the conversation and its session file live on the
  // remote host, under the REMOTE user's home. Worse than a no-op: `this.workingDir` for a
  // remote session is the remote path (e.g. `/home/user/dotfiles`), so if the local machine
  // happens to have its own omp history under a directory that mangles to the same name,
  // this would silently claim and pin a COMPLETELY UNRELATED local session's id onto a
  // remote respawn. Skip straight to the CLI's own `--continue` fallback, which the remote
  // pane command already renders (see buildRemoteLaunchCommand's omp branch) — safe there
  // because each remote respawn talks to exactly one remote pane's own omp history.
  if (session._remote) {
    session._ompConfig = { ...session._ompConfig, continueSession: true };
    return;
  }
  const resolvedId = resolveAndClaimOmpSessionId(session.workingDir);
  if (resolvedId) {
    session._ompConfig = { ...session._ompConfig, resumeSessionId: resolvedId };
    // Alias omp's own session uuid to this ConclaveHub id — see the
    // constructor's claudeSessionId comment for why this field is the
    // (generically-named) mechanism that folds a Past-Sessions row back
    // into its live/persisted session instead of duplicating it.
    session._claudeSessionId = resolvedId;
    return;
  }
  // Nothing unclaimed on disk (the dying process never got far enough to
  // write a session file, or a sibling already claimed the only candidate)
  // — fall back to the CLI's own "most recent" heuristic.
  console.warn(
    `[Session] OMP: no session file found under ${session.workingDir} to pin --resume on respawn; falling back to ambiguous --continue`
  );
  session._ompConfig = { ...session._ompConfig, continueSession: true };
}

/**
 * A brand-new omp session (never yet respawned, so
 * {@link _pinOmpRespawnId} has never run) has no captured
 * omp-native session id: `_claudeSessionId` still defaults to this
 * session's OWN ConclaveHub id from the constructor. Until something aliases
 * it, the omp history scan's row for this exact conversation (keyed by
 * omp's own uuid) merges with nothing and shows up a second time. The
 * first turn going idle is the first moment omp has definitely written
 * its session file, so resolve and alias it here — best-effort, and only
 * once (skips once `_claudeSessionId` differs from `this.id`, whether from
 * this capture or a resume/respawn that already resolved one).
 */
export function maybeCaptureOmpSessionId(session: Host): void {
  if (getCli(session.mode)?.capabilities.transcript !== 'omp-jsonl' || session._claudeSessionId !== session.id) return;
  // Same host-local-filesystem trap as `_pinOmpRespawnId`: the omp session file for a
  // remote session lives on the remote host, not here, so scanning locally risks aliasing
  // this session onto an unrelated local omp conversation that happens to mangle to the
  // same directory name. Never resolvable from here — skip.
  if (session._remote) return;
  try {
    const resolvedId = resolveAndClaimOmpSessionId(session.workingDir);
    if (resolvedId) {
      session._claudeSessionId = resolvedId;
      session._ompConfig = { ...session._ompConfig, resumeSessionId: resolvedId };
    }
  } catch {
    // Best-effort: a failed capture just means the next respawn tries again.
  }
}
