/**
 * @fileoverview ConclaveHub chat delivery (BRAINSTORM K, L step 4). Posting a message stores it, tells
 * the page (SSE `chat:message`), and for a HUMAN message hands it to the agents it is for:
 *
 * - a DM goes to that agent;
 * - `@mentions` go to the agents named; `@lead` (and its other names) to the workspace lead;
 * - a reply in a thread goes to the agents that already spoke in it (so a conversation continues
 *   without repeating the mention); in `#agent-chat` it also reaches the task's worker;
 * - anything else wakes nobody: it may be people talking to each other.
 *
 * Agent posts are never delivered to anyone, with two bounded exceptions in a task's #agent-chat thread: the
 * worker's first post of each attempt (its plan) reaches the sender, and the sender's or lead's posts reach the
 * running worker. A worker's later posts go nowhere, so two agents cannot set each other off in a loop.
 * Agents hand work to each other with delegate_task, which has its own limits.
 *
 * #agent-chat shows a hand-off like a chat: the root is the sender's line to the worker and carries a live card
 * (`task`: state, reason, messages waiting) updated in place, so status changes are not replies. Replies are
 * what people would say: the worker's plan and result, the checker's verdict, a failure.
 *
 * A user message for an agent busy on a task goes to its task session (it acknowledges, and folds it in if it
 * belongs there) and waits for its chat session until the task ends.
 *
 * Each agent has ONE chat session per workspace and a queue: a message waits until the session
 * is idle, then goes in as one paste plus Enter. The first message starts the session.
 * shortcut: the agent -> session map is in memory, so after a restart the next message starts a
 * fresh chat session; persist it if conversations must survive restarts.
 */
import { taskLimits, type UsageReading } from '../agents/usage-monitor.js';
import { getTask, listTasks, type Task, taskForWorker, type TaskOrigin, TERMINAL } from '../agents/task-store.js';
import {
  DISCUSSION_CHANNEL,
  getWorkspace,
  TASK_CHANNEL,
  type Workspace,
  workspaceForCase,
  listWorkspaces,
} from '../agents/workspace-store.js';
import { type AgentProfile as Agent, AgentStoreError, getAgent, listAgents } from '../agents/agent-store.js';
import {
  appendMessage,
  type ChatAuthor,
  type ChatMessage,
  dmChannel,
  editText,
  findMessage,
  hasBroadMention,
  type LeadWorkflow,
  MAX_MESSAGE_CHARS,
  newMessageId,
  parseMentions,
  readThread,
  taskThreadRoot,
  updateMessage,
} from '../agents/chat-store.js';
import { benchKey, FAILURE_LABEL, type LimitVerdict, worthRestart } from '../agents/limit-rules.js';
import { type DelegateInput } from '../agents/delegation.js';
import { answerDecision, type DecisionItem, listDecisions, stillAsking } from '../agents/decision-gate.js';
import { dirtyMain, type FinalGateResult, projectSince, runFinalIntegrationGate } from '../agents/final-gate.js';
import {
  addParticipants,
  type Discussion,
  discussionKey,
  type DiscussionOrigin,
  discussionTurnId,
  endDiscussion,
  isPassReply,
  neededAgents,
  nextTurn,
  type PlanningLink,
  selectPlanningParticipants,
  startDiscussion,
  turnPrompt,
  validateDiscussionReply,
} from '../agents/thread-discussion.js';
import { recordGoalWeeklyQuota } from '../agents/goal-weekly-quota.js';
import { deleteDoc, getDoc, listDocs, putDoc } from '../agents/conclavehub-db.js';
import { recordSopViolation } from '../agents/sop-telemetry.js';
import { THREAD_TOKEN_LIMIT } from '../agents/thread-tokens.js';
import { sanitizeTextForFreeTier } from '../agents/free-providers.js';
import { endedThreadTasks, recapText, unproven } from '../agents/thread-recap.js';
import { ORG_ROOT } from '../agents/org-store.js';
import { detectTestCommand, isNewProject, resolveVerifyRecipe, startRepository } from '../agents/verify-gate.js';
import { saveChoice, TEST_CODE, toolList } from '../agents/project-checks.js';
import { inOrder, numberOf, planFaults, waitsOf } from '../agents/plan-check.js';
import { FINAL_CHECKS, needsUser, waitsForUser } from '../agents/delegation.js';
import { type Activity, SILENT_MS, type Pulse } from '../agents/session-pulse.js';
import { repositoryOfCase } from '../agents/final-gate.js';
import { clearTests, judgeBrief, planTestsBrief, testFilesOf, testsOf, testWriter } from '../agents/step-tests.js';
import { resolveCasePath } from './routes/case-routes.js';
import { isPeopleDm, onHumanMessage } from '../agents/chat-access.js';
import { inWords, type Said, speaksIndonesian } from '../agents/thread-words.js';
import { recallRelevantContext } from '../agents/session-index.js';
import { redactSecrets } from '../agents/text-safety.js';
import { type ApprovalItem } from './approval-inbox.js';
import {
  answerLines,
  type ChatTypingEvent,
  correctedExpects,
  deliveryPrompt,
  evaluateLeadWatchdog,
  FAIL_WORDS,
  formatWorkerPromptForLead,
  ONE_LINE,
  resultReply,
  saysTheSame,
  TASK_ID,
  type TypingActor,
} from './chat/messages.js';
import { linesToJudge } from './chat/lead-lock.js';
import { type ChatTurnMark, chatTurnOrigin, turnOrigins } from './chat/turn-origin.js';

export {
  type TypingActor,
  type ChatTypingEvent,
  formatTypingText,
  resultReply,
  type ThreadGoalSummary,
  buildThreadGoalSummary,
  answerLines,
  formatWorkerPromptForLead,
  deliveryPrompt,
  looksLikeQuestion,
  evaluateLeadWatchdog,
} from './chat/messages.js';
export { chatTurnOrigin, resetTurnOriginCacheForTests } from './chat/turn-origin.js';

/** An agent whose conversation is this long starts its next turn in a fresh one. */
const FULL_CONTEXT_TOKENS = 120_000;
const QUIET_MS = 2 * 60 * 60_000;
/** A provider keeps a conversation at hand for an hour at most; after that all of it is paid for in full again. */
const COLD_MS = 55 * 60_000;
const COLD_CONTEXT_TOKENS = 30_000;

export interface ChatDeps {
  weeklyQuotaReadings?(): UsageReading[];
  threadBudgetReached?(origin: TaskOrigin): boolean;
  trackTurn?(sessionId: string, origin: TaskOrigin | undefined, at: number): void;
  /** Starts the agent's chat session in the workspace's folder with a first prompt; returns its id. */
  start(ws: Workspace, agent: Agent, prompt: string): Promise<string>;
  /** Types one prompt and presses Enter. */
  send(sessionId: string, prompt: string): Promise<void>;
  alive(sessionId: string): boolean;
  /** Size of the session's conversation, when its CLI reports it. */
  contextTokens?(sessionId: string): number | undefined;
  /** When somebody last sent this session anything, also by typing in its terminal. */
  lastUsedAt?(sessionId: string): number | undefined;
  /** A question is open in its terminal. */
  asks?(sessionId: string): boolean;
  working(sessionId: string): boolean;
  broadcast(ws: Workspace, message: ChatMessage): void;
  broadcastTyping?(event: ChatTypingEvent): void;
  /** The user answered an agent's question by a reply in its thread. */
  questionAnswered?(item: DecisionItem): void;
  /** True while the person has the app open (Pro: mention emails go only to people who are away). */
  online?(username: string): boolean;
  /** True when this agent/session runs on a free cloud tier (scrub secrets and sensitive attachments). */
  isFreeTier?(ws: Workspace, agentId: string, sessionId?: string): Promise<boolean>;
  /** Inspects a live chat/Lead session screen for quota/rate-limit exhaustion. */
  limitHit?(sessionId: string): (LimitVerdict & { resetAt?: number }) | null;
  /** Why a session that should have answered did not, from its screen; null = session unknown. */
  whySilent?(sessionId: string): (LimitVerdict & { resetAt?: number }) | null;
  /** Tests the team's models in the background, so a broken one is known before the meeting. Returns what the user must mend. */
  checkTeam?(ws: Workspace): Promise<string[]>;
  /** Returns the CLI/model/endpoint a live chat session is currently running on. */
  sessionMeta?(sessionId: string): { cli: string; model?: string; endpoint?: string } | undefined;
  /** A reason when the session's model is below the remaining-quota floor AND the agent has a better one to move to. */
  modelLow?(
    c: { cli: string; model?: string; endpoint?: string },
    ws: Workspace,
    agentId: string
  ): Promise<string | undefined>;
  /** Benches an exhausted source or source#model so the fallback router skips it. */
  bench?(key: string, until: number | undefined, reason: string): Promise<unknown>;
  /** Stops an exhausted chat session before respawning on the next fallback harness. */
  stopSession?(sessionId: string): Promise<void>;
  /** Hands one approved plan step to its worker (agents/delegation.ts); returns the task id. Absent = the Lead does it. */
  delegateStep?(ws: Workspace, step: Omit<DelegateInput, 'caseName'>): Promise<string>;
  /** Sends a plan step's result back to its worker in the server's name (agents/delegation.ts rejectTask). */
  sendBack?(taskId: string, reason: string, waitFor?: string[]): Promise<unknown>;
  /** Answers "No" to a worker CLI that asks for permission; false when it could not. */
  denyPrompt?(item: ApprovalItem): Promise<boolean>;
  /** Optional override for Final Integration & QA Gate (Layer #6). */
  /** Takes a result in review; refused when its tests are red. */
  accept?(taskId: string, note: string): Promise<unknown>;
  /** Merges the folder of a finished task into the main branch. */
  mergeWorktree?: (task: Task) => Promise<void>;
  verifyFinalGate?: (opts: { ws: Workspace; threadTasks: Task[] }) => Promise<FinalGateResult>;
  /** Max Lead watchdog nudges per stall before escalating to human (default 2). */
  maxWatchdogNudges?: number;
  now?(): number;
  sleep?(ms: number): Promise<void>;
  /** How long a queued message waits for a busy agent before it is sent anyway. */
  maxWaitMs?: number;
  /** How long a discussion speaker has to post once its turn is delivered (default 5 min). */
  discussionTurnMs?: number;
  /** Whether a session moves; without it a speaker has a fixed time. */
  pulse?(sessionId: string): Promise<Pulse | undefined>;
  /** What the agent of an open task does right now. */
  taskActivity?(task: Task): Promise<Activity>;
  /** Stops a task of the server's own. */
  cancelTask?(id: string): Promise<unknown>;
  /** Persist `(ws, agent) -> sessionId` in conclavehub.db across restarts (default true). */
  persistSessions?: boolean;
  /** Checks whether a forwarded worker approval item is still pending (for Lead timeout fallback). */
  approvalStillPending?(approvalId: string): boolean;
  /** Timeout (ms) before posting a fallback notice if Lead has not answered a worker prompt (default 90_000). */
  leadPromptTimeoutMs?: number;
}

/** Goes with the last step of a plan. Tests prove that the code does what its author meant, not what the user wanted. */
export const ACCEPTANCE_CHECK =
  'Acceptance check, part of this step. Go through what the user asked for and answered above, one wish at a time. For each:\n' +
  '1. Why do they want it? Say the purpose, not the feature.\n' +
  '2. Follow it as the person who uses it, in the running product where you can: is everything they need to act on it there ' +
  '(who, when, how much), and nothing that defeats it?\n' +
  '3. Try to get around it as someone who would gain from that: skip it, do it in another order, see something too early, call it directly.\n' +
  'Put one line per wish in `evidence`: "<wish>: holds | broken | not checked, because ...". A wish that is broken goes in ' +
  '`needs_fix` when it is not yours to fix, even when every test passes.';

/** `start` found no model with quota: the message waits instead of failing. */
export class NoModelNow extends Error {
  /** What to send later, when more than the message itself is needed. */
  prompt?: string;
}

export function createChatService(deps: ChatDeps) {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const maxWait = deps.maxWaitMs ?? 10 * 60_000;
  const persist = deps.persistSessions !== false;
  const sessions = new Map<string, { id: string; startedAt: number; sawWork: boolean }>();
  const forwardedApprovals = new Set<string>();
  const workerPromptTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const planningLinks = new Map<string, PlanningLink>();

  function clearWorkerPromptTimer(approvalId: string): void {
    const t = workerPromptTimers.get(approvalId);
    if (t) {
      clearTimeout(t);
      workerPromptTimers.delete(approvalId);
    }
  }
  const lastDeliveries = new Map<
    string,
    { ws: Workspace; agentId: string; prompt: string; origin?: TaskOrigin; fallbacks: number }
  >();
  let checkingLimits = false;
  const queues = new Map<string, Promise<void>>();
  const idleWaiters = new Map<string, Set<() => void>>();
  /** One #agent-chat write at a time per task: the root is found or made before the next change lands. */
  const taskChains = new Map<string, Promise<void>>();
  /**
   * Task id -> the attempt whose plan already reached the sender (one relay per attempt keeps it bounded).
   * Stored ('task-plan-relay' doc, dropped when the task ends), so a restart does not relay again.
   */
  const relayed = new Map<string, number>();
  /**
   * `ws:agent` -> user messages for an agent busy on a task, handed to its chat session once that task ends.
   * Stored ('chat-deferred' doc), so a restart keeps them.
   */
  type Deferred = { taskId: string; prompt: string; msg: ChatMessage };
  const deferred = new Map<string, Deferred[]>();
  /** What no model could take when it was sent, oldest first. Stored ('chat-waiting' doc), so a restart keeps it. */
  type Waiting = { ws: string; agentId: string; prompt: string; origin: TaskOrigin };
  let waiting: Waiting[] | undefined;
  /** `workspace:agent:thread` -> the agent answered there from its task session and now hears the message again. */
  const heardAgain = new Map<string, ChatMessage[]>();

  function store(write: () => void): void {
    if (!persist) return;
    try {
      write();
    } catch {
      /* DB unavailable in isolated unit tests */
    }
  }
  function captureWeeklyQuota(ws: Workspace, message: ChatMessage, stage: 'goal' | 'completed') {
    const read = deps.weeklyQuotaReadings;
    if (read) store(() => recordGoalWeeklyQuota(ws.id, message.channel, message.id, stage, read(), now()));
  }
  function readStored<T>(
    kind: 'chat-deferred' | 'chat-waiting' | 'task-plan-relay' | 'workflow-dirty-baseline',
    id: string
  ): T | undefined {
    if (!persist) return undefined;
    try {
      return getDoc<T>(kind, id);
    } catch {
      return undefined;
    }
  }
  /** The user's own uncommitted edits when work is approved, so the final gate does not blame the Lead for them. */
  async function rememberDirty(ws: Workspace, messageId: string): Promise<void> {
    if (!ws.caseName) return;
    const lines = await dirtyMain(ws.caseName);
    const head = (await projectSince(ws.caseName))?.head;
    store(() => putDoc('workflow-dirty-baseline', messageId, { lines, head }, now()));
  }
  function deferredOf(key: string): Deferred[] {
    return deferred.get(key) ?? readStored<{ items: Deferred[] }>('chat-deferred', key)?.items ?? [];
  }
  function setDeferred(key: string, items: Deferred[]): void {
    if (items.length) deferred.set(key, items);
    else deferred.delete(key);
    store(() => (items.length ? putDoc('chat-deferred', key, { items }, now()) : deleteDoc('chat-deferred', key)));
  }
  function waitingNow(): Waiting[] {
    return (waiting ??= readStored<{ items: Waiting[] }>('chat-waiting', 'all')?.items ?? []);
  }
  function setWaiting(items: Waiting[]): void {
    waiting = items;
    store(() => (items.length ? putDoc('chat-waiting', 'all', { items }, now()) : deleteDoc('chat-waiting', 'all')));
  }
  function relayedAttempt(taskId: string): number | undefined {
    return relayed.get(taskId) ?? readStored<{ attempt: number }>('task-plan-relay', taskId)?.attempt;
  }
  function markRelayed(taskId: string, attempt: number | undefined): void {
    if (attempt === undefined) {
      relayed.delete(taskId);
      store(() => deleteDoc('task-plan-relay', taskId));
      return;
    }
    relayed.set(taskId, attempt);
    store(() => putDoc('task-plan-relay', taskId, { attempt }, now()));
  }
  /** `head`: the project's commit when the agent last got a message. */
  type ChatSession = { id: string; startedAt: number; sawWork: boolean; head?: string };
  type DiscussDelivery = { id: string; active(): boolean };

  function getSession(key: string): ChatSession | undefined {
    const cached = sessions.get(key);
    if (cached) return cached;
    if (!persist) return undefined;
    try {
      const saved = getDoc<ChatSession>('chat-session', key);
      if (saved?.id && deps.alive(saved.id)) {
        const entry = { id: saved.id, startedAt: saved.startedAt || now(), sawWork: true, head: saved.head };
        sessions.set(key, entry);
        return entry;
      }
    } catch {
      /* DB unavailable in isolated unit tests */
    }
    return undefined;
  }

  function setSession(key: string, entry: ChatSession): void {
    sessions.set(key, entry);
    if (!persist) return;
    try {
      putDoc('chat-session', key, { id: entry.id, startedAt: entry.startedAt, head: entry.head }, entry.startedAt);
    } catch {
      /* DB unavailable in isolated unit tests */
    }
  }

  const closedQuiet = (key: string): boolean => {
    try {
      return persist && getDoc<{ closed?: boolean }>('chat-session', key)?.closed === true;
    } catch {
      return false;
    }
  };

  function waitForIdleSignal(sessionId: string, timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      let set = idleWaiters.get(sessionId);
      if (!set) {
        set = new Set();
        idleWaiters.set(sessionId, set);
      }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        set?.delete(finish);
        if (set && set.size === 0) idleWaiters.delete(sessionId);
        resolve();
      };
      set.add(finish);
      void sleep(timeoutMs).then(finish);
    });
  }

  const watchdogNudges = new Map<string, number>();
  const undeliveredNudges = new Set<string>();
  const maxWatchdogNudges = deps.maxWatchdogNudges ?? 2;
  /** Watchdog key -> when another model took over from a silent Lead. */
  const takenOver = new Map<string, number>();

  async function checkLeadWatchdog(
    ws: Workspace,
    channel: string,
    thread: string
  ): Promise<{ action: 'none' | 'nudged' | 'escalated'; kind?: 'review_stall' | 'execution_stall' | 'intake_stall' }> {
    const msgs = await readThread(ws.id, channel, thread).catch(() => []);
    const wfMsg = [...msgs].reverse().find((m) => !m.deleted && Boolean(m.leadWorkflow));
    const allTasks = await listTasks().catch(() => [] as Task[]);
    const threadTasks = allTasks.filter(
      (t) => t.origin?.workspace === ws.id && t.origin?.channel === channel && t.origin?.thread === thread
    );
    // What waits for the user is no silence of the Lead.
    const waiting = threadTasks.filter((t) => waitsForUser(t, msgs));
    const decision = evaluateLeadWatchdog({
      workflowMsgId: wfMsg?.id ?? thread,
      workflow: wfMsg?.leadWorkflow,
      threadTasks: threadTasks.filter((t) => !waiting.includes(t)),
      threadMsgs: msgs,
      leadId: ws.lead,
      wsAgentsCount: ws.agents.length,
    });
    // A reminder still waiting behind the Lead's other work is not one it ignored.
    if (!decision || undeliveredNudges.has(decision.key)) return { action: 'none' };
    if (waiting.length && decision.kind !== 'review_stall') return { action: 'none' };
    // Between the plan and the end the server keeps the work going, not the Lead; of a failed step the user was told.
    const stuck = threadTasks.find((t) => t.state === 'review' && t.planStepId && !waiting.includes(t));
    if (decision.kind === 'review_stall' && stuck && deps.sendBack && !leadGoesOn(stuck)) {
      await settleStep(ws, stuck, 'review');
      return { action: 'none' };
    }
    if (
      wfMsg?.leadWorkflow?.stage === 'goal' &&
      decision.kind === 'execution_stall' &&
      threadTasks.some((t) => t.planStepId && t.state === 'failed')
    )
      return { action: 'none' };

    const leadId = wfMsg?.author.kind === 'agent' ? wfMsg.author.id : ws.lead;
    if (waitsForModel(ws.id, leadId, thread)) return { action: 'none' };
    // It asked the user: that can take hours, and is no silence.
    const asked = await listDecisions({ status: 'pending', workspaceId: ws.id }).catch(() => []);
    if (asked.some((d) => d.agentId === leadId && d.thread === thread)) return { action: 'none' };
    // Some models ask in a plain post instead.
    const last = [...msgs].reverse().find((m) => !m.deleted);
    if (decision.kind !== 'intake_stall' && last?.author.id === leadId && /\?[\s*_`)"']*$/.test(last?.text ?? ''))
      return { action: 'none' };
    // The model that took over has just started: it looks idle until it reads its first message.
    const since = now() - (takenOver.get(decision.key) ?? -Infinity);
    if (since < SILENT_MS && !getSession(`${ws.id}:${leadId}`)?.sawWork) return { action: 'none' };
    const stage = wfMsg?.leadWorkflow?.stage ?? 'intake';
    const count = watchdogNudges.get(decision.key) ?? 0;
    // The reply may have been the answer: remind once, and never call the user over it.
    const maxNudges = decision.kind === 'intake_stall' ? 1 : maxWatchdogNudges;
    if (count < maxNudges) {
      watchdogNudges.set(decision.key, count + 1);
      recordSopViolation({
        code: 'PREMATURE_IDLE',
        workspaceId: ws.id,
        agentId: leadId,
        stage,
        detail: `${decision.kind} (nudge ${count + 1}/${maxNudges})`,
      });
      if (leadId && ws.agents.includes(leadId)) {
        undeliveredNudges.add(decision.key);
        void enqueue(ws, leadId, decision.prompt, wfMsg ?? msgs[0]).finally(() =>
          undeliveredNudges.delete(decision.key)
        );
      }
      return { action: 'nudged', kind: decision.kind };
    }
    if (count === maxNudges && decision.kind !== 'intake_stall') {
      // The next model takes over, whether the provider failed or the Lead just stopped; only then the user hears of it.
      const lead = leadId ? getSession(`${ws.id}:${leadId}`) : undefined;
      const why = lead ? deps.whySilent?.(lead.id) : undefined;
      if (why && leadId && wfMsg) {
        const origin = { workspace: ws.id, channel, thread };
        if (await dropSilent(ws, leadId, decision.key, origin).catch(() => false)) {
          undeliveredNudges.add(decision.key);
          takenOver.set(decision.key, now());
          watchdogNudges.delete(decision.key); // it gets its own reminders
          const prompt =
            `[ConclaveHub] You take this over from an earlier session that stopped (${why.kind === 'usage' ? 'quota cap' : FAILURE_LABEL[why.kind ?? 'unknown']}). ` +
            `Read the thread and the open tasks first; do not repeat finished work.\n\n${decision.prompt}`;
          void enqueue(ws, leadId, prompt, wfMsg).finally(() => undeliveredNudges.delete(decision.key));
          return { action: 'nudged', kind: decision.kind };
        }
      }
      watchdogNudges.set(decision.key, maxNudges + 1);
      recordSopViolation({
        code: 'PREMATURE_IDLE',
        workspaceId: ws.id,
        agentId: leadId,
        stage,
        detail: `${decision.kind} escalated after ${maxWatchdogNudges} nudges`,
      });
      const notice = await appendMessage(ws, {
        channel,
        thread,
        author: { kind: 'system', id: 'system', name: 'ConclaveHub' },
        text: `${leadId ? await agentName(leadId) : 'The lead'} stopped before the work was finished, also after ${maxWatchdogNudges} reminders. Reply here with what should happen next.`,
      });
      deps.broadcast(ws, notice);
      return { action: 'escalated', kind: decision.kind };
    }
    return { action: 'none' };
  }

  const silentSwitches = new Map<string, { moved: number; restarted: Set<string> }>();
  /**
   * An agent that did not answer: find out why, tell the thread, and rest that model, so its next message starts on the
   * next one of its priority list (a CLI or connection hiccup gets the same model once more first). False = nothing to switch (session unknown, or two models already tried).
   */
  async function dropSilent(ws: Workspace, agentId: string, about: string, origin: TaskOrigin): Promise<boolean> {
    const key = `${ws.id}:${agentId}`;
    const entry = getSession(key);
    const why = entry ? deps.whySilent?.(entry.id) : undefined;
    if (!entry || !why || !deps.bench || !deps.stopSession) return false;
    const seen = silentSwitches.get(about) ?? { moved: 0, restarted: new Set<string>() };
    const meta = deps.sessionMeta?.(entry.id);
    const source = meta?.endpoint ?? meta?.cli ?? '';
    const until = why.resetAt ?? (why.backoff ? undefined : now() + (why.cooldownMs ?? 60 * 60_000));
    const model = benchKey(source, meta?.model, true);
    const again = worthRestart(why) && !seen.restarted.has(model);
    if (!again && seen.moved >= 2) return false;
    if (again) seen.restarted.add(model);
    else seen.moved += 1;
    silentSwitches.set(about, seen);
    if (source && !again)
      await deps.bench(benchKey(source, meta?.model, why.modelScoped || why.requestScoped), until, why.reason);
    await deps.stopSession(entry.id).catch(() => {});
    markTurn(entry.id, undefined);
    sessions.delete(key);
    if (persist) {
      try {
        deleteDoc('chat-session', key);
      } catch {
        /* ignore */
      }
    }
    const notice = await appendMessage(ws, {
      channel: origin.channel,
      ...(origin.thread ? { thread: origin.thread } : {}),
      author: { kind: 'system', id: 'conclavehub', name: 'ConclaveHub' },
      text: `${await agentName(agentId)} did not answer on ${[source, meta?.model].filter(Boolean).join(' · ') || 'its model'}: ${FAILURE_LABEL[why.kind ?? 'unknown']}, ${why.reason}. ${again ? 'Starting it once more.' : `${why.kind === 'login' ? 'Its key or login needs fixing. ' : why.kind === 'billing' ? 'Its credit needs a top-up. ' : ''}Trying the next model on the priority list.`}`,
    });
    deps.broadcast(ws, notice);
    return true;
  }

  /** The speaker stays silent: its turn goes to its next model; skipped only when there is none left. */
  async function replaceSpeaker(ws: Workspace, d: Discussion): Promise<void> {
    const key = discussionKey(d);
    const due = () => discussions.get(key) === d && !summaryWrites.has(key);
    if (!due()) return;
    clearTimeout(turnTimers.get(key));
    const about = `disc:${discussionTurnId(d)}`;
    const again = await dropSilent(ws, d.current!, about, d).catch(() => false);
    if (!due()) return;
    if (again) {
      watchdogNudges.delete(about);
      return runTurn(ws, d);
    }
    return skipSpeaker(ws, d, 'none of the models tried gave an answer');
  }

  async function skipSpeaker(ws: Workspace, d: Discussion, why: string): Promise<void> {
    if (d.channel === DISCUSSION_CHANNEL) {
      const notice = await appendMessage(ws, {
        channel: d.channel,
        thread: d.thread,
        author: { kind: 'system', id: 'conclavehub', name: 'ConclaveHub' },
        text: `The discussion goes on without ${await agentName(d.current!)}: ${why}.`,
      }).catch(() => undefined);
      if (notice) deps.broadcast(ws, notice);
      if (discussions.get(discussionKey(d)) !== d) return;
    }
    return runTurn(ws, d.phase === 'summary' ? endDiscussion(d, 'no_summary') : nextTurn(d, now()));
  }

  /** Seen at work, also when nobody was waiting for it: a turn that ended early must not hold the next message back. */
  function notifyWorking(sessionId: string): void {
    for (const entry of sessions.values()) if (entry.id === sessionId) entry.sawWork = true;
  }

  function notifyIdle(sessionId: string): void {
    const set = idleWaiters.get(sessionId);
    if (set) {
      for (const fn of [...set]) fn();
    }
    const origin = turnOrigins.get(sessionId);
    if (!origin) return;
    for (const [key, entry] of sessions.entries()) {
      if (entry.id !== sessionId) continue;
      const sep = key.lastIndexOf(':');
      if (sep <= 0) break;
      const wsId = key.slice(0, sep);
      const agentId = key.slice(sep + 1);
      if (wsId !== origin.workspace) break;
      if (origin.discussionTurn) {
        const d = discussions.get(discussionKey(origin));
        if (d && d.phase !== 'ended' && d.current === agentId && discussionTurnId(d) === origin.discussionTurn) {
          const dKey = `disc:${origin.discussionTurn}`;
          const dCount = watchdogNudges.get(dKey) ?? 0;
          if (undeliveredNudges.has(dKey)) break;
          // Reminded once; the second time the next model speaks.
          if (dCount >= 1) {
            undeliveredNudges.add(dKey);
            void getWorkspace(wsId)
              .then((ws) => (ws ? replaceSpeaker(ws, d) : undefined))
              .catch(() => {})
              .finally(() => undeliveredNudges.delete(dKey));
          } else {
            undeliveredNudges.add(dKey);
            watchdogNudges.set(dKey, dCount + 1);
            recordSopViolation({
              code: 'PREMATURE_IDLE',
              workspaceId: wsId,
              agentId,
              stage: 'thinking',
              detail: `Discussion turn ${origin.discussionTurn} missed`,
            });
            void getWorkspace(wsId)
              .then(async (ws) => {
                if (!ws) return undefined;
                const reminder = `[SOP Watchdog] You ended your turn without posting your discussion reply. Call post_message(channel="${origin.channel}", thread="${origin.thread}", discussion_turn="${origin.discussionTurn}", text="...") now (or reply "pass").`;
                const rootMsg = await findMessage(wsId, origin.channel, origin.thread);
                if (!rootMsg) return undefined;
                // The reply may land while this waits in the queue: then it is no longer due.
                const due = () => {
                  const cur = discussions.get(discussionKey(origin));
                  return Boolean(cur && cur.phase !== 'ended' && discussionTurnId(cur) === origin.discussionTurn);
                };
                const { discussionTurn, ...where } = origin;
                return queued(ws, agentId, reminder, where, { id: discussionTurn!, active: due });
              })
              .catch(() => {})
              .finally(() => undeliveredNudges.delete(dKey));
          }
        }
        break;
      }
      void getWorkspace(wsId)
        .then((ws) => {
          if (ws?.lead === agentId) return checkLeadWatchdog(ws, origin.channel, origin.thread);
          return undefined;
        })
        .catch(() => {});
      break;
    }
  }

  /** Resolves false when the wait timed out with the agent still busy. */
  async function waitIdle(key: string): Promise<boolean> {
    const end = now() + maxWait;
    for (;;) {
      const s = getSession(key);
      if (!s || !deps.alive(s.id)) return true;
      const busy = deps.working(s.id);
      if (busy) s.sawWork = true;
      // A fresh session is idle before it picks up its first prompt; wait until it worked once (or 90 s).
      const settled = s.sawWork || now() - s.startedAt > 90_000;
      if (!busy && settled) return true;
      // A short turn can pass unseen, some CLIs hardly show that they work: a screen that stands still is free too.
      if (!busy && now() - s.startedAt > 20_000) {
        const pulse = await deps.pulse?.(s.id).catch(() => undefined);
        if (pulse?.state === 'quiet' && pulse.still >= 10_000) return true;
      }
      if (now() > end) return false;
      await waitForIdleSignal(s.id, deps.sleep ? 1000 : 5000);
    }
  }

  function markTurn(sessionId: string, origin: ChatTurnMark | undefined): void {
    if (origin) turnOrigins.set(sessionId, origin);
    else turnOrigins.delete(sessionId);
    if (!persist) return;
    try {
      // shortcut: one small row per chat session, never pruned when the session ends; prune if it grows.
      if (origin) putDoc('chat-turn', sessionId, origin, now());
      else deleteDoc('chat-turn', sessionId);
    } catch {
      /* DB unavailable in isolated unit tests */
    }
  }

  /** What the server knows of a thread, for an agent that goes on in a fresh conversation. */
  async function onRecord(ws: Workspace, o: TaskOrigin): Promise<string> {
    const msgs = (await readThread(ws.id, o.channel, o.thread).catch(() => [] as ChatMessage[])).filter(
      (m) => !m.deleted
    );
    const wf = [...msgs].reverse().find((m) => m.leadWorkflow)?.leadWorkflow;
    const tasks = (await listTasks())
      .filter((t) => t.origin?.workspace === ws.id && t.origin.channel === o.channel && t.origin.thread === o.thread)
      .slice(0, 20)
      .reverse();
    const names = new Map(await Promise.all(ws.agents.map(async (id) => [id, await agentName(id)] as const)));
    const asked = await userBrief(ws, o.channel, o.thread).catch(() => '');
    return [
      '[ConclaveHub] You go on in a fresh conversation; the earlier one is closed. All that is on record for ' +
        `this thread (channel "${o.channel}", thread "${o.thread}") follows. Do not repeat finished work.`,
      ...(asked ? ['', asked] : []),
      ...(wf
        ? [
            '',
            `Plan "${wf.title}", stage ${wf.stage}:`,
            ...(wf.tasks ?? []).map((t) => `- [${t.id}] ${t.status}: ${t.label}`),
          ]
        : []),
      ...(tasks.length
        ? [
            '',
            'Tasks, oldest first:',
            ...tasks.map(
              (t) =>
                `- ${t.id} ${t.planStepId ?? ''} (${names.get(t.to) ?? t.to}) ${t.state}: ${t.title}` +
                (t.result ? `. ${ONE_LINE(t.result.summary, 300)}` : t.reason ? `. ${ONE_LINE(t.reason, 200)}` : '')
            ),
          ]
        : []),
      '',
      'Last messages in the thread:',
      ...msgs.slice(-8).map((m) => `- ${m.author.name}: ${ONE_LINE(m.text, 400)}`),
      '',
      'Now:',
      '',
    ].join('\n');
  }

  async function deliverOne(
    ws: Workspace,
    agentId: string,
    prompt: string,
    origin?: TaskOrigin,
    discussion?: DiscussDelivery
  ): Promise<void> {
    const key = `${ws.id}:${agentId}`;
    const idle = await waitIdle(key);
    if (discussion && (!idle || !discussion.active())) throw new Error('Discussion turn is no longer deliverable');
    if (origin && deps.threadBudgetReached?.(origin)) throw new Error(THREAD_TOKEN_LIMIT);
    const mark = origin && discussion ? { ...origin, discussionTurn: discussion.id } : origin;
    const s = getSession(key);
    const project = ws.caseName ? await projectSince(ws.caseName, s?.head) : undefined;
    if (s && deps.alive(s.id)) {
      let reuse = true;
      if (!deps.working(s.id)) {
        const meta = deps.sessionMeta?.(s.id);
        const low = meta ? await deps.modelLow?.(meta, ws, agentId).catch(() => undefined) : undefined;
        // Every step of a turn sends the whole conversation again: past this size a fresh one is far cheaper.
        const cold = now() - Math.max(s.startedAt, deps.lastUsedAt?.(s.id) ?? 0) >= COLD_MS;
        const full =
          !discussion &&
          !!origin &&
          (deps.contextTokens?.(s.id) ?? 0) >= (cold ? COLD_CONTEXT_TOKENS : FULL_CONTEXT_TOKENS);
        if (low || full) {
          reuse = false;
          if (origin && !discussion) prompt = (await onRecord(ws, origin)) + prompt;
          await deps.stopSession?.(s.id).catch(() => {});
          sessions.delete(key);
          markTurn(s.id, undefined);
          if (persist) {
            try {
              deleteDoc('chat-session', key);
            } catch {
              /* ignore */
            }
          }
        }
      }
      if (reuse) {
        // Finished tasks land from other sessions: without this the agent answers from what it saw before.
        if (project?.changed.length)
          prompt =
            '[ConclaveHub] Finished work changed these project files since your last message (A new, M changed, D gone); ' +
            `read them again before you speak about them: ${project.changed.slice(0, 30).join(', ')}` +
            `${project.changed.length > 30 ? ` and ${project.changed.length - 30} more` : ''}\n\n${prompt}`;
        const safePrompt = (await deps.isFreeTier?.(ws, agentId, s.id)) ? sanitizeTextForFreeTier(prompt) : prompt;
        if (discussion && !discussion.active()) throw new Error('Discussion turn is no longer deliverable');
        // Marked before the send: the agent can delegate as soon as it reads the prompt.
        markTurn(s.id, idle ? mark : undefined);
        deps.trackTurn?.(s.id, idle ? origin : undefined, now());
        // Before the send: it may be seen at work while the text is still being typed.
        s.sawWork = false;
        try {
          await deps.send(s.id, safePrompt);
        } catch (error) {
          markTurn(s.id, undefined);
          deps.trackTurn?.(s.id, undefined, now());
          throw error;
        }
        s.startedAt = now();
        s.head = project?.head;
        setSession(key, s);
        lastDeliveries.set(key, { ws, agentId, prompt: safePrompt, origin, fallbacks: 0 });
        return;
      }
    }
    const agent = await getAgent(agentId);
    if (!agent) return;
    // It spoke here before and its session was closed: it gets what is on record.
    if (closedQuiet(key)) {
      const more = origin && !discussion && (await readThread(ws.id, origin.channel, origin.thread).catch(() => []));
      if (more && more.length > 1) prompt = (await onRecord(ws, origin)) + prompt;
    }
    const safePrompt = (await deps.isFreeTier?.(ws, agentId)) ? sanitizeTextForFreeTier(prompt) : prompt;
    if (discussion && !discussion.active()) throw new Error('Discussion turn is no longer deliverable');
    const started = now();
    const id = await deps.start(ws, agent, safePrompt).catch((err) => {
      if (err instanceof NoModelNow) err.prompt = prompt;
      throw err;
    });
    markTurn(id, mark);
    deps.trackTurn?.(id, origin, started);
    setSession(key, { id, startedAt: now(), sawWork: false, head: project?.head });
    lastDeliveries.set(key, { ws, agentId, prompt: safePrompt, origin, fallbacks: 0 });
  }

  /**
   * Scans every active chat/Lead/DM agent session for quota/rate-limit exhaustion.
   * When any agent hits a limit (e.g. Codex 5h quota or Claude limit), benches the exhausted
   * source/model, closes the stalled session, and respawns the agent on the next harness in
   * the Fallback Priority chain with a seamless continuation prompt.
   */
  async function checkLimitFallbacks(): Promise<string[]> {
    if ((!deps.limitHit && !deps.modelLow) || checkingLimits) return [];
    checkingLimits = true;
    const switched: string[] = [];
    try {
      const t0 = now();
      for (const [key, entry] of [...sessions.entries()]) {
        const alive = deps.alive(entry.id);
        const turn = turnOrigins.get(entry.id);
        const d = turn?.discussionTurn ? discussions.get(discussionKey(turn)) : undefined;
        const speaking = d && d.phase !== 'ended' && discussionTurnId(d) === turn!.discussionTurn;
        // A pane that died right after it got a message never answered it; one that ended later was closed.
        // A refusal can come back before the speaker was ever seen at work: then nobody would notice until the clock.
        const refused =
          alive && speaking && !deps.working(entry.id) && t0 - entry.startedAt > 45_000
            ? deps.whySilent?.(entry.id)
            : undefined;
        const hit = alive
          ? (deps.limitHit?.(entry.id) ?? (refused?.kind === 'unknown' ? null : refused))
          : speaking || t0 - entry.startedAt < 120_000
            ? deps.whySilent?.(entry.id)
            : null;
        let lowReason: string | undefined;
        if (!hit && alive && !speaking && deps.modelLow && deps.sessionMeta) {
          const meta = deps.sessionMeta(entry.id);
          const [wsId, agentId] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
          const ws = lastDeliveries.get(key)?.ws ?? (await getWorkspace(wsId).catch(() => undefined));
          lowReason = meta && ws ? await deps.modelLow(meta, ws, agentId).catch(() => undefined) : undefined;
        }
        if (!hit && !lowReason) continue;
        if (speaking) {
          const ws = await getWorkspace(d.workspace);
          if (ws) await replaceSpeaker(ws, d);
          switched.push(key);
          continue;
        }
        if (lowReason && !deps.working(entry.id)) {
          await deps.stopSession?.(entry.id).catch(() => {});
          sessions.delete(key);
          markTurn(entry.id, undefined);
          if (persist) {
            try {
              deleteDoc('chat-session', key);
            } catch {
              /* ignore */
            }
          }
          continue;
        }
        const meta = deps.sessionMeta?.(entry.id);
        const source = meta?.endpoint ?? meta?.cli ?? '';
        if (hit) {
          const bKey = benchKey(source, meta?.model, hit.modelScoped);
          if (bKey && !hit.requestScoped) {
            const until = hit.resetAt ?? (hit.backoff ? undefined : t0 + (hit.cooldownMs ?? 60 * 60_000));
            await deps.bench?.(bKey, until, hit.reason).catch(() => {});
          }
        }
        await deps.stopSession?.(entry.id).catch(() => {});
        sessions.delete(key);
        markTurn(entry.id, undefined);
        if (persist) {
          try {
            deleteDoc('chat-session', key);
          } catch {
            /* ignore */
          }
        }
        const last = lastDeliveries.get(key);
        if (!last || last.fallbacks >= 3) continue;
        const agent = await getAgent(last.agentId).catch(() => undefined);
        if (!agent) continue;
        last.fallbacks += 1;
        const problem = hit
          ? (hit.kind ?? 'usage') === 'usage'
            ? 'hit a usage limit'
            : `had a technical problem (${FAILURE_LABEL[hit.kind!]})`
          : 'moved off';
        // Never quote the limit text here: it would show on the new screen and read as a limit of the new CLI.
        const failoverSummary = hit
          ? (hit.kind ?? 'usage') === 'usage'
            ? 'was paused by a quota cap'
            : `stopped (${FAILURE_LABEL[hit.kind!]})`
          : `was below the remaining-quota floor (${lowReason})`;
        const resumePrompt =
          `[ConclaveHub · Automatic Quota Failover] Your previous CLI (${source || 'primary'}) ${failoverSummary} ` +
          `and you have been switched to the next fallback harness automatically. ` +
          `Inspect existing files, worktrees, and open tasks in this workspace first so you continue seamlessly ` +
          `without duplicating completed work, then reply in the original thread.\n\n${last.prompt}`;
        try {
          const started = now();
          const newId = await deps.start(last.ws, agent, resumePrompt);
          markTurn(newId, last.origin);
          deps.trackTurn?.(newId, last.origin, started);
          setSession(key, { id: newId, startedAt: now(), sawWork: false });
          switched.push(key);
          if (last.origin?.channel) {
            const text = hit
              ? `${agent.name} ${problem} on \`${source || 'primary'}\` — automatically switched to fallback harness.`
              : `${agent.name} moved off \`${source || 'primary'}\` (${lowReason}) — automatically switched to fallback harness.`;
            const notice = await appendMessage(last.ws, {
              channel: last.origin.channel,
              ...(last.origin.thread ? { thread: last.origin.thread } : {}),
              author: { kind: 'system', id: 'conclavehub', name: 'ConclaveHub' },
              text,
            }).catch(() =>
              appendMessage(last.ws, {
                channel: last.origin!.channel,
                author: { kind: 'system', id: 'conclavehub', name: 'ConclaveHub' },
                text,
              }).catch(() => undefined)
            );
            if (notice) deps.broadcast(last.ws, notice);
          }
        } catch (err) {
          if (err instanceof NoModelNow && last.origin) {
            await keepForModel(last.ws, last.agentId, resumePrompt, last.origin, err.message);
          } else if (last.origin?.channel) {
            const errMsg = err instanceof Error ? err.message : String(err);
            const notice = await appendMessage(last.ws, {
              channel: last.origin.channel,
              ...(last.origin.thread ? { thread: last.origin.thread } : {}),
              author: { kind: 'system', id: 'conclavehub', name: 'ConclaveHub' },
              text: `${agent.name} ${problem} on \`${source || 'primary'}\` and could not start a fallback harness: ${errMsg}`,
            });
            deps.broadcast(last.ws, notice);
          }
        }
      }
    } finally {
      checkingLimits = false;
    }
    return switched;
  }

  /** Serialized per agent (chat and meetings share one queue); rejects when delivery fails. */
  function queued(
    ws: Workspace,
    agentId: string,
    prompt: string,
    origin?: TaskOrigin,
    discussion?: DiscussDelivery,
    /** It is on the waiting list already: the caller keeps it there. */
    again = false
  ): Promise<void> {
    const key = `${ws.id}:${agentId}`;
    const run = (queues.get(key) ?? Promise.resolve())
      .catch(() => {})
      .then(() => deliverOne(ws, agentId, prompt, origin, discussion))
      .catch((err) => {
        if (!(err instanceof NoModelNow) || !origin || discussion || again) throw err;
        return keepForModel(ws, agentId, err.prompt ?? prompt, origin, err.message);
      });
    queues.set(key, run);
    void run
      .catch(() => {})
      .finally(() => {
        if (queues.get(key) === run) queues.delete(key);
      });
    return run;
  }

  /** No model has quota: the message waits for one, and the thread says so once. */
  async function keepForModel(
    ws: Workspace,
    agentId: string,
    prompt: string,
    origin: TaskOrigin,
    why: string
  ): Promise<void> {
    const told = waitsForModel(ws.id, agentId, origin.thread);
    setWaiting([...waitingNow().slice(-199), { ws: ws.id, agentId, prompt, origin }]);
    setTypingState(ws, { id: agentId, name: agentId, kind: 'agent' }, origin, false);
    if (told) return;
    const note = await appendMessage(ws, {
      channel: origin.channel,
      thread: origin.thread,
      author: { kind: 'system', id: 'conclavehub', name: 'ConclaveHub' },
      text: `${await agentName(agentId)} waits for a model: ${ONE_LINE(why, 300)}. The message is kept and goes out by itself as soon as a model has quota.`,
    }).catch(() => undefined);
    if (note) deps.broadcast(ws, note);
  }

  const waitsForModel = (wsId: string, agentId: string | undefined, thread: string) =>
    waitingNow().some((w) => w.ws === wsId && w.agentId === agentId && w.origin.thread === thread);

  let sending = false;
  /** Sends what waited for a model, in order per agent; what still finds none stays. */
  async function sendWaiting(): Promise<void> {
    if (sending || !waitingNow().length) return;
    sending = true;
    try {
      const byAgent = new Map<string, Waiting[]>();
      for (const w of waitingNow()) {
        const key = `${w.ws}:${w.agentId}`;
        byAgent.set(key, [...(byAgent.get(key) ?? []), w]);
      }
      await Promise.all(
        [...byAgent.values()].map(async (items) => {
          const { ws: wsId, agentId } = items[0];
          const ws = await getWorkspace(wsId).catch(() => undefined);
          for (const w of items) {
            if (ws?.agents.includes(agentId)) {
              try {
                await queued(ws, agentId, w.prompt, w.origin, undefined, true);
              } catch (err) {
                if (err instanceof NoModelNow) return;
                await sayUnreached(ws, agentId, w.origin, err);
              }
            }
            setWaiting(waitingNow().filter((x) => x !== w));
          }
        })
      );
    } finally {
      sending = false;
    }
  }

  async function sayUnreached(
    ws: Workspace,
    agentId: string,
    at: { channel: string; thread: string },
    err: unknown
  ): Promise<void> {
    const note = await appendMessage(ws, {
      channel: at.channel,
      thread: at.thread,
      author: { kind: 'system', id: 'conclavehub', name: 'ConclaveHub' },
      text: `Could not reach ${await agentName(agentId)}: ${ONE_LINE(String((err as Error)?.message ?? err), 300)}`,
    }).catch(() => undefined);
    if (note) deps.broadcast(ws, note);
  }

  /** Returns the agents that got the reply as the answer they stand still for; the others get it as a message. */
  async function answerOpenQuestions(ws: Workspace, msg: ChatMessage, agents: string[]): Promise<string[]> {
    if (!msg.thread || !msg.text.trim()) return [];
    const open = await listDecisions({ status: 'pending', workspaceId: ws.id, approver: 'human' }).catch(() => []);
    const got: string[] = [];
    for (const d of open) {
      if (d.thread !== msg.thread || d.channel !== msg.channel || !d.agentId || !agents.includes(d.agentId)) continue;
      const waits = stillAsking(d.id);
      const item = await answerDecision(d.id, msg.text).catch(() => undefined); // answered in the dialog just now
      if (!item) continue;
      deps.questionAnswered?.(item);
      if (waits) got.push(d.agentId);
    }
    return got;
  }

  /** A failure is posted to the channel so the user sees it. */
  function enqueue(ws: Workspace, agentId: string, prompt: string, msg: ChatMessage): Promise<void> {
    const threadId = msg.thread ?? msg.id;
    void getAgent(agentId)
      .then((ag) =>
        setTypingState(
          ws,
          { id: agentId, name: ag?.name ?? agentId, kind: 'agent' },
          { channel: msg.channel, thread: threadId },
          true
        )
      )
      .catch(() => {});
    return queued(ws, agentId, prompt, { workspace: ws.id, channel: msg.channel, thread: threadId }).catch(
      async (err) => {
        setTypingState(
          ws,
          { id: agentId, name: agentId, kind: 'agent' },
          { channel: msg.channel, thread: threadId },
          false
        );
        await sayUnreached(ws, agentId, { channel: msg.channel, thread: threadId }, err);
      }
    );
  }

  // ---- Ephemeral typing indicators (Mattermost/Slack style) ----
  const typingState = new Map<string, Map<string, TypingActor & { expiresAt: number }>>();
  const typingTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const typingKey = (wsId: string, channel: string, thread?: string) => `${wsId}:${channel}:${thread ?? ''}`;

  function pruneTyping(key: string, ts: number): TypingActor[] {
    const room = typingState.get(key);
    if (!room) return [];
    for (const [aid, entry] of room) {
      if (entry.expiresAt <= ts) room.delete(aid);
    }
    if (room.size === 0) typingState.delete(key);
    return [...room.values()].map(({ id, name, kind }) => ({ id, name, kind }));
  }

  function setTypingState(
    ws: Workspace,
    actor: TypingActor,
    loc: { channel: string; thread?: string },
    active = true,
    ttlMs = actor.kind === 'agent' ? 15_000 : 5_000
  ): TypingActor[] {
    const key = typingKey(ws.id, loc.channel, loc.thread);
    const ts = now();
    let room = typingState.get(key);
    if (!room && active) {
      room = new Map();
      typingState.set(key, room);
    }
    if (room) {
      if (active) {
        room.set(actor.id, { ...actor, expiresAt: ts + ttlMs });
      } else {
        room.delete(actor.id);
      }
    }
    const typers = pruneTyping(key, ts);
    deps.broadcastTyping?.({
      workspace: ws.id,
      channel: loc.channel,
      ...(loc.thread ? { thread: loc.thread } : {}),
      typers,
    });
    const prevTimer = typingTimers.get(key);
    if (prevTimer) {
      clearTimeout(prevTimer);
      typingTimers.delete(key);
    }
    if (typers.length > 0) {
      const nextExpiry = Math.min(...[...(typingState.get(key)?.values() ?? [])].map((v) => v.expiresAt));
      const waitMs = Math.max(50, nextExpiry - ts + 10);
      const timer = setTimeout(() => {
        typingTimers.delete(key);
        const remaining = pruneTyping(key, now());
        deps.broadcastTyping?.({
          workspace: ws.id,
          channel: loc.channel,
          ...(loc.thread ? { thread: loc.thread } : {}),
          typers: remaining,
        });
      }, waitMs);
      timer.unref?.();
      typingTimers.set(key, timer);
    }
    return typers;
  }

  /**
   * Live Room phase 2: once every task that started from a thread has ended, the thread gets the recap.
   * The same recap is never posted twice (a task can report more than one terminal change).
   */
  async function postRecap(ws: Workspace, origin: TaskOrigin): Promise<void> {
    if (origin.workspace !== ws.id) return;
    const ended = endedThreadTasks(await listTasks(), origin);
    if (!ended) return;
    const names = new Map<string, string>();
    for (const id of new Set(ended.map((t) => t.to))) names.set(id, (await getAgent(id))?.name ?? id);
    const thread = await readThread(ws.id, origin.channel, origin.thread).catch(() => [] as ChatMessage[]);
    const wf = [...thread].reverse().find((m) => !m.deleted && m.leadWorkflow)?.leadWorkflow;
    const plan = wf?.workflowMode === 'strict';
    // A plan that passed the final check has no failures left: what failed on the way was done again.
    const shown = wf?.stage === 'completed' ? ended.filter((t) => t.state === 'done') : ended;
    const text = recapText(
      shown.length ? shown : ended,
      (id) => names.get(id) ?? id,
      plan,
      unproven(ended),
      speaksIndonesian(thread)
    );
    if (!thread.length || thread.some((m) => m.author.kind === 'system' && m.text === text)) return;
    // A plan is finished once it passed the final check, not when its last task ends; a failed step is the Lead's to fix.
    // Called off counts only when its step was never finished.
    const goesOn = (t: Task) =>
      t.state === 'done' ||
      (plan && t.state === 'failed') ||
      ended.some((d) => d.state === 'done' && !d.judges && d.planStepId === t.planStepId);
    if (wf?.stage === 'verifying' || (wf?.stage === 'goal' && ended.every(goesOn))) return;
    const note = await appendMessage(ws, {
      channel: origin.channel,
      thread: origin.thread,
      author: { kind: 'system', id: 'conclavehub', name: 'ConclaveHub' },
      text,
    });
    deps.broadcast(ws, note);
  }

  // ---- Discuss in a thread (phase 6, thread-discussion.ts) ----
  const discussions = new Map<string, Discussion>(); // running in this process
  const ended = new Map<string, Discussion>(); // the last ones that ended here, newest last (bounded)
  const turnTimers = new Map<string, NodeJS.Timeout>();
  const transcripts = new Map<string, ChatMessage[]>(); // what the speakers of a running discussion said
  const summaryWrites = new Map<string, Promise<ChatMessage>>();
  const turnMs = (d: Discussion) => deps.discussionTurnMs ?? d.turnTimeoutSec * 1000;

  function saveDiscussion(d: Discussion): void {
    const key = discussionKey(d);
    if (d.phase === 'ended') {
      discussions.delete(key);
      transcripts.delete(key);
      ended.delete(key);
      ended.set(key, d);
      if (ended.size > 200) ended.delete(ended.keys().next().value!);
    } else discussions.set(key, d);
    if (!persist) return;
    try {
      putDoc('thread-discussion', key, d, now());
    } catch {
      /* DB unavailable in isolated unit tests */
    }
  }

  /** The thread's discussion: running here, else the last one stored (one left running by a restart ends). */
  function readDiscussion(o: DiscussionOrigin): Discussion | undefined {
    const key = discussionKey(o);
    const live = discussions.get(key) ?? ended.get(key);
    if (live) return live;
    let saved: Discussion | undefined;
    try {
      saved = persist ? getDoc<Discussion>('thread-discussion', key) : undefined;
    } catch {
      saved = undefined;
    }
    // A planning meeting is left for resumeWorkflows, which goes on with it once the sessions are back.
    if (saved && saved.phase !== 'ended' && !saved.link) {
      saved = endDiscussion(saved, 'interrupted');
      saveDiscussion(saved);
    }
    return saved;
  }

  const agentName = async (id: string) => (await getAgent(id))?.name ?? id;

  /** Agents already asked in team planning (not the Lead's first pick: that has not run yet). */
  const consulted = (wf: LeadWorkflow): string[] =>
    wf.planning ? [...(wf.involved ?? []), ...wf.planning.participants] : [];

  /** Workspace agent ids for ids or names (any case); unknown ones are dropped. */
  async function memberIds(ws: Workspace, refs: string[]): Promise<string[]> {
    const want = new Set(refs.map((r) => r.trim().toLowerCase()));
    if (!want.size) return [];
    const team = await Promise.all(ws.agents.map(async (id) => ({ id, name: await agentName(id) })));
    return team.filter((a) => want.has(a.id.toLowerCase()) || want.has(a.name.toLowerCase())).map((a) => a.id);
  }

  /** What the user asked for in a thread, with their replies and wizard answers: the scope everyone works from. */
  async function userBrief(ws: Workspace, channel: string, thread: string): Promise<string> {
    const msgs = (await readThread(ws.id, channel, thread).catch(() => [] as ChatMessage[])).filter((m) => !m.deleted);
    const [request, ...replies] = msgs.filter((m) => m.author.kind === 'human');
    const wf = [...msgs].reverse().find((m) => m.leadWorkflow)?.leadWorkflow;
    return [
      ...(request
        ? ['What the user asked for (what they read, write in this language):', request.text.slice(0, 6000)]
        : []),
      ...(request?.files ?? []).map((f) => `Attached: ${f.path}`),
      ...(wf?.questions?.length && wf.stage !== 'clarify'
        ? [
            '',
            wf.answers
              ? 'What the user answered:'
              : 'The user skipped the questions, so the recommended choices are their answer. Do not ask again:',
            ...answerLines(wf),
          ]
        : []),
      ...(replies.length ? ['', 'What the user added later (newest last):'] : []),
      ...replies.slice(-5).map((m) => `- ${m.text.slice(0, 1200)}`),
    ].join('\n');
  }

  /** Hands the turn to the current speaker, or closes the discussion once it ended. */
  async function runTurn(ws: Workspace, d: Discussion): Promise<void> {
    const key = discussionKey(d);
    clearTimeout(turnTimers.get(key));
    turnTimers.delete(key);
    saveDiscussion(d);
    const link = planningLinks.get(key);
    if (link) {
      if (d.phase === 'ended') {
        planningLinks.delete(key);
        const updated = await updateMessage(ws.id, link.channel, link.messageId, (m) => {
          if (m.deleted || !m.leadWorkflow?.planning) return m;
          return {
            ...m,
            leadWorkflow: {
              ...m.leadWorkflow,
              planning: { ...m.leadWorkflow.planning, round: d.round, participants: d.participants, status: 'done' },
            },
          };
        }).catch(() => undefined);
        if (updated) {
          deps.broadcast(ws, updated);
          if (updated.leadWorkflow?.stage === 'thinking') {
            const threadRef = updated.thread ?? updated.id;
            const nudge =
              `[ConclaveHub] Team planning for "${link.title}" in #${DISCUSSION_CHANNEL} (thread ${d.thread}) finished.\n\n` +
              `${await userBrief(ws, link.channel, threadRef)}\n\n` +
              `Compile the checklist now by calling lead_propose_plan (channel "${link.channel}", thread "${threadRef}", message_id "${updated.id}").` +
              (await toolsToPick(ws, updated.leadWorkflow));
            void enqueue(ws, link.leadId, nudge, updated);
          }
        }
      } else if (d.phase === 'turns' && d.round > 1) {
        const updated = await updateMessage(ws.id, link.channel, link.messageId, (m) => {
          if (m.deleted || !m.leadWorkflow?.planning || m.leadWorkflow.planning.round === d.round) return m;
          return {
            ...m,
            leadWorkflow: {
              ...m.leadWorkflow,
              planning: { ...m.leadWorkflow.planning, round: d.round },
            },
          };
        }).catch(() => undefined);
        if (updated) deps.broadcast(ws, updated);
      }
    }
    if (d.phase === 'ended') return;
    const speaker = d.current!;
    if (deps.threadBudgetReached?.(d)) return runTurn(ws, endDiscussion(d, 'budget'));
    const turns = transcripts.get(key) ?? [];
    if (d.phase === 'summary' && !turns.length) return runTurn(ws, endDiscussion(d, 'no_summary'));
    const names = new Map<string, string>();
    for (const id of d.participants) names.set(id, await agentName(id));
    const thread = await readThread(ws.id, d.channel, d.thread).catch(() => [] as ChatMessage[]);
    const context = [...thread.filter((m) => m.author.kind === 'human').slice(-14), ...turns].sort(
      (a, b) => a.ts - b.ts
    );
    const absent = d.adaptive ? ws.agents.filter((id) => !d.participants.includes(id)) : [];
    for (const id of absent) names.set(id, await agentName(id));
    const brief = link ? await userBrief(ws, link.channel, link.thread) : '';
    const prompt = turnPrompt(d, ws.name, (id) => names.get(id) ?? id, context, absent, brief);
    const still = () => discussions.get(key) === d;
    if (!still()) return;
    try {
      await queued(
        ws,
        speaker,
        prompt,
        { workspace: d.workspace, channel: d.channel, thread: d.thread },
        {
          id: discussionTurnId(d),
          active: still,
        }
      );
    } catch (err) {
      if (still())
        return skipSpeaker(ws, d, `no model could start (${ONE_LINE(String((err as Error)?.message ?? err), 200)})`);
      return;
    }
    if (!still()) return;
    // The clock starts once the prompt is in: the agent may have waited in its queue first.
    const began = now();
    const watch = async (): Promise<void> => {
      const sid = getSession(`${ws.id}:${speaker}`)?.id;
      const pulse = sid ? await deps.pulse?.(sid) : undefined;
      if (!still()) return;
      // No view of that session (a member's machine): it has a fixed time.
      if (!pulse) {
        const left = turnMs(d) - (now() - began);
        return !deps.pulse || left <= 0 ? replaceSpeaker(ws, d) : arm(left);
      }
      // A slow speaker is waited for; only one that stands still is reminded, and then replaced.
      if (pulse.state === 'quiet' && pulse.still >= SILENT_MS) notifyIdle(sid!);
      arm(30_000);
    };
    const arm = (ms: number): void => {
      turnTimers.set(
        key,
        setTimeout(() => void watch().catch((e) => console.warn('[chat] silent speaker:', e)), ms)
      );
    };
    arm(deps.pulse ? 30_000 : turnMs(d));
  }

  /** Types a message into a running task's worker session and counts it on the task's card until answered. */
  async function toWorker(ws: Workspace, task: Task, prompt: string): Promise<void> {
    const free = await deps.isFreeTier?.(ws, task.to, task.workerSessionId);
    await deps.send(task.workerSessionId!, free ? sanitizeTextForFreeTier(prompt) : prompt);
    await bumpWaiting(ws, task.id, (n) => Math.min(999, n + 1));
  }

  async function bumpWaiting(ws: Workspace, taskId: string, next: (n: number) => number): Promise<void> {
    const root = await taskThreadRoot(ws.id, taskId);
    if (!root?.task || next(root.task.waiting ?? 0) === (root.task.waiting ?? 0)) return;
    const changed = await updateMessage(ws.id, TASK_CHANNEL, root.id, (m) =>
      m.task ? { ...m, task: { ...m.task, waiting: next(m.task.waiting ?? 0) } } : m
    );
    deps.broadcast(ws, changed);
  }

  /** The running task (with a live worker) each of these agents is busy on in this workspace. */
  async function busyOn(ws: Workspace, agents: string[]): Promise<Map<string, Task>> {
    const busy = new Map<string, Task>();
    if (!agents.length || !ws.caseName) return busy;
    for (const t of await listTasks()) {
      if (t.state !== 'running' || t.caseName !== ws.caseName || !agents.includes(t.to) || busy.has(t.to)) continue;
      if (t.workerSessionId && deps.alive(t.workerSessionId)) busy.set(t.to, t);
    }
    return busy;
  }

  /** The task ended: what the user sent its worker meanwhile now reaches the agent's chat session. */
  async function flushDeferred(ws: Workspace, task: Task): Promise<void> {
    const key = `${ws.id}:${task.to}`;
    const list = deferredOf(key);
    const now_ = list.filter((d) => d.taskId === task.id);
    if (!now_.length) return;
    setDeferred(
      key,
      list.filter((d) => d.taskId !== task.id)
    );
    const result = task.result ? `Its result: ${ONE_LINE(task.result.summary, 600)}` : `It ended ${task.state}.`;
    for (const d of now_) {
      const root = d.msg.thread ?? d.msg.id;
      const said = (await readThread(ws.id, d.msg.channel, root).catch(() => [] as ChatMessage[])).filter(
        (m) => !m.deleted && m.author.id === task.to && m.ts > d.msg.ts
      );
      if (said.length) heardAgain.set(`${key}:${root}`, said);
      void enqueue(
        ws,
        task.to,
        `[ConclaveHub] This message waited while you worked on task "${task.title}". ${result}\n` +
          `${d.prompt}\n\n` +
          // Last, or the line above that asks for a reply wins and the user reads the same answer twice.
          (said.length
            ? `STOP: you already answered in that thread, from your task session:\n${said.map((m) => `- ${ONE_LINE(m.text, 400)}`).join('\n')}\n` +
              'If nothing is left to do or add, end your turn now WITHOUT calling post_message. Post only something ' +
              "new, in the language of the user's message."
            : "You have not answered it yet: act on it now, in the language of the user's message."),
        d.msg
      );
    }
  }

  /** After an agent posts: answered messages leave the card, and the plan or a correction is passed on. */
  async function afterAgentPost(
    ws: Workspace,
    agent: { id: string; name: string; sessionId?: string },
    msg: ChatMessage
  ) {
    const own = agent.sessionId ? await taskForWorker(agent.sessionId) : undefined;
    if (own && own.to === agent.id) await bumpWaiting(ws, own.id, () => 0);
    if (msg.channel !== TASK_CHANNEL || !msg.thread) return;
    const root = await findMessage(ws.id, TASK_CHANNEL, msg.thread);
    const task = root?.taskId ? await getTask(root.taskId) : undefined;
    if (!root || !task || task.state !== 'running') return;
    if (agent.id === task.to) {
      if (task.planStepId || task.testsFor) {
        // Only a question gets an answer, not "I am on it"; and it is the plan that answers, not the Lead.
        if (!msg.text.includes('?') || relayedAttempt(task.id) === task.attempts || !task.workerSessionId) return;
        markRelayed(task.id, task.attempts);
        await toWorker(
          ws,
          task,
          '[ConclaveHub] Nobody answers questions while the plan runs. Go by your task and what the user asked for; where both ' +
            'leave it open, take the simplest reading and say in report_result what you assumed. Then keep working.'
        );
        return;
      }
      if (
        task.from === ORG_ROOT ||
        task.from === agent.id ||
        !ws.agents.includes(task.from) ||
        relayedAttempt(task.id) === task.attempts
      )
        return;
      markRelayed(task.id, task.attempts);
      const prompt =
        `[ConclaveHub] ${agent.name} posted in the #agent-chat thread of the task you handed over ("${task.title}"):\n\n` +
        `${msg.text}\n\n` +
        `Answer there with post_message (channel "agent-chat", thread "${root.id}") like a teammate, in a line or ` +
        `two, in the language you handed it over in: a quick ok, or a correction if the plan is off. It reaches ` +
        `${agent.name} while they work. Then ` +
        'carry on with what you were doing.';
      void queued(ws, task.from, prompt, task.origin).catch(() => undefined);
      return;
    }
    if ((agent.id === task.from || agent.id === ws.lead) && task.workerSessionId && deps.alive(task.workerSessionId))
      await toWorker(
        ws,
        task,
        `[ConclaveHub] ${agent.name} replied in the thread of your task "${task.title}":\n\n${msg.text}\n\n` +
          'Fold it in if it changes your plan, and acknowledge it in a line with post_message (channel "agent-chat", ' +
          `thread "${root.id}"). Then keep working.`
      );
  }

  /** One task change as #agent-chat shows it: the root's card updated in place, plus a reply when one is due. */
  async function applyTaskChange(task: Task, change: string): Promise<void> {
    const ws = await workspaceForCase(task.caseName);
    if (!ws) return;
    const nameOf = async (id: string) => (id === ORG_ROOT ? 'You' : ((await getAgent(id))?.name ?? id));
    const who = async (id: string): Promise<ChatAuthor> =>
      id === ORG_ROOT ? { kind: 'human', id: ORG_ROOT, name: 'You' } : { kind: 'agent', id, name: await nameOf(id) };
    const toName = await nameOf(task.to);
    // "waiting on t-…" reads as the people it waits for.
    let reason = task.reason;
    if (reason && task.dependsOn?.length)
      for (const id of task.dependsOn) {
        const up = await getTask(id).catch(() => undefined);
        if (up) reason = reason.replaceAll(id, `${await nameOf(up.to)} (${ONE_LINE(up.title, 40)})`);
      }
    const card = (prev: ChatMessage['task'], chat: boolean): NonNullable<ChatMessage['task']> => ({
      state: task.state,
      ...(reason ? { reason: ONE_LINE(reason, 300) } : {}),
      title: ONE_LINE(task.title, 200),
      to: task.to,
      toName: ONE_LINE(toName, 60),
      ...(chat ? { chat: true } : {}),
      ...(task.state === 'done' && task.check?.ok === false ? { checkRed: true } : {}),
      // A new attempt or an ended task has nobody left to answer.
      ...(prev?.waiting && change !== 'started' && task.state === 'running' ? { waiting: prev.waiting } : {}),
    });
    let root = await taskThreadRoot(ws.id, task.id);
    if (!root) {
      root = await appendMessage(ws, {
        channel: TASK_CHANNEL,
        author: await who(task.from),
        text: ONE_LINE(`@${task.to} ${task.ask ?? task.title}`, MAX_MESSAGE_CHARS),
        taskId: task.id,
        task: card(undefined, true),
      });
    } else {
      // Roots from before the card carry the whole brief as text: no `chat`, so the page shows the title line.
      root = await updateMessage(ws.id, TASK_CHANNEL, root.id, (m) => ({ ...m, task: card(m.task, !!m.task?.chat) }));
    }
    deps.broadcast(ws, root);

    let reply: { author: ChatAuthor; text: string } | undefined;
    if (task.checkedBy && (change === 'done' || change === 'failed'))
      reply = {
        author: await who(task.checkedBy),
        text:
          change === 'done'
            ? task.reason?.trim() || 'Checked, looks good 👍'
            : `Needs another pass: ${task.reason ?? 'the result was not accepted'}`,
      };
    else if (task.result && ['done', 'partial', 'blocked', 'failed', 'review'].includes(change))
      reply = { author: await who(task.to), text: resultReply(task.result) };
    else if (change === 'failed')
      reply = {
        author: { kind: 'system', id: 'conclavehub', name: 'ConclaveHub' },
        text: `${toName} couldn't finish: ${FAIL_WORDS[task.reason ?? ''] ?? task.reason ?? 'no reason given'}.`,
      };
    if (reply) {
      const msg = await appendMessage(ws, { channel: TASK_CHANNEL, thread: root.id, ...reply, taskId: task.id });
      deps.broadcast(ws, msg);
    }
    if (TERMINAL.has(task.state) || task.state === 'review') await flushDeferred(ws, task);
    if (TERMINAL.has(task.state)) markRelayed(task.id, undefined);
    if (change === 'created' && task.planStepId && task.origin) await reopenPlan(ws, task.origin, task.planStepId);
    if ((task.state === 'done' || task.state === 'cancelled') && task.planStepId && task.origin)
      await crossOffStep(ws, task.origin, task.planStepId);
    if (task.testsFor === 'plan' && TERMINAL.has(task.state)) {
      if (task.origin) await testsWritten(ws, task);
      return;
    }
    if (task.judges && TERMINAL.has(task.state)) {
      const stuck = await getTask(task.judges);
      if (stuck?.state === 'review') await settleStep(ws, stuck, 'review');
      return;
    }
    if (task.origin && TERMINAL.has(task.state)) await postRecap(ws, task.origin);
    await settleStep(ws, task, change);
  }

  /** The user set that the lead, not they, decides after the last try (Settings). */
  const leadGoesOn = (t: Task) => {
    const { maxRevisions, afterRevisions } = taskLimits();
    return afterRevisions === 'lead' && (t.revisions ?? 0) >= maxRevisions;
  };

  const settling = new Set<string>();
  /**
   * What happens to a plan step that is not simply done. The Lead plans and judges the end; in between the server sends
   * the work back itself, has faults repaired by who made them, and asks the user when nothing helps.
   */
  async function settleStep(ws: Workspace, task: Task, change: string): Promise<void> {
    if (settling.has(task.id)) return;
    settling.add(task.id);
    try {
      await settle(ws, task, change);
    } catch (err) {
      console.warn('[chat] settle step:', err);
      if (task.origin && change === 'review')
        await tellThreadOnce(ws, task.origin, {
          en: `"${task.title}" is stuck: ${(err as Error).message} Answer here what should happen, or decide on the Task board.`,
          id: `"${task.title}" macet: ${(err as Error).message} Jawab di sini mau diapakan, atau putuskan di Task board.`,
        });
    } finally {
      settling.delete(task.id);
    }
  }

  async function settle(ws: Workspace, task: Task, change: string): Promise<void> {
    if (!task.planStepId || !task.origin || task.judges) return;
    if (change === 'review' && needsUser(task)) {
      // A tester always finds one more thing. The Lead judges the whole anyway: it gets what is left.
      if (task.result?.needs_fix?.length && !testsOf(task)) {
        const taken = await deps.accept?.(task.id, 'what it still found goes to the final judgement').then(
          () => true,
          () => false
        );
        if (taken) return;
      }
      const said = task.result?.status === 'done' ? '' : ONE_LINE(task.result?.summary ?? '', 400);
      const theirs = said ? `${await agentName(task.to)}: ${said}\n` : '';
      const en =
        `"${task.title}" was sent back ${task.revisions} time${task.revisions === 1 ? '' : 's'} with what to change and still fails: ${task.reason ?? ''}\n` +
        `${theirs}What should happen? Answer here: explain it differently, take it out, or accept it as it is on the Task board.`;
      const id =
        `"${task.title}" sudah dikembalikan ${task.revisions} kali dengan petunjuk perbaikan dan masih gagal: ${task.reason ?? ''}\n` +
        `${theirs}Mau diapakan? Jawab di sini: jelaskan dengan cara lain, dibuang saja, atau terima apa adanya di Task board.`;
      // After a restart it is still there.
      const { workspace, channel, thread } = task.origin;
      const msgs = await readThread(workspace, channel, thread).catch(() => []);
      const before = [en, id].map((q) => ONE_LINE(q, MAX_MESSAGE_CHARS));
      if (!msgs.some((m) => m.author.kind === 'system' && before.includes(m.text)))
        await tellThread(ws, task.origin, { en, id });
      return;
    }
    const failed = change === 'failed' && !task.checkedBy && !task.reason?.startsWith('upstream ');
    if (change !== 'review' && !failed) return;
    if (failed) {
      const why = ONE_LINE(task.reason ?? 'no reason given', 400);
      return tellThread(ws, task.origin, {
        en: `"${task.title}" failed: ${why}\nPress "Try again" on the Task board, or answer here what should be different. What waits for it goes on by itself then.`,
        id: `"${task.title}" gagal: ${why}\nTekan "Try again" di Task board, atau jawab di sini apa yang harus diubah. Langkah yang menunggunya lanjut sendiri setelah itu.`,
      });
    }
    if (!leadGoesOn(task)) {
      if (!deps.sendBack) return;
      const waitFor = task.result?.needs_fix?.length ? await handRepairs(ws, task) : undefined;
      if (waitFor) {
        await deps.sendBack(task.id, 'The faults you found are repaired. Check again, those first.', waitFor);
        return;
      }
      const verdict = await testsJudged(ws, task);
      if (verdict === 'waiting') return;
      await deps.sendBack(task.id, `${task.reason ?? 'the result was not accepted'}${verdict}`);
      return;
    }
    if (!ws.agents.includes(task.from)) return;
    const what =
      `[ConclaveHub] ${await agentName(task.to)}'s result for ${task.planStepId} "${task.title}" (task ${task.id}) ` +
      `needs a task revision: ${task.reason ?? ''}.` +
      (task.result ? `\nThey write: ${ONE_LINE(task.result.summary, 1500)}` : '');
    const next =
      'Look at it with task_result and worktree_diff, then call reject_task. Write only where it is wrong and how to solve ' +
      'it, in one to three short sentences. Change no file yourself: a worker does it. If the fault is in another finished step, first give ' +
      'that fix to whoever did that step with delegate_task (its plan_step_id), then reject_task this ' +
      'one: it waits for the fix and runs again with it merged in.';
    void queued(ws, task.from, `${what}\n\n${next}`, task.origin).catch((e) => console.warn('[chat] ask lead:', e));
  }

  /** The plan's card of a thread. */
  async function planCard(ws: Workspace, o: { channel: string; thread: string }): Promise<ChatMessage | undefined> {
    const msgs = await readThread(ws.id, o.channel, o.thread).catch(() => [] as ChatMessage[]);
    return [...msgs].reverse().find((m) => !m.deleted && m.leadWorkflow);
  }
  const inThread = (t: Task, o: TaskOrigin) =>
    t.origin?.workspace === o.workspace && t.origin.channel === o.channel && t.origin.thread === o.thread;

  /** Hands something to whoever does step `i` of the plan, as one more task of that step. */
  async function handToStep(
    ws: Workspace,
    leadId: string,
    wf: LeadWorkflow,
    i: number,
    o: TaskOrigin,
    title: string,
    brief: string
  ): Promise<string> {
    const step = wf.plan!.steps[i];
    const [to] = step.worker ? await memberIds(ws, [step.worker]) : [];
    if (!to || !deps.delegateStep) throw new Error(`step ${numberOf(wf.plan!.steps, i)} has no worker`);
    return deps.delegateStep(ws, {
      from: leadId,
      to,
      title: title.slice(0, 200),
      brief: `${brief}\n\nIt belongs to ${numberOf(wf.plan!.steps, i)} "${step.title}". What must hold there: ${step.tests ?? ''}\nRepair only this and leave the rest as it is.`,
      scope: `${step.title}${step.files?.length ? `\nFiles: ${step.files.join(', ')}` : ''}`.slice(0, 2000),
      acceptanceCriteria: "The fault is gone. The project's own tests still pass.",
      verifyCommand: await planCommand(ws, wf),
      checks: step.checks,
      planStepId: wf.tasks![i].id,
      worktree: true,
      origin: o,
    });
  }

  /** The last step that writes code: what belongs to no step in particular goes to whoever did that one. */
  async function lastCodeStep(ws: Workspace, leadId: string, wf: LeadWorkflow, except?: string): Promise<number> {
    const { none } = await testWriter(ws.agents, leadId);
    const steps = wf.plan?.steps ?? [];
    for (let i = steps.length - 1; i >= 0; i--) {
      const [to] = steps[i].worker ? await memberIds(ws, [steps[i].worker!]) : [];
      if (to && to !== leadId && !none.has(to) && wf.tasks?.[i]?.id !== except) return i;
    }
    return -1;
  }

  /**
   * The faults a tester found in finished steps go to whoever did those steps. Returns the
   * steps that are still being made and must end first; undefined = nobody else has to repair anything.
   */
  async function handRepairs(ws: Workspace, task: Task): Promise<string[] | undefined> {
    // A wrong test is its writer's to correct, no maker can.
    const tests = testsOf(task) ? testFilesOf(task) : [];
    const toRepair = task.result!.needs_fix!.filter((f) => !tests.some((file) => f.includes(file)));
    if (!toRepair.length) return undefined;
    const card = await planCard(ws, task.origin!);
    const wf = card?.leadWorkflow;
    const steps = wf?.plan?.steps;
    if (!wf || !steps || wf.tasks?.length !== steps.length) throw new Error('its plan was not found.');
    const all = (await listTasks()).filter((t) => inThread(t, task.origin!));
    const since = all.some(
      (t) =>
        t.planStepId !== task.planStepId &&
        t.createdAt >= (task.startedAt ?? task.createdAt) &&
        t.title.startsWith('Repair: ')
    );
    const needsMe = (t: Task): boolean =>
      t.id === task.id || all.some((u) => !!t.dependsOn?.includes(u.id) && !TERMINAL.has(u.state) && needsMe(u));
    const waitFor: string[] = [];
    if (since) return waitFor; // handed out before a restart
    const faults = new Map<number, string[]>();
    const rest = await lastCodeStep(ws, task.from, wf, task.planStepId);
    for (const f of toRepair) {
      const named = steps.findIndex((_, i) =>
        new RegExp(`(^|[^\\d.])${numberOf(steps, i).replaceAll('.', '\\.')}(?!\\.?\\d)`).test(f)
      );
      const i = named >= 0 ? named : rest;
      if (i < 0 || wf.tasks[i].id === task.planStepId) continue;
      faults.set(i, [...(faults.get(i) ?? []), f]);
    }
    const by = await agentName(task.to);
    for (const [i, list] of faults) {
      // Not finished yet: nothing to repair, it is only too early.
      const open = all.find((t) => t.planStepId === wf.tasks![i].id && !t.judges && !TERMINAL.has(t.state));
      if (open) {
        if (needsMe(open)) faults.delete(i);
        else waitFor.push(open.id);
        continue;
      }
      await handToStep(
        ws,
        task.from,
        wf,
        i,
        task.origin!,
        `Repair: ${ONE_LINE(list[0], 150)}`,
        `${by} checked the finished work and found:\n${list.map((f) => `- ${f}`).join('\n')}`
      );
    }
    return faults.size ? waitFor : undefined;
  }

  /**
   * A step that stays red against tests its maker may not touch: whoever wrote them says which side is wrong, and
   * corrects a wrong test. Returns what to tell the maker, or 'waiting' while that is being looked at.
   */
  async function testsJudged(ws: Workspace, task: Task): Promise<string> {
    const files = testFilesOf(task);
    if (!files.length || !deps.delegateStep) return '';
    const last = (await listTasks()).find((t) => t.judges === task.id && t.createdAt >= task.updatedAt);
    if (last)
      return !TERMINAL.has(last.state)
        ? 'waiting'
        : last.state === 'done'
          ? `\nWhoever wrote the tests looked at it: ${ONE_LINE(last.result?.summary ?? '', 1500)}`
          : '';
    const { id: to } = await testWriter(ws.agents, ws.lead);
    if (!to || to === task.to || to === ws.lead) return '';
    const wf = (await planCard(ws, task.origin!))?.leadWorkflow;
    return deps
      .delegateStep(ws, {
        from: task.from,
        to,
        title: `Test or work wrong? ${task.title}`.slice(0, 200),
        brief: judgeBrief(task, files),
        scope: files.join(', ').slice(0, 2000),
        acceptanceCriteria: 'It is said which side is wrong, and a wrong test is corrected.',
        verifyCommand: wf && (await planCommand(ws, wf)),
        planStepId: task.planStepId,
        judges: task.id,
        worktree: true,
        origin: task.origin,
      })
      .then(
        () => 'waiting',
        (err: Error) => {
          console.warn('[chat] judge tests:', err.message);
          return '';
        }
      );
  }

  /** The Lead sent finished work back: the plan runs again until that is repaired. */
  async function reopenPlan(ws: Workspace, o: TaskOrigin, stepId: string): Promise<void> {
    const card = await planCard(ws, o);
    if (card?.leadWorkflow?.stage !== 'verifying') return;
    const updated = await updateMessage(ws.id, o.channel, card.id, (m) => {
      const wf = m.leadWorkflow;
      if (wf?.stage !== 'verifying') return m;
      const tasks = wf.tasks?.map((t) => (t.id === stepId ? { ...t, status: 'pending' as const } : t));
      return { ...m, leadWorkflow: { ...wf, stage: 'goal' as const, unproven: undefined, tasks } };
    });
    deps.broadcast(ws, updated);
  }

  /** The Lead has judged the finished work and told the user: that closes it. */
  async function closeJudged(ws: Workspace, agentId: string, msg: ChatMessage): Promise<void> {
    if (!msg.thread) return;
    const o = { workspace: ws.id, channel: msg.channel, thread: msg.thread };
    const card = await planCard(ws, o);
    if (card?.leadWorkflow?.stage !== 'verifying' || card.author.id !== agentId || card.id === msg.id) return;
    if ((await listTasks()).some((t) => inThread(t, o) && t.planStepId && !TERMINAL.has(t.state))) return;
    const updated = await updateMessage(ws.id, o.channel, card.id, (m) =>
      m.leadWorkflow?.stage === 'verifying'
        ? { ...m, leadWorkflow: { ...m.leadWorkflow, stage: 'completed' as const, editedAt: now() } }
        : m
    );
    captureWeeklyQuota(ws, updated, 'completed');
    deps.broadcast(ws, updated);
    await postRecap(ws, o);
  }

  /** A system line in a thread, for what the user must know or decide. */
  async function tellThread(ws: Workspace, o: { channel: string; thread: string }, said: Said): Promise<void> {
    const msgs = await readThread(ws.id, o.channel, o.thread).catch(() => [] as ChatMessage[]);
    const text = inWords(said, speaksIndonesian(msgs));
    const note = await appendMessage(ws, {
      channel: o.channel,
      thread: o.thread,
      author: { kind: 'system', id: 'conclavehub', name: 'ConclaveHub' },
      text: ONE_LINE(text, MAX_MESSAGE_CHARS),
    }).catch(() => undefined);
    if (note) deps.broadcast(ws, note);
  }

  /** For what is tried again every minute: said once, and again only after the user wrote something. */
  async function tellThreadOnce(ws: Workspace, o: { channel: string; thread: string }, said: Said): Promise<void> {
    const msgs = await readThread(ws.id, o.channel, o.thread).catch(() => [] as ChatMessage[]);
    const text = ONE_LINE(inWords(said, speaksIndonesian(msgs)), MAX_MESSAGE_CHARS);
    const heard = Math.max(0, ...msgs.filter((m) => m.author.kind === 'human').map((m) => m.ts));
    if (!msgs.some((m) => m.author.kind === 'system' && m.ts > heard && m.text === text)) await tellThread(ws, o, said);
  }

  const planCommand = async (ws: Workspace, wf: LeadWorkflow) =>
    wf.plan?.verify?.trim() || (await detectTestCommand(ws.caseName));

  /** The tools a plan of this project can name in `checks`; undefined when the project brings its own check. */
  const planTools = async (ws: Workspace, wf: LeadWorkflow) =>
    !ws.caseName || (await resolveVerifyRecipe(ws.caseName))
      ? undefined
      : toolList(await resolveCasePath(ws.caseName), await planCommand(ws, wf));

  async function toolsToPick(ws: Workspace, wf: LeadWorkflow): Promise<string> {
    const text = (await planTools(ws, wf).catch(() => undefined))?.text;
    return text ? `\nPick the checks of every sub-point from these tools, a test tool always among them:\n${text}` : '';
  }

  /** Refuses a checklist the server cannot run, with every fault at once; else keeps the tools it picked. */
  async function checkPlan(ws: Workspace, leadId: string, wf: LeadWorkflow): Promise<void> {
    if (!wf.plan) return;
    // Alone there is nobody to hand steps to, and nothing to wait for.
    if (ws.agents.length < 2) return;
    const faults: string[] = [];
    const steps = await Promise.all(
      wf.plan.steps.map(async (s) => {
        const [worker] = s.worker ? await memberIds(ws, [s.worker]) : [];
        if (s.worker && (!worker || worker === leadId))
          faults.push(`"${s.title}": ${s.worker} is no worker of this workspace`);
        return { ...s, worker: worker ?? s.worker };
      })
    );
    const tools = await planTools(ws, wf);
    const { none } = await testWriter(ws.agents, leadId);
    faults.push(...planFaults(steps, { tools: tools?.kinds ?? new Map(), noCode: none }));
    if (faults.length) {
      recordSopViolation({
        code: 'WRONG_STAGE',
        workspaceId: ws.id,
        agentId: leadId,
        stage: 'plan',
        detail: faults.join('; ').slice(0, 500),
      });
      throw new AgentStoreError(
        `[PLAN_INVALID] The checklist cannot run like this:\n${faults.map((f) => `- ${f}`).join('\n')}\n` +
          (tools?.text ? `Tools for checks:\n${tools.text}\n` : '') +
          'Correct all of it and call lead_propose_plan again.',
        'invalid'
      );
    }
    const picked = steps.flatMap((s) => s.checks ?? []);
    if (tools && picked.length) saveChoice(ws.caseName!, picked, leadId, await planCommand(ws, wf));
  }

  /**
   * The tests of a proposed checklist are written before the user approves it: by the reviewer, else the Lead. Without
   * a step that can be tested there is nothing to wait for. `correction` = what the user wants changed in them.
   */
  async function writeTests(
    ws: Workspace,
    leadId: string,
    msg: ChatMessage,
    correction?: string
  ): Promise<ChatMessage> {
    const wf = msg.leadWorkflow!;
    const steps = wf.plan?.steps ?? [];
    const thread = msg.thread ?? msg.id;
    const { id: to, none } = await testWriter(ws.agents, leadId);
    const testSteps: Record<string, string> = {};
    for (const [i, s] of steps.entries()) {
      const [worker] = s.worker ? await memberIds(ws, [s.worker]) : [];
      if (worker && worker !== leadId && !none.has(worker)) testSteps[numberOf(steps, i)] = `step-${i + 1}`;
    }
    const old = wf.testing?.task ? await getTask(wf.testing.task) : undefined;
    if (old && !TERMINAL.has(old.state)) await deps.cancelTask?.(old.id).catch(() => {});
    // A changed checklist needs new tests; those of the old one must not judge it.
    if (!correction) clearTests(thread);
    const by = to ? await agentName(to) : undefined;
    let testing: LeadWorkflow['testing'];
    let canTest = ws.agents.length > 1 && !!ws.caseName && !!(await repositoryOfCase(ws.caseName));
    const here = !ws.host || ws.host === 'local';
    if (
      deps.delegateStep &&
      to &&
      here &&
      ws.agents.length > 1 &&
      ws.caseName &&
      !canTest &&
      Object.keys(testSteps).length
    )
      try {
        await startRepository(await resolveCasePath(ws.caseName));
        canTest = !!(await repositoryOfCase(ws.caseName));
      } catch (err) {
        await tellThread(
          ws,
          { channel: msg.channel, thread },
          {
            en:
              `${(err as Error).message} So no tests are written first, and the agents work straight in your files. To get ` +
              'both, run "git init" there, commit your files once, then ask for a change to the checklist here.',
            id:
              `Tes tidak ditulis dulu, dan agent bekerja langsung di file kamu, karena folder proyek ini belum siap: ${(err as Error).message} ` +
              'Supaya bisa, jalankan "git init" di sana, commit file kamu sekali, lalu minta perubahan checklist di sini.',
          }
        );
      }
    if (deps.delegateStep && to && canTest && Object.keys(testSteps).length) {
      const points = steps
        .map((s, i) => {
          const no = numberOf(steps, i);
          const hold = testSteps[no]
            ? 'Must hold'
            : 'No tests for this number; it is judged by reading. What it looks at';
          return `${no} ${s.title}${s.detail ? `: ${s.detail}` : ''}\n   ${hold}: ${s.tests}`;
        })
        .join('\n');
      testing = await deps
        .delegateStep(ws, {
          from: leadId,
          to,
          title: `${correction ? 'Correct' : 'Write'} the tests for "${wf.title}"`.slice(0, 200),
          brief: planTestsBrief(points, await userBrief(ws, msg.channel, thread), correction),
          verifyCommand: await planCommand(ws, wf),
          testsFor: 'plan',
          testSteps,
          drills: true,
          worktree: true,
          origin: { workspace: ws.id, channel: msg.channel, thread },
        })
        .then(
          (task) => ({
            status: 'writing' as const,
            task,
            by,
            ...(correction && wf.testing?.tests ? { tests: wf.testing.tests } : {}),
          }),
          (err: Error) => ({ status: 'failed' as const, by, why: err.message.slice(0, 500) })
        );
    }
    const updated = await updateMessage(ws.id, msg.channel, msg.id, (m) =>
      m.leadWorkflow ? { ...m, leadWorkflow: { ...m.leadWorkflow, testing } } : m
    );
    deps.broadcast(ws, updated);
    return updated;
  }

  const byServer = { id: 'conclavehub', name: 'ConclaveHub' };

  /** A checklist was proposed: its tests come first, then the user approves both (or auto-approve does). */
  async function planProposed(ws: Workspace, leadId: string, msg: ChatMessage): Promise<ChatMessage> {
    const updated = await writeTests(ws, leadId, msg);
    if (updated.leadWorkflow?.testing || !updated.leadWorkflow?.autoApprove) return updated;
    return service.respondLeadWorkflow(ws, byServer, { channel: msg.channel, messageId: msg.id, action: 'approve' });
  }

  /** The task that wrote a checklist's tests has ended: the user may approve now, or hears why there are none. */
  async function testsWritten(ws: Workspace, task: Task): Promise<void> {
    const o = task.origin!;
    const msgs = await readThread(ws.id, o.channel, o.thread).catch(() => [] as ChatMessage[]);
    const msg = msgs.find((m) => !m.deleted && m.leadWorkflow?.testing?.task === task.id);
    if (msg?.leadWorkflow?.stage !== 'plan') return;
    const ok = task.state === 'done';
    const updated = await updateMessage(ws.id, o.channel, msg.id, (m) => {
      const wf = m.leadWorkflow;
      if (wf?.testing?.task !== task.id) return m;
      const testing = {
        ...wf.testing,
        status: ok ? ('ready' as const) : ('failed' as const),
        ...(ok
          ? {
              // A correction leaves out what it did not touch: that reads as before.
              tests: (task.result?.test_files ?? []).map((g) => ({
                ...g,
                expects: correctedExpects(wf.testing!.tests?.find((o) => o.step === g.step)?.expects ?? [], g.expects),
              })),
              why: undefined,
            }
          : { why: ONE_LINE(task.result?.summary ?? task.reason ?? 'no reason given', 500) }),
      };
      return { ...m, leadWorkflow: { ...wf, testing } };
    });
    deps.broadcast(ws, updated);
    if (ok && updated.leadWorkflow?.autoApprove)
      await service.respondLeadWorkflow(ws, byServer, { channel: o.channel, messageId: msg.id, action: 'approve' });
  }

  /**
   * An approved plan starts by itself: each step goes to its worker and waits for the numbers it names. Steps the
   * server cannot hand out (no known worker, a refusal) are left to the Lead.
   */
  async function startPlan(ws: Workspace, leadId: string, msg: ChatMessage, opening: string): Promise<void> {
    const wf = msg.leadWorkflow!;
    const thread = msg.thread ?? msg.id;
    const tasks = wf.tasks ?? [];
    const steps = wf.plan?.steps ?? [];
    const line = (t: { id: string; label: string }) => `- [${t.id}] ${t.label}`;
    const handed = new Map<number, string>();
    let why = '';
    if (deps.delegateStep && steps.length === tasks.length) {
      const verifyCommand = await planCommand(ws, wf);
      const asked = await userBrief(ws, msg.channel, thread);
      const { none } = await testWriter(ws.agents, leadId);
      for (const i of inOrder(steps)) {
        const step = steps[i];
        const [to] = step.worker ? await memberIds(ws, [step.worker]) : [];
        const waits = waitsOf(steps, i);
        try {
          if (!to || to === leadId) throw new Error(`step "${tasks[i].id}" names no worker of this workspace`);
          if (waits.some((j) => !handed.has(j))) continue;
          const what = step.detail?.trim() || step.title;
          handed.set(
            i,
            await deps.delegateStep(ws, {
              from: leadId,
              to,
              title: step.title.slice(0, 200),
              brief:
                `${what}\n\n` +
                (step.tests ? `What must hold: ${step.tests}\n\n` : '') +
                `This is ${numberOf(steps, i)} of "${wf.title}". Do only this one:\n${tasks.map(line).join('\n')}` +
                (asked ? `\n\n${asked}` : '') +
                (i > 0 && i === steps.length - 1 ? `\n\n${ACCEPTANCE_CHECK}` : ''),
              scope: step.files?.length ? `${what}\nFiles: ${step.files.join(', ')}`.slice(0, 2000) : what,
              acceptanceCriteria: `${what}. ${step.tests ? `Tested: ${step.tests}. ` : ''}The project's own tests still pass.`,
              verifyCommand,
              testsExpected: none.has(to) ? undefined : step.tests,
              checks: step.checks,
              planStepId: tasks[i].id,
              dependsOn: waits.map((j) => handed.get(j)!),
              worktree: true,
              origin: { workspace: ws.id, channel: msg.channel, thread },
            })
          );
        } catch (err) {
          why ||= `ConclaveHub could not hand out the steps below: ${(err as Error).message}. `;
        }
      }
    }
    const left = tasks.filter((_, i) => !handed.has(i));
    if (!left.length) return;
    void enqueue(
      ws,
      leadId,
      `${opening} "${wf.title}" in #${msg.channel} (thread "${thread}", message_id "${msg.id}"). The plan is now locked as a read-only todo checklist:\n` +
        `${left.map(line).join('\n')}\n\n` +
        `${why}Call delegate_task now for each step whose dependencies are met (plan_step_id = the id in brackets). Steps are crossed off for you when their tasks finish.`,
      msg
    );
  }

  const closing = new Set<string>();
  /**
   * The server keeps the checklist: a step is done once all its tasks are (each passed its check or was accepted),
   * and after the last step the final gate runs by itself. Then the Lead judges the whole, for the first time since the plan.
   */
  async function crossOffStep(ws: Workspace, o: TaskOrigin, stepId: string): Promise<void> {
    const msgs = await readThread(ws.id, o.channel, o.thread).catch(() => [] as ChatMessage[]);
    const msg = [...msgs].reverse().find((m) => !m.deleted && m.leadWorkflow);
    if (!msg || msg.leadWorkflow?.stage !== 'goal') return;
    const all = (await listTasks()).filter((t) => t.planStepId && inThread(t, o) && t.state !== 'cancelled');
    const tasks = all.filter((t) => t.planStepId === stepId);
    // Newest first: a step redone after a failure counts by its newest task.
    if (tasks[0]?.state !== 'done' || tasks.some((t) => !TERMINAL.has(t.state))) return;
    const updated = await updateMessage(ws.id, o.channel, msg.id, (m) => {
      const wf = m.leadWorkflow;
      if (!wf?.tasks || wf.stage !== 'goal') return m;
      const next = wf.tasks.map((t) => (t.id === stepId ? { ...t, status: 'done' as const } : t));
      return { ...m, leadWorkflow: { ...wf, tasks: next, editedAt: now(), editedBy: 'ConclaveHub' } };
    });
    deps.broadcast(ws, updated);
    const wf = updated.leadWorkflow;
    if (!wf?.tasks?.length || wf.tasks.some((t) => t.status !== 'done')) return;
    // A step that was done already can still be under repair: the check comes when that has ended.
    if (all.some((t) => !TERMINAL.has(t.state))) return;
    if (closing.has(msg.id) || msg.author.kind !== 'agent') return;
    closing.add(msg.id);
    const leadId = msg.author.id;
    const at = `channel "${o.channel}", thread "${o.thread}"`;
    try {
      const closed = await service.editAgentMessage(
        ws,
        { id: leadId, name: msg.author.name },
        { channel: o.channel, messageId: msg.id, completeWorkflow: true, judge: ws.agents.length > 1 }
      );
      const done = closed.leadWorkflow;
      const gaps = done?.unproven ?? [];
      const notProven = gaps.length ? `\nNot proven, say so plainly:\n${gaps.map((g) => `- ${g}`).join('\n')}` : '';
      const message =
        `one message with post_message (${at}), under 150 words, in their language: what they have now, how to use it, ` +
        'and anything left out or not working. Start no new work: offer it.';
      if (done?.stage !== 'verifying') {
        void enqueue(
          ws,
          leadId,
          `[ConclaveHub] "${wf.title}" passed the final check and is closed. Tell the user in ${message}${notProven}`,
          updated
        );
        return;
      }
      const from = readStored<{ head?: string }>('workflow-dirty-baseline', msg.id)?.head;
      const changed = ((ws.caseName && (await projectSince(ws.caseName, from))?.changed) || []).filter(
        (l) => !TEST_CODE.test(l.split('\t').at(-1)!)
      );
      const last = (done.finalChecks ?? 1) >= FINAL_CHECKS;
      const { id: tester } = await testWriter(ws.agents, leadId);
      const said = all.find((t) => t.state === 'done' && !t.judges && t.to === tester)?.result?.summary.slice(0, 1500);
      const found = all.flatMap((t) => (t.state === 'done' && t.result?.needs_fix) || []);
      void enqueue(
        ws,
        leadId,
        `[ConclaveHub] Every step of "${wf.title}" is done and all its tests pass. Now judge the finished work; ` +
          (last ? 'this is the second and last time.\n' : 'you see it for the first time.\n') +
          (changed.length
            ? `Changed since the start (A new, M changed, D gone):\n${changed.slice(0, 40).join('\n')}\n`
            : '') +
          (found.length
            ? `The tester still found this; decide what matters:\n${found.map((f) => `- ${f}`).join('\n')}\n`
            : '') +
          (said ? `What the tester reports:\n${said}\n` : '') +
          'Go through what the user asked for, point by point: is it there, is it right, can one get around a rule? Not style. ' +
          `Read no tests and not everything, that costs more than building it: only code that decides about money, lost data or a rule${last ? ', what was repaired,' : ''} ` +
          `or where the report leaves a doubt. You have ${linesToJudge(done.finalChecks)} lines in all, by the terminal only: end every command in | head -N ` +
          `(or sed -n A,Bp on one file), the Ns count${from ? `; the start was ${from.slice(0, 12)}` : ''}.\n` +
          `Good: tell the user in ${message} That closes the work.\n` +
          (last
            ? 'Not good: tell them the same way, and say plainly what is still not right. It is not sent back again.'
            : 'Not good: write nothing to the user. One delegate_task for each worker with all its faults (plan_step_id of the step), in one to three ' +
              'short sentences each: where it is wrong and how to solve it. You see it once more after that.') +
          notProven,
        updated
      );
    } catch (err) {
      const reason = (err as Error).message;
      const step = await lastCodeStep(ws, leadId, wf);
      // A worker has a try at red tests first; the Lead is asked only when that did not help.
      if (!wf.repaired && step >= 0 && reason.startsWith('[MAIN_VERIFY_FAILED]') && deps.delegateStep) {
        const next = await updateMessage(ws.id, o.channel, msg.id, (m) =>
          m.leadWorkflow ? { ...m, leadWorkflow: { ...m.leadWorkflow, repaired: true } } : m
        );
        deps.broadcast(ws, next);
        const handed = await handToStep(
          ws,
          leadId,
          wf,
          step,
          o,
          `Repair: the final check of "${wf.title}"`,
          `All steps are merged, but the check of the whole project is red:\n${reason.slice(0, 6000)}\nFind the cause in the code and repair it, whoever wrote it. ` +
            'You cannot change the tests: when one is wrong, report "blocked" and say which and why.'
        ).catch((e: Error) => console.warn('[chat] final repair:', e.message));
        if (handed) {
          await tellThread(ws, o, {
            en: 'All steps are done, but the check of the whole is not green yet. A worker is repairing it; you need to do nothing.',
            id: 'Semua langkah sudah selesai, tapi pemeriksaan akhirnya belum lulus. Worker sedang memperbaikinya; kamu tidak perlu melakukan apa-apa.',
          });
          return;
        }
      }
      const lead = await agentName(leadId);
      await tellThread(ws, o, {
        en: `All steps are done, but the check of the whole is not green yet. ${lead} looks for the cause and has it repaired; you need to do nothing.`,
        id: `Semua langkah sudah selesai, tapi pemeriksaan akhirnya belum lulus. ${lead} sedang mencari sebabnya dan menyuruh memperbaikinya; kamu tidak perlu melakukan apa-apa.`,
      });
      void enqueue(
        ws,
        leadId,
        `[ConclaveHub] Every step of "${wf.title}" is done, but the final check did not pass: ${reason}\n` +
          'Read until you know where it is wrong and how to solve it, then give a worker just that, in one to three short sentences, with ' +
          'delegate_task (plan_step_id of the step it belongs to). You only point: write and try no fix, also not in a copy; the worker does. ' +
          'The final check runs again by itself when that is done.',
        updated
      );
    } finally {
      closing.delete(msg.id);
    }
  }

  async function recipients(ws: Workspace, msg: ChatMessage): Promise<{ agents: string[]; worker?: Task }> {
    if (msg.channel.startsWith('dm-')) return { agents: [msg.channel.slice(3)] };
    // Read-only channels are announcements: agents read them, nobody is woken to answer.
    if (ws.channels.find((c) => c.id === msg.channel)?.readOnly) return { agents: [] };
    const named = await Promise.all(ws.agents.map(async (id) => ({ id, name: (await getAgent(id))?.name ?? id })));
    const mentioned = parseMentions(msg.text, named, ws.lead);
    // @channel / @here / @all are for people: with no agent named, no agent answers (thread or not).
    if (!mentioned.length && hasBroadMention(msg.text)) return { agents: [] };
    // During a discussion the engine decides who speaks: the user's reply goes into the next turn's prompt.
    if (msg.thread && discussions.has(discussionKey({ workspace: ws.id, channel: msg.channel, thread: msg.thread })))
      return { agents: [] };
    if (msg.thread) {
      const thread = await readThread(ws.id, msg.channel, msg.thread).catch(() => [] as ChatMessage[]);
      const spoke = thread.filter((m) => m.author.kind === 'agent').map((m) => m.author.id);
      const root = thread[0];
      const task = root?.taskId ? await getTask(root.taskId) : undefined;
      if (task?.origin && deps.threadBudgetReached?.(task.origin)) return { agents: [] };
      const agents = [...new Set([...mentioned, ...spoke])].filter((a) => ws.agents.includes(a));
      // A live task's worker hears the reply in its own session; its chat session is not woken too.
      if (task?.workerSessionId && deps.alive(task.workerSessionId))
        return { agents: agents.filter((a) => a !== task.to), worker: task };
      return { agents };
    }
    return { agents: mentioned };
  }

  const service = {
    /** Meeting turns ride the agent's chat session and queue (no thread: tasks they make have no origin). */
    deliver: (ws: Workspace, agentId: string, prompt: string) => queued(ws, agentId, prompt),

    /** The user's message. Stored and broadcast before delivery starts; delivery runs in the background. */
    async postHuman(
      ws: Workspace,
      input: {
        channel: string;
        thread?: string;
        text: string;
        files?: ChatMessage['files'];
        priority?: ChatMessage['priority'];
        requestAck?: boolean;
        oneAgent?: boolean;
      },
      author: ChatAuthor,
      /** wake: false stores and shows the message but hands it to no agent (a member without that right). */
      opts: { wake?: boolean } = {}
    ): Promise<ChatMessage> {
      setTypingState(
        ws,
        { id: author.id, name: author.name, kind: 'human' },
        { channel: input.channel, thread: input.thread },
        false
      );
      const draft = await appendMessage(ws, { ...input, author });
      deps.broadcast(ws, draft);
      // Between two people: no webhook, no agent, no worker, no token budget.
      if (isPeopleDm(draft.channel)) return draft;
      // Pro: outgoing webhooks. A bot's own message never triggers one (no loops).
      if (!author.bot && !draft.channel.startsWith('dm-')) onHumanMessage(ws, draft);
      const limited = deps.threadBudgetReached?.({
        workspace: ws.id,
        channel: draft.channel,
        thread: draft.thread ?? draft.id,
      });
      const to =
        opts.wake === false || limited ? { agents: [] as string[], worker: undefined } : await recipients(ws, draft);
      const { worker } = to;
      // A reply in the thread answers the question an agent asked there, as the dialog does.
      const answered = author.bot ? [] : await answerOpenQuestions(ws, draft, to.agents);
      const agents = to.agents.filter((a) => !answered.includes(a));
      if (worker?.workerSessionId && (!worker.origin || !deps.threadBudgetReached?.(worker.origin)))
        void toWorker(
          ws,
          worker,
          `[ConclaveHub] ${author.name} (the user) replied in the thread of your task "${worker.title}":\n\n` +
            `${draft.text}\n\nFold it in if it changes your plan, and acknowledge it in a line with post_message ` +
            `(channel "agent-chat", thread "${draft.thread}"). Then keep working.`
        ).catch(() => undefined);
      // An agent busy on a task hears the message in that task's session now, and in its chat session after.
      const threadMsgs =
        draft.thread && ws.lead && agents.includes(ws.lead)
          ? await readThread(ws.id, draft.channel, draft.thread).catch(() => [])
          : [];
      const threadWorkflow = [...threadMsgs].reverse().find((m) => !m.deleted && m.leadWorkflow)?.leadWorkflow;
      const oneAgent = !!(draft.oneAgent || threadMsgs[0]?.oneAgent);
      const busy = await busyOn(ws, agents);
      const where = draft.channel.startsWith('dm-') ? 'your DM' : `#${draft.channel}`;
      for (const [a, t] of busy) {
        if (t.origin && deps.threadBudgetReached?.(t.origin)) continue;
        void toWorker(
          ws,
          t,
          `[ConclaveHub] While you work on task "${t.title}", ${author.name} (the user) wrote to you in ${where}:\n\n` +
            `${draft.text}\n\nIf it changes this task, fold it in now. Either way, answer them right away in a ` +
            `line or two with post_message (channel "${draft.channel}", thread "${draft.thread ?? draft.id}"), ` +
            'with the answer if you can give it now, else that you noted it and when you will get to it. You get it ' +
            'again once this task ends.'
        ).catch(() => undefined);
        const key = `${ws.id}:${a}`;
        const freeAgent = !!(await deps.isFreeTier?.(ws, a, sessions.get(key)?.id));
        setDeferred(key, [
          ...deferredOf(key).slice(-19),
          {
            taskId: t.id,
            prompt: deliveryPrompt(ws, draft, author.name, {
              freeTier: freeAgent,
              isLead: ws.lead === a,
              workflow: threadWorkflow,
              oneAgent,
            }),
            msg: draft,
          },
        ]);
      }
      for (const a of agents) {
        if (busy.has(a)) continue;
        const freeAgent = !!(await deps.isFreeTier?.(ws, a, sessions.get(`${ws.id}:${a}`)?.id));
        const recalled = await recallRelevantContext(a, draft.text, { caseName: ws.caseName, limit: 3 }).catch(
          () => [] as string[]
        );
        void enqueue(
          ws,
          a,
          deliveryPrompt(ws, draft, author.name, {
            freeTier: freeAgent,
            recalled,
            isLead: ws.lead === a,
            workflow: threadWorkflow,
            oneAgent,
          }),
          draft
        );
      }
      return { ...draft, to: to.agents };
    },

    /** An agent's post. Never delivered. */
    async postAgent(
      ws: Workspace,
      agent: { id: string; name: string; sessionId?: string },
      input: {
        channel: string;
        thread?: string;
        text: string;
        discussionTurn?: string;
        files?: ChatMessage['files'];
        leadWorkflow?: LeadWorkflow;
      }
    ): Promise<ChatMessage> {
      if (!ws.agents.includes(agent.id)) throw new Error('not in workspace');
      if (input.channel.startsWith('dm-') && input.channel !== dmChannel(agent.id))
        throw new Error("another agent's DM");
      const { discussionTurn, ...post } = input;
      // A worker posting in #agent-chat with no thread is answering in its own task's thread.
      if (post.channel === TASK_CHANNEL && !post.thread && agent.sessionId) {
        const own = await taskForWorker(agent.sessionId);
        if (own?.to === agent.id) post.thread = own.id;
      }
      // A worker knows its task id, not the thread's message id: "thread" may name the task.
      if (post.thread && TASK_ID.test(post.thread)) {
        const root = post.channel === TASK_CHANNEL ? await taskThreadRoot(ws.id, post.thread) : undefined;
        if (!root) throw new AgentStoreError(`No #agent-chat thread for task ${post.thread}`, 'not_found');
        post.thread = root.id;
      }
      const author = { kind: 'agent' as const, id: agent.id, name: agent.name };
      const key = post.thread && discussionKey({ workspace: ws.id, channel: post.channel, thread: post.thread });
      const d = key ? discussions.get(key) : undefined;
      if (discussionTurn) {
        if (!key || !d || d.current !== agent.id || discussionTurn !== discussionTurnId(d) || summaryWrites.has(key))
          throw new AgentStoreError('This discussion turn is no longer accepting replies', 'conflict');
        if (!post.text.trim()) throw new AgentStoreError('Empty message', 'invalid');
        const session = getSession(`${ws.id}:${agent.id}`);
        if (session && session.id === agent.sessionId) session.sawWork = true;
        if (d.phase === 'turns') {
          if (planningLinks.has(key)) {
            const check = validateDiscussionReply(d.round, post.text);
            if (!check.ok) {
              recordSopViolation({
                code: 'WRONG_STAGE',
                workspaceId: ws.id,
                agentId: agent.id,
                stage: 'thinking',
                detail: check.reason,
              });
              throw new AgentStoreError(check.reason, 'invalid');
            }
          }
          const ts = now();
          const msg = { ...post, author, text: redactSecrets(post.text), ts, id: newMessageId(ts) };
          let cur = d;
          if (d.adaptive) {
            const absent = await Promise.all(
              ws.agents
                .filter((id) => !d.participants.includes(id))
                .map(async (id) => ({ id, name: await agentName(id) }))
            );
            if (discussions.get(key) !== d)
              throw new AgentStoreError('This discussion turn is no longer accepting replies', 'conflict');
            cur = addParticipants(d, neededAgents(post.text, absent));
          }
          const turns = transcripts.get(key) ?? [];
          turns.push(msg);
          transcripts.set(key, turns);
          void runTurn(ws, nextTurn(cur, ts, { passed: isPassReply(post.text), text: post.text }));
          // Team planning is there to be followed; a Discuss in another channel shows its summary only.
          if (post.channel !== DISCUSSION_CHANNEL) return msg;
          const shown = await appendMessage(ws, { ...post, author, text: msg.text });
          deps.broadcast(ws, shown);
          return shown;
        }
        const heading = '**Discussion summary**\n\n';
        const pending = (async () => {
          try {
            const msg = await appendMessage(ws, {
              ...post,
              author,
              discussionSummary: true,
              text: heading + post.text.slice(0, MAX_MESSAGE_CHARS - heading.length),
            });
            deps.broadcast(ws, msg);
            await runTurn(ws, nextTurn(d, now()));
            return msg;
          } catch (err) {
            await runTurn(ws, endDiscussion(d, 'no_summary'));
            throw err;
          }
        })();
        summaryWrites.set(key, pending);
        try {
          return await pending;
        } finally {
          summaryWrites.delete(key);
        }
      }
      if (d?.participants.includes(agent.id) || chatTurnOrigin(agent.sessionId)?.discussionTurn)
        throw new AgentStoreError('Use the discussion_turn ID from your Discuss prompt', 'conflict');
      // Phase D: Prevent postAgent from bypassing FSM guards in editAgentMessage
      if (post.leadWorkflow) {
        const st = post.leadWorkflow.stage;
        const quick =
          st === 'goal' &&
          post.leadWorkflow.workflowMode === 'fast' &&
          post.leadWorkflow.tasks?.length === 1 &&
          agent.id === ws.lead;
        if (!quick && (st === 'goal' || st === 'verifying' || st === 'completed')) {
          recordSopViolation({
            code: 'WRONG_STAGE',
            workspaceId: ws.id,
            agentId: agent.id,
            stage: st,
            detail: `Attempted postAgent with direct stage="${st}"`,
          });
          throw new AgentStoreError(
            `[WRONG_STAGE] Cannot create a new workflow directly in stage "${st}". Start with lead_clarify or lead_propose_plan.`,
            'conflict'
          );
        }
        const oneAgent =
          !!post.thread && !!(await readThread(ws.id, post.channel, post.thread).catch(() => []))[0]?.oneAgent;
        if (oneAgent && !quick)
          throw new AgentStoreError(
            `[ONE_AGENT] The user wants one agent to do this, not a team with a plan. Call lead_quick_task (channel "${post.channel}", thread "${post.thread}") with the whole request, whatever its size. What the user left open, that agent decides and says so in its result.`,
            'conflict'
          );
        // The first thing built decides what the product is: that is the user's call, however small it looks.
        if (quick && !oneAgent && ws.agents.length >= 2 && (await isNewProject(ws.caseName))) {
          recordSopViolation({
            code: 'WRONG_STAGE',
            workspaceId: ws.id,
            agentId: agent.id,
            stage: 'intake',
            detail: 'Quick task in a project with nothing built yet',
          });
          throw new AgentStoreError(
            `[NEW_PROJECT] Nothing is built here yet, so this is not a small change. Call lead_clarify (channel "${post.channel}", thread "${post.thread ?? ''}") and ask what you would otherwise decide for the user: who uses it, which features first, how it looks, where data is kept.`,
            'conflict'
          );
        }
        if (post.thread) {
          const existingMsgs = await readThread(ws.id, post.channel, post.thread).catch(() => []);
          const existingWfMsg = [...existingMsgs].reverse().find((m) => !m.deleted && Boolean(m.leadWorkflow));
          if (existingWfMsg?.leadWorkflow && existingWfMsg.leadWorkflow.stage !== 'completed') {
            recordSopViolation({
              code: 'WRONG_STAGE',
              workspaceId: ws.id,
              agentId: agent.id,
              stage: existingWfMsg.leadWorkflow.stage,
              detail: `Duplicate leadWorkflow post in thread ${post.thread}`,
            });
            throw new AgentStoreError(
              `[WORKFLOW_ALREADY_EXISTS] Thread already has an active Lead workflow (message_id="${existingWfMsg.id}", stage="${existingWfMsg.leadWorkflow.stage}"). Update it in place with edit_message / lead_propose_plan(message_id="${existingWfMsg.id}").`,
              'conflict'
            );
          }
        }
      }
      if (post.leadWorkflow?.stage === 'plan') await checkPlan(ws, agent.id, post.leadWorkflow);
      // Small models repeat themselves although they were told not to: the user reads the answer once.
      const again = `${ws.id}:${agent.id}:${post.thread}`;
      const repeated = heardAgain.get(again)?.find((m) => !post.files?.length && saysTheSame(post.text, m.text));
      heardAgain.delete(again);
      if (repeated && !post.leadWorkflow) return repeated;
      let msg = await appendMessage(ws, { ...post, author });
      if (post.leadWorkflow?.stage === 'goal') await rememberDirty(ws, msg.id);
      if (post.leadWorkflow) {
        const at = { channel: msg.channel, thread: msg.thread ?? msg.id };
        void deps
          .checkTeam?.(ws)
          .then(async (mend) => {
            for (const text of mend) await tellThread(ws, at, text);
          })
          .catch((e) => console.warn('[chat] model check:', e));
      }
      setTypingState(
        ws,
        { id: agent.id, name: agent.name, kind: 'agent' },
        { channel: msg.channel, thread: msg.thread },
        false
      );
      deps.broadcast(ws, msg);
      if (post.leadWorkflow?.stage === 'plan') msg = await planProposed(ws, agent.id, msg);
      await afterAgentPost(ws, agent, msg).catch((e) => console.warn('[chat] task thread relay:', e));
      await closeJudged(ws, agent.id, msg).catch((e) => console.warn('[chat] close plan:', e));
      return msg;
    },

    /** An agent edits its own message (text and/or Lead Workflow checklist items). */
    async editAgentMessage(
      ws: Workspace,
      agent: { id: string; name: string },
      input: {
        channel: string;
        messageId: string;
        text?: string;
        leadWorkflow?: LeadWorkflow;
        completeWorkflow?: boolean;
        /** With completeWorkflow: all checks run, and the Lead's own look at the result comes before the end. */
        judge?: boolean;
        startResearch?: boolean;
        checklistDone?: string[];
        checklistUndone?: string[];
      }
    ): Promise<ChatMessage> {
      if (!ws.agents.includes(agent.id))
        throw new AgentStoreError('You are not a member of this workspace', 'forbidden');
      const ts = now();
      const completing = input.leadWorkflow?.stage === 'completed' || input.completeWorkflow === true;
      const needsTasks = Boolean(input.checklistDone?.length) || completing;
      const allTasks = needsTasks ? await listTasks() : [];
      const wsAgents = input.leadWorkflow?.plan?.steps?.length
        ? (await listAgents().catch(() => [])).filter((a) => ws.agents.includes(a.id))
        : [];

      // Phase D: Validate plan.steps[].worker against workspace agents in strict mode
      if (input.leadWorkflow?.plan?.steps?.length && wsAgents.length > 0) {
        const existingForMode = await findMessage(ws.id, input.channel, input.messageId);
        const effectiveMode = input.leadWorkflow.workflowMode ?? existingForMode?.leadWorkflow?.workflowMode;
        if (effectiveMode === 'strict') {
          for (const step of input.leadWorkflow.plan.steps) {
            const w = step.worker?.trim();
            if (!w) continue;
            const wl = w.toLowerCase();
            const matched = wsAgents.some((a) => a.id.toLowerCase() === wl || a.name.toLowerCase() === wl);
            if (!matched) {
              recordSopViolation({
                code: 'WRONG_STAGE',
                workspaceId: ws.id,
                agentId: agent.id,
                stage: existingForMode?.leadWorkflow?.stage ?? 'plan',
                detail: `Invalid worker "${w}" in plan step "${step.title}"`,
              });
              throw new AgentStoreError(
                `[INVALID_PLAN_WORKER] Unknown worker "${w}" in plan step "${step.title}". Valid workspace agents: ${wsAgents.map((a) => `${a.name} (${a.id})`).join(', ')}.`,
                'invalid'
              );
            }
          }
        }
      }

      // A plan may name a worker nobody asked: that agent gets its say first (once each), whatever the Lead forgot.
      if (input.leadWorkflow?.stage === 'plan' && input.leadWorkflow.plan && ws.agents.length >= 2) {
        const msg = await findMessage(ws.id, input.channel, input.messageId);
        const wf = msg?.leadWorkflow;
        const open = wf?.stage === 'thinking' || wf?.stage === 'researching' || wf?.stage === 'plan';
        if (msg && wf && open && wf.workflowMode === 'strict' && wf.planning?.status === 'done') {
          const asked = new Set([...consulted(wf), agent.id]);
          const workers = await memberIds(
            ws,
            input.leadWorkflow.plan.steps.flatMap((s) => (s.worker ? [s.worker] : []))
          );
          const missing = workers.filter((id) => !asked.has(id));
          if (missing.length) {
            await this.startTeamPlanning(ws, agent, {
              channel: input.channel,
              thread: msg.thread ?? msg.id,
              messageId: msg.id,
              title: wf.title,
              goalContext: `Draft plan:\n${input.leadWorkflow.plan.steps
                .map((s) => `- ${s.worker ? `${s.worker}: ` : ''}${s.title}${s.detail ? ` (${s.detail})` : ''}`)
                .join('\n')}`.slice(0, 6000),
              participants: missing,
            });
            throw new AgentStoreError(
              `[WORKER_NOT_CONSULTED] ${missing.join(', ')} had no say in this plan yet and is being asked now. End your turn; you are woken with the answer, then call lead_propose_plan again.`,
              'conflict'
            );
          }
        }
      }

      // Layer #6 + Phase D: Mandatory Final Integration & QA Gate before marking workflow completed (no checklist bypass)
      let gaps: string[] = [];
      if (completing) {
        const existing = await findMessage(ws.id, input.channel, input.messageId);
        const existingTasks = existing?.leadWorkflow?.tasks ?? [];
        if (existingTasks.some((t) => t.status !== 'done')) {
          recordSopViolation({
            code: 'WRONG_STAGE',
            workspaceId: ws.id,
            agentId: agent.id,
            stage: existing?.leadWorkflow?.stage ?? 'unknown',
            detail: 'Attempted completed while existing checklist tasks are unfinished',
          });
          throw new AgentStoreError(
            `[WRONG_STAGE] currentStage="${existing?.leadWorkflow?.stage ?? 'unknown'}". Cannot mark workflow "completed" while checklist tasks are still unfinished.`,
            'conflict'
          );
        }
        const threadRef = existing?.thread ?? existing?.id ?? input.messageId;
        const threadTasks = allTasks.filter(
          (t) => t.origin?.workspace === ws.id && t.origin?.channel === input.channel && t.origin?.thread === threadRef
        );
        gaps = unproven(threadTasks);
        // Newest first: a failed attempt no longer counts once a newer one finished its step, one that was called off
        // as soon as any did.
        const redone = (t: Task, i: number) =>
          (t.state === 'failed' || t.state === 'cancelled') &&
          threadTasks
            .slice(0, t.state === 'cancelled' ? undefined : i)
            .some((n) => n.planStepId === t.planStepId && n.state === 'done');
        const unfinishedBound = threadTasks.filter(
          (t, i) => Boolean(t.planStepId) && t.state !== 'done' && !redone(t, i)
        );
        if (unfinishedBound.length > 0) {
          const summary = unfinishedBound.map((t) => `${t.id}:${t.state}`).join(', ');
          recordSopViolation({
            code: 'UNVERIFIED_CHECKLIST',
            workspaceId: ws.id,
            agentId: agent.id,
            stage: existing?.leadWorkflow?.stage ?? 'unknown',
            detail: `Completed attempted with unfinished bound tasks (${summary})`,
          });
          throw new AgentStoreError(
            `[UNVERIFIED_CHECKLIST] Cannot complete workflow while bound task(s) are unfinished (${summary}).`,
            'conflict'
          );
        }
        const gate = deps.verifyFinalGate
          ? await deps.verifyFinalGate({ ws, threadTasks })
          : await runFinalIntegrationGate({
              ws,
              threadTasks,
              mergeWorktree: deps.mergeWorktree,
              dirtyBefore: readStored<{ lines: string[] }>('workflow-dirty-baseline', input.messageId)?.lines,
            });
        if (!gate.ok) {
          throw new AgentStoreError(gate.reason, 'conflict');
        }
      }

      if (input.leadWorkflow?.stage === 'plan') await checkPlan(ws, agent.id, input.leadWorkflow);

      let planningToStop: { channel: string; thread: string } | undefined;
      const updated = await updateMessage(ws.id, input.channel, input.messageId, (m) => {
        if (m.deleted) throw new AgentStoreError('Cannot edit a deleted message', 'invalid');
        if (m.author.kind !== 'agent' || m.author.id !== agent.id) {
          throw new AgentStoreError('You can only edit your own messages', 'forbidden');
        }
        let next: ChatMessage = m;
        if (input.text !== undefined) {
          next = editText(next, redactSecrets(input.text), ts);
        }
        const effectiveWorkflowInput: LeadWorkflow | undefined =
          input.leadWorkflow ??
          (input.completeWorkflow && next.leadWorkflow
            ? {
                ...next.leadWorkflow,
                stage: input.judge ? 'verifying' : 'completed',
                ...(input.judge ? { finalChecks: (next.leadWorkflow.finalChecks ?? 0) + 1 } : {}),
              }
            : input.startResearch && next.leadWorkflow
              ? { ...next.leadWorkflow, stage: 'researching', requireCitations: true }
              : undefined);
        if (effectiveWorkflowInput !== undefined) {
          const prevWf = m.leadWorkflow;
          const prevStage = prevWf?.stage;
          const prevMode = effectiveWorkflowInput.workflowMode ?? prevWf?.workflowMode;
          const prevPlanning = prevWf?.planning;
          const autoApprove = effectiveWorkflowInput.autoApprove ?? prevWf?.autoApprove;
          const requireCitations = effectiveWorkflowInput.requireCitations ?? prevWf?.requireCitations;
          const researchNotes = effectiveWorkflowInput.researchNotes ?? prevWf?.researchNotes;
          const nextStage = effectiveWorkflowInput.stage;

          // Layer #1: Strict Server-Side FSM transition guards
          if (
            (prevStage === 'goal' || prevStage === 'verifying' || prevStage === 'completed') &&
            (nextStage === 'clarify' || nextStage === 'researching' || nextStage === 'thinking' || nextStage === 'plan')
          ) {
            recordSopViolation({
              code: 'WRONG_STAGE',
              workspaceId: ws.id,
              agentId: agent.id,
              stage: prevStage,
              detail: `Attempted rollback ${prevStage} -> ${nextStage}`,
            });
            throw new AgentStoreError(
              `[WRONG_STAGE] currentStage="${prevStage}". Cannot revert an approved/locked workflow back to "${nextStage}". allowedTools=["delegate_task","task_status","accept_task","reject_task","edit_message"].`,
              'conflict'
            );
          }
          if (
            (prevStage === 'clarify' || prevStage === 'researching' || prevStage === 'thinking') &&
            effectiveWorkflowInput.stage === 'goal'
          ) {
            recordSopViolation({
              code: 'WRONG_STAGE',
              workspaceId: ws.id,
              agentId: agent.id,
              stage: prevStage,
              detail: `Attempted direct jump ${prevStage} -> goal`,
            });
            throw new AgentStoreError(
              `[WRONG_STAGE] currentStage="${prevStage}". Cannot jump directly to "goal" without proposing a plan and getting approval. allowedTools=["lead_propose_plan"].`,
              'conflict'
            );
          }
          if (
            prevMode === 'strict' &&
            ws.agents.length >= 2 &&
            prevStage === 'thinking' &&
            (effectiveWorkflowInput.stage === 'plan' || nextStage === 'goal')
          ) {
            const planningReady = Boolean(prevPlanning && (prevPlanning.status === 'done' || prevPlanning.round >= 2));
            if (!planningReady) {
              recordSopViolation({
                code: 'PLANNING_REQUIRED',
                workspaceId: ws.id,
                agentId: agent.id,
                stage: prevStage,
                detail: 'Proposed plan before #agent-discussion completed',
              });
              throw new AgentStoreError(
                `[PLANNING_REQUIRED] currentStage="thinking". Team planning in #${DISCUSSION_CHANNEL} must run before proposing a plan in strict mode. allowedTools=["lead_start_team_planning"].`,
                'conflict'
              );
            }
          }

          // Layer #9: Citation Gate when transitioning from researching or when requireCitations is set
          if (
            (effectiveWorkflowInput.stage === 'plan' || nextStage === 'goal') &&
            (prevStage === 'researching' || (prevMode === 'strict' && requireCitations === true)) &&
            (!researchNotes || researchNotes.length === 0)
          ) {
            recordSopViolation({
              code: 'MISSING_RESEARCH_CITATION',
              workspaceId: ws.id,
              agentId: agent.id,
              stage: prevStage,
              detail: 'Proposed plan without researchNotes',
            });
            throw new AgentStoreError(
              '[MISSING_RESEARCH_CITATION] Provide at least one verified source in research_notes (URL, package version, or codebase path) before proposing a plan. allowedTools=["web_search","web_fetch","lead_propose_plan"].',
              'conflict'
            );
          }

          if (prevPlanning?.status === 'running' && (nextStage === 'plan' || nextStage === 'goal')) {
            planningToStop = { channel: prevPlanning.channel, thread: prevPlanning.thread };
          }
          const nextTasks = effectiveWorkflowInput.tasks?.length ? effectiveWorkflowInput.tasks : undefined;
          if (nextStage === 'completed') {
            const checkTasks = nextTasks ?? prevWf?.tasks ?? [];
            if (checkTasks.some((t) => t.status !== 'done')) {
              throw new AgentStoreError(
                `[WRONG_STAGE] currentStage="${prevStage}". Cannot mark workflow "completed" while checklist tasks are still unfinished.`,
                'conflict'
              );
            }
          }
          const preservedPlanning =
            effectiveWorkflowInput.planning ??
            (prevPlanning
              ? {
                  ...prevPlanning,
                  status: nextStage === 'plan' || nextStage === 'goal' ? ('done' as const) : prevPlanning.status,
                }
              : undefined);
          if (prevStage !== nextStage && (nextStage === 'goal' || nextStage === 'completed')) {
            captureWeeklyQuota(ws, m, nextStage);
          }
          next = {
            ...next,
            editedAt: ts,
            leadWorkflow: {
              ...effectiveWorkflowInput,
              stage: nextStage,
              // Only the server says what is not proven.
              unproven: completing && gaps.length ? gaps : undefined,
              // The tests of an earlier version of the checklist go when its new ones are asked for.
              testing: prevWf?.testing,
              ...(prevMode ? { workflowMode: prevMode } : {}),
              ...(requireCitations !== undefined ? { requireCitations } : {}),
              ...(researchNotes?.length ? { researchNotes } : {}),
              ...(nextTasks ? { tasks: nextTasks } : {}),
              // The plan replaces the question card; what the user answered stays the scope of the work.
              ...(!effectiveWorkflowInput.questions && prevWf?.questions
                ? { questions: prevWf.questions, ...(prevWf.answers ? { answers: prevWf.answers } : {}) }
                : {}),
              ...(autoApprove !== undefined ? { autoApprove } : {}),
              ...(preservedPlanning ? { planning: preservedPlanning } : {}),
              editedAt: ts,
              editedBy: agent.name,
            },
          };
        } else if ((input.checklistDone?.length || input.checklistUndone?.length) && next.leadWorkflow?.tasks) {
          // Layer #2: Evidence-locked checklist_done
          if (input.checklistDone?.length) {
            const threadRef = m.thread ?? m.id;
            const threadTasks = allTasks.filter(
              (t) =>
                t.origin?.workspace === ws.id && t.origin?.channel === input.channel && t.origin?.thread === threadRef
            );
            for (const stepId of input.checklistDone) {
              const bound = threadTasks.filter((t) => t.planStepId === stepId);
              if (bound.length > 0 && bound.some((t) => t.state !== 'done')) {
                const summary = bound.map((t) => `${t.id}:${t.state}`).join(', ');
                recordSopViolation({
                  code: 'UNVERIFIED_CHECKLIST',
                  workspaceId: ws.id,
                  agentId: agent.id,
                  stage: next.leadWorkflow.stage,
                  detail: `Step ${stepId} unfinished (${summary})`,
                });
                throw new AgentStoreError(
                  `[UNVERIFIED_CHECKLIST] Step "${stepId}" has unfinished task(s) (${summary}). Wait for completion and call accept_task if in review before checking it off.`,
                  'conflict'
                );
              }
              if (bound.length === 0 && next.leadWorkflow.workflowMode === 'strict') {
                const idxMatch = /^step-(\d+)$/.exec(stepId);
                const stepIdx = idxMatch ? Number(idxMatch[1]) - 1 : -1;
                const planStep = stepIdx >= 0 ? next.leadWorkflow.plan?.steps?.[stepIdx] : undefined;
                const workerRef = planStep?.worker?.trim();
                const isSelf = !workerRef || workerRef === agent.name || workerRef === agent.id;
                if (!isSelf) {
                  recordSopViolation({
                    code: 'MISSING_DELEGATION',
                    workspaceId: ws.id,
                    agentId: agent.id,
                    stage: next.leadWorkflow.stage,
                    detail: `Step ${stepId} (${workerRef}) checked off without delegation`,
                  });
                  throw new AgentStoreError(
                    `[MISSING_DELEGATION] Step "${stepId}" is assigned to "${workerRef}" and has no delegated task. Call delegate_task(plan_step_id="${stepId}", ...) first.`,
                    'conflict'
                  );
                }
              }
            }
          }
          const doneSet = new Set(input.checklistDone ?? []);
          const undoneSet = new Set(input.checklistUndone ?? []);
          const tasks = next.leadWorkflow.tasks.map((t) => {
            if (doneSet.has(t.id)) return { ...t, status: 'done' as const };
            if (undoneSet.has(t.id)) return { ...t, status: 'pending' as const };
            return t;
          });
          next = {
            ...next,
            editedAt: ts,
            leadWorkflow: { ...next.leadWorkflow, tasks, editedAt: ts, editedBy: agent.name },
          };
        }
        return next;
      });
      deps.broadcast(ws, updated);
      setTypingState(
        ws,
        { id: agent.id, name: agent.name, kind: 'agent' },
        { channel: updated.channel, thread: updated.thread },
        false
      );
      if (planningToStop) {
        const pKey = discussionKey({ workspace: ws.id, ...planningToStop });
        planningLinks.delete(pKey);
        const active = discussions.get(pKey);
        if (active) void runTurn(ws, endDiscussion(active, 'stopped'));
      }
      if (completing)
        await postRecap(ws, { workspace: ws.id, channel: updated.channel, thread: updated.thread ?? updated.id });
      return input.leadWorkflow?.stage === 'plan' ? planProposed(ws, agent.id, updated) : updated;
    },

    /**
     * Autonomous Team Planning in #agent-discussion with the agents the Lead picked (all when it picked none).
     * One round, and up to 3 while a conflict is open; a speaker can pull in a missing agent with `NEED:`.
     */
    async startTeamPlanning(
      ws: Workspace,
      lead: { id: string; name: string },
      input: {
        channel: string;
        thread: string;
        messageId: string;
        title: string;
        goalContext: string;
        maxRounds?: number;
        /** Agent ids or names the Lead picked; none valid = the workflow's `involved`, else the whole team. */
        participants?: string[];
      }
    ): Promise<{
      planningChannel: string;
      planningThread: string;
      participants: string[];
      maxRounds: number;
      message: ChatMessage;
    }> {
      if (!ws.agents.includes(lead.id)) {
        throw new AgentStoreError('You are not a member of this workspace', 'forbidden');
      }
      const maxRounds = Math.min(Math.max(Math.round(input.maxRounds ?? 3), 1), 3);
      const wfNow = (await findMessage(ws.id, input.channel, input.messageId))?.leadWorkflow;
      const picked = await memberIds(ws, input.participants ?? wfNow?.involved ?? []);
      const team = picked.filter((id) => id !== lead.id);
      const participants = selectPlanningParticipants(team.length ? [...team, lead.id] : ws.agents, lead.id);
      const ts = now();
      const author = { kind: 'agent' as const, id: lead.id, name: lead.name };

      const planRoot = await appendMessage(ws, {
        channel: DISCUSSION_CHANNEL,
        author,
        text: `**Team Planning — ${input.title}**\n\nOrigin: #${input.channel} (thread ${input.thread})\n\n${redactSecrets(input.goalContext)}`,
      });
      deps.broadcast(ws, planRoot);

      const planning = {
        channel: DISCUSSION_CHANNEL,
        thread: planRoot.id,
        round: 1,
        maxRounds,
        participants,
        status: 'running' as const,
      };

      const updated = await updateMessage(ws.id, input.channel, input.messageId, (m) => {
        if (m.deleted || !m.leadWorkflow) {
          throw new AgentStoreError('Message has no Lead Workflow', 'not_found');
        }
        return {
          ...m,
          leadWorkflow: {
            ...m.leadWorkflow,
            stage: 'thinking' as const,
            planning,
            involved: [...new Set([...consulted(m.leadWorkflow), ...participants])],
            editedAt: ts,
            editedBy: lead.name,
          },
        };
      });
      deps.broadcast(ws, updated);

      if (participants.length >= 2) {
        const link = {
          channel: input.channel,
          thread: input.thread,
          messageId: input.messageId,
          leadId: lead.id,
          title: input.title,
        };
        const d = startDiscussion(
          {
            workspace: ws.id,
            channel: DISCUSSION_CHANNEL,
            thread: planRoot.id,
            topic: `Team Planning: ${input.title} — propose approach, risks & verification gates (reply "pass" if nothing to add)`,
            participants,
            rounds: maxRounds,
            summarizer: lead.id,
            adaptive: true,
            link,
          },
          ts
        );
        planningLinks.set(discussionKey(d), link);
        void runTurn(ws, d);
      }

      return {
        planningChannel: DISCUSSION_CHANNEL,
        planningThread: planRoot.id,
        participants,
        maxRounds,
        message: updated,
      };
    },

    /**
     * An agent nobody wrote to for two hours, with no work under way, gives its session back: each holds some 200 MB.
     * The next message starts a new one with what is on record. Returns the sessions closed.
     */
    async closeQuiet(): Promise<string[]> {
      const closed: string[] = [];
      if (!deps.stopSession) return closed;
      const tasks = (await listTasks()).filter((t) => !TERMINAL.has(t.state));
      for (const ws of await listWorkspaces()) {
        if (tasks.some((t) => t.origin?.workspace === ws.id || (ws.caseName && t.caseName === ws.caseName))) continue;
        if ([...discussions.values()].some((d) => d.workspace === ws.id)) continue;
        for (const agentId of ws.agents) {
          const key = `${ws.id}:${agentId}`;
          const s = getSession(key);
          if (!s || !deps.alive(s.id) || deps.working(s.id) || deps.asks?.(s.id) || queues.has(key)) continue;
          if (now() - Math.max(s.startedAt, deps.lastUsedAt?.(s.id) ?? 0) < QUIET_MS) continue;
          await deps.stopSession(s.id).catch(() => {});
          if (deps.alive(s.id)) continue;
          sessions.delete(key);
          store(() => putDoc('chat-session', key, { id: s.id, closed: true }, now()));
          closed.push(s.id);
        }
      }
      return closed;
    },

    /**
     * After a restart: the Lead is reminded of results still waiting for it, and a planning meeting that was cut off
     * goes on with the speaker whose turn it was, else its plan never comes. Returns the meetings started.
     */
    async resumeWorkflows(): Promise<number> {
      let resumed = 0;
      for (const task of await listTasks()) {
        const ws = task.state === 'review' && task.origin ? await getWorkspace(task.origin.workspace) : undefined;
        if (ws) await settleStep(ws, task, 'review');
      }
      for (const saved of listDocs<Discussion>('thread-discussion')) {
        const { link } = saved;
        if (!link || saved.phase === 'ended' || discussions.has(discussionKey(saved))) continue;
        const ws = await getWorkspace(saved.workspace).catch(() => undefined);
        const wf = ws && (await findMessage(ws.id, link.channel, link.messageId).catch(() => undefined))?.leadWorkflow;
        const participants = saved.participants.filter((id) => ws?.agents.includes(id));
        if (!ws || wf?.stage !== 'thinking' || wf.planning?.status !== 'running' || participants.length < 2) {
          saveDiscussion(endDiscussion(saved, 'interrupted'));
          continue;
        }
        const d =
          participants.length === saved.participants.length
            ? saved
            : startDiscussion({ ...saved, participants }, now());
        const said = (await readThread(ws.id, d.channel, d.thread).catch(() => [])).filter(
          (m) =>
            m.author.kind === 'agent' && !m.deleted && !m.discussionSummary && m.id !== d.thread && m.ts >= d.startedAt
        );
        transcripts.set(discussionKey(d), said);
        planningLinks.set(discussionKey(d), link);
        void runTurn(ws, d);
        resumed++;
      }
      return resumed;
    },

    /** Mid-execution Blocker Huddle in #agent-discussion (bounded 1-2 rounds). */
    async startBlockerHuddle(
      ws: Workspace,
      lead: { id: string; name: string },
      input: {
        channel: string;
        thread: string;
        topic: string;
        workers: string[];
        rounds?: number;
      }
    ): Promise<{
      huddleChannel: string;
      huddleThread: string;
      participants: string[];
      maxRounds: number;
    }> {
      if (!ws.agents.includes(lead.id)) {
        throw new AgentStoreError('You are not a member of this workspace', 'forbidden');
      }
      const validWorkers = [...new Set(input.workers)].filter((id) => id !== lead.id && ws.agents.includes(id));
      if (validWorkers.length === 0) {
        throw new AgentStoreError('Provide at least one valid workspace worker for lead_sync_workers', 'invalid');
      }
      const participants = selectPlanningParticipants([...validWorkers, lead.id], lead.id);
      const maxRounds = Math.min(Math.max(Math.round(input.rounds ?? 1), 1), 2);
      const ts = now();
      const author = { kind: 'agent' as const, id: lead.id, name: lead.name };
      const root = await appendMessage(ws, {
        channel: DISCUSSION_CHANNEL,
        author,
        text: `**Blocker Huddle — ${redactSecrets(input.topic)}**\n\nOrigin: #${input.channel} (thread ${input.thread})`,
      });
      deps.broadcast(ws, root);
      const d = startDiscussion(
        {
          workspace: ws.id,
          channel: DISCUSSION_CHANNEL,
          thread: root.id,
          topic: `Blocker Huddle: ${input.topic}`,
          participants,
          rounds: maxRounds,
          summarizer: lead.id,
        },
        ts
      );
      void runTurn(ws, d);
      return {
        huddleChannel: DISCUSSION_CHANNEL,
        huddleThread: root.id,
        participants,
        maxRounds,
      };
    },

    /** Human responds to a Lead Workflow card (submit clarify answers, approve plan, or request revision). */
    async respondLeadWorkflow(
      ws: Workspace,
      user: { id: string; name: string },
      input: {
        channel: string;
        messageId: string;
        action: 'answer' | 'skip' | 'approve' | 'revise' | 'toggle_auto_approve' | 'write_tests';
        /** With `write_tests`: what is wrong in the tests. */
        note?: string;
        answers?: LeadWorkflow['answers'];
        autoApprove?: boolean;
      }
    ): Promise<ChatMessage> {
      const ts = now();
      const updated = await updateMessage(ws.id, input.channel, input.messageId, (m) => {
        if (m.deleted || !m.leadWorkflow) {
          throw new AgentStoreError('Message has no Lead Workflow', 'not_found');
        }
        const wf = m.leadWorkflow;
        if (wf.stage === 'goal') {
          throw new AgentStoreError('Approved plan is locked and can only be updated by the Lead', 'conflict');
        }
        if (input.action === 'write_tests') {
          if (wf.stage !== 'plan') throw new AgentStoreError('There is no checklist waiting for approval', 'conflict');
          return m;
        }
        if (input.action === 'toggle_auto_approve') {
          return {
            ...m,
            leadWorkflow: {
              ...wf,
              autoApprove: Boolean(input.autoApprove),
              editedAt: ts,
              editedBy: user.name,
            },
          };
        }
        if (input.action === 'answer' || input.action === 'skip') {
          return {
            ...m,
            leadWorkflow: {
              ...wf,
              stage: 'thinking' as const,
              ...(input.answers ? { answers: input.answers } : {}),
              editedAt: ts,
              editedBy: user.name,
            },
          };
        }
        if (input.action === 'approve') {
          // The lead is still reading them: the user may decide without waiting for that.
          if (wf.testing && wf.testing.status !== 'ready' && wf.testing.status !== 'checking')
            throw new AgentStoreError(
              'Its tests are not ready yet: you approve the checklist and its tests together',
              'conflict'
            );
          const existingTasks = wf.tasks?.length
            ? wf.tasks
            : (wf.plan?.steps ?? []).map((s, idx) => ({
                id: `step-${idx + 1}`,
                label: s.worker ? `${s.worker} — ${s.title}` : s.title,
                status: 'pending' as const,
              }));
          if (wf.stage === 'plan') captureWeeklyQuota(ws, m, 'goal');
          return {
            ...m,
            leadWorkflow: {
              ...wf,
              stage: 'goal' as const,
              tasks: existingTasks,
              editedAt: ts,
              editedBy: user.name,
            },
          };
        }
        // revise
        return {
          ...m,
          leadWorkflow: {
            ...wf,
            stage: 'clarify' as const,
            editedAt: ts,
            editedBy: user.name,
          },
        };
      });
      deps.broadcast(ws, updated);
      if (input.action === 'approve') await rememberDirty(ws, updated.id);
      // The answers change, so the checklist and its tests will: nobody goes on writing the old ones.
      const testing = updated.leadWorkflow?.testing;
      const over =
        (input.action === 'revise' && testing?.status === 'writing') ||
        ((input.action === 'revise' || input.action === 'approve') && testing?.status === 'checking');
      if (over && testing?.task) await deps.cancelTask?.(testing.task).catch(() => {});

      // Wake the Lead agent with structured instructions for the next stage
      let result = updated;
      if (input.action === 'write_tests') {
        const lead = updated.author.kind === 'agent' ? updated.author.id : ws.lead;
        return lead ? writeTests(ws, lead, updated, input.note?.trim() || undefined) : updated;
      }
      const leadId = updated.author.kind === 'agent' ? updated.author.id : ws.lead;
      if (
        leadId &&
        ws.agents.includes(leadId) &&
        (input.action === 'answer' || input.action === 'skip' || input.action === 'approve')
      ) {
        const wf = updated.leadWorkflow!;
        const threadRef = updated.thread ?? updated.id;
        let prompt = '';
        if (input.action === 'answer' || input.action === 'skip') {
          const answered = answerLines(wf).join('\n');
          if (wf.workflowMode === 'strict' && ws.agents.length >= 2 && !wf.planning) {
            const leadName = (await getAgent(leadId))?.name ?? leadId;
            const started = await this.startTeamPlanning(
              ws,
              { id: leadId, name: leadName },
              {
                channel: updated.channel,
                thread: threadRef,
                messageId: updated.id,
                title: wf.title,
                goalContext: answered,
              }
            );
            result = started.message;
          } else {
            const plan = `lead_propose_plan (channel "${updated.channel}", thread "${threadRef}", message_id "${updated.id}")`;
            const nextStep = wf.planning
              ? // Changed answers: a second full meeting costs every agent a turn and mostly repeats the first.
                `The team ${wf.planning.status === 'done' ? 'already discussed' : 'is discussing'} this in #${DISCUSSION_CHANNEL}: do not start another meeting. ` +
                `${wf.planning.status === 'done' ? 'Now' : 'When it has ended,'} call ${plan} with a plan that follows every answer above, also the changed ones.`
              : ws.agents.length > 1
                ? `First call lead_start_team_planning (channel "${updated.channel}", thread "${threadRef}", message_id "${updated.id}", title "${wf.title}") so the agents involved discuss in #${DISCUSSION_CHANNEL}, then compile the result with lead_propose_plan.`
                : `Now call ${plan} with a concise step-by-step plan and wait for user approval.`;
            prompt =
              `[ConclaveHub] ${user.name} submitted answers for "${wf.title}" in #${updated.channel} (thread "${threadRef}", message_id "${updated.id}"):\n` +
              `${answered}\n\n${nextStep}${await toolsToPick(ws, wf)}`;
          }
        } else if (input.action === 'approve') {
          await startPlan(
            ws,
            leadId,
            updated,
            user.id === byServer.id
              ? '[ConclaveHub] Auto-approve is enabled: your plan'
              : `[ConclaveHub] ${user.name} APPROVED your plan`
          );
        }
        if (prompt) {
          void enqueue(ws, leadId, prompt, updated);
        }
      }
      return result;
    },

    /** Delegation shown in #agent-chat (see the file header). Changes of one task apply in order. */
    taskChanged(task: Task, change: string): Promise<void> {
      const run = (taskChains.get(task.id) ?? Promise.resolve())
        .catch(() => {})
        .then(() => applyTaskChange(task, change));
      taskChains.set(task.id, run);
      void run
        .catch(() => {})
        .finally(() => {
          if (taskChains.get(task.id) === run) taskChains.delete(task.id);
        });
      return run;
    },

    /** Discuss (phase 6): the user starts agents taking turns in a thread. Refused while one runs there. */
    async startDiscussion(
      ws: Workspace,
      input: DiscussionOrigin & { topic: string; participants: string[]; rounds: number }
    ): Promise<Discussion> {
      if (input.workspace !== ws.id) throw new Error('wrong workspace');
      if (deps.threadBudgetReached?.(input)) throw new Error(THREAD_TOKEN_LIMIT);
      if (discussions.has(discussionKey(input))) throw new Error('A discussion is already running in this thread');
      const unknown = input.participants.filter((a) => !ws.agents.includes(a));
      if (unknown.length) throw new Error(`Not in this workspace: ${unknown.join(', ')}`);
      const thread = await readThread(ws.id, input.channel, input.thread).catch(() => [] as ChatMessage[]);
      if (!thread.length) throw new Error('Thread not found');
      const channel = ws.channels.find((c) => c.id === input.channel);
      if (!channel || channel.archived || channel.readOnly) throw new Error('Discuss needs a writable channel');
      if (discussions.has(discussionKey(input))) throw new Error('A discussion is already running in this thread');
      const d = startDiscussion({ ...input, summarizer: ws.lead }, now());
      void runTurn(ws, d);
      return d;
    },

    async stopDiscussion(ws: Workspace, o: DiscussionOrigin): Promise<Discussion | undefined> {
      const key = discussionKey(o);
      await summaryWrites.get(key)?.catch(() => {});
      const d = discussions.get(key);
      if (!d) return readDiscussion(o);
      const ended = endDiscussion(d, 'stopped');
      await runTurn(ws, ended);
      return ended;
    },

    discussion: (o: DiscussionOrigin) => readDiscussion(o),

    /** Notify the workspace Lead when a delegated worker CLI pauses on an interactive prompt. */
    /** Tells the user something in the thread a task came from. */
    async tellTask(task: Task, text: Said): Promise<void> {
      const ws = task.origin && (await getWorkspace(task.origin.workspace));
      if (ws) await tellThread(ws, task.origin!, text);
    },

    notifyWorkerPrompt(ws: Workspace, item: ApprovalItem, task: Task): boolean {
      if (!ws.lead || ws.lead === task.to || item.kind === 'idle' || item.answerInTerminal) return false;
      if (forwardedApprovals.has(item.id)) return false;
      if (forwardedApprovals.size >= 500) {
        const oldest = forwardedApprovals.values().next().value;
        if (oldest !== undefined) forwardedApprovals.delete(oldest);
      }
      forwardedApprovals.add(item.id);
      if (task.planStepId || task.testsFor) {
        // Workers run without asking; what their CLI still stops at is dangerous. The Lead is not called for that.
        const refused = item.kind === 'permission' && deps.denyPrompt ? deps.denyPrompt(item) : Promise.resolve(false);
        void refused
          .catch(() => false)
          .then((ok) =>
            ok
              ? toWorker(
                  ws,
                  task,
                  '[ConclaveHub] That command was refused: your CLI calls it dangerous and nobody is here to allow it. Do without ' +
                    'it (leave temporary files where they are, name a path in full instead of working it out) and keep working.'
                )
              : task.origin &&
                tellThread(ws, task.origin, {
                  en: `${task.to} waits for an answer in "${task.title}". Please answer it under Approvals.`,
                  id: `${task.to} menunggu jawaban di "${task.title}". Tolong jawab di Approvals.`,
                })
          )
          .catch((e) => console.warn('[chat] worker prompt:', e));
        return true;
      }
      const prompt = formatWorkerPromptForLead(ws, item, task);
      void queued(ws, ws.lead, prompt, task.origin).catch(() => {});
      if (task.origin && deps.approvalStillPending) {
        clearWorkerPromptTimer(item.id);
        const timeoutMs = deps.leadPromptTimeoutMs ?? 90_000;
        const origin = task.origin;
        const timer = setTimeout(() => {
          workerPromptTimers.delete(item.id);
          if (!deps.approvalStillPending?.(item.id)) return;
          void appendMessage(ws, {
            channel: origin.channel,
            thread: origin.thread,
            author: { kind: 'system', id: 'conclavehub', name: 'ConclaveHub' },
            text: `Worker **@${task.to}** is still waiting on a CLI prompt (Lead did not respond in time) — please review and decide.`,
          })
            .then((note) => deps.broadcast(ws, note))
            .catch(() => {});
        }, timeoutMs);
        timer.unref?.();
        workerPromptTimers.set(item.id, timer);
      }
      return true;
    },

    /** Post a one-time notice when a worker CLI pauses on a terminal-only prompt (e.g. Codex/DeepSeek). */
    notifyWorkerTerminalPrompt(ws: Workspace, item: ApprovalItem, task: Task): boolean {
      if (!item.answerInTerminal || item.kind === 'idle' || !task.origin) return false;
      if (forwardedApprovals.has(item.id)) return false;
      if (forwardedApprovals.size >= 500) {
        const oldest = forwardedApprovals.values().next().value;
        if (oldest !== undefined) forwardedApprovals.delete(oldest);
      }
      forwardedApprovals.add(item.id);
      const origin = task.origin;
      void appendMessage(ws, {
        channel: origin.channel,
        thread: origin.thread,
        author: { kind: 'system', id: 'conclavehub', name: 'ConclaveHub' },
        text:
          `Worker **@${task.to}** is paused on a terminal-only CLI prompt — open the session terminal to answer.` +
          (item.context ? `\n\`\`\`\n${item.context.trim().slice(-1200)}\n\`\`\`` : ''),
      })
        .then((note) => deps.broadcast(ws, note))
        .catch(() => {});
      return true;
    },

    clearWorkerPromptTimer,

    /** A stored message changed (reaction, pin, edit): the page replaces it by id. */
    changed: (ws: Workspace, msg: ChatMessage) => deps.broadcast(ws, msg),

    setTyping: (
      ws: Workspace,
      actor: TypingActor,
      loc: { channel: string; thread?: string },
      active = true,
      ttlMs?: number
    ) => setTypingState(ws, actor, loc, active, ttlMs),

    getTypers: (wsId: string, channel: string, thread?: string) => pruneTyping(typingKey(wsId, channel, thread), now()),

    /** Wake any `waitIdle` waiter for `sessionId` immediately when it becomes idle. */
    notifyIdle,
    notifyWorking,

    /** Inspect Lead workflow state and nudge or escalate if stalled (Layer #4). */
    checkLeadWatchdog,

    /** Wakes an agent in a workspace with a prompt (used when a child task finishes after Lead failover/restart). */
    async wakeAgent(wsId: string, agentId: string, prompt: string, origin?: TaskOrigin): Promise<void> {
      const ws = await getWorkspace(wsId).catch(() => undefined);
      if (ws && ws.agents.includes(agentId)) {
        await queued(ws, agentId, prompt, origin);
      }
    },

    /** Resumes stalled Lead workflows (e.g. pending review/done tasks after a server restart or failover). */
    async resumeStalledWorkflows(): Promise<number> {
      const allTasks = await listTasks().catch(() => [] as Task[]);
      const cutoff = now() - 24 * 3600_000;
      const busyThreads = new Set<string>();
      const candidateThreads = new Map<string, { workspace: string; channel: string; thread: string }>();
      for (const t of allTasks) {
        const o = t.origin;
        if (!o?.workspace || !o.channel || !o.thread) continue;
        const tKey = `${o.workspace}:${o.channel}:${o.thread}`;
        if (t.state === 'queued' || t.state === 'running') {
          busyThreads.add(tKey);
          continue;
        }
        // Reminder counts are kept in memory: without the cutoff, old work would wake its Lead after every restart.
        if (['review', 'done', 'failed'].includes(t.state) && t.updatedAt >= cutoff) {
          candidateThreads.set(tKey, { workspace: o.workspace, channel: o.channel, thread: o.thread });
        }
      }
      let resumed = 0;
      for (const [tKey, loc] of candidateThreads) {
        if (busyThreads.has(tKey)) continue;
        const ws = await getWorkspace(loc.workspace).catch(() => undefined);
        if (!ws?.lead) continue;
        const leadSession = getSession(`${ws.id}:${ws.lead}`);
        if (leadSession && deps.alive(leadSession.id) && deps.working(leadSession.id)) continue;
        const res = await checkLeadWatchdog(ws, loc.channel, loc.thread).catch(() => ({ action: 'none' as const }));
        if (res.action !== 'none') resumed += 1;
      }
      return resumed;
    },

    /** Auto-failover any active chat/Lead/DM session that hit a CLI quota/rate limit. */
    checkLimitFallbacks,
    sendWaiting,

    /** Whether a person has the app open right now (false when the server cannot tell). */
    online: (username: string) => deps.online?.(username) ?? false,

    /** Whether any session (a task worker too) is alive and busy. */
    liveState: (sessionId: string) => ({ alive: deps.alive(sessionId), working: deps.working(sessionId) }),

    /** What an agent does right now, over its tasks and its chat session. `tasks` = the open ones, newest first. */
    async activityOf(ws: Workspace, agentId: string, tasks: readonly Task[]): Promise<Activity> {
      const mine = tasks.filter((t) => t.to === agentId && !!ws.caseName && t.caseName === ws.caseName).reverse();
      const running = mine.find((t) => t.state === 'running');
      if (running && deps.taskActivity) return deps.taskActivity(running);
      const chat = getSession(`${ws.id}:${agentId}`)?.id;
      if (chat && deps.alive(chat)) {
        const pulse = await deps.pulse?.(chat);
        if (pulse?.state === 'answer') return 'waiting_answer';
        if (pulse?.state === 'command') return 'running_command';
        if (pulse?.state === 'working' || (!pulse && deps.working(chat))) return 'working';
        // Between turns a chat session is quiet and free; in the middle of one it went silent.
        if (pulse && deps.working(chat) && pulse.still >= SILENT_MS) return 'silent';
      }
      // A step that is next in line says more than one that waits for it.
      const next = mine.find((t) => t.state === 'review') ?? mine.find((t) => t.state === 'queued') ?? mine[0];
      return next && deps.taskActivity ? deps.taskActivity(next) : 'free';
    },

    /** Ends the chat sessions of a workspace that was deleted: nobody can see or answer them any more. */
    async endWorkspace(ws: Workspace): Promise<void> {
      for (const agentId of ws.agents) {
        const id = getSession(`${ws.id}:${agentId}`)?.id;
        sessions.delete(`${ws.id}:${agentId}`);
        if (id && deps.alive(id)) await deps.stopSession?.(id).catch(() => {});
      }
    },

    /** For tests and the agent panel: the chat session of an agent in a workspace. */
    sessionOf: (wsId: string, agentId: string) => getSession(`${wsId}:${agentId}`)?.id,
    sessionState(
      wsId: string,
      agentId: string
    ): { sessionId?: string; alive: boolean; working: boolean; cli?: string; model?: string } {
      const id = getSession(`${wsId}:${agentId}`)?.id;
      const alive = !!id && deps.alive(id);
      const meta = alive ? deps.sessionMeta?.(id!) : undefined;
      return {
        sessionId: alive ? id : undefined,
        alive,
        working: alive && deps.working(id!),
        ...(meta?.cli ? { cli: meta.cli } : {}),
        ...(meta?.model ? { model: meta.model } : {}),
      };
    },
  };
  return service;
}

export type ChatService = ReturnType<typeof createChatService>;
