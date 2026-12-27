/** @fileoverview Worktrees of ended tasks that hold nothing any more: nothing uncommitted, nothing the project lacks. */
import { access } from 'node:fs/promises';
import { resolveCasePath } from '../web/routes/case-routes.js';
import { gitSpawnAllowed } from '../utils/git-availability.js';
import { listTasks, TERMINAL, type Task } from './task-store.js';
import { gitAsServer } from './verify-gate.js';

const AFTER_MS = 60 * 60_000;

/** What git ignores can still be somebody's work (a database, an .env); not installed packages and ConclaveHub's own files. */
const nothingLeft = (status: string) =>
  status
    .split('\n')
    .every((l) => !l || /^!! ((\S+\/)?node_modules|\.(opencode|claude|agents|codex|gemini))\/$/.test(l));

/** `inUse`: a session still has this folder open. */
export async function emptyLeftovers(inUse: (path: string) => boolean, now = Date.now()): Promise<Task[]> {
  if (!gitSpawnAllowed()) return [];
  const out: Task[] = [];
  for (const t of await listTasks()) {
    const path = t.worktreePath;
    if (!path || !t.caseName || !TERMINAL.has(t.state) || (t.endedAt ?? t.updatedAt) > now - AFTER_MS) continue;
    if (
      inUse(path) ||
      !(await access(path).then(
        () => true,
        () => false
      ))
    )
      continue;
    try {
      const main = await gitAsServer(await resolveCasePath(t.caseName), 'rev-parse', 'HEAD');
      if (!nothingLeft(await gitAsServer(path, 'status', '--porcelain', '--ignored'))) continue;
      // Throws when the project does not have its last commit.
      await gitAsServer(path, 'merge-base', '--is-ancestor', 'HEAD', main);
      out.push(t);
    } catch {
      /* unmerged work, or no repository: it stays */
    }
  }
  return out;
}
