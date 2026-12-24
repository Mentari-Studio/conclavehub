/** Live Room phase 3 (frontend): which session each agent is watched in. */
import { describe, it, expect } from 'vitest';

import { liveRoomId, roomSessions } from '../src/web/public/conclavehub/live-room/thread-live.js';

describe('live room (frontend)', () => {
  it('names the room like the server', () => {
    expect(liveRoomId({ workspace: 'w', channel: 'general', thread: 'm-1' })).toBe('live~w~general~m-1');
  });

  it('watches a running worker session first, else the chat session', () => {
    const tasks = [
      { to: 'lena', state: 'done', workerSessionId: 's-old', createdAt: 1 },
      { to: 'lena', state: 'running', workerSessionId: 's-run', createdAt: 2 },
      { to: 'theo', state: 'queued', createdAt: 3 },
    ];
    const chat = { mira: { sessionId: 's-mira' }, lena: { sessionId: 's-lena-chat' }, theo: null };
    expect(roomSessions(tasks, chat)).toEqual({
      mira: { sessionId: 's-mira' },
      lena: { sessionId: 's-run', working: true },
    });
  });
});
