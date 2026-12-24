/**
 * @fileoverview Types of the session's public surface.
 */
import {
  SessionConfig,
  NiceConfig,
  type ClaudeMode,
  type SessionMode,
  type OpenCodeConfig,
  type CodexConfig,
  type EffortLevel,
  type GeminiConfig,
  type AntigravityConfig,
  type PiConfig,
  type GrokConfig,
  type CopilotConfig,
  type JcodeConfig,
  type DeepSeekConfig,
  type OmpConfig,
  type SessionRemote,
  type SessionDocker,
  type SessionNameSource,
  type PaneExit,
  type SessionAdopt,
  type PromptCacheStatus,
} from '../types.js';
import type { TerminalMultiplexer, MuxSession } from '../mux-interface.js';
import type { SessionAttachmentHistoryItem, DisplayModel } from '../types/session.js';

export type ResizeViewportType = 'mobile' | 'tablet' | 'desktop';

/**
 * Represents a JSON message from Claude CLI's stream-json output format.
 * Messages are newline-delimited JSON objects parsed from PTY output.
 */
export interface ClaudeMessage {
  /** Message type indicating the role or purpose */
  type: 'system' | 'assistant' | 'user' | 'result';
  /** Optional subtype for further classification */
  subtype?: string;
  /** Claude's internal session identifier */
  session_id?: string;
  /** Message content with optional token usage */
  message?: {
    content: Array<{ type: string; text?: string }>;
    usage?: {
      input_tokens: number;
      output_tokens: number;
    };
  };
  /** Final result text (on result messages) */
  result?: string;
  /** Whether this message represents an error */
  is_error?: boolean;
  /** Total cost in USD (on result messages) */
  total_cost_usd?: number;
  /** Total duration in milliseconds (on result messages) */
  duration_ms?: number;
}

/** Everything a session can be created or restored with. */
export type SessionOptions = Partial<SessionConfig> & {
  workingDir: string;
  mode?: SessionMode;
  name?: string;
  /**
   * Who owns the name (see `SessionNameSource`). Omitted, it is inferred
   * from the name: ConclaveHub's own `w<n>-<case>` placeholders (or no name)
   * stay eligible for auto-naming, anything else counts as the user's.
   */
  nameSource?: SessionNameSource;
  /** Terminal multiplexer instance (tmux) */
  mux?: TerminalMultiplexer;
  /** Whether to use multiplexer wrapping */
  useMux?: boolean;
  /** Existing mux session for restored sessions */
  muxSession?: MuxSession;
  niceConfig?: NiceConfig; // Nice prioritying configuration
  /** Claude model override (e.g., 'opus', 'sonnet', 'haiku') */
  model?: string;
  /** Claude CLI startup permission mode */
  claudeMode?: ClaudeMode;
  /** Comma-separated allowed tools (for 'allowedTools' mode) */
  allowedTools?: string;
  /** OpenCode configuration (only for mode === 'opencode') */
  openCodeConfig?: OpenCodeConfig;
  /** Codex configuration (only for mode === 'codex') */
  codexConfig?: CodexConfig;
  /** Gemini configuration (only for mode === 'gemini') */
  geminiConfig?: GeminiConfig;
  /** Antigravity configuration (only for mode === 'antigravity') */
  antigravityConfig?: AntigravityConfig;
  /** Pi configuration (only for mode === 'pi') */
  piConfig?: PiConfig;
  /** Grok configuration (only for mode === 'grok') */
  grokConfig?: GrokConfig;
  copilotConfig?: CopilotConfig;
  /** jcode configuration (only for mode === 'jcode') */
  jcodeConfig?: JcodeConfig;
  /** DeepSeek Harness configuration (only for mode === 'deepseek') */
  deepSeekConfig?: DeepSeekConfig;
  /** OMP configuration (only for mode === 'omp') */
  ompConfig?: OmpConfig;
  /** Resume a previous Claude conversation (used after server reboot) */
  resumeSessionId?: string;
  /** Extra env vars exported to the CLI at spawn time (no disk persistence) */
  envOverrides?: Record<string, string>;
  /** Claude CLI effort level (soft default via --settings, switchable in-session via /effort) */
  effort?: EffortLevel;
  /** Claude advisor model (soft default via --settings, switchable in-session via /advisor) */
  advisorModel?: string;
  /** tmux history-limit (scrollback lines) allocated when this session's pane is created. */
  tmuxHistoryLimit?: number;
  /** Restored per-session attachment history. May include server-private external paths. */
  attachmentHistory?: SessionAttachmentHistoryItem[];
  /** Restored wall-clock ms of the pane's last Enter (see `lastSubmitAt`). */
  lastSubmitAt?: number;
  /** Restored last non-keep-alive submit (see `lastRealPromptAt`). */
  lastRealPromptAt?: number;
  /** Restored prompt-cache keep-warm choice (see `keepWarmEnabled`). */
  keepWarmEnabled?: boolean;
  /** Restored Git fetch override for this session (see `gitFetchEnabled`). */
  gitFetchEnabled?: boolean;
  /** Restored Git fetch interval for this session (see `gitFetchIntervalSeconds`). */
  gitFetchIntervalSeconds?: number;
  /** Restored conversation chain, oldest first (see `claudeSessionChain`). */
  claudeSessionChain?: string[];
  /** Restored agent-exit observation for this session's pane (see `paneExit`). */
  paneExit?: PaneExit;
  /** The previous run's `displayModel`; a CLI-reported one is restored (see `displayModel`). */
  displayModel?: DisplayModel;
  /** The previous run's last prompt-cache report, restored so the readout is not blank (see `promptCache`). */
  promptCache?: PromptCacheStatus;
  /** This session was rebuilt from the tmux socket, so its metadata is a guess. */
  discoveredMuxSession?: boolean;
  /** Restored wall-clock ms of the pane's last output (recovery only; see `_wireActivityAt`). */
  lastActivityAt?: number;
  /** Remote execution metadata for sessions launched through SSH inside local tmux. */
  remote?: SessionRemote;
  /** Docker execution metadata for sessions launched inside a container via local tmux. */
  docker?: SessionDocker;
  /** Adoption metadata for a wrapper around a human-started tmux session. */
  adopt?: SessionAdopt;
  /** Owning username (multi-user mode); undefined in single-user. */
  owner?: string;
  /** Session that spawned this one — tab lineage decoration, resolved by the caller. */
  parentSessionId?: string;
};
