/**
 * @fileoverview ConclaveHub usage monitor (BRAINSTORM.md P3 §7b, human decision 2026-11-29): reads every
 * quota source every 10 minutes, so the auto-router knows what is left BEFORE a limit is hit, and benches
 * a source when a worker hits one anyway.
 *
 * A source is a CLI id (subscription CLIs) or a custom-endpoint id (OpenRouter free models, a local model).
 * Readers:
 * - claude / codex / copilot: ConclaveHub's own plan-usage feed (statusline, rateLimits poll, Copilot quota);
 * - antigravity / cursor (no API): a short probe session typing `/usage`, its screen parsed for "N% used|left";
 * - an OpenRouter endpoint: GET https://openrouter.ai/api/v1/key (`free_model_daily_requests`), with the
 *   endpoint's own key, sent only to openrouter.ai;
 * - any other endpoint: reachable or not (a local model has no quota, only uptime).
 * Config and bench live in conclavehub.db (kind `quota`): `{ minRemainingPct, sources: { id: { minRemainingPct } },
 * bench: { id: { until, reason } } }`.
 */
import { z } from 'zod';
import { withV1Suffix } from '../custom-model-injection.js';
import { serialized } from './agent-store.js';
import { getDoc, putDoc } from './conclavehub-db.js';
import { findFreeProviderByUrl } from './free-providers.js';
import { BACKOFF_MAX_LEVEL, backoffMs } from './limit-rules.js';

export type UsageTier = 'subscription' | 'api' | 'free' | 'local';

export interface UsageWindow {
  id: string;
  label: string;
  group?: string;
  remainingPct: number;
  resetsAt?: number;
}

export interface UsageReading {
  source: string;
  label: string;
  tier: UsageTier;
  /** True while a slow CLI probe is still running in the background. */
  probing?: boolean;
  /** 0-100; undefined = not known (the router then lets it run). */
  remainingPct?: number;
  resetsAt?: number;
  /** Individual quota windows (e.g. 5-hour + Weekly for Claude/Codex/Antigravity). */
  windows?: UsageWindow[];
  note?: string;
  at: number;
  benchedUntil?: number;
}

export const CliChoiceSchema = z
  .object({
    cli: z.string().min(1).max(20),
    model: z
      .string()
      .max(200)
      .regex(/^[a-zA-Z0-9._:\-/]+$/)
      .optional(),
    endpoint: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/)
      .max(100)
      .optional(),
    effort: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'ultracode']).optional(),
  })
  .strict();

/** How far the server goes by itself (owner decision 2026-12-27: one task per provider, so no two empty it mid-work). */
const LIMITS = {
  tasksPerProvider: z.number().int().min(1).max(10).default(1),
  /** Half-done work goes on with the agent's next model this often. */
  maxHandedOn: z.number().int().min(1).max(10).default(3),
  /** The lead says what to change this often; then `afterRevisions` decides. */
  maxRevisions: z.number().int().min(1).max(10).default(2),
  afterRevisions: z.enum(['user', 'lead']).default('user'),
};

const QuotaSchema = z
  .object({
    minRemainingPct: z.number().min(0).max(100).default(10),
    sources: z.record(z.string(), z.object({ minRemainingPct: z.number().min(0).max(100) }).strict()).default({}),
    // Global Lead / Architect fallback priority chain (high-end models first).
    defaultCliChain: z.array(CliChoiceSchema).max(16).default([]),
    // Global Worker / Subagent fallback priority chain (fast, cheap, and free models first).
    defaultWorkerCliChain: z.array(CliChoiceSchema).max(16).default([]),
    // Automatically append discovered $0 free models to the tail of fallback chains when enabled.
    autoAppendFreeFallback: z.boolean().default(false),
    ...LIMITS,
    // Key: source, or `source#model` (limit-rules.ts). `level` = consecutive backoff hits.
    bench: z
      .record(
        z.string(),
        z.object({ until: z.number(), reason: z.string().max(300), level: z.number().int().min(0).optional() }).strict()
      )
      .default({}),
  })
  .strict();
export type QuotaConfig = z.infer<typeof QuotaSchema>;

export async function readQuota(): Promise<QuotaConfig> {
  return taskLimits();
}

export const taskLimits = (): QuotaConfig => QuotaSchema.parse(getDoc('quota', 'global') ?? {});

/**
 * Benches a source until `until` (its reset, when known); `until` undefined = exponential backoff from the
 * source's previous level (limit-rules.ts).
 */
export function benchSource(
  source: string,
  until: number | undefined,
  reason: string,
  now: number = Date.now()
): Promise<QuotaConfig> {
  return serialized(async () => {
    const q = QuotaSchema.parse(getDoc('quota', 'global') ?? {});
    const prev = q.bench[source];
    if (until === undefined) {
      const level = Math.min((prev?.level ?? 0) + 1, BACKOFF_MAX_LEVEL);
      q.bench[source] = { until: now + backoffMs(level), reason: reason.slice(0, 300), level };
    } else q.bench[source] = { until, reason: reason.slice(0, 300), level: prev?.level };
    putDoc('quota', 'global', q);
    return q;
  });
}

/**
 * The user's floors: the global minimum and per-source ones (an absent source uses the global). Benches
 * are kept; `unbench` drops the named ones (the user lets a benched source run again).
 */
type LimitsPatch = Partial<Pick<QuotaConfig, keyof typeof LIMITS>>;
export function writeQuota(
  input: LimitsPatch & {
    minRemainingPct?: number;
    sources?: Record<string, { minRemainingPct: number }>;
    defaultCliChain?: Array<{ cli: string; model?: string; endpoint?: string; effort?: string }>;
    defaultWorkerCliChain?: Array<{ cli: string; model?: string; endpoint?: string; effort?: string }>;
    autoAppendFreeFallback?: boolean;
    unbench?: string[];
  }
): Promise<QuotaConfig> {
  return serialized(async () => {
    const q = QuotaSchema.parse(getDoc('quota', 'global') ?? {});
    if (input.minRemainingPct !== undefined) q.minRemainingPct = input.minRemainingPct;
    if (input.sources) q.sources = input.sources;
    if (input.defaultCliChain !== undefined)
      q.defaultCliChain = z.array(CliChoiceSchema).max(16).parse(input.defaultCliChain);
    if (input.defaultWorkerCliChain !== undefined)
      q.defaultWorkerCliChain = z.array(CliChoiceSchema).max(16).parse(input.defaultWorkerCliChain);
    if (input.autoAppendFreeFallback !== undefined) q.autoAppendFreeFallback = input.autoAppendFreeFallback;
    for (const k of Object.keys(LIMITS) as (keyof LimitsPatch)[])
      if (input[k] !== undefined) Object.assign(q, { [k]: input[k] });
    for (const k of input.unbench ?? []) delete q.bench[k];
    putDoc('quota', 'global', q);
    return q;
  });
}

/** A task on these keys succeeded: drop their bench and backoff level (9router's resetAccountState). */
export function clearBench(keys: string[]): Promise<void> {
  return serialized(async () => {
    const q = QuotaSchema.parse(getDoc('quota', 'global') ?? {});
    if (!keys.some((k) => k in q.bench)) return;
    for (const k of keys) delete q.bench[k];
    putDoc('quota', 'global', q);
  });
}

interface Window {
  usedPercentage?: number;
  resetAt?: number;
}
type PlanPart =
  | {
      fiveHour?: Window;
      sevenDay?: Window;
      sevenDaySonnet?: Window;
      sevenDayOpus?: Window;
      monthly?: Window;
    }
  | null
  | undefined;

/** The tightest window plus every individual window (5-hour, weekly, monthly, model buckets). */
function fromWindows(part: PlanPart): Pick<UsageReading, 'remainingPct' | 'resetsAt' | 'windows'> | undefined {
  const entries: Array<[string, string, Window | undefined]> = [
    ['fiveHour', '5-hour', part?.fiveHour],
    ['sevenDay', 'Weekly', part?.sevenDay],
    ['sevenDaySonnet', 'Weekly (Sonnet)', part?.sevenDaySonnet],
    ['sevenDayOpus', 'Weekly (Opus)', part?.sevenDayOpus],
    ['monthly', 'Monthly', part?.monthly],
  ];
  const windows: UsageWindow[] = [];
  let tight: { used: number; resetAt?: number } | undefined;
  for (const [id, label, w] of entries) {
    if (typeof w?.usedPercentage !== 'number') continue;
    const remainingPct = Math.max(0, Math.min(100, 100 - w.usedPercentage));
    windows.push({ id, label, remainingPct, ...(w.resetAt ? { resetsAt: w.resetAt } : {}) });
    if (!tight || w.usedPercentage > tight.used) tight = { used: w.usedPercentage, resetAt: w.resetAt };
  }
  if (!tight) return undefined;
  return {
    remainingPct: Math.max(0, Math.min(100, 100 - tight.used)),
    resetsAt: tight.resetAt,
    windows,
  };
}

/**
 * Pure: parses Anthropic's Claude Code OAuth usage response
 * (`GET https://api.anthropic.com/api/oauth/usage`) into normalized 5-hour / weekly windows.
 */
export function parseClaudeOAuthUsage(
  json: unknown
): Pick<UsageReading, 'remainingPct' | 'resetsAt' | 'windows'> | undefined {
  if (!json || typeof json !== 'object') return undefined;
  const raw = json as Record<string, unknown>;
  const toWin = (entry: unknown): Window | undefined => {
    if (!entry || typeof entry !== 'object') return undefined;
    const rec = entry as Record<string, unknown>;
    const used =
      typeof rec.utilization_precise === 'number'
        ? rec.utilization_precise
        : typeof rec.utilization === 'number'
          ? rec.utilization
          : undefined;
    if (used === undefined || !Number.isFinite(used)) return undefined;
    let resetAt: number | undefined;
    if (typeof rec.resets_at === 'string') {
      const parsed = Date.parse(rec.resets_at);
      if (Number.isFinite(parsed)) resetAt = parsed;
    } else if (typeof rec.resets_at === 'number' && Number.isFinite(rec.resets_at)) {
      resetAt = rec.resets_at;
    }
    return { usedPercentage: used, ...(resetAt ? { resetAt } : {}) };
  };
  return fromWindows({
    fiveHour: toWin(raw.five_hour),
    sevenDay: toWin(raw.seven_day),
    sevenDaySonnet: toWin(raw.seven_day_sonnet),
    sevenDayOpus: toWin(raw.seven_day_opus),
  });
}

/** Pure: readings from ConclaveHub's plan-usage snapshot (claude top level, `codex`, `copilot`). */
export function readingsFromPlanUsage(latest: Record<string, unknown> | null, now: number): UsageReading[] {
  if (!latest) return [];
  const out: UsageReading[] = [];
  const add = (source: string, label: string, part: PlanPart) => {
    const r = fromWindows(part);
    if (r) out.push({ source, label, tier: 'subscription', ...r, at: now });
  };
  add('claude', 'Claude Code', latest as PlanPart);
  add('codex', 'Codex', latest.codex as PlanPart);
  add('copilot', 'GitHub Copilot', latest.copilot as PlanPart);
  return out;
}

/**
 * Pure: parses every labeled quota window on a `/usage` screen (e.g. Antigravity's
 * `GEMINI MODELS` / `CLAUDE AND GPT MODELS` + `Five Hour Limit Remaining` / `Weekly Limit Remaining`,
 * or inline `5-hour 92% left` / `Weekly 40% used`).
 */
function parseScreenResetText(line: string, nowMs: number): number | undefined {
  if (!line || !/reset/i.test(line)) return undefined;
  const relMatch = /resets?\s+in\s+([^\n|·)]+)/i.exec(line);
  if (relMatch) {
    let deltaMs = 0;
    const chunk = relMatch[1];
    for (const m of chunk.matchAll(
      /(\d+(?:\.\d+)?)\s*(d(?:ays?)?|h(?:ours?|rs?)?|m(?:ins?|inutes?)?|s(?:ecs?|econds?)?)/gi
    )) {
      const n = Number(m[1]);
      if (!Number.isFinite(n)) continue;
      const u = m[2][0].toLowerCase();
      if (u === 'd') deltaMs += n * 86_400_000;
      else if (u === 'h') deltaMs += n * 3_600_000;
      else if (u === 'm') deltaMs += n * 60_000;
      else if (u === 's') deltaMs += n * 1000;
    }
    if (deltaMs > 0) return Math.round(nowMs + deltaMs);
  }
  const atMatch = /resets?\s+(?:at\s+|on\s+)?([^\n|)]+)/i.exec(line);
  if (atMatch) {
    const raw = atMatch[1].trim();
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > nowMs - 60_000) return parsed;
    const hm = /^(\d{1,2}):(\d{2})(?:\s*(am|pm))?/i.exec(raw);
    if (hm) {
      let hr = Number(hm[1]);
      const min = Number(hm[2]);
      const ap = hm[3]?.toLowerCase();
      if (ap === 'pm' && hr < 12) hr += 12;
      else if (ap === 'am' && hr === 12) hr = 0;
      if (hr >= 0 && hr < 24 && min >= 0 && min < 60) {
        const d = new Date(nowMs);
        d.setHours(hr, min, 0, 0);
        if (d.getTime() <= nowMs) d.setDate(d.getDate() + 1);
        return d.getTime();
      }
    }
  }
  return undefined;
}

export function parseUsageScreenWindows(
  text: string,
  nowMs = Date.now()
): { remainingPct?: number; resetsAt?: number; windows: UsageWindow[] } {
  const windows: UsageWindow[] = [];
  const seen = new Set<string>();
  const lines = text.split(/\r?\n/);
  let currentGroup: string | undefined;

  const normalizeWindowLabel = (raw: string): string => {
    const s = raw.toLowerCase();
    if (/five[\s-]*hour|5[\s-]*h(?:our)?|session/.test(s)) return '5-hour';
    if (/weekly|7[\s-]*d(?:ay)?/.test(s)) return 'Weekly';
    if (/month/.test(s)) return 'Monthly';
    if (/daily|24[\s-]*h/.test(s)) return 'Daily';
    return raw.trim().slice(0, 32) || 'Quota';
  };

  const titleGroup = (raw: string): string =>
    raw
      .trim()
      .replace(/\s+MODELS$/i, '')
      .toLowerCase()
      .replace(/\b\w/g, (c) => c.toUpperCase());

  const pushWindow = (label: string, remainingPct: number, group?: string, resetsAt?: number) => {
    if (remainingPct < 0 || remainingPct > 100) return;
    const id = `${group ? group.toLowerCase().replace(/[^a-z0-9]+/g, '-') + ':' : ''}${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
    if (seen.has(id)) return;
    seen.add(id);
    windows.push({ id, label, ...(group ? { group } : {}), remainingPct, ...(resetsAt ? { resetsAt } : {}) });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    // Detect section headers like "GEMINI MODELS", "CLAUDE AND GPT MODELS"
    if (/^[A-Z0-9][A-Z0-9 &/+.-]{2,40}MODELS?$/i.test(line) && !/%/.test(line) && !/limit|remaining/i.test(line)) {
      currentGroup = titleGroup(line);
      continue;
    }
    // Two-line Antigravity pattern: "Weekly Limit Remaining" / "Five Hour Limit Remaining" followed by "[████░] 98.57%"
    const headingMatch = /(five[\s-]*hour|5[\s-]*h(?:our)?|weekly|7[\s-]*day|monthly|daily)\s+limit\s+remaining/i.exec(
      line
    );
    if (headingMatch && i + 1 < lines.length) {
      const barMatch = /\[[^\]\n]*\]\s*(\d{1,3}(?:\.\d+)?)\s*%/i.exec(lines[i + 1]);
      if (barMatch) {
        const pct = Number(barMatch[1]);
        const nextLine = i + 2 < lines.length ? lines[i + 2].trim() : '';
        const isNextHeading =
          /limit\s+remaining/i.test(nextLine) ||
          (/^[A-Z0-9][A-Z0-9 &/+.-]{2,40}MODELS?$/i.test(nextLine) && !/%/.test(nextLine));
        const resetsAt =
          parseScreenResetText(line, nowMs) ??
          parseScreenResetText(lines[i + 1], nowMs) ??
          (!isNextHeading ? parseScreenResetText(nextLine, nowMs) : undefined);
        if (pct <= 100) pushWindow(normalizeWindowLabel(headingMatch[1]), pct, currentGroup, resetsAt);
        continue;
      }
    }
    // Single-line labeled pattern: "Weekly  40% used" or "5-hour 92% left"
    const inlineMatch =
      /(five[\s-]*hour|5[\s-]*h(?:our)?|weekly|7[\s-]*day|monthly|daily|session)[^%\n]{0,24}?(\d{1,3}(?:\.\d+)?)\s*%\s*(used|left|remaining)/i.exec(
        line
      );
    if (inlineMatch) {
      const n = Number(inlineMatch[2]);
      if (n <= 100) {
        const left = inlineMatch[3].toLowerCase() === 'used' ? 100 - n : n;
        const nextLine = i + 1 < lines.length ? lines[i + 1].trim() : '';
        const resetsAt =
          parseScreenResetText(line, nowMs) ??
          (!/limit\s+remaining/i.test(nextLine) ? parseScreenResetText(nextLine, nowMs) : undefined);
        pushWindow(normalizeWindowLabel(inlineMatch[1]), left, currentGroup, resetsAt);
      }
    }
  }

  const pickResetsAt = (list: UsageWindow[]) =>
    list.find((w) => /week/i.test(w.label) && w.resetsAt)?.resetsAt ?? list.find((w) => w.resetsAt)?.resetsAt;

  const geminiWindows = windows.filter((w) => w.group && /^gemini$/i.test(w.group));
  if (geminiWindows.length > 0) {
    // Antigravity: Gemini is the primary quota; Claude/GPT models are bonus quotas.
    const sorted = [...geminiWindows, ...windows.filter((w) => !(w.group && /^gemini$/i.test(w.group)))];
    return {
      remainingPct: Math.min(...geminiWindows.map((w) => w.remainingPct)),
      resetsAt: pickResetsAt(geminiWindows) ?? pickResetsAt(sorted),
      windows: sorted,
    };
  }

  let best: number | undefined = windows.length ? Math.min(...windows.map((w) => w.remainingPct)) : undefined;
  for (const m of text.matchAll(/(\d{1,3}(?:\.\d+)?)\s*%\s*(used|left|remaining)/gi)) {
    const n = Number(m[1]);
    if (n > 100) continue;
    const left = m[2].toLowerCase() === 'used' ? 100 - n : n;
    best = best === undefined ? left : Math.min(best, left);
  }
  for (const m of text.matchAll(/Remaining\s*\n\s*\[[^\]\n]*\]\s*(\d{1,3}(?:\.\d+)?)\s*%/gi)) {
    const n = Number(m[1]);
    if (n <= 100) best = best === undefined ? n : Math.min(best, n);
  }
  return { remainingPct: best, resetsAt: pickResetsAt(windows), windows };
}

/**
 * Pure: the tightest "N% used" / "N% left|remaining" figure on a `/usage` screen.
 */
export function parseUsageScreen(text: string): number | undefined {
  return parseUsageScreenWindows(text).remainingPct;
}

/** True when `baseUrl` points at loopback, `.local`, or an RFC1918 LAN host (Ollama / LM Studio / vLLM). */
export function isLocalEndpointUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (host === 'localhost' || host === '::1' || host === '[::1]' || host === '0.0.0.0' || host.endsWith('.local')) {
      return true;
    }
    if (host.startsWith('127.') || host.startsWith('10.') || host.startsWith('192.168.')) return true;
    const m172 = /^172\.(\d+)\./.exec(host);
    if (m172) {
      const oct = Number(m172[1]);
      if (oct >= 16 && oct <= 31) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** Pure: OpenRouter `GET /api/v1/key` → remaining free-model requests or paid USD limit/usage. */
export function parseOpenRouterKey(json: unknown): Pick<UsageReading, 'remainingPct' | 'note'> {
  const d = (
    json as {
      data?: {
        limit?: number | null;
        limit_remaining?: number | null;
        usage?: number;
        free_model_daily_requests?: { used?: number; limit?: number; remaining?: number };
      };
    }
  )?.data;
  const free = d?.free_model_daily_requests;
  if (free && typeof free.limit === 'number' && free.limit > 0) {
    const remaining = typeof free.remaining === 'number' ? free.remaining : free.limit - (free.used ?? 0);
    return {
      remainingPct: Math.max(0, Math.min(100, (remaining / free.limit) * 100)),
      note: `${remaining}/${free.limit} free requests today`,
    };
  }
  if (d && typeof d.limit === 'number' && d.limit > 0) {
    const rem = typeof d.limit_remaining === 'number' ? d.limit_remaining : Math.max(0, d.limit - (d.usage ?? 0));
    return {
      remainingPct: Math.max(0, Math.min(100, (rem / d.limit) * 100)),
      note: `$${rem.toFixed(2)} / $${d.limit.toFixed(2)} left`,
    };
  }
  if (d && typeof d.usage === 'number') {
    return {
      remainingPct: 100,
      note: `$${d.usage.toFixed(2)} spent · unlimited`,
    };
  }
  return { note: 'no free-request counter in the key answer' };
}

export function parseGroqResetMs(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const s = raw.trim().toLowerCase();
  if (!s) return undefined;
  let ms = 0;
  let matched = false;
  for (const m of s.matchAll(/(\d+(?:\.\d+)?)\s*(ms|h|m|s)/g)) {
    matched = true;
    const val = Number(m[1]);
    if (!Number.isFinite(val)) continue;
    if (m[2] === 'h') ms += val * 3_600_000;
    else if (m[2] === 'm') ms += val * 60_000;
    else if (m[2] === 's') ms += val * 1_000;
    else if (m[2] === 'ms') ms += val;
  }
  return matched ? Math.round(ms) : undefined;
}

export function parseGroqRateLimitHeaders(
  headers: Headers,
  now: number
): { remainingPct?: number; windows: UsageWindow[]; note?: string } {
  const num = (k: string): number | undefined => {
    const v = headers.get(k);
    if (v == null || v === '') return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  const windows: UsageWindow[] = [];
  const noteParts: string[] = [];

  const reqLim = num('x-ratelimit-limit-requests');
  const reqRem = num('x-ratelimit-remaining-requests');
  if (reqLim && reqLim > 0 && reqRem !== undefined) {
    const pct = Math.max(0, Math.min(100, (reqRem / reqLim) * 100));
    const resetMs = parseGroqResetMs(headers.get('x-ratelimit-reset-requests'));
    windows.push({
      id: 'requests',
      label: 'Requests / day',
      remainingPct: Number(pct.toFixed(1)),
      ...(resetMs !== undefined ? { resetsAt: now + resetMs } : {}),
    });
    noteParts.push(`${reqRem}/${reqLim} req`);
  }

  const tokLim = num('x-ratelimit-limit-tokens');
  const tokRem = num('x-ratelimit-remaining-tokens');
  if (tokLim && tokLim > 0 && tokRem !== undefined) {
    const pct = Math.max(0, Math.min(100, (tokRem / tokLim) * 100));
    const resetMs = parseGroqResetMs(headers.get('x-ratelimit-reset-tokens'));
    windows.push({
      id: 'tokens',
      label: 'Tokens / min',
      remainingPct: Number(pct.toFixed(1)),
      ...(resetMs !== undefined ? { resetsAt: now + resetMs } : {}),
    });
    noteParts.push(`${tokRem}/${tokLim} tok/min`);
  }

  return {
    ...(windows.length > 0 ? { remainingPct: Math.min(...windows.map((w) => w.remainingPct)) } : {}),
    windows,
    ...(noteParts.length > 0 ? { note: noteParts.join(' · ') } : {}),
  };
}

/** Pure: is a source usable now? Returns the reason when not. */
export function sourceBlocked(
  source: string,
  readings: Map<string, UsageReading>,
  quota: QuotaConfig,
  now: number
): string | undefined {
  const b = quota.bench[source];
  if (b && b.until > now) return `${source} benched until ${new Date(b.until).toISOString()}: ${b.reason}`;
  return belowFloor(source, readings, quota);
}

/** What takes work off a model it runs on: the quota only. A bench is about the next start (one CLI died, one refusal). */
export function belowFloor(
  source: string,
  readings: Map<string, UsageReading>,
  quota: QuotaConfig
): string | undefined {
  const r = readings.get(source);
  const min = quota.sources[source]?.minRemainingPct ?? quota.minRemainingPct;
  if (r?.remainingPct !== undefined && r.remainingPct < min)
    return `${source} has ${Math.round(r.remainingPct)}% left (floor ${min}%)`;
  return undefined;
}

export interface EndpointInfo {
  id: string;
  label: string;
  baseUrl: string;
  apiKey?: string;
}

export interface UsageMonitorDeps {
  planUsage(): Record<string, unknown> | null;
  /** Direct read-only poll of Claude Code OAuth usage (`api.anthropic.com/api/oauth/usage`). */
  claudeOAuthUsage?: () => Promise<UsageReading | null>;
  endpoints(): Promise<EndpointInfo[]>;
  /** CLIs some agent may run (preferredCli + cliChain): only these are probed. */
  clisInUse(): Promise<string[]>;
  /** Starts the CLI, types `/usage`, returns the screen (null = could not). */
  probeUsageScreen(cli: string): Promise<string | null>;
  fetch: typeof fetch;
  onChange(readings: UsageReading[]): void;
  now?: () => number;
}

/** CLIs read through a `/usage` probe session (no API). */
export const PROBED_CLIS: Record<string, string> = { antigravity: 'Antigravity', cursor: 'Cursor Agent' };
const PROBE_CACHE_TTL_MS = 5 * 60_000;

export function createUsageMonitor(deps: UsageMonitorDeps) {
  let readings = new Map<string, UsageReading>();
  let running: Promise<UsageReading[]> | undefined;
  let fastReady: Promise<UsageReading[]> | undefined;
  const now = () => (deps.now ?? Date.now)();

  async function endpointReading(e: EndpointInfo, t: number): Promise<UsageReading> {
    const signal = AbortSignal.timeout(10_000);
    const provider = findFreeProviderByUrl(e.baseUrl);
    const displayLabel = e.id !== 'openrouter-paid' && provider ? provider.label : e.label;
    if (provider?.id === 'openrouter') {
      try {
        const res = await deps.fetch('https://openrouter.ai/api/v1/key', {
          headers: e.apiKey ? { authorization: `Bearer ${e.apiKey}` } : {},
          redirect: 'error',
          signal,
        });
        if (!res.ok)
          return { source: e.id, label: displayLabel, tier: 'free', note: `key check HTTP ${res.status}`, at: t };
        const json = (await res.json()) as { data?: { is_free_tier?: boolean; limit?: number | null } };
        const parsed = parseOpenRouterKey(json);
        const isFreeDaily = Boolean(parsed.note?.includes('free requests'));
        const isPaid =
          !isFreeDaily &&
          (json?.data?.is_free_tier === false ||
            (typeof json?.data?.limit === 'number' && json.data.limit > 0) ||
            Boolean(parsed.note?.startsWith('$')));
        const windows: UsageWindow[] | undefined =
          parsed.remainingPct !== undefined
            ? [
                {
                  id: isPaid ? 'credit' : 'daily',
                  label: isPaid ? 'API Credit' : 'Daily Free Requests',
                  remainingPct: Number(parsed.remainingPct.toFixed(1)),
                },
              ]
            : undefined;
        return {
          source: e.id,
          label: displayLabel,
          tier: isPaid ? 'api' : 'free',
          ...parsed,
          ...(windows ? { windows } : {}),
          at: t,
        };
      } catch {
        return { source: e.id, label: displayLabel, tier: 'free', note: 'key check failed', at: t };
      }
    }
    if (provider?.id === 'groq' && e.apiKey) {
      const prev = readings.get(e.id);
      if (prev && prev.windows?.length && t - prev.at < 5 * 60_000) {
        return prev;
      }
      try {
        const res = await deps.fetch(`${withV1Suffix(e.baseUrl)}/chat/completions`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${e.apiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: 'llama-3.1-8b-instant',
            max_tokens: 1,
            messages: [{ role: 'user', content: 'hi' }],
          }),
          redirect: 'error',
          signal,
        });
        const parsed = parseGroqRateLimitHeaders(res.headers, t);
        if (parsed.windows.length > 0) {
          return {
            source: e.id,
            label: displayLabel,
            tier: 'free',
            remainingPct: parsed.remainingPct,
            windows: parsed.windows,
            note: parsed.note ?? provider.rateLimitNote,
            at: t,
          };
        }
      } catch {
        /* fallback to /models probe */
      }
    }
    const tier: UsageTier = provider ? 'free' : isLocalEndpointUrl(e.baseUrl) ? 'local' : 'api';
    const headers = e.apiKey ? { authorization: `Bearer ${e.apiKey}` } : undefined;
    try {
      const res = await deps.fetch(`${withV1Suffix(e.baseUrl)}/models`, {
        ...(headers ? { headers } : {}),
        redirect: 'error',
        signal,
      });
      const noQuotaApi = provider?.id === 'gemini' || provider?.id === 'nvidia';
      return {
        source: e.id,
        label: displayLabel,
        tier,
        ...(res.ok && noQuotaApi ? {} : { remainingPct: res.ok ? 100 : 0 }),
        note: res.ok
          ? noQuotaApi
            ? 'Quota not exposed by API — auto-rotates on 429'
            : (provider?.rateLimitNote ?? (tier === 'local' ? 'running' : 'ready'))
          : `HTTP ${res.status}`,
        at: t,
      };
    } catch {
      return { source: e.id, label: displayLabel, tier, remainingPct: 0, note: 'not reachable', at: t };
    }
  }

  async function publish(map: Map<string, UsageReading>, t: number): Promise<UsageReading[]> {
    const merged = new Map(map);
    // A source read before but not this time (a CLI not probed yet) keeps its last reading.
    for (const [k, v] of readings) if (!merged.has(k)) merged.set(k, v);
    const quota = await readQuota().catch(() => undefined);
    for (const [k, v] of merged) {
      const b = quota?.bench[k];
      merged.set(k, { ...v, benchedUntil: b && b.until > t ? b.until : undefined });
    }
    readings = merged;
    const list = [...merged.values()];
    deps.onChange(list);
    return list;
  }

  async function refreshOnce(force = false, resolveFast?: (list: UsageReading[]) => void): Promise<UsageReading[]> {
    const t = now();
    const next = new Map<string, UsageReading>();
    for (const r of readingsFromPlanUsage(deps.planUsage(), t)) next.set(r.source, r);

    const [claudeLive, endpointList, inUseList] = await Promise.all([
      deps.claudeOAuthUsage ? deps.claudeOAuthUsage().catch(() => null) : Promise.resolve(null),
      deps.endpoints().catch(() => [] as EndpointInfo[]),
      deps.clisInUse().catch(() => [] as string[]),
    ]);
    if (claudeLive) next.set(claudeLive.source, claudeLive);

    const endpointResults = await Promise.all(endpointList.map((e) => endpointReading(e, t)));
    for (const r of endpointResults) next.set(r.source, r);

    const inUse = new Set(inUseList);
    const pendingProbes: Array<[string, string]> = [];
    for (const [cli, label] of Object.entries(PROBED_CLIS)) {
      if (!inUse.has(cli)) continue;
      const prev = readings.get(cli);
      if (!force && prev && prev.remainingPct !== undefined && t - prev.at < PROBE_CACHE_TTL_MS) {
        next.set(cli, prev);
      } else {
        pendingProbes.push([cli, label]);
        next.set(
          cli,
          prev
            ? { ...prev, probing: true }
            : { source: cli, label, tier: 'subscription', probing: true, note: 'Checking usage…', at: t }
        );
      }
    }

    // Phase 1: publish all fast HTTP/local readings + placeholders for slow probes immediately.
    const fastList = await publish(next, t);
    resolveFast?.(fastList);

    // Phase 2: run any uncached slow tmux PTY probes and stream each completion via onChange -> SSE.
    let lastList = fastList;
    for (const [cli, label] of pendingProbes) {
      const screen = await deps.probeUsageScreen(cli).catch(() => null);
      const probeAt = now();
      const parsed = screen ? parseUsageScreenWindows(screen, probeAt) : { remainingPct: undefined, windows: [] };
      const pct = parsed.remainingPct;
      next.set(cli, {
        source: cli,
        label,
        tier: 'subscription',
        remainingPct: pct,
        ...(parsed.resetsAt ? { resetsAt: parsed.resetsAt } : {}),
        ...(parsed.windows.length ? { windows: parsed.windows } : {}),
        note: screen === null ? 'probe failed' : pct === undefined ? 'could not read /usage' : undefined,
        at: probeAt,
      });
      lastList = await publish(next, now());
    }
    return lastList;
  }

  function startRefresh(force = false): { full: Promise<UsageReading[]>; fast: Promise<UsageReading[]> } {
    if (!running || !fastReady) {
      let resolveFast!: (list: UsageReading[]) => void;
      fastReady = new Promise<UsageReading[]>((resolve) => {
        resolveFast = resolve;
      });
      running = refreshOnce(force, resolveFast)
        .then((list) => {
          resolveFast(list);
          return list;
        })
        .catch((err) => {
          resolveFast(readings.size ? [...readings.values()] : []);
          throw err;
        })
        .finally(() => {
          running = undefined;
          fastReady = undefined;
        });
    }
    return { full: running, fast: fastReady };
  }

  return {
    readings: () => readings,
    list: () => [...readings.values()],
    refresh(opts?: { force?: boolean }): Promise<UsageReading[]> {
      return startRefresh(Boolean(opts?.force)).full;
    },
    refreshFast(opts?: { force?: boolean }): Promise<UsageReading[]> {
      return startRefresh(Boolean(opts?.force)).fast;
    },
  };
}
export type UsageMonitor = ReturnType<typeof createUsageMonitor>;
