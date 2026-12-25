/**
 * @fileoverview ConclaveHub MCP registration for CLIs that read MCP servers only from their user-level
 * config (`capabilities.agentMcpRegister`, agy today). Opt-in by the user (owner decision 2026-11-29):
 * the CLI's own `mcp add` writes ONE `conclavehub` entry; the config file is copied to
 * `<file>.conclavehub-bak` first, and `off` runs the CLI's `mcp remove`. Outside a ConclaveHub pane the server
 * finds no CONCLAVEHUB_API_URL and only reports that it is not configured.
 */
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getCli } from '../config/cli-registry/index.js';
import { AgentStoreError } from './agent-store.js';
import { binaryFor, runHeadless } from './review.js';
import { agentMcpServer } from './snapshot.js';
import { ALL_CONCLAVEHUB_MCP_TOOL_NAMES } from '../mcp-server.js';
import { writeFileAtomic } from './agent-store.js';

export const AGENT_MCP_NAME = 'conclavehub';
/** Its name before the rename of 2026-12-17. */
const OLD_MCP_NAME = 'conclave';

function expand(argv: string[], server = AGENT_MCP_NAME): string[] {
  const s = agentMcpServer();
  return argv.flatMap((a) => (a === '{serverArgv}' ? [s.command, ...s.args] : a === '{server}' ? [server] : [a]));
}

function setup(mode: string) {
  const caps = getCli(mode)?.capabilities;
  const reg = caps?.agentMcpRegister;
  if (!reg) throw new AgentStoreError(`"${mode}" takes MCP servers per launch; nothing to register`, 'invalid');
  const bin = binaryFor(mode);
  if (!bin) throw new AgentStoreError(`"${mode}" is not installed`, 'not_found');
  return { reg, bin, file: caps.mcpConfig ? join(homedir(), caps.mcpConfig.path) : undefined };
}

async function mcpServersOf(mode: string): Promise<Record<string, unknown>> {
  const file = getCli(mode)?.capabilities.mcpConfig?.path;
  if (!file) return {};
  try {
    const j = JSON.parse(await fs.readFile(join(homedir(), file), 'utf-8')) as { mcpServers?: Record<string, unknown> };
    return j.mcpServers ?? {};
  } catch {
    return {};
  }
}

/** Whether the CLI's config already lists the conclavehub server (unreadable = false). */
export const cliMcpRegistered = async (mode: string): Promise<boolean> =>
  Object.hasOwn(await mcpServersOf(mode), AGENT_MCP_NAME);

/** An agent with its own settings folder gets the tools there; the user's own config is not involved. */
export const needsRegistration = (mode: string): boolean => {
  const caps = getCli(mode)?.capabilities;
  return !!caps?.agentMcpRegister && (!caps.agentHome || process.platform === 'win32');
};

/** An agent in this CLI could not post or report: its tools need the user's consent, and that was not given. */
export const cliLacksTools = async (mode: string): Promise<boolean> =>
  needsRegistration(mode) && !(await cliMcpRegistered(mode));

/** Our entry (also under its old name) whose script is gone: the install was moved or renamed. */
export function brokenRegistration(servers: Record<string, unknown>): string | undefined {
  return [AGENT_MCP_NAME, OLD_MCP_NAME].find((name) => {
    const args = (servers[name] as { args?: string[] } | undefined)?.args;
    return Array.isArray(args) && args.length > 1 && args.at(-1) === 'mcp' && !existsSync(args.at(-2)!);
  });
}

/** The user agreed to these tools before, so a registration that points nowhere is written again. */
export async function repairCliMcp(modes: string[]): Promise<string[]> {
  const fixed: string[] = [];
  for (const mode of modes) {
    if (!getCli(mode)?.capabilities.agentMcpRegister) continue;
    const name = brokenRegistration(await mcpServersOf(mode));
    if (!name) continue;
    await setCliMcp(mode, true);
    if (name === OLD_MCP_NAME) {
      const { reg, bin } = setup(mode);
      await runHeadless(bin, expand(reg.remove, name), { cwd: homedir(), env: { ...process.env }, timeoutMs: 30_000 });
    }
    fixed.push(mode);
  }
  return fixed;
}

/** `settings` with the conclavehub tools added to (on) or removed from (off) `permissions.allow`; other entries kept. */
export function withAgentAllow(settings: Record<string, unknown>, entry: string, on: boolean): Record<string, unknown> {
  const ours = ALL_CONCLAVEHUB_MCP_TOOL_NAMES.map((t) =>
    entry.replaceAll('{server}', AGENT_MCP_NAME).replaceAll('{tool}', t)
  );
  const perms = (
    settings.permissions && typeof settings.permissions === 'object' ? settings.permissions : {}
  ) as Record<string, unknown>;
  const kept = (Array.isArray(perms.allow) ? perms.allow : []).filter(
    (e) =>
      !ours.includes(e as string) && !String(e).startsWith(entry.split('{tool}')[0].replace('{server}', OLD_MCP_NAME))
  );
  return { ...settings, permissions: { ...perms, allow: on ? [...kept, ...ours] : kept } };
}

async function applyAllow(mode: string, on: boolean): Promise<void> {
  const allow = getCli(mode)?.capabilities.agentMcpRegister?.allow;
  if (!allow) return;
  const file = join(homedir(), allow.path);
  let text: string | undefined;
  try {
    text = await fs.readFile(file, 'utf-8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  if (text === undefined && !on) return;
  let settings: Record<string, unknown> = {};
  if (text !== undefined) {
    try {
      settings = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // Never overwrite a file we could not read: the user's own settings would be lost.
      throw new AgentStoreError(`${allow.path} is not valid JSON; tool approvals not changed`, 'refused');
    }
    await fs.copyFile(file, `${file}.conclavehub-bak`);
  }
  await fs.mkdir(join(file, '..'), { recursive: true });
  await writeFileAtomic(file, JSON.stringify(withAgentAllow(settings, allow.entry, on), null, 2));
}

/**
 * Boot-time refresh: a registered CLI whose allow list lacks a newer agent tool (one added after the
 * user registered) gets the missing entries, or that tool stalls on an approval dialog nobody answers.
 * Touches only CLIs the user already registered, and only when an entry is missing.
 */
export async function refreshCliMcpAllow(modes: string[]): Promise<string[]> {
  const fixed: string[] = [];
  for (const mode of modes) {
    const allow = getCli(mode)?.capabilities.agentMcpRegister?.allow;
    if (!allow || !(await cliMcpRegistered(mode))) continue;
    let current: unknown[] = [];
    try {
      const j = JSON.parse(await fs.readFile(join(homedir(), allow.path), 'utf-8')) as {
        permissions?: { allow?: unknown[] };
      };
      current = Array.isArray(j.permissions?.allow) ? j.permissions.allow : [];
    } catch {
      /* missing or unreadable: applyAllow creates it, or refuses an unreadable file */
    }
    const ours = withAgentAllow({}, allow.entry, true) as { permissions: { allow: string[] } };
    if (ours.permissions.allow.every((e) => current.includes(e))) continue;
    await applyAllow(mode, true);
    fixed.push(mode);
  }
  return fixed;
}

export async function setCliMcp(mode: string, on: boolean): Promise<{ registered: boolean; backup?: string }> {
  const { reg, bin, file } = setup(mode);
  let backup: string | undefined;
  if (on && file) {
    backup = `${file}.conclavehub-bak`;
    await fs.copyFile(file, backup).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e; // no config yet: nothing to keep
      backup = undefined;
    });
  }
  const r = await runHeadless(bin, expand(on ? reg.add : reg.remove), {
    cwd: homedir(),
    env: { ...process.env },
    timeoutMs: 30_000,
  });
  if (r.code !== 0 && on) throw new AgentStoreError(`${mode} mcp add failed (exit ${r.code})`, 'refused');
  await applyAllow(mode, on);
  return { registered: await cliMcpRegistered(mode), ...(backup ? { backup } : {}) };
}
