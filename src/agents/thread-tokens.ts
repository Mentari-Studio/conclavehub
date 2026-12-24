/** Reported input and output tokens attributed to the thread that initiated the work. */
import { getDoc, putDoc, tx } from './conclavehub-db.js';
import type { TaskOrigin } from './task-store.js';
import type { TokenBreakdown } from '../types/live-room-activity.js';

interface Usage {
  tokens: number;
  limit: number | null;
  breakdown?: TokenBreakdown;
}

export const THREAD_TOKEN_LIMIT = 'Thread token limit reached';
const keyOf = (o: TaskOrigin) => JSON.stringify([o.workspace, o.channel, o.thread]);
const reached = ({ limit, tokens }: Usage) => limit !== null && tokens >= limit;

export function threadTokens(origin: TaskOrigin) {
  const usage = getDoc<Usage>('thread-token-usage', keyOf(origin)) ?? { tokens: 0, limit: null };
  return { ...usage, reached: reached(usage) };
}

export function setThreadTokenLimit(origin: TaskOrigin, limit: number | null) {
  return tx(() => {
    const before = threadTokens(origin);
    const { reached: wasReached, ...previous } = before;
    const usage = { ...previous, limit };
    putDoc('thread-token-usage', keyOf(origin), usage);
    return { ...usage, reached: reached(usage), crossed: !wasReached && reached(usage) };
  });
}

/** Retransmitted samples are idempotent. Some engines revise a message's usage as it streams. */
export function recordThreadTokens(
  origin: TaskOrigin,
  event: string,
  count: number,
  breakdown?: TokenBreakdown
): TaskOrigin | undefined {
  if (!Number.isSafeInteger(count) || count <= 0) return;
  if (
    breakdown &&
    (![breakdown.input, breakdown.output].every((n) => Number.isSafeInteger(n) && n >= 0) ||
      breakdown.input + breakdown.output > count)
  )
    breakdown = undefined;
  return tx(() => {
    const prior = getDoc<{ origin: TaskOrigin; count: number; breakdown?: TokenBreakdown }>(
      'thread-token-event',
      event
    );
    if (prior && (count < prior.count || (count === prior.count && (!breakdown || prior.breakdown)))) return;
    const attributed = prior?.origin ?? origin;
    const before = threadTokens(attributed);
    const usage: Usage = { tokens: before.tokens + count - (prior?.count ?? 0), limit: before.limit };
    if (before.breakdown || breakdown) {
      usage.breakdown = {
        input: (before.breakdown?.input ?? 0) - (prior?.breakdown?.input ?? 0) + (breakdown?.input ?? 0),
        output: (before.breakdown?.output ?? 0) - (prior?.breakdown?.output ?? 0) + (breakdown?.output ?? 0),
      };
    }
    putDoc('thread-token-event', event, { origin: attributed, count, breakdown });
    putDoc('thread-token-usage', keyOf(attributed), usage);
    return !before.reached && reached(usage) ? attributed : undefined;
  });
}
