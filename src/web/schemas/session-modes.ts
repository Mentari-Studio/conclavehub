/**
 * @fileoverview Session modes, allowed environment variables, effort and advisor model.
 */
import { enabledCliIds, enabledClis } from '../../config/cli-registry/registry.js';
import { z } from 'zod';
import { type SessionMode } from '../../types.js';
import { isAdvisorModel } from '../../types/session.js';

/**
 * The run-mode ids the API currently accepts: every ENABLED registry entry.
 *
 * Exported so anything needing the authoritative list derives it from here rather than
 * restating the nine names (which is how the old literal enum drifted from the run menu).
 */
export function sessionModeIds(): string[] {
  return enabledCliIds();
}

/**
 * Validation for a run mode, resolved AT PARSE TIME.
 *
 * ⚠️ Deliberately not a `z.enum([...])`. An enum has to be handed its members when the
 * SCHEMA OBJECT is built, which happens once at module import — so a CLI enabled while the
 * server was running kept failing validation with INVALID_INPUT until a restart, even
 * though the run menu already offered it. Checking membership inside the refinement moves
 * the question to when the request is actually validated.
 *
 * The cast is because callers type this field as `SessionMode`; the runtime check above is
 * what actually constrains it.
 */
export function sessionModeSchema(): z.ZodType<SessionMode> {
  return (
    z
      .string()
      // Bounded BEFORE the membership check, and before the failure message quotes the value
      // back. `.max(24)` matches the `cliId` pattern in cli-registry/schema.ts — no id longer
      // than that can ever be registered, so nothing legitimate is rejected — and it means a
      // rejected mode cannot echo a body-limit-sized string into an error string and a log
      // line. Without it the only bound on either was the HTTP body limit.
      .max(24)
      .superRefine((value, ctx) => {
        const allowed = sessionModeIds();
        if (!allowed.includes(value)) {
          ctx.addIssue({
            code: 'custom',
            message: `Invalid run mode ${JSON.stringify(value)}. Enabled modes: ${allowed.join(', ')}`,
          });
        }
      }) as unknown as z.ZodType<SessionMode>
  );
}

// ========== Env Var Allowlist ==========

/**
 * Allowlisted env var key prefixes, contributed by the ENABLED CLIs in the registry
 * (`env.allowedPrefixes`) — `CLAUDE_CODE_`, `OPENCODE_`, `CODEX_`, `GEMINI_`, `GOOGLE_`,
 * `ANTIGRAVITY_`, `PI_`, `GROK_`, `XAI_`, `DSH_`, `DEEPSEEK_`, `OMP_`, `COPILOT_` as shipped.
 *
 * ⚠️ Resolved AT PARSE TIME, not at module load. This used to be a frozen array computed
 * once when the module was imported, which meant a CLI enabled while the server was running
 * had its env prefix rejected until a restart — validation and the run menu disagreeing
 * about which CLIs exist. Reading the registry per call costs a memoized array lookup.
 *
 * ⚠️ This is ONE GLOBAL LIST applied with no mode context, so admitting a prefix for one CLI
 * widens it for every mode at once. That is why an entry only ever contributes its own
 * VENDOR namespace: pi's ~34 provider keys (ANTHROPIC_API_KEY, OPENAI_API_KEY, HF_TOKEN, …)
 * share no prefix and stay out, and a dsh `settings.yaml` can nominate ANY env var as a
 * provider credential — same problem, same answer. Those CLIs authenticate via their own
 * `/login` or the server process's own environment.
 */
function allowedEnvPrefixes(): string[] {
  return enabledClis().flatMap((entry) => entry.env.allowedPrefixes);
}

/**
 * Allowlisted exact env var keys (checked alongside the prefixes), likewise contributed by
 * enabled registry entries via `env.allowedKeys`.
 *
 * As shipped this is claude's CLAUDE_CONFIG_DIR, which relocates the Claude CLI's user
 * config (credentials, settings, stats) so a case can run on a separate Claude subscription
 * (#255). Exact match only — CLAUDE_CONFIG_DIR_EXTRA etc. stay rejected.
 */
function allowedEnvKeys(): Set<string> {
  return new Set(enabledClis().flatMap((entry) => entry.env.allowedKeys));
}

/** Env var keys that are always blocked (security-sensitive) */
const BLOCKED_ENV_KEYS = new Set([
  'PATH',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'NODE_OPTIONS',
  'CONCLAVEHUB_MUX_NAME',
  'CONCLAVEHUB_TMUX',
  'OPENCODE_SERVER_PASSWORD', // Security-sensitive: server auth password
]);

/**
 * Validate that an env var key is allowed.
 *
 * ⚠️ `BLOCKED_ENV_KEYS` is checked FIRST and is deliberately NOT registry-driven. It is a
 * hard floor: a rogue or fat-fingered `allowedPrefixes` entry (say `''`, which prefixes
 * everything) still cannot unblock PATH or LD_PRELOAD.
 */
function isAllowedEnvKey(key: string): boolean {
  if (BLOCKED_ENV_KEYS.has(key)) return false;
  if (allowedEnvKeys().has(key)) return true;
  return allowedEnvPrefixes().some((prefix) => key.startsWith(prefix));
}

/** Zod schema for env overrides with allowlist enforcement */
export const safeEnvOverridesSchema = z
  .record(z.string(), z.string())
  .optional()
  .refine(
    (val) => {
      if (!val) return true;
      return Object.keys(val).every(isAllowedEnvKey);
    },
    {
      message:
        'envOverrides contains blocked or disallowed env var keys. Only CLAUDE_CODE_*, OPENCODE_*, CODEX_*, GEMINI_*, GOOGLE_*, ANTIGRAVITY_*, PI_*, GROK_*, XAI_*, DSH_*, DEEPSEEK_*, OMP_*, COPILOT_* keys and CLAUDE_CONFIG_DIR are allowed.',
    }
  );

// ========== Effort Level ==========

/**
 * Claude CLI effort level for new sessions. Injected as a `--settings` soft default
 * (NOT the CLAUDE_CODE_EFFORT_LEVEL env var, which would hard-lock the session and
 * block in-session `/effort` switching). `ultracode` enables dynamic workflow orchestration.
 */
export const effortLevelSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max', 'ultracode']).optional();

/**
 * Claude advisor model for new sessions: `fable`/`opus`/`sonnet` or a full model id in one of
 * those families (isAdvisorModel). Merged into the launch `--settings` JSON as `advisorModel`,
 * a soft default that /advisor still switches in-session. The allowlist is also the injection
 * guard for the single-quoted `--settings` argument.
 */
export const advisorModelSchema = z
  .string()
  .max(64)
  .refine((value) => isAdvisorModel(value), {
    message: 'advisorModel must be fable, opus, sonnet or a full claude-fable/opus/sonnet model id',
  })
  .optional();
