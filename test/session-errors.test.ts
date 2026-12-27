/** A failed provider call is judged by its status, and one nobody has seen before still moves the work on. */
import { beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import { inWords } from '../src/agents/thread-words.js';
import { agentsRoot, createAgent } from '../src/agents/agent-store.js';
import { resetConclaveHubDbForTests } from '../src/agents/conclavehub-db.js';
import { delegate, taskActivity, tick, type DelegationDeps } from '../src/agents/delegation.js';
import { classifyLimit, classifyReported, diagnoseSilence, worthRestart } from '../src/agents/limit-rules.js';
import { openDialog, readPulse, SILENT_MS } from '../src/agents/session-pulse.js';
import { clearSessionError, noteSessionError, noteTurnEnd, sessionError } from '../src/agents/session-errors.js';
import { getTask } from '../src/agents/task-store.js';

describe('a reported error', () => {
  it('has an answer for every status there is, and for none', () => {
    for (let status = 400; status < 600; status++)
      expect(classifyReported(status, '').kind, `${status}`).not.toBe('unknown');
    expect(classifyReported(undefined, 'something new')).toMatchObject({ kind: 'provider', reason: 'something new' });
  });

  // Taken from OpenCode's own records.
  it.each([
    [404, `Not Found: {"status":404,"title":"Not Found","detail":"Function '8c55': Not found for account"}`, 'model'],
    [404, 'Provider returned error', 'model'],
    [401, 'User not found.', 'login'],
    [429, 'Provider returned error', 'usage'],
    [429, 'You exceeded your current quota, please check your plan', 'usage'],
    [400, 'Upstream request failed: Model is unavailable.', 'request'],
    [402, 'Payment required', 'billing'],
    [402, '', 'billing'],
    [406, 'Not acceptable', 'model'],
    [400, 'invalid_grant', 'login'],
    [400, 'refresh_token_reused', 'login'],
    [400, 'The response was filtered: content_filter', 'refused'],
    [undefined, 'finish_reason: length', 'truncated'],
    [500, 'boom', 'provider'],
    [400, "This model's maximum context length is 8192 tokens", 'context'],
  ])('%s %s is %s', (status, message, kind) => {
    expect(classifyReported(status, message)).toMatchObject({ kind });
  });

  it("reads Claude's names and OpenCode's numbers, until the agent works again", () => {
    noteSessionError('s', { error: 'model_not_found', last_assistant_message: 'API Error: 404' });
    expect(sessionError('s')).toMatchObject({ kind: 'model', reason: 'HTTP 404: API Error: 404' });
    noteSessionError('s', { status: 503, message: 'busy' });
    expect(sessionError('s')).toMatchObject({ kind: 'provider' });
    noteSessionError('s', {});
    expect(sessionError('s')).toMatchObject({ kind: 'provider', reason: 'the provider gave no reason' });
    clearSessionError('s');
    expect(sessionError('s')).toBeNull();
  });

  it('is read from the screen by its status when the CLI reports nothing', () => {
    expect(diagnoseSilence('Error: request failed with status 404 (gone)', false).kind).toBe('model');
    expect(diagnoseSilence('unexpected status 503 Service Unavailable', false).kind).toBe('provider');
    expect(diagnoseSilence('Wrote 404 lines', false).kind).toBe('unknown');
  });
});

describe('what an agent said, or did not', () => {
  const now = new Date(2026, 11, 27, 15, 0).getTime();
  const min = 60_000;

  it.each([
    ['Individual quota reached. Resets in 1h56m', 116],
    ['Your quota will reset after 2h7m; quota exceeded', undefined], // the limit is named after the time
    ["You've hit your usage limit. Upgrade to Pro\n  or try again at 5:02 PM.", 122],
    ["You've hit your usage limit. Try again at Dec 29th, 2026 3:00 PM.", 2 * 24 * 60],
    ['Usage limit. Try again in 3 days 4 hours 5 minutes', 3 * 24 * 60 + 245],
    ["You've hit your usage limit. Try again at 2:00 PM.", undefined], // already over: an old screen
    ['Rate limit. Please try again in 500ms', undefined],
    ['Rate limit. Please try again in 20s', undefined],
  ])('%s', (text, minutes) => {
    const v = classifyLimit(text, now)!;
    expect(v.kind).toBe('usage');
    expect(v.cooldownMs).toBe(minutes && minutes * min);
    expect(v.backoff).toBe(minutes ? undefined : true);
  });

  it('tells an empty balance from a full quota', () => {
    const v = classifyLimit('Your credit balance is too low')!;
    expect(v).toMatchObject({ kind: 'billing', cooldownMs: 60 * min });
    expect(v.backoff).toBeUndefined();
  });

  it('reads a refusal, a cut answer and a dead login only from an agent that failed to answer', () => {
    for (const [text, kind] of [
      ['finishReason: PROHIBITED_CONTENT', 'refused'],
      ["API Error: Claude's response exceeded the 32000 output token maximum.", 'truncated'],
      ['refresh_token_reused', 'login'],
    ]) {
      expect(classifyLimit(text)).toBeNull();
      expect(diagnoseSilence(text, false).kind).toBe(kind);
    }
  });

  it('knows a turn that ended without a word, only from a CLI that sends its last words', () => {
    clearSessionError('e');
    noteTurnEnd('e', { source: 'agent-stop-hook' });
    noteTurnEnd('e', { last_assistant_message: 'Done.' });
    expect(sessionError('e')).toBeNull();
    noteTurnEnd('e', { last_assistant_message: null });
    expect(sessionError('e')).toMatchObject({ kind: 'empty' });
    expect(worthRestart(sessionError('e')!)).toBe(true);
    // The cause a CLI reported is worth more than the silence that follows it.
    noteSessionError('e', { error: 'max_output_tokens', last_assistant_message: 'half a sente' });
    noteTurnEnd('e', { last_assistant_message: '' });
    expect(sessionError('e')).toMatchObject({ kind: 'truncated' });
    clearSessionError('e');
  });
});

describe('a worker that sits there without a word', () => {
  beforeEach(async () => {
    await fs.rm(agentsRoot(), { recursive: true, force: true });
    resetConclaveHubDbForTests();
  });

  it('is reminded after two minutes, and replaced by the next model two minutes later', async () => {
    await createAgent({ id: 'w', name: 'W', role: 'Builder' });
    let clock = 1_700_000_000_000;
    let n = 0;
    const began = clock;
    const said: string[] = [];
    const deps: DelegationDeps = {
      startWorker: async () => ({ sessionId: `idle-${++n}` }),
      sessionAlive: () => true,
      sessionCostUsd: () => 0,
      stopSession: async () => {},
      pulse: async () => ({ state: 'quiet', still: clock - began }),
      say: async (_id, text) => void said.push(text),
      whySilent: () => diagnoseSilence('a message in no list', false),
      pickCli: async (t) => ({ cli: 'opencode', model: `m${(t.triedClis ?? []).length + 1}` }),
      notify: () => {},
      now: () => clock,
    };
    const { task } = await delegate({ from: 'human', to: 'w', title: 'T', brief: 'B' }, deps);
    await tick(deps);
    clock += 119_000;
    await tick(deps);
    expect(said).toEqual([]);
    clock += 2_000;
    await tick(deps);
    clock += 119_000;
    await tick(deps);
    expect(said).toHaveLength(1);
    expect(await getTask(task.id)).toMatchObject({ model: 'm1' });
    clock += 2_000;
    await tick(deps);
    expect(await getTask(task.id)).toMatchObject({ state: 'running', model: 'm2' });
  });

  it('waits for the user at a dialog nobody knows: nothing is typed into it', async () => {
    await createAgent({ id: 'w', name: 'W', role: 'Builder' });
    let clock = 1_700_000_000_000;
    let screen = 'Select model\n ❯ 5. Haiku\n Enter to confirm · Esc to cancel';
    const said: string[] = [];
    const told: string[] = [];
    const deps: DelegationDeps = {
      startWorker: async () => ({ sessionId: 'menu-1' }),
      sessionAlive: () => true,
      sessionCostUsd: () => 0,
      stopSession: async () => {},
      pulse: async () => ({ state: 'quiet', still: 121_000 }),
      dialog: () => openDialog(screen),
      say: async (_id, text) => void said.push(text),
      tell: async (_t, text) => void told.push(inWords(text, false)),
      whySilent: () => diagnoseSilence(screen, false),
      pickCli: async () => ({ cli: 'opencode', model: 'm1' }),
      notify: () => {},
      now: () => clock,
    };
    const { task } = await delegate({ from: 'human', to: 'w', title: 'T', brief: 'B' }, deps);
    for (let i = 0; i < 3; i++) {
      await tick(deps);
      clock += 121_000;
    }
    expect(said).toEqual([]);
    expect(told).toEqual([expect.stringContaining('Select model')]);
    expect(await taskActivity((await getTask(task.id))!, deps)).toBe('waiting_answer');
    // Answered: from here the ordinary rules hold.
    screen = '❯ \n ⏵⏵ bypass permissions on · esc to interrupt';
    await tick(deps);
    expect(said).toHaveLength(1);
    expect(await getTask(task.id)).toMatchObject({ state: 'running', model: 'm1' });
  });

  it('does not take endless retries for work', async () => {
    const at = 1_700_000_000_000;
    const signs = (screen: string) => ({ screen, working: true, asks: false });
    const retry = (n: number) => signs(`✻ API error · retrying… · attempt ${n}/10\n❯ \n esc to interrupt`);
    await readPulse('r', retry(1), at);
    expect(await readPulse('r', retry(1), at + SILENT_MS - 1)).toMatchObject({ state: 'working' });
    expect(await readPulse('r', retry(4), at + SILENT_MS)).toEqual({ state: 'quiet', still: SILENT_MS });
    // Thinking may take longer.
    await readPulse('t', signs('✻ Tempering… (1s)'), at);
    expect(await readPulse('t', signs('✻ Tempering… (3m 2s)'), at + 3 * 60_000)).toMatchObject({ state: 'working' });
    expect(diagnoseSilence(retry(2).screen, false)).toMatchObject({ kind: 'provider' });
  });
});
