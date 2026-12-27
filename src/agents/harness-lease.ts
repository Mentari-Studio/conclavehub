/**
 * @fileoverview Lease manager for providers (key: `providerOf` in auto-router.ts). At most `limit` tasks (a setting,
 * one by default) use one provider at a time, so that they do not empty its quota together and stop mid-work; the
 * next one waits its turn (`waiting_provider`).
 */

export interface HarnessLeaseRecord {
  harnessKey: string;
  holderId: string;
  agentName?: string;
  taskId?: string;
  acquiredAt: number;
}

export class HarnessLeaseManager {
  private leases: HarnessLeaseRecord[] = [];

  /** Attempt to acquire a lease on `harnessKey`. Same holder is idempotent. */
  tryAcquire(
    harnessKey: string,
    holderId: string,
    meta?: { agentName?: string; taskId?: string },
    limit = 1
  ): { acquired: boolean; holder?: HarnessLeaseRecord } {
    const blocker = this.blockedBy(harnessKey, holderId, limit);
    if (blocker) return { acquired: false, holder: blocker };
    const own = this.leases.find((r) => r.harnessKey === harnessKey && r.holderId === holderId);
    const record: HarnessLeaseRecord = {
      harnessKey,
      holderId,
      ...(meta?.agentName ? { agentName: meta.agentName } : {}),
      ...(meta?.taskId ? { taskId: meta.taskId } : {}),
      acquiredAt: own?.acquiredAt ?? Date.now(),
    };
    this.leases = [...this.leases.filter((r) => r !== own), record];
    return { acquired: true, holder: record };
  }

  /** Who `holderId` waits for: the longest holder of a provider that has no room left. */
  blockedBy(harnessKey: string, holderId: string, limit = 1): HarnessLeaseRecord | undefined {
    const others = this.leases.filter((r) => r.harnessKey === harnessKey && r.holderId !== holderId);
    return others.length >= limit ? others[0] : undefined;
  }

  private drop(gone: (r: HarnessLeaseRecord) => boolean): number {
    const before = this.leases.length;
    this.leases = this.leases.filter((r) => !gone(r));
    return before - this.leases.length;
  }

  /** Release the lease on `harnessKey` (if `holderId` is given, only if held by that holder). */
  release(harnessKey: string, holderId?: string): boolean {
    return this.drop((r) => r.harnessKey === harnessKey && (!holderId || r.holderId === holderId)) > 0;
  }

  /** Release all leases held by `holderId` (e.g., on worker finish/stop/crash). */
  releaseByHolder(holderId: string): number {
    return this.drop((r) => r.holderId === holderId);
  }

  /** Release the lease associated with a specific `taskId`. */
  releaseByTask(taskId: string): number {
    return this.drop((r) => r.taskId === taskId);
  }

  getHolder(harnessKey: string): HarnessLeaseRecord | undefined {
    return this.leases.find((r) => r.harnessKey === harnessKey);
  }

  listActive(): HarnessLeaseRecord[] {
    return [...this.leases];
  }

  clear(): void {
    this.leases = [];
  }
}

export const defaultHarnessLeases = new HarnessLeaseManager();
