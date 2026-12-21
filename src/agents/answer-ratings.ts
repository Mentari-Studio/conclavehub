/**
 * @fileoverview Local answer-quality ratings (R&D Layer 1) stored in conclavehub.db.
 * Strictly local in Community Edition (~/.conclavehub/): links to taskId/messageId without
 * copying full prompt text, and computes per-model / per-complexity / cost-per-thumbs-up stats.
 */
import { z } from 'zod';
import { getDoc, listDocs, putDoc } from './conclavehub-db.js';

export const RATING_REASONS = ['wrong', 'incomplete', 'too_slow', 'too_expensive', 'ignored_instructions'] as const;
export type RatingReason = (typeof RATING_REASONS)[number];

export const ImplicitSignalsSchema = z
  .object({
    verifyPassed: z.boolean().optional(),
    reopened: z.boolean().optional(),
    reverted: z.boolean().optional(),
    modelSwitched: z.boolean().optional(),
    estopped: z.boolean().optional(),
  })
  .strict();

export const AnswerRatingSchema = z
  .object({
    id: z.string().min(1).max(160),
    workspaceId: z.string().min(1).max(120),
    channelId: z.string().min(1).max(120).optional(),
    messageId: z.string().min(1).max(120).optional(),
    taskId: z.string().min(1).max(120).optional(),
    agentId: z.string().min(1).max(80),
    cli: z.string().max(40).optional(),
    model: z.string().max(160).optional(),
    source: z.string().max(160).optional(),
    complexity: z.enum(['fast', 'standard', 'deep']).optional(),
    tokens: z.number().int().min(0).optional(),
    costUsd: z.number().min(0).optional(),
    latencyMs: z.number().int().min(0).optional(),
    failovers: z.number().int().min(0).optional(),
    rating: z.enum(['up', 'down']).optional(),
    reason: z.enum(RATING_REASONS).optional(),
    note: z.string().max(500).optional(),
    implicit: ImplicitSignalsSchema.optional(),
    createdAt: z.number(),
    updatedAt: z.number(),
  })
  .strict();

export type AnswerRating = z.infer<typeof AnswerRatingSchema>;

export interface UpsertRatingInput {
  workspaceId: string;
  channelId?: string;
  messageId?: string;
  taskId?: string;
  agentId: string;
  cli?: string;
  model?: string;
  source?: string;
  complexity?: 'fast' | 'standard' | 'deep';
  tokens?: number;
  costUsd?: number;
  latencyMs?: number;
  failovers?: number;
  rating: 'up' | 'down';
  reason?: RatingReason;
  note?: string;
}

export function ratingDocId(input: {
  workspaceId: string;
  messageId?: string;
  taskId?: string;
  agentId: string;
}): string {
  if (input.messageId) return `msg:${input.workspaceId}:${input.messageId}`;
  if (input.taskId) return `task:${input.workspaceId}:${input.taskId}`;
  return `agent:${input.workspaceId}:${input.agentId}:${Date.now()}`;
}

export function upsertAnswerRating(input: UpsertRatingInput, now = Date.now()): AnswerRating {
  const id = ratingDocId(input);
  const prev = getDoc<AnswerRating>('rating', id);
  const doc = AnswerRatingSchema.parse({
    ...(prev ?? {}),
    id,
    workspaceId: input.workspaceId,
    ...(input.channelId ? { channelId: input.channelId } : {}),
    ...(input.messageId ? { messageId: input.messageId } : {}),
    ...(input.taskId ? { taskId: input.taskId } : {}),
    agentId: input.agentId,
    ...(input.cli ? { cli: input.cli } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.source ? { source: input.source } : {}),
    ...(input.complexity ? { complexity: input.complexity } : {}),
    ...(input.tokens !== undefined ? { tokens: input.tokens } : {}),
    ...(input.costUsd !== undefined ? { costUsd: input.costUsd } : {}),
    ...(input.latencyMs !== undefined ? { latencyMs: input.latencyMs } : {}),
    ...(input.failovers !== undefined ? { failovers: input.failovers } : {}),
    rating: input.rating,
    reason: input.rating === 'down' ? input.reason : undefined,
    note: input.rating === 'down' && input.note ? input.note.trim().slice(0, 500) : undefined,
    createdAt: prev?.createdAt ?? now,
    updatedAt: now,
  });
  putDoc('rating', id, doc, doc.updatedAt);
  return doc;
}

export function recordImplicitSignal(
  target: {
    workspaceId: string;
    taskId?: string;
    messageId?: string;
    agentId: string;
    cli?: string;
    model?: string;
    complexity?: 'fast' | 'standard' | 'deep';
  },
  signals: z.infer<typeof ImplicitSignalsSchema>,
  now = Date.now()
): AnswerRating | null {
  try {
    const id = ratingDocId(target);
    const prev = getDoc<AnswerRating>('rating', id);
    const doc = AnswerRatingSchema.parse({
      ...(prev ?? {}),
      id,
      workspaceId: target.workspaceId,
      ...(target.messageId ? { messageId: target.messageId } : {}),
      ...(target.taskId ? { taskId: target.taskId } : {}),
      agentId: target.agentId,
      ...(target.cli ? { cli: target.cli } : {}),
      ...(target.model ? { model: target.model } : {}),
      ...(target.complexity ? { complexity: target.complexity } : {}),
      implicit: { ...(prev?.implicit ?? {}), ...signals },
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
    });
    putDoc('rating', id, doc, doc.updatedAt);
    return doc;
  } catch {
    return null;
  }
}

export function listAnswerRatings(opts?: { workspaceId?: string; limit?: number }): AnswerRating[] {
  const all = listDocs<AnswerRating>('rating', opts?.limit ?? 500);
  const filtered = opts?.workspaceId ? all.filter((r) => r.workspaceId === opts.workspaceId) : all;
  return filtered.sort((a, b) => b.updatedAt - a.updatedAt);
}

export interface RatingBucketStats {
  key: string;
  up: number;
  down: number;
  total: number;
  upRatePct: number;
  totalCostUsd: number;
  costPerUpUsd: number | null;
}

export interface AnswerRatingsSummary {
  totalRated: number;
  up: number;
  down: number;
  upRatePct: number;
  totalCostUsd: number;
  costPerUpUsd: number | null;
  byModel: RatingBucketStats[];
  byComplexity: RatingBucketStats[];
  reasons: Record<string, number>;
}

function summarizeBuckets(items: AnswerRating[], keyFn: (r: AnswerRating) => string): RatingBucketStats[] {
  const map = new Map<string, { up: number; down: number; cost: number }>();
  for (const r of items) {
    if (!r.rating) continue;
    const k = keyFn(r);
    const cur = map.get(k) ?? { up: 0, down: 0, cost: 0 };
    if (r.rating === 'up') cur.up += 1;
    else cur.down += 1;
    cur.cost += r.costUsd ?? 0;
    map.set(k, cur);
  }
  return [...map.entries()]
    .map(([key, v]) => {
      const total = v.up + v.down;
      return {
        key,
        up: v.up,
        down: v.down,
        total,
        upRatePct: total > 0 ? Math.round((v.up / total) * 100) : 0,
        totalCostUsd: Number(v.cost.toFixed(6)),
        costPerUpUsd: v.up > 0 ? Number((v.cost / v.up).toFixed(6)) : null,
      };
    })
    .sort((a, b) => b.total - a.total || a.key.localeCompare(b.key));
}

export function summarizeAnswerRatings(ratings: AnswerRating[]): AnswerRatingsSummary {
  const rated = ratings.filter((r) => r.rating === 'up' || r.rating === 'down');
  const up = rated.filter((r) => r.rating === 'up').length;
  const down = rated.filter((r) => r.rating === 'down').length;
  const totalCostUsd = Number(rated.reduce((sum, r) => sum + (r.costUsd ?? 0), 0).toFixed(6));
  const reasons: Record<string, number> = {};
  for (const r of rated) {
    if (r.rating === 'down' && r.reason) {
      reasons[r.reason] = (reasons[r.reason] ?? 0) + 1;
    }
  }
  return {
    totalRated: rated.length,
    up,
    down,
    upRatePct: rated.length > 0 ? Math.round((up / rated.length) * 100) : 0,
    totalCostUsd,
    costPerUpUsd: up > 0 ? Number((totalCostUsd / up).toFixed(6)) : null,
    byModel: summarizeBuckets(rated, (r) => r.model || r.cli || 'unknown'),
    byComplexity: summarizeBuckets(rated, (r) => r.complexity || 'standard'),
    reasons,
  };
}
