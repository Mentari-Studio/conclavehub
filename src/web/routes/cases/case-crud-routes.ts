/**
 * @fileoverview List, make, link, rename, order, read and delete cases.
 */
import { FIRST_GITIGNORE } from '../../../agents/verify-gate.js';
import {
  adminOnly,
  type CaseRouteContext,
  CONCLAVEHUB_CONFIG_DIR,
  isLinkedConflict,
  linkedConflict,
  readLinkedCases,
  resolveCasePath,
} from './shared.js';
import { type AgentCaseMarker, readAgentCaseMarker } from '../../../agent-case-marker.js';
import {
  type AgentCaseSummary,
  ApiErrorCode,
  type ApiResponse,
  type CaseInfo,
  createErrorResponse,
  getErrorMessage,
} from '../../../types.js';
import { FastifyInstance, type FastifyRequest } from 'fastify';
import {
  canAccessOwned,
  getAuthUser,
  isAdmin,
  ownerFor,
  parseBody,
  readJsonConfig,
  requireAdmin,
  resolveCasesDir,
  SETTINGS_PATH,
  validatePathWithinBase,
} from '../../route-helpers.js';
import { readRemoteCases, readRemoteHosts, remoteDisplayPath, writeRemoteCases } from '../../../remote-hosts.js';
import {
  dockerContainerName,
  dockerDisplayPath,
  readDockerCases,
  readDockerHosts,
  toSessionDocker,
  writeDockerCases,
} from '../../../docker-hosts.js';
import { isMultiUserMode } from '../../../config/multiuser.js';
import { boundedPathExists, describeUnknownPath, probePath, probePathKind } from '../../../utils/index.js';
import { join, resolve, sep } from 'node:path';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { prepareNewCasePath } from '../../case-path.js';
import { homedir } from 'node:os';
import { dataPath, getDataDir } from '../../../config/instance.js';
import { generateClaudeMd } from '../../../templates/claude-md.js';
import { writeHooksConfig } from '../../../hooks-config.js';
import { LinkedCasesWriteRefusedError, mutateLinkedCases } from '../../linked-cases-writer.js';
import { SseEvent } from '../../sse-events.js';
import { gitSpawnAllowed } from '../../../utils/git-availability.js';
import { isGitAvailable } from '../../../git-clone.js';
import { exec, execFileSync } from 'node:child_process';
import {
  CaseDefaultGroupSchema,
  CaseOrderSchema,
  CreateCaseSchema,
  LinkCaseSchema,
  RenameCaseSchema,
} from '../../schemas.js';
import {
  assertSettingsWritable,
  mutateSettingsFile,
  settingsWriteErrorResponse,
  SettingsWriteRefusedError,
} from '../../settings-writer.js';
import { dropCaseSettings, renameCaseSettings } from '../../case-state-sync.js';
import { ownerLayoutKey } from '../../../tab-layout-persistence.js';
import { buildDockerRemoveCommand } from '../../../tmux-manager.js';
import { TabLayoutValidationError } from '../../../tab-layout.js';
import {
  CaseRenameError,
  isCaseSessionStarting,
  moveCaseFolder,
  moveClaudeHistory,
  renameInOrder,
  siblingPath,
  withCaseLock,
} from '../../../case-rename.js';
import fs from 'node:fs/promises';

const SAFE_CASE_NAME = /^[a-zA-Z0-9_-]+$/;

/**
 * Project a case's marker onto the wire shape `CaseInfo.agentCreated` carries.
 * `owner` stays server-side: the listings are already owner-scoped, and it is not
 * something the case list needs to publish.
 */
function agentCreatedInfo(marker: AgentCaseMarker): NonNullable<CaseInfo['agentCreated']> {
  return {
    createdAt: marker.createdAt,
    createdBy: marker.createdBy,
    ...(marker.parentSessionId ? { parentSessionId: marker.parentSessionId } : {}),
    ...(marker.parentSessionName ? { parentSessionName: marker.parentSessionName } : {}),
    ...(marker.mode ? { mode: marker.mode } : {}),
  };
}

/**
 * Is `name` a case the caller can see (the same rules as GET /api/cases and
 * resolveCasePath): an owned remote or Docker case, a linked case (admin or
 * single-user only), or a directory in the caller's own case space. Bounded:
 * a case folder on a mount that stopped answering still counts as there, like
 * the case list keeps listing it.
 */
async function caseVisibleToCaller(name: string, req: FastifyRequest): Promise<boolean> {
  if (!SAFE_CASE_NAME.test(name)) return false;
  const user = getAuthUser(req);
  if ((await readRemoteCases(CONCLAVEHUB_CONFIG_DIR)).some((c) => c.name === name && canAccessOwned(user, c.owner))) {
    return true;
  }
  if ((await readDockerCases(CONCLAVEHUB_CONFIG_DIR)).some((c) => c.name === name && canAccessOwned(user, c.owner))) {
    return true;
  }
  const linkedCases = await readLinkedCases();
  if (linkedCases[name] && (!isMultiUserMode() || isAdmin(req)))
    return (await probePath(linkedCases[name])) !== 'absent';
  const kind = await probePathKind(join(resolveCasesDir(user), name));
  return kind === 'directory' || kind === 'unknown';
}

/**
 * Initialize a clean Git repository on newly created case folders (best-effort) so Codex
 * workspace-write sandbox, Orca Parallel Git Worktrees, and Monaco Git Diff work from second zero.
 */
function initCaseGitRepo(casePath: string): void {
  if (!gitSpawnAllowed() || !isGitAvailable() || existsSync(join(casePath, '.git'))) return;
  try {
    // Skip if the chosen folder is already inside an enclosing Git repository.
    execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: casePath,
      stdio: 'ignore',
      timeout: 3_000,
    });
    return;
  } catch {
    /* not inside a git repo — proceed with git init */
  }
  try {
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: casePath, stdio: 'ignore', timeout: 5_000 });
    } catch {
      execFileSync('git', ['init'], { cwd: casePath, stdio: 'ignore', timeout: 5_000 });
    }
    const gitignorePath = join(casePath, '.gitignore');
    if (!existsSync(gitignorePath)) {
      writeFileSync(gitignorePath, FIRST_GITIGNORE, 'utf-8');
    }
    execFileSync('git', ['add', 'CLAUDE.md', '.gitignore'], { cwd: casePath, stdio: 'ignore', timeout: 5_000 });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=ConclaveHub',
        '-c',
        'user.email=conclavehub@local',
        'commit',
        '-m',
        'chore: initialize workspace',
      ],
      { cwd: casePath, stdio: 'ignore', timeout: 5_000 }
    );
  } catch {
    /* non-fatal if git config/commit fails in minimal environments */
  }
}

export function registerCaseCrudRoutes(app: FastifyInstance, ctx: CaseRouteContext): void {
  // ═══════════════════════════════════════════════════════════════
  // Case CRUD (list, create, link, detail, fix-plan)
  // ═══════════════════════════════════════════════════════════════

  // ========== List Cases ==========

  app.get('/api/cases', async (req): Promise<CaseInfo[]> => {
    const cases: CaseInfo[] = [];
    const user = getAuthUser(req);
    const admin = isAdmin(req);
    // Non-admins enumerate their OWN case space; admins see the shared CASES_DIR.
    const listBase = resolveCasesDir(user);

    // Get cases from the user's (or shared) cases dir
    try {
      const entries = await fs.readdir(listBase, { withFileTypes: true });
      for (const e of entries) {
        if (e.isDirectory() && SAFE_CASE_NAME.test(e.name)) {
          const casePath = join(listBase, e.name);
          // Only a directory ConclaveHub scaffolded for an agent spawn carries a marker,
          // so this stays absent for every human-created, linked or cloned case.
          const marker = await readAgentCaseMarker(casePath);
          cases.push({
            name: e.name,
            path: casePath,
            hasClaudeMd: await boundedPathExists(join(casePath, 'CLAUDE.md')),
            location: 'local',
            ...(marker ? { agentCreated: agentCreatedInfo(marker) } : {}),
          });
        }
      }
    } catch {
      // dir may not exist yet
    }

    // Linked cases (v1 registry has no owner) are admin-only in multi-user mode.
    const linkedCases = await readLinkedCases();
    const existingNames = new Set(cases.map((c) => c.name));
    if (admin) {
      for (const [name, path] of Object.entries(linkedCases)) {
        if (existingNames.has(name) || !SAFE_CASE_NAME.test(name)) continue;
        const state = await probePath(path);
        if (state === 'absent') continue;
        // An unreachable linked case (a dead network mount) stays listed and says
        // so: dropping it would read as "deleted" and invite a same-name local case.
        cases.push({
          name,
          path,
          hasClaudeMd: state === 'present' && (await boundedPathExists(join(path, 'CLAUDE.md'))),
          linked: true,
          location: 'linked-local',
          ...(state === 'unknown' ? { unreachable: true } : {}),
        });
      }
    }

    // Get remote cases (owner-scoped; legacy no-owner = admin-only)
    const remoteHosts = await readRemoteHosts(CONCLAVEHUB_CONFIG_DIR);
    const remoteHostMap = new Map(remoteHosts.map((host) => [host.id, host]));
    for (const remoteCase of await readRemoteCases(CONCLAVEHUB_CONFIG_DIR)) {
      const host = remoteHostMap.get(remoteCase.hostId);
      if (!host || !SAFE_CASE_NAME.test(remoteCase.name)) continue;
      if (!admin && !canAccessOwned(user, remoteCase.owner)) continue;
      existingNames.add(remoteCase.name);
      const remoteCaseInfo: CaseInfo = {
        name: remoteCase.name,
        path: remoteDisplayPath({ username: host.username, host: host.host, path: remoteCase.remotePath }),
        hasClaudeMd: false,
        location: 'remote',
        remote: {
          hostId: host.id,
          host: host.host,
          username: host.username,
          path: remoteCase.remotePath,
        },
      };
      const existingIndex = cases.findIndex((item) => item.name === remoteCase.name);
      if (existingIndex === -1) {
        cases.push(remoteCaseInfo);
      } else {
        cases[existingIndex] = remoteCaseInfo;
      }
    }

    // Get docker cases
    const dockerHosts = await readDockerHosts(CONCLAVEHUB_CONFIG_DIR);
    const dockerHostMap = new Map(dockerHosts.map((host) => [host.id, host]));
    for (const dockerCase of await readDockerCases(CONCLAVEHUB_CONFIG_DIR)) {
      const host = dockerHostMap.get(dockerCase.hostId);
      if (!host || !SAFE_CASE_NAME.test(dockerCase.name)) continue;
      if (!admin && !canAccessOwned(user, dockerCase.owner)) continue;
      existingNames.add(dockerCase.name);
      const container = dockerCase.container ?? dockerContainerName(dockerCase.name);
      const dockerCaseInfo: CaseInfo = {
        name: dockerCase.name,
        path: dockerDisplayPath({ container, path: dockerCase.hostWorkspacePath }),
        hasClaudeMd: await boundedPathExists(join(dockerCase.hostWorkspacePath, 'CLAUDE.md')),
        location: 'docker',
        docker: {
          hostId: host.id,
          container,
          image: host.image,
          path: dockerCase.hostWorkspacePath,
          containerWorkdir: dockerCase.containerWorkdir ?? dockerCase.hostWorkspacePath,
          network: host.network ?? 'bridge',
          ...(dockerCase.availableModes ? { availableModes: dockerCase.availableModes } : {}),
          ...(dockerCase.owned === false ? { owned: false } : {}),
        },
      };
      const existingIndex = cases.findIndex((item) => item.name === dockerCase.name);
      if (existingIndex === -1) {
        cases.push(dockerCaseInfo);
      } else {
        cases[existingIndex] = dockerCaseInfo;
      }
    }

    // Sort by persisted caseOrder from settings.json
    const settings = await readJsonConfig<Record<string, unknown>>(SETTINGS_PATH, 'settings', {});
    const caseOrder = Array.isArray(settings.caseOrder) ? (settings.caseOrder as string[]) : [];
    if (caseOrder.length > 0) {
      const orderMap = new Map(caseOrder.map((name, idx) => [name, idx]));
      cases.sort((a, b) => {
        const ai = orderMap.get(a.name) ?? Number.MAX_SAFE_INTEGER;
        const bi = orderMap.get(b.name) ?? Number.MAX_SAFE_INTEGER;
        return ai - bi;
      });
    }

    return cases;
  });

  // ========== Agent-created cases (cleanup listing) ==========

  /**
   * The scratch workspaces agent workers left behind, newest first.
   *
   * A long orchestration creates one case directory per worker, and deleting the
   * sessions does not remove them, so without this the only way to tell an agent's
   * `alpha`/`beta` from a real project was to remember which was which. Reads the same
   * marker `GET /api/cases` exposes and adds the two facts a human needs before
   * deleting a directory: whether a live session is still working in it, and when it
   * was last touched.
   *
   * ⚠️ Read-only on purpose: removal goes through the existing `DELETE /api/cases/:name`,
   * one name at a time, so this file keeps exactly one recursive-delete path. Scoped by
   * construction — it only ever walks the caller's own case space.
   */
  app.get('/api/cases/agent-created', async (req): Promise<ApiResponse<{ cases: AgentCaseSummary[] }>> => {
    const user = getAuthUser(req);
    const listBase = resolveCasesDir(user);
    const inUsePaths = new Set(
      Array.from(ctx.sessions.values())
        .filter((session) => canAccessOwned(user, session.owner))
        .map((session) => session.workingDir)
    );

    let entries;
    try {
      entries = await fs.readdir(listBase, { withFileTypes: true });
    } catch {
      return { success: true, data: { cases: [] } }; // case space not created yet
    }

    const summaries: AgentCaseSummary[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !SAFE_CASE_NAME.test(entry.name)) continue;
      const casePath = join(listBase, entry.name);
      const marker = await readAgentCaseMarker(casePath);
      if (!marker) continue;
      const modifiedAt = await fs
        .stat(casePath)
        .then((stat) => stat.mtime.toISOString())
        .catch(() => undefined);
      summaries.push({
        name: entry.name,
        path: casePath,
        ...agentCreatedInfo(marker),
        inUse: inUsePaths.has(casePath),
        ...(modifiedAt ? { modifiedAt } : {}),
      });
    }

    summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { success: true, data: { cases: summaries } };
  });

  /**
   * `POST /api/cases` with a `path`: create the folder (or fill an EMPTY existing one), scaffold it
   * exactly like a normal case, and register it in the linked-cases registry so it lists, resolves
   * and deletes (unlinks, never removes files) like any linked case. Everything is judged before
   * anything is written; a failure after the first write undoes what this call created.
   */
  async function createCaseInCustomFolder(
    name: string,
    description: string | undefined,
    customPath: string,
    req: FastifyRequest,
    reply: { code: (n: number) => unknown }
  ): Promise<ApiResponse<{ case: { name: string; path: string } }>> {
    const ownCasesDir = resolveCasesDir(getAuthUser(req));
    if (existsSync(join(ownCasesDir, name))) {
      reply.code(409);
      return createErrorResponse(
        ApiErrorCode.ALREADY_EXISTS,
        'A case with this name already exists in conclavehub-cases.'
      );
    }
    const linkedCases = await readLinkedCases();
    if (linkedCases[name]) {
      reply.code(409);
      return createErrorResponse(
        ApiErrorCode.ALREADY_EXISTS,
        `Case "${name}" is already linked to ${linkedCases[name]}`
      );
    }

    // The caller's own cases dir and the shared one (the same folder outside multi-user mode).
    const casesDirs = [...new Set([ownCasesDir, resolveCasesDir()])];
    const prepared = await prepareNewCasePath(customPath, { home: homedir(), dataDir: getDataDir(), casesDirs });
    if (!prepared.ok) {
      // A parent that did not answer is not a bad request: OPERATION_FAILED (422), like
      // POST /api/sessions for a workingDir on a dead mount.
      if (prepared.code === 'UNREACHABLE') {
        reply.code(422);
        return createErrorResponse(ApiErrorCode.OPERATION_FAILED, prepared.reason);
      }
      const status = prepared.code === 'NOT_FOUND' ? 404 : prepared.code === 'EXISTS' ? 409 : 400;
      reply.code(status);
      const code =
        prepared.code === 'NOT_FOUND'
          ? ApiErrorCode.NOT_FOUND
          : prepared.code === 'EXISTS'
            ? ApiErrorCode.ALREADY_EXISTS
            : ApiErrorCode.INVALID_INPUT;
      return createErrorResponse(code, prepared.reason);
    }
    const casePath = prepared.path;
    const alreadyAs = Object.entries(linkedCases).find(([, p]) => p === casePath)?.[0];
    if (alreadyAs) {
      reply.code(409);
      return createErrorResponse(ApiErrorCode.ALREADY_EXISTS, `That folder is already the case "${alreadyAs}"`);
    }

    const made: string[] = [];
    try {
      if (!prepared.existedEmpty) {
        mkdirSync(casePath);
        made.push(casePath);
      }
      mkdirSync(join(casePath, 'src'));
      made.push(join(casePath, 'src'));
      const templatePath = await ctx.getDefaultClaudeMdPath();
      writeFileSync(join(casePath, 'CLAUDE.md'), generateClaudeMd(name, description || '', templatePath));
      made.push(join(casePath, 'CLAUDE.md'));
      made.push(join(casePath, '.claude')); // before the write, so a half-written one is undone too
      await writeHooksConfig(casePath);

      // The check above ran before the scaffold; a case linked since then wins and this call is undone.
      await mutateLinkedCases((current) => {
        if (current[name]) throw linkedConflict(`Case "${name}" was just linked`);
        return { ...current, [name]: casePath };
      });
      // Last: once linked nothing is undone, so a refused link never leaves a .git in the user's folder.
      initCaseGitRepo(casePath);

      ctx.broadcast(SseEvent.CaseCreated, { name, path: casePath });
      return { success: true, data: { case: { name, path: casePath } } };
    } catch (err) {
      // Undo only what this call made. The whole folder if we created it, otherwise the scaffold
      // entries inside the empty folder the user picked; never anything else.
      for (const p of made.reverse()) await fs.rm(p, { recursive: true, force: true }).catch(() => undefined);
      if (isLinkedConflict(err)) {
        reply.code(409);
        return createErrorResponse(ApiErrorCode.ALREADY_EXISTS, getErrorMessage(err));
      }
      if (err instanceof LinkedCasesWriteRefusedError) {
        reply.code(409);
        return createErrorResponse(ApiErrorCode.CONFLICT, err.message);
      }
      reply.code(500);
      return createErrorResponse(ApiErrorCode.OPERATION_FAILED, getErrorMessage(err));
    }
  }

  app.post('/api/cases', async (req, reply): Promise<ApiResponse<{ case: { name: string; path: string } }>> => {
    const { name, description, path: customPath } = parseBody(CreateCaseSchema, req.body);

    // A custom folder writes outside the cases directory and registers the path in the shared,
    // ownerless linked-cases registry, so it carries the same bar as POST /api/cases/link.
    if (customPath !== undefined) {
      const denied = adminOnly(req, reply);
      if (denied) return denied;
      return createCaseInCustomFolder(name, description, customPath, req, reply);
    }

    const casePath = validatePathWithinBase(name, resolveCasesDir(getAuthUser(req)));
    if (!casePath) {
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Invalid case path');
    }

    if (existsSync(casePath)) {
      return createErrorResponse(ApiErrorCode.ALREADY_EXISTS, 'Case already exists');
    }

    try {
      mkdirSync(casePath, { recursive: true });
      mkdirSync(join(casePath, 'src'), { recursive: true });

      // Read settings to get custom template path
      const templatePath = await ctx.getDefaultClaudeMdPath();
      const claudeMd = generateClaudeMd(name, description || '', templatePath);
      writeFileSync(join(casePath, 'CLAUDE.md'), claudeMd);

      // Write .claude/settings.local.json with hooks for desktop notifications
      await writeHooksConfig(casePath);

      // Initialize a clean git repository so Codex sandbox, worktrees, and Git Diff work immediately.
      initCaseGitRepo(casePath);

      ctx.broadcast(SseEvent.CaseCreated, { name, path: casePath });

      return { success: true, data: { case: { name, path: casePath } } };
    } catch (err) {
      return createErrorResponse(ApiErrorCode.OPERATION_FAILED, getErrorMessage(err));
    }
  });

  // Link an existing folder as a case
  app.post('/api/cases/link', async (req, reply): Promise<ApiResponse<{ case: { name: string; path: string } }>> => {
    // Linking writes an arbitrary absolute path into the shared ownerless registry:
    // admin-only in multi-user mode (mirrors host CRUD + the admin-only GET listing).
    const denied = adminOnly(req, reply);
    if (denied) return denied;
    const { name, path: folderPath } = parseBody(LinkCaseSchema, req.body);

    // Expand ~ to home directory
    const expandedPath = folderPath.startsWith('~') ? join(homedir(), folderPath.slice(1)) : folderPath;

    // Validate the folder exists
    if (!existsSync(expandedPath)) {
      return createErrorResponse(ApiErrorCode.NOT_FOUND, `Folder not found: ${expandedPath}`);
    }

    // Check if case name already exists in CASES_DIR
    const casePath = join(resolveCasesDir(getAuthUser(req)), name);
    if (existsSync(casePath)) {
      return createErrorResponse(
        ApiErrorCode.ALREADY_EXISTS,
        'A case with this name already exists in conclavehub-cases.'
      );
    }

    // The name check and the write are one step, so two links of one name cannot both succeed.
    try {
      await mutateLinkedCases((current) => {
        if (current[name]) throw linkedConflict(`Case "${name}" is already linked to ${current[name]}`);
        return { ...current, [name]: expandedPath };
      });
      ctx.broadcast(SseEvent.CaseLinked, { name, path: expandedPath });
      return { success: true, data: { case: { name, path: expandedPath } } };
    } catch (err) {
      if (isLinkedConflict(err)) return createErrorResponse(ApiErrorCode.ALREADY_EXISTS, getErrorMessage(err));
      if (err instanceof LinkedCasesWriteRefusedError) return createErrorResponse(ApiErrorCode.CONFLICT, err.message);
      return createErrorResponse(ApiErrorCode.OPERATION_FAILED, getErrorMessage(err));
    }
  });

  // ========== Delete / Unlink Case ==========

  app.delete('/api/cases/:name', async (req): Promise<ApiResponse<{ name: string }>> => {
    const { name } = req.params as { name: string };
    const user = getAuthUser(req);
    // The caller's default session group for this case goes with it (best-effort:
    // a stale value is ignored at creation anyway).
    // An admin deleting another user's remote/Docker case clears that owner's too.
    const forgetCaseDefault = async (caseOwner?: string): Promise<void> => {
      // The shared run options (syncCaseState) are the admin's server-wide map: a non-admin's own case of
      // the same name must leave them alone. Best-effort, like the default group.
      if (isAdmin(req)) {
        await mutateSettingsFile((current) => {
          const rest = dropCaseSettings(current.caseSettings, name);
          return rest ? { ...current, caseSettings: rest } : undefined;
        }).catch(() => undefined);
      }
      const owners = new Set([ownerLayoutKey(ownerFor(req)), ...(caseOwner ? [ownerLayoutKey(caseOwner)] : [])]);
      for (const owner of owners) {
        try {
          await ctx.tabLayouts.forgetCaseDefaultGroup(owner, name);
        } catch {
          /* never blocks the delete */
        }
      }
    };

    if (!validatePathWithinBase(name, resolveCasesDir(user))) {
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Invalid case name');
    }

    // Fold ownership INTO the match (don't early-return): a non-owned same-named remote/
    // docker case is skipped so control falls through to the caller's own local delete.
    // canAccessOwned is all-true for admins/single-user, so flag-OFF stays byte-identical.
    const remoteCases = await readRemoteCases(CONCLAVEHUB_CONFIG_DIR);
    const remoteCase = remoteCases.find((item) => item.name === name && canAccessOwned(user, item.owner));
    if (remoteCase) {
      await writeRemoteCases(
        CONCLAVEHUB_CONFIG_DIR,
        remoteCases.filter((item) => !(item.name === name && canAccessOwned(user, item.owner)))
      );
      ctx.broadcast(SseEvent.CaseDeleted, { name, type: 'remote-unlinked' });
      await forgetCaseDefault(remoteCase.owner);
      return { success: true, data: { name } };
    }

    const dockerCases = await readDockerCases(CONCLAVEHUB_CONFIG_DIR);
    const dockerCase = dockerCases.find((item) => item.name === name && canAccessOwned(user, item.owner));
    if (dockerCase) {
      await writeDockerCases(
        CONCLAVEHUB_CONFIG_DIR,
        dockerCases.filter((item) => item !== dockerCase)
      );
      // Best-effort `docker rm -f` the per-case container (case-delete is the
      // explicit teardown that removes it; the bind-mounted workspace survives).
      // An ADOPTED container is skipped entirely: unlinking the case must leave
      // the user's own container running and untouched. The seed file is skipped
      // with it — adoption never wrote one.
      const host =
        dockerCase.owned === false
          ? undefined
          : (await readDockerHosts(CONCLAVEHUB_CONFIG_DIR)).find((item) => item.id === dockerCase.hostId);
      if (host) {
        const sessionDocker = toSessionDocker(host, dockerCase);
        try {
          exec(buildDockerRemoveCommand(sessionDocker), { timeout: 15_000 }, () => {});
        } catch {
          /* best-effort — never blocks the unlink */
        }
        // Remove the per-container claude-config seed file (account metadata copy).
        await fs
          .rm(join(dataPath('docker-seeds'), `${sessionDocker.containerName}.json`), { force: true })
          .catch(() => {});
      }
      ctx.broadcast(SseEvent.CaseDeleted, { name, type: 'docker-unlinked' });
      await forgetCaseDefault(dockerCase.owner);
      return { success: true, data: { name } };
    }

    // Check linked cases first — unlink only, don't delete the actual directory.
    // Linked cases carry no owner (admin-only WRITE in multi-user mode), so a non-admin
    // must not unlink one either; skip so control falls through to their local delete.
    const linkedCases = await readLinkedCases();
    if (linkedCases[name] && (!isMultiUserMode() || isAdmin(req))) {
      try {
        // Removes this one entry from the registry as it is now, keeping any linked since the read above.
        await mutateLinkedCases((current) => {
          if (!Object.hasOwn(current, name)) return undefined;
          const next = { ...current };
          delete next[name];
          return next;
        });
        ctx.broadcast(SseEvent.CaseDeleted, { name, type: 'unlinked' });
        await forgetCaseDefault();
        return { success: true, data: { name } };
      } catch (err) {
        if (err instanceof LinkedCasesWriteRefusedError) return createErrorResponse(ApiErrorCode.CONFLICT, err.message);
        return createErrorResponse(ApiErrorCode.OPERATION_FAILED, getErrorMessage(err));
      }
    }

    // Case in CASES_DIR — delete the entire directory
    const casePath = join(resolveCasesDir(getAuthUser(req)), name);
    if (!existsSync(casePath)) {
      return createErrorResponse(ApiErrorCode.NOT_FOUND, `Case "${name}" not found`);
    }

    try {
      await fs.rm(casePath, { recursive: true, force: true });
      ctx.broadcast(SseEvent.CaseDeleted, { name, type: 'deleted' });
      await forgetCaseDefault();
      return { success: true, data: { name } };
    } catch (err) {
      return createErrorResponse(ApiErrorCode.OPERATION_FAILED, getErrorMessage(err));
    }
  });

  // ========== Default session group ==========

  /**
   * The tab group new sessions of this case land in when the create request names
   * no group and no parent places them. Scoped to the caller's own tab layout: the
   * options are their groups, and a stored id that is no longer one of them reads
   * as Ungrouped (null); the read writes nothing (the next creation for the case
   * forgets it). Not admin-gated in multi-user mode: the
   * value is per owner (like the layout it points into), never server-wide.
   */
  app.get('/api/cases/:name/default-group', async (req, reply) => {
    const { name } = req.params as { name: string };
    if (!(await caseVisibleToCaller(name, req))) {
      return reply.code(404).send(createErrorResponse(ApiErrorCode.NOT_FOUND, `Case "${name}" not found`));
    }
    const view = await ctx.tabLayouts.caseDefaultGroup(ownerLayoutKey(ownerFor(req)), name);
    return { success: true, data: { caseName: name, ...view } };
  });

  app.put('/api/cases/:name/default-group', async (req, reply) => {
    const { name } = req.params as { name: string };
    const { groupId } = parseBody(CaseDefaultGroupSchema, req.body, 'Invalid default group');
    if (!(await caseVisibleToCaller(name, req))) {
      return reply.code(404).send(createErrorResponse(ApiErrorCode.NOT_FOUND, `Case "${name}" not found`));
    }
    try {
      const view = await ctx.tabLayouts.setCaseDefaultGroup(ownerLayoutKey(ownerFor(req)), name, groupId);
      return { success: true, data: { caseName: name, ...view } };
    } catch (err) {
      if (err instanceof TabLayoutValidationError) {
        return reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'That tab group does not exist'));
      }
      throw err;
    }
  });

  // ========== Rename Case ==========

  /**
   * Rename a case: its name and, with it, its folder.
   *
   * - A case under the cases directory IS its folder name, so it always moves.
   * - A linked case has an alias that is only a key in linked-cases.json; the real folder moves too only
   *   with `renameFolder: true` (it can be shared with other tools).
   * - Remote and Docker cases are not renamable here: their folder lives on another host or in a container
   *   whose name derives from the case name.
   *
   * ⚠️ Moving a folder that sessions have open is the dangerous part (see src/case-rename.ts): live
   * sessions in it are listed and refused (409 `requiresStop`) unless `stopSessions` is set, in which
   * case they are ended first. The folder is held by an in-process lock for the whole operation, so a
   * session cannot start in it half-moved.
   */
  app.post('/api/cases/:name/rename', async (req, reply) => {
    const { name } = req.params as { name: string };
    const user = getAuthUser(req);
    const body = parseBody(RenameCaseSchema, req.body);
    const newName = body.newName;
    const fail = (status: number, code: ApiErrorCode, message: string, extra: Record<string, unknown> = {}) => {
      reply.code(status);
      return { ...createErrorResponse(code, message), ...extra };
    };
    if (!SAFE_CASE_NAME.test(name) || !validatePathWithinBase(name, resolveCasesDir(user))) {
      return fail(400, ApiErrorCode.INVALID_INPUT, 'Invalid case name');
    }
    if (newName === name) return fail(400, ApiErrorCode.INVALID_INPUT, 'The new name is the same as the old one');

    // Remote and Docker cases first, so a same-named local case cannot be confused for them.
    const remoteCases = await readRemoteCases(CONCLAVEHUB_CONFIG_DIR);
    const dockerCases = await readDockerCases(CONCLAVEHUB_CONFIG_DIR);
    if (
      remoteCases.some((c) => c.name === name && canAccessOwned(user, c.owner)) ||
      dockerCases.some((c) => c.name === name && canAccessOwned(user, c.owner))
    ) {
      return fail(400, ApiErrorCode.INVALID_INPUT, 'Remote and Docker cases cannot be renamed here');
    }

    const casesBase = resolveCasesDir(user);
    const linkedCases = await readLinkedCases();
    const isLinked = Boolean(linkedCases[name]) && (!isMultiUserMode() || isAdmin(req));
    const oldPath = isLinked ? linkedCases[name] : join(casesBase, name);

    // The new name must be free in every namespace the list merges.
    const localTaken = existsSync(join(casesBase, newName));
    const taken =
      localTaken ||
      Boolean(linkedCases[newName]) ||
      remoteCases.some((c) => c.name === newName) ||
      dockerCases.some((c) => c.name === newName);
    if (taken) return fail(409, ApiErrorCode.ALREADY_EXISTS, `A case named "${newName}" already exists`);

    const state = await probePath(oldPath);
    if (state === 'absent') return fail(404, ApiErrorCode.NOT_FOUND, `Case "${name}" not found`);
    // An alias-only rename never touches the folder, so an unreachable one does not block it.
    if (state === 'unknown' && (!isLinked || body.renameFolder === true)) {
      return fail(503, ApiErrorCode.OPERATION_FAILED, describeUnknownPath('Case folder', oldPath, { pastCap: true }));
    }

    const moveFolder = !isLinked || body.renameFolder === true;
    const newPath = isLinked ? (moveFolder ? siblingPath(oldPath, newName) : oldPath) : join(casesBase, newName);
    if (moveFolder && newPath !== oldPath) {
      // probePath follows symlinks, so a dangling one reads as absent; moveCaseFolder would still refuse it
      // (it checks with lstat), but only after the sessions below were stopped. The probe answered for this
      // very path, so the lstat after it is not a first touch of an unreachable mount.
      const target = await probePath(newPath, { pastCap: true });
      const danglingLink =
        target === 'absent' &&
        (await fs.lstat(newPath).then(
          () => true,
          () => false
        ));
      if (target !== 'absent' || danglingLink) {
        return fail(409, ApiErrorCode.ALREADY_EXISTS, `A folder named ${newPath} already exists`);
      }
    }

    // Sessions with the folder open. Only a move disturbs them; an alias-only rename leaves them running.
    // Remote sessions carry the remote path as their workingDir, so they are not this folder's.
    const heldRoot = resolve(oldPath);
    const open = moveFolder
      ? Array.from(ctx.sessions.values()).filter((s) => {
          if (s.remote) return false;
          const dir = resolve(s.workingDir);
          return dir === heldRoot || dir.startsWith(heldRoot + sep);
        })
      : [];
    if (open.some((s) => !canAccessOwned(user, s.owner))) {
      return fail(403, ApiErrorCode.FORBIDDEN, "Another user's session has this case open");
    }
    // The admin's rename writes settings.json only after the sessions are ended and the folder moved, and
    // the writer refuses a file that is not a JSON object: check it by the writer's own rule now, so no
    // session is ended for a rename that cannot complete. Not between the starting check and the lock below.
    if (isAdmin(req)) {
      try {
        await assertSettingsWritable();
      } catch (err) {
        if (err instanceof SettingsWriteRefusedError) return fail(409, ApiErrorCode.CONFLICT, err.message);
        throw err;
      }
    }
    // A session being created in the folder is not in ctx.sessions yet, so it could be neither listed nor
    // stopped: it would start in the old path after the move. Checked in the same tick that takes the lock
    // below (nothing is awaited in between), and the Session constructor refuses the folder from then on.
    if (moveFolder && isCaseSessionStarting(oldPath)) {
      return fail(409, ApiErrorCode.CONFLICT, 'A session is starting in this case. Try again in a moment.', {
        renameCode: 'BUSY',
      });
    }
    if (open.length > 0 && !body.stopSessions) {
      return fail(
        409,
        ApiErrorCode.CONFLICT,
        `${open.length} live session${open.length === 1 ? ' has' : 's have'} this folder open. Stop them to rename it.`,
        { requiresStop: true, sessions: open.map((s) => ({ id: s.id, name: s.name })) }
      );
    }

    // Sessions really ended so far: an error after `stopSessions` still says how many are gone.
    let stopped = 0;
    try {
      await withCaseLock(oldPath, newPath, async () => {
        for (const s of open) {
          await ctx.cleanupSession(s.id, true, 'case_rename');
          stopped++;
        }
        if (moveFolder) await moveCaseFolder(oldPath, newPath);
        // The settings.json values this rename replaced, set only once it wrote them. A failure puts back
        // these keys alone, so a settings save that landed in between is kept.
        let settingsUndo: Record<string, unknown> | undefined;
        let sharedRenamed = false;
        try {
          // settings.json is server-wide and caseOrder/lastUsedCase name the admin's cases, so only the
          // admin's rename touches it (a non-admin's own rename must not rewrite someone else's list).
          // Written before linked-cases.json so a failure here leaves the registry untouched.
          if (isAdmin(req)) {
            const { before, after } = await mutateSettingsFile((existing) => {
              const order = renameInOrder(existing.caseOrder, name, newName);
              const last = existing.lastUsedCase === name ? newName : undefined;
              const picked = existing.lastPickedCase === name ? newName : undefined;
              // The shared run options (syncCaseState) follow the case to its new name.
              const shared = renameCaseSettings(existing.caseSettings, name, newName);
              if (!order && !last && !picked && !shared) return undefined;
              return {
                ...existing,
                ...(order ? { caseOrder: order } : {}),
                ...(last ? { lastUsedCase: last } : {}),
                ...(picked ? { lastPickedCase: picked } : {}),
                ...(shared ? { caseSettings: shared } : {}),
              };
            });
            if (after) {
              // caseSettings is undone by renaming its entry back (below), not by restoring the whole map, so a
              // per-case save from another device that landed since is kept.
              const keys = ['caseOrder', 'lastUsedCase', 'lastPickedCase'].filter((k) => after[k] !== before[k]);
              settingsUndo = Object.fromEntries(keys.map((k) => [k, before[k]]));
              sharedRenamed = after.caseSettings !== before.caseSettings;
            }
          }
          if (isLinked) {
            // Checked again where the entry is written: the checks above ran before the sessions were
            // stopped and the folder moved. A failed write leaves the registry as it was.
            await mutateLinkedCases((current) => {
              if (current[newName]) throw new CaseRenameError('EXISTS', `A case named "${newName}" already exists`);
              if (current[name] !== oldPath) {
                throw new CaseRenameError('BUSY', `Case "${name}" was changed while it was being renamed`);
              }
              const links = { ...current };
              delete links[name];
              links[newName] = newPath;
              return links;
            });
          }
        } catch (err) {
          // The folder moved but the registries did not follow: put settings.json and the folder back
          // rather than leave a case whose name and folder disagree.
          const undo = settingsUndo;
          if (undo) {
            await mutateSettingsFile((current) => {
              const back = sharedRenamed ? renameCaseSettings(current.caseSettings, newName, name) : null;
              return { ...current, ...undo, ...(back ? { caseSettings: back } : {}) };
            }).catch(() => {});
          }
          if (moveFolder) {
            const movedBack = await fs.rename(newPath, oldPath).then(
              () => true,
              () => false
            );
            if (!movedBack) {
              throw new Error(`${getErrorMessage(err)}. The folder could not be moved back and is now at ${newPath}.`);
            }
          }
          throw err;
        }
        if (moveFolder) await moveClaudeHistory(oldPath, newPath);
        // The owner's default session group is keyed by case name: carry it over, best effort.
        const layoutOwner = ownerLayoutKey(ownerFor(req));
        try {
          const { groupId } = await ctx.tabLayouts.caseDefaultGroup(layoutOwner, name);
          if (groupId) await ctx.tabLayouts.setCaseDefaultGroup(layoutOwner, newName, groupId);
        } catch {
          /* the group is a convenience; the rename already happened */
        }
        await ctx.tabLayouts.forgetCaseDefaultGroup(layoutOwner, name).catch(() => undefined);
      });
      ctx.broadcast(SseEvent.CaseRenamed, { oldName: name, newName, oldPath, newPath, folderMoved: moveFolder });
      return {
        success: true,
        data: { oldName: name, newName, oldPath, newPath, folderMoved: moveFolder, stoppedSessions: open.length },
      };
    } catch (err) {
      if (err instanceof CaseRenameError) {
        const status = err.code === 'BUSY' ? 409 : err.code === 'EXISTS' ? 409 : err.code === 'LOCKED' ? 423 : 400;
        const code =
          err.code === 'EXISTS'
            ? ApiErrorCode.ALREADY_EXISTS
            : err.code === 'BUSY'
              ? ApiErrorCode.CONFLICT
              : ApiErrorCode.OPERATION_FAILED;
        return fail(status, code, err.message, { renameCode: err.code, stoppedSessions: stopped });
      }
      if (err instanceof LinkedCasesWriteRefusedError) {
        return fail(409, ApiErrorCode.CONFLICT, err.message, { stoppedSessions: stopped });
      }
      return fail(500, ApiErrorCode.OPERATION_FAILED, getErrorMessage(err), { stoppedSessions: stopped });
    }
  });

  // ========== Reorder Cases ==========

  app.put('/api/cases/order', async (req, reply): Promise<ApiResponse<{ order: string[] }> | undefined> => {
    // `caseOrder` is ONE list in the server-wide settings.json, read by every user's
    // GET /api/cases, so a non-admin's reorder would replace everyone's order (and
    // publish their case names to every user through GET /api/settings). Admin-only in
    // multi-user mode, like PUT /api/settings; a per-user order would need per-user
    // storage. No-op in single-user mode.
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    const { order } = parseBody(CaseOrderSchema, req.body, 'Invalid order data');

    try {
      await mutateSettingsFile((current) => ({ ...current, caseOrder: order }));
      ctx.broadcast(SseEvent.CaseOrderChanged, { order });
      return { success: true, data: { order } };
    } catch (err) {
      return settingsWriteErrorResponse(err);
    }
  });

  app.get('/api/cases/:name', async (req) => {
    const { name } = req.params as { name: string };

    if (!validatePathWithinBase(name, resolveCasesDir(getAuthUser(req)))) {
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Invalid case name');
    }

    // Fold ownership INTO the match (don't early-return): a non-owned same-named remote/
    // docker case is skipped so control falls through to the caller's own LOCAL case
    // (remote/docker names are globally unique, local names per-user). No metadata is
    // disclosed for a foreign case. canAccessOwned is allow-all for admins/single-user.
    const remoteCases = await readRemoteCases(CONCLAVEHUB_CONFIG_DIR);
    const remoteCase = remoteCases.find((item) => item.name === name && canAccessOwned(getAuthUser(req), item.owner));
    if (remoteCase) {
      const host = (await readRemoteHosts(CONCLAVEHUB_CONFIG_DIR)).find((item) => item.id === remoteCase.hostId);
      if (!host) return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Remote host not found');
      return {
        name,
        path: remoteDisplayPath({ username: host.username, host: host.host, path: remoteCase.remotePath }),
        hasClaudeMd: false,
        location: 'remote',
        remote: {
          hostId: host.id,
          host: host.host,
          username: host.username,
          path: remoteCase.remotePath,
        },
      };
    }

    const dockerCase = (await readDockerCases(CONCLAVEHUB_CONFIG_DIR)).find(
      (item) => item.name === name && canAccessOwned(getAuthUser(req), item.owner)
    );
    if (dockerCase) {
      const host = (await readDockerHosts(CONCLAVEHUB_CONFIG_DIR)).find((item) => item.id === dockerCase.hostId);
      if (!host) return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Docker host not found');
      const container = dockerCase.container ?? dockerContainerName(dockerCase.name);
      return {
        name,
        path: dockerDisplayPath({ container, path: dockerCase.hostWorkspacePath }),
        hasClaudeMd: await boundedPathExists(join(dockerCase.hostWorkspacePath, 'CLAUDE.md')),
        location: 'docker',
        docker: {
          hostId: host.id,
          container,
          image: host.image,
          path: dockerCase.hostWorkspacePath,
          containerWorkdir: dockerCase.containerWorkdir ?? dockerCase.hostWorkspacePath,
          network: host.network ?? 'bridge',
          ...(dockerCase.owned === false ? { owned: false } : {}),
        },
      };
    }

    const casePath = await resolveCasePath(name, getAuthUser(req));
    const linked = casePath !== join(resolveCasesDir(getAuthUser(req)), name);

    // NOT_FOUND means DEFINITELY absent: the Run button creates a case on it, so
    // a path that merely did not answer (a dead network mount) must never get it.
    // One path, asked for explicitly: probe it even while unrelated mounts are dead.
    const state = await probePath(casePath, { pastCap: true });
    if (state === 'absent') {
      return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Case not found');
    }
    if (state === 'unknown') {
      // The linked registry knows where the case lives, so say where, and that
      // it is not answering. A local case has no such record to fall back on.
      if (!linked) {
        return createErrorResponse(
          ApiErrorCode.OPERATION_FAILED,
          describeUnknownPath('Case folder', casePath, { pastCap: true })
        );
      }
      return { name, path: casePath, hasClaudeMd: false, linked: true, unreachable: true };
    }

    return {
      name,
      path: casePath,
      // Probed like the folder above, or a healthy case reads as having no CLAUDE.md under the cap.
      hasClaudeMd: (await probePath(join(casePath, 'CLAUDE.md'), { pastCap: true })) === 'present',
      ...(linked && { linked: true }),
    };
  });
}
