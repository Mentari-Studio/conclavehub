/**
 * @fileoverview States, options and defaults of the respawn controller.
 */
import { type AiCheckState } from '../ai-idle-checker.js';
import {
  AI_CHECK_MODEL,
  AI_IDLE_CHECK_COOLDOWN_MS,
  AI_IDLE_CHECK_MAX_CONTEXT,
  AI_IDLE_CHECK_TIMEOUT_MS,
  AI_PLAN_CHECK_COOLDOWN_MS,
  AI_PLAN_CHECK_MAX_CONTEXT,
  AI_PLAN_CHECK_TIMEOUT_MS,
} from '../config/ai-defaults.js';

// ========== Constants ==========

// COMPLETION_TIME_PATTERN moved to ./respawn-patterns.ts

/** Pre-filter: numbered option pattern for plan mode detection */
export const PLAN_MODE_OPTION_PATTERN = /\d+\.\s+(Yes|No|Type|Cancel|Skip|Proceed|Approve|Reject)/i;

/** Pre-filter: selection indicator arrow for plan mode detection */
export const PLAN_MODE_SELECTOR_PATTERN = /[❯>]\s*\d+\./;

// Note: The old '↵ send' indicator is no longer reliable in Claude Code 2024+
// Detection now uses completion message patterns ("for Xm Xs") instead.

// ========== Detection Layer Types ==========

/**
 * Detection layers for multi-signal idle detection.
 * Each layer provides a confidence signal that Claude has finished working.
 */
/** Active timer info for UI display */
export interface ActiveTimerInfo {
  name: string;
  remainingMs: number;
  totalMs: number;
}

export interface DetectionStatus {
  /** Layer 0: Stop hook received (highest priority - definitive signal) */
  stopHookReceived: boolean;
  /** Timestamp when Stop hook was received */
  stopHookTime: number | null;
  /** Layer 0: idle_prompt notification received (definitive signal) */
  idlePromptReceived: boolean;
  /** Timestamp when idle_prompt was received */
  idlePromptTime: number | null;

  /** Layer 1: Completion message detected ("for Xm Xs") */
  completionMessageDetected: boolean;
  /** Timestamp when completion message was last seen */
  completionMessageTime: number | null;

  /** Layer 2: Output silence - no new output for threshold duration */
  outputSilent: boolean;
  /** Milliseconds since last output */
  msSinceLastOutput: number;

  /** Layer 3: Token count stability - tokens haven't changed */
  tokensStable: boolean;
  /** Last observed token count */
  lastTokenCount: number;
  /** Milliseconds since token count changed */
  msSinceTokenChange: number;

  /** Layer 4: Working patterns absent - no spinners/activity words */
  workingPatternsAbsent: boolean;
  /** Milliseconds since last working pattern */
  msSinceLastWorking: number;

  /** Layer 5: AI idle check status */
  aiCheck: AiCheckState | null;

  /** Overall confidence level (0-100) */
  confidenceLevel: number;

  /** Human-readable status for UI */
  statusText: string;

  /** What the controller is currently waiting for */
  waitingFor: string;

  /** Active countdown timers */
  activeTimers: ActiveTimerInfo[];

  /** Recent action log entries (last 10) */
  recentActions: ActionLogEntry[];

  /** Current phase description */
  currentPhase: string;

  /** Next expected action */
  nextAction: string;

  /** Stuck-state detection metrics */
  stuckState: {
    /** How long the controller has been in the current state (ms) */
    currentStateDurationMs: number;
    /** Warning threshold (ms) */
    warningThresholdMs: number;
    /** Recovery threshold (ms) */
    recoveryThresholdMs: number;
    /** Number of recovery attempts made */
    recoveryAttempts: number;
    /** Maximum allowed recoveries */
    maxRecoveries: number;
    /** Whether a warning has been emitted for current state */
    isWarned: boolean;
  };
}

// ========== Type Definitions ==========

/**
 * Respawn sequence states.
 *
 * The controller cycles through these states:
 * ```
 * WATCHING → SENDING_UPDATE → WAITING_UPDATE →
 *   SENDING_CLEAR → WAITING_CLEAR →
 *   SENDING_INIT → WAITING_INIT →
 *   MONITORING_INIT → (maybe SENDING_KICKSTART → WAITING_KICKSTART) →
 *   WATCHING (repeat)
 * ```
 *
 * Steps can be skipped via config (`sendClear: false`, `sendInit: false`).
 */
export type RespawnState =
  /** Watching for idle, ready to start respawn sequence */
  | 'watching'
  /** Completion message detected, waiting for output silence to confirm */
  | 'confirming_idle'
  /** AI checker is analyzing terminal output for IDLE/WORKING verdict */
  | 'ai_checking'
  /** About to send the update docs prompt */
  | 'sending_update'
  /** Waiting for update to complete */
  | 'waiting_update'
  /** About to send /clear command */
  | 'sending_clear'
  /** Waiting for clear to complete */
  | 'waiting_clear'
  /** About to send /init command */
  | 'sending_init'
  /** Waiting for init to complete */
  | 'waiting_init'
  /** Monitoring if /init triggered work */
  | 'monitoring_init'
  /** About to send kickstart prompt */
  | 'sending_kickstart'
  /** Waiting for kickstart to complete */
  | 'waiting_kickstart'
  /** Controller stopped (not running) */
  | 'stopped';

/**
 * Configuration options for the RespawnController.
 */
export interface RespawnConfig {
  /**
   * How long to wait after seeing prompt before considering truly idle.
   * Prevents premature cycling when user is about to type.
   * @default 10000 (10 seconds)
   */
  idleTimeoutMs: number;

  /**
   * The prompt to send when updating docs.
   * Sent at the start of each respawn cycle.
   * @default 'write a brief progress summary to CLAUDE.md noting what you accomplished, then continue working.'
   */
  updatePrompt: string;

  /**
   * Delay between sending steps (ms).
   * Gives Claude time to process each command.
   * @default 1000 (1 second)
   */
  interStepDelayMs: number;

  /**
   * Whether the respawn loop is enabled.
   * When false, start() will be a no-op.
   * @default true
   */
  enabled: boolean;

  /**
   * Whether to send /clear after update prompt completes.
   * Resets Claude's context for fresh start.
   * @default true
   */
  sendClear: boolean;

  /**
   * Whether to send /init after /clear completes.
   * Re-initializes Claude with CLAUDE.md context.
   * @default true
   */
  sendInit: boolean;

  /**
   * Optional prompt to send if /init doesn't trigger work.
   * Used as a fallback when /init completes but Claude doesn't start working.
   * @default undefined
   */
  kickstartPrompt?: string;

  /**
   * Time to wait after completion message before confirming idle (ms).
   * After seeing "for Xm Xs" pattern, waits this long with no new output.
   * @default 10000 (10 seconds)
   */
  completionConfirmMs: number;

  /**
   * Fallback timeout when no output received at all (ms).
   * If no terminal output for this duration, assumes idle even without completion message.
   * @default 30000 (30 seconds)
   */
  noOutputTimeoutMs: number;

  /**
   * Whether to auto-accept plan mode prompts by pressing Enter.
   * When Claude enters plan mode and presents a plan for approval, output stops
   * without a completion message. This feature detects that state and sends Enter
   * to accept the plan. Does NOT auto-accept AskUserQuestion prompts (those are
   * blocked via the elicitation_dialog hook signal).
   * @default true
   */
  autoAcceptPrompts: boolean;

  /**
   * Delay before auto-accepting plan mode prompts (ms).
   * After no output for this duration AND no completion message detected
   * AND no elicitation dialog signaled, sends Enter to accept the plan.
   * Must be shorter than noOutputTimeoutMs.
   * @default 8000 (8 seconds)
   */
  autoAcceptDelayMs: number;

  /**
   * Whether AI idle check is enabled.
   * When enabled, spawns a fresh Claude CLI to analyze terminal output
   * and provide a definitive IDLE/WORKING verdict before starting respawn.
   * @default true
   */
  aiIdleCheckEnabled: boolean;

  /**
   * Model to use for AI idle check.
   * @default 'claude-opus-4-5-20251101'
   */
  aiIdleCheckModel: string;

  /**
   * Maximum characters of terminal buffer to send to AI checker.
   * @default 16000
   */
  aiIdleCheckMaxContext: number;

  /**
   * Timeout for the AI check in ms.
   * @default 90000 (90 seconds)
   */
  aiIdleCheckTimeoutMs: number;

  /**
   * Cooldown after WORKING verdict in ms.
   * @default 180000 (3 minutes)
   */
  aiIdleCheckCooldownMs: number;

  /**
   * Whether AI plan mode check is enabled for auto-accept.
   * When enabled, spawns a fresh Claude CLI to confirm the terminal is
   * showing a plan mode approval prompt before auto-accepting.
   * @default true
   */
  aiPlanCheckEnabled: boolean;

  /**
   * Model to use for AI plan mode check.
   * @default 'claude-opus-4-5-20251101' (thinking enabled by default)
   */
  aiPlanCheckModel: string;

  /**
   * Maximum characters of terminal buffer to send to plan checker.
   * @default 8000
   */
  aiPlanCheckMaxContext: number;

  /**
   * Timeout for the AI plan check in ms.
   * @default 60000 (60 seconds, allows time for thinking)
   */
  aiPlanCheckTimeoutMs: number;

  /**
   * Cooldown after NOT_PLAN_MODE verdict in ms.
   * @default 30000 (30 seconds)
   */
  aiPlanCheckCooldownMs: number;

  /**
   * Enable stuck-state detection.
   * Detects when the controller stays in the same state for too long.
   * @default true
   */
  stuckStateDetectionEnabled: boolean;

  /**
   * Threshold for stuck-state warning in ms.
   * If state doesn't change for this duration, emits a warning.
   * @default 300000 (5 minutes)
   */
  stuckStateWarningMs: number;

  /**
   * Threshold for stuck-state recovery in ms.
   * If state doesn't change for this duration, triggers recovery action.
   * @default 600000 (10 minutes)
   */
  stuckStateRecoveryMs: number;

  /**
   * Maximum consecutive stuck-state recoveries before giving up.
   * @default 3
   */
  maxStuckRecoveries: number;

  // ========== P2-001: Adaptive Timing ==========

  /**
   * Enable adaptive timing based on historical patterns.
   * Adjusts completion confirm timeout dynamically.
   * @default true
   */
  adaptiveTimingEnabled?: boolean;

  /**
   * Minimum adaptive completion confirm timeout (ms).
   * @default 5000
   */
  adaptiveMinConfirmMs?: number;

  /**
   * Maximum adaptive completion confirm timeout (ms).
   * @default 30000
   */
  adaptiveMaxConfirmMs?: number;

  // ========== P2-002: Skip-Clear Optimization ==========

  /**
   * Skip /clear when context usage is low.
   * @default true
   */
  skipClearWhenLowContext?: boolean;

  /**
   * Context threshold percentage below which to skip /clear.
   * @default 30
   */
  skipClearThresholdPercent?: number;

  // ========== P2-004: Cycle Metrics ==========

  /**
   * Enable tracking of respawn cycle metrics.
   * @default true
   */
  trackCycleMetrics?: boolean;

  // ========== P2-001: Confidence Scoring ==========

  /**
   * Minimum confidence level required to trigger idle detection.
   * Below this threshold, the controller waits for more signals.
   * @default 65
   */
  minIdleConfidence?: number;

  /**
   * Confidence weight for completion message detection.
   * @default 40
   */
  confidenceWeightCompletion?: number;

  /**
   * Confidence weight for output silence.
   * @default 25
   */
  confidenceWeightSilence?: number;

  /**
   * Confidence weight for token stability.
   * @default 20
   */
  confidenceWeightTokens?: number;

  /**
   * Confidence weight for working pattern absence.
   * @default 15
   */
  confidenceWeightNoWorking?: number;
}

/**
 * Events emitted by RespawnController.
 *
 * @event stateChanged - Fired when state machine transitions
 * @event respawnCycleStarted - Fired when a new cycle begins
 * @event respawnCycleCompleted - Fired when a cycle finishes
 * @event stepSent - Fired when a command is sent to the session
 * @event stepCompleted - Fired when a step finishes (ready indicator detected)
 * @event detectionUpdate - Fired when detection status changes (for UI)
 * @event error - Fired on errors
 * @event log - Fired for debug logging
 */
/** Action log entry for detailed UI feedback */
export interface ActionLogEntry {
  type: string;
  detail: string;
  timestamp: number;
}

/**
 * Convert milliseconds to a non-negative whole number of seconds for countdown display.
 * Rounds up so that e.g. 1200 ms shows as 2 s (never under-reports remaining time).
 */
export function formatRemainingSeconds(ms: number): number {
  return Math.max(0, Math.ceil(ms / 1000));
}

/** Default configuration values */
export const DEFAULT_CONFIG: RespawnConfig = {
  idleTimeoutMs: 10000, // 10 seconds of no activity after prompt (legacy, still used as fallback)
  updatePrompt: 'write a brief progress summary to CLAUDE.md noting what you accomplished, then continue working.',
  interStepDelayMs: 1000, // 1 second between steps
  enabled: true,
  sendClear: true, // send /clear after update prompt
  sendInit: true, // send /init after /clear
  completionConfirmMs: 10000, // 10 seconds of silence after completion message
  noOutputTimeoutMs: 30000, // 30 seconds fallback if no output at all
  autoAcceptPrompts: true, // auto-accept numbered selection menus (plan approvals + question dialogs)
  autoAcceptDelayMs: 8000, // 8 seconds before auto-accepting
  aiIdleCheckEnabled: true, // use AI to confirm idle state
  aiIdleCheckModel: AI_CHECK_MODEL,
  aiIdleCheckMaxContext: AI_IDLE_CHECK_MAX_CONTEXT,
  aiIdleCheckTimeoutMs: AI_IDLE_CHECK_TIMEOUT_MS,
  aiIdleCheckCooldownMs: AI_IDLE_CHECK_COOLDOWN_MS,
  aiPlanCheckEnabled: true, // use AI to confirm plan mode before auto-accept
  aiPlanCheckModel: AI_CHECK_MODEL,
  aiPlanCheckMaxContext: AI_PLAN_CHECK_MAX_CONTEXT,
  aiPlanCheckTimeoutMs: AI_PLAN_CHECK_TIMEOUT_MS,
  aiPlanCheckCooldownMs: AI_PLAN_CHECK_COOLDOWN_MS,
  stuckStateDetectionEnabled: true, // detect stuck states
  stuckStateWarningMs: 300000, // 5 minutes warning threshold
  stuckStateRecoveryMs: 600000, // 10 minutes recovery threshold
  maxStuckRecoveries: 3, // max recovery attempts
  // P2-001: Adaptive timing
  adaptiveTimingEnabled: true, // Use adaptive timing based on historical patterns
  adaptiveMinConfirmMs: 5000, // Minimum 5 seconds
  adaptiveMaxConfirmMs: 30000, // Maximum 30 seconds
  // P2-002: Skip-clear optimization
  skipClearWhenLowContext: true, // Skip /clear when token count is low
  skipClearThresholdPercent: 30, // Skip if below 30% of max context
  // P2-004: Cycle metrics
  trackCycleMetrics: true, // Track and persist cycle metrics
  // P2-001: Confidence scoring
  minIdleConfidence: 65, // Minimum confidence to trigger idle (0-100)
  confidenceWeightCompletion: 40, // Weight for completion message
  confidenceWeightSilence: 25, // Weight for output silence
  confidenceWeightTokens: 20, // Weight for token stability
  confidenceWeightNoWorking: 15, // Weight for working pattern absence
};
