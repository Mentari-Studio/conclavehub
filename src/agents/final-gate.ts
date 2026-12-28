/**
 * @fileoverview Mandatory Final Integration Gate (`verifying -> completed`, Layer #6).
 * Prevents a Lead workflow from closing as `completed` while worker worktrees remain unmerged, the Lead changed files
 * itself, or the tests fail on the main branch, those that waited for the end of the project included.
 */
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Task } from './task-store.js';
import type { Workspace } from './workspace-store.js';
import { recordSopViolation } from './sop-telemetry.js';
import { gitSpawnAllowed } from '../utils/git-availability.js';
import { resolveVerifyRecipe, runVerifyCommand, type VerifyRunResult } from './verify-gate.js';
import { isCheckId, judge } from './project-checks.js';
import { addFinalTests } from './step-tests.js';
import { listCaseWorktrees, resolveCaseRepository, type CaseRepository } from '../git-worktrees.js';
import { resolveCasePath } from '../web/routes/case-routes.js';

const execFileAsync = promisify(execFile);

export type FinalGateResult =
  | { ok: true }
  | {
      ok: false;
      code: 'UNMERGED_WORKTREES' | 'MAIN_VERIFY_FAILED' | 'LEAD_DIRECT_CODE_EDIT';
      reason: string;
    };

const QA_ROLE_RE = /\b(qa|quality|reviewer|tester|verification)\b/i;

export function isQaRole(role?: string): boolean {
  return Boolean(role && QA_ROLE_RE.test(role));
}

/** The git repository of a case, looked up by its name; null when its folder is not one. */
export async function repositoryOfCase(caseName: string): Promise<CaseRepository | null> {
  const found = await resolveCasePath(caseName)
    .then((casePath) => resolveCaseRepository(casePath))
    .catch(() => null);
  return found?.ok ? found.repo : null;
}

async function defaultListWorktrees(caseName: string): Promise<Array<{ path: string; name?: string }>> {
  const repo = await repositoryOfCase(caseName);
  if (!repo) return [];
  const res = await listCaseWorktrees(repo).catch(() => null);
  if (!res || !res.ok) return [];
  return res.worktrees.map((w) => ({ path: w.path, name: w.name }));
}

async function defaultVerifyMain(
  caseName: string,
  planCommand?: string,
  checks: string[] = []
): Promise<VerifyRunResult | null> {
  const recipe = await resolveVerifyRecipe(caseName);
  const casePath = await resolveCasePath(caseName).catch(() => undefined);
  if (!casePath) return null;
  if (!recipe && checks.length) return judge({ caseName, dir: casePath, only: checks });
  const command = recipe ?? planCommand;
  if (!command) return null;
  return runVerifyCommand(command, casePath);
}

/** Where the project stands, and what changed in it since `from` (`git diff --name-status` lines). */
export async function projectSince(
  caseName: string,
  from?: string
): Promise<{ head: string; changed: string[] } | undefined> {
  if (!gitSpawnAllowed()) return undefined;
  try {
    const cwd = await resolveCasePath(caseName);
    if (!existsSync(join(cwd, '.git'))) return undefined;
    const git = async (...args: string[]) => (await execFileAsync('git', args, { cwd, timeout: 5000 })).stdout.trim();
    const head = await git('rev-parse', '--verify', 'HEAD');
    const same = !from || from === head;
    return { head, changed: same ? [] : (await git('diff', '--name-status', from, head)).split('\n').filter(Boolean) };
  } catch {
    return undefined;
  }
}

/** `git status --porcelain` lines of a case's main checkout. */
export async function dirtyMain(caseName: string): Promise<string[]> {
  if (!gitSpawnAllowed()) return [];
  const casePath = await resolveCasePath(caseName).catch(() => undefined);
  if (!casePath) return [];
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain'], {
      cwd: casePath,
      timeout: 5000,
    });
    return stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

export async function runFinalIntegrationGate(opts: {
  ws: Workspace;
  threadTasks: Task[];
  listWorktreesFn?: (caseName: string) => Promise<Array<{ path: string; name?: string }>>;
  verifyMainFn?: (caseName: string, planCommand?: string, checks?: string[]) => Promise<VerifyRunResult | null>;
  checkDirtyMainFn?: (caseName: string) => Promise<string[]>;
  /** Merges finished work that was left in its own folder: no agent can, the lead is locked and workers have no tool. */
  mergeWorktree?: (task: Task) => Promise<void>;
  /** Files already changed when the work was approved (the user's own edits): not the Lead's doing. */
  dirtyBefore?: string[];
}): Promise<FinalGateResult> {
  const { ws } = opts;
  // The task that wrote the tests proves nothing about the result.
  const threadTasks = opts.threadTasks.filter((t) => !t.testsFor && !t.judges);

  // 0. Strict coordinator mode: refuse direct uncommitted edits on main workspace
  // A worker without a worktree edits the main checkout itself, so changes there say nothing about the Lead.
  const workerOnMain = threadTasks.some((t) => t.state === 'done' && !t.worktreePath);
  if (ws.agents.length >= 2 && ws.leadMayCode !== true && ws.caseName && !workerOnMain) {
    const before = new Set(opts.dirtyBefore ?? []);
    const dirty = (await (opts.checkDirtyMainFn ?? dirtyMain)(ws.caseName)).filter((l) => !before.has(l));
    if (dirty.length > 0) {
      const preview = dirty.slice(0, 5).join(', ');
      recordSopViolation({
        code: 'LEAD_DIRECT_CODE_EDIT',
        workspaceId: ws.id,
        agentId: ws.lead,
        stage: 'verifying',
        detail: preview,
      });
      return {
        ok: false,
        code: 'LEAD_DIRECT_CODE_EDIT',
        reason: `[LEAD_DIRECT_CODE_EDIT] Main workspace has uncommitted direct edits (${preview}). In strict coordinator mode, Lead must delegate code changes via delegate_task (worktree: true) and integrate via worktree_merge.`,
      };
    }
  }

  // 1. Check for unmerged worker worktrees belonging to tasks in this thread
  // A failed or stopped task's worktree holds nothing to merge.
  const taskWorktrees = threadTasks
    .filter((t) => t.state !== 'failed' && t.state !== 'cancelled')
    .map((t) => t.worktreePath)
    .filter((p): p is string => Boolean(p));
  if (ws.caseName && taskWorktrees.length > 0) {
    let clash = '';
    // Oldest first, as the work was made; `threadTasks` is newest first.
    for (const t of [...threadTasks].reverse())
      if (t.state === 'done' && t.worktreePath)
        await opts.mergeWorktree?.(t).catch((err: Error) => void (clash ||= ` Git said: ${err.message}`));
    const active = await (opts.listWorktreesFn ?? defaultListWorktrees)(ws.caseName);
    const activePaths = new Set(active.map((w) => w.path));
    const unmerged = taskWorktrees.filter((p) => activePaths.has(p));
    if (unmerged.length > 0) {
      recordSopViolation({
        code: 'UNMERGED_WORKTREES',
        workspaceId: ws.id,
        agentId: ws.lead,
        stage: 'verifying',
        detail: unmerged.join(', '),
      });
      return {
        ok: false,
        code: 'UNMERGED_WORKTREES',
        reason: `[UNMERGED_WORKTREES] Unmerged worker worktree(s) remain (${unmerged.join(', ')}).${clash || ' Call worktree_merge before completing.'}`,
      };
    }
  }

  // 2. The tests that waited for the end of the project (browser tests, drills) join the main branch now.
  const origin = threadTasks.find((t) => t.origin)?.origin;
  if (ws.caseName && origin) {
    const clash = await addFinalTests(origin, ws.caseName).then(
      () => undefined,
      (err: Error) => err.message
    );
    if (clash)
      return {
        ok: false,
        code: 'MAIN_VERIFY_FAILED',
        reason: `[MAIN_VERIFY_FAILED] The tests of the finished work could not be added to the main branch: ${clash}`,
      };
  }

  // 3. Run main-branch verify gate
  if (ws.caseName) {
    // The plan's own test command counts here only once it has passed for a step: a project whose tests were already
    // failing before the plan could never be closed otherwise.
    const proven = threadTasks.find(
      (t) => t.verifyCommand && t.result?.evidence?.some((e) => e.startsWith(`[verify] ${t.verifyCommand} passed`))
    );
    const checks = threadTasks.flatMap((t) =>
      (t.result?.evidence ?? []).flatMap((e) => /^\[verify\] (.+) passed \(/.exec(e)?.[1].split(' + ') ?? [])
    );
    const verifyRes = await (opts.verifyMainFn ?? defaultVerifyMain)(ws.caseName, proven?.verifyCommand, [
      ...new Set(checks.filter((c) => isCheckId(c))),
    ]);
    if (verifyRes && !verifyRes.ok) {
      recordSopViolation({
        code: 'MAIN_VERIFY_FAILED',
        workspaceId: ws.id,
        agentId: ws.lead,
        stage: 'verifying',
        detail: `${verifyRes.command} exit ${verifyRes.exitCode}`,
      });
      return {
        ok: false,
        code: 'MAIN_VERIFY_FAILED',
        reason: `[MAIN_VERIFY_FAILED] Main branch verification failed (${verifyRes.command}, exit ${verifyRes.exitCode}): ${verifyRes.outputTail}`,
      };
    }
  }

  return { ok: true };
}
