/** A failed provider call is judged by its status, and one nobody has seen before still moves the work on. */
import { beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import { agentsRoot, createAgent } from '../src/agents/agent-store.js';
import { resetConclaveHubDbForTests } from '../src/agents/conclavehub-db.js';
import { delegate, tick, type DelegationDeps } from '../src/agents/delegation.js';
import { classifyReported, diagnoseSilence } from '../src/agents/limit-rules.js';
import { clearSessionError, noteSessionError, sessionError } from '../src/agents/session-errors.js';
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
    [402, 'Payment required', 'usage'],
    [500, 'boom', 'provider'],
    [400, "This model's maximum context length is 8192 tokens", 'request'],
  ])('%i %s is %s', (status, message, kind) => {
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

describe('a worker that sits there without a word', () => {
  beforeEach(async () => {
    await fs.rm(agentsRoot(), { recursive: true, force: true });
    resetConclaveHubDbForTests();
  });

  it('is replaced by the next model after five minutes, even when nothing explains it', async () => {
    await createAgent({ id: 'w', name: 'W', role: 'Builder' });
    let clock = 1_700_000_000_000;
    let n = 0;
    const deps: DelegationDeps = {
      startWorker: async () => ({ sessionId: `idle-${++n}` }),
      sessionAlive: () => true,
      sessionCostUsd: () => 0,
      stopSession: async () => {},
      sessionBusy: async () => false,
      whySilent: () => diagnoseSilence('a message in no list', false),
      pickCli: async (t) => ({ cli: 'opencode', model: `m${(t.triedClis ?? []).length + 1}` }),
      notify: () => {},
      now: () => clock,
    };
    const { task } = await delegate({ from: 'human', to: 'w', title: 'T', brief: 'B' }, deps);
    await tick(deps);
    clock += 4 * 60_000;
    await tick(deps);
    expect(await getTask(task.id)).toMatchObject({ model: 'm1' });
    clock += 61_000;
    await tick(deps);
    expect(await getTask(task.id)).toMatchObject({ state: 'running', model: 'm2' });
  });
});
