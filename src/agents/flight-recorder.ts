/**
 * @fileoverview Flight Recorder for end-to-end run tracing & smoke-test debugging.
 * Appends structured JSONL events per `traceId` under `<dataDir>/traces/YYYY-MM-DD/<traceId>.jsonl`,
 * automatically redacting secrets/tokens, pruning files older than 7 days, and building
 * self-contained debug bundles (`timeline` + `tasks` + `quota` + ANSI-stripped `ptyTails`).
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { getDataDir } from '../config/instance.js';

export type FlightPhase = 'ingress' | 'routing' | 'launch' | 'sop' | 'delegation' | 'runtime' | 'finish';

export interface FlightEvent {
  ts: number;
  traceId: string;
  phase: FlightPhase;
  kind: string;
  level?: 'info' | 'warn' | 'error';
  workspaceId?: string;
  channelId?: string;
  threadId?: string;
  agentId?: string;
  taskId?: string;
  sessionId?: string;
  summary: string;
  data?: Record<string, unknown>;
}

export interface TraceSummary {
  traceId: string;
  date: string;
  startedAt: number;
  updatedAt: number;
  eventCount: number;
  warnCount: number;
  errorCount: number;
  phases: FlightPhase[];
  firstSummary: string;
  lastSummary: string;
  workspaceId?: string;
  threadId?: string;
  sessionIds: string[];
  taskIds: string[];
}

const RETENTION_DAYS = 7;
const PRUNE_INTERVAL_MS = 60 * 60_000;
const MAX_STRING_LEN = 4000;
const MAX_PTY_TAIL_LINES = 200;

const SECRET_KEY_RE = /api[_-]?key|token|secret|password|authorization|cookie|credential/i;
const SECRET_VALUE_RE =
  /\b(Bearer\s+[A-Za-z0-9._\-+/=]{8,}|sk-ant-[A-Za-z0-9_-]{8,}|sk-or-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{16,}|gsk_[A-Za-z0-9_-]{10,}|nvapi-[A-Za-z0-9_-]{10,}|AIza[A-Za-z0-9_-]{16,}|gh[pou]_[A-Za-z0-9]{12,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g;
const ANSI_RE =
  // eslint-disable-next-line no-control-regex
  /[\u001B\u009B][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><~]|\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/g;

let lastPruneAt = 0;

function tracesRoot(baseDir?: string): string {
  return join(baseDir ?? getDataDir(), 'traces');
}

export function sanitizeTraceId(traceId: string): string {
  const cleaned = String(traceId || 'default')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 120);
  return cleaned || 'default';
}

function dateBucket(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

/** Strip ANSI CSI/OSC terminal escape sequences for readable PTY tail snapshots. */
export function stripAnsi(text: string): string {
  return String(text || '').replace(ANSI_RE, '');
}

/** Recursively mask secret keys and well-known API token patterns, and cap long strings. */
export function redactSecrets(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    const masked = value.replace(SECRET_VALUE_RE, '[REDACTED]');
    return masked.length > MAX_STRING_LEN ? `${masked.slice(0, MAX_STRING_LEN)}…[truncated]` : masked;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth > 6) return '[nested]';
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => redactSecrets(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_RE.test(k) && v !== undefined && v !== null && v !== '') {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSecrets(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

function pruneOldDates(root: string, now: number): void {
  if (now - lastPruneAt < PRUNE_INTERVAL_MS) return;
  lastPruneAt = now;
  try {
    if (!existsSync(root)) return;
    const cutoff = new Date(now - RETENTION_DAYS * 86_400_000).toISOString().slice(0, 10);
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/.test(entry.name)) continue;
      if (entry.name < cutoff) {
        rmSync(join(root, entry.name), { recursive: true, force: true });
      }
    }
  } catch {
    // Best-effort pruning; never block callers.
  }
}

/**
 * Append a FlightEvent to `<dataDir>/traces/YYYY-MM-DD/<traceId>.jsonl`.
 * Skips disk writes during VITEST unless `opts.baseDir` is explicitly supplied.
 */
export function recordFlightEvent(ev: Omit<FlightEvent, 'ts'> & { ts?: number }, opts?: { baseDir?: string }): void {
  if (process.env.VITEST && !opts?.baseDir) return;
  try {
    const ts = ev.ts ?? Date.now();
    const traceId = sanitizeTraceId(ev.traceId);
    const root = tracesRoot(opts?.baseDir);
    pruneOldDates(root, ts);
    const dir = join(root, dateBucket(ts));
    mkdirSync(dir, { recursive: true });
    const clean: FlightEvent = {
      ...ev,
      ts,
      traceId,
      summary: String(redactSecrets(ev.summary) ?? '').slice(0, 600),
      ...(ev.data ? { data: redactSecrets(ev.data) as Record<string, unknown> } : {}),
    };
    appendFileSync(join(dir, `${traceId}.jsonl`), JSON.stringify(clean) + '\n', 'utf8');
  } catch {
    // Best-effort flight recorder; never break runtime paths.
  }
}

function parseJsonl(filePath: string): FlightEvent[] {
  try {
    const raw = readFileSync(filePath, 'utf8');
    const out: FlightEvent[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        out.push(JSON.parse(trimmed) as FlightEvent);
      } catch {
        // Ignore partial/corrupted trailing line.
      }
    }
    return out;
  } catch {
    return [];
  }
}

function listDateDirs(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(d.name))
    .map((d) => d.name)
    .sort((a, b) => b.localeCompare(a));
}

export function listTraces(opts?: { limit?: number; workspaceId?: string; baseDir?: string }): TraceSummary[] {
  const root = tracesRoot(opts?.baseDir);
  const limit = Math.min(Math.max(opts?.limit ?? 50, 1), 200);
  const byId = new Map<string, TraceSummary>();
  for (const date of listDateDirs(root)) {
    const dir = join(root, date);
    let files: string[] = [];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
    } catch {
      continue;
    }
    for (const file of files) {
      const events = parseJsonl(join(dir, file));
      if (!events.length) continue;
      const traceId = events[0].traceId || file.slice(0, -6);
      if (opts?.workspaceId && !events.some((e) => e.workspaceId === opts.workspaceId)) continue;
      let startedAt = events[0].ts;
      let updatedAt = events[0].ts;
      let warnCount = 0;
      let errorCount = 0;
      const phases = new Set<FlightPhase>();
      const sessionIds = new Set<string>();
      const taskIds = new Set<string>();
      let workspaceId: string | undefined;
      let threadId: string | undefined;
      for (const e of events) {
        if (e.ts < startedAt) startedAt = e.ts;
        if (e.ts > updatedAt) updatedAt = e.ts;
        if (e.level === 'warn') warnCount += 1;
        if (e.level === 'error') errorCount += 1;
        if (e.phase) phases.add(e.phase);
        if (e.sessionId) sessionIds.add(e.sessionId);
        if (e.taskId) taskIds.add(e.taskId);
        if (!workspaceId && e.workspaceId) workspaceId = e.workspaceId;
        if (!threadId && e.threadId) threadId = e.threadId;
      }
      const existing = byId.get(traceId);
      if (!existing || updatedAt > existing.updatedAt) {
        byId.set(traceId, {
          traceId,
          date,
          startedAt,
          updatedAt,
          eventCount: events.length,
          warnCount,
          errorCount,
          phases: [...phases],
          firstSummary: events[0].summary,
          lastSummary: events[events.length - 1].summary,
          ...(workspaceId ? { workspaceId } : {}),
          ...(threadId ? { threadId } : {}),
          sessionIds: [...sessionIds],
          taskIds: [...taskIds],
        });
      }
    }
  }
  return [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
}

export function readTraceEvents(traceId: string, opts?: { baseDir?: string }): FlightEvent[] {
  const safeId = sanitizeTraceId(traceId);
  const root = tracesRoot(opts?.baseDir);
  const all: FlightEvent[] = [];
  for (const date of listDateDirs(root)) {
    const filePath = join(root, date, `${safeId}.jsonl`);
    if (existsSync(filePath)) {
      all.push(...parseJsonl(filePath));
    }
  }
  return all.sort((a, b) => a.ts - b.ts);
}

export function deleteTrace(traceId: string, opts?: { baseDir?: string }): boolean {
  const safeId = sanitizeTraceId(traceId);
  const root = tracesRoot(opts?.baseDir);
  let removed = false;
  for (const date of listDateDirs(root)) {
    const filePath = join(root, date, `${safeId}.jsonl`);
    if (existsSync(filePath)) {
      try {
        unlinkSync(filePath);
        removed = true;
      } catch {
        // ignore
      }
    }
  }
  return removed;
}

export function buildTraceBundle(
  traceId: string,
  extras?: {
    tasks?: unknown[];
    quota?: unknown;
    ptyTails?: Record<string, string>;
    baseDir?: string;
  }
): {
  exportedAt: number;
  traceId: string;
  summary: TraceSummary | null;
  timeline: FlightEvent[];
  tasks: unknown[];
  quota: unknown;
  ptyTails: Record<string, string>;
} {
  const safeId = sanitizeTraceId(traceId);
  const timeline = readTraceEvents(safeId, { baseDir: extras?.baseDir });
  const summary = listTraces({ limit: 200, baseDir: extras?.baseDir }).find((t) => t.traceId === safeId) ?? null;
  const ptyTails: Record<string, string> = {};
  for (const [sid, raw] of Object.entries(extras?.ptyTails ?? {})) {
    const cleaned = stripAnsi(raw).split('\n').slice(-MAX_PTY_TAIL_LINES).join('\n');
    ptyTails[sid] = String(redactSecrets(cleaned) ?? '');
  }
  return {
    exportedAt: Date.now(),
    traceId: safeId,
    summary,
    timeline,
    tasks: (redactSecrets(extras?.tasks ?? []) as unknown[]) ?? [],
    quota: redactSecrets(extras?.quota ?? null),
    ptyTails,
  };
}
