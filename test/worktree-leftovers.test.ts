import { afterEach, beforeEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { resetConclaveHubDbForTests } from '../src/agents/conclavehub-db.js';
import { agentsRoot, createAgent } from '../src/agents/agent-store.js';
import { cancelTask, delegate, type DelegationDeps } from '../src/agents/delegation.js';
import { emptyLeftovers } from '../src/agents/worktree-leftovers.js';
import { getCasesDir } from '../src/config/cases-dir.js';

const CASE = 'leftover-case';
const dir = join(getCasesDir(), CASE);
const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd }).toString();
const clean = () => fs.rm(dir, { recursive: true, force: true });

beforeEach(async () => {
  await fs.rm(agentsRoot(), { recursive: true, force: true });
  await clean();
  resetConclaveHubDbForTests();
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(join(dir, '.gitignore'), 'node_modules\n.env\n.claude\ntrees\n');
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'start');
  await createAgent({ id: 'dev', name: 'dev', role: 'dev' });
});
afterEach(clean);

it('names only worktrees that hold nothing the project lacks', async () => {
  const deps: DelegationDeps = {
    startWorker: async (t) => {
      const path = join(dir, 'trees', t.title);
      git(dir, 'worktree', 'add', '-q', '-b', t.title, path);
      return { sessionId: `s-${t.title}`, worktreePath: path };
    },
    hasRepository: async () => true,
    sessionAlive: () => true,
    sessionCostUsd: () => 0,
    stopSession: async () => {},
    pickCli: async () => ({ cli: 'opencode' }),
    notify: () => {},
  };
  const holds: Record<string, (path: string) => Promise<unknown>> = {
    empty: async (p) => {
      await fs.mkdir(join(p, '.claude'));
      await fs.writeFile(join(p, '.claude/settings.local.json'), '{}');
      await fs.mkdir(join(p, 'node_modules'));
      await fs.writeFile(join(p, 'node_modules/x.js'), '');
    },
    changed: (p) => fs.writeFile(join(p, 'new.txt'), 'x'),
    ignored: (p) => fs.writeFile(join(p, '.env'), 'x'),
    unmerged: async (p) => git(p, 'commit', '-q', '--allow-empty', '-m', 'work'),
    open: async () => {},
  };
  for (const [title, fill] of Object.entries(holds)) {
    const { task } = await delegate(
      { from: 'human', to: 'dev', title, brief: 'B', caseName: CASE, worktree: true },
      deps
    );
    await fill(join(dir, 'trees', title));
    await cancelTask(task.id, 'human', deps);
  }
  const open = (path: string) => path.endsWith('open');
  expect(await emptyLeftovers(open)).toEqual([]);
  const later = Date.now() + 2 * 60 * 60_000;
  expect((await emptyLeftovers(open, later)).map((t) => t.title)).toEqual(['empty']);
});
