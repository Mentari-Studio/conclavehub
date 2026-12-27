/**
 * @fileoverview Claude Code hooks configuration generator.
 *
 * Generates `.claude/settings.local.json` with hook definitions that POST
 * to ConclaveHub's `/api/hook-event` endpoint when Claude Code fires hooks.
 * Uses `$CONCLAVEHUB_API_URL`, `$CONCLAVEHUB_SESSION_ID`, and `$CONCLAVEHUB_HOOK_SECRET_FILE`
 * env vars (set on every managed session) so the config is static per case
 * directory and free of secret values.
 *
 * Key exports:
 * - `generateHooksConfig()` — returns hooks object for settings.local.json
 * - `writeHooksConfig(casePath)` — writes hooks + env config to disk
 * - `applyWorkspaceHooks(workspace, install?)` — the ONE install-vs-refresh decision
 *   point every claude-session create path routes through (see its doc comment)
 * - `ensureConclaveHubHooks(casePath)` — safely installs/updates hooks for a managed case
 *
 * Hook events generated: `idle_prompt`, `permission_prompt`, `elicitation_dialog`,
 * `elicitation_complete`, `elicitation_response`, `stop`, `teammate_idle`,
 * `task_completed`
 *
 * Hook categories: `Notification` (5 matchers), `Stop` (1), `SubagentStop` (1),
 * `TeammateIdle` (1), `TaskCompleted` (1), `PostToolUse` (1 self-contained
 * background Bash rewake)
 *
 * @dependencies types (HookEventType), config/auth-config (HOOK_TIMEOUT_SECONDS)
 * @consumedby web/server (session creation), session-cli-builder (env setup)
 *
 * @module hooks-config
 */

export {
  SAFE_BIN_MARKER,
  SAFE_BIN_NAMES,
  generateBackgroundWakeScript,
  buildWindowsSafeBinCmd,
  ensureSafeBinDir,
  generateDestructiveCommandGuardScript,
  generateSubagentStopGuardScript,
} from './hooks-config/guard-scripts.js';
export { settingsWriteBlocker } from './hooks-config/settings-file.js';
export {
  agentStopHookCommand,
  agentToolHookCommand,
  TOOL_UNANSWERED,
  agentConversationHookCommand,
  generateHooksConfig,
  stripCaseEnvKeys,
  updateCaseModel,
  writeHooksConfig,
  ensureConclaveHubHooks,
  refreshStaleConclaveHubHooks,
  applyWorkspaceHooks,
} from './hooks-config/case-hooks.js';
export {
  generateStatusLineCommand,
  applyStatusLineConfig,
  findEffectiveUserStatusLineCommand,
  ensureStatusLineExporterScript,
  resolveStatusLineCliCommand,
} from './hooks-config/statusline.js';
export {
  readPlanUsageTelemetryEnabled,
  readPinCliSessionNameEnabled,
  readKeepWarmSettings,
  readKeepWarmSettingsOrThrow,
  readGitFetchSettings,
} from './hooks-config/settings-readers.js';
export {
  type AgentSkillApplyResult,
  installAgentSkillInto,
  seedAgentSessionPreamble,
  removeAgentSessionPreamble,
  pruneAgentSessionPreambles,
  refreshUserAgentSkill,
  removeAgentSkillFrom,
  CLAUDE_AGENT_SKILL_DIR,
  agentSkillDir,
  agentSkillDirFor,
  applyAgentSkill,
} from './hooks-config/agent-skill.js';
export {
  OMP_APPROVAL_HOOK_DIR,
  OMP_APPROVAL_HOOK_FILE,
  generateOmpApprovalHook,
  applyApprovalHookFile,
} from './hooks-config/omp-approval-hook.js';
