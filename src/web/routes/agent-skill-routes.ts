/**
 * @fileoverview ConclaveHub skill lifecycle routes (BRAINSTORM.md P2 step 6). Same `self` + write gate
 * as agent-knowledge-routes.ts (`resolveCaller`): agents write only their own skills, humans do the rest.
 *
 * - GET  /api/agents/learned?limit=                     "What agents learned" feed (newest first)
 * - GET  /api/agents/:id/skills/:name/history           versions, newest first
 * - POST /api/agents/:id/skills/:name/revert { version }  restore as a new version (human)
 * - POST /api/agents/:id/skills/:name/share             copy into the shared library (human)
 * - GET  /api/agents/:id/skills/:name/file?file=references/x.md
 * - PUT  /api/agents/:id/skills/:name/file { file, content }  support file (agent: own, not pinned)
 * - GET  /api/agents/:id/skills/:name/export            { files: { "SKILL.md", "references/*" } }
 * - POST /api/agents/:id/skills/import { files, shared? }  always lands as a draft (human)
 * - GET  /api/agents/own-skills                        skills installed in the user's own CLIs (human)
 * - POST /api/agents/:id/skills/import-own { name, shared? }  one of them, as a draft (human)
 * - POST /api/agents/:id/learn { text | sessionId | path, hint? }  background; GET for the last result
 * - POST /api/agents/:id/curate                         run the curator now (human, background)
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AgentStoreError, listAgents } from '../../agents/agent-store.js';
import {
  SUPPORT_FILE_PATTERN,
  archiveStaleSkills,
  exportSkill,
  importSkill,
  listSkills,
  readLearned,
  readReferences,
  getSkill,
  revertSkill,
  shareSkill,
  skillHistory,
  staleSkills,
  writeSkillReference,
} from '../../agents/skill-store.js';
import { type LearnSource, learnSkill, runCurator } from '../../agents/learning.js';
import {
  checkSkillUpstreamUpdate,
  readSkillsShLink,
  searchSkillHub,
  searchSkillHubLive,
} from '../../agents/skills-sh.js';
import { listOwnSkills, readOwnSkill } from '../../agents/own-skills.js';
import { scanSkillFiles } from '../../agents/skill-scanner.js';
import {
  createTeamSkill,
  deleteTeamSkill,
  listTeamSkills,
  setTeamSkillStatus,
  syncTeamSkillsToAgents,
} from '../../agents/team-skills.js';
import { assertStaysHere } from '../../agents/sensitive-data.js';
import { getErrorMessage } from '../../types.js';
import { agentErrorReply, agentGate } from './agent-routes.js';
import { resolveCaller } from './agent-knowledge-routes.js';

const LearnSchema = z
  .object({
    text: z.string().min(1).max(60_000).optional(),
    sessionId: z.string().min(1).max(100).optional(),
    path: z.string().min(1).max(4096).optional(),
    hint: z.string().max(500).optional(),
  })
  .strict()
  .refine(
    (b) => [b.text, b.sessionId, b.path].filter(Boolean).length === 1,
    'Give exactly one of text, sessionId, path'
  );

const ImportSchema = z
  .object({
    files: z
      .record(z.string().max(80), z.string().max(20_000))
      .refine((f) => Object.keys(f).length <= 21, 'Too many files'),
    shared: z.boolean().optional(),
  })
  .strict();

type LearnState = { state: 'running' | 'done' | 'failed'; at: number; name?: string; error?: string };
const learnStates = new Map<string, LearnState>();

export function registerAgentSkillRoutes(app: FastifyInstance): void {
  type P = { Params: { id: string; name: string } };
  const human = (writer: string, what: string) => {
    if (writer !== 'human') throw new AgentStoreError(`Only the user can ${what}`, 'forbidden');
  };

  app.get<{ Querystring: { limit?: string } }>('/api/agents/learned', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    const limit = z.coerce.number().int().min(1).max(500).default(50).parse(req.query.limit);
    return { success: true, data: await readLearned(limit) };
  });

  app.get('/api/agents/skills/waiting-count', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    const agents = await listAgents();
    const [shared, ...own] = await Promise.all([listSkills(null), ...agents.map((a) => listSkills(a.id))]);
    const drafts = own.flat().filter((s) => s.status === 'draft').length;
    // The library lists shared skills once and only when an agent can access them by name.
    const ownNames = own.map((skills) => new Set(skills.map((s) => s.name)));
    const sharedDrafts = shared.filter((s) => s.status === 'draft' && ownNames.some((names) => !names.has(s.name)));
    return { success: true, data: drafts + sharedDrafts.length };
  });

  app.get<P>('/api/agents/:id/skills/:name/history', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const c = await resolveCaller(req, req.params.id);
      return { success: true, data: await skillHistory(c.agent.id, req.params.name) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post<P>('/api/agents/:id/skills/:name/revert', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const c = await resolveCaller(req, req.params.id);
      human(c.writer, 'revert a skill');
      const { version } = z
        .object({ version: z.number().int().min(1) })
        .strict()
        .parse(req.body ?? {});
      return { success: true, data: await revertSkill(c.agent.id, req.params.name, version) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post<P>('/api/agents/:id/skills/:name/share', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const c = await resolveCaller(req, req.params.id);
      human(c.writer, 'share a skill');
      return { success: true, data: await shareSkill(c.agent.id, req.params.name) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get<P & { Querystring: { file?: string } }>('/api/agents/:id/skills/:name/file', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const c = await resolveCaller(req, req.params.id);
      const file = z
        .string()
        .regex(SUPPORT_FILE_PATTERN)
        .parse(req.query.file ?? '');
      const s = await getSkill(c.agent.id, req.params.name);
      if (!s || (c.writer === 'agent' && s.status !== 'active'))
        throw new AgentStoreError('Skill not found', 'not_found');
      const text = (await readReferences(s.shared ? null : c.agent.id, req.params.name))[file];
      if (text === undefined) throw new AgentStoreError(`No ${file}`, 'not_found');
      return { success: true, data: { file, content: text } };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.put<P>('/api/agents/:id/skills/:name/file', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const c = await resolveCaller(req, req.params.id);
      if (c.writer !== 'human' && !c.agent.permissions.writeSkills)
        throw new AgentStoreError('This agent is not allowed to edit skills', 'forbidden');
      if (c.writer === 'agent') await assertStaysHere(c.caseName, 'a skill');
      const b = z
        .object({ file: z.string().regex(SUPPORT_FILE_PATTERN), content: z.string().min(1).max(20_000) })
        .strict()
        .parse(req.body ?? {});
      await writeSkillReference(c.agent.id, req.params.name, b.file, b.content, c.writer);
      return { success: true, data: { file: b.file } };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get<P>('/api/agents/:id/skills/:name/export', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const c = await resolveCaller(req, req.params.id);
      human(c.writer, 'export skills');
      return { success: true, data: { files: await exportSkill(c.agent.id, req.params.name) } };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>('/api/agents/:id/skills/import', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const c = await resolveCaller(req, req.params.id);
      human(c.writer, 'import skills');
      const b = ImportSchema.parse(req.body ?? {});
      return { success: true, data: await importSkill(b.shared ? null : c.agent.id, b.files, 'human') };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>('/api/agents/:id/skills/import-link', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const c = await resolveCaller(req, req.params.id);
      human(c.writer, 'import skills');
      const { url, shared } = z
        .object({ url: z.string().max(250), shared: z.boolean().optional() })
        .strict()
        .parse(req.body);
      const { files, sourceUrl } = await readSkillsShLink(url);
      return { success: true, data: await importSkill(shared ? null : c.agent.id, files, 'human', sourceUrl) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get('/api/agents/own-skills', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      if (req.headers['x-conclavehub-parent-session'])
        throw new AgentStoreError("Only the user sees their own CLI's skills", 'forbidden');
      return { success: true, data: await listOwnSkills() };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>('/api/agents/:id/skills/import-own', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const c = await resolveCaller(req, req.params.id);
      human(c.writer, 'import skills');
      const { name, shared } = z
        .object({ name: z.string().max(100), shared: z.boolean().optional() })
        .strict()
        .parse(req.body);
      const { files, leftOut } = await readOwnSkill(name);
      const skill = await importSkill(shared ? null : c.agent.id, files, 'human');
      return { success: true, data: { ...skill, leftOut } };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>('/api/agents/:id/learn', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const c = await resolveCaller(req, req.params.id);
      const b = LearnSchema.parse(req.body ?? {});
      // A local path reads the server's disk: the user's call, never an agent's.
      if (b.path) human(c.writer, 'learn from a local path');
      if (learnStates.get(c.agent.id)?.state === 'running')
        throw new AgentStoreError('A learn is already running', 'refused');
      const src: LearnSource = b.text ? { text: b.text } : b.sessionId ? { sessionId: b.sessionId } : { path: b.path! };
      learnStates.set(c.agent.id, { state: 'running', at: Date.now() });
      void learnSkill(c.agent, src, b.hint).then(
        (r) => learnStates.set(c.agent.id, { state: 'done', at: Date.now(), name: r.name }),
        (err) => learnStates.set(c.agent.id, { state: 'failed', at: Date.now(), error: getErrorMessage(err) })
      );
      reply.code(202);
      return { success: true, data: { started: true } };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>('/api/agents/:id/learn', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const c = await resolveCaller(req, req.params.id);
      return { success: true, data: learnStates.get(c.agent.id) ?? null };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>('/api/agents/:id/curate', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const c = await resolveCaller(req, req.params.id);
      human(c.writer, 'run the curator');
      void runCurator(c.agent).catch((err) => console.warn(`[agents] curator: ${getErrorMessage(err)}`));
      reply.code(202);
      return { success: true, data: { started: true } };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  // Searchable Skill Hub catalog (ClawHub / skills.sh browser).
  app.get<{ Querystring: { q?: string; live?: string } }>('/api/skills/hub', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    const items =
      req.query.live === '1' ? await searchSkillHubLive(req.query.q ?? '') : searchSkillHub(req.query.q ?? '');
    return { success: true, data: items };
  });

  app.post('/api/skills/scan', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const b = z
        .object({ files: z.record(z.string().max(120), z.string().max(200_000)) })
        .strict()
        .parse(req.body ?? {});
      return { success: true, data: scanSkillFiles(b.files) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>('/api/agents/:id/skills/updates', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const c = await resolveCaller(req, req.params.id);
      const all = await listSkills(c.agent.id);
      const updates: Array<{ name: string; sourceUrl: string; hasUpdate: boolean; latestSha?: string }> = [];
      for (const s of all) {
        const src = (s as { sourceUrl?: string }).sourceUrl;
        if (!src) continue;
        const chk = await checkSkillUpstreamUpdate(src);
        updates.push({ name: s.name, sourceUrl: src, hasUpdate: chk.hasUpdate, latestSha: chk.latestSha });
      }
      return { success: true, data: updates };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  // Private Team Skill Registry (Pro `team-skills`; CE refuses with 403).
  app.get('/api/org/skills', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      return { success: true, data: listTeamSkills() };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post('/api/org/skills', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      if (req.headers['x-conclavehub-parent-session']) throw new AgentStoreError('Human only', 'forbidden');
      return { success: true, data: createTeamSkill(req.body ?? {}, req.authUser?.username || 'admin') };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.patch<{ Params: { id: string } }>('/api/org/skills/:id', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      if (req.headers['x-conclavehub-parent-session']) throw new AgentStoreError('Human only', 'forbidden');
      const { status } = z
        .object({ status: z.enum(['draft', 'approved', 'pinned', 'quarantined']) })
        .strict()
        .parse(req.body ?? {});
      return { success: true, data: setTeamSkillStatus(req.params.id, status, req.authUser?.username || 'admin') };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.delete<{ Params: { id: string } }>('/api/org/skills/:id', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      if (req.headers['x-conclavehub-parent-session']) throw new AgentStoreError('Human only', 'forbidden');
      return { success: true, data: { deleted: deleteTeamSkill(req.params.id) } };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post('/api/org/skills/sync', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      if (req.headers['x-conclavehub-parent-session']) throw new AgentStoreError('Human only', 'forbidden');
      return { success: true, data: await syncTeamSkillsToAgents() };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  // Skill Workshop governance (OpenClaw 2.0): proposals/drafts, safety blocks, rollback history, stale >30d skills.
  app.get<{ Params: { id: string } }>('/api/agents/:id/skills/workshop', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const c = await resolveCaller(req, req.params.id);
      const [all, stale] = await Promise.all([listSkills(c.agent.id), staleSkills(c.agent.id, 30)]);
      const proposals = await Promise.all(
        all
          .filter((s) => s.status === 'draft')
          .map(async (s) => ({
            ...s,
            versions: await skillHistory(c.agent.id, s.name).catch(() => []),
          }))
      );
      return {
        success: true,
        data: {
          proposals,
          stale,
          counts: {
            active: all.filter((s) => s.status === 'active').length,
            draft: proposals.length,
            archived: all.filter((s) => s.status === 'archived').length,
            stale: stale.length,
          },
        },
      };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>('/api/agents/:id/skills/archive-stale', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const c = await resolveCaller(req, req.params.id);
      human(c.writer, 'archive stale skills');
      const archived = await archiveStaleSkills(c.agent.id, 30);
      return { success: true, data: { archived } };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });
}
