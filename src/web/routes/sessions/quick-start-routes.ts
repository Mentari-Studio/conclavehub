/**
 * @fileoverview Quick start: make a case and its session in one call.
 */
import {
  _clampExternalCliBypassForOwner,
  CONCLAVEHUB_CONFIG_DIR,
  guardSessionConfigDirHome,
  injectAgentSkill,
  landedInGroup,
  LINKED_CASES_FILE,
  resolveOmpConfigForCreate,
  type SessionRouteContext,
  wakeableHost,
} from './shared.js';
import {
  autoConfigureRalph,
  canAccessOwned,
  getAuthUser,
  isAdmin,
  isWorkingDirAllowed,
  ownerFor,
  parseBody,
  resolveAgentCaseOrigin,
  resolveCasesDir,
  resolveParentSessionId,
  sessionCapacityMessage,
  validatePathWithinBase,
} from '../../route-helpers.js';
import { ApiErrorCode, createErrorResponse, getErrorMessage, type SessionMode } from '../../../types.js';
import { QuickRunSchema, QuickStartSchema } from '../../schemas.js';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { canUsernameRunPrivilegedCommands, resolveClaudeModeForUsername } from '../../../user-store.js';
import { cliTakesSessionModel, isExternalCliMode, Session } from '../../../session.js';
import { getLifecycleLog } from '../../../session-lifecycle-log.js';
import { SseEvent } from '../../sse-events.js';
import { getAgent } from '../../../agents/agent-store.js';
import { getCli } from '../../../config/cli-registry/registry.js';
import { isEstopActive } from '../../../agents/estop.js';
import { sensitiveLaunchRefusal } from '../../../agents/sensitive-data.js';
import { isFreeCloudChoice } from '../../../agents/free-mode.js';
import { freeOnlyRefusal, readCustomModelHosts, resolveCustomModelContextLength } from '../../../custom-model-hosts.js';
import { sanitizeTextForFreeTier } from '../../../agents/free-providers.js';
import { checkRemoteTmuxAvailable, readRemoteCases, readRemoteHosts, toSessionRemote } from '../../../remote-hosts.js';
import {
  checkDockerAvailable,
  checkDockerConfigDrift,
  checkDockerTmuxAvailable,
  DEFAULT_AGENT_IMAGE,
  ensureAgentBaseImage,
  persistDockerCaseClaudeSessionId,
  probeAdoptableContainer,
  readDockerCases,
  readDockerHosts,
  toSessionDocker,
} from '../../../docker-hosts.js';
import { isHostOnlyMode } from '../../../config/multiuser.js';
import { REMOTE_WAKE_REQUEST_READY_TIMEOUT_MS, RemoteWakeRegistry } from '../../../remote-wake.js';
import { resolveCliLaunchError } from '../../../utils/cli-launcher.js';
import { legacyConfigForMode } from '../../../session-cli-registry-bridge.js';
import { describeUnknownPath, probePathKind } from '../../../utils/index.js';
import { resolveCaseRepository, resolveManagedWorktree } from '../../../git-worktrees.js';
import { join } from 'node:path';
import { generateClaudeMd } from '../../../templates/claude-md.js';
import {
  agentSkillDir,
  applyWorkspaceHooks,
  refreshStaleConclaveHubHooks,
  seedAgentSessionPreamble,
  stripCaseEnvKeys,
  updateCaseModel,
  writeHooksConfig,
} from '../../../hooks-config.js';
import { buildAgentCaseMarker, writeAgentCaseMarker } from '../../../agent-case-marker.js';
import { applyLaunchDefaults } from '../../launch-defaults.js';
import { clampEnvOverridesForOwner } from '../../../session-env-clamp.js';
import { getLocalModelService } from '../../../local-model/install-job.js';
import { buildCustomModelInjection } from '../../../custom-model-injection.js';
import { matchesPattern } from '../../../config/cli-registry/patterns.js';
import {
  CLAUDE_MIN_SAFE_CONTEXT_TOKENS,
  exceedsSafeContextFloor,
  getLlamaSwapStatus,
  triggerLlamaSwapLoad,
} from '../custom-model-routes.js';
import { randomUUID } from 'node:crypto';
import { applyCustomModelInjection } from '../../../custom-model-injection-apply.js';
import { MAX_SESSION_NAME_LENGTH } from '../../../config/terminal-limits.js';
import { deliverSnapshotIfNeeded, prepareAgentLaunch } from '../../../agents/agent-launch.js';
import { prepareMemberLaunch } from '../../../agents/member-client.js';
import { snapshotPath } from '../../../agents/snapshot.js';
import { mutateSettingsFile } from '../../settings-writer.js';
import { FastifyInstance } from 'fastify';
import fs from 'node:fs/promises';

export function registerQuickStartRoutes(
  app: FastifyInstance,
  ctx: SessionRouteContext,
  {
    remoteWake,
    installApprovalHook,
  }: { remoteWake: RemoteWakeRegistry; installApprovalHook: (mode: SessionMode, workspace: string) => Promise<void> }
): void {
  // ═══════════════════════════════════════════════════════════════
  // Quick Actions (quick-run, quick-start)
  // ═══════════════════════════════════════════════════════════════

  // ========== Quick Run ==========

  app.post('/api/run', async (req) => {
    const runOwner = ownerFor(req);
    const capMsg = sessionCapacityMessage(ctx.sessions, runOwner);
    if (capMsg) return createErrorResponse(ApiErrorCode.SESSION_BUSY, capMsg);

    const {
      prompt,
      workingDir,
      envOverrides: runEnvOverrides,
    } = parseBody(QuickRunSchema, req.body, 'Invalid request body');

    if (!prompt.trim()) {
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'prompt is required');
    }
    const dir = workingDir || process.cwd();

    // Multi-user: confine a non-admin's one-shot working dir to their space.
    if (!isWorkingDirAllowed(getAuthUser(req), dir)) {
      return createErrorResponse(ApiErrorCode.FORBIDDEN, 'workingDir is outside your workspace');
    }

    // Validate workingDir exists and is a directory
    if (workingDir) {
      try {
        const stat = statSync(dir);
        if (!stat.isDirectory()) {
          return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'workingDir is not a directory');
        }
      } catch {
        return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'workingDir does not exist');
      }
    }

    // Section 6.3: the one-shot spawn path (runPrompt/buildPromptArgs) respects the
    // session's claudeMode, so resolve it for the owner (bypass -> auto for non-granted).
    const runClaudeModeConfig = await ctx.getClaudeModeConfig();
    const runClaudeMode = await resolveClaudeModeForUsername(runClaudeModeConfig.claudeMode, runOwner);
    const session = new Session({
      workingDir: dir,
      envOverrides: runEnvOverrides,
      claudeMode: runClaudeMode,
      allowedTools: runClaudeModeConfig.allowedTools,
      owner: runOwner,
    });
    await ctx.addSession(session);
    ctx.store.incrementSessionsCreated();
    ctx.persistSessionState(session);
    await ctx.setupSessionListeners(session);
    getLifecycleLog().log({
      event: 'created',
      sessionId: session.id,
      name: session.name,
      reason: 'run_prompt',
    });

    ctx.broadcast(SseEvent.SessionCreated, ctx.getSessionStateWithRespawn(session));

    try {
      const result = await session.runPrompt(prompt);
      // Clean up session after completion to prevent memory leak
      await ctx.cleanupSession(session.id, true, 'run_prompt_complete');
      return { sessionId: session.id, ...result };
    } catch (err) {
      // Clean up session on error too. The session is destroyed here, so its id
      // is only useful for log correlation — carry it in the error message.
      await ctx.cleanupSession(session.id, true, 'run_prompt_error');
      return createErrorResponse(ApiErrorCode.OPERATION_FAILED, `${getErrorMessage(err)} (session ${session.id})`);
    }
  });

  // ========== Quick Start ==========

  app.post('/api/quick-start', async (req) => {
    const owner = ownerFor(req);
    const capMsg = sessionCapacityMessage(ctx.sessions, owner);
    if (capMsg) return createErrorResponse(ApiErrorCode.SESSION_BUSY, capMsg);

    const {
      caseName = 'testcase',
      sessionName,
      mode = 'claude',
      modelOverride,
      model: sessionModel,
      openCodeConfig,
      codexConfig,
      geminiConfig,
      antigravityConfig,
      piConfig,
      grokConfig,
      copilotConfig,
      jcodeConfig,
      deepSeekConfig,
      ompConfig,
      envOverrides,
      effort,
      advisorModel,
      parentSessionId,
      agentOrigin,
      customModel,
      tabGroupId,
      worktree,
      agentId,
      agentFirstPrompt,
      resumeSessionId,
      memberAgent,
    } = parseBody(QuickStartSchema, req.body);
    // ConclaveHub: refuse an unknown agent before anything is created.
    const qsAgent = agentId ? await getAgent(agentId).catch(() => undefined) : undefined;
    if (agentId && !qsAgent) return createErrorResponse(ApiErrorCode.NOT_FOUND, `Agent "${agentId}" not found`);
    // The snapshot and a task's brief are typed into the pane: in a shell that runs them as commands.
    if ((qsAgent || memberAgent) && getCli(mode)?.kind !== 'agent') {
      return createErrorResponse(
        ApiErrorCode.INVALID_INPUT,
        `An agent session needs a coding agent CLI, not "${mode}"`
      );
    }
    if ((qsAgent || memberAgent) && isEstopActive()) {
      return createErrorResponse(ApiErrorCode.CONFLICT, 'ConclaveHub emergency stop is on: no new agent sessions');
    }

    // Any other CLI takes its model in its own config object: refuse it here rather than drop it silently.
    if (sessionModel && !cliTakesSessionModel(mode)) {
      return createErrorResponse(
        ApiErrorCode.INVALID_INPUT,
        'model applies to claude sessions only; other CLIs take their model in their own config object, such as codexConfig.model'
      );
    }

    // By case name too: a remote case's folder is not on this host, so the launch check cannot see it.
    const qsLaunchChoice = {
      cli: mode,
      endpoint: customModel?.endpointId,
      model: customModel?.modelId ?? openCodeConfig?.model ?? (sessionModel || modelOverride),
    };
    const qsSensitive = await sensitiveLaunchRefusal(qsLaunchChoice, { caseName });
    if (qsSensitive) return createErrorResponse(ApiErrorCode.FORBIDDEN, qsSensitive);
    const qsIsFreeCloud = isFreeCloudChoice(
      qsLaunchChoice,
      await readCustomModelHosts(CONCLAVEHUB_CONFIG_DIR).catch(() => [])
    );
    const safeAgentFirstPrompt =
      qsIsFreeCloud && agentFirstPrompt ? sanitizeTextForFreeTier(agentFirstPrompt) : agentFirstPrompt;

    // Resolved ONCE here: the same value labels a case directory this request creates
    // (agent-case-marker.ts) and draws the tab lineage line on the session below.
    const qsParentSessionId = resolveParentSessionId(ctx, req, parentSessionId, owner);

    // Multi-user: shell mode is arbitrary host-account execution, gated by the grant.
    // Resolve the owner's grant from the store so a GRANTED regular user is not wrongly denied.
    if (getCli(mode)?.capabilities.privilegedCommandGate && !(await canUsernameRunPrivilegedCommands(owner))) {
      return createErrorResponse(ApiErrorCode.FORBIDDEN, 'Shell sessions require the can-bypass-permissions grant');
    }

    // Resolve the remote case FIRST — the CLI executes on the REMOTE host over ssh,
    // so the LOCAL availability gates below (isCodexAvailable() etc.) don't apply and
    // would wrongly reject a machine that hasn't got the CLI installed locally.
    let remote = undefined;
    let docker = undefined;
    let dockerResumeId: string | undefined;
    let casePath: string | null = null;
    // Security: fold ownership INTO the match (don't early-return) so a NON-OWNED
    // same-named remote/docker case is skipped and control falls through to the caller's
    // own LOCAL case — remote/docker names are globally unique but local names are
    // per-user, so a name collision must not shadow the caller's own case. canAccessOwned
    // is allow-all for admins/single-user, so flag-OFF stays byte-identical.
    const remoteCases = await readRemoteCases(CONCLAVEHUB_CONFIG_DIR);
    const remoteCase = remoteCases.find(
      (item) => item.name === caseName && canAccessOwned(getAuthUser(req), item.owner)
    );
    const dockerCase = remoteCase
      ? undefined
      : (await readDockerCases(CONCLAVEHUB_CONFIG_DIR)).find(
          (item) => item.name === caseName && canAccessOwned(getAuthUser(req), item.owner)
        );
    // Worktrees are local only (src/git-worktrees.ts): refused BEFORE a remote host is woken or a
    // container is touched, since neither branch below could honour it.
    if (worktree && (remoteCase || dockerCase)) {
      return createErrorResponse(
        ApiErrorCode.INVALID_INPUT,
        remoteCase
          ? 'worktree is not available for remote (SSH) cases: the repository is on another machine'
          : 'worktree is not available for Docker cases: git would run on this machine over a workspace the container can write'
      );
    }
    if (isHostOnlyMode() && !remoteCase && !dockerCase) {
      return createErrorResponse(
        ApiErrorCode.FORBIDDEN,
        'Local cases are disabled in Host-only mode (CONCLAVEHUB_HOST_ONLY=1). Select a Member or remote computer instead.'
      );
    }
    if (remoteCase) {
      const host = (await readRemoteHosts(CONCLAVEHUB_CONFIG_DIR)).find((item) => item.id === remoteCase.hostId);
      if (!host) return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Remote host not found');

      // Per-session config that is applied to the LOCAL tmux/CLI wrapper (env vars via
      // tmux setenv, effort/model CLI args, codex/gemini/antigravity/opencode config) does NOT
      // cross ssh, so it would silently no-op. Reject rather than pretend it worked —
      // remote command/env customization goes through the per-host command override.
      if (
        (envOverrides && Object.keys(envOverrides).length > 0) ||
        effort ||
        advisorModel ||
        modelOverride !== undefined ||
        codexConfig ||
        geminiConfig ||
        antigravityConfig ||
        piConfig ||
        grokConfig ||
        copilotConfig ||
        jcodeConfig ||
        deepSeekConfig ||
        ompConfig ||
        openCodeConfig ||
        customModel
      ) {
        return createErrorResponse(
          ApiErrorCode.INVALID_INPUT,
          'envOverrides, effort, advisorModel, modelOverride, per-CLI config, and custom model endpoints are not supported for remote cases (they do not cross ssh). Configure the remote command via the host command override instead.'
        );
      }

      // The user pressing "Run" on a case whose host is asleep IS an explicit wake
      // request (docs/remote-sessions.md §Wake-on-LAN), and the tmux probe below would
      // otherwise fail with "could not verify tmux on remote host …" — an ssh failure
      // that blames tmux for a machine that is merely suspended. Wired HERE, in the HTTP
      // route, and deliberately NOT in the shared session service: `cron-service.ts`
      // builds sessions through the service, and a wake down there would re-wake the
      // host on every schedule (the failure invariant #1 exists to prevent).
      const hostWake = await remoteWake.ensureHostAwake(wakeableHost(host), {
        timeoutMs: REMOTE_WAKE_REQUEST_READY_TIMEOUT_MS,
        // No session yet, so the wake events name their requester (multi-user routing).
        requestedBy: ownerFor(req),
      });
      if (hostWake === 'failed') {
        return createErrorResponse(
          ApiErrorCode.OPERATION_FAILED,
          `${host.label} did not come back after a wake-on-LAN request — the session was not started`
        );
      }

      // tmux is a hard prerequisite on the remote host (the agent runs inside a remote
      // tmux server so it survives ssh drops). Probe before spawning so a missing tmux
      // surfaces a clear, structured error instead of a dead "tmux: command not found" pane.
      const tmuxCheck = await checkRemoteTmuxAvailable(host);
      if (!tmuxCheck.ok) {
        // An unreachable host and a host without tmux fail the same way over ssh, so the
        // probe's own message would send the user hunting for a tmux install. Ask the
        // registry (which just probed, when it woke the host) which of the two it is.
        // `=== false` on purpose: a proxied host answers `null` (the probe cannot reach
        // it), and an unknown verdict must not replace the real ssh error with
        // "not reachable" over a host that is fine.
        if ((await remoteWake.checkHostReachable(wakeableHost(host))) === false) {
          return createErrorResponse(
            ApiErrorCode.OPERATION_FAILED,
            hostWake === 'no-target'
              ? `${host.label} (${host.host}) is not reachable, and this host has no wake-on-LAN target — configure a MAC address or a wake command first`
              : `${host.label} (${host.host}) is not reachable`
          );
        }
        return createErrorResponse(ApiErrorCode.OPERATION_FAILED, tmuxCheck.error || 'remote host is missing tmux');
      }

      casePath = remoteCase.remotePath;
      remote = toSessionRemote(host, remoteCase);
    } else if (dockerCase) {
      // Docker case: the CLI executes INSIDE a container via local tmux + `docker
      // exec`, so the LOCAL availability gates below don't apply. Mirror the remote
      // branch's rejection of per-session config that would not cross into the
      // container (it would silently no-op). (Ownership is enforced in the .find above.)
      const host = (await readDockerHosts(CONCLAVEHUB_CONFIG_DIR)).find((item) => item.id === dockerCase.hostId);
      if (!host) return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Docker host not found');
      if (
        (envOverrides && Object.keys(envOverrides).length > 0) ||
        effort ||
        advisorModel ||
        codexConfig ||
        geminiConfig ||
        antigravityConfig ||
        piConfig ||
        grokConfig ||
        copilotConfig ||
        jcodeConfig ||
        deepSeekConfig ||
        ompConfig ||
        openCodeConfig ||
        customModel
      ) {
        return createErrorResponse(
          ApiErrorCode.INVALID_INPUT,
          'envOverrides, effort, advisorModel, per-CLI config, and custom model endpoints are not supported for docker cases (they do not cross into the container). Configure the container via the docker host command override instead.'
        );
      }

      const availability = await checkDockerAvailable(host.engine);
      if (!availability.ok) {
        return createErrorResponse(
          ApiErrorCode.OPERATION_FAILED,
          availability.error || 'docker daemon is not available'
        );
      }
      const sessionDocker = toSessionDocker(host, dockerCase);
      // An ADOPTED container skips every image-side gate: we never run `docker
      // create`, so the image is the user's business, and `ensureAgentBaseImage`
      // would build/require an image that has nothing to do with their container.
      // The prerequisite that DOES still hold is tmux inside it, so probe the live
      // container (not the image) and refuse before launch rather than dead-paning.
      if (sessionDocker.owned === false) {
        const probe = await probeAdoptableContainer(sessionDocker, [mode]);
        if (!probe.ok) {
          return createErrorResponse(ApiErrorCode.OPERATION_FAILED, probe.error || 'container is not usable');
        }
        // The probe already exec'd into the container; carry its facts onto the
        // live session so the launch chain does not have to re-ask.
        sessionDocker.runsAsRoot = probe.runsAsRoot;
        // No `mode !== 'shell'` arm: a mode with no binary of its own is reported
        // available by the probe unconditionally, so this reads the same answer for it.
        if (!probe.availableModes?.includes(mode)) {
          return createErrorResponse(
            ApiErrorCode.OPERATION_FAILED,
            `"${mode}" is not installed in container "${sessionDocker.containerName}". Adoption never modifies the container — install it inside, or pick another mode.`
          );
        }
      } else {
        // Ensure the base image exists, auto-building the default image on first use so
        // it is never a blocker. Dedup'd with any build kicked off at case-create, so
        // this awaits the SAME in-flight build rather than starting a second one.
        const ensured = await ensureAgentBaseImage(sessionDocker, sessionDocker.image, {
          onProgress: (line) => ctx.broadcast(SseEvent.DockerImageBuildProgress, { name: dockerCase.name, line }),
        });
        if (!ensured.ok) {
          return createErrorResponse(ApiErrorCode.OPERATION_FAILED, ensured.error || 'base image not available');
        }
        if (ensured.built) {
          ctx.broadcast(SseEvent.DockerImageBuildComplete, { name: dockerCase.name, image: sessionDocker.image });
        }
        // tmux is a hard prerequisite (the in-container tmux makes reconnect durable).
        // Skip the extra container-run probe for our OWN default image (the baked
        // Dockerfile always contains tmux); still verify a custom image.
        if (sessionDocker.image !== DEFAULT_AGENT_IMAGE) {
          const tmuxCheck = await checkDockerTmuxAvailable(sessionDocker);
          if (!tmuxCheck.ok) {
            return createErrorResponse(ApiErrorCode.OPERATION_FAILED, tmuxCheck.error || 'base image is missing tmux');
          }
        }
      }

      // Config drift (docs/docker-cases-plan.md §4): the desired create-config no
      // longer matches the existing container's conclavehub.confighash label. Refuse to
      // silently launch into the stale container — the frontend confirms a recreate
      // (POST /api/docker-cases/:name/recreate; workspace + transcripts ride bind
      // mounts and the conversation resumes), or the user reverts the host edit.
      const drift = await checkDockerConfigDrift(sessionDocker);
      if (drift.exists && drift.drifted) {
        return createErrorResponse(
          ApiErrorCode.CONFLICT,
          `Container config for case "${dockerCase.name}" changed since the container was created. Recreate the container to apply it (workspace and conversation survive), or revert the docker host edit.`
        );
      }

      casePath = dockerCase.hostWorkspacePath; // a REAL host dir (bind-mounted into the container)
      docker = sessionDocker;
      // Seed only Claude's resume id. Codex, Gemini, and the other CLIs have
      // separate conversation stores and must never receive a Claude UUID.
      if (mode === 'claude' && sessionDocker.resumeOnStart && dockerCase.lastClaudeSessionId) {
        dockerResumeId = dockerCase.lastClaudeSessionId;
      }
    } else {
      // Same pre-flight as POST /api/sessions: refuse before spawning a pane that would die
      // on `command not found`, with the resolver's own diagnostics, and a launcher CLI's
      // more specific reason (dsh: binary vs no pane-capable profile vs the profile the
      // caller named). External CLIs only — claude and shell fall through to tmux-manager's
      // own not-found throw, exactly as before.
      if (getCli(mode)?.capabilities.external) {
        const qsLaunchError = await resolveCliLaunchError(
          mode,
          legacyConfigForMode(mode, {
            openCodeConfig,
            codexConfig,
            geminiConfig,
            antigravityConfig,
            piConfig,
            grokConfig,
            copilotConfig,
            jcodeConfig,
            deepSeekConfig,
          } as unknown as Record<string, unknown>)
        );
        if (qsLaunchError) {
          return createErrorResponse(ApiErrorCode.OPERATION_FAILED, qsLaunchError);
        }
      }

      // Resolve case path: check linked-cases registry first, then fall back to CASES_DIR.
      // This mirrors the behaviour of resolveCasePath() in case-routes so that linked
      // external project directories are honoured by quick-start just like regular case routes.
      let linkedCases: Record<string, string> = {};
      try {
        const raw = await fs.readFile(LINKED_CASES_FILE, 'utf-8');
        linkedCases = JSON.parse(raw);
      } catch {
        // File missing or unparseable — treat as empty registry
      }
      // Multi-user: the linked-cases registry is ownerless/global, so only admins may
      // resolve a name to an arbitrary linked path. A non-admin resolves inside their
      // OWN case space only (single-user: isAdmin true, so linked cases still honoured).
      const linked = isAdmin(req) ? linkedCases[caseName] : undefined;
      casePath = linked || validatePathWithinBase(caseName, resolveCasesDir(getAuthUser(req)));
      if (!casePath) {
        return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Invalid case path');
      }
    }

    // By this point casePath is guaranteed non-null: for remote cases it was set from remoteCase.remotePath,
    // for local cases the !casePath guard above returned early. TypeScript can't narrow across the if/else.
    const resolvedCasePath = casePath as string;

    // Multi-user linchpin (section 6.2): confine the resolved workingDir to the caller's
    // own case space BEFORE any mkdir/scaffold below creates or mutates it. Applies to
    // LOCAL and DOCKER cases (docker.hostWorkspacePath is a real host dir the file routes
    // trust); skipped for REMOTE, whose path is an ssh path that would spuriously fail
    // realpath confinement. No-op for admins / single-user mode.
    if (!remote && !isWorkingDirAllowed(getAuthUser(req), resolvedCasePath)) {
      return createErrorResponse(ApiErrorCode.FORBIDDEN, 'case path is outside your workspace');
    }

    // Bounded probe of a local case folder: a linked case can sit on a network mount
    // that stopped answering, and a synchronous check there froze the whole server.
    // Only a DEFINITE absence may scaffold a new case; "did not answer" must not
    // create one over the top of where the real case is mounted.
    const localCaseState = remote || docker ? undefined : await probePathKind(resolvedCasePath, { pastCap: true });
    if (localCaseState === 'unknown') {
      return createErrorResponse(
        ApiErrorCode.OPERATION_FAILED,
        describeUnknownPath('Case folder', resolvedCasePath, { pastCap: true })
      );
    }

    // Where the session runs: the case folder, or one of its git worktrees. A worktree is only
    // ever USED here (created through POST /api/cases/:name/worktrees), so a case that does not
    // exist yet is a 404 rather than a scaffold, and the worktree must be a registered, managed
    // one, every path component a real directory (src/git-worktrees.ts).
    let workspacePath = resolvedCasePath;
    if (worktree) {
      if (localCaseState === 'absent') {
        return createErrorResponse(ApiErrorCode.NOT_FOUND, `Case "${caseName}" not found`);
      }
      if (localCaseState !== 'directory') {
        return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Case path is not a folder');
      }
      const caseRepo = await resolveCaseRepository(resolvedCasePath, {
        dockerWorkspaces: (await readDockerCases(CONCLAVEHUB_CONFIG_DIR))
          .map((c) => c.hostWorkspacePath)
          .filter(Boolean),
      });
      if (!caseRepo.ok) return createErrorResponse(ApiErrorCode[caseRepo.code], caseRepo.message);
      const managed = await resolveManagedWorktree(caseRepo.repo, worktree);
      if (!managed.ok) return createErrorResponse(ApiErrorCode[managed.code], managed.message);
      workspacePath = managed.path;
    }

    // Create case folder and CLAUDE.md if it doesn't exist (only for non-linked, non-remote,
    // non-docker cases — docker workspaces are scaffolded in their own block below)
    if (localCaseState === 'absent') {
      try {
        mkdirSync(resolvedCasePath, { recursive: true });
        mkdirSync(join(resolvedCasePath, 'src'), { recursive: true });

        // Read settings to get custom template path
        const templatePath = await ctx.getDefaultClaudeMdPath();
        const claudeMd = generateClaudeMd(caseName, '', templatePath);
        writeFileSync(join(resolvedCasePath, 'CLAUDE.md'), claudeMd);

        // Write .claude/settings.local.json with hooks for desktop notifications
        // (Claude-specific — OpenCode, Codex, Gemini, Antigravity, Pi, Grok, DeepSeek, OMP and jcode use their own systems)
        if (
          mode !== 'opencode' &&
          mode !== 'codex' &&
          mode !== 'gemini' &&
          mode !== 'antigravity' &&
          mode !== 'pi' &&
          mode !== 'grok' &&
          mode !== 'omp' &&
          mode !== 'jcode'
        ) {
          await writeHooksConfig(resolvedCasePath);
        }

        // Label a directory an AGENT asked us to create, so the scratch workspaces a
        // long orchestration leaves behind can be told apart from the user's real
        // projects later (see agent-case-marker.ts). This is the only branch that may
        // write it: it is the only one that creates the directory, and a pre-existing
        // case must never be labelled. Best-effort — a failed marker must not fail the
        // spawn it decorates.
        const qsAgentOrigin = resolveAgentCaseOrigin(req, agentOrigin, qsParentSessionId);
        if (qsAgentOrigin) {
          await writeAgentCaseMarker(
            resolvedCasePath,
            buildAgentCaseMarker({
              createdBy: qsAgentOrigin,
              parentSessionId: qsParentSessionId,
              parentSessionName: qsParentSessionId ? ctx.sessions.get(qsParentSessionId)?.name : undefined,
              mode,
              owner,
            })
          );
        }

        ctx.broadcast(SseEvent.CaseCreated, { name: caseName, path: resolvedCasePath });
      } catch (err) {
        return createErrorResponse(ApiErrorCode.OPERATION_FAILED, `Failed to create case: ${getErrorMessage(err)}`);
      }
    } else if (!remote && !docker && mode !== 'opencode') {
      // EXISTING case directory (a linked case, a cloned repo, anything ConclaveHub did
      // not scaffold): install-or-refresh per the setting (see applyWorkspaceHooks).
      // Other modes keep the narrower COD-91 self-heal unconditionally: only claude
      // reads `.claude` hooks, so a shell/codex quick-start should not author a block
      // of its own. Skipped for remote cases — resolvedCasePath is a REMOTE path that
      // doesn't exist on the local filesystem.
      if (getCli(mode)?.capabilities.hooks === 'always') {
        await applyWorkspaceHooks(workspacePath, await ctx.getWorkspaceHooksEnabled());
      } else {
        await refreshStaleConclaveHubHooks(workspacePath).catch(() => {});
      }
    }

    // Approval hook module (omp), for a new AND an existing case. The launch pre-flight
    // above has passed. Local only: a remote case path lives on another host, and a Docker
    // pane cannot reach the loopback API (`approvalHookAvailableForMode()` answers no there).
    if (!remote && !docker) {
      await installApprovalHook(mode, workspacePath);
    }

    // Agent skill injection (docs/agent-control-plan.md §2): ADD-ONLY on create,
    // marker-guarded (a user's own copy is never touched). Each CLI that takes the
    // skill gets it in the directory it scans (`capabilities.agentSkillDir`:
    // `.claude/skills` for claude, `.agents/skills` for most others); skipped for
    // remote cases, whose casePath lives on another host. Docker cases qualify:
    // hostWorkspacePath is a real host dir and the skill crosses the bind mount.
    const quickStartSkillDir = agentSkillDir(getCli(mode)?.capabilities);
    if (!remote && quickStartSkillDir && (await ctx.getAgentSkillEnabled())) {
      await injectAgentSkill(workspacePath, quickStartSkillDir);
    }

    // Docker cases: the workspace is a REAL host dir bind-mounted into the container.
    // Scaffold hooks (+ a CLAUDE.md) if MISSING so in-container permission prompts and
    // hook-idle detection fire (decision: wire hooks now). Never clobbers an existing
    // configured project. Claude mode ONLY — only claude reads `.claude` hooks, so a
    // shell or external-CLI quick-start must not author a block of its own (the same
    // rule the existing-case branch above states; this branch used to exclude just
    // the five external CLIs and let `shell` through).
    if (docker && docker.hooksEnabled && getCli(mode)?.capabilities.hooks === 'always') {
      try {
        if (!existsSync(join(resolvedCasePath, 'CLAUDE.md'))) {
          const templatePath = await ctx.getDefaultClaudeMdPath();
          writeFileSync(join(resolvedCasePath, 'CLAUDE.md'), generateClaudeMd(caseName, '', templatePath));
        }
        if (!existsSync(join(resolvedCasePath, '.claude', 'settings.local.json'))) {
          await writeHooksConfig(resolvedCasePath);
        } else {
          // A settings file with no hooks in it is the same dead-surface case as a
          // linked case. This branch is already gated on `docker.hooksEnabled`, and
          // applyWorkspaceHooks adds the user-level gate on top.
          await applyWorkspaceHooks(resolvedCasePath, await ctx.getWorkspaceHooksEnabled());
        }
      } catch {
        /* non-fatal — the session still runs, hooks may be degraded */
      }
    }

    // Model override → <case>/.claude/settings.local.json (claude-mode; local AND
    // docker — the docker workspace is a real host dir, so the settings file crosses
    // the bind mount and the in-container claude reads it). Remote was rejected above.
    if (getCli(mode)?.capabilities.model.source === 'claude-settings-file' && modelOverride !== undefined) {
      await updateCaseModel(workspacePath, modelOverride || null);
    }

    // Strip stale disk entries for keys this request is actively setting (Claude only —
    // see POST /api/sessions for full rationale).
    // Same chain, same replacement as the create path above: byte-identical, drift-proof.
    if (!isExternalCliMode(mode) && !remote && envOverrides && Object.keys(envOverrides).length > 0) {
      await stripCaseEnvKeys(workspacePath, Object.keys(envOverrides));
    }

    // Create a new session with the case as working directory
    // Apply global Nice priority config and model config from settings
    const niceConfig = await ctx.getGlobalNiceConfig();
    const qsModelConfig = await ctx.getModelConfig();
    // Synced App Settings launch defaults, as on the create path: local launches only, so
    // never a remote or Docker case, and never a custom model endpoint launch.
    const qsRequestConfigs = {
      openCodeConfig,
      codexConfig,
      geminiConfig,
      antigravityConfig,
      piConfig,
      grokConfig,
      copilotConfig,
      jcodeConfig,
      deepSeekConfig,
      ompConfig,
    };
    const qsLaunchConfigs =
      remote || docker ? qsRequestConfigs : await applyLaunchDefaults(mode, qsRequestConfigs, !!customModel);
    // ⚠️ The model is read from a bag WITHOUT ompConfig, as it always was here: quick-start
    // has never taken omp's session model from ompConfig (the create path does). Kept as
    // found rather than changed in passing.
    const { ompConfig: qsLaunchOmpConfig, ...qsModelConfigs } = qsLaunchConfigs;
    // See the create path for why this is a capability rather than a mode ladder.
    const qsModelSource = getCli(mode)?.capabilities.model;
    const qsModel =
      qsModelSource?.source === 'flag'
        ? (legacyConfigForMode(mode, qsModelConfigs as unknown as Record<string, unknown>)?.[
            qsModelSource.param ?? 'model'
          ] as string | undefined)
        : qsModelSource?.source === 'claude-settings-file'
          ? sessionModel || qsModelConfig?.defaultModel || undefined
          : undefined;
    const qsClaudeModeConfig = await ctx.getClaudeModeConfig();
    const qsEffectiveClaudeMode = await resolveClaudeModeForUsername(qsClaudeModeConfig.claudeMode, owner);
    // Section 6.3: clamp Codex/Gemini/Antigravity bypass switches for a non-granted owner (no-op single-user/granted).
    const {
      codexConfig: qsGatedCodexConfig,
      geminiConfig: qsGatedGeminiConfig,
      antigravityConfig: qsGatedAntigravityConfig,
      piConfig: qsGatedPiConfig,
      grokConfig: qsGatedGrokConfig,
      deepSeekConfig: qsGatedDeepSeekConfig,
      copilotConfig: qsGatedCopilotConfig,
    } = await _clampExternalCliBypassForOwner(
      owner,
      qsLaunchConfigs.codexConfig,
      qsLaunchConfigs.geminiConfig,
      qsLaunchConfigs.antigravityConfig,
      qsLaunchConfigs.piConfig,
      qsLaunchConfigs.grokConfig,
      qsLaunchConfigs.deepSeekConfig,
      qsLaunchConfigs.copilotConfig
    );
    const qsTerminalHistoryConfig = await ctx.getTerminalHistoryConfig();
    const qsGatedEnvOverrides = await clampEnvOverridesForOwner(owner, envOverrides);
    const qsResolvedOmpConfig = resolveOmpConfigForCreate(mode, workspacePath, qsLaunchOmpConfig);

    // Custom Model Endpoint Profiles, applied AT CREATE TIME (docs/custom-model-endpoints-plan.md)
    // rather than via the dedicated restart-in-place route (POST /api/sessions/:id/custom-
    // model, still what an ALREADY-RUNNING session uses to switch later): computing the
    // injection before the process exists and launching directly on it avoids the visible
    // native-boot-then-restart the restart-after-launch design otherwise shows on every
    // custom-model run — most jarring on a CLI like Codex whose TUI fully reinitializes.
    // Mirrors the dedicated route's own checks (llama-swap conflict, unsupported CLI,
    // unknown endpoint, a model id the CLI's argv pattern can't carry) rather than trusting
    // a lighter version of them, since this is the same server-side authority reached a
    // different way, not a separate, less-checked path.
    //
    // Only the INJECTED keys (never the caller's envOverrides merged in): setCustomModel()
    // merges these over what the Session constructor took, which is how it learns which of
    // the caller's values the selection replaced. Handing the constructor the merged set
    // would hide them, and giving setCustomModel() that set would put
    // CLAUDE_CODE_EFFORT_LEVEL back after the constructor stripped it.
    let qsCustomModelAppliedEnvOverrides: Record<string, string> | undefined;
    let qsCustomModelSessionId: string | undefined;
    let qsCustomModelSwapInProgress = false;
    let qsCustomModelBookkeeping:
      | {
          endpointId: string;
          modelId: string;
          label?: string;
          envKeys: string[];
          configDir?: string;
          launchModel?: string;
          homeEnvVar?: string;
        }
      | undefined;
    if (customModel) {
      const cmEntry = getCli(mode);
      if (!cmEntry) return createErrorResponse(ApiErrorCode.INVALID_INPUT, `No CLI registry entry for mode ${mode}`);
      if (cmEntry.capabilities.customModelInjection.kind === 'unsupported') {
        return createErrorResponse(ApiErrorCode.OPERATION_FAILED, `${mode} has no known custom-model mechanism`);
      }
      const cmHosts = await readCustomModelHosts(CONCLAVEHUB_CONFIG_DIR);
      const cmEndpoint = cmHosts.find((h) => h.id === customModel.endpointId);
      if (!cmEndpoint) return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Model endpoint not found');
      // See the dedicated route: the model ConclaveHub runs on this Mac is launched only while its
      // own runtime is up and its digest is the one stored at install time. Before any
      // confirmation is asked for and before a session exists.
      const cmLocalModelRefusal =
        freeOnlyRefusal(cmEndpoint, customModel.modelId) ??
        (await getLocalModelService().launchRefusalMessage(cmEndpoint.id, customModel.modelId));
      if (cmLocalModelRefusal) return createErrorResponse(ApiErrorCode.OPERATION_FAILED, cmLocalModelRefusal);
      // Per-model discovery figure first, user-set endpoint default second, nothing third
      // (see the dedicated route's own comment above).
      const cmContextLength = resolveCustomModelContextLength(cmEndpoint, customModel.modelId);
      const cmSlotCount = cmEndpoint.modelSlotCounts?.[customModel.modelId];

      // See the dedicated route: refused on the pure build, before either confirmation, so
      // nobody agrees to evict a model for an id that could never launch, and before anything
      // is written.
      const cmModelSpec = cmEntry.launch.params.model;
      const cmInjection = buildCustomModelInjection(cmEntry, cmEndpoint, customModel.modelId, cmContextLength);
      const cmForcedLaunchModel = cmInjection.kind === 'unsupported' ? undefined : cmInjection.launchModel;
      if (
        cmForcedLaunchModel !== undefined &&
        cmModelSpec?.type === 'token' &&
        !matchesPattern(cmModelSpec.pattern, cmForcedLaunchModel)
      ) {
        return createErrorResponse(
          ApiErrorCode.INVALID_INPUT,
          `Model id ${JSON.stringify(customModel.modelId)} cannot be passed to ${mode} on its command line`
        );
      }

      // See the dedicated route's own comment for the full reasoning: some CLIs' own fixed
      // overhead can exceed a small enough real context on the very first message,
      // regardless of contextLengthVar. Warn before creating a session that's certain to
      // fail immediately.
      // See the dedicated route above for why this reads `confirmedContext` and never
      // `confirmedSwap`.
      if (
        !(customModel.confirmed || customModel.confirmedContext) &&
        exceedsSafeContextFloor(cmEntry, cmContextLength, cmSlotCount)
      ) {
        return {
          requiresContextWarning: true,
          modelId: customModel.modelId,
          contextLength: cmContextLength,
          minSafeContextTokens: CLAUDE_MIN_SAFE_CONTEXT_TOKENS,
          ...(cmSlotCount && cmSlotCount > 1 ? { slotCount: cmSlotCount } : {}),
        };
      }

      // See the dedicated route's own comment for the full reasoning: llama.cpp runs one
      // model at a time, llama-swap swaps on demand, and switching away from what another
      // live session is actively using deserves a warning, not a silent switch. There is no
      // "self" to exclude from the affected-sessions scan here — this session doesn't exist
      // yet.
      const cmSwapStatus = await getLlamaSwapStatus(cmEndpoint);
      const cmCurrentlyLoaded =
        cmSwapStatus.running.find((r) => r.state === 'ready')?.model ?? cmSwapStatus.running[0]?.model;
      const cmSwapNeeded = cmSwapStatus.isLlamaSwap && !!cmCurrentlyLoaded && cmCurrentlyLoaded !== customModel.modelId;
      // Broader than cmSwapNeeded (which only gates the confirmation ask above): true
      // whenever the TARGET model isn't already loaded and ready, including when nothing
      // is loaded at all yet. Drives the actual load trigger below.
      const cmTargetReady = cmSwapStatus.running.some((r) => r.model === customModel.modelId && r.state === 'ready');
      qsCustomModelSwapInProgress = cmSwapStatus.isLlamaSwap && !cmTargetReady;
      if (cmSwapNeeded && !(customModel.confirmed || customModel.confirmedSwap)) {
        const cmConflicting = [...ctx.sessions.values()].filter(
          (s) => s.customModel?.endpointId === cmEndpoint.id && s.customModel?.modelId === cmCurrentlyLoaded
        );
        if (cmConflicting.length > 0) {
          // Same reasoning as the dedicated /custom-model route above: the swap is
          // still blocked pending confirmation regardless of ownership, but a
          // non-admin caller only learns the names of sessions they can access.
          const cmRequestUser = getAuthUser(req);
          const cmAffectedSessions = cmConflicting
            .filter((s) => canAccessOwned(cmRequestUser, s.owner))
            .map((s) => ({ id: s.id, name: s.name }));
          return {
            requiresConfirmation: true,
            currentlyLoadedModel: cmCurrentlyLoaded,
            affectedSessions: cmAffectedSessions,
          };
        }
      }

      // Minted ourselves (rather than left to Session's own default) so the injection
      // below — and any configDir it writes — can target the REAL id the session launches
      // with, not a placeholder: `new Session({ id: ... })` accepts an explicit id for
      // exactly this reason.
      qsCustomModelSessionId = randomUUID();
      const cmApplied = applyCustomModelInjection(
        cmEntry,
        cmEndpoint,
        customModel.modelId,
        qsCustomModelSessionId,
        cmContextLength,
        workspacePath,
        await guardSessionConfigDirHome(cmEntry, (envVar) => qsGatedEnvOverrides?.[envVar])
      );
      if (!cmApplied) {
        return createErrorResponse(ApiErrorCode.OPERATION_FAILED, `${mode} has no known custom-model mechanism`);
      }
      qsCustomModelAppliedEnvOverrides = cmApplied.envOverrides;
      qsCustomModelBookkeeping = {
        endpointId: cmEndpoint.id,
        modelId: customModel.modelId,
        label: cmEndpoint.label,
        envKeys: cmApplied.envKeys,
        configDir: cmApplied.configDir,
        launchModel: cmApplied.launchModel,
        homeEnvVar: cmApplied.homeEnvVar,
      };

      // Actually kick off llama-swap's load now — see the dedicated apply route's own
      // comment on triggerLlamaSwapLoad for why this can't just wait on the launched CLI's
      // first prompt. Fired here, before the session is even created, so the load starts
      // concurrently with Claude/Codex/etc. booting rather than after.
      if (qsCustomModelSwapInProgress) {
        triggerLlamaSwapLoad(cmEndpoint, customModel.modelId);
      }
    }

    const qsSessionOptions: ConstructorParameters<typeof Session>[0] = {
      id: qsCustomModelSessionId,
      workingDir: workspacePath,
      name: sessionName ? sessionName.slice(0, MAX_SESSION_NAME_LENGTH) : '',
      mux: ctx.mux,
      useMux: true,
      mode: mode,
      niceConfig: niceConfig,
      model: qsModel,
      claudeMode: qsEffectiveClaudeMode,
      allowedTools: qsClaudeModeConfig.allowedTools,
      owner,
      openCodeConfig: mode === 'opencode' ? qsLaunchConfigs.openCodeConfig : undefined,
      codexConfig: mode === 'codex' ? qsGatedCodexConfig : undefined,
      geminiConfig: mode === 'gemini' ? qsGatedGeminiConfig : undefined,
      antigravityConfig: mode === 'antigravity' ? qsGatedAntigravityConfig : undefined,
      piConfig: mode === 'pi' ? qsGatedPiConfig : undefined,
      grokConfig: mode === 'grok' ? qsGatedGrokConfig : undefined,
      copilotConfig: mode === 'copilot' ? qsGatedCopilotConfig : undefined,
      jcodeConfig: mode === 'jcode' ? qsLaunchConfigs.jcodeConfig : undefined,
      deepSeekConfig: mode === 'deepseek' ? qsGatedDeepSeekConfig : undefined,
      ompConfig: qsResolvedOmpConfig,
      envOverrides: qsGatedEnvOverrides,
      effort,
      advisorModel,
      remote,
      docker,
      resumeSessionId: dockerResumeId ?? (qsAgent ? resumeSessionId : undefined),
      tmuxHistoryLimit: qsTerminalHistoryConfig.tmuxHistoryLimit,
      parentSessionId: qsParentSessionId,
    };
    const session = new Session(qsSessionOptions);
    if (qsAgent) {
      // Before the launch: the CLI reads the agent's snapshot when its pane starts.
      try {
        await prepareAgentLaunch(session.id, qsAgent, {
          mode,
          caseName,
          workingDir: workspacePath,
          local: !remote && !docker,
          freeTier: qsIsFreeCloud,
          env: qsGatedEnvOverrides,
        });
      } catch (err) {
        await session.stop();
        return createErrorResponse(ApiErrorCode.OPERATION_FAILED, `Agent launch failed: ${getErrorMessage(err)}`);
      }
    } else if (memberAgent) {
      try {
        await prepareMemberLaunch(session.id, memberAgent, {
          mode,
          workingDir: workspacePath,
          local: !remote && !docker,
        });
      } catch (err) {
        await session.stop();
        return createErrorResponse(ApiErrorCode.OPERATION_FAILED, `Member launch failed: ${getErrorMessage(err)}`);
      }
    }

    // Records the selection for session.customModel/getCustomModelForPersist() and future
    // clear/switch calls, and merges the injected env. The launch below reads both: the
    // selection's launchModel is forced onto the launch options, never onto the stored
    // config above, because that config is what a later clear falls back to
    // (Session._withCustomModelLaunchModel). Nothing has started yet, so this is never a
    // restart: setCustomModel() is synchronous state, no tmux IO of its own (see its own
    // doc comment in session.ts).
    if (qsCustomModelBookkeeping) {
      session.setCustomModel(qsCustomModelBookkeeping, qsCustomModelAppliedEnvOverrides);
    }

    // Auto-detect completion phrase from CLAUDE.md BEFORE broadcasting
    // so the initial state already has the phrase configured (only if globally enabled)
    if (getCli(mode)?.capabilities.ralph && !remote && !docker && ctx.store.getConfig().ralphEnabled) {
      autoConfigureRalph(session, workspacePath, ctx);
      if (!session.ralphTracker.enabled) {
        session.ralphTracker.enable();
        session.ralphTracker.enableAutoEnable(); // Allow re-enabling on restart
      }
    }

    const tabLayout = await ctx.addSession(session, { caseName, ...(tabGroupId ? { tabGroupId } : {}) });
    ctx.store.incrementSessionsCreated();
    ctx.persistSessionState(session);
    await ctx.setupSessionListeners(session);
    // Pre-seed the agent skill's preamble cache so its §0 bootstrap is a two-line
    // loader (see seedAgentSessionPreamble). Local sessions of a CLI that takes the
    // skill; best-effort.
    if (agentSkillDir(getCli(mode)?.capabilities) && !remote && !docker && (await ctx.getAgentSkillEnabled())) {
      await seedAgentSessionPreamble(session.id).catch((err: unknown) =>
        console.warn(`[agent-skill] preamble seed failed for ${session.id}: ${getErrorMessage(err)}`)
      );
    }
    getLifecycleLog().log({
      event: 'created',
      sessionId: session.id,
      name: session.name,
      reason: 'quick_start',
    });
    ctx.broadcast(SseEvent.SessionCreated, ctx.getSessionStateWithRespawn(session));

    // Start in the appropriate mode
    try {
      if (getCli(mode)?.capabilities.startMode === 'shell') {
        await session.startShell();
        getLifecycleLog().log({
          event: 'started',
          sessionId: session.id,
          name: session.name,
          mode: 'shell',
        });
        ctx.broadcast(SseEvent.SessionInteractive, { id: session.id, mode: 'shell' });
      } else {
        // every non-shell mode ('claude', the external CLIs) uses startInteractive()
        await session.startInteractive();
        getLifecycleLog().log({
          event: 'started',
          sessionId: session.id,
          name: session.name,
          mode,
        });
        ctx.broadcast(SseEvent.SessionInteractive, { id: session.id, mode });
      }
      ctx.broadcast(SseEvent.SessionUpdated, { session: ctx.getSessionStateWithRespawn(session) });
      if (qsAgent || memberAgent) {
        void deliverSnapshotIfNeeded(
          mode,
          () => fs.readFile(snapshotPath(session.id), 'utf-8'),
          () => ctx.sessions.get(session.id),
          undefined,
          safeAgentFirstPrompt
        );
      }

      // Docker + claude: the pane command pins the conversation id (--session-id /
      // --resume, claudeDockerPaneCommand), so persist it as the case's resume seed
      // NOW — a later container stop/reboot relaunch resumes this conversation even
      // if no in-container hook ever reaches the host (loopback bind, no bridge
      // listener). Hook/last-response adoption updates it again after /clear.
      if (docker && mode === 'claude') {
        void persistDockerCaseClaudeSessionId(
          CONCLAVEHUB_CONFIG_DIR,
          docker.containerName,
          session.claudeSessionId || session.id
        ).catch(() => {});
      }

      // Save lastUsedCase to settings for TUI/web sync. It is a key of the server-wide
      // settings.json, readable by every user through GET /api/settings, so a non-admin's
      // case name is not written there in multi-user mode (writes are admin-only, like
      // PUT /api/settings). isAdmin is always true in single-user mode.
      // Awaited and serialized with every other settings.json writer (mutateSettingsFile): the
      // un-awaited write this replaced could land after the response, over a settings save.
      if (isAdmin(req)) {
        try {
          await mutateSettingsFile((settings) => ({ ...settings, lastUsedCase: caseName }));
        } catch (err) {
          // Non-critical: the session is already running.
          console.warn('[Server] Failed to save settings (lastUsedCase):', getErrorMessage(err));
        }
      }

      return {
        sessionId: session.id,
        casePath: resolvedCasePath,
        caseName,
        ...(worktree ? { worktree, workingDir: workspacePath } : {}),
        ...(customModel ? { modelSwapInProgress: qsCustomModelSwapInProgress } : {}),
        ...(tabGroupId || landedInGroup(tabLayout, session.id) ? { tabLayout } : {}),
      };
    } catch (err) {
      // Clean up session on error to prevent orphaned resources
      await ctx.cleanupSession(session.id, true, 'quick_start_error');
      return createErrorResponse(ApiErrorCode.OPERATION_FAILED, getErrorMessage(err));
    }
  });
}
