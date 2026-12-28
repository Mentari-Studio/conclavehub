/**
 * @fileoverview A Lead never changes a file: the workers do the work and the server's checks judge it. Its terminal only
 * looks at things, and is closed from a plan's start until the user's next message after it. Asked before every such tool
 * call by the CLI's own hook (POST /api/hook-event, `pre_tool`). A Lead alone, or one the workspace lets code, is free.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getDataDir } from '../../config/instance.js';
import { agentForSession } from '../../agents/agent-store.js';
import { type ChatMessage, readThread } from '../../agents/chat-store.js';
import { getDoc } from '../../agents/conclavehub-db.js';
import { getWorkspace, listWorkspaces, type Workspace } from '../../agents/workspace-store.js';
import { isReadOnlyCommand, linesShown } from './read-only-command.js';
import { chatTurnOrigin } from './turn-origin.js';

/**
 * The tools of Claude, Codex, Antigravity and OpenCode that change a file. By pattern, because they get new names
 * (Antigravity: write_to_file became write_file). ConclaveHub's own tools, such as skill_write_file, do not match.
 */
const EDIT_TOOLS =
  /^(edit|multiedit|write|patch|apply_patch|notebookedit|str_replace_editor|text_editor|file_(edit|write)|(multi_)?(write|edit|create|delete|remove|move|rename|replace|append|insert)_(\w+_)?(file|files|notebook|content))$/i;
/** Those that run a command. */
const RUN_TOOLS = /^(bash|shell|exec_command|write_stdin|monitor|run_command|send_command_input)$/i;

/** Those that show a file without the terminal. */
const READ_TOOLS =
  /^(read|read_file|read_many_files|view|view_file|view_code_item|view_file_outline|grep|grep_search|codebase_search)$/i;

/** So much a Lead may read to judge finished work, the first time and after repairs: all of it costs more than building it. */
export const linesToJudge = (finalChecks = 1) => (finalChecks > 1 ? 150 : 400);
/** Lines asked for so far, by plan and round; forgotten at a restart. */
const linesRead = new Map<string, number>();

/** Why this look at the finished work is refused; undefined when it fits in what is left. */
function tooMuch(card: ChatMessage, command: string | undefined): string | undefined {
  const round = card.leadWorkflow?.finalChecks ?? 1;
  const key = `${card.id}:${round}`;
  const left = linesToJudge(round) - (linesRead.get(key) ?? 0);
  const lines = command === undefined ? undefined : linesShown(command);
  if (lines !== undefined && lines <= left) {
    linesRead.set(key, linesToJudge(round) - left + lines);
    return undefined;
  }
  return left > 0
    ? `Locked: to judge the finished work you read at most ${left} more lines, with the terminal. End every part of the command in ` +
        '| head -N (or use sed -n A,Bp on one file); the Ns count. Look first with grep, then at that place.'
    : 'Locked: you have read all you may for this judgement. Decide now from what you know, and tell the user what you did not look at.';
}

const endOf = (card: ChatMessage) => card.leadWorkflow?.editedAt ?? card.ts;

/** The workspace whose Lead speaks in this session; also when nobody wrote to it since the last restart. */
async function ledBy(sessionId: string): Promise<Workspace | undefined> {
  const at = chatTurnOrigin(sessionId);
  const agent = at ? undefined : (await agentForSession(sessionId))?.agentId;
  if (!at && !agent) return undefined;
  const all = at ? [await getWorkspace(at.workspace)] : (await listWorkspaces()).filter((w) => w.lead === agent);
  return all.find((w) => w?.lead && getDoc<{ id: string }>('chat-session', `${w.id}:${w.lead}`)?.id === sessionId);
}

/**
 * A locked lead's session, as a file next to the hook secret: the hook itself refuses when the server does not answer.
 * shortcut: an empty file per lead session, never removed; and a CLI in Docker does not see it. Sweep or mount when needed.
 */
const markOf = (sessionId: string) => join(getDataDir(), 'leads', sessionId);
export const isLocked = (ws: Workspace | undefined, agentId?: string) =>
  !!ws?.lead && ws.agents.length > 1 && !ws.leadMayCode && (agentId ?? ws.lead) === ws.lead;
export function markLead(sessionId: string, locked: boolean): void {
  if (!/^[\w-]+$/.test(sessionId)) return;
  if (!locked) return rmSync(markOf(sessionId), { force: true });
  mkdirSync(join(getDataDir(), 'leads'), { recursive: true });
  writeFileSync(markOf(sessionId), '');
}

/** The workspace this session is the locked lead of; brings its mark up to date. */
export async function lockedIn(sessionId: string): Promise<Workspace | undefined> {
  const ws = await ledBy(sessionId);
  const locked = isLocked(ws);
  markLead(sessionId, locked);
  return locked ? ws : undefined;
}

/** Same as leadLock, and a refusal when it cannot tell for a session that is known as a locked lead's. */
export async function leadLockOrWait(sessionId: string, tool: string, command?: string): Promise<string | undefined> {
  return leadLock(sessionId, tool, command).catch((err) => {
    console.warn('[lead-lock]', err);
    return existsSync(markOf(sessionId))
      ? 'Locked: ConclaveHub could not check this. Try again in a minute.'
      : undefined;
  });
}

/** The command in a hook's payload, in the words of each CLI. */
export function commandOf(data: Record<string, unknown> | null | undefined): string | undefined {
  const call = data?.toolCall as { args?: unknown } | undefined;
  const input = (data?.tool_input ?? call?.args) as Record<string, unknown> | undefined;
  const text = input?.command ?? input?.cmd ?? input?.CommandLine;
  // Codex: ['bash', '-lc', 'the command'].
  if (Array.isArray(text)) return text.length === 3 && /^-l?c$/.test(String(text[1])) ? String(text[2]) : undefined;
  return typeof text === 'string' ? text : undefined;
}

/** Why this session may not use the tool now; undefined when it may. */
export async function leadLock(sessionId: string, tool: string, command?: string): Promise<string | undefined> {
  const edits = EDIT_TOOLS.test(tool);
  const reads = READ_TOOLS.test(tool);
  if (!edits && !reads && !RUN_TOOLS.test(tool)) return undefined;
  const ws = await lockedIn(sessionId);
  if (!ws) return undefined;
  if (edits)
    return (
      'Locked: a Lead changes no file, also not in a copy. Say where it is wrong and how to solve it, and give that to ' +
      'a worker with delegate_task, or send the result back with reject_task.'
    );
  const at = chatTurnOrigin(sessionId);
  const msgs = at ? (await readThread(ws.id, at.channel, at.thread)).filter((m) => !m.deleted) : [];
  const card = [...msgs].reverse().find((m) => m.leadWorkflow);
  const wf = card?.leadWorkflow;
  const judges = wf?.stage === 'verifying';
  if (reads) return judges ? tooMuch(card!, undefined) : undefined;
  // Every step done but the plan still open: the final check failed, so the Lead may look for itself.
  const runs = wf?.stage === 'goal' && wf.tasks?.some((t) => t.status !== 'done');
  // Closed: all that is left is telling the user, until they write again.
  const closed = wf?.stage === 'completed' && !msgs.some((m) => m.author.kind === 'human' && m.ts > endOf(card!));
  if (wf && (runs || closed))
    return (
      `Locked while the plan "${wf.title}" ${closed ? 'has just closed' : 'runs'}. ConclaveHub checks every result by itself and tells you when one needs ` +
      'a decision. To look at a result use task_result or worktree_diff; to change something use delegate_task or ' +
      'reject_task. With nothing to decide, end your turn.'
    );
  if (command !== undefined && isReadOnlyCommand(command)) return judges ? tooMuch(card!, command) : undefined;
  return (
    "Locked: a Lead's terminal only looks at things: plain ls, cat, head, tail, grep, rg, find, wc, diff, sed -n 1,80p and git " +
    'log, show, diff, status, joined with | ; or &&. No scripts, copies, installs, merges or test runs: ConclaveHub runs the ' +
    'tests, and a worker does the rest with delegate_task.'
  );
}
