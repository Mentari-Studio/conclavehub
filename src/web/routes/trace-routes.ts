/**
 * @fileoverview Flight Recorder trace inspection and bundle-dump routes.
 * - GET    /api/traces           list recent trace summaries
 * - GET    /api/traces/:id       read chronological timeline events for one trace
 * - GET    /api/traces/:id/dump  downloadable redacted debug bundle (timeline + tasks + quota + ptyTails)
 * - DELETE /api/traces/:id       remove a trace file
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  buildTraceBundle,
  deleteTrace,
  listTraces,
  readTraceEvents,
  sanitizeTraceId,
} from '../../agents/flight-recorder.js';
import { listTasks } from '../../agents/task-store.js';
import { readQuota } from '../../agents/usage-monitor.js';
import { agentErrorReply, agentGate } from './agent-routes.js';
import { humanOnly } from './agent-org-routes.js';

export function registerTraceRoutes(app: FastifyInstance, ctx: { screen(sessionId: string): string | null }): void {
  app.get('/api/traces', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const q = (req.query ?? {}) as { limit?: string; workspaceId?: string };
      const limit = q.limit ? Math.min(Math.max(Number(q.limit) || 50, 1), 200) : 50;
      const workspaceId = q.workspaceId ? z.string().max(120).parse(q.workspaceId) : undefined;
      return { success: true, data: listTraces({ limit, workspaceId }) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.get('/api/traces/:id', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    const { id } = req.params as { id: string };
    const traceId = sanitizeTraceId(id);
    return { success: true, data: { traceId, events: readTraceEvents(traceId) } };
  });

  app.get('/api/traces/:id/dump', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const { id } = req.params as { id: string };
      const q = (req.query ?? {}) as { download?: string };
      const traceId = sanitizeTraceId(id);
      const events = readTraceEvents(traceId);
      const taskIds = new Set(events.map((e) => e.taskId).filter(Boolean) as string[]);
      const sessionIds = new Set(events.map((e) => e.sessionId).filter(Boolean) as string[]);
      const allTasks = await listTasks().catch(() => []);
      const tasks = allTasks.filter((t) => taskIds.has(t.id) || t.caseName === traceId || t.origin?.thread === traceId);
      const quota = await readQuota().catch(() => null);
      const ptyTails: Record<string, string> = {};
      for (const sid of sessionIds) {
        const scr = ctx.screen(sid);
        if (scr) ptyTails[sid] = scr;
      }
      const bundle = buildTraceBundle(traceId, { tasks, quota, ptyTails });
      if (q.download === '1' || q.download === 'true') {
        reply.header('content-disposition', `attachment; filename="trace-${traceId}.json"`);
      }
      return bundle;
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.delete('/api/traces/:id', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      humanOnly(req, 'deletes traces');
      const { id } = req.params as { id: string };
      const removed = deleteTrace(id);
      return { success: true, data: { deleted: removed } };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });
}
