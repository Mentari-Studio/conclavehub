/**
 * @fileoverview Token and prompt-cache counts.
 */
import { type PromptCacheStatus } from '../types.js';
import { TOKEN_PATTERN, MAX_SESSION_TOKENS } from '../utils/index.js';
import type { Session } from '../session.js';

/** What this file reads and calls on the session. */
type Host = Pick<
  Session,
  '_autoOps' | '_promptCache' | '_totalCost' | '_totalInputTokens' | '_totalOutputTokens' | 'id'
>;

/**
 * Replace the prompt-cache report; true when it differs from the previous one. Stamps
 * `compactedAt` when this report ENTERS the window in which Claude Code reads
 * `recacheTokensIfCold` as null: a compaction (`/compact` or its own idle compaction) or
 * a clearing of old tool results opened it, and the previous report still had a known
 * value. Claude Code closes the window on the next request (that request is the one that
 * counts as an expected rebuild), so `expectedRebuilds` never rises inside it and is not
 * read here. The stamp is carried while the window holds and dropped once it closes; a
 * first report already inside the window gets none. It is never an alert.
 */
export function setPromptCache(session: Host, status: PromptCacheStatus): boolean {
  const prev = session._promptCache;
  const inWindow = status.warm && status.recacheTokensIfCold == null;
  let compactedAt: number | undefined;
  if (inWindow && prev?.recacheTokensIfCold != null) {
    compactedAt = Date.now();
  } else if (inWindow && prev?.compactedAt != null) {
    compactedAt = prev.compactedAt;
  }
  // A NEW object when a stamp applies, never a mutation of the caller's parsed report: the
  // route broadcasts the STORED object, so the stamp lives here and never leaks back into the
  // parser's output (which would make the route's "broadcast the stored object" choice vacuous).
  const next = compactedAt != null ? { ...status, compactedAt } : status;
  const changed = JSON.stringify(next) !== JSON.stringify(prev);
  session._promptCache = next;
  return changed;
}

/**
 * Restore token and cost values from saved state.
 * Called when recovering sessions after server restart.
 */
export function restoreTokens(session: Host, inputTokens: number, outputTokens: number, totalCost: number): void {
  // Sanity check: reject absurdly large individual values
  if (inputTokens > MAX_SESSION_TOKENS || outputTokens > MAX_SESSION_TOKENS) {
    console.warn(
      `[Session ${session.id}] Rejected absurd restored tokens: input=${inputTokens}, output=${outputTokens}`
    );
    return;
  }
  // Check token sum doesn't overflow MAX_SESSION_TOKENS
  if (inputTokens + outputTokens > MAX_SESSION_TOKENS) {
    console.warn(
      `[Session ${session.id}] Rejected token sum overflow: input=${inputTokens} + output=${outputTokens} = ${inputTokens + outputTokens} > ${MAX_SESSION_TOKENS}`
    );
    return;
  }
  // Reject negative values
  if (inputTokens < 0 || outputTokens < 0 || totalCost < 0) {
    console.warn(
      `[Session ${session.id}] Rejected negative restored tokens: input=${inputTokens}, output=${outputTokens}, cost=${totalCost}`
    );
    return;
  }

  session._totalInputTokens = inputTokens;
  session._totalOutputTokens = outputTokens;
  session._totalCost = totalCost;
}

// Parse token count from Claude's status line in interactive mode
// Matches patterns like "123.4k tokens", "5234 tokens", "1.2M tokens"
//
// SAFETY LIMITS:
// - Max tokens per session: MAX_SESSION_TOKENS (the largest context Claude reports is 1M)
// - Max delta per update: 100k (prevents sudden jumps from parsing errors)
// - Rejects "M" suffix values above that maximum to prevent false matches
export function parseTokensFromStatusLine(session: Host, cleanData: string): void {
  // Quick pre-check: skip expensive regex if "token" not present (performance optimization)
  if (!cleanData.includes('token')) return;

  // Match patterns: "123.4k tokens", "5234 tokens", "1.2M tokens"
  // The status line typically shows total tokens like "1.2k tokens" near the prompt
  // Note: ANSI codes are already stripped by caller for performance
  const tokenMatch = cleanData.match(TOKEN_PATTERN);

  if (tokenMatch) {
    let tokenCount = parseFloat(tokenMatch[1]);
    const suffix = tokenMatch[2]?.toLowerCase();

    // Convert k/M suffix to actual number
    if (suffix === 'k') {
      tokenCount *= 1000;
    } else if (suffix === 'm') {
      // Safety: anything claiming more than the largest context is likely a false match
      if (tokenCount * 1000000 > MAX_SESSION_TOKENS) {
        console.warn(
          `[Session ${session.id}] Rejected suspicious M token value: ${tokenMatch[0]} (would be ${tokenCount * 1000000} tokens)`
        );
        return;
      }
      tokenCount *= 1000000;
    }

    // Safety: Absolute maximum tokens per session
    if (tokenCount > MAX_SESSION_TOKENS) {
      console.warn(`[Session ${session.id}] Rejected token count exceeding max: ${tokenCount} > ${MAX_SESSION_TOKENS}`);
      return;
    }

    // Only update if the new count is higher (tokens only increase within a session)
    // We use total tokens as an estimate - Claude shows combined input+output
    const currentTotal = session._totalInputTokens + session._totalOutputTokens;
    if (tokenCount > currentTotal) {
      const delta = tokenCount - currentTotal;

      // Safety: Reject suspiciously large jumps (max 100k per update)
      const MAX_DELTA_PER_UPDATE = 100_000;
      if (delta > MAX_DELTA_PER_UPDATE) {
        console.warn(
          `[Session ${session.id}] Rejected suspicious token jump: ${currentTotal} -> ${tokenCount} (delta: ${delta})`
        );
        return;
      }

      // Estimate: split roughly 60% input, 40% output (common ratio)
      // This is an approximation since interactive mode doesn't give us the breakdown
      session._totalInputTokens += Math.round(delta * 0.6);
      session._totalOutputTokens += Math.round(delta * 0.4);

      // Check if we should auto-compact or auto-clear
      session._autoOps.noteAbsoluteCounter();
      session._autoOps.checkAutoCompact();
      session._autoOps.checkAutoClear();
    }
  }
}
