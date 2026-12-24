/**
 * @fileoverview Make a case from a Git repository.
 */
import {
  adminOnly,
  type CaseRouteContext,
  CONCLAVEHUB_CONFIG_DIR,
  isLinkedConflict,
  linkedConflict,
  readLinkedCases,
} from './shared.js';
import { FastifyInstance, type FastifyRequest } from 'fastify';
import { isMultiUserMode } from '../../../config/multiuser.js';
import { getAuthUser, isAdmin, parseBody, resolveCasesDir, validatePathWithinBase } from '../../route-helpers.js';
import { existsSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ApiErrorCode, type ApiResponse, createErrorResponse, getErrorMessage } from '../../../types.js';
import {
  cloneRepository,
  type GitRemoteProbe,
  type GitUrlParse,
  isGitAvailable,
  isSafeGitRef,
  parseGitRepositoryUrl,
  probeGitRemote,
} from '../../../git-clone.js';
import { CloneCaseSchema, ClonePreflightSchema } from '../../schemas.js';
import { prepareNewCasePath } from '../../case-path.js';
import { homedir } from 'node:os';
import { getDataDir } from '../../../config/instance.js';
import { readDockerCases } from '../../../docker-hosts.js';
import { readRemoteCases } from '../../../remote-hosts.js';
import { defaultDockerWorkspaces } from '../git-status-routes.js';
import { probePathKind } from '../../../utils/index.js';
import { isPathWithin } from '../../../git-worktrees.js';
import { generateClaudeMd } from '../../../templates/claude-md.js';
import { settingsWriteBlocker, writeHooksConfig } from '../../../hooks-config.js';
import { LinkedCasesWriteRefusedError, mutateLinkedCases } from '../../linked-cases-writer.js';
import { SseEvent } from '../../sse-events.js';
import fs from 'node:fs/promises';

/**
 * Refusal text for a `local`-transport clone by a non-admin in multi-user mode.
 * Per-user case spaces live inside one $HOME, so cloning from an absolute path
 * would copy another user's workspace into the caller's own (the same escape
 * `/api/cases/link` is admin-only for).
 */
const LOCAL_CLONE_ADMIN_ONLY =
  'Cloning from a local path is admin-only in multi-user mode. Use a repository URL instead.';

/** Refusal text for a clone at or inside a Docker case workspace (git would run its hooks on the host). */
const DOCKER_CLONE_REFUSAL =
  'Cloning is not available into a folder inside a Docker case workspace: a container can write there, and git would run the new repository’s hooks and filters on this machine. Clone outside the workspace and link it, or clone from inside the container.';

/**
 * Whether a clone or preflight must run with git's credential helpers cleared:
 * a non-admin in multi-user mode. Every user's git runs as the one server
 * account, so its helpers (the Docker image's opt-in `gh`/`az` ones, or any
 * `gh auth setup-git`) would otherwise read a private repository with the
 * signed-in admin's credentials, the same boundary the local-transport rule
 * above guards. Admins and single-user mode keep the account's own helpers.
 */
export function cloneWithoutCredentialHelpers(req: FastifyRequest): boolean {
  return isMultiUserMode() && !isAdmin(req);
}

/**
 * The one line of git's stderr worth appending to an error message.
 *
 * NOT the first line: `git clone` opens with "Cloning into '<dest>'…", so a naive
 * first-line pick reported the destination path as the reason a bad branch failed
 * (observed against a real remote). Prefer the LAST diagnostic line
 * (`fatal:`/`error:`/`remote:`), which is where git puts the actual cause.
 */
function gitDiagnosticLine(stderr: string): string {
  const lines = stderr
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const line = [...lines].reverse().find((l) => /^(fatal|error|remote|warning):/i.test(l)) ?? lines.at(-1) ?? '';
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
}

/**
 * Does the freshly cloned tree carry its own Claude settings? Those can contain
 * hooks, which run on the user's machine when a session starts in the case, so
 * the clone response says so out loud instead of silently merging into them.
 */
function repoShipsClaudeSettings(casePath: string): boolean {
  // Deliberately NOT the bounded path probe: the tree was just cloned into the
  // local case space (and lstat'ed synchronously moments ago), so a bound protects
  // nothing here, while a probe answering "unknown" could silently drop this warning.
  return ['settings.json', 'settings.local.json'].some((file) => existsSync(join(casePath, '.claude', file)));
}

export function registerCaseCloneRoutes(app: FastifyInstance, ctx: CaseRouteContext): void {
  // ========== Clone a repository as a case (issue #236) ==========

  /**
   * Ask a remote what it has, without cloning anything.
   *
   * Two jobs: tell the user whether the URL they typed can be cloned *anonymously*
   * (ConclaveHub supplies no credentials, so "private" and "typo" both have to be
   * distinguishable from "fine"), and hand back the branch/tag lists so the ref
   * field is a picker instead of a guess.
   *
   * Always 200 with `reachable: false` on a dead remote — an unreachable URL is a
   * normal answer to a preflight, not a server error, and the UI renders the reason.
   */
  app.post(
    '/api/cases/clone-preflight',
    async (
      req,
      reply
    ): Promise<ApiResponse<{ parse: GitUrlParse; remote?: GitRemoteProbe; gitAvailable: boolean }>> => {
      const { repository } = parseBody(ClonePreflightSchema, req.body);
      const parsed = parseGitRepositoryUrl(repository);
      if (!parsed.cloneable) {
        return { success: true, data: { parse: parsed, gitAvailable: isGitAvailable() } };
      }
      if (parsed.transport === 'local' && isMultiUserMode() && !isAdmin(req)) {
        reply.code(403);
        return createErrorResponse(ApiErrorCode.FORBIDDEN, LOCAL_CLONE_ADMIN_ONLY);
      }
      if (!isGitAvailable()) {
        return { success: true, data: { parse: parsed, gitAvailable: false } };
      }
      const remote = await probeGitRemote(parsed.repository, undefined, {
        withoutCredentialHelpers: cloneWithoutCredentialHelpers(req),
      });
      return { success: true, data: { parse: parsed, remote, gitAvailable: true } };
    }
  );

  /**
   * Clone a repository into the caller's case space and register it as a normal
   * local case (issue #236).
   *
   * SYNCHRONOUS by design for v1: the request stays open for the whole clone
   * (bounded by `GIT_CLONE_TIMEOUT_MS`), so there is no job store, no polling and
   * no cancellation surface to get wrong. The `case:created` broadcast is what
   * makes that safe behind a proxy with its own idle timeout — a client whose
   * request died mid-clone still sees the case appear over SSE when git finishes.
   *
   * Deliberately NOT admin-gated in multi-user mode: unlike `/api/cases/link`,
   * this writes only inside the caller's own `resolveCasesDir`, EXCEPT with a `path` (a custom folder,
   * registered as a linked case in the shared registry), which is admin-only like Link Existing. Two things would
   * otherwise read through that boundary: a `local`-transport source (refused for
   * non-admins) and the server account's git credential helpers, which every user
   * shares (cleared for non-admins, see `cloneWithoutCredentialHelpers`).
   *
   * Repository contents win over scaffolding: an existing CLAUDE.md is left
   * alone, and hooks are MERGED into whatever `.claude/settings.local.json` the
   * repo ships (`writeHooksConfig` preserves non-ConclaveHub handlers). A repo that
   * ships its own hooks is reported back as a warning, because those run on the
   * user's machine the moment a session starts in the case.
   */
  app.post(
    '/api/cases/clone',
    async (
      req,
      reply
    ): Promise<
      ApiResponse<{
        case: { name: string; path: string };
        repository: string;
        ref?: string;
        provider: string;
        warnings: string[];
      }>
    > => {
      const { name, repository, ref, shallow, description, path: customPath } = parseBody(CloneCaseSchema, req.body);
      const user = getAuthUser(req);

      const parsed = parseGitRepositoryUrl(repository);
      if (!parsed.cloneable) return createErrorResponse(ApiErrorCode.INVALID_INPUT, parsed.message);
      if (ref && !isSafeGitRef(ref)) {
        return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Invalid branch or tag name');
      }
      if (parsed.transport === 'local' && isMultiUserMode() && !isAdmin(req)) {
        reply.code(403);
        return createErrorResponse(ApiErrorCode.FORBIDDEN, LOCAL_CLONE_ADMIN_ONLY);
      }
      if (!isGitAvailable()) {
        return createErrorResponse(
          ApiErrorCode.OPERATION_FAILED,
          'git is not installed on this machine (or not on the server’s PATH).'
        );
      }

      // A custom folder writes outside the cases directory and registers the path in the shared,
      // ownerless linked-cases registry, so it carries the same bar as POST /api/cases/link.
      if (customPath !== undefined) {
        const denied = adminOnly(req, reply);
        if (denied) return denied;
      }

      const casesDir = resolveCasesDir(user);
      let casePath: string | null;
      let intoEmptyDir = false;
      if (customPath !== undefined) {
        const prepared = await prepareNewCasePath(customPath, {
          home: homedir(),
          dataDir: getDataDir(),
          casesDirs: [...new Set([casesDir, resolveCasesDir()])],
          casesDirAdvice: 'clone there without a custom folder',
        });
        if (!prepared.ok) {
          reply.code(
            prepared.code === 'UNREACHABLE'
              ? 422
              : prepared.code === 'NOT_FOUND'
                ? 404
                : prepared.code === 'EXISTS'
                  ? 409
                  : 400
          );
          return createErrorResponse(
            prepared.code === 'UNREACHABLE'
              ? ApiErrorCode.OPERATION_FAILED
              : prepared.code === 'NOT_FOUND'
                ? ApiErrorCode.NOT_FOUND
                : prepared.code === 'EXISTS'
                  ? ApiErrorCode.ALREADY_EXISTS
                  : ApiErrorCode.INVALID_INPUT,
            prepared.code === 'EXISTS'
              ? `${customPath} already has files in it. The clone target must be empty or not exist yet.`
              : prepared.reason
          );
        }
        intoEmptyDir = prepared.existedEmpty;
        casePath = prepared.path;
        // The same folder listed as a local case in the cases dir would make deleting it remove files.
        if (existsSync(join(casesDir, name))) {
          reply.code(409);
          return createErrorResponse(
            ApiErrorCode.ALREADY_EXISTS,
            'A case with this name already exists in conclavehub-cases.'
          );
        }
      } else {
        casePath = validatePathWithinBase(name, casesDir);
      }
      if (!casePath) return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Invalid case path');

      // Reject a duplicate name across EVERY case kind before invoking git, so a
      // clone can never be the thing that discovers the collision (it would have
      // spent minutes of network first, and git's own error is about a directory).
      const linkedCases = await readLinkedCases();
      const dockerCases = await readDockerCases(CONCLAVEHUB_CONFIG_DIR);
      const remoteCases = await readRemoteCases(CONCLAVEHUB_CONFIG_DIR);
      const linkedAs = Object.entries(linkedCases).find(([, p]) => p === casePath)?.[0];
      if (linkedAs && customPath !== undefined) {
        reply.code(409);
        return createErrorResponse(ApiErrorCode.ALREADY_EXISTS, `That folder is already the case "${linkedAs}"`);
      }
      if (
        // A custom folder was judged by prepareNewCasePath (an existing empty one is fine).
        (customPath === undefined && existsSync(casePath)) ||
        linkedCases[name] ||
        dockerCases.some((item) => item.name === name) ||
        remoteCases.some((item) => item.name === name)
      ) {
        return createErrorResponse(ApiErrorCode.ALREADY_EXISTS, 'Case already exists');
      }

      // git creates the leaf, not necessarily the case space above it (a custom folder's parent
      // already exists: prepareNewCasePath refused a missing one).
      if (customPath === undefined) {
        try {
          mkdirSync(casesDir, { recursive: true });
        } catch (err) {
          return createErrorResponse(ApiErrorCode.OPERATION_FAILED, getErrorMessage(err));
        }
      }

      // git runs the new repository's hooks and filters on THIS machine once the clone finishes, and a container
      // with the workspace bind-mounted can write both while it fetches. Like git status, fetch and worktrees,
      // never clone at or inside a Docker case workspace. Fails closed when the Docker case list cannot be read.
      try {
        // Probed first (#516): a case's workspace can sit on a mount that stopped answering, and an unbounded
        // realpath there would hold this request and a threadpool worker. Such a root is judged as spelled.
        const roots = await Promise.all(
          (await defaultDockerWorkspaces()).map(async (root) =>
            (await probePathKind(root, { pastCap: true })) === 'unknown'
              ? resolve(root)
              : fs.realpath(root).catch(() => resolve(root))
          )
        );
        // A custom folder is already symlink-resolved; the default one is judged through its real cases dir.
        const dest =
          customPath !== undefined ? casePath : join(await fs.realpath(casesDir).catch(() => casesDir), name);
        if (roots.some((root) => isPathWithin(dest, root))) {
          return createErrorResponse(ApiErrorCode.INVALID_INPUT, DOCKER_CLONE_REFUSAL);
        }
      } catch {
        reply.code(503);
        return createErrorResponse(
          ApiErrorCode.OPERATION_FAILED,
          'Could not read the Docker case list, so ConclaveHub cannot tell whether that folder is a Docker case workspace. Try again.'
        );
      }

      const clone = await cloneRepository({
        repository: parsed.repository,
        destination: casePath,
        ...(intoEmptyDir ? { intoEmptyDir: true } : {}),
        withoutCredentialHelpers: cloneWithoutCredentialHelpers(req),
        ...(ref ? { ref } : {}),
        ...(shallow ? { shallow: true } : {}),
      });
      if (!clone.ok) {
        const code =
          clone.failure.code === 'NOT_FOUND'
            ? ApiErrorCode.NOT_FOUND
            : clone.failure.code === 'DESTINATION_EXISTS'
              ? ApiErrorCode.ALREADY_EXISTS
              : clone.failure.code === 'REF_NOT_FOUND'
                ? ApiErrorCode.INVALID_INPUT
                : clone.failure.code === 'BUSY'
                  ? ApiErrorCode.RATE_LIMITED
                  : ApiErrorCode.OPERATION_FAILED;
        const detail = clone.failure.stderr
          ? `${clone.failure.message} (${gitDiagnosticLine(clone.failure.stderr)})`
          : clone.failure.message;
        return createErrorResponse(code, detail);
      }

      // Scaffold WITHOUT overwriting anything the repository shipped, and
      // WITHOUT writing through anything it shipped as a symlink.
      const warnings = [...parsed.warnings];
      try {
        // Presence via lstat, not existsSync: a repo-shipped CLAUDE.md SYMLINK
        // counts as "the repository ships its own" even when the link is
        // broken (existsSync follows links and reports a broken one as
        // absent), because writeFileSync would write THROUGH it to a
        // repository-chosen path outside the case.
        if (!lstatSync(join(casePath, 'CLAUDE.md'), { throwIfNoEntry: false })) {
          const templatePath = await ctx.getDefaultClaudeMdPath();
          const summary = description || `Cloned from ${parsed.repository}`;
          writeFileSync(join(casePath, 'CLAUDE.md'), generateClaudeMd(name, summary, templatePath));
        } else {
          warnings.push('Kept the repository’s own CLAUDE.md.');
        }
        if (repoShipsClaudeSettings(casePath)) {
          warnings.push(
            'This repository ships its own .claude/settings files. ConclaveHub merged its hooks alongside them without removing anything — review them before starting a session, since repo-supplied hooks run on this machine.'
          );
        }
        // A repository can ship `.claude` (or the settings file) as a symlink
        // pointing anywhere on this machine; writeHooksConfig itself refuses
        // to write through those (settingsWriteBlocker in hooks-config.ts).
        // Checking here too turns that refusal into a user-visible warning.
        const hooksBlocker = await settingsWriteBlocker(casePath);
        if (hooksBlocker) {
          warnings.push(
            `ConclaveHub hooks were NOT installed: ${hooksBlocker}. ConclaveHub refuses to write through repository-controlled links; replace the link with a real file or directory if you want hooks in this case.`
          );
        } else {
          await writeHooksConfig(casePath);
        }
      } catch (err) {
        // The clone itself succeeded: keep the case and report the scaffolding
        // problem, rather than deleting a tree the user just waited for.
        warnings.push(`Case scaffolding was incomplete: ${getErrorMessage(err)}`);
      }

      if (customPath !== undefined) {
        // The name was checked before git ran, which can take minutes. Checked again where the entry is
        // written, so of two clones that claimed one name only the first to finish links it.
        try {
          await mutateLinkedCases((current) => {
            if (current[name]) throw linkedConflict(`Case "${name}" was linked while the clone ran`);
            return { ...current, [name]: casePath };
          });
        } catch (err) {
          // The clone itself succeeded: keep the folder (the user waited for it) and say where it is.
          const conflict = isLinkedConflict(err);
          const refused = err instanceof LinkedCasesWriteRefusedError;
          reply.code(conflict || refused ? 409 : 500);
          return createErrorResponse(
            conflict ? ApiErrorCode.ALREADY_EXISTS : refused ? ApiErrorCode.CONFLICT : ApiErrorCode.OPERATION_FAILED,
            `Cloned into ${casePath} but could not register the case (${getErrorMessage(err)}). Use Link Existing to add it.`
          );
        }
      }

      ctx.broadcast(SseEvent.CaseCreated, { name, path: casePath });
      return {
        success: true,
        data: {
          case: { name, path: casePath },
          repository: parsed.repository,
          ...(ref ? { ref } : {}),
          provider: parsed.provider,
          warnings,
        },
      };
    }
  );
}
