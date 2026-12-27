/**
 * @fileoverview The server side of ConclaveHub delegation (src/agents/delegation.ts) and the usage monitor
 * (src/agents/usage-monitor.ts). Worker and probe sessions start through the SAME routes a user would use
 * (worktree create, POST /api/quick-start, POST /api/sessions), in-process, so every check those routes
 * make still applies. A background start (the watcher) has no request to borrow credentials from, so it
 * presents the server's own login (env), as `conclavehub agent` does.
 */
import { isLocked } from './chat/lead-lock.js';
import { hasConversation } from '../agents/claude-conversation.js';
import fs from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { getAgent, listAgents, probeDir, recordAgentSession } from '../agents/agent-store.js';
import {
  enqueueJob,
  getMember,
  jobForSession,
  isMemberSessionId,
  memberOfSession,
  memberOnline,
  memberSessionAlive,
  presenceOf,
} from '../agents/host-members.js';
import { buildSnapshot } from '../agents/snapshot.js';
import { skillIndex } from '../agents/skill-store.js';
import { workerPrompt, type CliChoice, type DelegationDeps } from '../agents/delegation.js';
import type { TaskOrigin } from '../agents/task-store.js';
import { startsFrom } from '../agents/step-tests.js';

import { createPickCli, chainOf, providerOf, sourceOf } from '../agents/auto-router.js';
import { firstCommit, updateWorktree } from '../agents/verify-gate.js';
import { repositoryOfCase } from '../agents/final-gate.js';
import { resolveCasePath } from './routes/case-routes.js';
import { defaultHarnessLeases } from '../agents/harness-lease.js';
import { freeModeApplies, isFreeChoice, isFreeCloudChoice, isPooledFree } from '../agents/free-mode.js';
import { discoverAvailableFreeChoices } from '../agents/free-model-discovery.js';
import { sanitizeTextForFreeTier } from '../agents/free-providers.js';
import { isAllowedChoice } from '../agents/sensitive-data.js';
import { listWorkspaces, type Workspace } from '../agents/workspace-store.js';
import { getCli } from '../config/cli-registry/index.js';
import { ORG_ROOT } from '../agents/org-store.js';
import {
  benchSource,
  clearBench,
  createUsageMonitor,
  parseClaudeOAuthUsage,
  readQuota,
  readingsFromPlanUsage,
  belowFloor,
  sourceBlocked,
  taskLimits,
  type UsageMonitor,
  type UsageReading,
} from '../agents/usage-monitor.js';
import { readClaudeOAuthCredentials, refreshClaudeOAuthViaCli } from '../claude-credentials.js';
import { isAntigravityAvailable } from '../utils/antigravity-cli-resolver.js';
import {
  classifyLimit,
  createLimitWatch,
  diagnoseSilence,
  type LimitVerdict,
  stripOwnFailoverNotices,
  worthRestart,
} from '../agents/limit-rules.js';
import { listDecisions } from '../agents/decision-gate.js';
import { getDataDir } from '../config/instance.js';
import { readCustomModelHosts, withWorkingCli } from '../custom-model-hosts.js';
import { cliLacksTools } from '../agents/cli-mcp.js';
import { enabledCliIds } from '../config/cli-registry/registry.js';
import { isCliAvailable } from '../utils/cli-resolver.js';
import { createChoiceChecker, type ChoiceCheck } from './choice-check.js';
import { detectUsageLimitPause } from '../usage-limit-patterns.js';
import { getLatestPlanUsage, setLatestPlanUsage } from './plan-usage-latest.js';
import { agentEffortPayload, agentLaunchPayload } from './routes/agent-routes.js';
import { sessionError } from '../agents/session-errors.js';
import { forgetPulse, openDialog, type Pulse, readPulse } from '../agents/session-pulse.js';
import { recordFlightEvent } from '../agents/flight-recorder.js';
import { SseEvent } from './sse-events.js';
import { internalHeader } from './conclavehub-auth.js';

interface Ctx {
  sessions: Map<
    string,
    {
      paneExit?: unknown;
      screenBlocked?: boolean;
      totalCost: number;
      outputTokens?: number;
      claudeSessionId?: string | null;
      isWorking?: boolean;
      mode?: string;
      launchChoice?: { cli: string; endpoint?: string; model?: string };
    }
  >;
  broadcast(event: string, data: unknown): void;
  /** The pane's visible text, or null without a pane. */
  screen(sessionId: string): string | null;
  /** Output tokens read from the CLI's own record of the conversation. */
  outputTokens?(sessionId: string): number | undefined;
  /** Resolve the active chat session id for an agent in a workspace when fromSessionId is stale. */
  resolveAgentSession?(wsId: string, agentId: string): string | undefined;
  /** Spawn/wake an agent in a workspace when no live session exists. */
  wakeAgent?(wsId: string, agentId: string, prompt: string, origin?: TaskOrigin): Promise<void>;
}

/** Detect a quota/rate-limit banner in the tail of a terminal screen for the given CLI. */
export function detectScreenLimit(
  text: string,
  cli?: string,
  now = Date.now()
): (LimitVerdict & { resetAt?: number }) | null {
  if (!text) return null;
  // Inspect the last 14 non-empty lines so TUI footers/composers (e.g. Codex's 6-line
  // composer + status bar below "You’ve hit your usage limit") do not push the limit line out.
  const tail = text
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .slice(-14)
    .join('\n');
  const cleanedTail = stripOwnFailoverNotices(tail);
  // Only a CLI that prints Claude's own format: another one may be showing a Claude banner it read in the chat.
  if (cli && getCli(cli)?.capabilities.external === false) {
    const claude = detectUsageLimitPause(cleanedTail, now);
    if (claude) {
      return {
        reason: claude.matched.slice(0, 200),
        kind: 'usage',
        resetAt: Math.max(claude.resetAt, now + 60_000),
      };
    }
  }
  return classifyLimit(cleanedTail);
}

/** Basic credentials of this server, when it has a password (single-user mode). */
export function internalAuthHeaders(): Record<string, string> {
  const pass = process.env.CONCLAVEHUB_PASSWORD;
  // Multi-user mode has no shared password: this process signs its own calls (conclavehub-auth.ts).
  if (!pass) return internalHeader();
  const user = process.env.CONCLAVEHUB_USERNAME || 'admin';
  return { authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface ConclaveHubRuntime {
  deps: DelegationDeps;
  monitor: UsageMonitor;
  checkChoice(c: CliChoice): Promise<ChoiceCheck>;
  checkTeam(ws: Workspace): Promise<string[]>;
  /** Whether a session moves, and what it does; undefined = no such session here. */
  pulseOf(sessionId: string, dir?: string): Promise<Pulse | undefined>;
}

export function createConclaveHubRuntime(app: FastifyInstance, ctx: Ctx): ConclaveHubRuntime {
  // Fastify refuses an empty body under a JSON content-type, so a bodyless call (DELETE) must not send one.
  const headers = (body?: unknown) =>
    body === undefined ? internalAuthHeaders() : { 'content-type': 'application/json', ...internalAuthHeaders() };
  const call = async (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown) => {
    const res = await app.inject({ method, url, headers: headers(payload), payload: payload as object | undefined });
    const json = res.json() as { success?: boolean; error?: string; data?: Record<string, unknown> } & Record<
      string,
      unknown
    >;
    if (res.statusCode >= 400 || json.success === false) throw new Error(json.error ?? `HTTP ${res.statusCode}`);
    return json;
  };
  const post = async (url: string, payload: unknown) => (await call('POST', url, payload)).data ?? {};
  const limitWatch = createLimitWatch();
  const workingCli = async (c: CliChoice) =>
    withWorkingCli(c, await readCustomModelHosts(getDataDir()).catch(() => []), isCliAvailable);
  /** A few pages ask for the same state every 3 seconds: one look at the screen answers them all. */
  const pulses = new Map<string, { at: number; pulse: Promise<Pulse | undefined> }>();
  const pulseOf = (id: string, dir?: string): Promise<Pulse | undefined> => {
    const fresh = pulses.get(id);
    if (fresh && Date.now() - fresh.at < 5000) return fresh.pulse;
    const pulse = (async () => {
      const s = ctx.sessions.get(id);
      if (!s) return undefined;
      const asks = !!s.screenBlocked || (await listDecisions({ status: 'pending' })).some((d) => d.sessionId === id);
      return readPulse(id, {
        screen: ctx.screen(id),
        working: !!s.isWorking,
        asks,
        tokens: ctx.outputTokens?.(id) ?? s.outputTokens,
        dir,
      });
    })();
    pulses.set(id, { at: Date.now(), pulse });
    return pulse;
  };
  const stopSession = async (id: string) => {
    pulses.delete(id);
    forgetPulse(id);
    const member = memberOfSession(id);
    if (member) {
      if (getMember(member)) enqueueJob(member, { kind: 'stop', sessionId: id });
      return;
    }
    await app.inject({ method: 'DELETE', url: `/api/sessions/${encodeURIComponent(id)}`, headers: headers() });
  };

  /** A short session of the CLI in agents/_probe that types `/usage` and reads the screen, then closes. */
  async function probeUsageScreen(cli: string): Promise<string | null> {
    const dir = probeDir();
    await fs.mkdir(dir, { recursive: true });
    // The envelope's `data` holds the session; reading the top level found no id and leaked one session per probe.
    const created = (await post('/api/sessions', { workingDir: dir, mode: cli, name: `usage-probe-${cli}` }))
      .session as { id?: string } | undefined;
    const id = created?.id;
    if (!id) return null;
    try {
      await call('POST', `/api/sessions/${id}/interactive`, {});
      await call('GET', `/api/sessions/${id}/wait?until=idle&timeout=45000`).catch(() => {});
      await call('POST', `/api/sessions/${id}/input`, { input: '/usage\r' });
      await sleep(8000);
      return ctx.screen(id);
    } finally {
      await stopSession(id);
    }
  }

  async function pollClaudeOAuthUsage(): Promise<UsageReading | null> {
    if (process.env.VITEST) return null;
    const now = Date.now();
    let cred = await readClaudeOAuthCredentials(now);
    if (cred.status === 'expired') {
      cred = await refreshClaudeOAuthViaCli({ now });
    }
    if (cred.status === 'missing') return null;
    if (cred.status === 'expired') {
      return {
        source: 'claude',
        label: 'Claude Code',
        tier: 'subscription',
        note: 'OAuth token expired — run `claude` once to refresh.',
        at: now,
      };
    }
    if (cred.status !== 'ok' || !cred.accessToken) return null;
    try {
      const res = await fetch('https://api.anthropic.com/api/oauth/usage', {
        headers: {
          authorization: `Bearer ${cred.accessToken}`,
          'anthropic-beta': 'oauth-2025-04-20',
          'user-agent': 'claude-code/2.1.0',
        },
        redirect: 'error',
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) {
        return {
          source: 'claude',
          label: 'Claude Code',
          tier: 'subscription',
          note: `Anthropic usage HTTP ${res.status}`,
          at: now,
        };
      }
      const raw = (await res.json()) as Record<string, unknown>;
      const parsed = parseClaudeOAuthUsage(raw);
      if (!parsed) return null;
      const toSnap = (id: string) => {
        const w = parsed.windows?.find((x) => x.id === id);
        return w
          ? { usedPercentage: Math.max(0, Math.min(100, 100 - w.remainingPct)), resetAt: w.resetsAt }
          : undefined;
      };
      setLatestPlanUsage({
        fiveHour: toSnap('fiveHour'),
        sevenDay: toSnap('sevenDay'),
        sevenDaySonnet: toSnap('sevenDaySonnet'),
        sevenDayOpus: toSnap('sevenDayOpus'),
      });
      return {
        source: 'claude',
        label: cred.subscriptionType ? `Claude Code (${cred.subscriptionType})` : 'Claude Code',
        tier: 'subscription',
        ...parsed,
        at: now,
      };
    } catch {
      return null;
    }
  }

  const monitor = createUsageMonitor({
    planUsage: getLatestPlanUsage,
    claudeOAuthUsage: pollClaudeOAuthUsage,
    endpoints: async () =>
      (await readCustomModelHosts(getDataDir())).map((h) => ({
        id: h.id,
        label: h.label,
        baseUrl: h.baseUrl,
        apiKey: h.apiKey,
      })),
    clisInUse: async () => {
      const [agents, quota] = await Promise.all([listAgents(), readQuota().catch(() => undefined)]);
      const inUse = new Set(agents.flatMap((a) => chainOf(a, quota?.defaultCliChain).map((c) => c.cli)));
      if (isAntigravityAvailable()) inUse.add('antigravity');
      return [...inUse];
    },
    probeUsageScreen,
    fetch,
    onChange: (readings) => ctx.broadcast(SseEvent.AgentUsage, { readings }),
  });

  function currentReadings(now = Date.now()): Map<string, UsageReading> {
    const next = new Map(monitor.readings());
    for (const r of readingsFromPlanUsage(getLatestPlanUsage(), now)) {
      if (r.remainingPct !== undefined) next.set(r.source, r);
    }
    return next;
  }

  let merging: Promise<void> = Promise.resolve();
  const pickChoice = createPickCli(
    () => currentReadings(),
    undefined,
    async (task, agent) => {
      const ws = (await listWorkspaces()).find((w) => w.caseName === task.caseName);
      const free = freeModeApplies(ws, agent.id) ? ws : undefined;
      const marked = ws?.sensitive ? ws : undefined;
      const noFreeCloud = ws?.noFreeCloudTiers ? ws : undefined;
      const noTools = new Set<string>();
      for (const id of enabledCliIds()) if (await cliLacksTools(id)) noTools.add(id);
      // Its session in the chat; a task it gets itself (writing the tests) is work like anybody's.
      const leads = isLocked(ws, agent.id) && task.id.startsWith('chat-');
      if (!free && !marked && !noFreeCloud && !noTools.size && !leads) return undefined;
      const endpoints = await readCustomModelHosts(getDataDir());
      return (c) => {
        if (noTools.has(c.cli)) return `ConclaveHub's tools are not added to ${c.cli} (add them on Usage)`;
        if (leads && !getCli(c.cli)?.capabilities.toolLock) return `a lead's lock does not work in ${c.cli}`;
        if (marked && !isAllowedChoice(c, marked, endpoints)) return 'sensitive data: not allowed here';
        if (noFreeCloud && isFreeCloudChoice(c, endpoints)) return 'no free cloud tiers here';
        return free && !isFreeChoice(c, endpoints, free.freeSources) ? 'free mode: not a $0 option' : undefined;
      };
    },
    async () => {
      const endpoints = await readCustomModelHosts(getDataDir());
      return (c) => isPooledFree(c, endpoints);
    },
    async (task, agent) => {
      const ws = (await listWorkspaces()).find((w) => w.caseName === task.caseName);
      const isLead =
        // Everything after it is judged by the tests, so they come from the strongest models.
        !!task.testsFor ||
        !!task.oneAgent ||
        ws?.lead === agent.id ||
        agent.roleId === 'lead' ||
        !!agent.permissions?.assistant;
      const allowFreeFallback = !ws?.sensitive && !ws?.noFreeCloudTiers;
      const endpoints = allowFreeFallback ? await readCustomModelHosts(getDataDir()).catch(() => []) : [];
      const discovered = allowFreeFallback ? await discoverAvailableFreeChoices(endpoints).catch(() => []) : [];
      return {
        isLead,
        allowFreeFallback,
        freeChoices: discovered.map(({ cli, model, endpoint }) => ({
          cli,
          ...(model ? { model } : {}),
          ...(endpoint ? { endpoint } : {}),
        })),
      };
    },
    (c, task) => {
      // Per task, not per agent: one agent with two tasks would use the provider twice at once.
      const holder = defaultHarnessLeases.blockedBy(providerOf(c), task.id, taskLimits().tasksPerProvider);
      if (holder) {
        return `provider ${holder.harnessKey} in use by ${holder.agentName ?? holder.holderId}`;
      }
      return undefined;
    }
  );

  const deps: DelegationDeps = {
    async startWorker(task, agent, choice) {
      const sender = task.from === ORG_ROOT ? 'the user' : ((await getAgent(task.from))?.name ?? task.from);
      const endpoints = await readCustomModelHosts(getDataDir()).catch(() => []);
      const freeCloud = isFreeCloudChoice(choice, endpoints);
      const resume = task.resume && (await hasConversation(task.resume)) ? task.resume : undefined;
      const rawPrompt = resume
        ? `[ConclaveHub] Your terminal stopped and was started again; you did nothing wrong. This is the same conversation, ` +
          `and your files are as you left them. Go on with task ${task.id} from where you were, without a new plan in ` +
          `the thread, and call report_result when it is finished.${task.verifyFeedback ? `\n\n${task.verifyFeedback}` : ''}`
        : workerPrompt(task, sender);
      let firstPrompt = freeCloud ? sanitizeTextForFreeTier(rawPrompt) : rawPrompt;
      if (agent.host && agent.host !== 'local') {
        // P3 §6: the host never connects to a member; the job waits for the member's long-poll.
        const m = getMember(agent.host);
        if (!m) throw new Error(`member ${agent.host} not found`);
        if (!memberOnline(m.id)) throw new Error(`member ${m.name} is offline`);
        const p = presenceOf(m.id)!;
        if (p.estop) throw new Error(`member ${m.name} has its emergency stop on`);
        if (!p.clis.includes(choice.cli)) throw new Error(`member ${m.name} does not allow ${choice.cli}`);
        const skills = await skillIndex(agent.id).catch(() => [] as string[]);
        const job = enqueueJob(m.id, {
          kind: 'start',
          agentId: agent.id,
          agentName: agent.name,
          taskId: task.id,
          cli: choice.cli,
          model: choice.model,
          endpoint: choice.endpoint,
          caseName: task.caseName,
          worktree: task.worktree,
          sessionName: `${agent.name}: ${task.title}`.slice(0, 128),
          snapshot: await buildSnapshot({
            agent,
            caseName: task.caseName,
            freeTier: freeCloud,
            extra: [{ title: 'Your skills (load one with skill_view before using it)', items: skills }],
          }),
          firstPrompt,
        });
        await recordAgentSession(job.sessionId, {
          agentId: agent.id,
          startedAt: Date.now(),
          mode: choice.cli,
          caseName: task.caseName,
          workingDir: `member:${m.name}`,
        });
        return { sessionId: job.sessionId };
      }
      let worktreePath: string | undefined;
      if (task.worktree) {
        if (!task.caseName) throw new Error('a worktree task needs a case');
        const wtUrl = `/api/cases/${encodeURIComponent(task.caseName)}/worktrees`;
        // On quota/crash fallback retry, the task's worktree already exists with partial work.
        // Reuse it seamlessly instead of failing with "A worktree named ... already exists".
        const listed = (await call('GET', wtUrl).catch(() => null))?.data as
          | { worktrees?: Array<{ managed?: boolean; name?: string; path?: string }> }
          | undefined;
        const existing = listed?.worktrees?.find((w) => w.managed && w.name === task.id && w.path);
        if (existing?.path) {
          worktreePath = existing.path;
          if (!(await updateWorktree(worktreePath, await resolveCasePath(task.caseName))))
            firstPrompt +=
              '\n\n[ConclaveHub] The main branch has newer work that could not be combined with yours by itself: ' +
              'merge the main branch into yours and settle the conflicts first.';
        } else {
          await firstCommit(await resolveCasePath(task.caseName));
          const wt = (await post(wtUrl, { name: task.id })) as {
            worktree?: { path?: string };
          };
          worktreePath = wt.worktree?.path;
        }
        const tests = startsFrom(task);
        // Refused by git: the check puts the files in place before it runs.
        if (tests && worktreePath) await updateWorktree(worktreePath, await resolveCasePath(task.caseName), tests);
      }
      const harnessKey = providerOf(choice);
      const lease = defaultHarnessLeases.tryAcquire(
        harnessKey,
        task.id,
        { agentName: agent.name, taskId: task.id },
        taskLimits().tasksPerProvider
      );
      if (!lease.acquired) {
        throw new Error(`provider ${harnessKey} in use by ${lease.holder?.agentName ?? lease.holder?.holderId}`);
      }
      const traceId = task.origin?.thread || task.caseName || task.id;
      const startedAt = Date.now();
      const effort = choice.effort ?? agent.preferredEffort;
      try {
        const endpointEffort = agentEffortPayload(choice.cli, effort);
        const codexEndpointCfg =
          choice.cli === 'codex'
            ? {
                ...(endpointEffort.codexConfig as Record<string, unknown> | undefined),
                ...(process.env.CONCLAVEHUB_AGENT_CODEX_SANDBOX !== 'strict'
                  ? { dangerouslyBypassApprovals: true }
                  : {}),
              }
            : undefined;
        const data = await post('/api/quick-start', {
          agentId: agent.id,
          mode: choice.cli,
          ...(task.caseName ? { caseName: task.caseName } : {}),
          ...(task.worktree ? { worktree: task.id } : {}),
          sessionName: `${agent.name}: ${task.title}`.slice(0, 128),
          agentFirstPrompt: firstPrompt,
          ...(resume ? { resumeSessionId: resume } : {}),
          ...(choice.endpoint
            ? {
                ...endpointEffort,
                ...(codexEndpointCfg && Object.keys(codexEndpointCfg).length > 0
                  ? { codexConfig: codexEndpointCfg }
                  : {}),
                customModel: {
                  endpointId: choice.endpoint,
                  modelId: choice.model,
                  confirmed: true,
                  confirmedContext: true,
                },
              }
            : agentLaunchPayload(choice.cli, choice.model, effort)),
        });
        const sessionId = data.sessionId;
        if (typeof sessionId !== 'string') throw new Error('quick-start returned no session');
        recordFlightEvent({
          traceId,
          phase: 'launch',
          kind: 'session.start',
          workspaceId: task.origin?.workspace,
          threadId: task.origin?.thread,
          agentId: agent.id,
          taskId: task.id,
          sessionId,
          summary: `Started ${choice.cli}${choice.model ? `/${choice.model}` : ''}${effort ? ` (${effort})` : ''}`,
          data: {
            mode: choice.cli,
            model: choice.model,
            endpoint: choice.endpoint,
            effort,
            worktreePath,
            durationMs: Date.now() - startedAt,
          },
        });
        return { sessionId, worktreePath };
      } catch (err) {
        recordFlightEvent({
          traceId,
          phase: 'launch',
          kind: 'session.start_error',
          level: 'error',
          workspaceId: task.origin?.workspace,
          threadId: task.origin?.thread,
          agentId: agent.id,
          taskId: task.id,
          summary: err instanceof Error ? err.message : String(err),
          data: {
            mode: choice.cli,
            model: choice.model,
            endpoint: choice.endpoint,
            effort,
            durationMs: Date.now() - startedAt,
          },
        });
        defaultHarnessLeases.release(harnessKey, task.id);
        throw err;
      }
    },
    sessionAlive: (id) => {
      if (isMemberSessionId(id)) return memberSessionAlive(id);
      const s = ctx.sessions.get(id);
      return !!s && !s.paneExit;
    },
    endReason: (id) => {
      const j = isMemberSessionId(id) ? jobForSession(id) : undefined;
      return j?.state === 'refused' ? `member refused: ${j.reason ?? 'no reason'}` : undefined;
    },
    conversation: (id) => ctx.sessions.get(id)?.claudeSessionId ?? undefined,
    outputTokens: (id) => ctx.outputTokens?.(id) ?? (ctx.sessions.get(id)?.outputTokens || undefined),
    sessionCostUsd: (id) => ctx.sessions.get(id)?.totalCost,
    stopSession,
    mergeWorktree: (task) => {
      const run = async () => {
        const url = `/api/cases/${encodeURIComponent(task.caseName!)}/worktrees`;
        const listed = (await call('GET', url)) as { data?: { worktrees?: Array<{ name?: string }> } };
        // Gone already: somebody merged or removed it by hand.
        if (!listed.data?.worktrees?.some((w) => w.name === task.id)) return;
        await post(`${url}/${encodeURIComponent(task.id)}/merge`, {
          autoCommit: true,
          allowDirty: true,
          commitMessage: task.title,
          cleanup: true,
        });
      };
      // One merge at a time: git locks the checkout.
      const done = merging.then(run);
      merging = done.catch(() => {});
      return done;
    },
    cleanupWorktree: async (caseName, worktreeName) => {
      await app.inject({
        method: 'DELETE',
        url: `/api/cases/${encodeURIComponent(caseName)}/worktrees/${encodeURIComponent(worktreeName)}?deleteBranch=true`,
        headers: internalAuthHeaders(),
      });
    },
    // Free mode, "No free cloud tiers here", and sensitive data limit what a task in that workspace may run on.
    // Tiered routing: Leads use `defaultCliChain` (flagship first), Workers use `defaultWorkerCliChain`
    // (fast/cheap/free first), and BOTH automatically fall back to discovered $0 free models when paid quota hits 0%
    // unless the workspace is marked `sensitive` or `noFreeCloudTiers`.
    claimHarness: (task) => {
      if (!task.cli || (task.workerSessionId && memberOfSession(task.workerSessionId))) return;
      const key = providerOf({ cli: task.cli, model: task.model, endpoint: task.endpoint });
      // It runs already, whatever the limit says now.
      defaultHarnessLeases.tryAcquire(key, task.id, { agentName: task.to, taskId: task.id }, Infinity);
    },
    releaseHarness: (task) => {
      defaultHarnessLeases.releaseByTask(task.id);
    },
    modelLow: async (c) => {
      const quota = await readQuota();
      const readings = currentReadings(Date.now());
      const low = (key: string) => belowFloor(key, readings, quota);
      return low(sourceOf(c)) ?? (c.model ? low(`${sourceOf(c)}#${c.model}`) : undefined);
    },
    pickCli: async (task, agent) => {
      const picked = await pickChoice(task, agent);
      if ('hold' in picked || !picked.endpoint) return picked;
      return workingCli(picked);
    },
    notify: (task, change) => {
      ctx.broadcast(SseEvent.AgentTask, { task, change });
      // Event-driven parent wake: when a delegated child task finishes or needs review,
      // post to the parent session's inbox and wake it if idle so parent agents don't poll.
      // A step the server handed out itself has no waiting parent: chat-service tells the Lead when it needs a decision.
      const ownStep = (task.planStepId || task.testsFor) && !task.fromSessionId;
      if (task.from !== ORG_ROOT && !ownStep && (change === 'done' || change === 'failed' || change === 'review')) {
        const summary = task.result?.summary || task.reason || `status ${task.state}`;
        const note =
          `[ConclaveHub · Task ${task.state}] "${task.title}" (${task.id}) assigned to ${task.to}: ${summary.slice(0, 600)}` +
          (task.state === 'review'
            ? ' — Inspect with task_result and call accept_task or reject_task.'
            : task.state === 'done' && task.planStepId
              ? ' — After the last step the server runs all tests on the main branch itself and tells you the outcome: do not run them, and write to the user then, not now.'
              : '');
        const directParent = task.fromSessionId ? ctx.sessions.get(task.fromSessionId) : undefined;
        const fallbackId =
          (!directParent || directParent.paneExit) && task.origin?.workspace
            ? ctx.resolveAgentSession?.(task.origin.workspace, task.from)
            : undefined;
        const fallbackParent = fallbackId ? ctx.sessions.get(fallbackId) : undefined;
        const parentSessionId =
          directParent && !directParent.paneExit
            ? task.fromSessionId
            : fallbackParent && !fallbackParent.paneExit
              ? fallbackId
              : undefined;
        const parent = parentSessionId ? ctx.sessions.get(parentSessionId) : undefined;
        if (parentSessionId && parent && !parent.paneExit) {
          void app
            .inject({
              method: 'POST',
              url: `/api/sessions/${encodeURIComponent(parentSessionId)}/inbox`,
              headers: { 'content-type': 'application/json', ...internalAuthHeaders() },
              payload: { text: note },
            })
            .catch(() => undefined);
          if (!parent.isWorking) {
            void app
              .inject({
                method: 'POST',
                url: `/api/sessions/${encodeURIComponent(parentSessionId)}/input`,
                headers: { 'content-type': 'application/json', ...internalAuthHeaders() },
                payload: { input: `${note.replace(/[\r\n]+/g, ' ')}\r` },
              })
              .catch(() => undefined);
          }
        } else if (task.origin?.workspace && ctx.wakeAgent) {
          void ctx.wakeAgent(task.origin.workspace, task.from, note, task.origin).catch(() => undefined);
        }
      }
    },
    limitHit(id) {
      const text = ctx.screen(id);
      if (!text) return null;
      const session = ctx.sessions.get(id);
      const cli = session?.launchChoice?.cli ?? session?.mode;
      const now = Date.now();
      const seen = limitWatch(id, detectScreenLimit(text, cli, now), !!session?.isWorking, now);
      if (seen || session?.isWorking) return seen;
      // A one-off (the provider was down) is first tried again on the same model: whySilent.
      const failed = sessionError(id);
      return failed && !worthRestart(failed) ? failed : null;
    },
    whySilent(id) {
      const s = ctx.sessions.get(id);
      if (s) return deps.limitHit?.(id) ?? sessionError(id) ?? diagnoseSilence(ctx.screen(id), !!s.paneExit);
      return isMemberSessionId(id) ? null : { kind: 'harness', reason: 'its session was closed', cooldownMs: 60_000 };
    },
    hasRepository: async (caseName) => !!(await repositoryOfCase(caseName)),
    dialog: (id) => (ctx.sessions.get(id)?.isWorking ? null : openDialog(ctx.screen(id))),
    pulse: (task) => pulseOf(task.workerSessionId!, task.worktreePath),
    say: async (id, text) => {
      await call('POST', `/api/sessions/${encodeURIComponent(id)}/input`, { input: `${text}\r`, useMux: true });
    },
    bench: async (source, until, reason) => {
      await benchSource(source, until, reason);
      recordFlightEvent({
        traceId: 'runtime',
        phase: 'runtime',
        kind: 'limit.bench',
        level: 'warn',
        summary: `Benched ${source}: ${reason}`,
        data: { source, until, reason },
      });
      void monitor.refresh().catch(() => {});
    },
    unbench: (keys) => clearBench(keys),
  };
  const checker = createChoiceChecker({
    resolve: workingCli,
    holder: (c) => {
      const h = defaultHarnessLeases.blockedBy(providerOf(c), '', taskLimits().tasksPerProvider);
      return h && (h.agentName ?? h.holderId);
    },
    async open(c) {
      if (await cliLacksTools(c.cli)) throw new Error("ConclaveHub's tools are not added to this CLI yet");
      const dir = probeDir();
      await fs.mkdir(dir, { recursive: true });
      const created = (await post('/api/sessions', {
        workingDir: dir,
        mode: c.cli,
        name: `model-check-${c.cli}`,
        ...(c.endpoint ? {} : agentLaunchPayload(c.cli, c.model, c.effort)),
      })) as { session?: { id?: string } };
      const id = created.session?.id;
      if (!id) throw new Error('no session was created');
      try {
        if (c.endpoint)
          await post(`/api/sessions/${id}/custom-model`, {
            endpointId: c.endpoint,
            modelId: c.model,
            confirmed: true,
            confirmedContext: true,
          });
        await call('POST', `/api/sessions/${id}/interactive`, {});
        return id;
      } catch (err) {
        await stopSession(id).catch(() => {});
        throw err;
      }
    },
    send: (id, text) => call('POST', `/api/sessions/${id}/input`, { input: `${text}\r`, useMux: true }),
    screen: (id) => ctx.screen(id),
    exited: (id) => !ctx.sessions.get(id) || !!ctx.sessions.get(id)?.paneExit,
    stop: stopSession,
    bench: (key, until, reason) => deps.bench!(key, until, reason),
    unbench: (keys) => clearBench(keys),
    sleep,
  });

  /** Before the team is needed: the first models of each member, minus those already known to be out. */
  async function checkTeam(ws: Workspace): Promise<string[]> {
    // These workspaces limit which clouds may run at all: leave the choice to the router.
    if (ws.sensitive || ws.noFreeCloudTiers || ws.freeMode) return [];
    const quota = await readQuota();
    const agents = (await listAgents()).filter((a) => ws.agents.includes(a.id) && a.id !== ws.lead);
    const now = Date.now();
    const readings = currentReadings(now);
    const out = (key: string) => sourceBlocked(key, readings, quota, now);
    const choices = agents
      .filter((a) => !a.host || a.host === 'local')
      .flatMap((a) =>
        chainOf(a, quota.defaultCliChain, { defaultWorkerCliChain: quota.defaultWorkerCliChain }).slice(0, 3)
      )
      .filter((c) => !out(sourceOf(c)) && !out(`${sourceOf(c)}#${c.model}`));
    return checker.checkAll([...new Map(choices.map((c) => [`${c.cli}|${c.endpoint}|${c.model}`, c])).values()]);
  }

  return { deps, monitor, checkChoice: checker.check, checkTeam, pulseOf };
}
