/**
 * @fileoverview Remembers which chat message an agent turn answers.
 */
import { type TaskOrigin } from '../../agents/task-store.js';
import { getDoc } from '../../agents/conclavehub-db.js';

/**
 * The thread each chat session is answering in its current turn, keyed by session id. A turn
 * runs from one delivery to the next, and deliveries wait for the agent to go idle, so a task
 * the agent delegates in between came from that thread. A delivery that did not find the agent
 * idle (the wait timed out), or that came with no thread (a meeting turn), leaves no origin:
 * none is safer than a wrong one. Each mark is also stored ('chat-turn' doc), so a server
 * restart in the middle of a turn keeps it.
 */
export type ChatTurnMark = TaskOrigin & { discussionTurn?: string };

export const turnOrigins = new Map<string, ChatTurnMark>();

/** The thread a chat session is answering now, if known (Live Room, see turnOrigins). */
export function chatTurnOrigin(sessionId: string | undefined): ChatTurnMark | undefined {
  if (!sessionId) return undefined;
  const cached = turnOrigins.get(sessionId);
  if (cached) return cached;
  try {
    const saved = getDoc<ChatTurnMark>('chat-turn', sessionId);
    if (saved?.workspace && saved.channel && saved.thread) {
      turnOrigins.set(sessionId, saved);
      return saved;
    }
  } catch {
    /* DB unavailable in isolated unit tests */
  }
  return undefined;
}

/** Tests only: forget the in-memory marks, as a restart does. */
export function resetTurnOriginCacheForTests(): void {
  turnOrigins.clear();
}
