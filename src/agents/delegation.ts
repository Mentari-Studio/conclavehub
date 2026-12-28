/**
 * @fileoverview ConclaveHub delegation engine (BRAINSTORM.md P3 §3, §4, §8): turns a hand-off into a task,
 * starts a worker session for it, watches it, and records the structured result.
 *
 * All guards live here, never in a prompt: e-stop, the org rule (down and sideways only), the depth limit,
 * one open task per (sender, target, brief), and the worker cap (more tasks wait `queued`). The watcher (`tick`)
 * hands the task of a worker that broke down or went silent to the next model, stops one over its budget and asks the
 * user, and starts queued tasks when a slot frees. Time alone stops nothing. IO is injected (`DelegationDeps`).
 */
import { type Said } from './thread-words.js';
import { join } from 'node:path';
import { AgentStoreError, getAgent, type AgentProfile } from './agent-store.js';
import { type ChatMessage, readThread } from './chat-store.js';
import { isToolAllowedInStage } from './sop-stage-tools.js';
import { recordSopViolation } from './sop-telemetry.js';
import { recordFlightEvent } from './flight-recorder.js';
import { isEstopActive } from './estop.js';
import { canDelegate, readOrg, ORG_ROOT } from './org-store.js';
import { orgForCase, workspaceForCase } from './workspace-store.js';
import { benchKey, FAILURE_LABEL, worthRestart, type LimitVerdict } from './limit-rules.js';
import { type Hold } from './auto-router.js';
import { taskLimits } from './usage-monitor.js';
import { closeMeter, expectedMs, meterSession, noteTestTime } from './model-speed.js';
import { type Activity, type Pulse, SILENT_MS } from './session-pulse.js';
import { isFreeCloudChoice } from './free-mode.js';
import { changedInWorktree, ProjectNotReady, type VerifyRunResult } from './verify-gate.js';
import { checksNote } from './project-checks.js';
import {
  checkStep,
  lockPlanTests,
  lockTests,
  testsBrief,
  testsNote,
  testsOf,
  testWriter,
  unlockTests,
} from './step-tests.js';
import { getCasesDir } from '../config/cases-dir.js';
import { getDataDir } from '../config/instance.js';
import { readRepoConfig } from '../config/repo-config.js';
import { readCustomModelHosts } from '../custom-model-hosts.js';
import { THREAD_TOKEN_LIMIT } from './thread-tokens.js';
import {
  applyTaskEvent,
  createTask,
  dedupeKey,
  getTask,
  listTasks,
  TaskResultSchema,
  TERMINAL,
  type Task,
  type TaskEvent,
  type TaskOrigin,
  type TaskResult,
} from './task-store.js';

export interface CliChoice {
  cli: string;
  model?: string;
  endpoint?: string;
  effort?: string;
  /** Why earlier chain entries were passed over (quota or harness lease); set only when the router went past the first. */
  skipped?: string;
}

export interface DelegationDeps {
  threadBudgetReached?(origin: TaskOrigin): boolean;
  trackWorker?(sessionId: string, origin: TaskOrigin, at: number): void;
  refreshThreadUsage?(): Promise<void>;
  /** Starts the agent's session for this task; returns its id. Throws with a reason. */
  startWorker(
    task: Task,
    agent: AgentProfile,
    choice: CliChoice
  ): Promise<{ sessionId: string; worktreePath?: string }>;
  /** Live and its agent not exited. */
  sessionAlive(sessionId: string): boolean;
  sessionCostUsd(sessionId: string): number | undefined;
  stopSession(sessionId: string): Promise<void>;
  /** Why this model should take no new work (below its quota floor, or resting); undefined = it is fine. */
  modelLow?: (c: CliChoice) => Promise<string | undefined>;
  /** Auto-router (P3 §7): which CLI to run, or why the task must wait. */
  pickCli(task: Task, agent: AgentProfile): Promise<CliChoice | Hold>;
  notify(task: Task, change: string): void;
  /** Releases any harness lease held for this task when it finishes, fails, or is cancelled. */
  releaseHarness?(task: Task): void;
  /** Notes that a running task holds its provider; a restarted Host knows this only from its tasks. */
  claimHarness?(task: Task): void;
  /**
   * The worker's screen shows a limit (P3 §7b, limit-rules.ts): why, when it resets if the CLI said, and
   * its scope (one model, the task itself, or the source; backoff when no reset is known).
   */
  limitHit?(sessionId: string): (LimitVerdict & { resetAt?: number }) | null;
  /** Why a session that should have answered did not (limit-rules.ts `diagnoseSilence`); null = session unknown. */
  whySilent?(sessionId: string): (LimitVerdict & { resetAt?: number }) | null;
  /** The menu or question open in the session's terminal, which typing would answer; null = none. */
  dialog?(sessionId: string): string | null;
  /** Whether the project folder is a git repository, which a task's own worktree needs. */
  hasRepository?(caseName: string): Promise<boolean>;
  /** Whether a running task's session moves (session-pulse.ts); undefined when it cannot be read (a member's machine). */
  pulse?(task: Task): Promise<Pulse | undefined>;
  /** Types a line into a worker's session. */
  say?(sessionId: string, text: string): Promise<void>;
  /** Tells the user something in the thread the task came from. */
  tell?(task: Task, text: Said): Promise<void>;
  /** The CLI's own conversation in this session, so a restart can go on with it. */
  conversation?(sessionId: string): string | undefined;
  /** Output tokens of a session so far, when its CLI reports them. */
  outputTokens?(sessionId: string): number | undefined;
  /** Why a worker session ended, when its host said (a member's refusal). */
  endReason?(sessionId: string): string | undefined;
  /** Benches a key (source, or `source#model`) until `until`; undefined = exponential backoff. */
  bench?(key: string, until: number | undefined, reason: string): Promise<unknown>;
  /** A task on these keys succeeded: drop their bench and backoff level. */
  unbench?(keys: string[]): Promise<unknown>;
  /** Optional deterministic verify gate override (defaults to verifyTaskResult). */
  verifyResult?(task: Task, result: TaskResult): Promise<VerifyRunResult | null>;
  /** Files the task's worktree changed (defaults to asking git). */
  changedFiles?(task: Task): Promise<string[] | null>;
  /** Best-effort worktree cleanup on cancelled tasks (leaves dirty worktrees untouched). */
  cleanupWorktree?(caseName: string, worktreeName: string): Promise<void>;
  /** Merges a finished task's worktree into the main checkout and removes it; throws when git refuses. */
  mergeWorktree?(task: Task): Promise<void>;
  /** Max auto-requeues when deterministic verify fails (default 2). */
  maxVerifyRetries?: number;
  now?: () => number;
}

export interface DelegateInput {
  /** Agent id of the sender, or 'human'. */
  from: string;
  fromSessionId?: string;
  /** The chat thread the sender is answering (ignored when the sender is itself a task worker). */
  origin?: TaskOrigin;
  to: string;
  title: string;
  brief: string;
  /** The sender's chat line to the worker (shown in #agent-chat); the brief stays hidden behind it. */
  ask?: string;
  caseName?: string;
  /** Upstream task ids that must finish (`done`) before this task starts (Task DAG). */
  dependsOn?: string[];
  /** Lead workflow checklist step ID bound to this task (e.g. `step-1`). */
  planStepId?: string;
  /** Target files/modules this task owns. */
  scope?: string;
  /** Explicit acceptance criteria for the task. */
  acceptanceCriteria?: string;
  /** The approved plan's test command (see Task.verifyCommand). */
  verifyCommand?: string;
  /** What the plan wants tested in this step (see Task.testsExpected). */
  testsExpected?: string;
  /** The tools that judge this step. */
  checks?: string[];
  /** Set by the server for the task that writes tests (see Task.testsFor). */
  testsFor?: string;
  testSteps?: Record<string, string>;
  drills?: boolean;
  /** Set by the server (see Task.judges). */
  judges?: string;
  worktree?: boolean;
  deadlineMinutes?: number;
  budgetUsd?: number;
}

/** The lead judges the finished work this often: once, and once more after what it sent back. */
export const FINAL_CHECKS = 2;
/** The server itself sends a plan step back; no session can sign with this. */
export const BY_SERVER = 'conclavehub';

const now = (d: DelegationDeps) => (d.now ?? Date.now)();

/**
 * Work without approved tests gets them first too: a request for one agent, and a finished step that is handed out
 * again in the middle of a plan, because it has a fault that a test must show. After the last step it is the final
 * check that failed: its red test shows the fault already.
 */
async function testFirst(
  input: DelegateInput,
  origin: TaskOrigin | undefined,
  oneAgent: boolean,
  planDone: boolean,
  deps: DelegationDeps
): Promise<string | undefined> {
  if (!origin || !input.planStepId || !input.caseName || input.worktree === false || prepares(input)) return undefined;
  const built = (await listTasks()).some(
    (t) =>
      t.planStepId === input.planStepId &&
      t.state === 'done' &&
      t.origin?.workspace === origin.workspace &&
      t.origin.thread === origin.thread
  );
  if (built && planDone) return undefined;
  const ws = built || oneAgent ? await workspaceForCase(input.caseName).catch(() => undefined) : undefined;
  if (!ws || !(await deps.hasRepository?.(input.caseName))) return undefined;
  const { id: to, none } = await testWriter(ws.agents, ws.lead);
  if (!to || to === input.to || none.has(input.to)) return undefined;
  const step = {
    title: input.title,
    detail: input.brief,
    tests: input.acceptanceCriteria ?? (built ? 'the fault is gone' : input.title),
  };
  const { task } = await delegate(
    {
      from: input.from,
      to,
      title: `${built ? 'Write the test that shows' : 'Write the tests for'}: ${input.title}`.slice(0, 200),
      brief: testsBrief(step, input.scope ?? input.title, !built, built).slice(0, 20_000),
      caseName: input.caseName,
      origin,
      verifyCommand: input.verifyCommand,
      testsFor: input.planStepId,
      drills: !built,
      dependsOn: input.dependsOn,
      worktree: true,
    },
    deps
  );
  return task.id;
}

/** Validates and records a hand-off, then tries to start it. */
export async function delegate(
  input: DelegateInput,
  deps: DelegationDeps
): Promise<{ task: Task; duplicate: boolean }> {
  if (await isEstopActive()) throw new AgentStoreError('Emergency stop is on: no new tasks', 'forbidden');
  const org = await orgForCase(input.caseName);
  if (!(await getAgent(input.to))) throw new AgentStoreError(`Agent "${input.to}" not found`, 'not_found');
  let depth = 0;
  let parentTaskId: string | undefined;
  let origin = input.origin;
  if (input.from !== ORG_ROOT) {
    // Without a reviewer the Lead writes the tests itself, in a worker session of its own.
    if (!canDelegate(org, input.from, input.to) && !(input.testsFor && input.from === input.to))
      throw new AgentStoreError(
        `"${input.from}" may not hand work to "${input.to}": only to its direct reports and peers`,
        'forbidden'
      );
    const parent = input.fromSessionId
      ? (await listTasks()).find((t) => t.workerSessionId === input.fromSessionId && t.state === 'running')
      : undefined;
    parentTaskId = parent?.id;
    // A worker's sub-task belongs to the thread its own task came from.
    if (parent) origin = parent.origin;
    depth = (parent?.depth ?? 0) + 1;
    if (depth > org.limits.maxDepth)
      throw new AgentStoreError(`Hand-off chain too deep (limit ${org.limits.maxDepth})`, 'forbidden');
  }

  // Layer #9: Inject verified research notes into worker brief so weak models do not hallucinate APIs
  let brief = input.brief;
  let oneAgent = false;
  let planDone = false;
  if (input.from !== ORG_ROOT && origin) {
    const threadMsgs = await readThread(origin.workspace, origin.channel, origin.thread).catch(() => []);
    const wf = [...threadMsgs].reverse().find((m) => !m.deleted && m.leadWorkflow)?.leadWorkflow;
    oneAgent = !!threadMsgs[0]?.oneAgent && !!input.planStepId;
    planDone = !!wf?.finalChecks || (!!wf?.tasks?.length && wf.tasks.every((s) => s.status === 'done'));
    if (wf?.stage === 'verifying' && (wf.finalChecks ?? 0) >= FINAL_CHECKS)
      throw new AgentStoreError(
        '[LAST_CHECK] The finished work was sent back once already. Tell the user now with post_message, and say plainly what is still not right.',
        'conflict'
      );
    if (wf && !prepares(input)) {
      if (!isToolAllowedInStage('delegate_task', wf.stage, wf.workflowMode)) {
        recordSopViolation({
          code: 'DELEGATION_BEFORE_APPROVAL',
          workspaceId: origin.workspace,
          agentId: input.from,
          stage: wf.stage,
          detail: `Attempted delegate_task to ${input.to} while stage=${wf.stage}`,
        });
        throw new AgentStoreError(
          `[DELEGATION_BEFORE_APPROVAL] Cannot delegate while workflow stage is "${wf.stage}". Wait for user approval (stage "goal") before calling delegate_task.`,
          'conflict'
        );
      }
      // One piece of a plan is worked on once: a slow Lead tends to hand it out again while it runs or waits for review.
      const key = dedupeKey(input.from, input.to, input.brief);
      const mine = (await listTasks()).filter(
        (t) =>
          t.to === input.to &&
          t.planStepId &&
          t.origin?.workspace === origin.workspace &&
          t.origin.channel === origin.channel &&
          t.origin.thread === origin.thread
      );
      const open = mine.find(
        (t) => !TERMINAL.has(t.state) && t.dedupeKey !== key && (!input.planStepId || input.planStepId === t.planStepId)
      );
      if (open)
        throw new AgentStoreError(
          `[STEP_ALREADY_RUNNING] ${input.to} already has ${open.planStepId} (task ${open.id}, state "${open.state}"). ` +
            (open.state === 'review'
              ? `Check it with task_result and call accept_task or reject_task.`
              : 'Nothing to hand out: stop here, its result is sent to you.'),
          'conflict'
        );
      const same = mine.find((t) => t.state === 'done' && t.dedupeKey === key && t.planStepId === input.planStepId);
      if (same) {
        const next = wf.tasks?.find((t) => t.status !== 'done' && t.id !== input.planStepId);
        throw new AgentStoreError(
          `[STEP_ALREADY_DONE] ${input.to} already finished this exact work for ${input.planStepId} (task ${same.id}). ` +
            (next
              ? `Continue with [${next.id}] ${next.label}.`
              : 'To change the result, say in the brief what is wrong.'),
          'conflict'
        );
      }
      if (wf.workflowMode === 'strict') {
        if (wf.tasks?.length) {
          const validIds = wf.tasks.map((t) => t.id);
          if (!input.planStepId || !validIds.includes(input.planStepId)) {
            recordSopViolation({
              code: 'MISSING_STEP_ID',
              workspaceId: origin.workspace,
              agentId: input.from,
              stage: wf.stage,
              detail: `plan_step_id="${input.planStepId ?? ''}" not in [${validIds.join(', ')}]`,
            });
            throw new AgentStoreError(
              `[MISSING_STEP_ID] Strict SOP requires plan_step_id matching one of: ${validIds.join(', ')}.`,
              'invalid'
            );
          }
        }
        if (!input.scope?.trim() || !input.acceptanceCriteria?.trim()) {
          recordSopViolation({
            code: 'INCOMPLETE_BRIEF',
            workspaceId: origin.workspace,
            agentId: input.from,
            stage: wf.stage,
            detail: `Missing scope or acceptanceCriteria on task "${input.title}"`,
          });
          throw new AgentStoreError(
            '[INCOMPLETE_BRIEF] Strict SOP requires non-empty scope and acceptance_criteria on delegate_task.',
            'invalid'
          );
        }
      }
      if (wf.researchNotes?.length && !brief.includes('[Verified Research Notes]')) {
        const notesBlock = wf.researchNotes.map((n) => `- ${n.source}: ${n.summary}`).join('\n');
        brief = `${brief}\n\n[Verified Research Notes]\n${notesBlock}`.slice(0, 20_000);
      }
    }
  }

  const fault = await testFirst(input, origin, oneAgent, planDone, deps);
  const depsIds = [...new Set([...(input.dependsOn ?? []), fault].filter((id): id is string => !!id))];
  let initialState: 'blocked' | 'queued' = 'queued';
  let allTasks: Task[] | undefined;
  if (depsIds.length > 0) {
    allTasks = await listTasks();
    const existingTasks = new Map(allTasks.map((t) => [t.id, t]));
    for (const depId of depsIds) {
      const up = existingTasks.get(depId);
      if (!up) throw new AgentStoreError(`Dependency task "${depId}" not found`, 'not_found');
      if (up.state === 'failed' || up.state === 'cancelled')
        throw new AgentStoreError(`Dependency task "${depId}" already ${up.state}`, 'conflict');
      if (up.state !== 'done') initialState = 'blocked';
    }
  }

  // Layer #2: Auto-force worktree: true when >= 2 active tasks target the same repo
  let worktree = input.worktree;
  if (input.caseName && worktree !== true) {
    const tasksSnapshot = allTasks ?? (await listTasks());
    const hasParallel = tasksSnapshot.some(
      (t) => t.caseName === input.caseName && (t.state === 'blocked' || t.state === 'queued' || t.state === 'running')
    );
    // Without a repository there is no worktree to make, and the task could never start.
    if (hasParallel && (await deps.hasRepository?.(input.caseName)) !== false) worktree = true;
  }

  const r = await createTask(
    {
      title: input.title,
      brief,
      ...(input.ask?.trim() ? { ask: input.ask.trim() } : {}),
      from: input.from,
      fromSessionId: input.fromSessionId,
      to: input.to,
      caseName: input.caseName,
      parentTaskId,
      ...(depsIds.length > 0 ? { dependsOn: depsIds } : {}),
      ...(input.planStepId ? { planStepId: input.planStepId } : {}),
      ...(input.scope?.trim() ? { scope: input.scope.trim() } : {}),
      ...(input.acceptanceCriteria?.trim() ? { acceptanceCriteria: input.acceptanceCriteria.trim() } : {}),
      ...(input.verifyCommand?.trim() ? { verifyCommand: input.verifyCommand.trim() } : {}),
      ...(input.testsExpected?.trim() ? { testsExpected: input.testsExpected.trim() } : {}),
      ...(input.checks?.length ? { checks: input.checks } : {}),
      ...(input.testsFor ? { testsFor: input.testsFor } : {}),
      ...(input.testSteps ? { testSteps: input.testSteps } : {}),
      ...(input.drills ? { drills: true } : {}),
      ...(input.judges ? { judges: input.judges } : {}),
      ...(oneAgent ? { oneAgent } : {}),
      initialState,
      ...(origin ? { origin: { workspace: origin.workspace, channel: origin.channel, thread: origin.thread } } : {}),
      depth,
      worktree,
      deadlineMinutes: input.deadlineMinutes,
      budgetUsd: input.budgetUsd,
    },
    now(deps)
  );
  if (!r.duplicate) {
    deps.notify(r.task, 'created');
    recordFlightEvent({
      traceId: r.task.origin?.thread || r.task.caseName || r.task.id,
      phase: 'delegation',
      kind: 'task.delegate',
      workspaceId: r.task.origin?.workspace,
      threadId: r.task.origin?.thread,
      agentId: r.task.to,
      taskId: r.task.id,
      summary: `${r.task.from} -> ${r.task.to}: ${r.task.title}`,
      data: {
        from: r.task.from,
        to: r.task.to,
        title: r.task.title,
        worktree: r.task.worktree,
        planStepId: r.task.planStepId,
      },
    });
  }
  await pump(deps);
  return { task: (await getTask(r.task.id)) ?? r.task, duplicate: r.duplicate };
}

let pumping: Promise<void> | undefined;
let pumpAgain = false;
/** Starts queued tasks while worker slots are free (oldest first). One pump at a time; a call during one adds a pass. */
export function pump(deps: DelegationDeps): Promise<void> {
  if (pumping) pumpAgain = true;
  pumping ??= (async () => {
    try {
      do {
        pumpAgain = false;
        await pumpOnce(deps);
      } while (pumpAgain);
    } finally {
      pumping = undefined;
    }
  })();
  return pumping;
}

async function pumpOnce(deps: DelegationDeps): Promise<void> {
  if (await isEstopActive()) return;
  const org = await readOrg();
  let all = await listTasks();
  // Resolve Task DAG dependencies: unblock tasks whose upstream dependencies are all `done`,
  // and cascade-fail tasks whose upstream dependency failed or was cancelled.
  const byId = new Map(all.map((t) => [t.id, t]));
  // A failed plan step is handed out again as a new task: the steps after it wait for that one.
  const current = (u: Task | undefined) =>
    u?.state === 'failed' && u.planStepId && u.origin
      ? (all
          .filter(
            (n) =>
              n.planStepId === u.planStepId &&
              n.createdAt >= u.createdAt &&
              n.state !== 'failed' &&
              n.state !== 'cancelled' &&
              n.origin?.workspace === u.origin!.workspace &&
              n.origin.thread === u.origin!.thread
          )
          .sort((a, b) => b.createdAt - a.createdAt)[0] ?? u)
      : u;
  let dagChanged = false;
  for (const t of all.filter((x) => x.state === 'blocked')) {
    const ups = (t.dependsOn ?? []).map((id) => current(byId.get(id)));
    const bad = ups.find(
      // Nobody could write the tests: the work goes on, with those of its own maker.
      (u) => !u || (!prepares(u) && (u.state === 'failed' || u.state === 'cancelled'))
    );
    if (bad?.state === 'failed' && bad.planStepId && bad.origin && t.planStepId) continue;
    if (bad || ups.some((u) => !u)) {
      const reason = bad
        ? `upstream task ${bad.id} ${bad.state}`
        : `upstream dependency missing (${(t.dependsOn ?? []).join(', ')})`;
      deps.notify(await applyTaskEvent(t.id, { type: 'fail', reason, now: now(deps) }), 'failed');
      dagChanged = true;
    } else if (ups.every((u) => u?.state === 'done' || (u && prepares(u) && TERMINAL.has(u.state)))) {
      deps.notify(await applyTaskEvent(t.id, { type: 'unblock', now: now(deps) }), 'unblocked');
      dagChanged = true;
    }
  }
  if (dagChanged) all = await listTasks();
  const busy = all.filter((t) => t.state === 'running');
  for (const t of busy) deps.claimHarness?.(t);
  let running = busy.length;
  // Oldest first, but a look at a doubtful test goes before new work: a finished step and all behind it wait for that.
  const queue = all.filter((x) => x.state === 'queued').reverse();
  for (const t of [...queue.filter((x) => x.judges), ...queue.filter((x) => !x.judges)]) {
    if (running >= org.limits.maxConcurrentWorkers) {
      const reason = `waiting for a free place: ${running} tasks run already, the most that may run at once`;
      if (!t.reason && !t.waiting)
        deps.notify(await applyTaskEvent(t.id, { type: 'hold', reason, now: now(deps) }), 'held');
      continue;
    }
    const agent = await getAgent(t.to);
    if (!agent) {
      deps.notify(await applyTaskEvent(t.id, { type: 'fail', reason: 'agent deleted', now: now(deps) }), 'failed');
      continue;
    }
    // Over its budget: the user decides. Every model failed: it rests first.
    if (t.waiting === 'budget' || (t.restUntil ?? 0) > now(deps)) continue;
    if (t.origin && deps.threadBudgetReached?.(t.origin)) {
      if (t.reason !== THREAD_TOKEN_LIMIT)
        deps.notify(await applyTaskEvent(t.id, { type: 'hold', reason: THREAD_TOKEN_LIMIT, now: now(deps) }), 'held');
      continue;
    }
    const hold = async (event: Omit<Extract<TaskEvent, { type: 'hold' }>, 'type' | 'now'>) =>
      deps.notify(await applyTaskEvent(t.id, { type: 'hold', ...event, now: now(deps) }), 'held');
    const choice = await deps.pickCli(t, agent);
    if ('hold' in choice) {
      if (!choice.exhausted || !t.triedClis?.length) {
        if (t.reason !== choice.hold || t.waiting !== choice.waiting)
          await hold({ reason: choice.hold, waiting: choice.waiting });
        continue;
      }
      // The entries refused the task itself, or none can even start: only a person or the lead can change that.
      if (t.reason?.startsWith('refused on ') || (t.reason?.startsWith(NO_START) && (t.rounds ?? 0) >= 2)) {
        const reason = `${choice.hold}; last: ${t.reason}`.slice(0, 500);
        deps.notify(await applyTaskEvent(t.id, { type: 'fail', reason, now: now(deps) }), 'failed');
        continue;
      }
      // Quotas reset and providers come back: it rests, then goes through the whole list again.
      const longest = now(deps) + Math.min(REST_MS * 2 ** (t.rounds ?? 0), MAX_REST_MS);
      const restUntil = Math.min(choice.until ?? Infinity, longest);
      const reason =
        `every model is out or failed, going on by itself; last: ${t.reason?.split('last: ').pop() ?? ''}`.slice(
          0,
          500
        );
      if (!t.rounds)
        await deps.tell?.(t, {
          en: `No model is left for "${t.title}" right now. It goes on by itself.`,
          id: `Belum ada model yang bisa dipakai untuk "${t.title}". Nanti lanjut sendiri.`,
        });
      await hold({ reason, waiting: 'quota', newRound: true, restUntil });
      continue;
    }
    try {
      const started = now(deps);
      const w = await deps.startWorker(t, agent, choice);
      const next = await applyTaskEvent(t.id, {
        type: 'start',
        sessionId: w.sessionId,
        cli: choice.cli,
        model: choice.model,
        endpoint: choice.endpoint,
        worktreePath: w.worktreePath,
        expectedMs: expectedMs(modelKey(choice), t.caseName),
        note: choice.skipped
          ? `rerouted to ${choice.endpoint ?? choice.cli}: ${choice.skipped}`.slice(0, 500)
          : undefined,
        now: now(deps),
      });
      if (t.origin) deps.trackWorker?.(w.sessionId, t.origin, started);
      running++;
      deps.notify(next, choice.skipped ? 'rerouted' : 'started');
    } catch (err) {
      const why = (err as Error).message;
      // No model can mend this: only the user can.
      if (err instanceof ProjectNotReady) {
        deps.notify(await applyTaskEvent(t.id, { type: 'fail', reason: why, now: now(deps) }), 'failed');
        continue;
      }
      // Another task took the provider in this very moment: its turn comes.
      if (/^provider .* in use by /.test(why)) {
        await hold({ reason: why, waiting: 'provider' });
        continue;
      }
      await hold({ reason: `${NO_START}: ${why}`.slice(0, 500), benchCli: modelKey(choice) });
      pumpAgain = true;
    }
  }
}

const NO_START = 'could not start worker';
/** The first rest after every model failed; each further round rests twice as long. */
const REST_MS = 10 * 60_000;
const MAX_REST_MS = 2 * 60 * 60_000;
const modelKey = (c: { cli?: string; endpoint?: string; model?: string }) =>
  benchKey(c.endpoint ?? c.cli ?? '', c.model, true);

/** An error on the screen of a quiet session counts after this long: its CLI may still be drawing. */
const FLAG_MS = 30_000;
/** Sessions that were reminded, and when. Once each: the second silence hands the task on. */
const reminded = new Map<string, number>();
/** Sessions whose open dialog was shown to the user. */
const shown = new Set<string>();
/**
 * What the watcher makes of a session that does not move: `silent` after two minutes (it is reminded once), `stuck`
 * two minutes after that, or at once when its CLI reported an error.
 */
async function silence(
  t: Task,
  pulse: Pulse,
  t0: number,
  deps: DelegationDeps
): Promise<'silent' | 'stuck' | undefined> {
  const sid = t.workerSessionId!;
  // Its result is being checked: the CLI has nothing to do meanwhile.
  if (pulse.state !== 'quiet' || reporting.has(sid)) return undefined;
  const flag = pulse.still >= FLAG_MS ? deps.whySilent?.(sid)?.kind : undefined;
  const dialog = deps.dialog?.(sid);
  if (flag && flag !== 'unknown' && !(dialog && flag === 'harness')) return 'stuck';
  if (pulse.still < SILENT_MS) return undefined;
  // Nobody types into a dialog we do not know: the user sees it, and the task waits for them.
  if (dialog) {
    if (!shown.has(sid))
      await deps.tell?.(t, {
        en: `"${t.title}" waits at a question in its terminal. Open the terminal to answer it:\n\`\`\`\n${dialog}\n\`\`\``,
        id: `"${t.title}" menunggu jawaban di terminalnya. Buka terminalnya untuk menjawab:\n\`\`\`\n${dialog}\n\`\`\``,
      });
    shown.add(sid);
    return undefined;
  }
  shown.delete(sid);
  const at = reminded.get(sid);
  if (at !== undefined) return t0 - at >= SILENT_MS ? 'stuck' : 'silent';
  reminded.set(sid, t0);
  await deps
    .say?.(
      sid,
      `[ConclaveHub] Task ${t.id} is still open: a chat post does not close it. If the work is finished or you are stuck, call report_result now. If not, carry on.`
    )
    .catch(() => {});
  return 'silent';
}

/** What the agent of an open task does right now. */
export async function taskActivity(t: Task, deps: DelegationDeps): Promise<Activity> {
  if (t.state === 'blocked') return 'waiting_step';
  if (t.state === 'review' || t.waiting === 'budget' || t.reason === THREAD_TOKEN_LIMIT) return 'waiting_answer';
  if (t.state === 'queued') return t.waiting === 'quota' ? 'waiting_quota' : 'waiting_provider';
  if (t.state !== 'running') return 'free';
  const pulse = await deps.pulse?.(t);
  const t0 = now(deps);
  if (pulse?.state === 'answer' || (pulse?.state === 'quiet' && deps.dialog?.(t.workerSessionId!)))
    return 'waiting_answer';
  const late = !!t.deadlineAt && t0 > t.deadlineAt;
  if (pulse?.state === 'command') return late ? 'slow' : 'running_command';
  if (pulse?.state === 'quiet' && pulse.still >= SILENT_MS && !reporting.has(t.workerSessionId!)) {
    const at = reminded.get(t.workerSessionId!);
    return at !== undefined && t0 - at >= SILENT_MS ? 'stuck' : 'silent';
  }
  return late ? 'slow' : 'working';
}

/** Its session is over: what was kept about it goes, and its speed counts for the model. */
function sessionOver(t: Task, done = false): void {
  if (!t.workerSessionId) return;
  reminded.delete(t.workerSessionId);
  shown.delete(t.workerSessionId);
  closeMeter(t.workerSessionId, modelKey(t), done);
}

/** Waiting does not mend a login or an empty balance: the user hears of it at once. */
async function tellAccount(t: Task, why: LimitVerdict | null | undefined, deps: DelegationDeps): Promise<void> {
  const text = accountNote(t, why);
  if (text) await deps.tell?.(t, text);
}

/** Waiting mends neither a login nor a balance: what the user is told. Undefined for every other failure. */
export function accountNote(
  c: Pick<Task, 'cli' | 'endpoint' | 'model'>,
  why: Pick<LimitVerdict, 'kind' | 'reason'> | null | undefined
): string | undefined {
  if (why?.kind !== 'login' && why?.kind !== 'billing') return undefined;
  const what = why.kind === 'login' ? 'needs a new login or key' : 'needs a top-up';
  return `${[c.endpoint ?? c.cli, c.model].filter(Boolean).join(' · ')} ${what}: ${why.reason.replace(/\.$/, '')}.`;
}

/** The next entry of the chain takes over from a worker that gave nothing back, with the cause on the task. */
async function rerouteSilent(t: Task, what: string, deps: DelegationDeps): Promise<void> {
  const sid = t.workerSessionId!;
  const source = t.endpoint ?? t.cli ?? '';
  const why = deps.whySilent?.(sid);
  const key = benchKey(source, t.model, true);
  // A CLI or connection hiccup: once more on the same model. A cause that stays: rest it, and on to the next.
  const again = !!why && worthRestart(why) && !t.restarted?.includes(key);
  if (why && !again && why.kind !== 'unknown' && !why.requestScoped) {
    const until = why.resetAt ?? (why.backoff ? undefined : now(deps) + (why.cooldownMs ?? 60 * 60_000));
    await deps.bench?.(benchKey(source, t.model, why.modelScoped), until, why.reason).catch(() => {});
  }
  const next = await applyTaskEvent(t.id, {
    type: 'requeue',
    reason: why
      ? `${FAILURE_LABEL[why.kind ?? 'unknown']} on ${key}, not the work itself: ${why.reason}. ${again ? 'Starting it once more' : 'Next model'}`.slice(
          0,
          500
        )
      : `worker on ${source} ${what}`,
    ...(again ? { restarted: key, resume: deps.conversation?.(sid) } : { benchCli: key }),
    verifyFeedback: t.verifyFeedback,
    now: now(deps),
  });
  await tellAccount(t, why, deps);
  sessionOver(t);
  // Also when its CLI already stopped: the open tab would keep the worktree from being merged.
  await deps.stopSession(sid).catch(() => {});
  deps.releaseHarness?.(t);
  deps.notify(next, 'rerouted');
}

/** Watcher pass: silence, limits, budget, lost worker, e-stop; then start what can start. Returns changed ids. */
export async function tick(deps: DelegationDeps): Promise<string[]> {
  const changed: string[] = [];
  const estop = await isEstopActive();
  const t0 = now(deps);
  const tasks = await listTasks();
  for (const t of tasks) {
    if (t.state === 'running' && t.workerSessionId && t.origin)
      deps.trackWorker?.(t.workerSessionId, t.origin, t.startedAt ?? t.createdAt);
  }
  await deps.refreshThreadUsage?.();
  for (const t of deps.refreshThreadUsage ? await listTasks() : tasks) {
    if (TERMINAL.has(t.state) || t.state === 'review') continue;
    let reason: string | undefined;
    let kind: 'cancel' | 'fail' = 'fail';
    if (estop) [reason, kind] = ['estop', 'cancel'];
    else if (t.state === 'running') {
      const sid = t.workerSessionId!;
      if (t.origin && deps.threadBudgetReached?.(t.origin)) {
        if (deps.sessionAlive(sid)) {
          await deps.stopSession(sid).catch(() => {});
          if (deps.sessionAlive(sid)) continue;
        }
        const held = await applyTaskEvent(t.id, {
          type: 'requeue',
          reason: THREAD_TOKEN_LIMIT,
          expectedWorkerSessionId: sid,
          verifyFeedback: t.verifyFeedback,
          now: t0,
        }).catch((err: unknown) => {
          if (!(err instanceof AgentStoreError) || err.code !== 'conflict') throw err;
        });
        if (held) {
          deps.releaseHarness?.(t);
          deps.notify(held, 'held');
          changed.push(t.id);
        }
        continue;
      }
      if (!deps.sessionAlive(sid)) {
        reason = deps.endReason?.(sid);
        if (!reason) {
          // 9router's empty-response failover: the entry gave nothing back, so the next one tries (not benched).
          await rerouteSilent(t, 'ended without a result', deps);
          changed.push(t.id);
          continue;
        }
      } else {
        const pulse = await deps.pulse?.(t);
        const tokens = deps.outputTokens?.(sid);
        if (pulse && tokens !== undefined) meterSession(sid, tokens, pulse.state, t0);
        if (pulse && (await silence(t, pulse, t0, deps)) === 'stuck') {
          await rerouteSilent(t, 'did not report', deps);
          changed.push(t.id);
          continue;
        }
        if (t.budgetUsd !== undefined && (deps.sessionCostUsd(sid) ?? 0) > t.budgetUsd) {
          await stopOverBudget(t, deps);
          changed.push(t.id);
          continue;
        }
      }
    }
    if (!reason && t.state === 'running' && deps.limitHit) {
      const hit = deps.limitHit(t.workerSessionId!);
      // The provider is overloaded or away: maybe a one-off, so the same model gets one more try.
      if (hit && worthRestart(hit)) {
        await rerouteSilent(t, 'did not report', deps);
        changed.push(t.id);
        continue;
      }
      if (hit) {
        // Another CLI of the chain takes the task over; the agent (memory, skills) stays the same.
        const source = t.endpoint ?? t.cli ?? '';
        const key = benchKey(source, t.model, hit.modelScoped);
        // A request-scoped refusal says nothing about the source: try the next entry, bench nothing.
        if (!hit.requestScoped) {
          const until = hit.resetAt ?? (hit.backoff ? undefined : t0 + (hit.cooldownMs ?? 60 * 60_000));
          await deps.bench?.(key, until, hit.reason).catch(() => {});
        }
        const next = await applyTaskEvent(t.id, {
          type: 'requeue',
          reason: `${hit.requestScoped ? 'refused' : 'limit'} on ${key}: ${hit.reason}`,
          benchCli: hit.requestScoped && t.model ? `${source}#${t.model}` : key,
          verifyFeedback: t.verifyFeedback,
          now: t0,
        });
        await tellAccount(t, hit, deps);
        sessionOver(t);
        await deps.stopSession(t.workerSessionId!).catch(() => {});
        deps.releaseHarness?.(t);
        deps.notify(next, 'rerouted');
        changed.push(t.id);
        continue;
      }
    }
    if (!reason && t.state === 'running' && deps.modelLow) {
      const endpoints = await readCustomModelHosts(getDataDir()).catch(() => []);
      // The last tenth of a plan still beats starting over on a free cloud model.
      const better = (pick: CliChoice) => !isFreeCloudChoice(pick, endpoints);
      if (await moveOffLow(t, deps, 'low quota', better)) {
        changed.push(t.id);
        continue;
      }
    }
    if (!reason) continue;
    const next = await applyTaskEvent(t.id, { type: kind, reason, now: t0 });
    sessionOver(t);
    if (t.workerSessionId && deps.sessionAlive(t.workerSessionId))
      await deps.stopSession(t.workerSessionId).catch(() => {});
    deps.releaseHarness?.(t);
    deps.notify(next, kind === 'cancel' ? 'cancelled' : 'failed');
    changed.push(t.id);
  }
  if (!estop) await pump(deps);
  return changed;
}

/** The work so far stays in its worktree; the user decides whether it may cost more. */
async function stopOverBudget(t: Task, deps: DelegationDeps): Promise<void> {
  const next = await applyTaskEvent(t.id, {
    type: 'requeue',
    reason: `over its budget of $${t.budgetUsd}`,
    waiting: 'budget',
    verifyFeedback: t.verifyFeedback,
    now: now(deps),
  });
  sessionOver(t);
  await deps.stopSession(t.workerSessionId!).catch(() => {});
  deps.releaseHarness?.(t);
  deps.notify(next, 'held');
  await deps.tell?.(t, {
    en: `"${t.title}" stopped: it used up its budget of $${t.budgetUsd}. To go on, open it on the Task board and add the same amount again, or cancel it.`,
    id: `"${t.title}" berhenti: anggarannya $${t.budgetUsd} sudah habis. Buka di Task board untuk menambah jumlah yang sama, atau batalkan.`,
  });
}

/** Moves a running task whose model is below the quota floor to the router's next pick, when `accept` takes that pick. */
async function moveOffLow(
  t: Task,
  deps: DelegationDeps,
  why: string,
  accept: (pick: CliChoice, agent: AgentProfile) => boolean
): Promise<boolean> {
  const sid = t.workerSessionId;
  if (t.state !== 'running' || !sid || !t.cli || !deps.modelLow) return false;
  const low = await deps.modelLow({ cli: t.cli, model: t.model, endpoint: t.endpoint });
  const agent = low ? await getAgent(t.to) : undefined;
  if (!agent) return false;
  const pick = await deps.pickCli(t, agent);
  if ('hold' in pick || !accept(pick, agent)) return false;
  if (pick.cli === t.cli && pick.model === t.model && pick.endpoint === t.endpoint) return false;
  // Not put in triedClis: the task may come back to this model once its plan resets.
  const next = await applyTaskEvent(t.id, {
    type: 'requeue',
    reason: `${why}: ${low}`.slice(0, 500),
    expectedWorkerSessionId: sid,
    verifyFeedback: t.verifyFeedback,
    now: now(deps),
  }).catch((err: unknown) => {
    if (!(err instanceof AgentStoreError)) throw err; // it finished or moved in the meantime
  });
  if (!next) return false;
  sessionOver(t);
  await deps.stopSession(sid).catch(() => {});
  deps.releaseHarness?.(t);
  deps.notify(next, 'rerouted');
  return true;
}

/**
 * The user put models in the team's order while work runs: a task whose own model is running out moves to one of
 * them now, instead of when it stops halfway. Its worktree stays. Returns the ids that moved.
 */
export async function switchToRaised(raised: CliChoice[], deps: DelegationDeps): Promise<string[]> {
  const moved: string[] = [];
  if (!raised.length) return moved;
  // An agent with its own list does not follow the team's.
  const accept = (pick: CliChoice, agent: AgentProfile) =>
    !agent.cliChain?.length &&
    raised.some((c) => c.model === pick.model && (c.endpoint ?? c.cli) === (pick.endpoint ?? pick.cli));
  for (const t of await listTasks()) if (await moveOffLow(t, deps, 'model order changed', accept)) moved.push(t.id);
  return moved;
}

/**
 * After a failed check the next entry of this agent's own CLI chain takes over (the user orders it, cheap first).
 * Returns the key to skip, or undefined when no other entry can run now: then the same model tries again. Never
 * reaches outside that chain, so a worker limited to free models stays on free models.
 */
async function nextChoiceAfter(t: Task, deps: DelegationDeps): Promise<string | undefined> {
  const source = t.endpoint ?? t.cli;
  const agent = source ? await getAgent(t.to) : undefined;
  if (!source || !agent) return undefined;
  const key = t.model ? `${source}#${t.model}` : source;
  const pick = await deps.pickCli({ ...t, triedClis: [key] }, agent).catch(() => undefined);
  return pick && (!('hold' in pick) || pick.waiting === 'provider') ? key : undefined;
}

/** Tasks whose failed check was told to their worker in its own session; the next failure goes to another model. */
const toldInSession = new Set<string>();
/** A CLI that stopped waiting for the checks never reads their answer: past this, the failure restarts the task. */
const ANSWER_READ_MS = 45_000;
const refusedTests = new Map<string, number>();
/** Sent back as often as the settings allow, and the user wants to decide then (else the lead goes on). */
export function needsUser(t: Task): boolean {
  if (!t.revisions) return false;
  const { maxRevisions, afterRevisions } = taskLimits();
  return afterRevisions === 'user' && t.revisions >= maxRevisions;
}
/** The user was asked what to do with this result and has not answered in its thread. */
export function waitsForUser(t: Task, thread: ChatMessage[]): boolean {
  if (t.state !== 'review' || !t.planStepId || !needsUser(t)) return false;
  return !thread.some((m) => m.author.kind === 'human' && !m.author.bot && m.ts > t.updatedAt);
}
/** The task that writes tests is no step of the plan. */
const prepares = (t: Pick<Task, 'testsFor'>) => !!t.testsFor;
const reporting = new Map<string, Promise<Task>>();
/** The worker's `report_result`: only from the worker session of a running task. A repeat while the checks run joins them. */
export function reportResult(workerSessionId: string, raw: unknown, deps: DelegationDeps): Promise<Task> {
  const open = reporting.get(workerSessionId);
  if (open) return open;
  const run = settleReport(workerSessionId, raw, deps).finally(() => reporting.delete(workerSessionId));
  reporting.set(workerSessionId, run);
  return run;
}

async function settleReport(workerSessionId: string, raw: unknown, deps: DelegationDeps): Promise<Task> {
  const result: TaskResult = TaskResultSchema.parse(raw);
  const t = (await listTasks()).find((x) => x.workerSessionId === workerSessionId && x.state === 'running');
  if (!t) throw new AgentStoreError('This session is not working on a task', 'forbidden');

  const step = !!t.planStepId && !prepares(t) && !t.judges;
  const fails = t.sentBack ?? 0;
  // Half-done work and merge clashes are no failed test: they have their own count.
  const mayHandOn = (t.handedOn ?? 0) < taskLimits().maxHandedOn;
  /** The same agent goes on from the same files, on another model of its list than the one that just failed. */
  const goOn = async (reason: string, feedback: string, count: 'sentBack' | 'handedOn' = 'sentBack'): Promise<Task> => {
    deps.releaseHarness?.(t);
    const benchCli = await nextChoiceAfter(t, deps);
    const next = await applyTaskEvent(t.id, {
      type: 'requeue',
      ...(benchCli ? { benchCli } : {}),
      [count]: true,
      reason,
      verifyFeedback: feedback,
      now: now(deps),
    });
    sessionOver(t);
    await deps.stopSession(workerSessionId).catch(() => {});
    deps.notify(next, 'rerouted');
    await pump(deps);
    return next;
  };

  // It looked at the tests: whatever it calls that, a correction is taken and merged for the maker.
  if (t.judges && result.status !== 'failed') result.status = 'done';
  if (t.testsFor && result.status !== 'failed') {
    // "partial" is no way around the check: tests are taken, or refused with the reason.
    result.status = 'done';
    const started = now(deps);
    try {
      if (t.testsFor === 'plan')
        result.evidence.push(...(await lockPlanTests(t, (result.test_files ??= []), result.skipped_drills)));
      else await lockTests(t, result.skipped_drills);
    } catch (err) {
      const key = `${t.id}:${t.attempts}`;
      const tries = (refusedTests.get(key) ?? 0) + 1;
      refusedTests.set(key, tries);
      const why = (err as Error).message;
      if (err instanceof AgentStoreError && tries <= 3) {
        if (now(deps) - started > ANSWER_READ_MS)
          void deps.say?.(workerSessionId, `[ConclaveHub] ${why}`).catch(() => {});
        throw err;
      }
      console.warn('[delegation] tests not taken:', err);
      if (fails < 2) return goOn('its tests were refused', why);
      result.status = 'failed';
      result.summary = `The tests could not be taken: ${why}`.slice(0, 4000);
    }
  }

  let check: Task['check'];
  /** Set = task revision: the lead writes what is wrong and how to solve it. */
  let reviewWhy: string | undefined;
  // A maker that says done is judged by its tests, whatever it remarks about others: the plan's tester looks at the whole.
  if (step && result.needs_fix?.length && result.status === 'done' && testsOf(t)) {
    result.evidence.push(...result.needs_fix.map((f) => `[remark] ${f}`));
    result.needs_fix = undefined;
  }
  if (step && result.needs_fix?.length)
    // It lists faults of finished steps: red tests are right then, and another model would only find them again.
    reviewWhy = `it found faults in finished work: ${result.needs_fix.map((f, i) => `(${i + 1}) ${f}`).join(' ')}`;
  else if (step && (result.status === 'partial' || result.status === 'failed')) {
    if (mayHandOn)
      return goOn(
        `reported as ${result.status}`,
        `The work is not finished. What the last worker wrote:\n${result.summary}\nIts files are in this worktree: go on from there.`,
        'handedOn'
      );
    reviewWhy = `it is still ${result.status} after ${(t.handedOn ?? 0) + 1} tries`;
    result.status = 'partial';
  } else if (step && result.status === 'blocked') reviewWhy = 'the worker is stuck';
  else if (result.status === 'done' && !prepares(t)) {
    const verify = await (deps.verifyResult ? deps.verifyResult(t, result) : checkStep(t)).catch((err: unknown) => {
      console.warn('[delegation] checks could not run:', err);
      return null;
    });
    if (verify) {
      if (t.caseName) noteTestTime(t.caseName, verify.durationMs);
      if (!verify.ok) {
        // First the worker that still knows the work, then another model, then the lead changes the approach.
        const read = verify.durationMs < ANSWER_READ_MS;
        if (!fails && !t.revisions && !toldInSession.has(t.id) && (read || deps.say)) {
          toldInSession.add(t.id);
          const text = `[CHECKS_FAILED] Not accepted yet. Fix these, then call report_result again:\n${verify.outputTail}`;
          if (!read) void deps.say!(workerSessionId, `[ConclaveHub] ${text}`).catch(() => {});
          throw new AgentStoreError(text, 'conflict');
        }
        const plan = step || verify.command === t.verifyCommand;
        if (fails < (plan ? 1 : (deps.maxVerifyRetries ?? 2)))
          return goOn(
            `verify failed (${verify.command}, exit ${verify.exitCode})`,
            `Verification failed (${verify.command}, exit ${verify.exitCode}):\n${verify.outputTail}`
          );
        if (!plan) {
          const failed = await applyTaskEvent(t.id, {
            type: 'fail',
            reason: `verify failed after ${t.attempts} attempts (${verify.command}): ${verify.outputTail.slice(0, 300)}`,
            now: now(deps),
          });
          sessionOver(t);
          await deps.stopSession(workerSessionId).catch(() => {});
          deps.releaseHarness?.(t);
          deps.notify(failed, 'failed');
          await pump(deps);
          return failed;
        }
        reviewWhy = verify.failed?.length
          ? `these tests still fail: ${verify.failed.slice(0, 5).join(' | ')}`
          : `the tests still fail (${verify.command}): ${verify.outputTail.slice(-300)}`;
      }
      check = { ok: verify.ok, what: verify.command };
      if (result.evidence.length < 50) {
        const how = verify.ok ? `passed (${verify.durationMs}ms)` : `FAILED (exit ${verify.exitCode})`;
        const what = verify.ok && verify.passed?.length ? verify.passed.join(' + ') : verify.command;
        result.evidence.push(`[verify] ${what} ${how}`.slice(0, 1000));
        if (verify.known?.length)
          result.evidence.push(`[verify] ${verify.known.join(' + ')} failed before this step too`);
      }
    }
  }

  // Git knows what changed; a worker forgets files or names them by its worktree, which is gone after the merge.
  const changed = await (deps.changedFiles ?? changedInWorktree)(t);
  if (changed?.length) result.files = changed.slice(0, 100);
  const mergeFirst = result.status === 'done' && !reviewWhy && mergesOnDone(t, deps);
  let next = await applyTaskEvent(t.id, {
    type: 'result',
    result,
    check,
    needsReview: !!reviewWhy || mergeFirst,
    ...(reviewWhy ? { reviewWhy: reviewWhy.slice(0, 2000) } : {}),
    now: now(deps),
  });
  if (mergeFirst) {
    // The merge needs the worker's session closed.
    await deps.stopSession(workerSessionId).catch(() => {});
    const clash = await deps.mergeWorktree!(t).then(
      () => undefined,
      (err: Error) => err.message || 'git refused'
    );
    if (clash === undefined) next = await applyTaskEvent(t.id, { type: 'accept', now: now(deps) });
    else if (mayHandOn) {
      next = await applyTaskEvent(t.id, {
        type: 'requeue',
        handedOn: true,
        reason: `clashes with the main branch: ${clash}`.slice(0, 500),
        verifyFeedback:
          `Your work passed its tests but could not be merged: ${clash.slice(0, 1500)}\nMerge the main branch into ` +
          'yours, settle the conflicts so that both sides keep working, then report again.',
        now: now(deps),
      });
      sessionOver(t);
      deps.releaseHarness?.(t);
      deps.notify(next, 'rerouted');
      await pump(deps);
      return next;
    } else
      next = await applyTaskEvent(t.id, {
        type: 'hold',
        reason: `clashes with the main branch: ${clash}`,
        now: now(deps),
      });
  }
  sessionOver(t, next.state === 'done');
  deps.notify(next, next.state);
  recordFlightEvent({
    traceId: t.origin?.thread || t.caseName || t.id,
    phase: result.status === 'done' || result.status === 'failed' ? 'finish' : 'delegation',
    kind: 'task.report',
    level: result.status === 'failed' ? 'error' : 'info',
    workspaceId: t.origin?.workspace,
    threadId: t.origin?.thread,
    agentId: t.to,
    taskId: t.id,
    sessionId: workerSessionId,
    summary: `${t.to} reported ${result.status}: ${result.summary.slice(0, 180)}`,
    data: {
      status: result.status,
      files: result.files,
      evidenceCount: result.evidence.length,
      needsReview: next.state === 'review',
    },
  });
  const source = t.endpoint ?? t.cli;
  if (source && result.status !== 'failed')
    await deps.unbench?.(t.model ? [source, `${source}#${t.model}`] : [source]).catch(() => {});
  await deps.stopSession(workerSessionId).catch(() => {});
  // Also while it waits for review: its session is closed, so the next agent may use this CLI.
  deps.releaseHarness?.(t);
  // The tests live on as a commit; nothing of this worktree is merged by itself. A corrected test reaches the main
  // branch with the work it belongs to: alone it would be red there for everybody.
  if ((t.testsFor || t.judges) && t.caseName) await deps.cleanupWorktree?.(t.caseName, t.id).catch(() => {});
  else if (next.state === 'done' && t.worktree && t.caseName && deps.cleanupWorktree) {
    const repoCfg = await readRepoConfig(join(getCasesDir(), t.caseName)).catch(() => null);
    if (repoCfg?.worktree?.autoCleanupOnDone) {
      await deps.cleanupWorktree(t.caseName, t.id).catch(() => {});
    }
  }
  await pump(deps);
  return next;
}

async function assertReviewer(t: Task, by: string): Promise<void> {
  if (by === ORG_ROOT || by === BY_SERVER) return;
  const ws = await workspaceForCase(t.caseName).catch(() => undefined);
  const isLead = !!ws?.lead && ws.lead === by;
  if (by === t.to || (by !== t.from && !isLead)) {
    throw new AgentStoreError('Only the lead, sender, or user checks a worker result', 'forbidden');
  }
}

/**
 * A plan step's work is merged by the server, not by a prompt: the next step starts from the main checkout, so
 * unmerged work would be missing there. Only a worktree on this machine.
 */
const mergesOnDone = (t: Task, deps: DelegationDeps) =>
  !!(deps.mergeWorktree && t.planStepId && !t.judges && t.worktree && t.worktreePath && t.caseName);

/** Lead or user accepts a result in review, marking the task done. */
export async function acceptTask(
  id: string,
  by: string,
  note: string | undefined,
  deps: DelegationDeps
): Promise<Task> {
  const t = await getTask(id);
  if (!t) throw new AgentStoreError(`Task ${id} not found`, 'not_found');
  await assertReviewer(t, by);
  if (t.state === 'review' && t.planStepId && t.check?.ok === false && by !== ORG_ROOT)
    throw new AgentStoreError(
      '[CHECKS_RED] Its tests are red, so it cannot be accepted. Call reject_task with what is wrong and how to solve it.',
      'conflict'
    );
  // Reported with faults or as stuck, its tests were never judged: then they are now.
  if (t.state === 'review' && t.planStepId && !prepares(t) && !t.check && by !== ORG_ROOT) {
    const res = await (deps.verifyResult ? deps.verifyResult(t, t.result!) : checkStep(t)).catch(() => null);
    if (res && !res.ok)
      throw new AgentStoreError(
        `[CHECKS_RED] Its tests are red${res.failed?.length ? ` (${res.failed.slice(0, 5).join(' | ')})` : ''}, so it ` +
          'cannot be accepted. Call reject_task with what is wrong and how to solve it, with tests_wrong when a test is ' +
          'wrong. Only the user can accept it as it is, on the Task board: ask them.',
        'conflict'
      );
  }
  if (t.state === 'review' && mergesOnDone(t, deps)) {
    try {
      await deps.mergeWorktree!(t);
    } catch (err) {
      throw new AgentStoreError(
        `[MERGE_FAILED] Not accepted, the work in ${t.worktreePath} could not be merged: ${(err as Error).message}. Fix that and accept again, or reject_task with what the worker must change.`,
        'conflict'
      );
    }
  }
  const next = await applyTaskEvent(id, { type: 'accept', note, by, now: now(deps) });
  if (t.worktree && t.caseName && deps.cleanupWorktree) {
    const repoCfg = await readRepoConfig(join(getCasesDir(), t.caseName)).catch(() => null);
    if (repoCfg?.worktree?.autoCleanupOnDone) {
      await deps.cleanupWorktree(t.caseName, t.id).catch(() => {});
    }
  }
  deps.releaseHarness?.(t);
  deps.notify(next, 'done');
  await pump(deps);
  return next;
}

/** Lead or user sends a result in review back: a plan step is done again, other work is marked failed. */
/** Fixes of finished steps, handed out in the same thread since this task began. */
async function fixesSince(t: Task): Promise<Task[]> {
  const same = (await listTasks()).filter(
    (n) =>
      n.planStepId &&
      n.planStepId !== t.planStepId &&
      n.origin?.workspace === t.origin?.workspace &&
      n.origin?.thread === t.origin?.thread
  );
  return same.filter(
    (n) =>
      n.createdAt >= (t.startedAt ?? t.createdAt) &&
      n.state !== 'failed' &&
      n.state !== 'cancelled' &&
      !n.dependsOn?.includes(t.id) &&
      same.some(
        (o) => o.id !== n.id && o.planStepId === n.planStepId && o.state === 'done' && o.createdAt <= n.createdAt
      )
  );
}

export async function rejectTask(
  id: string,
  by: string,
  reason: string,
  deps: DelegationDeps,
  testsWrong = false,
  /** Unfinished tasks it cannot go on without. */
  waitFor: string[] = []
): Promise<Task> {
  const t = await getTask(id);
  if (!t) throw new AgentStoreError(`Task ${id} not found`, 'not_found');
  await assertReviewer(t, by);
  const o = t.origin;
  const thread = o ? await readThread(o.workspace, o.channel, o.thread).catch(() => []) : [];
  if (by !== ORG_ROOT && waitsForUser(t, thread))
    throw new AgentStoreError(
      `[ASK_USER] This was sent back ${t.revisions} times and still fails. The user was asked what to do: wait for their answer in the thread.`,
      'conflict'
    );
  const fixes = t.state === 'review' && t.planStepId ? await fixesSince(t) : [];
  // Run again now, it would find the same faults once more.
  if (
    t.state === 'review' &&
    t.planStepId &&
    t.result?.needs_fix?.length &&
    !fixes.length &&
    !testsWrong &&
    by !== ORG_ROOT &&
    by !== BY_SERVER
  )
    throw new AgentStoreError(
      '[FIX_FIRST] It found faults in finished steps. First give each fix to whoever did that step with delegate_task ' +
        '(its plan_step_id), then call reject_task again: this one waits for those fixes by itself. If the faults need no fix, call accept_task.',
      'conflict'
    );
  if (testsWrong && t.state === 'review' && !prepares(t)) unlockTests(t);
  // A plan step goes back to its worker with what is wrong and the solution; the plan never stops on it.
  if (t.state === 'review' && (t.planStepId || t.testsFor === 'plan')) {
    const again = await applyTaskEvent(id, {
      type: 'requeue',
      revision: true,
      reason: `sent back: ${reason}`.slice(0, 500),
      verifyFeedback: `${by === ORG_ROOT ? 'The user' : by === BY_SERVER ? 'ConclaveHub' : 'The lead'} sent it back: ${reason}`,
      after: [...new Set([...fixes.filter((f) => !TERMINAL.has(f.state)).map((f) => f.id), ...waitFor])],
      now: now(deps),
    });
    deps.notify(again, 'rerouted');
    await pump(deps);
    return again;
  }
  const next = await applyTaskEvent(id, { type: 'reject', reason, by, now: now(deps) });
  deps.notify(next, 'failed');
  await pump(deps);
  return next;
}

/** The user lets a task that used up its budget go on: its next session may cost as much again. */
export async function resumeTask(id: string, deps: DelegationDeps): Promise<Task> {
  const next = await applyTaskEvent(id, { type: 'resume', now: now(deps) });
  deps.notify(next, 'retried');
  await pump(deps);
  return next;
}

/** Cancel by the user, or by the agent that created it. */
export async function cancelTask(id: string, by: string, deps: DelegationDeps): Promise<Task> {
  const t = await getTask(id);
  if (!t) throw new AgentStoreError(`Task ${id} not found`, 'not_found');
  if (by !== ORG_ROOT && t.from !== by)
    throw new AgentStoreError('Only its sender or the user cancels a task', 'forbidden');
  const next = await applyTaskEvent(id, {
    type: 'cancel',
    reason: by === ORG_ROOT ? 'by user' : `by ${by}`,
    now: now(deps),
  });
  sessionOver(t);
  if (t.workerSessionId) await deps.stopSession(t.workerSessionId).catch(() => {});
  deps.releaseHarness?.(t);
  if (t.worktree && t.caseName) await deps.cleanupWorktree?.(t.caseName, t.id).catch(() => {});
  deps.notify(next, 'cancelled');
  await pump(deps);
  return next;
}

/** First prompt of a worker: the brief, and how to hand the answer back. */
export function workerPrompt(t: Task, senderName: string): string {
  const sentBack = / sent it back: /.test(t.verifyFeedback?.slice(0, 40) ?? '');
  return [
    `ConclaveHub task ${t.id} from ${senderName}: ${t.title}`,
    '',
    t.brief,
    !t.judges && testsNote(t) && `\n${testsNote(t)}`,
    t.planStepId && checksNote(t.caseName, t.checks) ? `\n${checksNote(t.caseName, t.checks)}` : '',
    t.verifyFeedback
      ? `\n${
          sentBack
            ? 'SENT BACK — DO THIS NOW. It is newer than the task above: where the two disagree, this counts.'
            : 'PREVIOUS ATTEMPT FAILED VERIFICATION — FIX THESE ERRORS:'
        }\n${t.verifyFeedback}`
      : '',
    '',
    `Talking in chat: ${senderName} and the user follow this task in its #agent-chat thread, never your terminal.`,
    ...(t.ask ? [`${senderName} handed it over in chat with: "${t.ask}"`] : []),
    `- Write your posts and the summary of report_result in the language of ${t.ask ? `${senderName}'s chat message above` : t.testsFor ? 'what the user asked for, quoted above' : 'the task above'}.`,
    `- Before you start, post your plan there with post_message (channel "agent-chat", thread "${t.id}"): one line to`,
    `  ${senderName} that you are on it, then 3 to 6 short bullets of what you will do. Then start right away; do`,
    '  not wait for an answer.',
    '- Messages may reach you while you work (a correction, a new idea). Fold them in, and acknowledge each in',
    '  the thread in a line or two.',
    '- Write like a teammate in a chat: at most about 10 sentences a post, bullets are fine. Logs, file lists',
    '  and test output go in report_result evidence, never in a post.',
    '',
    'When finished (or blocked), call the `report_result` tool of the conclavehub MCP server exactly once with',
    '{status: done|partial|blocked|failed, summary, files (paths you changed or made), evidence (commands run,',
    `test output lines)}. The summary is posted in the thread as your reply to ${senderName}: write it as that`,
    'chat message (what you did, what is left), not a report. Your sender reads only that, not this conversation.',
    ...(t.planStepId
      ? [
          'If you found a fault in work that is already finished and it is not yours to fix, list it in `needs_fix` (one',
          'line each, starting with the number of the step: "1.2: what is wrong, where"). It is then fixed and you check again. Leave out wishes and ideas.',
        ]
      : []),
    t.deadlineMinutes ? `This should take about ${t.deadlineMinutes} minutes.` : '',
  ]
    .filter((l, i, a) => l || a[i - 1])
    .join('\n');
}
