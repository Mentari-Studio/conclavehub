import { describe, expect, it } from 'vitest';
import {
  createUsageMonitor,
  isLocalEndpointUrl,
  parseGroqRateLimitHeaders,
  parseGroqResetMs,
  parseOpenRouterKey,
  parseUsageScreenWindows,
} from '../src/agents/usage-monitor.js';

describe('usage-monitor: Model Providers (API, Free, Local)', () => {
  it('detects local vs remote endpoint URLs', () => {
    expect(isLocalEndpointUrl('http://localhost:11434/v1')).toBe(true);
    expect(isLocalEndpointUrl('http://127.0.0.1:1234/v1')).toBe(true);
    expect(isLocalEndpointUrl('http://192.168.1.50:8000/v1')).toBe(true);
    expect(isLocalEndpointUrl('http://10.0.0.5:11434/v1')).toBe(true);
    expect(isLocalEndpointUrl('https://api.openai.com/v1')).toBe(false);
    expect(isLocalEndpointUrl('https://openrouter.ai/api/v1')).toBe(false);
  });

  it('parses both free daily requests and paid USD limits from OpenRouter key API', () => {
    expect(parseOpenRouterKey({ data: { free_model_daily_requests: { used: 10, limit: 50, remaining: 40 } } })).toEqual(
      {
        remainingPct: 80,
        note: '40/50 free requests today',
      }
    );

    expect(parseOpenRouterKey({ data: { limit: 10, limit_remaining: 4.5, usage: 5.5 } })).toEqual({
      remainingPct: 45,
      note: '$4.50 / $10.00 left',
    });

    expect(parseOpenRouterKey({ data: { is_free_tier: false, usage: 1.25 } })).toEqual({
      remainingPct: 100,
      note: '$1.25 spent · unlimited',
    });
  });

  it('classifies custom endpoints into api, free, and local tiers with status notes', async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('openrouter.ai/api/v1/key')) {
        return new Response(JSON.stringify({ data: { limit: 20, limit_remaining: 10 } }), { status: 200 });
      }
      if (url.includes('127.0.0.1:11434')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      if (url.includes('integrate.api.nvidia.com')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    };

    const monitor = createUsageMonitor({
      planUsage: () => null,
      endpoints: async () => [
        { id: 'or-paid', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'sk-or-1' },
        { id: 'nvidia', label: 'NVIDIA NIM', baseUrl: 'https://integrate.api.nvidia.com/v1', apiKey: 'nvapi-1' },
        { id: 'custom-api', label: 'Custom OpenAI', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-1' },
        { id: 'ollama', label: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1' },
      ],
      clisInUse: async () => [],
      probeUsageScreen: async () => null,
      fetch: mockFetch,
      onChange: () => {},
      now: () => 1234,
    });

    const readings = await monitor.refresh();
    const byId = new Map(readings.map((r) => [r.source, r]));

    expect(byId.get('or-paid')).toMatchObject({ tier: 'api', remainingPct: 50, note: '$10.00 / $20.00 left' });
    expect(byId.get('or-paid')?.windows?.[0]).toMatchObject({ id: 'credit', remainingPct: 50 });
    expect(byId.get('nvidia')).toMatchObject({
      tier: 'free',
      note: 'Quota not exposed by API — auto-rotates on 429',
    });
    expect(byId.get('custom-api')).toMatchObject({ tier: 'api', remainingPct: 100, note: 'ready' });
    expect(byId.get('ollama')).toMatchObject({ tier: 'local', remainingPct: 100, note: 'running' });
  });

  it('parses Groq x-ratelimit-* headers and probes Groq at most once per 5 minutes', async () => {
    expect(parseGroqResetMs('2m59.5s')).toBe(179_500);
    expect(parseGroqResetMs('1h2m3s')).toBe(3_723_000);

    const headers = new Headers({
      'x-ratelimit-limit-requests': '14400',
      'x-ratelimit-remaining-requests': '7200',
      'x-ratelimit-reset-requests': '12h0m0s',
      'x-ratelimit-limit-tokens': '6000',
      'x-ratelimit-remaining-tokens': '3000',
      'x-ratelimit-reset-tokens': '30s',
    });
    const parsed = parseGroqRateLimitHeaders(headers, 10_000);
    expect(parsed.remainingPct).toBe(50);
    expect(parsed.windows).toHaveLength(2);
    expect(parsed.note).toBe('7200/14400 req · 3000/6000 tok/min');

    let groqCalls = 0;
    let clock = 100_000;
    const monitor = createUsageMonitor({
      planUsage: () => null,
      endpoints: async () => [
        { id: 'groq', label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', apiKey: 'gsk_test' },
      ],
      clisInUse: async () => [],
      probeUsageScreen: async () => null,
      fetch: async () => {
        groqCalls += 1;
        return new Response(JSON.stringify({ choices: [] }), { status: 200, headers });
      },
      onChange: () => {},
      now: () => clock,
    });

    const r1 = await monitor.refresh();
    expect(groqCalls).toBe(1);
    expect(r1[0]).toMatchObject({ source: 'groq', tier: 'free', remainingPct: 50 });

    clock += 60_000; // within 5 min cooldown -> uses cached reading
    await monitor.refresh();
    expect(groqCalls).toBe(1);
  });

  it('parses resetsAt from Antigravity /usage screen output', () => {
    const nowMs = 1_700_000_000_000;
    const screen = [
      'GEMINI MODELS',
      'Weekly Limit Remaining',
      '[█████████░] 90%',
      'Resets in 3d 4h',
      'Five Hour Limit Remaining',
      '[████████░░] 80%',
      'Resets in 2h 15m',
    ].join('\n');
    const parsed = parseUsageScreenWindows(screen, nowMs);
    expect(parsed.remainingPct).toBe(80);
    expect(parsed.resetsAt).toBe(nowMs + (3 * 86_400 + 4 * 3_600) * 1000);
    expect(parsed.windows[0]?.resetsAt).toBe(nowMs + (3 * 86_400 + 4 * 3_600) * 1000);
    expect(parsed.windows[1]?.resetsAt).toBe(nowMs + (2 * 3_600 + 15 * 60) * 1000);
  });
});
