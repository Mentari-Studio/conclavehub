/**
 * @fileoverview "Discuss" in a thread (Live Room phase 6, docs/LIVE_ROOM_PLAN.md): agents take turns
 * answering a topic, with only the final summary posted to the thread. The engine decides who speaks; agent posts still
 * never wake anyone (chat-service.ts), so turns cannot loop. A new engine beside the meeting one, which
 * stays as it is (owner decision). Pure: state and transitions here, timers and delivery in chat-service.
 */
import type { ChatMessage } from './chat-store.js';

export interface DiscussionOrigin {
  workspace: string;
  channel: string;
  thread: string;
}

export interface Discussion extends DiscussionOrigin {
  topic: string;
  participants: string[];
  rounds: number;
  round: number;
  /** Who speaks after the current speaker this round, in order. */
  queue: string[];
  current?: string;
  /** Participant IDs who replied "pass" in the current round (for early consensus). */
  roundPasses?: string[];
  /** Speaks once after the last round to sum up (the lead if selected, otherwise the last participant). */
  summarizer?: string;
  phase: 'turns' | 'summary' | 'ended';
  turnTimeoutSec: number;
  startedAt: number;
  turnStartedAt: number;
  endedReason?: string;
}

export const DISCUSSION_LIMITS = { minAgents: 2, maxAgents: 6, maxRounds: 3, turnTimeoutSec: 300 } as const;

export function selectPlanningParticipants(
  wsAgents: string[],
  leadId: string,
  max = DISCUSSION_LIMITS.maxAgents
): string[] {
  const unique = [...new Set(wsAgents)];
  const others = unique.filter((id) => id !== leadId);
  if (!unique.includes(leadId)) return others.slice(0, max);
  const cappedOthers = others.slice(0, Math.max(0, max - 1));
  return [...cappedOthers, leadId];
}

export function isPassReply(text: string): boolean {
  const normalized = text.trim().toLowerCase();
  return (
    normalized === 'pass' ||
    normalized === 'pass.' ||
    normalized === 'lgtm' ||
    normalized === 'agreed' ||
    normalized.startsWith('pass:') ||
    normalized.startsWith('stance: pass')
  );
}

export function validateDiscussionReply(round: number, text: string): { ok: true } | { ok: false; reason: string } {
  if (isPassReply(text)) return { ok: true };
  if (round === 1 && text.trim().length < 25) {
    return {
      ok: false,
      reason:
        '[SHALLOW_DISCUSSION_REPLY] Round 1 requires concrete scope/proposal detail (owned_files, approach, or risks), or reply "pass" if your role has nothing to add.',
    };
  }
  return { ok: true };
}

export const discussionKey = (o: DiscussionOrigin): string => `${o.workspace}:${o.channel}:${o.thread}`;

export const discussionTurnId = (d: Discussion): string =>
  `${d.thread}:${d.startedAt}:${d.round}:${d.phase}:${d.current}`;

export function startDiscussion(
  input: DiscussionOrigin & { topic: string; participants: string[]; rounds: number; summarizer?: string },
  now: number
): Discussion {
  const participants = [...new Set(input.participants)];
  if (participants.length < DISCUSSION_LIMITS.minAgents || participants.length > DISCUSSION_LIMITS.maxAgents)
    throw new Error(`Pick ${DISCUSSION_LIMITS.minAgents} to ${DISCUSSION_LIMITS.maxAgents} agents`);
  const rounds = Math.min(DISCUSSION_LIMITS.maxRounds, Math.max(1, Math.floor(input.rounds)));
  return {
    workspace: input.workspace,
    channel: input.channel,
    thread: input.thread,
    topic: input.topic.trim().slice(0, 500),
    participants,
    rounds,
    round: 1,
    queue: participants.slice(1),
    current: participants[0],
    summarizer: input.summarizer && participants.includes(input.summarizer) ? input.summarizer : participants.at(-1),
    phase: 'turns',
    turnTimeoutSec: DISCUSSION_LIMITS.turnTimeoutSec,
    startedAt: now,
    turnStartedAt: now,
  };
}

/** The state after the current speaker is done (spoke or was skipped). */
export function nextTurn(d: Discussion, now: number, opts?: { passed?: boolean }): Discussion {
  if (d.phase === 'ended') return d;
  if (d.phase === 'turns') {
    const passes =
      opts?.passed && d.current ? [...new Set([...(d.roundPasses ?? []), d.current])] : (d.roundPasses ?? []);
    if (d.queue.length) {
      return { ...d, current: d.queue[0], queue: d.queue.slice(1), roundPasses: passes, turnStartedAt: now };
    }
    if (d.round < d.rounds) {
      const nonSummarizers = d.participants.filter((p) => p !== d.summarizer);
      const earlyConsensus =
        d.round >= 2 && nonSummarizers.length > 0 && nonSummarizers.every((p) => passes.includes(p));
      if (earlyConsensus) {
        if (d.summarizer) {
          return { ...d, phase: 'summary', current: d.summarizer, queue: [], roundPasses: [], turnStartedAt: now };
        }
        return endDiscussion(d, 'finished');
      }
      return {
        ...d,
        round: d.round + 1,
        current: d.participants[0],
        queue: d.participants.slice(1),
        roundPasses: [],
        turnStartedAt: now,
      };
    }
    if (d.summarizer) {
      return { ...d, phase: 'summary', current: d.summarizer, queue: [], roundPasses: [], turnStartedAt: now };
    }
  }
  return endDiscussion(d, 'finished');
}

export function endDiscussion(d: Discussion, reason: string): Discussion {
  return { ...d, phase: 'ended', current: undefined, queue: [], endedReason: reason };
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** What the speaker reads: the topic, where the discussion is, and what was said in the thread so far. */
export function turnPrompt(d: Discussion, wsName: string, name: (id: string) => string, thread: ChatMessage[]): string {
  const said = thread
    .filter((m) => !m.deleted && m.ts >= d.startedAt && m.author.kind !== 'system')
    .map((m) =>
      m.author.kind === 'human' ? `${m.author.name} (the user): ${clip(m.text, 1200)}` : `${m.author.name}: ${m.text}`
    );
  const where = `channel "${d.channel}", thread "${d.thread}"`;
  const roundAgenda =
    d.round === 1
      ? `Round ${d.round} of ${d.rounds} (Scope & Proposal). State your owned_files, proposed_approach, shared_contract, and risks (or reply "pass" if nothing to add).`
      : d.round === 2
        ? `Round ${d.round} of ${d.rounds} (Critique & Interface Lock). Check for file/interface conflicts with Round 1 and lock shared contracts. Reply "pass" if fully aligned.`
        : `Round ${d.round} of ${d.rounds} (Verification & DAG Sign-Off). Confirm dependsOn ordering and verification commands. Reply "pass" if ready.`;
  const head =
    d.phase === 'summary'
      ? 'Write the only user-facing summary in the user’s language. Start with the outcome, then list key decisions, open questions, ' +
        'or next steps if applicable. Aim for 120 words. Mention missing input or disagreement when it changes the outcome.'
      : `${roundAgenda} This is an internal turn for the other participants.`;
  return [
    `[ConclaveHub] Discussion in workspace "${wsName}", #${d.channel}, with ${d.participants.map(name).join(', ')}.`,
    `Topic: ${d.topic}`,
    '',
    head,
    '',
    said.length ? 'Said so far:' : 'Nobody has spoken yet: you open it.',
    ...said.map((l) => `- ${l}`),
    '',
    `Post exactly one reply with the post_message tool (${where}, discussion_turn "${discussionTurnId(d)}"), then stop. ` +
      'Do not hand out tasks during the discussion; the user decides what happens next.',
  ].join('\n');
}
