/**
 * @fileoverview ConclaveHub's SQLite database (`dataPath('conclavehub.db')`) via Node's built-in
 * `node:sqlite` (zero external dependencies, WAL mode, 0600 permissions).
 *
 * Normalized relational tables (Mattermost/Slack-style) for all hot entities:
 *   workspaces, agents, meetings (old records, read only by Pro's host migration), agent_sessions, tasks, messages (+ FTS5), threads,
 *   channel_reads, chat_files, learned.
 * Low-volume config singletons live in `docs` (`org`, `quota`, `user-prefs`, etc.).
 */

import { createRequire } from 'node:module';
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { dataPath } from '../config/instance.js';

// Minimal local typing: @types/node in this repo predates node:sqlite.
interface Stmt {
  run(...p: unknown[]): { changes: number | bigint };
  all(...p: unknown[]): Array<Record<string, unknown>>;
  get(...p: unknown[]): Record<string, unknown> | undefined;
}
export interface Db {
  exec(sql: string): void;
  prepare(sql: string): Stmt;
  close(): void;
}
export interface DbDriver {
  readonly name: string;
  open(path: string): Db;
}

const sqliteDriver: DbDriver = {
  name: 'sqlite',
  open(path: string): Db {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: new (p: string) => Db };
    const d = new DatabaseSync(path);
    d.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
    return d;
  },
};

let activeDriver: DbDriver = sqliteDriver;
/** Swap the database driver (e.g., Postgres adapter for Managed Cloud). Call before `db()` opens. @knipignore Not called yet: for the hosted edition. */
export function setDbDriver(driver?: DbDriver): void {
  closeConclaveHubDb();
  activeDriver = driver ?? sqliteDriver;
}
/** @knipignore Not called yet: for the hosted edition. */
export const getDbDriver = (): DbDriver => activeDriver;

let handle: Db | undefined;
let handlePath: string | undefined;

/** The open database for this data dir (reopened when the data dir moved or the file was removed). */
export function db(): Db {
  const path = dataPath('conclavehub.db');
  if (handle && handlePath === path && existsSync(path)) return handle;
  closeConclaveHubDb();
  migrateLegacyDbFile(path, dataPath('conclave.db'));
  const d = activeDriver.open(path);
  handle = d;
  handlePath = path;
  initSchema(d);
  if (activeDriver.name === 'sqlite') {
    for (const f of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(f)) chmodSync(f, 0o600);
  }
  return d;
}

/** Renames a pre-rename `conclave.db` (with its -wal/-shm, so no committed write is lost) to `conclavehub.db` once. */
export function migrateLegacyDbFile(path: string, legacy: string): void {
  if (existsSync(path) || !existsSync(legacy)) return;
  for (const suffix of ['-wal', '-shm', ''])
    if (existsSync(legacy + suffix)) renameSync(legacy + suffix, path + suffix);
}

/** Close the handle (tests switch HOME between files). */
export function closeConclaveHubDb(): void {
  handle?.close();
  handle = undefined;
  handlePath = undefined;
}

/** Close and delete the database files (tests that start each case from an empty store). */
export function resetConclaveHubDbForTests(): void {
  const path = dataPath('conclavehub.db');
  closeConclaveHubDb();
  for (const f of [path, `${path}-wal`, `${path}-shm`]) rmSync(f, { force: true });
}

/** Run `fn` as one transaction; a throw rolls back every statement in it. */
export function tx<T>(fn: (d: Db) => T): T {
  const d = db();
  d.exec('BEGIN IMMEDIATE');
  try {
    const out = fn(d);
    d.exec('COMMIT');
    return out;
  } catch (err) {
    d.exec('ROLLBACK');
    throw err;
  }
}

// ---------- singleton/config documents ----------

/** Low-volume config/state records kept in `docs` (`kind` + `id`). */
export type DocKind =
  | 'org'
  | 'quota'
  | 'prompt-cache-stats'
  | 'member'
  | 'device-token'
  | 'profile'
  | 'member-config'
  | 'member-session'
  | 'host-redirect'
  | 'ticket'
  | 'heartbeat'
  | 'daemon'
  | 'lifecycle-hooks'
  | 'embedding-config'
  | 'plugin-config'
  | 'whatsapp-config'
  | 'matrix-config'
  | 'canvas-event'
  | 'team-skill'
  | 'pa-brief-schedule'
  | 'policy-hook'
  | 'enterprise-channel'
  | 'cloud-sandbox-config'
  | 'user-prefs'
  | 'announcement'
  | 'scheduled-post'
  | 'chat-session'
  | 'chat-deferred'
  | 'chat-waiting'
  | 'task-plan-relay'
  | 'chat-turn'
  | 'thread-discussion'
  | 'workflow-dirty-baseline'
  | 'thread-token-usage'
  | 'goal-weekly-quota'
  | 'rating'
  | 'thread-token-event'
  | 'thread-token-session'
  | 'deleted-workspace'
  | 'project-checks'
  | 'step-tests'
  | 'model-speed';

export function getDoc<T>(kind: DocKind, id: string): T | undefined {
  const row = db().prepare('SELECT doc FROM docs WHERE kind = ? AND id = ?').get(kind, id);
  return row ? (JSON.parse(row.doc as string) as T) : undefined;
}

/** Every document of a kind, newest `sort` first. */
export function listDocs<T>(kind: DocKind, limit = -1): T[] {
  return db()
    .prepare('SELECT doc FROM docs WHERE kind = ? ORDER BY sort DESC, id LIMIT ?')
    .all(kind, limit)
    .map((r) => JSON.parse(r.doc as string) as T);
}

/** Insert or replace. `sort` orders `listDocs` (a creation time, usually). */
export function putDoc(kind: DocKind, id: string, doc: unknown, sort = 0): void {
  db()
    .prepare(
      'INSERT INTO docs (kind, id, doc, sort) VALUES (?, ?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET doc = excluded.doc, sort = excluded.sort'
    )
    .run(kind, id, JSON.stringify(doc), sort);
}

/** Replaces every document of a kind in one transaction. */
export function replaceDocs(kind: DocKind, items: Array<{ id: string; doc: unknown; sort?: number }>): void {
  tx((d) => {
    d.prepare('DELETE FROM docs WHERE kind = ?').run(kind);
    const ins = d.prepare('INSERT INTO docs (kind, id, doc, sort) VALUES (?, ?, ?, ?)');
    for (const i of items) ins.run(kind, i.id, JSON.stringify(i.doc), i.sort ?? 0);
  });
}

export function deleteDoc(kind: DocKind, id: string): boolean {
  return Number(db().prepare('DELETE FROM docs WHERE kind = ? AND id = ?').run(kind, id).changes) > 0;
}

// ---------- unified relational schema ----------

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS docs (
    kind TEXT NOT NULL,
    id TEXT NOT NULL,
    doc TEXT NOT NULL,
    sort INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (kind, id)
  );
  CREATE INDEX IF NOT EXISTS docs_sort ON docs(kind, sort);

  CREATE TABLE IF NOT EXISTS workspaces (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    case_name TEXT NOT NULL,
    host TEXT NOT NULL DEFAULT 'local',
    lead_agent TEXT,
    sensitive INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    doc TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS workspaces_case ON workspaces(case_name);
  CREATE INDEX IF NOT EXISTS workspaces_lead ON workspaces(lead_agent);

  CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    role_id TEXT,
    preferred_cli TEXT NOT NULL DEFAULT '',
    assistant INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    doc TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS agents_assistant ON agents(assistant);

  CREATE TABLE IF NOT EXISTS agent_sessions (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT '',
    case_name TEXT,
    started_at INTEGER NOT NULL,
    doc TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS agent_sessions_agent ON agent_sessions(agent_id, started_at DESC);

  CREATE TABLE IF NOT EXISTS meetings (
    id TEXT PRIMARY KEY,
    ws TEXT NOT NULL,
    channel TEXT NOT NULL,
    state TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    doc TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS meetings_ws_state ON meetings(ws, state, created_at DESC);

  CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    case_name TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL,
    from_agent TEXT NOT NULL,
    to_agent TEXT NOT NULL,
    dedupe_key TEXT NOT NULL,
    worker_session_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    doc TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS tasks_case_state ON tasks(case_name, state, updated_at DESC);
  CREATE INDEX IF NOT EXISTS tasks_to_state ON tasks(to_agent, state);
  CREATE INDEX IF NOT EXISTS tasks_dedupe ON tasks(dedupe_key, state);
  CREATE INDEX IF NOT EXISTS tasks_worker ON tasks(worker_session_id);

  CREATE TABLE IF NOT EXISTS messages (
    seq INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    ws TEXT NOT NULL,
    channel TEXT NOT NULL,
    thread TEXT,
    ts INTEGER NOT NULL,
    text TEXT NOT NULL,
    doc TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS messages_channel ON messages(ws, channel, thread, ts);
  CREATE INDEX IF NOT EXISTS messages_thread ON messages(ws, channel, thread);
  CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(text, content='messages', content_rowid='seq');
  CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, text) VALUES (new.seq, new.text);
  END;
  CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.seq, old.text);
  END;
  CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.seq, old.text);
    INSERT INTO messages_fts(rowid, text) VALUES (new.seq, new.text);
  END;

  CREATE TABLE IF NOT EXISTS threads (
    root_id TEXT PRIMARY KEY,
    ws TEXT NOT NULL,
    channel TEXT NOT NULL,
    reply_count INTEGER NOT NULL DEFAULT 0,
    last_reply_at INTEGER NOT NULL,
    participants TEXT NOT NULL DEFAULT '[]'
  );
  CREATE INDEX IF NOT EXISTS threads_ws_ch ON threads(ws, channel, last_reply_at DESC);

  CREATE TABLE IF NOT EXISTS channel_reads (
    username TEXT NOT NULL,
    ws TEXT NOT NULL,
    channel TEXT NOT NULL,
    last_read_ts INTEGER NOT NULL,
    PRIMARY KEY (username, ws, channel)
  );
  CREATE INDEX IF NOT EXISTS channel_reads_user ON channel_reads(username, ws);

  CREATE TABLE IF NOT EXISTS chat_files (
    name TEXT PRIMARY KEY,
    ws TEXT NOT NULL,
    channel TEXT NOT NULL DEFAULT '',
    msg_id TEXT,
    uploader TEXT NOT NULL DEFAULT '',
    original_name TEXT NOT NULL,
    rel_path TEXT NOT NULL,
    thumb_path TEXT,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    width INTEGER,
    height INTEGER,
    sha256 TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS chat_files_ws_ch ON chat_files(ws, channel, created_at DESC);
  CREATE INDEX IF NOT EXISTS chat_files_sha ON chat_files(ws, sha256);
  CREATE INDEX IF NOT EXISTS chat_files_msg ON chat_files(msg_id);

  CREATE TABLE IF NOT EXISTS custom_emoji (
    name TEXT PRIMARY KEY,
    mime TEXT NOT NULL,
    data BLOB NOT NULL,
    creator TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS learned (
    seq INTEGER PRIMARY KEY,
    doc TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS memory_entities (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'concept',
    summary TEXT NOT NULL DEFAULT '',
    mentions INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL,
    UNIQUE(agent_id, name, kind)
  );
  CREATE INDEX IF NOT EXISTS memory_entities_agent ON memory_entities(agent_id, mentions DESC, updated_at DESC);

  CREATE TABLE IF NOT EXISTS memory_relations (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    subject TEXT NOT NULL,
    predicate TEXT NOT NULL,
    object TEXT NOT NULL,
    confidence REAL NOT NULL DEFAULT 0.7,
    source TEXT NOT NULL DEFAULT 'memory',
    updated_at INTEGER NOT NULL,
    UNIQUE(agent_id, subject, predicate, object)
  );
  CREATE INDEX IF NOT EXISTS memory_relations_agent ON memory_relations(agent_id, updated_at DESC);
`;

/** v4: #tasks becomes #agent-chat everywhere a channel id is stored. A fresh database has nothing to move. */
function renameTasksChannel(d: Db): void {
  for (const table of ['messages', 'threads', 'channel_reads', 'chat_files', 'meetings'])
    d.exec(`UPDATE ${table} SET channel = 'agent-chat' WHERE channel = 'tasks'`);
  d.exec(
    `UPDATE messages SET doc = replace(doc, '"channel":"tasks"', '"channel":"agent-chat"') WHERE channel = 'agent-chat'`
  );
  d.exec(`UPDATE workspaces SET doc = replace(replace(doc, '{"id":"tasks"', '{"id":"agent-chat"'),
    '"topic":"Work handed between agents"', '"topic":"Where agents hand off work and talk it through"')`);
}

function initSchema(d: Db): void {
  const version = Number(d.prepare('PRAGMA user_version').get()?.user_version ?? 0);
  // Every statement is IF NOT EXISTS, so a newer version re-runs the whole schema to add its tables.
  // 2: custom_emoji. 3: memory_entities + memory_relations (cross-session entity & user-modeling graph).
  // 4: the #tasks channel is renamed #agent-chat (rows, message docs, workspace channel lists).
  if (version >= 4) return;
  d.exec('BEGIN IMMEDIATE');
  try {
    if (version < 3) d.exec(SCHEMA);
    renameTasksChannel(d);
    d.exec('PRAGMA user_version = 4');
    d.exec('COMMIT');
  } catch (err) {
    d.exec('ROLLBACK');
    throw err;
  }
}
