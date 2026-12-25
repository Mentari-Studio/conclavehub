/**
 * @fileoverview The skills the user installed in their own CLIs. Agents never see these by themselves
 * (agent-home.ts); the user picks one here and it is imported like any other: scanned, and a draft until approved.
 */
import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { AgentStoreError } from './agent-store.js';
import { parseSkill, SUPPORT_FILE_PATTERN } from './skill-store.js';

const FOLDERS = [
  '.claude/skills',
  '.agents/skills',
  '.codex/skills',
  '.gemini/config/skills',
  '.config/opencode/skill',
];
const SUPPORT_DIRS = ['references', 'scripts'];

export interface OwnSkill {
  name: string;
  description: string;
}

async function scan(home: string): Promise<Map<string, OwnSkill & { dir: string; raw: string }>> {
  const found = new Map<string, OwnSkill & { dir: string; raw: string }>();
  for (const folder of FOLDERS) {
    for (const entry of await fs.readdir(join(home, folder)).catch(() => [] as string[])) {
      const dir = join(home, folder, entry);
      const raw = await fs.readFile(join(dir, 'SKILL.md'), 'utf-8').catch(() => undefined);
      if (raw === undefined) continue;
      const { meta } = parseSkill(raw, '');
      if (meta.name && !found.has(meta.name))
        found.set(meta.name, { name: meta.name, description: meta.description, dir, raw });
    }
  }
  return found;
}

export async function listOwnSkills(home = homedir()): Promise<OwnSkill[]> {
  const all = [...(await scan(home)).values()].map(({ name, description }) => ({ name, description }));
  return all.sort((a, b) => a.name.localeCompare(b.name));
}

/** The files `importSkill` takes. `name` is only looked up in the list, never used as a path. */
export async function readOwnSkill(
  name: string,
  home = homedir()
): Promise<{ files: Record<string, string>; leftOut: number }> {
  const skill = (await scan(home)).get(name);
  if (!skill) throw new AgentStoreError(`Skill "${name}" is not installed on this computer`, 'not_found');
  const files: Record<string, string> = { 'SKILL.md': skill.raw };
  const all = await fs.readdir(skill.dir, { recursive: true, withFileTypes: true });
  for (const sub of SUPPORT_DIRS) {
    for (const f of await fs.readdir(join(skill.dir, sub)).catch(() => [] as string[])) {
      const rel = `${sub}/${f}`;
      if (SUPPORT_FILE_PATTERN.test(rel)) files[rel] = await fs.readFile(join(skill.dir, rel), 'utf-8');
    }
  }
  return { files, leftOut: all.filter((e) => e.isFile()).length - Object.keys(files).length };
}
