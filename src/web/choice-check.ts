/**
 * @fileoverview Does this CLI + model really answer? One tiny question in a real session, so a refused key, an empty
 * quota or a wrong CLI pairing shows before an agent depends on it. Used by the Test button on Usage and, in the
 * background, when a Lead workflow starts.
 */
import { benchKey, diagnoseSilence, FAILURE_LABEL, type LimitVerdict } from '../agents/limit-rules.js';
import { providerOf, sourceOf } from '../agents/auto-router.js';
import { accountNote, type CliChoice } from '../agents/delegation.js';

export interface ChoiceCheck {
  state: 'ok' | 'in-use' | 'failed';
  /** The CLI it ran in (free models always run in OpenCode). */
  cli: string;
  reason: string;
  /** Its login or balance needs the user: what to tell them. */
  account?: string;
}

interface CheckerDeps {
  resolve(c: CliChoice): Promise<CliChoice>;
  /** Who uses this choice's provider now. */
  holder(c: CliChoice): string | undefined;
  open(c: CliChoice): Promise<string>;
  send(id: string, text: string): Promise<unknown>;
  screen(id: string): string | null;
  exited(id: string): boolean;
  stop(id: string): Promise<void>;
  bench(key: string, until: number | undefined, reason: string): Promise<unknown>;
  unbench(keys: string[]): Promise<unknown>;
  sleep(ms: number): Promise<unknown>;
}

const POLL_MS = 2_000;
const MAX_POLLS = 30;
const RECHECK_MS = 6 * 60 * 60_000;
/** Says something about the model or its provider. A start-up question or a slow answer is no reason to rest a model. */
const RESTS = new Set(['usage', 'billing', 'login', 'provider', 'model']);

export function createChoiceChecker(d: CheckerDeps) {
  const running = new Map<string, Promise<ChoiceCheck>>();
  const passedAt = new Map<string, number>();
  const told = new Set<string>();
  const keyOf = (c: CliChoice) => `${c.cli}|${c.endpoint ?? ''}|${c.model ?? ''}`;

  async function ask(c: CliChoice): Promise<LimitVerdict | null> {
    const id = await d.open(c);
    try {
      // A CLI drops what is typed before its input box is there: wait until the screen stands still.
      let before = '';
      for (let i = 0; i < MAX_POLLS / 2 && !d.exited(id); i++) {
        await d.sleep(POLL_MS);
        const screen = (d.screen(id) ?? '').trim();
        if (screen && screen === before) break;
        before = screen;
      }
      const [a, b] = [0, 0].map(() => 2_000 + Math.floor(Math.random() * 7_000));
      await d.send(id, `What is ${a} plus ${b}? Reply with only the number.`);
      for (let i = 0; i < MAX_POLLS && !d.exited(id); i++) {
        await d.sleep(POLL_MS);
        const screen = d.screen(id) ?? '';
        if (screen.replace(/,/g, '').includes(String(a + b))) return null;
        const why = diagnoseSilence(screen, false);
        if (RESTS.has(why.kind ?? 'unknown')) return why;
      }
      return diagnoseSilence(d.screen(id), d.exited(id));
    } finally {
      await d.stop(id).catch(() => {});
    }
  }

  async function run(c: CliChoice): Promise<ChoiceCheck> {
    const holder = d.holder(c);
    if (holder) return { state: 'in-use', cli: c.cli, reason: `${holder} is working on ${providerOf(c)} now` };
    let why: LimitVerdict | null;
    try {
      why = await ask(c);
    } catch (err) {
      return { state: 'failed', cli: c.cli, reason: `could not start: ${(err as Error).message}`.slice(0, 300) };
    }
    const source = sourceOf(c);
    if (!why) {
      passedAt.set(keyOf(c), Date.now());
      await d.unbench([source, benchKey(source, c.model, true)]);
      return { state: 'ok', cli: c.cli, reason: 'it answered' };
    }
    if (RESTS.has(why.kind ?? 'unknown')) {
      const until = why.backoff ? undefined : Date.now() + (why.cooldownMs ?? 15 * 60_000);
      await d.bench(benchKey(source, c.model, why.modelScoped), until, why.reason);
    }
    const account = accountNote(c, why);
    return {
      state: 'failed',
      cli: c.cli,
      reason: `${FAILURE_LABEL[why.kind ?? 'unknown']}: ${why.reason}`,
      ...(account ? { account } : {}),
    };
  }

  async function check(raw: CliChoice): Promise<ChoiceCheck> {
    const c = await d.resolve(raw);
    const key = keyOf(c);
    const now = running.get(key) ?? run(c).finally(() => running.delete(key));
    running.set(key, now);
    return now;
  }

  return {
    check,
    /**
     * One after the other, so a check never crowds out the agents; what passed in the last 6 hours is not asked again.
     * Returns what the user must mend, each only once.
     */
    async checkAll(choices: CliChoice[]): Promise<string[]> {
      const mend: string[] = [];
      for (const raw of choices) {
        const c = await d.resolve(raw);
        if (Date.now() - (passedAt.get(keyOf(c)) ?? 0) <= RECHECK_MS) continue;
        const { account } = await check(c);
        if (account && !told.has(account)) mend.push(account);
        if (account) told.add(account);
      }
      return mend;
    },
  };
}
