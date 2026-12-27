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

export interface PlanningLink {
  channel: string;
  thread: string;
  messageId: string;
  leadId: string;
  title: string;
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
  /**
   * Team planning: the summarizer only sums up, and another round runs only when this one left a conflict
   * (`conflict` or two agents claiming one file). Otherwise every round runs (Discuss).
   */
  adaptive?: boolean;
  conflict?: boolean;
  /** Files each participant claimed in its latest reply (adaptive only). */
  ownedFiles?: Record<string, string[]>;
  /** Team planning: the workflow message this meeting plans for. Stored, so a restart can carry on. */
  link?: PlanningLink;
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

/** A `CONFLICT: <what>` line; "CONFLICT: none" and "CONFLICT: resolved" are not one. */
export function hasConflict(text: string): boolean {
  return [...text.matchAll(/^[\s>*_-]*conflicts?[*_]*\s*:[*_\s]*(.*)$/gim)].some(
    (m) =>
      m[1].trim() !== '' &&
      !/^(none|no|nothing|n\/a|-|tidak ada|resolved|settled|solved|closed|selesai|beres)\b\.?/i.test(m[1].trim())
  );
}

const OWNED_LINE = /owned[_ ]files[*_`]*\s*[:=](.*)$/gim;
const NOT_OWNED =
  /(?<![\w/.-])(?:none|nothing|no|not|without|except|tidak|tanpa|bukan|belum|kecuali|nggak)(?![\w/.-])/i;
/** Paths on `owned_files:` lines; what follows "none" or "without changing" is not owned. */
export function ownedFilesOf(text: string): string[] {
  const lines = [...text.matchAll(OWNED_LINE)].map((m) => m[1].split(NOT_OWNED)[0]);
  const paths = lines.join(' ').match(/[\w@.-]*(?:\/[\w@.*-]+)+\/?|[\w@-]+(?:\.[a-z]\w{0,7})+\b/gi) ?? [];
  return [...new Set(paths.map((p) => p.replace(/^\.\//, '')))];
}

/** Agents named on `NEED:` lines, matched by id or name against those not taking part yet. */
export function neededAgents(text: string, absent: Array<{ id: string; name: string }>): string[] {
  const lines = [...text.matchAll(/^[\s>*_-]*need[*_]*\s*:(.*)$/gim)].map((m) => ` ${m[1].toLowerCase()} `);
  const named = (line: string, who: string) =>
    new RegExp(`(^|[^\\w-])${who.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w-])`).test(line);
  return absent.filter((a) => lines.some((l) => named(l, a.id) || named(l, a.name))).map((a) => a.id);
}

const speakersOf = (d: Discussion): string[] =>
  d.adaptive ? d.participants.filter((p) => p !== d.summarizer) : d.participants;

/** A participant joins at the end of this round (someone asked for it with `NEED:`). */
export function addParticipants(d: Discussion, ids: string[]): Discussion {
  const room = DISCUSSION_LIMITS.maxAgents - d.participants.length;
  const add = d.phase === 'turns' ? ids.filter((id) => !d.participants.includes(id)).slice(0, Math.max(0, room)) : [];
  return add.length ? { ...d, participants: [...add, ...d.participants], queue: [...d.queue, ...add] } : d;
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
  input: DiscussionOrigin & {
    topic: string;
    participants: string[];
    rounds: number;
    summarizer?: string;
    adaptive?: boolean;
    link?: PlanningLink;
  },
  now: number
): Discussion {
  const participants = [...new Set(input.participants)];
  if (participants.length < DISCUSSION_LIMITS.minAgents || participants.length > DISCUSSION_LIMITS.maxAgents)
    throw new Error(`Pick ${DISCUSSION_LIMITS.minAgents} to ${DISCUSSION_LIMITS.maxAgents} agents`);
  const rounds = Math.min(DISCUSSION_LIMITS.maxRounds, Math.max(1, Math.floor(input.rounds)));
  const summarizer =
    input.summarizer && participants.includes(input.summarizer) ? input.summarizer : participants.at(-1);
  const speakers = input.adaptive ? participants.filter((p) => p !== summarizer) : participants;
  return {
    workspace: input.workspace,
    channel: input.channel,
    thread: input.thread,
    topic: input.topic.trim().slice(0, 500),
    participants,
    rounds,
    round: 1,
    queue: speakers.slice(1),
    current: speakers[0],
    summarizer,
    ...(input.adaptive ? { adaptive: true } : {}),
    ...(input.link ? { link: input.link } : {}),
    phase: 'turns',
    turnTimeoutSec: DISCUSSION_LIMITS.turnTimeoutSec,
    startedAt: now,
    turnStartedAt: now,
  };
}

/** The state after the current speaker is done (spoke or was skipped). */
export function nextTurn(d0: Discussion, now: number, opts?: { passed?: boolean; text?: string }): Discussion {
  let d = d0;
  if (d.phase === 'ended') return d;
  if (d.adaptive && d.phase === 'turns' && d.current && opts?.text) {
    const files = ownedFilesOf(opts.text);
    d = {
      ...d,
      conflict: d.conflict || hasConflict(opts.text),
      // A speaker who now says "none" lets go of what it claimed before.
      ownedFiles: opts.text.match(OWNED_LINE) ? { ...d.ownedFiles, [d.current]: files } : d.ownedFiles,
    };
  }
  if (d.phase === 'turns') {
    const passes =
      opts?.passed && d.current ? [...new Set([...(d.roundPasses ?? []), d.current])] : (d.roundPasses ?? []);
    if (d.queue.length) {
      return { ...d, current: d.queue[0], queue: d.queue.slice(1), roundPasses: passes, turnStartedAt: now };
    }
    const claimed = Object.values(d.ownedFiles ?? {}).flat();
    const settled = d.adaptive && !d.conflict && new Set(claimed).size === claimed.length;
    if (d.round < d.rounds && !settled) {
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
        current: speakersOf(d)[0],
        queue: speakersOf(d).slice(1),
        conflict: undefined,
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
export function turnPrompt(
  d: Discussion,
  wsName: string,
  name: (id: string) => string,
  thread: ChatMessage[],
  /** Workspace agents not taking part (team planning), so a speaker can ask for one with `NEED:`. */
  absent: string[] = [],
  /** What the user asked for and answered (team planning). */
  brief = ''
): string {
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
      ? 'Write the only user-facing summary in the user’s language. Start with the outcome, then list key decisions, ' +
        (d.adaptive ? 'assumptions, ' : 'open questions, ') +
        'or next steps if applicable. Aim for 120 words. Mention missing input or disagreement when it changes the outcome.' +
        // Nobody answers after a planning meeting: the checklist comes next, and there the user can change it.
        (d.adaptive
          ? ' Ask the user nothing: where something is still open, take the simplest choice that fits what they said and list it as an assumption they can change in the plan.'
          : '')
      : `${roundAgenda} ${d.adaptive ? 'The other participants answer to it and the user can follow along: use the user’s language.' : 'This is an internal turn for the other participants.'}`;
  return [
    `[ConclaveHub] Discussion in workspace "${wsName}", #${d.channel}, with ${d.participants.map(name).join(', ')}.`,
    `Topic: ${d.topic}`,
    ...(brief
      ? ['', brief, 'The user decided this: plan exactly that. Name an extra as optional, never as agreed scope.']
      : []),
    '',
    head,
    ...(d.adaptive && d.phase === 'turns'
      ? [
          'Keep it under 150 words. Write these lines when they apply:',
          'owned_files: <only the paths you will change, or none>',
          'CONFLICT: <what clashes with another proposal> (another round runs only when there is one)',
          ...(absent.length ? [`NEED: <agent who must join> (not here: ${absent.map(name).join(', ')})`] : []),
        ]
      : []),
    '',
    said.length ? 'Said so far:' : 'Nobody has spoken yet: you open it.',
    ...said.map((l) => `- ${l}`),
    '',
    `Post exactly one reply with the post_message tool (${where}, discussion_turn "${discussionTurnId(d)}"), then stop. ` +
      'Do not hand out tasks or create or change files during the discussion; the user decides what happens next.',
    // Last: small models drop it when it stands above what others said.
    ...(d.adaptive ? ['Write it in the language the user wrote in, whatever language these instructions are in.'] : []),
  ].join('\n');
}
