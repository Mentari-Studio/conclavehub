/** The machine judge: a list the server offers, a pick the server can refuse, and checks no model decides on. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { agentsRoot, createAgent, recordAgentSession } from '../src/agents/agent-store.js';
import { appendMessage, type LeadWorkflow, updateMessage } from '../src/agents/chat-store.js';
import { putDoc, resetConclaveHubDbForTests } from '../src/agents/conclavehub-db.js';
import { delegate, reportResult, type DelegationDeps } from '../src/agents/delegation.js';
import {
  chosenChecks,
  coverageOf,
  judge,
  ranNoTests,
  fileMap,
  saveChoice,
  toolList,
  verifyStep,
} from '../src/agents/project-checks.js';
import { getTask } from '../src/agents/task-store.js';
import { runVerifyCommand } from '../src/agents/verify-gate.js';
import { createWorkspace, updateWorkspace } from '../src/agents/workspace-store.js';
import { getCasesDir } from '../src/config/cases-dir.js';
import { leadLock } from '../src/web/chat/lead-lock.js';
import { createChatService } from '../src/web/chat-service.js';
import { turnOrigins } from '../src/web/chat/turn-origin.js';

const CASE = 'judge-case';
const dir = join(getCasesDir(), CASE);
const write = async (files: Record<string, string>) => {
  for (const [f, text] of Object.entries(files)) {
    await fs.mkdir(join(dir, f, '..'), { recursive: true });
    await fs.writeFile(join(dir, f), text);
  }
};
const PKG = (test: string) => JSON.stringify({ scripts: { test } });
const GOOD = "require('node:test')('adds', () => {});\n";

beforeEach(async () => {
  await fs.rm(agentsRoot(), { recursive: true, force: true });
  await fs.rm(dir, { recursive: true, force: true });
  resetConclaveHubDbForTests();
  await fs.mkdir(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
});
afterEach(() => fs.rm(dir, { recursive: true, force: true }));

describe('what an agent is told about the files', () => {
  it('names them, says when there are none, and sums up a big project', async () => {
    expect(await fileMap(join(dir, 'nowhere'))).toEqual([]);
    expect(await fileMap(dir)).toEqual(['Empty: no files yet.']);
    await write({ 'src/a.js': '' });
    expect(await fileMap(dir)).toEqual(['src/a.js']);
    await write(Object.fromEntries(Array.from({ length: 70 }, (_, n) => [`src/f${n}.js`, ''])));
    expect(await fileMap(dir)).toEqual(['71 files, most in: src/ (71)']);
  });
});

describe('picking the tools', () => {
  it('offers the tools of the project, with the plan command as one of them, and keeps the pick', async () => {
    await write({ 'package.json': PKG('node --test') });
    const list = await toolList(dir, 'make check');
    expect(list.kinds.get('js-test')).toBe('test');
    expect(list.kinds.has('py-test')).toBe(false);
    expect(list.text).toContain("- plan-test (test): the plan's own command, `make check`");
    saveChoice(CASE, ['js-test', 'js-lint'], 'rev');
    expect(chosenChecks(CASE)?.ids).toEqual(['js-test', 'js-lint']);
  });
});

describe('judging a result', () => {
  const run = (extra = {}) => judge({ caseName: CASE, dir, changed: ['a.js'], ...extra });

  it('passes real tests, and nothing is judged when no code changed', async () => {
    await write({ 'package.json': PKG('node --test'), 'a.test.js': GOOD });
    saveChoice(CASE, ['js-test'], 'rev');
    expect(await run()).toMatchObject({ ok: true, passed: ['js-test'] });
    expect(await run({ changed: ['README.md'] })).toBeNull();
  });

  it('sends back code without tests, a test script that runs none, and red tests with their error', async () => {
    await write({ 'package.json': PKG('echo fine'), 'a.js': '' });
    saveChoice(CASE, ['js-test'], 'rev');
    expect((await run())?.outputTail).toContain('[TESTS_MISSING] The project has no automated tests');
    await write({ 'package.json': PKG('node --test nothing/'), 'a.test.js': GOOD });
    expect((await run({ testsExpected: 'the total' }))?.outputTail).toContain('The plan asks for tests of: the total');
    await write({ 'package.json': PKG("echo '# tests 0'") });
    expect((await run())?.outputTail).toContain('without running a single test');
    await write({
      'package.json': PKG('node --test'),
      'a.test.js': "require('node:test')('sum', () => { throw new Error('expected 2 got 1'); });\n",
    });
    expect(await run()).toMatchObject({ ok: false, outputTail: expect.stringContaining('expected 2 got 1') });
  });

  it('asks for a tool that was picked but never set up', async () => {
    await write({ 'package.json': PKG('node --test'), 'a.test.js': GOOD });
    saveChoice(CASE, ['js-test', 'js-lint'], 'rev');
    expect(await run()).toMatchObject({ ok: false, passed: ['js-test'] });
    expect((await run())?.outputTail).toContain('[js-lint] is not set up');
  });

  it('tells how a Python project is set up when its tests cannot run', async () => {
    await write({ 'calc.py': '', 'test_calc.py': 'def test_a():\n    assert False\n' });
    putDoc('project-checks', CASE, { ids: ['py-test'], by: 'rev' }, 1);
    expect((await run({ changed: ['calc.py'] }))?.outputTail).toContain('needs a requirements*.txt');
  });

  it('does not blame a step for a build that was broken before it, but never excuses red tests', async () => {
    const pkg = JSON.stringify({ scripts: { test: 'node --test', build: 'exit 3' } });
    await write({ 'package.json': pkg, 'a.test.js': GOOD, 'step/package.json': pkg, 'step/a.test.js': GOOD });
    saveChoice(CASE, ['js-test', 'js-build'], 'rev');
    const step = join(dir, 'step');
    expect(await run({ dir: step, base: dir })).toMatchObject({ ok: true, known: ['js-build'] });
    await write({ 'a.test.js': 'throw 1', 'step/a.test.js': 'throw 1' });
    expect(await run({ dir: step, base: dir })).toMatchObject({ ok: false });
  });

  it('does not let coverage fall', async () => {
    const at = (n: number) =>
      write({
        'package.json': JSON.stringify({
          scripts: { test: 'node --test', coverage: `echo 'all files | ${n} | 50 | 60 |'` },
        }),
        'a.test.js': GOOD,
      });
    await at(90);
    saveChoice(CASE, ['js-test', 'js-coverage'], 'rev');
    expect(await run()).toMatchObject({ ok: true });
    await at(70);
    expect((await run())?.outputTail).toContain('coverage fell from 90% to 70%');
  });

  it('ends a check that hangs, with everything it started', async () => {
    const t0 = Date.now();
    expect(await runVerifyCommand('sleep 30 & sleep 30', dir, 300)).toMatchObject({ ok: false, exitCode: 124 });
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it('reads what the test runners print', () => {
    for (const s of [
      'ℹ tests 0\nℹ pass 0',
      'No tests found, exiting with code 0',
      'collected 0 items',
      '0 passing (1ms)',
    ])
      expect(ranNoTests(s), s).toBe(true);
    for (const s of [
      'ℹ tests 12\nℹ pass 12\nℹ fail 0',
      'Tests  3 passed (3)',
      'running 4 tests\nrunning 0 tests',
      '?  x [no test files]\nok  y 0.01s',
    ])
      expect(ranNoTests(s), s).toBe(false);
    expect(coverageOf('File | % Stmts | % Branch | % Funcs | % Lines |\nAll files | 91 | 82 | 73 | 94.5 |')).toBe(94.5);
    expect(coverageOf('# all files | 88.10 | 70.00 | 60.00 |')).toBe(88.1);
    expect(coverageOf('TOTAL     120     12    90%')).toBe(90);
    expect(coverageOf('done')).toBeUndefined();
  });
});

describe('a step that fails its checks', () => {
  it('goes back to its maker in the same session, then to a new attempt, then to the lead', async () => {
    await write({ 'package.json': PKG('exit 1'), 'a.test.js': GOOD });
    await createAgent({ id: 'w', name: 'W', role: 'Builder' });
    saveChoice(CASE, ['js-test'], 'rev');
    let n = 0;
    const deps: DelegationDeps = {
      startWorker: async () => ({ sessionId: `s-${++n}` }),
      sessionAlive: () => true,
      sessionCostUsd: () => 0,
      stopSession: async () => {},
      pickCli: async (_t, a) => ({ cli: a.preferredCli }),
      notify: () => {},
    };
    const { task } = await delegate(
      { from: 'human', to: 'w', title: 'T', brief: 'B', caseName: CASE, planStepId: 'step-1' },
      deps
    );
    const report = () => reportResult(`s-${n}`, { status: 'done', summary: 's' }, deps);
    await expect(report()).rejects.toThrow('[CHECKS_FAILED]');
    expect(await getTask(task.id)).toMatchObject({ state: 'running', workerSessionId: 's-1' });
    await report();
    expect(await getTask(task.id)).toMatchObject({ state: 'running', workerSessionId: 's-2' });
    await report();
    expect(await getTask(task.id)).toMatchObject({ state: 'review' });
    await write({ 'package.json': PKG('node --test') });
    expect((await verifyStep((await getTask(task.id))!))?.ok).toBe(true);
  });
});

describe('the lead while its plan runs', () => {
  const wf = (status: 'done' | 'pending'): LeadWorkflow =>
    ({
      title: 'Shop',
      stage: 'goal',
      workflowMode: 'strict',
      tasks: [{ id: 'step-1', label: 'Build', status }],
    }) as LeadWorkflow;

  async function team(status: 'done' | 'pending') {
    for (const id of ['lead', 'w']) await createAgent({ id, name: id, role: id });
    const ws = await createWorkspace({ id: 'ws-l', name: 'L', caseName: CASE, agents: ['lead', 'w'], lead: 'lead' });
    const msg = await appendMessage(ws, {
      channel: 'general',
      author: { kind: 'agent', id: 'lead', name: 'lead' },
      text: 'plan',
      leadWorkflow: wf(status),
    });
    return { ws, origin: { workspace: ws.id, channel: 'general', thread: msg.id } };
  }

  it('has no terminal and no editor until the steps are done; others and other tools do', async () => {
    const { ws, origin } = await team('pending');
    putDoc('chat-session', `${ws.id}:lead`, { id: 'L1', startedAt: 1 }, 1);
    for (const id of ['L1', 'W1']) turnOrigins.set(id, origin);
    for (const tool of ['Bash', 'Edit', 'apply_patch', 'run_command', 'bash'])
      expect(await leadLock('L1', tool, 'ls'), tool).toMatch(/^Locked/);
    expect(await leadLock('L1', 'mcp__conclavehub__task_result')).toBeUndefined();
    expect(await leadLock('W1', 'Bash')).toBeUndefined();
    expect(await leadLock('nobody', 'Bash')).toBeUndefined();
    await updateWorkspace(ws.id, { leadMayCode: true });
    expect(await leadLock('L1', 'Bash')).toBeUndefined();
  });

  it('may look around in its terminal once every step is done, and changes nothing', async () => {
    const { ws, origin } = await team('done');
    putDoc('chat-session', `${ws.id}:lead`, { id: 'L1', startedAt: 1 }, 1);
    turnOrigins.set('L1', origin);
    expect(await leadLock('L1', 'Bash', 'git diff main | head -40')).toBeUndefined();
    expect(await leadLock('L1', 'Bash', 'npm test')).toContain('only looks at things');
    expect(await leadLock('L1', 'Bash')).toContain('only looks at things');
    for (const tool of [
      'Edit',
      'write_file',
      'write_to_file',
      'multi_replace_file_content',
      'apply_patch',
      'delete_file',
    ])
      expect(await leadLock('L1', tool), tool).toContain('changes no file');
    for (const tool of ['skill_write_file', 'edit_message', 'worktree_create', 'view_file', 'TodoWrite'])
      expect(await leadLock('L1', tool), tool).toBeUndefined();
    // Also before anybody wrote to it since the last restart.
    turnOrigins.delete('L1');
    await recordAgentSession('L1', { agentId: 'lead', startedAt: 1, mode: 'claude' });
    expect(await leadLock('L1', 'Write')).toContain('changes no file');
  });

  it('reads only so many lines to judge the finished work, in whatever way', async () => {
    const { ws, origin } = await team('done');
    putDoc('chat-session', `${ws.id}:lead`, { id: 'L1', startedAt: 1 }, 1);
    turnOrigins.set('L1', origin);
    const stage = (finalChecks: number) =>
      updateMessage(ws.id, 'general', origin.thread, (m) => ({
        ...m,
        leadWorkflow: { ...m.leadWorkflow!, stage: 'verifying', finalChecks },
      }));
    expect(await leadLock('L1', 'Read')).toBeUndefined();
    await stage(1);
    expect(await leadLock('L1', 'Read')).toContain('at most 400 more lines');
    expect(await leadLock('L1', 'Bash', 'cat a.js b.js')).toContain('| head -N');
    expect(await leadLock('L1', 'Bash', 'npm test | head -5')).toContain('only looks at things');
    expect(await leadLock('L1', 'Bash', 'cd x && grep -n "a;b|c" a.js 2>/dev/null | head -n 300')).toBeUndefined();
    expect(await leadLock('L1', 'Bash', "sed -n '1,120p' a.js")).toContain('at most 100 more lines');
    expect(await leadLock('L1', 'Bash', "sed -n '1,60p' a.js; git log | head -40")).toBeUndefined();
    expect(await leadLock('L1', 'Bash', 'ls | head -1')).toContain('Decide now');
    await stage(2);
    expect(await leadLock('L1', 'Bash', 'git diff main | head -150')).toBeUndefined();
    expect(await leadLock('L1', 'Bash', 'ls | head -1')).toContain('Decide now');
  });

  it('does not check the finished work again after the plan closed, until the user writes', async () => {
    const { ws, origin } = await team('done');
    putDoc('chat-session', `${ws.id}:lead`, { id: 'L1', startedAt: 1 }, 1);
    turnOrigins.set('L1', origin);
    await updateMessage(ws.id, 'general', origin.thread, (m) => ({
      ...m,
      leadWorkflow: { ...m.leadWorkflow!, stage: 'completed', editedAt: Date.now() },
    }));
    expect(await leadLock('L1', 'Bash')).toContain('has just closed');
    await new Promise((r) => setTimeout(r, 5));
    const boss = { kind: 'human' as const, id: 'boss', name: 'Boss' };
    await appendMessage(ws, { channel: 'general', thread: origin.thread, author: boss, text: 'It does not start' });
    expect(await leadLock('L1', 'Bash', 'cat server.js')).toBeUndefined();
  });

  it('goes on in a fresh conversation, with what is on record, when the old one is long', async () => {
    const { ws, origin } = await team('pending');
    const started: string[] = [];
    const sent: string[] = [];
    const stopped: string[] = [];
    let tokens = 119_000;
    let clock = 1_700_000_000_000;
    const chat = createChatService({
      start: async (_ws, _a, prompt) => `s-${started.push(prompt)}`,
      send: async (_id, prompt) => void sent.push(prompt),
      alive: (id) => !stopped.includes(id),
      working: () => false,
      contextTokens: () => tokens,
      stopSession: async (id) => void stopped.push(id),
      broadcast: () => {},
      now: () => ++clock,
      sleep: async (ms) => void (clock += ms),
      persistSessions: false,
    });
    await chat.wakeAgent(ws.id, 'lead', 'first', origin);
    await chat.wakeAgent(ws.id, 'lead', 'second', origin);
    expect([started.length, sent]).toEqual([1, ['second']]);
    tokens = 130_000;
    await chat.wakeAgent(ws.id, 'lead', 'third', origin);
    expect(stopped).toEqual(['s-1']);
    expect(started[1]).toContain('Plan "Shop", stage goal:\n- [step-1] pending: Build');
    expect(started[1].endsWith('third')).toBe(true);
    // After an hour the provider has forgotten it: a middling one is paid for in full again as well.
    tokens = 40_000;
    await chat.wakeAgent(ws.id, 'lead', 'fourth', origin);
    expect(started).toHaveLength(2);
    clock += 56 * 60_000;
    await chat.wakeAgent(ws.id, 'lead', 'fifth', origin);
    expect(started).toHaveLength(3);
  });
});
