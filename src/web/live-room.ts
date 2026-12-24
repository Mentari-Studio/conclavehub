/**
 * @fileoverview Live Room: a thread's (or a whole channel's) work watched live. Nobody creates a room: it
 * exists while its tasks or its discussion run, and its participants are the agents in them. Its id is
 * `live~<workspace>~<channel>~<thread>`, with `*` for the thread in a channel's room.
 *
 * A worker does its task in a session of its own, not in its chat session, so the room watches the
 * session of each agent's running (else latest) task. The
 * worker sessions travel on the room, so nothing is kept between reads.
 */
import type { Discussion } from '../agents/thread-discussion.js';
import type { Task, TaskOrigin } from '../agents/task-store.js';
import { canSeeChannel, isWorkspaceMember } from '../agents/chat-access.js';

export type LiveRoomScope = Omit<TaskOrigin, 'thread'> & { thread?: string };

export interface LiveRoom {
  id: string;
  workspace: string;
  participants: string[];
  /** Activity older than this belongs to earlier work. */
  startedAt: number;
  /** Agent id -> the session doing its task here. */
  workers: Record<string, string>;
}

const ID = /^live~([A-Za-z0-9_-]{1,80})~([a-z0-9][a-z0-9-]{0,80})~(?:([A-Za-z0-9_-]{1,80})|\*)$/;

export const liveRoomId = (o: LiveRoomScope): string => `live~${o.workspace}~${o.channel}~${o.thread ?? '*'}`;

export function parseLiveRoomId(mid: string): LiveRoomScope | null {
  const m = ID.exec(mid);
  return m ? { workspace: m[1], channel: m[2], ...(m[3] ? { thread: m[3] } : {}) } : null;
}

export function matchesLiveRoomTask(scope: LiveRoomScope, task: Task): boolean {
  return (
    task.origin?.workspace === scope.workspace &&
    task.origin.channel === scope.channel &&
    (scope.thread ? task.origin.thread === scope.thread : task.state === 'queued' || task.state === 'running')
  );
}

/** The room for `mid`, from the tasks and the discussion running in it now; undefined when nothing runs. */
export function loadLiveRoom(mid: string, tasks: Task[], discussion?: Discussion): LiveRoom | undefined {
  const o = parseLiveRoomId(mid);
  if (!o) return undefined;
  const mine = tasks.filter((task) => matchesLiveRoomTask(o, task)).sort((a, b) => a.createdAt - b.createdAt);
  const discussing =
    discussion?.phase !== 'ended' &&
    discussion?.workspace === o.workspace &&
    discussion.channel === o.channel &&
    discussion.thread === o.thread
      ? discussion
      : undefined;
  if (!mine.length && !discussing) return undefined;
  const participants = [
    ...new Set([...(discussing?.participants ?? []), ...mine.flatMap((t) => [t.from, t.to])]),
  ].filter((id) => id !== 'human');
  const workers: Record<string, string> = {};
  for (const t of mine) {
    if (!t.workerSessionId) continue;
    const held = workers[t.to];
    const heldRunning = held && mine.some((x) => x.workerSessionId === held && x.state === 'running');
    if (!heldRunning || t.state === 'running') workers[t.to] = t.workerSessionId;
  }
  return {
    id: mid,
    workspace: o.workspace,
    participants,
    startedAt: Math.min(mine[0]?.createdAt ?? Infinity, discussing?.startedAt ?? Infinity),
    workers,
  };
}

/**
 * May a signed-in user watch this room? Admins may; a member (Pro) may when they can open the workspace
 * and see the thread's channel (never an agent DM, which is the admin's own conversation).
 */
export function canWatchLiveRoom(
  user: { username: string; role: string; disabled?: boolean; mustChangePassword?: boolean } | undefined,
  origin: LiveRoomScope
): boolean {
  if (!user || user.disabled || user.mustChangePassword) return false;
  if (user.role === 'admin') return true;
  return (
    !origin.channel.startsWith('dm-') &&
    isWorkspaceMember(user, origin.workspace) &&
    canSeeChannel(user, origin.workspace, origin.channel)
  );
}
