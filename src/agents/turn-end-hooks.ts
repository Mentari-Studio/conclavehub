/**
 * @fileoverview ConclaveHub turn-end hooks written into an agent session's workspace, for CLIs that read
 * hooks only from files (`capabilities.agentStopHook`: 'agy-hooks-json', 'opencode-plugin'). Owner decision
 * 2026-11-29: project files, never the user's global config. Both are ADD-ONLY: a file that does not parse,
 * a symlink on the way, or a file ConclaveHub did not write is left alone (that session simply keeps the
 * screen-based idle). Outside a ConclaveHub pane the hook finds no CONCLAVEHUB_API_URL and does nothing.
 */
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { getCli } from '../config/cli-registry/index.js';
import {
  agentConversationHookCommand,
  agentStopHookCommand,
  agentToolHookCommand,
  TOOL_UNANSWERED,
} from '../hooks-config.js';
import { writeFileAtomic } from './agent-store.js';

export const AGY_HOOK_NAME = 'conclavehub-turn-end';
export const OPENCODE_PLUGIN_FILE = 'conclavehub-turn-end.js';
export const COPILOT_ACTIVITY_HOOK_FILE = 'conclavehub-live-room-activity.json';
const PLUGIN_MARKER = '// conclavehub-turn-end (written by ConclaveHub ConclaveHub; safe to delete)';

/** lstat every component below `root`: false when any existing one is not a plain directory. */
async function plainDirs(root: string, parts: string[]): Promise<boolean> {
  for (let i = 1; i <= parts.length; i++) {
    const st = await fs.lstat(join(root, ...parts.slice(0, i))).catch(() => undefined);
    if (!st) return true; // the rest does not exist yet: mkdir makes plain folders
    if (!st.isDirectory()) return false;
  }
  return true;
}

export function opencodePluginSource(): string {
  return `${PLUGIN_MARKER}
import { spawn, spawnSync } from "node:child_process";
const CMD = ${JSON.stringify(agentStopHookCommand())};
const IDENTITY = ${JSON.stringify(agentConversationHookCommand())};
const FAILED = ${JSON.stringify(agentToolHookCommand('agent_error'))};
const TOOL = ${JSON.stringify(agentToolHookCommand())};
let last;
function report(sessionId) {
  if (!process.env.CONCLAVEHUB_SESSION_ID || !sessionId || last === sessionId) return;
  last = sessionId;
  const p = spawn("sh", ["-c", IDENTITY], { stdio: ["pipe", "ignore", "ignore"] });
  p.on("error", () => { if (last === sessionId) last = undefined; });
  p.stdin.on("error", () => {});
  p.stdin.end(JSON.stringify({ sessionId }));
}
export const ConclaveHubTurnEnd = async () => ({
  "tool.execute.before": async ({ tool }, { args } = {}) => {
    if (!process.env.CONCLAVEHUB_SESSION_ID || !/^(bash|edit|write|patch|apply_patch|multiedit|read|grep)$/.test(tool)) return;
    const r = spawnSync("sh", ["-c", TOOL], { input: JSON.stringify({ tool_name: tool, tool_input: { command: args?.command } }), encoding: "utf8", timeout: 6000 });
    let why;
    try { why = JSON.parse(r.stdout).hookSpecificOutput?.permissionDecisionReason; } catch {}
    if (why) throw new Error(why);
  },
  "chat.message": async ({ sessionID }) => report(sessionID),
  event: async ({ event }) => {
    if (event.type === "session.created" && !event.properties?.info?.parentID) report(event.properties?.info?.id);
    if (event.type === "session.error" && process.env.CONCLAVEHUB_SESSION_ID) {
      const e = event.properties?.error ?? {};
      if (e.name === "MessageAbortedError") return;
      const p = spawn("sh", ["-c", FAILED], { stdio: ["pipe", "ignore", "ignore"] });
      p.on("error", () => {});
      p.stdin.on("error", () => {});
      p.stdin.end(JSON.stringify({ status: e.data?.statusCode, message: String(e.data?.message ?? e.name ?? "").slice(0, 500) }));
      return;
    }
    if (event.type !== "session.idle" || !process.env.CONCLAVEHUB_SESSION_ID) return;
    const p = spawn("sh", ["-c", CMD], { stdio: ["pipe", "ignore", "ignore"] });
    p.stdin.end("{}");
  },
});
`;
}

async function ensureAgyHook(workingDir: string): Promise<boolean> {
  if (!(await plainDirs(workingDir, ['.agents']))) return false;
  const file = join(workingDir, '.agents', 'hooks.json');
  const st = await fs.lstat(file).catch(() => undefined);
  if (st && !st.isFile()) return false;
  let doc: Record<string, unknown> = {};
  if (st) {
    try {
      const parsed = JSON.parse(await fs.readFile(file, 'utf-8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
      doc = parsed as Record<string, unknown>;
    } catch {
      return false; // never rewrite a file we cannot read back
    }
  }
  const legacy = { Stop: [{ type: 'command', command: agentStopHookCommand(), timeout: 30 }] };
  const talks = {
    ...legacy,
    PreInvocation: [{ type: 'command', command: agentConversationHookCommand(), timeout: 3 }],
  };
  // Only a block ConclaveHub wrote itself is brought up to date.
  const written = Object.hasOwn(doc, AGY_HOOK_NAME) ? JSON.stringify(doc[AGY_HOOK_NAME]) : undefined;
  const asks = (command: string, matcher: string) => ({
    ...talks,
    PreToolUse: [
      {
        matcher,
        hooks: [{ type: 'command', command, timeout: 10 }],
      },
    ],
  });
  const before = asks(
    agentToolHookCommand('pre_tool', `echo '{}'`),
    'run_command|send_command_input|write_to_file|replace_file_content|multi_replace_file_content'
  );
  const changes =
    'run_command|send_command_input|.*(write|edit|create|delete|remove|move|rename|replace|append|insert|patch).*';
  const noReads = asks(agentToolHookCommand('pre_tool', TOOL_UNANSWERED.agy), changes);
  if (written && ![legacy, talks, before, noReads].some((old) => written === JSON.stringify(old))) return true;
  doc[AGY_HOOK_NAME] = asks(
    agentToolHookCommand('pre_tool', TOOL_UNANSWERED.agy),
    // Wide on purpose, tools get new names; the server decides which of them change or show a file.
    `${changes}|view.*|read.*|.*search`
  );
  await fs.mkdir(join(workingDir, '.agents'), { recursive: true });
  await writeFileAtomic(file, JSON.stringify(doc, null, 2) + '\n');
  return true;
}

/** cursor-agent: `.cursor/hooks.json` `{ version: 1, hooks: { stop: [{ command }] } }`; ours is found by its command. */
async function ensureCursorHook(workingDir: string): Promise<boolean> {
  if (!(await plainDirs(workingDir, ['.cursor']))) return false;
  const file = join(workingDir, '.cursor', 'hooks.json');
  const st = await fs.lstat(file).catch(() => undefined);
  if (st && !st.isFile()) return false;
  let doc: { version?: unknown; hooks?: Record<string, unknown> } = { version: 1 };
  if (st) {
    try {
      const parsed = JSON.parse(await fs.readFile(file, 'utf-8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
      doc = parsed as typeof doc;
    } catch {
      return false;
    }
  }
  const hooks = doc.hooks ?? {};
  if (typeof hooks !== 'object' || Array.isArray(hooks)) return false;
  const stop = hooks.stop ?? [];
  if (!Array.isArray(stop)) return false;
  const command = agentStopHookCommand();
  if (stop.some((h) => (h as { command?: unknown })?.command === command)) return true;
  doc.hooks = { ...hooks, stop: [...stop, { command }] };
  await fs.mkdir(join(workingDir, '.cursor'), { recursive: true });
  await writeFileAtomic(file, JSON.stringify(doc, null, 2) + '\n');
  return true;
}

async function ensureOpencodePlugin(workingDir: string): Promise<boolean> {
  const parts = ['.opencode', 'plugin'];
  if (!(await plainDirs(workingDir, parts))) return false;
  const file = join(workingDir, ...parts, OPENCODE_PLUGIN_FILE);
  const st = await fs.lstat(file).catch(() => undefined);
  if (st) {
    if (!st.isFile()) return false;
    const text = await fs.readFile(file, 'utf-8').catch(() => '');
    if (!text.startsWith(PLUGIN_MARKER)) return false; // the user's own file of that name
    if (text === opencodePluginSource()) return true;
  }
  await fs.mkdir(join(workingDir, ...parts), { recursive: true });
  await writeFileAtomic(file, opencodePluginSource());
  return true;
}

async function ensureCopilotActivityHook(workingDir: string): Promise<boolean> {
  const parts = ['.github', 'hooks'];
  if (!(await plainDirs(workingDir, parts))) return false;
  const path = join(workingDir, ...parts, COPILOT_ACTIVITY_HOOK_FILE);
  const entry = { type: 'command', bash: agentConversationHookCommand(), timeoutSec: 3 };
  const body =
    JSON.stringify({ version: 1, hooks: { sessionStart: [entry], userPromptSubmitted: [entry] } }, null, 2) + '\n';
  await fs.mkdir(join(workingDir, ...parts), { recursive: true });
  if (await fs.lstat(path).catch(() => undefined)) return false;
  await fs.writeFile(path, body, { flag: 'wx' });
  return true;
}

/** Installs the CLI's file-based turn-end hook in `workingDir`. False = not installed (left as found). */
export async function ensureTurnEndHook(mode: string, workingDir: string): Promise<boolean> {
  const capabilities = getCli(mode)?.capabilities;
  if (capabilities?.transcript === 'copilot-jsonl') return ensureCopilotActivityHook(workingDir).catch(() => false);
  const kind = capabilities?.agentStopHook;
  if (kind === 'agy-hooks-json') return ensureAgyHook(workingDir).catch(() => false);
  if (kind === 'opencode-plugin') return ensureOpencodePlugin(workingDir).catch(() => false);
  if (kind === 'cursor-hooks-json') return ensureCursorHook(workingDir).catch(() => false);
  return false;
}
