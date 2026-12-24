/**
 * @fileoverview Clean up, life cycle log, token and machine statistics.
 */
import { type SystemRouteContext } from './shared.js';
import { cpus, freemem, loadavg, totalmem } from 'node:os';
import { createCpuUsageMeter } from '../../../cpu-usage.js';
import { execSync } from 'node:child_process';
import { isMultiUserMode } from '../../../config/multiuser.js';
import { canAccessOwned, formatUptime, getAuthUser, parseBody, requireAdmin } from '../../route-helpers.js';
import { getLifecycleLog } from '../../../session-lifecycle-log.js';
import { agentInbox } from '../../agent-inbox.js';
import {
  type AwayDigestSession,
  type AwayDigestSubagent,
  buildAwayDigest,
  resolveAwayDigestRange,
} from '../../away-digest.js';
import { ApiErrorCode, createErrorResponse, getErrorMessage } from '../../../types.js';
import { subagentWatcher } from '../../../subagent-watcher.js';
import { ConfigUpdateSchema } from '../../schemas.js';
import { readHostSensors } from '../../../host-sensors.js';
import { FastifyInstance } from 'fastify';

/** Cached CPU count — doesn't change at runtime */
const CPU_COUNT = cpus().length;

/** Header CPU use; the 1-minute load average per core only when the platform reports no core times. */
const cpuUsagePercent = createCpuUsageMeter(
  cpus,
  () => performance.now(),
  () =>
    // That is also the platform where cpus() is empty, so CPU_COUNT can be 0 here.
    CPU_COUNT > 0 ? Math.min(100, Math.round((loadavg()[0] / CPU_COUNT) * 100)) : 0
);

function parseOptionalNumber(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

/** Get system CPU and memory usage */
function getSystemStats(): {
  cpu: number;
  memory: { usedMB: number; totalMB: number; percent: number };
} {
  try {
    const totalMem = totalmem();

    // macOS: os.freemem() only returns truly free pages, not cached/purgeable memory.
    // Use vm_stat to get accurate used memory (wired + active + compressed).
    let usedMem: number;
    if (process.platform === 'darwin') {
      try {
        const vmstat = execSync('vm_stat', { encoding: 'utf-8', timeout: 2000 });
        const pageSize = parseInt(vmstat.match(/page size of (\d+)/)?.[1] || '4096', 10);
        const wired = parseInt(vmstat.match(/Pages wired down:\s+(\d+)/)?.[1] || '0', 10);
        const active = parseInt(vmstat.match(/Pages active:\s+(\d+)/)?.[1] || '0', 10);
        const compressed = parseInt(vmstat.match(/Pages occupied by compressor:\s+(\d+)/)?.[1] || '0', 10);
        usedMem = (wired + active + compressed) * pageSize;
      } catch {
        usedMem = totalMem - freemem();
      }
    } else {
      usedMem = totalMem - freemem();
    }

    const cpuPercent = cpuUsagePercent();

    return {
      cpu: cpuPercent,
      memory: {
        usedMB: Math.round(usedMem / (1024 * 1024)),
        totalMB: Math.round(totalMem / (1024 * 1024)),
        percent: Math.round((usedMem / totalMem) * 100),
      },
    };
  } catch {
    return {
      cpu: 0,
      memory: { usedMB: 0, totalMB: 0, percent: 0 },
    };
  }
}

export function registerSystemStatsRoutes(app: FastifyInstance, ctx: SystemRouteContext): void {
  // ═══════════════════════════════════════════════════════════════
  // State & Lifecycle (cleanup, lifecycle log, stats)
  // ═══════════════════════════════════════════════════════════════

  // ========== State & Lifecycle ==========

  app.post('/api/cleanup-state', async (req, reply) => {
    // Drops every user's stale session records (and their tab-layout entries): admin-only
    // in multi-user mode, like the other server-wide maintenance operations.
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    const activeSessionIds = new Set(ctx.sessions.keys());
    const result = await ctx.tabLayouts.runStaleSessionCleanup(activeSessionIds, (ids) =>
      ctx.store.cleanupSessionsByIds(ids)
    );
    const lifecycleLog = getLifecycleLog();
    for (const s of result.cleaned) {
      lifecycleLog.log({ event: 'stale_cleaned', sessionId: s.id, name: s.name });
      // A detached session kept its agent inbox. Its record going is the delete only
      // when no tmux session stands behind it: a detached pane the multiplexer still
      // lists is re-adopted under the same id at the next boot (restoreMuxSessions,
      // with or without a state.json record), and its mail must come back with it.
      // Keeping a pane that died while detached errs toward the 12 h TTL and the boot
      // prune, the same trade the boot keep set makes.
      if (!ctx.mux.getSession(s.id)) agentInbox.drop(s.id);
      ctx.forgetEditHistory(s.id);
    }
    return { cleanedSessions: result.count };
  });

  app.get('/api/session-lifecycle', async (req) => {
    const query = req.query as {
      sessionId?: string;
      event?: string;
      since?: string;
      limit?: string;
    };
    const lifecycleLog = getLifecycleLog();
    const entries = await lifecycleLog.query({
      sessionId: query.sessionId,
      event: query.event as import('../../../types.js').LifecycleEventType,
      since: query.since ? Number(query.since) : undefined,
      limit: query.limit ? Math.min(Number(query.limit), 1000) : 200,
    });
    return { entries };
  });

  // ========== Stats ==========

  function collectActiveTokens(): Record<string, { inputTokens?: number; outputTokens?: number; totalCost?: number }> {
    const tokens: Record<string, { inputTokens?: number; outputTokens?: number; totalCost?: number }> = {};
    for (const [sessionId, session] of ctx.sessions) {
      tokens[sessionId] = {
        inputTokens: session.inputTokens,
        outputTokens: session.outputTokens,
        totalCost: session.totalCost,
      };
    }
    return tokens;
  }

  app.get('/api/stats', async () => {
    const activeSessionTokens = collectActiveTokens();
    return {
      stats: ctx.store.getAggregateStats(activeSessionTokens),
      raw: ctx.store.getGlobalStats(),
    };
  });

  app.get('/api/token-stats', async () => {
    const activeSessionTokens = collectActiveTokens();
    return {
      daily: ctx.store.getDailyStats(30),
      totals: ctx.store.getAggregateStats(activeSessionTokens),
    };
  });

  app.get('/api/away-digest', async (req, reply) => {
    const query = req.query as {
      range?: string;
      since?: string;
      until?: string;
      lastViewed?: string;
    };

    let range;
    try {
      range = resolveAwayDigestRange({
        range: query.range,
        since: parseOptionalNumber(query.since),
        until: parseOptionalNumber(query.until),
        lastViewed: parseOptionalNumber(query.lastViewed),
      });
    } catch (err) {
      reply.code(400);
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, getErrorMessage(err));
    }

    const lifecycleLog = getLifecycleLog();
    const lifecycleEntries = await lifecycleLog.query({
      since: range.since,
      limit: 1000,
    });

    // Multi-user: scope the digest's aggregated activity to sessions the caller
    // owns (canAccessOwned is a no-op allow-all for admins/single-user).
    const user = getAuthUser(req);
    const sessions: AwayDigestSession[] = Array.from(ctx.sessions.values())
      .filter((session) => canAccessOwned(user, session.owner))
      .map((session) => ({
        id: session.id,
        name: session.name,
        status: session.status,
        inputTokens: session.inputTokens,
        outputTokens: session.outputTokens,
        totalCost: session.totalCost,
      }));

    // Run-summary trackers are keyed by ConclaveHub session id → filter by that session's owner.
    const runSummaries = Array.from(ctx.runSummaryTrackers.entries())
      .filter(([id]) => canAccessOwned(user, ctx.sessions.get(id)?.owner))
      .map(([, tracker]) => tracker.getSummary());

    // Map each subagent's Claude conversation id back to its owning session so the
    // recent-subagent lookback is owner-scoped too (fails closed when unattributable).
    const ownerByClaudeSessionId = new Map<string, string | undefined>();
    for (const s of ctx.sessions.values()) {
      if (s.claudeSessionId) ownerByClaudeSessionId.set(s.claudeSessionId, s.owner);
    }
    const subagents = subagentWatcher
      .getRecentSubagents(60)
      .filter((sa) => canAccessOwned(user, ownerByClaudeSessionId.get(sa.sessionId))) as AwayDigestSubagent[];

    // Multi-user: the lifecycle log and daily token stats carry no owner, so scope them
    // for a non-admin: keep only lifecycle entries attributable to an owned LIVE session
    // (fail closed — an ended session's owner can't be resolved, so it is dropped rather
    // than leaked), and withhold the machine-wide daily token totals entirely (they can't
    // be per-user attributed, same as globalStats in #29). Admins/single-user keep all
    // (canAccessOwned allow-all, role check false → byte-identical).
    const scopedLifecycle = lifecycleEntries.filter((e) =>
      canAccessOwned(user, ctx.sessions.get(e.sessionId ?? '')?.owner)
    );
    const nonAdminScoped = isMultiUserMode() && user.role !== 'admin';
    const digest = buildAwayDigest({
      range,
      lifecycleEntries: scopedLifecycle,
      runSummaries,
      sessions,
      dailyTokenStats: nonAdminScoped ? [] : ctx.store.getDailyStats(30),
      subagents,
      now: range.until,
    });

    return { success: true, digest };
  });

  // ═══════════════════════════════════════════════════════════════
  // Configuration & Settings (config, settings, model config, CPU priority)
  // ═══════════════════════════════════════════════════════════════

  // ========== Config ==========

  app.get('/api/config', async () => {
    return { config: ctx.store.getConfig() };
  });

  app.put('/api/config', async (req, reply) => {
    // Process-wide app config in state.json (poll interval, timeouts, the session cap,
    // respawn defaults): admin-only in multi-user mode, like PUT /api/settings.
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    const configData = parseBody(ConfigUpdateSchema, req.body, 'Invalid config');
    ctx.store.setConfig(configData as Partial<ReturnType<typeof ctx.store.getConfig>>);
    return { config: ctx.store.getConfig() };
  });

  // ========== Debug/Memory ==========

  app.get('/api/debug/memory', async () => {
    const mem = process.memoryUsage();
    const subagentStats = subagentWatcher.getStats();

    const serverMapSizes = {
      sessions: ctx.sessions.size,
      runSummaryTrackers: ctx.runSummaryTrackers.size,
      scheduledRuns: ctx.scheduledRuns.size,
      activePlanOrchestrators: ctx.activePlanOrchestrators.size,
    };

    const totalServerMapEntries = Object.values(serverMapSizes).reduce((a, b) => a + b, 0);
    const totalSubagentMapEntries = Object.values(subagentStats).reduce((a, b) => a + b, 0);

    return {
      memory: {
        rss: mem.rss,
        rssMB: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
        heapUsed: mem.heapUsed,
        heapUsedMB: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
        heapTotal: mem.heapTotal,
        heapTotalMB: Math.round((mem.heapTotal / 1024 / 1024) * 10) / 10,
        external: mem.external,
        externalMB: Math.round((mem.external / 1024 / 1024) * 10) / 10,
        arrayBuffers: mem.arrayBuffers,
        arrayBuffersMB: Math.round((mem.arrayBuffers / 1024 / 1024) * 10) / 10,
      },
      mapSizes: {
        server: serverMapSizes,
        subagentWatcher: subagentStats,
        totals: {
          serverEntries: totalServerMapEntries,
          subagentEntries: totalSubagentMapEntries,
          allEntries: totalServerMapEntries + totalSubagentMapEntries,
        },
      },
      watchers: {
        fileDebouncers: subagentStats.fileDebouncerCount,
        dirWatchers: subagentStats.dirWatcherCount,
        total: subagentStats.fileDebouncerCount + subagentStats.dirWatcherCount,
      },
      timers: {
        subagentIdleTimers: subagentStats.idleTimerCount,
        total: subagentStats.idleTimerCount,
      },
      uptime: {
        seconds: Math.round(process.uptime()),
        formatted: formatUptime(process.uptime()),
      },
      timestamp: Date.now(),
    };
  });

  // ========== System Stats ==========

  // GPU (load, memory, clock) and CPU clock readings are opt-in: the browser adds ?gpu=1 and ?cpumhz=1 only while
  // the matching header setting is on, so a default install never runs nvidia-smi or reads sysfs.
  app.get('/api/system/stats', async (req) => {
    const query = req.query as { gpu?: string; cpumhz?: string };
    const sensors = await readHostSensors({
      gpu: query.gpu === '1',
      cpuMhz: query.cpumhz === '1',
    });
    return { ...getSystemStats(), ...sensors };
  });
}
