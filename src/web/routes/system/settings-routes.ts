/**
 * @fileoverview License, settings, model configuration and saved window layouts.
 */
import { isLoginConfigured, type SystemRouteContext } from './shared.js';
import { isExplicitlyEnabled, isUnauthenticatedTunnelAcknowledged } from '../../network-auth-policy.js';
import { dataPath } from '../../../config/instance.js';
import {
  clearLicenseKey,
  getLicenseStatus,
  hasProFeature,
  isLicenseEnforced,
  saveLicenseKey,
} from '../../../config/license.js';
import { isMultiUserMode, maxUsers } from '../../../config/multiuser.js';
import {
  findSessionOrFail,
  isAdmin,
  parseBody,
  readJsonConfig,
  requireAdmin,
  SETTINGS_PATH,
  toggleService,
} from '../../route-helpers.js';
import { ApiErrorCode, createErrorResponse, getErrorMessage } from '../../../types.js';
import { getRelayTunnelConfig } from '../../../host/relay-tunnel.js';
import {
  CpuLimitSchema,
  ModelConfigUpdateSchema,
  SettingsUpdateSchema,
  SubagentParentMapSchema,
  SubagentWindowStatesSchema,
} from '../../schemas.js';
import { mutateSettingsFile, settingsWriteErrorResponse } from '../../settings-writer.js';
import { mergeCaseSettings, SharedCaseLimitError } from '../../case-state-sync.js';
import { resolveTerminalHistoryConfig } from '../../../config/terminal-history.js';
import { subagentWatcher } from '../../../subagent-watcher.js';
import { workflowRunWatcher } from '../../../workflow-run-watcher.js';
import { agentInboxPersistence } from '../../agent-inbox-persistence.js';
import { imageWatcher } from '../../../image-watcher.js';
import { SseEvent } from '../../sse-events.js';
import { dirname } from 'node:path';
import { existsSync, mkdirSync } from 'node:fs';
import { FastifyInstance } from 'fastify';
import fs from 'node:fs/promises';

/**
 * What GET /api/settings answers a NON-ADMIN in multi-user mode: settings.json minus what
 * belongs to the server's admin rather than to the reader. `voiceSettings.apiKey` is the
 * Deepgram key an admin saved, a credential (the reader's browser seeded it into its own
 * voice config and dictated on the admin's account); `caseOrder`, `lastUsedCase`, `lastPickedCase` and `caseSettings` name
 * the admin's cases. Everything else stays readable, because the page reads the synced feature
 * switches from it. Writes are admin-only there (PUT /api/settings). Exported for unit testing.
 */
export function settingsForNonAdmin(settings: unknown): unknown {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return settings;
  const out: Record<string, unknown> = { ...(settings as Record<string, unknown>) };
  delete out.caseOrder;
  delete out.lastUsedCase;
  delete out.lastPickedCase;
  delete out.caseSettings;
  delete out.voiceSttApiKey;
  const voice = out.voiceSettings;
  if (voice && typeof voice === 'object' && !Array.isArray(voice) && 'apiKey' in voice) {
    const voiceOut: Record<string, unknown> = { ...(voice as Record<string, unknown>) };
    delete voiceOut.apiKey;
    out.voiceSettings = voiceOut;
  }
  return out;
}

/**
 * The refusal of a tunnel enable with no login and no tunnel opt-in or acknowledgement: logs
 * the diagnostic line and returns the message for the 403. `late` is the case where the tunnel
 * was running when the request arrived and had stopped by the time it would be started; the
 * request's other settings were saved by then.
 */
function unauthenticatedTunnelRefusal(late: boolean): string {
  // Someone who set the network variable to get here before #706 is told why it stopped working.
  const networkAcknowledged = isExplicitlyEnabled(process.env.CONCLAVEHUB_ALLOW_UNAUTHENTICATED_NETWORK);
  console.warn(
    `[tunnel] Refused an unauthenticated tunnel ${late ? 'restart after a concurrent stop' : 'enable'} (no login, no tunnel opt-in, no acknowledgement${networkAcknowledged ? '; CONCLAVEHUB_ALLOW_UNAUTHENTICATED_NETWORK does not cover the tunnel' : ''})`
  );
  return (
    (late
      ? 'The Cloudflare tunnel stopped while these settings were being saved and was not restarted; ' +
        'the other settings were saved. '
      : '') +
    'Refusing to start the Cloudflare tunnel without authentication: it would publish ' +
    'full terminal control to a public URL with no password. Set CONCLAVEHUB_PASSWORD to ' +
    'require login, set CONCLAVEHUB_ALLOW_UNAUTHENTICATED_TUNNEL=1, or resend with ' +
    'acknowledgeUnauthTunnel:true to acknowledge an unauthenticated public tunnel.' +
    (networkAcknowledged
      ? ' CONCLAVEHUB_ALLOW_UNAUTHENTICATED_NETWORK is set, but it only acknowledges the network ' +
        'bind and no longer covers the tunnel.'
      : '')
  );
}

export function registerSystemSettingsRoutes(app: FastifyInstance, ctx: SystemRouteContext): void {
  const windowStatesPath = dataPath('subagent-window-states.json');

  const parentMapPath = dataPath('subagent-parents.json');

  // ========== License (Phase 2 Pro Gate) ==========

  app.get('/api/license', async () => {
    return {
      success: true,
      data: {
        ...getLicenseStatus(),
        enforced: isLicenseEnforced(),
        effectiveMaxUsers: maxUsers(),
      },
    };
  });

  app.put('/api/license', async (req, reply) => {
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    const body = (req.body ?? {}) as { key?: unknown };
    const key = typeof body.key === 'string' ? body.key.trim() : '';
    if (!key) {
      return reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'License key is required'));
    }
    try {
      const status = await saveLicenseKey(key);
      return {
        success: true,
        data: {
          ...status,
          enforced: isLicenseEnforced(),
          effectiveMaxUsers: maxUsers(),
        },
      };
    } catch (err) {
      return reply
        .code(400)
        .send(createErrorResponse(ApiErrorCode.INVALID_INPUT, getErrorMessage(err) || 'Invalid license key'));
    }
  });

  app.delete('/api/license', async (req, reply) => {
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    await clearLicenseKey();
    return {
      success: true,
      data: {
        ...getLicenseStatus(),
        enforced: isLicenseEnforced(),
        effectiveMaxUsers: maxUsers(),
      },
    };
  });

  app.get('/api/relay/status', async () => {
    const cfg = getRelayTunnelConfig();
    const licensed = !isLicenseEnforced() || hasProFeature('relay');
    return {
      success: true,
      data: {
        configured: cfg.configured,
        proRequired: cfg.configured && !licensed,
        publicUrl: cfg.publicUrl || undefined,
      },
    };
  });

  // ========== Settings ==========

  app.get('/api/settings', async (req) => {
    // A plain read. This route must NEVER write settings.json: readJsonConfig()
    // answers `{}` for ANY read failure (a parse error, EACCES, EMFILE), not
    // only for a missing file, and every page load calls this route, so a
    // "persist the default when the key is absent" reconcile here replaced a
    // whole settings file with one key on the first unlucky read. The plan-usage default is resolved by the
    // READERS instead: an absent `showPlanUsageLimits` means ON to
    // readPlanUsageTelemetryEnabled() (hooks-config.ts), the same way an absent
    // `workspaceHooksEnabled` means ON, and the client resolves its own display
    // default through planUsageChipEnabled(). Pinned by
    // test/routes/system-routes-settings-get-plan-usage-default.test.ts.
    const settings = await readJsonConfig<unknown>(SETTINGS_PATH, 'settings', {});
    // Readable by every signed-in user, but a non-admin in multi-user mode gets it without
    // the admin's credential and case names (settingsForNonAdmin). isAdmin is always true in
    // single-user mode, so that answer is the file as it is.
    return isAdmin(req) ? settings : settingsForNonAdmin(settings);
  });

  app.put('/api/settings', async (req, reply) => {
    // Multi-user mode: settings.json is ONE file for the whole server (feature switches,
    // the plan-usage collection switch, run mode, respawn presets, the tunnel), so a write
    // is admin-only, like every other server-wide setting (docs/multi-user-plan.md,
    // Settings row). Refused FIRST: nothing is parsed, written, toggled or started for a
    // non-admin. GET above stays readable by everyone. No-op in single-user mode.
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    const settings = parseBody(SettingsUpdateSchema, req.body, 'Invalid settings') as Record<string, unknown>;

    // COD-55: enabling the Cloudflare tunnel publishes the whole app (full terminal
    // control = effectively RCE) to a public *.trycloudflare.com URL. Because the
    // tunnel binds to loopback, server.ts's non-loopback bind guard never trips, and
    // with no CONCLAVEHUB_PASSWORD the auth middleware is inactive — so the tunnel URL is
    // unauthenticated. Refuse to start a tunnel unless auth is configured OR exposure
    // is acknowledged: either the CONCLAVEHUB_ALLOW_UNAUTHENTICATED_TUNNEL opt-in, or an
    // explicit per-request `acknowledgeUnauthTunnel:true` (the UI sends this after a
    // confirm dialog). This keeps curl/API/CLI callers protected by default while
    // letting an operator opt in from the browser without setting the env var.
    // Guard runs BEFORE persisting so a refused tunnelEnabled:true is not saved.
    // The tunnel opt-in is CONCLAVEHUB_ALLOW_UNAUTHENTICATED_TUNNEL / --allow-unauthenticated-tunnel,
    // never the network one (#706): install.sh writes CONCLAVEHUB_ALLOW_UNAUTHENTICATED_NETWORK
    // for every passwordless LAN install, and that acknowledges the LAN bind only.
    // Decided ONCE per request, whether or not the tunnel is running now, and required again
    // where the tunnel is really started below: the settings file awaits in between leave room
    // for a concurrent stop, and a save that found the tunnel running (so nothing was refused
    // here) must not then restart it unguarded.
    const tunnelEnableAuthorized =
      settings.tunnelEnabled === true &&
      (isLoginConfigured() ||
        isUnauthenticatedTunnelAcknowledged(ctx.allowUnauthenticatedTunnel) ||
        settings.acknowledgeUnauthTunnel === true);
    if (settings.tunnelEnabled === true && !tunnelEnableAuthorized && !ctx.tunnelManager.isRunning()) {
      const msg = unauthenticatedTunnelRefusal(false);
      throw Object.assign(new Error(msg), {
        statusCode: 403,
        body: createErrorResponse(ApiErrorCode.OPERATION_FAILED, msg),
      });
    }

    try {
      // acknowledgeUnauthTunnel is an ACTION field (not a stored setting) — strip
      // it before persisting so settings.json stays clean.
      const { acknowledgeUnauthTunnel, ...settingsToStore } = settings;
      // An enable that is not authorized only got this far because the tunnel was running.
      // It must never write tunnelEnabled:true: a concurrent stop has written false by now,
      // and true on disk would show a stopped tunnel as on. The stored value stays as it is.
      if (settings.tunnelEnabled === true && !tunnelEnableAuthorized) delete settingsToStore.tunnelEnabled;
      // caseSettings merges per case inside the serialised writer, so two devices saving different cases both land.
      const { caseSettings: incomingCases, ...plainSettings } = settingsToStore;
      // The map is read and written only while syncCaseState is on, so a PUT that carries it with the setting off
      // (as stored, or as this same PUT sets it) leaves the stored map alone.
      const { before: existing, after } = await mutateSettingsFile((current) => ({
        ...current,
        ...plainSettings,
        ...(incomingCases && (plainSettings.syncCaseState ?? current.syncCaseState) === true
          ? { caseSettings: mergeCaseSettings(current.caseSettings, incomingCases as never) }
          : {}),
      }));
      const merged = after ?? { ...existing, ...plainSettings };

      // tmux 3.7+ resizes tracked panes; older versions apply this to new panes.
      // Already-evicted history cannot be recovered on either version.
      if (settings.tmuxHistoryLimit !== undefined) {
        await ctx.mux.setHistoryLimit(resolveTerminalHistoryConfig(merged).tmuxHistoryLimit);
      }

      // Service toggles resolve from `merged` (existing + incoming), NEVER from the
      // raw request body. A PARTIAL PUT omits keys it does not intend to change, and
      // reading the body directly turned every omission into "apply the default":
      // a body of just `{showPlanUsageLimits:true}` would START the subagent watcher
      // (`?? true`) and STOP the workflow + image watchers (`?? false`), silently
      // undoing the user's persisted config. Reading `merged` makes any PUT reconcile
      // services to the effective stored settings instead, which also self-heals
      // drift. Same convention as the tmuxHistoryLimit block above.
      // Handle subagent tracking toggle dynamically
      toggleService((merged.subagentTrackingEnabled as boolean) ?? true, subagentWatcher, 'Subagent watcher');
      // The prompt-cache keep-warm keeps its default and cap in memory; a changed default or cap
      // makes it re-read them and re-evaluate every session now rather than at its next cache report.
      // Compared on `merged`, not tested for in the body: the browser sends both keys on every save.
      if (
        merged.promptCacheKeepWarm !== existing.promptCacheKeepWarm ||
        merged.promptCacheKeepWarmMaxHours !== existing.promptCacheKeepWarmMaxHours
      ) {
        ctx.keepWarm.rescheduleAll();
      }

      // Handle ultracode/workflow run watcher toggle dynamically (default OFF).
      // Either the docked panel OR the floating windows keep the watcher running.
      toggleService(
        ((merged.showUltracodeAgents as boolean) ?? false) || ((merged.ultracodeFloatingWindows as boolean) ?? false),
        workflowRunWatcher,
        'Workflow run watcher'
      );

      // Agent inbox snapshot (default OFF). From `merged` like the toggles above: a
      // partial PUT that omits the key must not switch it off and delete the file.
      agentInboxPersistence.setEnabled(merged.agentInboxPersistEnabled === true);

      // Handle image watcher toggle dynamically
      toggleService((merged.imageWatcherEnabled as boolean) ?? false, imageWatcher, 'Image watcher', () => {
        // Re-watch all active sessions that have image watcher enabled (never a remote session: its
        // workingDir is a path on the remote host, not on this disk; nor an adopted one, whose folder
        // is the neutral wrapper folder and not the foreign pane's work)
        for (const session of ctx.sessions.values()) {
          if (session.imageWatcherEnabled && !session.remote && !session.isAdopted) {
            imageWatcher.watchSession(session.id, session.workingDir);
          }
        }
      });

      // Plan-usage chip: its DISPLAY is per-device (client-side, see settings-ui.js),
      // but `showPlanUsageLimits` ALSO doubles as the telemetry COLLECTION switch,
      // persisted here in settingsToStore like any other setting (no special-casing
      // needed — see readPlanUsageTelemetryEnabled's doc comment in hooks-config.ts).
      // Telemetry COLLECTION used to be a SEPARATE, action-only, sticky mechanism
      // here: toggling the chip ON re-injected a statusLine.command into every
      // ACTIVE Claude session's settings.local.json so live % started flowing
      // without a new session. That disk write was the bug fixed 2026-08-31 (it
      // took precedence over the user's own statusline for ANY `claude` run in
      // that directory, including outside ConclaveHub, with no way to undo it).
      // Collection is now decided by TmuxManager.createSession/respawnPane reading
      // `showPlanUsageLimits` FRESH from settings.json at spawn time — no
      // per-session field, no per-request threading through cron/Ralph-loop/
      // quick-start/interactive-create (they all reach the same read), and no
      // (re)injection into an already-running session needed here: the NEXT
      // respawn (a Ralph cycle, `/clear`, a PTY-exit restart) already picks up
      // whatever this PUT just persisted.

      // Handle tunnel toggle dynamically
      if ('tunnelEnabled' in settings) {
        const tunnelEnabled = settings.tunnelEnabled as boolean;
        if (tunnelEnabled && !ctx.tunnelManager.isRunning()) {
          // The tunnel stopped since the guard above saw it running: the same authorization applies.
          if (!tunnelEnableAuthorized) {
            reply.code(403);
            return createErrorResponse(ApiErrorCode.OPERATION_FAILED, unauthenticatedTunnelRefusal(true));
          }
          // Loud warning whenever a public tunnel is started with no login in front of it, whether
          // acknowledged via the tunnel opt-in or the per-request UI confirmation.
          if (!isLoginConfigured()) {
            console.warn(
              '⚠️  [tunnel] Starting an UNAUTHENTICATED public Cloudflare tunnel — no CONCLAVEHUB_PASSWORD set. ' +
                'Anyone with the tunnel URL gets full terminal control (effectively RCE). ' +
                'Set CONCLAVEHUB_PASSWORD to require login.'
            );
          }
          ctx.tunnelManager.start(ctx.port, ctx.https);
          console.log('Tunnel started via settings change');
        } else if (tunnelEnabled && ctx.tunnelManager.isRunning() && ctx.tunnelManager.getUrl()) {
          // Tunnel already running — re-emit so the client gets the URL
          ctx.broadcast(SseEvent.TunnelStarted, { url: ctx.tunnelManager.getUrl() });
          console.log('Tunnel already running, re-broadcast URL to client');
        } else if (!tunnelEnabled && ctx.tunnelManager.isRunning()) {
          ctx.tunnelManager.stop();
          console.log('Tunnel stopped via settings change');
        }
      }

      return {};
    } catch (err) {
      if (err instanceof SharedCaseLimitError) {
        throw Object.assign(err, {
          statusCode: 400,
          body: createErrorResponse(ApiErrorCode.INVALID_INPUT, err.message),
        });
      }
      return settingsWriteErrorResponse(err);
    }
  });

  // ========== Model Configuration ==========

  app.get('/api/execution/model-config', async () => {
    const settings = await readJsonConfig<Record<string, unknown>>(SETTINGS_PATH, 'model config', {});
    return { success: true, data: settings.modelConfig || {} };
  });

  app.put('/api/execution/model-config', async (req, reply) => {
    // The `modelConfig` key of the server-wide settings.json (cron's and the plan
    // orchestrator's default model): admin-only in multi-user mode, like PUT /api/settings.
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    const modelConfig = parseBody(ModelConfigUpdateSchema, req.body, 'Invalid model config') as Record<string, unknown>;

    try {
      await mutateSettingsFile((current) => ({ ...current, modelConfig }));
      return {};
    } catch (err) {
      return settingsWriteErrorResponse(err);
    }
  });

  // ========== CPU Priority ==========

  app.get('/api/sessions/:id/cpu-limit', async (req) => {
    const { id } = req.params as { id: string };
    const session = findSessionOrFail(ctx, id, req);
    return {
      nice: session.niceConfig,
    };
  });

  app.post('/api/sessions/:id/cpu-limit', async (req) => {
    const { id } = req.params as { id: string };
    const session = findSessionOrFail(ctx, id, req);

    const priority = parseBody(CpuLimitSchema, req.body, 'Invalid request body');

    session.setNice(priority);
    ctx.persistSessionState(session);
    ctx.broadcast(SseEvent.SessionUpdated, { session: ctx.getSessionStateWithRespawn(session) });

    return {
      nice: session.niceConfig,
      note: 'Nice priority only affects newly created mux sessions, not currently running ones.',
    };
  });

  // ═══════════════════════════════════════════════════════════════
  // Subagent Management (window states, parents, monitoring, transcripts)
  // ═══════════════════════════════════════════════════════════════

  // ========== Subagent Window State Persistence ==========

  app.get('/api/subagent-window-states', async () => {
    return readJsonConfig(windowStatesPath, 'subagent window states', { minimized: {}, open: [] });
  });

  app.put('/api/subagent-window-states', async (req) => {
    const states = parseBody(SubagentWindowStatesSchema, req.body, 'Invalid window states') as Record<string, unknown>;
    try {
      const dir = dirname(windowStatesPath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
      await fs.writeFile(windowStatesPath, JSON.stringify(states, null, 2));
      return {};
    } catch (err) {
      return createErrorResponse(ApiErrorCode.OPERATION_FAILED, getErrorMessage(err));
    }
  });

  // ========== Subagent Parent Associations ==========

  app.get('/api/subagent-parents', async () => {
    return readJsonConfig(parentMapPath, 'subagent parent map', {});
  });

  app.put('/api/subagent-parents', async (req) => {
    const parentMap = parseBody(SubagentParentMapSchema, req.body, 'Invalid parent map');
    try {
      const dir = dirname(parentMapPath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
      await fs.writeFile(parentMapPath, JSON.stringify(parentMap, null, 2));
      return {};
    } catch (err) {
      return createErrorResponse(ApiErrorCode.OPERATION_FAILED, getErrorMessage(err));
    }
  });
}
