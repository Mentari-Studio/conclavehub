import { type Workspace } from '../agents/workspace-store.js';
import { type Task } from '../agents/task-store.js';
import { safeText } from './live-room-activity-formats.js';
import { createActivityReader, type ActivitySource } from './live-room-activity-readers.js';
import { ActivityBuffer } from './live-room-activity-rules.js';
import { matchesLiveRoomTask, parseLiveRoomId, type LiveRoom } from './live-room.js';

export const ACTIVITY_LEASE_MS = 45_000;
const READ_INTERVAL_MS = 2500;
const DISCOVERY_INTERVAL_MS = 12_500;
const MAX_LEASES = 128;
export interface ActivityViewer {
  clientId: string;
  username: string | null;
}

interface ActivitySession {
  id: string;
  identity: string;
  busy: boolean;
  model?: string;
  harness?: string;
  planRemaining?: number;
  context?: number;
  needsApproval?: boolean;
  resolve(): Promise<ActivitySource | undefined>;
}

interface Deps {
  room(mid: string): Promise<LiveRoom | undefined>;
  workspace(id: string): Promise<Workspace | undefined>;
  /** The session to watch: the one doing the agent's task in this room, or its chat session. */
  session(ws: Workspace, agent: string, room: LiveRoom): ActivitySession | undefined;
  tasks(): Promise<Task[]>;
  connected(viewer: ActivityViewer): boolean;
  authorize(viewer: ActivityViewer, room: LiveRoom): Promise<boolean>;
  send(viewer: ActivityViewer, payload: unknown): void;
  now?(): number;
}

interface Feed {
  identity: string;
  nextDiscovery: number;
  source?: ActivitySource;
  reader?: ReturnType<typeof createActivityReader>;
  buffer: ActivityBuffer;
}
/** What one watched room keeps between reads. */
interface Watch {
  leases: Map<string, ActivityViewer & { expires: number }>;
  feeds: Map<string, Feed>;
  changes: Map<string, string>;
  lastTasks: string;
  timer?: NodeJS.Timeout;
}

export function createLiveRoomActivity(deps: Deps) {
  const now = deps.now ?? Date.now;
  const rooms = new Map<string, Watch>();
  const stop = (mid: string, room: Watch) => {
    if (room.timer) clearTimeout(room.timer);
    for (const feed of room.feeds.values()) feed.reader?.close();
    if (rooms.get(mid) === room) rooms.delete(mid);
  };
  const sweep = (mid: string, room: Watch) => {
    for (const [id, lease] of room.leases) {
      if (lease.expires <= now() || !deps.connected(lease)) room.leases.delete(id);
    }
    if (!room.leases.size && rooms.get(mid) === room) stop(mid, room);
    return room.leases.size > 0 && rooms.get(mid) === room;
  };

  async function readFeed(mid: string, room: Watch, agent: string, session: ActivitySession, since: number) {
    let feed = room.feeds.get(agent);
    if (feed?.identity !== session.identity) {
      feed?.reader?.close();
      feed = { identity: session.identity, nextDiscovery: 0, buffer: new ActivityBuffer() };
      room.feeds.set(agent, feed);
    }
    if (now() >= feed.nextDiscovery) {
      feed.nextDiscovery = now() + DISCOVERY_INTERVAL_MS;
      const source = await session.resolve();
      if (!sweep(mid, room)) return;
      if (source && (source.path !== feed.source?.path || source.conversation !== feed.source?.conversation)) {
        feed.reader?.close();
        feed.reader = createActivityReader(source, since);
        feed.buffer = new ActivityBuffer();
        feed.source = source;
      }
    }
    if (!feed.reader && !session.harness) return;
    const rows = await feed.reader?.read().catch(() => undefined);
    if (!sweep(mid, room)) return;
    for (const { key, event } of rows ?? []) feed.buffer.add(key, event);
    const summary = feed.buffer.snapshot(session.busy && !!rows, now());
    return {
      ...summary,
      sessionId: session.id,
      harness: session.harness,
      model: summary.model ?? safeText(session.model, 100),
      context: session.context ?? summary.context,
      planRemaining: session.planRemaining,
      needsApproval: session.needsApproval || undefined,
    };
  }

  async function update(mid: string, room: Watch) {
    if (!sweep(mid, room)) return;
    const current = await deps.room(mid);
    const ws = current && (await deps.workspace(current.workspace));
    if (!current || !ws) return stop(mid, room);
    await Promise.all(
      [...room.leases.values()].map(async (viewer) => {
        if (await deps.authorize(viewer, current)) return;
        if (room.leases.get(viewer.clientId) === viewer) room.leases.delete(viewer.clientId);
      })
    );
    if (!sweep(mid, room)) return;
    const participants = current.participants.filter((id) => ws.agents.includes(id));
    const changed: Record<string, unknown> = {};
    for (const agent of new Set([...room.feeds.keys(), ...room.changes.keys(), ...participants])) {
      if (!sweep(mid, room)) return;
      const session = participants.includes(agent) ? deps.session(ws, agent, current) : undefined;
      let value;
      if (session) {
        value = await readFeed(mid, room, agent, session, current.startedAt).catch(() => undefined);
      } else {
        room.feeds.get(agent)?.reader?.close();
        room.feeds.delete(agent);
      }
      const serialized = value ? JSON.stringify(value) : undefined;
      if (serialized !== room.changes.get(agent)) {
        if (serialized === undefined) room.changes.delete(agent);
        else room.changes.set(agent, serialized);
        changed[agent] = value ?? null;
      }
    }
    const scope = parseLiveRoomId(mid);
    const tasks = (await deps.tasks())
      .filter((t) => scope && matchesLiveRoomTask(scope, t))
      .slice(0, 80)
      .map(({ id, from, to, state, title }) => ({ id, from, to, state, title: safeText(title, 180) }));
    const serialized = JSON.stringify(tasks);
    if (!sweep(mid, room)) return;
    if (Object.keys(changed).length || serialized !== room.lastTasks) {
      room.lastTasks = serialized;
      for (const viewer of room.leases.values()) {
        deps.send(viewer, { mid, agents: changed, tasks });
      }
    }
  }

  const schedule = (mid: string, room: Watch, delay: number) => {
    room.timer = setTimeout(() => {
      void update(mid, room)
        .catch(() => {})
        .finally(() => {
          if (sweep(mid, room)) schedule(mid, room, READ_INTERVAL_MS);
        });
    }, delay).unref();
  };

  return {
    room: deps.room,
    /** Opens, renews or (`open` false) closes a viewer's watch; answers with what is known so far. */
    lease({ id: mid }: LiveRoom, viewer: ActivityViewer, open: boolean) {
      let room = rooms.get(mid);
      if (room && !sweep(mid, room)) room = undefined;
      const existing = room?.leases.get(viewer.clientId);
      if (!open) {
        if (existing?.username === viewer.username && room) {
          room.leases.delete(viewer.clientId);
          sweep(mid, room);
        }
        return null;
      }
      if (!deps.connected(viewer)) return null;
      for (const [otherMid, otherRoom] of rooms) {
        if (otherMid === mid || otherRoom.leases.get(viewer.clientId)?.username !== viewer.username) continue;
        otherRoom.leases.delete(viewer.clientId);
        sweep(otherMid, otherRoom);
      }
      const total = [...rooms.values()].reduce((sum, r) => sum + r.leases.size, 0);
      if (!existing && total >= MAX_LEASES) return null;
      if (!room) {
        room = { leases: new Map(), feeds: new Map(), changes: new Map(), lastTasks: '[]' };
        rooms.set(mid, room);
        schedule(mid, room, 0);
      }
      room.leases.set(viewer.clientId, { ...viewer, expires: now() + ACTIVITY_LEASE_MS });
      return {
        mid,
        agents: Object.fromEntries<unknown>([...room.changes].map(([id, value]) => [id, JSON.parse(value) as unknown])),
        tasks: JSON.parse(room.lastTasks) as unknown,
      };
    },
    close() {
      for (const [mid, room] of rooms) stop(mid, room);
    },
  };
}

export type LiveRoomActivity = ReturnType<typeof createLiveRoomActivity>;
