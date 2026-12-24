/** Live Room: what a thread's or a channel's room holds, and who may watch it. */
import { describe, it, expect } from 'vitest';
import { canWatchLiveRoom, liveRoomId, loadLiveRoom, parseLiveRoomId } from '../src/web/live-room.js';
import { startDiscussion } from '../src/agents/thread-discussion.js';
import type { Task } from '../src/agents/task-store.js';

const origin = { workspace: 'ws-1', channel: 'general', thread: 'm-abc123' };
const task = (id: string, over: Partial<Task>): Task => ({
  id,
  title: id,
  brief: id,
  from: 'mira',
  to: 'lena',
  depth: 1,
  state: 'done',
  attempts: 1,
  dedupeKey: id,
  createdAt: 1000,
  updatedAt: 1000,
  origin,
  ...over,
});

describe('live room id', () => {
  it('round-trips and refuses junk', () => {
    const mid = liveRoomId(origin);
    expect(parseLiveRoomId(mid)).toEqual(origin);
    for (const bad of ['live~a~b', 'live~a~B C~x', 'mt-abcd-123456', 'live~a~b~c/../d'])
      expect(parseLiveRoomId(bad)).toBeNull();
  });
});

describe('live room contents', () => {
  it('scopes Watch all to active work across threads in one channel', () => {
    const scope = { workspace: origin.workspace, channel: origin.channel };
    const mid = liveRoomId(scope);
    expect(parseLiveRoomId(mid)).toEqual(scope);
    const room = loadLiveRoom(mid, [
      task('running', { state: 'running', workerSessionId: 's-lena' }),
      task('queued', { state: 'queued', to: 'theo', origin: { ...origin, thread: 'm-next' } }),
      task('done', { to: 'closed' }),
      task('other-channel', { state: 'running', to: 'outside', origin: { ...origin, channel: 'elsewhere' } }),
      task('other-workspace', { state: 'running', to: 'outside', origin: { ...origin, workspace: 'ws-2' } }),
    ])!;
    expect(room.participants).toEqual(['mira', 'lena', 'theo']);
    expect(room.workers).toEqual({ lena: 's-lena' });
    expect(loadLiveRoom(mid, [task('done', {})])).toBeUndefined();
  });

  it('opens on a Discuss thread without delegated tasks and rejects discussions from a different thread', () => {
    const discussion = startDiscussion({ ...origin, topic: 'Review', participants: ['mira', 'lena'], rounds: 2 }, 50);
    expect(loadLiveRoom(liveRoomId(origin), [], discussion)).toMatchObject({
      participants: ['mira', 'lena'],
      startedAt: 50,
    });
    expect(loadLiveRoom(liveRoomId({ ...origin, thread: 'm-other' }), [], discussion)).toBeUndefined();
    expect(loadLiveRoom(liveRoomId(origin), [], { ...discussion, phase: 'ended' })).toBeUndefined();
  });

  it('has the thread agents as participants and watches each running worker session', () => {
    const tasks = [
      task('a', { to: 'lena', workerSessionId: 's-old', state: 'done', createdAt: 1000 }),
      task('b', { to: 'lena', workerSessionId: 's-run', state: 'running', createdAt: 2000 }),
      task('c', { to: 'lena', workerSessionId: 's-late', state: 'failed', createdAt: 3000 }),
      task('d', { from: 'lena', to: 'theo', workerSessionId: 's-theo', state: 'queued', createdAt: 4000 }),
      task('z', { to: 'arun', origin: { ...origin, thread: 'm-other' } }),
    ];
    const room = loadLiveRoom(liveRoomId(origin), tasks)!;
    expect(room.participants).toEqual(['mira', 'lena', 'theo']);
    expect(room.startedAt).toBe(1000);
    expect(room.workers).toEqual({ lena: 's-run', theo: 's-theo' });
    expect(loadLiveRoom(liveRoomId({ ...origin, thread: 'm-none' }), tasks)).toBeUndefined();
  });
});

describe('who may watch', () => {
  it('admins; never a disabled or locked account; members only where Pro admits them', () => {
    expect(canWatchLiveRoom({ username: 'a', role: 'admin' }, origin)).toBe(true);
    expect(canWatchLiveRoom({ username: 'a', role: 'admin', disabled: true }, origin)).toBe(false);
    expect(canWatchLiveRoom({ username: 'a', role: 'admin', mustChangePassword: true }, origin)).toBe(false);
    expect(canWatchLiveRoom(undefined, origin)).toBe(false);
    // Community Edition has no members (chat-access.ts), so a non-admin never watches.
    expect(canWatchLiveRoom({ username: 'm', role: 'user' }, origin)).toBe(false);
  });
});
