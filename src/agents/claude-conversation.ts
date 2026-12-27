/** @fileoverview Is a Claude Code conversation still on disk, so a new session can go on with it? */
import fs from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

/** Only Claude Code writes these files, so the id of another CLI's session is never found. Under 4 KB nothing was said yet. */
export async function hasConversation(id: string): Promise<boolean> {
  if (!/^[a-f0-9-]+$/.test(id)) return false;
  const projects = join(process.env.HOME || homedir() || tmpdir(), '.claude', 'projects');
  for (const dir of await fs.readdir(projects).catch(() => [] as string[])) {
    const file = await fs.stat(join(projects, dir, `${id}.jsonl`)).catch(() => undefined);
    if (file && file.size > 4000) return true;
  }
  return false;
}
