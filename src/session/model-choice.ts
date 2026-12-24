/**
 * @fileoverview The model a session was given and the one its CLI reports.
 */
import { basename, isAbsolute } from 'node:path';
import { type CustomModelBookkeeping } from '../types.js';
import { getCli } from '../config/cli-registry/registry.js';
import { compileVersionRegex } from '../config/cli-registry/patterns.js';
import { resolveConfigModel } from '../model-config-resolvers.js';
import { legacyConfigForMode } from '../session-cli-registry-bridge.js';
import { readScreenModel, sanitizeModelName, type ReportedModelSource } from '../session-display-model.js';
import type { Session } from '../session.js';
import { cliTakesSessionModel } from './cli-traits.js';

/** What this file reads and calls on the session. */
type Host = Pick<
  Session,
  | '_antigravityConfig'
  | '_codexConfig'
  | '_configModel'
  | '_configModelGen'
  | '_copilotConfig'
  | '_customModel'
  | '_deepSeekConfig'
  | '_docker'
  | '_envOverrides'
  | '_geminiConfig'
  | '_grokConfig'
  | '_isStopped'
  | '_jcodeConfig'
  | '_model'
  | '_modelLineRe'
  | '_modelLineRows'
  | '_modelRejectWords'
  | '_ompConfig'
  | '_openCodeConfig'
  | '_pendingEnvUnsets'
  | '_piConfig'
  | '_remote'
  | '_reportedModel'
  | 'emit'
  | 'mode'
  | 'noteReportedModel'
  | 'workingDir'
>;

/**
 * The full selection incl. bookkeeping, for state.json ONLY (`__customModel`, the
 * same disk-only convention as `getEnvOverridesForPersist()`). Carries no injected env
 * values, so nothing secret lands on disk; recovery re-derives them from the endpoint store.
 * Without this a ConclaveHub restart left the pane on the custom endpoint (tmux keeps
 * its `setenv`s) while `customModel` came back undefined, so the state was wrong and
 * clearing had nothing to unset. Must NOT be included in any API-bound serializer.
 *
 * The one value it does carry is the session's own home directory (`ownEnv`, narrowed to
 * `homeEnvVar`), a path like `configDir` beside it: the selection overwrote the tmux
 * `setenv` that held it, so without this a clear after a restart would lose it. Any other
 * entry of `ownEnv` may be a credential and stays in memory, and so does a `homeEnvVar`
 * value that is not an absolute path: the registry types that name as any env var, so a
 * `clis.json` override can point it at a credential.
 */
export function getCustomModelForPersist(session: Host): CustomModelBookkeeping | undefined {
  if (!session._customModel) return undefined;
  const { ownEnv, ...selection } = session._customModel;
  const { homeEnvVar } = selection;
  const ownHome = homeEnvVar ? ownEnv?.[homeEnvVar] : undefined;
  return {
    ...selection,
    envKeys: [...selection.envKeys],
    ...(homeEnvVar && ownHome && isAbsolute(ownHome) ? { ownEnv: { [homeEnvVar]: ownHome } } : {}),
  };
}

/**
 * Update this session's custom-model selection and merge the endpoint's injected env
 * vars into `_envOverrides` — first UNDOING whatever the previous selection injected
 * (removing exactly those env keys, and putting back a value the session had set under
 * one itself), so switching endpoints, or clearing back to the harness's native cloud
 * default, never leaves a stale key behind and never loses the session's own `DSH_HOME`
 * or `CLAUDE_CONFIG_DIR`. Synchronous and
 * side-effect-free beyond mutating state, matching `setNice`/`setColor` above — this
 * class does no file IO, so it reports the PREVIOUS `configDir` (if any) for the
 * caller to clean up on disk (custom-model-injection.ts's configDir kind).
 *
 * Keys the previous selection injected that the new one does not re-set are queued
 * for `tmux setenv -u` on the next respawn (`_pendingEnvUnsets`, threaded through
 * `_buildRespawnPaneOptions().unsetEnvKeys`): the tmux session inherits every
 * `setenv` into `respawn-pane`, so dropping them from the map alone would relaunch
 * the CLI still pointed at the old endpoint — and for the `configDir` kinds, at a
 * `HOME`/`CODEX_HOME`/`GROK_HOME` the caller has just deleted. A key put back stays out
 * of that queue: `applyEnvOverrides()` writes its value over the injected one.
 *
 * `next.ownEnv` is for recovery, which states the session's own values itself: after a
 * restart `_envOverrides` holds what the previous run injected (`CLAUDE_CONFIG_DIR` is
 * persisted), and reading those as the session's own would pin it to a deleted directory.
 */
export function setCustomModel(
  session: Host,
  next: CustomModelBookkeeping | undefined,
  envOverrides?: Record<string, string>
): { removedEnvKeys: string[]; previousConfigDir: string | undefined } {
  const previousConfigDir = session._customModel?.configDir;
  const removedEnvKeys: string[] = [];
  if (session._customModel) {
    const previousOwnEnv = session._customModel.ownEnv ?? {};
    for (const key of session._customModel.envKeys) {
      if (session._envOverrides) delete session._envOverrides[key];
      removedEnvKeys.push(key);
      const own = previousOwnEnv[key];
      if (own) {
        session._envOverrides = { ...(session._envOverrides ?? {}), [key]: own };
        session._pendingEnvUnsets.delete(key);
      } else {
        session._pendingEnvUnsets.add(key);
      }
    }
  }
  // Read after the undo, so a switch between endpoints carries the own values across. An
  // empty value is skipped: `applyEnvOverrides()` never set one, so it has nothing to
  // restore, and the injected key still has to be unset.
  const ownEnv: Record<string, string> = { ...next?.ownEnv };
  if (!next?.ownEnv) {
    for (const key of Object.keys(envOverrides ?? {})) {
      const own = session._envOverrides?.[key];
      if (own) ownEnv[key] = own;
    }
  }
  session._customModel = next ? { ...next, envKeys: [...next.envKeys], ownEnv } : undefined;
  if (envOverrides && Object.keys(envOverrides).length > 0) {
    session._envOverrides = { ...(session._envOverrides ?? {}), ...envOverrides };
    // A key the new selection sets again does not need an unset (applyEnvOverrides
    // would set it right back anyway); keep the list to what actually goes away.
    for (const key of Object.keys(envOverrides)) session._pendingEnvUnsets.delete(key);
  }
  return { removedEnvKeys, previousConfigDir };
}

/**
 * Force the custom-model selection's `launchModel` (pi/omp `custom/<id>`, grok's
 * `[model.<name>]` block name, codex's bare selected id) onto the CLI's `model`
 * launch param. Where that param
 * lives is registry DATA — the entry's `legacyConfigField` (`piConfig`, `grokConfig`,
 * ...) or the top-level `model` for an entry that declares none — so this stays a
 * generic reader rather than a branch per CLI. Applied on the OPTIONS only, on both the
 * respawn and the create path: the stored `<Mode>Config` keeps whatever model the user
 * chose at create, which is exactly what a later clear must fall back to.
 */
export function withCustomModelLaunchModel<
  T extends import('../mux-interface.js').RespawnPaneOptions | import('../mux-interface.js').CreateSessionOptions,
>(session: Host, options: T): T {
  const launchModel = session._customModel?.launchModel;
  if (!launchModel) return options;
  const entry = getCli(session.mode);
  if (!entry) return options;
  const field = entry.launch.legacyConfigField;
  if (!field) return { ...options, model: launchModel };
  const bag = options as unknown as Record<string, unknown>;
  const existing = (bag[field] ?? {}) as Record<string, unknown>;
  return { ...options, [field]: { ...existing, model: launchModel } };
}

/**
 * Read the model the CLI's own footer names off the same capture, for a CLI whose
 * registry entry declares `capabilities.modelDetect`.
 *
 * Unlike `_readWatching`, a capture that could not be read, or a footer the pattern
 * does not find (a popup covering it, a footer turned off), KEEPS the last model. The
 * two are not symmetric: background work ends and its badge must go, while a model does
 * not stop running because something was drawn over the row that names it.
 */
export function noteScreenModel(session: Host, paneText: string | null): void {
  if (paneText === null) return;
  const pattern = modelLinePattern(session);
  if (!pattern) return;
  const model = readScreenModel(paneText, pattern, session._modelLineRows, {
    rejectWords: session._modelRejectWords,
    // A footer field equal to the folder this session runs in is the folder, never the
    // model: the generic half of the rule, for every CLI.
    cwdBasename: basename(session.workingDir),
  });
  if (model) session.noteReportedModel('screen', model);
}

/**
 * The regex reading this CLI's model off its footer, or null for a CLI that declares
 * none. Compiled once per session through `compileVersionRegex()` (null, never a throw,
 * for a pattern it refuses), like the working- and watching-line patterns.
 */
export function modelLinePattern(session: Host): RegExp | null {
  if (session._modelLineRe === undefined) {
    const detect = getCli(session.mode)?.capabilities.modelDetect;
    session._modelLineRe = detect?.screenLine ? compileVersionRegex(detect.screenLine) : null;
    session._modelLineRows = detect?.screenLines ?? 1;
    session._modelRejectWords = detect?.rejectWords ?? [];
  }
  return session._modelLineRe;
}

/**
 * Record a model the running CLI reported for itself: its statusline (claude's
 * exporter, via `POST /api/status-telemetry`) or its own footer. The newest report
 * wins whatever its source. An empty or unprintable report changes nothing.
 *
 * @returns true when the reported model changed (and `displayModelChanged` was emitted)
 */
export function noteReportedModel(session: Host, source: ReportedModelSource, raw: unknown): boolean {
  const model = sanitizeModelName(raw);
  if (!model) return false;
  if (session._reportedModel?.model === model && session._reportedModel.source === source) return false;
  session._reportedModel = { model, source };
  // The status does not change with it, so it needs a broadcast (and a persist) of its own.
  session.emit('displayModelChanged');
  return true;
}

/**
 * The same option bag the spawn reads its launch params from: `model` at the top for
 * claude (the `--model` or app-wide default it was created with; inert for every other
 * CLI, which is why it is not handed over for them), each other CLI's own
 * `<Mode>Config`. Where a param lives is registry data (`legacyConfigForMode`).
 */
export function launchOptionBag(session: Host): Record<string, unknown> {
  return {
    model: cliTakesSessionModel(session.mode) ? session._model : undefined,
    openCodeConfig: session._openCodeConfig,
    codexConfig: session._codexConfig,
    geminiConfig: session._geminiConfig,
    antigravityConfig: session._antigravityConfig,
    piConfig: session._piConfig,
    grokConfig: session._grokConfig,
    copilotConfig: session._copilotConfig,
    jcodeConfig: session._jcodeConfig,
    deepSeekConfig: session._deepSeekConfig,
    ompConfig: session._ompConfig,
  };
}

/**
 * Read the model this session's CLI config pins, with the reader its registry entry
 * names (`capabilities.modelDetect.configResolver`), and announce a change. Async and
 * bounded (the reader probes before it reads); a read that lands after a newer one,
 * or after the session stopped, is dropped. A remote or docker session's CLI reads its
 * config on another machine or in its container, so nothing local is read for it.
 */
export function refreshConfigModel(session: Host): void {
  const name = getCli(session.mode)?.capabilities.modelDetect?.configResolver;
  if (!name || session._remote || session._docker) return;
  const gen = ++session._configModelGen;
  const overrides = session._envOverrides;
  resolveConfigModel(name, {
    config: legacyConfigForMode(session.mode, launchOptionBag(session)),
    // The session's own env first (already clamped for a non-granted owner), then the
    // server's: what the pane's CLI inherits.
    env: (key) => overrides?.[key] ?? process.env[key],
  }).then(
    (model) => {
      if (gen !== session._configModelGen || session._isStopped) return;
      // Sanitized where it is published (resolveDisplayModel), like every source.
      const next = model || null;
      if (next === session._configModel) return;
      session._configModel = next;
      session.emit('displayModelChanged');
    },
    () => {
      /* A reader answers null on doubt and never throws; a throw changes nothing. */
    }
  );
}
