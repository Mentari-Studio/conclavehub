/**
 * @fileoverview Tests for:
 *  1. Codex curly-apostrophe quota limit detection (`You’ve hit your usage limit`).
 *  2. Autonomous Codex agent launch payload (`dangerouslyBypassApprovals: true` by default).
 *  3. All-agent chat/Lead/DM automatic quota failover (`ChatService.checkLimitFallbacks`).
 *  4. Lead-first decision gate routing (`approver: 'lead'` -> resolve or escalate to `'human'`).
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyLimit } from '../src/agents/limit-rules.js';
import { detectScreenLimit } from '../src/web/delegation-deps.js';
import { answerDecision, createDecision, escalateDecision, listDecisions } from '../src/agents/decision-gate.js';
import { registerAgentOrgRoutes } from '../src/web/routes/agent-org-routes.js';
import type { DelegationDeps } from '../src/agents/delegation.js';
import { agentLaunchPayload } from '../src/web/routes/agent-routes.js';
import { createChatService } from '../src/web/chat-service.js';
import { createAgent } from '../src/agents/agent-store.js';
import type { Workspace } from '../src/agents/workspace-store.js';

describe('Autonomous fallback & Lead-first approvals', () => {
  let tmpDir: string;
  let prevDataDir: string | undefined;

  beforeEach(() => {
    prevDataDir = process.env.CONCLAVEHUB_DATA_DIR;
    tmpDir = mkdtempSync(join(tmpdir(), 'conclavehub-fallback-lead-'));
    process.env.CONCLAVEHUB_DATA_DIR = tmpDir;
  });

  afterEach(() => {
    if (prevDataDir === undefined) delete process.env.CONCLAVEHUB_DATA_DIR;
    else process.env.CONCLAVEHUB_DATA_DIR = prevDataDir;
    delete process.env.CONCLAVEHUB_AGENT_CODEX_SANDBOX;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('classifies Codex curly-apostrophe usage limit messages reliably', () => {
    const verdict = classifyLimit(
      '■ You’ve hit your usage limit. Upgrade to Pro or try again at 5:02 PM.',
      new Date(2026, 11, 27, 16, 2).getTime()
    );
    expect(verdict).not.toBeNull();
    expect(verdict?.cooldownMs).toBe(60 * 60_000);
    expect(verdict?.reason.toLowerCase()).toContain('usage limit');
  });

  it('enables autonomous approval bypass for Codex and Antigravity agent launches unless strict mode is set', () => {
    const normal = agentLaunchPayload('codex', 'gpt-6.2-sol');
    expect(normal).toEqual({
      codexConfig: { model: 'gpt-6.2-sol', dangerouslyBypassApprovals: true },
    });

    const agyNormal = agentLaunchPayload('antigravity', 'gemini-4-neon-high');
    expect(agyNormal).toEqual({
      antigravityConfig: { model: 'gemini-4-neon-high', dangerouslySkipPermissions: true },
    });

    process.env.CONCLAVEHUB_AGENT_CODEX_SANDBOX = 'strict';
    const strict = agentLaunchPayload('codex', 'gpt-6.2-sol');
    expect(strict).toEqual({ codexConfig: { model: 'gpt-6.2-sol' } });
    const agyStrict = agentLaunchPayload('antigravity', 'gemini-4-neon-high');
    expect(agyStrict).toEqual({ antigravityConfig: { model: 'gemini-4-neon-high' } });
  });

  it("brings the user's answer to an agent that had stopped waiting for it", async () => {
    const app = Fastify();
    const woken: unknown[][] = [];
    registerAgentOrgRoutes(app, {} as DelegationDeps, undefined, undefined, async (...args) => void woken.push(args));
    const ask = () =>
      createDecision({
        sessionId: 's-lead',
        agentId: 'lead',
        agentName: 'Lead',
        workspaceId: 'shop',
        channel: 'general',
        thread: 'm-1',
        question: 'May the test change?',
        approver: 'human',
      });
    const answer = async (id: string) => {
      const res = await app.inject({ method: 'POST', url: `/api/decisions/${id}/answer`, payload: { answer: 'Yes' } });
      expect(res.statusCode).toBe(200);
      await new Promise((r) => setTimeout(r, 50));
    };
    const waiting = await ask();
    await app.inject({ method: 'GET', url: `/api/agents/self/ask-user/${waiting.id}` });
    await answer(waiting.id);
    expect(woken).toEqual([]); // its own call returns the answer

    await answer((await ask()).id);
    const at = { workspace: 'shop', channel: 'general', thread: 'm-1' };
    expect(woken).toEqual([['shop', 'lead', expect.stringMatching(/May the test change\?": Yes/), at]]);
    await app.close();
  });

  it('routes technical worker decisions to Workspace Lead first and supports escalation to human', async () => {
    const tech = await createDecision({
      sessionId: 'sess-arun',
      agentId: 'arun',
      agentName: 'Arun',
      workspaceId: 'emberfall-rpg',
      question: 'Use localStorage v2 schema for saves?',
      options: ['Yes, v2', 'Keep v1'],
      scope: 'technical',
      approver: 'lead',
      leadAgentId: 'mira',
    });

    const leadPending = await listDecisions({ status: 'pending', approver: 'lead', leadAgentId: 'mira' });
    expect(leadPending.map((d) => d.id)).toContain(tech.id);
    const humanPendingBefore = await listDecisions({ status: 'pending', approver: 'human' });
    expect(humanPendingBefore.map((d) => d.id)).not.toContain(tech.id);

    const escalated = await escalateDecision(tech.id, 'User should choose save compatibility');
    expect(escalated.approver).toBe('human');
    expect(escalated.escalationReason).toBe('User should choose save compatibility');

    const answered = await answerDecision(tech.id, 'Yes, v2', 'human');
    expect(answered.status).toBe('answered');
    expect(answered.answeredBy).toBe('human');
  });

  it('automatically fails over ANY active chat/Lead agent session when it hits a quota limit', async () => {
    await createAgent({ id: 'mira', name: 'Mira', role: 'Lead', preferredCli: 'codex' });
    await createAgent({ id: 'lena', name: 'Lena', role: 'Frontend', preferredCli: 'codex' });

    const ws: Workspace = {
      id: 'emberfall-rpg',
      name: 'Emberfall RPG',
      caseName: 'Emberfall-RPG',
      lead: 'mira',
      agents: ['mira', 'lena'],
      channels: [{ id: 'general', name: 'general' }],
      createdAt: Date.now(),
    };

    const startedSessions: Array<{ agentId: string; id: string; prompt: string }> = [];
    const stopped: string[] = [];
    const benched: Array<{ key: string; reason: string }> = [];
    const broadcasts: Array<{ text: string }> = [];
    let counter = 0;

    const chat = createChatService({
      persistSessions: false,
      start: async (_ws, agent, prompt) => {
        const id = `sess-${agent.id}-${++counter}`;
        startedSessions.push({ agentId: agent.id, id, prompt });
        return id;
      },
      send: async () => {},
      alive: (id) => !stopped.includes(id),
      working: () => false,
      broadcast: (_ws, msg) => broadcasts.push({ text: msg.text }),
      limitHit: (id) =>
        id.endsWith('-1') || id.endsWith('-2') ? { reason: "You've hit your usage limit", backoff: true } : null,
      sessionMeta: () => ({ cli: 'codex', model: 'gpt-6.2-sol' }),
      bench: async (key, _until, reason) => {
        benched.push({ key, reason });
      },
      stopSession: async (id) => {
        stopped.push(id);
      },
      maxWaitMs: 50,
      sleep: async () => {},
    });

    // Deliver via postHuman to BOTH Lead (Mira) and teammate (Lena)
    await chat.postHuman(
      ws,
      { channel: 'general', text: '@Mira @Lena build Emberfall RPG together' },
      { kind: 'human', id: 'admin', name: 'Admin' }
    );
    // Allow queued deliveries to start both sessions
    await new Promise((r) => setTimeout(r, 150));

    expect(chat.sessionOf(ws.id, 'mira')).toBe('sess-mira-1');
    expect(chat.sessionOf(ws.id, 'lena')).toBe('sess-lena-2');

    // Quota watcher fires -> BOTH Mira AND Lena fail over automatically!
    const switched = await chat.checkLimitFallbacks();
    expect(switched.sort()).toEqual(['emberfall-rpg:lena', 'emberfall-rpg:mira']);
    expect(stopped).toEqual(['sess-mira-1', 'sess-lena-2']);
    expect(benched.every((b) => b.key === 'codex')).toBe(true);
    expect(chat.sessionOf(ws.id, 'mira')).toBe('sess-mira-3');
    expect(chat.sessionOf(ws.id, 'lena')).toBe('sess-lena-4');
    expect(startedSessions[2].prompt).toContain('Automatic Quota Failover');
    expect(startedSessions[3].prompt).toContain('Automatic Quota Failover');
    expect(startedSessions[2].prompt.toLowerCase()).not.toContain('usage limit'); // on the new screen it would read as a new limit
    expect(startedSessions[3].prompt.toLowerCase()).not.toContain('usage limit');
    expect(broadcasts.some((b) => b.text.includes('Mira hit a usage limit'))).toBe(true);
    expect(broadcasts.some((b) => b.text.includes('Lena hit a usage limit'))).toBe(true);
    expect(broadcasts.some((b) => b.text.includes("You've hit your usage limit"))).toBe(false);
  });

  it('does not cascade Claude limit banners or ConclaveHub failover notices onto codex or antigravity', () => {
    const claudeBanner = ['limit reached · limit resets 2:30pm', 'Continuing automatically at 2:30pm · esc'].join('\n');
    const now = Date.UTC(2026, 11, 25, 5, 0, 0);

    const claudeHit = detectScreenLimit(claudeBanner, 'claude', now);
    expect(claudeHit).not.toBeNull();
    expect(claudeHit?.resetAt).toBeGreaterThan(now);

    // Earlier channel_history output containing Claude's banner + current ConclaveHub failover notice
    // must not trigger failover on codex or antigravity.
    const fallbackScreen = [
      claudeBanner,
      ...Array.from({ length: 14 }, (_, i) => `working on task line ${i + 1}`),
      'Kirana hit a usage limit on `claude` — automatically switched to fallback harness.',
      '[ConclaveHub · Automatic Quota Failover] Your previous CLI (claude) was paused by a quota cap.',
    ].join('\n');

    expect(detectScreenLimit(fallbackScreen, 'codex', now)).toBeNull();
    expect(detectScreenLimit(fallbackScreen, 'antigravity', now)).toBeNull();

    expect(
      classifyLimit(
        [
          'Kirana hit a usage limit on `claude` — automatically switched to fallback harness.',
          '[ConclaveHub · Automatic Quota Failover] Your previous CLI (claude) was paused by a quota cap.',
        ].join('\n')
      )
    ).toBeNull();

    expect(classifyLimit('■ You’ve hit your usage limit. Upgrade to Pro or try again at 5:02 PM.')).not.toBeNull();
    expect(classifyLimit('429 Too Many Requests')).not.toBeNull();
  });

  it('proactively moves idle and working chat sessions off a low-quota plan before hitting 0%', async () => {
    await createAgent({ id: 'mira', name: 'Mira', role: 'Lead', preferredCli: 'claude' });
    await createAgent({ id: 'lena', name: 'Lena', role: 'Frontend', preferredCli: 'claude' });

    const ws: Workspace = {
      id: 'emberfall-rpg',
      name: 'Emberfall RPG',
      caseName: 'Emberfall-RPG',
      lead: 'mira',
      agents: ['mira', 'lena'],
      channels: [{ id: 'general', name: 'general' }],
      createdAt: Date.now(),
    };

    const started: Array<{ agentId: string; id: string; prompt: string }> = [];
    const stopped: string[] = [];
    const benched: string[] = [];
    const broadcasts: Array<{ text: string }> = [];
    const workingIds = new Set<string>();
    let low = false;
    let counter = 0;

    const chat = createChatService({
      persistSessions: false,
      start: async (_ws, agent, prompt) => {
        const id = `sess-${agent.id}-${++counter}`;
        started.push({ agentId: agent.id, id, prompt });
        return id;
      },
      send: async () => {},
      alive: (id) => !stopped.includes(id),
      working: (id) => workingIds.has(id),
      broadcast: (_ws, msg) => broadcasts.push({ text: msg.text }),
      sessionMeta: () => ({ cli: 'claude', model: 'claude-opus-5-6' }),
      modelLow: async () => (low ? 'claude has 8% left (floor 10%)' : undefined),
      bench: async (key) => {
        benched.push(key);
      },
      stopSession: async (id) => {
        stopped.push(id);
      },
      maxWaitMs: 50,
      sleep: async () => {},
    });

    await chat.postHuman(
      ws,
      { channel: 'general', text: '@Mira @Lena start' },
      { kind: 'human', id: 'admin', name: 'Admin' }
    );
    await new Promise((r) => setTimeout(r, 150));

    expect(chat.sessionOf(ws.id, 'mira')).toBe('sess-mira-1');
    expect(chat.sessionOf(ws.id, 'lena')).toBe('sess-lena-2');

    // Quota drops below 10%: Mira is working, Lena is idle.
    low = true;
    workingIds.add('sess-mira-1');

    const switched = await chat.checkLimitFallbacks();
    // Working session fails over proactively without benching; idle session is closed without re-sending prompt.
    expect(switched).toEqual(['emberfall-rpg:mira']);
    expect(stopped).toEqual(['sess-mira-1', 'sess-lena-2']);
    expect(benched).toEqual([]);
    expect(chat.sessionOf(ws.id, 'mira')).toBe('sess-mira-3');
    expect(chat.sessionOf(ws.id, 'lena')).toBeUndefined();
    expect(broadcasts.some((b) => b.text.includes('Mira moved off `claude` (claude has 8% left (floor 10%))'))).toBe(
      true
    );

    // Next message to an idle low-quota session closes it and spawns fresh on fallback harness.
    low = false;
    await chat.postHuman(
      ws,
      { channel: 'general', text: '@Lena next step' },
      { kind: 'human', id: 'admin', name: 'Admin' }
    );
    await new Promise((r) => setTimeout(r, 150));
    expect(chat.sessionOf(ws.id, 'lena')).toBe('sess-lena-4');

    low = true;
    workingIds.delete('sess-lena-4');
    await chat.postHuman(
      ws,
      { channel: 'general', text: '@Lena after low' },
      { kind: 'human', id: 'admin', name: 'Admin' }
    );
    await new Promise((r) => setTimeout(r, 150));
    expect(stopped).toContain('sess-lena-4');
    expect(chat.sessionOf(ws.id, 'lena')).toBe('sess-lena-5');

    expect(chat.sessionState(ws.id, 'lena')).toMatchObject({
      sessionId: 'sess-lena-5',
      alive: true,
      cli: 'claude',
      model: 'claude-opus-5-6',
    });
  });

  it('includes agent-started DM threads in threadsForUser with unread counts', async () => {
    const { appendMessage, threadsForUser } = await import('../src/agents/chat-store.js');
    const ws: Workspace = {
      id: 'ws-dm-threads',
      name: 'DM Threads',
      caseName: 'DM-Threads',
      lead: 'kirana',
      agents: ['kirana'],
      channels: [{ id: 'general', name: 'general' }],
      createdAt: Date.now(),
    };
    const root = await appendMessage(ws, {
      channel: 'dm-kirana',
      author: { kind: 'agent', id: 'kirana', name: 'Kirana' },
      text: 'Status update root',
    });
    await appendMessage(ws, {
      channel: 'dm-kirana',
      thread: root.id,
      author: { kind: 'agent', id: 'kirana', name: 'Kirana' },
      text: 'New reply from Kirana',
    });

    const threads = await threadsForUser(ws.id, 'admin');
    expect(threads).toHaveLength(1);
    expect(threads[0].root.id).toBe(root.id);
    expect(threads[0].unread).toBe(1);
  });

  it('automatically resumes stalled Lead workflows with pending review tasks after restart', async () => {
    const { createWorkspace } = await import('../src/agents/workspace-store.js');
    const { appendMessage } = await import('../src/agents/chat-store.js');
    const { applyTaskEvent, createTask } = await import('../src/agents/task-store.js');

    await createAgent({ id: 'kirana', name: 'Kirana', role: 'Lead', preferredCli: 'codex' });
    await createAgent({ id: 'wulan', name: 'Wulan', role: 'Frontend', preferredCli: 'codex' });
    const ws = await createWorkspace({
      id: 'kasir-kopi-resume',
      name: 'Kasir Kopi',
      caseName: 'Kasir-Kopi',
      lead: 'kirana',
      agents: ['kirana', 'wulan'],
    });

    const root = await appendMessage(ws, {
      channel: 'general',
      author: { kind: 'human', id: 'admin', name: 'Admin' },
      text: 'Build kasir kopi',
    });
    await appendMessage(ws, {
      channel: 'general',
      thread: root.id,
      author: { kind: 'agent', id: 'kirana', name: 'Kirana' },
      text: 'Executing plan',
      leadWorkflow: {
        stage: 'goal',
        title: 'Kasir Kopi',
      },
    });
    const { task: reviewTask } = await createTask({
      title: 'Build UI',
      brief: 'Build UI',
      from: 'kirana',
      to: 'wulan',
      caseName: 'Kasir-Kopi',
      origin: { workspace: ws.id, channel: 'general', thread: root.id },
    });
    const t0 = Date.now();
    await applyTaskEvent(reviewTask.id, { type: 'start', workerSessionId: 'w-1', cli: 'codex', now: t0 });
    await applyTaskEvent(reviewTask.id, {
      type: 'result',
      result: { status: 'done', summary: 'UI ready' },
      needsReview: true,
      reviewWhy: 'needs check',
      now: t0 + 1,
    });

    const wakes: Array<{ agentId: string; prompt: string }> = [];
    let working = true;
    const chat = createChatService({
      persistSessions: false,
      start: async (_ws, agent, prompt) => {
        wakes.push({ agentId: agent.id, prompt });
        return `sess-${agent.id}-resumed`;
      },
      send: async (_id, prompt) => {
        wakes.push({ agentId: 'kirana', prompt });
      },
      alive: () => true,
      working: () => working,
      broadcast: () => {},
      maxWaitMs: 50,
      sleep: async () => {},
    });

    // Simulate Lead already working -> skip.
    await chat.wakeAgent(ws.id, 'kirana', 'initial');
    wakes.length = 0;
    expect(await chat.resumeStalledWorkflows()).toBe(0);
    expect(wakes).toHaveLength(0);

    // Lead is idle (e.g. after server restart) -> automatically nudged for pending review task.
    working = false;
    expect(await chat.resumeStalledWorkflows()).toBe(1);
    await new Promise((r) => setTimeout(r, 150));
    expect(wakes.some((w) => w.agentId === 'kirana' && w.prompt.includes(reviewTask.id))).toBe(true);

    // Work nobody touched for a day stays asleep.
    const later = createChatService({
      persistSessions: false,
      start: async () => 'never',
      send: async () => {},
      alive: () => false,
      working: () => false,
      broadcast: () => {},
      now: () => Date.now() + 25 * 3600_000,
    });
    expect(await later.resumeStalledWorkflows()).toBe(0);
  });
});
