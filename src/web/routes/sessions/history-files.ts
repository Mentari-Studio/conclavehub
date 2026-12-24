/**
 * @fileoverview Reads past Claude conversations from the project folders on disk.
 */
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeProjectDirName } from '../../../case-rename.js';
import { CLAUDE_WORKTREE_PATH } from './shared.js';
import fs from 'node:fs/promises';

// ═══════════════════════════════════════════════════════════════
// History — list past Claude conversations for resume
// ═══════════════════════════════════════════════════════════════

/** Extract the text of the first user message from a JSONL transcript head. */
function extractFirstUserPrompt(head: string): string | undefined {
  const MAX_PROMPT_LEN = 120;
  // Iterate lines without allocating a full split array
  let start = 0;
  while (start < head.length) {
    const end = head.indexOf('\n', start);
    const line = end === -1 ? head.slice(start) : head.slice(start, end);
    start = end === -1 ? head.length : end + 1;
    if (!line.includes('"type":"user"')) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.type !== 'user' || !entry.message) continue;
      const content = entry.message.content;
      let text: string | undefined;
      if (typeof content === 'string') {
        text = content;
      } else if (Array.isArray(content)) {
        const textBlock = content.find((b: { type: string }) => b.type === 'text');
        if (textBlock) text = textBlock.text;
      }
      if (!text) continue;
      // Strip XML-like system/command tags and ANSI escapes from transcripts
      text = text
        .replace(/<[^>]+>/g, '')
        .replace(new RegExp(String.raw`\x1b\[[0-9;]*[a-zA-Z]`, 'g'), '')
        .trim()
        .replace(/\s+/g, ' ');
      if (!text) continue;
      // Skip system-injected messages, slash command artifacts, and expanded skill prompts
      if (
        /^(Caveat:|init\b|clear\b|resume\b|\/[a-z][\w-]*\b|You are a |\[Request |Set model to )/i.test(text) ||
        /^(Please )?(analyze|review) this codebase/i.test(text) ||
        /^(Read|Implement the following) .+, then (search|list|check) /i.test(text) ||
        /^\d+ vulnerabilit/i.test(text) ||
        /\btoolu_/.test(text) ||
        /^[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]+/.test(text) ||
        /\b(sk-ant-|ANTHROPIC_API_KEY|API_KEY=|SECRET|TOKEN=)/i.test(text) ||
        text.length < 8
      )
        continue;
      return text.length > MAX_PROMPT_LEN ? text.slice(0, MAX_PROMPT_LEN) + '\u2026' : text;
    } catch {
      // Malformed line — skip
    }
  }
  return undefined;
}

/**
 * Is this `entrypoint` value an automated/SDK-driven invocation?
 *
 * ⚠️ Deliberately a BLOCKLIST on the SDK shape, not an allowlist on `'cli'`.
 * The exclusion below hides rows, so an allowlist fails CLOSED on any value
 * Claude Code has not shipped yet: the day it stamps a new interactive
 * entrypoint (a rename, or a second interactive host), every transcript stops
 * matching `'cli'` and the whole Past Sessions list goes blank with nothing in
 * the UI to explain it. A blocklist fails OPEN instead — an automated
 * entrypoint we do not recognize yet costs a few noisy rows, which is the
 * annoyance this filter set out to fix rather than a broken feature.
 *
 * Observed values: `cli` (interactive), `sdk-cli` / `sdk-py` (automated).
 */
function isAutomatedEntrypoint(entrypoint: string): boolean {
  return /^sdk(-|$)/.test(entrypoint);
}

/**
 * The `entrypoint` field Claude Code stamps on its own message records:
 * 'cli' for a real interactive session, something else (e.g. 'sdk-py') for
 * an SDK/automated invocation. Used to exclude non-interactive transcripts
 * (CI review bots, etc.) from the resumable history list — they were never
 * something a user can resume into.
 *
 * Scans every `"type":"user"`/`"type":"assistant"` line with an entrypoint
 * field — not just the first one — and returns 'cli' the moment ANY of them
 * carries it. A transcript is excluded only when every entrypoint-bearing
 * message says something else; "first field wins" would misattribute a
 * transcript that started under an older Claude Code version (no entrypoint
 * on its true first message) and later picked up a non-'cli' entrypoint on
 * some later message, wrongly hiding a genuinely interactive session. This
 * deliberately errs toward keeping a session visible: one real interactive
 * message anywhere is enough. Returns undefined ("unknown", fail-open) only
 * when nothing scanned carries the field at all.
 */
function extractTranscriptEntrypoint(text: string): string | undefined {
  let start = 0;
  let sawNonCli: string | undefined;
  while (start < text.length) {
    const end = text.indexOf('\n', start);
    const line = end === -1 ? text.slice(start) : text.slice(start, end);
    start = end === -1 ? text.length : end + 1;
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue;
    if (!line.includes('"entrypoint"')) continue;
    try {
      const entry = JSON.parse(line);
      if ((entry.type === 'user' || entry.type === 'assistant') && typeof entry.entrypoint === 'string') {
        if (entry.entrypoint === 'cli') return 'cli';
        sawNonCli ??= entry.entrypoint;
      }
    } catch {
      // Malformed/truncated line — skip
    }
  }
  return sawNonCli;
}

/** Git/worktree facts recovered from a transcript. Every field is optional —
 *  "unknown" must stay distinguishable from "not a worktree" (#265/#266). */
type TranscriptGitInfo = {
  /** The literal `cwd` Claude Code stamped on its own records. */
  cwd?: string;
  gitBranch?: string;
  worktreeName?: string;
  /** Main repo root the worktree belongs to. */
  worktreeRepo?: string;
};

/**
 * Recover cwd / branch / worktree from a transcript chunk.
 *
 * Claude Code stamps `"cwd"` and `"gitBranch"` on every user/assistant record,
 * and writes a dedicated `worktree-state` record when the session was started
 * through its own worktree feature. This reads buffers `scanProjectDir` has
 * ALREADY loaded, so it costs no extra file I/O.
 *
 * Why this matters beyond a label: `decodeProjectKey()` reconstructs a path by
 * stat-walking the filesystem and falls back to `$HOME` when nothing resolves.
 * A deleted worktree is the normal end of a worktree's life, so every past
 * worktree session used to collapse onto `$HOME` (#265). The transcript value
 * is the literal cwd — non-lossy, and it survives the directory being removed.
 *
 * cwd is taken from the FIRST record that carries it (a session's cwd does not
 * move); gitBranch from the LAST (a branch genuinely changes mid-session, and
 * the newest value in the scanned chunk is the closest to current).
 */
function extractTranscriptGitInfo(text: string): TranscriptGitInfo {
  const info: TranscriptGitInfo = {};
  let start = 0;
  while (start < text.length) {
    const end = text.indexOf('\n', start);
    const line = end === -1 ? text.slice(start) : text.slice(start, end);
    start = end === -1 ? text.length : end + 1;

    // Highest-confidence source: Claude's own worktree record. Names the
    // worktree explicitly, so it beats anything inferred from the path.
    if (line.includes('"worktree-state"')) {
      try {
        const rec = JSON.parse(line) as {
          worktreeSession?: { worktreeName?: unknown; worktreePath?: unknown; originalCwd?: unknown };
        };
        const ws = rec.worktreeSession;
        if (ws) {
          if (typeof ws.worktreeName === 'string') info.worktreeName ||= ws.worktreeName;
          if (typeof ws.originalCwd === 'string') info.worktreeRepo ||= ws.originalCwd;
          if (typeof ws.worktreePath === 'string') info.cwd ||= ws.worktreePath;
        }
      } catch {
        // Malformed/truncated line — skip
      }
      continue;
    }

    if (!line.includes('"cwd"') && !line.includes('"gitBranch"')) continue;
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue;
    try {
      const rec = JSON.parse(line) as { cwd?: unknown; gitBranch?: unknown };
      if (!info.cwd && typeof rec.cwd === 'string' && rec.cwd) info.cwd = rec.cwd;
      // Last one wins — closest to the session's current branch.
      if (typeof rec.gitBranch === 'string' && rec.gitBranch) info.gitBranch = rec.gitBranch;
    } catch {
      // Malformed/truncated line — skip
    }
  }

  // No explicit worktree record: infer from Claude's own worktree path layout.
  // A worktree created by hand (`git worktree add` anywhere) has no recoverable
  // NAME here — it still gets a branch, and the badge degrades to branch-only
  // rather than guessing.
  if (!info.worktreeName && info.cwd) {
    const m = CLAUDE_WORKTREE_PATH.exec(info.cwd);
    if (m) {
      info.worktreeName = m[2];
      info.worktreeRepo ||= m[1];
    }
  }
  return info;
}

/**
 * Extract the text of the LAST user message from a JSONL transcript chunk
 * (COD-145). Mirrors `extractFirstUserPrompt` exactly — same user-message
 * detection, same noise/secret/slash-command filters, same 120-char cap — but
 * keeps the last qualifying match instead of returning on the first. Scan the
 * file tail for this (the most recent prompt lives near the end).
 */
function extractLastUserPrompt(text: string): string | undefined {
  const MAX_PROMPT_LEN = 120;
  let result: string | undefined;
  let start = 0;
  while (start < text.length) {
    const end = text.indexOf('\n', start);
    const line = end === -1 ? text.slice(start) : text.slice(start, end);
    start = end === -1 ? text.length : end + 1;
    if (!line.includes('"type":"user"')) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.type !== 'user' || !entry.message) continue;
      const content = entry.message.content;
      let msgText: string | undefined;
      if (typeof content === 'string') {
        msgText = content;
      } else if (Array.isArray(content)) {
        const textBlock = content.find((b: { type: string }) => b.type === 'text');
        if (textBlock) msgText = textBlock.text;
      }
      if (!msgText) continue;
      msgText = msgText
        .replace(/<[^>]+>/g, '')
        .replace(new RegExp(String.raw`\x1b\[[0-9;]*[a-zA-Z]`, 'g'), '')
        .trim()
        .replace(/\s+/g, ' ');
      if (!msgText) continue;
      if (
        /^(Caveat:|init\b|clear\b|resume\b|\/[a-z][\w-]*\b|You are a |\[Request |Set model to )/i.test(msgText) ||
        /^(Please )?(analyze|review) this codebase/i.test(msgText) ||
        /^(Read|Implement the following) .+, then (search|list|check) /i.test(msgText) ||
        /^\d+ vulnerabilit/i.test(msgText) ||
        /\btoolu_/.test(msgText) ||
        /^[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]+/.test(msgText) ||
        /\b(sk-ant-|ANTHROPIC_API_KEY|API_KEY=|SECRET|TOKEN=)/i.test(msgText) ||
        msgText.length < 8
      )
        continue;
      result = msgText.length > MAX_PROMPT_LEN ? msgText.slice(0, MAX_PROMPT_LEN) + '…' : msgText;
    } catch {
      // Malformed line — skip
    }
  }
  return result;
}

/**
 * Decode a Claude project key (e.g. "-Users-teigen-Documents-Workspace-AI-project-Mirror")
 * back to a filesystem path ("/Users/teigen/Documents/Workspace/AI_project/Mirror").
 *
 * Claude CLI encodes both '/' and '_' as '-', so each '-' in the key could be
 * any of: '/' (path separator), '_' (underscore), or '-' (literal dash).
 *
 * Strategy: recursive backtracking with longest-match-first preference.
 * At each segment boundary, try joining as many segments as possible (with '_'
 * or '-') into a single existing directory name. If a shorter match leads to a
 * dead end, backtrack and try the next-shorter candidate.
 *
 * Why backtracking: when both `diary/` and `diary-app/` exist as siblings, the
 * naive shortest-match would pick `diary` and then fail to find `app` inside,
 * leaving the rest of the key unresolved. Longest-first picks `diary-app`.
 */
async function decodeProjectKey(projKey: string): Promise<string> {
  const encoded = projKey.startsWith('-') ? projKey.slice(1) : projKey;
  const segments = encoded.split('-');

  const isDirCache = new Map<string, boolean>();
  const isDir = async (p: string): Promise<boolean> => {
    const cached = isDirCache.get(p);
    if (cached !== undefined) return cached;
    const result = await fs
      .stat(p)
      .then((s) => s.isDirectory())
      .catch(() => false);
    isDirCache.set(p, result);
    return result;
  };

  // Recursive backtracking: returns the deepest valid path that consumes all
  // segments. Tries the longest segment-join first at each step so that
  // dash-containing directory names win over shorter same-prefix siblings.
  async function tryDecode(idx: number, current: string): Promise<string | null> {
    if (idx >= segments.length) return current;
    const maxLook = Math.min(idx + 4, segments.length);
    // Longest first: end = maxLook-1 down to idx
    for (let end = maxLook - 1; end >= idx; end--) {
      const candidates: string[] = [];
      if (end === idx) {
        // Skip an EMPTY segment: `isDir(current + '/' + '')` stats `current + '/'`,
        // which always succeeds, so the empty candidate would match unconditionally
        // and swallow the doubled dash that is the whole signature of a dotdir. It
        // then resolves "/home/x/.sib" to "/home/x//sib" whenever a non-dot sibling
        // exists, and shadows the dotdir branch below in every other case.
        if (segments[idx] !== '') candidates.push(segments[idx]);
      } else {
        candidates.push(segments.slice(idx, end + 1).join('-'));
        candidates.push(segments.slice(idx, end + 1).join('_'));
      }
      for (const child of candidates) {
        const candidate = current + '/' + child;
        if (await isDir(candidate)) {
          const result = await tryDecode(end + 1, candidate);
          if (result) return result;
        }
      }
    }
    // The encoder maps both '/' and '.' to '-', so a literal '.' in the
    // original path (e.g. "/home/timkjr/.conclavehub") collapses into an empty
    // split segment here. Retry this window as a dotdir/dotfile: ".<join>".
    if (segments[idx] === '' && idx + 1 < segments.length) {
      const dotMaxLook = Math.min(idx + 1 + 4, segments.length);
      for (let end = dotMaxLook - 1; end >= idx + 1; end--) {
        const dotCandidates =
          end === idx + 1
            ? [segments[idx + 1]]
            : [segments.slice(idx + 1, end + 1).join('-'), segments.slice(idx + 1, end + 1).join('_')];
        for (const child of dotCandidates) {
          const candidate = current + '/.' + child;
          if (await isDir(candidate)) {
            const result = await tryDecode(end + 1, candidate);
            if (result) return result;
          }
        }
      }
    }
    return null;
  }

  const decoded = await tryDecode(0, '');
  if (decoded) return decoded;

  // Fallback: greedy shortest-match (original behavior) — best effort when
  // no fully-valid path exists (e.g. directory was deleted after the
  // conversation was recorded).
  let current = '';
  let i = 0;
  while (i < segments.length) {
    let matched = false;
    const maxLook = Math.min(i + 4, segments.length);
    for (let end = i; end < maxLook; end++) {
      const candidates: string[] = [];
      if (end === i) {
        // Same empty-segment skip as tryDecode above. This loop is shortest-match
        // first, so without it the empty candidate matches on the very first try
        // and sets `matched`, leaving the dotdir branch below permanently dead.
        if (segments[i] !== '') candidates.push(segments[i]);
      } else {
        candidates.push(segments.slice(i, end + 1).join('_'));
        candidates.push(segments.slice(i, end + 1).join('-'));
      }
      for (const child of candidates) {
        const candidate = current + '/' + child;
        if (await isDir(candidate)) {
          current = candidate;
          i = end + 1;
          matched = true;
          break;
        }
      }
      if (matched) break;
    }
    if (!matched && segments[i] === '' && i + 1 < segments.length) {
      const dotMaxLook = Math.min(i + 1 + 4, segments.length);
      for (let end = i + 1; end < dotMaxLook; end++) {
        const dotCandidates =
          end === i + 1
            ? [segments[i + 1]]
            : [segments.slice(i + 1, end + 1).join('_'), segments.slice(i + 1, end + 1).join('-')];
        for (const child of dotCandidates) {
          const candidate = current + '/.' + child;
          if (await isDir(candidate)) {
            current = candidate;
            i = end + 1;
            matched = true;
            break;
          }
        }
        if (matched) break;
      }
    }
    if (!matched) {
      if (segments[i] === '') {
        // Nothing on disk matched (the usual reason this fallback runs at all is
        // that the directory was deleted). An empty segment still means the
        // encoder ate a literal '.', so guess the dotdir form rather than
        // appending a bare '/' and emitting a "//" path.
        if (i + 1 < segments.length) {
          current = current + '/.' + segments[i + 1];
          i += 2;
        } else {
          i++;
        }
      } else {
        current = current + '/' + segments[i];
        i++;
      }
    }
  }
  const finalExists = await fs
    .access(current)
    .then(() => true)
    .catch(() => false);
  return finalExists ? current : process.env.HOME || homedir() || tmpdir();
}

/** Read the first `buf.length` bytes of a file for content sniffing. */
export async function readFileHead(path: string, buf: Buffer): Promise<string | null> {
  try {
    const fd = await fs.open(path, 'r');
    const { bytesRead } = await fd.read(buf, 0, buf.length, 0);
    await fd.close();
    return buf.toString('utf8', 0, bytesRead);
  } catch {
    return null;
  }
}

/** Read the last `buf.length` bytes of a file (for tail-scanning user prompts). */
export async function readFileTail(path: string, buf: Buffer, fileSize: number): Promise<string | null> {
  try {
    const fd = await fs.open(path, 'r');
    const offset = Math.max(0, fileSize - buf.length);
    const { bytesRead } = await fd.read(buf, 0, buf.length, offset);
    await fd.close();
    const text = buf.toString('utf8', 0, bytesRead);
    // Skip first partial line when we didn't read from the start
    if (offset > 0) {
      const nl = text.indexOf('\n');
      return nl >= 0 ? text.slice(nl + 1) : null;
    }
    return text;
  } catch {
    return null;
  }
}

export type HistorySession = {
  sessionId: string;
  workingDir: string;
  projectKey: string;
  sizeBytes: number;
  lastModified: string;
  firstPrompt?: string;
  lastPrompt?: string;
  /** True when workingDir came from the transcript rather than decodeProjectKey's guess. */
  workingDirExact?: boolean;
  gitBranch?: string;
  worktreeName?: string;
  worktreeRepo?: string;
};

// Scan a single project directory and return all valid history sessions in it.
// Reused by both the global overview and the single-folder drill-down.
export async function scanProjectDir(
  projPath: string,
  projDir: string,
  smallHeadBuf: Buffer,
  headBuf: Buffer
): Promise<HistorySession[]> {
  const out: HistorySession[] = [];
  const stat = await fs.stat(projPath).catch(() => null);
  if (!stat?.isDirectory()) return out;

  const workingDir = await decodeProjectKey(projDir);
  const staleCwd = new Map<string, boolean>();
  const entries = await fs.readdir(projPath).catch(() => [] as string[]);

  for (const entry of entries) {
    if (!entry.endsWith('.jsonl')) continue;
    const sessionId = entry.replace('.jsonl', '');
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(sessionId)) continue;

    const filePath = join(projPath, entry);
    const fileStat = await fs.stat(filePath).catch(() => null);
    if (!fileStat) continue;
    if (fileStat.size < 4000) continue;

    const hasConversation = (text: string) =>
      text.includes('"type":"user"') || text.includes('"type":"assistant"') || text.includes('"type":"summary"');

    // Two-tier head read: try the cheap smallHeadBuf (16KB) size first -- enough
    // for the vast majority of transcripts -- and only escalate to the full
    // headBuf (128KB) when that wasn't enough. Reading 128KB unconditionally for
    // EVERY file in the directory roughly quadrupled the cost of a full scan
    // (measured against a real ~/.claude/projects tree: ~4x both bytes read and
    // wall time) to fix a problem only ~28% of files actually have. Escalating
    // resolves the restart-bookkeeping case (the reason 128KB exists at all)
    // without ever touching the tail-read fallback below for most of that 28%.
    let head = await readFileHead(filePath, smallHeadBuf);
    let foundContent = head ? hasConversation(head) : false;
    let firstPrompt = head ? extractFirstUserPrompt(head) : undefined;
    if ((!foundContent || !firstPrompt) && head !== null && fileStat.size > smallHeadBuf.length) {
      const biggerHead = await readFileHead(filePath, headBuf);
      if (biggerHead) {
        head = biggerHead;
        if (!foundContent) foundContent = hasConversation(head);
        if (!firstPrompt) firstPrompt = extractFirstUserPrompt(head);
      }
    }

    let tail: string | null = null;
    // `head === null` (a failed read -- e.g. EMFILE while scanning hundreds of
    // files) must also get a shot at the tail, not just "file bigger than the
    // head buffer". Losing this dropped the session from history entirely
    // instead of giving it a second chance, for any file at or under the head
    // buffer size whose head read happened to fail.
    if (!foundContent && (head === null || fileStat.size > headBuf.length)) {
      const tailBuf = Buffer.alloc(32768);
      tail = await readFileTail(filePath, tailBuf, fileStat.size);
      if (tail) foundContent = hasConversation(tail);
    }
    if (!foundContent) continue;

    // firstPrompt was already attempted from head (both tiers) above; this is
    // purely the tail fallback for whatever's left unresolved.
    if (!firstPrompt && (head === null || fileStat.size > headBuf.length)) {
      if (!tail) {
        const tailBuf = Buffer.alloc(32768);
        tail = await readFileTail(filePath, tailBuf, fileStat.size);
      }
      if (tail) firstPrompt = extractFirstUserPrompt(tail);
    }

    // COD-145: last (most recent) user prompt lives near the END of the file, so
    // prefer the tail. For large files where no tail was read yet, read one
    // (mirrors the firstPrompt > headBuf.length block). Small files fit in `head`,
    // which then contains the whole transcript — scan it for the last match instead.
    if (!tail && fileStat.size > headBuf.length) {
      const tailBuf = Buffer.alloc(32768);
      tail = await readFileTail(filePath, tailBuf, fileStat.size);
    }
    const lastPrompt =
      (tail ? extractLastUserPrompt(tail) : undefined) ?? (head ? extractLastUserPrompt(head) : undefined);

    // Automated/SDK-driven invocations (CI review bots, etc.) write transcripts
    // into the same ~/.claude/projects tree as interactive sessions but were
    // never something a user can resume into — no PTY, no running process, and
    // their "conversation" is typically a single one-shot prompt (often with a
    // full diff embedded, which is exactly why it dwarfs this scanner's read
    // windows and shows up above as blank or as an identical boilerplate
    // sentence across many rows). Checked last, so it reuses whatever `head`/
    // `tail` the prompt extraction above already read rather than triggering
    // an extra file read. Missing entrypoint (older transcripts) reads as
    // interactive — fail open, matching every other gating check in this
    // codebase.
    //
    // head and tail are checked independently and merged with "cli wins" (not
    // a first-truthy-value `??` chain): a large file's head might land on a
    // non-'cli' message while a real interactive message sits in the tail (or
    // vice versa), and either one being 'cli' is enough to keep the session.
    const headEntrypoint = head ? extractTranscriptEntrypoint(head) : undefined;
    const tailEntrypoint = tail ? extractTranscriptEntrypoint(tail) : undefined;
    const entrypoint =
      headEntrypoint === 'cli' || tailEntrypoint === 'cli' ? 'cli' : (headEntrypoint ?? tailEntrypoint);
    if (entrypoint && isAutomatedEntrypoint(entrypoint)) continue;

    // Git/worktree facts from the buffers already read above — no extra I/O.
    // head first (cwd is stamped near the top; median offset ~1KB), tail as the
    // fallback for transcripts whose head read failed or came up empty.
    const headGit = head ? extractTranscriptGitInfo(head) : {};
    const tailGit = tail ? extractTranscriptGitInfo(tail) : {};
    const git: TranscriptGitInfo = {
      cwd: headGit.cwd ?? tailGit.cwd,
      // Last-wins within a chunk; across chunks the tail is the newer one.
      gitBranch: tailGit.gitBranch ?? headGit.gitBranch,
      worktreeName: headGit.worktreeName ?? tailGit.worktreeName,
      worktreeRepo: headGit.worktreeRepo ?? tailGit.worktreeRepo,
    };

    // A case rename moves the project directory but leaves the old path in each transcript's
    // cwd. When that cwd is gone and the decoded key is a real folder that encodes back to this
    // very key (not the $HOME collapse of #265), the key is the truer answer.
    let cwd = git.cwd;
    if (cwd !== undefined && cwd !== workingDir) {
      let stale = staleCwd.get(cwd);
      if (stale === undefined) {
        stale =
          claudeProjectDirName(workingDir) === projDir &&
          (await fs.stat(cwd).then(
            () => false,
            () => true
          )) &&
          (await fs.stat(workingDir).then(
            (s) => s.isDirectory(),
            () => false
          ));
        staleCwd.set(cwd, stale);
      }
      if (stale) cwd = undefined;
    }

    out.push({
      sessionId,
      // The transcript's literal cwd beats decodeProjectKey's stat-walked guess,
      // which silently collapses to $HOME once the directory is gone (#265).
      // Absent cwd falls back to the old behaviour rather than inventing a path.
      workingDir: cwd ?? workingDir,
      workingDirExact: cwd !== undefined,
      projectKey: projDir,
      sizeBytes: fileStat.size,
      lastModified: fileStat.mtime.toISOString(),
      firstPrompt,
      lastPrompt,
      gitBranch: git.gitBranch,
      worktreeName: git.worktreeName,
      worktreeRepo: git.worktreeRepo,
    });
  }
  return out;
}
