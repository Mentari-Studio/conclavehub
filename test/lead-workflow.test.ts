/** End-to-end tests for Lead Delegation Workflow (Clarify -> Plan -> Locked Checklist) & Agent edit_message. */
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs/promises';
import Fastify from 'fastify';
import { agentsRoot, createAgent, recordAgentSession } from '../src/agents/agent-store.js';
import { createWorkspace, DISCUSSION_CHANNEL, type Workspace } from '../src/agents/workspace-store.js';
import { readChannel, readThread } from '../src/agents/chat-store.js';
import { applyTaskEvent, createTask } from '../src/agents/task-store.js';
import { approvalInbox } from '../src/web/approval-inbox.js';
import { registerChatRoutes } from '../src/web/routes/chat-routes.js';
import {
  buildThreadGoalSummary,
  createChatService,
  formatTypingText,
  formatWorkerPromptForLead,
  type ChatDeps,
  type ChatTypingEvent,
} from '../src/web/chat-service.js';
import { full } from './utils/full-plan.js';
import { resetConclaveHubDbForTests } from '../src/agents/conclavehub-db.js';
import type { UsageReading } from '../src/agents/usage-monitor.js';

let ws: Workspace;
let prompts: Array<{ agent: string; prompt: string }>;
let broadcasts: number;
let typingEvents: ChatTypingEvent[];
let clock: number;

function makeService(overrides: Partial<ChatDeps> = {}) {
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
    broadcast: () => {
      broadcasts++;
    },
    broadcastTyping: (e) => {
      typingEvents.push(e);
    },
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    ...overrides,
  };
  return createChatService(deps);
}

const settle = () => new Promise((r) => setTimeout(r, 25));

beforeEach(async () => {
  await fs.rm(agentsRoot(), { recursive: true, force: true });
  resetConclaveHubDbForTests();
  await createAgent({ id: 'lead', name: 'Architect', role: 'Lead Architect' });
  await createAgent({ id: 'coder', name: 'Codex', role: 'Builder' });
  ws = await createWorkspace({
    id: 'ws-lw',
    name: 'Test WS',
    caseName: 'test-case',
    agents: ['lead', 'coder'],
    lead: 'lead',
  });
  prompts = [];
  broadcasts = 0;
  typingEvents = [];
  clock = 1_700_000_000_000;
});

describe('Lead Delegation Workflow & Agent edit_message', () => {
  it('runs Clarify -> User Answer -> Lead Plan -> User Approve -> Locked Checklist -> Lead Cross-Off', async () => {
    const chat = makeService();
    const user = { id: 'boss', name: 'Boss' };

    // 1. User starts a thread in #general
    const root = await chat.postHuman(
      ws,
      { channel: 'general', text: 'Add rate limiting' },
      { kind: 'human', ...user }
    );
    await settle();
    prompts.length = 0;

    // 2. Lead posts Clarify wizard in the thread
    clock += 1000;
    const wfMsg = await chat.postAgent(
      ws,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        thread: root.id,
        text: 'Confirm 1 question before planning:',
        leadWorkflow: {
          title: 'Auth Rate Limiting',
          stage: 'clarify',
          questions: [
            {
              id: 'q1',
              question: 'Max failed logins per IP?',
              options: [{ value: '10 per 15m' }, { value: '5 per 15m' }],
              recommended: ['10 per 15m'],
            },
          ],
        },
      }
    );

    // Channel readChannel exposes threadWorkflow on the root message for LiveCard
    const ch1 = await readChannel(ws.id, 'general');
    expect(ch1.messages[0].threadWorkflow?.workflow.stage).toBe('clarify');

    // 3. User answers Clarify -> transitions to thinking & wakes Lead
    clock += 2000;
    const afterAnswer = await chat.respondLeadWorkflow(ws, user, {
      channel: 'general',
      messageId: wfMsg.id,
      action: 'answer',
      answers: { q1: { selected: ['10 per 15m'], other: '' } },
    });
    await settle();
    expect(afterAnswer.leadWorkflow?.stage).toBe('thinking');
    expect(prompts.some((p) => p.prompt.includes('lead_propose_plan'))).toBe(true);

    // 4. Lead edits its own message to propose Plan
    clock += 3000;
    const afterPlan = await chat.editAgentMessage(
      ws,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        messageId: wfMsg.id,
        text: 'Plan ready for approval:',
        // Exactly what the lead_propose_plan tool sends: no questions, no answers.
        leadWorkflow: {
          title: 'Auth Rate Limiting',
          stage: 'plan',
          plan: {
            subtitle: '2 steps',
            steps: full([
              { title: 'Add sliding-window middleware', worker: 'Codex' },
              { title: 'Run burst tests', worker: 'Codex' },
            ]),
          },
        },
      }
    );
    expect(afterPlan.leadWorkflow?.stage).toBe('plan');
    expect(afterPlan.editedAt).toBe(clock);
    expect(afterPlan.leadWorkflow?.answers?.q1.selected).toEqual(['10 per 15m']);

    // 4b. User changes an answer after seeing the plan: the Lead reads the new one, then plans again
    prompts.length = 0;
    await chat.respondLeadWorkflow(ws, user, { channel: 'general', messageId: wfMsg.id, action: 'revise' });
    await chat.respondLeadWorkflow(ws, user, {
      channel: 'general',
      messageId: wfMsg.id,
      action: 'answer',
      answers: { q1: { selected: ['5 per 15m'], other: 'Also lock the account' } },
    });
    await settle();
    expect(prompts.map((p) => p.prompt).join()).toContain('5 per 15m, Also lock the account');
    await chat.editAgentMessage(
      ws,
      { id: 'lead', name: 'Architect' },
      { channel: 'general', messageId: wfMsg.id, leadWorkflow: { ...afterPlan.leadWorkflow!, questions: undefined } }
    );

    // 5. User approves Plan -> locks into Goal checklist & wakes Lead
    prompts.length = 0;
    clock += 4000;
    const afterApprove = await chat.respondLeadWorkflow(ws, user, {
      channel: 'general',
      messageId: wfMsg.id,
      action: 'approve',
    });
    await settle();
    expect(afterApprove.leadWorkflow?.stage).toBe('goal');
    expect(afterApprove.leadWorkflow?.tasks).toHaveLength(2);
    expect(prompts.some((p) => p.prompt.includes('APPROVED your plan'))).toBe(true);

    // 6. User cannot revise or re-approve once locked
    await expect(
      chat.respondLeadWorkflow(ws, user, { channel: 'general', messageId: wfMsg.id, action: 'revise' })
    ).rejects.toThrow(/locked/i);

    // 7. Another agent cannot edit Lead's checklist message
    await expect(
      chat.editAgentMessage(
        ws,
        { id: 'coder', name: 'Codex' },
        { channel: 'general', messageId: wfMsg.id, checklistDone: ['step-1'] }
      )
    ).rejects.toThrow(/own messages/i);

    // 8. Lead crosses off step-1 and step-2 via editAgentMessage
    clock += 60_000;
    const afterStep1 = await chat.editAgentMessage(
      ws,
      { id: 'lead', name: 'Architect' },
      { channel: 'general', messageId: wfMsg.id, checklistDone: ['step-1'] }
    );
    expect(afterStep1.leadWorkflow?.tasks?.[0].status).toBe('done');
    expect(afterStep1.leadWorkflow?.tasks?.[1].status).toBe('pending');
    expect(afterStep1.editedAt).toBe(clock);

    const thread = await readThread(ws.id, 'general', root.id);
    const saved = thread.find((m) => m.id === wfMsg.id);
    expect(saved?.leadWorkflow?.tasks?.[0].status).toBe('done');
    expect(broadcasts).toBeGreaterThanOrEqual(4);
  });

  it('creates #agent-discussion, runs startTeamPlanning with all workspace agents, and preserves planning link on plan', async () => {
    const chat = makeService();
    const user = { id: 'boss', name: 'Boss' };

    expect(ws.channels.some((c) => c.id === DISCUSSION_CHANNEL)).toBe(true);

    const root = await chat.postHuman(
      ws,
      { channel: 'general', text: 'Design new billing flow' },
      { kind: 'human', ...user }
    );
    await settle();

    const wfMsg = await chat.postAgent(
      ws,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        thread: root.id,
        text: 'Confirm billing scope:',
        leadWorkflow: {
          title: 'Billing Flow',
          stage: 'clarify',
          questions: [
            {
              id: 'q1',
              question: 'Supported currencies?',
              options: [{ value: 'USD & IDR' }, { value: 'USD only' }],
            },
          ],
        },
      }
    );

    const planning = await chat.startTeamPlanning(
      ws,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        thread: root.id,
        messageId: wfMsg.id,
        title: 'Billing Flow',
        goalContext: 'User wants USD & IDR support.',
        maxRounds: 3,
      }
    );
    await settle();

    expect(planning.planningChannel).toBe(DISCUSSION_CHANNEL);
    expect(planning.participants).toEqual(['coder', 'lead']);
    expect(planning.maxRounds).toBe(3);
    expect(planning.message.leadWorkflow?.stage).toBe('thinking');
    expect(planning.message.leadWorkflow?.planning).toMatchObject({
      channel: DISCUSSION_CHANNEL,
      thread: planning.planningThread,
      round: 1,
      maxRounds: 3,
      status: 'running',
    });

    const discChannel = await readChannel(ws.id, DISCUSSION_CHANNEL);
    expect(discChannel.messages.some((m) => m.id === planning.planningThread)).toBe(true);

    const chGeneral = await readChannel(ws.id, 'general');
    expect(chGeneral.messages[0].threadWorkflow?.workflow.planning?.thread).toBe(planning.planningThread);

    // When Lead compiles the plan via editAgentMessage, planning link is preserved with status: 'done'
    clock += 5000;
    const compiled = await chat.editAgentMessage(
      ws,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        messageId: wfMsg.id,
        text: 'Solid plan ready:',
        leadWorkflow: {
          title: 'Billing Flow',
          stage: 'plan',
          plan: {
            subtitle: 'Compiled from 2 rounds in #agent-discussion',
            steps: full([{ title: 'Add multi-currency adapter', worker: 'Codex' }]),
          },
        },
      }
    );
    expect(compiled.leadWorkflow?.planning?.thread).toBe(planning.planningThread);
    expect(compiled.leadWorkflow?.planning?.status).toBe('done');
  });

  it('supports toggle_auto_approve and auto-locks plan into goal when Lead proposes plan', async () => {
    const chat = makeService();
    const user = { id: 'boss', name: 'Boss' };

    const root = await chat.postHuman(
      ws,
      { channel: 'general', text: 'Ship webhook retries' },
      { kind: 'human', ...user }
    );
    await settle();
    prompts.length = 0;

    const wfMsg = await chat.postAgent(
      ws,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        thread: root.id,
        text: 'Clarify retry policy:',
        leadWorkflow: {
          title: 'Webhook Retries',
          stage: 'thinking',
          questions: [
            {
              id: 'q1',
              question: 'Max retries?',
              options: [{ value: '5x backoff' }, { value: '3x immediate' }],
            },
          ],
        },
      }
    );

    const toggled = await chat.respondLeadWorkflow(ws, user, {
      channel: 'general',
      messageId: wfMsg.id,
      action: 'toggle_auto_approve',
      autoApprove: true,
    });
    expect(toggled.leadWorkflow?.stage).toBe('thinking');
    expect(toggled.leadWorkflow?.autoApprove).toBe(true);
    expect(prompts).toHaveLength(0);

    clock += 2000;
    const proposed = await chat.editAgentMessage(
      ws,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        messageId: wfMsg.id,
        text: 'Plan ready and auto-approved:',
        leadWorkflow: {
          title: 'Webhook Retries',
          stage: 'plan',
          plan: {
            subtitle: '2 steps',
            steps: full([
              { title: 'Add exponential backoff', worker: 'Codex' },
              { title: 'Verify retry tests', worker: 'Codex' },
            ]),
          },
        },
      }
    );
    await settle();

    expect(proposed.leadWorkflow?.stage).toBe('goal');
    expect(proposed.leadWorkflow?.autoApprove).toBe(true);
    expect(proposed.leadWorkflow?.tasks).toHaveLength(2);
    expect(prompts.some((p) => p.prompt.includes('Auto-approve is enabled'))).toBe(true);

    await expect(
      chat.respondLeadWorkflow(ws, user, { channel: 'general', messageId: wfMsg.id, action: 'revise' })
    ).rejects.toThrow(/locked/i);
  });

  it.each(['manual', 'auto'])('reports the observed weekly quota change after %s approval', async (mode) => {
    const start = clock;
    const reset = start + 86_400_000;
    const reading = (source: string, remainingPct: number, at: number, resetsAt = reset): UsageReading => ({
      source,
      label: source,
      tier: 'subscription',
      at,
      windows: [{ id: 'sevenDay', label: 'Weekly', remainingPct, resetsAt }],
    });
    let readings = [reading('Codex', 84, start), reading('Claude Code', 20, start), reading('Stale', 60, start)];
    const chat = makeService({ weeklyQuotaReadings: () => readings, verifyFinalGate: async () => ({ ok: true }) });
    const user = { id: 'boss', name: 'Boss' };
    const lead = { id: 'lead', name: 'Architect' };
    const root = await chat.postHuman(
      ws,
      { channel: 'general', text: 'Check quota snapshots' },
      { kind: 'human', ...user }
    );
    await settle();
    const plan = {
      title: 'Check quota',
      stage: 'plan' as const,
      plan: { steps: full([{ title: 'Verify', worker: 'Codex' }]) },
    };
    const message = await chat.postAgent(ws, lead, {
      channel: 'general',
      thread: root.id,
      text: 'Quota workflow',
      leadWorkflow: mode === 'manual' ? plan : { ...plan, stage: 'thinking', autoApprove: true },
    });
    const edit = { channel: 'general', messageId: message.id };
    if (mode === 'manual') await chat.respondLeadWorkflow(ws, user, { ...edit, action: 'approve' });
    else await chat.editAgentMessage(ws, lead, { ...edit, leadWorkflow: plan });
    await chat.editAgentMessage(ws, lead, { ...edit, checklistDone: ['step-1'] });
    clock += 60_000;
    readings = [reading('Codex', 79.5, clock), reading('Claude Code', 95, clock, reset + 86_400_000), readings[2]];
    const complete = await chat.editAgentMessage(ws, lead, { ...edit, completeWorkflow: true });
    expect(complete.leadWorkflow?.stage).toBe('completed');
    readings = [reading('Codex', 70, clock + 1000)];

    const app = Fastify();
    registerChatRoutes(app, chat);
    try {
      const response = await app.inject(`/api/workspaces/${ws.id}/channels/general/threads/${root.id}/summary`);
      expect(response.statusCode).toBe(200);
      expect(response.json().data.weeklyQuota).toEqual([
        { source: 'Codex', label: 'Codex', beforePct: 84, afterPct: 79.5, usedPoints: 4.5 },
      ]);
    } finally {
      await app.close();
    }
  });

  it('aggregates Goal Summary detail payload (clarify answers, planning ref, checklist, files, breakdown)', async () => {
    const chat = makeService();
    const user = { id: 'boss', name: 'Boss' };

    const root = await chat.postHuman(
      ws,
      { channel: 'general', text: 'Build rate limiter' },
      { kind: 'human', ...user }
    );
    await settle();

    const wfMsg = await chat.postAgent(
      ws,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        thread: root.id,
        text: 'Plan:',
        leadWorkflow: {
          title: 'Auth Rate Limiter',
          stage: 'plan',
          questions: [
            {
              id: 'q1',
              question: 'Window limit?',
              options: [{ value: '10 per 15m' }],
            },
          ],
          answers: { q1: { selected: ['10 per 15m'], other: '' } },
          planning: {
            channel: DISCUSSION_CHANNEL,
            thread: 'm-plan-1',
            round: 2,
            maxRounds: 3,
            participants: ['coder', 'lead'],
            status: 'done',
          },
          tasks: [
            { id: 'step-1', label: 'Add sliding-window middleware', status: 'done' },
            { id: 'step-2', label: 'Burst & reset tests', status: 'done' },
          ],
        },
      }
    );
    await chat.respondLeadWorkflow(ws, user, { channel: 'general', messageId: wfMsg.id, action: 'approve' });

    clock += 120_000;
    await chat.postAgent(
      ws,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        thread: root.id,
        text: 'Shipped sliding-window limiter with 14 passing tests.',
      }
    );

    const threadMsgs = await readThread(ws.id, 'general', root.id);
    const summary = buildThreadGoalSummary({
      threadMsgs,
      tasks: [
        {
          id: 't-1',
          from: 'lead',
          to: 'coder',
          title: 'Add sliding-window middleware',
          brief: 'Add middleware',
          state: 'done',
          attempts: 1,
          createdAt: root.ts + 1000,
          updatedAt: root.ts + 60_000,
          endedAt: root.ts + 60_000,
          model: 'gpt-5.2-codex',
          result: {
            status: 'done',
            summary: 'Middleware + 14 tests passing',
            files: ['src/auth/rate-limit.ts', 'test/rate-limit.test.ts'],
            evidence: ['14 passed'],
          },
        },
      ],
      totalTokens: 48200,
      agentsById: new Map([
        ['lead', { name: 'Architect', role: 'Lead Architect' }],
        ['coder', { name: 'Codex', role: 'Builder' }],
      ]),
    });

    expect(summary.title).toBe('Auth Rate Limiter');
    expect(summary.executiveSummary).toContain('Shipped sliding-window limiter');
    expect(summary.clarifyAnswers).toEqual([{ question: 'Window limit?', answer: '10 per 15m' }]);
    expect(summary.planning?.thread).toBe('m-plan-1');
    expect(summary.filesChanged).toEqual(['src/auth/rate-limit.ts', 'test/rate-limit.test.ts']);
    expect(summary.checklist[0].evidence).toEqual(['14 passed']);
    expect(summary.tests).toEqual({ passed: 14, failed: 0 });
    expect(summary.totalTokens).toBe(48200);
    expect(summary.agentBreakdown.find((a) => a.id === 'coder')?.model).toBe('gpt-5.2-codex');
  });

  it('tracks simultaneous human + multi-agent typing indicators, formats Mattermost/Slack text, and clears on post/TTL', async () => {
    expect(formatTypingText([])).toBe('');
    expect(formatTypingText([{ name: 'Architect' }])).toBe('Architect is typing…');
    expect(formatTypingText([{ name: 'Architect' }, { name: 'Codex' }])).toBe('Architect and Codex are typing…');
    expect(formatTypingText([{ name: 'Architect' }, { name: 'Codex' }, { name: 'Gemini' }])).toBe(
      'Architect, Codex, and 1 other are typing…'
    );
    expect(formatTypingText([{ name: 'Architect' }, { name: 'Codex' }, { name: 'Gemini' }, { name: 'Boss' }])).toBe(
      'Architect, Codex, and 2 others are typing…'
    );

    const chat = makeService();
    const user = { id: 'boss', name: 'Boss' };
    const root = await chat.postHuman(ws, { channel: 'general', text: 'Check auth' }, { kind: 'human', ...user });
    await settle();
    typingEvents.length = 0;

    // Human + 2 agents typing simultaneously in the same thread
    chat.setTyping(
      ws,
      { id: 'boss', name: 'Boss', kind: 'human' },
      { channel: 'general', thread: root.id },
      true,
      5000
    );
    chat.setTyping(
      ws,
      { id: 'lead', name: 'Architect', kind: 'agent' },
      { channel: 'general', thread: root.id },
      true,
      15000
    );
    chat.setTyping(
      ws,
      { id: 'coder', name: 'Codex', kind: 'agent' },
      { channel: 'general', thread: root.id },
      true,
      15000
    );

    const active = chat.getTypers(ws.id, 'general', root.id);
    expect(active).toHaveLength(3);
    expect(formatTypingText(active)).toBe('Boss, Architect, and 1 other are typing…');
    expect(typingEvents.at(-1)?.typers).toHaveLength(3);

    // Posting clears the poster immediately
    await chat.postAgent(
      ws,
      { id: 'lead', name: 'Architect' },
      { channel: 'general', thread: root.id, text: 'On it!' }
    );
    expect(chat.getTypers(ws.id, 'general', root.id).map((t) => t.id)).toEqual(['boss', 'coder']);

    // Advancing clock past human 5s TTL prunes human but keeps Codex (15s TTL)
    clock += 6000;
    expect(chat.getTypers(ws.id, 'general', root.id).map((t) => t.id)).toEqual(['coder']);
  });

  it('forwards paused worker CLI prompts to Lead, deduplicates, and lets Lead answer or escalate via /api/agents/self/answer-worker-prompt', async () => {
    const chat = makeService();
    const user = { id: 'boss', name: 'Boss' };
    const root = await chat.postHuman(ws, { channel: 'general', text: 'Run DB migration' }, { kind: 'human', ...user });
    await settle();
    prompts.length = 0;

    const { task } = await createTask({
      title: 'Run migration script',
      brief: 'Execute safe migration',
      from: 'lead',
      to: 'coder',
      caseName: 'test-case',
      origin: { workspace: ws.id, channel: 'general', thread: root.id },
      dedupeKey: 'mig-1',
    });
    const workerSid = 'sess-worker-mig-1';
    await applyTaskEvent(task.id, { type: 'start', sessionId: workerSid, cli: 'claude', now: clock });

    await recordAgentSession('sess-lead-0001', {
      agentId: 'lead',
      startedAt: clock,
      mode: 'claude',
      caseName: 'test-case',
    });
    await recordAgentSession('sess-coder-0001', {
      agentId: 'coder',
      startedAt: clock,
      mode: 'claude',
      caseName: 'test-case',
    });

    const item = approvalInbox.notePrompt({
      sessionId: workerSid,
      sessionName: 'Worker Coder',
      kind: 'question',
      message: 'Which environment should I target?',
      context: '1. Staging (safe)\n2. Production',
    });
    // Attach parsed options onto item for optionIndex test
    item.options = [
      { n: 1, label: 'Staging (safe)' },
      { n: 2, label: 'Production' },
    ];

    try {
      const formatted = formatWorkerPromptForLead(ws, item, task);
      expect(formatted).toContain(item.id);
      expect(formatted).toContain('answer_worker_prompt');
      expect(formatted).toContain('1. Staging (safe)');

      // Idle and answerInTerminal are ignored
      expect(chat.notifyWorkerPrompt(ws, { ...item, id: 'idle-1', kind: 'idle' }, task)).toBe(false);
      expect(chat.notifyWorkerPrompt(ws, { ...item, id: 'term-1', answerInTerminal: true }, task)).toBe(false);

      // First notification enqueues to Lead; second call with same id is deduplicated
      expect(chat.notifyWorkerPrompt(ws, item, task)).toBe(true);
      expect(chat.notifyWorkerPrompt(ws, item, task)).toBe(false);
      await settle();
      expect(prompts.some((p) => (p.agent === 'lead' || p.agent === 'sess-lead') && p.prompt.includes(item.id))).toBe(
        true
      );

      const answeredCalls: Array<{ id: string; action: string; option?: number }> = [];
      const app = Fastify({ logger: false });
      registerChatRoutes(
        app,
        chat,
        () => {},
        undefined,
        async (target, answer) => {
          answeredCalls.push({ id: target.id, action: answer.action, option: answer.option });
          return { ok: true, data: { id: target.id, sessionId: target.sessionId, action: answer.action } };
        }
      );
      await app.ready();

      try {
        // Non-Lead agent is forbidden (403)
        const nonLeadRes = await app.inject({
          method: 'POST',
          url: '/api/agents/self/answer-worker-prompt',
          headers: { 'x-conclavehub-parent-session': 'sess-coder-0001' },
          payload: { approvalId: item.id, action: 'option', optionIndex: 1 },
        });
        expect(nonLeadRes.statusCode).toBe(403);

        // Escalate to human leaves item pending and posts thread notice
        const escRes = await app.inject({
          method: 'POST',
          url: '/api/agents/self/answer-worker-prompt',
          headers: { 'x-conclavehub-parent-session': 'sess-lead-0001' },
          payload: {
            approvalId: item.id,
            escalateToHuman: true,
            reason: 'Production target requires user sign-off',
          },
        });
        expect(escRes.statusCode).toBe(200);
        expect((escRes.json() as { data: { escalated: boolean } }).data.escalated).toBe(true);
        expect(approvalInbox.getById(item.id)).toBeDefined();

        const threadMsgs = await readThread(ws.id, 'general', root.id);
        expect(threadMsgs.some((m) => m.text.includes('Production target requires user sign-off'))).toBe(true);

        // Lead answers directly with optionIndex
        const ansRes = await app.inject({
          method: 'POST',
          url: '/api/agents/self/answer-worker-prompt',
          headers: { 'x-conclavehub-parent-session': 'sess-lead-0001' },
          payload: { approvalId: item.id, action: 'option', optionIndex: 1 },
        });
        expect(ansRes.statusCode).toBe(200);
        expect((ansRes.json() as { data: { answered: boolean; optionIndex: number } }).data).toMatchObject({
          answered: true,
          optionIndex: 1,
        });
        expect(answeredCalls).toEqual([{ id: item.id, action: 'option', option: 1 }]);
      } finally {
        await app.close();
      }
    } finally {
      approvalInbox.resolveForSession(workerSid, 'dismissed');
    }
  });

  it('stops #agent-discussion early when Lead compiles plan, and posts timeout/terminal-only worker notices', async () => {
    const svc = createChatService({
      start: async (_ws, agent, prompt) => {
        prompts.push({ agent: agent.id, prompt });
        return `sess-${agent.id}`;
      },
      send: async (id, prompt) => {
        prompts.push({ agent: id, prompt });
      },
      alive: () => true,
      working: () => false,
      broadcast: () => {
        broadcasts++;
      },
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      approvalStillPending: () => true,
      leadPromptTimeoutMs: 25,
    });

    const user = { id: 'boss', name: 'Boss' };
    const root = await svc.postHuman(ws, { channel: 'general', text: 'Build feature X' }, { kind: 'human', ...user });
    await settle();

    const clarifyMsg = await svc.postAgent(
      ws,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        thread: root.id,
        text: 'Clarifying',
        leadWorkflow: {
          stage: 'clarify',
          title: 'Feature X',
          questions: [{ id: 'q1', question: 'Scope?', options: [{ value: 'MVP' }] }],
        },
      }
    );
    const planStart = await svc.startTeamPlanning(
      ws,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        thread: root.id,
        messageId: clarifyMsg.id,
        title: 'Feature X',
        goalContext: 'MVP',
        maxRounds: 3,
      }
    );
    await settle();
    expect(
      svc.discussion({ workspace: ws.id, channel: DISCUSSION_CHANNEL, thread: planStart.planningThread })?.phase
    ).toBe('turns');

    // Lead compiles plan early -> linked #agent-discussion stops and planning.status becomes 'done'
    const compiled = await svc.editAgentMessage(
      ws,
      { id: 'lead', name: 'Architect' },
      {
        channel: 'general',
        messageId: clarifyMsg.id,
        leadWorkflow: {
          stage: 'plan',
          title: 'Feature X',
          plan: { steps: full([{ title: 'Ship MVP', worker: 'coder' }]) },
        },
      }
    );
    expect(compiled.leadWorkflow?.planning?.status).toBe('done');
    expect(
      svc.discussion({ workspace: ws.id, channel: DISCUSSION_CHANNEL, thread: planStart.planningThread })?.phase
    ).toBe('ended');

    // Worker timeout fallback + terminal-only notice
    const { task } = await createTask({
      title: 'Subtask',
      brief: 'Run',
      from: 'lead',
      to: 'coder',
      caseName: 'test-case',
      origin: { workspace: ws.id, channel: 'general', thread: root.id },
      dedupeKey: 'timeout-1',
    });
    const workerSid = 'sess-worker-timeout-1';
    await applyTaskEvent(task.id, { type: 'start', sessionId: workerSid, cli: 'claude', now: clock });

    const pendingItem = approvalInbox.notePrompt({
      sessionId: workerSid,
      sessionName: 'Worker Coder',
      kind: 'permission',
      message: 'Allow bash?',
    });
    try {
      expect(svc.notifyWorkerPrompt(ws, pendingItem, task)).toBe(true);
      await new Promise((r) => setTimeout(r, 60));
      const threadMsgs = await readThread(ws.id, 'general', root.id);
      expect(threadMsgs.some((m) => m.text.includes('Lead did not respond in time'))).toBe(true);

      const termItem = approvalInbox.notePrompt({
        sessionId: workerSid,
        sessionName: 'Worker Coder',
        kind: 'question',
        answerInTerminal: true,
        message: 'Codex picker',
      });
      expect(svc.notifyWorkerTerminalPrompt(ws, termItem, task)).toBe(true);
      expect(svc.notifyWorkerTerminalPrompt(ws, termItem, task)).toBe(false);
      await settle();
      const afterTerm = await readThread(ws.id, 'general', root.id);
      expect(afterTerm.some((m) => m.text.includes('terminal-only CLI prompt'))).toBe(true);
    } finally {
      svc.clearWorkerPromptTimer(pendingItem.id);
      approvalInbox.resolveForSession(workerSid, 'dismissed');
    }
  });
});
