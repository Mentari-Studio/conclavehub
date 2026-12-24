/**
 * @fileoverview ConclaveHub CLI command definitions
 *
 * Defines all CLI commands and subcommands for managing Claude sessions,
 * tasks, Ralph loops, and the web server.
 *
 * @module cli
 */

import { Command } from 'commander';
import { createRequire } from 'module';
import http from 'node:http';
import https from 'node:https';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';
import { dataPath, DEFAULT_WEB_PORT } from './config/instance.js';
import { readConclaveHubCredentials } from './conclavehub-credentials.js';
import { runNotify } from './cli-notify.js';
import { casePath } from './config/cases-dir.js';
import { assertValidBasePath } from './config/base-path.js';
import {
  agentSkillDir,
  agentSkillDirFor,
  CLAUDE_AGENT_SKILL_DIR,
  installAgentSkillInto,
  removeAgentSkillFrom,
  type AgentSkillApplyResult,
} from './hooks-config.js';
import type { AgentSkillDir } from './config/cli-registry/types.js';
import { getCli, listClis } from './config/cli-registry/registry.js';
import { registerAgentCommands } from './cli-agent.js';
import { registerHistoryCommands } from './cli-history.js';
import { resolveMcpConfig, runMcpStdio } from './mcp-server.js';
import { runAcpStdio } from './acp-server.js';
import {
  buildUsageOverview,
  formatUsageOverviewText,
  pollLocalUsageReadings,
  type UsageOverview,
} from './agents/usage-overview.js';
import { getLicenseStatus } from './config/license.js';
import { discoverManyCliModels } from './web/cli-models-discovery.js';
import { getSessionManager } from './session-manager.js';
import { getTaskQueue } from './task-queue.js';
import { getRalphLoop } from './ralph-loop.js';
import { getStore } from './state-store.js';
import { getErrorMessage } from './types.js';
import { DOCUMENT_ATTACHMENT_EXTENSIONS, isSupportedAttachmentExtension } from './attachment-registry.js';
import { daemonStatus, startDaemon, stopDaemon, type WebLaunchOptions } from './daemon-control.js';
import {
  installService,
  performOneStepInstall,
  performOneStepUninstall,
  serviceStatus,
  uninstallService,
} from './service-installer.js';
import QRCode from 'qrcode';
import {
  accountsOn,
  defaultWebHost,
  isLoopbackBindHost,
  isUnauthenticatedNetworkAcknowledged,
} from './web/network-auth-policy.js';
import { confirm, heading, isInteractive, kv, palette, rule, tint, withSpinner, type Tone } from './cli-style.js';
import type { ToolResult } from './utils/dependency-checker.js';
import type { ReportStyle } from './utils/dependency-report.js';

const require = createRequire(import.meta.url);
const pkg = require('../package.json') as { version: string };

const program = new Command();

program.name('conclavehub').description('Claude Code session manager with autonomous Ralph Loop').version(pkg.version);

function makeAttachmentMagicLink(filePath: string): string {
  return `conclavehub://attach?path=${encodeURIComponent(filePath)}`;
}

async function postAttachment(apiUrl: string, sessionId: string, filePath: string): Promise<boolean> {
  const { username, password } = readConclaveHubCredentials();
  const url = new URL(`/api/sessions/${encodeURIComponent(sessionId)}/attachments`, apiUrl);
  const body = JSON.stringify({ path: filePath });
  const transport = url.protocol === 'https:' ? https : http;

  return new Promise((resolve) => {
    const headers: Record<string, string | number> = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
    };
    if (password) {
      headers.Authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
    }

    const req = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port,
        method: 'POST',
        path: `${url.pathname}${url.search}`,
        rejectUnauthorized: false,
        headers,
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(Boolean(res.statusCode && res.statusCode >= 200 && res.statusCode < 300)));
      }
    );
    req.on('error', () => resolve(false));
    req.write(body);
    req.end();
  });
}

program
  .command('notify <message>')
  .description(
    "Post a message to this tab's Discord thread (needs the user: a physical step, a blocker, a timed-out wait)"
  )
  .option('--urgent', 'Ping the user')
  .option('--file <path>', 'Send a file from the session folder with the message')
  .option('-s, --session <id>', 'ConclaveHub session ID (defaults to CONCLAVEHUB_SESSION_ID)')
  .option('--url <url>', 'ConclaveHub API URL (defaults to CONCLAVEHUB_API_URL)')
  .action(async (message: string, options) => {
    const { code, out, err } = await runNotify({ message, ...options }, process.env, process.cwd());
    if (out) console.log(code === 0 && out.startsWith('Posted') ? palette.ok(`✓ ${out}`) : out);
    if (err) console.error(palette.err(`✗ ${err}`));
    process.exit(code);
  });

program
  .command('attach <path>')
  .description('Show an attachment card for a local file')
  .option('-s, --session <id>', 'ConclaveHub session ID (defaults to CONCLAVEHUB_SESSION_ID)')
  .option('--url <url>', 'ConclaveHub API URL (defaults to CONCLAVEHUB_API_URL or local port ' + DEFAULT_WEB_PORT + ')')
  .action(async (filePath, options) => {
    const extension = String(filePath).split('.').pop()?.toLowerCase() || '';
    if (!isAbsolute(filePath) || !isSupportedAttachmentExtension(extension)) {
      console.error(
        palette.err(
          `✗ attach requires an absolute path to an image (png, jpg, gif, webp), document (${DOCUMENT_ATTACHMENT_EXTENSIONS.join(', ')}), audio, video, md, txt or other text file`
        )
      );
      process.exit(1);
    }

    const sessionId = options.session || process.env.CONCLAVEHUB_SESSION_ID;
    const apiUrl = options.url || process.env.CONCLAVEHUB_API_URL || `https://127.0.0.1:${DEFAULT_WEB_PORT}`;
    if (sessionId && (await postAttachment(apiUrl, sessionId, filePath))) {
      console.log(palette.ok('✓ Attachment card requested'));
      return;
    }

    console.log(makeAttachmentMagicLink(filePath));
  });

// ============ Skill Commands ============

/** Same registry the server resolves case names through (mirrors `case-routes.ts`). */
const LINKED_CASES_FILE = dataPath('linked-cases.json');
/** Graceful shutdown budget before the process force-exits (see the SIGTERM handler). */
const SHUTDOWN_FORCE_EXIT_MS = 10_000;

/**
 * Case name to directory, checking `linked-cases.json` FIRST and falling back to the
 * shared single-user cases dir. Mirrors `resolveCasePath()` in `case-routes.ts`, which
 * is what the web UI and `quick-start` use. Without the linked-cases lookup this
 * command rejected every case linked in from outside `~/conclavehub-cases` with
 * "Case not found", even though the server resolved the same name fine.
 *
 * Sync and tolerant on purpose: a missing or malformed registry means "no linked
 * cases", never a crash.
 */
export function resolveCliCasePath(name: string): string {
  try {
    const linked = JSON.parse(readFileSync(LINKED_CASES_FILE, 'utf-8')) as Record<string, string>;
    const target = linked?.[name];
    if (typeof target === 'string' && target) return target;
  } catch {
    // no registry yet, or unreadable/invalid JSON: fall through to the cases dir
  }
  // Same resolver the server uses, so CONCLAVEHUB_CASES_PATH (Docker Compose) moves
  // the CLI's idea of a case with it instead of leaving it on the home default.
  return casePath(name);
}

/**
 * Resolve where `skill install` / `skill uninstall` operate. Global is
 * `~/.claude/skills/conclavehub` (Claude Code's user-scope skill dir, read by every new
 * session); `--case <name>` targets `<case>/<skillDir>/conclavehub` for the given skills
 * directory (default: Claude Code's, `<case>/.claude/skills/conclavehub`), resolved through
 * `resolveCliCasePath()` above. The web server's automatic per-case injection
 * (`agentSkillEnabled`) covers multi-user spaces; this CLI is a local operator tool
 * and stays single-user.
 *
 * A missing case is REPORTED, not exited on: the exit lives in the wrapper below so
 * this resolution (including the linked-cases lookup, which shipped unguarded) can be
 * unit-tested without `process.exit(1)` taking the test runner down with it.
 */
export function resolveSkillTargetPath(options: {
  case?: string;
  skillDir?: AgentSkillDir;
}): { target: string; missingCase?: undefined } | { target?: undefined; missingCase: string } {
  if (options.case) {
    const casePath = resolveCliCasePath(options.case);
    if (!existsSync(casePath)) return { missingCase: casePath };
    return { target: agentSkillDirFor(casePath, options.skillDir ?? CLAUDE_AGENT_SKILL_DIR) };
  }
  return { target: join(homedir(), '.claude', 'skills', 'conclavehub') };
}

/** Exit-owning wrapper around `resolveSkillTargetPath()` for the two commands below. */
function resolveSkillTarget(options: { case?: string; skillDir?: AgentSkillDir }): string {
  const resolved = resolveSkillTargetPath(options);
  if (resolved.missingCase !== undefined) {
    console.error(palette.err(`✗ Case not found: ${resolved.missingCase}`));
    process.exit(1);
  }
  return resolved.target;
}

/**
 * The skills directory `skill install --mode <mode>` writes into, or why it cannot: a
 * mode the registry gives no skill, or a user-level install for a CLI other than Claude
 * Code (each CLI keeps its user-level skills somewhere else, and `npx skills add`
 * already knows every one of those places).
 */
export function resolveSkillInstallDir(options: {
  mode?: string;
  case?: string;
}): { skillDir: AgentSkillDir; error?: undefined } | { skillDir?: undefined; error: string } {
  const mode = options.mode ?? 'claude';
  const cli = getCli(mode);
  if (!cli) return { error: `Unknown mode: ${mode}` };
  const skillDir = agentSkillDir(cli.capabilities);
  if (!skillDir) return { error: `Mode ${mode} takes no ConclaveHub agent skill` };
  if (!options.case && skillDir !== CLAUDE_AGENT_SKILL_DIR) {
    return {
      error: `A user-level install for ${mode} goes through the skills installer: npx skills add Mentari-Studio/conclavehub --skill conclavehub -g (or pass --case <name>)`,
    };
  }
  return { skillDir };
}

/**
 * Every distinct skills directory the registry can inject into, so
 * `skill uninstall --case` removes whatever any CLI's session left there.
 */
export function registryAgentSkillDirs(): AgentSkillDir[] {
  const dirs = new Set<AgentSkillDir>();
  for (const cli of listClis()) {
    const dir = agentSkillDir(cli.capabilities);
    if (dir) dirs.add(dir);
  }
  return [...dirs];
}

/** An AgentSkillApplyResult in words, and whether it counts as success. */
function describeSkillResult(result: AgentSkillApplyResult, target: string): { ok: boolean; text: string } {
  const messages: Record<AgentSkillApplyResult, { ok: boolean; text: string }> = {
    installed: { ok: true, text: `Agent skill installed: ${target}` },
    refreshed: { ok: true, text: `Agent skill refreshed (was stale): ${target}` },
    unchanged: { ok: true, text: `Agent skill already up to date: ${target}` },
    removed: { ok: true, text: `Agent skill removed: ${target}` },
    absent: { ok: true, text: `Nothing to remove at ${target}` },
    foreign: {
      ok: false,
      text: `${target} exists but is not ConclaveHub-managed (no marker), refusing to touch it. Remove it yourself if you want the packaged skill there.`,
    },
    symlink: {
      ok: false,
      text: `${target}, its parent or its reference folder is a symlink, refusing to write through it.`,
    },
  };
  return messages[result];
}

/** Print an AgentSkillApplyResult for humans; exit non-zero when nothing was done. */
function reportSkillResult(result: AgentSkillApplyResult, target: string): void {
  const message = describeSkillResult(result, target);
  if (message.ok) {
    console.log(palette.ok(`✓ ${message.text}`));
  } else {
    console.error(palette.err(`✗ ${message.text}`));
    process.exit(1);
  }
}

const skillCmd = program
  .command('skill')
  .description('Manage the ConclaveHub agent skill (lets an agent inside a session drive the API)');

skillCmd
  .command('install')
  .description('Install the agent skill globally (~/.claude/skills/conclavehub) or into one case')
  .option('-g, --global', 'Install into ~/.claude/skills/conclavehub, picked up by every new session (the default)')
  .option('-c, --case <name>', 'Install into <case>/.claude/skills/conclavehub instead (linked cases resolve too)')
  .option(
    '-m, --mode <mode>',
    'With --case: install where that run mode looks for skills (codex: <case>/.agents/skills/conclavehub)',
    'claude'
  )
  .action(async (options: { global?: boolean; case?: string; mode?: string }) => {
    try {
      const resolved = resolveSkillInstallDir(options);
      if (resolved.error !== undefined) {
        console.error(palette.err(`✗ ${resolved.error}`));
        process.exit(1);
      }
      const target = resolveSkillTarget({ case: options.case, skillDir: resolved.skillDir });
      reportSkillResult(await installAgentSkillInto(target), target);
    } catch (err) {
      console.error(palette.err(`✗ Failed to install agent skill: ${getErrorMessage(err)}`));
      process.exit(1);
    }
  });

skillCmd
  .command('uninstall')
  .description('Remove ConclaveHub-managed agent skill copies (never touches a user-authored one)')
  .option('-g, --global', 'Remove from ~/.claude/skills/conclavehub (the default)')
  .option(
    '-c, --case <name>',
    "Remove every ConclaveHub-managed copy from that case instead, whichever CLI's directory it is in (linked cases resolve too)"
  )
  .action(async (options: { global?: boolean; case?: string }) => {
    try {
      if (!options.case) {
        const target = resolveSkillTarget(options);
        reportSkillResult(await removeAgentSkillFrom(target), target);
        return;
      }
      let failed = false;
      let removedAny = false;
      for (const skillDir of registryAgentSkillDirs()) {
        const target = resolveSkillTarget({ case: options.case, skillDir });
        const result = await removeAgentSkillFrom(target);
        if (result === 'absent') continue;
        if (result === 'symlink') {
          // A shared-skills layout (`.agents/skills -> ../.claude/skills`) is deliberate:
          // skip it rather than fail the whole sweep.
          console.log(
            palette.warn(
              `- Skipped ${target}: it, its parent or its reference folder is a symlink, so it was not touched`
            )
          );
          continue;
        }
        removedAny = true;
        const message = describeSkillResult(result, target);
        if (message.ok) console.log(palette.ok(`✓ ${message.text}`));
        else {
          console.error(palette.err(`✗ ${message.text}`));
          failed = true;
        }
      }
      if (!removedAny) console.log(palette.ok(`✓ No ConclaveHub-managed agent skill in case ${options.case}`));
      if (failed) process.exit(1);
    } catch (err) {
      console.error(palette.err(`✗ Failed to remove agent skill: ${getErrorMessage(err)}`));
      process.exit(1);
    }
  });

// ============ Agent Commands (session-to-session, any CLI mode) ============

registerAgentCommands(program);
registerHistoryCommands(program);

// ============ MCP server (any MCP client drives ConclaveHub) ============

program
  .command('mcp')
  .description(
    'Run a Model Context Protocol server on stdio, so MCP clients (Claude Code, Claude Desktop, Codex, Gemini CLI, Cursor, ...) can start, prompt, wait on, read and delete ConclaveHub sessions'
  )
  .option('--url <url>', 'ConclaveHub server URL (default: $CONCLAVEHUB_API_URL; never guessed)')
  .option(
    '--allow-any-session',
    'Let the tools prompt, interrupt and delete sessions this server did not start (default: only its own)'
  )
  .action(async (options: { url?: string; allowAnySession?: boolean }) => {
    await runMcpStdio(
      resolveMcpConfig({ url: options.url, allowAnySession: options.allowAnySession, version: pkg.version })
    );
    process.exit(0);
  });

program
  .command('acp')
  .description(
    'Run an Agent Client Protocol (ACP) JSON-RPC 2.0 server on stdio for IDE integration (VS Code, Zed, JetBrains, Neovim)'
  )
  .option('--url <url>', 'ConclaveHub server URL (default: $CONCLAVEHUB_API_URL)')
  .option('--agent <id>', 'Default ConclaveHub agent id for new ACP sessions')
  .action(async (options: { url?: string; agent?: string }) => {
    await runAcpStdio({ apiUrl: options.url, agentId: options.agent, version: pkg.version });
    process.exit(0);
  });

program
  .command('usage')
  .description('Show available models, effort levels, hourly/weekly usage, reset times, plan tier, and account email')
  .option('-r, --refresh', 'Refresh live quota readings and model discovery')
  .option('--json', 'Output raw JSON')
  .option('-p, --port <port>', 'ConclaveHub web server port', String(DEFAULT_WEB_PORT))
  .action(async (options: { refresh?: boolean; json?: boolean; port?: string }) => {
    const port = Number(options.port) || DEFAULT_WEB_PORT;
    const refresh = Boolean(options.refresh);
    let overview: UsageOverview | undefined;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/agents/usage/overview${refresh ? '?refresh=1' : ''}`, {
        signal: AbortSignal.timeout(2000),
      });
      if (res.ok) {
        const body = (await res.json()) as { success?: boolean; data?: UsageOverview };
        if (body.success && body.data) overview = body.data;
      }
    } catch {
      /* server not running; fall back to local inspection */
    }
    if (!overview) {
      const clis = listClis();
      const agentCliIds = clis.filter((c) => c.kind === 'agent' && c.enabled !== false).map((c) => c.id as string);
      const [readings, modelsByCli] = await Promise.all([
        pollLocalUsageReadings(),
        discoverManyCliModels(agentCliIds, { refresh }),
      ]);
      const lic = getLicenseStatus();
      overview = await buildUsageOverview({
        readings,
        modelsByCli,
        clis,
        license: { tier: lic.tier, email: lic.issuedTo, expiresAt: lic.expiresAt },
      });
    }
    if (options.json) {
      console.log(JSON.stringify(overview, null, 2));
    } else {
      console.log(formatUsageOverviewText(overview));
    }
    process.exit(0);
  });

// ============ Session Commands ============

const sessionCmd = program.command('session').alias('s').description('Manage Claude sessions');

sessionCmd
  .command('start')
  .description('Start a new Claude session')
  .option('-d, --dir <path>', 'Working directory', process.cwd())
  .action(async (options) => {
    try {
      const manager = getSessionManager();
      const session = await manager.createSession(options.dir);
      console.log(palette.ok(`✓ Session started: ${session.id}`));
      console.log(`  Working directory: ${session.workingDir}`);
      console.log(`  PID: ${session.pid}`);
    } catch (err) {
      console.error(palette.err(`✗ Failed to start session: ${getErrorMessage(err)}`));
      process.exit(1);
    }
  });

sessionCmd
  .command('stop <id>')
  .description('Stop a session')
  .action(async (id) => {
    try {
      const manager = getSessionManager();
      await manager.stopSession(id);
      console.log(palette.ok(`✓ Session stopped: ${id}`));
    } catch (err) {
      console.error(palette.err(`✗ Failed to stop session: ${getErrorMessage(err)}`));
      process.exit(1);
    }
  });

/** Session status in the shared vocabulary: idle is fine, busy is working, anything else is a problem. */
function sessionStatusLabel(status: string): string {
  if (status === 'idle') return palette.ok('idle');
  if (status === 'busy') return palette.warn('busy');
  return palette.err(status);
}

/**
 * The one session listing. `conclavehub list` used to be a copy of this that had
 * drifted (it lost the stopped and web-server sections), so it now calls the
 * same renderer and only opts out of those two sections.
 */
function printSessionList(options: { includeStored: boolean }): void {
  const manager = getSessionManager();
  const sessions = manager.getAllSessions();
  const stored = manager.getStoredSessions();

  if (sessions.length === 0 && Object.keys(stored).length === 0) {
    console.log(palette.warn('No sessions found'));
    return;
  }

  console.log(heading('Active Sessions:'));
  if (sessions.length === 0) {
    console.log('  (none)');
  } else {
    for (const session of sessions) {
      console.log(
        `  ${palette.info(session.id.slice(0, 8))} ${sessionStatusLabel(session.status)} ${session.workingDir}`
      );
    }
  }

  if (options.includeStored) {
    const stoppedSessions = Object.values(stored).filter((s) => s.status === 'stopped');
    if (stoppedSessions.length > 0) {
      console.log(heading('Stopped Sessions:'));
      for (const session of stoppedSessions) {
        const name = session.name ? ` (${session.name})` : '';
        console.log(
          `  ${palette.muted(session.id.slice(0, 8))} ${palette.muted('stopped')}${name} ${session.workingDir}`
        );
      }
    }

    // Sessions the web server owns: this process has no PTY for them, so they
    // only exist in the shared state file.
    const activeSessions = Object.values(stored).filter((s) => s.status !== 'stopped');
    if (sessions.length === 0 && activeSessions.length > 0) {
      console.log(heading('Active Sessions (from web server):'));
      for (const session of activeSessions) {
        const name = session.name ? ` (${session.name})` : '';
        const mode = session.mode === 'shell' ? palette.muted(' [shell]') : '';
        const cost = session.totalCost ? palette.muted(` $${session.totalCost.toFixed(4)}`) : '';
        console.log(
          `  ${palette.info(session.id.slice(0, 8))} ${sessionStatusLabel(session.status)}${name}${mode}${cost} ${session.workingDir}`
        );
      }
    }
  }
  console.log('');
}

sessionCmd
  .command('list')
  .alias('ls')
  .description('List all sessions')
  .action(() => printSessionList({ includeStored: true }));

sessionCmd
  .command('logs <id>')
  .description('View session output')
  .option('-e, --errors', 'Show stderr instead of stdout')
  .action((id, options) => {
    const manager = getSessionManager();
    const output = options.errors ? manager.getSessionError(id) : manager.getSessionOutput(id);

    if (output === null) {
      console.log(palette.warn(`Session ${id} not found or not active`));
      return;
    }

    if (output === '') {
      console.log(palette.muted('(no output)'));
      return;
    }

    console.log(output);
  });

// ============ Task Commands ============

const taskCmd = program.command('task').alias('t').description('Manage tasks');

taskCmd
  .command('add <prompt>')
  .description('Add a new task')
  .option('-d, --dir <path>', 'Working directory', process.cwd())
  .option('-p, --priority <n>', 'Priority (higher = first)', '0')
  .option('-c, --completion <phrase>', 'Completion phrase to detect')
  .option('--timeout <ms>', 'Timeout in milliseconds')
  .action((prompt, options) => {
    const queue = getTaskQueue();
    const task = queue.addTask({
      prompt,
      workingDir: options.dir,
      priority: parseInt(options.priority, 10),
      completionPhrase: options.completion,
      timeoutMs: options.timeout ? parseInt(options.timeout, 10) : undefined,
    });
    console.log(palette.ok(`✓ Task added: ${task.id}`));
    console.log(`  Prompt: ${prompt.slice(0, 50)}${prompt.length > 50 ? '...' : ''}`);
    console.log(`  Priority: ${task.priority}`);
  });

taskCmd
  .command('list')
  .alias('ls')
  .description('List all tasks')
  .option('-s, --status <status>', 'Filter by status (pending, running, completed, failed)')
  .action((options) => {
    const queue = getTaskQueue();
    let tasks = queue.getAllTasks();

    if (options.status) {
      tasks = tasks.filter((t) => t.status === options.status);
    }

    if (tasks.length === 0) {
      console.log(palette.warn('No tasks found'));
      return;
    }

    const statusColors = {
      pending: palette.muted,
      running: palette.warn,
      completed: palette.ok,
      failed: palette.err,
    };

    console.log(palette.emph('\nTasks:'));
    for (const task of tasks) {
      const color = statusColors[task.status];
      const prompt = task.prompt.slice(0, 40) + (task.prompt.length > 40 ? '...' : '');
      console.log(
        `  ${palette.info(task.id.slice(0, 8))} ${color(task.status.padEnd(10))} [${task.priority}] ${prompt}`
      );
    }

    const counts = queue.getCount();
    console.log(palette.emph('\nSummary:'));
    console.log(
      `  Pending: ${counts.pending}, Running: ${counts.running}, Completed: ${counts.completed}, Failed: ${counts.failed}`
    );
    console.log('');
  });

taskCmd
  .command('status <id>')
  .description('Show task details')
  .action((id) => {
    const queue = getTaskQueue();
    const task = queue.getTask(id);

    if (!task) {
      console.log(palette.err(`Task ${id} not found`));
      return;
    }

    console.log(palette.emph('\nTask Details:'));
    console.log(`  ID: ${task.id}`);
    console.log(`  Status: ${task.status}`);
    console.log(`  Priority: ${task.priority}`);
    console.log(`  Prompt: ${task.prompt}`);
    console.log(`  Working Dir: ${task.workingDir}`);
    if (task.assignedSessionId) {
      console.log(`  Session: ${task.assignedSessionId}`);
    }
    if (task.error) {
      console.log(`  Error: ${palette.err(task.error)}`);
    }
    if (task.output) {
      console.log(palette.emph('\nOutput:'));
      console.log(task.output.slice(0, 500) + (task.output.length > 500 ? '...' : ''));
    }
    console.log('');
  });

taskCmd
  .command('remove <id>')
  .alias('rm')
  .description('Remove a task')
  .action((id) => {
    const queue = getTaskQueue();
    if (queue.removeTask(id)) {
      console.log(palette.ok(`✓ Task removed: ${id}`));
    } else {
      console.log(palette.err(`Task ${id} not found`));
    }
  });

taskCmd
  .command('clear')
  .description('Clear completed/failed tasks')
  .option('-a, --all', 'Clear all tasks')
  .option('-f, --failed', 'Clear only failed tasks')
  .action((options) => {
    const queue = getTaskQueue();
    let count: number;

    if (options.all) {
      count = queue.clearAll();
      console.log(palette.ok(`✓ Cleared ${count} tasks`));
    } else if (options.failed) {
      count = queue.clearFailed();
      console.log(palette.ok(`✓ Cleared ${count} failed tasks`));
    } else {
      count = queue.clearCompleted();
      console.log(palette.ok(`✓ Cleared ${count} completed tasks`));
    }
  });

// ============ Ralph Loop Commands ============

const ralphCmd = program.command('ralph').alias('r').description('Control the Ralph autonomous loop');

ralphCmd
  .command('start')
  .description('Start the Ralph loop')
  .option('-m, --min-hours <hours>', 'Minimum duration in hours')
  .option('--no-auto-generate', 'Disable auto-generating follow-up tasks')
  .action(async (options) => {
    const loop = getRalphLoop({
      autoGenerateTasks: options.autoGenerate,
    });

    if (options.minHours) {
      loop.setMinDuration(parseFloat(options.minHours));
    }

    if (loop.isRunning()) {
      console.log(palette.warn('Ralph loop is already running'));
      return;
    }

    loop.on('taskAssigned', (taskId, sessionId) => {
      console.log(palette.info(`→ Task ${taskId.slice(0, 8)} assigned to session ${sessionId.slice(0, 8)}`));
    });

    loop.on('taskCompleted', (taskId) => {
      console.log(palette.ok(`✓ Task ${taskId.slice(0, 8)} completed`));
    });

    loop.on('taskFailed', (taskId, error) => {
      console.log(palette.err(`✗ Task ${taskId.slice(0, 8)} failed: ${error}`));
    });

    loop.on('stopped', () => {
      console.log(palette.warn('\nRalph loop stopped'));
      printStats(loop.getStats());
      process.exit(0);
    });

    await loop.start();
    console.log(palette.ok('✓ Ralph loop started'));
    if (options.minHours) {
      console.log(`  Minimum duration: ${options.minHours} hours`);
    }
    console.log(palette.muted('  Press Ctrl+C to stop\n'));

    // Keep process running
    process.on('SIGINT', () => {
      console.log(palette.warn('\nStopping Ralph loop...'));
      loop.stop();
    });
  });

ralphCmd
  .command('stop')
  .description('Stop the Ralph loop')
  .action(() => {
    const loop = getRalphLoop();
    if (!loop.isRunning()) {
      console.log(palette.warn('Ralph loop is not running'));
      return;
    }
    loop.stop();
    console.log(palette.ok('✓ Ralph loop stopped'));
  });

ralphCmd
  .command('status')
  .description('Show Ralph loop status')
  .action(() => {
    const loop = getRalphLoop();
    const stats = loop.getStats();
    printStats(stats);
  });

function printStats(stats: ReturnType<ReturnType<typeof getRalphLoop>['getStats']>) {
  const statusColor =
    stats.status === 'running' ? palette.ok : stats.status === 'paused' ? palette.warn : palette.muted;

  console.log(palette.emph('\nRalph Loop Status:'));
  console.log(`  Status: ${statusColor(stats.status)}`);
  console.log(`  Elapsed: ${stats.elapsedHours.toFixed(2)} hours`);
  if (stats.minDurationMs) {
    const minHours = stats.minDurationMs / (1000 * 60 * 60);
    console.log(
      `  Min Duration: ${minHours.toFixed(2)} hours (${stats.minDurationReached ? 'reached' : 'not reached'})`
    );
  }

  console.log(palette.emph('\nTasks:'));
  console.log(`  Pending: ${stats.pending}`);
  console.log(`  Running: ${stats.running}`);
  console.log(`  Completed: ${stats.completed} (${stats.tasksCompleted} this session)`);
  console.log(`  Failed: ${stats.failed}`);
  console.log(`  Generated: ${stats.tasksGenerated}`);

  console.log(palette.emph('\nSessions:'));
  console.log(`  Active: ${stats.activeSessions}`);
  console.log(`  Idle: ${stats.idleSessions}`);
  console.log(`  Busy: ${stats.busySessions}`);
  console.log('');
}

// ============ Utility Commands ============

/** What probing the web server found. */
interface WebServerProbe {
  reachable: boolean;
  /** The URL that answered, or the first candidate when nothing did. */
  url: string;
  statusCode?: number;
  version?: string;
  authRequired?: boolean;
  /** Live session states from `/api/status`, when the probe could read them. */
  sessions?: Array<{ status?: string }>;
}

/**
 * GET `<base>/api/status` with a short timeout, tolerating the self-signed cert an
 * `--https` install uses. ANY HTTP answer proves the server is up: a 401 just
 * means it wants credentials (sent when available, same env → data-dir `.env`
 * fallback as `conclavehub attach`).
 */
function probeWebServerAt(base: string): Promise<WebServerProbe | null> {
  let url: URL;
  try {
    url = new URL('/api/status', base);
  } catch {
    return Promise.resolve(null);
  }
  const { username, password } = readConclaveHubCredentials();
  const transport = url.protocol === 'https:' ? https : http;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (password) {
    headers.Authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  }

  return new Promise((resolve) => {
    const req = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port,
        method: 'GET',
        path: url.pathname,
        rejectUnauthorized: false,
        headers,
        timeout: 3000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let received = 0;
        res.on('data', (chunk: Buffer) => {
          received += chunk.length;
          if (received <= 1024 * 1024) chunks.push(chunk);
        });
        res.on('end', () => {
          const statusCode = res.statusCode ?? 0;
          if (statusCode === 401) {
            resolve({ reachable: true, url: base, statusCode, authRequired: true });
            return;
          }
          let version: string | undefined;
          let sessions: Array<{ status?: string }> | undefined;
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as {
              data?: { version?: unknown; sessions?: unknown };
            };
            const data = parsed?.data ?? (parsed as { version?: unknown; sessions?: unknown });
            if (typeof data?.version === 'string') version = data.version;
            if (Array.isArray(data?.sessions)) sessions = data.sessions as Array<{ status?: string }>;
          } catch {
            // Not JSON, but still an answer, so still running.
          }
          resolve({ reachable: true, url: base, statusCode, version, sessions });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve(null));
    req.end();
  });
}

program
  .command('status')
  .description('Show whether the ConclaveHub web server is running, plus session/task state')
  .option('--url <url>', 'Server URL to probe (defaults to CONCLAVEHUB_API_URL, then local port)')
  .action(async (options: { url?: string }) => {
    // Issue #230: this command runs in its own fresh process, and the old output
    // reported THAT process's (always-stopped) Ralph loop under a bare "Status:",
    // reading as "the server is down" while the web service ran fine. Probe the
    // real server first; the Ralph loop has its own `conclavehub ralph status`.
    const port = process.env.CONCLAVEHUB_PORT || String(DEFAULT_WEB_PORT);
    const candidates = options.url
      ? [options.url]
      : process.env.CONCLAVEHUB_API_URL
        ? [process.env.CONCLAVEHUB_API_URL]
        : [`https://127.0.0.1:${port}`, `http://127.0.0.1:${port}`];
    let probe: WebServerProbe = { reachable: false, url: candidates[0] };
    for (const candidate of candidates) {
      const answer = await probeWebServerAt(candidate);
      if (answer) {
        probe = answer;
        break;
      }
    }

    console.log(heading('ConclaveHub Status'));
    console.log(rule(40));

    console.log(heading('Web Server:'));
    if (probe.reachable) {
      const version = probe.version ? ` (v${probe.version})` : '';
      console.log(kv('Status', `${palette.ok('running')}${version} at ${probe.url}`));
      if (probe.authRequired) {
        console.log(
          palette.muted('  (answers 401: set CONCLAVEHUB_PASSWORD/CONCLAVEHUB_USERNAME to see session details)')
        );
      }
    } else {
      console.log(kv('Status', `${palette.err('not reachable')} at ${candidates.join(' or ')}`));
      console.log(
        palette.muted(
          '  (start it with `conclavehub web`, or check your service: systemctl --user status conclavehub-web)'
        )
      );
    }

    // Prefer the server's live view; fall back to the shared saved state, labeled
    // as such, so the numbers are never silently a different thing.
    if (probe.sessions) {
      const live = probe.sessions;
      console.log(heading('Sessions (live, from the server):'));
      console.log(kv('Total', String(live.length)));
      console.log(kv('Idle', String(live.filter((s) => s.status === 'idle').length)));
      console.log(kv('Busy', String(live.filter((s) => s.status === 'busy').length)));
    } else {
      const manager = getSessionManager();
      const storedValues = Object.values(manager.getStoredSessions());
      console.log(heading('Sessions (from saved state):'));
      console.log(kv('Active', String(storedValues.filter((s) => s.status !== 'stopped').length)));
      console.log(kv('Idle', String(storedValues.filter((s) => s.status === 'idle').length)));
      console.log(kv('Busy', String(storedValues.filter((s) => s.status === 'busy').length)));
    }

    const taskCounts = getTaskQueue().getCount();
    console.log(heading('Tasks:'));
    console.log(kv('Total', String(taskCounts.total)));
    console.log(kv('Pending', String(taskCounts.pending)));
    console.log(kv('Running', String(taskCounts.running)));
    console.log(kv('Completed', String(taskCounts.completed)));
    console.log(kv('Failed', String(taskCounts.failed)));
    console.log('');
  });

program
  .command('reset')
  .description('Reset all state')
  .option('-f, --force', 'Skip confirmation')
  .action(async (options) => {
    if (!options.force) {
      console.log(palette.warn('This will stop all sessions and clear all state.'));
      // Non-interactive callers keep the old refusal: a script piping into the
      // CLI must never be able to reset state by hanging on an unseen question.
      if (!isInteractive()) {
        console.log(palette.warn('Use --force to confirm.'));
        return;
      }
      if (!(await confirm('Reset all ConclaveHub state?'))) {
        console.log(palette.muted('○ Cancelled, nothing was changed'));
        return;
      }
    }

    const manager = getSessionManager();
    const store = getStore();

    await manager.stopAllSessions();
    store.reset();

    console.log(palette.ok('✓ All state reset'));
  });

// Shorthand commands at root level
program
  .command('start')
  .description('Start a new session (shorthand)')
  .option('-d, --dir <path>', 'Working directory', process.cwd())
  .action(async (options) => {
    const manager = getSessionManager();
    const session = await manager.createSession(options.dir);
    console.log(palette.ok(`✓ Session started: ${session.id}`));
  });

program
  .command('list')
  .alias('ls')
  .description('List active sessions (shorthand; `conclavehub session list` also shows stopped ones)')
  .action(() => printSessionList({ includeStored: false }));

// ============ TUI ============

export function tuiUnsupportedMessage(
  platform: NodeJS.Platform = process.platform,
  muxEnv: string | undefined = process.env.CONCLAVEHUB_MUX
): string | null {
  if (platform === 'win32' || muxEnv?.trim().toLowerCase() === 'pty') {
    return 'conclavehub tui needs tmux, which is not available on native Windows or CONCLAVEHUB_MUX=pty. Use the web UI instead: conclavehub web';
  }
  return null;
}

export function windowsDoctorNote(platform: NodeJS.Platform = process.platform): string | null {
  if (platform !== 'win32') return null;
  return 'Note: Native Windows uses the built-in ConPTY daemon (tmux is not required). TUI, foreign tmux adoption, remote SSH, Docker, and agent-team split panes are unavailable on Windows v1 (use WSL if you need them).';
}

program
  .command('tui')
  .argument(
    '[session]',
    'attach straight to a session: its number in `conclavehub tui --list`, or its exact session name'
  )
  .description('Terminal dashboard for your sessions (the web UI remains the primary surface)')
  .option('-l, --list', 'Print the numbered session list and exit, instead of opening the dashboard')
  .action(async (position: string | undefined, options: { list?: boolean }) => {
    const tuiBlocked = tuiUnsupportedMessage();
    if (tuiBlocked) {
      console.error(palette.err(tuiBlocked));
      process.exitCode = 1;
      return;
    }
    // Imported here, not at the top: the dashboard pulls in the whole TUI core,
    // and every other command would pay for it at startup.
    const { runTui, runTuiAttach, runTuiList } = await import('./tui/tui-app.js');

    if (options.list) {
      process.exitCode = await runTuiList();
      return;
    }
    if (position !== undefined) {
      // Digits only is a list number, as it always was; anything else is a session name.
      if (!/^\d+$/.test(position)) {
        if (position.trim() === '') {
          console.error(palette.err('An empty session name matches nothing.'));
          process.exitCode = 1;
          return;
        }
        process.exitCode = await runTuiAttach(position);
        return;
      }
      const n = Number.parseInt(position, 10);
      if (!Number.isSafeInteger(n) || n < 1) {
        console.error(palette.err(`"${position}" is not a session number.`));
        console.error(`Run ${palette.info('conclavehub tui --list')} to see them.`);
        process.exitCode = 1;
        return;
      }
      process.exitCode = await runTuiAttach(n);
      return;
    }
    // The dashboard owns the terminal until it quits; exiting explicitly keeps a
    // stray handle (a socket mid-close) from stranding the user's shell.
    process.exit(await runTui());
  });

// ============ Web / daemon / service Commands ============

/** Shared option set for the commands that can launch a web server. */
function addWebLaunchOptions(cmd: Command): Command {
  return cmd
    .option(
      '-H, --host <host>',
      'Host to bind to (env: CONCLAVEHUB_HOST; default 127.0.0.1, or 0.0.0.0 when accounts guard it)',
      process.env.CONCLAVEHUB_HOST || undefined
    )
    .option(
      '-p, --port <port>',
      'Port to listen on (env: CONCLAVEHUB_PORT)',
      process.env.CONCLAVEHUB_PORT || String(DEFAULT_WEB_PORT)
    )
    .option('--https', 'Enable HTTPS with self-signed certificate (only needed for remote access, not localhost)')
    .option(
      '--base-url <path>',
      'Sub-path ConclaveHub is mounted under behind a reverse proxy, e.g. /conclavehub (env: CONCLAVEHUB_BASE_URL)',
      process.env.CONCLAVEHUB_BASE_URL || '/'
    )
    .option('--title-hostname <hostname>', 'Override the hostname shown in the browser title')
    .option(
      '--allow-unauthenticated-network',
      'Allow non-loopback web access without CONCLAVEHUB_PASSWORD (dangerous; terminal control is exposed)'
    )
    .option(
      '--allow-unauthenticated-tunnel',
      'Allow starting the Cloudflare tunnel without CONCLAVEHUB_PASSWORD (dangerous; publishes terminal control to a public URL; env: CONCLAVEHUB_ALLOW_UNAUTHENTICATED_TUNNEL)'
    )
    .option(
      '--multiuser',
      'Pro: named user accounts with a login page (the default there; users in ~/.conclavehub/users.json; env: CONCLAVEHUB_MULTIUSER)'
    )
    .option('--no-multiuser', 'Classic single-user mode: no accounts (CONCLAVEHUB_PASSWORD Basic auth only)');
}

/** Normalize commander's strings into the shape daemon-control/service-installer take. */
function toWebLaunchOptions(options: {
  host?: string;
  port: string;
  https?: boolean;
  baseUrl?: string;
  titleHostname?: string;
  allowUnauthenticatedNetwork?: boolean;
  allowUnauthenticatedTunnel?: boolean;
  multiuser?: boolean;
}): WebLaunchOptions {
  const port = parseInt(options.port, 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    console.error(palette.err(`✗ Invalid port: ${options.port}`));
    process.exit(1);
  }
  let basePath: string;
  try {
    basePath = assertValidBasePath(options.baseUrl);
  } catch (err) {
    console.error(palette.err(`✗ ${err instanceof Error ? err.message : String(err)}`));
    process.exit(1);
  }
  return {
    host: options.host || defaultWebHost(options.multiuser),
    port,
    https: !!options.https,
    basePath,
    titleHostname: options.titleHostname,
    allowUnauthenticatedNetwork: !!options.allowUnauthenticatedNetwork,
    allowUnauthenticatedTunnel: !!options.allowUnauthenticatedTunnel,
    multiuser: options.multiuser,
  };
}

/**
 * The server refuses this itself, but a detached or supervised one says so in a log file nobody reads. Say it where
 * the operator is looking.
 */
function refuseUnauthenticatedNetwork(launch: WebLaunchOptions): void {
  if (isLoopbackBindHost(launch.host) || accountsOn(launch.multiuser)) return;
  if (isUnauthenticatedNetworkAcknowledged(launch.allowUnauthenticatedNetwork)) return;
  console.error(
    palette.err(`✗ Not listening on ${launch.host} without a password: anyone who can reach it gets terminal control.`)
  );
  console.error(palette.warn('  Set CONCLAVEHUB_PASSWORD, or keep 127.0.0.1 and front it with tailscale serve.'));
  console.error(palette.warn('  To accept the risk: --allow-unauthenticated-network'));
  process.exit(1);
}

// Web interface command
const webCmd = addWebLaunchOptions(program.command('web').description('Start the web interface'))
  .option('-d, --daemon', 'Run detached in the background; survives the shell, logs to <data dir>/web.log')
  .option('--stop', 'Stop a server started with --daemon')
  .option('--status', 'Report whether a detached server is running');

webCmd.action(async (options) => {
  // The flag is surfaced to the rest of the process via the env var so
  // isMultiUserMode() has a single source of truth (see config/multiuser.ts).
  // Where the edition has accounts, they are on unless turned off (flag or CONCLAVEHUB_MULTIUSER=0).
  if (options.multiuser === false) process.env.CONCLAVEHUB_MULTIUSER = '0';
  else process.env.CONCLAVEHUB_MULTIUSER ??= '1';
  const launch = toWebLaunchOptions(options);

  if (options.stop) {
    // stopDaemon waits for the process to actually exit (up to 15s).
    const result = await withSpinner('Stopping ConclaveHub...', () => stopDaemon(launch));
    if (result.ok && result.reason === 'not-running') {
      console.log(palette.muted(`○ ${result.message}`));
      return;
    }
    if (result.ok) {
      console.log(palette.ok(`✓ ${result.message ?? `Stopped ConclaveHub (pid ${result.pid})`}`));
      console.log(palette.muted('  Your agents keep running in tmux.'));
      return;
    }
    console.error(palette.err(`✗ ${result.message ?? 'Could not stop the server'}`));
    process.exit(1);
  }

  if (options.status) {
    const status = await daemonStatus(launch);
    if (status.responding) {
      const version = status.version ? ` (v${status.version})` : '';
      console.log(palette.ok(`✓ Responding at ${status.url}${version}`));
    } else {
      console.log(palette.warn(`○ Nothing answering at ${status.url}`));
    }
    console.log(kv('Daemon pid', status.running ? palette.ok(String(status.pid)) : palette.muted('not running'), 11));
    console.log(palette.muted(kv('Pidfile', status.pidFile, 11)));
    console.log(palette.muted(kv('Log', status.logPath, 11)));
    if (!status.running && status.responding) {
      console.log(palette.muted('  (running, but not started with --daemon: probably a service or a foreground run)'));
    }
    return;
  }

  if (options.daemon) {
    refuseUnauthenticatedNetwork(launch);
    // The start polls /api/status for up to 30s; without this the shell just sits there.
    const result = await withSpinner('Starting ConclaveHub in the background, waiting for it to answer...', () =>
      startDaemon(launch)
    );
    if (result.ok) {
      console.log(palette.ok(`\n✓ ConclaveHub is running at ${result.url} (pid ${result.pid})`));
      console.log(palette.muted(`  Logs: ${result.logPath}`));
      console.log(palette.muted('  Stop it with: conclavehub web --stop'));
      console.log(palette.muted('  Want it back after a reboot? conclavehub service install'));
      return;
    }
    console.error(palette.err(`\n✗ ${result.message ?? 'Failed to start'}`));
    process.exit(1);
  }

  const { startWebServer } = await import('./web/server.js');
  const host = launch.host;
  const port = launch.port;
  const https = launch.https;
  const titleHostname = options.titleHostname;
  const allowUnauthenticatedNetwork = launch.allowUnauthenticatedNetwork ?? false;
  const allowUnauthenticatedTunnel = launch.allowUnauthenticatedTunnel ?? false;
  const basePath = launch.basePath ?? '';
  // Single source of truth for subsystems that read it directly (e.g. renderers).
  if (basePath) process.env.CONCLAVEHUB_BASE_URL = basePath;
  const displayHost = host === '0.0.0.0' ? 'localhost' : host;

  console.log(
    palette.info(
      `Starting ConclaveHub web interface on ${displayHost}:${port}${basePath ? basePath + '/' : ''}${https ? ' (HTTPS)' : ''}...`
    )
  );

  try {
    // The server prints its own "running at" line (it also covers the daemon and
    // service launch paths), so this one used to be a duplicate of it.
    const server = await startWebServer(
      port,
      https,
      false,
      host,
      titleHostname,
      allowUnauthenticatedNetwork,
      basePath,
      allowUnauthenticatedTunnel
    );
    if (https) {
      console.log(palette.warn('  Note: Accept the self-signed certificate in your browser on first visit'));
    }
    console.log(palette.muted('  Press Ctrl+C to stop\n'));

    // Graceful shutdown handler — flush state and clean up on SIGTERM/SIGINT
    let shuttingDown = false;
    const shutdown = async (signal: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(palette.warn(`\n${signal} received, shutting down gracefully...`));
      // A hung stop() must not keep the process alive: the listener is already
      // closed by then, and a KeepAlive LaunchDaemon only respawns the server once
      // it EXITS (systemd would SIGKILL after TimeoutStopSec; launchd does not).
      // Seen after a self-update on macOS: port closed, process alive, service down.
      setTimeout(() => {
        console.error(palette.err(`Shutdown did not finish in ${SHUTDOWN_FORCE_EXIT_MS / 1000}s, forcing exit`));
        process.exit(1);
      }, SHUTDOWN_FORCE_EXIT_MS).unref();
      try {
        await server.stop();
      } catch (err) {
        console.error(palette.err(`Error during shutdown: ${getErrorMessage(err)}`));
      }
      process.exit(0);
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGHUP', () => shutdown('SIGHUP'));
  } catch (err) {
    console.error(palette.err(`✗ Failed to start web server: ${getErrorMessage(err)}`));
    process.exit(1);
  }
});

// Supervised service: the "still there after a reboot" answer, where `web -d` is
// the "still there after I close this shell" one (issue #231).
const serviceCmd = program
  .command('service')
  .description('Manage the background service (systemd user unit on Linux, LaunchAgent on macOS)');

addWebLaunchOptions(
  serviceCmd.command('install').description('Install and start the service, then verify it answers')
).action(async (options) => {
  const launch = toWebLaunchOptions(options);
  refuseUnauthenticatedNetwork(launch);

  // Install polls the new unit's /api/status for up to 30s before it can honestly
  // report success, so the wait needs a visible heartbeat.
  const result = await withSpinner('Installing the ConclaveHub service, waiting for it to answer...', () =>
    installService(launch)
  );
  for (const warning of result.warnings ?? []) console.log(palette.warn(`⚠ ${warning}`));

  if (!result.ok) {
    console.error(palette.err(`✗ ${result.message}`));
    process.exit(1);
  }
  console.log(palette.ok(`✓ ${result.message}`));
  console.log(palette.muted(`  Unit: ${result.unitPath}`));
  if (process.env.CONCLAVEHUB_PASSWORD) {
    console.log(
      palette.warn(
        '  Note: CONCLAVEHUB_PASSWORD was NOT copied into the unit file. Add it there yourself; without it the service only starts on 127.0.0.1.'
      )
    );
  }
});

serviceCmd
  .command('uninstall')
  .description('Stop the service and remove its unit file')
  .action(() => {
    const result = uninstallService();
    if (!result.ok) {
      console.error(palette.err(`✗ ${result.message}`));
      process.exit(1);
    }
    console.log(palette.ok(`✓ ${result.message}`));
  });

addWebLaunchOptions(
  serviceCmd.command('status').description('Show whether the service is installed and running')
).action(async (options) => {
  const status = await serviceStatus(toWebLaunchOptions(options));
  if (!status.kind) {
    console.log(palette.warn(`No supported supervisor on ${process.platform}. Use \`conclavehub web -d\` instead.`));
    return;
  }
  console.log(`  Supervisor: ${status.kind} (${status.name})`);
  console.log(`  Unit file:  ${status.installed ? palette.ok(status.unitPath) : palette.muted('not installed')}`);
  console.log(`  Loaded:     ${status.loaded ? palette.ok('yes') : palette.muted('no')}`);
  const version = status.version ? ` (v${status.version})` : '';
  console.log(
    `  Responding: ${status.responding ? palette.ok(`yes at ${status.url}${version}`) : palette.muted(`no at ${status.url}`)}`
  );
});

addWebLaunchOptions(
  program
    .command('install')
    .description('Install and start ConclaveHub as a boot service (one-step setup)')
    .option('--no-service', 'Start as a background daemon without registering a boot service')
).action(async (options) => {
  const launch = toWebLaunchOptions(options);
  const res = await withSpinner('Setting up ConclaveHub...', () =>
    performOneStepInstall({ ...launch, noService: options.service === false })
  );
  for (const w of res.warnings ?? []) console.log(palette.warn(`⚠ ${w}`));
  if (!res.ok) {
    console.error(palette.err(`✗ ${res.message}`));
    process.exit(1);
  }
  console.log(palette.ok(`✓ ${res.message}`));
  console.log(`  Dashboard: ${palette.accent(res.url)}`);
  try {
    const qr = await QRCode.toString(res.url, { type: 'terminal', small: true });
    console.log(qr);
  } catch {
    /* terminal QR optional */
  }
});

addWebLaunchOptions(
  program
    .command('uninstall')
    .description('Stop ConclaveHub and remove its boot service')
    .option('--purge', 'Also remove the ~/.conclavehub data directory')
).action(async (options) => {
  const launch = toWebLaunchOptions(options);
  const res = await withSpinner('Uninstalling ConclaveHub...', () =>
    performOneStepUninstall({ ...launch, purge: Boolean(options.purge) })
  );
  for (const msg of res.messages) {
    console.log(palette.muted(`  • ${msg}`));
  }
  console.log(palette.ok('✓ ConclaveHub uninstalled.'));
});

// ============ Multi-user Commands ============
//
// Operate directly on ~/.conclavehub/users.json (via user-store) with NO running
// server, honoring CONCLAVEHUB_INSTANCE. This is the headless bootstrap path and the
// recovery answer to "locked out: last admin forgot password".

/** Read a password from stdin without echoing. Falls back to plain read on non-TTY. */
function promptHiddenPassword(question: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
    // Non-interactive: read a single line from stdin.
    return new Promise((resolve) => {
      let buf = '';
      stdin.setEncoding('utf8');
      stdin.on('data', (d) => (buf += d));
      stdin.on('end', () => resolve(buf.replace(/\r?\n$/, '')));
    });
  }
  return new Promise((resolve) => {
    process.stdout.write(question);
    let input = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (chunk: string) => {
      for (const c of chunk) {
        if (c === '\n' || c === '\r' || c === '\u0004') {
          stdin.setRawMode!(false);
          stdin.pause();
          stdin.removeListener('data', onData);
          process.stdout.write('\n');
          resolve(input);
          return;
        } else if (c === '\u0003') {
          process.stdout.write('\n');
          process.exit(1);
        } else if (c === '\u007f' || c === '\b') {
          input = input.slice(0, -1);
        } else {
          input += c;
        }
      }
    };
    stdin.on('data', onData);
  });
}

function readAllStdin(): Promise<string> {
  return new Promise((resolve) => {
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => (buf += d));
    process.stdin.on('end', () => resolve(buf.replace(/\r?\n$/, '')));
  });
}

const usersCmd = program.command('users').description('Manage multi-user accounts (~/.conclavehub/users.json)');

usersCmd
  .command('add <name>')
  .description('Create a user (prompts for password; use --password-stdin for scripts)')
  .option('--admin', 'Create as an admin')
  .option('--password-stdin', 'Read the password from stdin instead of prompting')
  .action(async (name, options) => {
    const { createUser, isValidUsername } = await import('./user-store.js');
    if (!isValidUsername(name)) {
      console.error(palette.err('✗ Username must be lowercase, start alphanumeric, 2-32 chars ([a-z0-9_-])'));
      process.exit(1);
    }
    try {
      let password: string;
      if (options.passwordStdin) {
        password = await readAllStdin();
      } else {
        password = await promptHiddenPassword('New password: ');
        const confirm = await promptHiddenPassword('Confirm password: ');
        if (password !== confirm) {
          console.error(palette.err('✗ Passwords do not match'));
          process.exit(1);
        }
      }
      if (!password || password.length < 8) {
        console.error(palette.err('✗ Password must be at least 8 characters'));
        process.exit(1);
      }
      const user = await createUser({ username: name, role: options.admin ? 'admin' : 'user', password });
      console.log(palette.ok(`✓ Created ${user.role} "${user.username}"`));
    } catch (err) {
      console.error(palette.err(`✗ ${getErrorMessage(err)}`));
      process.exit(1);
    }
  });

usersCmd
  .command('passwd <name>')
  .description('Reset a user password')
  .option('--password-stdin', 'Read the new password from stdin instead of prompting')
  .action(async (name, options) => {
    const { setPassword } = await import('./user-store.js');
    try {
      let password: string;
      if (options.passwordStdin) {
        password = await readAllStdin();
      } else {
        password = await promptHiddenPassword('New password: ');
        const confirm = await promptHiddenPassword('Confirm password: ');
        if (password !== confirm) {
          console.error(palette.err('✗ Passwords do not match'));
          process.exit(1);
        }
      }
      await setPassword(name, password, { mustChangePassword: false });
      console.log(palette.ok(`✓ Password updated for "${name}"`));
    } catch (err) {
      console.error(palette.err(`✗ ${getErrorMessage(err)}`));
      process.exit(1);
    }
  });

usersCmd
  .command('list')
  .alias('ls')
  .description('List all users')
  .action(async () => {
    const { readUsers } = await import('./user-store.js');
    const users = await readUsers(true);
    if (users.length === 0) {
      console.log(palette.warn('No users defined (run: conclavehub users add <name> --admin)'));
      return;
    }
    console.log(palette.emph('\nUsers:'));
    for (const u of users) {
      const role = u.role === 'admin' ? palette.accent('admin') : palette.info('user ');
      const state = u.disabled ? palette.err('disabled') : palette.ok('enabled ');
      const flags = [u.mustChangePassword ? 'must-change-pw' : '', u.canBypassPermissions ? 'can-bypass' : '']
        .filter(Boolean)
        .join(' ');
      console.log(`  ${role} ${state} ${u.username}${flags ? palette.muted(`  [${flags}]`) : ''}`);
    }
    console.log('');
  });

usersCmd
  .command('rm <name>')
  .description('Delete a user')
  .option('--delete-space', "Also delete the user's ~/conclavehub-users/<name> space")
  .action(async (name, options) => {
    const { deleteUser, deleteUserSpace } = await import('./user-store.js');
    try {
      await deleteUser(name);
      if (options.deleteSpace) {
        await deleteUserSpace(name);
        console.log(palette.ok(`✓ Deleted user "${name}" and their space`));
      } else {
        console.log(palette.ok(`✓ Deleted user "${name}" (space left on disk)`));
      }
    } catch (err) {
      console.error(palette.err(`✗ ${getErrorMessage(err)}`));
      process.exit(1);
    }
  });

/**
 * Missing REQUIRED tools are failures; a missing optional one or a skipped check
 * is just absence, so it stays muted rather than shouting red at everyone
 * without LibreOffice installed.
 */
function dependencyTone(result: ToolResult): Tone {
  if (result.status === 'ok') return 'ok';
  if (result.status === 'skipped') return 'idle';
  return result.required ? 'err' : 'idle';
}

/**
 * The colorize hook `dependency-report.ts` was written for. Versions stay in the
 * default color (they are data, not a verdict); everything that IS a verdict is
 * painted, and the supporting detail is muted so the glyph column reads first.
 */
const DOCTOR_STYLE: ReportStyle = {
  title: (text) => palette.emph(text),
  heading: (text) => palette.emph(palette.info(text)),
  glyph: (result, glyph) => tint(dependencyTone(result), glyph),
  label: (text) => text,
  status: (result, text) => (result.status === 'ok' ? text : tint(dependencyTone(result), text)),
  path: (text) => palette.muted(text),
  meta: (text) => palette.muted(text),
  summary: (text) => palette.emph(text),
};

program
  .command('doctor')
  .alias('check-deps')
  .description('Check ConclaveHub tool dependencies (Node, Claude CLI, tmux, LibreOffice, MS Office)')
  .option('--json', 'Output structured JSON instead of a table')
  .option('--category <name>', 'Only check one category (core|office|other)')
  .action(async (options) => {
    const { createRealHost, checkAll } = await import('./utils/dependency-checker.js');
    const { renderTable, renderJson, computeExitCode } = await import('./utils/dependency-report.js');
    const { dependencyRegistry, TOOL_CATEGORIES } = await import('./config/dependency-registry.js');

    if (options.category && !(TOOL_CATEGORIES as readonly string[]).includes(options.category)) {
      console.error(`Unknown category "${options.category}". Valid categories: ${TOOL_CATEGORIES.join(', ')}`);
      process.exit(2);
    }

    const host = createRealHost();
    const allTools = dependencyRegistry();
    const registry = options.category ? allTools.filter((t) => t.category === options.category) : allTools;
    const results = checkAll(registry, host);

    if (options.json) {
      // Raw JSON, never styled: this output is parsed, not read.
      console.log(JSON.stringify(renderJson(results, host.environment), null, 2));
    } else {
      console.log(renderTable(results, host.environment, DOCTOR_STYLE));
      const { verifySafetyNetReady } = await import('./security/audit.js');
      const sn = verifySafetyNetReady();
      console.log(
        sn.active
          ? `\nSafety Net: ACTIVE (${sn.wrappers.length} universal CLI wrappers verified, fail-closed startup gate ON)`
          : `\nSafety Net: WARNING (${sn.error ?? 'not initialized'}) — run \`conclavehub security audit\` or start a session to repair`
      );
      const winNote = windowsDoctorNote();
      if (winNote) console.log(`\n${palette.muted(winNote)}`);
    }
    process.exit(computeExitCode(results));
  });

const securityCmd = program.command('security').description('Security posture audit and prompt-injection scanning');

securityCmd
  .command('audit')
  .description('Audit ConclaveHub state permissions, safe-bin wrappers, policy posture, and (--deep) context/skills')
  .option('--deep', 'Also scan workspace context files and installed skills for prompt injection / bytecode')
  .option('--dir <path>', 'Workspace directory to scan in --deep mode', process.cwd())
  .option('--json', 'Output structured JSON')
  .action(async (options) => {
    const { runSecurityAudit, formatSecurityAuditReport } = await import('./security/audit.js');
    const report = runSecurityAudit({
      workingDir: options.dir,
      deep: Boolean(options.deep),
    });
    if (options.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatSecurityAuditReport(report));
    }
    process.exit(report.ok ? 0 : 1);
  });

securityCmd
  .command('scan [dir]')
  .description('Scan workspace context files (AGENTS.md, CLAUDE.md, etc.) and skills for prompt injection')
  .option('--json', 'Output structured JSON')
  .action(async (dir, options) => {
    const { scanWorkspaceContextFiles, scanSkillsDirectory } = await import('./security/context-scanner.js');
    const targetDir = dir || process.cwd();
    const contextFindings = scanWorkspaceContextFiles(targetDir);
    const skillsScan = scanSkillsDirectory(targetDir);
    const findings = [...contextFindings, ...skillsScan.findings];
    const deduped = findings.filter(
      (f, idx) => findings.findIndex((o) => o.file === f.file && o.rule === f.rule) === idx
    );
    if (options.json) {
      console.log(JSON.stringify({ targetDir, scannedFiles: skillsScan.scannedFiles, findings: deduped }, null, 2));
    } else if (deduped.length === 0) {
      console.log(`PASS: Scanned ${skillsScan.scannedFiles} files in ${targetDir}, no findings.`);
    } else {
      for (const f of deduped) {
        console.log(`[${f.severity.toUpperCase()}] ${f.rule}: ${f.detail} (${f.file})`);
      }
    }
    process.exit(deduped.length === 0 ? 0 : 1);
  });

export { program };
