/** Lead rules the server keeps by itself: who plans, when a round repeats, small tasks, closing, escalation, tool lists. */
import { describe, it, expect, beforeEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { agentsRoot, createAgent } from '../src/agents/agent-store.js';
import { createPickCli } from '../src/agents/auto-router.js';
import type { LeadWorkflow } from '../src/agents/chat-store.js';
import { findMessage, readThread } from '../src/agents/chat-store.js';
import { resetConclaveHubDbForTests } from '../src/agents/conclavehub-db.js';
import {
  acceptTask,
  delegate,
  nudgeIdleWorker,
  rejectTask,
  reportResult,
  workerPrompt,
  type DelegationDeps,
} from '../src/agents/delegation.js';
import { repositoryOfCase, runFinalIntegrationGate } from '../src/agents/final-gate.js';
import { getTask, type Task } from '../src/agents/task-store.js';
import {
  discussionTurnId,
  hasConflict,
  neededAgents,
  nextTurn,
  ownedFilesOf,
  startDiscussion,
} from '../src/agents/thread-discussion.js';
import { getCasesDir } from '../src/config/cases-dir.js';
import { createWorkspace, DISCUSSION_CHANNEL, type Workspace } from '../src/agents/workspace-store.js';
import { changedInWorktree, detectTestCommand, leadMustCheck } from '../src/agents/verify-gate.js';
import { buildToolDefinitions, toolsForRole } from '../src/mcp-server.js';
import { createChatService, looksLikeQuestion, type ChatDeps } from '../src/web/chat-service.js';

const LEAD = { id: 'lead', name: 'Architect' };
const BOSS = { kind: 'human' as const, id: 'boss', name: 'Boss' };
const settle = () => new Promise((r) => setTimeout(r, 30));
let ws: Workspace;
let prompts: Array<{ to: string; prompt: string }>;
let clock: number;
let workerNo = 0;

function chatService(overrides: Partial<ChatDeps> = {}) {
  return createChatService({
    start: async (_ws, agent, prompt) => {
      prompts.push({ to: agent.id, prompt });
      return `sess-${agent.id}`;
    },
    send: async (id, prompt) => void prompts.push({ to: id, prompt }),
    alive: () => true,
    working: () => false,
    broadcast: () => {},
    now: () => ++clock,
    sleep: async (ms) => void (clock += ms),
    persistSessions: false,
    ...overrides,
  });
}

function workers(overrides: Partial<DelegationDeps> = {}): DelegationDeps {
  const alive = new Set<string>();
  return {
    startWorker: async () => {
      const sessionId = `w-${++workerNo}`;
      alive.add(sessionId);
      return { sessionId };
    },
    sessionAlive: (id) => alive.has(id),
    sessionCostUsd: () => 0,
    stopSession: async (id) => void alive.delete(id),
    pickCli: async (_t, a) => ({ cli: a.preferredCli }),
    notify: () => {},
    now: () => ++clock,
    verifyResult: async () => null,
    ...overrides,
  };
}

beforeEach(async () => {
  await fs.rm(agentsRoot(), { recursive: true, force: true });
  resetConclaveHubDbForTests();
  await createAgent({ id: 'lead', name: 'Architect', role: 'Lead' });
  await createAgent({ id: 'coder', name: 'Codex', role: 'Builder' });
  await createAgent({ id: 'design', name: 'Painter', role: 'Designer' });
  await createAgent({ id: 'data', name: 'Miner', role: 'Data' });
  ws = await createWorkspace({
    id: 'ws-enf',
    name: 'Enforce',
    caseName: 'enf-case',
    agents: ['lead', 'coder', 'design', 'data'],
    lead: 'lead',
  });
  prompts = [];
  clock = 1_700_000_000_000;
});

const planning = (participants: string[], rounds = 3) =>
  startDiscussion(
    { workspace: 'w', channel: 'c', thread: 't', topic: 'x', participants, rounds, summarizer: 'lead', adaptive: true },
    1
  );

describe('adaptive planning rounds', () => {
  it('sums up after one round when nobody disagrees, without the lead taking a turn', () => {
    let d = planning(['coder', 'design', 'lead']);
    expect(d.current).toBe('coder');
    d = nextTurn(d, 2, { text: 'owned_files: src/api.ts\nCONFLICT: none' });
    expect(d.current).toBe('design');
    d = nextTurn(d, 3, { text: 'owned_files: src/ui.ts' });
    expect(d).toMatchObject({ phase: 'summary', current: 'lead', round: 1 });
  });

  it('runs another round for a stated conflict or a file two agents claim, and stops at the limit', () => {
    let d = nextTurn(planning(['coder', 'lead'], 2), 2, { text: 'CONFLICT: the API shape differs' });
    expect(d).toMatchObject({ phase: 'turns', round: 2, current: 'coder' });
    expect(nextTurn(d, 3, { text: 'Fine now.' }).phase).toBe('summary');
    expect(nextTurn(d, 3, { text: 'CONFLICT: still open' }).phase).toBe('summary');

    d = nextTurn(planning(['coder', 'design', 'lead']), 2, { text: 'owned_files: src/a.ts, src/b.ts' });
    d = nextTurn(d, 3, { text: 'owned_files: `src/b.ts`' });
    expect(d).toMatchObject({ phase: 'turns', round: 2 });
  });

  it('reads the marker lines', () => {
    expect(hasConflict('**CONFLICT:** both edit auth')).toBe(true);
    expect(hasConflict('CONFLICT: none')).toBe(false);
    expect(hasConflict('There is no conflict here')).toBe(false);
    expect(ownedFilesOf('owned_files: src/a.ts, lib/x/, README.md')).toEqual(['src/a.ts', 'lib/x/', 'README.md']);
    const absent = [
      { id: 'data', name: 'Miner' },
      { id: 'qa', name: 'Verifier' },
    ];
    expect(neededAgents('NEED: Miner for the schema', absent)).toEqual(['data']);
    expect(neededAgents('I need data here', absent)).toEqual([]);
  });
});

describe('who takes part in planning', () => {
  async function clarify(chat: ReturnType<typeof chatService>, involved?: string[]) {
    const root = await chat.postHuman(ws, { channel: 'general', text: 'Build the report page' }, BOSS);
    const wf = await chat.postAgent(ws, LEAD, {
      channel: 'general',
      thread: root.id,
      text: 'Q',
      leadWorkflow: {
        title: 'Report',
        stage: 'clarify',
        workflowMode: 'strict',
        questions: [{ id: 'q1', question: 'Which?', options: [{ value: 'A' }] }],
        ...(involved ? { involved } : {}),
      },
    });
    await chat.respondLeadWorkflow(ws, BOSS, { channel: 'general', messageId: wf.id, action: 'skip' });
    await settle();
    return wf.id;
  }
  const workflow = async (id: string) => (await findMessage(ws.id, 'general', id))!.leadWorkflow!;

  it('asks only the agents the lead picked, by id or name, and everyone when it picked nobody real', async () => {
    const chat = chatService();
    expect((await workflow(await clarify(chat, ['Codex']))).planning?.participants).toEqual(['coder', 'lead']);
    expect((await workflow(await clarify(chat, ['ghost']))).planning?.participants).toHaveLength(4);
    expect((await workflow(await clarify(chat))).planning?.participants).toHaveLength(4);
  });

  it('brings in an agent a speaker asks for, and asks a planned worker nobody consulted', async () => {
    const chat = chatService();
    const id = await clarify(chat, ['coder']);
    const say = async (who: string, text: string) => {
      const p = (await workflow(id)).planning!;
      const o = { workspace: ws.id, channel: DISCUSSION_CHANNEL, thread: p.thread };
      const d = chat.discussion(o)!;
      expect(d.current).toBe(who);
      await chat.postAgent(
        ws,
        { id: who, name: who, sessionId: `sess-${who}` },
        {
          channel: DISCUSSION_CHANNEL,
          thread: p.thread,
          text,
          discussionTurn: discussionTurnId(d),
        }
      );
      await settle();
    };
    await say('coder', 'I take the API and its tests.\nNEED: Miner');
    await say('data', 'I take the queries. owned_files: src/q.ts');
    await say('lead', 'Summary: agreed.');
    expect((await workflow(id)).planning?.status).toBe('done');

    const plan: LeadWorkflow = {
      title: 'Report',
      stage: 'plan',
      plan: {
        steps: [
          { title: 'API', worker: 'Codex' },
          { title: 'Look', worker: 'Painter' },
        ],
      },
    };
    const propose = () => chat.editAgentMessage(ws, LEAD, { channel: 'general', messageId: id, leadWorkflow: plan });
    await expect(propose()).rejects.toThrow(/WORKER_NOT_CONSULTED\] design/);
    await settle();
    expect((await workflow(id)).planning?.participants).toEqual(['design', 'lead']);
    await say('design', 'I take the page layout and colours.');
    await say('lead', 'Summary: layout agreed.');
    // Asked once each: the same plan now passes.
    expect((await propose()).leadWorkflow?.stage).toBe('plan');
  });
});

describe('small tasks and closing', () => {
  const quick: LeadWorkflow = {
    title: 'Fix typo',
    stage: 'goal',
    workflowMode: 'fast',
    plan: { steps: [{ title: 'Fix typo', worker: 'coder' }] },
    tasks: [{ id: 'step-1', label: 'Codex — Fix typo', status: 'pending' }],
  };

  async function runQuick(chat: ReturnType<typeof chatService>) {
    const root = await chat.postHuman(ws, { channel: 'general', text: 'Fix the typo in the footer' }, BOSS);
    const wf = await chat.postAgent(ws, LEAD, {
      channel: 'general',
      thread: root.id,
      text: 'On it',
      leadWorkflow: quick,
    });
    const deps = workers();
    const { task } = await delegate(
      {
        from: 'lead',
        to: 'coder',
        title: 'Fix typo',
        brief: 'Fix it',
        planStepId: 'step-1',
        caseName: 'enf-case',
        origin: { workspace: ws.id, channel: 'general', thread: root.id },
      },
      deps
    );
    const running = (await getTask(task.id))!;
    await reportResult(running.workerSessionId!, { status: 'done', summary: 'Fixed', evidence: ['ok'] }, deps);
    let done = (await getTask(task.id))!;
    if (done.state === 'review') {
      const { applyTaskEvent } = await import('../src/agents/task-store.js');
      done = await applyTaskEvent(task.id, { type: 'accept', by: 'lead', now: ++clock });
    }
    prompts = [];
    await chat.taskChanged(done, 'done');
    await settle();
    return (await findMessage(ws.id, 'general', wf.id))!.leadWorkflow!;
  }

  it('crosses off the step and closes the work without a lead call', async () => {
    const wf = await runQuick(chatService({ verifyFinalGate: async () => ({ ok: true }) }));
    expect(wf.tasks?.[0].status).toBe('done');
    expect(wf.stage).toBe('completed');
  });

  it('wakes the lead with the reason when the final check fails', async () => {
    const wf = await runQuick(
      chatService({ verifyFinalGate: async () => ({ ok: false, code: 'MAIN_VERIFY_FAILED', reason: 'tests are red' }) })
    );
    expect(wf.stage).toBe('goal');
    expect(prompts.some((p) => p.prompt.includes('tests are red'))).toBe(true);
  });

  it('refuses a ready-made goal from another agent or with several steps', async () => {
    const chat = chatService();
    const root = await chat.postHuman(ws, { channel: 'general', text: 'Do it' }, BOSS);
    const post = (who: { id: string; name: string }, leadWorkflow: LeadWorkflow) =>
      chat.postAgent(ws, who, { channel: 'general', thread: root.id, text: 'x', leadWorkflow });
    await expect(post({ id: 'coder', name: 'Codex' }, quick)).rejects.toThrow(/WRONG_STAGE/);
    await expect(
      post(LEAD, { ...quick, tasks: [...quick.tasks!, { id: 'step-2', label: 'More', status: 'pending' }] })
    ).rejects.toThrow(/WRONG_STAGE/);
  });

  it('leaves an answered question alone and reminds once, without calling the user, about possible work', async () => {
    const chat = chatService();
    const ask = async (text: string) => {
      const root = await chat.postHuman(ws, { channel: 'general', text }, BOSS);
      await chat.postAgent(ws, LEAD, { channel: 'general', thread: root.id, text: 'Here you go.' });
      return () => chat.checkLeadWatchdog(ws, 'general', root.id);
    };
    expect(await (await ask('Kenapa halaman laporan kita lambat sekali dibuka hari ini'))()).toEqual({
      action: 'none',
    });
    const check = await ask('Build a complete report page with export and charts.');
    expect((await check()).action).toBe('nudged');
    expect((await check()).action).toBe('none');
    expect(looksLikeQuestion('Can this page load faster?')).toBe(true);
  });

  it('blames the lead only for changes made after approval', async () => {
    const gate = (dirtyBefore?: string[]) =>
      runFinalIntegrationGate({
        ws,
        threadTasks: [],
        agents: [],
        checkDirtyMainFn: async () => ['M notes.md'],
        verifyMainFn: async () => null,
        dirtyBefore,
      });
    expect((await gate()).ok).toBe(false);
    expect((await gate(['M notes.md'])).ok).toBe(true);
  });
});

describe('a worker that fails its check', () => {
  async function modelsUsed(
    chain: Array<{ cli: string; model: string }>,
    leadChain = [{ cli: 'claude', model: 'top' }]
  ) {
    await createAgent({ id: 'w', name: 'W', role: 'Builder', cliChain: chain } as Parameters<typeof createAgent>[0]);
    const { writeQuota } = await import('../src/agents/usage-monitor.js');
    const quota = await (await import('../src/agents/usage-monitor.js')).readQuota();
    await writeQuota({ ...quota, defaultCliChain: leadChain } as Parameters<typeof writeQuota>[0]);
    const used: string[] = [];
    const base = workers();
    const deps = workers({
      pickCli: createPickCli(() => new Map()),
      verifyResult: async () => ({ ok: false, command: 'npm test', exitCode: 1, outputTail: 'red', durationMs: 1 }),
      startWorker: async (t, a, c) => {
        used.push(c.model!);
        return base.startWorker(t, a, c);
      },
      sessionAlive: base.sessionAlive,
      stopSession: base.stopSession,
    });
    const { task } = await delegate({ from: 'human', to: 'w', title: 'T', brief: 'B' }, deps);
    for (let i = 0; i < 3; i++) {
      const t = (await getTask(task.id))!;
      if (t.state !== 'running') break;
      await reportResult(t.workerSessionId!, { status: 'done', summary: 's', evidence: ['e'] }, deps);
    }
    expect((await getTask(task.id))!.state).toBe('failed');
    return used;
  }

  it('moves up the chain the user set for it', async () => {
    expect(
      await modelsUsed([
        { cli: 'opencode', model: 'free-a' },
        { cli: 'opencode', model: 'free-b' },
      ])
    ).toEqual(['free-a', 'free-b', 'free-b']);
  });

  it('stays on its only free model and never takes the lead chain', async () => {
    expect(await modelsUsed([{ cli: 'opencode', model: 'free-a' }])).toEqual(['free-a', 'free-a', 'free-a']);
  });
});

describe('merging a finished plan step', () => {
  async function run(merge: () => Promise<void>, free = false) {
    const order: string[] = [];
    const deps = workers({
      pickCli: async () => (free ? { cli: 'opencode', model: 'opencode/x-free' } : { cli: 'claude' }),
      mergeWorktree: async (t) => {
        order.push(`merge ${t.title}`);
        await merge();
      },
    });
    const start = deps.startWorker;
    deps.startWorker = async (t, a, c) => {
      order.push(`start ${t.title}`);
      return { ...(await start(t, a, c)), worktreePath: `/tmp/${t.id}` };
    };
    const base = { from: 'lead', to: 'coder', brief: 'B', caseName: 'enf-case', worktree: true };
    const { task: one } = await delegate({ ...base, title: 'one', planStepId: 'step-1' }, deps);
    const { task: two } = await delegate(
      { ...base, to: 'design', title: 'two', planStepId: 'step-2', dependsOn: [one.id] },
      deps
    );
    const session = (await getTask(one.id))!.workerSessionId!;
    await reportResult(session, { status: 'done', summary: 's', evidence: ['e'] }, deps);
    return { order, deps, one: one.id, two: two.id };
  }

  it('merges before the next step starts', async () => {
    const r = await run(async () => {});
    expect((await getTask(r.one))!.state).toBe('done');
    expect(r.order).toEqual(['start one', 'merge one', 'start two']);
  });

  it('keeps the step in review when git refuses, and accepting says why until it works', async () => {
    let broken = true;
    const r = await run(async () => {
      if (broken) throw new Error('CONFLICT in a.ts');
    });
    expect((await getTask(r.one))!.state).toBe('review');
    expect((await getTask(r.two))!.state).toBe('blocked');
    await expect(acceptTask(r.one, 'lead', undefined, r.deps)).rejects.toThrow(/MERGE_FAILED.*CONFLICT in a.ts/);
    broken = false;
    await acceptTask(r.one, 'lead', undefined, r.deps);
    expect((await getTask(r.two))!.state).toBe('running');
  });

  it('leaves free-model work unmerged until it is accepted', async () => {
    const r = await run(async () => {}, true);
    expect((await getTask(r.one))!.state).toBe('review');
    expect(r.order).toEqual(['start one']);
    await acceptTask(r.one, 'lead', undefined, r.deps);
    expect(r.order).toEqual(['start one', 'merge one', 'start two']);
  });
});

describe('a free worker whose tests pass', () => {
  async function report(changed: string[] | null, ok = true, attempts = 1) {
    const merged: string[] = [];
    const deps = workers({
      pickCli: async () => ({ cli: 'opencode', model: 'opencode/x-free' }),
      verifyResult: async (t) => ({
        ok,
        command: t.verifyCommand!,
        exitCode: ok ? 0 : 1,
        outputTail: 'out',
        durationMs: 5,
      }),
      changedFiles: async () => changed,
      mergeWorktree: async (t) => void merged.push(t.id),
    });
    const start = deps.startWorker;
    deps.startWorker = async (t, a, c) => ({ ...(await start(t, a, c)), worktreePath: `/tmp/${t.id}` });
    const { task } = await delegate(
      {
        from: 'lead',
        to: 'coder',
        title: 'T',
        brief: `B${changed}${ok}${attempts}`,
        caseName: 'enf-case',
        planStepId: 'step-1',
        worktree: true,
        verifyCommand: 'npm test',
      },
      deps
    );
    let done = task;
    for (let i = 0; i < attempts; i++)
      done = await reportResult(
        (await getTask(task.id))!.workerSessionId!,
        { status: 'done', summary: 's', evidence: ['e'] },
        deps
      );
    return { state: (await getTask(done.id))!.state, reason: (await getTask(done.id))!.reason, merged };
  }

  it('is merged without the lead, unless it touched the tests or nothing at all', async () => {
    expect(await report(['src/a.js'])).toMatchObject({ state: 'done', merged: [expect.any(String)] });
    for (const files of [['src/a.js', 'a.test.js'], [], null]) {
      const r = await report(files);
      expect(r).toMatchObject({ state: 'review', merged: [] });
      expect(r.reason).toContain('the tests passed, but');
    }
  });

  it('tries failing plan tests once more, then asks the lead', async () => {
    expect((await report(['src/a.js'], false)).state).toBe('running');
    const r = await report(['src/a.js'], false, 2);
    expect(r).toMatchObject({ state: 'review', merged: [] });
    expect(r.reason).toContain('the tests still fail (npm test)');
  });

  it('knows a test file, and what decides which tests run', () => {
    for (const f of ['test/a.js', 'src/a.spec.ts', 'pkg/test_a.py', 'a_test.go', 'package.json', 'vitest.config.ts'])
      expect(leadMustCheck([f]), f).toBeTruthy();
    for (const f of ['src/latest.js', 'README.md', 'src/contest/a.js', 'src/testimonials.js'])
      expect(leadMustCheck([f]), f).toBeUndefined();
  });

  it('reads the changed files from git: committed, edited and new ones', async () => {
    const dir = join(getCasesDir(), 'enf-changed');
    const tree = join(dir, '..', 'enf-changed-tree');
    const git = (cwd: string, ...a: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd });
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(join(dir, 'a.js'), '1');
    await fs.writeFile(join(dir, 'package.json'), '{"scripts":{"test":"node --test"}}');
    git(dir, 'init', '-q');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'init');
    git(dir, 'worktree', 'add', '-q', '-b', 'w', tree);
    await fs.writeFile(join(tree, 'b.js'), '1');
    git(tree, 'add', '-A');
    git(tree, 'commit', '-qm', 'b');
    await fs.writeFile(join(tree, 'a.js'), '2');
    await fs.mkdir(join(tree, '.opencode'));
    await fs.writeFile(join(tree, '.opencode/x.js'), '1');
    await fs.writeFile(join(tree, 'c.test.js'), '1');
    const task = { worktreePath: tree, caseName: 'enf-changed' } as Task;
    expect((await changedInWorktree(task))?.sort()).toEqual(['a.js', 'b.js', 'c.test.js']);
    expect(await detectTestCommand('enf-changed')).toBe('npm test');
    expect(await detectTestCommand('enf-none')).toBeUndefined();
    await fs.rm(tree, { recursive: true, force: true });
    await fs.rm(dir, { recursive: true, force: true });
  });
});

describe('an approved plan', () => {
  async function approve(steps: Array<{ title: string; worker?: string; parallel?: boolean }>) {
    const given: Array<{ to: string; step?: string; dependsOn?: string[]; brief: string }> = [];
    const chat = chatService({
      delegateStep: async (_ws, s) => {
        given.push({ to: s.to, step: s.planStepId, dependsOn: s.dependsOn, brief: s.brief });
        return `t-${given.length}`;
      },
    });
    const root = await chat.postHuman(ws, { channel: 'general', text: 'Build the report page' }, BOSS);
    const wf = await chat.postAgent(ws, LEAD, {
      channel: 'general',
      thread: root.id,
      text: 'Plan',
      leadWorkflow: {
        title: 'Report',
        stage: 'plan',
        plan: { steps },
        tasks: steps.map((s, i) => ({ id: `step-${i + 1}`, label: s.title, status: 'pending' as const })),
      },
    });
    await settle();
    prompts = [];
    await chat.respondLeadWorkflow(ws, BOSS, { channel: 'general', messageId: wf.id, action: 'approve' });
    await settle();
    return given;
  }

  it('is handed out by the server in order, with parallel steps side by side and no lead turn', async () => {
    const given = await approve([
      { title: 'API', worker: 'Codex' },
      { title: 'Look', worker: 'design' },
      { title: 'Data', worker: 'data', parallel: true },
      { title: 'Join', worker: 'coder' },
    ]);
    expect(given.map((g) => [g.to, g.step, g.dependsOn])).toEqual([
      ['coder', 'step-1', []],
      ['design', 'step-2', ['t-1']],
      ['data', 'step-3', ['t-1']],
      ['coder', 'step-4', ['t-2', 't-3']],
    ]);
    expect(given[0].brief).toContain('Build the report page');
    expect(prompts).toEqual([]);
  });

  it('leaves the rest to the lead from the first step it cannot hand out', async () => {
    const given = await approve([
      { title: 'API', worker: 'coder' },
      { title: 'Mystery', worker: 'ghost' },
    ]);
    expect(given).toHaveLength(1);
    expect(prompts).toHaveLength(1);
    expect(prompts[0].prompt).toContain('[step-2] Mystery');
    expect(prompts[0].prompt).not.toContain('[step-1]');
  });
});

describe('a plan step that is done', () => {
  it('is not handed out again with the same brief, but a changed brief is allowed', async () => {
    const deps = workers();
    const chat = chatService();
    const root = await chat.postHuman(ws, { channel: 'general', text: 'Build it' }, BOSS);
    const tasks = ['step-1', 'step-2'].map((id) => ({ id, label: id, status: 'pending' as const }));
    const plan = await chat.postAgent(ws, LEAD, {
      channel: 'general',
      thread: root.id,
      text: 'Plan',
      leadWorkflow: { title: 'T', stage: 'plan', tasks },
    });
    await chat.respondLeadWorkflow(ws, BOSS, { channel: 'general', messageId: plan.id, action: 'approve' });
    const step = {
      from: 'lead',
      to: 'coder',
      title: 'T',
      brief: 'B',
      caseName: 'enf-case',
      planStepId: 'step-1',
      origin: { workspace: ws.id, channel: 'general', thread: root.id },
    };
    const { task } = await delegate(step, deps);
    await expect(delegate({ ...step, brief: 'B again', planStepId: undefined }, deps)).rejects.toThrow(
      /STEP_ALREADY_RUNNING.*step-1/
    );
    const done = await reportResult(task.workerSessionId!, { status: 'done', summary: 'ok' }, deps);
    expect(done.state).toBe('done');
    const recaps = async () =>
      (await readThread(ws.id, 'general', root.id)).filter((m) => m.text.startsWith('**Work finished'));
    await chat.taskChanged(done, 'done');
    expect(await recaps()).toHaveLength(0);
    await expect(delegate(step, deps)).rejects.toThrow(/STEP_ALREADY_DONE.*\[step-2\]/);
    const redo = await delegate({ ...step, brief: 'B, but fix the header' }, deps);
    expect(redo.task.id).not.toBe(task.id);
    await reportResult(redo.task.workerSessionId!, { status: 'done', summary: 'ok' }, deps);
    const last = await delegate({ ...step, brief: 'C', planStepId: 'step-2' }, deps);
    const end = await reportResult(last.task.workerSessionId!, { status: 'done', summary: 'ok' }, deps);
    await chat.taskChanged(end, 'done');
    expect(await recaps()).toHaveLength(1);
  });
});

describe('the repository of a case', () => {
  it('is found by the case name, not by a path', async () => {
    const dir = join(getCasesDir(), 'enf-git');
    await fs.mkdir(dir, { recursive: true });
    expect(await repositoryOfCase('enf-git')).toBeNull();
    execFileSync('git', ['init', '-q', dir]);
    expect((await repositoryOfCase('enf-git'))?.repoRoot).toBe(await fs.realpath(dir));
    await fs.rm(dir, { recursive: true, force: true });
  });
});

describe('the QA rule of the final gate', () => {
  it('counts QA work that started after the other work ended, even without depends_on', async () => {
    const team = { ...ws, agents: ['lead', 'coder', 'qa'] };
    const agents = [
      { id: 'coder', name: 'Codex', role: 'Builder' },
      { id: 'qa', name: 'Verifier', role: 'QA' },
    ] as never;
    const gate = (qaStart: number) =>
      runFinalIntegrationGate({
        ws: team,
        agents,
        threadTasks: [
          { to: 'coder', state: 'done', startedAt: 10, endedAt: 20 },
          { to: 'qa', state: 'done', startedAt: qaStart, endedAt: 40 },
        ] as never,
        listWorktreesFn: async () => [],
        verifyMainFn: async () => null,
        checkDirtyMainFn: async () => [],
      });
    expect(await gate(21)).toEqual({ ok: true });
    expect(await gate(15)).toMatchObject({ code: 'QA_GATE_REQUIRED' });
  });
});

describe('a worker that stalls', () => {
  it('gets a rejected plan step back with the reason, then fails after the limit', async () => {
    const deps = workers({ pickCli: async () => ({ cli: 'opencode', model: 'opencode/x-free' }) });
    const { task } = await delegate(
      { from: 'lead', to: 'coder', title: 'T', brief: 'B', caseName: 'enf-case', planStepId: 'step-1' },
      deps
    );
    const states: string[] = [];
    for (let i = 0; i < 3; i++) {
      await reportResult(
        (await getTask(task.id))!.workerSessionId!,
        { status: 'done', summary: 's', evidence: [] },
        deps
      );
      states.push((await rejectTask(task.id, 'lead', 'median is missing', deps)).state);
      if (i === 0) expect(workerPrompt((await getTask(task.id))!, 'Ada')).toContain('median is missing');
    }
    expect(states.at(-1)).toBe('failed');
    expect(states[0]).not.toBe('failed');
  });

  it('is told twice at most to report, and only while its task is open', async () => {
    const deps = workers();
    const { task } = await delegate({ from: 'human', to: 'coder', title: 'T', brief: 'B' }, deps);
    const id = (await getTask(task.id))!.workerSessionId!;
    const said: string[] = [];
    const nudge = (s = id) => nudgeIdleWorker(s, async (_id, p) => void said.push(p));
    expect([await nudge(), await nudge(), await nudge(), await nudge('other')]).toEqual([true, true, false, false]);
    expect(said[0]).toContain('report_result');
  });
});

describe('tools per role', () => {
  it('shows each role what it uses, and a plain session everything', () => {
    const all = buildToolDefinitions(['claude']);
    const names = (role: unknown) => toolsForRole(all, role).map((t) => t.name);
    expect(names(undefined)).toHaveLength(all.length);
    expect(names('solo')).toHaveLength(all.length);
    expect(names('assistant')).toHaveLength(all.length);
    expect(names('lead')).toContain('lead_quick_task');
    expect(names('lead')).not.toContain('start_session');
    expect(names('member')).toContain('report_result');
    expect(names('member').some((n) => n.startsWith('lead_'))).toBe(false);
    const size = (role: unknown) => JSON.stringify(toolsForRole(all, role)).length;
    console.info('tool list chars', { all: size('solo'), lead: size('lead'), member: size('member') });
  });
});
