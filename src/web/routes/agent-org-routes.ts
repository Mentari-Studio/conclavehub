/**
 * @fileoverview ConclaveHub organization and delegation routes (BRAINSTORM.md P3 §1-§4).
 *
 * Human (refused with the X-ConclaveHub-Parent-Session header):
 * - GET/PUT /api/org                       org chart + limits
 * - POST    /api/tasks { to, title, brief, caseName?, worktree?, deadlineMinutes?, budgetUsd? }
 * - POST    /api/tasks/:id/retry
 * - POST    /api/agents/usage/refresh       read every quota source now
 * - GET     /api/agents/usage               last readings (usage monitor, P3 §7b)
 * - GET/PUT /api/agents/quota               floors { minRemainingPct, sources }, benches; PUT { unbench } frees them
 * Human or agent:
 * - GET     /api/tasks                     the user: all; an agent: tasks it sent or received
 * - GET     /api/tasks/:id                 same scope
 * - POST    /api/tasks/:id/cancel          the user, or the agent that sent it
 * Agent (header names its session; the server resolves the agent):
 * - GET     /api/agents/self/team          agents it may hand work to (name, role, tier)
 * - POST    /api/agents/self/delegate { to, title, brief, worktree?, deadlineMinutes?, budgetUsd? }
 * - POST    /api/agents/self/report { status, summary, files?, evidence? }   the worker's answer
 *
 * Every guard is in src/agents/delegation.ts. Admin only in multi-user mode (agentGate).
 */
import { promises as fs } from 'node:fs';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { isAdmin } from '../route-helpers.js';
import { isMultiUserMode } from '../../config/multiuser.js';
import { isWorkspaceMember } from '../../agents/chat-access.js';
import { z } from 'zod';
import { AgentStoreError, getAgent, listAgents, updateAgent } from '../../agents/agent-store.js';
import { discoverAvailableFreeChoices } from '../../agents/free-model-discovery.js';
import { dedupeChoices, raisedChoices } from '../../agents/auto-router.js';
import { getDataDir } from '../../config/instance.js';
import { readCustomModelHosts } from '../../custom-model-hosts.js';
import { readPaBriefSchedule, runScheduledPaBriefs, writePaBriefSchedule } from '../../cron/pa-brief-scheduler.js';
import { readHeartbeatConfig, runHeartbeatCheck } from '../../cron/heartbeat.js';
import {
  DaemonConfigPatchSchema,
  latestRunByDaemon,
  listDaemonRuns,
  readDaemonConfig,
  recordDaemonRun,
  writeDaemonConfig,
  type DaemonId,
} from '../../agents/daemon-settings.js';
import {
  listAnswerRatings,
  RATING_REASONS,
  summarizeAnswerRatings,
  upsertAnswerRating,
} from '../../agents/answer-ratings.js';
import { dreamAgent } from '../../agents/memory-dreaming.js';
import { runCurator } from '../../agents/learning.js';
import { USAGE_PERIODS, usageStats } from '../../agents/usage-stats.js';
import { buildUsageOverview, dismissQuotaAlert, readDismissedQuotaAlerts } from '../../agents/usage-overview.js';
import type { UsageReading } from '../../agents/usage-monitor.js';
import type { ChoiceCheck } from '../choice-check.js';
import type { CliChoice } from '../../agents/delegation.js';
import { listClis } from '../../config/cli-registry/registry.js';
import { getLicenseStatus } from '../../config/license.js';
import { discoverManyCliModels } from '../cli-models-discovery.js';
import {
  getCollabState,
  joinCollabSession,
  leaveCollabSession,
  releaseCollabControl,
  requestCollabControl,
} from '../session-collab.js';
import {
  acceptTask,
  cancelTask,
  delegate,
  rejectTask,
  reportResult,
  resumeTask,
  switchToRaised,
  tick,
  type DelegationDeps,
} from '../../agents/delegation.js';
import { delegatesOf, ORG_ROOT, readOrg, writeOrg } from '../../agents/org-store.js';
import {
  createWorkspace,
  deleteWorkspace,
  getWorkspace,
  listWorkspaces,
  type Workspace,
  orgForCase,
  TASK_CHANNEL,
  updateWorkspace,
  updateWorkspaceLogo,
  WORKSPACE_ID_PATTERN,
} from '../../agents/workspace-store.js';
import { imageLogoType, WorkspaceLogoHashSchema, workspaceLogoPath } from '../../agents/workspace-logo.js';
import { applyTaskEvent, getTask, listTasks, type Task, type TaskOrigin } from '../../agents/task-store.js';
import { CliChoiceSchema, readQuota, writeQuota, type UsageMonitor } from '../../agents/usage-monitor.js';
import { agentErrorReply, agentGate } from './agent-routes.js';
import { withoutSensitive } from '../../agents/sensitive-data.js';
import { resolveCaller } from './agent-knowledge-routes.js';
import { chatTurnOrigin } from '../chat-service.js';
import {
  answerDecision,
  createDecision,
  type DecisionItem,
  dismissDecision,
  escalateDecision,
  getDecision,
  listDecisions,
  noteAsking,
  stillAsking,
} from '../../agents/decision-gate.js';
import { SseEvent } from '../sse-events.js';
import { repositoryOfCase } from '../../agents/final-gate.js';
import { detectTestCommand } from '../../agents/verify-gate.js';

const caseName = z
  .string()
  .regex(/^[a-zA-Z0-9_-]+$/)
  .max(100);
const DelegateSchema = z
  .object({
    to: z.string().max(40),
    title: z.string().trim().min(1).max(200),
    brief: z.string().trim().min(1).max(20_000),
    ask: z.string().trim().max(2000).optional(),
    dependsOn: z.array(z.string().max(44)).max(20).optional(),
    planStepId: z.string().trim().max(40).optional(),
    scope: z.string().trim().max(2000).optional(),
    acceptanceCriteria: z.string().trim().max(2000).optional(),
    worktree: z.boolean().optional(),
    deadlineMinutes: z.number().int().min(1).max(1440).optional(),
    budgetUsd: z.number().min(0).max(1000).optional(),
  })
  .strict();
const HumanTaskSchema = DelegateSchema.extend({ caseName: caseName.optional() }).strict();

const CLOSED_TASK = new Set(['done', 'failed', 'cancelled']);

export function humanOnly(req: FastifyRequest, what: string): void {
  if (req.headers['x-conclavehub-parent-session']) throw new AgentStoreError(`Only the user ${what}`, 'forbidden');
}

/** Who is asking: 'human', or the agent of the calling session (its id + session). */
export async function asker(req: FastifyRequest): Promise<{ id: string; sessionId?: string; caseName?: string }> {
  if (!req.headers['x-conclavehub-parent-session']) return { id: ORG_ROOT };
  const c = await resolveCaller(req, 'self');
  return { id: c.agent.id, sessionId: c.sessionId, caseName: c.caseName };
}

const visible = (t: Task, who: string) => who === ORG_ROOT || t.from === who || t.to === who;

export function registerAgentOrgRoutes(
  app: FastifyInstance,
  deps: DelegationDeps,
  monitor?: UsageMonitor,
  broadcast?: (event: string, data: unknown) => void,
  wakeAgent?: (workspaceId: string, agentId: string, prompt: string, origin?: TaskOrigin) => Promise<void>,
  checkChatFailovers?: () => Promise<string[]>,
  checkChoice?: (c: CliChoice) => Promise<ChoiceCheck>,
  endWorkspace?: (ws: Workspace) => Promise<void>
): void {
  let refreshInFlight: Promise<UsageReading[]> | null = null;
  const runUsageRefresh = (force = false): Promise<UsageReading[]> => {
    if (!monitor) return Promise.resolve([]);
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = (async () => {
      const startedAt = Date.now();
      try {
        const readings = await monitor.refresh(force ? { force: true } : undefined);
        recordDaemonRun({
          daemon: 'usageMonitor',
          at: Date.now(),
          status: 'success',
          modelUsed: 'system (quota poll)',
          summary: `Refreshed ${readings.length} quota source(s): ${readings
            .map((r) => `${r.source}${r.remainingPct !== undefined ? ` ${Math.round(r.remainingPct)}%` : ''}`)
            .join(', ')}.`,
          outputPaths: ['conclavehub.db (quota)'],
          durationMs: Date.now() - startedAt,
        });
        return readings;
      } catch (err) {
        recordDaemonRun({
          daemon: 'usageMonitor',
          at: Date.now(),
          status: 'failed',
          modelUsed: 'system (quota poll)',
          summary: 'Quota usage refresh failed.',
          outputPaths: ['conclavehub.db (quota)'],
          error: err instanceof Error ? err.message : String(err),
          durationMs: Date.now() - startedAt,
        });
        throw err;
      } finally {
        refreshInFlight = null;
      }
    })();
    return refreshInFlight;
  };
  let firstReadDone = false;
  const ensureUsageReadings = async (force = false, forceProbe = false): Promise<UsageReading[]> => {
    if (!monitor) return [];
    if (!force) {
      // Only the first empty read starts a refresh. Its `agent:usage` events make open pages read again, so without
      // this a computer with no usage data at all would refresh in an endless loop. The timer and Refresh go on.
      const cached = monitor.list();
      if (cached.length > 0 || firstReadDone) return cached;
      firstReadDone = true;
    }
    // Run full refresh in background (logs daemon run + streams Phase 2 slow probes via SSE),
    // while returning Phase 1 fast readings immediately so UI never blocks on tmux PTY probes.
    void runUsageRefresh(forceProbe).catch(() => {});
    return monitor.refreshFast(forceProbe ? { force: true } : undefined);
  };

  const pass = async (raised: CliChoice[] = []): Promise<void> => {
    // The switch turns off failover only: deadlines and queued tasks still need the pass.
    const failover = readDaemonConfig().quotaFailover.enabled;
    if (failover && raised.length) {
      await monitor?.refreshFast().catch(() => {}); // the last reading can be ten minutes old
      await switchToRaised(raised, deps);
    }
    await tick(failover ? deps : { ...deps, limitHit: undefined, modelLow: undefined });
  };
  if (!process.env.VITEST) {
    const timer = setInterval(() => {
      void pass().catch((e) => console.warn('[tasks] tick:', e));
    }, 15_000);
    // Human decision 2026-11-29: every quota source every 10 min, first read shortly after boot.
    const usage = setInterval(() => {
      if (!readDaemonConfig().usageMonitor.enabled) return;
      void runUsageRefresh().catch(() => {});
    }, 10 * 60_000);
    const first = setTimeout(() => {
      if (!readDaemonConfig().usageMonitor.enabled) return;
      void runUsageRefresh().catch(() => {});
    }, 3_000);
    for (const t of [timer, usage, first]) t.unref();
    app.addHook('onClose', async () => {
      clearInterval(timer);
      clearInterval(usage);
      clearTimeout(first);
    });
  }

  // Centralized Background Daemons control plane (enable/disable, model selection, status & output log).
  app.get('/api/daemons', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    const q = (req.query ?? {}) as { daemon?: string; limit?: string };
    const daemonFilter = (['dreaming', 'curator', 'heartbeat', 'usageMonitor', 'quotaFailover'] as const).includes(
      q.daemon as DaemonId
    )
      ? (q.daemon as DaemonId)
      : undefined;
    const limit = Math.max(1, Math.min(60, Number(q.limit) || 30));
    return {
      success: true,
      data: {
        config: readDaemonConfig(),
        heartbeat: readHeartbeatConfig(),
        latest: latestRunByDaemon(),
        runs: listDaemonRuns({ daemon: daemonFilter, limit }),
      },
    };
  });

  app.put('/api/daemons', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      humanOnly(req, 'changes daemon settings');
      const patch = DaemonConfigPatchSchema.parse(req.body ?? {});
      const config = writeDaemonConfig(patch);
      return { success: true, data: { config, latest: latestRunByDaemon() } };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post<{ Params: { name: string } }>('/api/daemons/:name/run', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      humanOnly(req, 'runs a background daemon');
      const name = req.params.name as DaemonId;
      const body = z
        .object({ agentId: z.string().min(1).max(80).optional() })
        .strict()
        .parse(req.body ?? {});
      if (name === 'dreaming') {
        const agents = await listAgents();
        const target = body.agentId ? agents.find((a) => a.id === body.agentId) : agents[0];
        if (!target) throw new AgentStoreError('No agent found to run Dreaming on', 'not_found');
        const entry = await dreamAgent(target.id);
        return { success: true, data: { entry, latest: latestRunByDaemon(), runs: listDaemonRuns({ limit: 30 }) } };
      }
      if (name === 'curator') {
        const agents = await listAgents();
        const target = body.agentId ? agents.find((a) => a.id === body.agentId) : agents[0];
        if (!target) throw new AgentStoreError('No agent found to run Skill Curator on', 'not_found');
        const result = await runCurator(target);
        return { success: true, data: { result, latest: latestRunByDaemon(), runs: listDaemonRuns({ limit: 30 }) } };
      }
      if (name === 'heartbeat') {
        const report = await runHeartbeatCheck({ forceNotify: false });
        return { success: true, data: { report, latest: latestRunByDaemon(), runs: listDaemonRuns({ limit: 30 }) } };
      }
      if (name === 'usageMonitor') {
        const readings = await runUsageRefresh();
        return { success: true, data: { readings, latest: latestRunByDaemon(), runs: listDaemonRuns({ limit: 30 }) } };
      }
      if (name === 'quotaFailover') {
        const startedAt = Date.now();
        const [taskChanged, chatSwitched] = await Promise.all([
          tick(deps).catch(() => [] as string[]),
          checkChatFailovers ? checkChatFailovers().catch(() => [] as string[]) : Promise.resolve([] as string[]),
        ]);
        const run = recordDaemonRun({
          daemon: 'quotaFailover',
          at: Date.now(),
          status: 'success',
          modelUsed: 'system (failover watcher)',
          summary:
            taskChanged.length || chatSwitched.length
              ? `Switched ${chatSwitched.length} chat/Lead session(s) and updated ${taskChanged.length} task(s).`
              : 'All active agent sessions healthy — no quota failover needed.',
          outputPaths: ['conclavehub.db (quota, tasks)'],
          durationMs: Date.now() - startedAt,
        });
        return { success: true, data: { run, latest: latestRunByDaemon(), runs: listDaemonRuns({ limit: 30 }) } };
      }
      throw new AgentStoreError(`Unknown daemon "${name}"`, 'invalid');
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get('/api/agents/usage', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    return { success: true, data: await ensureUsageReadings(false) };
  });

  app.get('/api/agents/usage/overview', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const q = (req.query ?? {}) as { refresh?: string };
      const refresh = q.refresh === '1' || q.refresh === 'true';
      const readings = await ensureUsageReadings(refresh);
      const clis = listClis();
      const agentCliIds = clis.filter((c) => c.kind === 'agent' && c.enabled !== false).map((c) => c.id as string);
      const modelsByCli = await discoverManyCliModels(agentCliIds, { refresh });
      const lic = getLicenseStatus();
      const overview = await buildUsageOverview({
        readings,
        modelsByCli,
        clis,
        license: { tier: lic.tier, email: lic.issuedTo, expiresAt: lic.expiresAt },
        dismissedAlertIds: readDismissedQuotaAlerts(),
      });
      return { success: true, data: overview };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  // Same access rule as the overview: the owner, or an admin in multi-user mode.
  app.get('/api/agents/usage/stats', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const q = z
        .object({
          period: z.enum(USAGE_PERIODS).default('7d'),
          tz: z.coerce.number().int().min(-840).max(840).default(0),
        })
        .strict()
        .parse(req.query ?? {});
      const stats = await usageStats(q.period, q.tz);
      const clis = listClis();
      const notReported = stats.notReported.map((n) => ({
        ...n,
        label: clis.find((c) => c.id === n.cli)?.label ?? n.cli,
      }));
      return { success: true, data: { ...stats, notReported } };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post('/api/agents/usage/alerts/dismiss', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      humanOnly(req, 'dismisses quota alerts');
      const b = z
        .object({ id: z.string().trim().min(1).max(160) })
        .strict()
        .parse(req.body ?? {});
      dismissQuotaAlert(b.id);
      return { success: true, data: { dismissed: b.id } };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get('/api/agents/ratings', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    const q = (req.query ?? {}) as { workspaceId?: string; limit?: string };
    const limit = q.limit ? Math.min(Math.max(Number(q.limit) || 200, 1), 1000) : 500;
    const ratings = listAnswerRatings({ workspaceId: q.workspaceId, limit });
    return { success: true, data: { ratings, summary: summarizeAnswerRatings(ratings) } };
  });

  app.post('/api/agents/ratings', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      humanOnly(req, 'rates agent answers');
      const b = z
        .object({
          workspaceId: z.string().trim().min(1).max(120),
          channelId: z.string().trim().min(1).max(120).optional(),
          messageId: z.string().trim().min(1).max(120).optional(),
          taskId: z.string().trim().min(1).max(120).optional(),
          agentId: z.string().trim().min(1).max(80),
          cli: z.string().max(40).optional(),
          model: z.string().max(160).optional(),
          source: z.string().max(160).optional(),
          complexity: z.enum(['fast', 'standard', 'deep']).optional(),
          tokens: z.number().int().min(0).optional(),
          costUsd: z.number().min(0).optional(),
          latencyMs: z.number().int().min(0).optional(),
          failovers: z.number().int().min(0).optional(),
          rating: z.enum(['up', 'down']),
          reason: z.enum(RATING_REASONS).optional(),
          note: z.string().max(500).optional(),
        })
        .strict()
        .parse(req.body ?? {});
      const saved = upsertAnswerRating(b);
      return { success: true, data: saved };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get('/api/agents/ratings/export', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    const q = (req.query ?? {}) as { workspaceId?: string };
    const ratings = listAnswerRatings({ workspaceId: q.workspaceId, limit: 2000 });
    return {
      success: true,
      data: {
        exportedAt: Date.now(),
        localOnly: true,
        summary: summarizeAnswerRatings(ratings),
        ratings,
      },
    };
  });

  app.post('/api/agents/usage/refresh', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      humanOnly(req, 'refreshes usage');
      const forceProbe = Boolean((req.body as { force?: boolean } | undefined)?.force);
      return { success: true, data: await ensureUsageReadings(true, forceProbe) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get('/api/agents/quota', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    return { success: true, data: await readQuota() };
  });

  app.put('/api/agents/quota', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      humanOnly(req, 'changes quota floors');
      const pct = z.number().min(0).max(100);
      const count = z.number().int().min(1).max(10).optional();
      const b = z
        .object({
          minRemainingPct: pct.optional(),
          sources: z.record(z.string().max(120), z.object({ minRemainingPct: pct }).strict()).optional(),
          defaultCliChain: z.array(CliChoiceSchema).max(16).optional(),
          defaultWorkerCliChain: z.array(CliChoiceSchema).max(16).optional(),
          autoAppendFreeFallback: z.boolean().optional(),
          unbench: z.array(z.string().max(200)).max(50).optional(),
          tasksPerProvider: count,
          maxHandedOn: count,
          maxRevisions: count,
          afterRevisions: z.enum(['user', 'lead']).optional(),
        })
        .strict()
        .parse(req.body ?? {});
      const before = await readQuota();
      const saved = await writeQuota(b);
      const raised = [
        ...raisedChoices(before.defaultCliChain, saved.defaultCliChain),
        ...raisedChoices(before.defaultWorkerCliChain, saved.defaultWorkerCliChain),
      ];
      // Not awaited: moving running work stops sessions, and the settings page waits for this answer.
      void pass(raised).catch((e) => console.warn('[tasks] model order:', e));
      return { success: true, data: saved };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  // One tiny question to one priority entry (choice-check.ts): takes up to about 90 seconds.
  app.post('/api/agents/quota/test', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      humanOnly(req, 'tests models');
      if (!checkChoice) throw new AgentStoreError('Model tests are not available here', 'conflict');
      return { success: true, data: await checkChoice(CliChoiceSchema.parse(req.body ?? {})) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  // Live discovery of all $0 free models currently available on this machine (OpenCode free, Gemini CLI, local/free endpoints).
  app.get('/api/agents/free-models', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const q = (req.query ?? {}) as { refresh?: string };
      const endpoints = await readCustomModelHosts(getDataDir()).catch(() => []);
      const models = await discoverAvailableFreeChoices(endpoints, {
        force: q.refresh === '1' || q.refresh === 'true',
      });
      return { success: true, data: { models } };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  // 1-click populate discovered free models into Worker Priority (cheap/free first) and Lead fallback tail,
  // optionally applying smart Lead-vs-Worker tiering to all agents.
  app.post('/api/agents/quota/populate-free', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      humanOnly(req, 'populates free fallback models');
      const b = z
        .object({
          applyToAgents: z.boolean().optional(),
          forceRefresh: z.boolean().optional(),
        })
        .strict()
        .parse(req.body ?? {});
      const endpoints = await readCustomModelHosts(getDataDir()).catch(() => []);
      const discovered = await discoverAvailableFreeChoices(endpoints, { force: b.forceRefresh });
      const freeChoices = discovered.map(({ cli, model, endpoint }) => ({
        cli,
        ...(model ? { model } : {}),
        ...(endpoint ? { endpoint } : {}),
      }));
      const current = await readQuota();
      const leadBase = current.defaultCliChain.length
        ? current.defaultCliChain
        : [{ cli: 'codex' }, { cli: 'antigravity' }, { cli: 'claude' }];
      const nextLeadChain = dedupeChoices([...leadBase, ...freeChoices.slice(0, 4)]).slice(0, 16);
      // Workers run on fast/free models FIRST, falling back to cheaper/other harnesses only if needed.
      const nextWorkerChain = dedupeChoices([
        ...freeChoices,
        ...leadBase.filter((c) => c.cli !== 'codex' || /mini|luna|flash/i.test(c.model ?? '')),
      ]).slice(0, 16);
      const saved = await writeQuota({
        defaultCliChain: nextLeadChain,
        defaultWorkerCliChain: nextWorkerChain,
        autoAppendFreeFallback: false,
      });
      let updatedAgents = 0;
      if (b.applyToAgents) {
        const allAgents = await listAgents();
        const workspaces = await listWorkspaces();
        const leadIds = new Set(workspaces.map((w) => w.lead).filter(Boolean) as string[]);
        for (const ag of allAgents) {
          const isLead = ag.roleId === 'lead' || leadIds.has(ag.id) || !!ag.permissions?.assistant;
          const primary = isLead ? nextLeadChain[0] : nextWorkerChain[0];
          if (!primary) continue;
          await updateAgent(ag.id, {
            preferredCli: primary.cli,
            ...(primary.model ? { preferredModel: primary.model } : {}),
            cliChain: [],
          });
          updatedAgents++;
        }
      }
      return {
        success: true,
        data: { quota: saved, discovered, updatedAgents },
      };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get('/api/org', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      return { success: true, data: await readOrg() };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.put('/api/org', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      humanOnly(req, 'edits the organization');
      return { success: true, data: await writeOrg(req.body ?? {}) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  // ---- Workspaces (BRAINSTORM L step 3). Reading is open to agents; writes are the human's. ----
  type WsP = { Params: { id: string } };
  // Multi-user (Pro): a non-admin sees the workspaces they are a member of (`chat-access.ts`).
  const member = (req: FastifyRequest, id: string) =>
    !isMultiUserMode() || isAdmin(req) || (!!req.authUser && isWorkspaceMember(req.authUser, id));
  app.get('/api/workspaces', async (req, reply) => {
    if (isMultiUserMode() && !isAdmin(req) && !req.authUser && !agentGate(req, reply)) return;
    try {
      return { success: true, data: (await listWorkspaces()).filter((w) => member(req, w.id)) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });
  app.get<WsP>('/api/workspaces/:id', async (req, reply) => {
    if (!member(req, req.params.id) && !agentGate(req, reply)) return;
    try {
      const ws = await getWorkspace(req.params.id);
      if (!ws) throw new AgentStoreError(`Workspace "${req.params.id}" not found`, 'not_found');
      return { success: true, data: ws };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });
  app.post('/api/workspaces', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      humanOnly(req, 'creates workspaces');
      const ws = await createWorkspace(req.body ?? {});
      reply.code(201);
      return { success: true, data: ws };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });
  app.put<WsP>('/api/workspaces/:id', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      humanOnly(req, 'edits workspaces');
      return { success: true, data: await updateWorkspace(req.params.id, req.body ?? {}) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });
  const workspaceId = z.string().regex(WORKSPACE_ID_PATTERN);
  const imageParams = z.object({ id: workspaceId, hash: WorkspaceLogoHashSchema });
  app.get('/api/workspaces/:id/logo/:hash', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      humanOnly(req, 'reads workspace logos');
      const { id, hash } = imageParams.parse(req.params);
      const ws = await getWorkspace(id);
      if (ws?.logo.kind === 'image' && ws.logo.hash === hash) {
        const bytes = await fs.readFile(workspaceLogoPath(id, hash)).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== 'ENOENT') throw err;
          return undefined;
        });
        const contentType = bytes && imageLogoType(bytes);
        if (contentType) {
          return reply
            .type(contentType)
            .header('X-Content-Type-Options', 'nosniff')
            .header('Cache-Control', 'private, no-store')
            .send(bytes);
        }
      }
      throw new AgentStoreError('Workspace logo not found', 'not_found');
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });
  app.put<WsP>('/api/workspaces/:id/logo', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      humanOnly(req, 'edits workspaces');
      return { success: true, data: await updateWorkspaceLogo(workspaceId.parse(req.params.id), req.body) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });
  app.delete<WsP>('/api/workspaces/:id/logo', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      humanOnly(req, 'edits workspaces');
      return { success: true, data: await updateWorkspaceLogo(workspaceId.parse(req.params.id), { kind: 'initials' }) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });
  app.delete<WsP>('/api/workspaces/:id', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      humanOnly(req, 'deletes workspaces');
      const ws = await getWorkspace(req.params.id);
      await deleteWorkspace(req.params.id);
      // Its work ends with it, or agents go on spending tokens where nobody can see them. Files and results stay.
      if (ws) {
        await endWorkspace?.(ws);
        if (!(await listWorkspaces()).some((w) => w.caseName === ws.caseName))
          for (const t of await listTasks())
            if (t.caseName === ws.caseName && !CLOSED_TASK.has(t.state))
              await cancelTask(t.id, ORG_ROOT, deps).catch((e) => console.warn('[tasks] cancel:', e));
      }
      return { success: true };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get('/api/tasks', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const who = await asker(req);
      // Finished work of a deleted workspace leaves the lists with it; work still open stays in sight.
      const spaces = await listWorkspaces();
      const cases = new Set(spaces.map((w) => w.caseName));
      const ids = new Set(spaces.map((w) => w.id));
      const here = (t: Task) =>
        t.origin?.workspace ? ids.has(t.origin.workspace) : !t.caseName || cases.has(t.caseName);
      const tasks = (await listTasks()).filter((t) => visible(t, who.id) && (here(t) || !CLOSED_TASK.has(t.state)));
      return { success: true, data: who.id === ORG_ROOT ? tasks : await withoutSensitive(tasks, who.caseName) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>('/api/tasks/:id', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const who = await asker(req);
      const t = await getTask(req.params.id);
      const shown = t && (who.id === ORG_ROOT || (await withoutSensitive([t], who.caseName)).length > 0);
      if (!t || !shown || !visible(t, who.id))
        throw new AgentStoreError(`Task ${req.params.id} not found`, 'not_found');
      return { success: true, data: t };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post('/api/tasks', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      humanOnly(req, 'creates a task here (agents use delegate)');
      const b = HumanTaskSchema.parse(req.body ?? {});
      return { success: true, data: await delegate({ ...b, from: ORG_ROOT }, deps) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>('/api/tasks/:id/cancel', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const who = await asker(req);
      return { success: true, data: await cancelTask(req.params.id, who.id, deps) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>('/api/tasks/:id/accept', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const who = await asker(req);
      const b = z
        .object({ note: z.string().max(1000).optional() })
        .strict()
        .parse(req.body ?? {});
      return { success: true, data: await acceptTask(req.params.id, who.id, b.note, deps) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>('/api/tasks/:id/reject', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const who = await asker(req);
      const b = z
        .object({
          reason: z.string().trim().min(1).max(4000).default('Result needs revision'),
          testsWrong: z.boolean().optional(),
        })
        .strict()
        .parse(req.body ?? {});
      return { success: true, data: await rejectTask(req.params.id, who.id, b.reason, deps, b.testsWrong) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>('/api/tasks/:id/retry', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      humanOnly(req, 'retries a task');
      if ((await getTask(req.params.id))?.waiting === 'budget')
        return { success: true, data: await resumeTask(req.params.id, deps) };
      const t = await applyTaskEvent(req.params.id, { type: 'retry', now: Date.now() });
      deps.notify(t, 'retried');
      void tick(deps).catch(() => {});
      return { success: true, data: t };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get('/api/agents/self/team', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const who = await asker(req);
      if (who.id === ORG_ROOT)
        throw new AgentStoreError('"self" needs the X-ConclaveHub-Parent-Session header', 'invalid');
      const allowed = new Set(delegatesOf(await orgForCase(who.caseName), who.id));
      const team = (await listAgents())
        .filter((a) => allowed.has(a.id))
        .map((a) => ({ id: a.id, name: a.name, role: a.role, cli: a.preferredCli, tier: a.tier }));
      return { success: true, data: team };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post('/api/agents/self/delegate', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const who = await asker(req);
      if (who.id === ORG_ROOT)
        throw new AgentStoreError('"self" needs the X-ConclaveHub-Parent-Session header', 'invalid');
      const b = DelegateSchema.parse(req.body ?? {});
      if (!(await getAgent(b.to))) throw new AgentStoreError(`Agent "${b.to}" not found`, 'not_found');
      // Work on a plan never lands loose in the main folder: its own worktree, the project's tests, merged when accepted.
      const step = b.planStepId && who.caseName && (await repositoryOfCase(who.caseName));
      const r = await delegate(
        {
          ...b,
          ...(step ? { worktree: true, verifyCommand: await detectTestCommand(who.caseName) } : {}),
          from: who.id,
          fromSessionId: who.sessionId,
          origin: chatTurnOrigin(who.sessionId),
          caseName: who.caseName,
        },
        deps
      );
      return { success: true, data: r };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post('/api/agents/self/report', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const who = await asker(req);
      if (!who.sessionId) throw new AgentStoreError('"self" needs the X-ConclaveHub-Parent-Session header', 'invalid');
      return { success: true, data: await reportResult(who.sessionId, req.body ?? {}, deps) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  /** The agent stopped waiting: the answer goes to it as a message, else nobody would act on it. */
  async function lateAnswer(d: DecisionItem): Promise<void> {
    if (stillAsking(d.id)) return;
    const text = `[ConclaveHub] Answer to your earlier question "${d.question}": ${d.answer}\nGo on with it now.`;
    const task = (await listTasks()).find((t) => t.workerSessionId === d.sessionId);
    if (task) {
      if (task.state === 'running') await deps.say?.(d.sessionId, text).catch(() => {});
    } else if (d.workspaceId && d.agentId) {
      const at = d.channel && d.thread ? { workspace: d.workspaceId, channel: d.channel, thread: d.thread } : undefined;
      await wakeAgent?.(d.workspaceId, d.agentId, text, at).catch((e) => console.warn('[decision] late answer:', e));
    }
  }

  // Blocking decision gates (`ask_user` MCP tool + Lead-first routing + Activity/Thread UI).
  app.get('/api/decisions', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const q = (req.query ?? {}) as { status?: string; workspaceId?: string; approver?: string };
      const status =
        q.status === 'pending' || q.status === 'answered' || q.status === 'dismissed' ? q.status : undefined;
      const approver = q.approver === 'lead' || q.approver === 'human' ? q.approver : undefined;
      return { success: true, data: await listDecisions({ status, workspaceId: q.workspaceId, approver }) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get('/api/agents/self/decisions', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const who = await asker(req);
      const q = (req.query ?? {}) as { status?: string };
      const status =
        q.status === 'pending' || q.status === 'answered' || q.status === 'dismissed' ? q.status : 'pending';
      return {
        success: true,
        data: await listDecisions({ status, approver: 'lead', leadAgentId: who.id }),
      };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post('/api/agents/self/ask-user', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const who = await asker(req);
      if (!who.sessionId) throw new AgentStoreError('"self" needs the X-ConclaveHub-Parent-Session header', 'invalid');
      const b = z
        .object({
          question: z.string().trim().min(1).max(2000),
          options: z.array(z.string().trim().min(1).max(200)).max(8).optional(),
          scope: z.enum(['technical', 'product', 'destructive']).optional(),
        })
        .strict()
        .parse(req.body ?? {});
      const agent = who.id !== ORG_ROOT ? await getAgent(who.id) : undefined;
      let origin = chatTurnOrigin(who.sessionId);
      const workspaces = await listWorkspaces();
      if (!origin) {
        const workerTask = (await listTasks()).find((t) => t.workerSessionId === who.sessionId);
        if (workerTask?.origin) {
          origin = workerTask.origin;
        } else if (workerTask?.caseName) {
          const ws = workspaces.find((w) => w.caseName === workerTask.caseName);
          if (ws) origin = { workspace: ws.id, channel: TASK_CHANNEL, thread: workerTask.id };
        }
      }
      const ws = workspaces.find((w) => w.id === origin?.workspace || (who.caseName && w.caseName === who.caseName));
      const isWorkerUnderLead = Boolean(ws?.lead && who.id !== ORG_ROOT && who.id !== ws.lead);
      const scope = b.scope ?? (isWorkerUnderLead ? 'technical' : 'product');
      // Route technical worker decisions to the Workspace Lead first; only product/destructive
      // decisions (or questions from the Lead herself) interrupt the human in "Needs your approval".
      const approver = isWorkerUnderLead && scope === 'technical' ? 'lead' : 'human';
      const leadAgentId = approver === 'lead' ? ws?.lead : undefined;
      const item = await createDecision({
        sessionId: who.sessionId,
        agentId: agent?.id,
        agentName: agent?.name ?? who.id,
        workspaceId: origin?.workspace ?? ws?.id,
        channel: origin?.channel,
        thread: origin?.thread,
        question: b.question,
        options: b.options,
        scope,
        approver,
        leadAgentId,
      });
      if (approver === 'lead' && ws?.id && leadAgentId && wakeAgent) {
        const optsText = item.options.length ? ` Options: ${item.options.join(' | ')}.` : '';
        const leadPrompt =
          `[ConclaveHub · Worker Decision (${item.id})] ${item.agentName} needs a technical approval: "${item.question}".${optsText} ` +
          `Use resolve_decision(decision_id="${item.id}", answer="...") to unblock them directly, or call escalate_decision(decision_id="${item.id}", reason="...") if the human user must decide.`;
        void wakeAgent(ws.id, leadAgentId, leadPrompt).catch(() => undefined);
      } else {
        broadcast?.(SseEvent.ApprovalPending, {
          item: {
            id: item.id,
            kind: 'question',
            sessionId: item.sessionId,
            sessionName: item.agentName,
            message: item.question,
            options: item.options.map((label, idx) => ({ n: idx + 1, label })),
            createdAt: item.createdAt,
          },
        });
      }
      reply.code(201);
      return { success: true, data: item };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>('/api/agents/self/decisions/:id/resolve', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const who = await asker(req);
      const existing = await getDecision(req.params.id);
      if (!existing) throw new AgentStoreError(`Decision "${req.params.id}" not found`, 'not_found');
      if (who.id !== ORG_ROOT && existing.leadAgentId !== who.id) {
        throw new AgentStoreError('Only the assigned workspace lead or human may resolve this decision', 'forbidden');
      }
      const { answer } = z
        .object({ answer: z.string().trim().min(1).max(4000) })
        .strict()
        .parse(req.body ?? {});
      const item = await answerDecision(req.params.id, answer, who.id === ORG_ROOT ? 'human' : `lead:${who.id}`);
      void lateAnswer(item);
      broadcast?.(SseEvent.ApprovalResolved, { id: item.id, status: item.status });
      return { success: true, data: item };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>('/api/agents/self/decisions/:id/escalate', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const who = await asker(req);
      const existing = await getDecision(req.params.id);
      if (!existing) throw new AgentStoreError(`Decision "${req.params.id}" not found`, 'not_found');
      if (who.id !== ORG_ROOT && existing.leadAgentId !== who.id) {
        throw new AgentStoreError('Only the assigned workspace lead may escalate this decision', 'forbidden');
      }
      const { reason } = z
        .object({ reason: z.string().trim().max(600).optional() })
        .strict()
        .parse(req.body ?? {});
      const item = await escalateDecision(req.params.id, reason);
      broadcast?.(SseEvent.ApprovalPending, {
        item: {
          id: item.id,
          kind: 'question',
          sessionId: item.sessionId,
          sessionName: item.agentName,
          message: item.escalationReason
            ? `[Escalated by Lead] ${item.question} (${item.escalationReason})`
            : item.question,
          options: item.options.map((label, idx) => ({ n: idx + 1, label })),
          createdAt: item.createdAt,
        },
      });
      return { success: true, data: item };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>('/api/agents/self/ask-user/:id', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const item = await getDecision(req.params.id);
      if (!item) throw new AgentStoreError(`Decision "${req.params.id}" not found`, 'not_found');
      noteAsking(item);
      return { success: true, data: item };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>('/api/decisions/:id/answer', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      humanOnly(req, 'answers a decision');
      const { answer } = z
        .object({ answer: z.string().trim().min(1).max(4000) })
        .strict()
        .parse(req.body ?? {});
      const item = await answerDecision(req.params.id, answer, 'human');
      void lateAnswer(item);
      broadcast?.(SseEvent.ApprovalResolved, { id: item.id, status: item.status });
      return { success: true, data: item };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>('/api/decisions/:id/dismiss', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      humanOnly(req, 'dismisses a decision');
      const item = await dismissDecision(req.params.id);
      broadcast?.(SseEvent.ApprovalResolved, { id: item.id, status: item.status });
      return { success: true, data: item };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  // Scheduled Team PA Briefs (Pro `scheduled-briefs`; CE refuses 403).
  app.get('/api/agents/pa-brief/schedule', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      return { success: true, data: readPaBriefSchedule() };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.put('/api/agents/pa-brief/schedule', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      humanOnly(req, 'schedules team PA briefs');
      return { success: true, data: writePaBriefSchedule(req.body ?? {}) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post('/api/agents/pa-brief/schedule/run', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      humanOnly(req, 'runs scheduled team PA briefs');
      return { success: true, data: await runScheduledPaBriefs(true) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  // Multiplayer Real-Time Shared Sessions (Pro `multiplayer-sessions`; CE refuses 403).
  const collabRole = (req: FastifyRequest): 'admin' | 'member' | 'viewer' => {
    const r = req.authUser?.role;
    return r === 'admin' ? 'admin' : r === 'viewer' ? 'viewer' : 'member';
  };

  app.get<{ Params: { id: string } }>('/api/sessions/:id/collab', async (req, reply) => {
    try {
      return { success: true, data: getCollabState(req.params.id) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>('/api/sessions/:id/collab/join', async (req, reply) => {
    try {
      const username = req.authUser?.username || 'owner';
      const state = joinCollabSession(req.params.id, { username, role: collabRole(req) });
      broadcast?.(SseEvent.SessionUpdated, { id: req.params.id, collab: state });
      return { success: true, data: state };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>('/api/sessions/:id/collab/leave', async (req, reply) => {
    try {
      const username = req.authUser?.username || 'owner';
      const state = leaveCollabSession(req.params.id, username);
      broadcast?.(SseEvent.SessionUpdated, { id: req.params.id, collab: state });
      return { success: true, data: state };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>('/api/sessions/:id/collab/control', async (req, reply) => {
    try {
      const username = req.authUser?.username || 'owner';
      const state = requestCollabControl(req.params.id, { username, role: collabRole(req) });
      broadcast?.(SseEvent.SessionUpdated, { id: req.params.id, collab: state });
      return { success: true, data: state };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.delete<{ Params: { id: string } }>('/api/sessions/:id/collab/control', async (req, reply) => {
    try {
      const username = req.authUser?.username || 'owner';
      const state = releaseCollabControl(req.params.id, username);
      broadcast?.(SseEvent.SessionUpdated, { id: req.params.id, collab: state });
      return { success: true, data: state };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });
}
