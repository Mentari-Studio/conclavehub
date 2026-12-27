/** Lead rules the server keeps by itself: who plans, when a round repeats, small tasks, closing, escalation, tool lists. */
import { inWords } from '../src/agents/thread-words.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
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
  rejectTask,
  tick,
  reportResult,
  workerPrompt,
  type DelegationDeps,
} from '../src/agents/delegation.js';
import { repositoryOfCase, runFinalIntegrationGate } from '../src/agents/final-gate.js';
import { applyTaskEvent, getTask, type Task } from '../src/agents/task-store.js';
import { readQuota, writeQuota } from '../src/agents/usage-monitor.js';
import { full } from './utils/full-plan.js';
import {
  discussionTurnId,
  hasConflict,
  neededAgents,
  nextTurn,
  ownedFilesOf,
  startDiscussion,
} from '../src/agents/thread-discussion.js';
import { diagnoseSilence } from '../src/agents/limit-rules.js';
import { HarnessLeaseManager } from '../src/agents/harness-lease.js';
import { getCasesDir } from '../src/config/cases-dir.js';
import { createWorkspace, DISCUSSION_CHANNEL, type Workspace } from '../src/agents/workspace-store.js';
import { changedInWorktree, detectTestCommand, updateWorktree } from '../src/agents/verify-gate.js';
import { buildToolDefinitions, toolsForRole } from '../src/mcp-server.js';
import { TOOL_GROUPS, toolGroupsOf } from '../src/mcp/tool-definitions.js';
import {
  ACCEPTANCE_CHECK,
  createChatService,
  evaluateLeadWatchdog,
  looksLikeQuestion,
  type ChatDeps,
} from '../src/web/chat-service.js';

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

/** Reports as done until the server takes the answer: a first red check comes back in the same session. */
async function reportDone(id: string, deps: DelegationDeps, times = 1, extra: object = {}): Promise<Task> {
  for (let i = 0; i < times; i++) {
    const t = (await getTask(id))!;
    if (t.state !== 'running') break;
    await reportResult(t.workerSessionId!, { status: 'done', summary: 's', evidence: ['e'], ...extra }, deps).catch(
      (err: Error) => expect(err.message).toContain('[CHECKS_FAILED]')
    );
  }
  return (await getTask(id))!;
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
    // The second round settles it: one of them lets go.
    d = nextTurn(d, 4, { text: 'owned_files: src/a.ts, src/b.ts' });
    expect(nextTurn(d, 5, { text: 'owned_files: none' })).toMatchObject({ phase: 'summary', round: 2 });
  });

  it('reads the marker lines', () => {
    expect(hasConflict('**CONFLICT:** both edit auth')).toBe(true);
    expect(hasConflict('CONFLICT: none')).toBe(false);
    expect(hasConflict('CONFLICT: resolved — the test file belongs to Eve.')).toBe(false);
    expect(ownedFilesOf('owned_files: calc.test.js')).toEqual(['calc.test.js']);
    expect(hasConflict('There is no conflict here')).toBe(false);
    expect(ownedFilesOf('owned_files: src/a.ts, lib/x/, README.md')).toEqual(['src/a.ts', 'lib/x/', 'README.md']);
    expect(ownedFilesOf('owned_files: tidak ada. Nanti docs/x.md, tanpa mengubah index.html.')).toEqual([]);
    expect(ownedFilesOf('owned_files: src/no.ts (baru), b.js. Not a.js')).toEqual(['src/no.ts', 'b.js']);
    const absent = [
      { id: 'data', name: 'Miner' },
      { id: 'qa', name: 'Verifier' },
    ];
    expect(neededAgents('NEED: Miner for the schema', absent)).toEqual(['data']);
    expect(neededAgents('I need data here', absent)).toEqual([]);
  });
});

describe('who takes part in planning', () => {
  async function clarify(
    chat: ReturnType<typeof chatService>,
    involved?: string[],
    reply: { action: 'answer' | 'skip'; answers?: LeadWorkflow['answers'] } = { action: 'skip' }
  ) {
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
    await chat.respondLeadWorkflow(ws, BOSS, { channel: 'general', messageId: wf.id, ...reply });
    await settle();
    return wf.id;
  }
  const workflow = async (id: string) => (await findMessage(ws.id, 'general', id))!.leadWorkflow!;

  it('tells the team that skipped questions are answered by the recommended choices', async () => {
    const said = () => prompts.find((x) => x.to.endsWith('coder') && /Discussion in workspace/.test(x.prompt))!.prompt;
    const chat = chatService();
    await clarify(chat, ['coder']);
    expect(said()).toMatch(/skipped the questions, so the recommended choices are their answer[^]*Which\?/);
    prompts.length = 0;
    await clarify(chat, ['coder'], { action: 'answer', answers: { q1: { selected: ['A'] } } });
    expect(said()).toMatch(/What the user answered:\n- Which\? -> A/);
  });

  it('goes on without a speaker who stays silent after its reminder', async () => {
    const chat = chatService();
    const p = (await workflow(await clarify(chat, ['coder']))).planning!;
    const o = { workspace: ws.id, channel: DISCUSSION_CHANNEL, thread: p.thread };
    const session = 'sess-coder';
    const reminders = () => prompts.filter((x) => x.prompt.includes('without posting your discussion reply')).length;
    chat.notifyIdle(session);
    await settle();
    expect(reminders()).toBe(1);
    expect(chat.discussion(o)?.current).toBe('coder');
    chat.notifyIdle(session);
    await settle();
    expect(reminders()).toBe(1);
    const last = (await readThread(ws.id, DISCUSSION_CHANNEL, p.thread)).at(-1)!;
    expect(last.text).toMatch(/goes on without Codex: none of the models/);
    // Nobody else was asked, so the plan is next.
    await vi.waitFor(() => expect(prompts.at(-1)!.prompt).toMatch(/Compile the checklist/));
  });

  it('finds out why a speaker is silent and gives its turn to the next model, twice at most', async () => {
    let n = 0;
    const benched: string[] = [];
    const chat = chatService({
      start: async (_ws, agent, prompt) => {
        prompts.push({ to: agent.id, prompt });
        return `sess-${agent.id}-${++n}`;
      },
      whySilent: () => diagnoseSilence('Error: User not found.', false),
      sessionMeta: () => ({ cli: 'opencode', model: `m${n}` }),
      bench: async (key) => void benched.push(key),
      stopSession: async () => {},
    });
    const p = (await workflow(await clarify(chat, ['coder']))).planning!;
    const o = { workspace: ws.id, channel: DISCUSSION_CHANNEL, thread: p.thread };
    const turns = () => prompts.filter((x) => x.to === 'coder' && /Discussion in workspace/.test(x.prompt)).length;
    for (const round of [1, 2]) {
      for (let i = 0; i < 2; i++) {
        chat.notifyIdle(chat.sessionOf(ws.id, 'coder')!);
        await settle();
      }
      expect(chat.discussion(o)?.current).toBe('coder');
      expect(turns()).toBe(round + 1);
    }
    expect(benched).toHaveLength(2);
    expect(benched[0]).toMatch(/^opencode#m/);
    const said = (await readThread(ws.id, DISCUSSION_CHANNEL, p.thread)).map((m) => m.text).join('\n');
    expect(said).toContain('the provider refused the login ("Error: User not found.")');
    for (let i = 0; i < 2; i++) {
      chat.notifyIdle(chat.sessionOf(ws.id, 'coder')!);
      await settle();
    }
    await vi.waitFor(() => expect(prompts.at(-1)!.prompt).toMatch(/Compile the checklist/));
  });

  it('hands the next message over soon after a turn too short to be seen at work', async () => {
    const chat = chatService({ pulse: async () => ({ state: 'quiet', still: 15_000 }) });
    const say = (text: string) => chat.postHuman(ws, { channel: 'general', text: `@lead ${text}` }, BOSS);
    await say('one');
    await vi.waitFor(() => expect(prompts).toHaveLength(1));
    const from = clock;
    await say('two');
    await vi.waitFor(() => expect(prompts).toHaveLength(2));
    expect(clock - from).toBeLessThan(40_000);
  });

  it('moves a speaker whose refusal came too fast to be seen at work', async () => {
    let refused = true;
    const chat = chatService({
      limitHit: () => null,
      whySilent: () => diagnoseSilence(refused ? 'User not found.' : '', false),
      sessionMeta: () => ({ cli: 'opencode', model: 'm' }),
      bench: async () => void (refused = false),
      stopSession: async () => {},
    });
    await clarify(chat, ['coder']);
    const turns = () => prompts.filter((x) => x.to === 'coder' && /Discussion in workspace/.test(x.prompt)).length;
    await chat.checkLimitFallbacks();
    expect(turns()).toBe(1);
    clock += 60_000;
    await chat.checkLimitFallbacks();
    await settle();
    expect(turns()).toBe(2);
  });

  it('shows what every speaker said in the planning thread', async () => {
    const chat = chatService();
    const p = (await workflow(await clarify(chat, ['coder']))).planning!;
    const o = { workspace: ws.id, channel: DISCUSSION_CHANNEL, thread: p.thread };
    await chat.postAgent(
      ws,
      { id: 'coder', name: 'Codex' },
      {
        channel: DISCUSSION_CHANNEL,
        thread: p.thread,
        discussionTurn: discussionTurnId(chat.discussion(o)!),
        text: 'owned_files: src/report.ts\nproposed_approach: one table\nshared_contract: rows\nrisks: none',
      }
    );
    const thread = await readThread(ws.id, DISCUSSION_CHANNEL, p.thread);
    expect(thread.filter((m) => m.author.id === 'coder').map((m) => m.text)).toEqual([
      expect.stringContaining('one table'),
    ]);
  });

  it('asks only the agents the lead picked, by id or name, and everyone when it picked nobody real', async () => {
    const chat = chatService();
    expect((await workflow(await clarify(chat, ['Codex']))).planning?.participants).toEqual(['coder', 'lead']);
    expect((await workflow(await clarify(chat, ['ghost']))).planning?.participants).toHaveLength(4);
    expect((await workflow(await clarify(chat))).planning?.participants).toHaveLength(4);
  });

  it('gives every speaker and the lead the request and the answers, and starts over after a restart', async () => {
    const answers = { q1: { selected: ['A'], other: 'and a CSV export' } };
    const chat = chatService({ persistSessions: true });
    const id = await clarify(chat, ['coder'], { action: 'answer', answers });
    const heard = () => prompts.filter((p) => /Discussion in workspace/.test(p.prompt));
    const brief = /Build the report page[\s\S]*Which\? -> A, and a CSV export/;
    expect(heard()).toHaveLength(1);
    expect(heard()[0].prompt).toMatch(brief);

    // The server restarts while the coder is thinking.
    const planning = (await workflow(id)).planning!;
    const o = { workspace: ws.id, channel: DISCUSSION_CHANNEL, thread: planning.thread };
    let again = chatService({ persistSessions: true });
    expect(again.discussion(o)?.phase).toBe('turns');
    expect(await again.resumeWorkflows()).toBe(1);
    await settle();
    expect(heard()).toHaveLength(2);
    for (const who of ['coder', 'lead']) {
      const d = again.discussion(o)!;
      expect(d.current).toBe(who);
      expect(heard().at(-1)!.prompt).toMatch(brief);
      await again.postAgent(
        ws,
        { id: who, name: who, sessionId: `sess-${who}` },
        {
          channel: DISCUSSION_CHANNEL,
          thread: planning.thread,
          text: 'I take the report page and its tests.',
          discussionTurn: discussionTurnId(d),
        }
      );
      await settle();
      if (who !== 'coder') continue;
      // Another restart: the coder is not asked again, and the lead still reads what it said.
      again = chatService({ persistSessions: true });
      await again.resumeWorkflows();
      await settle();
      expect(prompts.at(-1)).toMatchObject({
        to: 'sess-lead',
        prompt: expect.stringContaining('I take the report page'),
      });
    }
    expect((await workflow(id)).planning?.status).toBe('done');
    await vi.waitFor(() => expect(prompts.at(-1)!.prompt).toMatch(/Compile the checklist/));
    expect(prompts.at(-1)!.prompt).toMatch(brief);
    expect(await chatService({ persistSessions: true }).resumeWorkflows()).toBe(0);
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
        steps: full([
          { title: 'API', worker: 'Codex' },
          { title: 'Look', worker: 'Painter' },
        ]),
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

  it('are refused while nothing is built yet: the user is asked first', async () => {
    const dir = join(getCasesDir(), 'enf-case');
    await fs.mkdir(join(dir, 'src'), { recursive: true });
    await fs.writeFile(join(dir, 'CLAUDE.md'), '# x');
    const chat = chatService();
    const root = await chat.postHuman(ws, { channel: 'general', text: 'Build an expense tracker' }, BOSS);
    const post = () =>
      chat.postAgent(ws, LEAD, { channel: 'general', thread: root.id, text: 'On it', leadWorkflow: quick });
    try {
      await expect(post()).rejects.toThrow(/NEW_PROJECT.*lead_clarify/);
      await fs.writeFile(join(dir, 'src', 'app.js'), '1');
      expect((await post()).leadWorkflow?.stage).toBe('goal');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  async function runQuick(chat: ReturnType<typeof chatService>, over: Partial<DelegationDeps> = {}) {
    const root = await chat.postHuman(ws, { channel: 'general', text: 'Fix the typo in the footer' }, BOSS);
    const wf = await chat.postAgent(ws, LEAD, {
      channel: 'general',
      thread: root.id,
      text: 'On it',
      leadWorkflow: quick,
    });
    const deps = workers(over);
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
    let done = await reportDone(task.id, deps, 3);
    if (done.state === 'review') {
      // Only the user can take red work; the lead sends it back.
      await expect(acceptTask(task.id, 'lead', undefined, deps)).rejects.toThrow('[CHECKS_RED]');
      done = await acceptTask(task.id, 'human', undefined, deps);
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

  it('says on the closed card that a red check was accepted', async () => {
    const red = { ok: false, command: 'npm test', exitCode: 1, outputTail: 'x', durationMs: 5 };
    const wf = await runQuick(chatService({ verifyFinalGate: async () => ({ ok: true }) }), {
      verifyResult: async () => red,
    });
    expect(wf).toMatchObject({ stage: 'completed', unproven: [expect.stringContaining('was red (npm test)')] });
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
    expect(looksLikeQuestion('Proyek ini tentang apa? Jawab satu kalimat.')).toBe(true);
    expect(looksLikeQuestion('Open /report?day=1 and add a chart.')).toBe(false);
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
    const quota = await readQuota();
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
    expect((await reportDone(task.id, deps, 4)).state).toBe('failed');
    return used;
  }

  it('moves up the chain the user set for it', async () => {
    expect(
      await modelsUsed([
        { cli: 'opencode', model: 'free-a' },
        { cli: 'opencode', model: 'free-b' },
      ])
    ).toEqual(['free-a', 'free-b', 'free-a']);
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

  it('frees the CLI when a step is merged without the lead, so the next agent can use it', async () => {
    const leases = new HarnessLeaseManager();
    const deps = workers({
      pickCli: async (_t, agent) => {
        const holder = leases.getHolder('opencode');
        return holder && holder.holderId !== agent.id ? { hold: 'leased' } : { cli: 'opencode' };
      },
      releaseHarness: (t) => void leases.releaseByTask(t.id),
      mergeWorktree: async () => {},
    });
    const start = deps.startWorker;
    deps.startWorker = async (t, a, c) => {
      expect(leases.tryAcquire('opencode', a.id, { taskId: t.id }).acquired).toBe(true);
      return { ...(await start(t, a, c)), worktreePath: `/tmp/${t.id}` };
    };
    const base = { from: 'lead', brief: 'B', caseName: 'enf-case', worktree: true };
    const { task: one } = await delegate({ ...base, to: 'coder', title: 'one', planStepId: 'step-1' }, deps);
    const { task: two } = await delegate(
      { ...base, to: 'design', title: 'two', planStepId: 'step-2', dependsOn: [one.id] },
      deps
    );
    await reportResult(one.workerSessionId!, { status: 'done', summary: 's', evidence: ['e'] }, deps);
    expect((await getTask(two.id))!.state).toBe('running');
  });

  it('goes back to its worker when git refuses, then to review, and accepting says why until it works', async () => {
    let broken = true;
    const r = await run(async () => {
      if (broken) throw new Error('CONFLICT in a.ts');
    });
    const sent = (await getTask(r.one))!;
    expect(sent).toMatchObject({ state: 'running', handedOn: 1 });
    expect(workerPrompt(sent, 'Ada')).toContain('CONFLICT in a.ts');
    expect((await getTask(r.two))!.state).toBe('blocked');
    expect((await reportDone(r.one, r.deps, 2)).state).toBe('running');
    expect((await reportDone(r.one, r.deps)).state).toBe('review');
    await expect(acceptTask(r.one, 'lead', undefined, r.deps)).rejects.toThrow(/MERGE_FAILED.*CONFLICT in a.ts/);
    broken = false;
    await acceptTask(r.one, 'lead', undefined, r.deps);
    expect((await getTask(r.two))!.state).toBe('running');
  });

  it('takes the work of a free model like any other', async () => {
    const r = await run(async () => {}, true);
    expect((await getTask(r.one))!.state).toBe('done');
    expect(r.order).toEqual(['start one', 'merge one', 'start two']);
  });
});

describe('a step that needs the lead', () => {
  const step = { planStepId: 'step-2', worktree: true, caseName: 'enf-case', from: 'lead', to: 'coder', brief: 'B' };
  const origin = () => ({ workspace: ws.id, channel: 'general', thread: 'm-root0000001' });

  it('stays open when a paid worker says it is blocked, and the lead is told once', async () => {
    const chat = chatService();
    const told: Promise<void>[] = [];
    const deps = workers({ notify: (t, change) => void told.push(chat.taskChanged(t, change)) });
    const { task } = await delegate({ ...step, title: 'Tests' }, deps);
    // As the server hands it out: from the plan's thread, with no Lead session behind it.
    const stuck = await reportResult(
      task.workerSessionId!,
      { status: 'blocked', summary: 'stats.js fails on big input', evidence: ['e'] },
      deps
    );
    expect(stuck).toMatchObject({ state: 'review', reason: 'the worker is stuck' });
    await chat.taskChanged({ ...stuck, origin: origin() }, 'review');
    await settle();
    const asked = prompts.filter((p) => p.prompt.includes('needs a task revision'));
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ to: 'lead' });
    expect(asked[0].prompt).toContain('stats.js fails on big input');

    // Its own session is told by the delegation layer, and a cascade failure is not news.
    await chat.taskChanged({ ...stuck, origin: origin(), fromSessionId: 'sess-lead' }, 'review');
    await chat.taskChanged(
      { ...stuck, origin: origin(), state: 'failed', reason: 'upstream task t-1 failed' },
      'failed'
    );
    await settle();
    expect(prompts.filter((p) => /needs a task revision|failed:/.test(p.prompt))).toHaveLength(1);
  });

  it('goes on from the same files when it is half done, as often as the setting says', async () => {
    await writeQuota({ ...(await readQuota()), maxHandedOn: 1 });
    const deps = workers({});
    const { task } = await delegate({ ...step, title: 'Half' }, deps);
    const half = { status: 'partial', summary: 'the export is missing', evidence: ['e'] } as const;
    await reportResult(task.workerSessionId!, half, deps);
    const next = (await getTask(task.id))!;
    expect(next).toMatchObject({ state: 'running', handedOn: 1 });
    expect(next.sentBack ?? 0).toBe(0);
    expect(workerPrompt(next, 'Ada')).toContain('the export is missing');
    const end = await reportResult(next.workerSessionId!, half, deps);
    expect(end).toMatchObject({ state: 'review', reason: 'it is still partial after 2 tries' });
  });

  it('stays open when the check itself is done but found faults, until the lead sends it round again', async () => {
    const deps = workers({});
    const done = { status: 'done', summary: 'Built', evidence: ['e'] } as const;
    const build = (await delegate({ ...step, planStepId: 'step-1', title: 'Build' }, deps)).task;
    await reportResult(build.workerSessionId!, done, deps);
    const { task } = await delegate({ ...step, title: 'Check all' }, deps);
    const found = await reportResult(
      task.workerSessionId!,
      // "partial" too: another model would only repeat the whole check and find the same.
      { status: 'partial', summary: 'Checked', evidence: ['e'], needs_fix: ['wrong total in report.js (coder)'] },
      deps
    );
    expect(found.state).toBe('review');
    expect(found.reason).toContain('(1) wrong total in report.js (coder)');
    // Run again before the fault is fixed, it would only find it once more.
    await expect(rejectTask(task.id, 'lead', 'check again', deps)).rejects.toThrow('[FIX_FIRST]');
    const fix = (await delegate({ ...step, planStepId: 'step-1', title: 'Fix the total', brief: 'F' }, deps)).task;
    expect((await rejectTask(task.id, 'lead', 'check again', deps)).state).toBe('blocked');
    await reportResult(fix.workerSessionId!, done, deps);
    expect((await getTask(task.id))!.state).toBe('running');
  });

  it('is not accepted by the lead while its tests are red, also when the worker reported faults instead', async () => {
    const red = {
      ok: false,
      command: 'js-test',
      exitCode: 1,
      outputTail: 'x',
      durationMs: 1,
      failed: ['greets by name'],
    };
    const deps = workers({ verifyResult: async () => red });
    const { task } = await delegate({ ...step, title: 'Greeting' }, deps);
    const report = { status: 'done', summary: 'S', evidence: ['e'], needs_fix: ['the test is wrong'] } as const;
    await reportResult(task.workerSessionId!, report, deps);
    await expect(acceptTask(task.id, 'lead', undefined, deps)).rejects.toThrow(/CHECKS_RED.*greets by name/);
    expect((await acceptTask(task.id, 'human', undefined, deps)).state).toBe('done');
  });

  it('brings what was merged meanwhile into the worktree of a step that runs again', async () => {
    const dir = join(getCasesDir(), 'enf-update');
    const wt = join(getCasesDir(), 'enf-update-wt');
    const git = (cwd: string, ...a: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd, stdio: 'pipe' });
    await fs.mkdir(dir, { recursive: true });
    git(dir, 'init', '-q', '-b', 'main');
    await fs.writeFile(join(dir, 'stats.js'), 'broken\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'init');
    git(dir, 'worktree', 'add', '-q', '-b', 'step', wt);
    await fs.writeFile(join(wt, 'stats.test.js'), 'a test\n');
    await fs.writeFile(join(dir, 'stats.js'), 'fixed\n');
    git(dir, 'commit', '-qam', 'fix');

    expect(await updateWorktree(wt, dir)).toBe(true);
    expect(await fs.readFile(join(wt, 'stats.js'), 'utf8')).toBe('fixed\n');
    expect(await fs.readFile(join(wt, 'stats.test.js'), 'utf8')).toBe('a test\n');

    await fs.writeFile(join(wt, 'stats.js'), 'mine\n');
    await fs.writeFile(join(dir, 'stats.js'), 'theirs\n');
    git(dir, 'commit', '-qam', 'again');
    expect(await updateWorktree(wt, dir)).toBe(false);
    expect(await fs.readFile(join(wt, 'stats.js'), 'utf8')).toBe('mine\n');
  });
});

describe('a worker whose tests pass', () => {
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
    const done = await reportDone(task.id, deps, attempts, { files: ['/gone/worktree/a.js'] });
    const { state, reason, result, check, sentBack, verifyFeedback: feedback } = (await getTask(done.id))!;
    return {
      id: done.id,
      check,
      state,
      reason,
      files: result?.files,
      merged,
      sentBack,
      feedback,
      session: done.workerSessionId,
    };
  }

  it('is merged without the lead, with the files git names', async () => {
    for (const files of [['src/a.js'], ['src/a.js', 'a.test.js']])
      expect(await report(files)).toMatchObject({ state: 'done', files, merged: [expect.any(String)] });
  });

  it('gets red tests back in its session, then another one tries, then the lead is asked', async () => {
    const [first, second] = [await report(['src/a.js'], false), await report(['src/a.js'], false, 2)];
    expect([first.state, second.state]).toEqual(['running', 'running']);
    expect([first.sentBack ?? 0, second.sentBack]).toEqual([0, 1]);
    expect(second.session).not.toBe(first.session);
    expect(second.feedback).toContain('Verification failed (npm test, exit 1)');
    const r = await report(['src/a.js'], false, 3);
    expect(r).toMatchObject({ state: 'review', merged: [], check: { ok: false, what: 'npm test' } });
    expect(r.reason).toContain('the tests still fail (npm test)');
    await expect(acceptTask(r.id, 'lead', 'fine', workers())).rejects.toThrow('[CHECKS_RED]');
    // The user may take it, but that does not wash the red check away.
    expect((await acceptTask(r.id, 'human', 'fine', workers())).check?.ok).toBe(false);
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
  type Given = Parameters<NonNullable<ChatDeps['delegateStep']>>[1];
  async function propose(
    steps: Parameters<typeof full>[0],
    over: Partial<LeadWorkflow> = {},
    refuse?: string,
    more: Partial<ChatDeps> = {}
  ) {
    const given: Given[] = [];
    const chat = chatService({
      ...more,
      delegateStep: async (_ws, s) => {
        if (s.planStepId && s.planStepId === refuse) throw new Error('no slot');
        given.push(s);
        return `t-given000${given.length}`;
      },
    });
    const root = await chat.postHuman(ws, { channel: 'general', text: 'Build the report page' }, BOSS);
    const wf = await chat.postAgent(ws, LEAD, {
      channel: 'general',
      thread: root.id,
      text: 'Plan',
      leadWorkflow: { title: 'Report', stage: 'plan', plan: { steps: full(steps) }, ...over },
    });
    await settle();
    prompts = [];
    const approve = () =>
      chat.respondLeadWorkflow(ws, BOSS, { channel: 'general', messageId: wf.id, action: 'approve' });
    const now = async () => (await findMessage(ws.id, 'general', wf.id))!.leadWorkflow!;
    return { given, chat, approve, now, thread: root.id };
  }

  it('is handed out by the server: each step after the ones it waits for, with no lead turn', async () => {
    const p = await propose([
      { title: 'API', worker: 'Codex' },
      { title: 'Look', worker: 'design' },
      { title: 'Data', worker: 'data', waitsFor: ['1'] },
      { title: 'Join', worker: 'coder', waitsFor: ['2', '3'] },
    ]);
    expect(p.given).toEqual([]);
    await p.approve();
    await settle();
    expect(p.given.map((g) => [g.to, g.planStepId, g.dependsOn])).toEqual([
      ['coder', 'step-1', []],
      ['design', 'step-2', ['t-given0001']],
      ['data', 'step-3', ['t-given0001']],
      ['coder', 'step-4', ['t-given0002', 't-given0003']],
    ]);
    expect(p.given[0].brief).toContain('Build the report page');
    expect(p.given.map((g) => g.brief.includes(ACCEPTANCE_CHECK))).toEqual([false, false, false, true]);
    expect(prompts).toEqual([]);
  });

  it.each([false, true])('gets its tests first, and only then the approval (auto-approve %s)', async (autoApprove) => {
    const dir = join(getCasesDir(), 'enf-case');
    await fs.mkdir(dir, { recursive: true });
    execFileSync('git', ['init', '-q', dir]);
    try {
      const steps = [
        { title: 'Look', worker: 'design', tests: 'clear' },
        { title: 'API', worker: 'coder', tests: 'adds up' },
      ];
      const p = await propose(steps, { autoApprove });
      expect(p.given).toHaveLength(1);
      // No reviewer in this team: the lead writes them. A design has no test to write.
      expect(p.given[0]).toMatchObject({ to: 'lead', testsFor: 'plan', testSteps: { '2': 'step-2' }, drills: true });
      expect(await p.now()).toMatchObject({ stage: 'plan', testing: { status: 'writing', task: 't-given0001' } });
      await expect(p.approve()).rejects.toThrow('tests are not ready yet');

      await p.chat.taskChanged(
        {
          id: 't-given0001',
          caseName: 'enf-case',
          title: 'Tests',
          brief: '',
          from: 'lead',
          to: 'lead',
          state: 'done',
          testsFor: 'plan',
          origin: { workspace: ws.id, channel: 'general', thread: p.thread },
          result: { status: 'done', summary: 'ok', files: [], evidence: [] },
        } as unknown as Task,
        'done'
      );
      await settle();
      if (!autoApprove) {
        expect(await p.now()).toMatchObject({ stage: 'plan', testing: { status: 'ready' } });
        await p.approve();
      }
      expect((await p.now()).stage).toBe('goal');
      expect(p.given.slice(1).map((g) => g.planStepId)).toEqual(['step-1', 'step-2']);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('has its tests read by the lead before the user; the user may decide without waiting', async () => {
    const dir = join(getCasesDir(), 'enf-case');
    await fs.mkdir(dir, { recursive: true });
    execFileSync('git', ['init', '-q', dir]);
    try {
      const cancelled: string[] = [];
      const p = await propose([{ title: 'API', worker: 'coder', tests: 'adds up' }], {}, undefined, {
        cancelTask: async (id) => void cancelled.push(id),
      });
      const task = (over: object) =>
        ({
          id: 't-given0001',
          caseName: 'enf-case',
          title: 'Tests',
          brief: '',
          from: 'lead',
          to: 'data',
          testsFor: 'plan',
          origin: { workspace: ws.id, channel: 'general', thread: p.thread },
          result: {
            status: 'done',
            summary: 'ok',
            files: [],
            evidence: ['[red] 1: Cannot find module sum.js'],
            test_files: [{ step: '1', files: ['test/sum.test.js'], expects: ['1 + 2 = 3'] }],
          },
          ...over,
        }) as unknown as Task;
      await p.chat.taskChanged(task({ state: 'review' }), 'review');
      await settle();
      expect((await p.now()).testing).toMatchObject({ status: 'checking', tests: [{ expects: ['1 + 2 = 3'] }] });
      expect(prompts).toHaveLength(1);
      expect(prompts[0].prompt).toMatch(/1 \+ 2 = 3[^]*Cannot find module sum\.js[^]*accept_task/);
      // Sent back: what comes next names only the corrected number.
      await p.chat.taskChanged(task({ state: 'done' }), 'done');
      expect((await p.now()).testing).toMatchObject({ status: 'ready' });
      await p.chat.taskChanged(task({ state: 'review' }), 'review');
      await p.approve();
      expect((await p.now()).stage).toBe('goal');
      expect(cancelled).toEqual(['t-given0001']);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('is refused when it names somebody who is not here', async () => {
    await expect(propose([{ title: 'Mystery', worker: 'ghost' }])).rejects.toThrow(
      /PLAN_INVALID[\s\S]*ghost is no worker/
    );
  });

  it('leaves the rest to the lead from the first step it cannot hand out', async () => {
    const p = await propose(
      [
        { title: 'API', worker: 'coder' },
        { title: 'Data', worker: 'data' },
      ],
      {},
      'step-2'
    );
    await p.approve();
    await settle();
    expect(p.given.map((g) => g.planStepId)).toEqual(['step-1']);
    expect(prompts).toHaveLength(1);
    expect(prompts[0].prompt).toMatch(/\[step-2\].*Data[\s\S]*no slot/);
    expect(prompts[0].prompt).not.toContain('[step-1]');
  });
});

describe('a request for one agent', () => {
  it('refuses a plan, runs on the strong models, and is still tested by somebody else first', async () => {
    const deps = workers({ hasRepository: async () => true });
    const chat = chatService();
    const root = await chat.postHuman(ws, { channel: 'general', text: '@lead Add instalments', oneAgent: true }, BOSS);
    await settle();
    expect(prompts.at(-1)!.prompt).toContain('The user chose one agent for this');
    const post = { channel: 'general', thread: root.id, text: 'P' };
    const tasks = [{ id: 'step-1', label: 'All of it', status: 'pending' as const }];
    await expect(
      chat.postAgent(ws, LEAD, { ...post, leadWorkflow: { title: 'P', stage: 'clarify', workflowMode: 'strict' } })
    ).rejects.toThrow('[ONE_AGENT]');
    await chat.postAgent(ws, LEAD, {
      ...post,
      leadWorkflow: { title: 'P', stage: 'goal', workflowMode: 'fast', plan: { steps: [{ title: 'All' }] }, tasks },
    });
    const origin = { workspace: ws.id, channel: 'general', thread: root.id };
    const give = { from: 'lead', to: 'coder', title: 'All', brief: 'B', caseName: 'enf-case', planStepId: 'step-1' };
    const { task } = await delegate({ ...give, origin }, deps);
    expect(task).toMatchObject({ state: 'blocked', oneAgent: true });
    const tests = await getTask(task.dependsOn![0]);
    expect(tests).toMatchObject({ testsFor: 'step-1', drills: true, state: 'running' });
    expect(tests!.to).not.toBe('coder');
    expect(tests!.oneAgent).toBeUndefined();
  });

  it('is off unless asked for', async () => {
    const chat = chatService();
    await chat.postHuman(ws, { channel: 'general', text: '@lead Add instalments' }, BOSS);
    await settle();
    expect(prompts.at(-1)!.prompt).toContain('lead_propose_plan');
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
      leadWorkflow: { title: 'T', stage: 'plan', workflowMode: 'strict', tasks },
    });
    await chat.respondLeadWorkflow(ws, BOSS, { channel: 'general', messageId: plan.id, action: 'approve' });
    const step = {
      from: 'lead',
      to: 'coder',
      title: 'T',
      brief: 'B',
      caseName: 'enf-case',
      planStepId: 'step-1',
      scope: 'S',
      acceptanceCriteria: 'A',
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
    // A step reported as failed goes on in the same task: nothing is finished yet.
    const bad = await delegate({ ...step, brief: 'X', planStepId: 'step-2' }, deps);
    await reportResult(bad.task.workerSessionId!, { status: 'failed', summary: 'no' }, deps);
    const again = (await getTask(bad.task.id))!;
    expect(again).toMatchObject({ id: bad.task.id, state: 'running' });
    await chat.taskChanged(again, 'rerouted');
    expect(await recaps()).toHaveLength(0);
    const end = await reportResult(again.workerSessionId!, { status: 'done', summary: 'ok' }, deps);
    await chat.taskChanged(end, 'done');
    expect(await recaps()).toHaveLength(1);
    // The server closed the plan: the lead writes the closing message, the recap only says who did what.
    await settle();
    expect(prompts.at(-1)!.prompt).toMatch(/"T" passed the final check and is closed[\s\S]*how to use it/);
    expect((await recaps())[0].text).not.toContain('ok');
    expect((await recaps())[0].text).toMatch(/^\*\*Work finished\*\*.*3\/3 tasks done/);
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

describe('the watchdog on a result in review', () => {
  it('stays quiet while a teammate fixes what the result found', () => {
    const look = (...states: string[]) =>
      evaluateLeadWatchdog({
        workflowMsgId: 'm-1',
        workflow: { title: 'T', stage: 'goal', tasks: [{ id: 'step-1', label: 'x', status: 'pending' }] },
        threadTasks: states.map((state, i) => ({ id: `t-${i}`, title: 'x', state })) as never,
      })?.kind;
    expect(look('review', 'running')).toBeUndefined();
    expect(look('review', 'queued')).toBeUndefined();
    expect(look('review', 'done')).toBe('review_stall');
  });

  it('flags execution_stall when a step fails and only downstream blocked tasks remain', () => {
    const decision = evaluateLeadWatchdog({
      workflowMsgId: 'm-1',
      workflow: {
        title: 'T',
        stage: 'goal',
        tasks: [
          { id: 'step-8', label: 'UI', status: 'pending' },
          { id: 'step-9', label: 'Run', status: 'pending' },
        ],
      },
      threadTasks: [
        { id: 't-8', title: 'UI', state: 'failed' },
        { id: 't-9', title: 'Run', state: 'blocked' },
      ] as never,
    });
    expect(decision).toMatchObject({ kind: 'execution_stall' });
    expect(decision?.prompt).toContain('blocked waiting on it');

    const withQueued = evaluateLeadWatchdog({
      workflowMsgId: 'm-1',
      workflow: { title: 'T', stage: 'goal', tasks: [{ id: 'step-8', label: 'UI', status: 'pending' }] },
      threadTasks: [
        { id: 't-8', title: 'UI', state: 'queued' },
        { id: 't-9', title: 'Run', state: 'blocked' },
      ] as never,
    });
    expect(withQueued).toBeNull();
  });
});

describe('a worker that stalls', () => {
  it.each(['user', 'lead'] as const)('is sent back with the reason; past the limit the %s decides', async (who) => {
    await writeQuota({ ...(await readQuota()), afterRevisions: who });
    const chat = chatService();
    const root = await chat.postHuman(ws, { channel: 'general', text: 'Build it' }, BOSS);
    const deps = workers({ now: () => Date.now() }); // chat messages carry the real time
    const { task } = await delegate(
      {
        from: 'lead',
        to: 'coder',
        title: 'T',
        brief: 'B',
        caseName: 'enf-case',
        planStepId: 'step-1',
        origin: { workspace: ws.id, channel: 'general', thread: root.id },
      },
      deps
    );
    const stuck = async () =>
      reportResult((await getTask(task.id))!.workerSessionId!, { status: 'blocked', summary: '?' }, deps);
    const sendBack = () => rejectTask(task.id, 'lead', 'median is missing', deps);
    for (const n of [1, 2]) {
      await stuck();
      expect(await sendBack()).toMatchObject({ revisions: n });
      const again = workerPrompt((await getTask(task.id))!, 'Ada');
      expect(again).toContain('median is missing');
      expect(again).toContain('where the two disagree, this counts');
    }
    await stuck();
    if (who === 'user') {
      await expect(sendBack()).rejects.toThrow('[ASK_USER]');
      await settle();
      const asks = async () =>
        (await readThread(ws.id, 'general', root.id)).filter((m) => m.text.includes('What should happen?'));
      const step = (await getTask(task.id))!;
      await chat.taskChanged(step, 'review');
      expect((await asks()).map((m) => m.text)).toEqual([expect.stringContaining('sent back 2 times')]);
      // A restart does not ask again, and the Lead is left alone meanwhile.
      await chat.resumeWorkflows();
      expect(await asks()).toHaveLength(1);
      expect(await chat.checkLeadWatchdog(ws, 'general', root.id)).toEqual({ action: 'none' });
      await chat.postHuman(ws, { channel: 'general', thread: root.id, text: 'Try it with a table' }, BOSS);
    }
    expect(await sendBack()).toMatchObject({ revisions: 3 });
  });

  const quiet = (why: string, exited = false) => {
    const benched: string[] = [];
    const clock = { at: Date.now() };
    const deps = workers({
      now: () => clock.at,
      pickCli: async (t) => ({ cli: 'opencode', model: `m${(t.triedClis ?? []).length + 1}` }),
      whySilent: () => diagnoseSilence(why, exited),
      pulse: async (t) => ({ state: 'quiet', still: clock.at - t.startedAt! }),
      bench: async (key) => void benched.push(key),
    });
    return { deps, benched, clock };
  };

  it('starts the same model once more after a lost connection, then the next one takes over', async () => {
    const { deps, benched, clock } = quiet('fetch failed: ECONNREFUSED');
    deps.conversation = (sid) => `talk-of-${sid}`;
    const { task } = await delegate({ from: 'human', to: 'coder', title: 'T', brief: 'B' }, deps);
    const id = (await getTask(task.id))!.workerSessionId!;
    clock.at += 29_000; // its CLI may still be drawing
    await tick(deps);
    expect((await getTask(task.id))!.workerSessionId).toBe(id);
    clock.at += 2_000;
    await tick(deps);
    expect(await getTask(task.id)).toMatchObject({ state: 'running', model: 'm1', restarted: ['opencode#m1'] });
    // The same model goes on with its own conversation; another one could not read it.
    expect((await getTask(task.id))!.resume).toBe(`talk-of-${id}`);
    expect(benched).toEqual([]);
    clock.at += 31_000;
    await tick(deps);
    expect(await getTask(task.id)).toMatchObject({ state: 'running', model: 'm2', triedClis: ['opencode#m1'] });
    expect((await getTask(task.id))!.resume).toBeUndefined();
    expect(benched).toEqual(['opencode#m1']);
  });

  it('does not wait for a reminder when the refusal is on its screen', async () => {
    const { deps, clock } = quiet('Error: User not found.');
    const { task } = await delegate({ from: 'human', to: 'coder', title: 'T', brief: 'B' }, deps);
    await tick(deps);
    expect((await getTask(task.id))!.model).toBe('m1');
    clock.at += 31_000;
    await tick(deps);
    expect(await getTask(task.id)).toMatchObject({ state: 'running', model: 'm2' });
  });

  it('does not lose a retry to a CLI that died, and rests that model', async () => {
    const { deps, benched } = quiet('❯ No, exit\n  Yes, I trust this repository', true);
    const { task } = await delegate(
      { from: 'lead', to: 'coder', title: 'T', brief: 'B', caseName: 'enf-case', planStepId: 'step-1' },
      deps
    );
    const stop = deps.stopSession;
    const closed: string[] = [];
    deps.stopSession = async (id) => void closed.push(id);
    for (let i = 0; i < 3; i++) {
      await stop((await getTask(task.id))!.workerSessionId!);
      await tick(deps);
    }
    expect(benched).toEqual(['opencode#m1']);
    expect(closed).toHaveLength(3);
    expect(await getTask(task.id)).toMatchObject({ state: 'running', attempts: 4, sentBack: 0 });
  });

  it('keeps the steps after a failed plan step waiting, and runs them once it was done again', async () => {
    const deps = workers();
    const origin = { workspace: ws.id, channel: 'general', thread: 'm-root' };
    const step = (n: number, brief: string, dependsOn?: string[]) =>
      delegate(
        {
          from: 'lead',
          to: 'coder',
          title: `S${n}`,
          brief,
          caseName: 'enf-case',
          planStepId: `step-${n}`,
          origin,
          dependsOn,
        },
        deps
      );
    const { task: one } = await step(1, 'first');
    const { task: two } = await step(2, 'second', [one.id]);
    await applyTaskEvent(one.id, { type: 'fail', reason: 'refused', now: ++clock });
    await tick(deps);
    expect((await getTask(two.id))!.state).toBe('blocked');
    const { task: redo } = await step(1, 'first, differently');
    await reportResult(
      (await getTask(redo.id))!.workerSessionId!,
      { status: 'done', summary: 'ok', evidence: [] },
      deps
    );
    await tick(deps);
    expect((await getTask(two.id))!.state).toBe('running');
  });

  it('rests when every model failed, tells the user once, and then goes on by itself', async () => {
    const { deps, clock } = quiet('Error: User not found.');
    deps.pickCli = async (t) =>
      t.triedClis?.length
        ? { hold: 'every CLI in the chain was tried', exhausted: true }
        : { cli: 'opencode', model: 'm' };
    const told: string[] = [];
    deps.tell = async (_t, text) => void told.push(inWords(text, false));
    const { task } = await delegate({ from: 'human', to: 'coder', title: 'T', brief: 'B' }, deps);
    for (const round of [1, 2, 3]) {
      await deps.stopSession((await getTask(task.id))!.workerSessionId!);
      await tick(deps);
      expect(await getTask(task.id)).toMatchObject({ state: 'queued', waiting: 'quota', rounds: round });
      clock.at = (await getTask(task.id))!.restUntil! + 1;
      await tick(deps);
      expect((await getTask(task.id))!.state).toBe('running');
    }
    expect(told.filter((t) => t.startsWith('No model is left'))).toHaveLength(1);
  });

  it('counts what already runs as in use before it starts more, also after a restart', async () => {
    const held = new Set<string>();
    const deps = workers({
      claimHarness: (t) => void held.add(t.cli!),
      pickCli: async () => (held.has('opencode') ? { hold: 'provider in use' } : { cli: 'opencode' }),
    });
    await delegate({ from: 'human', to: 'coder', title: 'A', brief: 'A' }, deps);
    held.clear(); // the Host restarted
    const { task } = await delegate({ from: 'human', to: 'design', title: 'B', brief: 'B' }, deps);
    expect(await getTask(task.id)).toMatchObject({ state: 'queued', reason: 'provider in use' });
  });
});

describe('tools per role', () => {
  it('shows each role what it uses, and a plain session everything', () => {
    const all = buildToolDefinitions(['claude']);
    const names = (role: unknown, groups: string[] = []) => toolsForRole(all, role, groups).map((t) => t.name);
    expect(toolsForRole(all, 'lead')).toHaveLength(all.length); // an older server names no groups
    for (const role of [undefined, 'solo', 'assistant']) expect(names(role)).toHaveLength(all.length);
    const lead = names('lead', toolGroupsOf({ roleId: 'lead', lead: true }));
    expect(lead).toEqual(
      expect.arrayContaining(['lead_quick_task', 'delegate_task', 'worktree_merge', 'browser_eval'])
    );
    expect(lead).not.toContain('start_session');
    const backend = names('member', toolGroupsOf({ roleId: 'backend' }));
    expect(backend).toEqual(expect.arrayContaining(['report_result', 'post_message', 'memory_add']));
    expect(backend.filter((n) => /^(lead_|browser_|web_|delegate_|cron_|worktree_)/.test(n))).toEqual([]);
    expect(names('member', toolGroupsOf({ roleId: 'tester' }))).toContain('browser_eval');
    expect(names('member', toolGroupsOf({ roleId: 'statistician', roleGroup: 'Research' }))).toContain('web_search');
    expect(names('member', toolGroupsOf({ roleId: 'backend', delegates: true }))).toContain('delegate_task');
    expect(names('member', toolGroupsOf({ roleId: 'backend', reviewsInline: true }))).toContain('session_summary_save');
    expect(names('member', toolGroupsOf({}))).toEqual(expect.arrayContaining(['browser_click', 'web_fetch']));
    expect(names('review')).not.toContain('post_message');
  });
  it('names only tools that exist', () => {
    const known = new Set(buildToolDefinitions(['claude']).map((t) => t.name));
    expect(
      Object.values(TOOL_GROUPS)
        .flat()
        .filter((n) => !known.has(n))
    ).toEqual([]);
  });
});
