/**
 * @fileoverview Single-owner OSS mode (AGPL-3.0).
 *
 * Multi-user teams, RBAC, and Host-only Cloud orchestration live in `conclavehub-pro/`.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { MAX_CONCURRENT_SESSIONS } from './map-limits.js';

/** Whether this edition has login accounts at all. Pro's copy of this file says true. */
export const ACCOUNTS_AVAILABLE: boolean = false;

export function isMultiUserMode(): boolean {
  return false;
}

export function isHostOnlyMode(): boolean {
  return false;
}

export function getUserSpacesDir(): string {
  return process.env.CONCLAVEHUB_USER_SPACES_DIR || join(homedir(), 'conclavehub-users');
}

export function userSpacePath(username: string, ...segments: string[]): string {
  return join(getUserSpacesDir(), username, ...segments);
}

export function userCasesDir(username: string): string {
  return join(getUserSpacesDir(), username, 'cases');
}

export function maxUsers(): number {
  return 1;
}

export function maxSessionsPerUser(): number {
  const n = Number(process.env.CONCLAVEHUB_MAX_SESSIONS_PER_USER);
  if (Number.isInteger(n) && n > 0) return n;
  return Math.max(1, Math.floor(MAX_CONCURRENT_SESSIONS / 2));
}
