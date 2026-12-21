/**
 * @fileoverview In-memory SOP Compliance Telemetry (Layer #7).
 * Records structured violations and watchdog nudges across the Lead Delegation pipeline so R&D
 * and tests can measure model drift and enforce deterministic self-correction.
 */
import { recordFlightEvent } from './flight-recorder.js';

export type SopViolationCode =
  | 'WRONG_STAGE'
  | 'PLANNING_REQUIRED'
  | 'DELEGATION_BEFORE_APPROVAL'
  | 'MISSING_STEP_ID'
  | 'INCOMPLETE_BRIEF'
  | 'UNVERIFIED_CHECKLIST'
  | 'MISSING_DELEGATION'
  | 'MISSING_RESEARCH_CITATION'
  | 'RESEARCH_BUDGET_EXCEEDED'
  | 'UNMERGED_WORKTREES'
  | 'QA_GATE_REQUIRED'
  | 'MAIN_VERIFY_FAILED'
  | 'LEAD_DIRECT_CODE_EDIT'
  | 'PREMATURE_IDLE';

export interface SopViolationEvent {
  code: SopViolationCode;
  workspaceId?: string;
  agentId?: string;
  stage?: string;
  detail: string;
  ts: number;
}

const MAX_EVENTS = 500;
const events: SopViolationEvent[] = [];

export function recordSopViolation(ev: Omit<SopViolationEvent, 'ts'> & { ts?: number }): SopViolationEvent {
  const entry: SopViolationEvent = {
    ...ev,
    detail: ev.detail.slice(0, 500),
    ts: ev.ts ?? Date.now(),
  };
  events.push(entry);
  if (events.length > MAX_EVENTS) {
    events.splice(0, events.length - MAX_EVENTS);
  }
  recordFlightEvent({
    traceId: ev.workspaceId || 'sop',
    phase: 'sop',
    kind: 'sop.violation',
    level: 'warn',
    workspaceId: ev.workspaceId,
    agentId: ev.agentId,
    summary: `${ev.code}: ${entry.detail}`,
    data: { code: ev.code, stage: ev.stage },
  });
  return entry;
}

export function getSopTelemetry(opts?: { workspaceId?: string; agentId?: string; limit?: number }): {
  total: number;
  byCode: Record<string, number>;
  recent: SopViolationEvent[];
} {
  const filtered = events.filter((e) => {
    if (opts?.workspaceId && e.workspaceId !== opts.workspaceId) return false;
    if (opts?.agentId && e.agentId !== opts.agentId) return false;
    return true;
  });
  const byCode: Record<string, number> = {};
  for (const e of filtered) {
    byCode[e.code] = (byCode[e.code] ?? 0) + 1;
  }
  const limit = Math.min(Math.max(opts?.limit ?? 50, 1), MAX_EVENTS);
  return {
    total: filtered.length,
    byCode,
    recent: filtered.slice(-limit),
  };
}

export function resetSopTelemetryForTests(): void {
  events.length = 0;
}
