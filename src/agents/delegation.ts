/**
 * @fileoverview ConclaveHub delegation engine (BRAINSTORM.md P3 §3, §4, §8): turns a hand-off into a task,
 * starts a worker session for it, watches it, and records the structured result.
 *
 * All guards live here, never in a prompt: e-stop, the org rule (down and sideways only), the depth limit,
 * one open task per (sender, target, brief), and the worker cap (more tasks wait `queued`). The watcher
 * (`tick`) fails a task past its deadline or budget, or whose worker session is gone, cancels everything on
 * e-stop, and starts queued tasks when a slot frees. IO is injected (`DelegationDeps`) so tests drive it.
 */
import { join } from 'node:path';
import { AgentStoreError, getAgent, type AgentProfile } from './agent-store.js';
import { readThread } from './chat-store.js';
import { isToolAllowedInStage } from './sop-stage-tools.js';
import { recordSopViolation } from './sop-telemetry.js';
import { recordFlightEvent } from './flight-recorder.js';
import { isEstopActive } from './estop.js';
import { canDelegate, readOrg, ORG_ROOT } from './org-store.js';
import { orgForCase, workspaceForCase } from './workspace-store.js';
import { benchKey, FAILURE_LABEL, worthRestart, type LimitVerdict } from './limit-rules.js';
import { isFreeCloudChoice } from './free-mode.js';
import { changedInWorktree, leadMustCheck, type VerifyRunResult } from './verify-gate.js';
import { checksNote, saveChoice } from './project-checks.js';
import { checkStep, lockTests, testsBrief, testsNote, testsOf, testWriters, unlockTests } from './step-tests.js';
import { resolveCasePath } from '../web/routes/case-routes.js';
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
  pickCli(task: Task, agent: AgentProfile): Promise<CliChoice | { hold: string; exhausted?: boolean }>;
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
  /** Whether the project folder is a git repository, which a task's own worktree needs. */
  hasRepository?(caseName: string): Promise<boolean>;
  /** The session works, or waits for someone's answer. */
  sessionBusy?(sessionId: string): Promise<boolean>;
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
  /** Set by the server for the reviewer's task that picks the plan's tools. */
  chooseChecks?: boolean;
  /** Set by the server for the task that writes a step's tests (see Task.testsFor). */
  testsFor?: string;
  drills?: boolean;
  worktree?: boolean;
  deadlineMinutes?: number;
  budgetUsd?: number;
}

const now = (d: DelegationDeps) => (d.now ?? Date.now)();

/**
 * Work without a plan gets its tests from somebody else too, first: a request for one agent, and a finished step that
 * is handed out again, because it has a fault that a test must show.
 */
async function testFirst(
  input: DelegateInput,
  origin: TaskOrigin | undefined,
  oneAgent: boolean,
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
  const ws = built || oneAgent ? await workspaceForCase(input.caseName).catch(() => undefined) : undefined;
  if (!ws || !(await deps.hasRepository?.(input.caseName))) return undefined;
  const { ids, none } = await testWriters(ws.agents, ws.lead);
  const to = none.has(input.to) ? undefined : ids.find((id) => id !== input.to);
  if (!to) return undefined;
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
    if (!canDelegate(org, input.from, input.to))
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
  if (input.from !== ORG_ROOT && origin) {
    const threadMsgs = await readThread(origin.workspace, origin.channel, origin.thread).catch(() => []);
    const wf = [...threadMsgs].reverse().find((m) => !m.deleted && m.leadWorkflow)?.leadWorkflow;
    oneAgent = !!threadMsgs[0]?.oneAgent && !!input.planStepId;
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

  const fault = await testFirst(input, origin, oneAgent, deps);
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
      ...(input.chooseChecks ? { chooseChecks: true } : {}),
      ...(input.testsFor ? { testsFor: input.testsFor } : {}),
      ...(input.drills ? { drills: true } : {}),
      ...(oneAgent ? { oneAgent } : {}),
      initialState,
      ...(origin ? { origin: { workspace: origin.workspace, channel: origin.channel, thread: origin.thread } } : {}),
      depth,
      worktree,
      deadlineMinutes: input.deadlineMinutes ?? org.limits.defaultDeadlineMinutes,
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
      // Nobody picked the tools or wrote the tests: the plan goes on, with what the project is set up for.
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
  for (const t of all.filter((x) => x.state === 'queued').reverse()) {
    if (running >= org.limits.maxConcurrentWorkers) break;
    const agent = await getAgent(t.to);
    if (!agent) {
      deps.notify(await applyTaskEvent(t.id, { type: 'fail', reason: 'agent deleted', now: now(deps) }), 'failed');
      continue;
    }
    if (t.origin && deps.threadBudgetReached?.(t.origin)) {
      if (t.reason !== THREAD_TOKEN_LIMIT)
        deps.notify(await applyTaskEvent(t.id, { type: 'hold', reason: THREAD_TOKEN_LIMIT, now: now(deps) }), 'held');
      continue;
    }
    const choice = await deps.pickCli(t, agent);
    if ('hold' in choice) {
      if (choice.exhausted && t.triedClis?.length) {
        // Quotas reset and providers come back: twice more through the list, waiting for whatever still rests. Not
        // when the entries refused the task itself.
        if ((t.rounds ?? 0) < 2 && !t.reason?.startsWith('refused on ')) {
          const reason =
            `every model failed for a technical reason, waiting to try again; last: ${t.reason ?? ''}`.slice(0, 500);
          deps.notify(await applyTaskEvent(t.id, { type: 'hold', newRound: true, reason, now: now(deps) }), 'held');
          pumpAgain = true;
          continue;
        }
        const reason = `${choice.hold}; last: ${t.reason ?? 'no reason'}`.slice(0, 500);
        deps.notify(await applyTaskEvent(t.id, { type: 'fail', reason, now: now(deps) }), 'failed');
        continue;
      }
      if (t.reason !== choice.hold)
        deps.notify(await applyTaskEvent(t.id, { type: 'hold', reason: choice.hold, now: now(deps) }), 'held');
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
        note: choice.skipped
          ? `rerouted to ${choice.endpoint ?? choice.cli}: ${choice.skipped}`.slice(0, 500)
          : undefined,
        now: now(deps),
      });
      if (t.origin) deps.trackWorker?.(w.sessionId, t.origin, started);
      running++;
      deps.notify(next, choice.skipped ? 'rerouted' : 'started');
    } catch (err) {
      const reason = `could not start worker: ${(err as Error).message}`.slice(0, 500);
      deps.notify(await applyTaskEvent(t.id, { type: 'fail', reason, now: now(deps) }), 'failed');
    }
  }
}

/** Idle this long with a task open, nothing asked and nothing reported: the next model takes over. */
const SILENT_MS = 5 * 60_000;
const idleSince = new Map<string, number>();
/**
 * Idle for over a minute with its task open, and either reminded twice or with the cause on its screen (an instant
 * refusal ends the turn before anyone sees it work, so no reminder ever goes out).
 */
async function staysSilent(sessionId: string, t0: number, deps: DelegationDeps): Promise<boolean> {
  if (!deps.sessionBusy || (await deps.sessionBusy(sessionId))) {
    idleSince.delete(sessionId);
    return false;
  }
  const since = idleSince.get(sessionId) ?? t0;
  idleSince.set(sessionId, since);
  const sent = reportNudges.get(sessionId);
  if (sent && sent.count >= 2 && t0 - sent.at >= 60_000) return true;
  const kind = t0 - since >= 60_000 ? deps.whySilent?.(sessionId)?.kind : undefined;
  // Nothing on its screen explains it and no reminder went out: a refusal nobody has seen before looks like this.
  return kind === 'unknown' ? t0 - since >= SILENT_MS : !!kind;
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
    ...(again ? { restarted: key } : { benchCli: key }),
    verifyFeedback: t.verifyFeedback,
    now: now(deps),
  });
  reportNudges.delete(sid);
  idleSince.delete(sid);
  // Also when its CLI already stopped: the open tab would keep the worktree from being merged.
  await deps.stopSession(sid).catch(() => {});
  deps.releaseHarness?.(t);
  deps.notify(next, 'rerouted');
}

/** Watcher pass: deadline, budget, lost worker, e-stop; then start what can start. Returns changed ids. */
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
      } else if (await staysSilent(sid, t0, deps)) {
        await rerouteSilent(t, 'did not report', deps);
        changed.push(t.id);
        continue;
      } else if (t.deadlineAt && t0 > t.deadlineAt) reason = 'timeout';
      else if (t.budgetUsd !== undefined && (deps.sessionCostUsd(sid) ?? 0) > t.budgetUsd) reason = 'budget';
    }
    if (!reason && t.state === 'running' && deps.limitHit) {
      const hit = deps.limitHit(t.workerSessionId!);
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
          now: t0,
        });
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
    if (t.workerSessionId && deps.sessionAlive(t.workerSessionId))
      await deps.stopSession(t.workerSessionId).catch(() => {});
    deps.releaseHarness?.(t);
    deps.notify(next, kind === 'cancel' ? 'cancelled' : 'failed');
    changed.push(t.id);
  }
  if (!estop) await pump(deps);
  return changed;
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
  const pick = await deps.pickCli({ ...t, triedClis: [...(t.triedClis ?? []), key] }, agent).catch(() => undefined);
  return pick && !('hold' in pick) ? key : undefined;
}

/** Tasks whose failed check was told to their worker in its own session; the next failure goes to another model. */
const toldInSession = new Set<string>();
/** A CLI that stopped waiting for the checks never reads their answer: past this, the failure restarts the task. */
const ANSWER_READ_MS = 45_000;
const refusedTests = new Map<string, number>();
const WRONG_TESTS =
  'Its tests were written by a teammate before the code and its maker cannot change them. If one asks for something ' +
  'the plan does not promise, reject_task with tests_wrong: true and say which one: the maker may then correct it';
/** Tasks the server adds around a plan; they are no step of it. */
const prepares = (t: Pick<Task, 'chooseChecks' | 'testsFor'>) => !!t.chooseChecks || !!t.testsFor;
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

  if (t.chooseChecks && result.status === 'partial') result.status = 'done';
  if (t.chooseChecks && t.caseName && result.status === 'done')
    await saveChoice(t.caseName, await resolveCasePath(t.caseName), result.checks, t.to, t.verifyCommand);

  if (t.testsFor && result.status !== 'failed') {
    // "partial" is no way around the check: tests are taken, or refused with the reason.
    result.status = 'done';
    try {
      await lockTests(t, result.skipped_drills);
    } catch (err) {
      const tries = (refusedTests.get(t.id) ?? 0) + 1;
      refusedTests.set(t.id, tries);
      if (err instanceof AgentStoreError && tries <= 3) throw err;
      // The step is still built, then with tests of its own maker.
      console.warn('[delegation] step tests not taken:', err);
      result.status = 'failed';
    }
  }

  let testsPassed = false;
  let check: Task['check'];
  let reviewWhy: string | undefined;
  // A reviewer that lists faults of others is right to see red tests: the lead has those fixed first.
  if (result.status === 'done' && !prepares(t) && !result.needs_fix?.length) {
    const verify = await (deps.verifyResult ? deps.verifyResult(t, result) : checkStep(t)).catch((err: unknown) => {
      console.warn('[delegation] checks could not run:', err);
      return null;
    });
    if (verify) {
      if (!verify.ok) {
        // A step's maker gets the exact error twice: first in its own session, which still knows the work, then on
        // the next model. After that the lead changes the approach.
        const planOnly = !!t.planStepId || verify.command === t.verifyCommand;
        const maxRetries = planOnly ? 1 : (deps.maxVerifyRetries ?? 2);
        if (verify.passed && !t.sentBack && !toldInSession.has(t.id) && verify.durationMs < ANSWER_READ_MS) {
          toldInSession.add(t.id);
          throw new AgentStoreError(
            `[CHECKS_FAILED] Not accepted yet. Fix these, then call report_result again:\n${verify.outputTail}`,
            'conflict'
          );
        }
        if ((t.sentBack ?? 0) < maxRetries) {
          deps.releaseHarness?.(t);
          const benchCli = await nextChoiceAfter(t, deps);
          const next = await applyTaskEvent(t.id, {
            type: 'requeue',
            ...(benchCli ? { benchCli } : {}),
            sentBack: true,
            reason: `verify failed (${verify.command}, exit ${verify.exitCode})`,
            verifyFeedback: `Verification failed (${verify.command}, exit ${verify.exitCode}):\n${verify.outputTail}`,
            now: now(deps),
          });
          await deps.stopSession(workerSessionId).catch(() => {});
          deps.releaseHarness?.(t);
          deps.notify(next, 'rerouted');
          await pump(deps);
          return next;
        }
        if (!planOnly) {
          const failed = await applyTaskEvent(t.id, {
            type: 'fail',
            reason: `verify failed after ${t.attempts} attempts (${verify.command}): ${verify.outputTail.slice(0, 300)}`,
            now: now(deps),
          });
          await deps.stopSession(workerSessionId).catch(() => {});
          deps.releaseHarness?.(t);
          deps.notify(failed, 'failed');
          await pump(deps);
          return failed;
        }
        reviewWhy =
          `the tests still fail (${verify.command}): ${verify.outputTail.slice(-300)}` +
          (testsOf(t) ? `\n${WRONG_TESTS}` : '');
      }
      testsPassed = verify.ok;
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
  const endpoints = await readCustomModelHosts(getDataDir()).catch(() => []);
  let needsReview =
    !prepares(t) &&
    result.status !== 'failed' &&
    (!!reviewWhy || isFreeCloudChoice({ cli: t.cli ?? '', endpoint: t.endpoint, model: t.model }, endpoints));
  // Owner's rule: the lead checks the tests; work that passes tests it did not touch needs nobody's approval.
  if (needsReview && testsPassed && mergesOnDone(t, deps)) {
    // Tests of somebody else, seen red before and run for sure, need no second look.
    reviewWhy = testsOf(t) && changed?.length ? undefined : leadMustCheck(changed);
    needsReview = !!reviewWhy;
  }
  // Half-done or stuck is not a finished step, whatever the worker costs.
  if (t.planStepId && (result.status === 'blocked' || result.status === 'partial')) {
    needsReview = true;
    reviewWhy = `the worker reports it as ${result.status}${testsOf(t) ? `. ${WRONG_TESTS}` : ''}`;
  }
  if (t.planStepId && result.needs_fix?.length) {
    needsReview = true;
    reviewWhy =
      `it found problems that must be fixed before the plan closes: ${result.needs_fix.map((f, i) => `(${i + 1}) ${f}`).join(' ')}`.slice(
        0,
        2000
      );
  }
  const mergeFirst = result.status === 'done' && !needsReview && mergesOnDone(t, deps);
  let next = await applyTaskEvent(t.id, {
    type: 'result',
    result,
    check,
    needsReview: needsReview || mergeFirst,
    ...(needsReview && reviewWhy ? { reviewWhy } : {}),
    now: now(deps),
  });
  if (mergeFirst) {
    // The merge needs the worker's session closed. If git refuses, the task stays in review for the Lead.
    await deps.stopSession(workerSessionId).catch(() => {});
    const merged = await deps.mergeWorktree!(t).then(
      () => true,
      () => false
    );
    if (merged) next = await applyTaskEvent(t.id, { type: 'accept', now: now(deps) });
  }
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
      needsReview,
    },
  });
  const source = t.endpoint ?? t.cli;
  if (source && result.status !== 'failed')
    await deps.unbench?.(t.model ? [source, `${source}#${t.model}`] : [source]).catch(() => {});
  await deps.stopSession(workerSessionId).catch(() => {});
  // Also while it waits for review: its session is closed, so the next agent may use this CLI.
  deps.releaseHarness?.(t);
  // The tests live on as a commit; nothing of this worktree is merged by itself.
  if (t.testsFor && t.caseName) await deps.cleanupWorktree?.(t.caseName, t.id).catch(() => {});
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
  if (by === ORG_ROOT) return;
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
  !!(deps.mergeWorktree && t.planStepId && t.worktree && t.worktreePath && t.caseName);

/** Lead or user accepts a free-tier worker's checked result, marking the task done. */
export async function acceptTask(
  id: string,
  by: string,
  note: string | undefined,
  deps: DelegationDeps
): Promise<Task> {
  const t = await getTask(id);
  if (!t) throw new AgentStoreError(`Task ${id} not found`, 'not_found');
  await assertReviewer(t, by);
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

/** Lead or user rejects a free-tier worker's result, marking it failed with feedback. */
export async function rejectTask(
  id: string,
  by: string,
  reason: string,
  deps: DelegationDeps,
  testsWrong = false
): Promise<Task> {
  const t = await getTask(id);
  if (!t) throw new AgentStoreError(`Task ${id} not found`, 'not_found');
  await assertReviewer(t, by);
  if (testsWrong && t.state === 'review') unlockTests(t);
  // A plan step goes back to its worker with the reason, so the plan does not stop on one rejection.
  if (t.state === 'review' && t.planStepId && (t.sentBack ?? 0) < (deps.maxVerifyRetries ?? 2)) {
    // Sent back once already: the next model of the chain gets its try.
    const benchCli = t.sentBack ? await nextChoiceAfter(t, deps) : undefined;
    const again = await applyTaskEvent(id, {
      type: 'requeue',
      sentBack: true,
      ...(benchCli ? { benchCli } : {}),
      reason: `sent back: ${reason}`.slice(0, 500),
      verifyFeedback: `${by === ORG_ROOT ? 'The user' : 'The lead'} sent it back: ${reason}`,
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

const reportNudges = new Map<string, { count: number; at: number }>();
/** A worker whose turn ended without `report_result` is told so (twice at most): its task would wait for the deadline. */
export async function nudgeIdleWorker(
  sessionId: string,
  send: (sessionId: string, prompt: string) => Promise<void>,
  at = Date.now()
): Promise<boolean> {
  const t = (await listTasks()).find((x) => x.workerSessionId === sessionId && x.state === 'running');
  const sent = reportNudges.get(sessionId)?.count ?? 0;
  if (!t || sent >= 2) return false;
  // A CLI also goes idle right after it boots, before the task text is typed in: a reminder then would be all it reads.
  // shortcut: a turn that really ends this early gets no reminder, track the prompt's delivery if that shows up.
  if (at - (t.startedAt ?? 0) < 30_000) return false;
  reportNudges.set(sessionId, { count: sent + 1, at: Date.now() });
  await send(
    sessionId,
    `[ConclaveHub] Task ${t.id} is still open: a chat post does not close it. If the work is finished or you are stuck, call report_result now. If not, carry on.`
  );
  return true;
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
  if (t.workerSessionId) await deps.stopSession(t.workerSessionId).catch(() => {});
  deps.releaseHarness?.(t);
  if (t.worktree && t.caseName) await deps.cleanupWorktree?.(t.caseName, t.id).catch(() => {});
  deps.notify(next, 'cancelled');
  await pump(deps);
  return next;
}

/** First prompt of a worker: the brief, and how to hand the answer back. */
export function workerPrompt(t: Task, senderName: string): string {
  return [
    `ConclaveHub task ${t.id} from ${senderName}: ${t.title}`,
    '',
    t.brief,
    testsNote(t) && `\n${testsNote(t)}`,
    t.planStepId && checksNote(t.caseName) ? `\n${checksNote(t.caseName)}` : '',
    t.verifyFeedback ? `\nPREVIOUS ATTEMPT FAILED VERIFICATION — FIX THESE ERRORS:\n${t.verifyFeedback}` : '',
    '',
    `Talking in chat: ${senderName} and the user follow this task in its #agent-chat thread, never your terminal.`,
    ...(t.ask ? [`${senderName} handed it over in chat with: "${t.ask}"`] : []),
    `- Write your posts in the language of ${senderName}'s chat message${t.ask ? ' above' : ''}.`,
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
          'line each: what is wrong, where, whose step). It is then fixed and you check again. Leave out wishes and ideas.',
        ]
      : []),
    t.deadlineMinutes ? `You have ${t.deadlineMinutes} minutes; the task is cancelled after that.` : '',
  ]
    .filter((l, i, a) => l || a[i - 1])
    .join('\n');
}
