import { describe, it, expect } from 'vitest';
import {
  buildUsageOverview,
  detectIdleQuotaAlerts,
  extractModelEffortMap,
  formatDurationUntil,
  formatUsageOverviewText,
  parseJwtPayloadUnsafe,
} from '../src/agents/usage-overview.js';
import { getCli, listClis } from '../src/config/cli-registry/registry.js';
import { compileVersionRegex } from '../src/config/cli-registry/patterns.js';
import { blockedSignalAvailable } from '../src/web/session-wait-registry.js';

function makeFakeJwt(payload: Record<string, unknown>): string {
  const b64 = (obj: Record<string, unknown>) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64(payload)}.sig`;
}

describe('usage-overview', () => {
  it('parseJwtPayloadUnsafe decodes email, plan, and expiry cleanly without throwing on invalid input', () => {
    const token = makeFakeJwt({
      email: 'dev@mentari.studio',
      'https://api.openai.com/auth': {
        chatgpt_plan_type: 'pro',
        chatgpt_subscription_active_until: '2027-01-15T00:00:00Z',
      },
    });
    const decoded = parseJwtPayloadUnsafe(token);
    expect(decoded?.email).toBe('dev@mentari.studio');
    expect((decoded?.['https://api.openai.com/auth'] as Record<string, unknown>)?.chatgpt_plan_type).toBe('pro');
    expect(parseJwtPayloadUnsafe('not-a-jwt')).toBeNull();
    expect(parseJwtPayloadUnsafe('a.!!!.c')).toBeNull();
  });

  it('formatDurationUntil formats minutes, hours, days, imminent resets, and expired dates', () => {
    const now = 1_700_000_000_000;
    expect(formatDurationUntil(now + 30_000, now)).toBe('resetting soon');
    expect(formatDurationUntil(now - 5_000, now, 'expiry')).toBe('expired');
    expect(formatDurationUntil(now + 45 * 60_000, now)).toBe('45m');
    expect(formatDurationUntil(now + (2 * 60 + 15) * 60_000, now)).toBe('2h 15m');
    expect(formatDurationUntil(now + (3 * 24 * 60 + 4 * 60) * 60_000, now)).toBe('3d 4h');
  });

  it('extractModelEffortMap groups suffixed Antigravity model names into base models and effort levels', () => {
    const mapped = extractModelEffortMap([
      'gemini-4-neon-high',
      'gemini-4-neon-xhigh',
      'gemini-4-neon-medium',
      'gemini-4-neon-low',
      'gemini-4-carbon-medium',
      'claude-sonnet-4-6',
    ]);
    expect(mapped.baseModels).toEqual(['gemini-4-neon', 'gemini-4-carbon', 'claude-sonnet-4-6']);
    expect(mapped.effortLevels).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(mapped.modelEfforts['gemini-4-neon']).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(mapped.modelEfforts['gemini-4-carbon']).toEqual(['medium']);
  });

  it('buildUsageOverview and formatUsageOverviewText combine models, effort, hourly/weekly windows, plan, expiry, and email', async () => {
    const now = Date.parse('2026-12-20T12:00:00Z');
    const clis = listClis().filter((c) => c.id === 'claude' || c.id === 'codex');
    const overview = await buildUsageOverview({
      now,
      clis,
      license: { tier: 'pro', email: 'owner@conclavehub.com', expiresAt: Date.parse('2027-06-01T00:00:00Z') },
      readings: [
        {
          source: 'claude',
          label: 'Claude Code',
          tier: 'subscription',
          remainingPct: 72,
          resetsAt: now + 3 * 3600_000,
          at: now,
          windows: [
            { id: 'fiveHour', label: '5-hour', remainingPct: 72, resetsAt: now + 3 * 3600_000 },
            { id: 'sevenDay', label: 'Weekly', remainingPct: 85, resetsAt: now + 5 * 86400_000 },
          ],
        },
        {
          source: 'openrouter',
          label: 'OpenRouter Free',
          tier: 'free',
          remainingPct: 90,
          at: now,
          note: '45/50 daily requests left',
        },
      ],
      modelsByCli: {
        claude: {
          cliId: 'claude',
          source: 'catalog',
          discoveredAt: now,
          models: [
            { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6' },
            { id: 'claude-opus-4-6', label: 'Opus 4.6' },
          ],
        },
        codex: {
          cliId: 'codex',
          source: 'catalog',
          discoveredAt: now,
          models: [{ id: 'gpt-5.4', label: 'GPT-5.4' }],
        },
      },
      accountReader: async (id) => {
        if (id === 'claude') {
          return {
            email: 'claude-user@mentari.studio',
            plan: 'max',
            tier: 'subscription',
            expiresAt: Date.parse('2027-02-01T00:00:00Z'),
          };
        }
        return { email: 'codex-user@mentari.studio', plan: 'plus', tier: 'subscription' };
      },
    });

    const claude = overview.providers.find((p) => p.id === 'claude')!;
    expect(claude.email).toBe('claude-user@mentari.studio');
    expect(claude.plan).toBe('max');
    expect(claude.hourly?.usedPct).toBe(28);
    expect(claude.hourly?.resetsIn).toBe('3h');
    expect(claude.weekly?.usedPct).toBe(15);
    expect(claude.weekly?.resetsIn).toBe('5d');
    expect(claude.effort).toEqual({ supported: true, levels: ['low', 'medium', 'high', 'max'] });
    expect(claude.models).toEqual(['claude-sonnet-4-6', 'claude-opus-4-6']);

    const codex = overview.providers.find((p) => p.id === 'codex')!;
    expect(codex.effort.levels).toContain('xhigh');
    expect(codex.email).toBe('codex-user@mentari.studio');

    const text = formatUsageOverviewText(overview);
    expect(text).toContain('ConclaveHub License: pro · owner@conclavehub.com');
    expect(text).toContain('claude-user@mentari.studio');
    expect(text).toContain('Hourly (5h):  28% used · 72% left (resets in 3h)');
    expect(text).toContain('Weekly (7d):  15% used · 85% left (resets in 5d)');
    expect(text).toContain('Effort:       low, medium, high, max');
    expect(text).toContain('claude-sonnet-4-6, claude-opus-4-6');
    expect(text).toContain('[OpenRouter Free] free');
  });

  it('antigravity declares blockedLine and blockedSignalAvailable is true', () => {
    expect(blockedSignalAvailable('antigravity')).toBe(true);
    const agy = getCli('antigravity')!;
    const blockedSrc = agy.capabilities.workDetect?.blockedLine;
    expect(blockedSrc).toBeTruthy();
    expect(blockedSrc!.length).toBeLessThanOrEqual(200);
    const re = compileVersionRegex(blockedSrc!)!;
    expect(re).not.toBeNull();
    expect(re.test('Run this command?\n› 1. Yes, allow once\n  2. Deny')).toBe(true);
    expect(re.test('? for shortcuts\n> ')).toBe(false);
  });

  it('detectIdleQuotaAlerts triggers when weekly >= 40% left and resets <= 3d, and respects dismissedIds', () => {
    const now = Date.parse('2026-12-20T12:00:00Z');
    const providers = [
      {
        id: 'codex',
        label: 'Codex',
        tier: 'subscription' as const,
        models: [],
        effort: { supported: true, levels: ['high'] },
        windows: [],
        weekly: {
          id: 'sevenDay',
          label: 'Weekly',
          usedPct: 38,
          remainingPct: 62,
          resetsAt: now + 2 * 86_400_000,
          resetsIn: '2d',
        },
      },
      {
        id: 'claude',
        label: 'Claude Code',
        tier: 'subscription' as const,
        models: [],
        effort: { supported: true, levels: ['high'] },
        windows: [],
        weekly: {
          id: 'sevenDay',
          label: 'Weekly',
          usedPct: 90,
          remainingPct: 10,
          resetsAt: now + 1 * 86_400_000,
          resetsIn: '1d',
        },
      },
      {
        id: 'gemini',
        label: 'Gemini',
        tier: 'subscription' as const,
        models: [],
        effort: { supported: false, levels: [] },
        windows: [],
        weekly: {
          id: 'sevenDay',
          label: 'Weekly',
          usedPct: 10,
          remainingPct: 90,
          resetsAt: now + 5 * 86_400_000,
          resetsIn: '5d',
        },
      },
    ];

    const alerts = detectIdleQuotaAlerts(providers, { now });
    expect(alerts).toHaveLength(1);
    expect(alerts[0].providerId).toBe('codex');
    expect(alerts[0].message).toContain('Codex weekly: 62% left, resets in 2d');

    const afterDismiss = detectIdleQuotaAlerts(providers, {
      now,
      dismissedIds: new Set([alerts[0].id]),
    });
    expect(afterDismiss).toHaveLength(0);
  });
});
