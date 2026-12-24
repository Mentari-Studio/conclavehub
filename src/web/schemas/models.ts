/**
 * @fileoverview Custom model endpoints, local models and CLI management.
 */
import { z } from 'zod';
import { webviewUrlSchema } from './webviews.js';

/**
 * Ceiling on a stated context length (tokens), shared between the bounds below and
 * discovery (`custom-model-routes.ts`): anything above it reads as nonsense and is
 * ignored, because a bogus figure here overflows the smaller server, which is the exact
 * failure the discovery field exists to prevent.
 */
export const MAX_DISCOVERED_CONTEXT_TOKENS = 100_000_000;

// Custom Model Endpoint Profiles (docs/custom-model-endpoints-plan.md) — a
// user-configured custom OpenAI-compatible endpoint, local (llama.cpp) or cloud
// (Azure AI Foundry, etc.). Lives below `webviewUrlSchema` because `baseUrl` IS that
// schema: http(s) only, a real hostname, no embedded credentials, and the link-local /
// cloud-metadata refusal, the same bar a saved dashboard URL has to clear.
export const CustomModelHostSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]+$/, 'Invalid endpoint id'),
  label: z.string().min(1).max(100),
  baseUrl: webviewUrlSchema,
  apiKey: z.string().max(4096).optional(),
  // No 'both': live-tested against a real server, sending both auth header
  // conventions on one request reliably HANGS it — see custom-model-hosts.ts.
  authStyle: z.enum(['bearer', 'api-key']).optional(),
  models: z.array(z.string().max(200)).max(1000).optional(),
  lastDiscoveredAt: z.string().max(64).optional(),
  freeModelsOnly: z.boolean().optional(),
  // The Run-menu picker's per-endpoint default; validated against `models` at the
  // route layer (schema-level cross-field checks can't see the array narrowed the
  // same way a `.refine()` closure could, and the route already re-reads the stored
  // host to apply it, so the check belongs there once, not duplicated into a refine
  // that would run on every unrelated field edit too).
  defaultModelId: z.string().max(200).optional(),
  // Server-populated by discovery (custom-model-routes.ts); accepted here only so a client
  // round-tripping the GET response back through PUT (edit-save) doesn't drop it.
  modelContextLengths: z
    .record(z.string().max(200), z.number().int().positive().max(MAX_DISCOVERED_CONTEXT_TOKENS))
    .optional(),
  // Same reasoning as modelContextLengths above.
  modelSlotCounts: z.record(z.string().max(200), z.number().int().positive().max(4096)).optional(),
  // Same reasoning as modelContextLengths above.
  modelSizesGB: z.record(z.string().max(200), z.number().positive().max(100_000)).optional(),
  // User-set fallback for models discovery has no context length for (session-routes.ts);
  // discovery never writes it. Same bound as the modelContextLengths values above.
  defaultContextLength: z.number().int().positive().max(MAX_DISCOVERED_CONTEXT_TOKENS).optional(),
});

// ---------- Local model install (src/web/routes/local-model-routes.ts) ----------

/**
 * A model id as the local model catalogue writes it: `name:tag`, lowercase, no slash. The
 * same pattern as `LOCAL_MODEL_ID_PATTERN` in config/local-model-catalog.ts, repeated here as
 * a request-shape check: without a slash an id can never name another registry host. The
 * real gate is the route's own lookup of the id in what the server offers.
 */
const localModelId = z
  .string()
  .max(200)
  .regex(/^[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9._-]*$/, 'Invalid model id');

/**
 * A coding agent as a CLI registry id. A request-shape check only: the real gate is the
 * service's own lookup of the id among the catalogue harnesses it offers right now.
 */
const localModelCli = z
  .string()
  .max(64)
  .regex(/^[a-z0-9][a-z0-9_-]*$/, 'Invalid coding agent id');

/** POST /api/local-model/install: the row the person chose and the size they confirmed. */
export const LocalModelInstallSchema = z
  .object({
    modelId: localModelId,
    cli: localModelCli,
    context: z.number().int().positive().max(MAX_DISCOVERED_CONTEXT_TOKENS),
    acknowledgedBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

/** POST /api/local-model/resume. The body may be empty. */
export const LocalModelResumeSchema = z.object({ newPort: z.boolean().optional() }).strict();

/** POST /api/local-model/runtime. */
export const LocalModelRuntimeSchema = z
  .object({ action: z.enum(['start', 'stop']), newPort: z.boolean().optional() })
  .strict();

/** DELETE /api/local-model. The body may be empty. */
export const LocalModelRemoveSchema = z.object({ removeModel: z.boolean().optional() }).strict();

/** POST /api/local-model/use: a checked model of the library to switch to. */
export const LocalModelUseSchema = z.object({ modelId: localModelId }).strict();

/** DELETE /api/local-model/models: one model of the store, by its name. Never a path. */
export const LocalModelDeleteSchema = z.object({ modelId: localModelId }).strict();

/** POST /api/local-model/agent: one more coding agent to install beside an installed model. */
export const LocalModelAgentSchema = z.object({ cli: localModelCli }).strict();

/**
 * A shell-safe bare word, mirroring `config/cli-registry/schema.ts`'s own `shellToken` —
 * duplicated rather than imported, since the REAL safety boundary for anything built from
 * this is `CliEntrySchema` itself, re-applied server-side once the full entry is assembled
 * (`cli-registry-routes.ts`). This is a request-shape sanity check, not the security gate.
 */
const cliShellToken = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9._:@=+/,-]+$/, 'must be a plain word with no shell metacharacters');

/** PUT /api/clis/:id (Phase 3) — enable/disable an existing entry, stock or custom; `enabled` is the ONLY thing this endpoint can flip. */
export const CliEnableSchema = z.object({ enabled: z.boolean() });

/**
 * POST /api/clis + PUT /api/clis/custom/:id (Phase 5) — a deliberately MINIMAL custom-CLI
 * shape (docs/cli-enable-disable-plan.md, Phase 6 checklist: "scope the FIRST version to the
 * fields most stock entries actually use"), not the full `CliEntry`. `cli-registry-routes.ts`
 * assembles the rest with safe, conservative capability defaults and re-validates the whole
 * thing through `CliEntrySchema` before ever writing it — this schema exists to bound the
 * REQUEST shape, not to BE the safety layer (Decision 3: typed-argv only, no raw shell text).
 */
export const CliCustomEntrySchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,23}$/, 'id must be lowercase, start with a letter, at most 24 chars'),
  label: z.string().min(1).max(60),
  shortBadge: z.string().min(1).max(6),
  enabled: z.boolean().optional(),
  binaries: z.array(cliShellToken).min(1).max(4),
  /** Bare argv tokens for the single launch variant — no flags-with-values, no params. */
  argv: z.array(cliShellToken).min(1).max(16),
});

/** POST /api/sessions/:id/custom-model — apply or clear a session's custom-model selection. */
export const CustomModelSelectionSchema = z.union([
  z.object({
    endpointId: z.string().regex(/^[a-zA-Z0-9_-]+$/, 'Invalid endpoint id'),
    modelId: z.string().min(1).max(200),
    /**
     * Two DIFFERENT questions can block a launch, and answering one is not consent to
     * the other: `confirmedContext` answers "this model's context window is below the
     * floor for this CLI", which affects only the caller, while `confirmedSwap` answers
     * "loading this will unload the model another session is using", which affects
     * someone else. They were one flag until the context check (which runs first)
     * silently spent the swap answer too, so a user clicking "launch anyway" past a
     * too-small context evicted another session's model without ever being asked.
     *
     * `confirmed` is the original single flag and still means BOTH, because it shipped
     * in the HTTP-API-only cut of this feature and an existing caller must keep working.
     * New callers should send the specific one they actually asked about.
     */
    confirmed: z.boolean().optional(),
    confirmedContext: z.boolean().optional(),
    confirmedSwap: z.boolean().optional(),
  }),
  z.object({ clear: z.literal(true) }),
]);
