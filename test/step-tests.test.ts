/** The behaviour judge: tests by another agent, red before the code, fixed for its maker, and really run. */
import { afterEach, beforeEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { agentsRoot, createAgent, updateAgent } from '../src/agents/agent-store.js';
import { putDoc, resetConclaveHubDbForTests } from '../src/agents/conclavehub-db.js';
import {
  BY_SERVER,
  cancelTask,
  delegate,
  rejectTask,
  reportResult,
  type DelegationDeps,
  workerPrompt,
} from '../src/agents/delegation.js';
import { addFinalTests, LOSE_ANSWER, putTests, startsFrom, testsNote, testsOf } from '../src/agents/step-tests.js';
import { getTask, listTasks, type Task } from '../src/agents/task-store.js';
import { updateWorktree } from '../src/agents/verify-gate.js';
import { createWorkspace } from '../src/agents/workspace-store.js';
import { createChatService } from '../src/web/chat-service.js';
import { getCasesDir } from '../src/config/cases-dir.js';

const CASE = 'step-tests-case';
const dir = join(getCasesDir(), CASE);
const trees = join(getCasesDir(), `${CASE}-trees`);
const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd })
    .toString()
    .trim();
const put = async (root: string, files: Record<string, string>) => {
  for (const [f, text] of Object.entries(files)) {
    await fs.mkdir(join(root, f, '..'), { recursive: true });
    await fs.writeFile(join(root, f), text);
  }
};
const TEST =
  "const t = require('node:test'); const assert = require('node:assert');\nt('adds', () => assert.equal(require('../sum.js')(1, 2), 3));\n";
const origin = { workspace: 'ws', channel: 'general', thread: 'm-steptests' };
let n = 0;
const deps: DelegationDeps = {
  startWorker: async (t) => {
    const path = join(trees, t.id);
    if (!(await fs.stat(path).catch(() => null))) git(dir, 'worktree', 'add', '-q', '-b', `b-${t.id}`, path);
    const tests = startsFrom(t);
    if (tests) expect(await updateWorktree(path, dir, tests)).toBe(true);
    await putTests(t, path);
    return { sessionId: `s-${++n}`, worktreePath: path };
  },
  hasRepository: async () => true,
  sessionAlive: () => true,
  sessionCostUsd: () => 0,
  stopSession: async () => {},
  cleanupWorktree: async (_case, id) => void git(dir, 'worktree', 'remove', '--force', join(trees, id)),
  mergeWorktree: async (t) => {
    git(t.worktreePath!, 'add', '-A');
    git(t.worktreePath!, 'commit', '-q', '--allow-empty', '-m', 'work');
    git(dir, 'merge', '-q', `b-${t.id}`);
  },
  pickCli: async (t) => ({ cli: 'opencode', model: `m${(t.triedClis ?? []).length + 1}` }),
  notify: () => {},
};
const live = async (t: Task) => (await getTask(t.id))!;
const done = (extra = {}) => ({ status: 'done', summary: 'ok', ...extra });
const report = async (t: Task, extra = {}) => reportResult((await live(t)).workerSessionId!, done(extra), deps);
const plan = async (drills = false) => {
  const base = { from: 'human', caseName: CASE, origin, worktree: true };
  const w = await delegate({ ...base, to: 'rev', title: 'T', brief: 'tests', testsFor: 'step-1', drills }, deps);
  const m = await delegate(
    {
      ...base,
      to: 'dev',
      title: 'M',
      brief: 'make',
      planStepId: 'step-1',
      testsExpected: 'sum',
      dependsOn: [w.task.id],
    },
    deps
  );
  return { writer: await live(w.task), maker: m.task };
};
/** The writer is through: the maker runs with the tests in its worktree. */
const started = async () => {
  const p = await plan();
  await put(p.writer.worktreePath!, { 'test/sum.test.js': TEST });
  await report(p.writer);
  return { ...p, maker: await live(p.maker) };
};

beforeEach(async () => {
  await fs.rm(agentsRoot(), { recursive: true, force: true });
  await fs.rm(dir, { recursive: true, force: true });
  await fs.rm(trees, { recursive: true, force: true });
  resetConclaveHubDbForTests();
  await put(dir, { 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) });
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'start');
  putDoc('project-checks', CASE, { ids: ['js-test'], by: 'rev' }, 1);
  for (const id of ['rev', 'dev']) await createAgent({ id, name: id, role: id });
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
  await fs.rm(trees, { recursive: true, force: true });
});

it('refuses tests that prove nothing, and code among them', async () => {
  const { writer, maker } = await plan();
  const wt = writer.worktreePath!;
  await expect(report(writer)).rejects.toThrow('No test file was added');
  await put(wt, { 'test/sum.test.js': "require('node:test')('ok', () => require('node:assert').ok(1));\n" });
  await expect(report(writer)).rejects.toThrow('pass although the work is not done yet');
  await put(wt, { 'test/sum.test.js': TEST, 'sum.js': 'module.exports = (a, b) => a + b;\n' });
  await expect(report(writer)).rejects.toThrow(/take these back out.*: sum\.js/);
  expect((await live(maker)).state).toBe('blocked');
  // Still wrong the fourth time: another model writes them, twice at most. Then the plan goes on without them.
  await report(writer);
  expect(await live(writer)).toMatchObject({ state: 'running', model: 'm2' });
  for (let i = 0; i < 8 && (await live(writer)).state === 'running'; i++) await report(writer).catch(() => {});
  expect(await live(writer)).toMatchObject({ state: 'failed' });
  expect(await live(maker)).toMatchObject({ state: 'running' });
  await expect(report(maker)).resolves.toBeDefined();
});

it('gives the maker red tests, and takes the step once they are green', async () => {
  const { writer, maker } = await started();
  expect((await live(writer)).state).toBe('done');
  expect(git(dir, 'branch', '--list', `b-${writer.id}`)).toBe('');
  expect(await fs.readFile(join(maker.worktreePath!, 'test/sum.test.js'), 'utf8')).toBe(TEST);
  expect(workerPrompt(maker, 'Lead')).toContain(
    'already in your worktree, written before the work started: test/sum.test.js'
  );
  await expect(report(maker)).rejects.toThrow('[CHECKS_FAILED]');
  await put(maker.worktreePath!, { 'sum.js': 'module.exports = (a, b) => a + b;\n' });
  await report(maker);
  expect(await live(maker)).toMatchObject({ state: 'done' });
  expect(await fs.readFile(join(dir, 'test/sum.test.js'), 'utf8')).toBe(TEST);
});

it('undoes a maker that empties, removes or bypasses the tests', async () => {
  const { maker } = await started();
  const wt = maker.worktreePath!;
  await put(wt, { 'test/sum.test.js': "require('node:test')('ok', () => {});\n" });
  await expect(report(maker)).rejects.toThrow('[TESTS_LOCKED]');
  expect(await fs.readFile(join(wt, 'test/sum.test.js'), 'utf8')).toBe(TEST);

  await fs.rm(join(wt, 'test'), { recursive: true });
  await put(wt, {
    'own/a.test.js': "require('node:test')('ok', () => {});\n",
    'package.json': JSON.stringify({ scripts: { test: 'node --test own/a.test.js' } }),
  });
  await report(maker);
  expect(await live(maker)).toMatchObject({ verifyFeedback: expect.stringContaining('[TESTS_NOT_RUN]') });
  expect(await fs.readFile(join(wt, 'test/sum.test.js'), 'utf8')).toBe(TEST);
});

it('has a fault in a finished step shown by a test before anybody repairs it', async () => {
  await createAgent({ id: 'qa', name: 'qa', role: 'Reviewer' });
  await createWorkspace({ id: 'ws', name: 'W', caseName: CASE, agents: ['qa', 'dev'] });
  const { maker } = await started();
  await put(maker.worktreePath!, { 'sum.js': 'module.exports = (a, b) => a + b;\n' });
  await expect(report(maker)).resolves.toMatchObject({ state: 'done' });

  const fix = { from: 'human', to: 'dev', title: 'Text is joined', brief: "sum('1', 2) gives '12'", caseName: CASE };
  const { task } = await delegate({ ...fix, origin, planStepId: 'step-1', worktree: true }, deps);
  expect(task.state).toBe('blocked');
  const shown = await live({ id: task.dependsOn![0] } as Task);
  expect(shown).toMatchObject({ to: 'qa', testsFor: 'step-1', state: 'running' });
  const more = TEST.replace('adds', 'adds text').replace('(1, 2)', "('1', 2)");
  await put(shown.worktreePath!, { 'test/text.test.js': more });
  await report(shown);
  expect(testsOf(await live(task))?.files.sort()).toEqual(['test/sum.test.js', 'test/text.test.js']);
  await put((await live(task)).worktreePath!, { 'sum.js': 'module.exports = (a, b) => Number(a) + b;\n' });
  await report(task);
  expect(await fs.readFile(join(dir, 'test/text.test.js'), 'utf8')).toBe(more);
});

it('keeps what the writer of the tests corrects in the files the Lead names, also for later work', async () => {
  await updateAgent('rev', { role: 'Reviewer' });
  const { maker } = await started();
  await put(maker.worktreePath!, { 'sum.js': 'module.exports = (a, b) => a + b;\n' });
  await report(maker);

  const right = TEST.replace('(1, 2), 3', '(2, 2), 4');
  const correct = async (to: string, title: string, scope: string, text: string) => {
    const step = { from: 'human', to, title, brief: title, scope, caseName: CASE, origin, planStepId: 'step-1' };
    const { task } = await delegate({ ...step, worktree: true }, deps);
    for (const id of (await live(task)).dependsOn ?? []) await cancelTask(id, 'human', deps);
    const t = await live(task);
    if (t.state !== 'running') return t;
    await put(t.worktreePath!, { 'test/sum.test.js': text });
    await report(t);
    return live(t);
  };
  const file = () => fs.readFile(join(dir, 'test/sum.test.js'), 'utf8');
  // Not named in the scope: put back.
  await correct('rev', 'Look around', 'sum.js', right);
  expect(await file()).toBe(TEST);
  expect(await correct('rev', 'Correct the count', 'test/sum.test.js only', right)).toMatchObject({ state: 'done' });
  expect(await file()).toBe(right);
  // The corrected text is the locked one now.
  await correct('rev', 'Look again', 'sum.js', TEST);
  expect(await file()).toBe(right);
  // Red until the code follows: taken all the same, as it holds nothing but tests.
  const ahead = right.concat("t('has a name', () => assert.equal(require('../sum.js').label, 'sum'));\n");
  expect(await correct('rev', 'Ask for a name', 'test/sum.test.js only', ahead)).toMatchObject({ state: 'done' });
  expect(await file()).toBe(ahead);
  // The maker gets nowhere with the same scope.
  await correct('dev', 'Loosen it', 'test/sum.test.js', "require('node:test')('ok', () => {});\n").catch(() => {});
  expect(await file()).toBe(ahead);
});

it('lets the Lead unlock a wrong test, and nobody else', async () => {
  const { maker } = await started();
  await reportResult(maker.workerSessionId!, { status: 'blocked', summary: 'sum(1, 2) should be 4' }, deps);
  expect(await live(maker)).toMatchObject({ state: 'review', reason: 'the worker is stuck' });
  await rejectTask(maker.id, 'human', 'the test is wrong', deps, true);
  const again = await live(maker);
  expect(testsOf(again)).toBeUndefined();
  const fixed = TEST.replace('2), 3', '2), 4');
  await put(again.worktreePath!, { 'test/sum.test.js': fixed, 'sum.js': 'module.exports = () => 4;\n' });
  await report(again);
  expect(await fs.readFile(join(again.worktreePath!, 'test/sum.test.js'), 'utf8')).toBe(fixed);
});

it('asks for every drill: a test with its mark, or the reason why not', async () => {
  const { writer } = await plan(true);
  const wt = writer.worktreePath!;
  await put(wt, { 'test/sum.test.js': `// drill:kill is covered\n${TEST.replace("t('adds'", "t.skip('adds'")}` });
  await expect(report(writer)).rejects.toThrow('a skipped test proves nothing');
  await put(wt, { 'test/sum.test.js': `// drill:kill is covered\n${TEST.replace('adds', 'adds drill:totals')}` });
  await expect(report(writer, { skipped_drills: ['phone: no page at all'] })).rejects.toThrow(
    /No test and no reason for: drill:many .*drill:kill .*drill:resend .*drill:together [^:]*:[^;]*\. Write/
  );
  const why = ['many', 'kill', 'resend', 'typing', 'together', 'phone'].map((d) => `${d}: it is one pure function`);
  const good = await fs.readFile(join(wt, 'test/sum.test.js'), 'utf8');
  await put(wt, { 'test/sum.test.js': `require('${'playwright'}');\n${good}` });
  await expect(report(writer, { skipped_drills: why })).rejects.toThrow('The tests could not run');
  await put(wt, { 'test/sum.test.js': good });
  await report(writer, { skipped_drills: why });
  expect((await live(writer)).state).toBe('done');
});

it('takes the resend drill of a page only when it loses the answer of something new', async () => {
  await put(dir, { 'server.js': "route('/api/debts/:id/paid');\n" });
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'app');
  const { writer } = await plan(true);
  const skipped_drills = ['many', 'kill', 'typing', 'together', 'totals'].map((d) => `${d}: not in this small test`);
  const write = (extra: string) =>
    put(writer.worktreePath!, {
      'test/sum.test.js': `${TEST.replace('adds', 'drill:phone')}${TEST.split('\n')[1].replace('adds', 'drill:resend')}\n${extra}`,
    });
  const call = (address: string) => `const x = (page) => loseAnswer(page, ${address}, () => page.click('b'));\n`;
  // Neither "partial" nor "blocked" gets around it, and every fault is named at once.
  await write("t.skip('later');\n");
  await expect(report(writer, { status: 'partial', skipped_drills: skipped_drills.slice(1) })).rejects.toThrow(
    /can be skipped[^]*reason for: drill:many[^]*does not lose an answer/
  );
  await write(LOSE_ANSWER.js.replace('await route.abort()', 'await route.continue()') + call("'**/payments'"));
  await expect(report(writer, { skipped_drills })).rejects.toThrow('does not lose an answer');
  await write(`${LOSE_ANSWER.js}\n${call("'**/api/debts/*/paid'")}`);
  await expect(report(writer, { skipped_drills })).rejects.toThrow('was there before this work');
  await write(`${LOSE_ANSWER.js.replaceAll("'", '"')}\n${call('`**/api/debts/${1}/payments`')}`);
  // A try that was refused later on left its tests as a commit: the address is new all the same.
  await put(writer.worktreePath!, { 'test/support/http.js': "exports.pay = '/api/debts/1/payments';\n" });
  git(writer.worktreePath!, 'add', '-A');
  git(writer.worktreePath!, 'commit', '-q', '-m', 'earlier try');
  await report(writer, { skipped_drills });
  expect((await live(writer)).state).toBe('done');
});

it('takes the tests of a whole checklist; those of a number without code wait for the end', async () => {
  const { task } = await delegate(
    {
      from: 'human',
      to: 'rev',
      caseName: CASE,
      origin,
      worktree: true,
      title: 'T',
      brief: 'tests',
      testsFor: 'plan',
      testSteps: { '1.2': 'step-2' },
    },
    deps
  );
  const wt = (await live(task)).worktreePath!;
  const group = (step: string, file: string) => ({ step, files: [`test/${file}.test.js`], expects: [`${file} works`] });
  await put(wt, { 'helpers/x.js': '1;\n', 'test/sum.test.js': TEST, 'test/doc.test.js': TEST });
  // Every fault at once: a refusal is dear.
  const early = report(task, { test_files: [group('1.1', 'doc')] });
  await expect(early).rejects.toThrow(/test\/support\/: helpers\/x\.js[^]*No test file in test_files for: 1\.2/);
  await fs.rm(join(wt, 'helpers'), { recursive: true });
  await report(task, { test_files: [group('1.1', 'doc'), group('1.2', 'sum'), group('final', 'end')] }).catch(() => {});
  await put(wt, {
    'test/support/http.js': 'exports.assert = 1;\n',
    'test/end.test.js': `require('../support/http.js');\n${TEST}`,
  });
  await expect(
    report(task, { test_files: [group('1.1', 'doc'), group('1.2', 'sum'), group('final', 'end')] })
  ).rejects.toThrow('test/end.test.js imports ../support/http.js, the file is test/support/http.js');
  await put(wt, { 'test/end.test.js': `require('./support/http.js');\nconst code = "require('./http.js')";\n${TEST}` });
  // ConclaveHub stopped while it split the tests up: half of them are out of sight.
  git(wt, 'add', '-A');
  git(wt, 'commit', '-q', '-m', 'whole');
  git(wt, 'symbolic-ref', `refs/conclavehub/taking-${task.id}`, `refs/heads/${git(wt, 'branch', '--show-current')}`);
  git(wt, 'checkout', '-q', '--detach', 'HEAD~1');
  const shared = (g: ReturnType<typeof group>) => ({ ...g, files: [...g.files, 'test/support/http.js'] });
  await report(task, { test_files: [group('1.1', 'doc'), shared(group('1.2', 'sum')), shared(group('final', 'end'))] });
  const taken = await live(task);
  expect(taken.state).toBe('done');
  expect(taken.result!.test_files).toEqual([
    group('1.2', 'sum'),
    { step: 'final', files: ['test/end.test.js', 'test/doc.test.js'], expects: ['end works', 'doc works'] },
  ]);
  // What tests share is no number's own, and no maker may change it.
  expect(testsOf({ ...taken, testsFor: undefined, planStepId: 'step-2' })!.files).toEqual([
    'test/sum.test.js',
    'test/support/http.js',
  ]);

  // The user corrects one test: only that one is named, the rest stays as it was taken.
  const { task: again } = await delegate(
    {
      from: 'human',
      to: 'rev',
      caseName: CASE,
      origin,
      worktree: true,
      title: 'C',
      brief: 'fix',
      drills: true,
      testsFor: 'plan',
      testSteps: { '1.2': 'step-2' },
    },
    deps
  );
  const wt2 = (await live(again)).worktreePath!;
  await fs.rm(join(wt2, 'test/sum.test.js'));
  await expect(report(again)).rejects.toThrow('These tests are gone, put them back: test/sum.test.js');
  await put(wt2, { 'test/sum.test.js': TEST.replace('3)', '3, "sum")') });
  await report(again, { test_files: [{ ...group('1.2', 'sum'), expects: ['adds, with a reason'] }] });
  expect((await live(again)).result!.test_files).toEqual([
    { step: '1.2', files: ['test/sum.test.js'], expects: ['adds, with a reason'] },
    { step: 'final', files: ['test/end.test.js', 'test/doc.test.js'], expects: [] },
  ]);
});

it('takes the tests of a checklist without the lead reading them', async () => {
  await createAgent({ id: 'boss', name: 'boss', role: 'Lead' });
  await createWorkspace({ id: 'ws', name: 'W', caseName: CASE, agents: ['boss', 'rev', 'dev'], lead: 'boss' });
  const input = { to: 'rev', caseName: CASE, origin, worktree: true, title: 'T', brief: 'tests' };
  const { task } = await delegate({ ...input, from: 'boss', testsFor: 'plan', testSteps: { '1': 'step-1' } }, deps);
  await put((await live(task)).worktreePath!, { 'test/sum.test.js': TEST });
  await report(task, { test_files: [{ step: '1', files: ['test/sum.test.js'], expects: ['adds'] }] });
  const end = await live(task);
  expect(end.state).toBe('done');
  expect(end.result!.evidence.join()).toMatch(/\[red\] 1: [^]*sum/);
});

it('asks no maker for tests that are there already', async () => {
  const { maker } = await started();
  // They reached the main branch by another way: the maker's own change holds no test then.
  git(dir, 'merge', '-q', testsOf(maker)!.commit);
  await put(maker.worktreePath!, { 'sum.js': 'module.exports = (a, b) => a + b;\n' });
  await report(maker);
  expect((await live(maker)).state).toBe('done');
});

it('lets whoever wrote the tests judge a stuck step, and correct a wrong test', async () => {
  await createAgent({ id: 'boss', name: 'boss', role: 'Lead' });
  await createWorkspace({ id: 'ws', name: 'W', caseName: CASE, agents: ['boss', 'rev', 'dev'], lead: 'boss' });
  await updateAgent('rev', { role: 'QA' });
  const { maker } = await started();
  const lead: string[] = [];
  const chat = createChatService({
    start: async (_ws, agent) => (lead.push(agent.id), `c-${agent.id}`),
    send: async (id) => void lead.push(id),
    alive: () => true,
    working: () => false,
    broadcast: () => {},
    persistSessions: false,
    delegateStep: async (_ws, s) => (await delegate({ ...s, from: 'human', caseName: CASE }, deps)).task.id,
    sendBack: (id, why) => rejectTask(id, BY_SERVER, why, deps),
  });
  const stuck = await reportResult(
    maker.workerSessionId!,
    { status: 'blocked', summary: 'should be 4', needs_fix: ['test/sum.test.js: should be 4'] },
    deps
  );
  await chat.taskChanged(stuck, 'review');
  const judge = (await listTasks()).find((t) => t.judges === maker.id)!;
  expect(judge).toMatchObject({ to: 'rev', state: 'running', scope: 'test/sum.test.js' });
  expect(workerPrompt(judge, 'x')).toContain('should be 4');
  expect(workerPrompt(judge, 'x')).not.toContain('build what they ask for');
  // Seen again meanwhile (a restart): nobody is asked twice.
  await chat.taskChanged(await live(maker), 'review');
  expect((await listTasks()).filter((t) => t.judges)).toHaveLength(1);

  const fixed = TEST.replace('2), 3', '2), 4');
  await put(judge.worktreePath!, { 'test/sum.test.js': fixed });
  const said = await reportResult(
    judge.workerSessionId!,
    { status: 'blocked', summary: 'the test was wrong, it is 4; the code is not here' },
    deps
  );
  expect(said.state).toBe('done');
  await chat.taskChanged(said, 'done');
  const again = await live(maker);
  expect(again).toMatchObject({ state: 'running', revisions: 1 });
  expect(again.verifyFeedback).toMatch(/^ConclaveHub sent it back: [^]*it is 4/);
  // It reads the corrected test, not the old one. The main branch has none yet: red there, it would stop everybody.
  expect(await fs.readFile(join(again.worktreePath!, 'test/sum.test.js'), 'utf8')).toBe(fixed);
  await expect(fs.stat(join(dir, 'test/sum.test.js'))).rejects.toThrow('ENOENT');
  await put(again.worktreePath!, { 'sum.js': 'module.exports = () => 4;\n' });
  // A remark about others does not hold back work that passes its tests.
  await report(again, { needs_fix: ['1: two commits look alike'] });
  expect((await live(maker)).state).toBe('done');
  expect(await fs.readFile(join(dir, 'test/sum.test.js'), 'utf8')).toBe(fixed);
  expect(lead).toEqual([]);
});

it('keeps the test written before the work when a maker wrote one of the same name', async () => {
  await put(dir, { 'test/end.test.js': '// before\n' });
  git(dir, 'checkout', '-q', '-b', 'tests');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'tests');
  const commit = git(dir, 'rev-parse', 'HEAD').trim();
  git(dir, 'checkout', '-q', '-');
  await put(dir, { 'test/end.test.js': '// by the maker\n', 'app.js': '1;\n' });
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'work');
  putDoc('step-tests', origin.thread, { final: { commit, files: ['test/end.test.js'], at: 1 } }, 1);
  expect(testsNote({ planStepId: 'step-2', origin } as Task)).toContain('write no test files');
  await addFinalTests(origin, CASE);
  expect(await fs.readFile(join(dir, 'test/end.test.js'), 'utf8')).toBe('// before\n');
  expect(await fs.readFile(join(dir, 'app.js'), 'utf8')).toBe('1;\n');
  expect(git(dir, 'status', '--porcelain').trim()).toBe('');
});
