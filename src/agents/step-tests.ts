/**
 * @fileoverview The behaviour judge of a plan: the reviewer (or the Lead, when the team has none) writes the tests from
 * what the checklist promises, before the code exists and before the user approves it. The server takes them only while they fail, keeps them as a commit, puts them back
 * when the maker touched them, and breaks them on purpose once to see that the green run really runs them.
 */
import { execFile } from 'node:child_process';
import { access, readFile, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { promisify } from 'node:util';
import { AgentStoreError, getAgent } from './agent-store.js';
import { getDoc, putDoc } from './conclavehub-db.js';
import { isQaRole } from './final-gate.js';
import { judge, NOT_SET_UP, TEST_CODE, verifyStep } from './project-checks.js';
import { listTasks, type Task, type TaskOrigin, type TaskResult } from './task-store.js';
import {
  changedInWorktree,
  resolveVerifyRecipe,
  runVerifyCommand,
  TEST_FILES,
  type VerifyRunResult,
} from './verify-gate.js';
import { resolveCasePath } from '../web/routes/case-routes.js';
import { gitSpawnAllowed } from '../utils/git-availability.js';

const execFileAsync = promisify(execFile);

/** What breaks real products and no happy-path test sees. */
const DRILLS: Record<string, string> = {
  many: 'hundreds of records: the first, the last and the count are right, and nothing is cut off',
  kill: 'the server is killed (SIGKILL) in the middle of saving and started again: nothing saved is lost, nothing is half there',
  resend: 'the answer to a request got lost and the person presses the same button again: it counts once',
  typing:
    'numbers and dates typed the way people in the user\'s country write them (such as "25.000" or "1,5"): read right or refused with a reason, never silently another amount',
  together: 'two people change the same thing at the same moment: no change is lost, nothing is spent or sold twice',
  phone: 'a page 360 px wide: no sideways scrolling, and the main action can be reached',
  totals: 'many random amounts in random order (a property-based test): money, stock and other totals always add up',
};

/**
 * The resend drill's hard part, given ready-made and taken only unchanged: a test with the right name once pressed an
 * old button twice and lost no answer at all, while the new payment still counted double.
 */
export const LOSE_ANSWER = {
  py: `def lose_answer(page, address, press):
    lost = []

    def cut(route):
        if lost or route.request.method == "GET":
            return route.continue_()
        lost.append(route.fetch().status)
        route.abort()

    page.route(address, cut)
    press()
    page.wait_for_timeout(1000)
    assert lost and lost[0] < 400, f"nothing was saved at {address}: {lost}"
    try:
        press()
    except Exception:
        pass  # the page took the button away
    page.wait_for_timeout(1000)`,
  js: `async function loseAnswer(page, address, press) {
  const lost = [];
  await page.route(address, async (route) => {
    if (lost.length || route.request().method() === 'GET') return route.continue();
    lost.push((await route.fetch()).status());
    await route.abort();
  });
  await press();
  await page.waitForTimeout(1000);
  if (!lost.length || lost[0] >= 400) throw new Error('nothing was saved at ' + address + ': ' + lost);
  await press().catch(() => {}); // the page may take the button away
  await page.waitForTimeout(1000);
}`,
};
/** Without what a formatter, a type checker or Playwright's async Python changes. */
const bare = (code: string) => code.replace(/\b(async|await)\b|: any\b|(#|\/\/) .*|[\s"'`;,()]/g, '');

/** What tests share (see TEST_RULES): it belongs to no number, and is fixed for every one. */
const isShared = (f: string) => /(^|\/)support\//.test(f) && !/\.(test|spec)\.|(^|\/)test_|_test\./.test(f);

/** Lock names that are no step: everything the writer made, and what waits for the end of the project. */
const WHOLE_PLAN = 'plan';
const FINAL = 'final';

interface StepTests {
  commit: string;
  files: string[];
  at: number;
  /** Files their writer corrected later on the Lead's order, and the commit that holds the corrected text. */
  corrected?: Record<string, string>;
}
type Locks = Record<string, StepTests>;
const locksOf = (task: Pick<Task, 'origin'>): Locks => {
  try {
    return (task.origin && getDoc<Locks>('step-tests', task.origin.thread)) || {};
  } catch {
    return {}; // no database: nothing was locked either
  }
};

/** The tests this step must meet, written by somebody else. */
export const testsOf = (task: Task): StepTests | undefined =>
  task.planStepId ? locksOf(task)[task.planStepId] : undefined;

/** Where a task starts from besides the main branch: its step's tests, or for their writer what was written before. */
export const startsFrom = (task: Task): string | undefined =>
  task.testsFor ? locksOf(task)[task.testsFor]?.commit : testsOf(task)?.commit;

/** Every test file written for this task's plan. */
export const testFilesOf = (task: Task): string[] => [
  ...new Set(Object.values(locksOf(task)).flatMap((l) => l.files.filter((f) => TEST_CODE.test(f)))),
];

/** Forgets the tests of a thread's plan. */
export function clearTests(thread: string): void {
  putDoc('step-tests', thread, {}, Date.now());
}

/** The Lead found a test that asks for something the plan never promised: its maker may change it now. */
export function unlockTests(task: Task): void {
  if (!testsOf(task)) return;
  const { [task.planStepId!]: _, ...rest } = locksOf(task);
  putDoc('step-tests', task.origin!.thread, rest, Date.now());
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  if (!gitSpawnAllowed()) throw new Error('git is not available');
  const base = ['--literal-pathspecs', '-c', 'core.quotepath=false', '-c', 'commit.gpgsign=false'];
  const who = ['-c', 'user.name=ConclaveHub', '-c', 'user.email=conclavehub@local'];
  const { stdout } = await execFileAsync('git', [...base, ...who, ...args], {
    cwd,
    timeout: 15_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout.trim();
}

/**
 * Who writes the tests: the team's reviewer, else the Lead; never the maker. `none` = makers whose steps get no tests
 * beforehand: a reviewer's step is a test itself, and a design or a text has no behaviour to run.
 */
export async function testWriter(
  members: string[],
  leadId?: string
): Promise<{ id: string | undefined; none: Set<string> }> {
  const all = await Promise.all(members.filter((id) => id !== leadId).map((id) => getAgent(id)));
  const team = all.filter((a) => a !== undefined);
  const qa = team.filter((a) => isQaRole(a.role));
  // The role's name, not its description: a frontend developer "turns designs into code".
  const noCode = team.filter((a) => /design|\bux\b|writer|research/i.test((a.role ?? '').split(':')[0]));
  return { id: qa[0]?.id ?? leadId, none: new Set([...qa, ...noCode].map((a) => a.id)) };
}

const DRILL_LINES = Object.entries(DRILLS)
  .map(([id, what]) => `- drill:${id}: ${what}`)
  .join('\n');
const DRILL_NOTE =
  DRILL_LINES +
  '\nFor drill:resend on a page, copy one of these two functions unchanged (Playwright) and call it: `address` is ' +
  'the address the new button sends to, written out in the call (such as "**/api/orders/*/refunds"), and `press` ' +
  'only presses the button; type before you call it. Then check that it counted once.\n' +
  `\n${LOSE_ANSWER.py}\n\n${LOSE_ANSWER.js}\n` +
  '\nOne that cannot happen in this product goes in `skipped_drills` of report_result as "id: why".\n';
const TEST_RULES =
  '- Test what a user or caller sees (the page, the address, the command, the function), not how it is built.\n' +
  '- Where the plan leaves a name, address or format open, choose it, and say it in a comment at the top of the test ' +
  'file: the maker builds exactly that.\n' +
  '- A test sets up its own data and picks a free port. It fails now for one reason only: what must hold does not hold yet.\n' +
  '- Change only tests, what they share (under test/support/), and the files that make them run (packages, test configuration). Packages that only tests need, a browser too, are always allowed. When the project cannot run tests yet, setting that up is part of this task, whoever the plan names for that file. Never skip a test. Build nothing of the step.\n' +
  '- No unused imports or variables: a linter reads the tests too.\n';
const RED_NOTE =
  '\nRed is what they must be, so do not run them all to look at it: every button that is not there yet waits out its ' +
  'time limit. Let a browser test wait at most 2 seconds for an element, and run only a test you doubt. Work out every ' +
  'expected number from the data of that test, step by step. ' +
  'ConclaveHub runs your tests when you call report_result and refuses them when they pass already.';

/** The task text of the agent that writes the tests of a whole checklist, or corrects them after `correction`. */
export function planTestsBrief(points: string, asked: string, correction?: string): string {
  return (
    (correction
      ? 'The tests you find in this worktree were written for the checklist below, and the user wants something in them ' +
        `corrected before the work starts:\n${correction}\n\nCorrect exactly that and leave the other tests as they are.\n\n`
      : 'Write the automated tests of the whole checklist below before any code of it exists. The user reads what they ' +
        'expect and approves them; after that others build the work and cannot change your tests.\n\n') +
    `The checklist (number, what, what must hold):\n${points}\n\n${asked ? `${asked}\n\n` : ''}` +
    TEST_RULES +
    '- Every number needs its own test files, but for those marked "no tests": a file belongs to one number only, and may use only what that number and ' +
    'the numbers it waits for bring.\n' +
    '- A test that needs a browser runs at the end of the project, because it is slow. Put it in files of its own and ' +
    'report those under "final". Test pages below that level (the address, the function) under their number.\n' +
    '\nThe finished work must also survive these. Write each one that this product can meet under "final", with its mark ' +
    'in the name of the test (`drill:kill`, or `drill_kill` in a function name). When there is a page, resend, typing and ' +
    'phone go through that page in a real browser, the way a person uses it:\n' +
    DRILL_NOTE +
    RED_NOTE +
    '\n\nIn report_result give `test_files`: for every number, and for "final", its `files` and in `expects` one short ' +
    "plain sentence per test of what must happen, in the user's language and without code words, so that somebody who " +
    'does not program can say whether it is right.' +
    (correction ? ' Leave out the numbers you did not touch; give the others in full.' : '')
  );
}

/** The task text of the agent that writes a step's tests; `fault` = the step is done, and this was found wrong in it. */
export function testsBrief(
  step: { title: string; detail?: string; tests: string },
  plan: string,
  drills: boolean,
  fault = false
) {
  return (
    (fault
      ? 'A fault was found in finished work. Write the automated test that shows it, before anybody repairs it, so it ' +
        'can never come back unnoticed. Somebody else repairs it afterwards and cannot change your test.\n\n'
      : 'Write the automated tests of this step before its code exists. Somebody else builds the step afterwards and ' +
        'cannot change your tests.\n\n') +
    `The step: ${step.title}${step.detail ? `\n${step.detail}` : ''}\n` +
    `What must hold: ${step.tests}\n\nThe whole plan:\n${plan}\n\n` +
    TEST_RULES +
    (drills
      ? '\nThis is the last step with tests, so the whole plan must have survived these by now. Write each one that ' +
        'this product can meet, with its mark in the name of the test (`drill:kill`, or `drill_kill` in a function name). When there is a page, resend, typing and phone go through ' +
        'that page in a real browser, the way a person uses it:\n' +
        DRILL_NOTE
      : '') +
    RED_NOTE
  );
}

/** The task text of the writer of the tests when a step stays red against them. */
export function judgeBrief(task: Task, files: string[]): string {
  return (
    `The step "${task.title}" does not get through its tests, and its maker cannot change them. Say which side is wrong.\n\n` +
    `The step:\n${task.brief.slice(0, 6000)}\n\nWhere it stands: ${task.reason ?? ''}\n` +
    `${task.result?.summary ? `Its maker writes: ${task.result.summary.slice(0, 2000)}\n` : ''}` +
    `${task.worktreePath ? `Its work so far (only read there): ${task.worktreePath}\n` : ''}\n` +
    `The tests: ${files.slice(0, 40).join(', ')}\n` +
    '- Go by what the step and the user ask for, not by what the code does. Work out every number yourself.\n' +
    '- A test is wrong when it asks for something nobody promised, or its numbers do not add up. Correct exactly that test ' +
    'in your worktree, and make it no weaker than what was promised.\n' +
    '- The tests are right: change nothing. Write no code of the step.\n' +
    'Report "done". The summary goes to the maker: which side was wrong, what you corrected, or what exactly the code must do.'
  );
}

/** Runs only the project's tests. */
async function runTests(caseName: string, dir: string): Promise<VerifyRunResult | null> {
  const recipe = await resolveVerifyRecipe(caseName);
  return recipe ? runVerifyCommand(recipe, dir) : judge({ caseName, dir, testsOnly: true });
}

const SETUP_FILES =
  /(^|\/)(requirements[^/]*\.txt|[^/]*lock[^/]*|go\.(mod|sum)|Cargo\.toml|composer\.json|Gemfile|mix\.exs|pubspec\.yaml|pom\.xml|[^/]*\.gradle(\.kts)?|[^/]*\.csproj|phpunit\.xml[^/]*|tsconfig[^/]*\.json|\.gitignore|[^/]*\.config\.[^/]+)$/i;
const ASSERTS = /assert|expect|should|require\.|t\.(Error|Fatal)|verify\(|check\(/i;
/** A test file the parser rejects is red for the wrong reason. A missing export is the right one. */
const BROKEN =
  /IndentationError|TabError|SyntaxError(?!: The requested module)|Unexpected token|Transform failed|error TS1\d{3}\b/;

/** A test tool that is not there makes them red for the wrong reason too; any other missing module may be the step's own. */
const NO_TOOL =
  /No module named ['"]?(pytest|playwright|selenium|hypothesis|requests|httpx|freezegun|responses|faker)|Cannot find (package|module) ['"](@playwright\/|playwright|puppeteer|jsdom|happy-dom|supertest|fast-check|@testing-library\/|vitest|jest)|Executable doesn't exist at/;

/** A test that is not run proves nothing, whatever its reason. */
const SKIPS =
  /pytest\.(mark\.)?(skip|xfail)|importorskip|unittest\.(skip|expectedFailure)|\.skipTest\(|\b(it|test|describe|suite|t)\.(skip|todo|fixme)|\bskip:\s*(true|['"`])|\bt\.Skip|@(Disabled|Ignore)\b|#\[ignore/;

/** Why the resend drill of a product with a page proves nothing; empty when it does. `base` = the code before the plan. */
async function weakResend(dir: string, base: string): Promise<string> {
  const files = (await git(dir, 'grep', '--untracked', '-lE', 'lose_?[aA]nswer').catch(() => '')).split('\n');
  const texts = await Promise.all(
    files.filter((f) => TEST_CODE.test(f)).map((f) => readFile(join(dir, f), 'utf8').catch(() => ''))
  );
  const all = bare(texts.join('\n'));
  if (!Object.values(LOSE_ANSWER).some((code) => all.includes(bare(code))))
    return 'drill:resend does not lose an answer. Copy lose_answer (Python) or loseAnswer (JavaScript) from your task unchanged and call it.';
  const calls = texts.flatMap((x) => [
    ...x.matchAll(/(?<!def |function )lose_?[aA]nswer\(\s*[\w.]+\s*,\s*([^,\n]+),/g),
  ]);
  const addresses = calls.map((c) => c[1]).filter((a) => a.includes('/'));
  if (!addresses.length) return 'drill:resend: write the address out in the call of lose_answer.';
  for (const address of addresses)
    for (const [word] of address.replace(/\$?\{[^}]*\}/g, '').matchAll(/[a-z][\w-]{2,}/gi)) {
      const known = await git(dir, 'grep', '-lwF', '-e', word, base).catch(() => '');
      const inCode = known.split('\n').some((f) => f && !TEST_CODE.test(f) && !/\.(md|txt)$/i.test(f));
      if (!inCode) return '';
    }
  return (
    `drill:resend tests ${addresses.join(', ')}, which was there before this work. Lose the answer of what is new. ` +
    'When this work adds no address that saves something, say so in skipped_drills as "resend: why".'
  );
}

const refuse = (why: string): never => {
  throw new AgentStoreError(`[TESTS_REFUSED] ${why} Then call report_result again.`, 'conflict');
};

interface Written {
  dir: string;
  /** Every file the writer changed, and those of them that are tests, with their text. */
  files: string[];
  tests: Map<string, string>;
  faults: string[];
}

/**
 * Imports of the writer's own files by a wrong path. Such a test is red like one whose feature is missing, but no work
 * would ever turn it green. shortcut: JavaScript and TypeScript only, add Python when that happens there.
 */
async function lostImports(dir: string, file: string, text: string, own: string[]): Promise<string[]> {
  const lost: string[] = [];
  // Nothing quoted before it on the line: code that a test only hands on as text is not its own import.
  const imports = /^[^'"`\n]*\b(?:from|import|require)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/gm;
  for (const [, path] of text.matchAll(imports)) {
    const target = posix.join(posix.dirname(file), path);
    const stem = (f: string) => posix.basename(f).replace(/\.\w+$/, '');
    const meant = own.find((f) => f !== file && stem(f) === stem(target));
    if (!meant || own.some((f) => f.replace(/\.\w+$/, '') === target.replace(/\.\w+$/, ''))) continue;
    if (
      await access(join(dir, target)).then(
        () => true,
        () => false
      )
    )
      continue;
    lost.push(`${file} imports ${path}, the file is ${meant}`);
  }
  return lost;
}

/** What the writer of tests left in its worktree, with everything wrong in it but how the tests run. */
async function readWritten(task: Task, skipped: string[]): Promise<Written> {
  const dir = task.worktreePath;
  if (!dir || !task.caseName || !task.origin || !task.testsFor) throw new Error('no worktree to take tests from');
  const files = await changedInWorktree(task);
  if (!files) throw new Error('the changed files could not be read');
  const names = files.filter((f) => TEST_CODE.test(f));
  if (!names.length) refuse('No test file was added.');
  const other = files.filter((f) => !TEST_CODE.test(f) && !TEST_FILES.test(f) && !SETUP_FILES.test(f));
  const texts = await Promise.all(names.map((f) => readFile(join(dir, f), 'utf8').catch(() => '')));
  if (!texts.some((x) => ASSERTS.test(x))) refuse('The tests check nothing: no assertion in them.');
  // All at once: only a few refusals are left before another model takes over.
  const faults: string[] = [];
  if (other.length)
    faults.push(
      `Only tests belong here; take these back out, or put what tests share under test/support/: ${other.slice(0, 10).join(', ')}.`
    );
  const skips = names.filter((_, i) => SKIPS.test(texts[i]));
  if (skips.length)
    faults.push(
      `Tests in ${skips.join(', ')} can be skipped, and a skipped test proves nothing. Make them run: add what they need ` +
        '(a browser for a page, for example) to the test packages of the project.'
    );

  const lost = (await Promise.all(names.map((f, i) => lostImports(dir, f, texts[i], files)))).flat();
  if (lost.length)
    faults.push(
      `These tests can never pass, they import a file from the wrong place: ${lost.slice(0, 10).join('; ')}.`
    );

  if (task.drills) {
    // Also those an earlier step brought. Only the name of a test counts: a comment can promise anything.
    const lines = await git(dir, 'grep', '--untracked', '-hiE', 'drill[:_][a-z]+').catch(() => '');
    const inName = (id: string) =>
      new RegExp(`\\w*drill_${id}\\w*\\s*\\(|(['"\`])(?:(?!\\1).)*drill:${id}\\b`, 'i').test(lines);
    const excused = (id: string) => skipped.some((s) => new RegExp(`^(drill:)?${id}\\s*:.{10,}`).test(s));
    // A correction starts from tests that were taken, with the reasons given then.
    const taken = !!locksOf(task)[WHOLE_PLAN];
    const open = taken ? [] : Object.keys(DRILLS).filter((id) => !inName(id) && !excused(id));
    if (open.length)
      faults.push(
        `No test and no reason for: ${open.map((id) => `drill:${id} (${DRILLS[id]})`).join('; ')}. ` +
          'Write the test with that mark in its name, or give the reason in skipped_drills.'
      );
    // A test for a phone's width means there is a page.
    if (!taken && inName('phone') && !excused('resend')) {
      const first = Object.values(locksOf(task)).sort((a, b) => a.at - b.at)[0];
      // Not HEAD: a refused try has committed its tests there already.
      const main = await git(await resolveCasePath(task.caseName), 'rev-parse', 'HEAD');
      const weak = await weakResend(dir, first?.commit ?? (await git(dir, 'merge-base', 'HEAD', main)));
      if (weak) faults.push(weak);
    }
  }
  return { dir, files, tests: new Map(names.map((f, i) => [f, texts[i]])), faults };
}

/** Refuses tests that pass already, or are red for another reason than the missing work. */
async function mustBeRed(caseName: string, dir: string, which: string): Promise<string> {
  // shortcut: a suite that was red before counts as red here; compare with the main checkout if that ever happens.
  const res = await runTests(caseName, dir);
  if (res?.ok)
    refuse(`${which} all pass although the work is not done yet, so they prove nothing. Test what is missing.`);
  if (
    res &&
    (NO_TOOL.test(res.outputTail) ||
      res.outputTail.includes(NOT_SET_UP) ||
      res.outputTail.includes('without running a single test'))
  )
    refuse(`${which} could not run. Set the test tool up as part of this task.\n${res.outputTail}\n`);
  if (res && BROKEN.test(res.outputTail)) refuse(`${which}: a test file is not valid code:\n${res.outputTail}\n`);
  return res?.outputTail.slice(-900) ?? '';
}

/** Commits what the writer left; returns the commit. */
async function commitWritten(task: Task, dir: string, files: string[]): Promise<string> {
  await git(dir, 'add', '-A', '--', ...files);
  await git(dir, 'commit', '--no-verify', '--allow-empty', '-m', task.title);
  return git(dir, 'rev-parse', 'HEAD');
}

/** The commits stay by their refs; the branch was never merged by itself, so nothing else would ever remove it. */
async function dropBranch(dir: string, branch: string): Promise<void> {
  await git(dir, 'checkout', '-q', '--detach');
  if (branch) await git(dir, 'branch', '-D', branch);
}

/** Takes the finished tests of the step `task.testsFor`, or refuses them with the reason. */
export async function lockTests(task: Task, skipped: string[] = []): Promise<void> {
  const { dir, files, faults } = await readWritten(task, skipped);
  if (faults.length) refuse(faults.join('\n'));
  await mustBeRed(task.caseName!, dir, 'The tests');
  const branch = await git(dir, 'branch', '--show-current');
  const commit = await commitWritten(task, dir, files);
  const earlier = locksOf(task)[task.testsFor!];
  await git(dir, 'update-ref', `refs/conclavehub/tests/${task.id}`, commit);
  await dropBranch(dir, branch);
  putDoc(
    'step-tests',
    task.origin!.thread,
    {
      ...locksOf(task),
      // The new commit holds the step's earlier tests too: they stay fixed.
      [task.testsFor!]: { commit, files: [...new Set([...(earlier?.files ?? []), ...files])], at: Date.now() },
    },
    Date.now()
  );
}

/** Drives a real browser: too slow to run after every sub-point. */
const BROWSER = /playwright|puppeteer|selenium|webdriver|cypress|page\.goto\(/i;

/**
 * Takes the tests of a whole checklist, or refuses them with the reason. Every number gets a commit of its own on top
 * of the shared test setup, so its maker meets the tests of that number and not those of work that comes later.
 */
export async function lockPlanTests(
  task: Task,
  groups: NonNullable<TaskResult['test_files']> = [],
  skipped: string[] = []
): Promise<string[]> {
  // Set while the tests are being split up. Still there = ConclaveHub stopped in between: start from the branch again.
  const taking = `refs/conclavehub/taking-${task.id}`;
  if (task.worktreePath && !(await git(task.worktreePath, 'branch', '--show-current').catch(() => 'unknown'))) {
    const from = await git(task.worktreePath, 'symbolic-ref', '--short', taking).catch(() => '');
    if (from) await git(task.worktreePath, 'checkout', '-q', from);
  }
  const { dir, files, tests, faults } = await readWritten(task, skipped);
  const steps = task.testSteps ?? {};
  const owner = new Map<string, string>();
  // A design or a review has no code to test on its own: what was written for it is checked at the end.
  const late = groups.filter((g) => g.step !== FINAL && !steps[g.step]);
  if (late.length) {
    const end = groups.find((g) => g.step === FINAL) ?? { step: FINAL, files: [], expects: [] };
    for (const g of late) {
      end.files.push(...g.files);
      end.expects.push(...g.expects);
    }
    groups.splice(0, groups.length, ...groups.filter((g) => !late.includes(g) && g !== end), end);
  }
  for (const g of groups) g.files = g.files.filter((f) => !isShared(f));
  // A correction names what it changed; every other test stays with its number.
  const before = locksOf(task);
  const lost = (before[WHOLE_PLAN]?.files ?? []).filter((f) => TEST_CODE.test(f) && !tests.get(f));
  if (lost.length) faults.push(`These tests are gone, put them back: ${lost.slice(0, 10).join(', ')}.`);
  if (before[WHOLE_PLAN])
    for (const [no, key] of [...Object.entries(steps), [FINAL, FINAL]]) {
      const kept = (before[key]?.files ?? []).filter(
        (f) => files.includes(f) && !isShared(f) && !groups.some((g) => g.files.includes(f))
      );
      const group = groups.find((g) => g.step === no);
      if (group) group.files.push(...kept);
      else if (kept.length) groups.push({ step: no, files: kept, expects: [] });
    }
  for (const g of groups) {
    for (const f of g.files) {
      if (!files.includes(f))
        faults.push(`${f} in test_files is no file you added (paths start at the project folder).`);
      else if (owner.has(f)) faults.push(`${f} is listed under ${owner.get(f)} and ${g.step}: split it.`);
      else owner.set(f, g.step);
    }
  }
  const has = (no: string) => [...owner].some(([f, step]) => step === no && tests.has(f));
  const without = Object.keys(steps).filter((no) => !has(no));
  if (without.length) faults.push(`No test file in test_files for: ${without.join(', ')}.`);
  const loose = [...tests].filter(([f, text]) => !owner.has(f) && !isShared(f) && ASSERTS.test(text)).map(([f]) => f);
  if (loose.length) faults.push(`Say in test_files which number these belong to: ${loose.slice(0, 10).join(', ')}.`);
  const slow = [...tests]
    .filter(([f, text]) => (owner.get(f) ?? FINAL) !== FINAL && BROWSER.test(text))
    .map(([f]) => f);
  if (slow.length)
    faults.push(
      `These need a browser, which runs at the end of the project: move them to "final": ${slow.join(', ')}.`
    );
  if (faults.length) refuse([...new Set(faults)].join('\n'));

  const branch = await git(dir, 'branch', '--show-current');
  const whole = await commitWritten(task, dir, files);
  const kept = new Set((await git(dir, 'ls-tree', '-r', '--name-only', whole)).split('\n'));
  const take = async (names: string[], message: string): Promise<string> => {
    const here = names.filter((f) => kept.has(f));
    if (here.length) await git(dir, 'checkout', whole, '--', ...here);
    await git(dir, 'commit', '--no-verify', '--allow-empty', '-m', message);
    return git(dir, 'rev-parse', 'HEAD');
  };
  const at = Date.now();
  const how: string[] = [];
  const locks: Locks = { [WHOLE_PLAN]: { commit: whole, files, at } };
  if (branch) await git(dir, 'symbolic-ref', taking, `refs/heads/${branch}`);
  try {
    const main = await git(await resolveCasePath(task.caseName!), 'rev-parse', 'HEAD');
    await git(dir, 'checkout', '-q', '--detach', await git(dir, 'merge-base', whole, main));
    const setup = await take(
      files.filter((f) => !owner.has(f)),
      'Set up the tests'
    );
    // shortcut: one run of the project's tests per number; group them when a plan's tests take too long to take in.
    for (const no of [...Object.keys(steps), ...(has(FINAL) ? [FINAL] : [])]) {
      const mine = [...owner].filter(([, step]) => step === no).map(([f]) => f);
      await git(dir, 'checkout', '-q', '--detach', setup);
      const commit = await take(mine, no === FINAL ? 'Tests of the finished work' : `Tests of ${no}`);
      const red = await mustBeRed(task.caseName!, dir, `The tests of ${no}`);
      if (red) how.push(`[red] ${no}: ${red}`.slice(0, 1000));
      locks[no === FINAL ? FINAL : steps[no]] = { commit, files: [...mine, ...files.filter(isShared)], at };
    }
  } catch (err) {
    await git(dir, 'checkout', '-q', '-f', branch || whole);
    throw err;
  }
  for (const [name, l] of Object.entries(locks))
    await git(dir, 'update-ref', `refs/conclavehub/tests/${task.id}-${name}`, l.commit);
  await dropBranch(dir, branch);
  await git(dir, 'symbolic-ref', '--delete', taking).catch(() => {});
  putDoc('step-tests', task.origin!.thread, locks, Date.now());
  return how;
}

/** Puts the tests that waited for the end of the project on the main branch. Throws when git cannot. */
export async function addFinalTests(origin: TaskOrigin, caseName: string): Promise<void> {
  const final = locksOf({ origin })[FINAL];
  if (!final) return;
  const dir = await resolveCasePath(caseName);
  const there = await git(dir, 'merge-base', '--is-ancestor', final.commit, 'HEAD').then(
    () => true,
    () => false
  );
  if (there) return;
  await git(dir, 'merge', '--no-edit', '--no-verify', final.commit).catch(async (err: Error) => {
    // A maker wrote a test of the same name: the one written before the work counts.
    const clash = (await git(dir, 'diff', '--name-only', '--diff-filter=U')).split('\n').filter(Boolean);
    if (clash.length && clash.every((f) => final.files.includes(f) && TEST_CODE.test(f))) {
      await git(dir, 'checkout', final.commit, '--', ...clash);
      await git(dir, 'commit', '--no-verify', '--no-edit');
      return;
    }
    await git(dir, 'merge', '--abort').catch(() => undefined);
    throw err;
  });
}

/** Test files whose content is fixed for this step: its own, and those of steps already on the main branch. */
async function lockedFiles(task: Task): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const [step, l] of Object.entries(locksOf(task)).sort((a, b) => a[1].at - b[1].at)) {
    const here =
      step === task.planStepId ||
      (await git(await resolveCasePath(task.caseName!), 'merge-base', '--is-ancestor', l.commit, 'HEAD').then(
        () => true,
        () => false
      ));
    if (!here) continue;
    // A package list belongs to the maker too.
    for (const f of l.files) if (TEST_CODE.test(f)) out.set(f, l.corrected?.[f] ?? l.commit);
  }
  return out;
}

/**
 * The Lead gave wrong tests back to whoever wrote them, naming the files in the scope: from now on their new text is
 * the locked one. The maker of a step never gets here.
 */
async function takeCorrections(task: Task, dir: string, locked: Map<string, string>): Promise<string[]> {
  const named = [...locked.keys()].filter((f) => task.scope?.includes(f));
  if (!named.length) return [];
  const thread = task.origin?.thread;
  const wrote = (t: Task) => !!t.testsFor && t.to === task.to && t.origin?.thread === thread && t.state === 'done';
  if (!(await listTasks()).some(wrote)) return [];
  const files: string[] = [];
  for (const f of named)
    if (
      await access(join(dir, f)).then(
        () => true,
        () => false
      )
    )
      files.push(f);
  if (!files.length) return [];
  // Holds the worktree as it is, committed or not, and touches nothing in it.
  const commit = (await git(dir, 'stash', 'create')) || (await git(dir, 'rev-parse', 'HEAD'));
  await git(dir, 'update-ref', `refs/conclavehub/tests/${task.id}-corrected`, commit);
  const locks = locksOf(task);
  for (const l of Object.values(locks))
    for (const f of files) if (l.files.includes(f)) l.corrected = { ...l.corrected, [f]: commit };
  putDoc('step-tests', thread!, locks, Date.now());
  for (const f of files) locked.set(f, commit);
  return files;
}

async function restore(dir: string, locked: Map<string, string>): Promise<string[]> {
  const touched: string[] = [];
  for (const commit of new Set(locked.values())) {
    const files = [...locked].filter(([, c]) => c === commit).map(([f]) => f);
    const changed = (await git(dir, 'diff', '--name-only', '--no-renames', commit, '--', ...files))
      .split('\n')
      .filter(Boolean);
    if (changed.length) await git(dir, 'checkout', commit, '--', ...changed);
    touched.push(...changed);
  }
  return touched;
}

/** The tests as they are now, corrected ones too, for a worker that starts or goes on. */
export async function putTests(task: Task, dir: string): Promise<void> {
  if (task.planStepId && task.caseName) await restore(dir, await lockedFiles(task));
}

/** The check of a finished task, with the step's tests put back first. */
export async function checkStep(task: Task): Promise<VerifyRunResult | null> {
  const dir = task.worktreePath;
  if (!dir || !task.caseName || !task.planStepId || !Object.keys(locksOf(task)).length) return verifyStep(task);
  const locked = await lockedFiles(task);
  const corrected = await takeCorrections(task, dir, locked);
  const touched = await restore(dir, locked);
  // Its tests are there already, on the main branch perhaps: the maker is not asked to write any.
  const res = await verifyStep(testsOf(task) ? { ...task, testsExpected: undefined } : task);
  if (!res) return res;
  if (!res.ok) {
    // Corrected tests may wait for code that waits for them, like the tests written before any code.
    if (corrected.length && (await changedInWorktree(task))?.every((f) => corrected.includes(f)))
      return { ...res, ok: true, exitCode: 0 };
    if (touched.length)
      res.outputTail = `[TESTS_LOCKED] Your changes to ${touched.slice(0, 5).join(', ')} were undone: change the code, not the tests.\n${res.outputTail}`;
    return res;
  }
  const own = testsOf(task);
  // `files` can hold a fixture: only code can be broken so that a runner notices.
  const code = (own?.files ?? []).filter(
    (f) => TEST_CODE.test(f) && /\.(?!json|ya?ml|md|txt|html?|css)[a-z]+$/i.test(f)
  );
  if (!code.length) return res;
  try {
    for (const f of code) await writeFile(join(dir, f), '((( ConclaveHub checks that this file is run\n');
    const broken = await runTests(task.caseName, dir);
    if (!broken?.ok) return res;
  } finally {
    await restore(dir, locked);
  }
  return {
    ...res,
    ok: false,
    exitCode: 1,
    passed: [],
    outputTail: `[TESTS_NOT_RUN] The run is green even with ${code.slice(0, 5).join(', ')} broken, so it leaves them out. Make the project's test command run them.`,
  };
}

/** What a step's maker is told about tests that wait for it; empty when there are none. */
export function testsNote(task: Task): string {
  const files = testsOf(task)?.files.filter((f) => TEST_CODE.test(f)) ?? [];
  if (!files.length)
    return task.planStepId && Object.keys(locksOf(task)).length
      ? 'The tests of this plan are written already and run when all is finished: write no test files.'
      : '';
  return (
    `The tests of this step are already in your worktree, written before the work started: ${files.slice(0, 10).join(', ')}. Read them ` +
    'first and build what they ask for. ConclaveHub puts them back as they were before it checks your result. When one ' +
    'asks for something the plan does not promise, report "blocked" and say which one and why.'
  );
}
