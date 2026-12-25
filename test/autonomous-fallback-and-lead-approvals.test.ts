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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyLimit } from '../src/agents/limit-rules.js';
import { answerDecision, createDecision, escalateDecision, listDecisions } from '../src/agents/decision-gate.js';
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
    const verdict = classifyLimit('■ You’ve hit your usage limit. Upgrade to Pro or try again at 5:02 PM.');
    expect(verdict).not.toBeNull();
    expect(verdict?.backoff).toBe(true);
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
      channels: [{ id: 'general', name: 'general', createdAt: Date.now() }],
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
      sleep: async () => {},
    });

    // Deliver via postHuman to BOTH Lead (Mira) and teammate (Lena)
    await chat.postHuman(
      ws,
      { channel: 'general', text: '@Mira @Lena build Emberfall RPG together' },
      { kind: 'human', id: 'admin', name: 'Admin' }
    );
    // Allow queued deliveries to start both sessions
    await new Promise((r) => setTimeout(r, 30));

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
    expect(startedSessions[2].prompt).not.toContain('hit your usage limit'); // on the new screen it would read as a new limit
    expect(broadcasts.some((b) => b.text.includes('Mira hit a usage limit'))).toBe(true);
    expect(broadcasts.some((b) => b.text.includes('Lena hit a usage limit'))).toBe(true);
  });
});
