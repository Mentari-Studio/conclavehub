/**
 * @fileoverview Full-text search over an agent's past sessions (BRAINSTORM.md P2 step 4):
 * SQLite FTS5 through Node's built-in `node:sqlite` (no new dependency), at `dataPath('agents.db')`.
 *
 * Two kinds of document per session:
 *   transcript  the conversation text (user + assistant prose), chunked, re-read when the file changed
 *   summary     an episodic summary a review wrote (decisions, failures, outcome); expires after
 *               `RETENTION_DAYS` unless pinned
 * Everything is redacted before it is stored. Indexing is lazy (on search) and incremental by mtime.
 *
 * shortcut: transcripts are found for claude only (`<projects>/<dir>/<sessionId>.jsonl`, the id ConclaveHub
 * launches with); other CLIs are searchable through their review summaries. Add their transcript
 * readers here when a review alone is not enough.
 */

import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { dataPath } from '../config/instance.js';
import { claudeProjectsDir } from '../utils/claude-transcript.js';
import { claudeProjectDirName } from '../case-rename.js';
import { type AgentSessionEntry, sessionsOfAgent } from './agent-store.js';
import { appendDailyNoteSync, readMemory } from './memory-store.js';
import { withoutSensitive } from './sensitive-data.js';
import { redactSecrets } from './text-safety.js';

export const RETENTION_DAYS = 90;
const CHUNK_CHARS = 2000;
const MAX_TRANSCRIPT_CHARS = 400_000;

// Minimal local typing: @types/node in this repo predates node:sqlite.
interface Stmt {
  run(...p: unknown[]): unknown;
  all(...p: unknown[]): Array<Record<string, unknown>>;
  get(...p: unknown[]): Record<string, unknown> | undefined;
}
interface Db {
  exec(sql: string): void;
  prepare(sql: string): Stmt;
  close(): void;
}

let db: Db | undefined;
let dbPath: string | undefined;

function open(): Db {
  const path = dataPath('agents.db');
  if (db && dbPath === path) return db;
  db?.close();
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: new (p: string) => Db };
  db = new DatabaseSync(path);
  dbPath = path;
  db.exec(`
    CREATE TABLE IF NOT EXISTS docs (
      rowid INTEGER PRIMARY KEY,
      agentId TEXT NOT NULL, sessionId TEXT NOT NULL, kind TEXT NOT NULL,
      caseName TEXT, createdAt INTEGER NOT NULL, pinned INTEGER NOT NULL DEFAULT 0, text TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS docs_session ON docs(sessionId, kind);
    CREATE TABLE IF NOT EXISTS indexed (sessionId TEXT PRIMARY KEY, mtimeMs REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS doc_embeddings (
      doc_rowid INTEGER PRIMARY KEY,
      model TEXT NOT NULL,
      dim INTEGER NOT NULL,
      vec BLOB NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(text, content='docs', content_rowid='rowid');
    CREATE TRIGGER IF NOT EXISTS docs_ai AFTER INSERT ON docs BEGIN
      INSERT INTO docs_fts(rowid, text) VALUES (new.rowid, new.text); END;
    CREATE TRIGGER IF NOT EXISTS docs_ad AFTER DELETE ON docs BEGIN
      INSERT INTO docs_fts(docs_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
      DELETE FROM doc_embeddings WHERE doc_rowid = old.rowid; END;
  `);
  return db;
}

/** Close the handle (tests switch HOME between files). */
export function closeSessionIndex(): void {
  db?.close();
  db = undefined;
  dbPath = undefined;
}

function chunk(text: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += CHUNK_CHARS) out.push(text.slice(i, i + CHUNK_CHARS));
  return out;
}

/**
 * User + assistant prose from a transcript JSONL or JSON (Claude, Codex rollout, OpenCode, Gemini CLI, OMP).
 * Tool calls and raw blobs are omitted so FTS5 stays high-signal across every CLI harness.
 */
export function transcriptText(raw: string): string {
  const parts: string[] = [];
  let size = 0;
  const extractFromRow = (row: {
    type?: string;
    role?: string;
    text?: unknown;
    content?: unknown;
    parts?: unknown;
    message?: { role?: string; content?: unknown; parts?: unknown };
    payload?: { type?: string; role?: string; content?: unknown; message?: string };
  }) => {
    const kind = row.payload?.role ?? row.message?.role ?? row.role ?? row.type;
    const isUser = kind === 'user' || row.payload?.type === 'user_message';
    const isAgent = kind === 'assistant' || kind === 'model' || row.payload?.type === 'agent_message';
    if (!isUser && !isAgent) return;
    const c =
      row.message?.content ??
      row.message?.parts ??
      row.content ??
      row.parts ??
      row.payload?.content ??
      row.payload?.message ??
      row.text;
    const texts =
      typeof c === 'string'
        ? [c]
        : Array.isArray(c)
          ? c
              .filter(
                (x) =>
                  typeof x === 'string' ||
                  ((!x?.type || x.type === 'text' || x.type === 'input_text' || x.type === 'output_text') &&
                    typeof x?.text === 'string')
              )
              .map((x) => (typeof x === 'string' ? x : (x.text as string)))
          : [];
    for (const t of texts) {
      if (t.startsWith('<') && /^<(?:command|local-command|system-reminder)/.test(t)) continue;
      parts.push(`${isUser ? 'User' : 'Agent'}: ${t.trim()}`);
      size += t.length;
    }
  };

  const trimmed = raw.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const obj = JSON.parse(trimmed) as { messages?: unknown[]; contents?: unknown[]; history?: unknown[] };
      const arr = Array.isArray(obj.messages)
        ? obj.messages
        : Array.isArray(obj.contents)
          ? obj.contents
          : Array.isArray(obj.history)
            ? obj.history
            : null;
      if (arr) {
        for (const item of arr) {
          if (item && typeof item === 'object') extractFromRow(item as Record<string, unknown>);
          if (size > MAX_TRANSCRIPT_CHARS) break;
        }
        if (parts.length > 0) return parts.join('\n');
      }
    } catch {
      // fall through to line-delimited JSONL parser
    }
  } else if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    try {
      const arr = JSON.parse(trimmed) as unknown[];
      if (Array.isArray(arr)) {
        for (const item of arr) {
          if (item && typeof item === 'object') extractFromRow(item as Record<string, unknown>);
          if (size > MAX_TRANSCRIPT_CHARS) break;
        }
        if (parts.length > 0) return parts.join('\n');
      }
    } catch {
      // fall through
    }
  }

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      extractFromRow(JSON.parse(line) as Record<string, unknown>);
    } catch {
      continue;
    }
    if (size > MAX_TRANSCRIPT_CHARS) break;
  }
  return parts.join('\n');
}

/** Index MEMORY.md, USER.md, and PROJECT.md entries into FTS5 so session_search recalls durable memory too. */
export async function indexMemoryDocs(agentId: string, caseName?: string): Promise<void> {
  const scopes: Array<{ key: string; target: 'memory' | 'user' | 'project'; caseName?: string }> = [
    { key: `memory:${agentId}:agent`, target: 'memory' },
    { key: `memory:${agentId}:user`, target: 'user' },
    ...(caseName ? [{ key: `memory:${agentId}:project:${caseName}`, target: 'project' as const, caseName }] : []),
  ];
  const d = open();
  for (const sc of scopes) {
    const mem = await readMemory(sc.target, agentId, sc.caseName).catch(() => undefined);
    const body = (mem?.entries ?? []).map((e) => e.text).join('\n');
    // Content hash (53-bit safe integer) so same-length edits always trigger re-indexing.
    const digest = createHash('sha256').update(body).digest();
    const sig = digest.readUInt32BE(0) * 0x200000 + (digest.readUInt32BE(4) >>> 11);
    const seen = d.prepare('SELECT mtimeMs FROM indexed WHERE sessionId = ?').get(sc.key);
    if (seen && Number(seen.mtimeMs) === sig) continue;
    const redacted = body ? redactSecrets(body) : '';
    d.exec('BEGIN');
    try {
      d.prepare("DELETE FROM docs WHERE sessionId = ? AND kind = 'memory'").run(sc.key);
      if (redacted) {
        const ins = d.prepare(
          "INSERT INTO docs(agentId, sessionId, kind, caseName, createdAt, pinned, text) VALUES (?, ?, 'memory', ?, ?, 1, ?)"
        );
        for (const c of chunk(redacted)) ins.run(agentId, sc.key, sc.caseName ?? null, Date.now(), c);
      }
      d.prepare('INSERT OR REPLACE INTO indexed(sessionId, mtimeMs) VALUES (?, ?)').run(sc.key, sig);
      d.exec('COMMIT');
    } catch (err) {
      d.exec('ROLLBACK');
      throw err;
    }
  }
}

async function findTranscriptFile(s: AgentSessionEntry & { sessionId: string }): Promise<string | undefined> {
  if (s.workingDir) {
    const claudeFile = join(claudeProjectsDir(), claudeProjectDirName(s.workingDir), `${s.sessionId}.jsonl`);
    if (await fs.stat(claudeFile).catch(() => undefined)) return claudeFile;
  }
  // Rollout logs under $CODEX_HOME/sessions/YYYY/MM/DD/*<sessionId>*.jsonl
  const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex');
  const started = new Date(s.startedAt || Date.now());
  const dayDir = join(
    codexHome,
    'sessions',
    String(started.getFullYear()),
    String(started.getMonth() + 1).padStart(2, '0'),
    String(started.getDate()).padStart(2, '0')
  );
  const codexFiles = await fs.readdir(dayDir).catch(() => [] as string[]);
  const codexMatch = codexFiles.find((f) => f.endsWith('.jsonl') && f.includes(s.sessionId));
  if (codexMatch) return join(dayDir, codexMatch);

  // OpenCode session logs ($XDG_DATA_HOME/opencode/sessions or ~/.local/share/opencode/sessions)
  const xdgData = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  const ocDir = join(xdgData, 'opencode', 'sessions');
  const ocFiles = await fs.readdir(ocDir).catch(() => [] as string[]);
  const ocMatch = ocFiles.find((f) => (f.endsWith('.json') || f.endsWith('.jsonl')) && f.includes(s.sessionId));
  if (ocMatch) return join(ocDir, ocMatch);

  // Gemini CLI session chats ($GEMINI_CLI_HOME/.gemini/tmp/*/chats/*<sessionId>*.json)
  const geminiRoot = join(process.env.GEMINI_CLI_HOME || homedir(), '.gemini', 'tmp');
  const geminiProjects = await fs.readdir(geminiRoot).catch(() => [] as string[]);
  for (const proj of geminiProjects.slice(0, 20)) {
    const chatDir = join(geminiRoot, proj, 'chats');
    const gFiles = await fs.readdir(chatDir).catch(() => [] as string[]);
    const gMatch = gFiles.find((f) => (f.endsWith('.json') || f.endsWith('.jsonl')) && f.includes(s.sessionId));
    if (gMatch) return join(chatDir, gMatch);
  }

  // OMP session transcripts ($OMP_HOME/sessions or ~/.omp/sessions)
  const ompDir = join(process.env.OMP_HOME || join(homedir(), '.omp'), 'sessions');
  const ompFiles = await fs.readdir(ompDir).catch(() => [] as string[]);
  const ompMatch = ompFiles.find((f) => (f.endsWith('.jsonl') || f.endsWith('.json')) && f.includes(s.sessionId));
  if (ompMatch) return join(ompDir, ompMatch);

  return undefined;
}

async function indexTranscript(agentId: string, s: AgentSessionEntry & { sessionId: string }): Promise<void> {
  const file = await findTranscriptFile(s);
  if (!file) return;
  const st = await fs.stat(file).catch(() => undefined);
  if (!st) return;
  const d = open();
  const seen = d.prepare('SELECT mtimeMs FROM indexed WHERE sessionId = ?').get(s.sessionId);
  if (seen && Number(seen.mtimeMs) >= st.mtimeMs) return;
  const text = redactSecrets(transcriptText(await fs.readFile(file, 'utf-8')));
  d.exec('BEGIN');
  try {
    d.prepare("DELETE FROM docs WHERE sessionId = ? AND kind = 'transcript'").run(s.sessionId);
    const ins = d.prepare(
      "INSERT INTO docs(agentId, sessionId, kind, caseName, createdAt, text) VALUES (?, ?, 'transcript', ?, ?, ?)"
    );
    for (const c of chunk(text)) ins.run(agentId, s.sessionId, s.caseName ?? null, s.startedAt, c);
    d.prepare('INSERT OR REPLACE INTO indexed(sessionId, mtimeMs) VALUES (?, ?)').run(s.sessionId, st.mtimeMs);
    d.exec('COMMIT');
  } catch (err) {
    d.exec('ROLLBACK');
    throw err;
  }
}

export function addSummary(
  agentId: string,
  sessionId: string,
  text: string,
  opts: { caseName?: string; pinned?: boolean } = {}
): void {
  const clean = redactSecrets(text.trim());
  open()
    .prepare(
      "INSERT INTO docs(agentId, sessionId, kind, caseName, createdAt, pinned, text) VALUES (?, ?, 'summary', ?, ?, ?, ?)"
    )
    .run(agentId, sessionId, opts.caseName ?? null, Date.now(), opts.pinned ? 1 : 0, clean);
  appendDailyNoteSync(agentId, clean);
}

/** Read recent episodic summaries stored in `agents.db` for background consolidation / dreaming. */
export function recentSummaries(
  agentId: string,
  limit = 30
): Array<{ text: string; createdAt: number; caseName?: string }> {
  const rows = open()
    .prepare(
      "SELECT text, createdAt, caseName FROM docs WHERE agentId = ? AND kind = 'summary' ORDER BY createdAt DESC LIMIT ?"
    )
    .all(agentId, Math.min(Math.max(limit, 1), 100));
  return rows.map((r) => ({
    text: String(r.text),
    createdAt: Number(r.createdAt),
    ...(r.caseName ? { caseName: String(r.caseName) } : {}),
  }));
}

export function pruneSummaries(now = Date.now(), days = RETENTION_DAYS): number {
  const r = open()
    .prepare("DELETE FROM docs WHERE kind = 'summary' AND pinned = 0 AND createdAt < ?")
    .run(now - days * 86_400_000) as { changes?: number | bigint };
  return Number(r.changes ?? 0);
}

/** Tokens quoted for FTS5 (no operator injection), OR-ed for recall; bm25 ranks. */
export function ftsQuery(q: string): string | undefined {
  const toks = q
    .toLowerCase()
    .split(/[^\p{L}\p{N}_]+/u)
    .filter((t) => t.length >= 2)
    .slice(0, 12);
  return toks.length ? toks.map((t) => `"${t}"`).join(' OR ') : undefined;
}

export interface SearchHit {
  sessionId: string;
  kind: 'transcript' | 'summary' | 'memory';
  caseName?: string;
  createdAt: number;
  snippet: string;
}

export async function searchAgentSessions(
  agentId: string,
  q: string,
  limit = 8,
  caseName?: string
): Promise<SearchHit[]> {
  const match = ftsQuery(q);
  if (!match) return [];
  for (const s of await sessionsOfAgent(agentId)) await indexTranscript(agentId, s).catch(() => {});
  await indexMemoryDocs(agentId, caseName).catch(() => {});
  pruneSummaries();
  const rows = open()
    .prepare(
      `SELECT d.sessionId, d.kind, d.caseName, d.createdAt,
              snippet(docs_fts, 0, '[', ']', ' … ', 24) AS snip
       FROM docs_fts JOIN docs d ON d.rowid = docs_fts.rowid
       WHERE docs_fts MATCH ? AND d.agentId = ?
       ORDER BY bm25(docs_fts) LIMIT ?`
    )
    .all(match, agentId, Math.min(Math.max(limit, 1), 25));
  return rows.map((r) => ({
    sessionId: String(r.sessionId),
    kind: r.kind as SearchHit['kind'],
    ...(r.caseName ? { caseName: String(r.caseName) } : {}),
    createdAt: Number(r.createdAt),
    snippet: String(r.snip),
  }));
}

export interface IndexedDocRow {
  rowid: number;
  sessionId: string;
  kind: 'transcript' | 'summary' | 'memory';
  caseName?: string;
  createdAt: number;
  text: string;
}

/** Recent indexed docs for an agent (used by dense neural vector recall). */
export async function listAgentIndexedDocs(agentId: string, limit = 150, caseName?: string): Promise<IndexedDocRow[]> {
  for (const s of await sessionsOfAgent(agentId)) await indexTranscript(agentId, s).catch(() => {});
  await indexMemoryDocs(agentId, caseName).catch(() => {});
  pruneSummaries();
  const rows = open()
    .prepare(
      `SELECT rowid, sessionId, kind, caseName, createdAt, text
       FROM docs WHERE agentId = ? ORDER BY createdAt DESC LIMIT ?`
    )
    .all(agentId, Math.min(Math.max(limit, 1), 300));
  return rows.map((r) => ({
    rowid: Number(r.rowid),
    sessionId: String(r.sessionId),
    kind: r.kind as IndexedDocRow['kind'],
    ...(r.caseName ? { caseName: String(r.caseName) } : {}),
    createdAt: Number(r.createdAt),
    text: String(r.text),
  }));
}

export function getDocEmbeddings(rowids: number[], model: string): Map<number, Float32Array> {
  const out = new Map<number, Float32Array>();
  if (rowids.length === 0) return out;
  const placeholders = rowids.map(() => '?').join(', ');
  const rows = open()
    .prepare(`SELECT doc_rowid, dim, vec FROM doc_embeddings WHERE model = ? AND doc_rowid IN (${placeholders})`)
    .all(model, ...rowids);
  for (const r of rows) {
    const raw = r.vec as Uint8Array;
    if (!raw || raw.byteLength < 4) continue;
    const copy = new Uint8Array(raw.byteLength);
    copy.set(raw);
    out.set(Number(r.doc_rowid), new Float32Array(copy.buffer));
  }
  return out;
}

export function putDocEmbedding(docRowid: number, model: string, vec: Float32Array): void {
  const bytes = new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
  open()
    .prepare('INSERT OR REPLACE INTO doc_embeddings (doc_rowid, model, dim, vec) VALUES (?, ?, ?, ?)')
    .run(docRowid, model, vec.length, bytes);
}

/** Words that say nothing about the subject (English, Indonesian): a match on them alone is no memory of it. */
const COMMON_WORDS = new Set(
  (
    'a an and are as at be but by can do does for from has have how if in into is it its just make me more my no not of on ' +
    'one or our please so some that the their them then there these they this to up use was we what when where which who ' +
    'why will with would you your ' +
    'ada adalah agar aja akan aku anda apa apakah atau bagaimana bagian bagus banget baru berapa bisa boleh buat cuma ' +
    'dalam dan dari dengan di dia gimana hanya harus ini itu jadi jangan jawab juga kalau kalimat kami kamu karena kata ' +
    'ke kenapa kita lagi lebih mana masih mau mereka nanti nggak paling pada perlu saja sama satu saya semua seperti ' +
    'siapa sudah supaya tapi terus tetap tidak tolong untuk ya yang'
  ).split(' ')
);

/**
 * Active per-turn recall: returns top-K compact snippets relevant to an incoming prompt. Only this project's sessions
 * and the agent's own notes count; session_search still reaches the rest.
 */
export async function recallRelevantContext(
  agentId: string,
  query: string,
  opts: { caseName?: string; limit?: number } = {}
): Promise<string[]> {
  const words = new Set(
    query
      .toLowerCase()
      .split(/[^\p{L}\p{N}_]+/u)
      .filter((w) => w.length > 2 && !COMMON_WORDS.has(w))
  );
  if (!words.size) return [];
  const rawHits = await searchAgentSessions(agentId, [...words].join(' '), 25, opts.caseName).catch(() => []);
  const hits = await withoutSensitive(rawHits, opts.caseName).catch(() => rawHits);
  const need = Math.min(2, words.size);
  const lines = hits
    .filter((h) => h.kind === 'memory' || !opts.caseName || h.caseName === opts.caseName)
    .filter((h) => new Set(h.snippet.toLowerCase().match(/\[[^\]\s]+\]/g)).size >= need)
    .map((h) => `[${h.kind}] ${h.snippet.replace(/\s+/g, ' ').trim()}`);
  return [...new Set(lines)].slice(0, opts.limit ?? 3);
}
