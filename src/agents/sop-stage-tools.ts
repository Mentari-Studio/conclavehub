/**
 * @fileoverview State-Scoped Tool Surface & Stage Banner (Layer #3).
 * Exposes only the legal MCP tools for the current LeadWorkflow stage so weak models
 * cannot pick out-of-stage tools.
 */
import type { LeadWorkflow } from './chat-store.js';

export type SopStage = LeadWorkflow['stage'] | 'intake';

export const STAGE_ALLOWED_TOOLS: Record<SopStage, readonly string[]> = {
  intake: ['lead_quick_task', 'lead_clarify', 'web_search', 'web_fetch', 'post_message'],
  clarify: ['lead_clarify', 'lead_start_research', 'post_message'],
  researching: ['web_search', 'web_fetch', 'lead_propose_plan', 'lead_start_team_planning', 'post_message'],
  thinking: [
    'lead_start_team_planning',
    'lead_start_research',
    'lead_propose_plan',
    'web_search',
    'web_fetch',
    'post_message',
  ],
  // The tests of the checklist are the lead's to read before the user approves both.
  plan: ['lead_propose_plan', 'task_result', 'accept_task', 'reject_task', 'post_message'],
  goal: [
    'delegate_task',
    'task_status',
    'task_result',
    'accept_task',
    'reject_task',
    'resolve_decision',
    'escalate_decision',
    'answer_worker_prompt',
    'lead_sync_workers',
    'worktree_list',
    'worktree_diff',
    'worktree_merge',
    'edit_message',
    'post_message',
  ],
  verifying: [
    'worktree_list',
    'worktree_diff',
    'worktree_merge',
    'delegate_task',
    'lead_sync_workers',
    'task_status',
    'task_result',
    'accept_task',
    'edit_message',
    'post_message',
  ],
  completed: ['post_message'],
};

export function allowedToolsForStage(stage: SopStage, mode: 'strict' | 'fast' = 'strict'): readonly string[] {
  const base = STAGE_ALLOWED_TOOLS[stage] ?? STAGE_ALLOWED_TOOLS.intake;
  if (mode === 'fast' && stage === 'intake') {
    return [...base, 'lead_propose_plan'];
  }
  return base;
}

export function isToolAllowedInStage(toolName: string, stage: SopStage, mode: 'strict' | 'fast' = 'strict'): boolean {
  return allowedToolsForStage(stage, mode).includes(toolName);
}

export function formatStageBanner(opts: {
  stage: SopStage;
  workflowMode?: 'strict' | 'fast';
  leadMayCode?: boolean;
  teamSize?: number;
}): string {
  const mode = opts.workflowMode ?? 'strict';
  const tools = allowedToolsForStage(opts.stage, mode);
  const coordinatorNote =
    mode === 'strict' && (opts.teamSize ?? 0) >= 2 && !opts.leadMayCode
      ? opts.stage === 'intake'
        ? ' Do not edit files yourself: a worker makes the change.'
        : ' Do not edit files yourself: hand every change to a worker with delegate_task (worktree: true).'
      : '';
  return `<sop-stage stage="${opts.stage}" mode="${mode}">Allowed tools: ${tools.join(', ')}.${coordinatorNote}</sop-stage>`;
}
