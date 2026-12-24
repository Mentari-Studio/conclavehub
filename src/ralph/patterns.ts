/**
 * @fileoverview Limits and text patterns the Ralph tracker looks for in terminal output.
 */
import { INACTIVITY_TIMEOUT_MS, STALE_DATA_MAX_AGE_MS } from '../config/server-timing.js';

// ========== Configuration Constants ==========
// Note: MAX_TODOS_PER_SESSION and MAX_LINE_BUFFER_SIZE are imported from config modules

/**
 * Todo items older than this duration (in milliseconds) will be auto-expired.
 * Default: 1 hour
 */
export const TODO_EXPIRY_MS = STALE_DATA_MAX_AGE_MS;

/**
 * Minimum interval between on-demand cleanup checks (in milliseconds).
 * Prevents running cleanup on every data chunk.
 * Default: 30 seconds
 */
export const CLEANUP_THROTTLE_MS = 30 * 1000;

/**
 * Interval for periodic todo expiry cleanup (in milliseconds).
 * Actively purges expired todos even when no terminal data is flowing.
 * Default: 5 minutes
 */
export const TODO_CLEANUP_INTERVAL_MS = INACTIVITY_TIMEOUT_MS;

/**
 * Similarity threshold for todo deduplication.
 * Todos with similarity >= this value are considered duplicates.
 * Range: 0.0 (no similarity) to 1.0 (identical)
 * Default: 0.85 (85% similar)
 */
export const TODO_SIMILARITY_THRESHOLD = 0.85;

/**
 * Similarity threshold for short todo content (<30 chars).
 * Higher threshold reduces false positive deduplication of short strings.
 */
export const SIMILARITY_THRESHOLD_SHORT = 0.95;

/**
 * Similarity threshold for medium-length todo content (30-60 chars).
 * Slightly relaxed compared to short strings.
 */
export const SIMILARITY_THRESHOLD_MEDIUM = 0.9;

/**
 * Debounce interval for event emissions (milliseconds).
 * Prevents UI jitter from rapid consecutive updates.
 * Default: 50ms
 */
export const EVENT_DEBOUNCE_MS = 50;

/**
 * Maximum number of completion phrase entries to track.
 * Prevents unbounded growth if many unique phrases are seen.
 */
export const MAX_COMPLETION_PHRASE_ENTRIES = 50;

/**
 * Common/generic completion phrases that may cause false positives.
 * These phrases are likely to appear in Claude's natural output,
 * making them unreliable as completion signals.
 *
 * P1-002: Configurable false positive prevention
 */
export const COMMON_COMPLETION_PHRASES = new Set([
  'DONE',
  'COMPLETE',
  'FINISHED',
  'OK',
  'YES',
  'TRUE',
  'SUCCESS',
  'READY',
  'COMPLETED',
  'PASSED',
  'END',
  'STOP',
  'EXIT',
]);

/**
 * Minimum recommended phrase length for completion detection.
 * Shorter phrases are more likely to cause false positives.
 */
export const MIN_RECOMMENDED_PHRASE_LENGTH = 6;

// ========== Pre-compiled Regex Patterns ==========
// Pre-compiled for performance (avoid re-compilation on each call)

/**
 * Matches completion phrase tags: `<promise>PHRASE</promise>`
 * Used to detect when Claude signals task completion.
 * Capture group 1: The completion phrase text
 *
 * Supports any characters between tags including:
 * - Uppercase letters: COMPLETE, DONE
 * - Numbers: TASK_123
 * - Underscores: ALL_TASKS_DONE
 * - Hyphens: TESTS-PASS, TIME-COMPLETE
 *
 * Now also tolerates:
 * - Whitespace/newlines inside tags: <promise> COMPLETE </promise>
 * - Case variations in tag names: <Promise>, <PROMISE>
 */
export const PROMISE_PATTERN = /<promise>\s*([^<]+?)\s*<\/promise>/i;

/**
 * Pattern for detecting partial/incomplete promise tags at end of buffer.
 * Used for cross-chunk promise detection when tags are split across PTY writes.
 * Captures:
 * - Group 1: Partial opening tag content after <promise> (may be incomplete)
 */
export const PROMISE_PARTIAL_PATTERN = /<promise>\s*([^<]*)$/i;

// ---------- Todo Item Patterns ----------
// Claude Code outputs todos in multiple formats; we detect all of them

/**
 * Format 1: Markdown checkbox format
 * Matches: "- [ ] Task" or "- [x] Task" (also with * bullet)
 * Capture group 1: Checkbox state ('x', 'X', or ' ')
 * Capture group 2: Task content
 */
export const TODO_CHECKBOX_PATTERN = /^[-*]\s*\[([xX ])\]\s+(.+)$/gm;

/**
 * Format 2: Todo with indicator icons
 * Matches: "Todo: ☐ Task", "Todo: ◐ Task", "Todo: ✓ Task"
 * Capture group 1: Status icon
 * Capture group 2: Task content
 */
export const TODO_INDICATOR_PATTERN = /Todo:\s*(☐|◐|✓|⏳|✅|⌛|🔄)\s+(.+)/g;

/**
 * Format 3: Status in parentheses
 * Matches: "- Task (pending)", "- Task (in_progress)", "- Task (completed)"
 * Capture group 1: Task content
 * Capture group 2: Status string
 */
export const TODO_STATUS_PATTERN = /[-*]\s*(.+?)\s+\((pending|in_progress|completed)\)/g;

/**
 * Format 4: Claude Code native TodoWrite output
 * Matches: "☐ Task", "☒ Task", "◐ Task", "✓ Task"
 * These appear with optional leading whitespace/brackets like "⎿  ☐ Task"
 * Capture group 1: Checkbox icon (☐=pending, ☒=completed, ◐=in_progress, ✓=completed)
 * Capture group 2: Task content (min 3 chars, excludes checkbox icons)
 */
export const TODO_NATIVE_PATTERN = /^[\s⎿]*(☐|☒|◐|✓)\s+([^☐☒◐✓\n]{3,})/gm;

/**
 * Format 5: Claude Code checkmark-based TodoWrite output
 * Matches task creation: "✔ Task #1 created: Fix the bug"
 * Matches task summary: "✔ #1 Fix the bug"
 * Matches status update: "✔ Task #1 updated: status → completed"
 *
 * These are the primary output format of Claude Code's TodoWrite tool.
 */
export const TODO_TASK_CREATED_PATTERN = /✔\s*Task\s*#(\d+)\s*created:\s*(.+)/g;

export const TODO_TASK_SUMMARY_PATTERN = /✔\s*#(\d+)\s+(.+)/g;

export const TODO_TASK_STATUS_PATTERN = /✔\s*Task\s*#(\d+)\s*updated:\s*status\s*→\s*(in progress|completed|pending)/g;

/**
 * Matches plain checkmark TodoWrite output without task numbers.
 * Real Claude Code TodoWrite output: "✔ Create hello.txt with Hello World"
 * This is the most common format in actual usage.
 */
export const TODO_PLAIN_CHECKMARK_PATTERN = /✔\s+(.+)/g;

/**
 * Patterns to exclude from todo detection
 * Prevents false positives from tool invocations and Claude commentary
 */
export const TODO_EXCLUDE_PATTERNS = [
  /^(?:Bash|Search|Read|Write|Glob|Grep|Edit|Task)\s*\(/i, // Tool invocations
  /^(?:I'll |Let me |Now I|First,|Task \d+:|Result:|Error:)/i, // Claude commentary
  /^\S+\([^)]+\)$/, // Generic function call pattern
];

// ---------- Loop Status Patterns ----------
// Note: <promise> tags are handled separately by PROMISE_PATTERN

/**
 * Matches generic loop start messages
 * Examples: "Loop started at", "Starting main loop", "Ralph loop started"
 */
export const LOOP_START_PATTERN = /Loop started at|Starting.*loop|Ralph loop started/i;

/**
 * Matches elapsed time output
 * Example: "Elapsed: 2.5 hours"
 * Capture group 1: Hours as decimal number
 */
export const ELAPSED_TIME_PATTERN = /Elapsed:\s*(\d+(?:\.\d+)?)\s*hours?/i;

/**
 * Matches cycle count indicators (legacy format)
 * Examples: "cycle #5", "respawn cycle #3"
 * Capture groups 1 or 2: Cycle number
 */
export const CYCLE_PATTERN = /cycle\s*#?(\d+)|respawn cycle #(\d+)/i;

// ---------- Ralph Wiggum Plugin Patterns ----------
// Based on the official Ralph Wiggum plugin output format

/**
 * Matches iteration progress indicators
 * Examples: "Iteration 5/50", "[5/50]", "iteration #5", "iter. 3 of 10"
 * Capture groups: (1,2) for "Iteration X/Y" format, (3,4) for "[X/Y]" format
 */
export const ITERATION_PATTERN = /(?:iteration|iter\.?)\s*#?(\d+)(?:\s*(?:\/|of)\s*(\d+))?|\[(\d+)\/(\d+)\]/i;

/**
 * Matches Ralph loop start command or announcement
 * Examples: "/ralph-loop:ralph-loop", "Starting Ralph Wiggum loop", "ralph loop beginning"
 */
export const RALPH_START_PATTERN = /\/ralph-loop|starting ralph(?:\s+wiggum)?\s+loop|ralph loop (?:started|beginning)/i;

/**
 * Matches max iterations configuration
 * Examples: "max-iterations 50", "maxIterations: 50", "max_iterations=50"
 * Capture group 1: Maximum iteration count
 */
export const MAX_ITERATIONS_PATTERN = /max[_-]?iterations?\s*[=:]\s*(\d+)/i;

/**
 * Matches TodoWrite tool usage indicators
 * Examples: "TodoWrite", "todos updated", "Todos have been modified"
 */
export const TODOWRITE_PATTERN = /TodoWrite|todo(?:s)?\s*(?:updated|written|saved)|Todos have been modified/i;

// ---------- Task Completion Detection Patterns ----------

/**
 * Matches "all tasks complete" announcements
 * Examples: "All 8 files have been created", "All tasks completed", "Everything is done"
 * Used to mark all tracked todos as complete at once
 */
export const ALL_COMPLETE_PATTERN =
  /all\s+(?:\d+\s+)?(?:tasks?|files?|items?)\s+(?:have\s+been\s+|are\s+)?(?:completed?|done|finished|created)|completed?\s+all\s+(?:\d+\s+)?tasks?|all\s+done|everything\s+(?:is\s+)?(?:completed?|done)|finished\s+all\s+tasks?/i;

/**
 * Extracts count from "all N items" messages
 * Example: "All 8 files created" → captures "8"
 * Capture group 1: The count
 */
export const ALL_COUNT_PATTERN = /all\s+(\d+)\s+(?:tasks?|files?|items?)/i;

/**
 * Matches individual task completion messages
 * Examples: "Task #5 is done", "marked as completed", "todo 3 finished"
 * Used to update specific todo items by number
 */
export const TASK_DONE_PATTERN =
  /(?:task|item|todo)\s*(?:#?\d+|"\s*[^"]+\s*")?\s*(?:is\s+)?(?:done|completed?|finished)|(?:completed?|done|finished)\s+(?:task|item)\s*(?:#?\d+)?|marking\s+(?:.*?\s+)?(?:as\s+)?completed?|marked\s+(?:.*?\s+)?(?:as\s+)?completed?/i;

// ---------- Utility Patterns ----------

/** Maximum number of task number to content mappings to track */
export const MAX_TASK_MAPPINGS = 100;

// ---------- Priority Detection Patterns ----------
// Pre-compiled for performance; avoids repeated allocation in parsePriority()

/** P0 (Critical) priority patterns - highest severity issues */
export const P0_PRIORITY_PATTERNS = [
  /\bP0\b|\(P0\)|:?\s*P0\s*:/, // Explicit P0
  /\bCRITICAL\b/, // Critical keyword
  /\bBLOCKER\b/, // Blocker
  /\bURGENT\b/, // Urgent
  /\bSECURITY\b/, // Security issues
  /\bCRASH(?:ES|ING)?\b/, // Crash, crashes, crashing
  /\bBROKEN\b/, // Broken
  /\bDATA\s*LOSS\b/, // Data loss
  /\bPRODUCTION\s*(?:DOWN|ISSUE|BUG)\b/, // Production issues
  /\bHOTFIX\b/, // Hotfix
  /\bSEVERITY\s*1\b/, // Severity 1
];

/** P1 (High) priority patterns - important issues requiring attention */
export const P1_PRIORITY_PATTERNS = [
  /\bP1\b|\(P1\)|:?\s*P1\s*:/, // Explicit P1
  /\bHIGH\s*PRIORITY\b/, // High priority
  /\bIMPORTANT\b/, // Important
  /\bBUG\b/, // Bug
  /\bFIX\b/, // Fix (as task type)
  /\bERROR\b/, // Error
  /\bFAIL(?:S|ED|ING|URE)?\b/, // Fail variants
  /\bREGRESSION\b/, // Regression
  /\bMUST\s*(?:HAVE|FIX|DO)\b/, // Must have/fix/do
  /\bSEVERITY\s*2\b/, // Severity 2
  /\bREQUIRED\b/, // Required
];

/** P2 (Medium) priority patterns - lower priority improvements */
export const P2_PRIORITY_PATTERNS = [
  /\bP2\b|\(P2\)|:?\s*P2\s*:/, // Explicit P2
  /\bNICE\s*TO\s*HAVE\b/, // Nice to have
  /\bLOW\s*PRIORITY\b/, // Low priority
  /\bREFACTOR\b/, // Refactor
  /\bCLEANUP\b/, // Cleanup
  /\bIMPROVE(?:MENT)?\b/, // Improve/Improvement
  /\bOPTIMIZ(?:E|ATION)\b/, // Optimize/Optimization
  /\bCONSIDER\b/, // Consider
  /\bWOULD\s*BE\s*NICE\b/, // Would be nice
  /\bENHANCE(?:MENT)?\b/, // Enhance/Enhancement
  /\bTECH(?:NICAL)?\s*DEBT\b/, // Tech debt
  /\bDOCUMENT(?:ATION)?\b/, // Documentation
];
