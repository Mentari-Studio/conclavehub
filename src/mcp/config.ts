/**
 * @fileoverview Settings and limits of the ConclaveHub MCP server.
 */
import { type AgentContext } from '../cli-agent.js';
import { credentialsFrom, readConclaveHubEnvFile } from '../conclavehub-credentials.js';
import { readAgentToken } from '../web/conclavehub-auth.js';

/** Default wait: under Codex's 60 s MCP tool timeout, so a default call never gets cut off. */
export const DEFAULT_WAIT_MS = 45_000;

/** The server's own ceiling for one wait (`MAX_WAIT_MS` in config/agent-wait.ts). */
export const MAX_WAIT_MS = 600_000;

/** Cap on text handed back to the model, so one read cannot flood its context. */
export const MAX_OUTPUT_CHARS = 40_000;

/** Agent-scratch label for a case directory a start_session CREATES (agent-case-marker.ts). */
export const MCP_AGENT_ORIGIN = 'conclavehub-mcp';

export const WAIT_SIGNALS = ['stop', 'idle', 'exit', 'working', 'blocked'] as const;

// ─────────────────────────────────────────────────────────────────────────────
// Configuration
// ─────────────────────────────────────────────────────────────────────────────

export interface McpConfig {
  /** ConclaveHub server URL; undefined = not configured, and every tool says how to fix it. */
  apiUrl?: string;
  /** Why the URL given was refused, when one was given. */
  urlError?: string;
  /** This process's own session, when it runs inside a ConclaveHub pane. */
  selfId?: string;
  auth?: AgentContext['auth'];
  agentToken?: string;
  /** `--allow-any-session`: prompt, interrupt and delete sessions this server did not start. */
  allowAnySession: boolean;
  version: string;
}

/**
 * Resolve the configuration from flags and the environment. Never guesses a URL: only
 * `--url` or `CONCLAVEHUB_API_URL` set one. A session id counts only inside a ConclaveHub pane
 * (`CONCLAVEHUB_MUX=1`); a desktop client's environment has no session of its own.
 */
export function resolveMcpConfig(
  options: { url?: string; allowAnySession?: boolean; version: string },
  env: NodeJS.ProcessEnv = process.env,
  envFile: () => Record<string, string> = readConclaveHubEnvFile
): McpConfig {
  const raw = (options.url ?? env.CONCLAVEHUB_API_URL ?? '').trim();
  let apiUrl: string | undefined;
  let urlError: string | undefined;
  if (raw) {
    try {
      const url = new URL(raw);
      if (url.protocol === 'http:' || url.protocol === 'https:') apiUrl = raw.replace(/\/+$/, '');
      else urlError = `"${raw}" is not an http(s) URL`;
    } catch {
      urlError = `"${raw}" is not a valid URL`;
    }
  }
  const selfId = env.CONCLAVEHUB_MUX === '1' ? env.CONCLAVEHUB_SESSION_ID?.trim() || undefined : undefined;
  const credentials = credentialsFrom(env, envFile());
  return {
    apiUrl,
    urlError,
    selfId,
    auth: credentials.password ? credentials : undefined,
    agentToken: selfId ? readAgentToken(env) : undefined,
    allowAnySession: Boolean(options.allowAnySession),
    version: options.version,
  };
}
