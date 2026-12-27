/**
 * @fileoverview Create, start, steer and list sessions.
 */
import { z } from 'zod';
import { MAX_INPUT_LENGTH } from '../../config/terminal-limits.js';
import { MAX_MATCH_LENGTH, MIN_MATCH_LENGTH } from '../../config/agent-wait.js';
import { safePathSchema } from './files.js';
import { advisorModelSchema, effortLevelSchema, safeEnvOverridesSchema, sessionModeSchema } from './session-modes.js';
import {
  AntigravityConfigSchema,
  CodexConfigSchema,
  CopilotConfigSchema,
  DeepSeekConfigSchema,
  GeminiConfigSchema,
  GrokConfigSchema,
  JcodeConfigSchema,
  OmpConfigSchema,
  OpenCodeConfigSchema,
  PiConfigSchema,
} from './cli-configs.js';
import { worktreeNameSchema } from './cases.js';
import { RespawnConfigSchema } from './automation.js';

/**
 * The session that spawned the one being created — pure UI decoration, drawn as a
 * lineage line between the two tabs. Accepted here and, equivalently, as the
 * `X-ConclaveHub-Parent-Session` header (the agent skill sets that once on its shared
 * curl invocation so every spawn recipe carries it); the body wins when both are
 * present. `resolveParentSessionId()` in route-helpers.ts re-checks it against live
 * sessions and DROPS anything it cannot resolve — a bad value must never fail a
 * spawn, and this is never an ownership or permission signal.
 */
const parentSessionIdSchema = z.string().max(100).optional();

/**
 * Tab group the new session should be placed in (the group's "New session"
 * action). Advisory like parentSessionId: the layout service looks the id up in
 * the creating owner's own layout and ignores one it cannot find, so a stale or
 * foreign id never fails a spawn. A malformed value (null, empty, over-long) is
 * still a 400, because only the browser sends it.
 */
const tabGroupIdSchema = z.string().min(1).max(100).optional();

/** One session's Claude model. The rules are explained at `CreateSessionSchema.model`. */
const sessionModelSchema = z
  .string()
  .max(100)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._\-[\]]*$/)
  .or(z.literal(''))
  .optional();

export const CreateSessionSchema = z.object({
  workingDir: safePathSchema.optional(),
  mode: sessionModeSchema().optional(),
  name: z.string().max(100).optional(),
  /** Session that spawned this one — see parentSessionIdSchema. */
  parentSessionId: parentSessionIdSchema,
  /** Tab group to place the new session in: see tabGroupIdSchema. */
  tabGroupId: tabGroupIdSchema,
  envOverrides: safeEnvOverridesSchema,
  /** Claude CLI effort level (soft default via --settings, switchable in-session via /effort) */
  effort: effortLevelSchema,
  /** Claude advisor model (soft default via --settings, switchable in-session via /advisor) */
  advisorModel: advisorModelSchema,
  /** Model override to write to .claude/settings.local.json (e.g., "opus[1m]"). Empty string clears. */
  modelOverride: z.string().max(50).optional(),
  /**
   * Claude model for THIS session only, passed as `claude --model <id>`; nothing is written to
   * disk. Wins over the app-wide default model. A subset of the registry's `model-claude`
   * pattern, so a value accepted here is never rejected at launch. The first character must be
   * a letter or digit: the value lands in argv, and no model id opens with `-`, so a
   * flag-shaped value is refused here rather than left to the launch quoting. An empty string
   * means no per-session model, as it does for `modelOverride`. Claude only: the route refuses
   * it for any other CLI and on a remote attach.
   */
  model: sessionModelSchema,
  openCodeConfig: OpenCodeConfigSchema,
  codexConfig: CodexConfigSchema,
  geminiConfig: GeminiConfigSchema,
  antigravityConfig: AntigravityConfigSchema,
  piConfig: PiConfigSchema,
  grokConfig: GrokConfigSchema,
  copilotConfig: CopilotConfigSchema,
  jcodeConfig: JcodeConfigSchema,
  deepSeekConfig: DeepSeekConfigSchema,
  ompConfig: OmpConfigSchema,
  /** Resume a previous Claude conversation by its session ID (used for reboot recovery) */
  resumeSessionId: z
    .string()
    .max(100)
    .regex(/^[a-f0-9-]+$/, 'resumeSessionId must be a valid UUID')
    .optional(),
  /**
   * COD-105 — attach to an EXISTING remote tmux session discovered via
   * `GET /api/remote-hosts/:hostId/sessions` (one this ConclaveHub didn't create).
   * The resulting session is NON-owned (closing it detaches, never kills the
   * remote). `remoteSessionName` is a discovered `conclavehub-*` tmux session name.
   */
  attachRemoteSession: z
    .object({
      hostId: z.string().min(1).max(200),
      remoteSessionName: z
        .string()
        .min(1)
        .max(200)
        .regex(/^conclavehub-[a-zA-Z0-9._-]+$/, 'remoteSessionName must be a conclavehub-* tmux session name'),
    })
    .optional(),
});

/**
 * Schema for POST /api/sessions/:id/run
 * Runs a prompt in a session.
 */
export const RunPromptSchema = z.object({
  prompt: z.string().min(1).max(100000),
});

/**
 * Schema for POST /api/sessions/:id/resize
 * Resizes a session's terminal.
 */
export const ResizeSchema = z.object({
  cols: z.number().int().min(1).max(500),
  rows: z.number().int().min(1).max(200),
  viewportType: z.enum(['mobile', 'tablet', 'desktop']).optional(),
  force: z.boolean().optional(),
});

/**
 * Schema for POST /api/status-telemetry
 * Claude Code statusline payload forwarded by the ConclaveHub-managed statusLine
 * exporter (see hooks-config.generateStatusLineCommand). Validates only the
 * subset ConclaveHub displays; unknown keys (session_id, transcript_path, cwd, …)
 * are stripped by z.object. Auth-exempt like /api/hook-event.
 */
// NOTE: every modeled field is `.nullish()` (not `.optional()`) on purpose.
// Claude's statusline blob is officially shipped but undocumented in exact
// shape, and `z.optional()` REJECTS an explicit `null` (accepts only
// `undefined`) — a single stray `null` (e.g. `cost:{total_cost_usd:null}`)
// would 400 the ENTIRE POST before the deliberately-tolerant parser
// (usage-telemetry.ts, which only acts on `typeof === 'number'/'string'`) ever
// runs, silently killing the chip's data feed. `.nullish()` keeps the schema
// gate as forgiving as the parser it guards.
const RateLimitWindowSchema = z
  .object({
    used_percentage: z.number().nullish(),
    resets_at: z.number().nullish(),
  })
  .nullish();

export const StatusTelemetrySchema = z.object({
  sessionId: z.string().min(1).max(100),
  data: z
    .object({
      rate_limits: z
        .object({
          five_hour: RateLimitWindowSchema,
          seven_day: RateLimitWindowSchema,
        })
        .nullish(),
      context_window: z
        .object({
          used_percentage: z.number().nullish(),
          total_input_tokens: z.number().nullish(),
          total_output_tokens: z.number().nullish(),
          context_window_size: z.number().nullish(),
        })
        .nullish(),
      cost: z.object({ total_cost_usd: z.number().nullish() }).nullish(),
      model: z.object({ display_name: z.string().max(100).nullish() }).nullish(),
      // Main-conversation prompt-cache statistics (Claude Code v2.1.251+). Every documented
      // scalar field is listed nullish: `expires_at`/`hit_ratio`/`last_miss_at`/
      // `recache_tokens_if_cold` are all documented as possibly null, and the object gains
      // fields over CLI versions, so a stricter shape would 400 the whole post and blank the
      // footer (the recurring .optional()/null trap). Causes stay `unknown` (the parser keeps
      // the strings); `last_miss_cause`'s extra numeric keys and the `miss_causes` record are
      // stripped by Zod unread, which keeps the stored object bounded — a hostile localhost
      // payload cannot bloat state, since only the normalized subset below is ever stored.
      prompt_cache: z
        .object({
          warm: z.boolean().nullish(),
          caching_observed: z.boolean().nullish(),
          // No length cap: a future TTL longer than today's `5m`/`1h` must not 400 the whole
          // post and blank the footer. parsePromptCache discards any TTL it does not know, so
          // the stored value stays bounded to those two regardless.
          ttl: z.string().nullish(),
          expires_at: z.number().nullish(),
          requests: z.number().nullish(),
          misses: z.number().nullish(),
          expected_rebuilds: z.number().nullish(),
          hit_ratio: z.number().nullish(),
          cache_write_tokens: z.number().nullish(),
          miss_recache_tokens: z.number().nullish(),
          last_miss_at: z.number().nullish(),
          recache_tokens_if_cold: z.number().nullish(),
          // Keep the first 20 causes instead of 400-ing the whole post (which also drops the
          // footer, the plan chip and the model report it carries) when Claude Code reports more. The
          // preprocess slices BEFORE the array validates, so an over-long array costs one bounded
          // slice, never per-element validation across every entry (parsePromptCache then keeps
          // the string ones among those 20).
          last_miss_cause: z
            .object({
              causes: z.preprocess((v) => (Array.isArray(v) ? v.slice(0, 20) : v), z.array(z.unknown()).nullish()),
            })
            .nullish(),
        })
        .nullish(),
    })
    .nullish(),
});

// ========== Quick Start ==========

/**
 * Schema for POST /api/quick-start
 * Creates case (if needed) and starts interactive session.
 */
export const QuickStartSchema = z.object({
  caseName: z
    .string()
    .regex(/^[a-zA-Z0-9_-]+$/, 'Invalid case name format. Use only letters, numbers, hyphens, underscores.')
    .optional(),
  /** Display name for the created session tab (e.g. w1-mycase). Cosmetic; the durable
   *  mux/container names derive from the session id, not this. Defaults server-side. */
  sessionName: z.string().max(128).optional(),
  /** Session that spawned this one — see parentSessionIdSchema. */
  parentSessionId: parentSessionIdSchema,
  /** Tab group to place the new session in: see tabGroupIdSchema. */
  tabGroupId: tabGroupIdSchema,
  /**
   * Start the session in this git worktree of the case (`<case>/.claude/worktrees/<worktree>`,
   * created through POST /api/cases/:name/worktrees) instead of the case folder. Local cases
   * only: refused (400) for remote and Docker cases. The worktree must be a registered worktree
   * of the case's repository; it is never created here.
   */
  worktree: worktreeNameSchema.optional(),
  /** Model override written to <case>/.claude/settings.local.json (e.g. "opus[1m]").
   *  Empty string clears. Applied for local AND docker cases (the docker workspace is
   *  a real host dir, so the settings file crosses the bind mount); rejected for
   *  remote cases (the file would be written on the WRONG machine). */
  modelOverride: z.string().max(50).optional(),
  /** Claude model for this session only (`--model`), as on `POST /api/sessions`. */
  model: sessionModelSchema,
  mode: sessionModeSchema().optional(),
  openCodeConfig: OpenCodeConfigSchema,
  codexConfig: CodexConfigSchema,
  geminiConfig: GeminiConfigSchema,
  antigravityConfig: AntigravityConfigSchema,
  piConfig: PiConfigSchema,
  grokConfig: GrokConfigSchema,
  copilotConfig: CopilotConfigSchema,
  jcodeConfig: JcodeConfigSchema,
  deepSeekConfig: DeepSeekConfigSchema,
  ompConfig: OmpConfigSchema,
  envOverrides: safeEnvOverridesSchema,
  /** Claude CLI effort level (soft default via --settings, switchable in-session via /effort) */
  effort: effortLevelSchema,
  /** Claude advisor model (soft default via --settings, switchable in-session via /advisor) */
  advisorModel: advisorModelSchema,
  /**
   * Who is spawning this worker (`conclavehub-skill` from the packaged agent skill), or,
   * equivalently, the `X-ConclaveHub-Agent-Origin` header; the body wins when both are
   * present. Used ONLY to label a case directory this request CREATES as an agent
   * scratch workspace, so it can be found and cleaned up later — see
   * `src/agent-case-marker.ts`. Never a permission signal, and an unrecognised token
   * is dropped rather than rejected. `POST /api/sessions` has no equivalent field
   * because it takes an existing `workingDir` and so never creates a directory to label.
   */
  agentOrigin: z.string().max(64).optional(),
  /**
   * Custom Model Endpoint Profiles (docs/custom-model-endpoints-plan.md): launches directly
   * on this saved endpoint/model instead of the mode's native backend, computed server-side
   * from the admin-configured endpoint store the same way `POST /api/sessions/:id/custom-
   * model` does — never trusting raw env values from the client. One-shot, launch-time
   * equivalent of that route: no restart, so no visible relaunch (that route's restart-in-
   * place is still what an ALREADY-RUNNING session uses to switch later). Rejected for
   * remote/docker cases, same reasoning as `envOverrides` above. The three confirmation
   * flags mirror that route's fields; see `SessionCustomModelSchema` for why there are
   * two specific ones rather than the single legacy `confirmed`.
   */
  customModel: z
    .object({
      endpointId: z.string().regex(/^[a-zA-Z0-9_-]+$/, 'Invalid endpoint id'),
      modelId: z.string().min(1).max(200),
      confirmed: z.boolean().optional(),
      confirmedContext: z.boolean().optional(),
      confirmedSwap: z.boolean().optional(),
    })
    .strict()
    .optional(),
  /** ConclaveHub: start this session as the persistent agent with this id (src/agents/). */
  agentId: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,39}$/, 'Invalid agent id')
    .optional(),
  /** ConclaveHub: a delegated task's first prompt (with `agentId` only). */
  agentFirstPrompt: z.string().min(1).max(60_000).optional(),
  /** ConclaveHub: a worker whose CLI broke down goes on with this conversation (with `agentId` only). */
  resumeSessionId: z
    .string()
    .regex(/^[a-f0-9-]+$/, 'Invalid session id')
    .max(64)
    .optional(),
  /** ConclaveHub member mode: a host job (snapshot built by the host). Accepted only while this computer is a member. */
  memberAgent: z
    .object({
      // `offline`: a session the user started on the member from the cached snapshot (no host job, no task).
      jobId: z.string().regex(/^(j-[a-z0-9]{12}|offline)$/),
      hostSessionId: z.string().regex(/^(m-mb-[a-z0-9]{8}-j-[a-z0-9]{12}|offline)$/),
      agentId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
      taskId: z.string().regex(/^(t-[a-z0-9-]{8,40})?$/),
      snapshot: z.string().max(200_000),
    })
    .strict()
    .optional(),
});

/**
 * Body of `POST /api/reboot-restore/restore`.
 *
 * `sessionIds` restores a subset, and omitting it restores everything the caller
 * can see. The ids are session ids from `GET /api/reboot-restore`, and an id the
 * caller does not own is ignored rather than refused, matching how the session
 * list scopes rather than 403s.
 */
export const RebootRestoreRequestSchema = z
  .object({
    sessionIds: z.array(z.string().max(128)).max(200).optional(),
  })
  .strict();

/**
 * Schema for POST /api/sessions/:id/input with length limit
 */
export const SessionInputWithLimitSchema = z.object({
  // One limit for both transports (issue #484): the route's own length check and
  // ws-routes.ts read the same constant, so a schema cap above it only hid which
  // check refused the input.
  input: z.string().max(MAX_INPUT_LENGTH),
  useMux: z.boolean().optional(),
  // Reliable-delivery dedup (optional; absent for curl/legacy clients). The web
  // client tags each input with a stable clientId + a monotonic per-session seq
  // and redelivers anything it hasn't seen ACKed (e.g. a frame silently dropped
  // by a half-open WebSocket on a flaky link). The server applies each (clientId,
  // seq) at-most-once via Session.shouldApplyInput so a redelivery can't type the
  // prompt twice. `.optional()` (not `.nullish()`) — the client omits them when
  // unset rather than sending null. See docs/reliable-input-delivery.md.
  seq: z.number().int().nonnegative().optional(),
  clientId: z.string().max(128).optional(),
  // Send-and-wait (agent orchestration): `true` for the default signal set, or the
  // same grammar as `GET .../wait` — a comma string or an array of signals. Absent
  // means the historical fire-and-forget behavior, byte for byte.
  //
  // `.nullish()`, not `.optional()`: a third-party caller building the body with
  // JSON.stringify keeps an explicit null on the wire, and `.optional()` rejects it
  // with INVALID_INPUT. That gotcha has shipped as a real bug twice.
  wait: z.union([z.boolean(), z.string().max(120), z.array(z.string().max(120)).max(8)]).nullish(),
  // Unbounded above: the effective value is clamped to MAX_WAIT_MS server-side and
  // returned as `data.wait.timeoutMs`, so a caller that asks for 24h sees what it
  // actually got. A `.max()` here would turn the same documented clamp into a 400 for
  // large-enough guesses, which is the one behaviour an agent cannot predict.
  waitTimeout: z.number().int().positive().nullish(),
});

/**
 * Query validation for `GET /api/sessions/:id/wait` (agent wait primitives).
 *
 * Everything arrives as a string. `timeout` is coerced and bounded here, then
 * clamped again to the operator's ceiling by `clampWaitMs()` — the schema bound
 * only keeps an absurd number out of the arithmetic. A non-numeric `timeout` is a
 * 400 rather than a silent fallback, so an agent never believes it asked for a
 * longer wait than it got; the value actually applied comes back as
 * `data.wait.timeoutMs`, which is what makes the clamp observable. `until` is
 * parsed by `parseWaitSignals()`, which reports unknown tokens instead of
 * dropping them.
 *
 * `until` accepts an ARRAY as well as the comma string: `?until=stop&until=exit`
 * is how most HTTP clients express a list, Fastify's query parser delivers a
 * repeated parameter as an array, and `parseWaitSignals()` has always handled
 * both. Rejecting the repeated form left that branch unreachable and 400'd the
 * more natural spelling.
 */
export const SessionWaitQuerySchema = z.object({
  until: z.union([z.string().max(120), z.array(z.string().max(120)).max(8)]).optional(),
  // No upper bound on purpose. The contract is "clamped to [MIN_WAIT_MS, MAX_WAIT_MS]",
  // and a `.max()` here contradicted it: `timeout=99999999` was a 400 mid-fan-out while
  // `timeout=600001` was silently clamped, so the same documented rule produced two
  // different outcomes depending on how big the caller's guess was. `clampWaitMs()`
  // bounds every finite value, and `.int()` still rejects `Infinity`/`1e999` and junk.
  timeout: z.coerce.number().int().positive().optional(),
  fresh: z.enum(['0', '1', 'true', 'false']).optional(),
});

/**
 * Query validation for `GET /api/sessions/:id/wait-output`.
 *
 * `match` is a LITERAL substring, never a pattern: `search-service.ts` avoids regex
 * so there is no ReDoS surface, and this endpoint is more exposed still (the pattern
 * would be caller-supplied and the input is a live stream). The length bound is a
 * second reason the carry buffer stays small. The route separately rejects a `regex`
 * parameter outright rather than ignoring it.
 */
export const SessionWaitOutputQuerySchema = z.object({
  match: z.string().min(MIN_MATCH_LENGTH).max(MAX_MATCH_LENGTH),
  nocase: z.enum(['0', '1', 'true', 'false']).optional(),
  from: z.enum(['now', 'buffer']).optional(),
  // Unbounded above for the same reason as SessionWaitQuerySchema.timeout: clamping is
  // the documented contract, so a large value must clamp rather than 400.
  timeout: z.coerce.number().int().positive().optional(),
});

// ========== Session Mutation Routes ==========

/** PUT /api/sessions/:id/name */
export const SessionNameSchema = z.object({
  name: z.string().min(0).max(128),
});

/** PUT /api/sessions/:id/color */
export const SessionColorSchema = z.object({
  color: z.string().max(30),
});

/** POST /api/sessions/:id/auto-clear */
export const AutoClearSchema = z.object({
  enabled: z.boolean(),
  threshold: z.number().int().min(0).max(1000000).optional(),
});

/** POST /api/sessions/:id/auto-compact */
export const AutoCompactSchema = z.object({
  enabled: z.boolean(),
  threshold: z.number().int().min(0).max(1000000).optional(),
  prompt: z.string().max(10000).optional(),
});

/** POST /api/sessions/:id/auto-resume */
export const AutoResumeSchema = z.object({
  enabled: z.boolean(),
});

/** `POST /api/sessions/:id/keep-warm`: `null` clears the session's choice so the app-wide default applies. */
export const KeepWarmSchema = z.object({ enabled: z.boolean().nullable() });

/**
 * `POST /api/sessions/:id/git-fetch-settings`: `null` clears the session's choice so the app-wide default
 * applies. Both fields are optional, so a row that saves on its own does not clear the other.
 */
export const GitFetchSettingsSchema = z.object({
  enabled: z.boolean().nullable().optional(),
  intervalSeconds: z.number().int().min(30).max(3600).nullable().optional(),
});

/** POST /api/sessions/:id/pin (COD-139) — explicit pin state for idempotency. */
export const PinSessionSchema = z.object({
  pinned: z.boolean(),
});

/** POST /api/sessions/:id/image-watcher */
export const ImageWatcherSchema = z.object({
  enabled: z.boolean(),
});

/** POST /api/sessions/:id/flicker-filter */
export const FlickerFilterSchema = z.object({
  enabled: z.boolean(),
});

/** POST /api/run */
export const QuickRunSchema = z.object({
  prompt: z.string().min(1).max(100000),
  workingDir: safePathSchema.optional(),
  envOverrides: safeEnvOverridesSchema,
});

/** POST /api/scheduled */
export const ScheduledRunSchema = z.object({
  prompt: z.string().min(1).max(100000),
  workingDir: safePathSchema.optional(),
  durationMinutes: z.number().int().min(1).max(14400).optional(),
});

/** PUT /api/session-order — global tab order (ordered sessionIds), COD-131 */
export const SessionOrderUpdateSchema = z.object({
  // Bounded defensively: ids are uuid-ish (<=100 chars) and the client pushes only
  // its open-tab order (max sessions is 50 by default, at most 462 via CONCLAVEHUB_MAX_SESSIONS,
  // see MAX_CONCURRENT_SESSIONS_CEILING) — 500 leaves enough room while
  // keeping a hostile/buggy client from persisting megabytes into state.json.
  order: z.array(z.string().max(100)).max(500),
});

/** POST /api/auth/revoke */
export const RevokeSessionSchema = z.object({
  sessionToken: z.string().min(1).max(200).optional(),
});

/** POST /api/sessions/:id/interactive */
export const InteractiveStartSchema = z.object({
  /**
   * COD-118: explicit user-initiated restart — clears a tripped PTY-exit circuit
   * breaker before starting. Automatic reconnect/re-attach callers (e.g. the
   * frontend's selectSession auto-attach) must NOT send this flag.
   */
  clearBreaker: z.boolean().optional(),
});

/** POST /api/sessions/:id/interactive-respawn */
export const InteractiveRespawnSchema = z.object({
  respawnConfig: RespawnConfigSchema.optional(),
  durationMinutes: z.number().int().min(1).max(14400).optional(),
});

/**
 * Adopt a FOREIGN tmux session (one a human started outside ConclaveHub).
 *
 * ⚠️ The body carries ONLY the opaque candidate id from `GET /api/mux/foreign`.
 * The socket path, session name and host are re-resolved server-side by re-running
 * discovery, so a browser can never hand the launch chain a path or a session name
 * to interpolate. That is the same discipline that keeps the docker-adopt and
 * remote-attach paths free of caller-supplied command fragments.
 */
export const AdoptForeignSessionSchema = z
  .object({
    id: z.string().min(1).max(64),
    /** Optional tab name; defaults to the foreign session's own name. */
    name: z.string().max(128).optional(),
    /** Include docker locations in the re-resolve (must match the listing call). */
    docker: z.boolean().optional(),
    /** Include remote locations in the re-resolve. */
    remote: z.boolean().optional(),
    parentSessionId: z.string().max(64).optional(),
  })
  .strict();
