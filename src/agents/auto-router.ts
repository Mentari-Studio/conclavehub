/**
 * @fileoverview ConclaveHub auto-router (BRAINSTORM.md P3 §7b): which CLI an agent's task runs on.
 * The agent stays; only its CLI changes, so memory and skills carry over. The chain is the agent's own
 * order (the human puts subscription first, then free, then local); a source is skipped while it is
 * benched, below its quota floor (usage monitor), or already tried for this task. A bench or a try can name
 * one model of a source (`source#model`, limit-rules.ts). Pooled free entries (free-mode.ts) take turns
 * at the front of their slots (9router's round-robin combo), so one free model's rate limit is spread.
 */
import type { AgentProfile } from './agent-store.js';
import type { CliChoice } from './delegation.js';
import { recordFlightEvent } from './flight-recorder.js';
import type { Task } from './task-store.js';
import { readQuota, sourceBlocked, type UsageReading } from './usage-monitor.js';

const choiceKey = (c: CliChoice) => `${c.endpoint ?? c.cli}#${c.model ?? ''}`;

/** Deduplicate CLI choices preserving order. */
export function dedupeChoices(items: CliChoice[]): CliChoice[] {
  const out: CliChoice[] = [];
  const seen = new Set<string>();
  for (const c of items) {
    const k = choiceKey(c);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(c);
  }
  return out;
}

export interface ChainOptions {
  /** True when the agent acts as Workspace Lead / Architect (uses flagship `defaultCliChain`). */
  isLead?: boolean;
  /** Worker-tier priority chain (fast / cheap / free models first). */
  defaultWorkerCliChain?: CliChoice[];
  /** Auto-discovered $0 free models appended as universal fallback tail. */
  freeFallbackTail?: CliChoice[];
}

/**
 * The agent's effective CLI fallback chain:
 *  - explicit per-agent `cliChain` wins;
 *  - else workers use `defaultWorkerCliChain` (cheap/fast/free first) when configured;
 *  - else Leads (and fallback) use `defaultCliChain` (flagship first);
 *  - else the agent's own `preferredCli`/`preferredModel`.
 * Finally, any discovered $0 `freeFallbackTail` entries are dedupe-appended at the end so agents
 * seamlessly fall back to free models instead of stalling when paid quota hits 0%.
 */
export function chainOf(agent: AgentProfile, defaultCliChain?: CliChoice[], opts?: ChainOptions): CliChoice[] {
  let base: CliChoice[];
  if (agent.cliChain?.length) base = agent.cliChain;
  else if (!opts?.isLead && opts?.defaultWorkerCliChain?.length) base = opts.defaultWorkerCliChain;
  else if (defaultCliChain?.length) base = defaultCliChain;
  else {
    base = [
      {
        cli: agent.preferredCli,
        model: agent.preferredModel,
        ...(agent.preferredEffort ? { effort: agent.preferredEffort } : {}),
      },
    ];
  }
  if (!opts?.freeFallbackTail?.length) return base;
  return dedupeChoices([...base, ...opts.freeFallbackTail]);
}

/** Entries the user added, or moved ahead of another one, between two versions of a chain. */
export function raisedChoices(before: CliChoice[], after: CliChoice[]): CliChoice[] {
  const old = before.map(choiceKey);
  const rank = (c: CliChoice) => old.indexOf(choiceKey(c));
  return after.filter((c, i) => rank(c) < 0 || after.slice(i + 1).some((y) => rank(y) >= 0 && rank(y) < rank(c)));
}

export const sourceOf = (c: CliChoice) => c.endpoint ?? c.cli;

/**
 * Whose quota a choice uses: the endpoint, else the provider in a `provider/model` name, else the CLI. Agents on one
 * provider take turns (together they would run it dry halfway); agents on different providers work at the same time.
 * shortcut: OpenCode without a model counts as provider "opencode", read its config if people set another default.
 */
export const providerOf = (c: CliChoice) => c.endpoint ?? (c.model?.includes('/') ? c.model.split('/')[0] : c.cli);

/** Pure: the entries `inPool` matches swap places among their own slots, rotated by `n`; others stay put. */
export function rotatePool<T>(chain: T[], inPool: (c: T) => boolean, n: number): T[] {
  const slots = chain.flatMap((c, i) => (inPool(c) ? [i] : []));
  if (slots.length < 2) return chain;
  const out = [...chain];
  slots.forEach((slot, k) => (out[slot] = chain[slots[(k + n) % slots.length]]));
  return out;
}

export type TaskComplexity = 'fast' | 'standard' | 'deep';

const FAST_INTENT_RE =
  /\b(summarize|summary|recap|format|lint|rename|typo|docstring|comment|changelog|list\s+files|translate|check\s+status|bump\s+version)\b/i;
const DEEP_INTENT_RE =
  /\b(architect|refactor|security|audit|race\s+condition|deadlock|migration|distributed|memory\s+leak|root\s+cause|debug|cryptograph|auth|rbac|concurrency)\b/i;
const FAST_MODEL_RE = /(haiku|mini|flash|nano|lite|fast|small|8b|7b|3b|:floor)/i;

/** Classify a task's intent complexity so simple tasks can prefer fast/cheap chain entries. */
export function classifyTaskComplexity(title: string, brief: string): TaskComplexity {
  const text = `${title} ${brief}`.trim();
  if (text.length > 600 || DEEP_INTENT_RE.test(text)) return 'deep';
  if (text.length <= 240 && FAST_INTENT_RE.test(text)) return 'fast';
  return 'standard';
}

export function isFastModelChoice(c: CliChoice): boolean {
  return Boolean((c.model && FAST_MODEL_RE.test(c.model)) || (c.endpoint && FAST_MODEL_RE.test(c.endpoint)));
}

/** For clearly simple/fast tasks, bubble fast-tier entries forward while preserving relative order. */
export function orderChainByComplexity(chain: CliChoice[], complexity: TaskComplexity): CliChoice[] {
  if (complexity !== 'fast' || chain.length < 2) return chain;
  const fast = chain.filter(isFastModelChoice);
  if (fast.length === 0 || fast.length === chain.length) return chain;
  const rest = chain.filter((c) => !isFastModelChoice(c));
  return [...fast, ...rest];
}

/** Why a chain entry may not run this task (free-mode.ts, sensitive-data.ts); undefined = it may. */
export type ChoiceLimit = (
  task: Task,
  agent: AgentProfile
) => Promise<((c: CliChoice) => string | undefined) | undefined>;

export type TierContextResolver = (
  task: Task,
  agent: AgentProfile
) => Promise<{ isLead: boolean; allowFreeFallback: boolean; freeChoices: CliChoice[] }>;

/** No model can take the task now. */
export interface Hold {
  hold: string;
  /** What it waits for; it goes on by itself. */
  waiting?: 'provider' | 'quota';
  /** Every entry was tried and failed. */
  exhausted?: boolean;
  /** When the first resting entry of the chain is back, when that is known. */
  until?: number;
}

export function createPickCli(
  readings: () => Map<string, UsageReading>,
  now: () => number = Date.now,
  choiceLimit?: ChoiceLimit,
  /** Pooled free entries to rotate (free-mode.ts `isPooledFree`); undefined = keep the chain order. */
  pool?: () => Promise<((c: CliChoice) => boolean) | undefined>,
  /** Role-aware tier & free-fallback resolver (Lead flagship vs Worker fast/free + free tail). */
  tierContext?: TierContextResolver,
  /** Returns a reason string if the harness is currently leased by another agent. Not asked for chat. */
  harnessBusy?: (c: CliChoice, task: Task, agent: AgentProfile) => string | undefined
) {
  let poolTurn = 0;
  // exhausted: every entry was tried (none waits on a bench, quota or free mode), so holding cannot help.
  return async (task: Task, agent: AgentProfile): Promise<CliChoice | Hold> => {
    const tried = new Set(task.triedClis ?? []);
    const quota = await readQuota();
    const limit = await choiceLimit?.(task, agent);
    const inPool = await pool?.();
    const tier = await tierContext?.(task, agent);
    const turn = poolTurn;
    const freeFallbackTail =
      quota.autoAppendFreeFallback === true && tier?.allowFreeFallback && tier.freeChoices.length
        ? tier.freeChoices
        : undefined;
    const baseChain = chainOf(agent, quota.defaultCliChain, {
      isLead: tier?.isLead,
      defaultWorkerCliChain: quota.defaultWorkerCliChain,
      freeFallbackTail,
    });
    const rotated = inPool ? rotatePool(baseChain, inPool, turn) : baseChain;
    const complexity = classifyTaskComplexity(task.title, task.brief);
    const chain = orderChainByComplexity(rotated, complexity);
    const traceId = task.origin?.thread || task.caseName || task.id;
    const why: string[] = [];
    let waitFor: string | undefined;
    for (const c of chain) {
      const src = sourceOf(c);
      const key = c.model ? `${src}#${c.model}` : src;
      if (tried.has(src) || tried.has(key)) continue;
      const no = limit?.(c);
      if (no) {
        why.push(`${src}: ${no}`);
        continue;
      }
      const blocked =
        sourceBlocked(src, readings(), quota, now()) ??
        (key !== src ? sourceBlocked(key, readings(), quota, now()) : undefined);
      // Answering in chat is short and never waits behind a task; only tasks take turns on a provider.
      const busy = blocked || task.id.startsWith('chat-') ? undefined : harnessBusy?.(c, task, agent);
      waitFor ??= busy;
      // Its model has quota but another task uses that provider: it waits its turn. Pooled free entries stand in for
      // each other, so only when all of them are taken.
      if (!blocked && waitFor && !inPool?.(c)) return { hold: `waiting for its turn: ${waitFor}`, waiting: 'provider' };
      if (busy) {
        why.push(`${src}: ${busy}`);
        continue;
      }
      if (!blocked) {
        if (inPool?.(c)) poolTurn += 1;
        recordFlightEvent({
          traceId,
          phase: 'routing',
          kind: 'router.pick',
          workspaceId: task.origin?.workspace,
          threadId: task.origin?.thread,
          agentId: agent.id,
          taskId: task.id,
          summary: `${agent.name} -> ${c.cli}${c.model ? `/${c.model}` : ''}${c.effort ? ` (${c.effort})` : ''}`,
          data: {
            cli: c.cli,
            model: c.model,
            endpoint: c.endpoint,
            effort: c.effort,
            complexity,
            isLead: tier?.isLead,
            chainLen: chain.length,
            skipped: why,
          },
        });
        return why.length ? { ...c, skipped: why.join('; ').slice(0, 400) } : c;
      }
      why.push(blocked);
    }
    const holdMsg = !why.length ? 'every CLI in the chain was tried' : `quota: ${why.join('; ')}`.slice(0, 500);
    recordFlightEvent({
      traceId,
      phase: 'routing',
      kind: 'router.hold',
      level: 'warn',
      workspaceId: task.origin?.workspace,
      threadId: task.origin?.thread,
      agentId: agent.id,
      taskId: task.id,
      summary: holdMsg,
      data: { complexity, isLead: tier?.isLead, why },
    });
    if (!why.length) {
      const resets = chain.flatMap((c) =>
        [sourceOf(c), `${sourceOf(c)}#${c.model}`].flatMap((k) => {
          const until = quota.bench[k]?.until ?? 0;
          return until > now() ? [until] : [];
        })
      );
      return { hold: holdMsg, exhausted: true, ...(resets.length ? { until: Math.min(...resets) } : {}) };
    }
    return { hold: holdMsg, waiting: waitFor ? 'provider' : 'quota' };
  };
}
