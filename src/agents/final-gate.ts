/**
 * @fileoverview Mandatory Final Integration & QA Gate (`verifying -> completed`, Layer #6).
 * Prevents a Lead workflow from closing as `completed` while worker worktrees remain unmerged,
 * a workspace QA/Reviewer agent has not completed a downstream verification task, or the
 * main-branch verification command fails.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AgentProfile } from './agent-store.js';
import type { Task } from './task-store.js';
import type { Workspace } from './workspace-store.js';
import { recordSopViolation } from './sop-telemetry.js';
import { gitSpawnAllowed } from '../utils/git-availability.js';
import { resolveVerifyRecipe, runVerifyCommand, type VerifyRunResult } from './verify-gate.js';
import { isCheckId, judge } from './project-checks.js';
import { listCaseWorktrees, resolveCaseRepository, type CaseRepository } from '../git-worktrees.js';
import { resolveCasePath } from '../web/routes/case-routes.js';

const execFileAsync = promisify(execFile);

export type FinalGateResult =
  | { ok: true }
  | {
      ok: false;
      code: 'UNMERGED_WORKTREES' | 'QA_GATE_REQUIRED' | 'MAIN_VERIFY_FAILED' | 'LEAD_DIRECT_CODE_EDIT';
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
  agents: AgentProfile[];
  listWorktreesFn?: (caseName: string) => Promise<Array<{ path: string; name?: string }>>;
  verifyMainFn?: (caseName: string, planCommand?: string, checks?: string[]) => Promise<VerifyRunResult | null>;
  checkDirtyMainFn?: (caseName: string) => Promise<string[]>;
  /** Files already changed when the work was approved (the user's own edits): not the Lead's doing. */
  dirtyBefore?: string[];
  /** One small task for one worker: no separate QA task is required. */
  fast?: boolean;
}): Promise<FinalGateResult> {
  const { ws, agents } = opts;
  // What the server added around the plan (picking tools, writing tests) proves nothing about its result.
  const threadTasks = opts.threadTasks.filter((t) => !t.chooseChecks && !t.testsFor);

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
        reason: `[UNMERGED_WORKTREES] Unmerged worker worktree(s) remain (${unmerged.join(', ')}). Call worktree_merge before completing.`,
      };
    }
  }

  // 2. If workspace has a non-lead QA/Reviewer agent, require a completed downstream QA task
  const memberSet = new Set(ws.agents);
  const qaAgents = agents.filter((a) => memberSet.has(a.id) && a.id !== ws.lead && isQaRole(a.role));
  if (qaAgents.length > 0 && !opts.fast) {
    const qaIds = new Set(qaAgents.map((a) => a.id));
    const doneQaTasks = threadTasks.filter((t) => qaIds.has(t.to) && t.state === 'done');
    const hasNonQaTasks = threadTasks.some((t) => !qaIds.has(t.to));
    // Downstream: declared with depends_on, or simply started after other work had finished.
    const hasDownstreamQa = doneQaTasks.some(
      (t) =>
        (t.dependsOn?.length ?? 0) > 0 ||
        threadTasks.some((o) => !qaIds.has(o.to) && o.state === 'done' && (o.endedAt ?? Infinity) <= (t.startedAt ?? 0))
    );
    if (doneQaTasks.length === 0 || (hasNonQaTasks && !hasDownstreamQa)) {
      const qaNames = qaAgents.map((a) => a.name).join(', ');
      recordSopViolation({
        code: 'QA_GATE_REQUIRED',
        workspaceId: ws.id,
        agentId: ws.lead,
        stage: 'verifying',
        detail: `Missing downstream QA task for ${qaNames}`,
      });
      return {
        ok: false,
        code: 'QA_GATE_REQUIRED',
        reason: `[QA_GATE_REQUIRED] Workspace has QA/Reviewer agent(s) (${qaNames}). Delegate a downstream QA task (depends_on: [...]) and wait for it to reach done before completing.`,
      };
    }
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
