/** ConclaveHub chat delivery: who gets a message, one session + queue per agent, and #agent-chat threads. */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { dataPath } from '../src/config/instance.js';
import { agentsRoot, createAgent } from '../src/agents/agent-store.js';
import { createWorkspace, type Workspace } from '../src/agents/workspace-store.js';
import { readChannel, readThread } from '../src/agents/chat-store.js';
import {
  chatTurnOrigin,
  createChatService,
  deliveryPrompt,
  NoModelNow,
  resetTurnOriginCacheForTests,
  type ChatDeps,
} from '../src/web/chat-service.js';
import { correctedExpects, saysTheSame } from '../src/web/chat/messages.js';
import type { Task } from '../src/agents/task-store.js';
import { resetConclaveHubDbForTests } from '../src/agents/conclavehub-db.js';
import { CASES_DIR } from '../src/web/route-helpers.js';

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

  it('DM to that agent; a plain channel message to nobody; @lead and names to those named', async () => {
    const chat = service();
    expect((await chat.postHuman(ws, { channel: 'dm-coder', text: 'hi' }, boss)).to).toEqual(['coder']);
    expect((await chat.postHuman(ws, { channel: 'general', text: 'status?' }, boss)).to).toEqual([]);
    for (const text of ['@lead status?', '@Leader status?', '@Mira status?'])
      expect((await chat.postHuman(ws, { channel: 'general', text }, boss)).to).toEqual(['mira']);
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
    const root = await chat.postHuman(ws, { channel: 'general', text: '@lead build the site' }, boss);
    await settle();
    expect(prompts[0]).toContain('one short sentence stating the outcome');
    expect(prompts[0]).toContain('Markdown bullets');
    expect(deliveryPrompt(ws, { ...root, author: { ...root.author, bot: true } }, 'Integration')).not.toContain(
      'one short sentence stating the outcome'
    );
    const id = chat.sessionOf(ws.id, 'mira')!;
    expect(chatTurnOrigin(id)).toEqual({ workspace: ws.id, channel: 'general', thread: root.id });
    const other = await chat.postHuman(ws, { channel: 'general', text: '@lead and the logo' }, boss);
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
    const root = await chat.postHuman(ws, { channel: 'general', text: '@lead build the site' }, boss);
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
    await chat.postHuman(ws, { channel: 'general', text: '@lead first' }, boss);
    await settle();
    const id = chat.sessionOf(ws.id, 'mira')!;
    expect(chatTurnOrigin(id)).toBeDefined();
    working.add(id);
    await chat.postHuman(ws, { channel: 'general', text: '@lead second' }, boss);
    await settle();
    expect(chatTurnOrigin(id)).toBeUndefined();
    working.clear();
    clock += 100_000; // past the 90 s a just-prompted session gets to show it started working
    await chat.postHuman(ws, { channel: 'general', text: '@lead third' }, boss);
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
    const m = await chat.postHuman(ws, { channel: 'general', text: '@lead hello' }, boss);
    await settle();
    const thread = await readThread(ws.id, 'general', m.id);
    expect(thread[1]).toMatchObject({ author: { kind: 'system' }, text: expect.stringContaining('no quota') });
  });
});

describe('an agent nobody writes to', () => {
  it('gives its session back after two hours, not while it asks something, and starts again with what is on record', async () => {
    const prompts: string[] = [];
    const closed = new Set<string>();
    let asks = true;
    let n = 0;
    const over: Partial<ChatDeps> = {
      start: async (_ws, _a, prompt) => (prompts.push(prompt), `q-${++n}`),
      alive: (id) => !closed.has(id),
      asks: () => asks,
      stopSession: async (id) => void closed.add(id),
    };
    const chat = service(over);
    const root = await chat.postHuman(ws, { channel: 'general', text: '@coder count the menus' }, boss);
    await settle();
    clock += 60 * 60_000;
    expect(await chat.closeQuiet()).toEqual([]);
    clock += 61 * 60_000;
    expect(await chat.closeQuiet()).toEqual([]);
    asks = false;
    expect(await chat.closeQuiet()).toEqual(['q-1']);
    // Also after a restart in between.
    await service(over).postHuman(ws, { channel: 'general', thread: root.id, text: '@coder and now?' }, boss);
    await settle();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toMatch(/fresh conversation[^]*count the menus/);
  });
});

describe('the same answer in other words', () => {
  it('is known from real answers, and a correction is not one', () => {
    const file =
      'Tampilan halaman diatur di src/server.js (baris 10-12), karena HTML-nya ditulis langsung di dalam kode.';
    const shorter = 'Tampilan halaman diatur di `src/server.js` (baris 10), karena HTML-nya ditulis langsung di kode.';
    expect(saysTheSame(shorter, file)).toBe(true);
    const menu = 'Ada 2 menu di aplikasi ini: Kopi susu (Rp 18.000) dan Teh manis (Rp 6.000), sesuai `src/server.js`.';
    const same =
      'Ada 2 menu di aplikasi ini, yaitu Kopi susu (Rp18.000) dan Teh manis (Rp6.000), sesuai `src/server.js`.';
    expect(saysTheSame(same, menu)).toBe(true);
    expect(saysTheSame(same.replace('Rp6.000', 'Rp7.000'), menu)).toBe(false);
    expect(saysTheSame('Halaman ini tidak perlu login', 'Halaman ini perlu login')).toBe(false);
    expect(saysTheSame('Noted, saya cek dulu setelah tugas ini', file)).toBe(false);
  });
});

describe('no model has quota', () => {
  it('keeps the messages over a restart, says so once, and sends them in order when a model is back', async () => {
    let quota = false;
    const prompts: string[] = [];
    const over: Partial<ChatDeps> = {
      start: async (_ws, agent, prompt) => {
        if (!quota) throw new NoModelNow('quota: claude has 3% left (floor 10%)');
        prompts.push(prompt);
        return `s-${agent.id}`;
      },
      send: async (_id, prompt) => void prompts.push(prompt),
    };
    const chat = service(over);
    const root = await chat.postHuman(ws, { channel: 'general', text: '@coder first' }, boss);
    await settle();
    await chat.postHuman(ws, { channel: 'general', thread: root.id, text: '@coder second' }, boss);
    await settle();
    await chat.sendWaiting(); // still none: nothing lost, nothing said again
    const notes = async () =>
      (await readThread(ws.id, 'general', root.id)).filter((m) => m.author.kind === 'system').map((m) => m.text);
    expect(await notes()).toEqual([expect.stringMatching(/^Coder waits for a model: .+ The message is kept/)]);

    quota = true;
    const restarted = service(over);
    await restarted.sendWaiting();
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain('first');
    expect(prompts[1]).toContain('second');
    await restarted.sendWaiting();
    expect(prompts).toHaveLength(2);
    expect(await notes()).toHaveLength(1);
  });
});

describe('a chat session that saw the project before a task changed it', () => {
  it('is told which files changed since its last message, once', async () => {
    const dir = join(CASES_DIR, 'shop');
    await fs.mkdir(dir, { recursive: true });
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir });
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'start');
    const prompts: string[] = [];
    const chat = service({
      start: async (_ws, _agent, prompt) => (prompts.push(prompt), 's-1'),
      send: async (_id, prompt) => void prompts.push(prompt),
    });
    const say = async (text: string) => {
      await chat.postHuman(ws, { channel: 'dm-coder', text }, boss);
      await vi.waitFor(() => expect(prompts.at(-1)).toContain(text));
    };
    try {
      await say('one');
      await fs.writeFile(join(dir, 'index.html'), 'hi');
      git('add', '.');
      git('commit', '-q', '-m', 'page');
      await say('two');
      await say('three');
      expect(prompts.map((p) => p.includes('A\tindex.html'))).toEqual([false, true, false]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('a corrected test', () => {
  it('replaces the line it corrects and leaves the others to read', () => {
    const old = [
      'Mengubah stok di halaman laporan langsung terlihat di layar pesanan dalam 2 detik.',
      'Pesanan bisa dibuat hanya dengan keyboard.',
      'Jumlah minus ditolak.',
    ];
    const fixed = 'Mengubah stok di halaman laporan terlihat di layar pesanan paling lama dalam 5 detik.';
    expect(correctedExpects(old, [fixed])).toEqual([fixed, old[1], old[2]]);
    expect(correctedExpects(old, ['Server menolak kiriman kosong.'])).toEqual([
      ...old,
      'Server menolak kiriman kosong.',
    ]);
    expect(correctedExpects(old, [])).toEqual(old);
    expect(correctedExpects([], old)).toEqual(old);
  });
});

describe('an agent that finished before the next message came', () => {
  it('gets it at once when it was seen at work, and after the wait when it was not', async () => {
    for (const seen of [true, false]) {
      const chat = service({ sleep: async (ms) => void (clock += ms) });
      await chat.postHuman(ws, { channel: 'dm-coder', text: 'one' }, boss);
      await settle();
      const id = chat.sessionOf(ws.id, 'coder')!;
      if (seen) chat.notifyWorking(id);
      const before = clock;
      log = [];
      await chat.postHuman(ws, { channel: 'dm-coder', text: 'two' }, boss);
      await vi.waitFor(() => expect(log).toHaveLength(1));
      expect(clock - before > 60_000).toBe(!seen);
    }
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
    await chat.taskChanged({ ...task, state: 'failed', reason: 'by user' }, 'failed');
    expect((await readThread(ws.id, 'agent-chat', root.id)).at(-1)).toMatchObject({
      author: { kind: 'system' },
      text: "Coder couldn't finish: by user.",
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

  it.each([
    ['on an approved plan step', { planStepId: 'step-1' }],
    ['writing the tests', { testsFor: 'plan' }],
  ])('a worker %s never wakes the lead; a question is answered once by the server', async (_what, over) => {
    const chat = service();
    const t = await running(over);
    await chat.taskChanged(t, 'started');
    const coder = { id: 'coder', name: 'Coder', sessionId: 'w-coder' };
    await chat.postAgent(ws, coder, { channel: 'agent-chat', thread: t.id, text: 'Rencana: cek handler' });
    await settle();
    expect(log.filter((l) => l.includes('s-mira'))).toHaveLength(0);
    await chat.postAgent(ws, coder, { channel: 'agent-chat', thread: t.id, text: 'Pakai SQLite atau file?' });
    await chat.postAgent(ws, coder, { channel: 'agent-chat', thread: t.id, text: 'Halo?' });
    await settle();
    expect(log.filter((l) => l.includes('s-mira'))).toHaveLength(0);
    expect(log.filter((l) => l.startsWith('send w-coder'))).toEqual([
      'send w-coder [ConclaveHub] Nobody answers questions w',
    ]);
  });

  it('a ping for a busy agent goes to its task session now and its chat session after the task', async () => {
    const given: string[] = [];
    const chat = service({
      start: async (_ws, agent, prompt) => {
        given.push(prompt);
        log.push(`start s-${agent.id}-1 prompt`);
        return `s-${agent.id}-1`;
      },
    });
    const t = await running();
    await chat.taskChanged(t, 'started');
    const m = await chat.postHuman(ws, { channel: 'general', text: '@coder ide baru: dark mode' }, boss);
    await settle();
    expect(m.to).toEqual(['coder']);
    expect(log).toEqual(['send w-coder [ConclaveHub] While you work on task "Fi']);
    // It answered there from its task session: it is told so, not asked twice.
    const coder = { id: 'coder', name: 'Coder', sessionId: 'w-coder' };
    await chat.postAgent(ws, coder, { channel: 'general', thread: m.id, text: 'Bisa, dua warna saja' });
    const { applyTaskEvent } = await import('../src/agents/task-store.js');
    const done = await applyTaskEvent(t.id, {
      type: 'result',
      result: { status: 'done', summary: 'Fixed', files: [], evidence: [] },
      now: clock,
    });
    await chat.taskChanged(done, 'done');
    await settle();
    expect(log.at(-1)).toMatch(/^start s-coder-\d+ prompt$/);
    expect(given.at(-1)).toMatch(
      /already answered in that thread[^\n]*\n- Bisa, dua warna saja\n.*WITHOUT calling post_message/
    );
    const again = { ...coder, sessionId: 's-coder-1' };
    const post = (text: string) => chat.postAgent(ws, again, { channel: 'general', thread: m.id, text });
    const count = async () => (await readThread(ws.id, 'general', m.id)).length;
    const before = await count();
    await post('Bisa: dua warna saja.');
    expect(await count()).toBe(before);
    await post('Bisa: dua warna saja.'); // held back once, never for good
    expect(await count()).toBe(before + 1);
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
