/**
 * @fileoverview Unified Usage, Models, Effort Levels, Plan & Account Overview.
 * Aggregates live quota readings (hourly/5h & weekly windows + reset times), available models,
 * supported thinking/effort levels, subscription/free tier, subscription expiry, and logged-in
 * account email across all configured CLIs and custom endpoints (read-only, never exposes secrets).
 */
import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readClaudeOAuthCredentials, refreshClaudeOAuthViaCli } from '../claude-credentials.js';
import type { CliEntry } from '../config/cli-registry/types.js';
import { readCodexPlanUsage, resolveCodexBinaryPath } from '../utils/codex-cli-resolver.js';
import type { CliModelsDiscoveryResult } from '../web/cli-models-discovery.js';
import { getDoc, putDoc } from './conclavehub-db.js';
import {
  parseClaudeOAuthUsage,
  readingsFromPlanUsage,
  type UsageReading,
  type UsageTier,
  type UsageWindow,
} from './usage-monitor.js';

export interface AccountInfo {
  email?: string;
  plan?: string;
  tier?: UsageTier;
  expiresAt?: number | null;
  tokenExpiresAt?: number | null;
}

export interface UsageWindowSummary {
  id: string;
  label: string;
  group?: string;
  usedPct: number;
  remainingPct: number;
  resetsAt?: number;
  resetsIn?: string;
}

export interface ProviderUsageOverview {
  id: string;
  label: string;
  tier: UsageTier;
  plan?: string;
  email?: string;
  subscriptionExpiresAt?: number | null;
  tokenExpiresAt?: number | null;
  models: string[];
  modelEfforts?: Record<string, string[]>;
  effort: { supported: boolean; levels: string[] };
  hourly?: UsageWindowSummary;
  weekly?: UsageWindowSummary;
  windows: UsageWindowSummary[];
  benchedUntil?: number;
  note?: string;
}

export interface IdleQuotaAlert {
  id: string;
  providerId: string;
  providerLabel: string;
  windowId: string;
  remainingPct: number;
  resetsAt: number;
  resetsIn: string;
  message: string;
}

export interface UsageOverview {
  generatedAt: number;
  license: {
    tier: string;
    email?: string;
    expiresAt?: number | null;
  };
  idleQuotaAlerts: IdleQuotaAlert[];
  providers: ProviderUsageOverview[];
}

const EFFORT_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
const EFFORT_SUFFIX_RE = /^(.+)-(off|minimal|low|medium|high|xhigh|max|ultra)$/i;

export function formatDurationUntil(targetMs: number, now = Date.now(), kind: 'reset' | 'expiry' = 'reset'): string {
  const diff = targetMs - now;
  if (!Number.isFinite(diff)) return '';
  if (kind === 'expiry' && diff <= 0) return 'expired';
  if (diff <= 60_000) return 'resetting soon';
  const totalMin = Math.floor(diff / 60_000);
  const days = Math.floor(totalMin / (60 * 24));
  const hours = Math.floor((totalMin % (60 * 24)) / 60);
  const mins = totalMin % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return `${mins}m`;
}

/** Base64url-decodes ONLY the middle JWT payload segment (never verifies or returns raw tokens). */
export function parseJwtPayloadUnsafe(token: string): Record<string, unknown> | null {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
    const json = Buffer.from(b64 + pad, 'base64').toString('utf8');
    const parsed = JSON.parse(json) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function readJsonSafe(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function parseTimestamp(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return val < 1e12 ? val * 1000 : val;
  }
  if (typeof val === 'string' && val.trim()) {
    const ms = Date.parse(val);
    if (Number.isFinite(ms)) return ms;
  }
  return undefined;
}

export async function readCliAccountInfo(cliId: string): Promise<AccountInfo> {
  const home = homedir();
  if (cliId === 'claude') {
    const creds = await readClaudeOAuthCredentials().catch(() => null);
    const claudeCfg = await readJsonSafe(join(home, '.claude.json'));
    const oauthAcc = claudeCfg?.oauthAccount as Record<string, unknown> | undefined;
    const email = typeof oauthAcc?.emailAddress === 'string' ? oauthAcc.emailAddress : undefined;
    const plan = creds?.subscriptionType;
    const tier: UsageTier | undefined = plan === 'free' ? 'free' : plan ? 'subscription' : undefined;
    return {
      ...(email ? { email } : {}),
      ...(plan ? { plan } : {}),
      ...(tier ? { tier } : {}),
      ...(creds?.expiresAt ? { tokenExpiresAt: creds.expiresAt } : {}),
    };
  }

  if (cliId === 'codex') {
    const auth = await readJsonSafe(join(home, '.codex', 'auth.json'));
    const tokens = auth?.tokens as Record<string, unknown> | undefined;
    const idToken = typeof tokens?.id_token === 'string' ? tokens.id_token : '';
    const claims = parseJwtPayloadUnsafe(idToken);
    const email = typeof claims?.email === 'string' ? claims.email : undefined;
    const authClaim = claims?.['https://api.openai.com/auth'] as Record<string, unknown> | undefined;
    const plan =
      typeof authClaim?.chatgpt_plan_type === 'string'
        ? authClaim.chatgpt_plan_type
        : typeof claims?.chatgpt_plan_type === 'string'
          ? claims.chatgpt_plan_type
          : undefined;
    const expiresAt = parseTimestamp(
      authClaim?.chatgpt_subscription_active_until ?? claims?.chatgpt_subscription_active_until
    );
    const tier: UsageTier | undefined = plan === 'free' ? 'free' : plan ? 'subscription' : undefined;
    return {
      ...(email ? { email } : {}),
      ...(plan ? { plan } : {}),
      ...(tier ? { tier } : {}),
      ...(expiresAt ? { expiresAt } : {}),
    };
  }

  if (cliId === 'gemini' || cliId === 'antigravity' || cliId === 'agy') {
    const acc = await readJsonSafe(join(home, '.gemini', 'google_accounts.json'));
    const email = typeof acc?.active === 'string' ? acc.active : undefined;
    return email ? { email } : {};
  }

  if (cliId === 'copilot') {
    try {
      const raw = await fs.readFile(join(home, '.copilot', 'config.json'), 'utf8');
      const parsed = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, '')) as {
        loggedInUsers?: Array<{ login?: unknown }>;
        lastLoggedInUser?: { login?: unknown };
      } | null;
      const login =
        (typeof parsed?.lastLoggedInUser?.login === 'string' && parsed.lastLoggedInUser.login.trim()) ||
        (typeof parsed?.loggedInUsers?.[0]?.login === 'string' && parsed.loggedInUsers[0].login.trim()) ||
        '';
      if (login) return { email: login };
    } catch {
      /* fallback to gh hosts.yml */
    }
    try {
      const yml = await fs.readFile(join(home, '.config', 'gh', 'hosts.yml'), 'utf8');
      const m = /^\s*user:\s*([^\s#]+)/m.exec(yml);
      if (m?.[1]) return { email: m[1] };
    } catch {
      /* not logged in */
    }
  }

  return {};
}

export function extractModelEffortMap(models: string[]): {
  baseModels: string[];
  effortLevels: string[];
  modelEfforts: Record<string, string[]>;
} {
  const baseModels: string[] = [];
  const baseSet = new Set<string>();
  const allEfforts = new Set<string>();
  const perModel = new Map<string, Set<string>>();

  const sortEfforts = (set: Set<string>): string[] =>
    [...set].sort((a, b) => {
      const ia = EFFORT_ORDER.indexOf(a as (typeof EFFORT_ORDER)[number]);
      const ib = EFFORT_ORDER.indexOf(b as (typeof EFFORT_ORDER)[number]);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });

  for (const raw of models) {
    const m = EFFORT_SUFFIX_RE.exec(raw);
    if (m) {
      const base = m[1];
      const eff = m[2].toLowerCase();
      if (!baseSet.has(base)) {
        baseSet.add(base);
        baseModels.push(base);
      }
      allEfforts.add(eff);
      let set = perModel.get(base);
      if (!set) {
        set = new Set();
        perModel.set(base, set);
      }
      set.add(eff);
    } else if (!baseSet.has(raw)) {
      baseSet.add(raw);
      baseModels.push(raw);
    }
  }

  const modelEfforts: Record<string, string[]> = {};
  for (const [base, set] of perModel.entries()) {
    modelEfforts[base] = sortEfforts(set);
  }

  return {
    baseModels,
    effortLevels: sortEfforts(allEfforts),
    modelEfforts,
  };
}

export function effortLevelsForCli(cli: CliEntry): { supported: boolean; levels: string[] } {
  const params = cli.launch?.params;
  const thinkingParam = params?.thinking;
  if (thinkingParam && 'values' in thinkingParam && Array.isArray(thinkingParam.values)) {
    return { supported: true, levels: [...thinkingParam.values] };
  }
  const reasoningParam = params?.reasoningEffort;
  if (reasoningParam && 'values' in reasoningParam && Array.isArray(reasoningParam.values)) {
    return { supported: true, levels: [...reasoningParam.values] };
  }
  if (params?.effortLevel) {
    return { supported: true, levels: ['low', 'medium', 'high', 'max'] };
  }
  if (cli.capabilities?.effort) {
    return { supported: true, levels: ['low', 'medium', 'high'] };
  }
  return { supported: false, levels: [] };
}

/** Polls live Claude OAuth & Codex plan usage directly for offline CLI mode (`conclavehub usage`). */
export async function pollLocalUsageReadings(opts?: { fetchFn?: typeof fetch; now?: number }): Promise<UsageReading[]> {
  const now = opts?.now ?? Date.now();
  const doFetch = opts?.fetchFn ?? fetch;

  const pollClaude = async (): Promise<UsageReading | null> => {
    let cred = await readClaudeOAuthCredentials(now).catch(() => null);
    if (cred?.status === 'expired') {
      cred = await refreshClaudeOAuthViaCli({ now }).catch(() => cred);
    }
    if (!cred || cred.status !== 'ok' || !cred.accessToken) return null;
    try {
      const res = await doFetch('https://api.anthropic.com/api/oauth/usage', {
        headers: {
          authorization: `Bearer ${cred.accessToken}`,
          'anthropic-beta': 'oauth-2025-04-20',
          'user-agent': 'claude-code/2.1.0',
        },
        redirect: 'error',
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) return null;
      const raw = (await res.json()) as Record<string, unknown>;
      const parsed = parseClaudeOAuthUsage(raw);
      if (!parsed) return null;
      return {
        source: 'claude',
        label: cred.subscriptionType ? `Claude Code (${cred.subscriptionType})` : 'Claude Code',
        tier: 'subscription',
        ...parsed,
        at: now,
      };
    } catch {
      return null;
    }
  };

  const pollCodex = async (): Promise<UsageReading | null> => {
    const bin = resolveCodexBinaryPath();
    if (!bin) return null;
    try {
      const tel = await Promise.race([
        readCodexPlanUsage(bin, '1.52.0'),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 8_000)),
      ]);
      if (!tel) return null;
      const list = readingsFromPlanUsage({ codex: tel }, now);
      return list[0] ?? null;
    } catch {
      return null;
    }
  };

  const settled = await Promise.allSettled([pollClaude(), pollCodex()]);
  const out: UsageReading[] = [];
  for (const r of settled) {
    if (r.status === 'fulfilled' && r.value) out.push(r.value);
  }
  return out;
}

function summarizeWindow(w: UsageWindow, now: number): UsageWindowSummary {
  const remainingPct = Math.round(Math.max(0, Math.min(100, w.remainingPct)) * 10) / 10;
  const usedPct = Math.round((100 - remainingPct) * 10) / 10;
  return {
    id: w.id,
    label: w.label,
    ...(w.group ? { group: w.group } : {}),
    usedPct,
    remainingPct,
    ...(w.resetsAt ? { resetsAt: w.resetsAt, resetsIn: formatDurationUntil(w.resetsAt, now, 'reset') } : {}),
  };
}

export function readDismissedQuotaAlerts(): Set<string> {
  try {
    const doc = getDoc<{ ids?: unknown }>('quota', 'alerts-dismissed');
    const ids = Array.isArray(doc?.ids) ? doc.ids.filter((x): x is string => typeof x === 'string') : [];
    return new Set(ids);
  } catch {
    return new Set();
  }
}

export function dismissQuotaAlert(id: string): Set<string> {
  const cur = readDismissedQuotaAlerts();
  cur.add(id);
  const capped = [...cur].slice(-100);
  try {
    putDoc('quota', 'alerts-dismissed', { ids: capped });
  } catch {
    /* DB unavailable in isolated unit tests */
  }
  return new Set(capped);
}

export function detectIdleQuotaAlerts(
  providers: ProviderUsageOverview[],
  opts?: {
    now?: number;
    minRemainingPct?: number;
    maxDaysUntilReset?: number;
    dismissedIds?: ReadonlySet<string>;
  }
): IdleQuotaAlert[] {
  const now = opts?.now ?? Date.now();
  const minRemaining = opts?.minRemainingPct ?? 40;
  const maxMs = (opts?.maxDaysUntilReset ?? 3) * 86_400_000;
  const out: IdleQuotaAlert[] = [];

  for (const p of providers) {
    if (p.tier !== 'subscription' || !p.weekly?.resetsAt) continue;
    const msLeft = p.weekly.resetsAt - now;
    if (p.weekly.remainingPct < minRemaining || msLeft <= 0 || msLeft > maxMs) continue;
    const id = `${p.id}:${p.weekly.id}:${Math.floor(p.weekly.resetsAt / 3_600_000)}`;
    if (opts?.dismissedIds?.has(id)) continue;
    const resetsIn = formatDurationUntil(p.weekly.resetsAt, now, 'reset');
    out.push({
      id,
      providerId: p.id,
      providerLabel: p.label,
      windowId: p.weekly.id,
      remainingPct: p.weekly.remainingPct,
      resetsAt: p.weekly.resetsAt,
      resetsIn,
      message: `${p.label} weekly: ${p.weekly.remainingPct}% left, resets in ${resetsIn} — put agents to work`,
    });
  }
  return out;
}

export async function buildUsageOverview(opts: {
  readings: UsageReading[];
  modelsByCli: Record<string, CliModelsDiscoveryResult>;
  clis: CliEntry[];
  license?: { tier?: string; email?: string; expiresAt?: number | null };
  accountReader?: (cliId: string) => Promise<AccountInfo>;
  dismissedAlertIds?: ReadonlySet<string>;
  now?: number;
}): Promise<UsageOverview> {
  const now = opts.now ?? Date.now();
  const readAccount = opts.accountReader ?? readCliAccountInfo;
  const readingBySource = new Map(opts.readings.map((r) => [r.source, r]));
  const cliById = new Map<string, CliEntry>(
    opts.clis.filter((c) => c.kind === 'agent').map((c) => [c.id as string, c])
  );

  const ids = new Set<string>([...cliById.keys(), ...readingBySource.keys()]);
  const providers: ProviderUsageOverview[] = [];

  for (const id of ids) {
    const cli = cliById.get(id);
    const reading = readingBySource.get(id);
    if (!cli && !reading) continue;

    const acc = cli ? await readAccount(id).catch(() => ({}) as AccountInfo) : {};
    const windows = (reading?.windows ?? []).map((w) => summarizeWindow(w, now));
    const hasGemini = windows.some((w) => w.group && /^gemini$/i.test(w.group));
    const primaryWindows = hasGemini ? windows.filter((w) => w.group && /^gemini$/i.test(w.group)) : windows;
    const hourly =
      primaryWindows.find((w) => w.id === 'fiveHour' || /5-?hour|\bhour\b/i.test(w.label)) ??
      windows.find((w) => w.id === 'fiveHour' || /5-?hour|\bhour\b/i.test(w.label));
    const weekly =
      primaryWindows.find((w) => w.id === 'sevenDay' || /week/i.test(w.label)) ??
      windows.find((w) => w.id === 'sevenDay' || /week/i.test(w.label));

    const rawModels = (opts.modelsByCli[id]?.models ?? []).map((m) => m.id);
    let models = rawModels;
    let effort = cli ? effortLevelsForCli(cli) : { supported: false, levels: [] };
    let modelEfforts: Record<string, string[]> | undefined;

    if (!effort.supported && rawModels.length > 0) {
      const extracted = extractModelEffortMap(rawModels);
      if (extracted.effortLevels.length > 0) {
        models = extracted.baseModels;
        effort = { supported: true, levels: extracted.effortLevels };
        modelEfforts = extracted.modelEfforts;
      }
    }

    const tier: UsageTier = reading?.tier ?? acc.tier ?? 'subscription';

    providers.push({
      id,
      label: reading?.label ?? cli?.label ?? id,
      tier,
      ...(acc.plan ? { plan: acc.plan } : {}),
      ...(acc.email ? { email: acc.email } : {}),
      ...(acc.expiresAt !== undefined ? { subscriptionExpiresAt: acc.expiresAt } : {}),
      ...(acc.tokenExpiresAt !== undefined ? { tokenExpiresAt: acc.tokenExpiresAt } : {}),
      models,
      ...(modelEfforts ? { modelEfforts } : {}),
      effort,
      ...(hourly ? { hourly } : {}),
      ...(weekly ? { weekly } : {}),
      windows,
      ...(reading?.benchedUntil ? { benchedUntil: reading.benchedUntil } : {}),
      ...(reading?.note ? { note: reading.note } : {}),
    });
  }

  const idleQuotaAlerts = detectIdleQuotaAlerts(providers, {
    now,
    dismissedIds: opts.dismissedAlertIds,
  });

  return {
    generatedAt: now,
    license: {
      tier: opts.license?.tier ?? 'free',
      ...(opts.license?.email ? { email: opts.license.email } : {}),
      ...(opts.license?.expiresAt !== undefined ? { expiresAt: opts.license.expiresAt } : {}),
    },
    idleQuotaAlerts,
    providers,
  };
}

export function formatUsageOverviewText(overview: UsageOverview): string {
  const lines: string[] = [];
  const licExp = overview.license.expiresAt
    ? ` (expires ${new Date(overview.license.expiresAt).toISOString().slice(0, 10)}, ${formatDurationUntil(overview.license.expiresAt, overview.generatedAt, 'expiry')})`
    : '';
  const licEmail = overview.license.email ? ` · ${overview.license.email}` : '';
  lines.push(`ConclaveHub License: ${overview.license.tier}${licEmail}${licExp}`);
  if (overview.idleQuotaAlerts.length > 0) {
    lines.push('');
    lines.push('Idle Quota Alerts:');
    for (const a of overview.idleQuotaAlerts) {
      lines.push(`  ! ${a.message}`);
    }
  }
  lines.push('');

  for (const p of overview.providers) {
    const planText = p.plan ? `${p.tier} (${p.plan})` : p.tier;
    const emailText = p.email ? ` · ${p.email}` : '';
    let expText = '';
    if (p.subscriptionExpiresAt) {
      const dateStr = new Date(p.subscriptionExpiresAt).toISOString().slice(0, 10);
      expText =
        p.subscriptionExpiresAt <= overview.generatedAt
          ? ` · expires ${dateStr} (stale/expired — run CLI to refresh)`
          : ` · expires ${dateStr} (${formatDurationUntil(p.subscriptionExpiresAt, overview.generatedAt, 'expiry')})`;
    }
    lines.push(`[${p.label}] ${planText}${emailText}${expText}`);

    if (p.hourly) {
      const rst = p.hourly.resetsIn ? ` (resets in ${p.hourly.resetsIn})` : '';
      lines.push(`  Hourly (5h):  ${p.hourly.usedPct}% used · ${p.hourly.remainingPct}% left${rst}`);
    }
    if (p.weekly) {
      const rst = p.weekly.resetsIn ? ` (resets in ${p.weekly.resetsIn})` : '';
      lines.push(`  Weekly (7d):  ${p.weekly.usedPct}% used · ${p.weekly.remainingPct}% left${rst}`);
    }
    if (!p.hourly && !p.weekly && p.windows.length > 0) {
      for (const w of p.windows) {
        const rst = w.resetsIn ? ` (resets in ${w.resetsIn})` : '';
        lines.push(`  ${w.label}: ${w.usedPct}% used · ${w.remainingPct}% left${rst}`);
      }
    }
    if (p.effort.supported) {
      lines.push(`  Effort:       ${p.effort.levels.join(', ')}`);
    } else {
      lines.push('  Effort:       not supported');
    }
    if (p.models.length > 0) {
      const shown = p.models.slice(0, 8).join(', ');
      const extra = p.models.length > 8 ? ` (+${p.models.length - 8} more)` : '';
      lines.push(`  Models (${p.models.length}):  ${shown}${extra}`);
    } else {
      lines.push('  Models:       (none discovered)');
    }
    if (p.note) lines.push(`  Note:         ${p.note}`);
  }
  return lines.join('\n');
}
