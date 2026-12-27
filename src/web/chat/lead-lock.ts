/**
 * @fileoverview From a plan's start until the user's next message after it, its Lead has no terminal and edits no file: the workers do the work and the
 * server's checks judge it. Asked before every such tool call by the CLI's own hook (POST /api/hook-event, `pre_tool`).
 */
import { type ChatMessage, readThread } from '../../agents/chat-store.js';
import { getDoc } from '../../agents/conclavehub-db.js';
import { getWorkspace } from '../../agents/workspace-store.js';
import { chatTurnOrigin } from './turn-origin.js';

/** The names Claude, Codex, Antigravity and OpenCode give the tools that change a file, and those that run a command. */
const EDIT_TOOLS =
  /^(apply_patch|edit|multiedit|write|notebookedit|patch|write_to_file|replace_file_content|multi_replace_file_content)$/i;
const RUN_TOOLS = /^(bash|shell|exec_command|write_stdin|monitor|run_command|send_command_input)$/i;

const endOf = (card: ChatMessage) => card.leadWorkflow?.editedAt ?? card.ts;

/** Why this session may not use the tool now; undefined when it may. */
export async function leadLock(sessionId: string, tool: string): Promise<string | undefined> {
  const edits = EDIT_TOOLS.test(tool);
  if (!edits && !RUN_TOOLS.test(tool)) return undefined;
  const at = chatTurnOrigin(sessionId);
  if (!at) return undefined;
  const ws = await getWorkspace(at.workspace);
  if (!ws?.lead || ws.agents.length < 2 || ws.leadMayCode) return undefined;
  if (getDoc<{ id: string }>('chat-session', `${ws.id}:${ws.lead}`)?.id !== sessionId) return undefined;
  const msgs = (await readThread(ws.id, at.channel, at.thread)).filter((m) => !m.deleted);
  const card = [...msgs].reverse().find((m) => m.leadWorkflow);
  const wf = card?.leadWorkflow;
  // Every step done but the plan still open: the final check failed, so the Lead may look for itself, never repair.
  const runs = wf?.stage === 'goal' && (edits || wf.tasks?.some((t) => t.status !== 'done'));
  // Closed: all that is left is telling the user, until they write again.
  const closed = wf?.stage === 'completed' && !msgs.some((m) => m.author.kind === 'human' && m.ts > endOf(card!));
  if (!wf || (!runs && !closed)) return undefined;
  return (
    `Locked while the plan "${wf.title}" ${closed ? 'has just closed' : 'runs'}. ConclaveHub checks every result by itself and tells you when one needs ` +
    'a decision. To look at a result use task_result or worktree_diff; to change something use delegate_task or ' +
    'reject_task. With nothing to decide, end your turn.'
  );
}
