/**
 * @fileoverview Names, paths, addresses and the config hash of a container.
 */
import {
  type DockerCase,
  type DockerEngine,
  type DockerHost,
  type DockerResourceLimits,
  type SessionDocker,
  type SessionMode,
} from '../types.js';
import { enabledCliIds, getCli } from '../config/cli-registry/registry.js';
import { DEFAULT_WEB_PORT } from '../config/instance.js';
import { createHash } from 'node:crypto';

/** Locally-built base image (see scripts/build-agent-image.mjs). */
export const DEFAULT_AGENT_IMAGE = 'conclavehub/agent:base';

/** HOME inside the base image (the `agent` user). Cred mounts + hook-secret land under it. */
export const CONTAINER_HOME = '/home/agent';

/**
 * Modes the adoption preflight probes for inside an existing container, derived from the
 * CLI registry so a newly-enabled CLI is probed without a second list to remember.
 *
 * No arm for `shell` here: it declares no binary, so `probeAdoptableContainer` drops it
 * from the `command -v` list and reports it available unconditionally, which is the same
 * answer a special case would have produced.
 */
export function dockerAdoptProbeModes(): SessionMode[] {
  return enabledCliIds() as SessionMode[];
}

/**
 * The BINARY a mode looks for inside a container. ⚠️ NOT always the mode name:
 * `antigravity` ships as `agy` and `deepseek` as `dsh`, so probing by mode name
 * would report those two as missing on a container that has them. Same source
 * `probeDockerCliVersion` reads, and the same one `defaultDockerCommandForMode`
 * launches from — a local table here duplicated the registry with nothing
 * keeping the two in step.
 */
export function containerBinaryFor(mode: SessionMode): string | undefined {
  return getCli(mode)?.discovery.binaries[0];
}

/** Per-case container name prefix. The `case` letters deliberately do NOT matter to
 * tmux; this is a DOCKER name (`^[a-zA-Z0-9][a-zA-Z0-9_.-]+$`), and case names are
 * already validated `^[a-zA-Z0-9_-]+$`, so `conclavehub-case-<name>` is always valid. */
const CONTAINER_NAME_PREFIX = 'conclavehub-case-';

/** Sensible resource defaults (all overridable per host). */
export const DEFAULT_DOCKER_RESOURCES: DockerResourceLimits = {
  memory: '4g',
  cpus: '2',
  pidsLimit: 512,
  nofile: '4096:8192',
};

// ========== Naming / display / defaults ==========

/** Per-case container name. Mirrors how remote derives a stable name from the case. */
export function dockerContainerName(caseName: string): string {
  return `${CONTAINER_NAME_PREFIX}${caseName}`;
}

/**
 * Default in-container pane command per CLI mode (mirror of defaultRemoteCommandForMode).
 *
 * ⚠️ Read from the registry (`overlays.docker`), not from a hardcoded
 * `Record<DockerCommandMode, string>`. That table duplicated the registry exactly with
 * nothing keeping the two in step. `shell` is the one arm still written here, because it is
 * the entry that declares `docker: { disabled: true }` — a container has no per-user login
 * shell to resolve, so it gets a plain `bash -l` rather than a CLI invocation.
 *
 * ⚠️ `runsAsRoot` selects the overlay's `rootCommand` when it declares one. Claude Code
 * REFUSES `--dangerously-skip-permissions` under uid 0 ("cannot be used with root/sudo
 * privileges", still true in 2.1.261), and the refusal is only visible INSIDE the
 * container, so the pane just dies. Our own base image runs a non-root user and never hits
 * it; an ADOPTED container's user belongs to its owner and is frequently root. Which flag
 * to drop is a per-CLI fact, so it lives in the registry rather than in a branch here.
 */
export function defaultDockerCommandForMode(mode: SessionMode, runsAsRoot = false): string {
  const entry = getCli(mode);
  const overlay = entry?.overlays.docker;
  if (!entry || (overlay && 'disabled' in overlay)) return 'exec bash -l';
  // Mirrors the LOCAL default for each CLI; claude's carries
  // `--dangerously-skip-permissions` so the in-container agent runs non-interactively.
  const cli = (runsAsRoot ? overlay?.rootCommand : undefined) ?? overlay?.command ?? entry.discovery.binaries[0];
  return cli ? `exec ${cli}` : 'exec bash -l';
}

/** `container:/workdir` display string (mirror of remoteDisplayPath's `user@host:path`). */
export function dockerDisplayPath(
  docker: Pick<SessionDocker, 'containerName' | 'containerWorkdir'> | { container: string; path: string }
): string {
  if ('containerName' in docker) return `${docker.containerName}:${docker.containerWorkdir}`;
  return `${docker.container}:${docker.path}`;
}

/**
 * The host-callback gateway alias is ENGINE-SPECIFIC: Docker exposes the host as
 * `host.docker.internal`, Podman as `host.containers.internal`. Both are added to
 * the host-guard allowlist so a mixed fleet keeps working.
 */
export function hostGatewayAlias(engine: DockerEngine): string {
  return engine === 'podman' ? 'host.containers.internal' : 'host.docker.internal';
}

/**
 * Rewrite the server's own `CONCLAVEHUB_API_URL` to a container-reachable one by
 * swapping ONLY the hostname for the engine's host-gateway alias, preserving
 * scheme AND port (hardcoding http://…:<port> breaks
 * every hook). Falls back to `https://<alias>:<default port>` when the input is absent or
 * unparseable.
 */
export function containerApiUrl(processApiUrl: string | undefined, engine: DockerEngine): string {
  const alias = hostGatewayAlias(engine);
  if (!processApiUrl) return `https://${alias}:${DEFAULT_WEB_PORT}`;
  try {
    const url = new URL(processApiUrl);
    url.hostname = alias;
    // origin drops any trailing path/slash and keeps scheme + (non-default) port
    return url.origin;
  } catch {
    return `https://${alias}:${DEFAULT_WEB_PORT}`;
  }
}

/**
 * Stable hash of the drift-relevant `docker create` inputs, stored on the
 * container as the `conclavehub.confighash` label. On launch, a mismatch between the
 * desired hash and the running container's label triggers the recreate-on-drift
 * prompt (host config edits actually take effect).
 */
export function dockerConfigHash(
  docker: Pick<
    SessionDocker,
    | 'engine'
    | 'image'
    | 'containerWorkdir'
    | 'network'
    | 'networkName'
    | 'resources'
    | 'gpus'
    | 'mountCredentials'
    | 'extraCreateArgs'
  >
): string {
  const normalized = JSON.stringify({
    engine: docker.engine,
    image: docker.image,
    containerWorkdir: docker.containerWorkdir,
    network: docker.network,
    networkName: docker.networkName ?? null,
    resources: docker.resources ?? null,
    gpus: docker.gpus ?? null,
    mountCredentials: docker.mountCredentials,
    extraCreateArgs: docker.extraCreateArgs ?? null,
  });
  return createHash('sha256').update(normalized).digest('hex').slice(0, 12);
}

/**
 * Build the flattened per-session Docker metadata from a host profile + a case,
 * resolving every default (mirror of toSessionRemote). The `configHash` is
 * computed last over the resolved values.
 */
export function toSessionDocker(host: DockerHost, dockerCase: DockerCase): SessionDocker {
  const engine: DockerEngine = host.engine ?? 'docker';
  const containerWorkdir = dockerCase.containerWorkdir ?? dockerCase.hostWorkspacePath;
  const base: Omit<SessionDocker, 'configHash'> = {
    hostId: host.id,
    label: host.label,
    engine,
    image: host.image || DEFAULT_AGENT_IMAGE,
    containerName: dockerCase.container ?? dockerContainerName(dockerCase.name),
    hostWorkspacePath: dockerCase.hostWorkspacePath,
    containerWorkdir,
    network: host.network ?? 'bridge',
    networkName: host.networkName,
    resources: host.resources ?? DEFAULT_DOCKER_RESOURCES,
    gpus: host.gpus,
    mountCredentials: host.mountCredentials ?? true,
    hooksEnabled: host.hooksEnabled ?? true,
    resumeOnStart: host.resumeOnStart ?? true,
    daemonHost: host.daemonHost,
    context: host.context,
    commands: host.commands,
    extraCreateArgs: host.extraCreateArgs,
    extraExecArgs: host.extraExecArgs,
  };
  // `owned` is deliberately applied AFTER the hash: dockerConfigHash() picks an
  // explicit field list, so ownership can never shift an existing case's hash and
  // mass-trip the drift gate.
  const session: SessionDocker = { ...base, configHash: dockerConfigHash(base) };
  if (dockerCase.owned === false) session.owned = false;
  return session;
}

/**
 * Which existing case, if any, blocks adopting `container` at `containerWorkdir`.
 *
 * One container may back SEVERAL adopted cases, each pointing at a different
 * directory inside it — that is the whole reason to adopt the same container
 * twice, and it is safe because the in-container tmux session is named per
 * SESSION (`dockerTmuxSessionName`, `conclavehub-dkr-<id8>`) and not per case, so a
 * session teardown kills exactly one session and its siblings on the shared
 * in-container tmux server are untouched. Nothing else reaches an adopted
 * container's lifecycle either: stop/remove throw at the builder, recreate
 * refuses `owned === false`, and the orphan reaper filters on the
 * `conclavehub.managed=1` label that only ConclaveHub-created containers carry.
 *
 * So the conflicts that remain are NOT about the tmux server:
 *  - `owned-case`  the container backs a case ConclaveHub CREATED, whose lifecycle
 *                  it owns; a recreate or delete there would destroy the
 *                  adopted case's container out from under it.
 *  - `other-owner` already adopted by a different user. Adoption hands out a
 *                  shell inside someone else's container, so it stays scoped.
 *  - `duplicate`   same container AND same directory: the second case would
 *                  behave identically to the first, so name the first instead
 *                  of silently creating a twin. A DIFFERENT directory is the
 *                  supported case and returns null.
 */
export type AdoptContainerConflict =
  | { kind: 'owned-case'; caseName: string }
  | { kind: 'other-owner'; caseName: string }
  | { kind: 'duplicate'; caseName: string }
  | null;

export function classifyAdoptContainerConflict(params: {
  container: string;
  /** Directory inside the container this adoption targets (already defaulted). */
  containerWorkdir: string;
  existing: ReadonlyArray<
    Pick<DockerCase, 'name' | 'container' | 'containerWorkdir' | 'hostWorkspacePath' | 'owned' | 'owner'>
  >;
  /** Owner visibility test (canAccessOwned bound to the caller). */
  canAccess: (owner?: string) => boolean;
}): AdoptContainerConflict {
  const { container, containerWorkdir, existing, canAccess } = params;
  const sharing = existing.filter((item) => (item.container ?? dockerContainerName(item.name)) === container);
  if (sharing.length === 0) return null;

  // `owned` is optional and an ABSENT flag means owned (legacy cases predate the
  // field), so this must test `!== false` rather than truthiness.
  const owned = sharing.find((item) => item.owned !== false);
  if (owned) return { kind: 'owned-case', caseName: owned.name };

  const foreign = sharing.find((item) => !canAccess(item.owner));
  if (foreign) return { kind: 'other-owner', caseName: foreign.name };

  const twin = sharing.find((item) => (item.containerWorkdir ?? item.hostWorkspacePath) === containerWorkdir);
  if (twin) return { kind: 'duplicate', caseName: twin.name };

  return null;
}

/**
 * An ADOPTED container is one the user built and runs themselves. ConclaveHub may
 * only exec into it; it must never create, start, stop, restart or remove it.
 * Every lifecycle branch routes through this one predicate so a new call site
 * cannot silently opt out.
 */
export function isAdoptedContainer(docker: Pick<SessionDocker, 'owned'>): boolean {
  return docker.owned === false;
}
