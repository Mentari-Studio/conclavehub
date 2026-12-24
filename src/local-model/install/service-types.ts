/**
 * @fileoverview The local model service as its callers see it.
 */
import {
  type HardwareFacts,
  type HarnessFact,
  type LocalModelAgentRequest,
  type LocalModelCatalog,
  type LocalModelConflict,
  type LocalModelDeleteRequest,
  type LocalModelDeveloperTools,
  type LocalModelInstallError,
  type LocalModelInstallMessage,
  type LocalModelInstallRequest,
  type LocalModelInstallView,
  type LocalModelRemoveRequest,
  type LocalModelResumeRequest,
  type LocalModelRuntimePin,
  type LocalModelRuntimeRequest,
  type LocalModelStateFile,
  type LocalModelUseRequest,
  type Recommendation,
  type RecommendOptions,
} from '../../types.js';
import { type LocalModelPaths } from '../paths.js';
import {
  type ChooseRuntimePortOptions,
  type RemoveLocalModelFilesOptions,
  type RuntimeInstallOptions,
  type RuntimeInstallResult,
  type RuntimeStatus,
  type RuntimeSupervisor,
} from '../runtime.js';
import {
  type OllamaPsModel,
  type OllamaTagModel,
  type OllamaTarget,
  type PullOptions,
  type PullResult,
  type VerifyResult,
} from '../ollama-client.js';
import { type CliInstallResult, type RunInstallCommandOptions } from '../../cli-install-runner.js';
import {
  type ConnectLocalModelInput,
  type ConnectResult,
  type LocalEndpointInput,
  type LocalEndpointInspection,
} from '../connect.js';

// ---------- The service ----------

/** Who asked, for the admin audit entry of the coding agent install. */
export interface LocalModelActor {
  username: string;
  ip?: string;
}

/** How a verb ended: the view after it, a refusal with its sentence, or a 409 with its conflict. */
export type LocalModelVerbResult =
  | { ok: true; view: LocalModelInstallView }
  /**
   * 400: the request is not something the server offers. 507: nothing could be started because
   * the disk is full. 500: the runtime answered a delete with an error.
   */
  | { ok: false; status: 400 | 500 | 507; message: LocalModelInstallMessage }
  | { ok: false; status: 409; conflict: LocalModelConflict };

/**
 * Everything the service calls, so a test spawns, fetches and downloads nothing. Each member
 * defaults to the real module. The members named like a function of another module have
 * exactly that function's signature.
 */
export interface LocalModelServiceDeps {
  readHardware: () => Promise<HardwareFacts>;
  getCatalog: () => LocalModelCatalog;
  buildHarnessFacts: (catalog: LocalModelCatalog) => Promise<HarnessFact[]>;
  recommend: (
    hw: HardwareFacts,
    catalog: LocalModelCatalog,
    harnessFacts: readonly HarnessFact[],
    options?: RecommendOptions
  ) => Recommendation;
  /** `modelFitsBudget()` of src/local-model/recommend.ts: the judgement of the `runtime` step, with the measured budget. */
  modelFitsBudget: (
    hw: HardwareFacts,
    catalog: LocalModelCatalog,
    modelId: string,
    context: number,
    options?: RecommendOptions
  ) => boolean;
  // src/local-model/runtime.ts
  isRuntimeInstalled: (pin?: LocalModelRuntimePin, paths?: LocalModelPaths) => Promise<boolean>;
  ensureRuntimeInstalled: (options?: RuntimeInstallOptions) => Promise<RuntimeInstallResult>;
  chooseRuntimePort: (options?: ChooseRuntimePortOptions) => Promise<number | undefined>;
  removeLocalModelFiles: (options: RemoveLocalModelFilesOptions) => Promise<void>;
  supervisor: RuntimeSupervisor;
  // src/local-model/ollama-client.ts
  pullModel: (target: OllamaTarget, modelId: string, options?: PullOptions) => Promise<PullResult>;
  verifyModel: (target: OllamaTarget, modelId: string, context: number, signal?: AbortSignal) => Promise<VerifyResult>;
  readModelDigest: (target: OllamaTarget, modelId: string, signal?: AbortSignal) => Promise<string | undefined>;
  listOpenAiModels: (target: OllamaTarget, signal?: AbortSignal) => Promise<string[]>;
  listRunning: (target: OllamaTarget, signal?: AbortSignal) => Promise<OllamaPsModel[]>;
  getRuntimeVersion: (target: OllamaTarget, signal?: AbortSignal) => Promise<string | undefined>;
  deleteModel: (target: OllamaTarget, modelId: string, signal?: AbortSignal) => Promise<boolean>;
  /** The models the runtime has on disk, with their sizes and digests: the library's live half. */
  listTags: (target: OllamaTarget, signal?: AbortSignal) => Promise<OllamaTagModel[]>;
  /** `removePartialModelBlobs()` of src/local-model/runtime.ts: what an interrupted download left in the model store. Resolves with the bytes freed. */
  removePartialModelBlobs: (paths?: LocalModelPaths) => Promise<number>;
  /** `measureModelStore()` of src/local-model/runtime.ts: what the model store takes on disk, in bytes. */
  measureModelStore: (paths?: LocalModelPaths) => Promise<number>;
  // src/local-model/developer-tools.ts
  checkDeveloperTools: () => Promise<LocalModelDeveloperTools>;
  // src/cli-install-runner.ts
  stockInstallCommand: (id: string) => string | undefined;
  tryBeginCliInstall: (id: string) => (() => void) | null;
  runInstallCommand: (command: string, options?: RunInstallCommandOptions) => Promise<CliInstallResult>;
  /** Forgets the cached lookups of the CLI's binaries, then says whether its binary is found now. */
  recheckCliInstalled: (cli: string) => Promise<boolean>;
  /** Writes one admin audit line (`appendAdminAudit()`). */
  audit: (entry: { admin: string; action: string; target: string; ip?: string; detail?: unknown }) => Promise<void>;
  // src/local-model/connect.ts
  /** What is saved under the reserved id and what the settings flag is, read before the connection is claimed. Writes nothing. */
  inspectLocalEndpoint: (input: LocalEndpointInput) => Promise<LocalEndpointInspection>;
  connectLocalModel: (input: ConnectLocalModelInput) => Promise<ConnectResult>;
  moveLocalEndpoint: (port: number) => Promise<void>;
  /** Puts our endpoint record back when it is gone (after a config-backup restore). True when it was added. */
  ensureLocalEndpoint: (input: LocalEndpointInput) => Promise<boolean>;
  disconnectLocalModel: (input: { flagWasEnabled: boolean }) => Promise<void>;
  /** Whether a saved endpoint already has the reserved id (asked before a first install, so the answer comes before the download). */
  isEndpointIdTaken: () => Promise<boolean>;
  // src/local-model/state-store.ts
  readState: () => Promise<LocalModelStateFile>;
  mutateState: (
    fn: (current: LocalModelStateFile) => LocalModelStateFile | undefined
  ) => Promise<{ before: LocalModelStateFile; after: LocalModelStateFile | undefined }>;
  pin: LocalModelRuntimePin;
  /** Default `localModelPaths(pin.version)`, built when it is first needed. */
  paths?: LocalModelPaths;
  /** The clock of the progress throttle and the digest re-read, in milliseconds. */
  now: () => number;
}

/** The install as the routes and the server see it. One per process. */
export interface LocalModelService {
  /**
   * The `install` object of the GET. Never throws. `harnessFacts`: the facts a caller already
   * built for the same answer (the GET builds them for the recommendation), so they are not
   * built twice; without them the service builds its own.
   */
  view(options?: { harnessFacts?: readonly HarnessFact[] }): Promise<LocalModelInstallView>;
  /**
   * Whether a session may be started on the saved endpoint `endpointId` right now. `undefined`:
   * yes, which is also the answer for every endpoint that is not this feature's. Otherwise the
   * error that refuses the launch. While a job that changes the model in use is running or
   * stopped (any state but `installed` that holds a connection of ours) it is `job-unfinished`.
   * While the runtime child ConclaveHub started is not alive (whatever answers on the port then
   * is not ours), the reason is the one that is known: `port-in-use`, `runtime-stopped`,
   * `runtime-start-failed`, else `runtime-not-running`.
   * While it runs, the digest is read again: `model-changed` when it is not the stored one or
   * the model is gone. Every path that starts a coding agent on the managed endpoint asks
   * this first (see the file header for the list). Never throws.
   */
  launchRefusal(endpointId: string): Promise<LocalModelInstallError | undefined>;
  /**
   * `launchRefusal()` as one plain English sentence, plus the one check it does not make: on
   * the managed endpoint only the model that was installed and checked may be started, so a
   * model somebody pulled through the runtime's port is not launched. `undefined`: start it.
   * What the session launch paths call. Never throws.
   */
  launchRefusalMessage(endpointId: string, modelId: string): Promise<string | undefined>;
  /** What the GET passes to `recommend()`: the stored measured total and the runtime download that is still needed. */
  recommendOptions(): Promise<RecommendOptions>;
  /**
   * `POST /api/local-model/install`. Answers once the job is STARTED; the job runs on in the
   * server. From `installed` it adds a model: the earlier ones stay in the library, and the new
   * one becomes the model in use when the job ends. `liveSessionNames` as for `remove()`: not
   * empty answers 409 `sessions-open` while a connection of ours exists.
   */
  install(
    request: LocalModelInstallRequest,
    actor: LocalModelActor,
    liveSessionNames?: readonly string[]
  ): Promise<LocalModelVerbResult>;
  /**
   * `POST /api/local-model/use`: switch to a checked model of the library. Answers once the
   * job (`USE_JOB_STEPS`) is STARTED. Nothing is downloaded. `liveSessionNames` as for
   * `remove()`.
   */
  use(
    request: LocalModelUseRequest,
    actor: LocalModelActor,
    liveSessionNames?: readonly string[]
  ): Promise<LocalModelVerbResult>;
  /**
   * `DELETE /api/local-model/models`: delete one model from the store, through the runtime.
   * The name must be in the server's own listing (the library or the runtime's tags). Refused
   * for the model of the installation or of the current job, while a job runs and while the
   * runtime is down.
   */
  deleteLibraryModel(request: LocalModelDeleteRequest, actor?: LocalModelActor): Promise<LocalModelVerbResult>;
  /**
   * `POST /api/local-model/agent`: install one more coding agent beside an installed model.
   * Answers once the installer is STARTED; it runs on in the server, and the view's
   * `harnesses` says how it stands. Not a job: the state stays `installed` and sessions go on.
   * The agent must be a row of `harnesses` that offers `install`; one that can already be
   * started answers with the view as it is. One installer at a time (409 `job-running`).
   */
  installAgent(request: LocalModelAgentRequest, actor: LocalModelActor): Promise<LocalModelVerbResult>;
  /** `POST /api/local-model/cancel`. Answers once the step in flight was interrupted. */
  cancel(): Promise<LocalModelVerbResult>;
  /**
   * `POST /api/local-model/resume`. `liveSessionNames` as for `remove()`: with `newPort` and a
   * connection of ours, not empty answers 409 `sessions-open`.
   */
  resume(
    request: LocalModelResumeRequest,
    actor: LocalModelActor,
    liveSessionNames?: readonly string[]
  ): Promise<LocalModelVerbResult>;
  /**
   * `POST /api/local-model/runtime`. `liveSessionNames` as for `remove()`: Stop and a start on
   * another port answer 409 `sessions-open` while one of them uses the model, because their
   * coding agents keep calling the address they were started with.
   */
  runtime(request: LocalModelRuntimeRequest, liveSessionNames?: readonly string[]): Promise<LocalModelVerbResult>;
  /**
   * `DELETE /api/local-model`. `liveSessionNames` is what `sessionNamesUsingEndpoint()` found:
   * not empty answers 409 `sessions-open` while a connection of ours exists. Else: stop the
   * runtime, remove our endpoint record, restore the settings flag when this feature switched
   * it on and no other endpoint is left, delete the runtime and the private home and (when
   * asked) the models. The coding agent stays. A refused write of the endpoint store or of the
   * settings REJECTS, before any file is deleted.
   */
  remove(
    request: LocalModelRemoveRequest,
    liveSessionNames: readonly string[],
    actor?: LocalModelActor
  ): Promise<LocalModelVerbResult>;
  /**
   * Called once when the server starts. An interrupted job becomes `paused`. With a model
   * installed: the saved endpoint record is put back when it is gone, a runtime that was not
   * stopped is started (an own orphan on the port is adopted or replaced, another listener is
   * `port-in-use`) and the digest is read again. In every other case a runtime an earlier
   * server left behind is ended: nothing would use it, and it holds the model's memory.
   * Never throws, and never keeps the server from starting.
   */
  boot(): Promise<void>;
  /** Called when the server stops, beside `stopDeepSeekWeb()`: aborts a job in flight (it reads `paused` at the next boot) and stops the runtime. */
  shutdown(): Promise<void>;
  /** What the runtime supervisor reports through `onChange`: the pid of a child the moment it is spawned, a new pid after a restart, the budget line. Stored, never thrown. */
  onRuntimeChange(status: RuntimeStatus): void;
  /** Resolves once no job is in flight and no coding agent is being installed. For `shutdown()` and for tests. */
  idle(): Promise<void>;
}
