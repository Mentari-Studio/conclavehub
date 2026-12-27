import { createHash } from 'node:crypto';
import { deleteDoc, listDocs, putDoc } from '../agents/conclavehub-db.js';
import type { TaskOrigin } from '../agents/task-store.js';
import { recordThreadTokens, threadTokens } from '../agents/thread-tokens.js';
import { createActivityReader, resolveActivitySource, type TranscriptSession } from './live-room-activity-readers.js';

interface Mark {
  at: number;
  origin?: TaskOrigin;
}

interface Tracked {
  id: string;
  worker: boolean;
  marks: Mark[];
  pausedAt?: number;
}

interface Reader {
  identity: string;
  path: string;
  read: ReturnType<typeof createActivityReader>;
}

export function createThreadTokenTracker(deps: {
  session(id: string): TranscriptSession | undefined;
  crossed(origin: TaskOrigin): Promise<void>;
  interrupt(id: string, stillCurrent: () => boolean): Promise<boolean>;
}) {
  const sessions = new Map<string, Tracked>();
  const readers = new Map<string, Reader>();
  const scans = new Map<string, Promise<void>>();
  const interrupting = new Set<string>();
  /** Output tokens of a session, per usage report: a CLI revises one while it streams. */
  const outputs = new Map<string, Map<string, number>>();
  let restored = false;
  const restore = () => {
    if (restored) return;
    for (const entry of listDocs<Tracked>('thread-token-session')) sessions.set(entry.id, entry);
    restored = true;
  };
  const save = (entry: Tracked) => putDoc('thread-token-session', entry.id, entry);

  function track(id: string, origin: TaskOrigin | undefined, at: number, worker = false) {
    restore();
    let entry = sessions.get(id);
    if (!entry) {
      if (!origin || !deps.session(id)) return;
      entry = { id, worker, marks: [] };
      sessions.set(id, entry);
    }
    if (entry.worker && entry.marks.length) return;
    entry.marks.push({ at, origin });
    save(entry);
  }

  async function read(entry: Tracked) {
    const session = deps.session(entry.id);
    if (!session) return;
    const identity = JSON.stringify([session.format, session.conversation, session.cwd]);
    let reader = readers.get(entry.id);
    if (reader?.identity !== identity) {
      reader?.read.close();
      readers.delete(entry.id);
      reader = undefined;
      const source = await resolveActivitySource(session);
      if (source) {
        reader = {
          identity,
          path: source.path,
          read: createActivityReader(source, entry.marks[0].at, true),
        };
        readers.set(entry.id, reader);
      }
    }
    if (!reader) return;
    // Keep polling bounded even when replaying a large transcript after a restart.
    for (let batch = 0; batch < 16; batch++) {
      for (const { event, key } of await reader.read.read()) {
        if (event.kind !== 'usage' || event.tokens === undefined) continue;
        let index = entry.marks.length - 1;
        while (index >= 0 && entry.marks[index].at > event.at) index--;
        const mark = entry.marks[index];
        if (!mark?.origin) continue;
        const stableKey = key?.replace(/^\d+:/, '');
        const path = session.format === 'claude-jsonl' && key?.startsWith('usage:') ? null : reader.path;
        const eventId = createHash('sha256')
          .update(JSON.stringify([entry.id, path, stableKey, key?.startsWith('usage:') ? null : event.at]))
          .digest('hex');
        if (event.breakdown) {
          const own = outputs.get(entry.id) ?? new Map<string, number>();
          outputs.set(entry.id, own.set(eventId, Math.max(own.get(eventId) ?? 0, event.breakdown.output)));
        }
        const crossed = recordThreadTokens(mark.origin, eventId, event.tokens, event.breakdown);
        if (crossed) await deps.crossed(crossed).catch(() => {});
      }
      if (!reader.read.more) break;
    }
  }

  function scan(entry: Tracked) {
    let pending = scans.get(entry.id);
    if (!pending) {
      pending = read(entry).finally(() => scans.delete(entry.id));
      scans.set(entry.id, pending);
    }
    return pending;
  }

  return {
    track,
    output(id: string): number | undefined {
      const own = outputs.get(id);
      return own && [...own.values()].reduce((a, b) => a + b, 0);
    },
    async refresh() {
      restore();
      await Promise.all(
        [...sessions.values()].map(async (entry) => {
          await scan(entry).catch(() => {});
          const current = entry.marks.at(-1);
          const origin = current?.origin;
          if (entry.worker || !origin || current.at === entry.pausedAt || interrupting.has(entry.id)) return;
          const stillCurrent = () =>
            sessions.get(entry.id) === entry && entry.marks.at(-1) === current && threadTokens(origin).reached;
          if (!stillCurrent()) return;
          interrupting.add(entry.id);
          try {
            if ((await deps.interrupt(entry.id, stillCurrent)) && stillCurrent()) {
              entry.pausedAt = current.at;
              save(entry);
            }
          } finally {
            interrupting.delete(entry.id);
          }
        })
      );
    },
    async close(id: string) {
      restore();
      const entry = sessions.get(id);
      if (!entry) return;
      await scan(entry).catch(() => {});
      readers.get(id)?.read.close();
      readers.delete(id);
      sessions.delete(id);
      outputs.delete(id);
      deleteDoc('thread-token-session', id);
    },
    async dispose() {
      await Promise.allSettled(scans.values());
      for (const reader of readers.values()) reader.read.close();
      readers.clear();
    },
  };
}

export type ThreadTokenTracker = ReturnType<typeof createThreadTokenTracker>;
