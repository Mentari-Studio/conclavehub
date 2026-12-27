/** Live Room phase 2: a thread's recap once all its tasks ended (text, and posted once by the chat service). */
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs/promises';
import { agentsRoot, createAgent } from '../src/agents/agent-store.js';
import { createWorkspace, type Workspace } from '../src/agents/workspace-store.js';
import { readThread } from '../src/agents/chat-store.js';
import { applyTaskEvent, createTask, type Task } from '../src/agents/task-store.js';
import { endedThreadTasks, recapText, unproven } from '../src/agents/thread-recap.js';
import { createChatService } from '../src/web/chat-service.js';
import { resetConclaveHubDbForTests } from '../src/agents/conclavehub-db.js';

const origin = { workspace: 'ws-1', channel: 'general', thread: 'm-root' };
const task = (over: Partial<Task>): Task => ({
  id: 't-x',
  title: 'Build the menu',
  brief: 'b',
  from: 'mira',
  to: 'lena',
  depth: 1,
  state: 'done',
  attempts: 1,
  dedupeKey: 'k',
  createdAt: 0,
  updatedAt: 0,
  origin,
  ...over,
});

describe('recap text', () => {
  it('is null while work is open; lists each task, files once, and the outcome', () => {
    const a = task({
      id: 'a',
      endedAt: 18 * 60_000,
      result: { status: 'done', summary: 'Menu built.', files: ['/x/index.html', '/x/style.css'], evidence: [] },
    });
    const b = task({
      id: 'b',
      to: 'theo',
      title: 'Test it',
      state: 'failed',
      reason: 'contrast 3.9:1',
      createdAt: 60_000,
      result: { status: 'failed', summary: 'x', files: ['/wt/2/style.css'], evidence: [] },
    });
    const open = task({ id: 'c', state: 'running' });
    expect(endedThreadTasks([a, open], origin)).toBeNull();
    expect(endedThreadTasks([a, task({ id: 'z', origin: { ...origin, thread: 'm-2' } })], origin)).toEqual([a]);
    const text = recapText([b, a], (id) => id.toUpperCase());
    expect(text.split('\n')).toEqual([
      '**Work finished with failures** · 18 min · 1/2 tasks done · 1 failed',
      '',
      '- **LENA** · Build the menu: Menu built.',
      '- **THEO** · Test it: Failed: contrast 3.9:1',
      '',
      'Files: `style.css`, `index.html`',
    ]);
  });

  it('says what is not proven: a red check that was accepted, and tests nobody else wrote', () => {
    const red = task({ id: 'a', planStepId: 'step-1', endedAt: 100, check: { ok: false, what: 'npm test' } });
    const writer = task({ id: 'w', testsFor: 'step-1', state: 'failed' });
    expect(unproven([red])).toEqual(['"Build the menu" was accepted while its automatic check was red (npm test).']);
    expect(unproven([red, writer])).toHaveLength(2);
    expect(recapText([red], (id) => id)).toMatch(/^\*\*Work finished, but not fully proven\*\*[^]*\*\*Not proven:\*\*/);
    // The writer was asked again and delivered; a later step's check was green over all of it.
    const again = task({ id: 'w2', testsFor: 'step-1' });
    const later = task({ id: 'b', planStepId: 'step-2', endedAt: 200, check: { ok: true, what: 'npm test' } });
    expect(unproven([red, writer, again, later])).toEqual([]);
    const half = task({ id: 'h', endedAt: 100, result: { status: 'partial', summary: '', files: [], evidence: [] } });
    expect(unproven([half])).toHaveLength(1);
    expect(unproven([half, later])).toEqual([]);
    expect(recapText([later], (id) => id, true, [], true)).toMatch(
      /^\*\*Pekerjaan selesai\*\* · .* · 1\/1 tugas selesai/
    );
    // Nothing was accepted yet, or no check exists: no claim either way.
    expect(unproven([{ ...red, state: 'review' }, task({})])).toEqual([]);
  });

  it('says stopped when the user stopped everything', () => {
    expect(recapText([task({ state: 'cancelled', endedAt: 60_000 })], (id) => id)).toMatch(/^\*\*Work stopped\*\*/);
  });
});

describe('recap in the thread', () => {
  let ws: Workspace;
  beforeEach(async () => {
    await fs.rm(agentsRoot(), { recursive: true, force: true });
    resetConclaveHubDbForTests();
    for (const [id, name] of [
      ['mira', 'Mira'],
      ['lena', 'Lena'],
    ])
      await createAgent({ id, name });
    ws = await createWorkspace({ name: 'Shop', caseName: 'shop', lead: 'mira', agents: ['lena'] });
  });

  it('is posted once, when the last task of the thread ends', async () => {
    const chat = createChatService({
      start: async () => 's-1',
      send: async () => {},
      alive: () => true,
      working: () => false,
      broadcast: () => {},
    });
    const root = await chat.postHuman(
      ws,
      { channel: 'general', text: 'build the site' },
      { kind: 'human', id: 'boss', name: 'Boss' }
    );
    const from = { workspace: ws.id, channel: 'general', thread: root.id };
    const mk = async (brief: string) =>
      (await createTask({ title: brief, brief, from: 'mira', to: 'lena', caseName: 'shop', depth: 1, origin: from }))
        .task;
    const one = await mk('one');
    const two = await mk('two');
    const finish = async (t: Task) => {
      await applyTaskEvent(t.id, { type: 'start', sessionId: `w-${t.id}`, cli: 'claude', now: 1 });
      return applyTaskEvent(t.id, {
        type: 'result',
        result: { status: 'done', summary: `${t.brief} done`, files: [], evidence: [] },
        now: 2,
      });
    };
    const recaps = async () =>
      (await readThread(ws.id, 'general', root.id)).filter(
        (m) => m.author.kind === 'system' && m.text.startsWith('**Work')
      );
    await chat.taskChanged(await finish(one), 'done');
    expect(await recaps()).toHaveLength(0); // two is still open
    const ended = await finish(two);
    await chat.taskChanged(ended, 'done');
    await chat.taskChanged(ended, 'done'); // a second terminal report of the same end
    const posted = await recaps();
    expect(posted).toHaveLength(1);
    expect(posted[0].text).toContain('2/2 tasks done');
    expect(posted[0].text).toContain('- **Lena** · one: one done');
  });
});
