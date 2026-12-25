/**
 * @fileoverview Hooks, approvals, respawn, Ralph, plans, orchestrator and scheduled jobs.
 */
import { z } from 'zod';
import { parseCronExpr } from '../../cron/cron-time.js';
import { advisorModelSchema, effortLevelSchema, safeEnvOverridesSchema, sessionModeSchema } from './session-modes.js';
import { safePathSchema } from './files.js';

// ========== Hook Events ==========

/**
 * Schema for POST /api/hook-event
 * Receives Claude Code hook events.
 */
export const HookEventSchema = z.object({
  event: z.enum([
    'permission_prompt',
    'elicitation_dialog',
    'elicitation_complete',
    'elicitation_response',
    'idle_prompt',
    'stop',
    'teammate_idle',
    'task_completed',
    // Claude Code's UserPromptSubmit: a first-hand report of the pane's live
    // conversation id. Keep in step with HookEventType in types/api.ts.
    'prompt_submitted',
    // A turn STARTED. Unlike the others this one has no Claude Code hook behind
    // it: it is reported by the DeepSeek Harness status shim, and exists so a
    // dialog answered in the terminal resolves its Approvals Inbox item at once
    // instead of lingering red until the next `stop`.
    'agent_working',
    'pre_tool',
    'agent_error',
  ]),
  sessionId: z.string().min(1),
  data: z.record(z.string(), z.unknown()).nullable().optional(),
});

/**
 * Body of POST /api/approvals/:id/answer (Approvals Inbox).
 * `option` digits are additionally validated against the item's PARSED options
 * in the route; the schema alone must not authorize blind digit-poking.
 */
export const ApprovalAnswerSchema = z
  .object({
    action: z.enum(['approve', 'deny', 'option', 'text']),
    option: z.number().int().min(1).max(9).optional(),
    text: z.string().min(1).max(4000).optional(),
  })
  .strict();

/**
 * Body of PUT /api/sessions/:id/intent (Read My Mind). The 8192 cap mirrors
 * MAX_GOALS_CHARS in intent-store.ts.
 */
export const IntentGoalsSchema = z
  .object({
    goals: z.string().max(8192),
  })
  .strict();

/**
 * Body of POST /api/sessions/:id/readmymind (Read My Mind predict). Both
 * fields are the Rethink flow: `rejected` carries suggestions the user
 * dismissed (strong negative signal, fed back verbatim), `steer` an optional
 * free-text correction ("no, I meant the mobile bug").
 */
export const ReadMyMindPredictSchema = z
  .object({
    steer: z.string().max(2000).optional(),
    rejected: z.array(z.string().max(1000)).max(10).optional(),
  })
  .strict();

// ========== Configuration ==========

/**
 * Schema for respawn configuration (partial updates allowed)
 * Used in PUT /api/config and respawn endpoints.
 */
export const RespawnConfigSchema = z.object({
  idleTimeoutMs: z.number().int().min(1000).max(600000).optional(),
  updatePrompt: z.string().max(10000).optional(),
  interStepDelayMs: z.number().int().min(100).max(60000).optional(),
  enabled: z.boolean().optional(),
  sendClear: z.boolean().optional(),
  sendInit: z.boolean().optional(),
  kickstartPrompt: z.string().max(10000).optional(),
  completionConfirmMs: z.number().int().min(1000).max(60000).optional(),
  noOutputTimeoutMs: z.number().int().min(5000).max(600000).optional(),
  autoAcceptPrompts: z.boolean().optional(),
  autoAcceptDelayMs: z.number().int().min(1000).max(60000).optional(),
  aiIdleCheckEnabled: z.boolean().optional(),
  aiIdleCheckModel: z.string().max(100).optional(),
  aiIdleCheckMaxContext: z.number().int().min(1000).max(500000).optional(),
  aiIdleCheckTimeoutMs: z.number().int().min(10000).max(300000).optional(),
  aiIdleCheckCooldownMs: z.number().int().min(1000).max(300000).optional(),
  aiPlanCheckEnabled: z.boolean().optional(),
  aiPlanCheckModel: z.string().max(100).optional(),
  aiPlanCheckMaxContext: z.number().int().min(1000).max(500000).optional(),
  aiPlanCheckTimeoutMs: z.number().int().min(10000).max(300000).optional(),
  aiPlanCheckCooldownMs: z.number().int().min(1000).max(300000).optional(),
  adaptiveTimingEnabled: z.boolean().optional(),
  adaptiveMinConfirmMs: z.number().int().min(1000).max(60000).optional(),
  adaptiveMaxConfirmMs: z.number().int().min(1000).max(600000).optional(),
  skipClearWhenLowContext: z.boolean().optional(),
  skipClearThresholdPercent: z.number().int().min(0).max(100).optional(),
});

/** POST /api/sessions/:id/ralph-config */
export const RalphConfigSchema = z.object({
  enabled: z.boolean().optional(),
  completionPhrase: z.string().max(500).optional(),
  maxIterations: z.number().int().min(0).max(10000).optional(),
  maxTodos: z.number().int().positive().max(10000).optional(),
  todoExpirationMinutes: z.number().int().positive().max(525600).optional(),
  reset: z.union([z.boolean(), z.literal('full')]).optional(),
  disableAutoEnable: z.boolean().optional(),
});

/** POST /api/sessions/:id/fix-plan/import */
export const FixPlanImportSchema = z.object({
  content: z.string().max(500000),
});

/** POST /api/sessions/:id/ralph-prompt/write */
export const RalphPromptWriteSchema = z.object({
  content: z.string().max(500000),
});

// ========== Cron Jobs ==========

/** 'HH:MM' 24-hour time. */
const hhmmSchema = z.string().regex(/^([01]?\d|2[0-3]):[0-5]\d$/, 'Time must be HH:MM (24-hour)');

/** Prompt delivery is single-line only (the submit check cannot reliably recognise a multi-line paste) — reject newlines outright. */
const noNewlines = (v: string) => !/[\r\n]/.test(v);

/** Shared field shape for creating/updating a scheduled job. */
const CronJobBaseSchema = z.object({
  name: z.string().min(1).max(200),
  agentType: sessionModeSchema(),
  workingDir: safePathSchema,
  launchCommand: z.string().max(2000).refine(noNewlines, 'launchCommand must be a single line').optional(),
  promptMode: z.enum(['inline_text', 'prompt_file_path']),
  promptText: z
    .string()
    .max(100000)
    .refine(noNewlines, 'promptText must be a single line (multi-line prompts are not supported)')
    .optional(),
  promptFilePath: safePathSchema.optional(),
  inputMode: z.enum(['paste', 'typed']),
  scheduleType: z.enum(['once', 'interval', 'daily', 'weekly', 'cron']),
  runAt: z.number().int().positive().optional(),
  intervalMinutes: z.number().int().min(1).max(525600).optional(),
  dailyTime: hhmmSchema.optional(),
  weeklyDays: z.array(z.number().int().min(0).max(6)).min(1).max(7).optional(),
  weeklyTime: hhmmSchema.optional(),
  cronExpr: z.string().trim().min(9).max(120).optional(),
  enabled: z.boolean(),
  notes: z.string().max(2000).optional(),
  concurrencyPolicy: z.enum(['warn_only', 'skip_if_same_agent_running']),
  autoClosePreviousSession: z.boolean().optional(),
});

/** Cross-field validation: required fields depend on promptMode + scheduleType. */
function refineCronJob(val: z.infer<typeof CronJobBaseSchema>, ctx: z.RefinementCtx): void {
  const add = (message: string, path: string) => ctx.addIssue({ code: 'custom', message, path: [path] });

  if (val.promptMode === 'inline_text' && !val.promptText) {
    add('promptText is required when promptMode is inline_text', 'promptText');
  }
  if (val.promptMode === 'prompt_file_path' && !val.promptFilePath) {
    add('promptFilePath is required when promptMode is prompt_file_path', 'promptFilePath');
  }
  if (val.scheduleType === 'once' && val.runAt === undefined) {
    add('runAt is required for a one-time schedule', 'runAt');
  }
  if (val.scheduleType === 'interval' && val.intervalMinutes === undefined) {
    add('intervalMinutes is required for an interval schedule', 'intervalMinutes');
  }
  if (val.scheduleType === 'daily' && !val.dailyTime) {
    add('dailyTime is required for a daily schedule', 'dailyTime');
  }
  if (val.scheduleType === 'weekly' && (!val.weeklyTime || !val.weeklyDays?.length)) {
    add('weeklyDays and weeklyTime are required for a weekly schedule', 'weeklyTime');
  }
  if (val.scheduleType === 'cron' && !parseCronExpr(val.cronExpr)) {
    add('cronExpr must be a valid 5-field cron expression (e.g. "0 9 * * 1-5")', 'cronExpr');
  }
}

/** POST /api/cron/jobs — full job definition. */
export const CronJobSchema = CronJobBaseSchema.superRefine(refineCronJob);

/** PUT /api/cron/jobs/:id — partial update. */
export const CronJobUpdateSchema = CronJobBaseSchema.partial();

/** PUT /api/cron/jobs/:id/enabled */
export const CronJobEnabledSchema = z.object({ enabled: z.boolean() });

/** POST /api/generate-plan */
export const GeneratePlanSchema = z.object({
  taskDescription: z.string().min(1).max(100000),
  detailLevel: z.enum(['brief', 'standard', 'detailed']).optional(),
});

/** POST /api/generate-plan-detailed */
export const GeneratePlanDetailedSchema = z.object({
  taskDescription: z.string().min(1).max(100000),
  caseName: z.string().max(200).optional(),
});

/** POST /api/cancel-plan-generation */
export const CancelPlanSchema = z.object({
  orchestratorId: z.string().max(200).optional(),
});

/** PATCH /api/sessions/:id/plan/task/:taskId */
export const PlanTaskUpdateSchema = z.object({
  status: z.enum(['pending', 'in_progress', 'completed', 'failed', 'blocked']).optional(),
  error: z.string().max(10000).optional(),
  incrementAttempts: z.boolean().optional(),
});

/** POST /api/sessions/:id/plan/task (add task) */
export const PlanTaskAddSchema = z.object({
  content: z.string().min(1).max(10000),
  priority: z.enum(['P0', 'P1', 'P2']).optional(),
  verificationCriteria: z.string().max(10000).optional(),
  dependencies: z.array(z.string().max(200)).optional(),
  insertAfter: z.string().max(200).optional(),
});

/** POST /api/sessions/:id/respawn/enable */
export const RespawnEnableSchema = z.object({
  config: RespawnConfigSchema.optional(),
  durationMinutes: z.number().int().min(1).max(14400).optional(),
});

// ========== Ralph Loop ==========

/** POST /api/ralph-loop/start */
export const RalphLoopStartSchema = z.object({
  caseName: z
    .string()
    .regex(/^[a-zA-Z0-9_-]+$/, 'Invalid case name format')
    .optional()
    .default('testcase'),
  taskDescription: z.string().min(1).max(100000),
  completionPhrase: z.string().max(100).default('COMPLETE'),
  maxIterations: z.number().int().min(0).max(1000).nullable().default(10),
  enableRespawn: z.boolean().default(false),
  /** ConclaveHub: run the loop as this persistent agent (its memory snapshot and tools). */
  agentId: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,39}$/, 'Invalid agent id')
    .optional(),
  envOverrides: safeEnvOverridesSchema,
  /** Claude CLI effort level (soft default via --settings, switchable in-session via /effort) */
  effort: effortLevelSchema,
  /** Claude advisor model (soft default via --settings, switchable in-session via /advisor) */
  advisorModel: advisorModelSchema,
  planItems: z
    .array(
      z.object({
        content: z.string(),
        priority: z.string().optional(),
        enabled: z.boolean().default(true),
      })
    )
    .optional(),
});

// ========== Orchestrator Loop ==========

/** POST /api/orchestrator/start */
export const OrchestratorStartSchema = z.object({
  goal: z.string().min(1).max(100000),
  config: z
    .object({
      plannerModel: z.string().max(100).optional(),
      researchEnabled: z.boolean().optional(),
      autoApprove: z.boolean().optional(),
      maxPhaseRetries: z.number().int().min(1).max(10).optional(),
      phaseTimeoutMs: z.number().int().min(60000).max(7200000).optional(),
      enableTeamAgents: z.boolean().optional(),
      maxParallelSessions: z.number().int().min(1).max(10).optional(),
      verificationMode: z.enum(['strict', 'moderate', 'lenient']).optional(),
      compactBetweenPhases: z.boolean().optional(),
    })
    .optional(),
});

/** POST /api/orchestrator/reject */
export const OrchestratorRejectSchema = z.object({
  feedback: z.string().min(1).max(10000),
});
