/**
 * @fileoverview The saved Docker hosts and Docker cases.
 */
import { join } from 'node:path';
import { existsSync, mkdirSync } from 'node:fs';
import { type DockerCase, type DockerHost } from '../types.js';
import { dockerContainerName } from './naming.js';
import fs from 'node:fs/promises';

const DOCKER_HOSTS_FILE = 'docker-hosts.json';

const DOCKER_CASES_FILE = 'docker-cases.json';

// ========== Storage (mirror of remote-hosts.ts) ==========

export function dockerHostsPath(configDir: string): string {
  return join(configDir, DOCKER_HOSTS_FILE);
}

export function dockerCasesPath(configDir: string): string {
  return join(configDir, DOCKER_CASES_FILE);
}

async function readJsonArray<T>(path: string): Promise<T[]> {
  try {
    const raw = await fs.readFile(path, 'utf-8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

async function writeJsonArray<T>(configDir: string, path: string, value: T[]): Promise<void> {
  if (!existsSync(configDir)) mkdirSync(configDir, { recursive: true });
  await fs.writeFile(path, JSON.stringify(value, null, 2));
}

export async function readDockerHosts(configDir: string): Promise<DockerHost[]> {
  return readJsonArray<DockerHost>(dockerHostsPath(configDir));
}

export async function writeDockerHosts(configDir: string, hosts: DockerHost[]): Promise<void> {
  await writeJsonArray(configDir, dockerHostsPath(configDir), hosts);
}

export async function readDockerCases(configDir: string): Promise<DockerCase[]> {
  return readJsonArray<DockerCase>(dockerCasesPath(configDir));
}

/**
 * The Docker cases for a caller that must fail CLOSED (the git fetch paths): a missing file is no cases,
 * but a file that cannot be read, does not parse or is not an array rejects, where {@link readDockerCases}
 * reads all of those as `[]`. The writer truncates and rewrites the file in place, so a read can land on an
 * empty or half-written file, and to a caller deciding where git may run that must never look like "no
 * Docker workspaces". The parser's own message is not repeated (V8 quotes the text around the fault).
 */
export async function readDockerCasesOrThrow(configDir: string): Promise<DockerCase[]> {
  const path = dockerCasesPath(configDir);
  let raw: string;
  try {
    raw = await fs.readFile(path, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  if (!Array.isArray(parsed)) throw new Error(`${path} is not a valid JSON array`);
  return parsed as DockerCase[];
}

export async function writeDockerCases(configDir: string, cases: DockerCase[]): Promise<void> {
  await writeJsonArray(configDir, dockerCasesPath(configDir), cases);
}

/**
 * Persist the case's last Claude conversation id (the `--resume` seed for the
 * container-recreated relaunch, docs/docker-cases-plan.md two-layer durability).
 * Keyed by container name so callers that only hold a SessionDocker can update it.
 * No-op when the id is unchanged or the case is gone.
 */
export async function persistDockerCaseClaudeSessionId(
  configDir: string,
  containerName: string,
  claudeSessionId: string
): Promise<void> {
  const cases = await readDockerCases(configDir);
  const idx = cases.findIndex((c) => (c.container ?? dockerContainerName(c.name)) === containerName);
  if (idx === -1 || cases[idx].lastClaudeSessionId === claudeSessionId) return;
  cases[idx] = { ...cases[idx], lastClaudeSessionId: claudeSessionId };
  await writeDockerCases(configDir, cases);
}
