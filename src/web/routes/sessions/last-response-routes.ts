/**
 * @fileoverview What the transcript of a CLI holds: the last answer (Claude, Codex), and the title a rename writes back.
 */
import { CONCLAVEHUB_CONFIG_DIR, type SessionRouteContext } from './shared.js';
import { findSessionOrFail, parseBody, persistAndBroadcastSession } from '../../route-helpers.js';
import { SessionNameSchema } from '../../schemas.js';
import { MAX_SESSION_NAME_LENGTH } from '../../../config/terminal-limits.js';
import { LRUMap } from '../../../utils/lru-map.js';
import { Session } from '../../../session.js';
import { basename, dirname, join } from 'node:path';
import { claudeProjectsDir } from '../../../utils/claude-transcript.js';
import { homedir, tmpdir } from 'node:os';
import { probePathKind } from '../../../utils/index.js';
import { getCli } from '../../../config/cli-registry/registry.js';
import { appendClaudeCustomTitle } from '../../../claude-session-title.js';
import { readDeepSeekLastResponse } from '../../../deepseek-transcript.js';
import {
  getLastTranscriptResponse,
  isExternalCliTranscriptMode,
  parseExternalCliTranscript,
  selectLastAnsweredTurn,
  transcriptNeedsScreenCapture,
} from '../../response-viewer-transcript.js';
import { persistDockerCaseClaudeSessionId } from '../../../docker-hosts.js';
import { FastifyInstance } from 'fastify';
import { readFileHead, readFileTail } from './history-files.js';
import fs from 'node:fs/promises';

// ========== Get Last Response (from transcript JSONL) ==========

// How far apart a ~/.claude/history.jsonl entry and a pane's Enter may be and
// still be the same submission. Claude appends to history as it accepts the
// prompt, so the true gap is milliseconds — this is slack for a loaded box,
// not a search radius.
const CLAUDE_SUBMIT_MATCH_MS = 10_000;

// history.jsonl grows forever; only the tail can hold entries near a submit.
const CLAUDE_HISTORY_TAIL_BYTES = 256 * 1024;

interface ClaudeResponseMessage {
  kind: 'prompt' | 'response';
  label: 'Prompt' | 'Response';
  role: 'user' | 'assistant';
  text: string;
  timestamp?: string;
  turn: number;
  queued?: boolean;
}

interface ClaudeTranscriptEntry {
  type?: string;
  timestamp?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  isCompactSummary?: boolean;
  message?: { content?: unknown };
  // A prompt typed while Claude is working is absorbed mid-turn and recorded
  // ONLY here — the CLI never re-emits it as a `user` row. Every field stays
  // optional and unvalidated: `queued_command` is not a documented CLI
  // contract, so a missing/renamed field must mean "skip", which is also what
  // the CLI's own non-human queue entries (commandMode 'task-notification',
  // no `origin` key) require. Shape observed on Claude Code 2.1.220-2.1.251.
  attachment?: {
    type?: string;
    prompt?: string;
    commandMode?: string;
    timestamp?: string;
    origin?: { kind?: string };
  };
}

function extractClaudeText(content: unknown, separator: string): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(
      (block): block is { type: string; text: string } =>
        !!block &&
        typeof block === 'object' &&
        (block as { type?: string }).type === 'text' &&
        typeof (block as { text?: string }).text === 'string'
    )
    .map((block) => block.text)
    .join(separator);
}

function isClaudeSyntheticUserMessage(entry: ClaudeTranscriptEntry, text: string): boolean {
  if (entry.isMeta || entry.isCompactSummary) return true;
  return /^(?:<local-command|<command-name>|<task-notification>|<system-reminder>|<teammate-message\b|Another Claude session sent a message:|Base directory for this skill:)/i.test(
    text
  );
}

/**
 * Claude writes an append-only event log: tool results arrive as user rows,
 * thinking/tool_use rows carry no text, and a prompt typed while the agent is
 * working is only ever recorded as an `attachment/queued_command` row. But one
 * assistant row IS one whole model message: measured across ~/.claude/projects
 * (CLI 2.1.220-2.1.251) no assistant row carries more than one content block
 * and no message id carries more than one text block, so there is nothing to
 * reassemble. Emit one card per row and group them with `turn` instead of
 * concatenating a human turn's replies into a single card (#169), which fused
 * up to 74 distinct model messages into one card. Splitting is safe for
 * markdown: no adjacent pair of assistant text rows in the corpus continues a
 * table, a list, or an open code fence.
 */
function parseClaudeResponseTranscript(
  content: string,
  full: boolean
): { text: string; timestamp: string; messages?: ClaudeResponseMessage[] } {
  let lastText = '';
  let lastTimestamp = '';
  const messages: ClaudeResponseMessage[] = [];
  // #169's replay guards, kept: they now SKIP a duplicated row instead of
  // concatenating it into the previous card.
  const currentUserFragments = new Set<string>();
  const currentAssistantFragments = new Set<string>();
  // Turn 0 is reserved for anything emitted before the first human prompt.
  let turn = 0;

  const pushUserMessage = (text: string, timestamp: string | undefined, queued: boolean): void => {
    // A run of consecutive human inputs (a mid-turn queued burst) is ONE turn,
    // so the viewer renders it under one badge instead of one badge per line.
    if (messages.at(-1)?.role !== 'user') turn += 1;
    const message: ClaudeResponseMessage = { kind: 'prompt', label: 'Prompt', role: 'user', text, timestamp, turn };
    if (queued) message.queued = true;
    messages.push(message);
    currentUserFragments.add(text);
    currentAssistantFragments.clear();
  };

  for (const line of content.split('\n')) {
    if (!line) continue;
    let entry: ClaudeTranscriptEntry;
    try {
      entry = JSON.parse(line) as ClaudeTranscriptEntry;
    } catch {
      continue;
    }
    // Sidechains belong to agents/forks, not the main conversation. Meta user
    // rows include repeated image dimensions and other UI-generated context.
    if (entry.isSidechain) continue;

    // A prompt typed while Claude is working is absorbed mid-turn and lives
    // ONLY in an attachment row, so it was lost outright. `origin.kind` and
    // `commandMode` separate the human's queue entries from the CLI's own:
    // measured over 57 real transcripts on 2026-09-01, 322 queued_command rows
    // split 163 `prompt`/`human` and 159 `task-notification`, and not one of
    // those 159 carries an `origin` key. The 163 human rows become 162 user
    // cards here — one is a verbatim repeat inside a still-unanswered user run
    // and is collapsed by the dedup guard below — out of 353 user cards total.
    if (entry.type === 'attachment') {
      if (!full) continue;
      const queued = entry.attachment;
      if (!queued || queued.type !== 'queued_command') continue;
      if (queued.origin?.kind !== 'human' || queued.commandMode !== 'prompt') continue;
      const text = typeof queued.prompt === 'string' ? queued.prompt.trim() : '';
      if (!text || isClaudeSyntheticUserMessage(entry, text)) continue;
      if (currentUserFragments.has(text)) continue;
      pushUserMessage(text, queued.timestamp || entry.timestamp, true);
      continue;
    }

    if (entry.type === 'user') {
      const text = extractClaudeText(entry.message?.content, '\n').trim();
      // A tool_result block has no text block and naturally drops out here.
      if (!text || isClaudeSyntheticUserMessage(entry, text)) continue;
      if (!full) continue;
      // Claude replays the initial user row while restoring a transcript, and
      // a CLI that also wrote an absorbed prompt as a user row would double it.
      // Both collapse here. The same prompt sent again AFTER a reply is a
      // legitimate second turn, because that reply cleared the set.
      if (currentUserFragments.has(text)) continue;
      pushUserMessage(text, entry.timestamp, false);
      continue;
    }

    if (entry.type !== 'assistant') continue;
    const text = extractClaudeText(entry.message?.content, '\n\n').trim();
    if (!text) continue;
    lastText = text;
    lastTimestamp = entry.timestamp || '';
    if (!full) continue;

    // Replayed snapshots repeat an identical text block inside one turn.
    if (currentAssistantFragments.has(text)) continue;
    messages.push({ kind: 'response', label: 'Response', role: 'assistant', text, timestamp: entry.timestamp, turn });
    currentAssistantFragments.add(text);
    currentUserFragments.clear();
  }

  return full ? { text: lastText, timestamp: lastTimestamp, messages } : { text: lastText, timestamp: lastTimestamp };
}

/**
 * Where THIS session's claude keeps its conversations: `<config dir>/projects` and
 * `<config dir>/history.jsonl`. The session's own `CLAUDE_CONFIG_DIR` override (#255) comes
 * first, then the server's (a pane inherits it through tmux), then `~/.claude`: the order
 * `claudeProjectsDir()` gives the relaunch pin and the Edit history panel. Looking under
 * `~/.claude` alone showed "No response yet" for every session on a relocated folder (#701).
 *
 * ⚠️ A relocated folder is a path somebody chose, and it can sit on a mount that stopped
 * answering, so it is probed bounded first (#516, without `pastCap`: agents poll this).
 * Anything but a directory answers null, which callers read as "no transcript", never as a
 * reason to look under `~/.claude` instead: a file of the same name there is another
 * conversation. The default folder is not probed, so that path is unchanged.
 *
 * ⚠️ Local sessions only read their own override: in a Docker case or on a remote host the
 * value names a folder over there, and the same path on this host is somebody else's.
 */
async function claudeConversationDirs(session: Session): Promise<{ projectsDir: string; historyPath: string } | null> {
  const local = !session.remote && !session.docker;
  const projectsDir = claudeProjectsDir(local ? session.claudeConfigDir() : undefined);
  const relocated = projectsDir !== join(homedir(), '.claude', 'projects');
  if (relocated && (await probePathKind(projectsDir)) !== 'directory') return null;
  return { projectsDir, historyPath: join(dirname(projectsDir), 'history.jsonl') };
}

/** Locate a top-level Claude transcript, including recovered tmux sessions. */
async function findClaudeTranscript(
  projectsDir: string,
  conversationId: string,
  conclavehubSessionId: string
): Promise<{ sessionId: string; path: string } | null> {
  let projectDirs: import('node:fs').Dirent[];
  try {
    projectDirs = await fs.readdir(projectsDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const safeIds = [...new Set([conversationId, conclavehubSessionId])].filter((value) =>
    /^[a-zA-Z0-9._-]+$/.test(value)
  );
  for (const candidateId of safeIds) {
    for (const projectDir of projectDirs) {
      if (!projectDir.isDirectory()) continue;
      const jsonlPath = join(projectsDir, projectDir.name, `${candidateId}.jsonl`);
      try {
        const stat = await fs.stat(jsonlPath);
        if (stat.isFile()) return { sessionId: candidateId, path: jsonlPath };
      } catch {
        /* continue */
      }
    }
  }

  // If mux-sessions.json was lost or stale, reconcileSessions() historically
  // recovered `conclavehub-40568a29` as `restored-40568a29` and used the server cwd.
  // The tmux name still carries the first eight UUID characters, which safely
  // reconnects the viewer when exactly one matching top-level transcript exists.
  const restoredMatch = /^restored-([a-f0-9]{8,})$/i.exec(conclavehubSessionId);
  if (!restoredMatch) return null;
  const fragment = restoredMatch[1].toLowerCase();
  const candidates: Array<{ sessionId: string; path: string; mtimeMs: number }> = [];
  const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

  for (const projectDir of projectDirs) {
    if (!projectDir.isDirectory()) continue;
    const dirPath = join(projectsDir, projectDir.name);
    let files: import('node:fs').Dirent[];
    try {
      files = await fs.readdir(dirPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
      const candidateId = file.name.slice(0, -'.jsonl'.length);
      if (!candidateId.toLowerCase().startsWith(fragment) || !uuidPattern.test(candidateId)) continue;
      const path = join(dirPath, file.name);
      const stat = await fs.stat(path).catch(() => null);
      if (stat) candidates.push({ sessionId: candidateId, path, mtimeMs: stat.mtimeMs });
    }
  }

  const candidateIds = new Set(candidates.map((candidate) => candidate.sessionId));
  if (candidateIds.size !== 1) return null;
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0] ?? null;
}

function isCodexInjectedContext(text: string): boolean {
  return (
    /^# AGENTS\.md instructions\b/i.test(text) ||
    /^<environment_context\b/i.test(text) ||
    /^<turn_aborted\b/i.test(text) ||
    /^<codex_internal_context\b/i.test(text) ||
    /^<recommended_plugins\b/i.test(text) ||
    /^<user_instructions\b/i.test(text) ||
    /^# Options\b/i.test(text)
  );
}

// ── Codex response-viewer support ───────────────────────────────────────────────────────
// Read the rollout's session_meta identity fields (plus turn_context cwd as
// a fallback when the huge session_meta line got truncated by the head read).
function readCodexRolloutMeta(head: string): { cwd?: string; originator?: string } {
  let cwd: string | undefined;
  let originator: string | undefined;
  for (const line of head.split('\n')) {
    if (!line) continue;
    try {
      const entry = JSON.parse(line) as {
        type?: string;
        payload?: { cwd?: string; originator?: string };
      };
      if (entry.type === 'session_meta') {
        cwd ??= entry.payload?.cwd;
        originator ??= entry.payload?.originator;
      } else if (entry.type === 'turn_context') {
        cwd ??= entry.payload?.cwd;
      }
    } catch {
      // Malformed or truncated head line — keep scanning.
    }
    if (cwd && originator) break;
  }
  return { cwd, originator };
}

function extractCodexBlockText(content: unknown, kinds: string[]): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(
      (b): b is { type: string; text: string } =>
        !!b &&
        typeof b === 'object' &&
        kinds.includes((b as { type?: string }).type || '') &&
        typeof (b as { text?: string }).text === 'string'
    )
    .map((b) => b.text)
    .join('\n\n');
}

export function registerLastResponseRoutes(app: FastifyInstance, ctx: SessionRouteContext): void {
  // ========== Rename Session ==========

  app.put('/api/sessions/:id/name', async (req) => {
    const { id } = req.params as { id: string };
    const body = parseBody(SessionNameSchema, req.body, 'Invalid request body');
    const session = findSessionOrFail(ctx, id, req);

    const name = String(body.name || '').slice(0, MAX_SESSION_NAME_LENGTH);
    // A no-op rename (the Session Options name field saves on blur and recomposes the same
    // string) must not flip nameSource to 'manual' or append a custom-title row to the transcript.
    if (name === session.name) return { name: session.name };
    session.name = name;
    // Also update the mux session name if applicable
    ctx.mux.updateSessionName(id, session.name);
    persistAndBroadcastSession(ctx, session);
    await syncClaudeTitle(session);
    return { name: session.name };
  });

  // Resolves the Claude conversation id THIS pane is currently on by matching
  // ~/.claude/history.jsonl (which logs every submitted prompt as
  // {project, sessionId, timestamp}) against the pane's last Enter. After
  // `/clear` Claude keeps writing to a new <uuid>.jsonl, and history.jsonl is
  // the only source-of-truth update that does not rely on project-local hooks
  // (we intentionally don't install hooks in arbitrary user repos, see the
  // POST /api/sessions comment).
  //
  // The pane's own Enter is what makes an entry OURS. `project` alone is not:
  // a cwd is shared by every other ConclaveHub tab on it, by tabs long since
  // closed, and by any plain `claude` the user runs in their own terminal —
  // adopting the newest entry for the cwd pinned the viewer to whichever of
  // those conversations was typed in last, so the eye showed a stranger's
  // transcript. With no correlated entry we keep the id we have; a viewer one
  // turn behind beats a viewer showing someone else's conversation.
  const claudeHistoryPinCache = new LRUMap<string, { submitAt: number; claudeSessionId: string }>({ maxSize: 1024 });

  async function resolveActiveClaudeSessionIdFromHistory(
    session: Session,
    projectsDir: string,
    historyPath: string
  ): Promise<string | null> {
    // A pane whose conversation id came from its OWN hook needs no correlation:
    // $CONCLAVEHUB_SESSION_ID (the pane's env) -> data.session_id (the CLI's own
    // stdin JSON) is a first-hand binding that never looks at cwd, so it cannot
    // be stolen by a sibling pane, a closed tab, or a bare `claude` in a
    // terminal. Guessing can only be worse than the fact. This is also what
    // closes the hole below for a pane driven straight from tmux: it never
    // reaches `if (!submitAt)`.
    if (session.claudeSessionIdIsFirstHand) return null;

    const submitAt = session.lastSubmitAt;
    if (!submitAt) return null; // no anchor at all — nothing to credit
    const cached = claudeHistoryPinCache.get(session.id);
    if (cached && cached.submitAt === submitAt) return cached.claudeSessionId;

    // Ids another live pane is already pinned to can never be ours, and every
    // pane sharing this cwd competes for the entry we are about to claim —
    // including non-Claude panes, since a shell pane can run `claude` too.
    const otherClaudeIds = new Set<string>();
    const otherSubmits: number[] = [];
    for (const s of ctx.sessions.values()) {
      if (s.id === session.id || s.workingDir !== session.workingDir) continue;
      if (s.claudeSessionId) otherClaudeIds.add(s.claudeSessionId);
      if (s.lastSubmitAt) otherSubmits.push(s.lastSubmitAt);
    }

    const stat = await fs.stat(historyPath).catch(() => null);
    if (!stat || stat.size === 0) return null;
    const tail = await readFileTail(historyPath, Buffer.alloc(CLAUDE_HISTORY_TAIL_BYTES), stat.size);
    if (!tail) return null;

    let best: { sessionId: string; dist: number } | undefined;
    for (const line of tail.split('\n')) {
      if (!line) continue;
      let entry: { project?: string; sessionId?: string; timestamp?: number };
      try {
        entry = JSON.parse(line) as typeof entry;
      } catch {
        continue; // the first tail line is usually cut mid-JSON
      }
      const { sessionId, timestamp } = entry;
      if (entry.project !== session.workingDir) continue;
      if (typeof sessionId !== 'string' || !sessionId) continue;
      if (typeof timestamp !== 'number') continue;
      if (otherClaudeIds.has(sessionId)) continue;
      const dist = Math.abs(timestamp - submitAt);
      if (dist > CLAUDE_SUBMIT_MATCH_MS) continue;
      if (otherSubmits.some((other) => Math.abs(timestamp - other) < dist)) continue; // another pane is closer
      if (!best || dist <= best.dist) best = { sessionId, dist }; // ties: the newer entry wins
    }
    if (!best) return null;

    // Sanity: the conversation we switch to must exist on disk and must not be
    // staler than the one we are leaving. A `/clear` successor never is.
    const currentSessionId = session.claudeSessionId || session.id;
    if (best.sessionId !== currentSessionId) {
      const projectDirs = await fs.readdir(projectsDir).catch(() => null);
      if (!projectDirs) return null;
      let candidateMtime = 0;
      let currentMtime = 0;
      for (const projDir of projectDirs) {
        const candidateStat = await fs.stat(join(projectsDir, projDir, `${best.sessionId}.jsonl`)).catch(() => null);
        if (candidateStat && candidateStat.mtimeMs > candidateMtime) candidateMtime = candidateStat.mtimeMs;
        const currentStat = await fs.stat(join(projectsDir, projDir, `${currentSessionId}.jsonl`)).catch(() => null);
        if (currentStat && currentStat.mtimeMs > currentMtime) currentMtime = currentStat.mtimeMs;
      }
      if (candidateMtime === 0) return null; // transcript not written yet — retry next poll
      if (currentMtime > 0 && candidateMtime < currentMtime) return null;
    }

    claudeHistoryPinCache.set(session.id, { submitAt, claudeSessionId: best.sessionId });
    return best.sessionId;
  }

  /**
   * Mirror a rename into the conversation's `/resume` title (claude-session-title.ts).
   * Local Claude-format transcripts only: a remote pane's transcript lives on the remote host and a
   * docker pane's inside the container (HOME=/home/agent), never under the host's projects dir. Best
   * effort: the tab rename has already happened and must not fail on this.
   */
  async function syncClaudeTitle(session: Session): Promise<void> {
    if (
      getCli(session.mode)?.capabilities.transcript !== 'claude-jsonl' ||
      session.remote ||
      session.docker ||
      session.isAdopted
    )
      return;
    try {
      const hookPath = ctx.getTranscriptPath(session.id);
      const dirs = hookPath ? null : await claudeConversationDirs(session);
      const transcript = hookPath
        ? { sessionId: basename(hookPath, '.jsonl'), path: hookPath }
        : dirs
          ? await findClaudeTranscript(dirs.projectsDir, session.claudeSessionId || session.id, session.id)
          : null;
      if (transcript) await appendClaudeCustomTitle(transcript.path, transcript.sessionId, session.name);
    } catch (err) {
      console.warn(`[Session] Could not carry rename into the Claude transcript for ${session.id}:`, err);
    }
  }

  // The body of GET /api/sessions/:id/last-response, so the Discord bridge reads the same transcript
  // the response viewer does (per-CLI reader, pane fallback) without a second copy of this logic.
  const lastResponseFor = async (session: Session, context?: string) => {
    // ⚠️ An adopted session has no transcript ConclaveHub can name. Every reader below pairs one by
    // the id ConclaveHub launched the CLI with or by the session's folder, and neither means anything
    // here: the CLI chose its own id, and the folder is the neutral `/tmp`, so the newest file for
    // that folder would be another conversation's answer shown as this one's. Nothing said yet is
    // the honest answer.
    if (session.isAdopted) {
      return context === 'full' || context === 'turn'
        ? { text: '', timestamp: '', messages: [] }
        : { text: '', timestamp: '' };
    }

    // Codex sessions don't write to ~/.claude/projects — their transcripts
    // live in ~/.codex/sessions/**. Branch to a Codex-specific reader so the
    // response-viewer works for Codex panes too.
    if (getCli(session.mode)?.capabilities.transcript === 'codex-rollout') {
      return await readCodexLastResponse(session, context === 'full');
    }

    // DeepSeek Harness writes a real structured transcript under
    // `$DSH_HOME/sessions/**`, so read that rather than segmenting the pane.
    // ⚠️ For dsh the pane fallback is not merely coarse, it is WRONG: dsh-TUI
    // paints a full-screen splash, and the segmenter served its ASCII-art logo
    // back as the worker's answer (measured), which an agent polling for a
    // reply reads as a reply. So an EMPTY transcript result still wins over the
    // pane — "nothing said yet" is the honest answer. Only `null`, meaning a
    // Node too old to decode zstd, falls through to the segmenter below.
    // ⚠️ Local sessions only: a docker case's harness writes its transcript
    // inside the CONTAINER's ~/.dsh (the workspace bind-mount does not cover
    // it) and a remote-SSH case's lives on the remote host, so the local
    // reader would scan a $DSH_HOME that can never hold this session's file
    // and return "nothing said yet" forever — an agent polling that worker
    // would starve on an answer that exists. Those configurations keep the
    // pane segmenter below: coarse, but the real conversation.
    if (getCli(session.mode)?.capabilities.transcript === 'deepseek-zstd' && !session.docker && !session.remote) {
      const full = context === 'full';
      const transcript = await readDeepSeekLastResponse(session, { blocks: full });
      if (transcript) {
        return {
          text: transcript.text,
          timestamp: transcript.timestamp,
          hasContext: transcript.text.length > 0 || transcript.blocks.length > 0,
          messages: full ? transcript.blocks : undefined,
        };
      }
    }

    // OpenCode / Gemini / Antigravity / Pi render their own TUIs and write no
    // Claude transcript, so the scan below finds nothing and the response viewer
    // renders permanently empty for them. Segment the terminal buffer instead —
    // the pane IS the transcript for these CLIs. Codex is already handled above,
    // where a real rollout file is the better source.
    if (isExternalCliTranscriptMode(session.mode)) {
      // A repainting full-screen TUI (copilot) streams absolute cursor moves, not lines, so the
      // buffer cannot be segmented; read the pane's visible screen instead, and fall back to the
      // buffer when there is no tmux pane to ask (direct PTY, tests).
      const screen =
        transcriptNeedsScreenCapture(session.mode) && session.muxName
          ? (ctx.mux.capturePaneText?.(session.muxName) ?? null)
          : null;
      const blocks = parseExternalCliTranscript(screen ?? session.terminalBuffer, session.mode);
      return {
        text: getLastTranscriptResponse(blocks),
        timestamp: '',
        hasContext: blocks.length > 0,
        messages: context === 'full' ? blocks : undefined,
      };
    }

    // An external CLI with no transcript reader that the pane segmenter cannot read either
    // (jcode: a repainting alternate-screen TUI, whose segmented stream served its welcome
    // banner as "the answer", measured) has nothing honest to return. Empty, "nothing said
    // yet", like the DeepSeek reader above: the Claude scan below would otherwise go looking
    // in ~/.claude/projects and could adopt a Claude conversation from the same folder.
    // `conclavehub agent read --source terminal` / MCP `read_output` still read the screen.
    {
      const caps = getCli(session.mode)?.capabilities;
      if (caps?.external && caps.transcript === 'none') {
        return context === 'full' || context === 'turn'
          ? { text: '', timestamp: '', messages: [] }
          : { text: '', timestamp: '' };
      }
    }

    // `turn` is the brief view's context: the last ANSWERED turn's assistant
    // messages, so a multi-row answer is not reduced to its final row. `text`
    // stays the last assistant row in every mode (agent pollers hash it).
    const wantsMessages = context === 'full' || context === 'turn';

    // Scan <config dir>/projects/*/ for the transcript file: the session's own Claude config
    // folder when it was relocated, else the server's, else ~/.claude.
    const dirs = await claudeConversationDirs(session);
    if (!dirs) return wantsMessages ? { text: '', timestamp: '', messages: [] } : { text: '', timestamp: '' };
    const { projectsDir, historyPath } = dirs;

    // Adopt the current conversation id if the user ran `/clear` — Claude CLI's
    // interactive PTY emits no JSON on stdout, so without this lookup the
    // stored id stays pinned to the pre-/clear transcript.
    const activeId = await resolveActiveClaudeSessionIdFromHistory(session, projectsDir, historyPath);
    if (activeId && activeId !== session.claudeSessionId) {
      session.adoptClaudeSessionId(activeId);
      // Flush the Enter that vouched for this adoption to state.json. A `/clear`
      // emits no completion event, so without this the anchor could still be
      // unpersisted when the server restarts — and recovery would fall back to
      // the launch conversation.
      ctx.persistSessionState(session);
      // Docker sessions: keep the case's resume seed following the live conversation.
      if (session.docker) {
        void persistDockerCaseClaudeSessionId(CONCLAVEHUB_CONFIG_DIR, session.docker.containerName, activeId).catch(
          () => {}
        );
      }
    }

    const claudeSessionId = session.claudeSessionId || session.id;
    const transcript = await findClaudeTranscript(projectsDir, claudeSessionId, session.id);
    if (!transcript) {
      return wantsMessages ? { text: '', timestamp: '', messages: [] } : { text: '', timestamp: '' };
    }

    if (transcript.sessionId !== session.claudeSessionId && transcript.sessionId !== session.id) {
      session.adoptClaudeSessionId(transcript.sessionId);
      if (session.docker) {
        void persistDockerCaseClaudeSessionId(
          CONCLAVEHUB_CONFIG_DIR,
          session.docker.containerName,
          transcript.sessionId
        ).catch(() => {});
      }
    }

    try {
      const content = await fs.readFile(transcript.path, 'utf8');
      const parsed = parseClaudeResponseTranscript(content, wantsMessages);
      if (context === 'turn') {
        return {
          text: parsed.text,
          timestamp: parsed.timestamp,
          messages: selectLastAnsweredTurn(parsed.messages ?? []),
        };
      }
      return parsed;
    } catch {
      return wantsMessages ? { text: '', timestamp: '', messages: [] } : { text: '', timestamp: '' };
    }
  };

  ctx.lastResponseFor = lastResponseFor;

  app.get('/api/sessions/:id/last-response', async (req) => {
    const { id } = req.params as { id: string };
    const session = findSessionOrFail(ctx, id, req);
    return lastResponseFor(session, (req.query as { context?: string }).context);
  });

  // The pane's last Enter (Session.lastSubmitAt) correlated against
  // ~/.codex/history.jsonl, which logs every submitted user message as
  // {session_id, ts}. This identifies the thread the pane is ACTUALLY on and
  // is the only signal that survives /resume, /new and /fork typed inside the
  // codex TUI itself. An entry is credited to this pane only when its Enter is
  // the closest among all codex panes, so a menu keystroke in another pane
  // can't steal the attribution.
  const codexHistoryPinCache = new LRUMap<string, { submitAt: number; threadId: string }>({ maxSize: 1024 });

  async function resolveCodexThreadFromHistory(
    session: { id: string; lastSubmitAt?: number },
    codexHome: string
  ): Promise<string | null> {
    const submitAt = session.lastSubmitAt || 0;
    if (!submitAt) return null;
    const cached = codexHistoryPinCache.get(session.id);
    if (cached && cached.submitAt === submitAt) return cached.threadId;

    const histPath = join(codexHome, 'history.jsonl');
    const st = await fs.stat(histPath).catch(() => null);
    if (!st || st.size === 0) return null;
    const tail = await readFileTail(histPath, Buffer.alloc(65536), st.size);
    if (!tail) return null;

    const WINDOW_MS = 15_000;
    const otherSubmits: number[] = [];
    for (const s of ctx.sessions.values()) {
      if (s.id !== session.id && getCli(s.mode)?.capabilities.transcript === 'codex-rollout' && s.lastSubmitAt) {
        otherSubmits.push(s.lastSubmitAt);
      }
    }

    let best: { threadId: string; dist: number } | undefined;
    for (const line of tail.split('\n')) {
      if (!line) continue;
      let e: { session_id?: string; ts?: number };
      try {
        e = JSON.parse(line);
      } catch {
        continue; // first tail line may be cut mid-JSON
      }
      if (!e.session_id || typeof e.ts !== 'number') continue;
      const tsMs = e.ts * 1000; // history timestamps are unix seconds
      const dist = Math.abs(tsMs - submitAt);
      if (dist > WINDOW_MS) continue;
      if (otherSubmits.some((o) => Math.abs(tsMs - o) < dist)) continue; // another pane is closer
      if (!best || dist < best.dist) best = { threadId: e.session_id, dist };
    }
    if (!best) return null;
    codexHistoryPinCache.set(session.id, { submitAt, threadId: best.threadId });
    return best.threadId;
  }

  // Locate THIS pane's rollout, in order of confidence:
  //   0. history match — the thread the pane last submitted a message to
  //      (see resolveCodexThreadFromHistory); tracks the pane through
  //      /resume //new //fork typed inside the TUI.
  //   1. originator match — ConclaveHub spawns codex panes with
  //      CODEX_INTERNAL_ORIGINATOR_OVERRIDE=conclavehub_<sessionId>, which codex
  //      writes into session_meta.originator of every rollout it creates
  //      (including new files after /new in the same pane; newest match wins).
  //   2. resume-id match — resumed rollouts keep their ORIGINAL session_meta
  //      (codex appends without rewriting it), so originator matching can't
  //      see them; but the rollout uuid is in the filename and we know the id.
  //   3. legacy cwd+mtime heuristic — panes started before this feature, or
  //      TUI-resumed threads before their first tracked submit. Case-blind
  //      cwd compare (codex records the launch-time case, /mnt paths vary)
  //      and rollouts claimed by OTHER conclavehub panes are excluded.
  async function findActiveCodexFile(session: {
    id: string;
    workingDir: string;
    lastSubmitAt?: number;
    codexConfig?: { resumeSessionId?: string };
  }): Promise<string | null> {
    const codexHome = process.env.CODEX_HOME || join(process.env.HOME || homedir() || tmpdir(), '.codex');
    const sessionsDir = join(codexHome, 'sessions');

    const files: Array<{ path: string; mtimeMs: number }> = [];
    const walk = async (dir: string): Promise<void> => {
      let entries: import('node:fs').Dirent[];
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(fullPath);
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
        const st = await fs.stat(fullPath).catch(() => null);
        if (!st || st.size < 100) continue;
        files.push({ path: fullPath, mtimeMs: st.mtimeMs });
      }
    };
    await walk(sessionsDir);
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);

    const historyThreadId = await resolveCodexThreadFromHistory(session, codexHome);
    if (historyThreadId) {
      const hit = files.find((f) => basename(f.path).endsWith(`-${historyThreadId}.jsonl`));
      if (hit) return hit.path;
    }

    const rawResumeId = session.codexConfig?.resumeSessionId;
    const resumeId =
      rawResumeId && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(rawResumeId)
        ? rawResumeId
        : undefined;
    const idMatch = resumeId ? files.find((f) => basename(f.path).endsWith(`-${resumeId}.jsonl`)) : undefined;

    // Scan newest-first for our originator; anything strictly older than the
    // id match can never beat it, so the head reads stop there (mtime ties are
    // still scanned — a /new rollout may land in the same clock tick). The
    // 128 KiB head budget covers the session_meta line, which embeds full
    // base_instructions (observed max ~22 KiB on codex 0.144).
    const originator = `conclavehub_${session.id}`;
    const wantCwd = session.workingDir.toLowerCase();
    const headBuf = Buffer.alloc(131072);
    let cwdFallback: { path: string; mtimeMs: number } | undefined;
    for (const f of files) {
      if (idMatch && f.mtimeMs < idMatch.mtimeMs) break;
      const meta = await readCodexRolloutMetaCached(f.path, headBuf);
      if (!meta) continue;
      if (meta.originator === originator) return f.path; // newest-first → first hit wins
      if (
        !cwdFallback &&
        !idMatch &&
        meta.cwd?.toLowerCase() === wantCwd &&
        // A rollout stamped by another conclavehub pane belongs to that pane.
        !(meta.originator?.startsWith('conclavehub_') && meta.originator !== originator)
      ) {
        cwdFallback = f;
      }
    }

    return idMatch?.path ?? cwdFallback?.path ?? null;
  }

  // session_meta is written once when codex creates the rollout and never
  // rewritten (verified: resume appends without touching it), so the parsed
  // identity of a given path can be cached forever. This turns the per-request
  // scan into stat calls plus head reads for new files only.
  const codexRolloutMetaCache = new LRUMap<string, { cwd?: string; originator?: string }>({ maxSize: 4096 });

  async function readCodexRolloutMetaCached(
    filePath: string,
    headBuf: Buffer
  ): Promise<{ cwd?: string; originator?: string } | null> {
    const cached = codexRolloutMetaCache.get(filePath);
    if (cached) return cached;
    const head = await readFileHead(filePath, headBuf);
    if (!head) return null;
    const meta = readCodexRolloutMeta(head);
    // Don't cache a still-incomplete head: a rollout being created may not
    // have flushed session_meta/turn_context yet.
    if (!meta.cwd && !meta.originator) return meta;
    codexRolloutMetaCache.set(filePath, meta);
    return meta;
  }

  // Single pass over a Codex rollout: track the last assistant message (for the
  // default eye view) and, when `full`, the whole user/assistant thread.
  //
  // User turns come from event_msg/user_message when available: codex emits one
  // per REAL user input, and injected context (AGENTS.md, environment_context,
  // compaction summaries, …) never appears there — so no filtering heuristics.
  // response_item user rows duplicate those inputs mixed with the injections;
  // they are kept only as a fallback for old rollouts without event_msg rows.
  async function readCodexLastResponse(
    session: { id: string; workingDir: string; codexConfig?: { resumeSessionId?: string } },
    full: boolean
  ): Promise<{
    text: string;
    timestamp: string;
    messages?: Array<{ role: string; text: string; timestamp?: string }>;
  }> {
    const empty = full ? { text: '', timestamp: '', messages: [] } : { text: '', timestamp: '' };
    const filePath = await findActiveCodexFile(session);
    if (!filePath) return empty;

    let content: string;
    try {
      content = await fs.readFile(filePath, 'utf8');
    } catch {
      return empty;
    }

    let lastText = '';
    let lastTimestamp = '';
    const messages: Array<{ role: string; text: string; timestamp?: string; legacyUser?: boolean }> = [];
    // Multiset of event-sourced user texts: a real input appears BOTH as an
    // event_msg and as a response_item row, so each event text cancels exactly
    // one legacy twin. Legacy rows without an event twin (turns written by an
    // older codex appending to the same rollout) survive — a file-wide boolean
    // would wrongly drop them.
    const eventUserTexts = new Map<string, number>();

    for (const line of content.split('\n')) {
      if (!line) continue;
      let entry: {
        timestamp?: string;
        type?: string;
        payload?: {
          type?: string;
          role?: string;
          content?: unknown;
          message?: unknown;
          images?: unknown;
          local_images?: unknown;
        };
      };
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (full && entry.type === 'event_msg' && entry.payload?.type === 'user_message') {
        let text = typeof entry.payload.message === 'string' ? entry.payload.message.trim() : '';
        if (text && isCodexInjectedContext(text)) continue;
        if (text) eventUserTexts.set(text, (eventUserTexts.get(text) || 0) + 1);
        // Image-only (or image+text) inputs: the text field alone would make
        // the turn vanish, so surface a placeholder.
        const imageCount =
          (Array.isArray(entry.payload.images) ? entry.payload.images.length : 0) +
          (Array.isArray(entry.payload.local_images) ? entry.payload.local_images.length : 0);
        if (imageCount > 0) text = text ? `${text}\n\n*[image ×${imageCount}]*` : `*[image ×${imageCount}]*`;
        if (text) messages.push({ role: 'user', text, timestamp: entry.timestamp });
        continue;
      }
      if (entry.type !== 'response_item' || entry.payload?.type !== 'message') continue;
      const role = entry.payload?.role;
      if (role === 'assistant') {
        const text = extractCodexBlockText(entry.payload?.content, ['output_text', 'text']);
        if (text) {
          lastText = text;
          lastTimestamp = entry.timestamp || '';
          if (full) messages.push({ role: 'assistant', text, timestamp: entry.timestamp });
        }
      } else if (role === 'user' && full) {
        const text = extractCodexBlockText(entry.payload?.content, ['input_text', 'text']).trim();
        // Drop Codex's injected context turns (AGENTS.md, environment_context, …)
        // so the thread shows real user prompts only.
        if (text && !isCodexInjectedContext(text)) {
          messages.push({ role: 'user', text, timestamp: entry.timestamp, legacyUser: true });
        }
      }
    }

    const thread = messages
      .filter((m) => {
        if (!m.legacyUser) return true;
        const n = eventUserTexts.get(m.text) || 0;
        if (n > 0) {
          eventUserTexts.set(m.text, n - 1);
          return false; // duplicate of an event_msg row already in the thread
        }
        return true;
      })
      .map(({ role, text, timestamp }) => ({ role, text, timestamp }));

    return full
      ? { text: lastText, timestamp: lastTimestamp, messages: thread }
      : { text: lastText, timestamp: lastTimestamp };
  }
}
