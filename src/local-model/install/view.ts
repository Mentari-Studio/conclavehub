/**
 * @fileoverview What the UI is shown about an install and the model library.
 */
import {
  type Candidate,
  type HarnessFact,
  LOCAL_MODEL_ERROR_LABELS,
  LOCAL_MODEL_ERROR_NEXT,
  LOCAL_MODEL_INSTALL_LABELS,
  type LocalModelAction,
  type LocalModelCatalog,
  type LocalModelDeveloperTools,
  type LocalModelErrorCode,
  type LocalModelHarnessRow,
  type LocalModelHarnessStatus,
  type LocalModelInstallError,
  type LocalModelInstallMessage,
  type LocalModelInstallView,
  type LocalModelLibraryAction,
  type LocalModelLibraryRow,
  type LocalModelNextStep,
  type LocalModelProgress,
  type LocalModelRuntimePin,
  type LocalModelStateFile,
  type Recommendation,
} from '../../types.js';
import { LOCAL_MODEL_ID_PATTERN } from '../../config/local-model-catalog.js';
import { formatGb } from '../format.js';
import { compareModelDigest } from '../connect.js';
import { INSTALL_STATE_TABLE, libraryOf } from './state.js';

// ---------- The view ----------

/** What is live and not in the state file, for the view. Gathered by the service on every GET. */
export interface InstallLiveFacts {
  /** The runtime child is alive (`RuntimeStatus.running`). */
  running: boolean;
  /** The supervisor stopped restarting the runtime (`RuntimeStatus.gaveUp`): the error `runtime-stopped` in state `installed`. */
  gaveUp: boolean;
  /** Another program holds the stored port: the error `port-in-use` in state `installed`. */
  portInUse: boolean;
  /** The last start of the runtime failed for another reason: the error `runtime-start-failed` in state `installed`, with what the runtime said. */
  startFailed?: { detail?: string };
  /** The stored digest against the runtime's current one (`compareModelDigest()`). `changed` is the error `model-changed`. Absent while not installed. */
  digest?: 'same' | 'changed' | 'unknown';
  developerTools: LocalModelDeveloperTools;
  /** The pinned runtime is unpacked on disk. */
  runtimeInstalled: boolean;
  /** The current download speed. Not stored, so absent after a restart. */
  bytesPerSecond?: number;
  /** For an error whose next step is `next-model`: the model to offer, from the current recommendation. */
  nextModel?: { modelId: string; modelLabel: string };
  pin: LocalModelRuntimePin;
  /** `LocalModelPaths.root`, for the "where it goes" line. */
  folder: string;
  /**
   * What the RUNNING runtime lists on disk (`/api/tags`), as last read. Absent while the
   * runtime is down or before the first read: the library then shows the state file's entries
   * as they were recorded, and offers no delete.
   */
  tags?: readonly { name: string; size: number; digest: string }[];
  /** What the model store takes on disk (`measureModelStore()`), once measured. */
  storeBytes?: number;
  /** The catalogue's label per model id, for a model the runtime lists and the state file does not know. */
  labels?: Readonly<Record<string, string>>;
  /**
   * The coding agents of the model in use (`buildHarnessRows()`), without their
   * `start-session` action: the view adds it once it knows whether a session can be started.
   * Absent while nothing is installed, and when the catalogue or the CLI registry could not be
   * read: the view then lists none.
   */
  harnesses?: readonly LocalModelHarnessRow[];
}

/** An error code with its sentence, its slots and its one next step. Pure. */
export function buildInstallError(
  code: LocalModelErrorCode,
  extra: {
    vars?: Record<string, string>;
    detail?: string;
    nextModel?: { modelId: string; modelLabel: string };
    /** The next step in the state the error is shown in, when it is not the code's default. */
    next?: LocalModelNextStep;
  } = {}
): LocalModelInstallError {
  const next = extra.next ?? LOCAL_MODEL_ERROR_NEXT[code];
  return {
    code,
    message: {
      text: LOCAL_MODEL_ERROR_LABELS[code],
      ...(extra.vars && Object.keys(extra.vars).length > 0 ? { vars: extra.vars } : {}),
    },
    next,
    ...(next === 'next-model' && extra.nextModel ? { nextModel: extra.nextModel } : {}),
    ...(extra.detail ? { detail: extra.detail } : {}),
  };
}

/**
 * What blocks a session in state `installed`, found live and never stored: another program
 * on the port, a runtime that keeps stopping, a runtime that did not start, a model that
 * changed. `undefined` when nothing does, which includes a runtime the person stopped. Pure.
 */
export function installedBlocker(
  state: LocalModelStateFile,
  live: InstallLiveFacts
): LocalModelInstallError | undefined {
  if (state.state !== 'installed') return undefined;
  if (!live.running && live.portInUse) {
    return buildInstallError('port-in-use', { vars: { port: String(state.runtime?.port ?? '') } });
  }
  if (!live.running && live.gaveUp) return buildInstallError('runtime-stopped');
  if (!live.running && live.startFailed) {
    // Start is the verb an installed model has: it tries the start again.
    return buildInstallError('runtime-start-failed', {
      next: 'start',
      ...(live.startFailed.detail ? { detail: live.startFailed.detail } : {}),
    });
  }
  if (live.digest === 'changed') return buildInstallError('model-changed');
  return undefined;
}

/**
 * The models on this Mac, for the view: the checked models of the state file joined with what
 * the running runtime lists. The model in use first, then the other checked models in the
 * order they were checked, then what the runtime lists beside them, by name. Pure.
 *
 * What a row offers:
 *  - `use`: a checked model the runtime does not contradict (`ready`), in a state whose row of
 *    `INSTALL_STATE_TABLE` lists `use`, unless it is the model of the installation (in use
 *    already) or of the stopped job (Resume goes on with that one).
 *  - `delete`: any model the running runtime lists, in a state that lists `delete-model`,
 *    unless it is the model of the installation or of the current job, and unless its name is
 *    not a plain `name:tag` (`LOCAL_MODEL_ID_PATTERN`): the delete route takes no other name.
 *    A checked model the runtime no longer lists (`missing`) can be deleted too: that drops
 *    its entry.
 */
export function buildLibraryRows(state: LocalModelStateFile, live: InstallLiveFacts): LocalModelLibraryRow[] {
  if (state.state === 'idle') return [];
  const stateActions = INSTALL_STATE_TABLE[state.state].actions;
  const tags = live.running ? live.tags : undefined;
  const jobModelId = state.model?.id;
  const canDelete = (id: string): boolean =>
    stateActions.includes('delete-model') && tags !== undefined && id !== jobModelId && LOCAL_MODEL_ID_PATTERN.test(id);
  const sized = (bytes: number | undefined): Pick<LocalModelLibraryRow, 'sizeBytes' | 'sizeGb'> =>
    bytes !== undefined && bytes > 0 ? { sizeBytes: bytes, sizeGb: formatGb(bytes) } : {};

  const rows: LocalModelLibraryRow[] = [];
  const entries = libraryOf(state);
  for (const entry of entries) {
    const tag = tags?.find((listed) => listed.name === entry.id);
    const active = state.state === 'installed' && entry.id === jobModelId;
    let status: LocalModelLibraryRow['status'] = 'ready';
    if (tags !== undefined) {
      if (!tag) status = 'missing';
      else if (compareModelDigest(entry.digest, tag.digest) === 'changed') status = 'changed';
    }
    // The model in use is compared on its own schedule too: what blocks a session says so here.
    if (active && live.digest === 'changed') status = 'changed';
    const actions: LocalModelLibraryAction[] = [];
    // The model of the installation is in use already, and the model of a stopped job is
    // what Resume goes on with: a switch is offered to every OTHER checked model.
    if (stateActions.includes('use') && status === 'ready' && entry.id !== jobModelId) actions.push('use');
    if (canDelete(entry.id)) actions.push('delete');
    rows.push({
      id: entry.id,
      label: entry.label,
      context: entry.context,
      ...sized(tag && tag.size > 0 ? tag.size : entry.bytes),
      active,
      verified: true,
      status,
      actions,
    });
  }
  rows.sort((a, b) => Number(b.active) - Number(a.active));

  const others = (tags ?? [])
    .filter((listed) => !entries.some((entry) => entry.id === listed.name))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const listed of others) {
    rows.push({
      id: listed.name,
      label:
        live.labels?.[listed.name] ?? (listed.name === jobModelId && state.model ? state.model.label : listed.name),
      ...sized(listed.size),
      active: false,
      verified: false,
      status: 'unverified',
      actions: canDelete(listed.name) ? ['delete'] : [],
    });
  }
  return rows;
}

/** What the service remembers of installs of a coding agent beside an installed model. In memory only. */
export interface AgentInstallMemory {
  /** The CLI id of the agent whose installer runs right now. */
  running?: string;
  /** The agents whose last install failed, by CLI id, with the end of what the installer printed. */
  failed?: Readonly<Record<string, { detail?: string }>>;
}

/**
 * The coding agents the model in use can be run with: every catalogue harness that is not
 * gated, has a fact, works at the model's context and accepts its name. The default agent
 * first, then the higher catalogue rank. The default is the agent of the installation
 * (`state.cli`) while it can be started, else the first one that can, so a client that names
 * no agent never starts one that is gone. Rows carry no `start-session` action yet: whether a
 * session can be started at all is the view's knowledge (`buildInstallView()`). Empty unless
 * the state is `installed`. Pure, and it compares no CLI id with a literal.
 */
export function buildHarnessRows(
  state: LocalModelStateFile,
  catalog: Pick<LocalModelCatalog, 'harnesses'>,
  facts: readonly HarnessFact[],
  memory: AgentInstallMemory = {}
): LocalModelHarnessRow[] {
  if (state.state !== 'installed' || !state.model) return [];
  const model = state.model;
  const ranked: Array<{ rank: number; row: LocalModelHarnessRow }> = [];
  for (const entry of catalog.harnesses) {
    if (entry.gated) continue;
    const fact = facts.find((candidate) => candidate.cli === entry.cli);
    if (!fact || model.context < entry.minContext) continue;
    let accepts = false;
    try {
      accepts = fact.acceptsModelId(model.id);
    } catch {
      accepts = false;
    }
    if (!accepts) continue;

    const installing = !fact.installed && memory.running === entry.cli;
    const status: LocalModelHarnessStatus = fact.installed
      ? 'ready'
      : installing
        ? 'installing'
        : fact.installable
          ? 'installable'
          : 'setup-needed';
    const failure = status === 'installable' ? memory.failed?.[entry.cli] : undefined;
    const readyMark = entry.readyMark ?? fact.readyMark;
    ranked.push({
      rank: entry.rank,
      row: {
        cli: entry.cli,
        cliLabel: fact.label,
        default: false,
        status,
        ...((status === 'installable' || status === 'installing') && fact.installCommand !== undefined
          ? { installCommand: fact.installCommand }
          : {}),
        ...(entry.slowFirstTurn ? { slowFirstTurn: true } : {}),
        ...(readyMark !== undefined ? { readyMark } : {}),
        ...(failure
          ? {
              error: {
                message: { text: LOCAL_MODEL_INSTALL_LABELS.errHarnessFailed, vars: { cli: fact.label } },
                ...(failure.detail ? { detail: failure.detail } : {}),
              },
            }
          : {}),
        // One installer at a time: while one runs, no other agent is offered for install.
        actions: status === 'installable' && memory.running === undefined ? ['install'] : [],
      },
    });
  }
  ranked.sort((a, b) => b.rank - a.rank);
  const rows = ranked.map((entry) => entry.row);
  const chosen = state.cli?.id;
  const fallback =
    rows.find((row) => row.cli === chosen && row.status === 'ready') ??
    rows.find((row) => row.status === 'ready') ??
    rows.find((row) => row.cli === chosen);
  if (!fallback) return rows;
  fallback.default = true;
  return [fallback, ...rows.filter((row) => row !== fallback)];
}

/**
 * The actions the server accepts right now: the state row's list narrowed by what is live.
 * `rows` is `buildLibraryRows()` of the same two arguments, for a caller that has it. Pure.
 */
export function allowedActions(
  state: LocalModelStateFile,
  live: InstallLiveFacts,
  rows: readonly LocalModelLibraryRow[] = buildLibraryRows(state, live)
): LocalModelAction[] {
  const actions = INSTALL_STATE_TABLE[state.state].actions;
  const blocked = installedBlocker(state, live) !== undefined;
  return actions.filter((action) => {
    if (action === 'use') return rows.some((row) => row.actions.includes('use'));
    if (action === 'delete-model') return rows.some((row) => row.actions.includes('delete'));
    if (action === 'install-agent') return (live.harnesses ?? []).some((row) => row.actions.includes('install'));
    // From idle a Remove only clears what an earlier one kept: offered while there is something.
    if (state.state === 'idle') return action !== 'remove' || (live.storeBytes ?? 0) > 0;
    if (state.state !== 'installed') return true;
    if (action === 'start') return !live.running;
    if (action === 'stop') return live.running;
    if (action === 'start-session') {
      // With the agents known, a session needs one that can be started. Unknown (the registry
      // could not be read) is not "none": the launch itself says what is missing then.
      const anAgent = live.harnesses === undefined || live.harnesses.some((row) => row.status === 'ready');
      return live.running && !blocked && anAgent;
    }
    return true;
  });
}

/** How far a download is, as the window prints it. Pure. */
function buildProgress(
  progress: { completedBytes: number; totalBytes: number },
  bytesPerSecond: number | undefined
): LocalModelProgress {
  const view: LocalModelProgress = {
    completedBytes: progress.completedBytes,
    totalBytes: progress.totalBytes,
    completedGb: formatGb(progress.completedBytes),
    totalGb: formatGb(progress.totalBytes),
  };
  if (bytesPerSecond !== undefined && Number.isFinite(bytesPerSecond) && bytesPerSecond >= 0) {
    view.bytesPerSecond = Math.round(bytesPerSecond);
    view.mbPerSecond = String(Math.round(bytesPerSecond / 1_000_000));
    const left = progress.totalBytes - progress.completedBytes;
    if (bytesPerSecond > 0 && left >= 0) view.secondsLeft = Math.ceil(left / bytesPerSecond);
  }
  return view;
}

/** The `install` object of the GET. Pure: every size text comes from `formatGb()`, every sentence from `LOCAL_MODEL_INSTALL_LABELS`. */
export function buildInstallView(state: LocalModelStateFile, live: InstallLiveFacts): LocalModelInstallView {
  const runtimeDownload = live.runtimeInstalled ? 0 : live.pin.bytes;
  const library = buildLibraryRows(state, live);
  const view: LocalModelInstallView = {
    state: state.state,
    running: live.running,
    developerTools: live.developerTools,
    runtime: {
      version: live.pin.version,
      installed: live.runtimeInstalled,
      downloadBytes: runtimeDownload,
      downloadGb: formatGb(runtimeDownload),
      unpackedGb: formatGb(live.pin.unpackedBytes),
    },
    folder: live.folder,
    library,
    ...(live.storeBytes !== undefined ? { store: { bytes: live.storeBytes, gb: formatGb(live.storeBytes) } } : {}),
    harnesses: [],
    actions: allowedActions(state, live, library),
  };
  if (state.state === 'idle') return view;

  if (state.model) {
    view.model = { id: state.model.id, label: state.model.label };
    view.context = state.model.context;
  }
  if (state.cli) {
    view.cli = state.cli.id;
    view.cliLabel = state.cli.label;
  }
  if (state.runtime) view.port = state.runtime.port;

  if (state.state === 'installed') {
    if (state.loaded) {
      view.loaded = {
        context: state.loaded.context,
        memoryBytes: state.loaded.sizeBytes,
        memoryGb: formatGb(state.loaded.sizeBytes),
        onGpu: state.loaded.sizeVramBytes === state.loaded.sizeBytes,
      };
    }
    if (state.connection) view.endpointId = state.connection.endpointId;
    const blocker = installedBlocker(state, live);
    if (blocker) view.error = blocker;
    // An agent that can be started offers a session exactly when the model does.
    const canStart = view.actions.includes('start-session');
    view.harnesses = (live.harnesses ?? []).map((row) =>
      row.status === 'ready' && canStart ? { ...row, actions: ['start-session', ...row.actions] } : { ...row }
    );
    // The default agent is the one a client that names none starts: never one that is gone
    // while another can be started.
    const preferred = view.harnesses.find((row) => row.default);
    if (preferred) {
      view.cli = preferred.cli;
      view.cliLabel = preferred.cliLabel;
    }
    return view;
  }

  if (state.step) view.step = state.step;
  if (state.steps) view.steps = [...state.steps];
  // A download whose total is not known yet has nothing to show.
  if (state.progress && state.progress.totalBytes > 0) {
    view.progress = buildProgress(state.progress, state.state === 'installing' ? live.bytesPerSecond : undefined);
  }
  if (state.state === 'failed' && state.error) {
    view.error = buildInstallError(state.error.code, {
      vars: state.error.vars,
      detail: state.error.detail,
      nextModel: live.nextModel,
      // A job has no Start verb: what helps there is to run the step again.
      ...(LOCAL_MODEL_ERROR_NEXT[state.error.code] === 'start' ? { next: 'retry' as const } : {}),
    });
  }
  return view;
}

/**
 * `recommendation` with every row marked that is a checked model of the library at the row's
 * context (`Candidate.library`): `active` for the model in use, `ready` for one a switch can
 * take. The chooser then says the model is on this Mac and switches without a download. A
 * recommendation with nothing to mark is handed back as it is. Pure.
 */
export function markLibraryCandidates(recommendation: Recommendation, view: LocalModelInstallView): Recommendation {
  const mark = (candidate: Candidate): Candidate => {
    const row = view.library.find(
      (entry) => entry.verified && entry.id === candidate.modelId && entry.context === candidate.context
    );
    if (!row) return candidate;
    if (row.active) return { ...candidate, library: 'active' };
    return row.actions.includes('use') ? { ...candidate, library: 'ready' } : candidate;
  };
  if (view.library.length === 0 || !recommendation.pick) return recommendation;
  const pick = mark(recommendation.pick);
  const alternatives = recommendation.alternatives.map(mark);
  const changed = pick !== recommendation.pick || alternatives.some((row, i) => row !== recommendation.alternatives[i]);
  return changed ? { ...recommendation, pick, alternatives } : recommendation;
}

/** A sentence of the install as plain English text, its slots filled. For an API error message and the log. Pure. */
export function formatInstallMessage(message: LocalModelInstallMessage): string {
  const vars = message.vars ?? {};
  return message.text.replace(/\{([a-zA-Z]+)\}/g, (slot, key: string) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? vars[key] : slot
  );
}
