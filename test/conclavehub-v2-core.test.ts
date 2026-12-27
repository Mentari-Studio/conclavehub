import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { createAgent, agentsRoot } from '../src/agents/agent-store.js';
import { writeOrg } from '../src/agents/org-store.js';
import { getTask, listTasks } from '../src/agents/task-store.js';
import { cancelTask, delegate, reportResult, tick, type DelegationDeps } from '../src/agents/delegation.js';
import { setEstop } from '../src/agents/estop.js';
import { resetConclaveHubDbForTests } from '../src/agents/conclavehub-db.js';
import {
  answerDecision,
  createDecision,
  dismissDecision,
  getDecision,
  listDecisions,
} from '../src/agents/decision-gate.js';
import { dreamAgent, jaccardSimilarity, readDreamDiary, runDreamPipeline } from '../src/agents/memory-dreaming.js';
import { archiveStaleSkills, saveSkill, setSkillState, staleSkills } from '../src/agents/skill-store.js';
import { getTopology, listTopologies } from '../src/agents/topologies.js';
import {
  addSummary,
  closeSessionIndex,
  indexMemoryDocs,
  recallRelevantContext,
  transcriptText,
} from '../src/agents/session-index.js';
import { mutateMemory, readMemory } from '../src/agents/memory-store.js';
import { getDataDir } from '../src/config/instance.js';

function fakeDeps(over: Partial<DelegationDeps> = {}) {
  const alive = new Set<string>();
  const stopped: string[] = [];
  const cleaned: string[] = [];
  let n = 0;
  let clock = 2_000_000;
  const deps: DelegationDeps = {
    startWorker: async () => {
      const sessionId = `w-${++n}`;
      alive.add(sessionId);
      return { sessionId };
    },
    sessionAlive: (id) => alive.has(id),
    sessionCostUsd: () => 0,
    stopSession: async (id) => {
      stopped.push(id);
      alive.delete(id);
    },
    cleanupWorktree: async (t) => {
      if (t.worktreePath) cleaned.push(t.worktreePath);
    },
    pickCli: async (_t, a) => ({ cli: a.preferredCli }),
    notify: () => {},
    now: () => clock,
    ...over,
  };
  return { deps, alive, stopped, cleaned, advance: (ms: number) => (clock += ms) };
}

beforeEach(async () => {
  closeSessionIndex();
  await fs.rm(join(agentsRoot()), { recursive: true, force: true });
  await fs.rm(join(getDataDir(), 'decisions.json'), { force: true });
  await fs.rm(join(getDataDir(), 'agents.db'), { force: true });
  resetConclaveHubDbForTests();
  await setEstop(false).catch(() => {});
  for (const id of ['lead', 'coder', 'tester']) {
    await createAgent({ id, name: id[0].toUpperCase() + id.slice(1) });
  }
  await writeOrg({
    nodes: {
      lead: { reportsTo: 'human' },
      coder: { reportsTo: 'lead' },
      tester: { reportsTo: 'lead' },
    },
    peers: [['coder', 'tester']],
  });
});

describe('Task DAG dependencies', () => {
  it('holds downstream tasks in blocked state until upstream completes, then unblocks and runs', async () => {
    const { deps, alive } = fakeDeps();
    const { task: upstream } = await delegate(
      { from: 'lead', to: 'coder', title: 'Build API', brief: 'Implement endpoint' },
      deps
    );
    expect(upstream.state).toBe('running');

    const { task: downstream } = await delegate(
      {
        from: 'lead',
        to: 'tester',
        title: 'Run integration tests',
        brief: 'Verify endpoint',
        dependsOn: [upstream.id],
      },
      deps
    );
    expect(downstream.state).toBe('blocked');
    expect(downstream.dependsOn).toEqual([upstream.id]);
    expect(alive.size).toBe(1);

    // Complete upstream -> pump should unblock & launch downstream
    await reportResult(upstream.workerSessionId!, { summary: 'API built', status: 'done' }, deps);
    const updatedDown = await getTask(downstream.id);
    expect(updatedDown?.state).toBe('running');
    expect(updatedDown?.workerSessionId).toBeDefined();
  });

  it('cascade-fails blocked downstream tasks when upstream is cancelled', async () => {
    const { deps } = fakeDeps();
    const { task: upstream } = await delegate(
      { from: 'lead', to: 'coder', title: 'Build API', brief: 'Implement endpoint' },
      deps
    );
    const { task: downstream } = await delegate(
      {
        from: 'lead',
        to: 'tester',
        title: 'Verify API',
        brief: 'Run tests',
        dependsOn: [upstream.id],
      },
      deps
    );
    expect(downstream.state).toBe('blocked');

    await cancelTask(upstream.id, 'human', deps);
    await tick(deps);

    const updatedDown = await getTask(downstream.id);
    expect(updatedDown?.state).toBe('failed');
    expect(updatedDown?.reason).toMatch(/upstream task/i);
  });

  it('rejects unknown dependency IDs cleanly', async () => {
    const { deps } = fakeDeps();
    await expect(
      delegate({ from: 'lead', to: 'coder', title: 'Bad dep', brief: 'Nope', dependsOn: ['t-missing00'] }, deps)
    ).rejects.toThrow(/Dependency task.*not found/);
  });
});

describe('Structured Decision Gate (ask_user)', () => {
  it('creates, answers, prevents double-answer, and dismisses pending decisions', async () => {
    const created = await createDecision({
      sessionId: 'sess-1',
      agentId: 'lead',
      agentName: 'Lead',
      workspaceId: 'ws-1',
      question: 'Use PostgreSQL or SQLite?',
      options: ['PostgreSQL', 'SQLite'],
    });
    expect(created.status).toBe('pending');
    expect(await listDecisions({ status: 'pending', workspaceId: 'ws-1' })).toHaveLength(1);

    const answered = await answerDecision(created.id, 'SQLite', 'human');
    expect(answered.status).toBe('answered');
    expect(answered.answer).toBe('SQLite');
    expect((await getDecision(created.id))?.answer).toBe('SQLite');

    await expect(answerDecision(created.id, 'PostgreSQL')).rejects.toThrow(/already answered/);

    const second = await createDecision({
      sessionId: 'sess-2',
      agentName: 'Coder',
      question: 'Keep legacy route?',
    });
    const dismissed = await dismissDecision(second.id);
    expect(dismissed.status).toBe('dismissed');
  });
});

describe('3-Phase Memory Dreaming & Dialectic User Modeling', () => {
  it('deduplicates near-identical candidates, extracts REM themes, and splits memory vs user preferences', () => {
    expect(jaccardSimilarity('use postgres migrations always', 'use postgres migrations always')).toBe(1);
    expect(jaccardSimilarity('cats dogs', 'rust compiler')).toBe(0);

    const now = Date.now();
    const res = runDreamPipeline({
      rawCandidates: [
        {
          text: 'User always prefers terse concise responses and avoids verbose boilerplate',
          source: 'task',
          createdAt: now - 1000,
        },
        {
          text: 'User always prefers terse concise responses and avoids verbose boilerplate!',
          source: 'task',
          createdAt: now - 500,
        },
        {
          text: 'Auth service validates Ed25519 tokens against cached SPKI public keys',
          source: 'task',
          createdAt: now - 2000,
        },
        {
          text: 'Auth service validates Ed25519 tokens against cached SPKI public keys in production',
          source: 'task',
          createdAt: now - 1500,
        },
      ],
      existingMemory: [],
      existingUser: [],
      now,
    });

    expect(res.dedupedOut).toBeGreaterThanOrEqual(2);
    expect(res.themes.length).toBeGreaterThan(0);
    expect(res.promoteUser.some((t) => /terse/i.test(t))).toBe(true);
    expect(res.promoteMemory.some((t) => /Ed25519/i.test(t))).toBe(true);
  });

  it('persists dream diary entries and promotes durable insights for an agent', async () => {
    const { deps } = fakeDeps();
    const { task: t1 } = await delegate({ from: 'lead', to: 'coder', title: 'Token cache', brief: 'Fix cache' }, deps);
    await reportResult(
      t1.workerSessionId!,
      { summary: 'Auth service validates Ed25519 tokens against cached SPKI keys cleanly', status: 'done' },
      deps
    );
    const { task: t2 } = await delegate({ from: 'lead', to: 'coder', title: 'Token cache', brief: 'Re-verify' }, deps);
    await reportResult(
      t2.workerSessionId!,
      { summary: 'Auth service validates Ed25519 tokens against cached SPKI keys cleanly', status: 'done' },
      deps
    );

    expect((await listTasks({ to: 'coder' })).length).toBe(2);
    const dream = await dreamAgent('coder');
    expect(dream.lightCandidates).toBeGreaterThanOrEqual(2);

    const diary = await readDreamDiary('coder');
    expect(diary.length).toBe(1);
    expect(diary[0].narrative).toMatch(/Light Sleep/);

    const mem = await readMemory('memory', 'coder');
    expect(mem.entries.length).toBeGreaterThanOrEqual(1);
  });
});

describe('Skill Workshop stale detection & archival', () => {
  it('flags and archives old unpinned skills while protecting pinned skills', async () => {
    await saveSkill(
      'coder',
      {
        name: 'old-skill',
        description: 'Outdated helper',
        body: 'Run legacy check',
        writer: 'human',
        autoApprove: true,
      },
      'create'
    );
    await saveSkill(
      'coder',
      { name: 'pinned-skill', description: 'Core rule', body: 'Never skip tests', writer: 'human', autoApprove: true },
      'create'
    );
    await setSkillState('coder', 'pinned-skill', { pinned: true }, 'human');

    // Treat threshold as 0 days so newly created skills qualify as stale
    const stale = await staleSkills('coder', 0);
    expect(stale.map((s) => s.name)).toContain('old-skill');
    expect(stale.map((s) => s.name)).not.toContain('pinned-skill');

    const archived = await archiveStaleSkills('coder', 0);
    expect(archived).toContain('old-skill');
    expect(archived).not.toContain('pinned-skill');
  });
});

describe('Team Topologies', () => {
  it('exposes built-in presets with valid member graphs', () => {
    const all = listTopologies();
    expect(all.length).toBeGreaterThanOrEqual(5);
    const squad = getTopology('feature-squad');
    expect(squad?.members.some((m) => m.reportsTo === 'human')).toBe(true);
    expect(getTopology('does-not-exist')).toBeUndefined();
  });
});

describe('Cross-CLI transcript parsing & unified memory FTS5 recall', () => {
  it('extracts prose from Claude, Codex rollout, and OpenCode/generic JSONL formats', () => {
    const mixed = [
      JSON.stringify({ type: 'user', message: { content: 'Fix websocket reconnect' } }),
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Added exponential backoff to socket' }] },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Codex rollout verified reconnect loop' }],
        },
      }),
      JSON.stringify({ role: 'assistant', content: 'OpenCode generic line confirming heartbeat fix' }),
    ].join('\n');

    const text = transcriptText(mixed);
    expect(text).toContain('Fix websocket reconnect');
    expect(text).toContain('Added exponential backoff to socket');
    expect(text).toContain('Codex rollout verified reconnect loop');
    expect(text).toContain('OpenCode generic line confirming heartbeat fix');
  });

  it('indexes MEMORY.md and USER.md into FTS5 and recalls relevant context', async () => {
    await mutateMemory(
      'memory',
      { op: 'add', text: 'Use PostgreSQL advisory locks for billing webhook idempotency' },
      { writer: 'human' },
      { agentId: 'coder' }
    );
    await mutateMemory(
      'user',
      { op: 'add', text: 'User prefers zero external npm dependencies when built-in node modules suffice' },
      { writer: 'human' },
      { agentId: 'coder' }
    );

    await indexMemoryDocs('coder');
    const hits = await recallRelevantContext('coder', 'billing webhook idempotency advisory locks');
    expect(hits.length).toBeGreaterThanOrEqual(1);
    expect(hits[0].toLowerCase()).toContain('advisory');
  });

  it('recalls nothing for common words alone, and only this project and the own notes', async () => {
    const said = 'Apa yang paling menentukan: struk kasir dicetak lewat printer bluetooth';
    addSummary('coder', 's-1', said, { caseName: 'kasir' });
    addSummary('coder', 's-2', said, { caseName: 'kasir' });
    const recall = (q: string, caseName: string) => recallRelevantContext('coder', q, { caseName });
    expect(await recall('Bagian ini yang paling perlu dites apa?', 'kasir')).toEqual([]);
    expect(await recall('Kenapa printer bluetooth mati?', 'kasir')).toHaveLength(1);
    expect(await recall('Kenapa printer bluetooth mati?', 'toko')).toEqual([]);
  });
});
