/**
 * @fileoverview The command line that starts a CLI in a local pane.
 */
import {
  type AntigravityConfig,
  type ClaudeMode,
  type CodexConfig,
  type CopilotConfig,
  type DeepSeekConfig,
  type EffortLevel,
  type GeminiConfig,
  type GrokConfig,
  type JcodeConfig,
  type OmpConfig,
  type OpenCodeConfig,
  type PiConfig,
  type SessionMode,
  type StatusLineExporter,
} from '../types.js';
import { getCli } from '../config/cli-registry/registry.js';
import { buildSpawnCommandFromRegistry, launchGatePasses } from '../session-cli-registry-bridge.js';
import { keepWarmOn } from '../prompt-cache-keepwarm.js';
import { renderLaunchCommandsAsBash } from '../config/cli-registry/argv.js';
import { buildSpawnPlan } from '../launch-plan.js';

/**
 * Build Claude CLI permission flags for the tmux command string.
 * Validates allowedTools to prevent command injection.
 */
export function buildClaudePermissionFlags(claudeMode?: ClaudeMode, allowedTools?: string): string {
  const mode = claudeMode || 'dangerously-skip-permissions';
  switch (mode) {
    case 'dangerously-skip-permissions':
      return ' --dangerously-skip-permissions';
    case 'auto':
      return ' --permission-mode auto';
    case 'allowedTools':
      if (allowedTools) {
        // Sanitize: allow tool names with patterns like Bash(git:*), space/comma-separated
        // Block shell metacharacters: ; & | $ ` \ { } < > ' " newlines
        const hasDangerousChars = /[;&|$`\\{}<>'"[\]\n\r]/.test(allowedTools);
        if (!hasDangerousChars) {
          return ` --allowedTools "${allowedTools}"`;
        }
      }
      // Fall back to normal mode if tools are invalid or missing
      return '';
    case 'normal':
      return '';
  }
}

/**
 * Build the codex CLI command.
 *
 * Kept as a named wrapper purely because callers (and `test/tmux-manager.test.ts`) reach for
 * it directly; the command itself is registry data now, like every other CLI's. The `??`
 * fallback covers a registry in which codex has been disabled or removed — this function
 * promises a string, so it degrades to the bare binary rather than throwing.
 */
export function buildCodexCommand(config?: CodexConfig): string {
  const entry = getCli('codex');
  if (!entry) return 'codex';
  return buildSpawnCommandFromRegistry(entry, { mode: 'codex', sessionId: '', codexConfig: config }) ?? 'codex';
}

/**
 * Whether a launch carries `idleCompaction: false` in its one `--settings` JSON: keep-warm on
 * at launch (`keepWarmOn`), the statusLine exporter injected (without its `prompt_cache` reports
 * keep-warm cannot run, and the opt-out alone would only cost the user Claude Code's own idle
 * compaction), and the CLI's `idleCompactionSetting` gate passed, fail-closed like `--name`:
 * an unknown version means no key. Pure; `claudeCliVersion` as in buildSpawnCommand.
 */
export function decideIdleCompactionOptOut(o: {
  mode: SessionMode;
  statusLine: StatusLineExporter | undefined;
  keepWarm: boolean | undefined;
  keepWarmDefault: boolean;
  spawnedByAgent: boolean | undefined;
  claudeCliVersion?: string | null;
}): boolean {
  return (
    o.statusLine === 'injected' &&
    keepWarmOn(o.keepWarm, o.keepWarmDefault, !!o.spawnedByAgent) &&
    launchGatePasses(o.mode, 'idleCompactionSetting', o.claudeCliVersion)
  );
}

export function buildSpawnCommand(options: {
  mode: SessionMode;
  sessionId: string;
  model?: string;
  claudeMode?: ClaudeMode;
  allowedTools?: string;
  openCodeConfig?: OpenCodeConfig;
  codexConfig?: CodexConfig;
  geminiConfig?: GeminiConfig;
  antigravityConfig?: AntigravityConfig;
  piConfig?: PiConfig;
  grokConfig?: GrokConfig;
  copilotConfig?: CopilotConfig;
  jcodeConfig?: JcodeConfig;
  deepSeekConfig?: DeepSeekConfig;
  ompConfig?: OmpConfig;
  resumeSessionId?: string;
  effort?: EffortLevel;
  /** Claude advisor model, merged into the launch's one `--settings` JSON (see buildAdvisorSettings). */
  advisorModel?: string;
  /** Resolved by resolveStatusLineCliCommand (hooks-config.ts) — undefined skips the exporter. Claude only. */
  statusLineCommand?: string;
  /** Add `idleCompaction: false` to the launch's one `--settings` JSON (see decideIdleCompactionOptOut). */
  idleCompactionOff?: boolean;
  /** Name pinned on claude as `--name` (version-gated, sanitized; local spawns only). By default only a user-chosen name; `pinCliSessionName` pins every tab name: see `Session.cliPinnedName`. */
  sessionName?: string;
  /**
   * CLI version for the launch template's version gates (claude's `--name`, codex's
   * `--no-daemon`). Omitted = probe the mode's own local CLI (resolveSessionCliVersion;
   * null under vitest). The name predates the second gated CLI. Tests inject a value here; the
   * docker/remote paths never see this builder's output, which is what keeps the
   * gate measuring the RIGHT binary, the local one.
   */
  claudeCliVersion?: string | null;
  /** Session working directory, forwarded to the registry bridge for worktree `.git` detection. */
  workingDir?: string;
}): string {
  return renderLaunchCommandsAsBash(buildSpawnPlan(options).commands);
}

/** Resume ids are UUID-ish; reject anything with shell metacharacters (defensive). */
export const RESUME_ID_SAFE = /^[A-Za-z0-9._-]+$/;

/**
 * Append the CLI-specific resume flag to a pane command (codex/gemini/antigravity). Only fires
 * when the in-container tmux is RE-CREATED (`new-session -A` makes the flag inert
 * on a live reattach), i.e. exactly when the previous live agent was lost and we
 * want to resume the conversation from the bind-mounted transcript. Claude mode
 * uses claudeDockerPaneCommand instead.
 */
export function appendResumeFlag(modeCommand: string, mode: SessionMode, resumeId: string): string {
  if (!RESUME_ID_SAFE.test(resumeId)) return modeCommand;
  // The append-only sibling of the full launch spec: this bolts a resume onto an ALREADY
  // built command, for the docker "the in-container tmux was re-created" path. An entry with
  // no `resumeAppend` has no resume form to append (shell, opencode — opencode's docker
  // resume rides its own config object instead).
  const append = getCli(mode)?.launch.resumeAppend;
  if (!append) return modeCommand;
  return append.style === 'flag'
    ? `${modeCommand} ${append.flag} ${resumeId}`
    : `${modeCommand} ${append.token} ${resumeId}`;
}
