/**
 * @fileoverview ConclaveHub limit classifier (adapted from 9router's ERROR_RULES / checkFallbackError): what a
 * worker's screen says about the CLI it runs on, and so what the auto-router does next.
 *
 * Checked top to bottom, first match wins:
 * - `modelScoped`: one model is down (an OpenRouter free model with no provider left), the endpoint is fine:
 *   bench `<source>#<model>` only, the agent's other models on that endpoint stay usable;
 * - `requestScoped`: the task itself is what this entry refused (context too long): the next entry gets it,
 *   nothing is benched;
 * - `backoff`: a rate or quota limit with no reset time: exponential bench (BACKOFF_BASE_MS, 5 min, doubling per
 *   consecutive hit up to BACKOFF_MAX_MS), reset when a task on the source succeeds;
 * - otherwise a fixed `cooldownMs`.
 */

/**
 * What failed. All of these are technical: none says anything about the quality of the agent's work.
 * `harness` (the CLI itself) and `provider` (connection) may be a one-off, so the same model is started once more
 * first; the others go straight to the next entry of the priority list.
 */
export type FailureKind = 'usage' | 'login' | 'harness' | 'provider' | 'model' | 'request' | 'unknown';

export const FAILURE_LABEL: Record<FailureKind, string> = {
  usage: 'usage limit',
  login: 'login refused',
  harness: 'CLI problem',
  provider: 'provider connection',
  model: 'model unavailable',
  request: 'request too large',
  unknown: 'no answer',
};

export const worthRestart = (v: { kind?: FailureKind }) => v.kind === 'harness' || v.kind === 'provider';

export interface LimitRule {
  text: string;
  kind?: FailureKind;
  backoff?: boolean;
  cooldownMs?: number;
  modelScoped?: boolean;
  requestScoped?: boolean;
}

export interface LimitVerdict {
  reason: string;
  kind?: FailureKind;
  backoff?: boolean;
  cooldownMs?: number;
  modelScoped?: boolean;
  requestScoped?: boolean;
}

const MIN = 60_000;
export const BACKOFF_BASE_MS = 5 * MIN;
export const BACKOFF_MAX_MS = 60 * MIN;
export const BACKOFF_MAX_LEVEL = 10;

export const LIMIT_RULES: LimitRule[] = [
  // One model, not the endpoint.
  { text: 'no endpoints found', cooldownMs: 15 * MIN, modelScoped: true },
  { text: 'rate-limited upstream', backoff: true, modelScoped: true },
  { text: 'issue with the selected model', cooldownMs: 30 * MIN, modelScoped: true },
  { text: 'model not found', cooldownMs: 30 * MIN, modelScoped: true },
  { text: 'is not a valid model', cooldownMs: 30 * MIN, modelScoped: true },
  { text: 'model is not supported', cooldownMs: 30 * MIN, modelScoped: true },
  { text: 'requested entity was not found', cooldownMs: 15 * MIN, modelScoped: true },
  { text: 'not_found (code 404)', cooldownMs: 15 * MIN, modelScoped: true },
  { text: 'degraded', cooldownMs: 15 * MIN, modelScoped: true },
  // The task, not the source.
  { text: 'context length', requestScoped: true },
  { text: 'context window', requestScoped: true },
  { text: 'prompt is too long', requestScoped: true },
  { text: 'maximum context', requestScoped: true },
  // The source.
  { text: 'invalid api key', kind: 'login', cooldownMs: 30 * MIN },
  { text: 'no credentials', kind: 'login', cooldownMs: 30 * MIN },
  { text: 'free usage exceeded', backoff: true },
  { text: 'usage limit', backoff: true },
  { text: 'rate limit', backoff: true },
  { text: 'rate_limit_exceeded', backoff: true },
  { text: 'tokens per minute', backoff: true },
  { text: 'requests per minute', backoff: true },
  { text: 'too many requests', backoff: true },
  { text: 'quota exceeded', backoff: true },
  { text: 'quota exhausted', backoff: true },
  { text: 'insufficient credit', backoff: true },
  { text: 'credit balance is too low', backoff: true },
  { text: 'out of credits', backoff: true },
  { text: 'out of requests', backoff: true },
  { text: 'limit reached', backoff: true },
  { text: "you've hit your", backoff: true },
  { text: 'try again in', backoff: true },
  { text: 'try again at', backoff: true },
  { text: 'overloaded', kind: 'provider', backoff: true },
  { text: 'at capacity', kind: 'provider', backoff: true },
];

const HTTP_429_RE = /(?:http|status|error|code)[:\s(]*429\b|\b429\b/i;

const OWN_FAILOVER_NOTICE_PATTERNS = [
  /\bhit a usage limit on\s+[`'"]?[a-z0-9._-]+[`'"]?/i,
  /\[ConclaveHub\s*[·-]\s*Automatic Quota Failover\]/i,
  /\bdid not answer on\s+.+?(?:Starting it once more|Trying the next model on the priority list)/i,
];

/** Remove ConclaveHub's own failover/status lines so channel history or resume prompts never re-trigger limit detection. */
export function stripOwnFailoverNotices(text: string): string {
  return text
    .split('\n')
    .filter((line) => !OWN_FAILOVER_NOTICE_PATTERNS.some((re) => re.test(line)))
    .join('\n');
}

/** Pure: the first rule the screen tail matches, or null. */
export function classifyLimit(text: string): LimitVerdict | null {
  // Normalize smart/curly apostrophes (e.g. Codex prints "You’ve hit your usage limit")
  // so ASCII rule strings match reliably across terminal TUIs.
  const normalized = stripOwnFailoverNotices(text).replace(/[\u2018\u2019]/g, "'");
  const lower = normalized.toLowerCase();
  for (const r of LIMIT_RULES) {
    const at = lower.indexOf(r.text);
    if (at < 0) continue;
    const { text: _t, ...rest } = r;
    const kind = r.kind ?? (r.requestScoped ? 'request' : r.modelScoped && !r.backoff ? 'model' : 'usage');
    const reason = normalized.slice(at, at + 120).split(/\n| {3,}/)[0];
    // OpenCode counts down to its next try: that is how long the source is out.
    const wait = /retrying in (?:(\d+)h ?)?(?:(\d+)m)?/i.exec(reason);
    const minutes = wait ? Number(wait[1] ?? 0) * 60 + Number(wait[2] ?? 0) : 0;
    if (r.backoff && minutes) return { ...rest, reason, kind, backoff: undefined, cooldownMs: minutes * MIN };
    return { reason, ...rest, kind };
  }
  const m429 = HTTP_429_RE.exec(normalized);
  if (m429) {
    return { reason: normalized.slice(m429.index, m429.index + 120).split('\n')[0], backoff: true, kind: 'usage' };
  }
  return null;
}

/** Checked only on an agent that already failed to answer: these words are common in ordinary work. */
const SILENCE_RULES: [RegExp, string, FailureKind][] = [
  [
    /user not found|unauthori[sz]ed|\b40[13]\b|(?:invalid|incorrect|missing)[^\n]{0,20}(?:key|token)|not logged in|please (?:log|sign) ?in|authentication/i,
    'the provider refused the login',
    'login',
  ],
  [
    /trust this|enter to confirm|press enter to continue|choose the text style/i,
    'the CLI waits at a start-up question',
    'harness',
  ],
  [
    /econnrefused|econnreset|etimedout|enotfound|fetch failed|network error|connection error|timed out|\b50[0234]\b|bad gateway|service unavailable/i,
    'the provider did not respond',
    'provider',
  ],
];

/** Pure: why an agent that should have answered did not, from its screen. */
export function diagnoseSilence(screen: string | null, exited: boolean): LimitVerdict {
  const lines = (screen ?? '')
    .split('\n')
    .map((l) => l.replace(/[\u2500-\u259F]/g, '').trim())
    .filter(Boolean)
    .slice(-14);
  const limit = classifyLimit(lines.join('\n'));
  if (limit) return limit;
  for (const [re, why, kind] of SILENCE_RULES) {
    const line = lines.find((l) => re.test(l));
    if (line) return { kind, reason: `${why} ("${line.slice(0, 100)}")`, cooldownMs: 30 * MIN, modelScoped: true };
  }
  if (exited) return { kind: 'harness', reason: 'the CLI stopped by itself', cooldownMs: 15 * MIN, modelScoped: true };
  return { kind: 'unknown', reason: 'no answer, and no error on its screen', cooldownMs: 15 * MIN, modelScoped: true };
}

/** How long a limit message must stay on the screen of an agent at work: its own code may say "quota exceeded". */
export const LIMIT_WHILE_WORKING_MS = 2 * MIN;

/** Holds a verdict back while the agent works, until the same one was there for LIMIT_WHILE_WORKING_MS. */
export function createLimitWatch() {
  const seen = new Map<string, { reason: string; since: number }>();
  return <T extends LimitVerdict>(id: string, hit: T | null, working: boolean, now: number): T | null => {
    if (!hit) {
      seen.delete(id);
      return null;
    }
    const s = seen.get(id);
    // Without the numbers: a countdown is still the same message.
    const reason = hit.reason.replace(/\d+/g, '').slice(0, 20);
    const since = s?.reason === reason ? s.since : now;
    seen.set(id, { reason, since });
    if (/retrying in/i.test(hit.reason)) return hit;
    return working && now - since < LIMIT_WHILE_WORKING_MS ? null : hit;
  };
}

/** Pure: bench length for the n-th consecutive backoff hit (n >= 1). */
export const backoffMs = (level: number) => Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, level - 1), BACKOFF_MAX_MS);

/** Bench / tried key: the source, or one model of it. */
export const benchKey = (source: string, model: string | undefined, modelScoped?: boolean) =>
  modelScoped && model ? `${source}#${model}` : source;
