/**
 * @fileoverview A Lead never changes a file: the workers do the work and the server's checks judge it. Its terminal only
 * looks at things, and is closed from a plan's start until the user's next message after it. Asked before every such tool
 * call by the CLI's own hook (POST /api/hook-event, `pre_tool`). A Lead alone, or one the workspace lets code, is free.
 */
import { agentForSession } from '../../agents/agent-store.js';
import { type ChatMessage, readThread } from '../../agents/chat-store.js';
import { getDoc } from '../../agents/conclavehub-db.js';
import { getWorkspace, listWorkspaces, type Workspace } from '../../agents/workspace-store.js';
import { isReadOnlyCommand } from './read-only-command.js';
import { chatTurnOrigin } from './turn-origin.js';

/** The names Claude, Codex, Antigravity and OpenCode give the tools that change a file, and those that run a command. */
const EDIT_TOOLS =
  /^(apply_patch|edit|multiedit|write|notebookedit|patch|write_to_file|replace_file_content|multi_replace_file_content)$/i;
const RUN_TOOLS = /^(bash|shell|exec_command|write_stdin|monitor|run_command|send_command_input)$/i;

const endOf = (card: ChatMessage) => card.leadWorkflow?.editedAt ?? card.ts;

/** The workspace whose Lead speaks in this session; also when nobody wrote to it since the last restart. */
async function ledBy(sessionId: string): Promise<Workspace | undefined> {
  const at = chatTurnOrigin(sessionId);
  const agent = at ? undefined : (await agentForSession(sessionId))?.agentId;
  if (!at && !agent) return undefined;
  const all = at ? [await getWorkspace(at.workspace)] : (await listWorkspaces()).filter((w) => w.lead === agent);
  return all.find((w) => w?.lead && getDoc<{ id: string }>('chat-session', `${w.id}:${w.lead}`)?.id === sessionId);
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
  if (!edits && !RUN_TOOLS.test(tool)) return undefined;
  const ws = await ledBy(sessionId);
  if (!ws || ws.agents.length < 2 || ws.leadMayCode) return undefined;
  if (edits)
    return (
      'Locked: a Lead changes no file, also not in a copy. Say where it is wrong and how to solve it, and give that to ' +
      'a worker with delegate_task, or send the result back with reject_task.'
    );
  const at = chatTurnOrigin(sessionId);
  const msgs = at ? (await readThread(ws.id, at.channel, at.thread)).filter((m) => !m.deleted) : [];
  const card = [...msgs].reverse().find((m) => m.leadWorkflow);
  const wf = card?.leadWorkflow;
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
  if (command !== undefined && isReadOnlyCommand(command)) return undefined;
  return (
    "Locked: a Lead's terminal only looks at things: plain ls, cat, head, tail, grep, rg, find, wc, diff, sed -n 1,80p and git " +
    'log, show, diff, status, joined with | ; or &&. No scripts, copies, installs, merges or test runs: ConclaveHub runs the ' +
    'tests, and a worker does the rest with delegate_task.'
  );
}
