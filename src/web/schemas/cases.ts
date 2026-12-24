/**
 * @fileoverview Cases, and the SSH and Docker hosts they can run on.
 */
import { z } from 'zod';
import { MAX_WAKE_MACS } from '../../config/remote-wake-limits.js';
import { safePathSchema } from './files.js';

// ========== Case Routes ==========

/**
 * Schema for POST /api/cases
 * Creates a new case folder.
 */
export const CreateCaseSchema = z.object({
  name: z
    .string()
    .regex(/^[a-zA-Z0-9_-]+$/, 'Invalid case name format. Use only letters, numbers, hyphens, underscores.'),
  description: z.string().max(1000).optional(),
  /**
   * Create the case in this folder instead of under the cases directory. Absolute, or starting with
   * `~`. Only length-bounded here: what makes it acceptable (shape, blocked trees, symlinks, an
   * existing folder with contents) is judged by `prepareNewCasePath()` in web/case-path.ts, which
   * also produces the user-facing reason.
   */
  path: z.string().min(1).max(1000).optional(),
});

/**
 * Schema for POST /api/cases/clone — issue #236.
 *
 * `repository` is only length-bounded here on purpose: what makes an operand safe
 * is the transport/shape analysis in `parseGitRepositoryUrl` (which also produces
 * the user-facing rejection reason), and duplicating a weaker version of that as a
 * regex would be the copy that drifts. The route parses before touching git.
 */
export const CloneCaseSchema = z.object({
  name: z
    .string()
    .regex(/^[a-zA-Z0-9_-]+$/, 'Invalid case name format. Use only letters, numbers, hyphens, underscores.'),
  repository: z.string().min(1).max(2048),
  /** Branch or tag → `--branch <ref> --single-branch`. */
  ref: z.string().min(1).max(200).optional(),
  /** `--depth 1`. */
  shallow: z.boolean().optional(),
  description: z.string().max(1000).optional(),
  /**
   * Clone into this exact folder (the folder itself, no case-name subfolder is added) instead of under the cases directory, and
   * register it as a linked case. Absolute or starting with `~`; only length-bounded here, since
   * `prepareNewCasePath()` (web/case-path.ts) judges it and produces the user-facing reason.
   */
  path: z.string().min(1).max(1000).optional(),
});

/** Schema for POST /api/cases/clone-preflight — ask the remote what it has, clone nothing. */
export const ClonePreflightSchema = z.object({
  repository: z.string().min(1).max(2048),
});

// ========== Git worktrees of a case (src/git-worktrees.ts) ==========

/**
 * A worktree name: one segment of letters, digits, `.`, `_`, `-`, starting with a letter or
 * digit, at most 64 characters (Claude Code's own `--worktree` limit). The finer rules (no `..`,
 * no trailing `.lock`) are `worktreeNameError()`, which every route applies after this.
 */
export const worktreeNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'Invalid worktree name. Use letters, digits, ".", "_" and "-".');

/** Schema for POST /api/cases/:name/worktrees: a new worktree on a new branch. */
export const CreateWorktreeSchema = z.object({
  name: worktreeNameSchema,
  /** New branch name; default `worktree-<name>`, Claude Code's convention. */
  branch: z.string().min(1).max(200).optional(),
  /** Start point (branch, tag or commit); default the case's current HEAD. */
  base: z.string().min(1).max(200).optional(),
});

/** Query of DELETE /api/cases/:name/worktrees/:worktree. */
export const RemoveWorktreeQuerySchema = z.object({
  /** Also `git branch -d` the worktree's branch (never `-D`). */
  deleteBranch: z.enum(['true', 'false', '1', '0']).optional(),
});

const RemoteCommandOverridesSchema = z
  .object({
    shell: z.string().min(1).max(300).optional(),
    claude: z.string().min(1).max(300).optional(),
    opencode: z.string().min(1).max(300).optional(),
    codex: z.string().min(1).max(300).optional(),
    gemini: z.string().min(1).max(300).optional(),
    antigravity: z.string().min(1).max(300).optional(),
    pi: z.string().min(1).max(300).optional(),
    grok: z.string().min(1).max(300).optional(),
    deepseek: z.string().min(1).max(300).optional(),
    omp: z.string().min(1).max(300).optional(),
    copilot: z.string().min(1).max(300).optional(),
    jcode: z.string().min(1).max(300).optional(),
  })
  .strict()
  .optional();

// COD-107 — advanced SSH connection options. These ultimately exec as shell
// (ProxyCommand etc.), but are OPERATOR-entered host config (never attacker- or
// terminal-output-influenced), so we validate as defense-in-depth, not as the
// security boundary. Reject newline/NUL/backtick/`$(` shell-injection vectors.
const NO_SHELL_INJECTION = /^[^\n\r\0`]*$/;

const noCommandSubstitution = (s: string) => !s.includes('$(');

// `remotePath`/`identityFile` are shell-escaped, and a remote launch reaches `bash -c`
// single-quoted (`bashCArg()` in tmux-manager). They are also pasted into strings the
// far end's shells parse, and hosts stored before a launch-quoting change are read with
// no schema, so `$` and backtick (and newline/CR/NUL) stay rejected at the boundary as
// defense in depth, whatever the current quoting does with them.
const NO_SHELL_META = /^[^\n\r\0`$]*$/;

export const RemoteHostSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]+$/, 'Invalid remote host id'),
  label: z.string().min(1).max(100),
  host: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[a-zA-Z0-9._:-]+$/, 'Invalid SSH host'),
  username: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[a-zA-Z0-9._-]+$/, 'Invalid SSH username'),
  port: z.number().int().min(1).max(65535).optional(),
  // Identity (private-key) file PATH only — never key bytes. Reject shell
  // metacharacters ($, backtick) that survive into the `bash -c` launch layer.
  identityFile: z.string().min(1).max(4096).regex(NO_SHELL_META, 'Invalid identity file path').optional(),
  // SOCKS5 proxy as host:port (e.g. 127.0.0.1:1080).
  socksProxy: z
    .string()
    .regex(/^[\w.-]+:\d{1,5}$/, 'SOCKS proxy must be host:port')
    .optional(),
  // SSH jump host: a comma-separated chain of [user@]host[:port] hops. Structural
  // ALLOWLIST (not an open denylist) — only chars valid in user/host/port/IPv6,
  // so no shell metacharacter (;, |, &, space, $, quotes, …) can appear. The value
  // is also shellescaped at command-build time (buildSshConnectionArgs); this is the
  // belt to that suspenders.
  jumpHost: z
    .string()
    .min(1)
    .max(255)
    .regex(
      /^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9.:[\]-]+(?::\d{1,5})?(?:,(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9.:[\]-]+(?::\d{1,5})?)*$/,
      'Jump host must be [user@]host[:port] (comma-separated for multiple hops)'
    )
    .optional(),
  // Arbitrary extra -o KEY=VALUE options (escape hatch); each must be KEY=VALUE.
  extraSshOptions: z
    .array(
      z
        .string()
        .min(3)
        .max(1024)
        .regex(/^[A-Za-z][A-Za-z0-9]*=.+$/, 'Extra SSH option must be KEY=VALUE')
        .regex(NO_SHELL_INJECTION, 'Invalid characters in SSH option')
        .refine(noCommandSubstitution, 'Invalid characters in SSH option')
    )
    .max(32)
    .optional(),
  commands: RemoteCommandOverridesSchema,
  // Wake-on-LAN: a single executable path (no arguments, no shell) run to power a
  // SLEEPING host back on, e.g. `/home/joe/bin/whuff`. Executed via spawn without
  // a shell, so there is no shell layer to escape; the regexes are belt-and-braces
  // (and the no-whitespace rule rejects an argument list before it can fail as a
  // confusing ENOENT at wake time). See docs/remote-sessions.md §Wake-on-LAN.
  wakeCommand: z
    .string()
    .min(1)
    .max(4096)
    .regex(/^\S+$/, 'Wake command must be a single executable path (no arguments)')
    .regex(NO_SHELL_META, 'Invalid characters in wake command')
    .optional(),
  // Wake-on-LAN MAC address(es), comma-separated. Structural: only hex pairs with
  // `:`/`-` separators, so nothing here can be a shell token even by accident (the
  // value never reaches a shell — ConclaveHub builds the magic packet itself).
  wakeMac: z
    .string()
    .min(11)
    .max(128)
    .regex(
      /^[0-9a-fA-F]{2}([:-][0-9a-fA-F]{2}){5}(\s*,\s*[0-9a-fA-F]{2}([:-][0-9a-fA-F]{2}){5})*$/,
      'Wake MAC must be one or more MAC addresses, comma-separated'
    )
    // ⚠ The character cap admits seven MACs while parseMacList takes at most
    // MAX_WAKE_MACS, all-or-nothing. Without this the extra ones validated, persisted,
    // and then resolved to NO wake target, so the host read as unconfigured.
    .refine((value) => value.split(',').length <= MAX_WAKE_MACS, {
      message: `Wake MAC accepts at most ${MAX_WAKE_MACS} comma-separated addresses`,
    })
    .optional(),
});

export const RemoteCaseLinkSchema = z.object({
  name: z.string().regex(/^[a-zA-Z0-9_-]+$/, 'Invalid case name format'),
  hostId: z.string().regex(/^[a-zA-Z0-9_-]+$/, 'Invalid remote host id'),
  remotePath: z
    .string()
    .min(1)
    .max(2000)
    .regex(/^\//, 'Remote path must be absolute')
    .regex(NO_SHELL_META, 'Invalid characters in remote path'),
});

// ========== Docker cases ==========
//
// Docker mode is a location overlay on cases (see docs/docker-cases-plan.md),
// the analog of the remote-SSH schemas above. `image`, `hostWorkspacePath`,
// `containerWorkdir`, and `container` all reach the `bash -c` launch layer, so they
// carry NO_SHELL_META (rejects `$`/backtick) exactly like remotePath/identityFile.
// `--privileged` and any docker-socket mount are structurally unrepresentable
// (never accepted).

const DockerResourceLimitsSchema = z
  .object({
    memory: z
      .string()
      .regex(/^\d+[bkmg]?$/i, 'Memory must be like 512m / 4g')
      .optional(),
    cpus: z
      .string()
      .regex(/^\d+(\.\d+)?$/, 'CPUs must be a number')
      .optional(),
    pidsLimit: z.number().int().positive().max(100000).optional(),
    nofile: z
      .string()
      .regex(/^\d+:\d+$/, 'nofile must be soft:hard')
      .optional(),
    shmSize: z
      .string()
      .regex(/^\d+[bkmg]?$/i, 'shm-size must be like 256m')
      .optional(),
  })
  .strict();

export const DockerHostSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]+$/, 'Invalid docker host id'),
  label: z.string().min(1).max(100),
  engine: z.enum(['docker', 'podman']).optional(),
  image: z
    .string()
    .min(1)
    .max(512)
    .regex(/^[a-zA-Z0-9][\w./:@-]*$/, 'Invalid image reference')
    .regex(NO_SHELL_META, 'Invalid characters in image reference'),
  daemonHost: z.string().max(512).regex(NO_SHELL_META, 'Invalid daemon host').optional(),
  context: z
    .string()
    .max(128)
    .regex(/^[a-zA-Z0-9._-]+$/, 'Invalid docker context')
    .optional(),
  network: z.enum(['bridge', 'none', 'custom']).optional(),
  networkName: z
    .string()
    .max(128)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/, 'Invalid network name')
    .optional(),
  resources: DockerResourceLimitsSchema.optional(),
  gpus: z
    .string()
    .max(128)
    .regex(/^(all|\d+|device=[a-zA-Z0-9,:._-]+)$/, 'GPUs must be all / a count / device=...')
    .optional(),
  mountCredentials: z.boolean().optional(),
  hooksEnabled: z.boolean().optional(),
  resumeOnStart: z.boolean().optional(),
  commands: RemoteCommandOverridesSchema, // same shell/claude/opencode/codex/gemini/antigravity shape
  extraCreateArgs: z
    .array(
      z
        .string()
        .min(1)
        .max(1024)
        .regex(NO_SHELL_INJECTION, 'Invalid characters in create arg')
        .refine(noCommandSubstitution, 'Invalid characters in create arg')
    )
    .max(32)
    .optional(),
  extraExecArgs: z
    .array(
      z
        .string()
        .min(1)
        .max(1024)
        .regex(NO_SHELL_INJECTION, 'Invalid characters in exec arg')
        .refine(noCommandSubstitution, 'Invalid characters in exec arg')
    )
    .max(32)
    .optional(),
});

export const DockerCaseLinkSchema = z.object({
  name: z.string().regex(/^[a-zA-Z0-9_-]+$/, 'Invalid case name format'),
  hostId: z.string().regex(/^[a-zA-Z0-9_-]+$/, 'Invalid docker host id'),
  // No commas: the path is embedded in a `--mount type=bind,src=<path>,dst=<path>`
  // CSV spec, and docker's --mount parser splits fields on commas (shell escaping
  // cannot protect it). Spaces are fine.
  hostWorkspacePath: z
    .string()
    .min(1)
    .max(2000)
    .regex(/^\//, 'Workspace path must be absolute')
    .regex(/^[^,]*$/, 'Workspace path must not contain commas (docker --mount is comma-delimited)')
    .regex(NO_SHELL_META, 'Invalid characters in workspace path'),
  containerWorkdir: z
    .string()
    .min(1)
    .max(2000)
    .regex(/^\//, 'Container workdir must be absolute')
    .regex(/^[^,]*$/, 'Container workdir must not contain commas (docker --mount is comma-delimited)')
    .regex(NO_SHELL_META, 'Invalid characters in container workdir')
    .optional(),
  container: z
    .string()
    .min(2)
    .max(128)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/, 'Invalid container name')
    .optional(),
});

/**
 * ADOPT an already-running container the user built and runs themselves. The
 * container name is REQUIRED (there is nothing to derive it from — we are not
 * creating it), and `hostWorkspacePath` still points at real host bytes so the
 * file routes, watchers and transcript correlation keep working exactly as they
 * do for an owned case. Everything that only makes sense at container-create
 * time (image, network, resources, gpus, credential mounts) is deliberately
 * absent: adoption never runs `docker create`.
 */
export const DockerCaseAdoptSchema = z.object({
  name: z.string().regex(/^[a-zA-Z0-9_-]+$/, 'Invalid case name format'),
  hostId: z.string().regex(/^[a-zA-Z0-9_-]+$/, 'Invalid docker host id'),
  container: z
    .string()
    .min(2)
    .max(128)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/, 'Invalid container name'),
  hostWorkspacePath: z
    .string()
    .min(1)
    .max(2000)
    .regex(/^\//, 'Workspace path must be absolute')
    .regex(/^[^,]*$/, 'Workspace path must not contain commas (docker --mount is comma-delimited)')
    .regex(NO_SHELL_META, 'Invalid characters in workspace path'),
  containerWorkdir: z
    .string()
    .min(1)
    .max(2000)
    .regex(/^\//, 'Container workdir must be absolute')
    .regex(/^[^,]*$/, 'Container workdir must not contain commas (docker --mount is comma-delimited)')
    .regex(NO_SHELL_META, 'Invalid characters in container workdir')
    .optional(),
});

/** Read-only adoption preflight: report on an existing container, link nothing. */
export const DockerAdoptPreflightSchema = z.object({
  hostId: z.string().regex(/^[a-zA-Z0-9_-]+$/, 'Invalid docker host id'),
  container: z
    .string()
    .min(2)
    .max(128)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/, 'Invalid container name'),
  /** Optional: also verify this path exists INSIDE the container. */
  containerWorkdir: z
    .string()
    .min(1)
    .max(2000)
    .regex(/^\//, 'Container workdir must be absolute')
    .regex(NO_SHELL_META, 'Invalid characters in container workdir')
    .optional(),
});

/** Read-only directory listing inside a container (adoption workdir picker). */
export const DockerBrowseSchema = z.object({
  hostId: z.string().regex(/^[a-zA-Z0-9_-]+$/, 'Invalid docker host id'),
  container: z
    .string()
    .min(2)
    .max(128)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/, 'Invalid container name'),
  path: z
    .string()
    .max(2000)
    .regex(/^\//, 'Path must be absolute')
    .regex(NO_SHELL_META, 'Invalid characters in path')
    .optional(),
});

export const DockerExportSchema = z.object({
  mode: z.enum(['full', 'workspace']).optional(),
});

export const DockerImportSchema = z.object({
  // A bare filename resolved WITHIN the exports dir (never an arbitrary path).
  bundle: z
    .string()
    .min(1)
    .max(300)
    .regex(/^[a-zA-Z0-9._-]+\.tgz$/, 'Invalid bundle filename'),
  newCaseName: z.string().regex(/^[a-zA-Z0-9_-]+$/, 'Invalid case name format'),
  destWorkspacePath: z
    .string()
    .min(1)
    .max(2000)
    .regex(/^\//, 'Destination path must be absolute')
    .regex(/^[^,]*$/, 'Destination path must not contain commas (docker --mount is comma-delimited)')
    .regex(NO_SHELL_META, 'Invalid characters in destination path'),
});

// One-click "Run in Docker" case creation. name/description behave like a normal
// case; the docker fields are OPTIONAL overrides of the predefined defaults (the
// checkbox alone, with no overrides, uses the shared `default` host).
export const DockerQuickCreateSchema = z.object({
  name: z.string().regex(/^[a-zA-Z0-9_-]+$/, 'Invalid case name format'),
  description: z.string().max(1000).optional(),
  image: z
    .string()
    .min(1)
    .max(512)
    .regex(/^[a-zA-Z0-9][\w./:@-]*$/, 'Invalid image reference')
    .regex(NO_SHELL_META, 'Invalid characters in image reference')
    .optional(),
  network: z.enum(['bridge', 'none', 'custom']).optional(),
  networkName: z
    .string()
    .max(128)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/, 'Invalid network name')
    .optional(),
  memory: z
    .string()
    .regex(/^\d+[bkmg]?$/i, 'Memory must be like 512m / 4g')
    .optional(),
  cpus: z
    .string()
    .regex(/^\d+(\.\d+)?$/, 'CPUs must be a number')
    .optional(),
  gpus: z
    .string()
    .max(128)
    .regex(/^(all|\d+|device=[a-zA-Z0-9,:._-]+)$/, 'GPUs must be all / a count / device=...')
    .optional(),
  mountCredentials: z.boolean().optional(),
});

/** POST /api/cases/link */
export const LinkCaseSchema = z.object({
  name: z.string().regex(/^[a-zA-Z0-9_-]+$/, 'Invalid case name format'),
  path: safePathSchema,
});

/** POST /api/cases/:name/rename */
export const RenameCaseSchema = z
  .object({
    newName: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[a-zA-Z0-9_-]+$/, 'Invalid case name format. Use only letters, numbers, hyphens, underscores.'),
    /** Linked cases only: also rename the real folder on disk (a case under the cases directory always moves). */
    renameFolder: z.boolean().optional(),
    /** Stop the live sessions that have the folder open, instead of refusing with the list of them. */
    stopSessions: z.boolean().optional(),
  })
  .strict();

/** PUT /api/cases/order */
export const CaseOrderSchema = z.object({
  order: z.array(z.string().regex(/^[a-zA-Z0-9_-]+$/, 'Invalid case name format')),
});

/**
 * PUT /api/cases/:name/default-group — the tab group new sessions of this case
 * land in: one of the caller's own group ids, or null for Ungrouped. Same bounds
 * as tabGroupIdSchema; the route checks the id against the caller's layout.
 */
export const CaseDefaultGroupSchema = z.object({
  groupId: z.string().min(1).max(100).nullable(),
});
