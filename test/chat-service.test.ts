/** ConclaveHub chat delivery: who gets a message, one session + queue per agent, and #agent-chat threads. */
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs/promises';
import { dataPath } from '../src/config/instance.js';
import { agentsRoot, createAgent } from '../src/agents/agent-store.js';
import { createWorkspace, type Workspace } from '../src/agents/workspace-store.js';
import { readChannel, readThread } from '../src/agents/chat-store.js';
import {
  chatTurnOrigin,
  createChatService,
  deliveryPrompt,
  resetTurnOriginCacheForTests,
  type ChatDeps,
} from '../src/web/chat-service.js';
import type { Task } from '../src/agents/task-store.js';
import { resetConclaveHubDbForTests } from '../src/agents/conclavehub-db.js';

const boss = { kind: 'human' as const, id: 'boss', name: 'Boss' };
let ws: Workspace;
let log: string[];
let working: Set<string>;
let clock: number;
let n: number;
let failStart: boolean;

function service(over: Partial<ChatDeps> = {}) {
  const deps: ChatDeps = {
    start: async (_ws, agent, prompt) => {
      if (failStart) throw new Error('no quota');
      const id = `s-${agent.id}-${++n}`;
      log.push(`start ${id} ${prompt.includes('[ConclaveHub]') ? 'prompt' : '?'}`);
      return id;
    },
    send: async (id, prompt) => void log.push(`send ${id} ${prompt.split('\n')[0].slice(0, 40)}`),
    alive: () => true,
    working: (id) => working.has(id),
    broadcast: () => {},
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      working.clear(); // the agent finishes while we wait
    },
    ...over,
  };
  return createChatService(deps);
}

const settle = () => new Promise((r) => setTimeout(r, 30));

beforeEach(async () => {
  await fs.rm(agentsRoot(), { recursive: true, force: true });
  resetConclaveHubDbForTests();
  for (const [id, name] of [
    ['mira', 'Mira'],
    ['coder', 'Coder'],
    ['analyst', 'Analyst'],
  ])
    await createAgent({ id, name });
  ws = await createWorkspace({ name: 'Shop', caseName: 'shop', lead: 'mira', agents: ['coder', 'analyst'] });
  log = [];
  working = new Set();
  clock = 1_000_000;
  n = 0;
  failStart = false;
});

describe('who gets a message', () => {
  it('stores replies under a reached token limit without waking agents, including Discuss', async () => {
    let limitedThread: string;
    const chat = service({ threadBudgetReached: (origin) => origin.thread === limitedThread });
    const root = await chat.postHuman(ws, { channel: 'general', text: '@here Budget test' }, boss);
    limitedThread = root.id;
    const reply = await chat.postHuman(ws, { channel: 'general', thread: root.id, text: '@Coder check' }, boss);
    expect(reply.to).toEqual([]);
    expect((await readThread(ws.id, 'general', root.id)).at(-1)?.id).toBe(reply.id);
    await expect(
      chat.startDiscussion(ws, {
        workspace: ws.id,
        channel: 'general',
        thread: root.id,
        topic: 'Budget test',
        participants: ['coder', 'analyst'],
        rounds: 1,
      })
    ).rejects.toThrow('Thread token limit reached');
    expect(log).toEqual([]);
  });

  it('DM to that agent; plain channel message to the lead; mentions to the named', async () => {
    const chat = service();
    expect((await chat.postHuman(ws, { channel: 'dm-coder', text: 'hi' }, boss)).to).toEqual(['coder']);
    expect((await chat.postHuman(ws, { channel: 'general', text: 'status?' }, boss)).to).toEqual(['mira']);
    expect((await chat.postHuman(ws, { channel: 'general', text: '@Analyst @coder look' }, boss)).to).toEqual([
      'analyst',
      'coder',
    ]);
  });

  it('@channel, @here and @all wake no agent unless one is named too (owner decision 2026-12-09)', async () => {
    const chat = service();
    expect((await chat.postHuman(ws, { channel: 'general', text: '@channel deploy at 5' }, boss)).to).toEqual([]);
    expect((await chat.postHuman(ws, { channel: 'general', text: 'heads up @HERE' }, boss)).to).toEqual([]);
    expect((await chat.postHuman(ws, { channel: 'general', text: '@all and @coder check' }, boss)).to).toEqual([
      'coder',
    ]);
    const root = await chat.postHuman(ws, { channel: 'general', text: '@coder plan' }, boss);
    await chat.postAgent(ws, { id: 'coder', name: 'Coder' }, { channel: 'general', thread: root.id, text: 'ok' });
    expect((await chat.postHuman(ws, { channel: 'general', thread: root.id, text: '@all fyi' }, boss)).to).toEqual([]);
  });

  it('wake: false stores and shows the message but wakes no agent (member without the right)', async () => {
    const chat = service();
    const m = await chat.postHuman(ws, { channel: 'general', text: '@coder look' }, boss, { wake: false });
    expect(m.to).toEqual([]);
    expect(m.text).toBe('@coder look');
  });

  it('a read-only channel wakes no agent, even one named, and refuses agent posts', async () => {
    const chat = service();
    const ro = { ...ws, channels: [...ws.channels, { id: 'news', topic: '', readOnly: true }] };
    expect((await chat.postHuman(ro, { channel: 'news', text: '@coder release is out' }, boss)).to).toEqual([]);
    await expect(
      chat.postAgent(ro, { id: 'coder', name: 'Coder' }, { channel: 'news', text: 'thanks' })
    ).rejects.toThrow(/read-only/);
  });

  it('a thread reply reaches the agents that spoke in it; agent posts reach nobody', async () => {
    const chat = service();
    const root = await chat.postHuman(ws, { channel: 'general', text: '@coder plan' }, boss);
    await chat.postAgent(ws, { id: 'coder', name: 'Coder' }, { channel: 'general', thread: root.id, text: 'ok' });
    await settle();
    const before = log.length;
    const r = await chat.postHuman(ws, { channel: 'general', thread: root.id, text: 'go' }, boss);
    expect(r.to).toEqual(['coder']);
    await settle();
    expect(log.length).toBe(before + 1); // the reply only; the agent's post triggered nothing
    await expect(chat.postAgent(ws, { id: 'coder', name: 'Coder' }, { channel: 'dm-mira', text: 'x' })).rejects.toThrow(
      /DM/
    );
  });
});

describe('turn origin (Live Room: the thread a chat turn answers)', () => {
  it('follows the thread of each delivered message, root or reply', async () => {
    const prompts: string[] = [];
    const chat = service({
      start: async (_ws, _agent, prompt) => {
        prompts.push(prompt);
        return 's-mira';
      },
    });
    const root = await chat.postHuman(ws, { channel: 'general', text: 'build the site' }, boss);
    await settle();
    expect(prompts[0]).toContain('one short sentence stating the outcome');
    expect(prompts[0]).toContain('Markdown bullets');
    expect(deliveryPrompt(ws, { ...root, author: { ...root.author, bot: true } }, 'Integration')).not.toContain(
      'one short sentence stating the outcome'
    );
    const id = chat.sessionOf(ws.id, 'mira')!;
    expect(chatTurnOrigin(id)).toEqual({ workspace: ws.id, channel: 'general', thread: root.id });
    const other = await chat.postHuman(ws, { channel: 'general', text: 'and the logo' }, boss);
    await settle();
    expect(chatTurnOrigin(id)).toEqual({ workspace: ws.id, channel: 'general', thread: other.id });
    await chat.postAgent(ws, { id: 'mira', name: 'Mira' }, { channel: 'general', thread: root.id, text: 'on it' });
    await chat.postHuman(ws, { channel: 'general', thread: root.id, text: 'go' }, boss);
    await settle();
    expect(chatTurnOrigin(id)).toEqual({ workspace: ws.id, channel: 'general', thread: root.id });
    expect(chatTurnOrigin(undefined)).toBeUndefined();
  });

  it('survives a server restart: a fresh service reads the stored mark', async () => {
    const chat = service();
    const root = await chat.postHuman(ws, { channel: 'general', text: 'build the site' }, boss);
    await settle();
    const id = chat.sessionOf(ws.id, 'mira');
    resetTurnOriginCacheForTests(); // what a restart loses: the in-memory map
    expect(chatTurnOrigin(id)).toEqual({ workspace: ws.id, channel: 'general', thread: root.id });
  });

  it('a delivery that found the agent still busy, or a meeting turn, leaves no origin', async () => {
    const chat = service({
      maxWaitMs: 2000,
      sleep: async (ms) => {
        clock += ms; // the agent never finishes
      },
    });
    await chat.postHuman(ws, { channel: 'general', text: 'first' }, boss);
    await settle();
    const id = chat.sessionOf(ws.id, 'mira')!;
    expect(chatTurnOrigin(id)).toBeDefined();
    working.add(id);
    await chat.postHuman(ws, { channel: 'general', text: 'second' }, boss);
    await settle();
    expect(chatTurnOrigin(id)).toBeUndefined();
    working.clear();
    clock += 100_000; // past the 90 s a just-prompted session gets to show it started working
    await chat.postHuman(ws, { channel: 'general', text: 'third' }, boss);
    await settle();
    expect(chatTurnOrigin(id)).toBeDefined();
    await chat.deliver(ws, 'mira', 'meeting turn');
    expect(chatTurnOrigin(id)).toBeUndefined();
  });
});

describe('sessions and queue', () => {
  it('first message starts the session, later ones wait for idle and are typed in', async () => {
    const chat = service();
    await chat.postHuman(ws, { channel: 'dm-coder', text: 'one' }, boss);
    await settle();
    const id = chat.sessionOf(ws.id, 'coder')!;
    expect(log).toEqual([`start ${id} prompt`]);
    working.add(id);
    await chat.postHuman(ws, { channel: 'dm-coder', text: 'two' }, boss);
    await chat.postHuman(ws, { channel: 'dm-coder', text: 'three' }, boss);
    await settle();
    expect(log.slice(1)).toEqual([
      `send ${id} [ConclaveHub] New message for you in wor`,
      `send ${id} [ConclaveHub] New message for you in wor`,
    ]);
    expect(chat.sessionOf(ws.id, 'coder')).toBe(id);
  });

  it('a failed start is posted back in the thread', async () => {
    failStart = true;
    const chat = service();
    const m = await chat.postHuman(ws, { channel: 'general', text: 'hello' }, boss);
    await settle();
    const thread = await readThread(ws.id, 'general', m.id);
    expect(thread[1]).toMatchObject({ author: { kind: 'system' }, text: expect.stringContaining('no quota') });
  });
});

describe('#agent-chat threads', () => {
  const task = {
    id: 't-12345678',
    title: 'Fix login',
    brief: 'The button does nothing',
    ask: 'Coder, tolong benerin tombol login ya.',
    from: 'mira',
    to: 'coder',
    caseName: 'shop',
    state: 'queued',
    attempts: 1,
  } as Task;
  const result = { status: 'done' as const, summary: 'Fixed', files: ['a.ts'], evidence: [] };

  it('a hand-off is the sender chat line with a live card; status changes are not replies', async () => {
    const chat = service();
    await chat.taskChanged(task, 'created');
    await chat.taskChanged({ ...task, state: 'running' }, 'started');
    await chat.taskChanged({ ...task, state: 'running', reason: 'limit on x' }, 'rerouted');
    await chat.taskChanged({ ...task, state: 'done', result }, 'done');
    await chat.taskChanged({ ...task, caseName: 'elsewhere' }, 'created'); // no workspace: ignored
    const { messages } = await readChannel(ws.id, 'agent-chat');
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      author: { id: 'mira' },
      taskId: task.id,
      text: '@coder Coder, tolong benerin tombol login ya.',
      task: { state: 'done', title: 'Fix login', to: 'coder', toName: 'Coder', chat: true },
      replies: { count: 1 },
    });
    expect(messages[0].text).not.toContain('The button does nothing');
    const thread = await readThread(ws.id, 'agent-chat', messages[0].id);
    expect(thread.map((m) => [m.author.id, m.text])).toEqual([
      ['mira', messages[0].text],
      ['coder', 'Fixed\n\n📎 1 file: `a.ts`'],
    ]);
  });

  it('a blocked card names who it waits for, not task ids', async () => {
    const chat = service();
    const { createTask } = await import('../src/agents/task-store.js');
    const { task: up } = await createTask({
      title: 'Copy',
      brief: 'c',
      from: 'mira',
      to: 'analyst',
      caseName: 'shop',
      depth: 1,
    });
    await chat.taskChanged(
      { ...task, state: 'blocked', dependsOn: [up.id], reason: `waiting on ${up.id}` } as Task,
      'created'
    );
    expect((await readChannel(ws.id, 'agent-chat')).messages[0].task?.reason).toBe('waiting on Analyst (Copy)');
  });

  it('changes landing at once make one root, in order', async () => {
    const chat = service();
    await Promise.all([chat.taskChanged(task, 'created'), chat.taskChanged({ ...task, state: 'running' }, 'started')]);
    const { messages } = await readChannel(ws.id, 'agent-chat');
    expect(messages).toHaveLength(1);
    expect(messages[0].task?.state).toBe('running');
  });

  it('a checked result is the checker reply, not the report again', async () => {
    const chat = service();
    await chat.taskChanged({ ...task, state: 'review', result }, 'review');
    await chat.taskChanged({ ...task, state: 'done', result, checkedBy: 'mira' }, 'done');
    const root = (await readChannel(ws.id, 'agent-chat')).messages[0];
    const thread = await readThread(ws.id, 'agent-chat', root.id);
    expect(thread.slice(1).map((m) => [m.author.id, m.text])).toEqual([
      ['coder', 'Fixed\n\n📎 1 file: `a.ts`'],
      ['mira', 'Checked, looks good 👍'],
    ]);
    await chat.taskChanged({ ...task, state: 'failed', reason: 'timeout' }, 'failed');
    expect((await readThread(ws.id, 'agent-chat', root.id)).at(-1)).toMatchObject({
      author: { kind: 'system' },
      text: "Coder couldn't finish: it ran past its deadline.",
    });
  });
});

describe('talking in a task thread', () => {
  async function running(over: Partial<Task> = {}) {
    const { createTask, applyTaskEvent } = await import('../src/agents/task-store.js');
    const { task } = await createTask({
      title: 'Fix login',
      brief: 'b',
      ask: 'Coder, tolong ya',
      from: 'mira',
      to: 'coder',
      caseName: 'shop',
      depth: 1,
      ...over,
    });
    return applyTaskEvent(task.id, { type: 'start', sessionId: 'w-coder', cli: 'claude', now: clock });
  }

  it('the plan reaches the sender once; the sender reply reaches the worker and counts as waiting', async () => {
    const chat = service();
    const t = await running();
    await chat.taskChanged(t, 'started');
    await chat.postAgent(
      ws,
      { id: 'coder', name: 'Coder', sessionId: 'w-coder' },
      { channel: 'agent-chat', thread: t.id, text: 'Siap! Rencana:\n- cek handler' }
    );
    await chat.postAgent(
      ws,
      { id: 'coder', name: 'Coder', sessionId: 'w-coder' },
      { channel: 'agent-chat', thread: t.id, text: 'Update: handler ketemu' }
    );
    await settle();
    expect(log.filter((l) => l.includes('s-mira'))).toHaveLength(1); // the plan only, never the update
    const root = (await readChannel(ws.id, 'agent-chat')).messages[0];
    await chat.postAgent(
      ws,
      { id: 'mira', name: 'Mira' },
      { channel: 'agent-chat', thread: root.id, text: 'Sip, cek mobile juga' }
    );
    await settle();
    expect(log).toContain('send w-coder [ConclaveHub] Mira replied in the thread');
    expect((await readChannel(ws.id, 'agent-chat')).messages[0].task?.waiting).toBe(1);
    await chat.postAgent(
      ws,
      { id: 'coder', name: 'Coder', sessionId: 'w-coder' },
      { channel: 'agent-chat', thread: t.id, text: 'Oke, noted' }
    );
    expect((await readChannel(ws.id, 'agent-chat')).messages[0].task?.waiting).toBe(0);
  });

  it('a worker on an approved plan step wakes the lead with a question, not with its plan', async () => {
    const chat = service();
    const t = await running({ planStepId: 'step-1' });
    await chat.taskChanged(t, 'started');
    const coder = { id: 'coder', name: 'Coder', sessionId: 'w-coder' };
    await chat.postAgent(ws, coder, { channel: 'agent-chat', thread: t.id, text: 'Rencana: cek handler' });
    await settle();
    expect(log.filter((l) => l.includes('s-mira'))).toHaveLength(0);
    await chat.postAgent(ws, coder, { channel: 'agent-chat', thread: t.id, text: 'Pakai SQLite atau file?' });
    await settle();
    expect(log.filter((l) => l.includes('s-mira'))).toHaveLength(1);
  });

  it('a ping for a busy agent goes to its task session now and its chat session after the task', async () => {
    const chat = service();
    const t = await running();
    await chat.taskChanged(t, 'started');
    const m = await chat.postHuman(ws, { channel: 'general', text: '@coder ide baru: dark mode' }, boss);
    await settle();
    expect(m.to).toEqual(['coder']);
    expect(log).toEqual(['send w-coder [ConclaveHub] While you work on task "Fi']);
    const { applyTaskEvent } = await import('../src/agents/task-store.js');
    const done = await applyTaskEvent(t.id, {
      type: 'result',
      result: { status: 'done', summary: 'Fixed', files: [], evidence: [] },
      now: clock,
    });
    await chat.taskChanged(done, 'done');
    await settle();
    expect(log.at(-1)).toMatch(/^start s-coder-\d+ prompt$/);
  });

  it('a worker post in #agent-chat with no thread lands in its task thread', async () => {
    const chat = service();
    const t = await running();
    await chat.taskChanged(t, 'started');
    await chat.postAgent(
      ws,
      { id: 'coder', name: 'Coder', sessionId: 'w-coder' },
      { channel: 'agent-chat', text: 'Noted' }
    );
    const { messages } = await readChannel(ws.id, 'agent-chat');
    expect(messages).toHaveLength(1);
    expect(messages[0].replies?.count).toBe(1);
  });

  it('a restart keeps the relayed plan and the waiting ping', async () => {
    const before = service();
    const t = await running();
    await before.taskChanged(t, 'started');
    const coder = { id: 'coder', name: 'Coder', sessionId: 'w-coder' };
    await before.postAgent(ws, coder, { channel: 'agent-chat', thread: t.id, text: 'Rencana: cek handler' });
    await before.postHuman(ws, { channel: 'general', text: '@coder ide baru' }, boss);
    await settle();
    const after = service(); // a new process: nothing in memory
    await after.postAgent(ws, coder, { channel: 'agent-chat', thread: t.id, text: 'Update lagi' });
    await settle();
    expect(log.filter((l) => l.includes('s-mira'))).toHaveLength(1);
    const { applyTaskEvent } = await import('../src/agents/task-store.js');
    const done = await applyTaskEvent(t.id, {
      type: 'result',
      result: { status: 'done', summary: 'Fixed', files: [], evidence: [] },
      now: clock,
    });
    await after.taskChanged(done, 'done');
    await settle();
    expect(log.at(-1)).toMatch(/^start s-coder-\d+ prompt$/);
  });
});
