/**
 * @fileoverview Which sign-ins and settings of this computer a container gets.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { dataPath } from '../config/instance.js';
import { CONTAINER_HOME } from './naming.js';
import { type DockerMount } from './create-command.js';
import { IS_TEST_MODE } from '../docker-hosts.js';

// ========== Credential mount resolution (IO) ==========

/** Container Claude config dir (created gid-0 writable in the image). */
export const CONTAINER_CLAUDE_DIR = `${CONTAINER_HOME}/.claude`;

/** In-container path of the seeded (writable) `~/.claude.json`. */
export const CLAUDE_JSON_HOME = `${CONTAINER_HOME}/.claude.json`;

/** In-container path of the read-only host-seeded `~/.claude.json` (copied into HOME at launch). */
export const CLAUDE_JSON_SEED = `${CONTAINER_HOME}/.conclavehub/claude.seed.json`;

/** Read-only seed paths for the files copied into the container's `.claude`. */
const CLAUDE_CREDS_SEED = `${CONTAINER_HOME}/.conclavehub/claude-creds.seed.json`;

const CLAUDE_SETTINGS_SEED = `${CONTAINER_HOME}/.conclavehub/claude-settings.seed.json`;

const CLAUDE_STATS_SEED = `${CONTAINER_HOME}/.conclavehub/claude-stats.seed.json`;

/** Staging root for read-only host-cred seed mounts (codex/gemini/gcloud/opencode). */
const CRED_SEED_DIR = `${CONTAINER_HOME}/.conclavehub/cred-seeds`;

/**
 * PURE: merge the host `~/.claude.json` into a config that makes an
 * already-authenticated Claude skip its INTERACTIVE onboarding inside the container
 * (the host file itself lacks these flags — the host install is grandfathered, so a
 * verbatim copy still triggers the theme picker + login wizard + folder-trust
 * prompt). Forces `hasCompletedOnboarding`, a `theme` (so the theme picker is
 * skipped), and marks the workspace project trusted + onboarded. Auth still comes
 * from the copied `oauthAccount` + the dir-mounted `~/.claude/.credentials.json`.
 */
export function buildSeamlessClaudeConfig(
  hostConfig: Record<string, unknown>,
  workspacePath: string,
  theme = 'dark'
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...hostConfig };
  merged.hasCompletedOnboarding = true;
  if (typeof merged.theme !== 'string') merged.theme = theme;
  const projects = { ...((merged.projects as Record<string, Record<string, unknown>> | undefined) ?? {}) };
  const existing = (projects[workspacePath] as Record<string, unknown> | undefined) ?? {};
  const seenCount = existing.projectOnboardingSeenCount;
  projects[workspacePath] = {
    ...existing,
    hasTrustDialogAccepted: true,
    hasCompletedProjectOnboarding: true,
    projectOnboardingSeenCount: typeof seenCount === 'number' && seenCount > 0 ? seenCount : 1,
  };
  merged.projects = projects;
  return merged;
}

/** Best-effort read of the host `~/.claude/settings.json` theme (drives the seed's theme). */
function readHostClaudeTheme(home: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(home, '.claude', 'settings.json'), 'utf-8')) as { theme?: unknown };
    return typeof parsed.theme === 'string' ? parsed.theme : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve the read-only seed mount for `~/.claude.json`. Reads the host file, merges
 * in the seamless-onboarding flags + workspace trust (buildSeamlessClaudeConfig),
 * writes the result to a per-container seed file under `~/.conclavehub/docker-seeds/`,
 * and returns its mount. The launch chain copies it to `~/.claude.json` inside HOME
 * once — giving Claude a NORMAL writable, already-onboarded config (no atomic-rename
 * EBUSY, no re-auth, no theme/trust prompts). Falls back to the RAW host file when
 * parse/write fails (auth still works; the wizard may show). Returns null when the
 * host has no `~/.claude.json`. IO; under VITEST returns the raw mount (no write).
 */
export function resolveClaudeJsonSeedMount(
  home: string = homedir(),
  containerName?: string,
  workspacePath?: string
): DockerMount | null {
  const src = join(home, '.claude.json');
  if (!existsSync(src)) return null;
  const rawMount: DockerMount = { src, dst: CLAUDE_JSON_SEED, readonly: true };
  if (IS_TEST_MODE || !containerName || !workspacePath) return rawMount;
  try {
    const hostConfig = JSON.parse(readFileSync(src, 'utf-8')) as Record<string, unknown>;
    const merged = buildSeamlessClaudeConfig(hostConfig, workspacePath, readHostClaudeTheme(home) ?? 'dark');
    const seedsDir = dataPath('docker-seeds');
    if (!existsSync(seedsDir)) mkdirSync(seedsDir, { recursive: true });
    const seedFile = join(seedsDir, `${containerName}.json`);
    writeFileSync(seedFile, JSON.stringify(merged), { mode: 0o600 });
    return { src: seedFile, dst: CLAUDE_JSON_SEED, readonly: true };
  } catch {
    return rawMount; // partial host write / unreadable — auth still carries, wizard may show
  }
}

/** A file (or dir, when `recursive`) copied into the container HOME once at launch
 *  (`[ -e to ] || cp [-a] from to`). */
export interface DockerSeedCopy {
  from: string;
  to: string;
  /** `cp -a` for whole-directory credential seeds (gemini/gcloud/opencode). */
  recursive?: boolean;
}

export interface DockerClaudeArtifacts {
  /** Bind mounts to add: the shared `projects/` transcripts (RW) + read-only seed files. */
  mounts: DockerMount[];
  /** Files copied into the container's writable HOME/.claude (+ HOME/.claude.json) at launch. */
  seedCopies: DockerSeedCopy[];
}

/**
 * Resolve the ISOLATED Claude artifacts for a docker session (replaces the old
 * whole-`~/.claude` RW mount that polluted the host). Shares ONLY what must cross
 * the boundary and seeds the rest as writable copies:
 *  - `~/.claude/projects` → RW dir mount (transcripts: host watchers + `--resume`).
 *  - `~/.claude.json` → merged onboarding seed, copied to HOME (no re-auth/wizard).
 *  - `~/.claude/.credentials.json` + `~/.claude/settings.json` → read-only seeds
 *    copied into the container's own `~/.claude` (token + global prefs carry in;
 *    the container refreshes its own copy and never writes back to the host).
 * Everything else Claude writes (backups, tasks, teams, session-env, history) stays
 * container-local. IO (reads host files, writes the merged `.claude.json` seed).
 */
export function resolveDockerClaudeArtifacts(
  home: string,
  containerName: string,
  workspacePath: string
): DockerClaudeArtifacts {
  const mounts: DockerMount[] = [];
  const seedCopies: DockerSeedCopy[] = [];

  // The ONE genuinely-shared part: conversation transcripts (dir mount → renames work).
  const projectsSrc = join(home, '.claude', 'projects');
  if (existsSync(projectsSrc)) {
    mounts.push({ src: projectsSrc, dst: `${CONTAINER_CLAUDE_DIR}/projects` });
  }

  // ~/.claude.json → merged, onboarding-complete seed at HOME root.
  const jsonSeed = resolveClaudeJsonSeedMount(home, containerName, workspacePath);
  if (jsonSeed) {
    mounts.push(jsonSeed);
    seedCopies.push({ from: CLAUDE_JSON_SEED, to: CLAUDE_JSON_HOME });
  }

  // credentials (token) + settings (theme/model/effort/permissions) + stats-cache
  // (drives the model/effort status indicator) → writable copies inside the
  // container's own ~/.claude (never a wholesale mount → no host pollution).
  const files: Array<[rel: string, seed: string, dest: string]> = [
    ['.credentials.json', CLAUDE_CREDS_SEED, `${CONTAINER_CLAUDE_DIR}/.credentials.json`],
    ['settings.json', CLAUDE_SETTINGS_SEED, `${CONTAINER_CLAUDE_DIR}/settings.json`],
    ['stats-cache.json', CLAUDE_STATS_SEED, `${CONTAINER_CLAUDE_DIR}/stats-cache.json`],
  ];
  for (const [rel, seed, dest] of files) {
    const src = join(home, '.claude', rel);
    if (existsSync(src)) {
      mounts.push({ src, dst: seed, readonly: true });
      seedCopies.push({ from: seed, to: dest });
    }
  }

  return { mounts, seedCopies };
}

/**
 * Per-CLI credential-store isolation policy (the codex/gemini/gcloud/opencode analog
 * of resolveDockerClaudeArtifacts). Codex is the direct Claude-analog: its
 * `sessions/` rollouts + `history.jsonl` are read HOST-SIDE (response-viewer +
 * `codex resume`), so they are SHARED (RW), while `auth.json`/`config.toml` are
 * seeded. The other three have no host-read/resume dependency and are fully
 * seed-copied (writable copy in the container, no write-back to the host).
 */
interface CredStorePolicy {
  /** Path relative to HOME (host + container), e.g. '.codex' or '.config/gcloud'. */
  rel: string;
  /** Subdirs bind-mounted RW (shared: resume + host reads). */
  shareDirs?: string[];
  /** Files bind-mounted RW (append-only, e.g. codex history.jsonl — never renamed). */
  shareFiles?: string[];
  /** Files seeded (RO mount → cp) into the container's own copy. */
  seedFiles?: string[];
  /** Seed the WHOLE dir (RO mount → cp -a) — for stores with no shared/host-read state. */
  seedWhole?: boolean;
  /**
   * Seed this store ONLY when this environment variable is exactly `1`, read when
   * the container is created. For credentials that belong to an opt-in tool rather
   * than to an agent CLI every case already trusts: they are not inert just because
   * the image lacks the tool (a gh `hosts.yml` token or an Azure refresh token is
   * usable by anything in the container, and the agent in it is prompt-injectable).
   */
  enabledByEnv?: string;
}

const CRED_STORES: CredStorePolicy[] = [
  { rel: '.codex', shareDirs: ['sessions'], shareFiles: ['history.jsonl'], seedFiles: ['auth.json', 'config.toml'] },
  // Also covers Antigravity: `agy` nests its whole state (auth `jetski_state.pbtxt`,
  // `conversations/`, `knowledge/`) under `~/.gemini/antigravity-cli/`, so it needs no
  // entry of its own. There is no `~/.antigravity` credential dir to add.
  { rel: '.gemini', seedWhole: true },
  // Pi (pi.dev) keeps auth + config in `~/.pi/agent`, but that dir ALSO holds
  // `sessions/`, `extensions/`, `skills/` and the installed package trees
  // (`npm/`, `git/`) — easily gigabytes on an active host, so seedWhole would
  // `cp -a` all of it into every container start. Seed only what pi needs to
  // authenticate and behave consistently; `models.json` is in the list because it
  // holds user-defined custom providers. Consequence to document: in-container pi
  // sessions are invisible host-side, so `pi -c` inside a Docker case only sees
  // that container's own history (unlike codex, whose `sessions/` is shared RW
  // precisely because ConclaveHub reads it host-side).
  {
    rel: '.pi/agent',
    seedFiles: ['auth.json', 'settings.json', 'trust.json', 'models.json', 'models-store.json'],
  },
  // Grok (xAI) keeps auth + config in `~/.grok`, but that dir ALSO holds
  // `sessions/`, `memory/`, `downloads/` (the ~100MB binary itself) and `bin/`,
  // so seedWhole would copy all of it into every container start. Seed only what
  // grok needs to authenticate and behave consistently. Same trade-off as pi:
  // in-container grok sessions are invisible host-side, so `grok -c` inside a
  // Docker case only sees that container's own history.
  {
    rel: '.grok',
    seedFiles: ['auth.json', 'config.toml', 'pager.toml'],
  },
  // DeepSeek Harness keeps credentials in `~/.dsh/.env` (0600) and composition in
  // `settings.yaml` / `cordis.patch.yml`. `profiles/` is deliberately NOT seeded:
  // it is a pnpm workspace holding a full node_modules tree per profile, which is
  // both enormous and host-arch-specific. An in-container dsh therefore needs its
  // profile installed IN the image (see docker/agent.Dockerfile), and the seeded
  // files only supply auth and model composition. Same host-invisibility trade-off
  // as pi and grok: `~/.dsh/sessions` inside a container is that container's own.
  {
    rel: '.dsh',
    seedFiles: ['.env', 'settings.yaml', 'cordis.patch.yml'],
  },
  { rel: '.config/gcloud', seedWhole: true },
  { rel: '.config/opencode', seedWhole: true },
  // GitHub CLI: `hosts.yml` holds the token wherever no system keyring exists (the
  // Docker server image, a headless Linux host), `config.yml` the preferences. An
  // agent image built with CONCLAVEHUB_INSTALL_GH=1 routes github.com git credentials
  // through `gh`, so this seed is what lets an agent clone/push a private repo. A
  // token that lives in a desktop keyring is not in `hosts.yml` and does not carry
  // in; sign `gh` in inside the container. OPT-IN: seeded only when the same switch
  // that builds gh into the agent image is on, never merely because the file exists.
  { rel: '.config/gh', seedFiles: ['hosts.yml', 'config.yml'], enabledByEnv: 'CONCLAVEHUB_AGENT_IMAGE_INSTALL_GH' },
  // Azure CLI: only the sign-in state. `~/.azure` also accumulates `logs/`,
  // `commands/`, telemetry and (on a bare host) `cliextensions/`, none of which is
  // needed to authenticate; the agent image carries its own extensions outside HOME.
  // `msal_token_cache.json` is plaintext only on Linux (Windows/macOS encrypt it), so
  // this carries a sign-in from the Docker server image or a Linux host.
  // OPT-IN like gh: the MSAL cache holds refresh tokens for the whole Azure account.
  {
    rel: '.azure',
    enabledByEnv: 'CONCLAVEHUB_AGENT_IMAGE_INSTALL_AZ',
    seedFiles: [
      'azureProfile.json',
      'msal_token_cache.json',
      'service_principal_entries.json',
      'clouds.config',
      'config',
    ],
  },
  // OMP keeps its config in `~/.omp/agent` (config.yml/mcp.json/models.yml/
  // settings.yml — small, no bigger than grok's config.toml/pager.toml), but
  // that dir ALSO holds agent.db/history.db/models.db (SQLite caches) and
  // terminal-sessions/blobs/cache (large, regenerable), so seed only the
  // config files. UNLIKE pi/grok, `sessions/` is SHARED (RW), not
  // host-invisible: ConclaveHub reads `~/.omp/agent/sessions/**/*.jsonl`
  // HOST-SIDE for history recovery and --resume pinning
  // (omp-transcript.ts, omp-session-resolver.ts) — the same reason codex's
  // `sessions/` is shared rather than seeded. Without this, an in-container
  // OMP conversation would be invisible to ConclaveHub's own history-scan/resume
  // logic, silently breaking the kill-survival feature for Docker cases.
  {
    rel: '.omp/agent',
    shareDirs: ['sessions'],
    seedFiles: ['config.yml', 'mcp.json', 'models.yml', 'settings.yml'],
  },
];

/**
 * Resolve the ISOLATED codex/gemini/gcloud/opencode artifacts (replaces the old
 * whole-dir RW mounts that let each in-container CLI write its refreshed tokens +
 * session state back into the host). Every path is existsSync-gated (on most hosts
 * only a subset exists). Pure-ish IO (no writes; just existence checks + mount specs).
 */
export function resolveDockerCredentialArtifacts(
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env
): DockerClaudeArtifacts {
  const mounts: DockerMount[] = [];
  const seedCopies: DockerSeedCopy[] = [];
  for (const store of CRED_STORES) {
    if (store.enabledByEnv && env[store.enabledByEnv] !== '1') continue;
    const hostBase = join(home, store.rel);
    if (!existsSync(hostBase)) continue;
    const containerBase = `${CONTAINER_HOME}/${store.rel}`;
    const seedName = store.rel.replace(/\//g, '-'); // '.config/gcloud' → '.config-gcloud'
    if (store.seedWhole) {
      const seed = `${CRED_SEED_DIR}/${seedName}`;
      mounts.push({ src: hostBase, dst: seed, readonly: true });
      seedCopies.push({ from: seed, to: containerBase, recursive: true });
      continue;
    }
    for (const sub of store.shareDirs ?? []) {
      const src = join(hostBase, sub);
      if (existsSync(src)) mounts.push({ src, dst: `${containerBase}/${sub}` });
    }
    for (const file of store.shareFiles ?? []) {
      const src = join(hostBase, file);
      if (existsSync(src)) mounts.push({ src, dst: `${containerBase}/${file}` });
    }
    for (const file of store.seedFiles ?? []) {
      const src = join(hostBase, file);
      if (existsSync(src)) {
        const seed = `${CRED_SEED_DIR}/${seedName}-${file}`;
        mounts.push({ src, dst: seed, readonly: true });
        seedCopies.push({ from: seed, to: `${containerBase}/${file}` });
      }
    }
  }
  return { mounts, seedCopies };
}
