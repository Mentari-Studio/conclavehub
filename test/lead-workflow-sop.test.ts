/** Phase A SOP enforcement tests: Strict FSM, Hard Gates on delegate_task & checklist_done, and Hardened #agent-discussion. */
import { createDecision, getDecision, noteAsking } from '../src/agents/decision-gate.js';
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs/promises';
import { agentsRoot, createAgent } from '../src/agents/agent-store.js';
import { createWorkspace, DISCUSSION_CHANNEL, type Workspace } from '../src/agents/workspace-store.js';
import { readThread } from '../src/agents/chat-store.js';
import { applyTaskEvent } from '../src/agents/task-store.js';
import { delegate, type DelegationDeps } from '../src/agents/delegation.js';
import { setEstop } from '../src/agents/estop.js';
import { discussionTurnId, nextTurn, startDiscussion } from '../src/agents/thread-discussion.js';
import { buildThreadGoalSummary, createChatService, deliveryPrompt, type ChatDeps } from '../src/web/chat-service.js';
import { full } from './utils/full-plan.js';
import { resetConclaveHubDbForTests } from '../src/agents/conclavehub-db.js';
import { resetResearchBudgetsForTests, webFetchMarkdown, webSearch } from '../src/agents/web-research.js';
import { runFinalIntegrationGate } from '../src/agents/final-gate.js';
import { listAgents } from '../src/agents/agent-store.js';
import { isToolAllowedInStage } from '../src/agents/sop-stage-tools.js';
import { getSopTelemetry, resetSopTelemetryForTests } from '../src/agents/sop-telemetry.js';

let ws: Workspace;
let prompts: Array<{ agent: string; prompt: string }>;
let clock: number;

function makeChatService(over: Partial<ChatDeps> = {}) {
  const deps: ChatDeps = {
    start: async (_ws, agent, prompt) => {
      prompts.push({ agent: agent.id, prompt });
      return `sess-${agent.id}`;
    },
    send: async (id, prompt) => {
      prompts.push({ agent: id, prompt });
    },
    alive: () => true,
    working: () => false,
    broadcast: () => {},
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    persistSessions: false,
    ...over,
  };
  return createChatService(deps);
}

function makeDelegationDeps(): DelegationDeps {
  const alive = new Set<string>();
  let n = 0;
  return {
    startWorker: async () => {
      const sessionId = `w-${++n}`;
      alive.add(sessionId);
      return { sessionId };
    },
    sessionAlive: (id) => alive.has(id),
    sessionCostUsd: () => 0,
    stopSession: async (id) => {
      alive.delete(id);
    },
    pickCli: async (_t, a) => ({ cli: a.preferredCli }),
    notify: () => {},
    now: () => clock,
  };
}

const settle = () => new Promise((r) => setTimeout(r, 25));

beforeEach(async () => {
  await fs.rm(agentsRoot(), { recursive: true, force: true });
  resetConclaveHubDbForTests();
  resetResearchBudgetsForTests();
  resetSopTelemetryForTests();
  await setEstop(false).catch(() => {});
  await createAgent({ id: 'lead', name: 'Architect', role: 'Lead Architect' });
  await createAgent({ id: 'coder', name: 'Codex', role: 'Builder' });
  await createAgent({ id: 'qa', name: 'Verifier', role: 'QA' });
  ws = await createWorkspace({
    id: 'ws-sop',
    name: 'SOP WS',
    caseName: 'sop-case',
    agents: ['lead', 'coder', 'qa'],
    lead: 'lead',
  });
  prompts = [];
  clock = 1_700_000_000_000;
});

describe('Lead Delegation SOP — Phase A', () => {
  it('blocks illegal FSM transitions: clarify->goal jump, goal->plan rollback, completed with pending tasks', async () => {
    const chat = makeChatService();
    const user = { id: 'boss', name: 'Boss' };
    const root = await chat.postHuman(ws, { channel: 'general', text: 'Build auth' }, { kind: 'human', ...user });
    await settle();

    const wfMsg = await chat.postAgent(
      ws,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        thread: root.id,
        text: 'Clarify scope:',
        leadWorkflow: {
          title: 'Auth',
          stage: 'clarify',
          questions: [{ id: 'q1', question: 'JWT or Session?', options: [{ value: 'JWT' }] }],
        },
      }
    );

    // 1. Direct jump clarify -> goal is blocked
    await expect(
      chat.editAgentMessage(
        ws,
        { id: 'lead', name: 'Architect' },
        {
          channel: 'general',
          messageId: wfMsg.id,
          leadWorkflow: {
            title: 'Auth',
            stage: 'goal',
            tasks: [{ id: 'step-1', label: 'Build JWT', status: 'pending' }],
          },
        }
      )
    ).rejects.toThrow(/\[WRONG_STAGE\]/);

    // Move legitimately through thinking -> plan -> goal
    const afterPlan = await chat.editAgentMessage(
      ws,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        messageId: wfMsg.id,
        leadWorkflow: {
          title: 'Auth',
          stage: 'plan',
          plan: { steps: full([{ title: 'Build JWT', worker: 'Codex' }]) },
        },
      }
    );
    await chat.respondLeadWorkflow(ws, user, {
      channel: 'general',
      messageId: afterPlan.id,
      action: 'approve',
    });

    // 2. Rollback goal -> plan is blocked
    await expect(
      chat.editAgentMessage(
        ws,
        { id: 'lead', name: 'Architect' },
        {
          channel: 'general',
          messageId: wfMsg.id,
          leadWorkflow: {
            title: 'Auth',
            stage: 'plan',
            plan: { steps: full([{ title: 'Build JWT', worker: 'Codex' }]) },
          },
        }
      )
    ).rejects.toThrow(/\[WRONG_STAGE\]/);

    // 3. Marking completed while tasks are pending is blocked
    await expect(
      chat.editAgentMessage(
        ws,
        { id: 'lead', name: 'Architect' },
        {
          channel: 'general',
          messageId: wfMsg.id,
          leadWorkflow: {
            title: 'Auth',
            stage: 'completed',
            tasks: [{ id: 'step-1', label: 'Build JWT', status: 'pending' }],
          },
        }
      )
    ).rejects.toThrow(/\[WRONG_STAGE\]/);
  });

  it('auto-triggers #agent-discussion in strict mode and blocks thinking->plan if planning never ran', async () => {
    const chat = makeChatService();
    const user = { id: 'boss', name: 'Boss' };
    const root = await chat.postHuman(ws, { channel: 'general', text: 'Build payments' }, { kind: 'human', ...user });
    await settle();

    // Case A: strict workflow answered by user auto-starts #agent-discussion
    const wfStrict = await chat.postAgent(
      ws,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        thread: root.id,
        text: 'Clarify payments:',
        leadWorkflow: {
          title: 'Payments',
          stage: 'clarify',
          workflowMode: 'strict',
          questions: [{ id: 'q1', question: 'Provider?', options: [{ value: 'Stripe' }] }],
        },
      }
    );

    const answered = await chat.respondLeadWorkflow(ws, user, {
      channel: 'general',
      messageId: wfStrict.id,
      action: 'answer',
      answers: { q1: { selected: ['Stripe'], other: '' } },
    });
    await settle();
    expect(answered.leadWorkflow?.stage).toBe('thinking');
    expect(answered.leadWorkflow?.planning?.channel).toBe(DISCUSSION_CHANNEL);
    expect(answered.leadWorkflow?.planning?.status).toBe('running');

    // Changing an answer now reaches the Lead, but does not start a second meeting
    const meeting = answered.leadWorkflow?.planning?.thread;
    const changed = await chat.respondLeadWorkflow(ws, user, {
      channel: 'general',
      messageId: wfStrict.id,
      action: 'answer',
      answers: { q1: { selected: ['Stripe'], other: 'Also cash' } },
    });
    await settle();
    expect(changed.leadWorkflow?.planning?.thread).toBe(meeting);
    expect(prompts.map((p) => p.prompt).join()).toMatch(/Also cash[\s\S]*do not start another meeting/);

    // Trying to propose plan at round 1 before discussion finishes is blocked
    await expect(
      chat.editAgentMessage(
        ws,
        { id: 'lead', name: 'Architect' },
        {
          channel: 'general',
          messageId: wfStrict.id,
          leadWorkflow: {
            title: 'Payments',
            stage: 'plan',
            workflowMode: 'strict',
            plan: { steps: full([{ title: 'Integrate Stripe', worker: 'Codex' }]) },
          },
        }
      )
    ).rejects.toThrow(/\[PLANNING_REQUIRED\]/);

    // Case B: direct strict thinking workflow with no planning at all is also blocked
    const root2 = await chat.postHuman(ws, { channel: 'general', text: 'Build invoices' }, { kind: 'human', ...user });
    const wfNoPlan = await chat.postAgent(
      ws,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        thread: root2.id,
        text: 'Thinking:',
        leadWorkflow: {
          title: 'NoPlan',
          stage: 'thinking',
          workflowMode: 'strict',
        },
      }
    );
    await expect(
      chat.editAgentMessage(
        ws,
        { id: 'lead', name: 'Architect' },
        {
          channel: 'general',
          messageId: wfNoPlan.id,
          leadWorkflow: {
            title: 'NoPlan',
            stage: 'plan',
            workflowMode: 'strict',
            plan: { steps: full([{ title: 'Step 1', worker: 'Codex' }]) },
          },
        }
      )
    ).rejects.toThrow(/\[PLANNING_REQUIRED\]/);
  });

  it('caps startTeamPlanning participants to 6 when workspace has 8 agents', async () => {
    const extraIds = ['a1', 'a2', 'a3', 'a4', 'a5'];
    for (const id of extraIds) await createAgent({ id, name: id.toUpperCase() });
    const bigWs = await createWorkspace({
      id: 'ws-big',
      name: 'Big WS',
      caseName: 'big-case',
      agents: ['lead', 'coder', 'qa', ...extraIds],
      lead: 'lead',
    });

    const chat = makeChatService();
    const user = { id: 'boss', name: 'Boss' };
    const root = await chat.postHuman(bigWs, { channel: 'general', text: 'Big project' }, { kind: 'human', ...user });
    const wfMsg = await chat.postAgent(
      bigWs,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        thread: root.id,
        text: 'Clarify:',
        leadWorkflow: { title: 'Big', stage: 'clarify' },
      }
    );

    const res = await chat.startTeamPlanning(
      bigWs,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        thread: root.id,
        messageId: wfMsg.id,
        title: 'Big',
        goalContext: '8 agents in workspace',
      }
    );
    expect(res.participants).toHaveLength(6);
    expect(res.participants[5]).toBe('lead');
  });

  it('early-stops 3-round discussion into summary when all non-Lead participants pass in Round 2', () => {
    let d = startDiscussion(
      {
        workspace: 'w',
        channel: DISCUSSION_CHANNEL,
        thread: 'm-1',
        topic: 'Contract lock',
        participants: ['coder', 'qa', 'lead'],
        rounds: 3,
        summarizer: 'lead',
      },
      100
    );
    // Round 1: proposals
    d = nextTurn(d, 101, { passed: false }); // coder -> qa
    d = nextTurn(d, 102, { passed: false }); // qa -> lead
    d = nextTurn(d, 103, { passed: false }); // lead -> round 2 coder
    expect(d.round).toBe(2);
    expect(d.phase).toBe('turns');

    // Round 2: coder and qa both pass, lead wraps round 2 -> skips round 3 directly to summary
    d = nextTurn(d, 201, { passed: true }); // coder passes
    d = nextTurn(d, 202, { passed: true }); // qa passes
    d = nextTurn(d, 203, { passed: false }); // lead finishes round 2
    expect(d.phase).toBe('summary');
    expect(d.current).toBe('lead');
  });

  it('gates delegate() on workflow stage, strict planStepId/brief fields, and auto-forces worktree', async () => {
    const chat = makeChatService();
    const deps = makeDelegationDeps();
    const user = { id: 'boss', name: 'Boss' };
    const root = await chat.postHuman(ws, { channel: 'general', text: 'Ship feature' }, { kind: 'human', ...user });
    await settle();

    const wfMsg = await chat.postAgent(
      ws,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        thread: root.id,
        text: 'Clarify:',
        leadWorkflow: {
          title: 'Feature',
          stage: 'clarify',
          workflowMode: 'strict',
        },
      }
    );

    const origin = { workspace: ws.id, channel: 'general', thread: root.id };

    // 1. Blocked before approval
    await expect(
      delegate(
        {
          from: 'lead',
          to: 'coder',
          title: 'Early task',
          brief: 'Do it now',
          origin,
          caseName: ws.caseName,
        },
        deps
      )
    ).rejects.toThrow(/\[DELEGATION_BEFORE_APPROVAL\]/);

    // Move to plan (simulate planning done) and approve
    await chat.editAgentMessage(
      ws,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        messageId: wfMsg.id,
        leadWorkflow: {
          title: 'Feature',
          stage: 'plan',
          workflowMode: 'strict',
          planning: {
            channel: DISCUSSION_CHANNEL,
            thread: 'm-disc',
            round: 2,
            maxRounds: 3,
            participants: ['coder', 'qa', 'lead'],
            status: 'done',
          },
          plan: {
            steps: full([
              { title: 'Implement API', worker: 'Codex' },
              { title: 'Verify API', worker: 'Verifier' },
            ]),
          },
        },
      }
    );
    await chat.respondLeadWorkflow(ws, user, {
      channel: 'general',
      messageId: wfMsg.id,
      action: 'approve',
    });

    // 2. Missing planStepId in strict mode
    await expect(
      delegate(
        {
          from: 'lead',
          to: 'coder',
          title: 'Implement API',
          brief: 'Write endpoint',
          scope: 'src/api.ts',
          acceptanceCriteria: 'npm test passes',
          origin,
          caseName: ws.caseName,
        },
        deps
      )
    ).rejects.toThrow(/\[MISSING_STEP_ID\]/);

    // 3. Missing scope / acceptanceCriteria in strict mode
    await expect(
      delegate(
        {
          from: 'lead',
          to: 'coder',
          title: 'Implement API',
          brief: 'Write endpoint',
          planStepId: 'step-1',
          origin,
          caseName: ws.caseName,
        },
        deps
      )
    ).rejects.toThrow(/\[INCOMPLETE_BRIEF\]/);

    // 4. Valid first task succeeds
    const t1 = await delegate(
      {
        from: 'lead',
        to: 'coder',
        title: 'Implement API',
        brief: 'Write endpoint',
        planStepId: 'step-1',
        scope: 'src/api.ts',
        acceptanceCriteria: 'npm test passes',
        origin,
        caseName: ws.caseName,
      },
      deps
    );
    expect(t1.task.planStepId).toBe('step-1');

    // 5. Second active task in same caseName auto-forces worktree: true
    const t2 = await delegate(
      {
        from: 'lead',
        to: 'qa',
        title: 'Verify API',
        brief: 'Write integration tests',
        planStepId: 'step-2',
        scope: 'test/api.test.ts',
        acceptanceCriteria: 'All assertions pass',
        origin,
        caseName: ws.caseName,
      },
      deps
    );
    expect(t2.task.worktree).toBe(true);

    // 6. A folder without git has no worktrees: the task runs in the folder instead of failing to start
    const t3 = await delegate(
      {
        from: 'lead',
        to: 'coder',
        title: 'Check the page',
        brief: 'Open it in a browser',
        planStepId: 'step-2',
        scope: 'read only',
        acceptanceCriteria: 'A verdict',
        origin,
        caseName: ws.caseName,
      },
      { ...deps, hasRepository: async () => false }
    );
    expect(t3.task.worktree).toBeFalsy();
  });

  it('evidence-locks checklist_done until bound task is done and matches by planStepId in GoalSummary', async () => {
    const chat = makeChatService();
    const deps = makeDelegationDeps();
    const user = { id: 'boss', name: 'Boss' };
    const root = await chat.postHuman(ws, { channel: 'general', text: 'Ship UI' }, { kind: 'human', ...user });
    await settle();

    const wfMsg = await chat.postAgent(
      ws,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        thread: root.id,
        text: 'Plan:',
        leadWorkflow: {
          title: 'UI',
          stage: 'plan',
          workflowMode: 'strict',
          plan: {
            steps: full([
              { title: 'Build UI', worker: 'Codex' },
              { title: 'QA check', worker: 'Verifier' },
            ]),
          },
        },
      }
    );
    await chat.respondLeadWorkflow(ws, user, {
      channel: 'general',
      messageId: wfMsg.id,
      action: 'approve',
    });

    const origin = { workspace: ws.id, channel: 'general', thread: root.id };

    // Checking off step-1 before delegating to Codex is blocked
    await expect(
      chat.editAgentMessage(
        ws,
        { id: 'lead', name: 'Architect' },
        { channel: 'general', messageId: wfMsg.id, checklistDone: ['step-1'] }
      )
    ).rejects.toThrow(/\[MISSING_DELEGATION\]/);

    const { task } = await delegate(
      {
        from: 'lead',
        to: 'coder',
        title: 'Completely different task title',
        brief: 'Build UI component',
        planStepId: 'step-1',
        scope: 'src/ui.js',
        acceptanceCriteria: 'Renders cleanly',
        origin,
        caseName: ws.caseName,
      },
      deps
    );

    // Task is running -> checklist_done blocked
    await expect(
      chat.editAgentMessage(
        ws,
        { id: 'lead', name: 'Architect' },
        { channel: 'general', messageId: wfMsg.id, checklistDone: ['step-1'] }
      )
    ).rejects.toThrow(/\[UNVERIFIED_CHECKLIST\]/);

    // Task moves to review -> still blocked until accept_task
    await applyTaskEvent(task.id, {
      type: 'result',
      needsReview: true,
      result: { status: 'done', summary: 'Built UI', files: ['src/ui.js'], evidence: ['5 passed'] },
      now: clock + 1000,
    });
    await expect(
      chat.editAgentMessage(
        ws,
        { id: 'lead', name: 'Architect' },
        { channel: 'general', messageId: wfMsg.id, checklistDone: ['step-1'] }
      )
    ).rejects.toThrow(/\[UNVERIFIED_CHECKLIST\]/);

    // Accept task -> state becomes done -> checklist_done succeeds
    const doneTask = await applyTaskEvent(task.id, { type: 'accept', by: 'lead', now: clock + 2000 });
    const checked = await chat.editAgentMessage(
      ws,
      { id: 'lead', name: 'Architect' },
      { channel: 'general', messageId: wfMsg.id, checklistDone: ['step-1'] }
    );
    expect(checked.leadWorkflow?.tasks?.[0].status).toBe('done');

    // GoalSummary matches by planStepId even though task.title !== step label
    const threadMsgs = await readThread(ws.id, 'general', root.id);
    const summary = buildThreadGoalSummary({
      threadMsgs,
      tasks: [doneTask],
      totalTokens: 1200,
      agentsById: new Map([
        ['lead', { name: 'Architect', role: 'Lead' }],
        ['coder', { name: 'Codex', role: 'Builder' }],
      ]),
    });
    expect(summary.checklist[0].agent).toBe('Codex');
    expect(summary.checklist[0].evidence).toEqual(['5 passed']);
  });

  it('enforces web research egress policy, HTML-to-text conversion, and per-session query budget', async () => {
    await expect(webFetchMarkdown('http://127.0.0.1:8080/secret')).rejects.toThrow(/egress policy/i);
    await expect(webFetchMarkdown('http://169.254.169.254/latest/meta-data')).rejects.toThrow(/egress policy/i);

    const mockFetch = (async () =>
      new Response(
        '<html><head><title>Docs</title><script>bad()</script></head><body><h1>API v2</h1><p>Hello &amp; world</p></body></html>',
        {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }
      )) as unknown as typeof fetch;

    const fetched = await webFetchMarkdown('https://example.com/docs', { fetchFn: mockFetch });
    expect(fetched.title).toBe('Docs');
    expect(fetched.content).toContain('API v2');
    expect(fetched.content).toContain('Hello & world');
    expect(fetched.content).not.toContain('bad()');

    const ddgHtml =
      '<a class="result__a" href="https://example.com/a">Result A</a><a class="result__snippet">Snippet A</a>';
    const searchFetch = (async () => new Response(ddgHtml, { status: 200 })) as unknown as typeof fetch;

    const s1 = await webSearch('conclavehub', { sessionKey: 'sess-1', maxQueries: 2, fetchFn: searchFetch });
    expect(s1.remainingBudget).toBe(1);
    expect(s1.results[0].url).toBe('https://example.com/a');
    await webSearch('conclavehub 2', { sessionKey: 'sess-1', maxQueries: 2, fetchFn: searchFetch });
    await expect(
      webSearch('conclavehub 3', { sessionKey: 'sess-1', maxQueries: 2, fetchFn: searchFetch })
    ).rejects.toThrow(/\[RESEARCH_BUDGET_EXCEEDED\]/);
  });

  it('enforces Citation Gate on researching->plan and injects Verified Research Notes into delegated briefs', async () => {
    const chat = makeChatService();
    const deps = makeDelegationDeps();
    const user = { id: 'boss', name: 'Boss' };
    const root = await chat.postHuman(ws, { channel: 'general', text: 'Use Stripe v17' }, { kind: 'human', ...user });
    await settle();

    const wfMsg = await chat.postAgent(
      ws,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        thread: root.id,
        text: 'Researching Stripe API...',
        leadWorkflow: {
          title: 'Stripe v17',
          stage: 'researching',
          workflowMode: 'strict',
        },
      }
    );

    // Proposing plan from researching without citations is blocked
    await expect(
      chat.editAgentMessage(
        ws,
        { id: 'lead', name: 'Architect' },
        {
          channel: 'general',
          messageId: wfMsg.id,
          leadWorkflow: {
            title: 'Stripe v17',
            stage: 'plan',
            workflowMode: 'strict',
            plan: { steps: full([{ title: 'Integrate Stripe', worker: 'Codex' }]) },
          },
        }
      )
    ).rejects.toThrow(/\[MISSING_RESEARCH_CITATION\]/);

    // With verified researchNotes, plan succeeds
    const planned = await chat.editAgentMessage(
      ws,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        messageId: wfMsg.id,
        leadWorkflow: {
          title: 'Stripe v17',
          stage: 'plan',
          workflowMode: 'strict',
          researchNotes: [{ source: 'https://docs.stripe.com/api', summary: 'Use paymentIntents.create' }],
          plan: { steps: full([{ title: 'Integrate Stripe', worker: 'Codex' }]) },
        },
      }
    );
    await chat.respondLeadWorkflow(ws, user, { channel: 'general', messageId: planned.id, action: 'approve' });

    const { task } = await delegate(
      {
        from: 'lead',
        to: 'coder',
        title: 'Integrate Stripe',
        brief: 'Add checkout endpoint',
        planStepId: 'step-1',
        scope: 'src/billing.ts',
        acceptanceCriteria: 'Checkout test passes',
        origin: { workspace: ws.id, channel: 'general', thread: root.id },
        caseName: ws.caseName,
      },
      deps
    );
    expect(task.brief).toContain('[Verified Research Notes]');
    expect(task.brief).toContain('https://docs.stripe.com/api');
  });

  it('Turn-End Watchdog nudges on execution_stall & review_stall, caps at maxWatchdogNudges, and escalates once', async () => {
    const chat = makeChatService();
    const deps = makeDelegationDeps();
    const user = { id: 'boss', name: 'Boss' };
    const root = await chat.postHuman(ws, { channel: 'general', text: 'Run watchdog' }, { kind: 'human', ...user });
    await settle();

    const wfMsg = await chat.postAgent(
      ws,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        thread: root.id,
        text: 'Plan:',
        leadWorkflow: {
          title: 'Watchdog Test',
          stage: 'plan',
          workflowMode: 'strict',
          plan: { steps: full([{ title: 'Implement X', worker: 'Codex' }]) },
        },
      }
    );
    await chat.respondLeadWorkflow(ws, user, { channel: 'general', messageId: wfMsg.id, action: 'approve' });
    await settle();
    prompts.length = 0;

    // 0. A Lead that asked the user something waits for them; it is neither reminded nor replaced.
    const at = { workspaceId: ws.id, channel: 'general', thread: root.id };
    const ask = () =>
      createDecision({ ...at, sessionId: 's', agentId: 'lead', agentName: 'A', question: 'Which one?' });
    const asked = await ask();
    expect(await chat.checkLeadWatchdog(ws, 'general', root.id)).toEqual({ action: 'none' });
    // A reply in the thread is the answer: the waiting call returns it, so it is not typed in as well.
    noteAsking(asked);
    const boss = { kind: 'human' as const, ...user };
    await chat.postHuman(ws, { channel: 'general', thread: root.id, text: 'The blue one' }, boss);
    await settle();
    expect(await getDecision(asked.id)).toMatchObject({ status: 'answered', answer: 'The blue one' });
    expect(prompts).toHaveLength(0);
    // It stopped waiting long ago: then the reply reaches it as a message.
    const late = await ask();
    await chat.postHuman(ws, { channel: 'general', thread: root.id, text: 'The red one' }, boss);
    await settle();
    expect((await getDecision(late.id))?.status).toBe('answered');
    expect(prompts.map((p) => p.prompt).join()).toContain('The red one');
    prompts.length = 0;

    // Asked in a plain post: it waits just the same, until somebody writes after it.
    const lead = { id: 'lead', name: 'Architect' };
    await chat.postAgent(ws, lead, { channel: 'general', thread: root.id, text: 'Red or blue, **which one?**' });
    expect(await chat.checkLeadWatchdog(ws, 'general', root.id)).toEqual({ action: 'none' });
    await chat.postAgent(ws, lead, { channel: 'general', thread: root.id, text: 'I take red.' });

    // 1. Execution stall: 2 nudges, 3rd escalates, 4th is no-op
    const r1 = await chat.checkLeadWatchdog(ws, 'general', root.id);
    // The first reminder is still undelivered: not a second stall.
    expect(await chat.checkLeadWatchdog(ws, 'general', root.id)).toEqual({ action: 'none' });
    await settle();
    const r2 = await chat.checkLeadWatchdog(ws, 'general', root.id);
    await settle();
    const r3 = await chat.checkLeadWatchdog(ws, 'general', root.id);
    const r4 = await chat.checkLeadWatchdog(ws, 'general', root.id);
    await settle();

    expect(r1).toEqual({ action: 'nudged', kind: 'execution_stall' });
    expect(r2).toEqual({ action: 'nudged', kind: 'execution_stall' });
    expect(r3).toEqual({ action: 'escalated', kind: 'execution_stall' });
    expect(r4).toEqual({ action: 'none' });

    const threadAfterEscalate = await readThread(ws.id, 'general', root.id);
    expect(
      threadAfterEscalate.some(
        (m) => m.author.kind === 'system' && m.text.includes('stopped before the work was finished')
      )
    ).toBe(true);

    // 2. Review stall when a worker task is waiting in review
    const { task } = await delegate(
      {
        from: 'lead',
        to: 'coder',
        title: 'Implement X',
        brief: 'Build X',
        planStepId: 'step-1',
        scope: 'src/x.ts',
        acceptanceCriteria: 'X works',
        origin: { workspace: ws.id, channel: 'general', thread: root.id },
        caseName: ws.caseName,
      },
      deps
    );
    await applyTaskEvent(task.id, {
      type: 'result',
      needsReview: true,
      result: { status: 'done', summary: 'Done', files: ['src/x.ts'], evidence: ['ok'] },
      now: clock + 1000,
    });
    const rev1 = await chat.checkLeadWatchdog(ws, 'general', root.id);
    expect(rev1).toEqual({ action: 'nudged', kind: 'review_stall' });
  });

  it('Final Integration Gate blocks unmerged worktrees and failing main verify, then passes', async () => {
    const agents = await listAgents();
    const deps = makeDelegationDeps();
    const origin = { workspace: ws.id, channel: 'general', thread: 'm-root' };

    const tCoder = await delegate(
      {
        from: 'lead',
        to: 'coder',
        title: 'Build feature',
        brief: 'Code it',
        worktree: true,
        origin,
        caseName: ws.caseName,
      },
      deps
    );
    const doneCoder = await applyTaskEvent(tCoder.task.id, {
      type: 'result',
      result: { status: 'done', summary: 'Coded', files: ['src/a.ts'], evidence: [] },
      now: clock + 500,
    });
    const coderWithWt = { ...doneCoder, worktreePath: '/tmp/wt-coder-1' };

    // 1. Unmerged worktree blocks completion
    const g1 = await runFinalIntegrationGate({
      ws,
      threadTasks: [coderWithWt],
      agents,
      listWorktreesFn: async () => [{ path: '/tmp/wt-coder-1', name: 'wt-coder-1' }],
      verifyMainFn: async () => ({ ok: true, command: 'npm test', exitCode: 0, outputTail: 'ok', durationMs: 10 }),
    });
    expect(g1).toMatchObject({ ok: false, code: 'UNMERGED_WORKTREES' });

    // The server merges finished work that was left behind; only a clash is reported.
    let left = [{ path: '/tmp/wt-coder-1', name: 'wt-coder-1' }];
    const gateWith = (mergeWorktree: () => Promise<void>) =>
      runFinalIntegrationGate({
        ws,
        threadTasks: [coderWithWt],
        listWorktreesFn: async () => left,
        mergeWorktree,
        checkDirtyMainFn: async () => [],
        verifyMainFn: async () => null,
      });
    expect(await gateWith(() => Promise.reject(new Error('conflict in a.ts')))).toMatchObject({
      code: 'UNMERGED_WORKTREES',
      reason: expect.stringContaining('Git said: conflict in a.ts'),
    });
    expect(await gateWith(async () => void (left = []))).toEqual({ ok: true });

    // 2. Everything is merged, but main-branch verify fails
    const tQa = await delegate(
      {
        from: 'lead',
        to: 'qa',
        title: 'QA verify',
        brief: 'Verify feature',
        dependsOn: [doneCoder.id],
        origin,
        caseName: ws.caseName,
      },
      deps
    );
    const doneQa = await applyTaskEvent(tQa.task.id, {
      type: 'result',
      result: { status: 'done', summary: 'QA passed', files: [], evidence: ['10 passed'] },
      now: clock + 1000,
    });

    const g2 = await runFinalIntegrationGate({
      ws,
      threadTasks: [coderWithWt, doneQa],
      agents,
      listWorktreesFn: async () => [],
      verifyMainFn: async () => ({
        ok: false,
        command: 'npm test',
        exitCode: 1,
        outputTail: '1 failed',
        durationMs: 10,
      }),
    });
    expect(g2).toMatchObject({ ok: false, code: 'MAIN_VERIFY_FAILED' });

    // 3. All pass
    const g3 = await runFinalIntegrationGate({
      ws,
      threadTasks: [coderWithWt, doneQa],
      agents,
      listWorktreesFn: async () => [],
      verifyMainFn: async () => ({ ok: true, command: 'npm test', exitCode: 0, outputTail: 'ok', durationMs: 10 }),
    });
    expect(g3).toEqual({ ok: true });
  });

  it('enforces state-scoped tool surface and injects <sop-stage> banner into Lead deliveryPrompt', () => {
    expect(isToolAllowedInStage('delegate_task', 'clarify')).toBe(false);
    expect(isToolAllowedInStage('delegate_task', 'plan')).toBe(false);
    expect(isToolAllowedInStage('delegate_task', 'goal')).toBe(true);
    expect(isToolAllowedInStage('lead_propose_plan', 'intake', 'fast')).toBe(true);

    const msg = {
      id: 'm-1',
      ts: clock,
      channel: 'general',
      author: { kind: 'human' as const, id: 'boss', name: 'Boss' },
      text: 'Proceed with step 1',
    };
    const prompt = deliveryPrompt(ws, msg, 'Boss', {
      isLead: true,
      workflow: { title: 'Feature', stage: 'goal', workflowMode: 'strict' },
    });
    expect(prompt).toContain('<sop-stage stage="goal" mode="strict">');
    expect(prompt).toContain('delegate_task');
  });

  it('Strict Coordinator Mode blocks dirty main-branch edits unless leadMayCode is enabled', async () => {
    const nonQaAgents = (await listAgents()).filter((a) => a.id !== 'qa');
    const gDirty = await runFinalIntegrationGate({
      ws,
      threadTasks: [],
      agents: nonQaAgents,
      checkDirtyMainFn: async () => ['M src/app.ts'],
      verifyMainFn: async () => null,
    });
    expect(gDirty).toMatchObject({ ok: false, code: 'LEAD_DIRECT_CODE_EDIT' });

    const gOverride = await runFinalIntegrationGate({
      ws: { ...ws, leadMayCode: true },
      threadTasks: [],
      agents: nonQaAgents,
      checkDirtyMainFn: async () => ['M src/app.ts'],
      verifyMainFn: async () => null,
    });
    expect(gOverride).toEqual({ ok: true });
  });

  it('gives the model that takes over from a silent Lead time to start, and its own reminders', async () => {
    const stopped: string[] = [];
    const chat = makeChatService({
      whySilent: () => ({ kind: 'unknown', reason: 'x', modelScoped: true }),
      bench: async () => {},
      stopSession: async (id) => void stopped.push(id),
    });
    const root = await chat.postHuman(ws, { channel: 'general', text: 'Go' }, { kind: 'human', id: 'boss', name: 'B' });
    await settle();
    const leadWorkflow = {
      title: 'T',
      stage: 'plan' as const,
      workflowMode: 'strict' as const,
      plan: { steps: full([{ title: 'Implement X', worker: 'Codex' }]) },
    };
    const card = await chat.postAgent(
      ws,
      { id: 'lead', name: 'Architect' },
      { channel: 'general', thread: root.id, text: 'Plan:', leadWorkflow }
    );
    const user = { id: 'boss', name: 'B' };
    await chat.respondLeadWorkflow(ws, user, { channel: 'general', messageId: card.id, action: 'approve' });
    await settle();
    const look = async () => {
      const r = await chat.checkLeadWatchdog(ws, 'general', root.id);
      await settle();
      return r.action;
    };
    expect([await look(), await look()]).toEqual(['nudged', 'nudged']);
    expect(stopped).toHaveLength(0);
    expect(await look()).toBe('nudged');
    expect(stopped).toHaveLength(1);
    expect(await look()).toBe('none'); // it has only just started
    clock += 121_000;
    expect([await look(), await look()]).toEqual(['nudged', 'nudged']);
    expect(stopped).toHaveLength(1);
  });

  it('records structured SOP Compliance Telemetry on FSM, delegation, and watchdog violations', async () => {
    const chat = makeChatService();
    const deps = makeDelegationDeps();
    const user = { id: 'boss', name: 'Boss' };
    const root = await chat.postHuman(ws, { channel: 'general', text: 'Telemetry check' }, { kind: 'human', ...user });
    await settle();

    const wfMsg = await chat.postAgent(
      ws,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        thread: root.id,
        text: 'Clarify:',
        leadWorkflow: { title: 'Telemetry', stage: 'clarify', workflowMode: 'strict' },
      }
    );

    // 1. WRONG_STAGE
    await expect(
      chat.editAgentMessage(
        ws,
        { id: 'lead', name: 'Architect' },
        {
          channel: 'general',
          messageId: wfMsg.id,
          leadWorkflow: { title: 'Telemetry', stage: 'goal', workflowMode: 'strict' },
        }
      )
    ).rejects.toThrow(/\[WRONG_STAGE\]/);

    // 2. DELEGATION_BEFORE_APPROVAL
    await expect(
      delegate(
        {
          from: 'lead',
          to: 'coder',
          title: 'Early',
          brief: 'Early',
          origin: { workspace: ws.id, channel: 'general', thread: root.id },
          caseName: ws.caseName,
        },
        deps
      )
    ).rejects.toThrow(/\[DELEGATION_BEFORE_APPROVAL\]/);

    // 3. PREMATURE_IDLE via watchdog
    await chat.editAgentMessage(
      ws,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        messageId: wfMsg.id,
        leadWorkflow: {
          title: 'Telemetry',
          stage: 'plan',
          workflowMode: 'strict',
          plan: { steps: full([{ title: 'Do work', worker: 'Codex' }]) },
        },
      }
    );
    await chat.respondLeadWorkflow(ws, user, { channel: 'general', messageId: wfMsg.id, action: 'approve' });
    await chat.checkLeadWatchdog(ws, 'general', root.id);

    const report = getSopTelemetry({ workspaceId: ws.id });
    expect(report.total).toBeGreaterThanOrEqual(3);
    expect(report.byCode.WRONG_STAGE).toBe(1);
    expect(report.byCode.DELEGATION_BEFORE_APPROVAL).toBe(1);
    expect(report.byCode.PREMATURE_IDLE).toBe(1);
  });

  it('blocks postAgent duplicate leadWorkflow and direct goal/verifying/completed stage posts', async () => {
    const chat = makeChatService();
    const user = { id: 'boss', name: 'Boss' };
    const root = await chat.postHuman(ws, { channel: 'general', text: 'Bypass test' }, { kind: 'human', ...user });

    // 1. Direct stage: 'goal' via postAgent is blocked
    await expect(
      chat.postAgent(
        ws,
        { id: 'lead', name: 'Architect' },
        {
          channel: 'general',
          thread: root.id,
          text: 'Skipping straight to goal',
          leadWorkflow: { title: 'Bypass', stage: 'goal', workflowMode: 'strict' },
        }
      )
    ).rejects.toThrow(/\[WRONG_STAGE\]/);

    // 2. Post valid clarify card, then try posting a second leadWorkflow in the same thread
    await chat.postAgent(
      ws,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        thread: root.id,
        text: 'Clarify:',
        leadWorkflow: { title: 'Bypass', stage: 'clarify', workflowMode: 'strict' },
      }
    );

    await expect(
      chat.postAgent(
        ws,
        { id: 'lead', name: 'Architect' },
        {
          channel: 'general',
          thread: root.id,
          text: 'Overwrite with plan',
          leadWorkflow: {
            title: 'Bypass',
            stage: 'plan',
            workflowMode: 'strict',
            plan: { steps: full([{ title: 'Step 1', worker: 'Codex' }]) },
          },
        }
      )
    ).rejects.toThrow(/\[WORKFLOW_ALREADY_EXISTS\]/);
  });

  it('closes completed checklist bypass and validates plan.steps[].worker in strict mode', async () => {
    const chat = makeChatService();
    const deps = makeDelegationDeps();
    const user = { id: 'boss', name: 'Boss' };
    const root = await chat.postHuman(
      ws,
      { channel: 'general', text: 'Strict worker & complete' },
      { kind: 'human', ...user }
    );

    const wfMsg = await chat.postAgent(
      ws,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        thread: root.id,
        text: 'Clarify:',
        leadWorkflow: { title: 'StrictTest', stage: 'clarify', workflowMode: 'strict' },
      }
    );

    // 1. Unknown worker in plan.steps is rejected
    await expect(
      chat.editAgentMessage(
        ws,
        { id: 'lead', name: 'Architect' },
        {
          channel: 'general',
          messageId: wfMsg.id,
          leadWorkflow: {
            title: 'StrictTest',
            stage: 'plan',
            workflowMode: 'strict',
            plan: { steps: full([{ title: 'Do work', worker: 'ImaginaryAgent' }]) },
          },
        }
      )
    ).rejects.toThrow(/\[INVALID_PLAN_WORKER\]/);

    // 2. Valid workers pass plan -> approve
    await chat.editAgentMessage(
      ws,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        messageId: wfMsg.id,
        leadWorkflow: {
          title: 'StrictTest',
          stage: 'plan',
          workflowMode: 'strict',
          plan: {
            steps: full([
              { title: 'Code it', worker: 'Codex' },
              { title: 'QA it', worker: 'Verifier' },
            ]),
          },
        },
      }
    );
    await chat.respondLeadWorkflow(ws, user, { channel: 'general', messageId: wfMsg.id, action: 'approve' });

    // 3. Passing fake tasks: [{ status: 'done' }] to completed cannot bypass existing pending tasks
    await expect(
      chat.editAgentMessage(
        ws,
        { id: 'lead', name: 'Architect' },
        {
          channel: 'general',
          messageId: wfMsg.id,
          leadWorkflow: {
            title: 'StrictTest',
            stage: 'completed',
            workflowMode: 'strict',
            tasks: [
              { id: 'step-1', label: 'Codex — Code it', status: 'done' },
              { id: 'step-2', label: 'Verifier — QA it', status: 'done' },
            ],
          },
        }
      )
    ).rejects.toThrow(/\[WRONG_STAGE\]/);

    // 4. Complete real delegated tasks + checklist_done, then completeWorkflow: true passes
    const origin = { workspace: ws.id, channel: 'general', thread: root.id };
    const t1 = await delegate(
      {
        from: 'lead',
        to: 'coder',
        title: 'Code it',
        brief: 'Implement',
        planStepId: 'step-1',
        scope: 'src/a.ts',
        acceptanceCriteria: 'Builds',
        origin,
        caseName: ws.caseName,
      },
      deps
    );
    await applyTaskEvent(t1.task.id, {
      type: 'result',
      result: { status: 'done', summary: 'Done', files: ['src/a.ts'], evidence: ['ok'] },
      now: clock + 100,
    });
    const t2 = await delegate(
      {
        from: 'lead',
        to: 'qa',
        title: 'QA it',
        brief: 'Verify',
        planStepId: 'step-2',
        scope: 'test/a.test.ts',
        acceptanceCriteria: 'Passes',
        dependsOn: [t1.task.id],
        origin,
        caseName: ws.caseName,
      },
      deps
    );
    await applyTaskEvent(t2.task.id, {
      type: 'result',
      result: { status: 'done', summary: 'QA ok', files: [], evidence: ['5 passed'] },
      now: clock + 200,
    });

    await chat.editAgentMessage(
      ws,
      { id: 'lead', name: 'Architect' },
      { channel: 'general', messageId: wfMsg.id, checklistDone: ['step-1', 'step-2'] }
    );

    const closed = await chat.editAgentMessage(
      ws,
      { id: 'lead', name: 'Architect' },
      { channel: 'general', messageId: wfMsg.id, completeWorkflow: true, text: 'All verified and shipped.' }
    );
    expect(closed.leadWorkflow?.stage).toBe('completed');
  });

  it('detects intake_stall when Lead replies with plain text to a non-trivial request without lead_clarify', async () => {
    const chat = makeChatService();
    const user = { id: 'boss', name: 'Boss' };
    const root = await chat.postHuman(
      ws,
      {
        channel: 'general',
        text: 'Please build a complete OAuth2 authentication service with refresh tokens and tests.',
      },
      { kind: 'human', ...user }
    );
    await settle();

    await chat.postAgent(
      ws,
      { id: 'lead', name: 'Architect' },
      { channel: 'general', thread: root.id, text: 'Sure, I will start working on that right away.' }
    );

    const res = await chat.checkLeadWatchdog(ws, 'general', root.id);
    expect(res).toEqual({ action: 'nudged', kind: 'intake_stall' });
  });

  it('startResearch enters researching with requireCitations=true and blocks un-cited plan', async () => {
    const chat = makeChatService();
    const user = { id: 'boss', name: 'Boss' };
    const root = await chat.postHuman(ws, { channel: 'general', text: 'Research SDK' }, { kind: 'human', ...user });

    const wfMsg = await chat.postAgent(
      ws,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        thread: root.id,
        text: 'Clarify:',
        leadWorkflow: { title: 'SDK', stage: 'clarify', workflowMode: 'strict' },
      }
    );

    const resMsg = await chat.editAgentMessage(
      ws,
      { id: 'lead', name: 'Architect' },
      { channel: 'general', messageId: wfMsg.id, startResearch: true }
    );
    expect(resMsg.leadWorkflow?.stage).toBe('researching');
    expect(resMsg.leadWorkflow?.requireCitations).toBe(true);

    await expect(
      chat.editAgentMessage(
        ws,
        { id: 'lead', name: 'Architect' },
        {
          channel: 'general',
          messageId: wfMsg.id,
          leadWorkflow: {
            title: 'SDK',
            stage: 'plan',
            workflowMode: 'strict',
            plan: { steps: full([{ title: 'Use SDK', worker: 'Codex' }]) },
          },
        }
      )
    ).rejects.toThrow(/\[MISSING_RESEARCH_CITATION\]/);
  });

  it('rejects shallow Round 1 team planning replies and accepts pass or substantive proposals', async () => {
    const chat = makeChatService();
    const user = { id: 'boss', name: 'Boss' };
    const root = await chat.postHuman(ws, { channel: 'general', text: 'Discuss API' }, { kind: 'human', ...user });
    const wfMsg = await chat.postAgent(
      ws,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        thread: root.id,
        text: 'Clarify:',
        leadWorkflow: { title: 'API', stage: 'clarify', workflowMode: 'strict' },
      }
    );

    const planning = await chat.startTeamPlanning(
      ws,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        thread: root.id,
        messageId: wfMsg.id,
        title: 'API',
        goalContext: 'Need REST endpoints',
      }
    );
    await settle();

    const d = chat.discussion({ workspace: ws.id, channel: DISCUSSION_CHANNEL, thread: planning.planningThread })!;
    const turnId = discussionTurnId(d);
    const speakerId = d.current!;
    const speakerName = speakerId === 'coder' ? 'Codex' : speakerId === 'qa' ? 'Verifier' : 'Architect';

    // Shallow reply in Round 1 is rejected
    await expect(
      chat.postAgent(
        ws,
        { id: speakerId, name: speakerName },
        { channel: DISCUSSION_CHANNEL, thread: planning.planningThread, text: 'setuju', discussionTurn: turnId }
      )
    ).rejects.toThrow(/\[SHALLOW_DISCUSSION_REPLY\]/);

    // Substantive proposal succeeds
    await chat.postAgent(
      ws,
      { id: speakerId, name: speakerName },
      {
        channel: DISCUSSION_CHANNEL,
        thread: planning.planningThread,
        text: 'owned_files: src/routes.ts; approach: add POST /api/items with Zod validation; risks: rate limit.',
        discussionTurn: turnId,
      }
    );
  });

  it('startBlockerHuddle opens a bounded 1-2 round #agent-discussion thread with specified workers', async () => {
    const chat = makeChatService();
    const user = { id: 'boss', name: 'Boss' };
    const root = await chat.postHuman(ws, { channel: 'general', text: 'Blocker' }, { kind: 'human', ...user });

    const huddle = await chat.startBlockerHuddle(
      ws,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        thread: root.id,
        topic: 'Schema mismatch between API and UI',
        workers: ['coder'],
        rounds: 2,
      }
    );
    expect(huddle.huddleChannel).toBe(DISCUSSION_CHANNEL);
    expect(huddle.participants).toEqual(['coder', 'lead']);
    expect(huddle.maxRounds).toBe(2);
  });
});
