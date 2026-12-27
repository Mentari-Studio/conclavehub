/**
 * @fileoverview The provider error that ended an agent's last turn, as its CLI reported it (Claude's `StopFailure`
 * hook, OpenCode's `session.error`). A status code, not a sentence on a screen, decides what happens next.
 */
import { classifyReported, EMPTY_ANSWER, type LimitVerdict } from './limit-rules.js';

/** Claude Code names the error instead of giving its status. */
const CLAUDE_ERRORS: Record<string, number> = {
  rate_limit: 429,
  authentication_failed: 401,
  oauth_org_not_allowed: 403,
  account_on_hold: 403,
  cloud_credential_error: 401,
  billing_error: 402,
  invalid_request: 400,
  model_not_found: 404,
  server_error: 500,
};

const last = new Map<string, LimitVerdict>();

export function noteSessionError(sessionId: string, data: Record<string, unknown> | null | undefined): void {
  const text = (v: unknown) => (typeof v === 'string' ? v : '');
  const name = text(data?.error);
  const status = typeof data?.status === 'number' ? data.status : CLAUDE_ERRORS[name];
  const message = text(data?.message) || text(data?.error_details) || text(data?.last_assistant_message) || name;
  // Claude's own words for it differ per version; the name does not.
  last.set(sessionId, classifyReported(status, name === 'max_output_tokens' ? `${name}: ${message}` : message));
}

/** A turn that ended (`stop` hook). Only a CLI that sends its last words, and sent none, gave an empty answer. */
export function noteTurnEnd(sessionId: string, data: Record<string, unknown> | null | undefined): void {
  if (!data || !Object.hasOwn(data, 'last_assistant_message') || last.has(sessionId)) return;
  const said = data.last_assistant_message;
  if (said === null || (typeof said === 'string' && !said.trim())) last.set(sessionId, EMPTY_ANSWER);
}

/** The agent works again. */
export const clearSessionError = (sessionId: string): void => void last.delete(sessionId);

export const sessionError = (sessionId: string): LimitVerdict | null => last.get(sessionId) ?? null;
