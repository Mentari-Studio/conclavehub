/**
 * @fileoverview Log out, and list, order, create, rename, recolor and delete sessions.
 */
import {
  _clampExternalCliBypassForOwner,
  CLAUDE_WORKTREE_PATH,
  CONCLAVEHUB_CONFIG_DIR,
  injectAgentSkill,
  landedInGroup,
  LINKED_CASES_FILE,
  resolveOmpConfigForCreate,
  type SessionRouteContext,
  wakeableHost,
} from './shared.js';
import { FastifyInstance, type FastifyRequest } from 'fastify';
import { basename, dirname, join, resolve as resolvePath } from 'node:path';
import {
  canAccessOwned,
  CASES_DIR,
  findPersistedSessionOrFail,
  findSessionOrFail,
  getAuthUser,
  isAdmin,
  isWorkingDirAllowed,
  ownerFor,
  parseBody,
  persistAndBroadcastSession,
  readJsonConfig,
  resolveCasesDir,
  resolveParentSessionId,
  sessionCapacityMessage,
} from '../../route-helpers.js';
import { isHostOnlyMode, isMultiUserMode } from '../../../config/multiuser.js';
import { AUTH_COOKIE_NAME } from '../../middleware/auth.js';
import { webviewCapabilities } from '../../../webview-capabilities.js';
import { htmlViewCapabilities } from '../../../html-view-capabilities.js';
import {
  ApiErrorCode,
  type ApiResponse,
  createErrorResponse,
  getErrorMessage,
  type SessionColor,
  type SessionMode,
} from '../../../types.js';
import { CreateSessionSchema, SessionColorSchema, SessionOrderUpdateSchema } from '../../schemas.js';
import { ownerLayoutKey } from '../../../tab-layout-persistence.js';
import { TabLayoutValidationError } from '../../../tab-layout.js';
import { canUsernameRunPrivilegedCommands, findUser, resolveClaudeModeForUsername } from '../../../user-store.js';
import { cliTakesSessionModel, isExternalCliMode, Session } from '../../../session.js';
import { readRemoteHosts, toAttachedSessionRemote } from '../../../remote-hosts.js';
import { REMOTE_WAKE_REQUEST_READY_TIMEOUT_MS, RemoteWakeRegistry } from '../../../remote-wake.js';
import { getCli } from '../../../config/cli-registry/registry.js';
import { describeUnknownPath, probePathKind } from '../../../utils/index.js';
import {
  agentSkillDir,
  applyWorkspaceHooks,
  seedAgentSessionPreamble,
  stripCaseEnvKeys,
  updateCaseModel,
} from '../../../hooks-config.js';
import { resolveCliLaunchError } from '../../../utils/cli-launcher.js';
import { legacyConfigForMode } from '../../../session-cli-registry-bridge.js';
import { homedir, tmpdir } from 'node:os';
import { applyLaunchDefaults } from '../../launch-defaults.js';
import { clampEnvOverridesForOwner } from '../../../session-env-clamp.js';
import { getLifecycleLog } from '../../../session-lifecycle-log.js';
import { SseEvent } from '../../sse-events.js';
import { agentInbox } from '../../agent-inbox.js';
import fs from 'node:fs/promises';

const SAFE_CASE_NAME = /^[a-zA-Z0-9_-]+$/;

/**
 * The case a POST /api/sessions `workingDir` belongs to, for its default session
 * group: a direct child of the caller's case space, or (admin / single-user, as
 * GET /api/cases lists them) a linked case's exact path, or a Claude worktree
 * (`<case>/.claude/worktrees/<name>`) of either. Lexical only: the browser sends
 * the path the case list gave it, and this must never touch a possibly-dead
 * mount. Anything else is no case, which keeps today's placement.
 */
async function inferLocalCaseName(req: FastifyRequest, workingDir: string): Promise<string | undefined> {
  // The Git worktrees modal launches Claude through this route in the worktree, and every other CLI
  // through quick-start with the case name: both are sessions of that case.
  const resolved = resolvePath(workingDir);
  const target = CLAUDE_WORKTREE_PATH.exec(resolved)?.[1] || resolved;
  const user = getAuthUser(req);
  if (dirname(target) === resolvePath(resolveCasesDir(user))) {
    const name = basename(target);
    if (SAFE_CASE_NAME.test(name)) return name;
  }
  if (isMultiUserMode() && !isAdmin(req)) return undefined;
  const linked = await readJsonConfig<Record<string, string>>(LINKED_CASES_FILE, 'linked cases', {});
  for (const [name, path] of Object.entries(linked)) {
    if (SAFE_CASE_NAME.test(name) && typeof path === 'string' && resolvePath(path) === target) return name;
  }
  return undefined;
}

export function registerSessionLifecycleRoutes(
  app: FastifyInstance,
  ctx: SessionRouteContext,
  {
    remoteWake,
    installApprovalHook,
  }: { remoteWake: RemoteWakeRegistry; installApprovalHook: (mode: SessionMode, workspace: string) => Promise<void> }
): void {
  // ═══════════════════════════════════════════════════════════════
  // Auth
  // ═══════════════════════════════════════════════════════════════

  // ========== Logout ==========

  app.post('/api/logout', async (req, reply) => {
    // Invalidate server-side session token (not just the browser cookie)
    const sessionToken = req.cookies[AUTH_COOKIE_NAME];
    if (sessionToken) {
      ctx.authSessions?.delete(sessionToken);
    }
    // The web-tab proxy authenticates on capabilities, not on this cookie, so a
    // logout has to retire them too or every dashboard URL opened during this
    // login keeps relaying without one (WebviewCapabilityStore.revokeOwner).
    webviewCapabilities.revokeOwner(ownerFor(req));
    htmlViewCapabilities.revokeOwner(ownerFor(req));
    reply.clearCookie(AUTH_COOKIE_NAME, { path: '/' });
    return {};
  });

  // ═══════════════════════════════════════════════════════════════
  // Session CRUD (list, create, rename, color, delete, detail)
  // ═══════════════════════════════════════════════════════════════

  // ========== Session Listing ==========

  app.get('/api/sessions', async (req) => {
    const list = ctx.getLightSessionsState();
    if (!isMultiUserMode()) return list;
    const user = getAuthUser(req);
    if (user.role === 'admin') return list;
    return (list as Array<{ owner?: string }>).filter((s) => canAccessOwned(user, s.owner));
  });

  // ========== Legacy Session Tab Order (temporary synchronized compatibility bridge) ==========

  app.put('/api/session-order', async (req, reply): Promise<ApiResponse<{ order: string[] }>> => {
    try {
      const { order } = parseBody(SessionOrderUpdateSchema, req.body, 'Invalid session order');
      const user = getAuthUser(req);
      const result = await ctx.tabLayouts.putLegacyOrder(
        { owner: ownerLayoutKey(ownerFor(req)), isAdmin: user.role === 'admin' },
        order
      );
      return { success: true, data: { order: result.order } };
    } catch (error) {
      if (error instanceof TabLayoutValidationError) {
        return reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, error.message));
      }
      throw error;
    }
  });

  // ========== Session Creation ==========

  app.post('/api/sessions', async (req) => {
    const owner = ownerFor(req);
    // Global + per-user session cap.
    const capMsg = sessionCapacityMessage(ctx.sessions, owner);
    if (capMsg) return createErrorResponse(ApiErrorCode.OPERATION_FAILED, capMsg);

    if (isMultiUserMode() && owner) {
      const userRec = await findUser(owner).catch(() => undefined);
      if (userRec?.monthlySpendCapUsd !== undefined) {
        let spent = 0;
        for (const s of ctx.sessions.values()) {
          if (s.owner === owner) spent += s.totalCost ?? 0;
        }
        if (spent >= userRec.monthlySpendCapUsd) {
          return createErrorResponse(
            ApiErrorCode.FORBIDDEN,
            `Monthly spend cap ($${userRec.monthlySpendCapUsd.toFixed(2)}) reached ($${spent.toFixed(2)} spent)`
          );
        }
      }
    }

    const body = parseBody(CreateSessionSchema, req.body);
    // The top-level `model` is Claude's per-session `--model`. Every other CLI takes its model
    // in its own config object (`codexConfig.model` and so on), so a `model` here would be
    // dropped without a word; refuse it before anything is written for the session.
    if (body.model && !cliTakesSessionModel(body.mode ?? 'claude')) {
      return createErrorResponse(
        ApiErrorCode.INVALID_INPUT,
        'model applies to claude sessions only; other CLIs take their model in their own config object, such as codexConfig.model'
      );
    }
    // An attach launches nothing (the remote agent is already running), so a launch model
    // or advisor would be dropped the same way, so both are refused, as they have been since
    // they were added. The older launch fields (effort, envOverrides) predate this and keep
    // their silent ignore here, since refusing them now would break existing callers.
    if (body.attachRemoteSession && (body.model || body.advisorModel)) {
      return createErrorResponse(
        ApiErrorCode.INVALID_INPUT,
        'model and advisorModel shape a new launch, and attachRemoteSession launches nothing; leave them out when attaching'
      );
    }
    let workingDir = body.workingDir || process.cwd();
    let remote = undefined;

    // COD-105 — attach to a discovered (non-owned) remote tmux session. The
    // remote session is already running, so we skip the tmux-prereq probe and
    // build a NON-owned SessionRemote (detach-not-kill on close). Remote CASE
    // creation (owned durable sessions) is handled by the dedicated case-create
    // endpoint below, which #145 consolidated remote-host resolution into.
    if (body.attachRemoteSession) {
      // Remote hosts are admin-only infrastructure everywhere else (the list answers
      // `[]` to a non-admin; write and discovery routes are `adminOnly`), and the wake
      // below spawns the host's `wakeCommand` or broadcasts a packet. So the gate comes
      // FIRST — before the host is even looked up — or an unprivileged account could
      // invoke that executable for any configured `hostId` and only then be told the
      // workingDir was outside its workspace (reproduced upstream: wake spy fired, 403).
      if (isMultiUserMode() && !isAdmin(req)) {
        return createErrorResponse(ApiErrorCode.FORBIDDEN, 'Remote hosts are admin-only in multi-user mode');
      }
      const { hostId, remoteSessionName } = body.attachRemoteSession;
      const host = (await readRemoteHosts(CONCLAVEHUB_CONFIG_DIR)).find((item) => item.id === hostId);
      if (!host) return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Remote host not found');
      // An explicit wake request is the only thing that may wake a host, and the user
      // pressing Attach IS one (see quick-start for the same gate, and
      // `remote-wake.ts` for what must never call this). Without it a sleeping host
      // answers with an ssh failure that blames anything but the machine being asleep.
      const hostWake = await remoteWake.ensureHostAwake(wakeableHost(host), {
        timeoutMs: REMOTE_WAKE_REQUEST_READY_TIMEOUT_MS,
        // No session yet, so the wake events name their requester (multi-user routing).
        requestedBy: ownerFor(req),
      });
      if (hostWake === 'failed') {
        return createErrorResponse(
          ApiErrorCode.OPERATION_FAILED,
          `${host.label} did not come back after a wake-on-LAN request — nothing was attached`
        );
      }
      workingDir = `${host.username}@${host.host}:${remoteSessionName}`;
      remote = toAttachedSessionRemote(host, remoteSessionName, workingDir);
    }

    if (isHostOnlyMode() && !remote) {
      return createErrorResponse(
        ApiErrorCode.FORBIDDEN,
        'Local sessions are disabled in Host-only mode (CONCLAVEHUB_HOST_ONLY=1). Select a Member computer instead.'
      );
    }

    // Multi-user: shell mode is arbitrary command execution as the host account,
    // gated behind the same grant as bypass (section 6.3). Resolve the owner's grant
    // from the store so a GRANTED regular user is not wrongly denied (AuthUser role alone can't tell).
    if (
      getCli(body.mode ?? 'claude')?.capabilities.privilegedCommandGate &&
      !(await canUsernameRunPrivilegedCommands(owner))
    ) {
      return createErrorResponse(ApiErrorCode.FORBIDDEN, 'Shell sessions require the can-bypass-permissions grant');
    }

    // Multi-user linchpin (section 6.2): a non-admin's workingDir must resolve
    // inside their own case space. Enforced BEFORE any disk-mutating call below so
    // a foreign path can never be written into.
    if (!isWorkingDirAllowed(getAuthUser(req), workingDir)) {
      return createErrorResponse(ApiErrorCode.FORBIDDEN, 'workingDir is outside your workspace');
    }

    // Validate workingDir exists and is a directory. Bounded: a workingDir on a
    // network mount that stopped answering must not freeze the event loop, and
    // "did not answer" is reported as such, never as "does not exist".
    if (body.workingDir) {
      const kind = await probePathKind(workingDir, { pastCap: true });
      if (kind === 'unknown') {
        return createErrorResponse(
          ApiErrorCode.OPERATION_FAILED,
          describeUnknownPath('workingDir', workingDir, { pastCap: true })
        );
      }
      if (kind === 'absent') {
        return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'workingDir does not exist');
      }
      if (kind !== 'directory') {
        return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'workingDir is not a directory');
      }
    }

    // envOverrides flow through Session → tmux setenv (ephemeral, per-session).
    //
    // For keys the caller is actively setting, strip any stale disk entry a prior
    // ConclaveHub version may have written. Scope limited to:
    //   - Claude mode (OpenCode/Codex/Gemini/Antigravity don't read .claude/settings.local.json)
    //   - workingDir inside CASES_DIR / the per-user case space (ConclaveHub's managed
    //     territory — we never mutate .claude/settings.local.json in arbitrary user
    //     repos that POST /api/sessions can target, as those may have hand-authored
    //     values).
    const managedCasesBase = resolveCasesDir(getAuthUser(req));
    // `!isExternalCliMode()` is byte-identical to the eight-mode `!==` chain it replaces
    // (claude and shell are the two non-external modes) and, unlike the chain, cannot fall
    // behind the next CLI added.
    const canStripDisk =
      !isExternalCliMode(body.mode ?? 'claude') &&
      body.envOverrides &&
      Object.keys(body.envOverrides).length > 0 &&
      (workingDir.startsWith(CASES_DIR + '/') || workingDir.startsWith(managedCasesBase + '/'));
    if (canStripDisk) {
      await stripCaseEnvKeys(workingDir, Object.keys(body.envOverrides!));
    }

    // Write model override to .claude/settings.local.json if provided
    if (body.modelOverride !== undefined) {
      await updateCaseModel(workingDir, body.modelOverride || null);
    }

    // Plan-usage telemetry (App Settings → header chip): no request-time field
    // here anymore, and NO disk write — a settings.local.json statusLine used
    // to take precedence over the user's own global/project statusLine for ANY
    // `claude` run in that directory, including entirely outside ConclaveHub, with
    // no disclosure and no way to undo it (real bug, found 2026-08-31).
    // TmuxManager.createSession reads the persisted `showPlanUsageLimits`
    // setting FRESH at spawn (readPlanUsageTelemetryEnabled in hooks-config.ts)
    // and resolves it into an EPHEMERAL `claude --settings` CLI flag — never
    // written to disk, so a plain `claude` run outside ConclaveHub is untouched —
    // and applies uniformly to every claude creation path (this route, cron,
    // the Ralph Loop API, quick-start), not just this one. That resolution
    // also self-heals: it strips any legacy disk-written exporter an older
    // ConclaveHub build left behind.

    // Hooks for the workspace this session runs in (install vs refresh-only is the
    // `workspaceHooksEnabled` setting; see applyWorkspaceHooks). Never for a remote
    // attach (workingDir is a user@host:session pseudo-path — mkdir would create it
    // as a junk local dir), and only when the caller named a workingDir: the
    // process-cwd fallback is $HOME under installer-created services, and hooks
    // materializing in ~/.claude/settings.local.json was never asked for.
    if (!remote && body.workingDir && (body.mode ?? 'claude') === 'claude') {
      await applyWorkspaceHooks(workingDir, await ctx.getWorkspaceHooksEnabled());
    }

    // Refuse up front if the requested CLI cannot start, rather than spawning a pane that
    // dies on `command not found`. The message comes from the resolver, so it names where
    // resolution actually looked (server PATH, login shell, the entry's search dirs); a
    // LAUNCHER CLI answers with its own more specific reason instead — for dsh, whether the
    // binary is missing, no pane-capable profile exists, or the profile the caller NAMED
    // cannot drive a pane, which are three different things to go and fix.
    //
    // Scoped to EXTERNAL CLIs, matching what this route has always pre-flighted: claude and
    // shell deliberately fall through to tmux-manager's own not-found throw instead, and
    // pulling them forward here would change which error a missing claude produces.
    const requestedMode = body.mode ?? 'claude';
    if (getCli(requestedMode)?.capabilities.external) {
      const cliLaunchError = await resolveCliLaunchError(
        requestedMode,
        legacyConfigForMode(requestedMode, body as unknown as Record<string, unknown>)
      );
      if (cliLaunchError) {
        return createErrorResponse(ApiErrorCode.OPERATION_FAILED, cliLaunchError);
      }
    }

    // Approval hook module (omp): after the pre-flight, like the agent skill below, so a
    // CLI that cannot start leaves nothing in the workspace. Same remote and
    // named-workingDir conditions as the hooks above.
    if (!remote && body.workingDir) {
      await installApprovalHook(body.mode ?? 'claude', workingDir);
    }

    // Agent skill (docs/agent-control-plan.md §2): ADD-ONLY on create, same shared-
    // workspace rationale as the statusLine above: a create must never remove the
    // skill from under other live sessions in the repo. Marker-guarded, so a user's
    // own copy is never touched. Every CLI that takes the skill gets it in the directory
    // that CLI scans (`capabilities.agentSkillDir`); the same remote and named-workingDir
    // conditions as the hooks above, and only once the launch pre-flight passed, so a
    // CLI that cannot start leaves nothing in the workspace.
    const createSkillDir = agentSkillDir(getCli(body.mode ?? 'claude')?.capabilities);
    if (!remote && body.workingDir && createSkillDir && (await ctx.getAgentSkillEnabled())) {
      await injectAgentSkill(workingDir, createSkillDir);
    }

    // Pre-validate resumeSessionId: check that the conversation file actually exists
    // in Claude's projects directory. If not, skip resume to avoid confusing
    // "No conversation found" errors from Claude CLI.
    let validatedResumeId = body.resumeSessionId;
    if (validatedResumeId) {
      const projectsDir = join(process.env.HOME || homedir() || tmpdir(), '.claude', 'projects');
      let found = false;
      try {
        const projectDirs = await fs.readdir(projectsDir);
        for (const projDir of projectDirs) {
          const sessionFile = join(projectsDir, projDir, `${validatedResumeId}.jsonl`);
          try {
            const stat = await fs.stat(sessionFile);
            if (stat.size > 4000) {
              found = true;
              break;
            }
          } catch {
            // File doesn't exist in this project dir
          }
        }
      } catch {
        // Projects dir doesn't exist
      }
      if (!found) {
        console.log(`[Session] Resume session ${validatedResumeId} not found on disk, starting fresh`);
        validatedResumeId = undefined;
      }
    }

    const globalNice = await ctx.getGlobalNiceConfig();
    const modelConfig = await ctx.getModelConfig();
    const mode = body.mode || 'claude';
    // Synced App Settings launch defaults (capabilities.launchDefaults, codex's model,
    // effort and network access today) fill the CLI's own config object where the caller
    // left it unset.
    // Local launches only: a remote attach runs whatever the remote pane already runs.
    const launchBody = remote ? body : await applyLaunchDefaults(mode, body);
    // Where a model override comes from is a capability, and the three answers are
    // genuinely different mechanisms:
    //   'flag'                 — the CLI takes --model, so read the value the caller sent
    //                            in that CLI's own config object.
    //   'claude-settings-file' — claude alone, whose persistent model is written to
    //                            <case>/.claude/settings.local.json (`modelOverride`). A
    //                            per-session `model` from the caller goes out as --model and
    //                            wins; without one, the app-wide default applies.
    //   'none'                 — shell has no model; deepseek's is a composition entry in
    //                            the profile's config tree, not a session field
    //                            (docs/deepseek-integration.md). Both get nothing.
    const modelSource = getCli(mode)?.capabilities.model;
    const model =
      modelSource?.source === 'flag'
        ? (legacyConfigForMode(mode, launchBody as unknown as Record<string, unknown>)?.[
            modelSource.param ?? 'model'
          ] as string | undefined)
        : modelSource?.source === 'claude-settings-file'
          ? body.model || modelConfig?.defaultModel || undefined
          : undefined;
    const claudeModeConfig = await ctx.getClaudeModeConfig();
    // Section 6.3: force non-granted users to a classifier-guarded mode.
    const effectiveClaudeMode = await resolveClaudeModeForUsername(claudeModeConfig.claudeMode, owner);
    // Section 6.3: clamp Codex/Gemini/Antigravity bypass switches for a non-granted owner (no-op single-user/granted).
    const {
      codexConfig: gatedCodexConfig,
      geminiConfig: gatedGeminiConfig,
      antigravityConfig: gatedAntigravityConfig,
      piConfig: gatedPiConfig,
      grokConfig: gatedGrokConfig,
      deepSeekConfig: gatedDeepSeekConfig,
      copilotConfig: gatedCopilotConfig,
    } = await _clampExternalCliBypassForOwner(
      owner,
      launchBody.codexConfig,
      launchBody.geminiConfig,
      launchBody.antigravityConfig,
      launchBody.piConfig,
      launchBody.grokConfig,
      launchBody.deepSeekConfig,
      launchBody.copilotConfig
    );
    const terminalHistoryConfig = await ctx.getTerminalHistoryConfig();
    const session = new Session({
      workingDir,
      mode,
      name: body.name || '',
      mux: ctx.mux,
      useMux: true,
      niceConfig: globalNice,
      model,
      claudeMode: effectiveClaudeMode,
      allowedTools: claudeModeConfig.allowedTools,
      openCodeConfig: mode === 'opencode' ? launchBody.openCodeConfig : undefined,
      codexConfig: mode === 'codex' ? gatedCodexConfig : undefined,
      geminiConfig: mode === 'gemini' ? gatedGeminiConfig : undefined,
      antigravityConfig: mode === 'antigravity' ? gatedAntigravityConfig : undefined,
      piConfig: mode === 'pi' ? gatedPiConfig : undefined,
      grokConfig: mode === 'grok' ? gatedGrokConfig : undefined,
      copilotConfig: mode === 'copilot' ? gatedCopilotConfig : undefined,
      // No bypass switch to clamp (jcode has no approval prompts), so the body's own config.
      jcodeConfig: mode === 'jcode' ? launchBody.jcodeConfig : undefined,
      deepSeekConfig: mode === 'deepseek' ? gatedDeepSeekConfig : undefined,
      ompConfig: resolveOmpConfigForCreate(mode, workingDir, launchBody.ompConfig),
      resumeSessionId: validatedResumeId,
      envOverrides: await clampEnvOverridesForOwner(owner, body.envOverrides),
      effort: body.effort,
      advisorModel: body.advisorModel,
      tmuxHistoryLimit: terminalHistoryConfig.tmuxHistoryLimit,
      remote,
      owner,
      parentSessionId: resolveParentSessionId(ctx, req, body.parentSessionId, owner),
    });

    // Only a named workingDir: without one the session starts in the server's own cwd, which is no case.
    const placementCase = remote || !body.workingDir ? undefined : await inferLocalCaseName(req, workingDir);
    const placement = {
      ...(body.tabGroupId ? { tabGroupId: body.tabGroupId } : {}),
      ...(placementCase ? { caseName: placementCase } : {}),
    };
    const tabLayout =
      Object.keys(placement).length > 0 ? await ctx.addSession(session, placement) : await ctx.addSession(session);
    ctx.store.incrementSessionsCreated();
    ctx.persistSessionState(session);
    await ctx.setupSessionListeners(session);
    // Pre-seed the agent skill's preamble cache so its §0 bootstrap is a two-line
    // loader (see seedAgentSessionPreamble). Local sessions of a CLI that takes the
    // skill; best-effort.
    if (agentSkillDir(getCli(mode)?.capabilities) && !remote && (await ctx.getAgentSkillEnabled())) {
      await seedAgentSessionPreamble(session.id).catch((err: unknown) =>
        console.warn(`[agent-skill] preamble seed failed for ${session.id}: ${getErrorMessage(err)}`)
      );
    }
    getLifecycleLog().log({ event: 'created', sessionId: session.id, name: session.name });

    // Use light state for broadcast + response — buffers are fetched on-demand via /terminal.
    // Avoids serializing 2-3MB of terminal+text buffers per session creation.
    const lightState = ctx.getSessionStateWithRespawn(session);
    ctx.broadcast(SseEvent.SessionCreated, lightState);
    // A grouped creation (asked for, or its case's default group) also returns the
    // layout that placed it, so the browser draws the tab inside its group at once
    // instead of after a re-read.
    return {
      session: lightState,
      ...(body.tabGroupId || landedInGroup(tabLayout, session.id) ? { tabLayout } : {}),
    };
  });

  // ========== Set Session Color ==========

  app.put('/api/sessions/:id/color', async (req) => {
    const { id } = req.params as { id: string };
    const body = parseBody(SessionColorSchema, req.body, 'Invalid request body');
    const session = findSessionOrFail(ctx, id, req);

    const validColors = ['default', 'red', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink'];
    if (!validColors.includes(body.color)) {
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Invalid color');
    }

    session.setColor(body.color as SessionColor);
    persistAndBroadcastSession(ctx, session);
    return { color: session.color };
  });

  // ========== Delete Session ==========

  app.delete('/api/sessions/:id', async (req) => {
    const { id } = req.params as { id: string };
    const query = req.query as { killMux?: string };
    const killMux = query.killMux !== 'false'; // Default to true

    // A resumed/detached-but-never-live row (e.g. a non-claude "Resume" that
    // relaunched into a NEW session and wants to retire the old one it can no
    // longer reattach to) has no entry in ctx.sessions at all — only in
    // persisted state. Fall back to removing that persisted record directly
    // rather than 404ing: the caller means "make this row go away", and a
    // stale duplicate row is exactly what's left behind otherwise. Pinned
    // sessions keep their existing demote-not-delete protection.
    if (!ctx.sessions.has(id)) {
      // Called for its existence/ownership 404 side effect only — demoteOrRemoveSession
      // below re-looks-up the record by id, so the returned SessionState is unused here.
      findPersistedSessionOrFail(ctx.store, id, req);
      // The edit history goes with the record (same rule as `cleanupSession`).
      if (ctx.store.demoteOrRemoveSession(id) === 'removed') ctx.forgetEditHistory(id);
      // A detached session kept its agent inbox (server.ts _doCleanupSession drops it
      // only on killMux); retiring the row is the delete, so the mail goes now.
      agentInbox.drop(id);
      // Mirrors the broadcast at the tail of the live-session cleanup path
      // (_doCleanupSession in server.ts) — without it, other open tabs keep
      // showing the retired row until their next unrelated fetch.
      ctx.broadcast(SseEvent.SessionDeleted, { id });
      return {};
    }

    const session = findSessionOrFail(ctx, id, req);
    // Wake state is dropped by `cleanupSession` itself (server.ts), on EVERY cleanup
    // path — not here: the scheduled-run and admin paths clean up without this route.
    await ctx.cleanupSession(session.id, killMux, 'user_delete');
    return {};
  });

  // ========== Delete All Sessions ==========

  app.delete('/api/sessions', async (req): Promise<ApiResponse<{ killed: number }>> => {
    // Security: scope the bulk sweep to sessions the caller can access — a non-admin
    // must not wipe other users' sessions (canAccessOwned is allow-all for admin/single-user).
    const user = getAuthUser(req);
    const sessionIds = Array.from(ctx.sessions.values())
      .filter((s) => canAccessOwned(user, s.owner))
      .map((s) => s.id);
    let killed = 0;

    for (const id of sessionIds) {
      if (ctx.sessions.has(id)) {
        await ctx.cleanupSession(id, true, 'user_bulk_delete');
        killed++;
      }
    }

    return { success: true, data: { killed } };
  });
}
