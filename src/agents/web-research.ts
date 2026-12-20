/**
 * @fileoverview Lightweight web search and egress-safe URL fetcher for Lead/Worker research grounding (Layer #9).
 * Returns clean text/markdown with bounded per-session query budgets so weak models can verify APIs and docs
 * without spinning up a full headless Chromium browser.
 */
import { AgentStoreError } from './agent-store.js';
import { recordSopViolation } from './sop-telemetry.js';
import { blockedWebviewHostReason } from '../web/webview-egress-policy.js';

export const DEFAULT_RESEARCH_BUDGET = 5;

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface FetchResult {
  url: string;
  title: string;
  status: number;
  content: string;
}

const sessionBudgets = new Map<string, number>();

export function checkResearchBudget(sessionKey: string, maxQueries = DEFAULT_RESEARCH_BUDGET): { remaining: number } {
  const used = sessionBudgets.get(sessionKey) ?? 0;
  if (used >= maxQueries) {
    recordSopViolation({
      code: 'RESEARCH_BUDGET_EXCEEDED',
      stage: 'researching',
      detail: `Session ${sessionKey} exceeded ${maxQueries} queries`,
    });
    throw new AgentStoreError(
      `[RESEARCH_BUDGET_EXCEEDED] Session research limit (${maxQueries} queries) reached. Synthesize findings and proceed to planning.`,
      'refused'
    );
  }
  const next = used + 1;
  sessionBudgets.set(sessionKey, next);
  return { remaining: Math.max(0, maxQueries - next) };
}

export function resetResearchBudgetsForTests(): void {
  sessionBudgets.clear();
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ');
}

export function htmlToCleanText(html: string): { title: string; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, '').trim()) : '';

  const stripped = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr|br|section|article|blockquote|pre)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  const text = decodeHtmlEntities(stripped)
    .replace(/[ \t\r]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { title, text };
}

function validateResearchUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new AgentStoreError(`Invalid URL "${rawUrl}"`, 'invalid');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AgentStoreError('Only http(s) URLs are allowed in web_fetch', 'invalid');
  }
  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0') {
    throw new AgentStoreError(
      `web_fetch blocked by egress policy: loopback host "${host}" is not allowed`,
      'forbidden'
    );
  }
  const blocked = blockedWebviewHostReason(host);
  if (blocked) {
    throw new AgentStoreError(`web_fetch blocked by egress policy: ${blocked}`, 'forbidden');
  }
  return parsed;
}

export async function webFetchMarkdown(
  url: string,
  opts?: { maxChars?: number; timeoutMs?: number; fetchFn?: typeof fetch }
): Promise<FetchResult> {
  const parsed = validateResearchUrl(url);
  const maxChars = Math.min(Math.max(opts?.maxChars ?? 12_000, 200), 40_000);
  const doFetch = opts?.fetchFn ?? fetch;

  const res = await doFetch(parsed.toString(), {
    headers: {
      Accept: 'text/markdown, text/plain, text/html;q=0.9',
      'User-Agent': 'ConclaveHub-Research/1.0',
    },
    signal: AbortSignal.timeout(opts?.timeoutMs ?? 15_000),
  });

  const contentType = res.headers.get('content-type') ?? '';
  const raw = await res.text();
  let title = '';
  let content = raw;
  if (contentType.includes('text/html') || (!contentType && /<html\b/i.test(raw))) {
    const cleaned = htmlToCleanText(raw);
    title = cleaned.title;
    content = cleaned.text;
  }

  return {
    url: res.url || parsed.toString(),
    title,
    status: res.status,
    content: content.slice(0, maxChars),
  };
}

function parseDuckDuckGoHtml(html: string, limit: number): SearchResult[] {
  const results: SearchResult[] = [];
  const linkRe = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe = /<(?:a|div)[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div)>/gi;
  const links: Array<{ url: string; title: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(html)) !== null && links.length < limit) {
    let href = decodeHtmlEntities(m[1]);
    const uddg = /[?&]uddg=([^&]+)/.exec(href);
    if (uddg) {
      try {
        href = decodeURIComponent(uddg[1]);
      } catch {
        /* keep raw href */
      }
    }
    const title = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, '').trim());
    if (href && title) links.push({ url: href, title });
  }
  const snippets: string[] = [];
  while ((m = snippetRe.exec(html)) !== null && snippets.length < limit) {
    snippets.push(decodeHtmlEntities(m[1].replace(/<[^>]+>/g, '').trim()));
  }
  for (let i = 0; i < links.length; i++) {
    results.push({ ...links[i], snippet: snippets[i] ?? '' });
  }
  return results;
}

export async function webSearch(
  query: string,
  opts?: { maxResults?: number; sessionKey?: string; maxQueries?: number; fetchFn?: typeof fetch }
): Promise<{ provider: string; results: SearchResult[]; remainingBudget?: number }> {
  const q = query.trim();
  if (!q) throw new AgentStoreError('Search query cannot be empty', 'invalid');
  let remainingBudget: number | undefined;
  if (opts?.sessionKey) {
    remainingBudget = checkResearchBudget(opts.sessionKey, opts.maxQueries).remaining;
  }

  const limit = Math.min(Math.max(opts?.maxResults ?? 5, 1), 10);
  const doFetch = opts?.fetchFn ?? fetch;

  const searxBase = process.env.CONCLAVEHUB_SEARXNG_URL?.trim().replace(/\/+$/, '');
  if (searxBase) {
    const res = await doFetch(`${searxBase}/search?q=${encodeURIComponent(q)}&format=json`, {
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await res.json()) as { results?: Array<{ title?: string; url?: string; content?: string }> };
    const results = (data.results ?? []).slice(0, limit).map((r) => ({
      title: String(r.title ?? ''),
      url: String(r.url ?? ''),
      snippet: String(r.content ?? ''),
    }));
    return { provider: 'searxng', results, ...(remainingBudget !== undefined ? { remainingBudget } : {}) };
  }

  const braveKey = process.env.BRAVE_SEARCH_API_KEY?.trim();
  if (braveKey) {
    const res = await doFetch(
      `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(q)}&count=${limit}`,
      {
        headers: { 'X-Subscription-Token': braveKey, Accept: 'application/json' },
        signal: AbortSignal.timeout(15_000),
      }
    );
    const data = (await res.json()) as {
      web?: { results?: Array<{ title?: string; url?: string; description?: string }> };
    };
    const results = (data.web?.results ?? []).slice(0, limit).map((r) => ({
      title: String(r.title ?? ''),
      url: String(r.url ?? ''),
      snippet: String(r.description ?? ''),
    }));
    return { provider: 'brave', results, ...(remainingBudget !== undefined ? { remainingBudget } : {}) };
  }

  const res = await doFetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`, {
    headers: { 'User-Agent': 'ConclaveHub-Research/1.0' },
    signal: AbortSignal.timeout(15_000),
  });
  const html = await res.text();
  return {
    provider: 'duckduckgo',
    results: parseDuckDuckGoHtml(html, limit),
    ...(remainingBudget !== undefined ? { remainingBudget } : {}),
  };
}
