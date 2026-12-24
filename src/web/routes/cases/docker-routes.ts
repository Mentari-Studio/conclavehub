/**
 * @fileoverview Docker hosts, and cases that run in a container.
 */
import { adminOnly, type CaseRouteContext, CONCLAVEHUB_CONFIG_DIR, readLinkedCases } from './shared.js';
import { dataPath } from '../../../config/instance.js';
import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { PACKAGE_ROOT } from '../../../package-root.js';
import { type EventPort } from '../../ports/index.js';
import {
  ApiErrorCode,
  type ApiResponse,
  createErrorResponse,
  type DockerHost,
  getErrorMessage,
  type SessionDocker,
  type SessionMode,
} from '../../../types.js';
import {
  type AdoptedContainerProbe,
  browseInContainer,
  checkDockerAvailable,
  checkDockerImagePresent,
  checkDockerTmuxAvailable,
  classifyAdoptContainerConflict,
  DEFAULT_AGENT_IMAGE,
  dockerAdoptProbeModes,
  type DockerBrowseResult,
  type DockerContainerInfo,
  dockerContainerName,
  ensureAgentBaseImage,
  listDockerContainers,
  probeAdoptableContainer,
  readDockerCases,
  readDockerHosts,
  removeDockerContainer,
  toSessionDocker,
  writeDockerCases,
  writeDockerHosts,
} from '../../../docker-hosts.js';
import { SseEvent } from '../../sse-events.js';
import { isMultiUserMode } from '../../../config/multiuser.js';
import {
  canAccessOwned,
  getAuthUser,
  isAdmin,
  isWorkingDirAllowed,
  ownerFor,
  parseBody,
  resolveCasesDir,
  validatePathWithinBase,
} from '../../route-helpers.js';
import {
  DockerAdoptPreflightSchema,
  DockerBrowseSchema,
  DockerCaseAdoptSchema,
  DockerCaseLinkSchema,
  DockerExportSchema,
  DockerHostSchema,
  DockerImportSchema,
  DockerQuickCreateSchema,
} from '../../schemas.js';
import { readRemoteCases } from '../../../remote-hosts.js';
import { generateClaudeMd } from '../../../templates/claude-md.js';
import { writeHooksConfig } from '../../../hooks-config.js';
import { exportBundleName, exportDockerCase, importDockerBundle, listDockerExports } from '../../../docker-export.js';
import { FastifyInstance } from 'fastify';
import fs from 'node:fs/promises';

const DOCKER_EXPORTS_DIR = dataPath('docker-exports');

/** Auto-created host profile for the one-click "Run in Docker" case flow. */
const DEFAULT_DOCKER_HOST_ID = 'default';

/** App version for export manifests (best-effort read of package.json). */
const APP_VERSION = (() => {
  try {
    return (JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf-8')).version as string) || 'unknown';
  } catch {
    return 'unknown';
  }
})();

/**
 * Gate a docker case on its base image, AUTO-BUILDING the default image on first
 * use so a missing image is never a blocker (the user's ask: "create it when it's
 * used for the first time"). Present image → verify tmux (hard prerequisite).
 * Default image missing → kick off a BACKGROUND build with SSE progress and return
 * `imageBuilding: true` (the case is created regardless; first launch awaits the
 * same dedup'd build). Custom image missing → a real error (we can't build a
 * foreign ref, and `--pull=never` forbids pulling).
 */
async function ensureCaseImage(
  broadcast: EventPort['broadcast'],
  sessionDocker: SessionDocker,
  name: string
): Promise<{ ok: true; imageBuilding: boolean } | { ok: false; error: string }> {
  if (await checkDockerImagePresent(sessionDocker, sessionDocker.image)) {
    const tmuxCheck = await checkDockerTmuxAvailable(sessionDocker);
    if (!tmuxCheck.ok) return { ok: false, error: tmuxCheck.error || 'base image is missing tmux' };
    return { ok: true, imageBuilding: false };
  }
  if (sessionDocker.image !== DEFAULT_AGENT_IMAGE) {
    return {
      ok: false,
      error: `base image ${sessionDocker.image} not present; only ${DEFAULT_AGENT_IMAGE} is auto-built. Build or pull it first.`,
    };
  }
  broadcast(SseEvent.DockerImageBuildStarted, { name, image: sessionDocker.image });
  void ensureAgentBaseImage(sessionDocker, sessionDocker.image, {
    onProgress: (line) => broadcast(SseEvent.DockerImageBuildProgress, { name, line }),
  })
    .then((r) =>
      broadcast(r.ok ? SseEvent.DockerImageBuildComplete : SseEvent.DockerImageBuildFailed, {
        name,
        image: sessionDocker.image,
        error: r.error,
      })
    )
    .catch((err) =>
      broadcast(SseEvent.DockerImageBuildFailed, { name, image: sessionDocker.image, error: getErrorMessage(err) })
    );
  return { ok: true, imageBuilding: true };
}

export function registerDockerCaseRoutes(app: FastifyInstance, ctx: CaseRouteContext): void {
  // ========== Docker hosts + docker cases (COD-Docker) ==========

  // Hosts are machine-level infra config (images/mounts/env): non-admins get an empty
  // list in multi-user mode, matching the admin-only write side. No-op otherwise.
  app.get('/api/docker-hosts', async (req) =>
    isMultiUserMode() && !isAdmin(req) ? [] : readDockerHosts(CONCLAVEHUB_CONFIG_DIR)
  );

  app.post('/api/docker-hosts', async (req, reply): Promise<ApiResponse<{ host: unknown }>> => {
    const denied = adminOnly(req, reply);
    if (denied) return denied;
    const host = parseBody(DockerHostSchema, req.body);
    const hosts = await readDockerHosts(CONCLAVEHUB_CONFIG_DIR);
    if (hosts.some((item) => item.id === host.id)) {
      return createErrorResponse(ApiErrorCode.ALREADY_EXISTS, 'Docker host already exists');
    }
    await writeDockerHosts(CONCLAVEHUB_CONFIG_DIR, [...hosts, host]);
    return { success: true, data: { host } };
  });

  app.put('/api/docker-hosts/:id', async (req, reply): Promise<ApiResponse<{ host: unknown }>> => {
    const denied = adminOnly(req, reply);
    if (denied) return denied;
    const { id } = req.params as { id: string };
    const host = parseBody(DockerHostSchema, { ...(req.body as object), id });
    const hosts = await readDockerHosts(CONCLAVEHUB_CONFIG_DIR);
    const index = hosts.findIndex((item) => item.id === id);
    if (index === -1) return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Docker host not found');
    const next = [...hosts];
    next[index] = host;
    await writeDockerHosts(CONCLAVEHUB_CONFIG_DIR, next);
    return { success: true, data: { host } };
  });

  app.delete('/api/docker-hosts/:id', async (req, reply): Promise<ApiResponse<{ id: string }>> => {
    const denied = adminOnly(req, reply);
    if (denied) return denied;
    const { id } = req.params as { id: string };
    const cases = await readDockerCases(CONCLAVEHUB_CONFIG_DIR);
    if (cases.some((item) => item.hostId === id)) {
      return createErrorResponse(ApiErrorCode.OPERATION_FAILED, 'Docker host is still used by docker cases');
    }
    const hosts = await readDockerHosts(CONCLAVEHUB_CONFIG_DIR);
    await writeDockerHosts(
      CONCLAVEHUB_CONFIG_DIR,
      hosts.filter((item) => item.id !== id)
    );
    return { success: true, data: { id } };
  });

  app.post(
    '/api/cases/docker-link',
    async (
      req
    ): Promise<
      ApiResponse<{ case: unknown; capsEnforced?: boolean; isDesktop?: boolean; imageBuilding?: boolean }>
    > => {
      const dockerCase = {
        ...parseBody(DockerCaseLinkSchema, req.body),
        type: 'docker' as const,
        owner: ownerFor(req),
      };
      const hosts = await readDockerHosts(CONCLAVEHUB_CONFIG_DIR);
      const host = hosts.find((item) => item.id === dockerCase.hostId);
      if (!host) return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Docker host not found');

      const linkedCases = await readLinkedCases();
      const dockerCases = await readDockerCases(CONCLAVEHUB_CONFIG_DIR);
      if (
        dockerCases.some((item) => item.name === dockerCase.name) ||
        linkedCases[dockerCase.name] ||
        existsSync(join(resolveCasesDir(getAuthUser(req)), dockerCase.name))
      ) {
        return createErrorResponse(ApiErrorCode.ALREADY_EXISTS, 'Case already exists');
      }

      // Confine the bind-mounted workspace to the caller's own space BEFORE creating it
      // (also removes the arbitrary-dir-creation primitive). No-op for admins/single-user.
      if (!isWorkingDirAllowed(getAuthUser(req), dockerCase.hostWorkspacePath)) {
        return createErrorResponse(ApiErrorCode.FORBIDDEN, 'hostWorkspacePath is outside your workspace');
      }

      // The workspace is a REAL host directory (bind-mounted into the container), so
      // create it now if missing. Scaffolding (.claude/settings.local.json + CLAUDE.md)
      // is written by quick-start on first launch, matching local-case behaviour.
      if (!existsSync(dockerCase.hostWorkspacePath)) {
        try {
          mkdirSync(dockerCase.hostWorkspacePath, { recursive: true });
        } catch (err) {
          return createErrorResponse(
            ApiErrorCode.OPERATION_FAILED,
            `Could not create workspace: ${getErrorMessage(err)}`
          );
        }
      }

      // Courtesy validation: docker daemon must be reachable. The base image is
      // auto-built on first use (default image) rather than being a link-time
      // blocker, so a missing image kicks off a background build instead of erroring.
      const availability = await checkDockerAvailable(host.engine);
      if (!availability.ok) {
        return createErrorResponse(
          ApiErrorCode.OPERATION_FAILED,
          availability.error || 'docker daemon is not available'
        );
      }
      const imageGate = await ensureCaseImage(ctx.broadcast, toSessionDocker(host, dockerCase), dockerCase.name);
      if (!imageGate.ok) {
        return createErrorResponse(ApiErrorCode.OPERATION_FAILED, imageGate.error);
      }

      await writeDockerCases(CONCLAVEHUB_CONFIG_DIR, [...dockerCases, dockerCase]);
      ctx.broadcast(SseEvent.CaseLinked, {
        name: dockerCase.name,
        path: dockerCase.hostWorkspacePath,
        type: 'docker',
      });
      return {
        success: true,
        data: {
          case: dockerCase,
          capsEnforced: availability.capsEnforced,
          isDesktop: availability.isDesktop,
          imageBuilding: imageGate.imageBuilding,
        },
      };
    }
  );

  /**
   * ADOPT an already-running container (`owned: false`). The mirror of the
   * remote-SSH attach path: ConclaveHub execs into a container the user built and
   * runs, and never creates, starts, stops, restarts or removes it.
   *
   * Everything here is read-only toward the container. The preflight refuses at
   * LINK time — missing, stopped, or no tmux inside — because the alternative is
   * failing at session launch, where the only ways out would be a dead pane or
   * starting a container we do not own. There is no image gate and no
   * `ensureCaseImage`: adoption never runs `docker create`, so the container's
   * image is the user's business.
   */
  app.post(
    '/api/cases/docker-adopt',
    async (req, reply): Promise<ApiResponse<{ case: unknown; image?: string; availableModes?: SessionMode[] }>> => {
      // ⚠️ Admin-only in multi-user mode, unlike `docker-link` right above. Linking
      // creates OUR container, whose only bind mount is a workspace `isWorkingDirAllowed`
      // has already confined. Adoption names a container someone else built, and its
      // mounts are whatever its owner gave it — a container mounting `/` hands the
      // adopter a shell over the whole host, which is exactly the workspace scoping this
      // mode exists to enforce. Same machine-level reasoning as the docker HOST routes.
      const denied = adminOnly(req, reply);
      if (denied) return denied;
      const dockerCase = {
        ...parseBody(DockerCaseAdoptSchema, req.body),
        type: 'docker' as const,
        owner: ownerFor(req),
        owned: false as const,
      };
      const host = (await readDockerHosts(CONCLAVEHUB_CONFIG_DIR)).find((item) => item.id === dockerCase.hostId);
      if (!host) return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Docker host not found');

      const linkedCases = await readLinkedCases();
      const dockerCases = await readDockerCases(CONCLAVEHUB_CONFIG_DIR);
      if (
        dockerCases.some((item) => item.name === dockerCase.name) ||
        linkedCases[dockerCase.name] ||
        existsSync(join(resolveCasesDir(getAuthUser(req)), dockerCase.name))
      ) {
        return createErrorResponse(ApiErrorCode.ALREADY_EXISTS, 'Case already exists');
      }
      // One container may back SEVERAL adopted cases, each pointing at a different
      // directory inside it. What still blocks it, and why, lives in
      // classifyAdoptContainerConflict — note that none of it is about the shared
      // in-container tmux server, which is safe precisely because sessions there
      // are named per SESSION id (`conclavehub-dkr-<id8>`), never per case.
      const container = dockerCase.container;
      const conflict = classifyAdoptContainerConflict({
        container,
        containerWorkdir: dockerCase.containerWorkdir ?? dockerCase.hostWorkspacePath,
        existing: dockerCases,
        canAccess: (owner) => canAccessOwned(getAuthUser(req), owner),
      });
      if (conflict?.kind === 'owned-case') {
        return createErrorResponse(
          ApiErrorCode.ALREADY_EXISTS,
          `Container "${container}" belongs to case "${conflict.caseName}", which ConclaveHub created and whose lifecycle it manages. Adopt a container you started yourself, or open that case directly.`
        );
      }
      if (conflict?.kind === 'other-owner') {
        return createErrorResponse(
          ApiErrorCode.FORBIDDEN,
          `Container "${container}" is already adopted by another user.`
        );
      }
      if (conflict?.kind === 'duplicate') {
        return createErrorResponse(
          ApiErrorCode.ALREADY_EXISTS,
          `Case "${conflict.caseName}" already adopts "${container}" at that same directory. Point this one at another directory inside the container.`
        );
      }

      if (!isWorkingDirAllowed(getAuthUser(req), dockerCase.hostWorkspacePath)) {
        return createErrorResponse(ApiErrorCode.FORBIDDEN, 'hostWorkspacePath is outside your workspace');
      }
      // The workspace must ALREADY exist: it mirrors a path inside a container we
      // did not create, so silently mkdir-ing it would invent a host directory that
      // does not correspond to whatever is actually mounted there.
      if (!existsSync(dockerCase.hostWorkspacePath)) {
        return createErrorResponse(
          ApiErrorCode.INVALID_INPUT,
          'hostWorkspacePath does not exist. Adoption mirrors an existing container, so point this at the real host directory already mounted into it.'
        );
      }

      const availability = await checkDockerAvailable(host.engine);
      if (!availability.ok) {
        return createErrorResponse(
          ApiErrorCode.OPERATION_FAILED,
          availability.error || 'docker daemon is not available'
        );
      }
      // The container workdir is validated INSIDE the container. It defaults to
      // hostWorkspacePath only because that is what an owned container's bind
      // mount guarantees; adoption mounts nothing, so the probe has to prove it.
      const adoptDocker = toSessionDocker(host, dockerCase);
      const probe = await probeAdoptableContainer(adoptDocker, dockerAdoptProbeModes(), adoptDocker.containerWorkdir);
      if (!probe.ok) {
        return createErrorResponse(ApiErrorCode.OPERATION_FAILED, probe.error || 'container is not adoptable');
      }

      // Persist what the container actually has: the run-mode picker gates on
      // HOST CLIs, which is the wrong question for a case whose agents run inside
      // a container the host knows nothing about.
      const adoptedCase = { ...dockerCase, availableModes: probe.availableModes };
      await writeDockerCases(CONCLAVEHUB_CONFIG_DIR, [...dockerCases, adoptedCase]);
      ctx.broadcast(SseEvent.CaseLinked, {
        name: adoptedCase.name,
        path: adoptedCase.hostWorkspacePath,
        type: 'docker',
      });
      return {
        success: true,
        data: { case: adoptedCase, image: probe.image, availableModes: probe.availableModes },
      };
    }
  );

  /**
   * Preflight an existing container WITHOUT linking anything, so the UI can tell
   * the user "not running" / "no tmux" / "codex present, claude missing" before
   * they commit to a case name. Read-only; never touches container lifecycle.
   */
  /**
   * Containers on the host's engine, for the adoption picker. Read-only and
   * best-effort (mirror of the remote `:hostId/sessions` discovery route): an
   * unreachable daemon yields an empty list rather than an error, because the
   * container name is a free-text field the user can always type by hand.
   */
  app.get(
    '/api/docker-hosts/:hostId/containers',
    async (req, reply): Promise<ApiResponse<{ containers: DockerContainerInfo[] }>> => {
      // Enumerating every container on the engine is machine-level information (names,
      // images, uptime), so it follows the docker-host policy rather than the case one.
      const denied = adminOnly(req, reply);
      if (denied) return denied;
      const { hostId } = req.params as { hostId: string };
      const host = (await readDockerHosts(CONCLAVEHUB_CONFIG_DIR)).find((item) => item.id === hostId);
      if (!host) return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Docker host not found');
      const containers = await listDockerContainers({
        engine: host.engine ?? 'docker',
        context: host.context,
        daemonHost: host.daemonHost,
      });
      return { success: true, data: { containers } };
    }
  );

  /**
   * Browse a directory INSIDE a container, for the adoption form's
   * container-workdir picker. The host picker cannot answer this: for an adopted
   * container nothing is mounted at a matching host path, so the field would
   * otherwise be typed blind. Read-only — one `ls` through `docker exec`.
   */
  app.post('/api/docker-cases/browse', async (req, reply): Promise<ApiResponse<DockerBrowseResult>> => {
    // Reads a directory listing inside an ARBITRARY named container, so it is gated with
    // the adopt flow it serves rather than with the (owner-scoped) case file routes.
    const denied = adminOnly(req, reply);
    if (denied) return denied;
    const body = parseBody(DockerBrowseSchema, req.body);
    const host = (await readDockerHosts(CONCLAVEHUB_CONFIG_DIR)).find((item) => item.id === body.hostId);
    if (!host) return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Docker host not found');
    const result = await browseInContainer(
      {
        engine: host.engine ?? 'docker',
        context: host.context,
        daemonHost: host.daemonHost,
        containerName: body.container,
      },
      body.path || '/'
    );
    return { success: true, data: result };
  });

  app.post('/api/docker-cases/adopt-preflight', async (req, reply): Promise<ApiResponse<AdoptedContainerProbe>> => {
    const body = parseBody(DockerAdoptPreflightSchema, req.body);
    const dockerCases = await readDockerCases(CONCLAVEHUB_CONFIG_DIR);
    // ⚠️ NOT plain `adminOnly`, unlike the two routes above: the run menu probes this for
    // every docker case to learn which CLIs the CONTAINER has, so an admin-only gate would
    // hide every agent mode from a non-admin's own docker case. A non-admin may therefore
    // probe a container ALREADY linked to a case they can access — never an arbitrary one,
    // which is the adopt-time question and stays admin-only with the rest of that flow.
    if (!isAdmin(req)) {
      const owns = dockerCases.some(
        (item) =>
          (item.container ?? dockerContainerName(item.name)) === body.container &&
          canAccessOwned(getAuthUser(req), item.owner)
      );
      if (!owns) {
        reply.code(403);
        return createErrorResponse(ApiErrorCode.FORBIDDEN, 'Admin only in multi-user mode');
      }
    }
    const host = (await readDockerHosts(CONCLAVEHUB_CONFIG_DIR)).find((item) => item.id === body.hostId);
    if (!host) return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Docker host not found');
    const probe = await probeAdoptableContainer(
      {
        engine: host.engine ?? 'docker',
        context: host.context,
        daemonHost: host.daemonHost,
        containerName: body.container,
      },
      dockerAdoptProbeModes(),
      body.containerWorkdir
    );
    return { success: true, data: probe };
  });

  // One-click "Run in Docker": create a NORMAL case (folder in CASES_DIR, scaffolded)
  // AND link it to a hardened container with default settings, auto-provisioning a
  // shared `default` docker host so the user never touches host/image/network fields.
  app.post(
    '/api/cases/docker-quickcreate',
    async (
      req
    ): Promise<
      ApiResponse<{ case: unknown; capsEnforced?: boolean; isDesktop?: boolean; imageBuilding?: boolean }>
    > => {
      const body = parseBody(DockerQuickCreateSchema, req.body);
      const { name, description } = body;
      const casePath = validatePathWithinBase(name, resolveCasesDir(getAuthUser(req)));
      if (!casePath) return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Invalid case path');

      // Collision across every case kind.
      const linkedCases = await readLinkedCases();
      const dockerCases = await readDockerCases(CONCLAVEHUB_CONFIG_DIR);
      const remoteCases = await readRemoteCases(CONCLAVEHUB_CONFIG_DIR);
      if (
        existsSync(casePath) ||
        dockerCases.some((item) => item.name === name) ||
        remoteCases.some((item) => item.name === name) ||
        linkedCases[name]
      ) {
        return createErrorResponse(ApiErrorCode.ALREADY_EXISTS, 'Case already exists');
      }

      // The checkbox alone (no overrides) uses the shared `default` host; any tweaked
      // setting gets a dedicated per-case host so it never mutates the shared default.
      const hasOverrides = !!(
        body.image ||
        body.network ||
        body.networkName ||
        body.memory ||
        body.cpus ||
        body.gpus ||
        body.mountCredentials !== undefined
      );
      const resources: { memory?: string; cpus?: string } = {};
      if (body.memory) resources.memory = body.memory;
      if (body.cpus) resources.cpus = body.cpus;
      const desiredHost: DockerHost = {
        id: hasOverrides ? `q-${name}` : DEFAULT_DOCKER_HOST_ID,
        label: hasOverrides ? `Case: ${name}` : 'Default',
        image: body.image || DEFAULT_AGENT_IMAGE,
        network: body.network || 'bridge',
        ...(body.networkName ? { networkName: body.networkName } : {}),
        ...(Object.keys(resources).length ? { resources } : {}),
        ...(body.gpus ? { gpus: body.gpus } : {}),
        mountCredentials: body.mountCredentials ?? true,
        resumeOnStart: true,
        hooksEnabled: true,
      };
      const hosts = await readDockerHosts(CONCLAVEHUB_CONFIG_DIR);
      const existing = hosts.find((item) => item.id === desiredHost.id);
      // Reuse the shared default if present; create/refresh a per-case host for overrides.
      const host = existing && !hasOverrides ? existing : desiredHost;
      if (!existing) {
        await writeDockerHosts(CONCLAVEHUB_CONFIG_DIR, [...hosts, desiredHost]);
      } else if (hasOverrides) {
        await writeDockerHosts(
          CONCLAVEHUB_CONFIG_DIR,
          hosts.map((h) => (h.id === desiredHost.id ? desiredHost : h))
        );
      }

      // Probe the daemon BEFORE scaffolding so a missing docker surfaces a clear
      // error instead of leaving an orphaned case folder. The base image is NOT a
      // blocker: a missing default image auto-builds in the background on first use.
      const availability = await checkDockerAvailable(host.engine);
      if (!availability.ok) {
        return createErrorResponse(
          ApiErrorCode.OPERATION_FAILED,
          availability.error || 'docker daemon is not available'
        );
      }
      const dockerCase = {
        name,
        type: 'docker' as const,
        hostId: host.id,
        hostWorkspacePath: casePath,
        owner: ownerFor(req),
      };
      const imageGate = await ensureCaseImage(ctx.broadcast, toSessionDocker(host, dockerCase), name);
      if (!imageGate.ok) {
        return createErrorResponse(ApiErrorCode.OPERATION_FAILED, imageGate.error);
      }

      // Scaffold the case folder exactly like a normal case.
      try {
        mkdirSync(casePath, { recursive: true });
        mkdirSync(join(casePath, 'src'), { recursive: true });
        const templatePath = await ctx.getDefaultClaudeMdPath();
        writeFileSync(join(casePath, 'CLAUDE.md'), generateClaudeMd(name, description || '', templatePath));
        await writeHooksConfig(casePath);
      } catch (err) {
        return createErrorResponse(ApiErrorCode.OPERATION_FAILED, `Failed to create case: ${getErrorMessage(err)}`);
      }

      await writeDockerCases(CONCLAVEHUB_CONFIG_DIR, [...dockerCases, dockerCase]);
      ctx.broadcast(SseEvent.CaseCreated, { name, path: casePath });
      ctx.broadcast(SseEvent.CaseLinked, { name, path: casePath, type: 'docker' });
      return {
        success: true,
        data: {
          case: dockerCase,
          capsEnforced: availability.capsEnforced,
          isDesktop: availability.isDesktop,
          imageBuilding: imageGate.imageBuilding,
        },
      };
    }
  );

  // ========== Docker export / import ==========

  // Export a docker case to a portable bundle. Runs in the BACKGROUND (a full image
  // save can take minutes) and broadcasts docker:exportComplete / docker:exportFailed.
  app.post('/api/docker-cases/:name/export', async (req): Promise<ApiResponse<{ started: true; bundle: string }>> => {
    const { name } = req.params as { name: string };
    const { mode = 'full' } = parseBody(DockerExportSchema, req.body ?? {});
    const dockerCase = (await readDockerCases(CONCLAVEHUB_CONFIG_DIR)).find((item) => item.name === name);
    if (!dockerCase) return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Docker case not found');
    const host = (await readDockerHosts(CONCLAVEHUB_CONFIG_DIR)).find((item) => item.id === dockerCase.hostId);
    if (!host) return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Docker host not found');

    const sessionDocker = toSessionDocker(host, dockerCase);
    // A full export `docker commit`s the container into an image. For an ADOPTED
    // container that means packaging someone else's container — with whatever
    // credentials its owner logged in with — into a bundle ConclaveHub then hands out,
    // and it is the one export step that touches the container at all. The
    // workspace-only export is a plain host-directory tar and stays available.
    if (mode === 'full' && dockerCase.owned === false) {
      return createErrorResponse(
        ApiErrorCode.FORBIDDEN,
        `Case "${name}" adopted an existing container. ConclaveHub does not own it and will not commit it to an image — use a workspace-only export, or build the image yourself.`
      );
    }
    if (mode === 'full' && !sessionDocker.mountCredentials) {
      return createErrorResponse(
        ApiErrorCode.INVALID_INPUT,
        'full-image export is refused for a sealed container (its in-container login would ride the committed layer). Use a workspace-only export.'
      );
    }

    const timestamp = Date.now();
    const bundle = exportBundleName(name, timestamp, mode);
    // Fire-and-forget: the client watches for the SSE completion event.
    void exportDockerCase({
      docker: sessionDocker,
      caseName: name,
      timestamp,
      exportsDir: DOCKER_EXPORTS_DIR,
      mode,
      conclavehubVersion: APP_VERSION,
    })
      .then((result) => {
        ctx.broadcast(SseEvent.DockerExportComplete, {
          name,
          bundle: basename(result.bundlePath),
          sizeBytes: result.sizeBytes,
          mode,
        });
      })
      .catch((err) => {
        ctx.broadcast(SseEvent.DockerExportFailed, { name, mode, error: getErrorMessage(err) });
      });

    return { success: true, data: { started: true, bundle } };
  });

  app.get('/api/docker-exports', async (): Promise<ApiResponse<{ exports: unknown[] }>> => {
    return { success: true, data: { exports: await listDockerExports(DOCKER_EXPORTS_DIR) } };
  });

  // Download an export bundle (filename resolved WITHIN the exports dir — no traversal).
  app.get('/api/docker-exports/:filename', async (req, reply) => {
    const { filename } = req.params as { filename: string };
    if (!/^[a-zA-Z0-9._-]+\.tgz$/.test(filename)) {
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Invalid bundle filename');
    }
    const full = join(DOCKER_EXPORTS_DIR, filename);
    if (!existsSync(full)) return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Export not found');
    reply.header('Content-Type', 'application/gzip');
    reply.header('Content-Disposition', `attachment; filename="${filename}"`);
    reply.header('X-Content-Type-Options', 'nosniff');
    return reply.send(createReadStream(full));
  });

  app.delete('/api/docker-exports/:filename', async (req): Promise<ApiResponse<{ filename: string }>> => {
    const { filename } = req.params as { filename: string };
    if (!/^[a-zA-Z0-9._-]+\.tgz$/.test(filename)) {
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Invalid bundle filename');
    }
    const full = join(DOCKER_EXPORTS_DIR, filename);
    if (!existsSync(full)) return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Export not found');
    await fs.rm(full, { force: true });
    return { success: true, data: { filename } };
  });

  // Import a bundle (already present in the exports dir) into a NEW docker case.
  app.post('/api/docker-cases/import', async (req): Promise<ApiResponse<{ case: unknown }>> => {
    const { bundle, newCaseName, destWorkspacePath } = parseBody(DockerImportSchema, req.body);
    const bundlePath = join(DOCKER_EXPORTS_DIR, bundle);
    if (!existsSync(bundlePath)) return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Bundle not found in exports dir');

    // Name-collision guard across ALL case kinds.
    const linkedCases = await readLinkedCases();
    const dockerCases = await readDockerCases(CONCLAVEHUB_CONFIG_DIR);
    if (
      dockerCases.some((item) => item.name === newCaseName) ||
      linkedCases[newCaseName] ||
      existsSync(join(resolveCasesDir(getAuthUser(req)), newCaseName))
    ) {
      return createErrorResponse(ApiErrorCode.ALREADY_EXISTS, 'Case already exists');
    }

    // Import extracts a tar into destWorkspacePath (later becomes Session.workingDir):
    // confine it to the caller's own space. No-op for admins/single-user.
    if (!isWorkingDirAllowed(getAuthUser(req), destWorkspacePath)) {
      return createErrorResponse(ApiErrorCode.FORBIDDEN, 'destWorkspacePath is outside your workspace');
    }

    const timestamp = Date.now();
    let result;
    try {
      result = await importDockerBundle({
        bundlePath,
        destWorkspace: destWorkspacePath,
        engine: 'docker',
        timestamp,
        newCaseName,
      });
    } catch (err) {
      return createErrorResponse(ApiErrorCode.OPERATION_FAILED, `Import failed: ${getErrorMessage(err)}`);
    }

    // Create (or REFRESH) the dedicated docker host pointing at the quarantined
    // imported image (full mode) or the manifest's base image (workspace-only).
    // Refresh matters: after a case-delete + re-import of the same name, a stale
    // `imported-<name>` host would silently pin the PREVIOUS import's image tag.
    const hostId = `imported-${newCaseName}`;
    const hosts = await readDockerHosts(CONCLAVEHUB_CONFIG_DIR);
    const importedHost = {
      id: hostId,
      label: `Imported: ${newCaseName}`,
      engine: result.manifest.engine,
      image: result.importedImage ?? result.manifest.image,
      network: (['bridge', 'none', 'custom'].includes(result.manifest.network) ? result.manifest.network : 'bridge') as
        | 'bridge'
        | 'none'
        | 'custom',
    };
    await writeDockerHosts(
      CONCLAVEHUB_CONFIG_DIR,
      hosts.some((h) => h.id === hostId)
        ? hosts.map((h) => (h.id === hostId ? { ...h, ...importedHost } : h))
        : [...hosts, importedHost]
    );
    const newCase = {
      name: newCaseName,
      type: 'docker' as const,
      hostId,
      hostWorkspacePath: destWorkspacePath,
      containerWorkdir: result.manifest.containerWorkdir,
      owner: ownerFor(req),
    };
    await writeDockerCases(CONCLAVEHUB_CONFIG_DIR, [...dockerCases, newCase]);
    ctx.broadcast(SseEvent.DockerImportComplete, { name: newCaseName, path: destWorkspacePath, type: 'docker' });
    return { success: true, data: { case: newCase } };
  });

  // Recreate-on-drift confirm (docs/docker-cases-plan.md §4): remove the case
  // container so the next launch recreates it with the CURRENT host config. The
  // workspace + transcripts ride bind mounts and survive; the conversation resumes
  // via the case's lastClaudeSessionId. Refused while sessions of the case are live
  // (removal would yank the container out from under their panes).
  app.post(
    '/api/docker-cases/:name/recreate',
    async (req): Promise<ApiResponse<{ name: string; container: string }>> => {
      const { name } = req.params as { name: string };
      // Ownership gate: recreate DESTROYS a container, so it must be scoped like
      // delete is (`canAccessOwned`). Without it any user could rebuild another
      // user's container by name.
      const dockerCase = (await readDockerCases(CONCLAVEHUB_CONFIG_DIR)).find(
        (item) => item.name === name && canAccessOwned(getAuthUser(req), item.owner)
      );
      if (!dockerCase) return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Docker case not found');
      // An ADOPTED container is the user's own: there is nothing to recreate it
      // from (no create-config, no image gate) and destroying it is exactly what
      // adoption promises never to do.
      if (dockerCase.owned === false) {
        return createErrorResponse(
          ApiErrorCode.FORBIDDEN,
          `Case "${name}" adopted an existing container. ConclaveHub does not own its lifecycle and will not recreate it — rebuild it yourself, or unlink the case.`
        );
      }
      const host = (await readDockerHosts(CONCLAVEHUB_CONFIG_DIR)).find((item) => item.id === dockerCase.hostId);
      if (!host) return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Docker host not found');
      const sessionDocker = toSessionDocker(host, dockerCase);

      for (const session of ctx.sessions.values()) {
        if (session.docker?.containerName === sessionDocker.containerName && session.pid) {
          return createErrorResponse(
            ApiErrorCode.CONFLICT,
            `Sessions of case "${name}" are still running — stop them first, then recreate the container.`
          );
        }
      }

      try {
        await removeDockerContainer(sessionDocker);
      } catch (err) {
        return createErrorResponse(
          ApiErrorCode.OPERATION_FAILED,
          `Failed to remove container: ${getErrorMessage(err)}`
        );
      }
      // Drop the per-container claude-config seed; it is regenerated at next launch.
      await fs
        .rm(join(dataPath('docker-seeds'), `${sessionDocker.containerName}.json`), { force: true })
        .catch(() => {});
      ctx.broadcast(SseEvent.DockerContainerRecreated, { name, container: sessionDocker.containerName });
      return { success: true, data: { name, container: sessionDocker.containerName } };
    }
  );
}
