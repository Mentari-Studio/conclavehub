/**
 * @fileoverview Structured local launch plan and byte-identical bash renderer.
 *
 * Separates "what to run" (`{ file, args, env, cwd, prependPath, ... }`) from
 * "how tmux runs it" (`bash -c "ulimit … && export … && <cmd>"`). The PTY
 * daemon spawns `file` + `args` directly; `TmuxManager` calls
 * `renderPlanAsBash(plan)` so Linux/macOS tmux launches remain byte-identical.
 *
 * @module launch-plan
 */

import { existsSync } from 'node:fs';
import { existingAgentHome, existingMcpConfigPath, existingOpencodeMcpConfigPath } from './agents/snapshot.js';
import { dataPath } from './config/instance.js';
import { customModelConfigDir } from './custom-model-injection-apply.js';
import { getCli } from './config/cli-registry/registry.js';
import { renderLaunchCommandsAsBash, type LaunchCommand, type RenderedLaunch } from './config/cli-registry/argv.js';
import { buildLaunchCommandFromRegistry, type SpawnBridgeOptions } from './session-cli-registry-bridge.js';
import { DEFAULT_NICE_CONFIG, type NiceConfig, type SessionMode } from './types.js';
import { loginShellArgs, resolveLocalShell, wrapWithNice } from './utils/index.js';
import { agentTokenFile } from './web/conclavehub-auth.js';

/** Claude Code native macOS recommendation for avoiding low nofile startup failures. */
export const CLAUDE_CODE_NOFILE_LIMIT = 2147483646;

/**
 * Build the pre-launch `ulimit` command for tmux panes.
 * Avoids `$` variables and command substitution because `fullCmd` is passed
 * inside `bash -c` where an outer shell would expand them.
 */
export function buildNofileLimitCommand(targetLimit = CLAUDE_CODE_NOFILE_LIMIT): string {
  const safeLimit = Number.isSafeInteger(targetLimit) && targetLimit > 0 ? targetLimit : CLAUDE_CODE_NOFILE_LIMIT;
  return `ulimit -Sn ${safeLimit} 2>/dev/null || ulimit -n ${safeLimit} 2>/dev/null || true`;
}

function shellescape(str: string): string {
  return "'" + str.replace(/'/g, "'\\''") + "'";
}

/** Structured launch plan for a local ConclaveHub session. */
export interface LocalLaunchPlan {
  file: string;
  args: string[];
  fallbacks: Array<{ file: string; args: string[] }>;
  cwd: string;
  prependPath: string[];
  env: Record<string, string>;
  unsetEnv: string[];
  niceConfig: NiceConfig;
  nofileLimit: number;
  bashMeta: {
    commands: LaunchCommand[];
    envStatements: string[];
    pathPrefix: string;
  };
}

/**
 * Resolve the primary command (and any fallback commands) for a local spawn,
 * falling back to the user's login shell for `shell` or unregistered modes.
 */
export function buildSpawnPlan(options: SpawnBridgeOptions & { mode: SessionMode }): RenderedLaunch {
  const entry = getCli(options.mode);
  if (entry) {
    const resolved = buildLaunchCommandFromRegistry(entry, options);
    if (resolved !== undefined) return resolved;
  }

  const shell = resolveLocalShell();
  const loginArgs = loginShellArgs(shell).trim().split(/\s+/).filter(Boolean);
  return {
    commands: [
      {
        file: shell,
        args: loginArgs,
        tokens: [{ value: shell, quote: 'single' }, ...loginArgs.map((arg) => ({ value: arg, literal: true }))],
      },
    ],
  };
}

/**
 * Build both the structured env map/unsets (for direct PTY spawn) and the
 * byte-identical bash export/unset statements (for tmux `bash -c`).
 */
export function buildSessionEnvPlan(
  sessionId: string,
  muxName: string,
  mode: SessionMode
): { env: Record<string, string>; unsetEnv: string[]; bashStatements: string[] } {
  const entry = getCli(mode);
  const env: Record<string, string> = {
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
  };
  const unsetEnv: string[] = [];
  const cliEnv: string[] = [];

  for (const name of entry?.env.unset ?? []) {
    unsetEnv.push(name);
    cliEnv.push(`unset ${name}`);
  }

  for (const item of entry?.env.exports ?? []) {
    let rawValue: string | undefined;
    let bashValue: string | undefined;

    if (typeof item.value === 'string') {
      rawValue = item.value;
      bashValue = item.value;
    } else if (item.value.engine === 'conclavehubPrefixedSessionId') {
      rawValue = `conclavehub_${sessionId}`;
      bashValue = rawValue;
    } else if (item.value.engine === 'sessionId') {
      rawValue = sessionId;
      bashValue = rawValue;
    } else if (item.value.engine === 'muxName') {
      rawValue = muxName;
      bashValue = rawValue;
    } else if (item.value.engine === 'agentMcpOpencodeConfigFile') {
      rawValue = existingOpencodeMcpConfigPath(sessionId);
      bashValue = rawValue === undefined ? undefined : shellescape(rawValue);
    } else if (item.value.engine === 'agentMcpConfigFile') {
      rawValue = existingMcpConfigPath(sessionId);
      bashValue = rawValue === undefined ? undefined : shellescape(rawValue);
    }

    if (rawValue !== undefined && bashValue !== undefined) {
      env[item.name] = rawValue;
      cliEnv.push(`export ${item.name}=${bashValue}`);
    }
  }

  const homeSpec = entry?.capabilities.agentHome;
  const home = homeSpec && existingAgentHome(sessionId);
  if (home) {
    const own = { ...homeSpec.env };
    // A custom model already gives the session a folder of its own through the same variable.
    if (homeSpec.envVar && !existsSync(customModelConfigDir(sessionId))) own[homeSpec.envVar] = home;
    for (const [name, value] of Object.entries(own)) {
      env[name] = value;
      cliEnv.push(`export ${name}=${shellescape(value)}`);
    }
  }

  env.CONCLAVEHUB_MUX = '1';
  env.CONCLAVEHUB_SESSION_ID = sessionId;
  env.CONCLAVEHUB_MUX_NAME = muxName;

  if (process.env.CONCLAVEHUB_API_URL) {
    env.CONCLAVEHUB_API_URL = process.env.CONCLAVEHUB_API_URL;
  }

  const hookSecretFile = dataPath('hook-secret');
  env.CONCLAVEHUB_HOOK_SECRET_FILE = hookSecretFile;

  const tokenFile = agentTokenFile(sessionId);
  if (tokenFile) {
    env.CONCLAVEHUB_AGENT_TOKEN_FILE = tokenFile;
  }

  const bashStatements = [
    'export LANG=en_US.UTF-8',
    'export LC_ALL=en_US.UTF-8',
    ...cliEnv,
    'export CONCLAVEHUB_MUX=1',
    `export CONCLAVEHUB_SESSION_ID=${sessionId}`,
    `export CONCLAVEHUB_MUX_NAME=${muxName}`,
    ...(process.env.CONCLAVEHUB_API_URL ? [`export CONCLAVEHUB_API_URL=${process.env.CONCLAVEHUB_API_URL}`] : []),
    `export CONCLAVEHUB_HOOK_SECRET_FILE="${hookSecretFile}"`,
    ...(tokenFile ? [`export CONCLAVEHUB_AGENT_TOKEN_FILE="${tokenFile}"`] : []),
  ];

  return { env, unsetEnv, bashStatements };
}

/**
 * Assemble a complete {@link LocalLaunchPlan} for a local session.
 */
export function buildLaunchPlan(options: {
  spawn: SpawnBridgeOptions & { mode: SessionMode };
  sessionId: string;
  muxName: string;
  workingDir: string;
  prependPath: string[];
  pathPrefix: string;
  niceConfig?: NiceConfig;
  nofileLimit?: number;
}): LocalLaunchPlan {
  const rendered = buildSpawnPlan(options.spawn);
  const primary = rendered.commands[0] ?? { file: '', args: [], tokens: [] };
  const fallbacks = rendered.commands.slice(1).map((c) => ({ file: c.file, args: c.args }));
  const envPlan = buildSessionEnvPlan(options.sessionId, options.muxName, options.spawn.mode);

  return {
    file: primary.file,
    args: primary.args,
    fallbacks,
    cwd: options.workingDir,
    prependPath: options.prependPath,
    env: envPlan.env,
    unsetEnv: envPlan.unsetEnv,
    niceConfig: options.niceConfig ?? DEFAULT_NICE_CONFIG,
    nofileLimit: options.nofileLimit ?? CLAUDE_CODE_NOFILE_LIMIT,
    bashMeta: {
      commands: rendered.commands,
      envStatements: envPlan.bashStatements,
      pathPrefix: options.pathPrefix,
    },
  };
}

/**
 * Render a {@link LocalLaunchPlan} into the exact bash command string expected
 * by `TmuxManager` (`ulimit ... && <pathPrefix><envExports> && <nice> <cmd>`).
 */
export function renderPlanAsBash(plan: LocalLaunchPlan): string {
  const baseCmd = renderLaunchCommandsAsBash(plan.bashMeta.commands);
  const cmd = wrapWithNice(baseCmd, plan.niceConfig);
  return `${buildNofileLimitCommand(plan.nofileLimit)} && ${plan.bashMeta.pathPrefix}${plan.bashMeta.envStatements.join(' && ')} && ${cmd}`;
}
