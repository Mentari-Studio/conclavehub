/**
 * @fileoverview Deterministic verification gate for delegated tasks.
 * Runs the workspace's `verify: <cmd>` recipe from project memory before a worker's
 * `done` result is accepted, feeding exact compiler/test failures back on retry so
 * budget/cheap models can fix errors deterministically.
 */
import { execFile, spawn } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { readMemory } from './memory-store.js';
import type { Task } from './task-store.js';
import { resolveCasePath } from '../web/routes/case-routes.js';
import { readRepoConfig } from '../config/repo-config.js';
import { recordImplicitSignal } from './answer-ratings.js';
import { gitSpawnAllowed } from '../utils/git-availability.js';

const execFileAsync = promisify(execFile);

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_CHARS = 3_500;

export interface VerifyRunResult {
  ok: boolean;
  command: string;
  exitCode: number;
  outputTail: string;
  durationMs: number;
  /** Tools of the project's list that passed (project-checks.ts). */
  passed?: string[];
  /** Tools that fail in the main checkout too: not this result's fault. */
  known?: string[];
}

/** Reads `verify: <command>` from the case's project memory, falling back to `conclavehub.yaml`. */
export async function resolveVerifyRecipe(caseName?: string): Promise<string | undefined> {
  if (!caseName) return undefined;
  const mem = await readMemory('project', undefined, caseName).catch(() => undefined);
  for (const e of mem?.entries ?? []) {
    const m = /^verify:\s*(.+)$/im.exec(e.text);
    if (m) return m[1].trim().slice(0, 300);
  }
  const casePath = await resolveCasePath(caseName).catch(() => undefined);
  if (casePath) {
    const repoCfg = await readRepoConfig(casePath).catch(() => null);
    if (repoCfg?.verify) return repoCfg.verify;
  }
  return undefined;
}

/** Runs a shell verification command in `cwd` with a bounded timeout and truncated tail output. */
export function runVerifyCommand(
  command: string,
  cwd: string,
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<VerifyRunResult> {
  const start = Date.now();
  return new Promise((resolve) => {
    const child = spawn('sh', ['-lc', command], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, CI: '1' },
      // Its own process group, so a time-out ends what the command started too.
      detached: process.platform !== 'win32',
    });

    let buf = '';
    let timedOut = false;
    const append = (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      if (buf.length > MAX_OUTPUT_CHARS * 2) {
        buf = buf.slice(-MAX_OUTPUT_CHARS * 2);
      }
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        /* it ended by itself in this very moment */
      }
    }, timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        ok: false,
        command,
        exitCode: 1,
        outputTail: err.message.slice(-MAX_OUTPUT_CHARS),
        durationMs: Date.now() - start,
      });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      const exitCode = timedOut ? 124 : (code ?? 1);
      const tail = (timedOut ? `${buf}\n[verify-gate] timed out after ${timeoutMs}ms` : buf)
        .trim()
        .slice(-MAX_OUTPUT_CHARS);
      resolve({
        ok: !timedOut && exitCode === 0,
        command,
        exitCode,
        outputTail: tail,
        durationMs: Date.now() - start,
      });
    });
  });
}

/** Runs the project's `verify:` recipe for a task when both recipe and working directory exist. */
export async function verifyTaskResult(task: Task): Promise<VerifyRunResult | null> {
  const recipe = await resolveVerifyRecipe(task.caseName);
  const command = recipe ?? task.verifyCommand;
  if (!command) return null;
  let cwd = task.worktreePath;
  if (!cwd && task.caseName) {
    cwd = await resolveCasePath(task.caseName).catch(() => undefined);
  }
  if (!cwd) return null;
  const res = await runVerifyCommand(command, cwd);
  // shortcut: a plan's tests slower than 60 s prove nothing here and leave the result to the lead; run them outside
  // the worker's report_result call when projects with long test runs need automatic acceptance.
  if (!recipe && res.exitCode === 124) return null;
  recordImplicitSignal(
    {
      workspaceId: task.caseName ?? 'default',
      taskId: task.id,
      agentId: task.to,
      cli: task.cli,
      model: task.model,
    },
    { verifyPassed: res.ok }
  );
  return res;
}

/** `npm test`, when the project has a real test script: the fallback for a plan that names no test command. */
export async function detectTestCommand(caseName?: string): Promise<string | undefined> {
  const casePath = caseName ? await resolveCasePath(caseName).catch(() => undefined) : undefined;
  if (!casePath) return undefined;
  try {
    const pkg = JSON.parse(await readFile(join(casePath, 'package.json'), 'utf8')) as { scripts?: { test?: string } };
    const test = pkg.scripts?.test;
    return test && !/no test specified/i.test(test) ? 'npm test' : undefined;
  } catch {
    return undefined;
  }
}

/** Nothing built yet: only what ConclaveHub puts in a new project folder (dotfiles, CLAUDE.md, an empty src). */
export async function isNewProject(caseName: string | undefined): Promise<boolean> {
  if (!caseName) return false;
  try {
    const dir = await resolveCasePath(caseName);
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.') || /^(CLAUDE|AGENTS|README)\.md$/i.test(e.name)) continue;
      if (!e.isDirectory() || (await readdir(join(dir, e.name))).length) return false;
    }
    return true;
  } catch {
    return false;
  }
}

const TOOL_FILES = /^\.(opencode|claude|agents|codex|gemini)\//;
/** Test files, and the files that decide which tests run. */
export const TEST_FILES =
  /(^|\/)(tests?|__tests__|specs?|e2e)\/|[._-](test|spec)s?\.[^/]+$|(^|\/)(test_[^/]*|conftest)\.py$|(^|\/)(package\.json|pyproject\.toml|pytest\.ini|tox\.ini|setup\.cfg|Makefile|conclavehub\.(ya?ml|json)|\.conclavehub\.yaml|(vitest|jest|playwright|karma|cypress)[^/]*\.config\.[^/]+)$/i;

/** Every file a task's worktree changed against the main checkout, asked from git and not from the worker. */
export async function changedInWorktree(task: Task): Promise<string[] | null> {
  if (!task.worktreePath || !task.caseName || !gitSpawnAllowed()) return null;
  try {
    const casePath = await resolveCasePath(task.caseName);
    const git = async (cwd: string, ...args: string[]) =>
      (await execFileAsync('git', ['-c', 'core.quotepath=false', ...args], { cwd, timeout: 8000 })).stdout
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
    const [head] = await git(task.worktreePath, 'rev-parse', 'HEAD');
    const lists = await Promise.all([
      git(casePath, 'diff', '--name-only', '--no-renames', `HEAD...${head}`),
      git(task.worktreePath, 'diff', '--name-only', '--no-renames', 'HEAD'),
      git(task.worktreePath, 'ls-files', '--others', '--exclude-standard'),
    ]);
    return [...new Set(lists.flat())].filter((f) => !TOOL_FILES.test(f));
  } catch {
    return null;
  }
}

/**
 * A step tried again keeps its worktree: what was merged since (a fix in another step) comes in first, else it runs
 * against the old code. False = git could not combine them; the worktree is left as the worker had it.
 */
export async function updateWorktree(worktreePath: string, casePath: string, commit?: string): Promise<boolean> {
  if (!gitSpawnAllowed()) return false;
  const git = async (cwd: string, ...args: string[]) =>
    (
      await execFileAsync(
        'git',
        ['-c', 'user.name=ConclaveHub', '-c', 'user.email=conclavehub@local', '-c', 'commit.gpgsign=false', ...args],
        { cwd, timeout: 15_000 }
      )
    ).stdout.trim();
  try {
    const main = commit ?? (await git(casePath, 'rev-parse', 'HEAD'));
    if ((await git(worktreePath, 'merge-base', 'HEAD', main)) === main) return true;
    if (await git(worktreePath, 'status', '--porcelain')) {
      await git(worktreePath, 'add', '-A');
      await git(worktreePath, 'commit', '--no-verify', '-m', 'Work so far');
    }
    await git(worktreePath, 'merge', '--no-edit', '--no-verify', main);
    return true;
  } catch {
    await git(worktreePath, 'merge', '--abort').catch(() => undefined);
    return false;
  }
}

/** Why passing tests are not enough to accept this change without the lead; undefined when they are. */
export function leadMustCheck(changed: string[] | null): string | undefined {
  if (!changed) return 'the tests passed, but the changed files could not be read';
  if (!changed.length) return 'the tests passed, but the worker changed no file';
  const tests = changed.filter((f) => TEST_FILES.test(f));
  return tests.length
    ? `the tests passed, but this result changes the tests themselves (${tests.slice(0, 5).join(', ')}): check that they cover what the plan asks`
    : undefined;
}
