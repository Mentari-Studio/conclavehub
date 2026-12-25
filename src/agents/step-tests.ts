/**
 * @fileoverview The behaviour judge of a plan step: another agent than its maker writes the tests from what the plan
 * promises, before the code exists. The server takes them only while they fail, keeps them as a commit, puts them back
 * when the maker touched them, and breaks them on purpose once to see that the green run really runs them.
 */
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { AgentStoreError, getAgent } from './agent-store.js';
import { getDoc, putDoc } from './conclavehub-db.js';
import { isQaRole } from './final-gate.js';
import { judge, NOT_SET_UP, TEST_CODE, verifyStep } from './project-checks.js';
import type { Task } from './task-store.js';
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

interface StepTests {
  commit: string;
  files: string[];
  at: number;
}
type Locks = Record<string, StepTests>;
const locksOf = (task: Task): Locks => {
  try {
    return (task.origin && getDoc<Locks>('step-tests', task.origin.thread)) || {};
  } catch {
    return {}; // no database: nothing was locked either
  }
};

/** The tests this step must meet, written by somebody else. */
export const testsOf = (task: Task): StepTests | undefined =>
  task.planStepId ? locksOf(task)[task.planStepId] : undefined;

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
 * Who writes a step's tests: reviewers first, then anybody but the Lead. `none` = makers whose steps get no tests
 * beforehand: a reviewer's step is a test itself, and a design or a text has no behaviour to run.
 */
export async function testWriters(members: string[], leadId?: string): Promise<{ ids: string[]; none: Set<string> }> {
  const all = await Promise.all(members.filter((id) => id !== leadId).map((id) => getAgent(id)));
  const team = all.filter((a) => a !== undefined);
  const qa = team.filter((a) => isQaRole(a.role));
  // The role's name, not its description: a frontend developer "turns designs into code".
  const noCode = team.filter((a) => /design|\bux\b|writer|research/i.test((a.role ?? '').split(':')[0]));
  return {
    ids: [...qa, ...team.filter((a) => !qa.includes(a))].map((a) => a.id),
    none: new Set([...qa, ...noCode].map((a) => a.id)),
  };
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
    '- Test what a user or caller sees (the page, the address, the command, the function), not how it is built.\n' +
    '- Where the plan leaves a name, address or format open, choose it, and say it in a comment at the top of the test ' +
    'file: the maker builds exactly that.\n' +
    '- A test sets up its own data and picks a free port. It fails now for one reason only: what must hold does not hold yet.\n' +
    '- Change only tests, and the files that make them run (packages, test configuration). Packages that only tests need, a browser too, are always allowed. Never skip a test. Build nothing of the step.\n' +
    (drills
      ? '\nThis is the last step with tests, so the whole plan must have survived these by now. Write each one that ' +
        'this product can meet, with its mark in the name of the test (`drill:kill`, or `drill_kill` in a function name). When there is a page, resend, typing and phone go through ' +
        'that page in a real browser, the way a person uses it:\n' +
        Object.entries(DRILLS)
          .map(([id, what]) => `- drill:${id}: ${what}`)
          .join('\n') +
        '\nFor drill:resend on a page, copy one of these two functions unchanged (Playwright) and call it: `address` is ' +
        'the address the new button sends to, written out in the call (such as "**/api/orders/*/refunds"), and `press` ' +
        'only presses the button; type before you call it. Then check that it counted once.\n' +
        `\n${LOSE_ANSWER.py}\n\n${LOSE_ANSWER.js}\n` +
        '\nOne that cannot happen in this product goes in `skipped_drills` of report_result as "id: why".\n'
      : '') +
    '\nRed is what they must be, so do not run them all to look at it: every button that is not there yet waits out its ' +
    'time limit. Let a browser test wait at most 2 seconds for an element, and run only a test you doubt. Work out every ' +
    'expected number from the data of that test, step by step. ' +
    'ConclaveHub runs your tests when you call report_result and refuses them when they pass already.'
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

/** Takes the finished tests of `task.testsFor`, or refuses them with the reason. */
export async function lockTests(task: Task, skipped: string[] = []): Promise<void> {
  const dir = task.worktreePath;
  if (!dir || !task.caseName || !task.origin || !task.testsFor) throw new Error('no worktree to take tests from');
  const files = await changedInWorktree(task);
  if (!files) throw new Error('the changed files could not be read');
  const tests = files.filter((f) => TEST_CODE.test(f));
  if (!tests.length) refuse('No test file was added.');
  const other = files.filter((f) => !TEST_CODE.test(f) && !TEST_FILES.test(f) && !SETUP_FILES.test(f));
  if (other.length) refuse(`Only tests belong here; take these back out: ${other.slice(0, 10).join(', ')}.`);
  const texts = await Promise.all(tests.map((f) => readFile(join(dir, f), 'utf8').catch(() => '')));
  if (!texts.some((x) => ASSERTS.test(x))) refuse('The tests check nothing: no assertion in them.');
  // All at once: only a few refusals are left before the step goes on without these tests.
  const faults: string[] = [];
  const skips = tests.filter((_, i) => SKIPS.test(texts[i]));
  if (skips.length)
    faults.push(
      `Tests in ${skips.join(', ')} can be skipped, and a skipped test proves nothing. Make them run: add what they need ` +
        '(a browser for a page, for example) to the test packages of the project.'
    );

  if (task.drills) {
    // Also those an earlier step brought. Only the name of a test counts: a comment can promise anything.
    const lines = await git(dir, 'grep', '--untracked', '-hiE', 'drill[:_][a-z]+').catch(() => '');
    const inName = (id: string) =>
      new RegExp(`\\w*drill_${id}\\w*\\s*\\(|(['"\`])(?:(?!\\1).)*drill:${id}\\b`, 'i').test(lines);
    const excused = (id: string) => skipped.some((s) => new RegExp(`^(drill:)?${id}\\s*:.{10,}`).test(s));
    const open = Object.keys(DRILLS).filter((id) => !inName(id) && !excused(id));
    if (open.length)
      faults.push(
        `No test and no reason for: ${open.map((id) => `drill:${id} (${DRILLS[id]})`).join('; ')}. ` +
          'Write the test with that mark in its name, or give the reason in skipped_drills.'
      );
    // A test for a phone's width means there is a page.
    if (inName('phone') && !excused('resend')) {
      const first = Object.values(locksOf(task)).sort((a, b) => a.at - b.at)[0];
      const weak = await weakResend(dir, first?.commit ?? 'HEAD');
      if (weak) faults.push(weak);
    }
  }
  if (faults.length) refuse(faults.join('\n'));

  // shortcut: a suite that was red before counts as red here; compare with the main checkout if that ever happens.
  const res = await runTests(task.caseName, dir);
  if (res?.ok) refuse('They all pass although the work is not done yet, so they prove nothing. Test what is missing.');
  if (
    res &&
    (NO_TOOL.test(res.outputTail) ||
      res.outputTail.includes(NOT_SET_UP) ||
      res.outputTail.includes('without running a single test'))
  )
    refuse(`The tests could not run. Set the test tool up as part of this task.\n${res.outputTail}\n`);
  if (res && BROKEN.test(res.outputTail)) refuse(`A test file is not valid code:\n${res.outputTail}\n`);

  await git(dir, 'add', '-A', '--', ...files);
  await git(dir, 'commit', '--no-verify', '--allow-empty', '-m', task.title);
  const commit = await git(dir, 'rev-parse', 'HEAD');
  const earlier = locksOf(task)[task.testsFor];
  // Kept by this ref: the branch was never merged by itself, so nothing else would ever remove it.
  await git(dir, 'update-ref', `refs/conclavehub/tests/${task.id}`, commit);
  const branch = await git(dir, 'branch', '--show-current');
  if (branch) {
    await git(dir, 'checkout', '-q', '--detach');
    await git(dir, 'branch', '-D', branch);
  }
  putDoc(
    'step-tests',
    task.origin.thread,
    {
      ...locksOf(task),
      // The new commit holds the step's earlier tests too: they stay fixed.
      [task.testsFor]: { commit, files: [...new Set([...(earlier?.files ?? []), ...files])], at: Date.now() },
    },
    Date.now()
  );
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
    for (const f of l.files) if (TEST_CODE.test(f)) out.set(f, l.commit);
  }
  return out;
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

/** The check of a finished task, with the step's tests put back first. */
export async function checkStep(task: Task): Promise<VerifyRunResult | null> {
  const dir = task.worktreePath;
  if (!dir || !task.caseName || !task.planStepId || !Object.keys(locksOf(task)).length) return verifyStep(task);
  const locked = await lockedFiles(task);
  const touched = await restore(dir, locked);
  const res = await verifyStep(task);
  if (!res) return res;
  if (!res.ok) {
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
  if (!files.length) return '';
  return (
    `The tests of this step are already in your worktree, written by a teammate: ${files.slice(0, 10).join(', ')}. Read them ` +
    'first and build what they ask for. ConclaveHub puts them back as they were before it checks your result. When one ' +
    'asks for something the plan does not promise, report "blocked" and say which one and why.'
  );
}
