/**
 * @fileoverview The ConclaveHub skill and the session preamble for agents.
 */
import { dirname, join } from 'node:path';
import { PACKAGE_ROOT } from '../package-root.js';
import { lstat, mkdir, readdir, readFile, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { type AgentSkillDir, type CliCapabilities } from '../config/cli-registry/types.js';
import { withSettingsLock } from './settings-file.js';

// ─── Agent skill injection ───────────────────────────────────────────────────

/**
 * Version-agnostic ownership prefix for the injected agent skill, same pattern as
 * `BACKGROUND_WAKE_MARKER_PREFIX`: ownership is decided on the prefix so a wording
 * change in the full marker cannot disown every previously injected copy.
 */
const AGENT_SKILL_MARKER_PREFIX = '<!-- conclavehub-managed-agent-skill';

/**
 * Marker appended to the injected SKILL.md. Its presence is what makes a copy OURS:
 * install/refresh/remove all refuse to touch a `skills/conclavehub` whose SKILL.md lacks
 * it, so a user's hand-authored or hand-edited-and-de-marked skill is never clobbered.
 */
const AGENT_SKILL_MARKER = `${AGENT_SKILL_MARKER_PREFIX}: installed by ConclaveHub; edits are overwritten while the agent-skill setting is on -->`;

/**
 * Packaged source of the skill: `skills/conclavehub/` at the package root.
 */
function agentSkillSourceDir(): string {
  return join(PACKAGE_ROOT, 'skills', 'conclavehub');
}

interface AgentSkillFile {
  /** Path relative to the target skill dir (e.g. `reference/endpoints.md`). */
  relPath: string;
  content: string;
}

/**
 * Read the packaged skill: SKILL.md (marker appended) plus every markdown file
 * under `reference/`. Enumerated from disk rather than a hardcoded manifest so a
 * new reference file ships without touching this module.
 */
async function readAgentSkillSource(): Promise<AgentSkillFile[]> {
  const src = agentSkillSourceDir();
  const skillMd = await readFile(join(src, 'SKILL.md'), 'utf-8');
  const files: AgentSkillFile[] = [{ relPath: 'SKILL.md', content: `${skillMd.trimEnd()}\n\n${AGENT_SKILL_MARKER}\n` }];
  let referenceNames: string[] = [];
  try {
    referenceNames = (await readdir(join(src, 'reference'))).filter((name) => name.endsWith('.md')).sort();
  } catch {
    // no reference dir in the source; SKILL.md alone is still a valid skill
  }
  for (const name of referenceNames) {
    files.push({ relPath: join('reference', name), content: await readFile(join(src, 'reference', name), 'utf-8') });
  }
  return files;
}

/**
 * Publish one skill file with a temp + rename, never a bare overwrite.
 *
 * Claude Code reads SKILL.md whole when it loads the skill, so an in-place rewrite of
 * the file (20KB+, several write() syscalls) lets a load that lands mid-write see a
 * TRUNCATED skill. rename() swaps the finished file in one step, so a
 * reader sees either the old copy or the new one. The pid+random temp name matters
 * because `conclavehub skill install` writes these same paths from a DIFFERENT process than
 * the server, where the in-process lock cannot help: a shared temp name would let the
 * two tear each other's payload (same reasoning as user-store.ts).
 */
export async function writeSkillFileAtomic(target: string, content: string): Promise<void> {
  // `.tmp` last, so a leftover temp is never picked up as a `.md` skill file.
  const tmpPath = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmpPath, content);
    await rename(tmpPath, target);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

export async function isSymlink(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Whether a folder INSIDE the copy that holds skill files (today only `reference/`) is a
 * symlink. The checks on the copy and its parent stop at the copy itself, and a write or
 * unlink of `reference/<name>.md` follows a linked `reference/` wherever it points:
 * measured, `reference -> <elsewhere>` made install overwrite a `history.md` there and
 * uninstall delete it. A cloned repository can commit that link, and a Docker case's
 * container can plant it in the bind-mounted workspace that the host injects into, so
 * both are refused like a linked copy. Checked once before the first write or unlink; a
 * link swapped in after the check (a race against the container) is not covered.
 */
async function agentSkillSubdirIsSymlink(skillDir: string, files: AgentSkillFile[]): Promise<boolean> {
  const subdirs = new Set<string>(['reference']);
  for (const file of files) {
    // Every folder on the way to the file, outermost first: `a/b/x.md` checks `a`, then `a/b`.
    const parts = dirname(file.relPath)
      .split(/[\\/]/)
      .filter((part) => part !== '' && part !== '.');
    for (let i = 1; i <= parts.length; i++) subdirs.add(join(...parts.slice(0, i)));
  }
  for (const subdir of subdirs) {
    if (await isSymlink(join(skillDir, subdir))) return true;
  }
  return false;
}

/**
 * The ignore file every ConclaveHub-managed skill copy carries, and what it holds: `*`
 * matches everything in the copy's own folder (the ignore file included), so a user's
 * repository never lists `.claude/skills/conclavehub/` (or `.agents/skills/conclavehub/`) as
 * untracked, without ConclaveHub touching the repository's own `.gitignore` or
 * `info/exclude`. Same idea as the prompt-uploads folder (`ensureUploadDir`).
 *
 * Deliberately NOT part of `readAgentSkillSource()`: it is written once with O_EXCL and
 * never compared or rewritten, so a file the user put there (or edited) is theirs.
 *
 * Measured against Claude Code 2.1.319, whose skill discovery runs `git check-ignore`
 * only on directories at or above `.claude/skills` (the nested-skills walk), never on a
 * skill folder or its SKILL.md: a `*` inside `conclavehub/` ignores the folder's CONTENTS,
 * not the folder, so the skill still loads. Codex 0.162 does no gitignore check on skills.
 */
const AGENT_SKILL_GITIGNORE = '.gitignore';

const AGENT_SKILL_GITIGNORE_CONTENT = '*\n';

/**
 * Write the copy's `.gitignore` if none is there. Returns whether it wrote one.
 * 'wx' (O_CREAT|O_EXCL) never replaces an existing file and refuses a symlink at the
 * name. A create that succeeded before the write failed (ENOSPC) would leave an empty
 * file that reads as the user's next time, so it is taken back; that cleanup's own
 * failure must not replace the cause.
 */
async function ensureAgentSkillGitignore(skillDir: string): Promise<boolean> {
  const ignoreFile = join(skillDir, AGENT_SKILL_GITIGNORE);
  try {
    await writeFile(ignoreFile, AGENT_SKILL_GITIGNORE_CONTENT, { flag: 'wx' });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    await unlink(ignoreFile).catch(() => {});
    throw err;
  }
}

/**
 * Remove the copy's `.gitignore` only when it is the LAST thing in the folder and holds
 * exactly what ConclaveHub writes. Anything else in the folder (a user's own notes) keeps
 * the ignore file, so those files stay out of `git status` as they were, and a
 * `.gitignore` with other content is the user's.
 */
async function removeAgentSkillGitignoreIfLast(skillDir: string): Promise<void> {
  const ignoreFile = join(skillDir, AGENT_SKILL_GITIGNORE);
  try {
    const entries = await readdir(skillDir);
    if (entries.length !== 1 || entries[0] !== AGENT_SKILL_GITIGNORE) return;
    if (!(await lstat(ignoreFile)).isFile()) return;
    if ((await readFile(ignoreFile, 'utf-8')) !== AGENT_SKILL_GITIGNORE_CONTENT) return;
    await unlink(ignoreFile);
  } catch {
    // best-effort: a folder that stays behind holds only an ignore file
  }
}

/** What an install/remove actually did, so callers (CLI, logs) can say so. */
export type AgentSkillApplyResult =
  | 'installed' // fresh copy written
  | 'refreshed' // our copy was stale and got rewritten
  | 'unchanged' // our copy already matches the packaged source
  | 'removed' // our copy deleted
  | 'absent' // nothing there to remove
  | 'foreign' // a copy exists but is not ours; left untouched
  | 'symlink'; // the skill dir, its parent or a folder inside it is a symlink; left untouched

// the skill dir, its parent or a folder inside it is a symlink; left untouched

/**
 * Install or refresh the ConclaveHub agent skill into `skillDir` (a `.../conclavehub`
 * directory, e.g. `<case>/.claude/skills/conclavehub`, `~/.claude/skills/conclavehub` or
 * `<case>/.agents/skills/conclavehub`).
 *
 * Refuses these shapes rather than writing through them:
 * - a SYMLINK at the skill dir or its `skills/` parent: this repo's own dogfooding
 *   layout (`.claude/skills/conclavehub -> ../../skills/conclavehub`) would otherwise have
 *   the injector overwrite the repo source through the link;
 * - a SYMLINK at a folder inside the copy (`reference/`), which would carry the skill's
 *   files to wherever it points (`agentSkillSubdirIsSymlink`);
 * - a FOREIGN copy (SKILL.md present without our marker): that is the user's own
 *   skill, and per the statusLine rule we never clobber what we did not write.
 *
 * Idempotent and cheap: unchanged files are not rewritten, so calling on every
 * session create causes no mtime churn.
 *
 * The copy ignores itself in git: a `.gitignore` of `*` is written FIRST, before any
 * skill file, so a `git status` that runs mid-install never lists the folder either
 * (`ensureAgentSkillGitignore`). It is written once and never rewritten; a copy made
 * before this existed gains it on its next install or refresh, which then reports
 * 'refreshed'.
 *
 * Serialized on the skill dir through the same lock the settings writers use: two
 * sessions created at once in one repo both inject this skill, and interleaving their
 * ownership read with the other's write reports a bogus result (an 'unchanged' for a
 * copy the other writer had not finished). Writes go out via temp + rename, which is
 * what protects a concurrent skill LOAD, in this process or the CLI's.
 */
export async function installAgentSkillInto(skillDir: string): Promise<AgentSkillApplyResult> {
  return withSettingsLock(skillDir, async () => {
    if ((await isSymlink(dirname(skillDir))) || (await isSymlink(skillDir))) return 'symlink';

    let existing: string | null = null;
    try {
      existing = await readFile(join(skillDir, 'SKILL.md'), 'utf-8');
    } catch {
      // absent: fresh install
    }
    if (existing !== null && !existing.includes(AGENT_SKILL_MARKER_PREFIX)) return 'foreign';

    const files = await readAgentSkillSource();
    if (await agentSkillSubdirIsSymlink(skillDir, files)) return 'symlink';
    await mkdir(skillDir, { recursive: true });
    let changed = await ensureAgentSkillGitignore(skillDir);
    for (const file of files) {
      const target = join(skillDir, file.relPath);
      let current: string | null = null;
      try {
        current = await readFile(target, 'utf-8');
      } catch {
        // missing: will be written
      }
      if (current === file.content) continue;
      await mkdir(dirname(target), { recursive: true });
      await writeSkillFileAtomic(target, file.content);
      changed = true;
    }
    if (!changed) return 'unchanged';
    return existing === null ? 'installed' : 'refreshed';
  });
}

/**
 * Seed a session's agent preamble file (`$XDG_CACHE_HOME/conclavehub-agent-<id>.sh`,
 * default `~/.cache/`) from the packaged `skills/conclavehub/preamble.sh`, so the agent
 * skill's §0 bootstrap collapses to a two-line loader instead of a ~150-line block the
 * model has to type out (measured live: that paste alone cost a spawn run ~47 s of
 * generation time). The path formula must match the skill's
 * `${XDG_CACHE_HOME:-$HOME/.cache}` exactly; sessions inherit the server's env, so
 * reading the server's own XDG_CACHE_HOME keeps the two in agreement (`||` mirrors the
 * shell's `:-`, treating empty as unset). Callers gate to LOCAL sessions whose CLI gets
 * the skill (`agentSkillDir()` non-null, any CLI: the preamble is bash + curl + jq, nothing
 * claude-specific; a remote or in-container HOME is not this filesystem) and treat it as
 * best-effort: the skill's §0 fallback block self-heals a missing or stale file. Codex
 * caveat: a local codex started without `--no-daemon` (older than 0.162, or its version
 * probe failed) can run tool commands in a shared app-server daemon whose
 * `CONCLAVEHUB_SESSION_ID` is the starting session's, so its loader looks for that session's
 * file and its self id is wrong; the skill tells the agent how to notice.
 */
export async function seedAgentSessionPreamble(sessionId: string): Promise<void> {
  const content = await readFile(join(agentSkillSourceDir(), 'preamble.sh'), 'utf-8');
  await mkdir(agentPreambleCacheDir(), { recursive: true });
  await writeFile(agentPreamblePath(sessionId), content, { mode: 0o600 });
}

/** Where the preamble caches live. One formula, shared by seed / remove / prune. */
function agentPreambleCacheDir(): string {
  return process.env.XDG_CACHE_HOME || join(homedir(), '.cache');
}

/** `conclavehub-agent-<sessionId>.sh` in that directory. */
function agentPreamblePath(sessionId: string): string {
  return join(agentPreambleCacheDir(), `conclavehub-agent-${sessionId}.sh`);
}

/** Matches exactly what seedAgentSessionPreamble writes, and nothing else in ~/.cache. */
const AGENT_PREAMBLE_FILE_PATTERN = /^conclavehub-agent-(.+)\.sh$/;

/** How long a preamble cache with no live session behind it is kept before the sweep takes it. */
export const AGENT_PREAMBLE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Drop one session's preamble cache. Called when a session is deleted, which is the
 * precise counterpart to seeding it at create: one file per claude session was being
 * written and nothing ever removed them (236 leftovers measured on a working machine,
 * the oldest three weeks old). Best-effort — a file that will not delete is litter,
 * never a reason to fail a teardown.
 */
export async function removeAgentSessionPreamble(sessionId: string): Promise<void> {
  await unlink(agentPreamblePath(sessionId)).catch(() => {});
}

/**
 * Sweep preamble caches left by sessions that are gone: the delete path above covers
 * an orderly teardown, and this covers everything else (a crash, a killed server, a
 * session deleted by an older build, another instance's leftovers).
 *
 * ⚠️ Two guards, and both matter: a file whose session is in `keepSessionIds` is never
 * touched however old it is, and everything else needs `maxAgeMs` of age on top. A live
 * session's cache is load-bearing — remove it and the skill's two-line loader fails its
 * version check mid-run — and the age floor is what keeps a session belonging to
 * ANOTHER instance (whose ids this process cannot see) out of the blast radius. Losing
 * one is degradation rather than breakage: the §0 fallback block rewrites it.
 *
 * Returns how many it removed. Best-effort throughout; a missing cache dir is 0.
 */
export async function pruneAgentSessionPreambles(
  keepSessionIds: Iterable<string>,
  maxAgeMs: number = AGENT_PREAMBLE_MAX_AGE_MS
): Promise<number> {
  const cacheDir = agentPreambleCacheDir();
  const keep = new Set(keepSessionIds);
  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;

  let entries: string[];
  try {
    entries = await readdir(cacheDir);
  } catch {
    return 0;
  }

  for (const entry of entries) {
    const sessionId = AGENT_PREAMBLE_FILE_PATTERN.exec(entry)?.[1];
    if (!sessionId || keep.has(sessionId)) continue;
    const path = join(cacheDir, entry);
    try {
      if ((await lstat(path)).mtimeMs > cutoff) continue;
      await unlink(path);
      removed++;
    } catch {
      /* best-effort — a vanished or unreadable file is not our problem */
    }
  }
  return removed;
}

/**
 * Refresh the USER-LEVEL skill copy (`~/.claude/skills/conclavehub`) IF one exists and is
 * ConclaveHub-managed. `conclavehub skill install` (no `--case`) writes that copy once, and
 * unlike per-case copies (re-installed on every session create) nothing ever refreshed
 * it, so it stayed at whatever version installed it. That matters because Claude Code
 * loads the USER-LEVEL copy over a case's fresh one when both carry the name `conclavehub`:
 * observed live 2026-08-14, an Aug 9 user copy (pre fast-path, pre lineage header)
 * shadowed the current per-case injections, so every agent-driven spawn ran the old
 * recipes, spawned workers serially, and lost their lineage arcs.
 *
 * Refresh-ONLY: an absent copy is not installed (the user never asked for a global
 * copy), and foreign/symlink copies are refused by installAgentSkillInto itself.
 */
export async function refreshUserAgentSkill(): Promise<AgentSkillApplyResult | 'absent'> {
  const skillDir = join(homedir(), '.claude', 'skills', 'conclavehub');
  try {
    const existing = await readFile(join(skillDir, 'SKILL.md'), 'utf-8');
    if (!existing.includes(AGENT_SKILL_MARKER_PREFIX)) return 'foreign';
  } catch {
    return 'absent';
  }
  return installAgentSkillInto(skillDir);
}

/**
 * Remove a ConclaveHub-managed skill copy from `skillDir`. Same ownership and symlink
 * refusals as the install path. Deletes only files the packaged source would have
 * written (never `rm -rf`, so a user's extra files in the directory survive), then
 * the copy's own `.gitignore` when nothing else is left beside it, then prunes the
 * directories bottom-up if they emptied.
 *
 * Shares the install path's per-dir lock so an uninstall can't run between an install's
 * ownership read and its writes, which would leave half the skill back on disk.
 */
export async function removeAgentSkillFrom(skillDir: string): Promise<AgentSkillApplyResult> {
  return withSettingsLock(skillDir, async () => {
    if ((await isSymlink(dirname(skillDir))) || (await isSymlink(skillDir))) return 'symlink';

    let existing: string | null = null;
    try {
      existing = await readFile(join(skillDir, 'SKILL.md'), 'utf-8');
    } catch {
      return 'absent';
    }
    if (!existing.includes(AGENT_SKILL_MARKER_PREFIX)) return 'foreign';

    // Manifest-based, with SKILL.md as the fallback when the packaged source is
    // unreadable: removal must still work on an install whose skills/ dir went missing.
    const files = await readAgentSkillSource().catch((): AgentSkillFile[] => [{ relPath: 'SKILL.md', content: '' }]);
    // An unlink through a linked `reference/` deletes files wherever it points.
    if (await agentSkillSubdirIsSymlink(skillDir, files)) return 'symlink';
    for (const file of files) {
      await unlink(join(skillDir, file.relPath)).catch(() => {});
    }
    await rmdir(join(skillDir, 'reference')).catch(() => {}); // fails when non-empty, fine
    await removeAgentSkillGitignoreIfLast(skillDir);
    await rmdir(skillDir).catch(() => {});
    await rmdir(dirname(skillDir)).catch(() => {}); // prune `.claude/skills` (or the CLI's own dir) if now empty
    return 'removed';
  });
}

/**
 * Claude Code's project skills directory, and the meaning `agentSkillInjection: true`
 * had before `capabilities.agentSkillDir` existed.
 */
export const CLAUDE_AGENT_SKILL_DIR: AgentSkillDir = '.claude/skills';

/**
 * The workspace-relative skills directory this CLI scans, i.e. where its sessions get
 * the skill, or `null` when they get none. Pure registry data, so no call site
 * branches on a CLI id.
 */
export function agentSkillDir(
  capabilities: Pick<CliCapabilities, 'agentSkillInjection' | 'agentSkillDir'> | undefined
): AgentSkillDir | null {
  if (!capabilities?.agentSkillInjection) return null;
  return capabilities.agentSkillDir ?? CLAUDE_AGENT_SKILL_DIR;
}

/** `<casePath>/<dir>/conclavehub`, the directory the skill's SKILL.md lives in. */
export function agentSkillDirFor(casePath: string, dir: AgentSkillDir): string {
  return join(casePath, dir, 'conclavehub');
}

/**
 * Add or remove the ConclaveHub agent skill in `<case>/<dir>/conclavehub`, where `dir` is the
 * skills directory the session's CLI scans (default: Claude Code's `.claude/skills`;
 * callers resolve it with `agentSkillDir()`), mirroring `applyStatusLineConfig`'s
 * shape. Gated by the synced `agentSkillEnabled` app setting: default ON since 1.50.0
 * (an absent key is on, only an explicit false is off; `getAgentSkillEnabled()` in
 * server.ts), which is safe for a user's repository because the copy ignores itself
 * in git (`ensureAgentSkillGitignore`).
 *
 * Call-site policy is ADD-ONLY on session create (callers pass `enabled: true` or
 * skip the call), for the statusLine reason: sessions in a repo share one workspace,
 * so a single create while the setting is off must not yank the skill out from
 * under other live sessions.
 *
 * ⚠️ Consequence: turning `agentSkillEnabled` OFF sweeps nothing. There is deliberately
 * no server-side toggle-off sweep (it would have to walk every case, including ones
 * with live sessions, and would hit exactly the shared-workspace hazard above), so
 * already-injected copies stay on disk until removed per case with
 * `conclavehub skill uninstall --case <name>`, which removes the ConclaveHub-managed copy from
 * every skills directory the registry could have written. The `enabled: false` branch
 * here backs that CLI and the tests; it has no server call site. Keep the README's
 * Agent Skill note in sync if this ever changes.
 */
export async function applyAgentSkill(
  casePath: string,
  enabled: boolean,
  dir: AgentSkillDir = CLAUDE_AGENT_SKILL_DIR
): Promise<AgentSkillApplyResult> {
  const skillDir = agentSkillDirFor(casePath, dir);
  return enabled ? installAgentSkillInto(skillDir) : removeAgentSkillFrom(skillDir);
}
