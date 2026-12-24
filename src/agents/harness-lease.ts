/**
 * @fileoverview Single-holder lease manager for providers (key: `providerOf` in auto-router.ts).
 * Prevents multiple agents from using up the same provider's quota at the same time; when it is
 * leased by another agent, the auto-router falls back to the next entry.
 */

export interface HarnessLeaseRecord {
  harnessKey: string;
  holderId: string;
  agentName?: string;
  taskId?: string;
  acquiredAt: number;
}

export class HarnessLeaseManager {
  private readonly leases = new Map<string, HarnessLeaseRecord>();

  /** Attempt to acquire the lease for `harnessKey`. Same holder is idempotent. */
  tryAcquire(
    harnessKey: string,
    holderId: string,
    meta?: { agentName?: string; taskId?: string },
    now = Date.now()
  ): { acquired: boolean; holder?: HarnessLeaseRecord } {
    const existing = this.leases.get(harnessKey);
    if (existing && existing.holderId !== holderId) {
      return { acquired: false, holder: existing };
    }
    const record: HarnessLeaseRecord = {
      harnessKey,
      holderId,
      ...(meta?.agentName ? { agentName: meta.agentName } : {}),
      ...(meta?.taskId ? { taskId: meta.taskId } : {}),
      acquiredAt: existing?.acquiredAt ?? now,
    };
    this.leases.set(harnessKey, record);
    return { acquired: true, holder: record };
  }

  /** Release the lease on `harnessKey` (if `holderId` is given, only if held by that holder). */
  release(harnessKey: string, holderId?: string): boolean {
    const existing = this.leases.get(harnessKey);
    if (!existing) return false;
    if (holderId && existing.holderId !== holderId) return false;
    return this.leases.delete(harnessKey);
  }

  /** Release all leases held by `holderId` (e.g., on worker finish/stop/crash). */
  releaseByHolder(holderId: string): number {
    let count = 0;
    for (const [key, rec] of this.leases.entries()) {
      if (rec.holderId === holderId) {
        this.leases.delete(key);
        count += 1;
      }
    }
    return count;
  }

  /** Release the lease associated with a specific `taskId`. */
  releaseByTask(taskId: string): number {
    let count = 0;
    for (const [key, rec] of this.leases.entries()) {
      if (rec.taskId === taskId) {
        this.leases.delete(key);
        count += 1;
      }
    }
    return count;
  }

  getHolder(harnessKey: string): HarnessLeaseRecord | undefined {
    return this.leases.get(harnessKey);
  }

  listActive(): HarnessLeaseRecord[] {
    return [...this.leases.values()];
  }

  clear(): void {
    this.leases.clear();
  }
}

export const defaultHarnessLeases = new HarnessLeaseManager();
