/**
 * @fileoverview ConclaveHub persistent agent routes (docs/conclavehub/BRAINSTORM.md, P2).
 *
 * - GET    /api/agents                  list profiles
 * - POST   /api/agents                  create (id derived from name when absent); roleId applies that role pack
 * - GET    /api/agents/:id              profile + its sessions (live ones flagged)
 * - PATCH  /api/agents/:id              update (nested objects merge)
 * - DELETE /api/agents/:id              move to _trash (never rm)
 * - POST   /api/agents/:id/sessions     start a session as this agent: { caseName?, mode?, sessionName? }
 *                                       goes through POST /api/quick-start with `agentId`, so every
 *                                       quick-start check (capacity, grants, case rules) still applies.
 *                                       With { goal, finishLine?, maxIterations?, deadlineMinutes? } it goes
 *                                       through POST /api/ralph-loop/start instead (Ralph Loop + respawn);
 *                                       the goal watcher stops the loop at the deadline.
 * - GET    /api/agents/:id/insights      sessions, tokens, cost, reviews, skill use
 * - GET    /api/agents/:id/graph         skill + memory nodes, related/keyword edges
 * - GET/POST /api/agents/cli-mcp { cli, on }  register the conclavehub MCP server in a CLI's user config
 *                                       (capabilities.agentMcpRegister; human only, config backed up first)
 * - GET    /api/agents/backup            whole agents store as a JSON bundle (human only)
 * - POST   /api/agents/backup            restore a bundle: adds missing files, never overwrites (human only)
 * - POST   /api/agents/:id/seed { path | caseName }  memory from CLAUDE.md/AGENTS.md/auto-memory (human)
 * - GET    /api/roles                   the role catalogue (no SOUL text)
 * - POST   /api/agents/:id/role { roleId }  give an agent a role: adds what is missing (human only)
 * - GET    /api/agents/estop             emergency stop state
 * - POST   /api/agents/estop { on, reason? }  on: pause every agent session's respawn loop, end review
 *                                       forks, refuse new agent sessions; off: resume what it paused. Human only.
 *
 * Multi-user mode: admin only (agents are server-wide for now).
 * Storage: src/agents/agent-store.ts.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ApiErrorCode, createErrorResponse } from '../../types.js';
import { isMultiUserMode } from '../../config/multiuser.js';
import {
  AGENT_ID_PATTERN,
  AgentCreateSchema,
  AgentStoreError,
  createAgent,
  deleteAgent,
  allAgentSessions,
  getAgent,
  listAgents,
  sessionsOfAgent,
  updateAgent,
  updateAgentSession,
} from '../../agents/agent-store.js';
import { requireAdmin } from '../route-helpers.js';
import { AGENT_TOKEN_HEADER } from '../conclavehub-auth.js';
import { addRemoteMcpServer, listMcpCatalog, removeRemoteMcpServer } from '../../agents/mcp-catalog.js';
import { mcpSyncTargets } from './mcp-sync-routes.js';
import { probeStockCliAvailability } from '../../utils/cli-installed-probes.js';
import { resolveVerifyRecipe } from '../../agents/verify-gate.js';
import { getTopology, listTopologies } from '../../agents/topologies.js';
import { getCachedCliModels } from '../cli-models-discovery.js';
import {
  getLastHeartbeatReport,
  readHeartbeatConfig,
  runHeartbeatCheck,
  writeHeartbeatConfig,
} from '../../cron/heartbeat.js';
import { runPaBrief } from '../../cron/pa-brief.js';
import { addLifecycleHook, listLifecycleHooks, removeLifecycleHook } from '../../agents/lifecycle-hooks.js';
import { mutateMemory, readMemory } from '../../agents/memory-store.js';
import { getWorkspace, listWorkspaces, updateWorkspace } from '../../agents/workspace-store.js';
import { chainOf } from '../../agents/auto-router.js';
import { readQuota } from '../../agents/usage-monitor.js';
import { ORG_ROOT, readOrg, writeOrg } from '../../agents/org-store.js';
import { resolveCasePath } from './case-routes.js';
import { existsSync } from 'node:fs';
import {
  CHARACTER_BODY_LIMIT,
  CharacterAsset,
  deleteCharacter,
  getCharacter,
  getCharacterImage,
  getMeetingCharacter,
  getMeetingCharacterImage,
  MeetingAsset,
  saveCharacter,
  saveMeetingCharacter,
} from '../../agents/character-store.js';
import type { RespawnPort, SessionPort } from '../ports/index.js';
import { enabledCliIds, getCli } from '../../config/cli-registry/index.js';
import { cliTakesSessionModel } from '../../session.js';
import type { SessionMode } from '../../types/index.js';
import { cliMcpRegistered, setCliMcp } from '../../agents/cli-mcp.js';
import { isEstopActive, readEstop, setEstop } from '../../agents/estop.js';
import { cancelHeadlessRuns } from '../../agents/review.js';
import { agentGraph, agentInsights } from '../../agents/insights.js';
import { exportAgents, restoreAgents } from '../../agents/agent-backup.js';
import { applyRole, ROLE_GROUPS, requireRole, roleCatalog } from '../../agents/roles.js';
import { seedAgent } from '../../agents/agent-seed.js';
import { getCasesDir } from '../../config/cases-dir.js';
import { join } from 'node:path';

/** The model as quick-start takes it for this CLI: top-level `model` (claude) or `<legacyConfigField>.model`. */
export function modelPayload(mode: string, model: string | undefined): Record<string, unknown> {
  if (!model) return {};
  if (cliTakesSessionModel(mode as SessionMode)) return { model };
  const launch = getCli(mode)?.launch;
  if (launch?.legacyConfigField && launch.params.model) return { [launch.legacyConfigField]: { model } };
  throw new AgentStoreError(`"${mode}" takes no model choice`, 'invalid');
}

const VALID_CLAUDE_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultracode']);
const EFFORT_SUFFIX_RE = /^(.+)-(off|minimal|low|medium|high|xhigh|max|ultra)$/i;

/**
 * Resolve base model + effort back to the concrete CLI model ID for harnesses whose effort levels
 * are encoded in the model name (e.g. Antigravity: `gemini-4-neon` + `high` -> `gemini-4-neon-high`).
 */
export function resolveEffortSuffixedModel(
  mode: string,
  model: string | undefined,
  effort: string | undefined
): string | undefined {
  if (mode !== 'antigravity' || !model) return model;
  const eff = effort?.toLowerCase();
  const m = EFFORT_SUFFIX_RE.exec(model);
  const base = m ? m[1] : model;
  if (eff) return `${base}-${eff}`;
  if (m) return model;
  const cached = getCachedCliModels('antigravity');
  if (cached && cached.length > 0) {
    if (cached.some((x) => x.id === base)) return base;
    for (const fallback of ['medium', 'high', 'low']) {
      const candidate = `${base}-${fallback}`;
      if (cached.some((x) => x.id === candidate)) return candidate;
    }
    const first = cached.find((x) => x.id.startsWith(`${base}-`));
    if (first) return first.id;
  }
  return model;
}

/**
 * Translate a ConclaveHub effort string into the CLI-specific quick-start payload fields.
 * - Legacy-config CLIs (Codex, Pi, etc.) receive `{ [legacyConfigField]: { thinking | reasoningEffort | effortLevel } }`.
 * - Top-level `--effort` CLIs (Claude Code, which has no `legacyConfigField`) receive `{ effort }`,
 *   normalizing `'ultra'` -> `'ultracode'` to match `effortLevelSchema` in `schemas.ts`.
 */
export function agentEffortPayload(mode: string, effort?: string | undefined): Record<string, unknown> {
  if (!effort) return {};
  const launch = getCli(mode)?.launch;
  if (!launch) return {};
  if (launch.legacyConfigField) {
    const field = launch.legacyConfigField;
    if (launch.params.thinking) return { [field]: { thinking: effort } };
    if (launch.params.reasoningEffort) return { [field]: { reasoningEffort: effort } };
    if (launch.params.effortLevel) return { [field]: { effortLevel: effort } };
    return {};
  }
  if (launch.params.effortLevel) {
    const normalized = effort === 'ultra' ? 'ultracode' : effort;
    if (VALID_CLAUDE_EFFORTS.has(normalized)) return { effort: normalized };
  }
  return {};
}

/**
 * Quick-start launch config for persistent/delegated ConclaveHub agents.
 * Mirrors Claude's autonomous default (`dangerously-skip-permissions`) for Codex agents so
 * background workers and Leads do not stall indefinitely on hidden terminal approval prompts
 * (`git add`, `git commit`, local test servers). Multi-user permission clamping in
 * session-routes.ts still applies downstream; set `CONCLAVEHUB_AGENT_CODEX_SANDBOX=strict` to opt out.
 */
export function agentLaunchPayload(
  mode: string,
  model: string | undefined,
  effort?: string | undefined
): Record<string, unknown> {
  const base = modelPayload(mode, resolveEffortSuffixedModel(mode, model, effort));
  const effortPatch = agentEffortPayload(mode, effort);
  for (const [key, val] of Object.entries(effortPatch)) {
    if (val && typeof val === 'object' && !Array.isArray(val) && base[key] && typeof base[key] === 'object') {
      base[key] = { ...(base[key] as Record<string, unknown>), ...(val as Record<string, unknown>) };
    } else {
      base[key] = val;
    }
  }
  if (process.env.CONCLAVEHUB_AGENT_CODEX_SANDBOX === 'strict') return base;
  if (mode === 'codex') {
    const existing = (base.codexConfig as Record<string, unknown> | undefined) ?? {};
    return { ...base, codexConfig: { ...existing, dangerouslyBypassApprovals: true } };
  }
  if (mode === 'antigravity') {
    const existing = (base.antigravityConfig as Record<string, unknown> | undefined) ?? {};
    return { ...base, antigravityConfig: { ...existing, dangerouslySkipPermissions: true } };
  }
  return base;
}

const StartSchema = z
  .object({
    caseName: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/)
      .optional(),
    mode: z.string().max(20).optional(),
    model: z
      .string()
      .max(100)
      .regex(/^[a-zA-Z0-9._:\-/]+$/)
      .optional(),
    sessionName: z.string().max(128).optional(),
    goal: z.string().min(1).max(20_000).optional(),
    finishLine: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,100}$/, 'finishLine: letters, digits, _ and - only')
      .optional(),
    maxIterations: z.number().int().min(1).max(1000).optional(),
    deadlineMinutes: z
      .number()
      .int()
      .min(1)
      .max(7 * 24 * 60)
      .optional(),
  })
  .strict();

const GOAL_TICK_MS = 30_000;

/** Stop goal loops past their deadline. Exported for tests; the route module runs it on a timer. */
export async function goalTick(ctx: SessionPort & RespawnPort, now = Date.now()): Promise<string[]> {
  const stopped: string[] = [];
  for (const e of await allAgentSessions().catch(() => [])) {
    if (!e.goal?.deadlineAt || e.goal.stoppedAt || e.goal.deadlineAt > now) continue;
    stopLoop(ctx, e.sessionId);
    await updateAgentSession(e.sessionId, { goal: { ...e.goal, stoppedAt: now, stopReason: 'deadline' } });
    stopped.push(e.sessionId);
  }
  return stopped;
}

/** End a session's autonomous loop; the pane (and its conversation) stays. True when a loop ran. */
function stopLoop(ctx: SessionPort & RespawnPort, sessionId: string): boolean {
  const controller = ctx.respawnControllers.get(sessionId);
  const ran = !!controller && controller.state !== 'stopped';
  controller?.stop();
  ctx.sessions.get(sessionId)?.ralphTracker.stopLoop();
  return ran;
}

/** Map store errors to the envelope; anything else is rethrown to the route error handler. */
export function agentErrorReply(reply: FastifyReply, err: unknown) {
  if (err instanceof z.ZodError) {
    reply.code(400);
    return createErrorResponse(ApiErrorCode.INVALID_INPUT, err.issues[0]?.message ?? 'Invalid input');
  }
  if (err instanceof AgentStoreError) {
    const map = {
      not_found: [404, ApiErrorCode.NOT_FOUND],
      conflict: [409, ApiErrorCode.CONFLICT],
      invalid: [400, ApiErrorCode.INVALID_INPUT],
      refused: [409, ApiErrorCode.CONFLICT],
      forbidden: [403, ApiErrorCode.FORBIDDEN],
    } as const;
    const [status, code] = map[err.code];
    reply.code(status);
    return createErrorResponse(code, err.message);
  }
  throw err;
}

/** Admin-only in multi-user mode; returns false (reply already sent) when refused. */
export function agentGate(req: FastifyRequest, reply: FastifyReply): boolean {
  return !isMultiUserMode() || requireAdmin(req, reply);
}

export const characterParams = z.object({ id: z.string().regex(AGENT_ID_PATTERN) }).strict();

export function humanCharacterWrite(req: FastifyRequest, reply: FastifyReply): boolean {
  if (!agentGate(req, reply)) return false;
  if (req.headers[AGENT_TOKEN_HEADER] !== undefined || req.headers['x-conclavehub-parent-session'] !== undefined) {
    reply.code(403).send(createErrorResponse(ApiErrorCode.FORBIDDEN, 'Only the user changes an agent character'));
    return false;
  }
  return true;
}

export async function guardCharacterWrite(req: FastifyRequest, reply: FastifyReply) {
  if (!humanCharacterWrite(req, reply)) return reply;
}

export function registerAgentRoutes(app: FastifyInstance, ctx: SessionPort & RespawnPort): void {
  if (!process.env.VITEST) {
    const t = setInterval(() => void goalTick(ctx).catch(() => {}), GOAL_TICK_MS);
    t.unref();
    app.addHook('onClose', async () => clearInterval(t));
  }

  app.get('/api/agents/estop', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    return { success: true, data: { active: isEstopActive(), ...(await readEstop()) } };
  });

  app.post('/api/agents/estop', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      // From inside a pane this would let an agent lift a stop put on it.
      if (req.headers['x-conclavehub-parent-session'])
        throw new AgentStoreError('Only the user toggles the emergency stop', 'forbidden');
      const b = z
        .object({ on: z.boolean(), reason: z.string().max(500).optional() })
        .strict()
        .parse(req.body ?? {});
      if (b.on) {
        const prev = await readEstop();
        const paused = new Set(prev?.paused ?? []);
        for (const e of await allAgentSessions()) if (stopLoop(ctx, e.sessionId)) paused.add(e.sessionId);
        await setEstop(true, b.reason ?? prev?.reason ?? '', [...paused]);
        const cancelled = cancelHeadlessRuns();
        return { success: true, data: { active: true, paused: [...paused], cancelledRuns: cancelled } };
      }
      const prev = await readEstop();
      await setEstop(false);
      const resumed: string[] = [];
      for (const id of prev?.paused ?? []) {
        const controller = ctx.respawnControllers.get(id);
        if (!controller || !ctx.sessions.has(id)) continue;
        controller.resume();
        resumed.push(id);
      }
      return { success: true, data: { active: false, resumed } };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get('/api/agents', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    return { success: true, data: await listAgents() };
  });

  app.post('/api/agents', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const body = AgentCreateSchema.parse(req.body ?? {});
      if (!body.roleId) return { success: true, data: await createAgent(body) };
      requireRole(body.roleId); // refuse before anything is created
      const created = await createAgent({ ...body, roleId: undefined });
      return { success: true, data: (await applyRole(created.id, body.roleId)).agent };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get('/api/roles', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    const roles = [...roleCatalog().values()].map(({ soul: _s, ...card }) => card);
    return { success: true, data: { groups: ROLE_GROUPS, roles } };
  });

  app.post<{ Params: { id: string } }>('/api/agents/:id/role', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      if (req.headers['x-conclavehub-parent-session'])
        throw new AgentStoreError('Only the user gives an agent a role', 'forbidden');
      const { roleId } = z
        .object({ roleId: z.string().max(40) })
        .strict()
        .parse(req.body ?? {});
      return { success: true, data: await applyRole(req.params.id, roleId) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>('/api/agents/:id', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const agent = await getAgent(req.params.id);
      if (!agent) {
        reply.code(404);
        return createErrorResponse(ApiErrorCode.NOT_FOUND, `Agent "${req.params.id}" not found`);
      }
      const sessions = (await sessionsOfAgent(agent.id)).map((s) => ({ ...s, live: ctx.sessions.has(s.sessionId) }));
      return { success: true, data: { ...agent, sessions } };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  const sendImage = (reply: FastifyReply, bytes: Buffer) =>
    reply
      .type('image/webp')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, max-age=31536000, immutable')
      .send(bytes);
  const imageParams = characterParams.extend({ asset: CharacterAsset, hash: z.string().regex(/^[a-f0-9]{64}$/) });
  app.get('/api/agents/:id/character', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const { id } = characterParams.parse(req.params);
      return reply.header('Cache-Control', 'no-store').send({ success: true, data: await getCharacter(id) });
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get('/api/agents/:id/character/:asset/:hash.webp', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const { id, asset, hash } = imageParams.parse(req.params);
      return sendImage(reply, await getCharacterImage(id, asset, hash));
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get('/api/agents/:id/character/meeting', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const { id } = characterParams.parse(req.params);
      return reply.header('Cache-Control', 'no-store').send({ success: true, data: await getMeetingCharacter(id) });
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  const meetingImageParams = imageParams.extend({ asset: MeetingAsset });
  app.get('/api/agents/:id/character/meeting/:asset/:hash.webp', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const { id, asset, hash } = meetingImageParams.parse(req.params);
      return sendImage(reply, await getMeetingCharacterImage(id, asset, hash));
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.put(
    '/api/agents/:id/character/meeting',
    { onRequest: guardCharacterWrite, bodyLimit: CHARACTER_BODY_LIMIT },
    async (req, reply) => {
      try {
        const { id } = characterParams.parse(req.params);
        return { success: true, data: await saveMeetingCharacter(id, req.body) };
      } catch (err) {
        return agentErrorReply(reply, err);
      }
    }
  );

  app.put(
    '/api/agents/:id/character',
    { onRequest: guardCharacterWrite, bodyLimit: CHARACTER_BODY_LIMIT },
    async (req, reply) => {
      try {
        const { id } = characterParams.parse(req.params);
        return { success: true, data: await saveCharacter(id, req.body) };
      } catch (err) {
        return agentErrorReply(reply, err);
      }
    }
  );

  app.delete('/api/agents/:id/character', { onRequest: guardCharacterWrite }, async (req, reply) => {
    try {
      const { id } = characterParams.parse(req.params);
      await deleteCharacter(id);
      return { success: true };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  // MCP registration for CLIs that only read their user-level MCP config (capabilities.agentMcpRegister).
  app.get('/api/agents/cli-mcp', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    const ids = enabledCliIds().filter((id) => getCli(id)?.capabilities.agentMcpRegister);
    const data = await Promise.all(
      ids.map(async (cli) => ({ cli, name: getCli(cli)!.label, registered: await cliMcpRegistered(cli) }))
    );
    return { success: true, data };
  });

  app.post('/api/agents/cli-mcp', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      // It writes a CLI's real user config: the user's call, never an agent's.
      if (req.headers['x-conclavehub-parent-session'])
        throw new AgentStoreError("Only the user changes a CLI's MCP config", 'forbidden');
      const b = z
        .object({ cli: z.string().min(1).max(40), on: z.boolean() })
        .strict()
        .parse(req.body ?? {});
      return { success: true, data: await setCliMcp(b.cli, b.on) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  // The whole store as one bundle: every memory entry is in it, so the user's call only.
  app.get('/api/agents/backup', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      if (req.headers['x-conclavehub-parent-session'])
        throw new AgentStoreError('Only the user exports the agents store', 'forbidden');
      return { success: true, data: await exportAgents() };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post('/api/agents/backup', { bodyLimit: 60 * 1024 * 1024 }, async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      if (req.headers[AGENT_TOKEN_HEADER] !== undefined || req.headers['x-conclavehub-parent-session'] !== undefined)
        throw new AgentStoreError('Only the user restores the agents store', 'forbidden');
      const b = z
        .object({
          version: z.number().int(),
          createdAt: z.number().optional(),
          files: z.record(z.string(), z.string()),
        })
        .parse(req.body ?? {});
      return { success: true, data: await restoreAgents({ createdAt: 0, ...b }) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  // Seed memory from a folder's CLAUDE.md / AGENTS.md / Claude auto-memory (read only).
  app.post<{ Params: { id: string } }>('/api/agents/:id/seed', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      if (req.headers['x-conclavehub-parent-session'])
        throw new AgentStoreError('Only the user seeds an agent', 'forbidden');
      const agent = await getAgent(req.params.id);
      if (!agent) throw new AgentStoreError(`Agent "${req.params.id}" not found`, 'not_found');
      const b = z
        .object({
          path: z.string().min(1).max(4096).optional(),
          caseName: z
            .string()
            .regex(/^[a-zA-Z0-9_-]+$/)
            .max(100)
            .optional(),
        })
        .strict()
        .refine((v) => v.path || v.caseName, 'Give a path or a caseName')
        .parse(req.body ?? {});
      const folder = b.path ?? join(getCasesDir(), b.caseName!);
      return { success: true, data: await seedAgent(agent, folder, b.caseName) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>('/api/agents/:id/insights', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const agent = await getAgent(req.params.id);
      if (!agent) throw new AgentStoreError(`Agent "${req.params.id}" not found`, 'not_found');
      const live = (id: string) => {
        const s = ctx.sessions.get(id);
        return s ? { inputTokens: s.inputTokens, outputTokens: s.outputTokens, totalCost: s.totalCost } : undefined;
      };
      return { success: true, data: await agentInsights(agent.id, live) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>('/api/agents/:id/graph', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const agent = await getAgent(req.params.id);
      if (!agent) throw new AgentStoreError(`Agent "${req.params.id}" not found`, 'not_found');
      return { success: true, data: await agentGraph(agent.id) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.patch<{ Params: { id: string } }>('/api/agents/:id', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      if (req.headers['x-conclavehub-parent-session'] && (req.body as { permissions?: unknown } | null)?.permissions)
        throw new AgentStoreError('Only the user changes what an agent may do', 'forbidden');
      return {
        success: true,
        data: await updateAgent(req.params.id, (req.body ?? {}) as Parameters<typeof updateAgent>[1]),
      };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.delete<{ Params: { id: string } }>('/api/agents/:id', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      await deleteAgent(req.params.id);
      return { success: true };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>('/api/agents/:id/sessions', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const body = StartSchema.parse(req.body ?? {});
      const agent = await getAgent(req.params.id);
      if (!agent) {
        reply.code(404);
        return createErrorResponse(ApiErrorCode.NOT_FOUND, `Agent "${req.params.id}" not found`);
      }
      // Re-enter quick-start (or Ralph start) in-process with the caller's own credentials, so it
      // applies the same auth and checks.
      const headers = {
        'content-type': 'application/json',
        ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}),
        ...(req.headers.cookie ? { cookie: req.headers.cookie } : {}),
        ...(req.headers.host ? { host: req.headers.host } : {}),
      };
      const mode = body.mode ?? agent.preferredCli;
      const caseName = body.caseName ?? agent.preferredCase;
      if (!body.goal) {
        if (body.finishLine || body.maxIterations || body.deadlineMinutes)
          throw new AgentStoreError('finishLine, maxIterations and deadlineMinutes need a goal', 'invalid');
        // Same order as chat and tasks. Quick-start takes no model provider here, so those steps are passed over.
        const quota = await readQuota();
        const isLead =
          agent.roleId === 'lead' ||
          agent.permissions.assistant ||
          (await listWorkspaces()).some((w) => w.lead === agent.id && w.caseName === caseName);
        const first = body.mode
          ? undefined
          : chainOf(agent, quota.defaultCliChain, {
              isLead,
              defaultWorkerCliChain: quota.defaultWorkerCliChain,
            }).find((c) => !c.endpoint);
        const startMode = first?.cli ?? mode;
        const res = await app.inject({
          method: 'POST',
          url: '/api/quick-start',
          headers,
          payload: {
            agentId: agent.id,
            mode: startMode,
            caseName,
            sessionName: body.sessionName ?? agent.name,
            ...modelPayload(startMode, body.model ?? (first ? first.model : agent.preferredModel)),
          },
        });
        reply.code(res.statusCode);
        return res.json();
      }
      // A goal is ConclaveHub's Ralph Loop, which runs the CLIs that declare `capabilities.ralph`.
      if (!getCli(mode)?.capabilities.ralph)
        throw new AgentStoreError(`Goals need a CLI with Ralph Loop support; "${mode}" has none`, 'invalid');
      const finishLine = body.finishLine ?? 'GOAL_COMPLETE';
      const res = await app.inject({
        method: 'POST',
        url: '/api/ralph-loop/start',
        headers,
        payload: {
          agentId: agent.id,
          ...(caseName ? { caseName } : {}),
          taskDescription: body.goal,
          completionPhrase: finishLine,
          maxIterations: body.maxIterations ?? 10,
          enableRespawn: true,
        },
      });
      const json = res.json() as { success?: boolean; data?: { sessionId?: string } };
      const sessionId = json.data?.sessionId;
      if (json.success && sessionId) {
        await updateAgentSession(sessionId, {
          goal: {
            text: body.goal.slice(0, 2000),
            finishLine,
            ...(body.deadlineMinutes ? { deadlineAt: Date.now() + body.deadlineMinutes * 60_000 } : {}),
          },
        });
      }
      reply.code(res.statusCode);
      return json;
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  // Per-agent MCP catalog (src/agents/mcp-catalog.ts): list discovered + Host remote HTTPS servers,
  // add/remove remote HTTPS MCP servers with AES-256-GCM sealed headers.
  app.get('/api/mcp-catalog', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const targets = mcpSyncTargets(await probeStockCliAvailability());
      return { success: true, data: await listMcpCatalog({ targets }) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post('/api/mcp-catalog', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      if (req.headers['x-conclavehub-parent-session'])
        throw new AgentStoreError('Only the user manages the MCP catalog', 'forbidden');
      const b = z
        .object({
          name: z.string().min(1).max(64),
          transport: z.enum(['http', 'sse']).optional(),
          url: z.string().min(1).max(2000),
          headers: z.record(z.string(), z.string()).optional(),
        })
        .strict()
        .parse(req.body ?? {});
      const entry = await addRemoteMcpServer(b);
      reply.code(201);
      return { success: true, data: entry };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.delete<{ Params: { name: string } }>('/api/mcp-catalog/:name', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      if (req.headers['x-conclavehub-parent-session'])
        throw new AgentStoreError('Only the user manages the MCP catalog', 'forbidden');
      const ok = await removeRemoteMcpServer(req.params.name);
      if (!ok) throw new AgentStoreError(`MCP server "${req.params.name}" not found`, 'not_found');
      return { success: true, data: { removed: req.params.name } };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  // Workspace deterministic verify-gate recipe (`verify: <cmd>` in PROJECT.md) + auto-detection.
  app.get<{ Params: { id: string } }>('/api/workspaces/:id/verify-recipe', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const ws = await getWorkspace(req.params.id);
      if (!ws) throw new AgentStoreError(`Workspace "${req.params.id}" not found`, 'not_found');
      const command = await resolveVerifyRecipe(ws.caseName);
      let detected: string | undefined;
      const caseDir = ws.caseName ? await resolveCasePath(ws.caseName).catch(() => undefined) : undefined;
      if (caseDir) {
        if (existsSync(join(caseDir, 'package.json'))) detected = 'npm test';
        else if (existsSync(join(caseDir, 'Cargo.toml'))) detected = 'cargo test';
        else if (existsSync(join(caseDir, 'go.mod'))) detected = 'go test ./...';
        else if (existsSync(join(caseDir, 'pyproject.toml')) || existsSync(join(caseDir, 'pytest.ini')))
          detected = 'pytest';
      }
      return { success: true, data: { command: command ?? '', detected: detected ?? '' } };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.put<{ Params: { id: string } }>('/api/workspaces/:id/verify-recipe', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      if (req.headers['x-conclavehub-parent-session'])
        throw new AgentStoreError('Only the user changes the verification recipe', 'forbidden');
      const ws = await getWorkspace(req.params.id);
      if (!ws) throw new AgentStoreError(`Workspace "${req.params.id}" not found`, 'not_found');
      const { command } = z
        .object({ command: z.string().max(300) })
        .strict()
        .parse(req.body ?? {});
      const trimmed = command.trim();
      const mem = await readMemory('project', undefined, ws.caseName).catch(() => undefined);
      const existing = (mem?.entries ?? []).find((e) => /^verify:\s*(.+)$/im.test(e.text));
      if (!trimmed) {
        if (existing)
          await mutateMemory(
            'project',
            { op: 'remove', match: existing.text },
            { writer: 'human' },
            { caseName: ws.caseName }
          );
      } else if (existing) {
        await mutateMemory(
          'project',
          { op: 'replace', match: existing.text, text: `verify: ${trimmed}` },
          { writer: 'human' },
          { caseName: ws.caseName }
        );
      } else {
        await mutateMemory(
          'project',
          { op: 'add', text: `verify: ${trimmed}` },
          { writer: 'human' },
          { caseName: ws.caseName }
        );
      }
      return { success: true, data: { command: trimmed } };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  // Reusable Team & Workflow Topologies (Orca-style presets).
  app.get('/api/topologies', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    return { success: true, data: listTopologies() };
  });

  app.post<{ Params: { id: string } }>('/api/workspaces/:id/apply-topology', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    if (req.headers[AGENT_TOKEN_HEADER] !== undefined || req.headers['x-conclavehub-parent-session'] !== undefined) {
      reply.code(403);
      return createErrorResponse(ApiErrorCode.FORBIDDEN, 'Only the human user can apply a topology');
    }
    try {
      const ws = await getWorkspace(req.params.id);
      if (!ws) throw new AgentStoreError(`Workspace "${req.params.id}" not found`, 'not_found');
      const { topologyId, setVerify } = z
        .object({
          topologyId: z.string().min(1).max(80),
          setVerify: z.boolean().optional(),
        })
        .strict()
        .parse(req.body ?? {});
      const topo = getTopology(topologyId);
      if (!topo) throw new AgentStoreError(`Topology "${topologyId}" not found`, 'not_found');

      const existingAgents = await listAgents();
      const slotToAgentId = new Map<string, string>();
      const created: string[] = [];
      const attached: string[] = [];

      for (const m of topo.members) {
        // Reuse an existing workspace agent matching roleId, else create a new one.
        let found = existingAgents.find(
          (a) =>
            ws.agents.includes(a.id) &&
            (a.roleId === m.roleId || a.name.toLowerCase() === m.label.toLowerCase()) &&
            !Array.from(slotToAgentId.values()).includes(a.id)
        );
        if (!found) {
          const baseId = `${ws.id}-${m.slot}`
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, '-')
            .slice(0, 32);
          const candidateId = existingAgents.some((a) => a.id === baseId)
            ? `${baseId.slice(0, 26)}-${Math.random().toString(36).slice(2, 6)}`
            : baseId;
          found = await createAgent({
            id: candidateId,
            name: m.label,
            role: m.label,
            tier: m.tier,
          });
          await applyRole(found.id, m.roleId).catch(() => undefined);
          existingAgents.push(found);
          created.push(found.id);
        }
        slotToAgentId.set(m.slot, found.id);
        attached.push(found.id);
      }

      const leadId = slotToAgentId.get('lead') ?? attached[0];
      const nextAgents = Array.from(new Set([...ws.agents, ...attached]));
      await updateWorkspace(ws.id, { agents: nextAgents, ...(leadId ? { lead: leadId } : {}) });

      const org = await readOrg();
      const nodes = { ...org.nodes };
      for (const m of topo.members) {
        const aid = slotToAgentId.get(m.slot);
        if (!aid) continue;
        const reportsTo = m.reportsTo === 'human' ? ORG_ROOT : (slotToAgentId.get(m.reportsTo) ?? ORG_ROOT);
        nodes[aid] = { ...(nodes[aid] ?? {}), reportsTo };
      }
      await writeOrg({ ...org, nodes });

      if (setVerify !== false && topo.suggestedVerify) {
        const existingVerify = await resolveVerifyRecipe(ws.caseName).catch(() => undefined);
        if (!existingVerify) {
          await mutateMemory(
            'project',
            { op: 'add', text: `verify: ${topo.suggestedVerify}` },
            { writer: 'human' },
            { caseName: ws.caseName }
          ).catch(() => undefined);
        }
      }

      return {
        success: true,
        data: { topologyId: topo.id, created, attached, lead: leadId },
      };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  // Proactive Heartbeat & Scheduled PA Briefs (OpenClaw 2.0 pattern).
  app.get('/api/heartbeat', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    return { success: true, data: { config: readHeartbeatConfig(), lastReport: getLastHeartbeatReport() } };
  });

  app.put('/api/heartbeat', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    if (req.headers[AGENT_TOKEN_HEADER] !== undefined || req.headers['x-conclavehub-parent-session'] !== undefined) {
      reply.code(403);
      return createErrorResponse(ApiErrorCode.FORBIDDEN, 'Only the human user can configure heartbeat');
    }
    try {
      const patch = z
        .object({
          enabled: z.boolean().optional(),
          intervalMinutes: z.number().int().min(5).max(1440).optional(),
          notifyOnActionOnly: z.boolean().optional(),
        })
        .strict()
        .parse(req.body ?? {});
      return { success: true, data: { config: writeHeartbeatConfig(patch), lastReport: getLastHeartbeatReport() } };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post('/api/heartbeat/run', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const report = await runHeartbeatCheck({ forceNotify: true });
      return { success: true, data: report };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post('/api/agents/pa-brief', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const body = (req.body ?? {}) as { workspaceId?: string };
      const summaries = await runPaBrief({
        ...(typeof body.workspaceId === 'string' && body.workspaceId.trim()
          ? { workspaceId: body.workspaceId.trim() }
          : {}),
      });
      return { success: true, data: summaries };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  // Extensible Lifecycle Hooks (webhook / shell triggers on task, decision, session events).
  app.get('/api/lifecycle-hooks', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    return { success: true, data: listLifecycleHooks() };
  });

  app.post('/api/lifecycle-hooks', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    if (req.headers[AGENT_TOKEN_HEADER] !== undefined || req.headers['x-conclavehub-parent-session'] !== undefined) {
      reply.code(403);
      return createErrorResponse(ApiErrorCode.FORBIDDEN, 'Only the human user can register lifecycle hooks');
    }
    try {
      const hook = addLifecycleHook(req.body ?? {});
      reply.code(201);
      return { success: true, data: hook };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.delete<{ Params: { id: string } }>('/api/lifecycle-hooks/:id', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    if (req.headers[AGENT_TOKEN_HEADER] !== undefined || req.headers['x-conclavehub-parent-session'] !== undefined) {
      reply.code(403);
      return createErrorResponse(ApiErrorCode.FORBIDDEN, 'Only the human user can delete lifecycle hooks');
    }
    const ok = removeLifecycleHook(req.params.id);
    if (!ok) {
      reply.code(404);
      return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Lifecycle hook not found');
    }
    return { success: true, data: { deleted: req.params.id } };
  });
}
