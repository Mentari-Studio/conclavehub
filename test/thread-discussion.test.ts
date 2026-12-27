/** Discuss in a thread (Live Room phase 6): agents take turns, the engine decides who speaks. */
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs/promises';
import { agentsRoot, createAgent } from '../src/agents/agent-store.js';
import { createWorkspace, type Workspace } from '../src/agents/workspace-store.js';
import { readThread } from '../src/agents/chat-store.js';
import Fastify from 'fastify';
import { createChatService } from '../src/web/chat-service.js';
import { registerChatRoutes } from '../src/web/routes/chat-routes.js';
import { installRouteErrorHandler } from '../src/web/route-error-handler.js';
import { resetConclaveHubDbForTests } from '../src/agents/conclavehub-db.js';
import {
  discussionTurnId,
  endDiscussion,
  nextTurn,
  startDiscussion,
  turnPrompt,
} from '../src/agents/thread-discussion.js';

const o = { workspace: 'w', channel: 'general', thread: 'm-1' };

describe('discussion turns (pure)', () => {
  it('goes round by round in order, then the summarizer, then ends', () => {
    let d = startDiscussion(
      { ...o, topic: 'Menu', participants: ['mira', 'lena', 'theo'], rounds: 2, summarizer: 'mira' },
      0
    );
    const order: string[] = [];
    while (d.phase !== 'ended') {
      order.push(`${d.phase === 'summary' ? 'sum' : d.round}:${d.current}`);
      d = nextTurn(d, 1);
    }
    expect(order).toEqual(['1:mira', '1:lena', '1:theo', '2:mira', '2:lena', '2:theo', 'sum:mira']);
    expect(d.endedReason).toBe('finished');
  });

  it('refuses invalid participant counts, clamps rounds and picks a summarizer from the participants', () => {
    expect(() => startDiscussion({ ...o, topic: 't', participants: ['a', 'a'], rounds: 1 }, 0)).toThrow();
    expect(() => startDiscussion({ ...o, topic: 't', participants: 'abcdefg'.split(''), rounds: 1 }, 0)).toThrow();
    const d = startDiscussion({ ...o, topic: 't', participants: ['a', 'b'], rounds: 9, summarizer: 'z' }, 0);
    expect(d.rounds).toBe(3);
    expect(d.summarizer).toBe('b');
    expect(nextTurn(endDiscussion(d, 'stopped'), 1).phase).toBe('ended');
  });

  it('the prompt carries the topic, the round and what was said since it started', () => {
    const d = startDiscussion({ ...o, topic: 'Pick a font', participants: ['a', 'b'], rounds: 1 }, 100);
    const msg = (ts: number, kind: 'agent' | 'human' | 'system', name: string, text: string) =>
      ({ id: 'm' + ts, channel: 'general', ts, author: { kind, id: name, name }, text }) as never;
    const p = turnPrompt(d, 'Shop', (id) => id.toUpperCase(), [
      msg(50, 'human', 'Boss', 'old'),
      msg(150, 'agent', 'A', 'Serif.'),
      msg(160, 'system', 'ConclaveHub', 'note'),
      msg(170, 'human', 'Boss', 'Keep it readable'),
    ]);
    expect(p).toContain('Topic: Pick a font');
    expect(p).toContain('Round 1 of 1');
    expect(p).not.toContain('one short sentence stating the outcome');
    expect(p).toContain('- A: Serif.');
    expect(p).toContain('- Boss (the user): Keep it readable');
    expect(p).not.toContain('old');
    expect(p).not.toContain('note');
    expect(p).toContain('channel "general", thread "m-1"');
  });

  it('a planning meeting ends without a question to the user and in their language', () => {
    const plan = startDiscussion({ ...o, topic: 'T', participants: ['a', 'b'], rounds: 1, adaptive: true }, 0);
    const p = turnPrompt({ ...plan, phase: 'summary' }, 'Shop', (id) => id, []);
    expect(p).toContain('Ask the user nothing');
    expect(p).not.toContain('open questions');
    expect(p.split('\n').at(-1)).toMatch(/language the user wrote in/);
    const open = turnPrompt({ ...plan, adaptive: undefined, phase: 'summary' }, 'Shop', (id) => id, []);
    expect(open).toContain('open questions');
    expect(open).not.toContain('Ask the user nothing');
  });
});

describe('discussion in the chat service', () => {
  let ws: Workspace;
  let prompts: { agent: string; text: string }[];
  let broadcast: string[];
  let clock = 1_000_000;
  const boss = { kind: 'human' as const, id: 'boss', name: 'Boss' };
  const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));
  const make = (turnMs = 60_000) =>
    createChatService({
      start: async (_ws, agent, prompt) => {
        prompts.push({ agent: agent.id, text: prompt });
        return `s-${agent.id}`;
      },
      send: async (id, prompt) => void prompts.push({ agent: id.slice(2), text: prompt }),
      alive: () => true,
      working: () => false,
      broadcast: (_ws, msg) => void broadcast.push(msg.text),
      discussionTurnMs: turnMs,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      persistSessions: false,
    });
  const said = () => prompts.filter((p) => p.text.startsWith('[ConclaveHub] Discussion')).map((p) => p.agent);

  beforeEach(async () => {
    await fs.rm(agentsRoot(), { recursive: true, force: true });
    resetConclaveHubDbForTests();
    for (const [id, name] of [
      ['mira', 'Mira'],
      ['lena', 'Lena'],
      ['theo', 'Theo'],
    ])
      await createAgent({ id, name });
    ws = await createWorkspace({ name: 'Shop', caseName: 'shop-d', lead: 'mira', agents: ['lena', 'theo'] });
    prompts = [];
    broadcast = [];
  });

  it('passes technical turns privately and publishes one summary, even without the lead', async () => {
    const chat = make();
    const root = await chat.postHuman(ws, { channel: 'general', text: '@Lena hi' }, boss);
    const at = { workspace: ws.id, channel: 'general', thread: root.id };
    await chat.startDiscussion(ws, { ...at, topic: 'Menu layout', participants: ['lena', 'theo'], rounds: 1 });
    await settle();
    expect(said()).toEqual(['lena']);
    const first = discussionTurnId(chat.discussion(at)!);
    await expect(
      chat.postAgent(
        ws,
        { id: 'theo', name: 'Theo' },
        {
          channel: 'general',
          thread: root.id,
          text: 'out of turn',
          discussionTurn: first,
        }
      )
    ).rejects.toThrow(/no longer accepting/);
    await expect(
      chat.postAgent(
        ws,
        { id: 'lena', name: 'Lena' },
        {
          channel: 'general',
          thread: root.id,
          text: 'forgot the turn id',
        }
      )
    ).rejects.toThrow(/discussion_turn/);
    await settle();
    expect(said()).toEqual(['lena']); // only the speaker moves it on
    expect(
      (await chat.postHuman(ws, { channel: 'general', thread: root.id, text: '@Theo two columns?' }, boss)).to
    ).toEqual([]);
    await chat.postAgent(
      ws,
      { id: 'lena', name: 'Lena' },
      {
        channel: 'general',
        thread: root.id,
        text: 'Two columns. ' + 'Implementation detail. '.repeat(130),
        discussionTurn: first,
      }
    );
    await settle();
    expect(said()).toEqual(['lena', 'theo']);
    expect(prompts.at(-1)!.text).toContain('Boss (the user): @Theo two columns?');
    expect(prompts.at(-1)!.text).toContain('Implementation detail. '.repeat(130));
    expect(chat.discussion(at)?.current).toBe('theo');
    await chat.postAgent(
      ws,
      { id: 'theo', name: 'Theo' },
      {
        channel: 'general',
        thread: root.id,
        text: 'Agree, use a single column on phones.',
        discussionTurn: discussionTurnId(chat.discussion(at)!),
      }
    );
    await settle();
    expect(said()).toEqual(['lena', 'theo', 'theo']);
    expect(chat.discussion(at)?.phase).toBe('summary');
    expect(prompts.at(-1)?.text).toContain('Agree, use a single column on phones.');
    expect((await readThread(ws.id, 'general', root.id)).map((m) => m.text)).toEqual([
      '@Lena hi',
      '@Theo two columns?',
    ]);
    const final = {
      channel: 'general',
      thread: root.id,
      text: 'Use two columns on desktop and one on phones.',
      discussionTurn: discussionTurnId(chat.discussion(at)!),
    };
    await expect(chat.postAgent(ws, { id: 'theo', name: 'Theo' }, final)).resolves.toMatchObject({
      discussionSummary: true,
    });
    await expect(chat.postAgent(ws, { id: 'theo', name: 'Theo' }, final)).rejects.toThrow(/no longer accepting/);
    await expect(
      chat.postAgent(
        ws,
        { id: 'theo', name: 'Theo', sessionId: 's-theo' },
        {
          channel: 'general',
          thread: root.id,
          text: 'late internal detail',
        }
      )
    ).rejects.toThrow(/discussion_turn/);
    const published = '**Discussion summary**\n\n' + final.text;
    expect(chat.discussion(at)?.phase).toBe('ended');
    expect((await readThread(ws.id, 'general', root.id)).map((m) => m.text)).toEqual([
      '@Lena hi',
      '@Theo two columns?',
      published,
    ]);
    expect(broadcast).toEqual(['@Lena hi', '@Theo two columns?', published]);
    expect((await chat.postHuman(ws, { channel: 'general', thread: root.id, text: '@Theo thanks' }, boss)).to).toEqual([
      'theo',
    ]);
    await settle();
    await expect(
      chat.postAgent(
        ws,
        { id: 'theo', name: 'Theo', sessionId: 's-theo' },
        {
          channel: 'general',
          thread: root.id,
          text: 'You are welcome.',
        }
      )
    ).resolves.toMatchObject({ text: 'You are welcome.' });
  });

  it('skips a speaker who does not answer in time, and Stop ends it', async () => {
    const chat = make(40);
    const root = await chat.postHuman(ws, { channel: 'general', text: '@Lena hi' }, boss);
    const at = { workspace: ws.id, channel: 'general', thread: root.id };
    await chat.startDiscussion(ws, { ...at, topic: 'x', participants: ['lena', 'theo'], rounds: 2 });
    await settle(120);
    expect(said().slice(0, 2)).toEqual(['lena', 'theo']);
    await expect(
      chat.startDiscussion(ws, { ...at, topic: 'y', participants: ['lena', 'theo'], rounds: 1 })
    ).rejects.toThrow(/already running/);
    await chat.stopDiscussion(ws, at);
    expect(chat.discussion(at)?.phase).toBe('ended');
    expect(chat.discussion(at)?.endedReason).toBe('stopped');
    expect((await readThread(ws.id, 'general', root.id)).map((m) => m.text)).toEqual(['@Lena hi']);
  });
});

describe('discussion routes', () => {
  it('start, read and stop over HTTP; refuses a DM thread, a bad body and an agent call', async () => {
    await fs.rm(agentsRoot(), { recursive: true, force: true });
    resetConclaveHubDbForTests();
    for (const [id, name] of [
      ['mira', 'Mira'],
      ['lena', 'Lena'],
    ])
      await createAgent({ id, name });
    const ws = await createWorkspace({ name: 'Shop', caseName: 'shop-r', lead: 'mira', agents: ['lena'] });
    let clock = 1;
    const chat = createChatService({
      start: async () => 's1',
      send: async () => {},
      alive: () => true,
      working: () => false,
      broadcast: () => {},
      persistSessions: false,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    const app = Fastify({ logger: false });
    installRouteErrorHandler(app);
    registerChatRoutes(app, chat);
    const root = await chat.postHuman(
      ws,
      { channel: 'general', text: 'plan' },
      { kind: 'human', id: 'boss', name: 'Boss' }
    );
    const url = `/api/workspaces/${ws.id}/channels/general/threads/${root.id}/discussion`;
    const body = { topic: 'Which stack?', participants: ['mira', 'lena'], rounds: 1 };
    expect((await app.inject({ method: 'GET', url })).json().data).toBeNull();
    expect((await app.inject({ method: 'POST', url, payload: { ...body, rounds: 9 } })).statusCode).toBe(400);
    expect(
      (await app.inject({ method: 'POST', url, payload: body, headers: { 'x-conclavehub-parent-session': 's1' } }))
        .statusCode
    ).toBe(403);
    const started = await app.inject({ method: 'POST', url, payload: body });
    expect(started.statusCode).toBe(200);
    expect(started.json().data.current).toBe('mira');
    expect((await app.inject({ method: 'POST', url, payload: body })).statusCode).not.toBe(200); // already running
    expect((await app.inject({ method: 'GET', url })).json().data.phase).toBe('turns');
    expect((await app.inject({ method: 'POST', url: url + '/stop' })).json().data.phase).toBe('ended');
    const dm = `/api/workspaces/${ws.id}/channels/dm-lena/threads/${root.id}/discussion`;
    expect((await app.inject({ method: 'POST', url: dm, payload: body })).statusCode).toBe(400);
    await app.close();
  });
});
