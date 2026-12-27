/**
 * @fileoverview Structured blocking human decision gates (`ask_user`, Orca-style).
 *
 * When a worker or chat agent hits an ambiguous choice or risky decision, it calls `ask_user`
 * instead of guessing or burning tokens. The gate stores a pending decision, notifies the UI /
 * Android / messaging channels, and resolves cleanly once a human answers or dismisses it.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { getDataDir } from '../config/instance.js';
import { AgentStoreError, serialized, writeFileAtomic } from './agent-store.js';

export type DecisionStatus = 'pending' | 'answered' | 'dismissed';
export type DecisionScope = 'technical' | 'product' | 'destructive';
export type DecisionApprover = 'lead' | 'human';

export interface DecisionItem {
  id: string;
  sessionId: string;
  agentId?: string;
  agentName: string;
  workspaceId?: string;
  channel?: string;
  thread?: string;
  question: string;
  options: string[];
  scope: DecisionScope;
  approver: DecisionApprover;
  leadAgentId?: string;
  escalationReason?: string;
  status: DecisionStatus;
  answer?: string;
  answeredBy?: string;
  createdAt: number;
  answeredAt?: number;
}

const STORE_FILE = 'decisions.json';
const MAX_ITEMS = 200;

function storePath(): string {
  return join(getDataDir(), STORE_FILE);
}

async function readStore(): Promise<DecisionItem[]> {
  try {
    const raw = await fs.readFile(storePath(), 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as DecisionItem[]) : [];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

async function writeStore(items: DecisionItem[]): Promise<void> {
  await fs.mkdir(getDataDir(), { recursive: true });
  await writeFileAtomic(storePath(), JSON.stringify(items.slice(0, MAX_ITEMS), null, 2));
}

/** Question id -> when its agent last looked for the answer (`ask_user` looks every 1.5 seconds, 10 minutes at most). */
const asking = new Map<string, number>();
export function noteAsking(d: DecisionItem): void {
  if (d.status === 'pending') asking.set(d.id, Date.now());
  else asking.delete(d.id);
}
/** Its agent still stands still for the answer; else the answer must go to it as a message. */
export const stillAsking = (id: string): boolean => Date.now() - (asking.get(id) ?? 0) < 10_000;

export async function listDecisions(filter?: {
  status?: DecisionStatus;
  workspaceId?: string;
  approver?: DecisionApprover;
  leadAgentId?: string;
}): Promise<DecisionItem[]> {
  const all = await readStore();
  return all.filter((item) => {
    const effApprover: DecisionApprover = item.approver ?? 'human';
    if (filter?.status && item.status !== filter.status) return false;
    if (filter?.workspaceId && item.workspaceId !== filter.workspaceId) return false;
    if (filter?.approver && effApprover !== filter.approver) return false;
    if (filter?.leadAgentId && item.leadAgentId !== filter.leadAgentId) return false;
    return true;
  });
}

export async function getDecision(id: string): Promise<DecisionItem | undefined> {
  return (await readStore()).find((d) => d.id === id);
}

export async function createDecision(input: {
  sessionId: string;
  agentId?: string;
  agentName: string;
  workspaceId?: string;
  channel?: string;
  thread?: string;
  question: string;
  options?: string[];
  scope?: DecisionScope;
  approver?: DecisionApprover;
  leadAgentId?: string;
}): Promise<DecisionItem> {
  const question = input.question.trim().slice(0, 2000);
  if (!question) throw new AgentStoreError('Question cannot be empty', 'invalid');
  const options = (input.options ?? [])
    .map((o) => o.trim().slice(0, 200))
    .filter(Boolean)
    .slice(0, 8);
  const scope: DecisionScope = input.scope ?? 'product';
  const approver: DecisionApprover = input.approver ?? 'human';
  return serialized(async () => {
    const items = await readStore();
    const item: DecisionItem = {
      id: `dec-${randomUUID().slice(0, 12)}`,
      sessionId: input.sessionId,
      ...(input.agentId ? { agentId: input.agentId } : {}),
      agentName: input.agentName.trim().slice(0, 80) || 'Agent',
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      ...(input.channel ? { channel: input.channel } : {}),
      ...(input.thread ? { thread: input.thread } : {}),
      question,
      options,
      scope,
      approver,
      ...(input.leadAgentId ? { leadAgentId: input.leadAgentId } : {}),
      status: 'pending',
      createdAt: Date.now(),
    };
    await writeStore([item, ...items]);
    return item;
  });
}

/** Escalate a Lead-assigned pending decision up to the human user. */
export async function escalateDecision(id: string, reason?: string): Promise<DecisionItem> {
  return serialized(async () => {
    const items = await readStore();
    const idx = items.findIndex((d) => d.id === id);
    if (idx < 0) throw new AgentStoreError(`Decision "${id}" not found`, 'not_found');
    if (items[idx].status !== 'pending')
      throw new AgentStoreError(`Decision "${id}" already ${items[idx].status}`, 'conflict');
    const updated: DecisionItem = {
      ...items[idx],
      approver: 'human',
      ...(reason?.trim() ? { escalationReason: reason.trim().slice(0, 600) } : {}),
    };
    items[idx] = updated;
    await writeStore(items);
    return updated;
  });
}

export async function answerDecision(id: string, answer: string, answeredBy = 'human'): Promise<DecisionItem> {
  const trimmed = answer.trim().slice(0, 4000);
  if (!trimmed) throw new AgentStoreError('Answer cannot be empty', 'invalid');
  return serialized(async () => {
    const items = await readStore();
    const idx = items.findIndex((d) => d.id === id);
    if (idx < 0) throw new AgentStoreError(`Decision "${id}" not found`, 'not_found');
    if (items[idx].status !== 'pending')
      throw new AgentStoreError(`Decision "${id}" already ${items[idx].status}`, 'conflict');
    const updated: DecisionItem = {
      ...items[idx],
      status: 'answered',
      answer: trimmed,
      answeredBy,
      answeredAt: Date.now(),
    };
    items[idx] = updated;
    await writeStore(items);
    return updated;
  });
}

export async function dismissDecision(id: string): Promise<DecisionItem> {
  return serialized(async () => {
    const items = await readStore();
    const idx = items.findIndex((d) => d.id === id);
    if (idx < 0) throw new AgentStoreError(`Decision "${id}" not found`, 'not_found');
    const updated: DecisionItem = { ...items[idx], status: 'dismissed', answeredAt: Date.now() };
    items[idx] = updated;
    await writeStore(items);
    return updated;
  });
}
