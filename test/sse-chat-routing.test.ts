/**
 * @fileoverview Multi-user routing of chat SSE events (server.ts `deriveSseHint`): a channel message goes to
 * the workspace's audience (`chat-access.ts`; none in Community Edition, so admins only), a read mark to its own
 * user, and an agent DM never leaves the admins.
 */
import { describe, expect, it } from 'vitest';
import { WebServer } from '../src/web/server.js';

function hintFor(event: string, payload: Record<string, unknown>): unknown {
  const server = new WebServer(0, false, true) as unknown as { deriveSseHint(event: string, data: unknown): unknown };
  return server.deriveSseHint(event, payload);
}

describe('deriveSseHint: chat events', () => {
  it('a channel message goes to the workspace audience (empty in Community Edition)', () => {
    expect(hintFor('chat:message', { workspace: 'w', message: { channel: 'general' } })).toEqual({ users: [] });
  });
  it('an agent DM stays with admins', () => {
    expect(hintFor('chat:message', { workspace: 'w', message: { channel: 'dm-mira' } })).toEqual({ adminOnly: true });
  });
  it('a read mark goes to its own user; anything else fails closed', () => {
    expect(hintFor('chat:read', { user: 'ana', workspace: 'w', channel: 'general', ts: 1 })).toEqual({
      username: 'ana',
    });
    expect(hintFor('chat:other', {})).toEqual({ adminOnly: true });
  });
  it('chat:typing routes channel typing to workspace audience and DM typing to admins only', () => {
    expect(hintFor('chat:typing', { workspace: 'w', channel: 'general', typers: [] })).toEqual({ users: [] });
    expect(hintFor('chat:typing', { workspace: 'w', channel: 'dm-mira', typers: [] })).toEqual({ adminOnly: true });
  });
});
