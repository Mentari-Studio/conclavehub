/** The lead plans and judges the end; everything in between runs without it. */
import { beforeEach, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import { agentsRoot, createAgent } from '../src/agents/agent-store.js';
import { findMessage, type LeadWorkflow, readThread } from '../src/agents/chat-store.js';
import { resetConclaveHubDbForTests } from '../src/agents/conclavehub-db.js';
import {
  acceptTask,
  BY_SERVER,
  cancelTask,
  delegate,
  type DelegationDeps,
  rejectTask,
  reportResult,
} from '../src/agents/delegation.js';
import type { FinalGateResult } from '../src/agents/final-gate.js';
import { getTask, listTasks, type Task } from '../src/agents/task-store.js';
import { createWorkspace, type Workspace } from '../src/agents/workspace-store.js';
import type { ApprovalItem } from '../src/web/approval-inbox.js';
import { type ChatDeps, createChatService } from '../src/web/chat-service.js';

const LEAD = { id: 'lead', name: 'Ada' };
const BOSS = { kind: 'human' as const, id: 'boss', name: 'Boss' };
let ws: Workspace;
let prompts: Array<{ to: string; prompt: string }>;
let gate: FinalGateResult[];
let chat: ReturnType<typeof createChatService>;
let news: Promise<unknown>[];
let n = 0;
let slept = 0;

const deps: DelegationDeps = {
  startWorker: async () => ({ sessionId: `w-${++n}` }),
  sessionAlive: () => true,
  sessionCostUsd: () => 0,
  stopSession: async () => {},
  pickCli: async (_t, a) => ({ cli: a.preferredCli }),
  notify: (t, change) => void news.push(chat.taskChanged(t, change)),
  verifyResult: async () => null,
};
/** Every message of a task has been dealt with, and what that set off too. */
async function quiet(): Promise<void> {
  for (let seen = -1; seen !== news.length; ) {
    seen = news.length;
    await Promise.all(news);
    await new Promise((r) => setTimeout(r, 20));
  }
}
const running = async (step: string): Promise<Task> => {
  const t = (await listTasks()).find((x) => x.planStepId === step && x.state === 'running');
  if (!t) throw new Error(`nothing runs for ${step}`);
  return t;
};
async function report(step: string, result: object = {}): Promise<Task> {
  const t = await running(step);
  await reportResult(t.workerSessionId!, { status: 'done', summary: 'ok', ...result }, deps);
  await quiet();
  return (await getTask(t.id))!;
}

beforeEach(async () => {
  await fs.rm(agentsRoot(), { recursive: true, force: true });
  resetConclaveHubDbForTests();
  await createAgent({ id: 'lead', name: 'Ada', role: 'Lead' });
  await createAgent({ id: 'coder', name: 'Cody', role: 'Builder' });
  await createAgent({ id: 'qa', name: 'Quinn', role: 'QA' });
  ws = await createWorkspace({
    id: 'ws-fl',
    name: 'F',
    caseName: 'fl-case',
    agents: ['lead', 'coder', 'qa'],
    lead: 'lead',
  });
  prompts = [];
  news = [];
  gate = [];
});

/** A plan that has just been approved: 1.1 and 1.2 by the coder, 2.1 is the tester's. */
async function approved(over: Partial<ChatDeps> = {}, pageWaitsFor = ['1.1']) {
  chat = createChatService({
    start: async (_ws, agent, prompt) => (prompts.push({ to: agent.id, prompt }), `s-${agent.id}`),
    send: async (id, prompt) => void prompts.push({ to: id, prompt }),
    alive: () => true,
    working: () => false,
    broadcast: () => {},
    persistSessions: false,
    now: () => Date.now() + slept,
    sleep: async (ms) => void (slept += ms),
    delegateStep: async (_ws, s) => (await delegate({ ...s, worktree: false, caseName: 'fl-case' }, deps)).task.id,
    accept: (id, note) => acceptTask(id, BY_SERVER, note, deps),
    sendBack: (id, why, waitFor) => rejectTask(id, BY_SERVER, why, deps, false, waitFor),
    verifyFinalGate: async () => gate.shift() ?? { ok: true },
    ...over,
  });
  const root = await chat.postHuman(ws, { channel: 'general', text: 'Build the shop' }, BOSS);
  const step = (no: string, title: string, worker: string, waitsFor: string[]) => ({
    ...{ no, title, worker, waitsFor, tests: 'it holds', checks: ['js-test'], files: [`${no}.js`] },
  });
  const card = await chat.postAgent(ws, LEAD, {
    channel: 'general',
    thread: root.id,
    text: 'Plan',
    leadWorkflow: {
      title: 'Shop',
      stage: 'plan',
      plan: {
        steps: [
          step('1.1', 'Sum', 'coder', []),
          step('1.2', 'Page', 'coder', pageWaitsFor),
          step('2.1', 'Try it', 'qa', ['1']),
        ],
      },
    } as LeadWorkflow,
  });
  await quiet();
  prompts = [];
  await chat.respondLeadWorkflow(ws, BOSS, { channel: 'general', messageId: card.id, action: 'approve' });
  await quiet();
  const origin = { workspace: ws.id, channel: 'general', thread: root.id };
  return {
    now: async () => (await findMessage(ws.id, 'general', card.id))!.leadWorkflow!,
    texts: async () => (await readThread(ws.id, 'general', root.id)).map((m) => m.text),
    say: (text: string) => chat.postAgent(ws, LEAD, { channel: 'general', thread: root.id, text }),
    fix: (planStepId: string, brief: string) =>
      delegate(
        {
          from: 'lead',
          to: 'coder',
          title: 'Fix',
          brief,
          planStepId,
          scope: 'S',
          acceptanceCriteria: 'A',
          caseName: 'fl-case',
          origin,
        },
        deps
      ),
  };
}

it('calls the lead once, when all is finished, whatever went wrong on the way', async () => {
  const p = await approved();
  // Stuck: back to the worker.
  expect(await report('step-1', { status: 'blocked', summary: 'how?' })).toMatchObject({
    state: 'running',
    revisions: 1,
  });
  // A fault in its own step is nobody else's to repair.
  expect(await report('step-1', { status: 'blocked', needs_fix: ['1.1: its test is wrong'] })).toMatchObject({
    state: 'running',
    revisions: 2,
  });
  await report('step-1');
  await report('step-2');
  // The tester's faults go to whoever did those steps, and it tries again after that.
  expect(
    await report('step-3', { needs_fix: ['1.1: the sum is off by one', 'the button does nothing'] })
  ).toMatchObject({
    state: 'blocked',
  });
  expect((await running('step-1')).brief).toContain('off by one');
  await report('step-1');
  expect((await running('step-2')).brief).toContain('the button does nothing');
  await report('step-2');
  expect(prompts).toEqual([]);
  await report('step-3');

  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toMatchObject({ to: 'lead', prompt: expect.stringContaining('Now judge the finished work') });
  expect(await p.now()).toMatchObject({ stage: 'verifying', finalChecks: 1 });

  // Not good: it goes back, and the lead sees it one more time.
  await p.fix('step-1', 'sum.js rounds down, it must round up');
  await quiet();
  expect(await p.now()).toMatchObject({
    stage: 'goal',
    tasks: [{ status: 'pending' }, { status: 'done' }, { status: 'done' }],
  });
  await p.say('A worker repairs the rounding.');
  expect((await p.now()).stage).toBe('goal');
  await report('step-1');
  expect(prompts).toHaveLength(2);
  expect(prompts[1].prompt).toContain('second and last time');
  await expect(p.fix('step-1', 'and again')).rejects.toThrow('[LAST_CHECK]');

  // Telling the user closes it.
  expect((await p.texts()).join()).not.toContain('Work finished');
  await p.say('Your shop is ready.');
  expect((await p.now()).stage).toBe('completed');
  expect((await p.texts()).at(-1)).toContain('Work finished');
});

it('asks the user, not the lead, when sending it back did not help or a step failed', async () => {
  const p = await approved();
  for (let i = 0; i < 3; i++) await report('step-1', { status: 'blocked', summary: 'no idea' });
  expect((await listTasks()).find((t) => t.planStepId === 'step-1')).toMatchObject({ state: 'review', revisions: 2 });
  expect((await p.texts()).at(-1)).toContain('What should happen?');
  const t = (await listTasks()).find((x) => x.planStepId === 'step-2')!;
  await chat.taskChanged({ ...t, state: 'failed', reason: 'no model could do it' }, 'failed');
  expect((await p.texts()).at(-1)).toMatch(/"Page" failed: no model could do it[^]*Try again/);
  expect(prompts).toEqual([]);
});

it('says once that a step is stuck, however often it is tried again', async () => {
  const p = await approved({
    sendBack: async () => {
      throw new Error('no repository');
    },
  });
  const t = await report('step-1', { status: 'blocked', summary: 'no idea' });
  const said = async () => (await p.texts()).filter((x) => x.includes('is stuck: no repository')).length;
  expect(await said()).toBe(1);
  await chat.taskChanged(t, 'review');
  expect(await said()).toBe(1);
});

it('has a worker try a red final check before the lead is asked', async () => {
  const p = await approved();
  const red = {
    ok: false as const,
    code: 'MAIN_VERIFY_FAILED' as const,
    reason: '[MAIN_VERIFY_FAILED] phone: too wide',
  };
  gate = [red, red];
  for (const s of ['step-1', 'step-2', 'step-3']) await report(s);
  expect(prompts).toEqual([]);
  expect(await running('step-2')).toMatchObject({ to: 'coder', brief: expect.stringContaining('phone: too wide') });
  // Another step's fault, found on the way: no check, and no lead, before both are done.
  await report('step-2', { status: 'blocked', needs_fix: ['1.1: the sum is off'] });
  await report('step-1');
  expect(prompts).toEqual([]);
  await report('step-2');
  expect(prompts).toMatchObject([{ to: 'lead', prompt: expect.stringContaining('the final check did not pass') }]);
  expect((await p.now()).stage).toBe('goal');

  // The user drops the last repair on the Task board: what is left is checked by itself.
  await p.fix('step-2', 'make it narrower');
  await quiet();
  await cancelTask((await running('step-2')).id, 'human', deps);
  await quiet();
  expect(await p.now()).toMatchObject({ stage: 'verifying', finalChecks: 1 });
  expect((await p.texts()).join()).not.toContain('Work finished');
});

it('lets a step wait for another one that is not finished yet, and asks nobody', async () => {
  const p = await approved({}, []);
  const one = await running('step-1');
  expect(await report('step-2', { status: 'partial', needs_fix: ['1.1: its page is not there yet'] })).toMatchObject({
    state: 'blocked',
    dependsOn: expect.arrayContaining([one.id]),
  });
  expect((await listTasks()).filter((t) => t.title.startsWith('Repair'))).toEqual([]);
  await report('step-1');
  expect(await running('step-2')).toMatchObject({ revisions: 1 });
  expect((await p.texts()).join()).not.toContain('is stuck');
  expect(prompts).toEqual([]);
});

it('hands what the tester still finds after two rounds to the lead, with the finished work', async () => {
  const p = await approved();
  await report('step-1');
  await report('step-2');
  for (const fault of ['the logo is grey', 'the title is long']) {
    await report('step-3', { needs_fix: [`1.2: ${fault}`] });
    await report('step-2');
  }
  expect(prompts).toEqual([]);
  await report('step-3', { needs_fix: ['1.2: the footer is small'] });
  expect(prompts).toMatchObject([{ to: 'lead', prompt: expect.stringContaining('- 1.2: the footer is small') }]);
  expect((await p.now()).stage).toBe('verifying');
  expect((await p.texts()).join()).not.toContain('What should happen?');
});

it('refuses a dangerous command of a worker without calling the lead', async () => {
  const denied: string[] = [];
  await approved({ denyPrompt: async (item) => (denied.push(item.id), true) });
  const task = await running('step-1');
  const item = {
    id: 'a:1',
    sessionId: task.workerSessionId!,
    sessionName: 'x',
    kind: 'permission',
    createdAt: 1,
  } as ApprovalItem;
  expect(chat.notifyWorkerPrompt(ws, item, task)).toBe(true);
  await quiet();
  expect(denied).toEqual(['a:1']);
  expect(prompts).toMatchObject([{ to: task.workerSessionId, prompt: expect.stringContaining('was refused') }]);
});
