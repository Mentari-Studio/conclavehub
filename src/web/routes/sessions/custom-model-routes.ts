/**
 * @fileoverview Point a running session at a custom model endpoint.
 */
import { guardSessionConfigDirHome, type SessionRouteContext } from './shared.js';
import {
  canAccessOwned,
  findSessionOrFail,
  getAuthUser,
  parseBody,
  persistAndBroadcastSession,
} from '../../route-helpers.js';
import { CustomModelSelectionSchema } from '../../schemas.js';
import { ApiErrorCode, createErrorResponse } from '../../../types.js';
import { applyCustomModelInjection, removeConfigDir } from '../../../custom-model-injection-apply.js';
import { getCli } from '../../../config/cli-registry/registry.js';
import { freeOnlyRefusal, readCustomModelHosts, resolveCustomModelContextLength } from '../../../custom-model-hosts.js';
import { getDataDir } from '../../../config/instance.js';
import { sensitiveLaunchRefusal } from '../../../agents/sensitive-data.js';
import { getLocalModelService } from '../../../local-model/install-job.js';
import { buildCustomModelInjection } from '../../../custom-model-injection.js';
import { matchesPattern } from '../../../config/cli-registry/patterns.js';
import {
  CLAUDE_MIN_SAFE_CONTEXT_TOKENS,
  exceedsSafeContextFloor,
  getLlamaSwapStatus,
  triggerLlamaSwapLoad,
} from '../custom-model-routes.js';
import { FastifyInstance } from 'fastify';

export function registerSessionCustomModelRoutes(app: FastifyInstance, ctx: SessionRouteContext): void {
  // ========== Custom Model Endpoint Profiles (docs/custom-model-endpoints-plan.md) ==========
  //
  // Applies (or clears) a session's custom OpenAI-compatible endpoint selection and
  // RESTARTS the pane's CLI process — these harnesses read endpoint config at process
  // start, not per-turn, so a live hot-swap isn't possible (confirmed with the
  // maintainer). Endpoints come from the admin-configured custom-model-hosts store
  // (chunk 3's CRUD routes), never raw client-supplied env — that's what keeps this
  // route safe to let any session owner call for their own session, unlike the
  // generic envOverrides field the privilegedEnvKeys clamp exists to guard.
  //
  // ⚠️ Local sessions only for now. A remote session's `restartCli()` renders
  // `ssh ... tmux new-session -A`, which reattaches the durable remote tmux rather than
  // restarting the agent, and the env lands on the LOCAL pane running ssh, which
  // forwards nothing; docker is the same attach-or-create shape. Both used to answer
  // `restarted: true` and change nothing, so they are refused until those paths are
  // plumbed (the env would have to ride the remote/in-container launch command).
  app.post('/api/sessions/:id/custom-model', async (req) => {
    const { id } = req.params as { id: string };
    const body = parseBody(CustomModelSelectionSchema, req.body, 'Invalid request body');
    const session = findSessionOrFail(ctx, id, req);

    if (session.remote || session.docker) {
      return createErrorResponse(
        ApiErrorCode.INVALID_INPUT,
        'Custom model endpoints are not supported for remote (SSH) or Docker sessions yet'
      );
    }
    // Its own check: this restarts the CLI in the pane, and an adopted pane's CLI is not ours to restart.
    if (session.isAdopted) {
      return createErrorResponse(
        ApiErrorCode.INVALID_INPUT,
        'Custom model endpoints are not available for adopted sessions: ConclaveHub did not start this agent'
      );
    }
    if (session.isBusy()) {
      return createErrorResponse(ApiErrorCode.SESSION_BUSY, 'Session is busy');
    }

    if ('clear' in body) {
      const { previousConfigDir } = session.setCustomModel(undefined);
      removeConfigDir(previousConfigDir);
      const restarted = await session.restartCli();
      persistAndBroadcastSession(ctx, session);
      return { customModel: session.customModel, restarted };
    }

    const entry = getCli(session.mode);
    if (!entry) {
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, `No CLI registry entry for mode ${session.mode}`);
    }
    if (entry.capabilities.customModelInjection.kind === 'unsupported') {
      return createErrorResponse(ApiErrorCode.OPERATION_FAILED, `${session.mode} has no known custom-model mechanism`);
    }

    const hosts = await readCustomModelHosts(getDataDir());
    const endpoint = hosts.find((h) => h.id === body.endpointId);
    if (!endpoint) {
      return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Model endpoint not found');
    }
    const cmSensitive = await sensitiveLaunchRefusal(
      { cli: session.mode, endpoint: endpoint.id, model: body.modelId },
      { dir: session.workingDir, owner: session.owner }
    );
    if (cmSensitive) return createErrorResponse(ApiErrorCode.FORBIDDEN, cmSensitive);
    // The model ConclaveHub runs on this Mac: only while its own runtime is up, and only the model
    // that was installed, with the digest stored then (undefined for every other endpoint).
    // Before anything is written or restarted.
    const localModelRefusal =
      freeOnlyRefusal(endpoint, body.modelId) ??
      (await getLocalModelService().launchRefusalMessage(endpoint.id, body.modelId));
    if (localModelRefusal) return createErrorResponse(ApiErrorCode.OPERATION_FAILED, localModelRefusal);
    // Discovery's per-model figure wins; the endpoint's user-set default covers models
    // whose size discovery could not determine (a gateway that states none, say). With
    // neither, the existing "no override, CLI assumes its own default" behaviour stands.
    const contextLength = resolveCustomModelContextLength(endpoint, body.modelId);
    const slotCount = endpoint.modelSlotCounts?.[body.modelId];

    // A CLI whose config alone cannot select the model also gets its `model` launch param
    // forced (pi/omp `custom/<id>`, grok's block name, and codex now carries its bare
    // selected id too). The argv engine DROPS a token that
    // fails its pattern rather than quoting it, which would silently launch the CLI on its
    // own default provider again, so refuse an id the pattern cannot carry up front.
    // The check runs on the PURE build result, before applyCustomModelInjection below:
    // the forced launch id only comes out of that build, and writing first would mean a
    // refused id already replaced the config dir a live codex session uses as CODEX_HOME.
    // It also runs before the two confirmations, so nobody agrees to evict a model only
    // to be told the id was never usable.
    const modelSpec = entry.launch.params.model;
    const injection = buildCustomModelInjection(entry, endpoint, body.modelId, contextLength);
    const forcedLaunchModel = injection.kind === 'unsupported' ? undefined : injection.launchModel;
    if (
      forcedLaunchModel !== undefined &&
      modelSpec?.type === 'token' &&
      !matchesPattern(modelSpec.pattern, forcedLaunchModel)
    ) {
      return createErrorResponse(
        ApiErrorCode.INVALID_INPUT,
        `Model id ${JSON.stringify(body.modelId)} cannot be passed to ${session.mode} on its command line`
      );
    }

    // Some CLIs (today: only claude) carry enough of their own fixed system-prompt/tool-
    // schema overhead that a small enough real context guarantees a first-message failure
    // no matter what CLAUDE_CODE_MAX_CONTEXT_TOKENS says — confirmed live at ~36.4K tokens
    // against a model configured with a real 16384-token context. Warn before committing
    // to a restart that's certain to fail, rather than letting the user discover it via a
    // cryptic 400 from the CLI itself. Answered by `confirmedContext` (or the legacy
    // `confirmed`, which still means both) — NOT by `confirmedSwap`: this warning is
    // about the caller's own session, and the swap warning below is about someone
    // else's, so an answer to one is not consent to the other.
    if (!(body.confirmed || body.confirmedContext) && exceedsSafeContextFloor(entry, contextLength, slotCount)) {
      return {
        requiresContextWarning: true,
        modelId: body.modelId,
        contextLength,
        minSafeContextTokens: CLAUDE_MIN_SAFE_CONTEXT_TOKENS,
        ...(slotCount && slotCount > 1 ? { slotCount } : {}),
      };
    }

    // llama.cpp runs exactly one model at a time; llama-swap unloads and reloads it on
    // demand, which can take anywhere from a few seconds to over a minute — long enough
    // that a session mid-swap looks indistinguishable from one that never left the native
    // backend. Feature-detected via llama-swap's own `GET /running` (a plain llama.cpp
    // server has no such endpoint and reads as `isLlamaSwap: false` — nothing to check).
    const swapStatus = await getLlamaSwapStatus(endpoint);
    const currentlyLoaded = swapStatus.running.find((r) => r.state === 'ready')?.model ?? swapStatus.running[0]?.model;
    // Distinct from targetReady below: this is ONLY about whether proceeding would evict a
    // model another session is actively using — true even if nothing is loaded at all yet
    // would be wrong here (nothing to evict), so this stays narrowly "a DIFFERENT model is
    // currently ready".
    const swapNeeded = swapStatus.isLlamaSwap && !!currentlyLoaded && currentlyLoaded !== body.modelId;
    // Whether the TARGET model itself is already the one loaded and ready — false whether
    // nothing is loaded yet, a different model is loaded, or this one is loaded but still
    // mid-load. Drives both the actual load trigger below and modelSwapInProgress in the
    // response; deliberately broader than swapNeeded, which only gates the confirmation ask.
    const targetReady = swapStatus.running.some((r) => r.model === body.modelId && r.state === 'ready');

    // Only ask when switching would actually take the model away from another session
    // that is currently using it — never just because a swap is needed at all. Answered
    // by `confirmedSwap` (or the legacy `confirmed`). ⚠ It must NOT read
    // `confirmedContext`: this check runs second, and while the two shared one flag a
    // user who clicked past a too-small-context warning had already, silently, agreed to
    // evict another session's model.
    if (swapNeeded && !(body.confirmed || body.confirmedSwap)) {
      const conflicting = [...ctx.sessions.values()].filter(
        (s) =>
          s.id !== session.id && s.customModel?.endpointId === endpoint.id && s.customModel?.modelId === currentlyLoaded
      );
      if (conflicting.length > 0) {
        // Applying a custom model is ungated for any session owner, so in multi-user
        // mode a non-admin pointing their own session at a shared endpoint must not
        // learn another user's session names in the confirm dialog — with
        // autoNameSessions on, those names are that user's own prompts. The swap is
        // still blocked pending confirmation regardless of ownership (a foreign
        // session is just as real a disruption); only which ones get NAMED is scoped.
        const requestUser = getAuthUser(req);
        const affectedSessions = conflicting
          .filter((s) => canAccessOwned(requestUser, s.owner))
          .map((s) => ({ id: s.id, name: s.name }));
        return { requiresConfirmation: true, currentlyLoadedModel: currentlyLoaded, affectedSessions };
      }
    }

    const applied = applyCustomModelInjection(
      entry,
      endpoint,
      body.modelId,
      session.id,
      contextLength,
      session.workingDir,
      await guardSessionConfigDirHome(entry, (envVar) => session.ownEnvValue(envVar))
    );
    if (!applied) {
      return createErrorResponse(ApiErrorCode.OPERATION_FAILED, `${session.mode} has no known custom-model mechanism`);
    }

    const { previousConfigDir } = session.setCustomModel(
      {
        endpointId: endpoint.id,
        modelId: body.modelId,
        label: endpoint.label,
        envKeys: applied.envKeys,
        configDir: applied.configDir,
        launchModel: applied.launchModel,
        homeEnvVar: applied.homeEnvVar,
      },
      applied.envOverrides
    );
    // Clean up the OLD config dir on disk, unless the new one happens to reuse the same
    // path (same session, configDir kind again) — never delete the dir we just wrote.
    if (previousConfigDir && previousConfigDir !== applied.configDir) {
      removeConfigDir(previousConfigDir);
    }

    // Actually kick off llama-swap's load now, rather than waiting on the restarted CLI's
    // own first prompt to do it — confirmed live that applying a selection alone never
    // reached the llama-swap server at all (nothing in its own logs), since llama-swap has
    // no "switch model" admin call, only a real inference request naming the model.
    if (swapStatus.isLlamaSwap && !targetReady) {
      triggerLlamaSwapLoad(endpoint, body.modelId);
    }

    const restarted = await session.restartCli();
    persistAndBroadcastSession(ctx, session);
    return { customModel: session.customModel, restarted, modelSwapInProgress: swapStatus.isLlamaSwap && !targetReady };
  });
}
