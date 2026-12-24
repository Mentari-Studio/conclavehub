/**
 * @fileoverview Workflow runs and background subagents.
 */
import { type SystemRouteContext } from './shared.js';
import { isMultiUserMode } from '../../../config/multiuser.js';
import { findSessionOrFail, requireAdmin } from '../../route-helpers.js';
import { workflowRunWatcher } from '../../../workflow-run-watcher.js';
import { ApiErrorCode, createErrorResponse } from '../../../types.js';
import { subagentWatcher } from '../../../subagent-watcher.js';
import { FastifyInstance } from 'fastify';

export function registerSubagentRoutes(app: FastifyInstance, ctx: SystemRouteContext): void {
  // ========== Workflow Run Monitoring (ultracode) ==========

  // LEFT-pane list: lightweight run summaries (no agents[]).
  app.get('/api/workflows', async (req, reply) => {
    // Multi-user stopgap: these aggregates are process-wide (no owner concept), so
    // restrict cross-user reads to admins (no-op allow-all in single-user mode).
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    const { minutes } = req.query as { minutes?: string };
    const runs = minutes
      ? workflowRunWatcher.getRecentRunSummaries(parseInt(minutes, 10))
      : workflowRunWatcher.getAllRunSummaries();
    return { success: true, data: runs };
  });

  // RIGHT-pane detail: full run incl. agents[] (tokens/toolCalls/state per agent).
  app.get('/api/workflows/:runId', async (req, reply) => {
    // Multi-user stopgap: cross-user run detail is admin-only (no-op in single-user).
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    const { runId } = req.params as { runId: string };
    const run = workflowRunWatcher.getRun(runId);
    if (!run) {
      return createErrorResponse(ApiErrorCode.NOT_FOUND, `Workflow run ${runId} not found`);
    }
    return { success: true, data: run };
  });

  // ========== Subagent Monitoring ==========

  app.get('/api/subagents', async (req, reply) => {
    // Multi-user stopgap: the global subagent list spans all users → admin-only
    // (no-op allow-all in single-user mode). Per-session variant below stays scoped.
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    const { minutes } = req.query as { minutes?: string };
    const subagents = minutes
      ? subagentWatcher.getRecentSubagents(parseInt(minutes, 10))
      : subagentWatcher.getSubagents();
    return { success: true, data: subagents };
  });

  app.get('/api/sessions/:id/subagents', async (req) => {
    const { id } = req.params as { id: string };
    const session = findSessionOrFail(ctx, id, req);
    const subagents = subagentWatcher.getSubagentsForSession(session.workingDir);
    return { success: true, data: subagents };
  });

  app.get('/api/subagents/:agentId', async (req, reply) => {
    // Multi-user stopgap: cross-user subagent metadata is admin-only (no-op single-user).
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    const { agentId } = req.params as { agentId: string };
    const info = subagentWatcher.getSubagent(agentId);
    if (!info) {
      return createErrorResponse(ApiErrorCode.NOT_FOUND, `Subagent ${agentId} not found`);
    }
    return { success: true, data: info };
  });

  app.get('/api/subagents/:agentId/transcript', async (req, reply) => {
    // Multi-user stopgap: transcript CONTENT of any user's subagent is admin-only
    // (no-op allow-all in single-user mode).
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    const { agentId } = req.params as { agentId: string };
    const { limit, format } = req.query as { limit?: string; format?: 'raw' | 'formatted' };
    const limitNum = limit ? parseInt(limit, 10) : undefined;
    const transcript = await subagentWatcher.getTranscript(agentId, limitNum);

    if (format === 'formatted') {
      const formatted = subagentWatcher.formatTranscript(transcript);
      return { success: true, data: { formatted, entryCount: transcript.length } };
    }

    return { success: true, data: transcript };
  });

  app.delete('/api/subagents/:agentId', async (req, reply) => {
    // Multi-user stopgap: killing any user's subagent is a cross-user write → admin-only
    // (no-op allow-all in single-user mode).
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    const { agentId } = req.params as { agentId: string };
    const info = subagentWatcher.getSubagent(agentId);
    if (!info) {
      return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Subagent not found');
    }

    const killed = await subagentWatcher.killSubagent(agentId);
    if (killed) {
      return { success: true, data: { agentId, status: 'killed' } };
    }
    return createErrorResponse(ApiErrorCode.OPERATION_FAILED, 'Subagent not found or already completed');
  });

  app.post('/api/subagents/cleanup', async (req, reply) => {
    // Multi-user stopgap: process-wide cleanup affects every user → admin-only (no-op single-user).
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    const removed = subagentWatcher.cleanupNow();
    return { success: true, data: { removed, remaining: subagentWatcher.getSubagents().length } };
  });

  app.delete('/api/subagents', async (req, reply) => {
    // Multi-user stopgap: clearing ALL users' subagents is a cross-user write → admin-only (no-op single-user).
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    const cleared = subagentWatcher.clearAll();
    return { success: true, data: { cleared } };
  });
}
