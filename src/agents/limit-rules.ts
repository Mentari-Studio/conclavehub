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
 * `harness` (the CLI itself), `provider` (connection), `truncated` and `empty` may be a one-off, so the same model is
 * started once more first; the others go straight to the next entry of the priority list.
 */
export type FailureKind =
  | 'usage'
  | 'billing'
  | 'login'
  | 'harness'
  | 'provider'
  | 'model'
  | 'context'
  | 'request'
  | 'refused'
  | 'truncated'
  | 'empty'
  | 'unknown';

export const FAILURE_LABEL: Record<FailureKind, string> = {
  usage: 'usage limit',
  billing: 'out of credit',
  login: 'login refused',
  harness: 'CLI problem',
  provider: 'provider connection',
  model: 'model unavailable',
  context: 'conversation too long',
  request: 'request not accepted',
  refused: 'model declined to answer',
  truncated: 'answer cut off',
  empty: 'empty answer',
  unknown: 'no answer',
};

const ONE_OFF = new Set<FailureKind | undefined>(['harness', 'provider', 'truncated', 'empty']);
export const worthRestart = (v: { kind?: FailureKind }) => ONE_OFF.has(v.kind);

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
  { text: 'context length', kind: 'context', requestScoped: true },
  { text: 'context window', kind: 'context', requestScoped: true },
  { text: 'prompt is too long', kind: 'context', requestScoped: true },
  { text: 'maximum context', kind: 'context', requestScoped: true },
  { text: 'context limit', kind: 'context', requestScoped: true },
  // The source.
  { text: 'invalid api key', kind: 'login', cooldownMs: 30 * MIN },
  { text: 'no credentials', kind: 'login', cooldownMs: 30 * MIN },
  // Waiting does not refill a balance: a fixed rest, and the user hears that it needs a top-up.
  { text: 'insufficient credit', kind: 'billing', cooldownMs: 60 * MIN },
  { text: 'credit balance is too low', kind: 'billing', cooldownMs: 60 * MIN },
  { text: 'out of credits', kind: 'billing', cooldownMs: 60 * MIN },
  { text: 'free usage exceeded', backoff: true },
  { text: 'usage limit', backoff: true },
  { text: 'rate limit', backoff: true },
  { text: 'rate_limit_exceeded', backoff: true },
  { text: 'tokens per minute', backoff: true },
  { text: 'requests per minute', backoff: true },
  { text: 'too many requests', backoff: true },
  { text: 'quota exceeded', backoff: true },
  { text: 'quota exhausted', backoff: true },
  { text: 'quota reached', backoff: true },
  { text: 'out of requests', backoff: true },
  { text: 'limit reached', backoff: true },
  { text: "you've hit your", backoff: true },
  { text: 'try again in', backoff: true },
  { text: 'try again at', backoff: true },
  { text: 'overloaded', kind: 'provider', backoff: true },
  { text: 'at capacity', kind: 'provider', backoff: true },
];

/** Never a bare number: "429 tests passed" and "app.ts:429" are ordinary work. */
const HTTP_429_RE = /(?:http|status|error|code)\b[:=\s("]*429\b|\b429\b[\s:({"-]*(?:too many|rate|quota|resource|\{)/i;

const UNIT_MS: Record<string, number> = { d: 24 * 60 * MIN, h: 60 * MIN, m: MIN, s: 1000 };
const DURATION = String.raw`\d+ ?(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])`;
const RESET_IN_RE = new RegExp(
  String.raw`(?:retrying|try again|resets?) (?:in|after) (${DURATION}(?:,? ?(?:and )?${DURATION})*)`,
  'i'
);
const RESET_AT_RE =
  /(?:try again|resets?) at (?:([a-z]{3}) (\d{1,2})(?:st|nd|rd|th)?,? (\d{4}),? )?(\d{1,2}):(\d\d) ?([ap]m)?/i;
const MAX_RESET_MS = 8 * 24 * 60 * MIN;

/**
 * Pure: how long until the limit resets, when the message says so ("Resets in 1h56m", "try again at 5:02 PM",
 * "try again at Dec 29th, 2026 5:02 PM"). Undefined under a minute, in the past, or when nothing says it.
 * shortcut: a clock time is read in this machine's time zone; pass the session's zone once remote hosts differ.
 */
export function resetWaitMs(text: string, now: number): number | undefined {
  const flat = text.replace(/[\s\u2500-\u259F]+/g, ' ');
  const span = RESET_IN_RE.exec(flat)?.[1];
  let wait = 0;
  if (span) {
    for (const [, n, unit] of span.matchAll(/(\d+) ?([dhms])/gi)) wait += Number(n) * UNIT_MS[unit.toLowerCase()];
  } else {
    const at = RESET_AT_RE.exec(flat);
    if (!at) return undefined;
    const [, month, day, year, hour, minute, half] = at;
    const date = month ? new Date(`${month} ${day}, ${year}`) : new Date(now);
    date.setHours(half ? (Number(hour) % 12) + (/p/i.test(half) ? 12 : 0) : Number(hour), Number(minute), 0, 0);
    wait = date.getTime() - now;
  }
  return wait >= MIN && wait <= MAX_RESET_MS ? wait : undefined;
}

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
export function classifyLimit(text: string, now = Date.now()): LimitVerdict | null {
  // Normalize smart/curly apostrophes (e.g. Codex prints "You’ve hit your usage limit")
  // so ASCII rule strings match reliably across terminal TUIs.
  const normalized = stripOwnFailoverNotices(text).replace(/[\u2018\u2019]/g, "'");
  const lower = normalized.toLowerCase();
  for (const r of LIMIT_RULES) {
    const at = lower.indexOf(r.text);
    if (at < 0) continue;
    const { text: _t, ...rest } = r;
    const kind = r.kind ?? (r.modelScoped && !r.backoff ? 'model' : 'usage');
    const reason = normalized.slice(at, at + 120).split(/\n| {3,}/)[0];
    // The message often says when it is over: that is how long the source is out.
    const wait = r.backoff ? resetWaitMs(normalized.slice(at, at + 400), now) : undefined;
    if (wait) return { ...rest, reason, kind, backoff: undefined, cooldownMs: wait };
    return { reason, ...rest, kind };
  }
  const m429 = HTTP_429_RE.exec(normalized);
  if (m429) {
    return { reason: normalized.slice(m429.index, m429.index + 120).split('\n')[0], backoff: true, kind: 'usage' };
  }
  return null;
}

/**
 * What a provider or CLI says about one answer. Read only from a reported error or the screen of an agent that already
 * failed to answer: an agent at work may be writing these very words.
 */
const ANSWER_RULES: [RegExp, FailureKind][] = [
  [
    /invalid_grant|refresh_token_(?:reused|expired|invalidated)|refresh token (?:was|has)[^\n]{0,30}(?:used|expired|revoked)/i,
    'login',
  ],
  [
    /content_filter|prohibited_content|content management policy|stop_reason\W{1,4}refusal|violates? (?:our|the) (?:usage|content) polic/i,
    'refused',
  ],
  [/max_output_tokens|output token maximum|finish_reason\W{1,4}length/i, 'truncated'],
  [/payment required|requires more credits/i, 'billing'],
];

function classifyAnswer(text: string): LimitVerdict | null {
  for (const [re, kind] of ANSWER_RULES) {
    const m = re.exec(text);
    if (!m) continue;
    const said = text.slice(m.index, m.index + 120).split('\n')[0];
    if (kind === 'login')
      return { kind, reason: `it has to log in again: ${said}`, cooldownMs: 30 * MIN, modelScoped: true };
    if (kind === 'billing') return { kind, reason: said, cooldownMs: 60 * MIN };
    return { kind, reason: said, cooldownMs: 5 * MIN, requestScoped: true };
  }
  return null;
}

/** The CLI ended its turn and said nothing at all. */
export const EMPTY_ANSWER: LimitVerdict = {
  kind: 'empty',
  reason: 'it ended its turn without a word',
  cooldownMs: 5 * MIN,
  requestScoped: true,
};

/**
 * Pure: what a failed provider call means, from its HTTP status. Every status has an answer, and so does an error
 * without one: a failure nobody has seen before still moves the work to the next model.
 */
export function classifyReported(status: number | undefined, message: string): LimitVerdict {
  const said = message.replace(/\s+/g, ' ').trim().slice(0, 160);
  const reason = [status && `HTTP ${status}`, said].filter(Boolean).join(': ') || 'the provider gave no reason';
  // Wording that says more than the status does: which model, how long, a full context.
  const known = classifyLimit(message) ?? classifyAnswer(message);
  if (known) return { ...known, reason: known.kind === 'login' ? known.reason : reason };
  // "Provider returned error" of a gateway is about the one model behind it.
  if (status === 429) return { kind: 'usage', reason, backoff: true, modelScoped: true };
  if (status === 402) return { kind: 'billing', reason, cooldownMs: 60 * MIN };
  if (status === 401 || status === 403 || status === 407)
    return { kind: 'login', reason, cooldownMs: 30 * MIN, modelScoped: true };
  // The model is gone, or was never open to this account: that does not change within the hour.
  if (status === 404 || status === 406 || status === 410)
    return { kind: 'model', reason, cooldownMs: 6 * 60 * MIN, modelScoped: true };
  if (status && status < 500 && status !== 408 && status !== 409 && status !== 425)
    return { kind: 'request', reason, requestScoped: true };
  return { kind: 'provider', reason, cooldownMs: 15 * MIN, modelScoped: true };
}

/** An HTTP status in an error line; a bare number is too common to count. */
const STATUS_RE = /(?:http|status|error|code)\b[^\n\d]{0,16}([45]\d\d)\b/i;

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
    /econnrefused|econnreset|etimedout|enotfound|fetch failed|network error|connection error|timed out|\b50[0234]\b|bad gateway|service unavailable|api error\b.{0,20}\bretrying|retrying in \d/i,
    'the provider did not respond',
    'provider',
  ],
];

/** ConclaveHub's own answer to a tool call (describeFailure in cli-agent.ts), or itself being away: no provider's fault. */
const OWN_ANSWER =
  /\(HTTP 4(?:00|04|13|22)\)|\bHTTP 409\b|Cannot reach ConclaveHub|\[(?:TESTS_REFUSED|CHECKS_FAILED|CHECKS_RED|MERGE_FAILED|FIX_FIRST|ASK_USER|PLAN_INVALID)\]/;

/** Pure: why an agent that should have answered did not, from its screen. */
export function diagnoseSilence(screen: string | null, exited: boolean): LimitVerdict {
  const lines = (screen ?? '')
    .split('\n')
    .map((l) => l.replace(/[\u2500-\u259F]/g, '').trim())
    .filter((l) => l && !OWN_ANSWER.test(l))
    .slice(-14);
  const said = classifyLimit(lines.join('\n')) ?? classifyAnswer(lines.join('\n'));
  if (said) return said;
  const failed = lines.find((l) => STATUS_RE.test(l));
  if (failed) return classifyReported(Number(STATUS_RE.exec(failed)![1]), failed.slice(0, 100));
  for (const [re, why, kind] of SILENCE_RULES) {
    const line = lines.find((l) => re.test(l));
    if (line) return { kind, reason: `${why} ("${line.slice(0, 100)}")`, cooldownMs: 30 * MIN, modelScoped: true };
  }
  if (exited) return { kind: 'harness', reason: 'the CLI stopped by itself', cooldownMs: 15 * MIN, modelScoped: true };
  return { kind: 'unknown', reason: 'and its screen shows no error', cooldownMs: 15 * MIN, modelScoped: true };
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
