/**
 * @fileoverview Usage statistics: dated token use of ConclaveHub agents, kept per model call so a CLI that
 * deletes its transcripts (Claude, after ~30 days) does not take the history with it.
 *
 * Reported today (format checked in real files, and tied to a ConclaveHub session):
 *  - claude: `~/.claude/projects/<dir>/<sessionId>.jsonl` (+ `<sessionId>/subagents/*.jsonl`), the file name IS
 *    the ConclaveHub session id. A response repeats its usage over several rows, so rows are keyed by message id.
 *  - codex: `~/.codex/sessions/**\/rollout-*.jsonl`, linked by `session_meta.originator = conclavehub_<sessionId>`.
 *    `token_count` events carry a cumulative `total_token_usage` (never summed) and a per-call `last_token_usage`;
 *    a call is counted once, when the cumulative total moves past the highest one seen.
 * Every other CLI is "not reported": OpenCode, Copilot and Gemini keep dated tokens, but with no ConclaveHub
 * session id in them, so they cannot be told apart from the user's own use. Pi and Grok: no local files to verify.
 *
 * Meaning of the numbers, the same for every CLI: `input` = prompt tokens that were not read from cache (cache
 * writes included), `cached` = prompt tokens read from cache, `output` = generated tokens (reasoning included).
 * Never stored: prompt or answer text. One unreadable file is skipped, never fatal.
 */
import { createReadStream } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { claudeProjectsDir } from '../utils/claude-transcript.js';
import { claudeProjectDirName } from '../case-rename.js';
import { codexSessionsRoot } from '../codex-rollout-format.js';
import { getCli } from '../config/cli-registry/registry.js';
import { db, tx, type Db } from './conclavehub-db.js';

export const USAGE_PERIODS = ['today', '24h', '7d', '30d', '60d', 'all'] as const;
export type UsagePeriod = (typeof USAGE_PERIODS)[number];

interface UsageEvent {
  id: string;
  ts: number;
  model: string;
  provider: string;
  input: number;
  cacheRead: number;
  write5m: number;
  write1h: number;
  output: number;
}

/** Which on-disk transcript format a session's CLI writes (a registry capability, never a CLI id check). */
const transcriptOf = (mode: string) => getCli(mode)?.capabilities.transcript;

// ---------- storage ----------

const ready = new WeakSet<Db>();
function store(): Db {
  const d = db();
  if (!ready.has(d)) {
    d.exec(`
      CREATE TABLE IF NOT EXISTS usage_events (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, session_id TEXT NOT NULL, cli TEXT NOT NULL,
        provider TEXT NOT NULL, model TEXT NOT NULL, ts INTEGER NOT NULL,
        input INTEGER NOT NULL, cache_read INTEGER NOT NULL, write5m INTEGER NOT NULL, write1h INTEGER NOT NULL,
        output INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS usage_events_ts ON usage_events(ts);
      CREATE TABLE IF NOT EXISTS usage_files (
        path TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime INTEGER NOT NULL, session_id TEXT NOT NULL
      );
    `);
    ready.add(d);
  }
  return d;
}

// ---------- parsing ----------

async function* jsonLines(file: string, needles: string[]): AsyncGenerator<Record<string, unknown>> {
  const rl = createInterface({ input: createReadStream(file, { encoding: 'utf-8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!needles.some((n) => line.includes(n))) continue;
    try {
      yield JSON.parse(line) as Record<string, unknown>;
    } catch {
      /* a torn last line */
    }
  }
}
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
const rec = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

/** Claude: one event per message id (a response is written over several rows with the same usage). */
export async function parseClaudeTranscript(file: string): Promise<UsageEvent[]> {
  const out = new Map<string, UsageEvent>();
  for await (const row of jsonLines(file, ['"usage"'])) {
    const m = rec(row.message);
    const u = rec(m.usage);
    const ts = Date.parse(String(row.timestamp ?? ''));
    const model = typeof m.model === 'string' ? m.model : '';
    if (!Object.keys(u).length || !Number.isFinite(ts) || !model || model.startsWith('<')) continue;
    const id = typeof m.id === 'string' ? m.id : typeof row.uuid === 'string' ? row.uuid : '';
    if (!id || out.has(id)) continue;
    const cc = rec(u.cache_creation);
    const w5 = num(cc.ephemeral_5m_input_tokens);
    const w1 = num(cc.ephemeral_1h_input_tokens);
    out.set(id, {
      id: `claude:${id}`,
      ts,
      model,
      // Claude Code can also be pointed at another model server.
      provider: model.startsWith('claude') ? 'anthropic' : 'other',
      input: num(u.input_tokens),
      cacheRead: num(u.cache_read_input_tokens),
      // Without the 5m/1h split, the whole write is priced as a 5-minute one.
      write5m: w5 + w1 ? w5 : num(u.cache_creation_input_tokens),
      write1h: w1,
      output: num(u.output_tokens),
    });
  }
  return [...out.values()].filter((e) => e.input + e.cacheRead + e.write5m + e.write1h + e.output > 0);
}

/** Codex: per-call usage from `token_count` events; `input_tokens` there includes the cached ones. */
export async function parseCodexRollout(file: string): Promise<UsageEvent[]> {
  const out: UsageEvent[] = [];
  let model = 'unknown';
  let provider = 'openai';
  let maxTotal = 0;
  const name = basename(file);
  for await (const row of jsonLines(file, ['"token_count"', '"turn_context"', '"session_meta"'])) {
    const p = rec(row.payload);
    if (row.type === 'session_meta' && typeof p.model_provider === 'string') provider = p.model_provider;
    else if (row.type === 'turn_context' && typeof p.model === 'string') model = p.model;
    else if (p.type === 'token_count') {
      const info = rec(p.info);
      const total = num(rec(info.total_token_usage).total_tokens);
      const last = rec(info.last_token_usage);
      const ts = Date.parse(String(row.timestamp ?? ''));
      if (!total || total <= maxTotal || !Number.isFinite(ts)) continue; // a repeated event
      maxTotal = total;
      const cached = Math.min(num(last.cached_input_tokens), num(last.input_tokens));
      out.push({
        id: `codex:${name}:${ts}:${total}`,
        ts,
        model,
        provider,
        input: num(last.input_tokens) - cached,
        cacheRead: cached,
        write5m: 0,
        write1h: 0,
        output: num(last.output_tokens),
      });
    }
  }
  return out;
}

// ---------- scanning ----------

function saveFile(
  path: string,
  size: number,
  mtime: number,
  sessionId: string,
  agentId: string,
  cli: string,
  events: UsageEvent[]
) {
  tx((d) => {
    const ins = d.prepare(
      `INSERT OR IGNORE INTO usage_events (id, agent_id, session_id, cli, provider, model, ts, input, cache_read, write5m, write1h, output)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const e of events)
      ins.run(
        e.id,
        agentId,
        sessionId,
        cli,
        e.provider,
        e.model,
        e.ts,
        e.input,
        e.cacheRead,
        e.write5m,
        e.write1h,
        e.output
      );
    d.prepare(
      'INSERT INTO usage_files (path, size, mtime, session_id) VALUES (?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET size = excluded.size, mtime = excluded.mtime, session_id = excluded.session_id'
    ).run(path, size, mtime, sessionId);
  });
}

/** True when this file was already read at its current size and mtime. */
function unchanged(path: string, size: number, mtime: number): boolean {
  const r = store().prepare('SELECT size, mtime FROM usage_files WHERE path = ?').get(path);
  return !!r && Number(r.size) === size && Number(r.mtime) === mtime;
}

async function readIfChanged(
  path: string,
  parse: (f: string) => Promise<UsageEvent[]>,
  sessionId: string,
  agentId: string,
  cli: string
) {
  try {
    const st = await stat(path);
    if (!st.isFile() || unchanged(path, st.size, Math.floor(st.mtimeMs))) return;
    saveFile(path, st.size, Math.floor(st.mtimeMs), sessionId, agentId, cli, await parse(path));
  } catch {
    /* missing or unreadable: what was saved stays */
  }
}

const ORIGINATOR = /"originator"\s*:\s*"conclavehub_([^"]+)"/;
async function codexOriginatorSession(path: string): Promise<string> {
  const h = await open(path, 'r');
  try {
    const buf = Buffer.alloc(4096);
    const { bytesRead } = await h.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead).toString('utf-8').match(ORIGINATOR)?.[1] ?? '';
  } finally {
    await h.close();
  }
}

async function* rolloutFiles(dir: string, depth = 0): AsyncGenerator<string> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory() && depth < 4) yield* rolloutFiles(p, depth + 1);
    else if (e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) yield p;
  }
}

let scanning: Promise<void> | undefined;
let lastScan = 0;
/** Reads new or grown transcripts into the store (at most once per `minGapMs`; one scan at a time). */
export function scanUsage(minGapMs = 15_000, now = Date.now()): Promise<void> {
  if (scanning) return scanning;
  if (now - lastScan < minGapMs) return Promise.resolve();
  scanning = (async () => {
    try {
      const sessions = store()
        .prepare('SELECT id, agent_id, mode, doc FROM agent_sessions')
        .all()
        .map((r) => ({
          id: String(r.id),
          agentId: String(r.agent_id),
          mode: String(r.mode),
          doc: JSON.parse(String(r.doc)) as { workingDir?: string },
        }));
      const byId = new Map(sessions.map((s) => [s.id, s]));
      for (const s of sessions) {
        if (transcriptOf(s.mode) !== 'claude-jsonl' || !s.doc.workingDir) continue;
        const dir = join(claudeProjectsDir(), claudeProjectDirName(s.doc.workingDir));
        await readIfChanged(join(dir, `${s.id}.jsonl`), parseClaudeTranscript, s.id, s.agentId, 'claude');
        const subs = await readdir(join(dir, s.id, 'subagents')).catch(() => [] as string[]);
        for (const f of subs)
          if (f.endsWith('.jsonl'))
            await readIfChanged(join(dir, s.id, 'subagents', f), parseClaudeTranscript, s.id, s.agentId, 'claude');
      }
      if (sessions.some((s) => transcriptOf(s.mode) === 'codex-rollout'))
        for await (const path of rolloutFiles(codexSessionsRoot())) {
          try {
            const st = await stat(path);
            if (unchanged(path, st.size, Math.floor(st.mtimeMs))) continue;
            const sid = await codexOriginatorSession(path);
            const s = byId.get(sid);
            // Other rollouts are the user's own: remembered (size+mtime), never read again.
            if (!s) saveFile(path, st.size, Math.floor(st.mtimeMs), '', '', 'codex', []);
            else await readIfChanged(path, parseCodexRollout, s.id, s.agentId, 'codex');
          } catch {
            /* skip this file */
          }
        }
    } finally {
      lastScan = Date.now();
      scanning = undefined;
    }
  })();
  return scanning;
}

// ---------- price ----------

type Price = { input: number; write5m: number; write1h: number; read: number; output: number }; // USD per million tokens
const p = (input: number, write5m: number, write1h: number, read: number, output: number): Price => ({
  input,
  write5m,
  write1h,
  read,
  output,
});
/**
 * Claude API list prices, https://platform.claude.com/docs/en/about-claude/pricing (read 2026-12-23).
 * Haiku 5.5 is the "prompt up to 100,000 tokens" tier; calls above that cost more, so its total can be a bit low.
 * Only Claude is priced: no other CLI has a price table here, so they show "no price".
 */
const CLAUDE_PRICES: Record<string, Price> = {
  'fable-5-2': p(8, 10, 16, 0.2, 40),
  'fable-5-1': p(10, 12.5, 20, 0.25, 50),
  'fable-5': p(10, 12.5, 20, 1, 50),
  'opus-5-6': p(4, 5, 8, 0.2, 20),
  'opus-5-5': p(4, 5, 8, 0.2, 20),
  'opus-5': p(5, 6.25, 10, 0.5, 25),
  'opus-4-8': p(5, 6.25, 10, 0.5, 25),
  'opus-4-7': p(5, 6.25, 10, 0.5, 25),
  'opus-4-6': p(5, 6.25, 10, 0.5, 25),
  'opus-4-5': p(5, 6.25, 10, 0.5, 25),
  'opus-4-1': p(15, 18.75, 30, 1.5, 75),
  'opus-4': p(15, 18.75, 30, 1.5, 75),
  'sonnet-5-6': p(2, 2.5, 4, 0.1, 10),
  'sonnet-5-5': p(2, 2.5, 4, 0.1, 10),
  'sonnet-5': p(2, 2.5, 4, 0.2, 10),
  'sonnet-4-6': p(3, 3.75, 6, 0.3, 15),
  'sonnet-4-5': p(3, 3.75, 6, 0.3, 15),
  'sonnet-4': p(3, 3.75, 6, 0.3, 15),
  'haiku-5-5': p(0.1, 0.125, 0.2, 0.01, 0.5),
  'haiku-4-5': p(1, 1.25, 2, 0.1, 5),
};
export function priceOf(model: string): Price | undefined {
  const m = /^claude-(fable|mythos|opus|sonnet|haiku)-(\d{1,2})(?:-(\d{1,2}))?(?!\d)/.exec(model);
  if (!m) return undefined;
  const fam = m[1] === 'mythos' ? 'fable' : m[1];
  return CLAUDE_PRICES[`${fam}-${m[2]}${m[3] ? `-${m[3]}` : ''}`] ?? CLAUDE_PRICES[`${fam}-${m[2]}`];
}

// ---------- aggregation ----------

export interface UsageRow {
  key: string;
  label: string;
  requests: number;
  input: number;
  cached: number;
  output: number;
  /** USD, or null when none of the rows' usage has a price. */
  cost: number | null;
  /** Requests that could not be priced. */
  unpriced: number;
}
export interface UsageStats {
  period: UsagePeriod;
  since: number;
  until: number;
  bucket: 'hour' | 'day' | 'month';
  totals: UsageRow;
  series: Array<{ t: number; requests: number; tokens: number; cost: number }>;
  providers: UsageRow[];
  models: UsageRow[];
  agents: UsageRow[];
  workspaces: UsageRow[];
  /** CLIs with sessions whose tokens are not available, with their session counts. Never shown as 0. */
  notReported: Array<{ cli: string; sessions: number }>;
}

interface Joined extends Omit<UsageEvent, 'id'> {
  agent: string;
  agentName: string;
  workspace: string;
}

/** Start of a period in ms, for the user's local day (`tzOffsetMin` = `Date.getTimezoneOffset()`). */
export function periodStart(period: UsagePeriod, now: number, tzOffsetMin: number): number {
  if (period === 'all') return 0;
  if (period === '24h') return now - 86_400_000;
  const dayMs = 86_400_000;
  const localMidnight = Math.floor((now - tzOffsetMin * 60_000) / dayMs) * dayMs + tzOffsetMin * 60_000;
  const days = { today: 0, '7d': 6, '30d': 29, '60d': 59 }[period];
  return localMidnight - days * dayMs;
}

const label = (s: string) => ({ anthropic: 'Anthropic', openai: 'OpenAI', other: 'Other (via Claude Code)' })[s] ?? s;
function bump(map: Map<string, UsageRow>, key: string, name: string, e: Joined, cost: number | undefined) {
  const r = map.get(key) ?? { key, label: name, requests: 0, input: 0, cached: 0, output: 0, cost: null, unpriced: 0 };
  r.requests++;
  r.input += e.input + e.write5m + e.write1h;
  r.cached += e.cacheRead;
  r.output += e.output;
  if (cost === undefined) r.unpriced++;
  else r.cost = (r.cost ?? 0) + cost;
  map.set(key, r);
}
const sorted = (m: Map<string, UsageRow>) =>
  [...m.values()].sort((a, b) => b.input + b.cached + b.output - (a.input + a.cached + a.output));

/** Pure: events in, the numbers the page shows out. */
export function aggregateUsage(
  events: Joined[],
  opts: { period: UsagePeriod; now: number; tzOffsetMin: number; notReported?: UsageStats['notReported'] }
): UsageStats {
  const since = periodStart(opts.period, opts.now, opts.tzOffsetMin);
  const used = events.filter((e) => e.ts >= since && e.ts <= opts.now);
  const first = used.reduce((min, e) => Math.min(min, e.ts), opts.now);
  const spanDays = (opts.now - (since || first)) / 86_400_000;
  const bucket = opts.period === 'today' || opts.period === '24h' ? 'hour' : spanDays > 120 ? 'month' : 'day';
  const off = opts.tzOffsetMin * 60_000;
  const bucketStart = (ts: number) => {
    if (bucket === 'hour') return Math.floor((ts - off) / 3_600_000) * 3_600_000 + off;
    const d = new Date(ts - off);
    return bucket === 'day'
      ? Math.floor((ts - off) / 86_400_000) * 86_400_000 + off
      : Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) + off;
  };
  const series = new Map<number, { t: number; requests: number; tokens: number; cost: number }>();
  const [providers, models, agents, workspaces] = [new Map<string, UsageRow>(), new Map(), new Map(), new Map()];
  const total = new Map<string, UsageRow>();
  for (const e of used) {
    const pr = priceOf(e.model);
    const cost = pr
      ? (e.input * pr.input +
          e.cacheRead * pr.read +
          e.write5m * pr.write5m +
          e.write1h * pr.write1h +
          e.output * pr.output) /
        1e6
      : undefined;
    bump(total, 'all', 'Total', e, cost);
    bump(providers, e.provider, label(e.provider), e, cost);
    bump(models, e.model, e.model, e, cost);
    bump(agents, e.agent, e.agentName, e, cost);
    bump(workspaces, e.workspace, e.workspace || 'No workspace', e, cost);
    const t = bucketStart(e.ts);
    const s = series.get(t) ?? { t, requests: 0, tokens: 0, cost: 0 };
    s.requests++;
    s.tokens += e.input + e.cacheRead + e.write5m + e.write1h + e.output;
    s.cost += cost ?? 0;
    series.set(t, s);
  }
  return {
    period: opts.period,
    since,
    until: opts.now,
    bucket,
    totals: total.get('all') ?? {
      key: 'all',
      label: 'Total',
      requests: 0,
      input: 0,
      cached: 0,
      output: 0,
      cost: null,
      unpriced: 0,
    },
    series: [...series.values()].sort((a, b) => a.t - b.t),
    providers: sorted(providers),
    models: sorted(models),
    agents: sorted(agents),
    workspaces: sorted(workspaces),
    notReported: opts.notReported ?? [],
  };
}

export async function usageStats(period: UsagePeriod, tzOffsetMin: number, now = Date.now()): Promise<UsageStats> {
  await scanUsage();
  const d = store();
  const rows = d
    .prepare(
      `SELECT e.ts, e.model, e.provider, e.input, e.cache_read, e.write5m, e.write1h, e.output, e.agent_id,
              COALESCE(a.name, e.agent_id) AS agent_name,
              COALESCE((SELECT w.name FROM workspaces w WHERE w.case_name = s.case_name LIMIT 1), '') AS workspace
       FROM usage_events e
       LEFT JOIN agents a ON a.id = e.agent_id
       LEFT JOIN agent_sessions s ON s.id = e.session_id
       WHERE e.ts >= ?`
    )
    .all(periodStart(period, now, tzOffsetMin));
  const events: Joined[] = rows.map((r) => ({
    ts: Number(r.ts),
    model: String(r.model),
    provider: String(r.provider),
    input: Number(r.input),
    cacheRead: Number(r.cache_read),
    write5m: Number(r.write5m),
    write1h: Number(r.write1h),
    output: Number(r.output),
    agent: String(r.agent_id),
    agentName: String(r.agent_name),
    workspace: String(r.workspace),
  }));
  const notReported = d
    .prepare(
      "SELECT mode AS cli, COUNT(*) AS sessions FROM agent_sessions WHERE mode NOT IN ('shell', '') GROUP BY mode ORDER BY sessions DESC"
    )
    .all()
    .filter((r) => !['claude-jsonl', 'codex-rollout'].includes(transcriptOf(String(r.cli)) ?? ''))
    .map((r) => ({ cli: String(r.cli), sessions: Number(r.sessions) }));
  return aggregateUsage(events, { period, now, tzOffsetMin, notReported });
}
