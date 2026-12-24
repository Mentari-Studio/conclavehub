/**
 * @fileoverview The install job as a state machine: states, steps and events.
 */
import {
  LOCAL_MODEL_INSTALL_STEPS,
  type LocalModelAction,
  type LocalModelErrorCode,
  type LocalModelInstallState,
  type LocalModelInstallStep,
  type LocalModelLibraryEntry,
  type LocalModelStateFile,
} from '../../types.js';

// ---------- The state table ----------

/** One row of the state table. */
export interface InstallStateRow {
  /** What lies on disk in this state, in words. */
  onDisk: string;
  /** The state a server restart turns this one into. */
  afterRestart: LocalModelInstallState;
  /** What the restart does, in words. */
  restart: string;
  /** The state Cancel turns this one into, or `null` when Cancel is refused (409 `wrong-state`). */
  afterCancel: LocalModelInstallState | null;
  /** What Cancel does, in words. */
  cancel: string;
  /**
   * Every action a client may take in this state. The view's `actions` is this list narrowed
   * by what is live (`allowedActions()`): `start` only while the runtime is down, `stop` and
   * `start-session` only while it runs, `start-session` only when nothing blocks a session,
   * `use` and `delete-model` only while a row of the library offers them, `install-agent` only
   * while a row of `harnesses` offers it, and in `idle` `remove` only while the model store
   * still holds something.
   */
  actions: readonly LocalModelAction[];
}

/** The state table of the file header, as data. */
export const INSTALL_STATE_TABLE: Readonly<Record<LocalModelInstallState, InstallStateRow>> = {
  idle: {
    onDisk:
      'Nothing of ours. The local model folder is absent, or holds leftovers an earlier Remove could not delete; they are never read back.',
    afterRestart: 'idle',
    restart: 'Nothing happens.',
    afterCancel: null,
    cancel: 'Refused: no job is running.',
    actions: ['install', 'remove'],
  },
  installing: {
    onDisk:
      'What the finished steps wrote, plus what the current step has written so far (INSTALL_STEP_TABLE). The state file names the model, the coding agent, the context and the step.',
    afterRestart: 'paused',
    restart:
      'The job comes back paused at the same step. Nothing is downloaded, started or installed until the person presses Resume.',
    afterCancel: 'paused',
    cancel: 'The step in flight is interrupted the way its step row says, and the job is paused at that step.',
    actions: ['cancel'],
  },
  paused: {
    onDisk: 'As installing at that step, with nothing in flight.',
    afterRestart: 'paused',
    restart: 'Stays paused.',
    afterCancel: null,
    cancel: 'Refused: no job is running.',
    actions: ['resume', 'install', 'use', 'delete-model', 'remove'],
  },
  failed: {
    onDisk: 'As installing at that step, with nothing in flight.',
    afterRestart: 'failed',
    restart: 'Stays failed, with the same error.',
    afterCancel: null,
    cancel: 'Refused: no job is running.',
    actions: ['resume', 'install', 'use', 'delete-model', 'remove'],
  },
  installed: {
    onDisk:
      'The runtime, its private home, the model in use and every other model of the library. The state file holds the port, the pid, the digest, what the runtime loaded, the checked models and the previous settings flag. Outside the folder: our endpoint record and the settings flag.',
    afterRestart: 'installed',
    restart:
      'Stays installed. The runtime is started again unless the person had stopped it, and the digest is read again: a changed digest or a port taken by another program shows as an error on the view and blocks a session, the state stays installed.',
    afterCancel: null,
    cancel: 'Refused: no job is running.',
    actions: ['start-session', 'start', 'stop', 'install', 'use', 'delete-model', 'install-agent', 'remove'],
  },
};

// ---------- The step table ----------

/** One row of the step table. */
export interface InstallStepRow {
  /** What the step does, in words. */
  does: string;
  /** What it adds to disk (possibly partly, when it is interrupted). */
  onDisk: string;
  /** How Cancel interrupts it. */
  cancel: string;
  /** What Resume, and "Try again" after a failure, does: every step is idempotent and is entered again. */
  resume: string;
  /** Whether the step reports byte progress (`LocalModelProgress`). */
  progress: boolean;
  /** Whether the runtime must run before the step is entered (the service starts it first, idempotently). */
  needsRuntime: boolean;
  /** Every error code the step can fail with. `internal` and `disk-full` can come from any step that writes. */
  errors: readonly LocalModelErrorCode[];
}

/** The step table of the file header, as data. */
export const INSTALL_STEP_TABLE: Readonly<Record<LocalModelInstallStep, InstallStepRow>> = {
  runtime: {
    does: 'Downloads the pinned runtime archive unless it is unpacked already, compares its sha256, unpacks it, chooses the port once, starts the runtime, reads the measured memory budget from its log and judges the chosen model against it.',
    onDisk:
      'runtime/ollama-<version>.tgz.partial while it downloads, runtime/ollama-<version>/ once unpacked, home/ once the runtime started.',
    cancel: 'Aborts the download. The partial file stays. A runtime that already runs keeps running.',
    resume:
      'Continues the partial file with a Range request, or skips the download when the folder is unpacked. Starting the runtime again is a no-op when it runs.',
    progress: true,
    needsRuntime: false,
    errors: [
      'runtime-download-failed',
      'runtime-damaged',
      'runtime-unpack-failed',
      'runtime-start-failed',
      'port-in-use',
      'does-not-fit',
      'disk-full',
      'internal',
    ],
  },
  model: {
    does: 'Pulls the model through the runtime, reading the progress stream line by line.',
    onDisk: 'models/ with partial blobs, then the finished model.',
    cancel: 'Aborts the pull request, which stops the download. The partial blobs stay.',
    resume: 'Pulls again. The runtime continues its partial blobs.',
    progress: true,
    needsRuntime: true,
    errors: [
      'pull-failed',
      'model-not-found',
      'runtime-start-failed',
      'runtime-stopped',
      'port-in-use',
      'disk-full',
      'internal',
    ],
  },
  verify: {
    does: 'Loads the model with one tiny chat, checks that the runtime put all of it on the GPU at the chosen context, runs one tool probe, and stores the digest the runtime reports.',
    onDisk: 'Nothing new. The model is loaded into memory.',
    cancel: 'Aborts the request in flight.',
    resume: 'Runs the three checks again from the first.',
    progress: false,
    needsRuntime: true,
    errors: [
      'load-failed',
      'does-not-fit',
      'context-not-applied',
      'no-tool-call',
      'probe-unfinished',
      'runtime-start-failed',
      'port-in-use',
      'internal',
    ],
  },
  agent: {
    does: 'Installs the coding agent with its stock install command through the shared CLI install runner, writes the admin audit entry, forgets the cached lookups of its binary and looks for it again.',
    onDisk:
      'Whatever the coding agent installer writes, outside the local model folder (its own folder in the home directory). Never removed by us.',
    cancel: 'Kills the whole process group of the installer.',
    resume: 'Looks for the binary first and runs the installer only when it is still missing.',
    progress: false,
    needsRuntime: false,
    errors: ['harness-failed', 'internal'],
  },
  connect: {
    does: 'Claims the connection in the state file (with the value the custom model endpoints setting has now), then writes the endpoint record and switches that setting on.',
    onDisk:
      'Our record in custom-model-hosts.json and the flag in settings.json: the two writes outside the local model folder. The state file records the claim before either is written, so neither can exist without it.',
    cancel:
      'Honoured before the first write. Once the writes began they finish and the job ends installed. A job interrupted between the claim and the writes has a claim with nothing behind it, which Resume fills in and Remove undoes.',
    resume: 'Writes both again. Both are idempotent, and the claim keeps the value the setting had before.',
    progress: false,
    needsRuntime: true,
    errors: ['endpoint-id-taken', 'connect-failed', 'internal'],
  },
};

// ---------- Events and transitions ----------

/** The steps of a switch to a checked model: it is loaded and checked again, then connected. Nothing is downloaded. */
export const USE_JOB_STEPS: readonly LocalModelInstallStep[] = ['verify', 'connect'];

/** What moves the job. */
export type InstallJobEvent =
  /**
   * A new job: `POST /api/local-model/install` passed its checks. From `idle`, `paused` or
   * `failed`, and from `installed`, where it adds a model: the earlier ones stay in the library.
   */
  | {
      type: 'install';
      model: { id: string; label: string; context: number };
      cli: { id: string; label: string };
      /** The steps of this job in order (`jobSteps()`). */
      steps: LocalModelInstallStep[];
    }
  /**
   * A switch: `POST /api/local-model/use` passed its checks. From `installed`, `paused` or
   * `failed`. The model must be one of the library; its stored `digest` rides along, and the
   * `verify` step fails with `model-changed` when the runtime reports another one.
   */
  | {
      type: 'use';
      model: { id: string; label: string; context: number; digest: string };
      cli: { id: string; label: string };
    }
  /** A download moved. Changes `progress` only. */
  | { type: 'progress'; completedBytes: number; totalBytes: number }
  /** The current step finished: the next step of `steps`, or `installed` after the last. Clears `progress`. */
  | { type: 'step-done' }
  /** The current step failed. */
  | {
      type: 'fail';
      code: LocalModelErrorCode;
      vars?: Record<string, string>;
      detail?: string;
      nextModelId?: string;
    }
  /** `POST /api/local-model/cancel`. */
  | { type: 'cancel' }
  /** The server started and found this state in the file. */
  | { type: 'restart' }
  /** `POST /api/local-model/resume`: the same step again. Clears `error`. */
  | { type: 'resume' }
  /** `DELETE /api/local-model` finished: back to `idle`, every other member dropped. */
  | { type: 'remove' };

export type InstallJobEventType = InstallJobEvent['type'];

/**
 * Which state an event leads to, by current state. A pair that is not listed is REFUSED: the
 * reducer returns the object it was given. One entry needs a word: `step-done` in
 * `installing` leads to `installing` at the next step, and to `installed` when the step that
 * finished was the last of the job's `steps`.
 */
export const INSTALL_TRANSITIONS: Readonly<
  Record<LocalModelInstallState, Readonly<Partial<Record<InstallJobEventType, LocalModelInstallState>>>>
> = {
  idle: { install: 'installing', restart: 'idle', remove: 'idle' },
  installing: {
    progress: 'installing',
    'step-done': 'installing',
    fail: 'failed',
    cancel: 'paused',
    restart: 'paused',
  },
  paused: { resume: 'installing', install: 'installing', use: 'installing', remove: 'idle', restart: 'paused' },
  failed: { resume: 'installing', install: 'installing', use: 'installing', remove: 'idle', restart: 'failed' },
  installed: { install: 'installing', use: 'installing', remove: 'idle', restart: 'installed' },
};

/**
 * The checked models of a state: its `library`, and for an `installed` state whose model is
 * not in it (a file an earlier build wrote has no list) that model too, first. A model without
 * a stored digest is never one of them: nothing could be compared when it is switched to. Pure.
 */
export function libraryOf(state: LocalModelStateFile): LocalModelLibraryEntry[] {
  const entries = [...(state.library ?? [])];
  const model = state.model;
  if (state.state === 'installed' && model?.digest && !entries.some((entry) => entry.id === model.id)) {
    entries.unshift({
      id: model.id,
      label: model.label,
      context: model.context,
      digest: model.digest,
      ...(model.pullBytes ? { bytes: model.pullBytes } : {}),
      ...(state.cli ? { cli: state.cli } : {}),
    });
  }
  return entries;
}

/** `library` with `entry` in the place of the one with its id, or at the end. Pure. */
export function upsertLibraryEntry(
  library: readonly LocalModelLibraryEntry[],
  entry: LocalModelLibraryEntry
): LocalModelLibraryEntry[] {
  const index = library.findIndex((existing) => existing.id === entry.id);
  if (index === -1) return [...library, entry];
  const next = [...library];
  next[index] = entry;
  return next;
}

/**
 * The model whose leftovers a new job for `nextId` deletes from the store first: the model of
 * the job it replaces when that is another model, else one that was already waiting to be
 * deleted. Never a model of the library (it was checked and stays until the person deletes
 * it), and never the model that is wanted now. Pure.
 */
function replacedModelFor(
  current: LocalModelStateFile,
  nextId: string,
  library: readonly LocalModelLibraryEntry[]
): string | undefined {
  const checked = (id: string): boolean => library.some((entry) => entry.id === id);
  const replaced =
    current.model && current.model.id !== nextId && !checked(current.model.id) ? current.model.id : undefined;
  const pending = replaced ?? current.replacedModelId;
  return pending !== undefined && pending !== nextId && !checked(pending) ? pending : undefined;
}

/** The steps a job runs, in order: all of `LOCAL_MODEL_INSTALL_STEPS`, without `agent` when the coding agent is installed. Pure. */
export function jobSteps(input: { agentInstalled: boolean }): LocalModelInstallStep[] {
  return LOCAL_MODEL_INSTALL_STEPS.filter((step) => step !== 'agent' || !input.agentInstalled);
}

/** A byte count as a download reports it: a whole number that is not negative. */
const isByteCount = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;

/**
 * The state file after `event`. Pure: no IO, no clock (`updatedAt` is the state store's
 * business). Refuses an event the transition table does not list for the current state by
 * returning `current` itself. Keeps `runtime`, `connection` and `library` across a new install
 * or a switch, because what they record is still on disk; `remove` drops everything.
 *
 * An event that is listed but cannot be applied is refused the same way: an `install` whose
 * steps are not a job's, a `use` of a model that is not in the library or on a state without a
 * runtime, a `progress` that is not two byte counts, a `step-done` on a state without a step,
 * and a last `step-done` on a job that has no runtime recorded.
 */
export function reduceInstallJob(current: LocalModelStateFile, event: InstallJobEvent): LocalModelStateFile {
  if (INSTALL_TRANSITIONS[current.state][event.type] === undefined) return current;
  switch (event.type) {
    case 'install': {
      const steps = event.steps.filter((step, index) => event.steps.indexOf(step) === index);
      if (
        steps.length === 0 ||
        steps.length !== event.steps.length ||
        steps.some((step) => !LOCAL_MODEL_INSTALL_STEPS.includes(step))
      ) {
        return current;
      }
      // What the replaced job left of ANOTHER model is deleted before the new one is pulled,
      // unless that model is one of the library.
      const library = libraryOf(current);
      const replacedModelId = replacedModelFor(current, event.model.id, library);
      return {
        schema: 1,
        state: 'installing',
        step: steps[0],
        steps,
        model: { id: event.model.id, label: event.model.label, context: event.model.context },
        ...(replacedModelId ? { replacedModelId } : {}),
        cli: { id: event.cli.id, label: event.cli.label },
        ...(current.runtime ? { runtime: current.runtime } : {}),
        ...(library.length > 0 ? { library } : {}),
        ...(current.connection ? { connection: current.connection } : {}),
      };
    }
    case 'use': {
      const library = libraryOf(current);
      // Only a checked model can be switched to, and only where a runtime was set up.
      if (!current.runtime || !library.some((entry) => entry.id === event.model.id)) return current;
      const replacedModelId = replacedModelFor(current, event.model.id, library);
      return {
        schema: 1,
        state: 'installing',
        step: USE_JOB_STEPS[0],
        steps: [...USE_JOB_STEPS],
        model: {
          id: event.model.id,
          label: event.model.label,
          context: event.model.context,
          digest: event.model.digest,
        },
        ...(replacedModelId ? { replacedModelId } : {}),
        cli: { id: event.cli.id, label: event.cli.label },
        runtime: current.runtime,
        library,
        ...(current.connection ? { connection: current.connection } : {}),
      };
    }
    case 'progress': {
      if (!isByteCount(event.completedBytes) || !isByteCount(event.totalBytes)) return current;
      return { ...current, progress: { completedBytes: event.completedBytes, totalBytes: event.totalBytes } };
    }
    case 'step-done': {
      const steps = current.steps ?? [];
      const index = current.step ? steps.indexOf(current.step) : -1;
      if (index === -1) return current;
      if (index < steps.length - 1) {
        const { progress: _progress, ...rest } = current;
        return { ...rest, step: steps[index + 1] };
      }
      // The last step: the model is connected.
      if (!current.model || !current.cli || !current.runtime) return current;
      return {
        schema: 1,
        state: 'installed',
        model: current.model,
        cli: current.cli,
        runtime: current.runtime,
        ...(current.loaded ? { loaded: current.loaded } : {}),
        ...(current.library ? { library: current.library } : {}),
        ...(current.connection ? { connection: current.connection } : {}),
      };
    }
    case 'fail':
      return {
        ...current,
        state: 'failed',
        error: {
          code: event.code,
          ...(event.vars && Object.keys(event.vars).length > 0 ? { vars: event.vars } : {}),
          ...(event.detail ? { detail: event.detail } : {}),
          ...(event.nextModelId ? { nextModelId: event.nextModelId } : {}),
        },
      };
    case 'cancel':
      return { ...current, state: 'paused' };
    case 'restart':
      // Only a running job changes: the restart interrupted it, and it waits for a click.
      return current.state === 'installing' ? { ...current, state: 'paused' } : current;
    case 'resume': {
      const { error: _error, ...rest } = current;
      return { ...rest, state: 'installing' };
    }
    case 'remove':
      return { schema: 1, state: 'idle' };
  }
}
