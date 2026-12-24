/**
 * @fileoverview Launch options of each coding CLI.
 */
import { z } from 'zod';
import { CODEX_REASONING_EFFORTS } from '../../types/session.js';

// ========== Session Routes ==========

/**
 * Schema for POST /api/sessions
 * Creates a new session with optional working directory, mode, and name.
 */
/** Schema for OpenCode-specific configuration */
export const OpenCodeConfigSchema = z
  .object({
    model: z
      .string()
      .max(100)
      .regex(/^[a-zA-Z0-9._:\-/]+$/) // `openrouter/<model>:free`
      .optional(),
    autoAllowTools: z.boolean().optional(),
    continueSession: z
      .string()
      .max(100)
      .regex(/^[a-zA-Z0-9_-]+$/)
      .optional(),
    forkSession: z.boolean().optional(),
    configContent: z
      .string()
      .max(10000)
      .refine(
        (val) => {
          try {
            JSON.parse(val);
            return true;
          } catch {
            return false;
          }
        },
        { message: 'configContent must be valid JSON' }
      )
      .optional(),
  })
  .optional();

/** Schema for Codex (OpenAI CLI)-specific configuration */
export const CodexConfigSchema = z
  .object({
    model: z
      .string()
      .max(100)
      .regex(/^[a-zA-Z0-9._\-/]+$/)
      .optional(),
    reasoningEffort: z.enum(CODEX_REASONING_EFFORTS).optional(),
    resumeSessionId: z
      .string()
      .max(100)
      .regex(/^[a-zA-Z0-9_-]+$/)
      .optional(),
    dangerouslyBypassApprovals: z.boolean().optional(),
    networkAccess: z.boolean().optional(),
    animations: z.boolean().optional(),
    renderMode: z
      .enum(['scrollback', 'hybrid'])
      .optional()
      .transform(() => 'hybrid' as const),
  })
  .optional();

/** Schema for Gemini CLI-specific configuration */
export const GeminiConfigSchema = z
  .object({
    model: z
      .string()
      .max(100)
      .regex(/^[a-zA-Z0-9._\-/]+$/)
      .optional(),
    approvalMode: z.enum(['default', 'auto_edit', 'yolo', 'plan']).optional(),
    resumeSession: z
      .string()
      .max(100)
      .regex(/^[a-zA-Z0-9._-]+$/)
      .optional(),
  })
  .optional();

/** Schema for Antigravity CLI (agy)-specific configuration */
export const AntigravityConfigSchema = z
  .object({
    model: z
      .string()
      .max(100)
      .regex(/^[a-zA-Z0-9._\-/]+$/)
      .optional(),
    dangerouslySkipPermissions: z.boolean().optional(),
    resumeConversationId: z
      .string()
      .max(100)
      .regex(/^[a-zA-Z0-9._-]+$/)
      .optional(),
  })
  .optional();

/**
 * Schema for Pi CLI (pi.dev)-specific configuration.
 *
 * No bypass field exists on purpose: pi has no permission prompts. The one
 * privilege-shaped knob is the TRI-STATE `approveProjectTrust` (see PiConfig),
 * which the multi-user clamp MATERIALIZES to `false` for non-granted owners.
 */
export const PiConfigSchema = z
  .object({
    // `:` for a thinking suffix (`sonnet:high`), `/` for `provider/id`.
    model: z
      .string()
      .max(100)
      .regex(/^[a-zA-Z0-9._\-/:]+$/)
      .optional(),
    provider: z
      .string()
      .max(50)
      .regex(/^[a-z0-9-]+$/)
      .optional(),
    thinking: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
    continueSession: z.boolean().optional(),
    resumeSessionId: z
      .string()
      .max(100)
      .regex(/^[a-zA-Z0-9._-]+$/)
      .optional(),
    approveProjectTrust: z.boolean().optional(),
  })
  .optional();

/**
 * Schema for Grok Build CLI (xAI `grok`)-specific configuration.
 *
 * `alwaysApprove` maps to `--always-approve` (grok's bypassPermissions mode).
 * An ABSENT config spawns bare `grok` = grok's own ask-mode default, so the
 * multi-user clamp only needs the only-if-sent branch (like codex/antigravity).
 */
export const GrokConfigSchema = z
  .object({
    model: z
      .string()
      .max(100)
      .regex(/^[a-zA-Z0-9._\-/]+$/)
      .optional(),
    alwaysApprove: z.boolean().optional(),
    continueSession: z.boolean().optional(),
    // Ids only: grok's --resume also matches session TITLES (arbitrary user
    // strings), which this regex deliberately cannot express.
    resumeSessionId: z
      .string()
      .max(100)
      .regex(/^[a-zA-Z0-9._-]+$/)
      .optional(),
  })
  .optional();

export const CopilotConfigSchema = z
  .object({
    // A leading alphanumeric, like resumeSessionId below: a value like `--yolo` would otherwise be read
    // as its own flag after `--model` (bypassing the allowAll clamp). `/` stays for provider/id.
    model: z
      .string()
      .max(100)
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9._\-/]*$/)
      .optional(),
    allowAll: z.boolean().optional(),
    continueSession: z.boolean().optional(),
    // A single plain word with a leading alphanumeric: --resume also matches session NAMES, so
    // `my-feature` is accepted, but a value like `--yolo` must not be, because --resume's value is
    // optional and the next token would be read as its own flag (bypassing the allowAll clamp).
    resumeSessionId: z
      .string()
      .max(100)
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/)
      .optional(),
  })
  .optional();

/**
 * Schema for jcode (1jehuang/jcode)-specific configuration.
 *
 * jcode has no approval prompts and no bypass flag, so there is nothing for the
 * multi-user clamp to touch.
 */
export const JcodeConfigSchema = z
  .object({
    model: z
      .string()
      .max(100)
      .regex(/^[a-zA-Z0-9._\-/]+$/)
      .optional(),
    // A session id (`session_fox_<ms>_<hex>`) or short name (`fox`). Leading
    // alphanumeric: --resume's value is optional, so a value starting with `-`
    // would be parsed as a flag of its own.
    resumeSessionId: z
      .string()
      .max(100)
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/)
      .optional(),
  })
  .optional();

/**
 * Schema for OMP CLI-specific configuration.
 */
export const OmpConfigSchema = z
  .object({
    model: z
      .string()
      .max(100)
      .regex(/^[a-zA-Z0-9._\-/]+$/)
      .optional(),
    resumeSessionId: z
      .string()
      .max(100)
      .regex(/^[a-zA-Z0-9._-]+$/)
      .optional(),
    continueSession: z.boolean().optional(),
  })
  .optional();

/**
 * Schema for DeepSeek Harness (`dsh`)-specific configuration.
 *
 * `permissionMode` maps to the `DSH_PERMISSION_MODE` env export, NOT to a flag —
 * the harness has no command-line permission switch. An ABSENT config spawns the
 * profile under the harness's own `workspace-write` default, which still asks
 * for approval, so the multi-user clamp only needs the only-if-sent branch (like
 * codex/antigravity/grok).
 *
 * `profile` is a directory name under `$DSH_HOME/profiles`, so it is constrained
 * to a single path SEGMENT: no separators, no dots-only names. It is interpolated
 * into the `bash -c "…"` spawn line and joined into a filesystem path, and this
 * regex is what keeps both safe.
 */
export const DeepSeekConfigSchema = z
  .object({
    profile: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/)
      .optional(),
    permissionMode: z.enum(['read-only', 'workspace-write', 'danger-full-access']).optional(),
    resumeSession: z.boolean().optional(),
    resumeSessionId: z
      .string()
      .max(100)
      .regex(/^[a-zA-Z0-9._-]+$/)
      .optional(),
    statusReporting: z.boolean().optional(),
  })
  .optional();

/**
 * Body of POST /api/deepseek/install-profile.
 *
 * `package` is a package SPECIFIER handed to `dsh plugin … add`, which runs a
 * real package-manager install, so it is the security-relevant field. Two things
 * contain it: this regex (an npm name, optionally scoped, optionally with an
 * `@version` tail, and NOTHING else — no path, no URL, no git spec, no leading
 * dash that could be read as a flag), and the route, which spawns an argv ARRAY
 * with no shell. The route additionally requires the privileged grant in
 * multi-user mode: installing a plugin is arbitrary code execution on the host,
 * the same bar as a `shell` session.
 */
export const DeepSeekInstallProfileSchema = z
  .object({
    profile: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/)
      .optional(),
    package: z
      .string()
      .min(1)
      .max(214)
      .regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[a-zA-Z0-9][a-zA-Z0-9._-]*)?$/)
      .optional(),
  })
  .strict();

/**
 * POST /api/deepseek/web: start the background `dsh web` for one browser authority.
 *
 * `authority` becomes `--trusted-host`, which is what dsh fences its own `/api`
 * behind, so it must be the origin the browser will actually load the tab from
 * (`location.host`). It reaches a spawn as one element of an argv ARRAY, never a
 * shell string, so this regex is defence in depth rather than the only guard: it
 * admits host:port in the shapes a browser authority can take (dotted names,
 * IPv4, bracketed IPv6) and nothing that could be read as a second argument.
 */
export const DeepSeekWebStartSchema = z
  .object({
    authority: z
      .string()
      .min(1)
      .max(255)
      .regex(/^(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?)(?::\d{1,5})?$/),
  })
  .strict();
