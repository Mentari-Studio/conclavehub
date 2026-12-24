/**
 * @fileoverview Helpers that more than one group of case routes uses.
 */
import { getDataDir } from '../../../config/instance.js';
import { isAdmin, readJsonConfig, resolveCasesDir } from '../../route-helpers.js';
import { linkedCasesPath } from '../../linked-cases-writer.js';
import { ApiErrorCode, type ApiResponse, type AuthUser, createErrorResponse } from '../../../types.js';
import { isMultiUserMode } from '../../../config/multiuser.js';
import { join } from 'node:path';
import { type FastifyRequest } from 'fastify';
import { type ConfigPort, type EventPort, type SessionPort, type TabLayoutPort } from '../../ports/index.js';

/** What the case routes need from the server. */
export type CaseRouteContext = EventPort & ConfigPort & SessionPort & TabLayoutPort;

export const CONCLAVEHUB_CONFIG_DIR = getDataDir();

/**
 * Read and parse linked-cases.json, returning empty object on missing/invalid file. For reads only:
 * every write goes through `mutateLinkedCases()`, which re-reads the file inside its own critical
 * section and refuses one that does not parse.
 */
export async function readLinkedCases(): Promise<Record<string, string>> {
  return readJsonConfig<Record<string, string>>(linkedCasesPath(), 'linked cases', {});
}

/** A conflict thrown from inside a `mutateLinkedCases()` callback: answered 409, nothing written. */
export function linkedConflict(message: string): Error {
  return Object.assign(new Error(message), { conflict: true });
}

export const isLinkedConflict = (err: unknown): boolean => (err as { conflict?: boolean }).conflict === true;

/**
 * Resolve a case name to its directory path, checking linked cases first, then the
 * user's case space (per-user in multi-user mode, the shared CASES_DIR otherwise).
 */
export async function resolveCasePath(name: string, user?: AuthUser): Promise<string> {
  const linkedCases = await readLinkedCases();
  // Linked cases carry no owner (legacy/admin-only registry): a non-admin must not
  // resolve arbitrary linked paths by name in multi-user mode (path-escape guard).
  if (linkedCases[name] && (!isMultiUserMode() || user?.role === 'admin')) return linkedCases[name];
  return join(resolveCasesDir(user), name);
}

// Hosts are machine-level resources: only admins may define them in multi-user mode.
export const adminOnly = (req: FastifyRequest, reply: { code: (n: number) => unknown }): ApiResponse<never> | null =>
  isAdmin(req) ? null : (reply.code(403), createErrorResponse(ApiErrorCode.FORBIDDEN, 'Admin only in multi-user mode'));
