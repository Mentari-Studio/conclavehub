/**
 * @fileoverview The machine judge of a plan: ConclaveHub offers a list of tools per language, the team's reviewer
 * picks from it, and the server runs the picked ones on every step's result. A choice without a test tool is refused,
 * and so is code that comes without tests: no model decides whether a result is good enough.
 */
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readdir, readFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { AgentStoreError } from './agent-store.js';
import { getDoc, putDoc } from './conclavehub-db.js';
import type { Task } from './task-store.js';
import {
  changedInWorktree,
  resolveVerifyRecipe,
  runVerifyCommand,
  verifyTaskResult,
  type VerifyRunResult,
} from './verify-gate.js';
import { resolveCasePath } from '../web/routes/case-routes.js';
import { gitSpawnAllowed } from '../utils/git-availability.js';

const execFileAsync = promisify(execFile);

/** One tool may take this long; a check that hangs is a failed check. */
const CHECK_TIMEOUT_MS = 5 * 60_000;
/** Coverage moves a little when code moves; only a real drop counts. */
const COVERAGE_SLACK = 1;

/** Automated tests themselves, without the config files that decide which of them run. */
export const TEST_CODE =
  /(^|\/)(tests?|__tests__|specs?|e2e)\/|[._-](test|spec)s?\.[^/]+$|(^|\/)test_[^/]*\.py$|Tests?\.(java|kt|cs|php)$/i;
const CODE =
  /\.([cm]?[jt]sx?|py|go|rs|java|kt|php|rb|cs|dart|swift|exs?|c|cc|cpp|vue|svelte)$|(^|\/)(package|tsconfig)\.json$/i;

type Kind = 'test' | 'lint' | 'types' | 'build' | 'coverage';
interface Project {
  names: string[];
  scripts: Record<string, string>;
  packages: Set<string>;
}
interface Check {
  id: string;
  kind: Kind;
  lang: string;
  label: string;
  command: string | ((p: Project) => string);
  /** The project is set up for it; until then a failure is the maker's to solve. */
  ready(p: Project): boolean;
  /** Program that must be on this machine; npm tools come with the project. */
  bin?: string;
}

const has =
  (...names: string[]) =>
  (p: Project) =>
    names.some((n) => p.names.includes(n));
const ends = (ext: string) => (p: Project) => p.names.some((n) => n.endsWith(ext));
const pm = (p: Project) =>
  p.names.includes('pnpm-lock.yaml')
    ? 'pnpm'
    : p.names.includes('yarn.lock')
      ? 'yarn'
      : p.names.some((n) => n === 'bun.lock' || n === 'bun.lockb')
        ? 'bun'
        : 'npm';
const script = (name: string) => (p: Project) => !!p.scripts[name] && !/no test specified/i.test(p.scripts[name]);
/** The project's own environment, else this machine's Python, else the tool as a program of its own (pipx). */
const py = (tool: string, args = '') =>
  `P=python3; [ -x .venv/bin/python ] && P=.venv/bin/python; ` +
  `if $P -c 'import ${tool}' 2>/dev/null; then $P -m ${tool} ${args}; else ${tool} ${args}; fi`;
const python = (p: Project) =>
  p.names.some((n) =>
    /^requirements.*\.txt$|^(pyproject\.toml|setup\.(py|cfg)|Pipfile|poetry\.lock|uv\.lock)$/.test(n)
  );
const jvm = has('build.gradle', 'build.gradle.kts');

const LANGUAGES: Record<string, (p: Project) => boolean> = {
  'JavaScript / TypeScript': has('package.json'),
  Python: python,
  Go: has('go.mod'),
  Rust: has('Cargo.toml'),
  PHP: has('composer.json'),
  'Java / Kotlin (Gradle)': jvm,
  'Java / Kotlin (Maven)': has('pom.xml'),
  'Dart / Flutter': has('pubspec.yaml'),
  'C#': (p) => ends('.csproj')(p) || ends('.sln')(p),
  Ruby: has('Gemfile'),
  Elixir: has('mix.exs'),
  Make: has('Makefile'),
};
const JS = 'JavaScript / TypeScript';
const GRADLE = 'Java / Kotlin (Gradle)';
const MAVEN = 'Java / Kotlin (Maven)';

const tool = (
  lang: string,
  id: string,
  kind: Kind,
  label: string,
  command: Check['command'],
  bin?: string,
  ready: Check['ready'] = LANGUAGES[lang]
): Check => ({ id, kind, lang, label, command, ready, ...(bin ? { bin } : {}) });

export const CHECKS: readonly Check[] = [
  tool(JS, 'js-test', 'test', 'the test script in package.json', (p) => `${pm(p)} run test`, 'node', script('test')),
  tool(
    JS,
    'js-lint',
    'lint',
    'ESLint, Biome or oxlint, whichever the project installs',
    (p) =>
      p.packages.has('@biomejs/biome')
        ? 'npx --no-install biome lint .'
        : p.packages.has('oxlint')
          ? 'npx --no-install oxlint'
          : 'npx --no-install eslint .',
    'node',
    (p) => ['eslint', '@biomejs/biome', 'oxlint'].some((n) => p.packages.has(n))
  ),
  tool(
    JS,
    'js-types',
    'types',
    'the TypeScript compiler (also reads JSDoc types with checkJs)',
    'npx --no-install tsc --noEmit',
    'node',
    (p) => p.packages.has('typescript') && p.names.includes('tsconfig.json')
  ),
  tool(
    JS,
    'js-build',
    'build',
    'the build script in package.json',
    (p) => `${pm(p)} run build`,
    'node',
    script('build')
  ),
  tool(
    JS,
    'js-coverage',
    'coverage',
    'the coverage script in package.json, printing the total for all files',
    (p) => `${pm(p)} run coverage`,
    'node',
    script('coverage')
  ),
  tool('Python', 'py-test', 'test', 'pytest', py('pytest', '-q'), 'python3'),
  tool('Python', 'py-lint', 'lint', 'ruff', py('ruff', 'check .'), 'python3'),
  tool('Python', 'py-types', 'types', 'mypy', py('mypy', '.'), 'python3'),
  tool(
    'Python',
    'py-coverage',
    'coverage',
    'pytest with pytest-cov',
    py('pytest', '-q --cov=. --cov-report=term'),
    'python3'
  ),
  tool('Go', 'go-test', 'test', 'go test', 'go test ./...', 'go'),
  tool('Go', 'go-lint', 'lint', 'go vet', 'go vet ./...', 'go'),
  tool('Go', 'go-build', 'build', 'the Go compiler', 'go build ./...', 'go'),
  tool('Rust', 'rust-test', 'test', 'cargo test', 'cargo test', 'cargo'),
  tool('Rust', 'rust-lint', 'lint', 'clippy, warnings count', 'cargo clippy --all-targets -- -D warnings', 'cargo'),
  tool('PHP', 'php-test', 'test', 'PHPUnit', 'vendor/bin/phpunit', 'php'),
  tool('PHP', 'php-types', 'types', 'PHPStan', 'vendor/bin/phpstan analyse --no-progress', 'php'),
  tool(GRADLE, 'gradle-test', 'test', 'Gradle build with its tests', 'sh ./gradlew build', 'java'),
  tool(MAVEN, 'maven-test', 'test', 'Maven build with its tests', 'mvn -q verify', 'mvn'),
  tool('Dart / Flutter', 'flutter-test', 'test', 'flutter test', 'flutter test', 'flutter'),
  tool('Dart / Flutter', 'flutter-lint', 'lint', 'flutter analyze', 'flutter analyze', 'flutter'),
  tool('C#', 'dotnet-test', 'test', 'dotnet test (builds first)', 'dotnet test', 'dotnet'),
  tool('Ruby', 'ruby-test', 'test', 'the default rake task', 'bundle exec rake', 'bundle'),
  tool('Ruby', 'ruby-lint', 'lint', 'RuboCop', 'bundle exec rubocop', 'bundle'),
  tool('Elixir', 'elixir-test', 'test', 'mix test', 'mix test', 'mix'),
  tool('Make', 'make-test', 'test', 'make test', 'make test', 'make'),
];
/** The test command the plan names, for a project no tool of the list fits. */
const PLAN_TEST = 'plan-test';

export const isCheckId = (id: string) => id === PLAN_TEST || CHECKS.some((c) => c.id === id);

/** What was picked for a project (doc kind `project-checks`, by case name). */
export interface ChosenChecks {
  ids: string[];
  by: string;
  planTest?: string;
  /** Best coverage a step reached: the next one may not fall below it. */
  coverage?: number;
}

export function chosenChecks(caseName: string | undefined): ChosenChecks | undefined {
  try {
    return caseName ? getDoc<ChosenChecks>('project-checks', caseName) : undefined;
  } catch {
    return undefined; // DB unavailable in isolated unit tests
  }
}

async function readProject(dir: string): Promise<Project> {
  const names = await readdir(dir).catch(() => [] as string[]);
  const pkg = await readFile(join(dir, 'package.json'), 'utf8')
    .then((s) => JSON.parse(s) as Record<string, Record<string, string> | undefined>)
    .catch(() => ({}) as Record<string, Record<string, string> | undefined>);
  return {
    names,
    scripts: pkg.scripts ?? {},
    packages: new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]),
  };
}

const languagesOf = (p: Project) => Object.keys(LANGUAGES).filter((l) => LANGUAGES[l](p));

async function installed(bin: string): Promise<boolean> {
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean))
    if (
      await access(join(dir, bin), constants.X_OK).then(
        () => true,
        () => false
      )
    )
      return true;
  return false;
}

/** The tools a reviewer may pick from: those of the project's languages, or all when nothing is built yet. */
async function offered(dir: string): Promise<Check[]> {
  const langs = languagesOf(await readProject(dir));
  const out: Check[] = [];
  for (const c of CHECKS)
    if ((!langs.length || langs.includes(c.lang)) && (!c.bin || (await installed(c.bin)))) out.push(c);
  return out;
}

/** True when nothing was picked for this project yet, or it has gained a language since. */
export async function needsChoice(caseName: string, dir: string): Promise<boolean> {
  const chosen = chosenChecks(caseName);
  if (!chosen) return true;
  if (chosen.ids.includes(PLAN_TEST)) return false;
  const covered = new Set(CHECKS.filter((c) => chosen.ids.includes(c.id)).map((c) => c.lang));
  return languagesOf(await readProject(dir)).some((l) => l !== 'Make' && !covered.has(l));
}

/** The reviewer's task text: the plan and the list to pick from. */
export async function choiceBrief(dir: string, plan: string, planTest?: string): Promise<string> {
  const list = (await offered(dir)).map((c) => `- ${c.id} (${c.kind}, ${c.lang}): ${c.label}`);
  if (planTest) list.push(`- ${PLAN_TEST} (test): the plan's own command, \`${planTest}\``);
  return (
    `Pick the tools ConclaveHub runs on every step of this plan. A step that fails one goes back to its maker.\n\n` +
    `The plan:\n${plan}\n\nThe list:\n${list.join('\n')}\n\n` +
    'Look at what the project uses, or what the plan will build it with, and pick each tool that fits it. A test tool ' +
    'is required. A tool the project has not set up yet is set up by the first step. Change no file and run nothing. ' +
    'Then call report_result with status "done", `checks` = the ids you picked, and one or two sentences why as the summary.'
  );
}

/** Stores the reviewer's pick; refuses unknown ids and a pick without tests, so the reviewer corrects it at once. */
export async function saveChoice(
  caseName: string,
  dir: string,
  ids: string[] | undefined,
  by: string,
  planTest?: string
): Promise<void> {
  const list = await offered(dir);
  const known = new Map(list.map((c) => [c.id, c.kind]));
  if (planTest) known.set(PLAN_TEST, 'test');
  const picked = [...new Set(ids ?? [])];
  const unknown = picked.filter((id) => !known.has(id));
  const why = !picked.length
    ? 'report_result needs `checks`: the ids of the tools you picked'
    : unknown.length
      ? `not in the list: ${unknown.join(', ')}`
      : known.size && ![...picked].some((id) => known.get(id) === 'test')
        ? 'no test tool among them, and tests are required'
        : '';
  if (why)
    throw new AgentStoreError(
      `[CHECKS_REFUSED] ${why}. Pick from: ${[...known].map(([id, kind]) => `${id} (${kind})`).join(', ')}. Then call report_result again.`,
      'invalid'
    );
  const coverage = chosenChecks(caseName)?.coverage;
  const doc: ChosenChecks = {
    ids: picked,
    by,
    ...(picked.includes(PLAN_TEST) ? { planTest } : {}),
    ...(coverage === undefined ? {} : { coverage }),
  };
  putDoc('project-checks', caseName, doc, Date.now());
}

const SETUP: Record<string, string> = {
  Python:
    'The project needs a requirements*.txt (or pyproject.toml) that lists what it uses, this tool included; ConclaveHub ' +
    'installs it into .venv and runs the tool there. Keep .venv out of git.',
  [JS]: 'It needs its package in package.json (or the script of that name), and its config file.',
};

const PREPARE: Record<string, (p: Project) => string> = {
  [JS]: (p) =>
    !p.packages.size
      ? ''
      : pm(p) === 'npm'
        ? p.names.includes('package-lock.json')
          ? '[ -d node_modules ] && [ ! package-lock.json -nt node_modules/.package-lock.json ] || npm ci --no-audit --no-fund'
          : '[ -d node_modules ] || npm install --no-package-lock --no-audit --no-fund'
        : `[ -d node_modules ] || ${pm(p)} install --frozen-lockfile`,
  // shortcut: requirements*.txt (also in the tests folder) and pyproject only; add poetry, uv or conda when a project needs them.
  Python: () =>
    'S=.venv/.conclavehub-ready; N=; for f in requirements*.txt test*/requirements*.txt pyproject.toml; do [ -f "$f" ] && { [ ! -f $S ] || [ "$f" -nt $S ]; } && N=1; done; ' +
    '[ -z "$N" ] || { { [ -d .venv ] || python3 -m venv .venv; } && ' +
    'for f in requirements*.txt test*/requirements*.txt; do [ ! -f "$f" ] || .venv/bin/python -m pip install -q -r "$f" || exit 1; done && ' +
    '{ [ ! -f pyproject.toml ] || .venv/bin/python -m pip install -q -e ".[dev,test]"; } && touch $S; }',
  PHP: () => '[ -d vendor ] || composer install --no-interaction',
};

export const NOT_SET_UP = 'is not set up in this project';

/** A green run that ran nothing. */
export function ranNoTests(output: string): boolean {
  const none =
    /\btests 0\b|\b0 (?:tests|passing|passed)\b|no tests? (?:files )?(?:found|ran|were found|to run)|no test files|collected 0 items|running 0 tests/i;
  const some =
    /\b(?:tests|pass) [1-9]|\b[1-9]\d* (?:tests?|passed|passing|assertions)\b|running [1-9]\d* tests?|^ok\s+\S+\s+[\d(]/im;
  return none.test(output) && !some.test(output);
}

/** Total line coverage printed by c8/istanbul/vitest/jest, `node --test`, pytest-cov; undefined when none is printed. */
export function coverageOf(output: string): number | undefined {
  const m =
    /all files[^|\n]*\|[^|\n]*\|[^|\n]*\|[^|\n]*\|\s*([\d.]+)/i.exec(output) ??
    /all files[^|\n]*\|\s*([\d.]+)/i.exec(output) ??
    /^TOTAL\b.*?([\d.]+)%/m.exec(output);
  return m ? Number(m[1]) : undefined;
}

async function projectFiles(dir: string): Promise<string[] | undefined> {
  if (!gitSpawnAllowed()) return undefined;
  const { stdout } = await execFileAsync('git', ['ls-files', '-co', '--exclude-standard'], {
    cwd: dir,
    timeout: 8000,
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout.split('\n').filter(Boolean);
}

export interface JudgeInput {
  caseName?: string;
  /** Where the result is: a worktree, or the main checkout. */
  dir: string;
  /** The main checkout, to tell a new fault from one that was there before. */
  base?: string;
  /** Files this step changed; undefined = unknown, or the whole project is judged. */
  changed?: string[];
  /** The plan says what this step must test. */
  testsExpected?: string;
  /** Only these tools (the final check: those that passed for a step). */
  only?: string[];
  /** Only the tests, for one yes or no: pytest stops at the first red one, the rest would only wait out time limits. */
  testsOnly?: boolean;
}

/** Runs the project's tools on a result. Null when there is nothing to judge: no code changed, or no tool fits. */
export async function judge(input: JudgeInput): Promise<VerifyRunResult | null> {
  const { dir, changed } = input;
  if (changed && !changed.some((f) => CODE.test(f))) return null;
  const started = Date.now();
  const chosen = chosenChecks(input.caseName);
  const project = await readProject(dir);
  // Nobody picked: only what is certain to be set up.
  const ids =
    chosen?.ids ??
    CHECKS.filter(
      (c) => c.kind !== 'coverage' && c.lang !== 'Make' && (c.lang === JS || c.kind === 'test') && c.ready(project)
    ).map((c) => c.id);
  const planTest: Check | undefined = chosen?.planTest
    ? { id: PLAN_TEST, kind: 'test', lang: '', label: '', command: chosen.planTest, ready: () => true }
    : undefined;
  const checks = [...CHECKS, ...(planTest ? [planTest] : [])].filter(
    (c) => ids.includes(c.id) && (!input.only || input.only.includes(c.id)) && (!input.testsOnly || c.kind === 'test')
  );
  if (!checks.length) return null;

  const failures: string[] = [];
  const passed: string[] = [];
  const known: string[] = [];
  let exitCode = 1;
  const firstRed = input.testsOnly ? 'export PYTEST_ADDOPTS="$PYTEST_ADDOPTS -x"; ' : '';
  const run = async (c: Check, where: string, p: Project) =>
    runVerifyCommand(firstRed + (typeof c.command === 'string' ? c.command : c.command(p)), where, CHECK_TIMEOUT_MS);

  if (checks.some((c) => c.kind === 'test')) {
    const wrote = changed?.some((f) => TEST_CODE.test(f));
    if (input.testsExpected && changed && !wrote)
      failures.push(
        `[TESTS_MISSING] This step changes code but no test. The plan asks for tests of: ${input.testsExpected}. Write them.`
      );
    // Rust keeps its tests inside the source files; there the runner's count decides.
    else if (!checks.some((c) => c.lang === 'Rust')) {
      const files = await projectFiles(dir).catch(() => undefined);
      if (files && !files.some((f) => TEST_CODE.test(f)))
        failures.push('[TESTS_MISSING] The project has no automated tests. Write tests for what this step builds.');
    }
  }
  for (const lang of new Set(checks.map((c) => c.lang))) {
    const command = LANGUAGES[lang]?.(project) ? PREPARE[lang]?.(project) : '';
    if (!command) continue;
    const res = await runVerifyCommand(command, dir, CHECK_TIMEOUT_MS);
    if (!res.ok) failures.push(`Installing the ${lang} dependencies failed:\n${res.outputTail}`);
  }
  let coverage: number | undefined;
  for (const c of checks) {
    const res = await run(c, dir, project);
    let fault = res.ok ? '' : `[${c.id}] \`${res.command}\` exit ${res.exitCode}:\n${res.outputTail}`;
    // Tried first: a project may be set up in a way this list does not know.
    if (fault && (res.exitCode === 127 || !c.ready(project)))
      fault =
        `[${c.id}] ${NOT_SET_UP}: ${c.label}. ` +
        `${SETUP[c.lang] ?? 'Add it, with its config and dependency.'}\n${fault}`;
    if (res.ok && c.kind === 'test' && ranNoTests(res.outputTail))
      fault = `[${c.id}] \`${res.command}\` passed without running a single test:\n${res.outputTail.slice(-400)}`;
    if (res.ok && c.kind === 'coverage') {
      coverage = coverageOf(res.outputTail);
      if (coverage === undefined) fault = `[${c.id}] \`${res.command}\` prints no total coverage for all files.`;
      else if (chosen?.coverage !== undefined && coverage < chosen.coverage - COVERAGE_SLACK)
        fault = `[${c.id}] coverage fell from ${chosen.coverage}% to ${coverage}%. Test the code this step adds:\n${res.outputTail.slice(-1500)}`;
    }
    if (!fault) {
      passed.push(c.id);
      continue;
    }
    // Faults that were in the project before the plan are not this step's; red tests always are somebody's to fix.
    if (c.kind !== 'test' && !res.ok && input.base && input.base !== dir) {
      const before = await readProject(input.base);
      if (c.ready(before) && !(await run(c, input.base, before)).ok) {
        known.push(c.id);
        continue;
      }
    }
    exitCode = res.exitCode || 1;
    failures.push(fault);
  }
  if (!failures.length && coverage !== undefined && chosen && input.caseName && coverage > (chosen.coverage ?? 0))
    putDoc('project-checks', input.caseName, { ...chosen, coverage }, Date.now());
  const share = Math.floor(6000 / Math.max(1, failures.length));
  return {
    ok: !failures.length,
    command: checks.map((c) => c.id).join(' + '),
    exitCode: failures.length ? exitCode : 0,
    // The end of a tool's output holds the error; its first line says which tool it is.
    outputTail: failures
      .map((f) => (f.length <= share ? f : `${f.slice(0, 200)}\n…\n${f.slice(-(share - 200))}`))
      .join('\n\n'),
    durationMs: Date.now() - started,
    passed,
    ...(known.length ? { known } : {}),
  };
}

/** The check of a finished task: the project's own `verify:` recipe first, else the picked tools for a plan's step. */
export async function verifyStep(task: Task): Promise<VerifyRunResult | null> {
  if (!task.planStepId || !task.caseName || (await resolveVerifyRecipe(task.caseName))) return verifyTaskResult(task);
  const base = await resolveCasePath(task.caseName);
  const changed = (await changedInWorktree(task)) ?? undefined;
  const res = await judge({
    caseName: task.caseName,
    dir: task.worktreePath ?? base,
    base,
    changed,
    testsExpected: task.testsExpected,
  });
  // No tool fits this project: the plan's own test command is still better than nothing.
  return res ?? (chosenChecks(task.caseName) ? null : verifyTaskResult(task));
}

/** What a worker is told about the tools its result meets; empty when none is known yet. */
export function checksNote(caseName: string | undefined): string {
  const chosen = chosenChecks(caseName);
  if (!chosen) return '';
  const names = chosen.ids.map((id) => {
    const c = CHECKS.find((x) => x.id === id);
    return c ? `${id} (${c.label})` : `${id} (${chosen.planTest ?? 'tests'})`;
  });
  return (
    `ConclaveHub runs these on your result: ${names.join(', ')}. What fails comes back to you with the exact error. ` +
    'One that the project has not set up yet is part of the first step that needs it.'
  );
}
