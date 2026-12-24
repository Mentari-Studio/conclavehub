/**
 * @fileoverview Timed runs: one prompt repeated until its end time.
 */
import { Session } from '../../session.js';
import { v4 as uuidv4 } from 'uuid';
import { applyWorkspaceHooks } from '../../hooks-config.js';
import { getErrorMessage } from '../../types.js';
import { MAX_CONCURRENT_SESSIONS } from '../../config/map-limits.js';
import { SseEvent } from '../sse-events.js';
import type { ScheduledRun } from '../ports/index.js';
import { isMultiUserMode } from '../../config/multiuser.js';
import { resolveClaudeModeForUsername } from '../../user-store.js';
import { SCHEDULED_RUN_MAX_AGE, SESSION_LIMIT_WAIT_MS, ITERATION_PAUSE_MS } from '../../config/server-timing.js';
import type { WebServer } from '../server.js';

/** What this file reads and calls on the server. */
type Host = Pick<
  WebServer,
  | 'broadcast'
  | 'cleanupSession'
  | 'getClaudeModeConfig'
  | 'persistSessionState'
  | 'registerSessionWithLayout'
  | 'runScheduledLoop'
  | 'scheduledRuns'
  | 'sessions'
  | 'setupSessionListeners'
  | 'store'
>;

export async function startScheduledRun(
  server: Host,
  prompt: string,
  workingDir: string,
  durationMinutes: number,
  owner?: string
): Promise<ScheduledRun> {
  const id = uuidv4();
  const now = Date.now();

  const run: ScheduledRun = {
    id,
    prompt,
    workingDir,
    durationMinutes,
    startedAt: now,
    endAt: now + durationMinutes * 60 * 1000,
    status: 'running',
    sessionId: null,
    completedTasks: 0,
    totalCost: 0,
    logs: [`[${new Date().toISOString()}] Scheduled run started`],
    // Multi-user: stamp the requesting user so the spawned Session is owned +
    // permission-downgraded, and list/delete stay owner-scoped.
    owner,
  };

  server.scheduledRuns.set(id, run);
  server.broadcast(SseEvent.ScheduledCreated, run);

  // Start the run loop (fire-and-forget with error handling)
  server.runScheduledLoop(id).catch((err) => {
    console.error(`[WebServer] Scheduled run ${id} failed:`, err);
    const failedRun = server.scheduledRuns.get(id);
    if (failedRun && failedRun.status === 'running') {
      failedRun.status = 'stopped';
      failedRun.logs.push(`[${new Date().toISOString()}] Error: ${getErrorMessage(err)}`);
      server.broadcast(SseEvent.ScheduledStopped, { id, reason: 'error' });
    }
  });

  return run;
}

export async function runScheduledLoop(server: Host, runId: string): Promise<void> {
  const run = server.scheduledRuns.get(runId);
  if (!run || run.status !== 'running') return;

  const addLog = (msg: string) => {
    run.logs.push(`[${new Date().toISOString()}] ${msg}`);
    server.broadcast(SseEvent.ScheduledLog, { id: runId, log: run.logs[run.logs.length - 1] });
  };

  while (Date.now() < run.endAt && run.status === 'running') {
    // Check session limit before creating new session
    if (server.sessions.size >= MAX_CONCURRENT_SESSIONS) {
      addLog(`Waiting: maximum concurrent sessions (${MAX_CONCURRENT_SESSIONS}) reached`);
      await new Promise((r) => setTimeout(r, SESSION_LIMIT_WAIT_MS));
      continue;
    }

    let session: Session | null = null;
    try {
      // Workspace hooks for this iteration's session — legacy scheduled runs are
      // always claude-mode and always local, and used to bypass the shared decision
      // entirely: a scheduled run firing in a linked case that never had an
      // interactive session ran hook-blind (see applyWorkspaceHooks in hooks-config;
      // it reads the `workspaceHooksEnabled` setting itself, skips a vanished
      // workingDir, and swallows failures — a run must never fail on hooks).
      await applyWorkspaceHooks(run.workingDir);

      // Create a session for this iteration.
      if (isMultiUserMode()) {
        // §6.3: resolve the permission mode with the RUN OWNER (a non-granted user
        // must not regain --dangerously-skip-permissions here) and stamp the owner so
        // list/delete stay scoped. owner + mode + allowedTools mirror quick-start.
        const scheduledClaudeCfg = await server.getClaudeModeConfig();
        session = new Session({
          workingDir: run.workingDir,
          owner: run.owner,
          claudeMode: await resolveClaudeModeForUsername(scheduledClaudeCfg.claudeMode, run.owner),
          allowedTools: scheduledClaudeCfg.allowedTools,
        });
      } else {
        // Single-user: build EXACTLY as master (bare workingDir → Session's default
        // mode) so the flag-off path stays byte-identical.
        session = new Session({ workingDir: run.workingDir });
      }
      await server.registerSessionWithLayout(session);
      server.store.incrementSessionsCreated();
      server.persistSessionState(session);
      await server.setupSessionListeners(session);
      run.sessionId = session.id;

      addLog(`Starting task iteration with session ${session.id.slice(0, 8)}`);
      server.broadcast(SseEvent.ScheduledUpdated, run);

      // Run the prompt
      const timeRemaining = Math.round((run.endAt - Date.now()) / 60000);
      const enhancedPrompt = `${run.prompt}\n\nNote: You have approximately ${timeRemaining} minutes remaining in this scheduled run. Work efficiently.`;

      const result = await session.runPrompt(enhancedPrompt);
      run.completedTasks++;
      run.totalCost += result.cost;

      addLog(`Task completed. Cost: $${result.cost.toFixed(4)}. Total tasks: ${run.completedTasks}`);
      server.broadcast(SseEvent.ScheduledUpdated, run);

      // Clean up the session after iteration to prevent memory leaks
      await server.cleanupSession(session.id, true, 'scheduled_run');
      run.sessionId = null;

      // Small pause between iterations
      await new Promise((r) => setTimeout(r, ITERATION_PAUSE_MS));
    } catch (err) {
      addLog(`Error: ${getErrorMessage(err)}`);
      server.broadcast(SseEvent.ScheduledUpdated, run);

      // Clean up the session on error too
      if (session) {
        try {
          await server.cleanupSession(session.id, true, 'scheduled_run_error');
        } catch {
          // Ignore cleanup errors
        }
        run.sessionId = null;
      }

      // Continue despite errors
      await new Promise((r) => setTimeout(r, SESSION_LIMIT_WAIT_MS));
    }
  }

  if (run.status === 'running') {
    run.status = 'completed';
    addLog(`Scheduled run completed. Total tasks: ${run.completedTasks}, Total cost: $${run.totalCost.toFixed(4)}`);
  }

  server.broadcast(SseEvent.ScheduledCompleted, run);
}

export async function stopScheduledRun(server: Host, id: string): Promise<void> {
  const run = server.scheduledRuns.get(id);
  if (!run) return;

  run.status = 'stopped';
  run.logs.push(`[${new Date().toISOString()}] Run stopped by user`);

  // Use cleanupSession for proper resource cleanup (listeners, respawn, etc.)
  if (run.sessionId && server.sessions.has(run.sessionId)) {
    await server.cleanupSession(run.sessionId, true, 'scheduled_run_stopped');
    run.sessionId = null;
  }

  server.broadcast(SseEvent.ScheduledStopped, run);
}

// Clean up old completed scheduled runs
export function cleanupScheduledRuns(server: Host): void {
  const now = Date.now();
  const toDelete: string[] = [];

  for (const [id, run] of server.scheduledRuns) {
    // Only clean up completed, failed, or stopped runs
    if (run.status !== 'running') {
      const age = now - (run.endAt || run.startedAt);
      if (age > SCHEDULED_RUN_MAX_AGE) {
        toDelete.push(id);
      }
    }
  }

  for (const id of toDelete) {
    server.scheduledRuns.delete(id);
    server.broadcast(SseEvent.ScheduledDeleted, { id });
  }

  if (toDelete.length > 0) {
    console.log(`[Server] Cleaned up ${toDelete.length} old scheduled run(s)`);
  }
}
