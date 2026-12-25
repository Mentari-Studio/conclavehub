/**
 * @fileoverview The provider error that ended an agent's last turn, as its CLI reported it (Claude's `StopFailure`
 * hook, OpenCode's `session.error`). A status code, not a sentence on a screen, decides what happens next.
 */
import { classifyReported, type LimitVerdict } from './limit-rules.js';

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
  max_output_tokens: 413,
  server_error: 500,
};

const last = new Map<string, LimitVerdict>();

export function noteSessionError(sessionId: string, data: Record<string, unknown> | null | undefined): void {
  const text = (v: unknown) => (typeof v === 'string' ? v : '');
  const name = text(data?.error);
  const status = typeof data?.status === 'number' ? data.status : CLAUDE_ERRORS[name];
  const message = text(data?.message) || text(data?.error_details) || text(data?.last_assistant_message) || name;
  last.set(sessionId, classifyReported(status, message));
}

/** The agent works again. */
export const clearSessionError = (sessionId: string): void => void last.delete(sessionId);

export const sessionError = (sessionId: string): LimitVerdict | null => last.get(sessionId) ?? null;
