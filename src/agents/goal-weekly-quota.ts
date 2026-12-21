import { getDoc, putDoc } from './conclavehub-db.js';
import type { UsageReading } from './usage-monitor.js';

type Snapshot = { source: string; label: string; windowId: string; resetsAt: number; remaining: number; at: number };
type Change = { source: string; label: string; beforePct: number; afterPct: number; usedPoints: number };
type GoalQuota = { startedAt: number; before: Snapshot[] } | { changes: Change[] };

const key = (ws: string, channel: string, message: string) => JSON.stringify([ws, channel, message]);

export function goalWeeklyQuota(ws: string, channel: string, message: string): Change[] {
  const saved = getDoc<GoalQuota>('goal-weekly-quota', key(ws, channel, message));
  return saved && 'changes' in saved ? saved.changes : [];
}

function weeklySnapshots(readings: UsageReading[], now: number): Snapshot[] {
  return readings.flatMap((reading): Snapshot[] => {
    if (reading.tier !== 'subscription' || reading.at > now || now - reading.at > 10 * 60_000) return [];
    const windows = reading.windows ?? [];
    const week =
      windows.find((w) => w.id === 'sevenDay') ??
      windows.find((w) => /weekly|7[\s-]*day/i.test(w.label) && (!w.group || /^gemini$/i.test(w.group)));
    if (!week?.resetsAt || week.resetsAt <= now || !(week.remainingPct >= 0 && week.remainingPct <= 100)) return [];
    return [
      {
        source: reading.source,
        label: reading.label,
        windowId: week.id,
        resetsAt: week.resetsAt,
        remaining: week.remainingPct,
        at: reading.at,
      },
    ];
  });
}

export function recordGoalWeeklyQuota(
  ws: string,
  channel: string,
  message: string,
  stage: 'goal' | 'completed',
  readings: UsageReading[],
  now: number
): void {
  const id = key(ws, channel, message);
  const saved = getDoc<GoalQuota>('goal-weekly-quota', id);
  if (stage === 'goal') {
    if (saved) return;
    const before = weeklySnapshots(readings, now);
    if (before.length) putDoc('goal-weekly-quota', id, { startedAt: now, before });
    return;
  }
  if (!saved || 'changes' in saved) return;

  const snapshots = weeklySnapshots(readings, now);
  const changes = saved.before.flatMap((before): Change[] => {
    const after = snapshots.find((s) => s.source === before.source && s.windowId === before.windowId);
    // Compare two observations of the same quota window. A reset or a stale sample has no usable delta.
    if (
      !after ||
      after.resetsAt !== before.resetsAt ||
      after.at <= before.at ||
      after.at < saved.startedAt ||
      after.remaining > before.remaining
    )
      return [];
    return [
      {
        source: after.source,
        label: after.label,
        beforePct: Number(before.remaining.toFixed(1)),
        afterPct: Number(after.remaining.toFixed(1)),
        usedPoints: Number((before.remaining - after.remaining).toFixed(1)),
      },
    ];
  });
  putDoc('goal-weekly-quota', id, { changes });
}
