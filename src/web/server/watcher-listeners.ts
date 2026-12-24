/**
 * @fileoverview Connects the subagent, workflow, image and team watchers to the event stream.
 */
import type { WorkflowRunInfo } from '../../types.js';
import {
  subagentWatcher,
  type SubagentInfo,
  type SubagentToolCall,
  type SubagentProgress,
  type SubagentMessage,
  type SubagentToolResult,
} from '../../subagent-watcher.js';
import { imageWatcher } from '../../image-watcher.js';
import { workflowRunWatcher, summarizeRun } from '../../workflow-run-watcher.js';
import { buildFileThumbnailRoute } from '../../attachment-registry.js';
import { buildDetectedAttachmentHistoryItem } from '../../session-attachment-history.js';
import { type ImageDetectedEvent, type AttachmentDetectedEvent } from '../../types.js';
import { SseEvent } from '../sse-events.js';
import type { WebServer } from '../server.js';

/** What this file reads and calls on the server. */
type Host = Pick<
  WebServer,
  | 'broadcast'
  | 'imageWatcherHandlers'
  | 'persistSessionState'
  | 'sessions'
  | 'subagentWatcherHandlers'
  | 'teamWatcher'
  | 'teamWatcherHandlers'
  | 'workflowRunWatcherHandlers'
>;

/**
 * Set up event listeners for subagent watcher.
 * Broadcasts real-time subagent activity to SSE clients.
 *
 * The SubagentWatcher now extracts descriptions directly from the parent session's
 * transcript, which contains the exact Task tool call with the description parameter.
 * This is more reliable than the previous timing-based correlation approach.
 */
export function setupSubagentWatcherListeners(server: Host): void {
  // Store handlers for cleanup on shutdown
  server.subagentWatcherHandlers = {
    discovered: (info: SubagentInfo) => server.broadcast(SseEvent.SubagentDiscovered, info),
    updated: (info: SubagentInfo) => server.broadcast(SseEvent.SubagentUpdated, info),
    toolCall: (data: SubagentToolCall) => server.broadcast(SseEvent.SubagentToolCall, data),
    toolResult: (data: SubagentToolResult) => server.broadcast(SseEvent.SubagentToolResult, data),
    progress: (data: SubagentProgress) => server.broadcast(SseEvent.SubagentProgress, data),
    message: (data: SubagentMessage) => server.broadcast(SseEvent.SubagentMessage, data),
    completed: (info: SubagentInfo) => server.broadcast(SseEvent.SubagentCompleted, info),
    error: (error: Error, agentId?: string) => {
      console.error(`[SubagentWatcher] Error${agentId ? ` for ${agentId}` : ''}:`, error.message);
    },
  };

  subagentWatcher.on('subagent:discovered', server.subagentWatcherHandlers.discovered);
  subagentWatcher.on('subagent:updated', server.subagentWatcherHandlers.updated);
  subagentWatcher.on('subagent:tool_call', server.subagentWatcherHandlers.toolCall);
  subagentWatcher.on('subagent:tool_result', server.subagentWatcherHandlers.toolResult);
  subagentWatcher.on('subagent:progress', server.subagentWatcherHandlers.progress);
  subagentWatcher.on('subagent:message', server.subagentWatcherHandlers.message);
  subagentWatcher.on('subagent:completed', server.subagentWatcherHandlers.completed);
  subagentWatcher.on('subagent:error', server.subagentWatcherHandlers.error);
}

/**
 * Clean up subagent watcher listeners to prevent memory leaks.
 */
export function cleanupSubagentWatcherListeners(server: Host): void {
  if (server.subagentWatcherHandlers) {
    subagentWatcher.off('subagent:discovered', server.subagentWatcherHandlers.discovered);
    subagentWatcher.off('subagent:updated', server.subagentWatcherHandlers.updated);
    subagentWatcher.off('subagent:tool_call', server.subagentWatcherHandlers.toolCall);
    subagentWatcher.off('subagent:tool_result', server.subagentWatcherHandlers.toolResult);
    subagentWatcher.off('subagent:progress', server.subagentWatcherHandlers.progress);
    subagentWatcher.off('subagent:message', server.subagentWatcherHandlers.message);
    subagentWatcher.off('subagent:completed', server.subagentWatcherHandlers.completed);
    subagentWatcher.off('subagent:error', server.subagentWatcherHandlers.error);
    server.subagentWatcherHandlers = null;
  }
}

/**
 * Bridge WorkflowRunWatcher events → SSE. Broadcasts run SUMMARIES (no agents[])
 * to keep payloads small; the full agents[] is fetched per-run via
 * GET /api/workflows/:runId when the user selects a run.
 */
export function setupWorkflowRunWatcherListeners(server: Host): void {
  server.workflowRunWatcherHandlers = {
    discovered: (info: WorkflowRunInfo) => server.broadcast(SseEvent.WorkflowRunDiscovered, summarizeRun(info)),
    updated: (info: WorkflowRunInfo) => server.broadcast(SseEvent.WorkflowRunUpdated, summarizeRun(info)),
    removed: (data: { runId: string }) => server.broadcast(SseEvent.WorkflowRunRemoved, data),
  };
  workflowRunWatcher.on('run_discovered', server.workflowRunWatcherHandlers.discovered);
  workflowRunWatcher.on('run_updated', server.workflowRunWatcherHandlers.updated);
  workflowRunWatcher.on('run_removed', server.workflowRunWatcherHandlers.removed);
}

export function cleanupWorkflowRunWatcherListeners(server: Host): void {
  if (server.workflowRunWatcherHandlers) {
    workflowRunWatcher.off('run_discovered', server.workflowRunWatcherHandlers.discovered);
    workflowRunWatcher.off('run_updated', server.workflowRunWatcherHandlers.updated);
    workflowRunWatcher.off('run_removed', server.workflowRunWatcherHandlers.removed);
    server.workflowRunWatcherHandlers = null;
  }
}

/**
 * Set up event listeners for image watcher.
 * Broadcasts image detection events to SSE clients for auto-popup.
 */
export function setupImageWatcherListeners(server: Host): void {
  // Store handlers for cleanup on shutdown
  server.imageWatcherHandlers = {
    detected: (event: ImageDetectedEvent) => server.broadcast(SseEvent.ImageDetected, event),
    attachmentDetected: (event: AttachmentDetectedEvent) => {
      const attachmentEvent = {
        ...event,
        source: event.source || 'detected',
        thumbnailUrl:
          event.thumbnailUrl || buildFileThumbnailRoute(event.sessionId, event.relativePath || event.fileName),
      };
      const session = server.sessions.get(event.sessionId);
      if (session) {
        session.upsertAttachmentHistory(buildDetectedAttachmentHistoryItem(attachmentEvent));
        server.persistSessionState(session);
      }
      server.broadcast(SseEvent.AttachmentDetected, attachmentEvent);
    },
    error: (error: Error, sessionId?: string) => {
      console.error(`[ImageWatcher] Error${sessionId ? ` for ${sessionId}` : ''}:`, error.message);
    },
  };

  imageWatcher.on('image:detected', server.imageWatcherHandlers.detected);
  imageWatcher.on('attachment:detected', server.imageWatcherHandlers.attachmentDetected);
  imageWatcher.on('image:error', server.imageWatcherHandlers.error);
}

/**
 * Clean up image watcher listeners to prevent memory leaks.
 */
export function cleanupImageWatcherListeners(server: Host): void {
  if (server.imageWatcherHandlers) {
    imageWatcher.off('image:detected', server.imageWatcherHandlers.detected);
    imageWatcher.off('attachment:detected', server.imageWatcherHandlers.attachmentDetected);
    imageWatcher.off('image:error', server.imageWatcherHandlers.error);
    server.imageWatcherHandlers = null;
  }
}

/**
 * Set up event listeners for team watcher.
 * Broadcasts team activity events to SSE clients.
 */
export function setupTeamWatcherListeners(server: Host): void {
  server.teamWatcherHandlers = {
    teamCreated: (config: unknown) => server.broadcast(SseEvent.TeamCreated, config),
    teamUpdated: (config: unknown) => server.broadcast(SseEvent.TeamUpdated, config),
    teamRemoved: (config: unknown) => server.broadcast(SseEvent.TeamRemoved, config),
    taskUpdated: (data: unknown) => server.broadcast(SseEvent.TeamTaskUpdated, data),
  };

  server.teamWatcher.on('teamCreated', server.teamWatcherHandlers.teamCreated);
  server.teamWatcher.on('teamUpdated', server.teamWatcherHandlers.teamUpdated);
  server.teamWatcher.on('teamRemoved', server.teamWatcherHandlers.teamRemoved);
  server.teamWatcher.on('taskUpdated', server.teamWatcherHandlers.taskUpdated);
}

/**
 * Clean up team watcher listeners to prevent memory leaks.
 */
export function cleanupTeamWatcherListeners(server: Host): void {
  if (server.teamWatcherHandlers) {
    server.teamWatcher.off('teamCreated', server.teamWatcherHandlers.teamCreated);
    server.teamWatcher.off('teamUpdated', server.teamWatcherHandlers.teamUpdated);
    server.teamWatcher.off('teamRemoved', server.teamWatcherHandlers.teamRemoved);
    server.teamWatcher.off('taskUpdated', server.teamWatcherHandlers.taskUpdated);
    server.teamWatcherHandlers = null;
  }
}
