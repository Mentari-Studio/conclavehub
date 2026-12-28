import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentsRoot, createAgent } from '../src/agents/agent-store.js';
import { resetConclaveHubDbForTests } from '../src/agents/conclavehub-db.js';
import { setEstop } from '../src/agents/estop.js';
import { writeOrg, ORG_ROOT } from '../src/agents/org-store.js';
import { delegate, reportResult, workerPrompt, type DelegationDeps } from '../src/agents/delegation.js';
import { getTask } from '../src/agents/task-store.js';
import {
  firstCommit,
  ProjectNotReady,
  redTests,
  runVerifyCommand,
  startRepository,
} from '../src/agents/verify-gate.js';

describe('names of red tests', () => {
  it('reads them from the common runners', () => {
    expect(redTests('ok 1 - fine\nnot ok 2 - greets by name\n  ---\nnot ok 3 - later # TODO')).toEqual([
      'greets by name',
      'later',
    ]);
    expect(redTests('✔ fine (1ms)\n✖ greets by name (0.42ms)\n✖ failing tests:')).toEqual(['greets by name']);
    expect(redTests('FAILED test/test_a.py::test_x - assert 1')).toEqual(['test/test_a.py::test_x']);
    expect(redTests('--- FAIL: TestSum (0.00s)')).toEqual(['TestSum']);
    expect(redTests('all good, 0 failed')).toEqual([]);
  });

  it('puts them first, however long the output after them is', async () => {
    const res = await runVerifyCommand('echo "not ok 1 - early"; seq 1 5000; exit 1', process.cwd());
    expect(res.failed).toEqual(['early']);
    expect(res.outputTail.startsWith('Red: early\n')).toBe(true);
  });
});

describe('a project folder without git', () => {
  it('gets a repository when it is empty, and is left alone when it has files', async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), 'no-git-'));
    try {
      await fs.writeFile(join(dir, 'notes.txt'), 'mine');
      await expect(startRepository(dir)).rejects.toThrow('not a git repository');
      expect(await fs.readdir(dir)).toEqual(['notes.txt']);
      await fs.rm(join(dir, 'notes.txt'));
      // What ConclaveHub puts in every new project is nobody's work.
      await fs.mkdir(join(dir, '.claude'));
      await fs.mkdir(join(dir, 'src'));
      await fs.writeFile(join(dir, 'CLAUDE.md'), 'rules');
      await fs.writeFile(join(dir, 'src/a.js'), 'mine');
      await expect(startRepository(dir)).rejects.toThrow('not a git repository');
      await fs.rm(join(dir, 'src/a.js'));
      // Codex and OpenCode agents were there before the first plan.
      for (const f of [
        '.agents/skills/conclavehub/SKILL.md',
        '.agents/hooks.json',
        '.opencode/plugin/conclavehub-turn-end.js',
        '.opencode/node_modules/x/i.js',
      ]) {
        await fs.mkdir(join(dir, f, '..'), { recursive: true });
        await fs.writeFile(join(dir, f), 'x');
      }
      await fs.writeFile(join(dir, '.opencode/.gitignore'), 'node_modules\n.gitignore\n');
      await fs.mkdir(join(dir, '.agents/skills/mine'));
      await fs.writeFile(join(dir, '.agents/skills/mine/SKILL.md'), 'mine');
      await expect(startRepository(dir)).rejects.toThrow('not a git repository');
      await fs.rm(join(dir, '.agents/skills/mine'), { recursive: true });
      await startRepository(dir);
      expect(
        execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' }).replace(/.*\.claude.*\n/, '')
      ).toBe('');
      const kept = execFileSync('git', ['ls-files'], { cwd: dir, encoding: 'utf8' }).trim().split('\n');
      expect(kept).toEqual(['.gitignore', 'CLAUDE.md']);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('verify-gate harness', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(join(tmpdir(), 'conclavehub-verify-gate-'));
    await fs.rm(join(agentsRoot()), { recursive: true, force: true });
    resetConclaveHubDbForTests();
    await setEstop(false).catch(() => {});
  });

  afterEach(async () => {
    resetConclaveHubDbForTests();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('an empty project gets a first commit; uncommitted files are left to the user, and no model is blamed', async () => {
    const git = (...a: string[]) => execFileSync('git', a, { cwd: dir }).toString().trim();
    git('init', '-q');
    await fs.writeFile(join(dir, '.env'), 'SECRET=1');
    await expect(firstCommit(dir)).rejects.toThrow('Commit them once');
    await fs.rm(join(dir, '.env'));
    await firstCommit(dir);
    await firstCommit(dir);
    expect(git('rev-list', '--count', 'HEAD')).toBe('1');
    expect(git('ls-files')).toBe('.gitignore');

    await createAgent({ id: 'worker', name: 'Worker', role: 'w' });
    let tries = 0;
    const { task } = await delegate(
      { from: ORG_ROOT, to: 'worker', title: 'T', brief: 'b' },
      {
        startWorker: async () => {
          tries++;
          throw new ProjectNotReady('Commit them once');
        },
        sessionAlive: () => true,
        sessionCostUsd: () => 0,
        stopSession: async () => {},
        pickCli: async () => ({ cli: 'claude' }),
        notify: () => {},
      }
    );
    expect(await getTask(task.id)).toMatchObject({ state: 'failed', reason: 'Commit them once' });
    expect(tries).toBe(1);
  });

  it('runVerifyCommand captures exit code and output tail', async () => {
    const ok = await runVerifyCommand('echo verify-ok', dir);
    expect(ok.ok).toBe(true);
    expect(ok.exitCode).toBe(0);
    expect(ok.outputTail).toContain('verify-ok');

    const bad = await runVerifyCommand('echo type-error >&2; exit 2', dir);
    expect(bad.ok).toBe(false);
    expect(bad.exitCode).toBe(2);
    expect(bad.outputTail).toContain('type-error');
  });

  it('requeues with verifyFeedback on failure, attaches evidence on pass, and fails after maxVerifyRetries', async () => {
    await createAgent({ id: 'lead', name: 'Lead', role: 'Lead', preferredCli: 'claude' });
    await createAgent({ id: 'worker', name: 'Worker', role: 'Worker', preferredCli: 'codex' });
    await writeOrg({ nodes: { lead: { reportsTo: ORG_ROOT }, worker: { reportsTo: 'lead' } } });

    let sessionSeq = 0;
    let verifyPass = false;
    const prompts: string[] = [];

    const deps: DelegationDeps = {
      async startWorker(task) {
        prompts.push(workerPrompt(task, 'Lead'));
        return { sessionId: `sess-${++sessionSeq}` };
      },
      sessionAlive: () => true,
      sessionCostUsd: () => 0,
      stopSession: async () => {},
      pickCli: async (_t, agent) => ({ cli: agent.preferredCli }),
      notify: () => {},
      maxVerifyRetries: 1,
      verifyResult: async () =>
        verifyPass
          ? { ok: true, command: 'npm test', exitCode: 0, outputTail: 'all passed', durationMs: 42 }
          : {
              ok: false,
              command: 'npm test',
              exitCode: 1,
              outputTail: 'FAIL src/foo.ts: expected 2 got 1',
              durationMs: 15,
            },
    };

    const { task } = await delegate(
      { from: 'lead', to: 'worker', title: 'Fix foo', brief: 'Update foo() to return 2' },
      deps
    );
    expect(task.state).toBe('running');
    expect(task.workerSessionId).toBe('sess-1');

    // The first failure goes back to the same worker, the second restarts it as sess-2 with the error.
    const first = () =>
      reportResult('sess-1', { status: 'done', summary: 'Updated foo', files: ['src/foo.ts'], evidence: [] }, deps);
    await expect(first()).rejects.toThrow('FAIL src/foo.ts: expected 2 got 1');
    expect((await getTask(task.id))?.workerSessionId).toBe('sess-1');
    const afterFirst = await first();
    expect(afterFirst.state).toBe('queued');
    expect(afterFirst.verifyFeedback).toContain('FAIL src/foo.ts: expected 2 got 1');
    expect(prompts.length).toBe(2);
    expect(prompts[1]).toContain('PREVIOUS ATTEMPT FAILED VERIFICATION');
    expect(prompts[1]).toContain('FAIL src/foo.ts: expected 2 got 1');

    // Attempt 2 passes verification -> done with verify evidence
    verifyPass = true;
    const afterSecond = await reportResult(
      'sess-2',
      { status: 'done', summary: 'Fixed foo', files: ['src/foo.ts'], evidence: [] },
      deps
    );
    expect(afterSecond.state).toBe('done');
    expect(afterSecond.verifyFeedback).toBeUndefined();
    expect(afterSecond.result?.evidence.some((e) => e.includes('[verify] npm test passed'))).toBe(true);

    // Exhausting maxVerifyRetries -> failed
    verifyPass = false;
    const { task: task2 } = await delegate(
      { from: 'lead', to: 'worker', title: 'Fix bar', brief: 'Update bar()' },
      deps
    );
    expect(task2.workerSessionId).toBe('sess-3');
    const tryOne = () => reportResult('sess-3', { status: 'done', summary: 'Try 1', files: [], evidence: [] }, deps);
    await expect(tryOne()).rejects.toThrow('[CHECKS_FAILED]');
    await tryOne();
    const finalFail = await reportResult('sess-4', { status: 'done', summary: 'Try 2', files: [], evidence: [] }, deps);
    expect(finalFail.state).toBe('failed');
    expect(finalFail.reason).toContain('verify failed after 2 attempts');
  });
});
