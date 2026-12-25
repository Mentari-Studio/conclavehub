/**
 * @fileoverview A ConclaveHub-owned settings folder for each agent session (`capabilities.agentHome`).
 *
 * An agent's tools come from ConclaveHub, not from what the user installed in their own CLI: no user MCP
 * servers, skills, plugins, hooks or rules, unless the user turned one on for that agent. The CLI still
 * needs its login, its history and its databases, so everything else in the real folder is LINKED, never
 * copied: a copied login would be signed out as soon as one of the two copies refreshed its token.
 * Claude needs no folder, it has flags for this (see `claudeAgentSettings`).
 */
import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import type { AgentHomeSpec } from '../config/cli-registry/types.js';
import { getCli } from '../config/cli-registry/index.js';
import { ALL_CONCLAVEHUB_MCP_TOOL_NAMES } from '../mcp-server.js';
import { addServers, type McpServerMap } from '../mcp-sync.js';
import { AgentStoreError } from './agent-store.js';
import { agentHomePath, agentMcpServer } from './snapshot.js';

type Dict = Record<string, unknown>;

/** JSON with comments and trailing commas (`opencode.jsonc`); text inside strings is left alone. */
export function parseJsonc(text: string): Dict {
  const bare = text
    .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m) => (m[0] === '"' ? m : ' '))
    .replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g, (m) => (m === ',' ? '' : m));
  return JSON.parse(bare) as Dict;
}

async function readFirst(paths: string[]): Promise<{ path: string; text: string } | undefined> {
  for (const path of paths) {
    try {
      return { path, text: await fs.readFile(path, 'utf-8') };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }
  return undefined;
}

/** Links every entry of `from` into `to`, except the paths the session owns; a folder that holds one is a real folder. */
async function linkRest(from: string, to: string, own: string[], prefix = ''): Promise<void> {
  await fs.mkdir(to, { recursive: true, mode: 0o700 });
  for (const name of await fs.readdir(from).catch(() => [] as string[])) {
    const rel = prefix + name;
    // `-wal`/`-shm` belong next to the real database; SQLite finds them through the link.
    if (own.includes(rel) || /-(?:wal|shm|journal)$|\.(?:lock|sock)$/.test(name)) continue;
    if (own.some((o) => o.startsWith(`${rel}/`))) await linkRest(join(from, name), join(to, name), own, `${rel}/`);
    else await fs.symlink(join(from, name), join(to, name));
  }
}

function fileText(
  spec: AgentHomeSpec['files'][number],
  source: string | undefined,
  servers: McpServerMap,
  workingDir: string
): string {
  const user = source === undefined ? {} : spec.format === 'toml' ? (parseToml(source) as Dict) : parseJsonc(source);
  const doc: Dict = Object.fromEntries(spec.keep.filter((k) => Object.hasOwn(user, k)).map((k) => [k, user[k]]));
  Object.assign(doc, spec.set);
  if (spec.trust) {
    // The owner put the agent in this folder; the answer to the CLI's own question would be lost with the session.
    const { key, as } = spec.trust;
    if (as === 'list') doc[key] = [...new Set([...((doc[key] as string[] | undefined) ?? []), workingDir])];
    else doc[key] = { ...(doc[key] as Dict | undefined), [workingDir]: { trust_level: 'trusted' } };
  }
  if (spec.allow) {
    const perms = (doc.permissions ?? {}) as { allow?: unknown[] };
    const ours = ALL_CONCLAVEHUB_MCP_TOOL_NAMES.map((t) => spec.allow!.replace('{tool}', t));
    doc.permissions = { ...perms, allow: [...new Set([...(perms.allow ?? []), ...ours])] };
  }
  const text = spec.format === 'toml' ? stringifyToml(doc) : JSON.stringify(doc, null, 2);
  return spec.servers ? addServers(spec.servers, text, servers) : text;
}

/**
 * Builds the folder before the CLI starts. `env` is the session's own environment: a user who moved the CLI's
 * real folder there gets that one linked. Throws when a settings file cannot be read, because an agent that
 * started without the user's provider settings would fail later with no reason shown.
 */
export async function buildAgentHome(
  mode: string,
  sessionId: string,
  workingDir: string,
  servers: McpServerMap = {},
  env: Record<string, string | undefined> = {},
  home = homedir()
): Promise<string | undefined> {
  const spec = getCli(mode)?.capabilities.agentHome;
  // shortcut: Windows needs admin rights for file links, so agents there still see the user's setup; revisit with the Windows release.
  if (!spec || process.platform === 'win32') return undefined;
  const moved = spec.envVar && (env[spec.envVar] || process.env[spec.envVar]);
  const real = moved && isAbsolute(moved) ? moved : join(home, spec.real);
  for (const dir of spec.dirs ?? []) await fs.mkdir(join(real, dir), { recursive: true, mode: 0o700 });

  const target = agentHomePath(sessionId);
  await fs.rm(target, { recursive: true, force: true }); // removes links, never what they point to
  await linkRest(real, target, [...spec.own, ...spec.files.map((f) => f.path)]);
  const all: McpServerMap = { ...servers, conclavehub: { transport: 'stdio', ...agentMcpServer() } };
  for (const file of spec.files) {
    const source = await readFirst([file.path, ...(file.alt ?? [])].map((p) => join(real, p)));
    let text: string;
    try {
      text = fileText(file, source?.text, file.withConclaveHub ? all : servers, workingDir);
    } catch {
      throw new AgentStoreError(
        `${source?.path ?? file.path} could not be read. Fix the file, then try again`,
        'refused'
      );
    }
    await fs.mkdir(dirname(join(target, file.path)), { recursive: true, mode: 0o700 });
    await fs.writeFile(join(target, file.path), text, { mode: 0o600 }); // may hold a server's secret headers
  }
  return target;
}
