/** The lock as a CLI meets it: the real hook command against the real server, whose answers are otherwise wrapped. */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { type Task } from '../src/agents/task-store.js';
import { createConclaveHubRuntime } from '../src/web/delegation-deps.js';
import { createAgent, updateAgent } from '../src/agents/agent-store.js';
import { appendMessage, type LeadWorkflow } from '../src/agents/chat-store.js';
import { putDoc } from '../src/agents/conclavehub-db.js';
import { sessionError } from '../src/agents/session-errors.js';
import { createWorkspace, updateWorkspace } from '../src/agents/workspace-store.js';
import { getHookSecret } from '../src/config/hook-secret.js';
import { getDataDir } from '../src/config/instance.js';
import { agentToolHookCommand, TOOL_UNANSWERED } from '../src/hooks-config.js';
import { TmuxManager } from '../src/tmux-manager.js';
import { WebServer } from '../src/web/server.js';
import { lockedIn } from '../src/web/chat/lead-lock.js';
import { turnOrigins } from '../src/web/chat/turn-origin.js';

vi.spyOn(TmuxManager, 'isTmuxAvailable').mockReturnValue(true);
const SID = 'lead-lock-session';
let server: WebServer;

beforeAll(async () => {
  server = new WebServer(0, false, true);
  await server.start();
  getHookSecret();
  (server as unknown as { sessions: Map<string, unknown> }).sessions.set(SID, { id: SID, mode: 'codex' });
  for (const id of ['lead', 'w']) await createAgent({ id, name: id, role: id });
  const ws = await createWorkspace({
    id: 'ws-lock',
    name: 'L',
    caseName: 'lock-case',
    agents: ['lead', 'w'],
    lead: 'lead',
  });
  const msg = await appendMessage(ws, {
    channel: 'general',
    author: { kind: 'agent', id: 'lead', name: 'lead' },
    text: 'plan',
    leadWorkflow: {
      title: 'Shop',
      stage: 'goal',
      workflowMode: 'strict',
      tasks: [{ id: 'step-1', label: 'Build', status: 'pending' }],
    } as LeadWorkflow,
  });
  putDoc('chat-session', `${ws.id}:lead`, { id: SID, startedAt: 1 }, 1);
  turnOrigins.set(SID, { workspace: ws.id, channel: 'general', thread: msg.id });
});
afterAll(async () => {
  (server as unknown as { sessions: Map<string, unknown> }).sessions.delete(SID);
  await server.stop();
});

async function hook(
  event: 'pre_tool' | 'agent_error',
  payload: unknown,
  { sid = SID, port = server.boundPort, command = agentToolHookCommand(event) } = {}
): Promise<unknown> {
  const run = promisify(execFile)('sh', ['-c', command], {
    env: {
      ...process.env,
      CONCLAVEHUB_SESSION_ID: sid,
      CONCLAVEHUB_API_URL: `http://127.0.0.1:${port}`,
      CONCLAVEHUB_HOOK_SECRET_FILE: join(getDataDir(), 'hook-secret'),
    },
  });
  run.child.stdin?.end(JSON.stringify(payload));
  return JSON.parse((await run).stdout);
}

it("refuses a command in each CLI's own words, at the top level", async () => {
  expect(await hook('pre_tool', { tool_name: 'Bash', tool_input: { command: "echo 'hi'" } })).toMatchObject({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
  });
  expect(await hook('pre_tool', { toolCall: { name: 'run_command' } })).toEqual({
    decision: 'deny',
    reason: expect.stringContaining('Locked while the plan "Shop" runs'),
  });
  expect(await hook('pre_tool', { tool_name: 'Read' })).toEqual({});
});

it('stays shut for the lead when the server is away, and open for everybody else', async () => {
  const port = 9; // nothing listens there
  const bash = { tool_name: 'Bash', tool_input: { command: 'ls' } };
  const agy = agentToolHookCommand('pre_tool', TOOL_UNANSWERED.agy);
  await lockedIn(SID); // as every message to it does
  expect(await hook('pre_tool', bash, { port })).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
  expect(await hook('pre_tool', bash, { port, command: agy })).toMatchObject({ decision: 'deny' });
  expect(await hook('pre_tool', bash, { port, sid: 'a-worker' })).toEqual({});
  expect(await hook('agent_error', {}, { port })).toEqual({});
  // Allowed to code from now on: the mark goes with the next question.
  await updateWorkspace('ws-lock', { leadMayCode: true });
  expect(await hook('pre_tool', bash)).toEqual({});
  expect(await hook('pre_tool', bash, { port })).toEqual({});
  await updateWorkspace('ws-lock', { leadMayCode: false });
});

it('gives a lead only a CLI it can be locked in; a task for the same agent may run anywhere', async () => {
  const { pickCli } = createConclaveHubRuntime(server.app, server as never).deps;
  const agent = await updateAgent('lead', { cliChain: [{ cli: 'copilot' }] });
  const task = (id: string) => ({ id, title: 'T', brief: '', caseName: 'lock-case', to: 'lead' }) as Task;
  expect(await pickCli(task('chat-ws-lock-lead'), agent)).toMatchObject({
    hold: expect.stringContaining("a lead's lock does not work in copilot"),
  });
  expect(JSON.stringify(await pickCli(task('t-1'), agent))).not.toContain('lock does not work');
  const codex = { ...agent, cliChain: [{ cli: 'codex' as const }] };
  expect(JSON.stringify(await pickCli(task('chat-ws-lock-lead'), codex))).not.toContain('lock does not work');
});

it('takes a reported error', async () => {
  await hook('agent_error', { status: 404, message: 'gone' });
  expect(sessionError(SID)).toMatchObject({ kind: 'model' });
});
