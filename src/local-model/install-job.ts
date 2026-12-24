/**
 * @fileoverview The local model install job: its state table, the pure reducer over it, the
 * pure view of it, and the service that drives it.
 *
 * ONE job at a time. The job is five steps in a fixed order (`LOCAL_MODEL_INSTALL_STEPS`:
 * runtime, model, verify, agent, connect; `agent` is left out when the coding agent is
 * installed). Its state is one of five (`LocalModelInstallState`), stored in the state file.
 *
 * A LIBRARY with ONE model in use. The store can hold several models; exactly one of them is
 * the model in use: the one the saved endpoint record lists, the runtime is started for and a
 * session may be launched on. `LocalModelStateFile.library` lists every model that passed the
 * check through ConclaveHub. A job makes its model the one in use when it ends: an install (also
 * from `installed`, which adds a model and keeps the earlier ones) or a switch (`use`, the two
 * steps `USE_JOB_STEPS`: nothing is downloaded, the model is loaded and checked again and its
 * digest must still be the stored one).
 *
 * The state table. "On disk" names what lies under the local model folder; the two writes
 * outside it belong to the `connect` step.
 *
 * | State        | On disk                                   | A server restart            | Cancel                 | Allowed next actions            |
 * |--------------|-------------------------------------------|-----------------------------|------------------------|---------------------------------|
 * | `idle`       | nothing, or leftovers a Remove could not  | stays `idle`                | refused (409)          | install                         |
 * |              | delete (never read back)                  |                             |                        |                                 |
 * | `installing` | what the finished steps wrote, plus what  | becomes `paused` at the     | becomes `paused` at    | cancel                          |
 * |              | the current step has written so far       | same step; nothing resumes  | the same step          |                                 |
 * |              | (see the step table)                      | without a click             |                        |                                 |
 * | `paused`     | as `installing` at that step, nothing in  | stays `paused`              | refused (409)          | resume, install (another        |
 * |              | flight                                    |                             |                        | choice), use (a checked model), |
 * |              |                                           |                             |                        | delete a model, remove          |
 * | `failed`     | as `installing` at that step, nothing in  | stays `failed`, same error  | refused (409)          | resume (try again), install     |
 * |              | flight                                    |                             |                        | (another choice), use, delete a |
 * |              |                                           |                             |                        | model, remove                   |
 * | `installed`  | the runtime, the private home, the model  | stays `installed`; the      | refused (409)          | start a session, start or stop  |
 * |              | in use and every other model of the       | runtime is started again    |                        | the runtime, install (add a     |
 * |              | library                                   | when it was not stopped     |                        | model), use, delete a model,    |
 * |              |                                           |                             |                        | install a coding agent, remove  |
 *
 * The step table. Every step is IDEMPOTENT, so Resume and "Try again" re-enter the step the
 * job stopped in; they first make sure the runtime runs when the step needs it.
 *
 * | Step      | Adds to disk                          | Cancel                                   | Resume                                         |
 * |-----------|---------------------------------------|------------------------------------------|------------------------------------------------|
 * | `runtime` | the archive's partial file, then the  | aborts the download, the partial file    | continues the partial file with a Range        |
 * |           | unpacked runtime, then the private    | stays                                    | request, or skips what is already unpacked     |
 * |           | home once the runtime started         |                                          |                                                |
 * | `model`   | the model store: partial blobs, then  | aborts the pull request, which stops the | pulls again; the runtime continues its partial |
 * |           | the model                             | download; the partial blobs stay         | blobs                                          |
 * | `verify`  | nothing (the model is loaded into     | aborts the request in flight             | runs the three checks again from the first     |
 * |           | memory)                               |                                          |                                                |
 * | `agent`   | whatever the coding agent's own       | kills the installer's process group      | looks for the binary first and runs the        |
 * |           | installer writes, outside our folder; |                                          | installer only when it is still missing        |
 * |           | never removed by us                   |                                          |                                                |
 * | `connect` | our endpoint record and the settings  | honoured before the first write; once    | writes both again                              |
 * |           | flag: the two writes outside our      | the writes began they finish and the job |                                                |
 * |           | folder. The state file claims them    | ends `installed`                         |                                                |
 * |           | first                                 |                                          |                                                |
 *
 * How the memory budget gets measured before a model is downloaded (ONE consent, bound to the
 * size shown): the person confirms `Candidate.installBytes` once. The `runtime` step then
 * gets and starts the runtime, reads the device total from its log and judges the choice
 * again with it (`modelFitsBudget()`; `recommend()` with the same options names the next
 * model). When the chosen model at the chosen context no longer fits, the job fails right
 * there with `does-not-fit` and the next model that fits, BEFORE the model download starts. When it fits, the job goes on without a second question: the sizes that were
 * confirmed did not change. From then on the GET reports `budgetSource: 'measured'`.
 *
 * Rules:
 *  - `reduceInstallJob()` is PURE and total: an event the transition table does not list for
 *    the current state is refused by returning the SAME object, which the service answers
 *    with 409 `wrong-state`.
 *  - The reducer moves the state, the step, the error and the progress. The FACTS a step
 *    learns (the port and pid, the measured total, the pull's total, the digest, what the
 *    runtime loaded, the previous settings flag) are written by the service through
 *    `mutateLocalModelState()` and never change the state.
 *  - A job read as `installing` at boot was interrupted by the restart: the service applies
 *    the event `restart` before anything else, so it is `paused` and waits for a click.
 *  - A new install or a switch from `paused` or `failed` REPLACES the job. When it names another
 *    model, what the old job left of its model is deleted from the store first: the model
 *    through the runtime when it was downloaded whole, and the partial blobs of a download that
 *    was interrupted (the runtime knows no model for those, so they are deleted as files). A
 *    model of the library is never deleted that way: it was checked, and it stays until the
 *    person deletes it.
 *  - Installing another model and switching change which model the runtime holds (it holds
 *    one), and often its context. Both are refused (409 `sessions-open`) while live sessions
 *    use the endpoint, like Stop: their coding agents were started with the other model's name.
 *  - While a job that started from `installed` is not finished (`installing`, `paused`,
 *    `failed`), no session is started: the launch check wants the state `installed`. `use` on
 *    the earlier model is the way back.
 *  - A model is deleted ONLY through the runtime (`deleteModel()`), by a name that is in the
 *    server's own listing (the library or the runtime's tags), never by a path. The model of
 *    the installation or of the current job is refused (`model-active`): switch first, or
 *    Remove. Deleting moves no state: it is not an event of the reducer, and whether a state
 *    allows it is the `delete-model` action of its row in `INSTALL_STATE_TABLE`.
 *  - Install is checked before anything is downloaded: admin only in multi-user mode; the
 *    model, the context and the coding agent must be a row the current recommendation offers;
 *    the coding agent must be a harness row of the catalogue; `acknowledgedBytes` must be the
 *    server's own total.
 *  - No CLI id is compared with a literal here: the coding agent is a catalogue row plus a
 *    `HarnessFact`.
 *  - The coding agent is chosen PER SESSION. The state file's `cli` is the agent of the job
 *    and, once installed, the default one; the view's `harnesses` lists every catalogue harness
 *    the model in use can be run with (`buildHarnessRows()`). The launch check
 *    (`launchRefusalMessage()`) asks about the endpoint and the model, never about the agent.
 *  - Installing one more coding agent beside an installed model (`installAgent()`,
 *    `POST /api/local-model/agent`) is NOT a job and not an event of the reducer: the state
 *    stays `installed` whatever the installer does, so a failed `npm install` never blocks a
 *    session on a model that works. It runs in the background through the same install slot
 *    and the same stock command as the `agent` step, one at a time, and what it leaves behind
 *    is in memory only (`LocalModelHarnessRow.status` `installing`, or its `error`).
 *
 * The service (`createLocalModelService()`), beyond the reducer:
 *  - Verbs run one at a time on one queue, so two installs sent together cannot both find the
 *    state free. The view is not on that queue: the window polls it every second.
 *  - An interrupted step is never recorded as failed, whatever its last call answered (an
 *    aborted request looks like a network error): the job looks at its own signal before it
 *    writes `failed`. Cancel writes `paused` itself; a server that is stopping writes nothing,
 *    so the file still says `installing` and the next start reads that as a paused job.
 *  - A download's progress is kept in memory, written to the state file every few seconds and
 *    when the job pauses or fails. The view shows the live figure and its speed.
 *  - What blocks a session on an installed model (another program on the port, a runtime that
 *    keeps stopping or did not start, a model whose digest changed) is found live and shown as
 *    `error` on the view. It is never stored, and the state stays `installed`.
 *  - `launchRefusalMessage()` is what every path that STARTS a coding agent on the managed
 *    endpoint asks first: a new session with the model, a model applied to a session, the
 *    attach that starts an agent in a session that has none, and the rebuild after a reboot.
 *    The digest is read again for every one of them. Two things are not launches and are not
 *    asked: a pane that survived a server restart (its agent is already running), and a
 *    respawn cycle (it types into the agent that runs).
 *  - With a model installed, `boot()` puts the saved endpoint record back when it is gone (a
 *    config-backup restore can take it away), starts the runtime unless it was stopped, and
 *    reads the digest again.
 *  - A runtime an earlier server left behind (a crash, a forced quit) is never left running
 *    under a deleted folder or beside a second one: its pid is stored the moment it is
 *    spawned, a start adopts or replaces it, and Stop, Remove and the boot of anything that
 *    is not a running installation end it (`RuntimeSupervisor.stop({ previousPid })`).
 *  - An installed model keeps the runtime VERSION it was installed with: when a later build
 *    pins another version, the stored one is started for as long as its folder is unpacked.
 *  - A job whose end could not be written to the state file (a full disk) is not lost: the
 *    outcome is kept in memory, the view shows it, Resume and a new install start from it, and
 *    the next verb writes it. The same holds for any `installing` in the file while this
 *    process runs no job, which is what a restart leaves too.
 *  - Stop and "Use another port" are refused (409 `sessions-open`) while live sessions use
 *    the model: their coding agents were given the address when they started.
 *  - The view's `library` joins the state file's checked models with what the running runtime
 *    lists, and `store` is the disk use of the blob folder. Neither is asked for on every
 *    one-second poll: both are cached (`TAGS_RECHECK_MS`, `STORE_RECHECK_MS`), refreshed in the
 *    background, and thrown away by every verb and step that changes them.
 */
import {
  type Candidate,
  type CandidateHarness,
  getErrorMessage,
  type HarnessFact,
  LOCAL_MODEL_INSTALL_LABELS,
  type LocalModelAgentRequest,
  type LocalModelConflict,
  type LocalModelDeleteRequest,
  type LocalModelDeveloperTools,
  type LocalModelErrorCode,
  type LocalModelHarnessRow,
  type LocalModelInstallError,
  type LocalModelInstallRequest,
  type LocalModelInstallStep,
  type LocalModelInstallView,
  type LocalModelLibraryEntry,
  type LocalModelRemoveRequest,
  type LocalModelResumeRequest,
  type LocalModelRuntimeRequest,
  type LocalModelStateFile,
  type LocalModelUseRequest,
  type RecommendOptions,
} from '../types.js';
import {
  deleteModel,
  getRuntimeVersion,
  listOpenAiModels,
  listRunning,
  listTags,
  type OllamaTagModel,
  type OllamaTarget,
  pullModel,
  readModelDigest,
  verifyModel,
} from './ollama-client.js';
import {
  chooseRuntimePort,
  createRuntimeSupervisor,
  ensureRuntimeInstalled,
  isRuntimeInstalled,
  measureModelStore,
  OLLAMA_RUNTIME_PIN,
  removeLocalModelFiles,
  removePartialModelBlobs,
  RUNTIME_PORT_FIRST,
  type RuntimeStartResult,
  type RuntimeStatus,
  type RuntimeSupervisor,
} from './runtime.js';
import { getCli } from '../config/cli-registry/registry.js';
import {
  CLI_INSTALL_TIMEOUT_MS,
  type CliInstallResult,
  forgetResolvedCli,
  runInstallCommand,
  stockInstallCommand,
  tryBeginCliInstall,
} from '../cli-install-runner.js';
import { isCliEntryInstalled, probeStockCliAvailability } from '../utils/cli-installed-probes.js';
import { readHardware } from './hardware.js';
import { getLocalModelCatalog, LOCAL_MODEL_ID_PATTERN } from '../config/local-model-catalog.js';
import { buildHarnessFacts } from './harness-facts.js';
import { modelFitsBudget, needBytes, recommend } from './recommend.js';
import { checkDeveloperTools } from './developer-tools.js';
import { appendAdminAudit } from '../web/admin-audit.js';
import {
  compareModelDigest,
  connectLocalModel,
  disconnectLocalModel,
  ensureLocalEndpoint,
  inspectLocalEndpoint,
  isLocalModelEndpointId,
  LOCAL_MODEL_ENDPOINT_ID,
  type LocalEndpointInspection,
  moveLocalEndpoint,
} from './connect.js';
import { readCustomModelHosts } from '../custom-model-hosts.js';
import { getDataDir } from '../config/instance.js';
import { IDLE_LOCAL_MODEL_STATE, mutateLocalModelState, readLocalModelState } from './state-store.js';
import { localModelPaths, type LocalModelPaths, runtimeBinaryForVersion } from './paths.js';
import { formatGb } from './format.js';
import {
  type LocalModelActor,
  type LocalModelService,
  type LocalModelServiceDeps,
  type LocalModelVerbResult,
} from './install/service-types.js';
import {
  INSTALL_STATE_TABLE,
  INSTALL_TRANSITIONS,
  type InstallJobEvent,
  jobSteps,
  libraryOf,
  reduceInstallJob,
  upsertLibraryEntry,
} from './install/state.js';
import {
  type AgentInstallMemory,
  buildHarnessRows,
  buildInstallError,
  buildInstallView,
  formatInstallMessage,
  type InstallLiveFacts,
} from './install/view.js';

export {
  INSTALL_STATE_TABLE,
  INSTALL_STEP_TABLE,
  USE_JOB_STEPS,
  type InstallJobEvent,
  type InstallJobEventType,
  INSTALL_TRANSITIONS,
  libraryOf,
  upsertLibraryEntry,
  jobSteps,
  reduceInstallJob,
} from './install/state.js';
export {
  type InstallLiveFacts,
  buildInstallError,
  installedBlocker,
  buildLibraryRows,
  buildHarnessRows,
  allowedActions,
  buildInstallView,
  markLibraryCandidates,
  formatInstallMessage,
} from './install/view.js';
export {
  type LocalModelActor,
  type LocalModelVerbResult,
  type LocalModelServiceDeps,
  type LocalModelService,
} from './install/service-types.js';

/** How often a download's progress is written to the state file. The window reads the live figure, not the file. */
const PROGRESS_FLUSH_MS = 5_000;

/** How long a digest read stays good for the view. A session launch always reads it again. */
const DIGEST_RECHECK_MS = 30_000;

/** How long a read of the runtime's listings may take. */
const RUNTIME_READ_TIMEOUT_MS = 5_000;

/** How long the runtime's list of models stays good for the view. Every verb and step that changes the store throws it away. */
const TAGS_RECHECK_MS = 5_000;

/** How long a measurement of the model store stays good for the view. */
const STORE_RECHECK_MS = 30_000;

/** How long the view waits for the FIRST listing and measurement. Later ones are read in the background. */
const FIRST_LISTING_WAIT_MS = 300;

/** The window a download speed is measured over when the source reports none. */
const SPEED_WINDOW_MS = 5_000;

/** How much of an installer's output is kept as the error detail. */
const INSTALLER_DETAIL_CHARS = 1_000;

/** How a step ended. */
type StepOutcome =
  | { kind: 'done' }
  | { kind: 'cancelled' }
  | { kind: 'fail'; code: LocalModelErrorCode; vars?: Record<string, string>; detail?: string; nextModelId?: string };

const DONE: StepOutcome = { kind: 'done' };

const CANCELLED: StepOutcome = { kind: 'cancelled' };

const baseUrlOf = (port: number): OllamaTarget => ({ baseUrl: `http://127.0.0.1:${port}` });

function conflict(
  reason: LocalModelConflict['reason'],
  extra: Partial<LocalModelConflict> = {},
  vars?: Record<string, string>
): LocalModelVerbResult {
  const text = {
    'job-running': LOCAL_MODEL_INSTALL_LABELS.conflictJobRunning,
    'already-installed': LOCAL_MODEL_INSTALL_LABELS.conflictAlreadyInstalled,
    'size-changed': LOCAL_MODEL_INSTALL_LABELS.conflictSizeChanged,
    'sessions-open': LOCAL_MODEL_INSTALL_LABELS.conflictSessionsOpen,
    'wrong-state': LOCAL_MODEL_INSTALL_LABELS.conflictWrongState,
    'model-active': LOCAL_MODEL_INSTALL_LABELS.conflictModelActive,
    'runtime-not-running': LOCAL_MODEL_INSTALL_LABELS.errRuntimeNotRunning,
  }[reason];
  return { ok: false, status: 409, conflict: { reason, message: { text, ...(vars ? { vars } : {}) }, ...extra } };
}

/** A supervisor that is built when it is first started, so a server that never installs a model builds none. */
function lazySupervisor(build: () => RuntimeSupervisor): RuntimeSupervisor {
  let instance: RuntimeSupervisor | undefined;
  return {
    start: (options) => (instance ??= build()).start(options),
    stop: async (options) => {
      // Built for a stored pid too: a runtime an earlier server left behind has no instance here.
      if (instance || options?.previousPid !== undefined) await (instance ??= build()).stop(options);
    },
    status: () => (instance ? instance.status() : { running: false, restarts: 0, gaveUp: false }),
  };
}

/** Whether a write failed for lack of space. */
function isDiskFullError(err: unknown): boolean {
  const code = typeof err === 'object' && err !== null ? (err as NodeJS.ErrnoException).code : undefined;
  return code === 'ENOSPC' || code === 'EDQUOT' || /no space left on device/i.test(getErrorMessage(err));
}

/** How a job ended, as the `fail` event carries it. */
type JobFailure = Omit<Extract<InstallJobEvent, { type: 'fail' }>, 'type'>;

/** Forgets the cached lookups of a CLI's binaries the way the CLI registry routes do, then probes it again. */
async function recheckCliInstalledNow(cli: string): Promise<boolean> {
  const entry = getCli(cli);
  if (!entry) return false;
  forgetResolvedCli(cli, entry.discovery.binaries);
  const stockAvailability = await probeStockCliAvailability();
  return isCliEntryInstalled(entry, stockAvailability);
}

class LocalModelServiceImpl implements LocalModelService {
  private readonly deps: LocalModelServiceDeps;
  /** The one job of this process, while it runs. */
  private job: { controller: AbortController; promise: Promise<void> } | undefined;
  /** Verbs run one at a time, so two installs cannot both find the state free. */
  private verbChain: Promise<unknown> = Promise.resolve();
  private recovery: Promise<void> | undefined;
  private stopping = false;
  /** A verb wrote `installing` and is about to start the job: the view must not take that for a job that is gone. */
  private jobStarting = false;
  /**
   * How the last job ended when the state file could not be told (a full disk): the failure,
   * or nothing for a pause, and the download as it stood. Shown from memory and written by
   * the next verb.
   */
  private unrecorded: { failure?: JobFailure; progress?: { completedBytes: number; totalBytes: number } } | undefined;
  /** The download in flight, as last reported. The state file gets it every few seconds. */
  private liveProgress: { completedBytes: number; totalBytes: number; bytesPerSecond?: number } | undefined;
  private lastProgressFlush = 0;
  private speedSamples: Array<{ at: number; bytes: number }> = [];
  /** The last start found another program on the stored port. */
  private portInUse = false;
  /** The last start failed for another reason, with what the runtime said. Cleared by a start that works and by Stop. */
  private startFailed: { detail?: string } | undefined;
  private digestStatus: 'same' | 'changed' | 'unknown' | undefined;
  private digestCheckedAt = 0;
  /** What the runtime on `port` last listed on disk, and when. Thrown away whenever the store may have changed. */
  private tagsCache: { at: number; port: number; tags: OllamaTagModel[] } | undefined;
  private tagsRefresh: Promise<void> | undefined;
  /** What the model store last took on disk, and when. */
  private storeCache: { at: number; bytes: number } | undefined;
  private storeRefresh: Promise<void> | undefined;
  /**
   * The install of one more coding agent beside an installed model, while its installer runs.
   * Not a job: the state file never hears of it, and the state stays `installed`.
   */
  private agentInstall: { cli: string; controller: AbortController; promise: Promise<void> } | undefined;
  /** The agents whose last such install failed, with the end of what the installer printed. Forgotten at a restart. */
  private readonly agentFailures = new Map<string, { detail?: string }>();

  constructor(deps: Partial<LocalModelServiceDeps>) {
    const pin = deps.pin ?? OLLAMA_RUNTIME_PIN;
    this.deps = {
      readHardware: () => readHardware(),
      getCatalog: getLocalModelCatalog,
      buildHarnessFacts: (catalog) => buildHarnessFacts(catalog),
      recommend,
      modelFitsBudget,
      isRuntimeInstalled,
      ensureRuntimeInstalled,
      chooseRuntimePort,
      removeLocalModelFiles,
      supervisor: lazySupervisor(() =>
        createRuntimeSupervisor({ pin, paths: this.paths(), onChange: (status) => this.onRuntimeChange(status) })
      ),
      pullModel,
      verifyModel,
      readModelDigest,
      listOpenAiModels,
      listRunning,
      getRuntimeVersion,
      deleteModel,
      listTags,
      removePartialModelBlobs,
      measureModelStore,
      checkDeveloperTools: () => checkDeveloperTools(),
      stockInstallCommand,
      tryBeginCliInstall,
      runInstallCommand,
      recheckCliInstalled: recheckCliInstalledNow,
      audit: (entry) => appendAdminAudit({ ...entry, detail: entry.detail as Record<string, unknown> | undefined }),
      inspectLocalEndpoint,
      connectLocalModel,
      moveLocalEndpoint,
      ensureLocalEndpoint,
      disconnectLocalModel,
      isEndpointIdTaken: async () =>
        (await readCustomModelHosts(getDataDir())).some((host) => host.id === LOCAL_MODEL_ENDPOINT_ID),
      readState: readLocalModelState,
      mutateState: mutateLocalModelState,
      now: () => Date.now(),
      ...deps,
      pin,
    };
  }

  // ---------- Small helpers ----------

  private paths(): LocalModelPaths {
    return this.deps.paths ?? localModelPaths(this.deps.pin.version);
  }

  /** Runs `fn` after every verb that was asked before it. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.verbChain.then(fn);
    this.verbChain = run.catch(() => {});
    return run;
  }

  /** Applies one event of the running job to the stored state. False when the reducer refused it. */
  private async dispatch(event: InstallJobEvent): Promise<boolean> {
    const { after } = await this.deps.mutateState((current) => {
      const next = reduceInstallJob(current, event);
      return next === current ? undefined : next;
    });
    return after !== undefined;
  }

  /**
   * `state` as it stands once a job that is over is counted as over: `installing` in the file
   * while this process runs no job is a job that ended without the file knowing. It is
   * `failed` with the outcome kept in memory, or `paused` when there is none (a restart, a
   * Cancel whose write was refused). A paused or failed job with an outcome in memory is a
   * Resume that could not be written. Pure apart from reading `this.job` and `this.unrecorded`.
   */
  private settled(state: LocalModelStateFile): LocalModelStateFile {
    if (this.job) return state;
    const failure = this.unrecorded?.failure;
    let next: LocalModelStateFile;
    if (state.state === 'installing') {
      next = failure
        ? reduceInstallJob(state, { type: 'fail', ...failure })
        : reduceInstallJob(state, { type: 'restart' });
    } else if (failure && (state.state === 'paused' || state.state === 'failed')) {
      // A Resume that could not even be written (the disk is full): the job did not start,
      // and it says why instead of looking as if the click did nothing.
      next = reduceInstallJob({ ...state, state: 'installing' }, { type: 'fail', ...failure });
    } else {
      return state;
    }
    const progress = this.unrecorded?.progress;
    return progress ? { ...next, progress } : next;
  }

  /**
   * The stored state as a view or a verb must see it: settled, unless a verb is just starting a
   * job. A job writes its last state BEFORE it lets go of `this.job`, so when the job ended while
   * this read was out, the read may hold the `installing` from before that write; it is read
   * again rather than settled, or it would show as an interrupted (`paused`) job for a tick.
   */
  private async currentState(): Promise<LocalModelStateFile> {
    const jobAtRead = this.job;
    let state = await this.deps.readState();
    if (jobAtRead && !this.job) state = await this.deps.readState();
    return this.jobStarting ? state : this.settled(state);
  }

  /**
   * Applies one event of a VERB to the stored state, after settling it (`settled()`), in one
   * write. False when the reducer refused the event; the settlement is written all the same.
   */
  private async verbDispatch(event: InstallJobEvent): Promise<boolean> {
    let applied = false;
    let settledNow = false;
    await this.deps.mutateState((current) => {
      const base = this.settled(current);
      settledNow = base !== current;
      const next = reduceInstallJob(base, event);
      applied = next !== base;
      if (applied) return next;
      return settledNow ? base : undefined;
    });
    if (settledNow || applied) this.unrecorded = undefined;
    return applied;
  }

  /**
   * Writes the settlement alone, so the file says what the view already shows. Best effort: a
   * write that is refused (the disk is still full) changes nothing, the outcome stays in
   * memory and the next verb tries again.
   */
  private async settle(): Promise<void> {
    try {
      let settledNow = false;
      await this.deps.mutateState((current) => {
        const base = this.settled(current);
        settledNow = base !== current;
        return settledNow ? base : undefined;
      });
      if (settledNow) this.unrecorded = undefined;
    } catch (err) {
      console.warn(`[local-model] Could not write the state of the install: ${getErrorMessage(err)}`);
    }
  }

  /** Writes facts a step learned. Never moves the state, and writes nothing once the job's state is gone. */
  private async record(change: (current: LocalModelStateFile) => LocalModelStateFile | undefined): Promise<void> {
    await this.deps.mutateState((current) => (current.state === 'idle' ? undefined : change(current)));
  }

  /**
   * A job the state file still calls `installing` when this process has none is one a restart
   * interrupted: it becomes `paused`. Written once per process, before the first view or verb,
   * whether or not `boot()` ran yet. This is the one write a GET makes; a job that ends later
   * without the file knowing is shown from memory (`settled()`) and written by the next verb.
   */
  private recovered(): Promise<void> {
    this.recovery ??= this.settle();
    return this.recovery;
  }

  private async isRuntimeOnDisk(): Promise<boolean> {
    try {
      return await this.deps.isRuntimeInstalled(this.deps.pin, this.paths());
    } catch {
      return false;
    }
  }

  /**
   * The runtime version to start: the pinned one when it is unpacked, else the version the
   * state file records when THAT is still unpacked (a model installed by an earlier build
   * with another pin keeps running), else the pinned one, whose start then says what is
   * missing.
   */
  private async runtimeVersionToRun(state: LocalModelStateFile): Promise<string> {
    const pinned = this.deps.pin.version;
    const stored = state.runtime?.version;
    if (!stored || stored === pinned || (await this.isRuntimeOnDisk())) return pinned;
    try {
      const paths = this.paths();
      const binary = runtimeBinaryForVersion(paths, stored);
      if (await this.deps.isRuntimeInstalled({ ...this.deps.pin, version: stored }, { ...paths, binary })) {
        return stored;
      }
    } catch {
      /* not a version this build can name: the pinned one is tried */
    }
    return pinned;
  }

  private errorVars(code: LocalModelErrorCode, state: LocalModelStateFile): Record<string, string> | undefined {
    const model = state.model?.label ?? '';
    switch (code) {
      case 'port-in-use':
        return { port: String(state.runtime?.port ?? RUNTIME_PORT_FIRST) };
      case 'model-not-found':
      case 'does-not-fit':
      case 'load-failed':
      case 'no-tool-call':
      case 'probe-unfinished':
        return { model };
      case 'harness-failed':
        return { cli: state.cli?.label ?? '' };
      case 'endpoint-id-taken':
        return { id: LOCAL_MODEL_ENDPOINT_ID };
      default:
        return undefined;
    }
  }

  /**
   * The model to offer after `failed` did not work: the best one the current recommendation
   * offers that is another model. With `smallerThan` (the memory the failed model needs, for
   * `does-not-fit`) only a model that needs LESS is offered: one that needs more would fail
   * the same way. `undefined` when there is none.
   */
  private async nextModelId(
    failed: { id: string; context: number },
    options?: RecommendOptions,
    rule: { needsLessMemory?: boolean } = {}
  ): Promise<string | undefined> {
    try {
      const hw = await this.deps.readHardware();
      const catalog = this.deps.getCatalog();
      const facts = await this.deps.buildHarnessFacts(catalog);
      const rec = this.deps.recommend(hw, catalog, facts, options ?? (await this.recommendOptions()));
      const rows = [rec.pick, ...rec.alternatives].filter(
        (row): row is Candidate => row !== undefined && row.modelId !== failed.id
      );
      if (!rule.needsLessMemory) return rows[0]?.modelId;
      // What the failed model needs: its row when the recommendation still has it, else the
      // catalogue's figures for it at the context that was chosen.
      const failedRow = [rec.pick, ...rec.alternatives].find((row) => row?.modelId === failed.id);
      const entry = catalog.models.find((model) => model.id === failed.id);
      const limit =
        failedRow && failedRow.context === failed.context
          ? failedRow.needBytes
          : entry
            ? needBytes(entry, failed.context)
            : undefined;
      if (limit === undefined || !Number.isFinite(limit)) return undefined;
      return rows.find((row) => row.needBytes < limit)?.modelId;
    } catch {
      return undefined;
    }
  }

  // ---------- Progress ----------

  private onProgress(progress: { completedBytes: number; totalBytes: number; bytesPerSecond?: number }): void {
    const now = this.deps.now();
    let bytesPerSecond = progress.bytesPerSecond;
    if (bytesPerSecond === undefined) {
      // The archive download reports bytes only: the speed is what arrived over the last seconds.
      this.speedSamples.push({ at: now, bytes: progress.completedBytes });
      while (this.speedSamples.length > 2 && now - this.speedSamples[1].at >= SPEED_WINDOW_MS)
        this.speedSamples.shift();
      const first = this.speedSamples[0];
      const elapsed = now - first.at;
      if (elapsed >= 1_000 && progress.completedBytes >= first.bytes) {
        bytesPerSecond = ((progress.completedBytes - first.bytes) * 1_000) / elapsed;
      }
    }
    this.liveProgress = {
      completedBytes: progress.completedBytes,
      totalBytes: progress.totalBytes,
      ...(bytesPerSecond !== undefined ? { bytesPerSecond } : {}),
    };
    if (now - this.lastProgressFlush >= PROGRESS_FLUSH_MS) {
      this.lastProgressFlush = now;
      void this.flushProgress().catch(() => {});
    }
  }

  private async flushProgress(): Promise<void> {
    const progress = this.liveProgress;
    if (!progress) return;
    await this.dispatch({
      type: 'progress',
      completedBytes: progress.completedBytes,
      totalBytes: progress.totalBytes,
    });
  }

  /** The download as it stands, for a job that ends: what a paused or failed job keeps. */
  private progressNow(): { completedBytes: number; totalBytes: number } | undefined {
    const progress = this.liveProgress;
    return progress ? { completedBytes: progress.completedBytes, totalBytes: progress.totalBytes } : undefined;
  }

  private clearProgress(): void {
    this.liveProgress = undefined;
    this.speedSamples = [];
    this.lastProgressFlush = 0;
  }

  // ---------- The runtime ----------

  /** Starts the runtime on the stored port (a no-op when it runs with this context) and stores what the start learned. */
  private async startRuntime(state: LocalModelStateFile): Promise<RuntimeStartResult> {
    if (!state.runtime || !state.model) {
      return { ok: false, code: 'runtime-start-failed', detail: 'No port was chosen for the runtime yet.' };
    }
    const { port } = state.runtime;
    const version = await this.runtimeVersionToRun(state);
    let result: RuntimeStartResult;
    try {
      result = await this.deps.supervisor.start({
        port,
        contextLength: state.model.context,
        ...(state.runtime.pid !== undefined ? { previousPid: state.runtime.pid } : {}),
        ...(version !== this.deps.pin.version ? { version } : {}),
      });
    } catch (err) {
      result = { ok: false, code: 'runtime-start-failed', detail: getErrorMessage(err) };
    }
    this.portInUse = !result.ok && result.code === 'port-in-use';
    // Kept, so an installed model whose runtime does not start says so instead of only "stopped".
    this.startFailed =
      !result.ok && result.code === 'runtime-start-failed'
        ? { ...(result.detail ? { detail: result.detail } : {}) }
        : undefined;
    if (result.ok) {
      const { pid, measuredTotalBytes } = result;
      await this.record((current) =>
        current.runtime
          ? {
              ...current,
              runtime: {
                ...current.runtime,
                version,
                pid,
                ...(measuredTotalBytes !== undefined ? { measuredTotalBytes } : {}),
              },
            }
          : undefined
      );
    }
    return result;
  }

  private startFailure(result: Extract<RuntimeStartResult, { ok: false }>, state: LocalModelStateFile): StepOutcome {
    return {
      kind: 'fail',
      code: result.code,
      vars: this.errorVars(result.code, state),
      ...(result.detail ? { detail: result.detail } : {}),
    };
  }

  /** Reads the model's digest from the running runtime and compares it with the stored one. */
  private async refreshDigest(state: LocalModelStateFile): Promise<'same' | 'changed' | 'unknown'> {
    let current: string | undefined;
    if (state.runtime && state.model && this.deps.supervisor.status().running) {
      try {
        current = await this.deps.readModelDigest(
          baseUrlOf(state.runtime.port),
          state.model.id,
          AbortSignal.timeout(RUNTIME_READ_TIMEOUT_MS)
        );
      } catch {
        current = undefined;
      }
    }
    this.digestStatus = compareModelDigest(state.model?.digest, current);
    this.digestCheckedAt = this.deps.now();
    return this.digestStatus;
  }

  onRuntimeChange(status: RuntimeStatus): void {
    // The pid is stored from the moment the child is spawned, not only once it answers: a
    // server that is killed in between must still find its own runtime at the next start.
    if (status.pid === undefined) return;
    const { pid, measuredTotalBytes } = status;
    void this.record((current) => {
      if (!current.runtime) return undefined;
      const samePid = current.runtime.pid === pid;
      const sameTotal = measuredTotalBytes === undefined || current.runtime.measuredTotalBytes === measuredTotalBytes;
      if (samePid && sameTotal) return undefined;
      return {
        ...current,
        runtime: { ...current.runtime, pid, ...(measuredTotalBytes !== undefined ? { measuredTotalBytes } : {}) },
      };
    }).catch(() => {});
  }

  // ---------- The library's live half ----------

  /** The store changed, or may have: the next view reads the runtime's list and the disk again. */
  private forgetStore(): void {
    this.tagsCache = undefined;
    this.storeCache = undefined;
  }

  /**
   * Reads what the running runtime lists on disk. A runtime that does not answer leaves the
   * last list in place: "it has no models" and "it said nothing" must not look alike, or every
   * checked model would read as missing for a moment. Never throws.
   */
  private refreshTags(state: LocalModelStateFile): Promise<void> {
    const port = state.runtime?.port;
    if (port === undefined || !this.deps.supervisor.status().running) {
      this.tagsCache = undefined;
      return Promise.resolve();
    }
    this.tagsRefresh ??= (async () => {
      try {
        const target = baseUrlOf(port);
        const version = await this.deps.getRuntimeVersion(target, AbortSignal.timeout(RUNTIME_READ_TIMEOUT_MS));
        if (version === undefined) return;
        const tags = await this.deps.listTags(target, AbortSignal.timeout(RUNTIME_READ_TIMEOUT_MS));
        this.tagsCache = { at: this.deps.now(), port, tags };
      } catch {
        /* the last list stays */
      } finally {
        this.tagsRefresh = undefined;
      }
    })();
    return this.tagsRefresh;
  }

  /** Measures the model store on disk. Never throws. */
  private refreshStore(): Promise<void> {
    this.storeRefresh ??= (async () => {
      try {
        const bytes = await this.deps.measureModelStore(this.paths());
        this.storeCache = { at: this.deps.now(), bytes };
      } catch {
        /* the last figure stays */
      } finally {
        this.storeRefresh = undefined;
      }
    })();
    return this.storeRefresh;
  }

  /**
   * Keeps the two caches of the view current WITHOUT making the one-second poll wait for the
   * runtime or the disk: a stale figure is refreshed in the background, and only a figure that
   * was never read is waited for, briefly.
   */
  private async freshenListings(state: LocalModelStateFile): Promise<void> {
    const now = this.deps.now();
    const first: Promise<void>[] = [];
    if (!this.storeCache || now - this.storeCache.at >= STORE_RECHECK_MS) {
      const run = this.refreshStore();
      if (!this.storeCache) first.push(run);
    }
    const port = state.runtime?.port;
    if (port === undefined || !this.deps.supervisor.status().running) {
      this.tagsCache = undefined;
    } else if (!this.tagsCache || this.tagsCache.port !== port || now - this.tagsCache.at >= TAGS_RECHECK_MS) {
      const known = this.tagsCache?.port === port;
      const run = this.refreshTags(state);
      if (!known) first.push(run);
    }
    if (first.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const waited = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, FIRST_LISTING_WAIT_MS);
      timer.unref();
    });
    await Promise.race([Promise.all(first), waited]);
    clearTimeout(timer);
  }

  // ---------- The view ----------

  /** What `buildHarnessRows()` is told about agent installs: the one that runs, and the ones that failed. */
  private agentMemory(): AgentInstallMemory {
    return {
      ...(this.agentInstall ? { running: this.agentInstall.cli } : {}),
      ...(this.agentFailures.size > 0 ? { failed: Object.fromEntries(this.agentFailures) } : {}),
    };
  }

  private async liveFacts(
    state: LocalModelStateFile,
    harnessFacts?: readonly HarnessFact[]
  ): Promise<InstallLiveFacts> {
    const status = this.deps.supervisor.status();
    let harnesses: LocalModelHarnessRow[] | undefined;
    if (state.state === 'installed') {
      try {
        const catalog = this.deps.getCatalog();
        const facts = harnessFacts ?? (await this.deps.buildHarnessFacts(catalog));
        harnesses = buildHarnessRows(state, catalog, facts, this.agentMemory());
      } catch (err) {
        // Unknown, not "none": the view then lists no agent and still offers a session.
        console.warn(`[local-model] The coding agents could not be listed: ${getErrorMessage(err)}`);
      }
    }
    let developerTools: LocalModelDeveloperTools = 'unknown';
    try {
      developerTools = await this.deps.checkDeveloperTools();
    } catch {
      /* said as unknown: the sentence is not shown */
    }
    let nextModel: InstallLiveFacts['nextModel'];
    const nextModelId = state.error?.nextModelId;
    let labels: Record<string, string> | undefined;
    try {
      const models = this.deps.getCatalog().models;
      const entry = nextModelId ? models.find((model) => model.id === nextModelId) : undefined;
      if (entry) nextModel = { modelId: entry.id, modelLabel: entry.label };
      labels = Object.fromEntries(models.map((model) => [model.id, model.label]));
    } catch {
      /* no model is offered then, and a model the state file does not know keeps its name */
    }
    const port = state.runtime?.port;
    const tags =
      status.running && port !== undefined && this.tagsCache?.port === port ? this.tagsCache.tags : undefined;
    return {
      running: status.running,
      gaveUp: status.gaveUp,
      portInUse: this.portInUse,
      ...(this.startFailed ? { startFailed: this.startFailed } : {}),
      ...(state.state === 'installed' && this.digestStatus ? { digest: this.digestStatus } : {}),
      developerTools,
      runtimeInstalled: await this.isRuntimeOnDisk(),
      ...(this.liveProgress?.bytesPerSecond !== undefined ? { bytesPerSecond: this.liveProgress.bytesPerSecond } : {}),
      ...(nextModel ? { nextModel } : {}),
      pin: this.deps.pin,
      folder: this.paths().root,
      ...(tags ? { tags } : {}),
      ...(this.storeCache ? { storeBytes: this.storeCache.bytes } : {}),
      ...(labels ? { labels } : {}),
      ...(harnesses ? { harnesses } : {}),
    };
  }

  async view(options: { harnessFacts?: readonly HarnessFact[] } = {}): Promise<LocalModelInstallView> {
    try {
      await this.recovered();
      let state = await this.currentState();
      if (state.state === 'installing' && this.liveProgress) {
        state = {
          ...state,
          progress: {
            completedBytes: this.liveProgress.completedBytes,
            totalBytes: this.liveProgress.totalBytes,
          },
        };
      }
      if (
        state.state === 'installed' &&
        this.deps.supervisor.status().running &&
        this.deps.now() - this.digestCheckedAt >= DIGEST_RECHECK_MS
      ) {
        // In the background: the window polls every second and must not wait for the runtime.
        this.digestCheckedAt = this.deps.now();
        void this.refreshDigest(state).catch(() => {});
      }
      await this.freshenListings(state);
      return buildInstallView(state, await this.liveFacts(state, options.harnessFacts));
    } catch (err) {
      console.warn(`[local-model] Could not build the install view: ${getErrorMessage(err)}`);
      return buildInstallView(IDLE_LOCAL_MODEL_STATE, {
        running: false,
        gaveUp: false,
        portInUse: false,
        developerTools: 'unknown',
        runtimeInstalled: false,
        pin: this.deps.pin,
        folder: '',
      });
    }
  }

  async recommendOptions(): Promise<RecommendOptions> {
    let measuredTotalBytes: number | undefined;
    try {
      await this.recovered();
      measuredTotalBytes = (await this.deps.readState()).runtime?.measuredTotalBytes;
    } catch {
      measuredTotalBytes = undefined;
    }
    return {
      ...(measuredTotalBytes !== undefined ? { measuredTotalBytes } : {}),
      runtimeDownloadBytes: (await this.isRuntimeOnDisk()) ? 0 : this.deps.pin.bytes,
    };
  }

  async launchRefusal(endpointId: string): Promise<LocalModelInstallError | undefined> {
    if (!isLocalModelEndpointId(endpointId)) return undefined;
    try {
      await this.recovered();
      const state = await this.currentState();
      // A record with the reserved id that this feature did not write is not ours to judge.
      if (state.connection?.endpointId !== endpointId) return undefined;
      const status = this.deps.supervisor.status();
      // A job that changes the model in use runs or stopped: the record may still name the
      // earlier model, and nothing is started on it until a job ended `installed` again.
      if (state.state !== 'installed') return buildInstallError('job-unfinished');
      if (!state.runtime || !state.model || !status.running) {
        if (this.portInUse) return buildInstallError('port-in-use', { vars: this.errorVars('port-in-use', state) });
        if (status.gaveUp) return buildInstallError('runtime-stopped');
        if (this.startFailed) return buildInstallError('runtime-start-failed', { next: 'start' });
        return buildInstallError('runtime-not-running');
      }
      const digest = await this.refreshDigest(state);
      if (digest === 'same') return undefined;
      if (digest === 'unknown') {
        // No digest to compare: either the runtime stopped answering, or the model is gone.
        let version: string | undefined;
        try {
          version = await this.deps.getRuntimeVersion(
            baseUrlOf(state.runtime.port),
            AbortSignal.timeout(RUNTIME_READ_TIMEOUT_MS)
          );
        } catch {
          version = undefined;
        }
        if (version === undefined) return buildInstallError('runtime-not-running');
        this.digestStatus = 'changed';
      }
      return buildInstallError('model-changed');
    } catch (err) {
      console.warn(`[local-model] The launch check failed: ${getErrorMessage(err)}`);
      return buildInstallError('runtime-not-running');
    }
  }

  async launchRefusalMessage(endpointId: string, modelId: string): Promise<string | undefined> {
    const refusal = await this.launchRefusal(endpointId);
    if (refusal) return formatInstallMessage(refusal.message);
    if (!isLocalModelEndpointId(endpointId)) return undefined;
    try {
      const state = await this.deps.readState();
      if (state.connection?.endpointId === endpointId && state.model && state.model.id !== modelId) {
        return formatInstallMessage({
          text: LOCAL_MODEL_INSTALL_LABELS.refusedOtherModel,
          vars: { model: state.model.label },
        });
      }
    } catch {
      /* an unreadable state is "nothing of ours": nothing to refuse */
    }
    return undefined;
  }

  // ---------- Verbs ----------

  private async answer(): Promise<LocalModelVerbResult> {
    return { ok: true, view: await this.view() };
  }

  install(
    request: LocalModelInstallRequest,
    actor: LocalModelActor,
    liveSessionNames: readonly string[] = []
  ): Promise<LocalModelVerbResult> {
    return this.exclusive(async () => {
      await this.settle();
      const state = await this.currentState();
      if (state.state === 'installing') return conflict('job-running');
      // The model in use at the context it runs with: there is nothing to install.
      if (
        state.state === 'installed' &&
        state.model?.id === request.modelId &&
        state.model.context === request.context
      ) {
        return conflict('already-installed');
      }
      // Another model takes the runtime (it holds one) and often restarts it for its context.
      const open = this.sessionsOpen(state, liveSessionNames);
      if (open) return open;

      // Everything below is checked against what the server itself offers right now, before
      // anything is downloaded.
      const hw = await this.deps.readHardware();
      const catalog = this.deps.getCatalog();
      const facts = await this.deps.buildHarnessFacts(catalog);
      const options = await this.recommendOptions();
      const rec = this.deps.recommend(hw, catalog, facts, options);
      const rows = [rec.pick, ...rec.alternatives].filter((row): row is Candidate => row !== undefined);
      const candidate = rows.find((row) => row.modelId === request.modelId);
      if (!candidate || candidate.context !== request.context) {
        return { ok: false, status: 400, message: { text: LOCAL_MODEL_INSTALL_LABELS.refusedModelNotOffered } };
      }
      // A row without the list (an older shape) still names its one coding agent in the flat fields.
      const harnesses: CandidateHarness[] = candidate.harnesses ?? [
        { cli: candidate.cli, cliLabel: candidate.cliLabel, installed: candidate.cliInstalled },
      ];
      const harness = harnesses.find((row) => row.cli === request.cli);
      if (!harness || !catalog.harnesses.some((row) => row.cli === request.cli)) {
        return { ok: false, status: 400, message: { text: LOCAL_MODEL_INSTALL_LABELS.refusedAgentNotOffered } };
      }
      if (!harness.installed && !this.deps.stockInstallCommand(harness.cli)) {
        return {
          ok: false,
          status: 400,
          message: { text: LOCAL_MODEL_INSTALL_LABELS.refusedAgentNotInstallable, vars: { cli: harness.cliLabel } },
        };
      }
      const expectedBytes = candidate.installBytes ?? candidate.downloadBytes + (options.runtimeDownloadBytes ?? 0);
      if (request.acknowledgedBytes !== expectedBytes) {
        const expectedGb = formatGb(expectedBytes);
        return conflict('size-changed', { expectedBytes, expectedGb }, { size: expectedGb });
      }
      // Said now, not after the download: a saved endpoint that already has our id and is not ours.
      if (!state.connection && (await this.deps.isEndpointIdTaken())) {
        return {
          ok: false,
          status: 400,
          message: buildInstallError('endpoint-id-taken', { vars: { id: LOCAL_MODEL_ENDPOINT_ID } }).message,
        };
      }

      const refused = await this.beginJob(actor, {
        type: 'install',
        model: { id: candidate.modelId, label: candidate.modelLabel, context: candidate.context },
        cli: { id: harness.cli, label: harness.cliLabel },
        steps: jobSteps({ agentInstalled: harness.installed }),
      });
      if (refused) return refused;
      await this.undoStop();
      this.forgetStore();
      void this.deps
        .audit({
          admin: actor.username,
          action: 'local_model_install',
          target: candidate.modelId,
          ...(actor.ip ? { ip: actor.ip } : {}),
          detail: { cli: harness.cli, context: candidate.context, bytes: expectedBytes },
        })
        .catch(() => {});
      return this.answer();
    });
  }

  use(
    request: LocalModelUseRequest,
    actor: LocalModelActor,
    liveSessionNames: readonly string[] = []
  ): Promise<LocalModelVerbResult> {
    return this.exclusive(async () => {
      await this.settle();
      const state = await this.currentState();
      if (state.state === 'installing') return conflict('job-running');
      if (INSTALL_TRANSITIONS[state.state].use === undefined) return conflict('wrong-state');
      const entry = libraryOf(state).find((candidate) => candidate.id === request.modelId);
      if (!entry) {
        return { ok: false, status: 400, message: { text: LOCAL_MODEL_INSTALL_LABELS.refusedNotInLibrary } };
      }
      if (state.state === 'installed' && state.model?.id === entry.id) return conflict('already-installed');
      const open = this.sessionsOpen(state, liveSessionNames);
      if (open) return open;

      // The coding agent of the switch, which becomes the default one: the one this model was
      // checked with, else the one of the state, whichever is on this Mac now. A job that
      // stopped while it installed another agent leaves the state naming one that may not be
      // there. With neither, any agent the model can be run with that is on this Mac: the
      // agent is chosen per session, so a switch is not refused for one that was uninstalled.
      const agents = [entry.cli, state.cli].filter(
        (cli, index, all): cli is { id: string; label: string } =>
          cli !== undefined && all.findIndex((other) => other?.id === cli.id) === index
      );
      let cli: { id: string; label: string } | undefined;
      for (const agent of agents) {
        if (await this.deps.recheckCliInstalled(agent.id).catch(() => false)) {
          cli = agent;
          break;
        }
      }
      if (!cli) {
        try {
          const catalog = this.deps.getCatalog();
          const afterSwitch: LocalModelStateFile = {
            schema: 1,
            state: 'installed',
            model: { id: entry.id, label: entry.label, context: entry.context },
          };
          const ready = buildHarnessRows(afterSwitch, catalog, await this.deps.buildHarnessFacts(catalog)).find(
            (row) => row.status === 'ready'
          );
          if (ready) cli = { id: ready.cli, label: ready.cliLabel };
        } catch {
          /* no other agent is known then, and the switch is refused below */
        }
      }
      if (!cli) {
        return {
          ok: false,
          status: 400,
          message: { text: LOCAL_MODEL_INSTALL_LABELS.refusedAgentMissing, vars: { cli: agents[0]?.label ?? '' } },
        };
      }

      const refused = await this.beginJob(actor, {
        type: 'use',
        model: { id: entry.id, label: entry.label, context: entry.context, digest: entry.digest },
        cli,
      });
      if (refused) return refused;
      await this.undoStop();
      this.forgetStore();
      void this.deps
        .audit({
          admin: actor.username,
          action: 'local_model_use',
          target: entry.id,
          ...(actor.ip ? { ip: actor.ip } : {}),
          detail: { cli: cli.id, context: entry.context },
        })
        .catch(() => {});
      return this.answer();
    });
  }

  installAgent(request: LocalModelAgentRequest, actor: LocalModelActor): Promise<LocalModelVerbResult> {
    return this.exclusive(async () => {
      await this.settle();
      const state = await this.currentState();
      if (state.state === 'installing') return conflict('job-running');
      if (!INSTALL_STATE_TABLE[state.state].actions.includes('install-agent')) return conflict('wrong-state');
      // One installer at a time, whichever agent it is for.
      if (this.agentInstall) return conflict('job-running');

      // Checked against what the server itself lists right now, before anything runs.
      const catalog = this.deps.getCatalog();
      const facts = await this.deps.buildHarnessFacts(catalog);
      const row = buildHarnessRows(state, catalog, facts).find((candidate) => candidate.cli === request.cli);
      if (!row) {
        return { ok: false, status: 400, message: { text: LOCAL_MODEL_INSTALL_LABELS.refusedAgentNotOffered } };
      }
      // Already there (a second click, or it was installed by hand meanwhile): nothing to do.
      if (row.status === 'ready') return this.answer();
      if (row.status !== 'installable') {
        return {
          ok: false,
          status: 400,
          message: { text: LOCAL_MODEL_INSTALL_LABELS.refusedAgentNotInstallable, vars: { cli: row.cliLabel } },
        };
      }

      this.agentFailures.delete(row.cli);
      const controller = new AbortController();
      const cli = row.cli;
      const run = {
        cli,
        controller,
        promise: this.installCodingAgent(cli, actor, controller.signal)
          .then((outcome) => {
            if (outcome.kind === 'fail') this.agentFailures.set(cli, { detail: outcome.detail });
          })
          .catch((err: unknown) => {
            this.agentFailures.set(cli, { detail: getErrorMessage(err) });
          })
          .finally(() => {
            if (this.agentInstall === run) this.agentInstall = undefined;
          }),
      };
      this.agentInstall = run;
      return this.answer();
    });
  }

  deleteLibraryModel(request: LocalModelDeleteRequest, actor?: LocalModelActor): Promise<LocalModelVerbResult> {
    return this.exclusive(async () => {
      await this.settle();
      const state = await this.currentState();
      if (state.state === 'installing') return conflict('job-running');
      if (!INSTALL_STATE_TABLE[state.state].actions.includes('delete-model') || !state.runtime) {
        return conflict('wrong-state');
      }
      const id = request.modelId;
      // Never a path, and never another registry's name: the same shape a catalogue id has.
      if (!LOCAL_MODEL_ID_PATTERN.test(id)) {
        return { ok: false, status: 400, message: { text: LOCAL_MODEL_INSTALL_LABELS.refusedNotOnThisMac } };
      }
      const entry = libraryOf(state).find((candidate) => candidate.id === id);
      if (state.model?.id === id) return conflict('model-active', {}, { model: state.model.label });

      // Only the runtime deletes a model, and only its answer says what is on disk.
      const target = baseUrlOf(state.runtime.port);
      let version: string | undefined;
      if (this.deps.supervisor.status().running) {
        try {
          version = await this.deps.getRuntimeVersion(target, AbortSignal.timeout(RUNTIME_READ_TIMEOUT_MS));
        } catch {
          version = undefined;
        }
      }
      if (version === undefined) return conflict('runtime-not-running');
      const listed = (await this.deps.listTags(target, AbortSignal.timeout(RUNTIME_READ_TIMEOUT_MS))).find(
        (model) => model.name === id
      );
      if (!entry && !listed) {
        return { ok: false, status: 400, message: { text: LOCAL_MODEL_INSTALL_LABELS.refusedNotOnThisMac } };
      }
      // Asked of the runtime also for a checked model it did not list just now: its answer
      // (deleted, or "not found") is what says the model is gone, never an empty listing.
      let gone = false;
      try {
        gone = await this.deps.deleteModel(target, id, AbortSignal.timeout(RUNTIME_READ_TIMEOUT_MS));
      } catch {
        gone = false;
      }
      if (!gone) {
        return {
          ok: false,
          status: 500,
          message: { text: LOCAL_MODEL_INSTALL_LABELS.deleteFailed, vars: { model: entry?.label ?? id } },
        };
      }
      if (entry) {
        await this.record((current) => {
          const library = libraryOf(current).filter((candidate) => candidate.id !== id);
          return { ...current, library };
        });
      }
      this.forgetStore();
      if (actor) {
        void this.deps
          .audit({
            admin: actor.username,
            action: 'local_model_delete',
            target: id,
            ...(actor.ip ? { ip: actor.ip } : {}),
            detail: { verified: entry !== undefined, bytes: listed?.size ?? entry?.bytes ?? 0 },
          })
          .catch(() => {});
      }
      return this.answer();
    });
  }

  /**
   * Writes the event that starts a job (`install`, `use` or `resume`) and starts the job. `undefined`:
   * started. A state file that cannot be written for lack of space is not a 500: the job did
   * not start, and the view says `disk-full` with its "Try again" (a first install, which has
   * no job to show it on, is answered with that sentence).
   */
  private async beginJob(
    actor: LocalModelActor,
    event: Extract<InstallJobEvent, { type: 'install' | 'use' | 'resume' }>
  ): Promise<LocalModelVerbResult | undefined> {
    this.jobStarting = true;
    try {
      const started = await this.verbDispatch(event);
      if (!started) return conflict('wrong-state');
      this.startJob(actor);
      return undefined;
    } catch (err) {
      if (!isDiskFullError(err)) throw err;
      // A first install has no job to show the failure on: the sentence goes back as it is.
      if (event.type === 'install' && (await this.currentState().catch(() => undefined))?.state === 'idle') {
        return { ok: false, status: 507, message: { text: LOCAL_MODEL_INSTALL_LABELS.errDiskFull } };
      }
      const kept = this.unrecorded?.progress;
      this.unrecorded = {
        failure: { code: 'disk-full', detail: getErrorMessage(err) },
        ...(kept ? { progress: kept } : {}),
      };
      return this.answer();
    } finally {
      this.jobStarting = false;
    }
  }

  cancel(): Promise<LocalModelVerbResult> {
    return this.exclusive(async () => {
      // Taken before anything is awaited: a Cancel that arrives while a job runs is answered
      // with the view after it, also when the job finishes in the same moment.
      const job = this.job;
      if (!job) {
        // No job in this process: a job a restart interrupted is paused, never running.
        await this.settle();
        return conflict('wrong-state');
      }
      job.controller.abort();
      await job.promise.catch(() => {});
      // The step may have finished the job while it was being interrupted (the connect step
      // completes its two writes). Then there is nothing left to pause, and the view says so.
      // Otherwise the job is paused with its download as it stood, in ONE write.
      const progress = this.progressNow();
      try {
        await this.deps.mutateState((current) => {
          if (current.state !== 'installing') return undefined;
          const kept = progress ? reduceInstallJob(current, { type: 'progress', ...progress }) : current;
          return reduceInstallJob(kept, { type: 'cancel' });
        });
      } catch (err) {
        // The job IS stopped. The file could not be told: the view shows the pause from memory.
        console.warn(`[local-model] Could not write the paused install: ${getErrorMessage(err)}`);
        this.unrecorded = { ...(progress ? { progress } : {}) };
      }
      this.clearProgress();
      return this.answer();
    });
  }

  resume(
    request: LocalModelResumeRequest,
    actor: LocalModelActor,
    liveSessionNames: readonly string[] = []
  ): Promise<LocalModelVerbResult> {
    return this.exclusive(async () => {
      await this.settle();
      const state = await this.currentState();
      if (state.state === 'installing') return conflict('job-running');
      if (state.state !== 'paused' && state.state !== 'failed') return conflict('wrong-state');
      if (request.newPort === true && state.runtime) {
        const open = this.sessionsOpen(state, liveSessionNames);
        if (open) return open;
        await this.changePort(state);
      }
      return (await this.beginJob(actor, { type: 'resume' })) ?? this.answer();
    });
  }

  /**
   * A job that starts from a model the person had stopped runs the runtime, and that model is
   * then in use: the Stop is undone, like Start undoes it, so the runtime starts with the
   * server again. Without this the model would be running now and stay down after a restart.
   */
  private async undoStop(): Promise<void> {
    await this.record((current) =>
      current.runtime && !current.runtime.enabled
        ? { ...current, runtime: { ...current.runtime, enabled: true } }
        : undefined
    );
  }

  /** 409 `sessions-open` while live sessions use a connection of ours, else `undefined`. */
  private sessionsOpen(
    state: LocalModelStateFile,
    liveSessionNames: readonly string[]
  ): LocalModelVerbResult | undefined {
    if (!state.connection || liveSessionNames.length === 0) return undefined;
    const sessions = [...liveSessionNames];
    return conflict('sessions-open', { sessions }, { sessions: sessions.join(', ') });
  }

  /**
   * Chooses another port than the stored one and moves the saved endpoint with it. False when
   * no other port is free. The state file first, then the saved endpoint: a state write that
   * fails changes nothing, and a refused endpoint write puts the old port back, so the two
   * never disagree. The stored pid stays: when it is still our own runtime on the OLD port,
   * the next start ends it instead of leaving a second runtime behind.
   */
  private async changePort(state: LocalModelStateFile): Promise<boolean> {
    if (!state.runtime) return false;
    const previous = state.runtime.port;
    const port = await this.deps.chooseRuntimePort({ avoid: [previous] });
    if (port === undefined) return false;
    const setPort = (value: number): Promise<void> =>
      this.record((current) =>
        current.runtime ? { ...current, runtime: { ...current.runtime, port: value } } : undefined
      );
    await setPort(port);
    if (state.connection) {
      try {
        await this.deps.moveLocalEndpoint(port);
      } catch (err) {
        await setPort(previous).catch(() => {});
        throw err;
      }
    }
    this.portInUse = false;
    return true;
  }

  runtime(request: LocalModelRuntimeRequest, liveSessionNames: readonly string[] = []): Promise<LocalModelVerbResult> {
    return this.exclusive(async () => {
      await this.settle();
      let state = await this.currentState();
      if (state.state === 'installing') return conflict('job-running');
      if (state.state !== 'installed' || !state.runtime) return conflict('wrong-state');

      if (request.action === 'stop') {
        // Their coding agents keep calling the address they were started with.
        const open = this.sessionsOpen(state, liveSessionNames);
        if (open) return open;
        await this.deps.supervisor.stop({
          ...(state.runtime.pid !== undefined ? { previousPid: state.runtime.pid } : {}),
        });
        this.portInUse = false;
        this.startFailed = undefined;
        this.forgetStore();
        await this.record((current) =>
          current.runtime ? { ...current, runtime: { ...current.runtime, enabled: false } } : undefined
        );
        return this.answer();
      }

      if (request.newPort === true) {
        const open = this.sessionsOpen(state, liveSessionNames);
        if (open) return open;
        // The old child, when one is still alive, holds the old port: it must go first.
        await this.deps.supervisor.stop({
          ...(state.runtime.pid !== undefined ? { previousPid: state.runtime.pid } : {}),
        });
        await this.changePort(state);
      }
      await this.record((current) =>
        current.runtime ? { ...current, runtime: { ...current.runtime, enabled: true } } : undefined
      );
      state = await this.deps.readState();
      const started = await this.startRuntime(state);
      if (started.ok) await this.refreshDigest(await this.deps.readState());
      this.forgetStore();
      return this.answer();
    });
  }

  remove(
    request: LocalModelRemoveRequest,
    liveSessionNames: readonly string[],
    actor?: LocalModelActor
  ): Promise<LocalModelVerbResult> {
    return this.exclusive(async () => {
      await this.settle();
      const state = await this.currentState();
      if (state.state === 'installing') return conflict('job-running');
      const open = this.sessionsOpen(state, liveSessionNames);
      if (open) return open;

      // Our child, and a runtime an earlier server left behind (known by the stored pid): no
      // file is deleted under a process that still runs from it.
      await this.deps.supervisor.stop({
        ...(state.runtime?.pid !== undefined ? { previousPid: state.runtime.pid } : {}),
      });
      // The two writes outside our folder are undone first: when one is refused, nothing was
      // deleted yet and the person can try again.
      if (state.connection) {
        await this.deps.disconnectLocalModel({ flagWasEnabled: state.connection.flagWasEnabled });
      }
      const removeModel = request.removeModel === true;
      await this.deps.removeLocalModelFiles({ models: removeModel, paths: this.paths() });
      await this.verbDispatch({ type: 'remove' });
      this.clearProgress();
      this.unrecorded = undefined;
      this.portInUse = false;
      this.startFailed = undefined;
      this.digestStatus = undefined;
      this.forgetStore();
      if (actor) {
        void this.deps
          .audit({
            admin: actor.username,
            action: 'local_model_remove',
            target: state.model?.id ?? '',
            ...(actor.ip ? { ip: actor.ip } : {}),
            detail: { removeModel },
          })
          .catch(() => {});
      }
      return this.answer();
    });
  }

  async boot(): Promise<void> {
    try {
      await this.recovered();
      const state = await this.currentState();
      const installed = state.state === 'installed' && state.runtime !== undefined && state.model !== undefined;
      // The record of the connection can be gone while the model is still installed (a
      // config-backup restore of an older endpoint store): it is put back, never replaced.
      if (installed && state.connection && state.runtime && state.model) {
        const restored = await this.deps.ensureLocalEndpoint({
          port: state.runtime.port,
          modelId: state.model.id,
          context: state.model.context,
        });
        if (restored)
          console.warn('[local-model] The saved endpoint of the model on this Mac was missing and was put back.');
      }
      if (!installed || !state.runtime?.enabled) {
        // Nothing starts the runtime here (a job waits for a click, the person stopped the
        // model). One an earlier server left behind is ended: it holds the model's memory,
        // and a later Remove must not delete its folder under it.
        if (state.runtime?.pid !== undefined) {
          await this.deps.supervisor.stop({ previousPid: state.runtime.pid });
        }
        return;
      }
      const started = await this.startRuntime(state);
      if (!started.ok) {
        console.warn(
          `[local-model] The runtime did not start: ${started.code}${started.detail ? ` (${started.detail})` : ''}`
        );
        return;
      }
      const digest = await this.refreshDigest(await this.deps.readState());
      if (digest === 'changed') {
        console.warn('[local-model] The model changed since it was installed. Sessions on it are refused.');
      }
    } catch (err) {
      console.warn(`[local-model] Start-up check failed: ${getErrorMessage(err)}`);
    }
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    const job = this.job;
    // The state file keeps saying `installing`: the next start reads that as a paused job.
    job?.controller.abort();
    // An agent installer beside an installed model: its process group is ended, nothing is recorded.
    this.agentInstall?.controller.abort();
    // The runtime is signalled at once, not after the job let go: the server may exit soon.
    const stopped = Promise.resolve()
      .then(() => this.deps.supervisor.stop())
      .catch((err: unknown) => {
        console.warn(`[local-model] Stopping the runtime failed: ${getErrorMessage(err)}`);
      });
    if (job) {
      await Promise.race([job.promise.catch(() => {}), new Promise((resolve) => setTimeout(resolve, 3_000).unref())]);
    }
    await stopped;
  }

  async idle(): Promise<void> {
    while (this.job || this.agentInstall) {
      await (this.job ?? this.agentInstall)?.promise.catch(() => {});
    }
  }

  // ---------- The job ----------

  private startJob(actor: LocalModelActor): void {
    const controller = new AbortController();
    this.clearProgress();
    this.unrecorded = undefined;
    const job = {
      controller,
      promise: this.runJob(actor, controller.signal).finally(() => {
        if (this.job === job) this.job = undefined;
      }),
    };
    this.job = job;
  }

  /** Runs the steps from the stored one on, until the job is installed, failed or interrupted. Never rejects. */
  private async runJob(actor: LocalModelActor, signal: AbortSignal): Promise<void> {
    try {
      for (;;) {
        const state = await this.deps.readState();
        if (state.state !== 'installing' || !state.step || signal.aborted) return;
        let outcome: StepOutcome;
        try {
          outcome = await this.runStep(state.step, state, actor, signal);
        } catch (err) {
          // A write of the step itself that found no space is a full disk, not a mystery.
          outcome = {
            kind: 'fail',
            code: isDiskFullError(err) ? 'disk-full' : 'internal',
            detail: getErrorMessage(err),
          };
        }
        if (outcome.kind === 'done') {
          // A step that finished stays finished, also when Cancel arrived while it ran. Its
          // download figures go first, so the next step is never shown with them.
          this.clearProgress();
          // A model arrived, was checked or was connected: the library is read again.
          this.forgetStore();
          await this.dispatch({ type: 'step-done' });
          continue;
        }
        // An interrupted step is not a failed one, whatever its last call answered. Cancel
        // writes `paused` itself; a server that is stopping writes nothing.
        if (outcome.kind === 'cancelled' || signal.aborted || this.stopping) return;
        const failure: JobFailure = {
          code: outcome.code,
          ...(outcome.vars ? { vars: outcome.vars } : {}),
          ...(outcome.detail ? { detail: outcome.detail } : {}),
          ...(outcome.nextModelId ? { nextModelId: outcome.nextModelId } : {}),
        };
        const progress = this.progressNow();
        try {
          // The failure and the download as it stood, in ONE write.
          await this.deps.mutateState((current) => {
            const kept = progress ? reduceInstallJob(current, { type: 'progress', ...progress }) : current;
            const next = reduceInstallJob(kept, { type: 'fail', ...failure });
            return next === current ? undefined : next;
          });
        } catch (err) {
          // The disk that failed the step also refuses the state file. The outcome is not
          // lost: the view shows it from memory and the next verb writes it.
          console.warn(`[local-model] Could not write why the install stopped: ${getErrorMessage(err)}`);
          this.unrecorded = { failure, ...(progress ? { progress } : {}) };
        }
        this.clearProgress();
        return;
      }
    } catch (err) {
      // A write of the job itself was refused (the step that finished could not be recorded).
      console.warn(`[local-model] The install job stopped: ${getErrorMessage(err)}`);
      const progress = this.progressNow();
      this.unrecorded = {
        failure: { code: isDiskFullError(err) ? 'disk-full' : 'internal', detail: getErrorMessage(err) },
        ...(progress ? { progress } : {}),
      };
      this.clearProgress();
    }
  }

  private runStep(
    step: LocalModelInstallStep,
    state: LocalModelStateFile,
    actor: LocalModelActor,
    signal: AbortSignal
  ): Promise<StepOutcome> {
    switch (step) {
      case 'runtime':
        return this.stepRuntime(state, signal);
      case 'model':
        return this.stepModel(state, signal);
      case 'verify':
        return this.stepVerify(state, signal);
      case 'agent':
        return this.stepAgent(state, actor, signal);
      case 'connect':
        return this.stepConnect(state, signal);
    }
  }

  /** Makes sure the runtime runs before a step that needs it. `undefined`: it runs. */
  private async needRuntime(signal: AbortSignal): Promise<StepOutcome | undefined> {
    const state = await this.deps.readState();
    const started = await this.startRuntime(state);
    if (signal.aborted) return CANCELLED;
    return started.ok ? undefined : this.startFailure(started, state);
  }

  private async stepRuntime(state: LocalModelStateFile, signal: AbortSignal): Promise<StepOutcome> {
    if (!state.model) return { kind: 'fail', code: 'internal', detail: 'The job has no model.' };
    const installed = await this.deps.ensureRuntimeInstalled({
      pin: this.deps.pin,
      paths: this.paths(),
      signal,
      onProgress: (progress) => this.onProgress(progress),
    });
    if (!installed.ok) {
      if (installed.code === 'cancelled') return CANCELLED;
      return { kind: 'fail', code: installed.code, ...(installed.detail ? { detail: installed.detail } : {}) };
    }
    if (signal.aborted) return CANCELLED;

    // The port is chosen ONCE. A job that already has one keeps it.
    if (!state.runtime) {
      const port = await this.deps.chooseRuntimePort();
      if (port === undefined) return { kind: 'fail', code: 'port-in-use', vars: this.errorVars('port-in-use', state) };
      await this.record((current) =>
        current.runtime ? undefined : { ...current, runtime: { version: this.deps.pin.version, port, enabled: true } }
      );
    }
    const withPort = await this.deps.readState();
    const started = await this.startRuntime(withPort);
    if (signal.aborted) return CANCELLED;
    if (!started.ok) return this.startFailure(started, withPort);

    // The budget is MEASURED now: the runtime printed the device total when it started. The
    // model is judged against it before a byte of it is downloaded.
    const measuredTotalBytes = started.measuredTotalBytes ?? withPort.runtime?.measuredTotalBytes;
    if (measuredTotalBytes !== undefined) {
      const hw = await this.deps.readHardware();
      const catalog = this.deps.getCatalog();
      const options: RecommendOptions = { measuredTotalBytes, runtimeDownloadBytes: 0 };
      if (!this.deps.modelFitsBudget(hw, catalog, state.model.id, state.model.context, options)) {
        const nextModelId = await this.nextModelId(state.model, options, { needsLessMemory: true });
        return {
          kind: 'fail',
          code: 'does-not-fit',
          vars: this.errorVars('does-not-fit', state),
          ...(nextModelId ? { nextModelId } : {}),
        };
      }
    }
    return DONE;
  }

  private async stepModel(state: LocalModelStateFile, signal: AbortSignal): Promise<StepOutcome> {
    if (!state.model) return { kind: 'fail', code: 'internal', detail: 'The job has no model.' };
    const blocked = await this.needRuntime(signal);
    if (blocked) return blocked;
    const running = await this.deps.readState();
    if (!running.runtime) return { kind: 'fail', code: 'internal', detail: 'The runtime has no port.' };
    const target = baseUrlOf(running.runtime.port);

    // What a replaced job left of another model goes first, so no unchecked leftover stays in the store.
    if (await this.dropReplacedModel(running, target, signal)) return CANCELLED;

    const pulled = await this.deps.pullModel(target, state.model.id, {
      signal,
      onProgress: (progress) => this.onProgress(progress),
    });
    if (!pulled.ok) {
      if (pulled.code === 'cancelled') return CANCELLED;
      // A runtime that is gone for good looks like a broken network to the pull. It is not.
      const status = this.deps.supervisor.status();
      if (pulled.code === 'pull-failed' && (status.gaveUp || !status.running)) {
        return {
          kind: 'fail',
          code: 'runtime-stopped',
          ...(pulled.detail ? { detail: pulled.detail } : {}),
        };
      }
      const nextModelId = pulled.code === 'model-not-found' ? await this.nextModelId(state.model) : undefined;
      return {
        kind: 'fail',
        code: pulled.code,
        vars: this.errorVars(pulled.code, state),
        ...(pulled.detail ? { detail: pulled.detail } : {}),
        ...(nextModelId ? { nextModelId } : {}),
      };
    }
    // From here on every size shown for the model is the pull's own total.
    const pullBytes = pulled.totalBytes;
    await this.record((current) =>
      current.model ? { ...current, model: { ...current.model, pullBytes } } : undefined
    );
    return DONE;
  }

  /**
   * Deletes what a replaced job left of ANOTHER model (`replacedModelId`): the model through
   * the runtime when it was downloaded whole, and the partial blobs of an interrupted download.
   * A no-op without one. True when the job was cancelled meanwhile.
   */
  private async dropReplacedModel(
    running: LocalModelStateFile,
    target: OllamaTarget,
    signal: AbortSignal
  ): Promise<boolean> {
    if (!running.replacedModelId) return false;
    try {
      await this.deps.deleteModel(target, running.replacedModelId, signal);
    } catch {
      /* a leftover is not a reason to stop: Remove with the models deletes it */
    }
    if (signal.aborted) return true;
    // A download that was interrupted left partial blobs and no model: the runtime answers
    // "not found" for it and deletes nothing. No download is in flight here, so every
    // partial file in the store is a dead one.
    try {
      const freed = await this.deps.removePartialModelBlobs(this.paths());
      if (freed > 0) console.log(`[local-model] Deleted ${formatGb(freed)} GB a replaced download had left.`);
    } catch {
      /* as above */
    }
    await this.record((current) => {
      const { replacedModelId: _replaced, ...rest } = current;
      return rest;
    });
    this.forgetStore();
    return false;
  }

  private async stepVerify(state: LocalModelStateFile, signal: AbortSignal): Promise<StepOutcome> {
    if (!state.model) return { kind: 'fail', code: 'internal', detail: 'The job has no model.' };
    const blocked = await this.needRuntime(signal);
    if (blocked) return blocked;
    const running = await this.deps.readState();
    if (!running.runtime) return { kind: 'fail', code: 'internal', detail: 'The runtime has no port.' };
    const target = baseUrlOf(running.runtime.port);
    const { id, context } = state.model;

    // A switch has no download step, so the leftovers of the job it replaced go here.
    if (await this.dropReplacedModel(running, target, signal)) return CANCELLED;

    // A switch names the digest the model was checked with (`use`). Another one under the
    // same name is other weights or another template: it is not loaded, let alone connected.
    const expected = state.model.digest;
    if (expected) {
      const before = await this.deps.readModelDigest(target, id, signal);
      if (signal.aborted) return CANCELLED;
      if (compareModelDigest(expected, before) !== 'same') {
        return {
          kind: 'fail',
          code: 'model-changed',
          detail: before
            ? 'The runtime reports another digest for the model.'
            : 'The runtime no longer lists the model.',
        };
      }
    }

    const verified = await this.deps.verifyModel(target, id, context, signal);
    if (!verified.ok) {
      if (verified.code === 'cancelled') return CANCELLED;
      let vars = this.errorVars(verified.code, state);
      if (verified.code === 'context-not-applied') {
        let actual = '?';
        try {
          const loaded = (await this.deps.listRunning(target, AbortSignal.timeout(RUNTIME_READ_TIMEOUT_MS))).find(
            (model) => model.name === id
          );
          if (loaded) actual = String(loaded.contextLength);
        } catch {
          /* the sentence then says "?" */
        }
        vars = { model: state.model.label, actual, wanted: String(context) };
      }
      const nextModelId =
        verified.code === 'does-not-fit'
          ? await this.nextModelId(state.model, undefined, { needsLessMemory: true })
          : verified.code === 'no-tool-call'
            ? await this.nextModelId(state.model)
            : undefined;
      return {
        kind: 'fail',
        code: verified.code,
        ...(vars ? { vars } : {}),
        ...(verified.detail ? { detail: verified.detail } : {}),
        ...(nextModelId ? { nextModelId } : {}),
      };
    }

    // The digest of what was just checked: what a session launch compares with from now on.
    const digest = await this.deps.readModelDigest(target, id, signal);
    if (signal.aborted) return CANCELLED;
    if (!digest) {
      return {
        kind: 'fail',
        code: 'load-failed',
        vars: this.errorVars('load-failed', state),
        detail: 'The runtime reports no digest for the model.',
      };
    }
    if (expected && compareModelDigest(expected, digest) !== 'same') {
      return { kind: 'fail', code: 'model-changed', detail: 'The runtime reports another digest for the model.' };
    }
    const loaded = verified.loaded;
    // The model is one of the library from here on: checked, with the digest a later switch
    // must find again, its size on disk and the coding agent of this job.
    let bytes: number | undefined;
    try {
      bytes = (await this.deps.listTags(target, AbortSignal.timeout(RUNTIME_READ_TIMEOUT_MS))).find(
        (model) => model.name === id
      )?.size;
    } catch {
      bytes = undefined;
    }
    let verifiedAt: string | undefined;
    try {
      verifiedAt = new Date(this.deps.now()).toISOString();
    } catch {
      verifiedAt = undefined;
    }
    await this.record((current) => {
      if (!current.model) return undefined;
      const known = (current.library ?? []).find((entry) => entry.id === id);
      const size = bytes && bytes > 0 ? bytes : (current.model.pullBytes ?? known?.bytes);
      const entry: LocalModelLibraryEntry = {
        id,
        label: current.model.label,
        context,
        digest,
        ...(size ? { bytes: size } : {}),
        ...(current.cli ? { cli: current.cli } : {}),
        ...(verifiedAt ? { verifiedAt } : {}),
      };
      return {
        ...current,
        model: { ...current.model, digest },
        loaded: { ...loaded },
        library: upsertLibraryEntry(current.library ?? [], entry),
      };
    });
    this.digestStatus = 'same';
    this.digestCheckedAt = this.deps.now();
    return DONE;
  }

  private async stepAgent(
    state: LocalModelStateFile,
    actor: LocalModelActor,
    signal: AbortSignal
  ): Promise<StepOutcome> {
    if (!state.cli) return { kind: 'fail', code: 'internal', detail: 'The job has no coding agent.' };
    const outcome = await this.installCodingAgent(state.cli.id, actor, signal);
    if (outcome.kind !== 'fail') return outcome;
    return {
      kind: 'fail',
      code: 'harness-failed',
      vars: this.errorVars('harness-failed', state),
      detail: outcome.detail,
    };
  }

  /**
   * Installs one coding agent with its STOCK command, through the install slot it shares with
   * the CLI management routes. What the `agent` step of a job and `installAgent()` both run.
   * `done` also when the agent is already there; `fail` carries what to show as the detail.
   */
  private async installCodingAgent(
    cli: string,
    actor: LocalModelActor,
    signal: AbortSignal
  ): Promise<{ kind: 'done' } | { kind: 'cancelled' } | { kind: 'fail'; detail: string }> {
    // A resumed job, or an installer that finished before a restart: the binary may be there.
    if (await this.deps.recheckCliInstalled(cli)) return { kind: 'done' };
    if (signal.aborted) return { kind: 'cancelled' };

    // Only a coding agent of the catalogue, and only its STOCK install command.
    if (!this.deps.getCatalog().harnesses.some((row) => row.cli === cli)) {
      return { kind: 'fail', detail: 'Not a coding agent of the local model catalogue.' };
    }
    const command = this.deps.stockInstallCommand(cli);
    if (!command) return { kind: 'fail', detail: 'No install command for this platform.' };
    const release = this.deps.tryBeginCliInstall(cli);
    if (!release) return { kind: 'fail', detail: 'Another install of this coding agent is running.' };
    let result: CliInstallResult;
    try {
      result = await this.deps.runInstallCommand(command, { signal });
    } finally {
      release();
    }
    void this.deps
      .audit({
        admin: actor.username,
        action: 'cli_install',
        target: cli,
        ...(actor.ip ? { ip: actor.ip } : {}),
        detail: {
          command,
          exitCode: result.code,
          timedOut: result.timedOut,
          aborted: result.aborted,
          via: 'local-model',
        },
      })
      .catch(() => {});
    // Even a failed or interrupted install may have left a binary behind: the cached lookups
    // are forgotten either way, and what counts is whether the binary is found now.
    const installed = await this.deps.recheckCliInstalled(cli);
    if (result.aborted || signal.aborted) return { kind: 'cancelled' };
    if (installed) return { kind: 'done' };
    const detail = result.timedOut
      ? `The installer was stopped after ${Math.round(CLI_INSTALL_TIMEOUT_MS / 1000)} seconds.`
      : result.output.slice(-INSTALLER_DETAIL_CHARS).trim() ||
        (result.code === 0 ? 'The installer finished, but the program was not found afterwards.' : 'No output.');
    return { kind: 'fail', detail };
  }

  private async stepConnect(state: LocalModelStateFile, signal: AbortSignal): Promise<StepOutcome> {
    if (!state.model) return { kind: 'fail', code: 'internal', detail: 'The job has no model.' };
    const blocked = await this.needRuntime(signal);
    if (blocked) return blocked;
    const running = await this.deps.readState();
    if (!running.runtime) return { kind: 'fail', code: 'internal', detail: 'The runtime has no port.' };
    const { port } = running.runtime;
    const { id, context } = state.model;

    // The record names the model exactly as the runtime lists it for a coding agent.
    const listed = await this.deps.listOpenAiModels(baseUrlOf(port), signal);
    if (signal.aborted) return CANCELLED;
    if (!listed.includes(id)) {
      return { kind: 'fail', code: 'connect-failed', detail: `The runtime does not list ${id}.` };
    }

    // The connection is CLAIMED in the state file before either write, so no record of ours
    // can exist that the state file does not know: a state write that fails, or a server that
    // is killed between the two, leaves at worst a claim with nothing behind it.
    let claim = running.connection;
    if (!claim) {
      let found: LocalEndpointInspection;
      try {
        found = await this.deps.inspectLocalEndpoint({ port, modelId: id, context });
      } catch (err) {
        return { kind: 'fail', code: 'connect-failed', detail: getErrorMessage(err) };
      }
      if (signal.aborted) return CANCELLED;
      // A record with our id that says something else is somebody else's: never overwritten.
      if (found.record === 'other') {
        return { kind: 'fail', code: 'endpoint-id-taken', vars: this.errorVars('endpoint-id-taken', state) };
      }
      // A record that already says what ours would say can only be ours (the routes refuse
      // the id): the flag was then switched on by us, and its earlier value is not known, so
      // it is never switched off again.
      claim = {
        endpointId: LOCAL_MODEL_ENDPOINT_ID,
        flagWasEnabled: found.record === 'same' ? true : found.flagEnabled,
      };
      const claimed = claim;
      await this.record((current) => ({ ...current, connection: claimed }));
    }
    if (signal.aborted) return CANCELLED;

    // From here on the two writes run to their end: Cancel no longer interrupts.
    const connected = await this.deps.connectLocalModel({
      port,
      modelId: id,
      context,
      ours: true,
      flagWasEnabled: claim.flagWasEnabled,
    });
    if (!connected.ok) {
      return {
        kind: 'fail',
        code: connected.code,
        vars: this.errorVars(connected.code, state),
        ...(connected.detail ? { detail: connected.detail } : {}),
      };
    }
    return DONE;
  }
}

/** A service over `deps`. A test builds its own with fakes. */
export function createLocalModelService(deps: Partial<LocalModelServiceDeps> = {}): LocalModelService {
  return new LocalModelServiceImpl(deps);
}

let processService: LocalModelService | undefined;

/** The one service of this process, built on first use with the real modules. What the routes and server.ts call. */
export function getLocalModelService(): LocalModelService {
  processService ??= createLocalModelService();
  return processService;
}
