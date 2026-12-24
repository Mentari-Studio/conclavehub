/**
 * @fileoverview Asks Docker what is there: engine, images, containers and their tools.
 */
import { type DockerEngine, type SessionDocker, type SessionMode } from '../types.js';
import { getCli } from '../config/cli-registry/registry.js';
import { execFileAsync, IS_TEST_MODE } from '../docker-hosts.js';
import { containerBinaryFor, dockerContainerName, isAdoptedContainer } from './naming.js';
import { shellescape } from './create-command.js';
import { readDockerCases } from './case-store.js';

// ========== Daemon probes (IO; no-op under VITEST) ==========

/**
 * UNESCAPED argv prefix for execFile-based probes. The shellescaped
 * buildDockerBaseArgs variant is for interpolation into the `bash -c` launch
 * string; argv arrays must NOT carry literal quotes (mirror of docker-export's
 * dockerArgv).
 */
export function dockerEngineArgv(docker: Pick<SessionDocker, 'engine' | 'context' | 'daemonHost'>): string[] {
  const argv: string[] = [docker.engine === 'podman' ? 'podman' : 'docker'];
  if (docker.context) argv.push('--context', docker.context);
  if (docker.daemonHost) argv.push('-H', docker.daemonHost);
  return argv;
}

export interface DockerDriftStatus {
  /** Container exists (daemon reachable AND a container with this name is present). */
  exists: boolean;
  running: boolean;
  /** The desired configHash no longer matches the container's conclavehub.confighash label. */
  drifted: boolean;
  currentHash?: string;
}

/**
 * Drift check (docs/docker-cases-plan.md §4): compare the DESIRED configHash
 * against the existing container's `conclavehub.confighash` label so docker-host
 * config edits actually take effect instead of being silently ignored by the
 * idempotent inspect-or-create launch chain. `exists:false` (no container /
 * daemon down) means there is nothing to drift. No-op under VITEST.
 */
export async function checkDockerConfigDrift(
  docker: Pick<SessionDocker, 'engine' | 'context' | 'daemonHost' | 'containerName' | 'configHash' | 'owned'>
): Promise<DockerDriftStatus> {
  if (IS_TEST_MODE) return { exists: false, running: false, drifted: false };
  // An ADOPTED container carries no `conclavehub.confighash` label — it was never
  // created from our config — so every comparison would report drift and the
  // launch gate would demand a recreate we are not allowed to perform. Ownership
  // of its configuration belongs to the user; report "no drift" and never offer
  // to rebuild it.
  if (isAdoptedContainer(docker)) return { exists: true, running: false, drifted: false };
  const argv = dockerEngineArgv(docker);
  try {
    const { stdout } = await execFileAsync(
      argv[0],
      [
        ...argv.slice(1),
        'inspect',
        '-f',
        '{{.State.Running}}\t{{index .Config.Labels "conclavehub.confighash"}}',
        docker.containerName,
      ],
      { timeout: DOCKER_PROBE_TIMEOUT_MS }
    );
    const [running = '', hash = ''] = stdout.trim().split('\t');
    return { exists: true, running: running === 'true', drifted: hash !== docker.configHash, currentHash: hash };
  } catch {
    return { exists: false, running: false, drifted: false };
  }
}

/**
 * `docker rm -f` the case container (the recreate-on-drift confirm action; the
 * launch chain recreates it with the new config on next start). Workspace +
 * transcripts ride bind mounts and survive; the conversation resumes via the
 * case's lastClaudeSessionId. No-op under VITEST.
 */
export async function removeDockerContainer(
  docker: Pick<SessionDocker, 'engine' | 'context' | 'daemonHost' | 'containerName' | 'owned'>
): Promise<void> {
  // Fail CLOSED at the lowest layer: an adopted container is the user's, and no
  // caller — recreate-on-drift, case delete, a future teardown — may remove it.
  if (isAdoptedContainer(docker)) {
    throw new Error(
      `Refusing to remove adopted container "${docker.containerName}": ConclaveHub does not own its lifecycle.`
    );
  }
  if (IS_TEST_MODE) return;
  const argv = dockerEngineArgv(docker);
  await execFileAsync(argv[0], [...argv.slice(1), 'rm', '-f', docker.containerName], { timeout: 30_000 });
}

export interface DockerAvailability {
  ok: boolean;
  engine: DockerEngine;
  rootless: boolean;
  isDesktop: boolean;
  cgroupV2: boolean;
  /** Best-effort: are --memory/--cpus/--pids-limit actually enforced on this engine? */
  capsEnforced: boolean;
  error?: string;
}

const DOCKER_PROBE_TIMEOUT_MS = 15_000;

interface DockerInfoJson {
  ServerVersion?: string;
  CgroupVersion?: string;
  SecurityOptions?: string[];
  OperatingSystem?: string;
  OSType?: string;
  Name?: string;
}

async function runDockerInfo(engine: DockerEngine): Promise<DockerInfoJson | null> {
  try {
    const { stdout } = await execFileAsync(engine, ['info', '--format', '{{json .}}'], {
      timeout: DOCKER_PROBE_TIMEOUT_MS,
    });
    return JSON.parse(stdout) as DockerInfoJson;
  } catch {
    return null;
  }
}

function classifyDockerInfo(engine: DockerEngine, info: DockerInfoJson): DockerAvailability {
  const security = info.SecurityOptions ?? [];
  const rootless = security.some((opt) => opt.includes('rootless'));
  const cgroupV2 = info.CgroupVersion === '2';
  const os = `${info.OperatingSystem ?? ''}`.toLowerCase();
  const isDesktop = os.includes('docker desktop') || os.includes('desktop');
  // Under rootless, resource caps are only reliably enforced with cgroup v2 +
  // systemd delegation. We can't detect delegation from `docker info`, so we
  // treat rootless+cgroupv2 as "likely enforced" and rootless+cgroupv1 as not.
  const capsEnforced = !rootless || cgroupV2;
  return { ok: true, engine, rootless, isDesktop, cgroupV2, capsEnforced };
}

/**
 * Probe the container engine: server up, cgroup version, rootless, Desktop, and
 * whether resource caps are enforceable. Auto-detects docker then podman when no
 * engine is given. No-op canned value under VITEST.
 */
export async function checkDockerAvailable(engine?: DockerEngine): Promise<DockerAvailability> {
  if (IS_TEST_MODE) {
    return {
      ok: true,
      engine: engine ?? 'docker',
      rootless: false,
      isDesktop: false,
      cgroupV2: true,
      capsEnforced: true,
    };
  }
  const candidates: DockerEngine[] = engine ? [engine] : ['docker', 'podman'];
  for (const candidate of candidates) {
    const info = await runDockerInfo(candidate);
    if (info) return classifyDockerInfo(candidate, info);
  }
  return {
    ok: false,
    engine: engine ?? 'docker',
    rootless: false,
    isDesktop: false,
    cgroupV2: false,
    capsEnforced: false,
    error: 'Docker/Podman not available. Install docker (or podman) and ensure the daemon is running.',
  };
}

/** Is the base image present on the host's daemon? (never triggers an auto-pull).
 *  Honors context/daemonHost so a remote-daemon host is probed on the RIGHT daemon. */
export async function checkDockerImagePresent(
  docker: Pick<SessionDocker, 'engine' | 'context' | 'daemonHost'>,
  image: string
): Promise<boolean> {
  if (IS_TEST_MODE) return true;
  const argv = dockerEngineArgv(docker);
  try {
    await execFileAsync(argv[0], [...argv.slice(1), 'image', 'inspect', '--format', '{{.Id}}', image], {
      timeout: DOCKER_PROBE_TIMEOUT_MS,
    });
    return true;
  } catch {
    return false;
  }
}

export interface DockerTmuxCheckResult {
  ok: boolean;
  tmuxPath?: string;
  /** Distinguishes "image missing" (build it) from "tmux missing in image" (rebuild it). */
  imageMissing?: boolean;
  error?: string;
}

/**
 * Verify the base image is present AND contains tmux (a HARD prerequisite: the
 * in-container tmux is what makes reconnect durable). Never triggers a pull
 * (`--pull=never`). No-op under VITEST. Mirror of checkRemoteTmuxAvailable.
 */
export async function checkDockerTmuxAvailable(
  docker: Pick<SessionDocker, 'engine' | 'image' | 'context' | 'daemonHost'>
): Promise<DockerTmuxCheckResult> {
  if (IS_TEST_MODE) return { ok: true, tmuxPath: '/usr/bin/tmux' };
  if (!(await checkDockerImagePresent(docker, docker.image))) {
    return {
      ok: false,
      imageMissing: true,
      error: `image ${docker.image} not present (the default image is auto-built on first use; a custom image must be built or pulled first)`,
    };
  }
  const argv = dockerEngineArgv(docker);
  try {
    const { stdout } = await execFileAsync(
      argv[0],
      [...argv.slice(1), 'run', '--rm', '--pull=never', docker.image, 'sh', '-lc', 'command -v tmux'],
      { timeout: DOCKER_PROBE_TIMEOUT_MS }
    );
    const tmuxPath = stdout.trim();
    if (!tmuxPath) {
      return { ok: false, error: `base image ${docker.image} is missing tmux (required for durable sessions)` };
    }
    return { ok: true, tmuxPath };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `could not verify tmux in ${docker.image}: ${msg}` };
  }
}

/** Preflight facts about an ALREADY-RUNNING container the user wants to adopt. */
export interface AdoptedContainerProbe {
  ok: boolean;
  exists: boolean;
  running: boolean;
  /** The container's own image ref (informational — we never enforce ours on it). */
  image?: string;
  /** `command -v tmux` inside the container; required for durable sessions. */
  tmuxPath?: string;
  /** Modes whose CLI resolved inside the container (`command -v <mode>`). */
  availableModes?: SessionMode[];
  /** Whether the requested working directory exists INSIDE the container. */
  workdirExists?: boolean;
  /** Whether the container's exec user is root (uid 0). */
  runsAsRoot?: boolean;
  error?: string;
}

/** One container on the engine, as offered to the adoption picker. */
export interface DockerContainerInfo {
  name: string;
  image: string;
  running: boolean;
  /** Engine's own status string, e.g. "Up 3 hours" / "Exited (0) 2 days ago". */
  status: string;
}

/**
 * List the engine's containers for the adoption picker (mirror of
 * `listRemoteConclaveHubSessions`). Read-only and NEVER throws: an unreachable
 * daemon, a missing engine or zero containers all return `[]`, because this
 * feeds a convenience picker whose input the user can always type by hand.
 *
 * Stopped containers ARE included, sorted after running ones and carrying their
 * status: adoption requires a running container, but hiding a stopped one turns
 * "my container is not in the list" into a dead end with no explanation, while
 * showing `my-box (Exited (0) 2 days ago)` says exactly what to fix.
 */
export async function listDockerContainers(
  docker: Pick<SessionDocker, 'engine' | 'context' | 'daemonHost'>
): Promise<DockerContainerInfo[]> {
  if (IS_TEST_MODE) return [];
  const argv = dockerEngineArgv(docker);
  try {
    const { stdout } = await execFileAsync(
      argv[0],
      [...argv.slice(1), 'ps', '-a', '--format', '{{.Names}}\t{{.Image}}\t{{.State}}\t{{.Status}}'],
      { timeout: DOCKER_PROBE_TIMEOUT_MS }
    );
    const rows = stdout
      .split('\n')
      .map((line) => line.split('\t'))
      .filter((parts) => parts.length >= 4 && parts[0])
      .map(([name, image, state, status]) => ({
        name,
        image: image || '',
        running: state === 'running',
        status: status || '',
      }));
    // Running first, then by name, so the containers a user can actually adopt
    // are the ones at the top of the list.
    return rows.sort((a, b) => Number(b.running) - Number(a.running) || a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

/**
 * Preflight an EXISTING container for adoption. Read-only by construction: it
 * runs `inspect` plus one `exec` of `command -v`, and never creates, starts or
 * modifies anything. Refusing here is what keeps the failure at link time — a
 * clear message — instead of at session launch, where the only alternatives
 * would be a dead pane or starting a container we do not own.
 *
 * `--pull=never` is irrelevant here: adoption never touches images. The image
 * ref is reported only so the UI can show what the user is attaching to.
 */
export async function probeAdoptableContainer(
  docker: Pick<SessionDocker, 'engine' | 'context' | 'daemonHost' | 'containerName'>,
  modes: SessionMode[] = [],
  containerWorkdir?: string
): Promise<AdoptedContainerProbe> {
  if (IS_TEST_MODE) {
    return {
      ok: true,
      exists: true,
      running: true,
      tmuxPath: '/usr/bin/tmux',
      availableModes: modes,
      workdirExists: true,
    };
  }
  const argv = dockerEngineArgv(docker);
  let running = false;
  let image: string | undefined;
  try {
    const { stdout } = await execFileAsync(
      argv[0],
      [...argv.slice(1), 'inspect', '-f', '{{.State.Running}}\t{{.Config.Image}}', docker.containerName],
      { timeout: DOCKER_PROBE_TIMEOUT_MS }
    );
    const [state = '', img = ''] = stdout.trim().split('\t');
    running = state === 'true';
    image = img || undefined;
  } catch {
    return {
      ok: false,
      exists: false,
      running: false,
      error: `container "${docker.containerName}" not found (adoption never creates a container — start it yourself first)`,
    };
  }
  if (!running) {
    return {
      ok: false,
      exists: true,
      running: false,
      image,
      error: `container "${docker.containerName}" exists but is not running (ConclaveHub never starts a container it does not own — start it yourself, then retry)`,
    };
  }
  // One exec resolves tmux plus every requested CLI, so adoption costs a single
  // round trip. Binaries are fixed mode names, never user input.
  // A mode with no binary of its own (`shell`) is dropped: there is nothing to look up,
  // and `command -v ''` would make the whole probe meaningless.
  const wanted = modes.filter((m) => !!containerBinaryFor(m));
  const probes = ['tmux', ...wanted.map((m) => containerBinaryFor(m) as string)];
  // `; exit 0` is load-bearing: the script's status is its LAST command's, so a
  // missing final CLI made the whole `sh -lc` exit 1 and the probe reported
  // "could not exec into the container" for a container that was perfectly fine.
  // Absence of a CLI is data here, not failure — only a real exec error is.
  const steps = probes.map((bin) => `command -v ${bin} >/dev/null 2>&1 && echo ${bin}`);
  // The workdir is checked INSIDE the container, and that is a fact independent
  // of hostWorkspacePath: an owned container gets the host dir bind-mounted at the
  // same absolute path at create time, but adoption mounts nothing, so the two
  // paths only coincide if the user mounted it there themselves. `docker exec
  // --workdir <missing>` fails with an OCI chdir error the pane surfaces as a bare
  // "execvp failed", so it is resolved here into an actionable message.
  if (containerWorkdir) steps.push(`[ -d ${shellescape(containerWorkdir)} ] && echo __workdir__`);
  // Claude Code REFUSES --dangerously-skip-permissions as root. Our own base
  // image runs a non-root user so an owned container never hits it; an adopted
  // container's user belongs to its owner and is frequently root.
  steps.push(`[ "$(id -u)" = 0 ] && echo __root__`);
  const script = `${steps.join('; ')}; exit 0`;
  try {
    const { stdout } = await execFileAsync(
      argv[0],
      [...argv.slice(1), 'exec', docker.containerName, 'sh', '-lc', script],
      { timeout: DOCKER_PROBE_TIMEOUT_MS }
    );
    const found = new Set(
      stdout
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
    );
    if (!found.has('tmux')) {
      return {
        ok: false,
        exists: true,
        running: true,
        image,
        error: `container "${docker.containerName}" has no tmux (required for durable sessions; install it inside the container)`,
      };
    }
    const workdirExists = containerWorkdir ? found.has('__workdir__') : undefined;
    if (containerWorkdir && !workdirExists) {
      return {
        ok: false,
        exists: true,
        running: true,
        image,
        workdirExists: false,
        error: `"${containerWorkdir}" does not exist inside container "${docker.containerName}". Adoption mounts nothing, so the container workdir must already exist there — set it to a path inside the container (it need not match the host workspace path).`,
      };
    }
    return {
      ok: true,
      exists: true,
      running: true,
      image,
      tmuxPath: 'tmux',
      availableModes: modes.filter((m) => {
        const bin = containerBinaryFor(m);
        return bin ? found.has(bin) : true; // `shell` needs no binary
      }),
      workdirExists,
      runsAsRoot: found.has('__root__'),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, exists: true, running: true, image, error: `could not exec into the container: ${msg}` };
  }
}

/** One directory listing from INSIDE a container, shaped like the host picker's. */
export interface DockerBrowseResult {
  path: string;
  parent: string | null;
  entries: Array<{ name: string; path: string; type: 'directory' | 'file' }>;
  error?: string;
}

/**
 * List a directory INSIDE a container, for the adoption form's container-workdir
 * picker. The host filesystem picker cannot serve this: the path lives in the
 * container, and for an adopted container nothing is mounted at a matching host
 * location, so the user would otherwise be typing a path blind.
 *
 * Read-only: one `ls` through `docker exec`, no writes, no lifecycle. The path
 * is shell-escaped like every other value this module interpolates, and output
 * is parsed as NUL-free lines with a leading type marker so a filename with
 * spaces survives.
 */
export async function browseInContainer(
  docker: Pick<SessionDocker, 'engine' | 'context' | 'daemonHost' | 'containerName'>,
  path: string
): Promise<DockerBrowseResult> {
  const target = path && path.startsWith('/') ? path : '/';
  const parent = target === '/' ? null : target.replace(/\/+$/, '').split('/').slice(0, -1).join('/') || '/';
  if (IS_TEST_MODE) return { path: target, parent, entries: [] };
  const argv = dockerEngineArgv(docker);
  // `-p` marks directories with a trailing slash; `-A` shows dotfiles but not
  // the . and .. entries the picker navigates with its own Up control.
  const script = `cd ${shellescape(target)} 2>/dev/null && ls -Ap 2>/dev/null || echo __ERR__`;
  try {
    const { stdout } = await execFileAsync(
      argv[0],
      [...argv.slice(1), 'exec', docker.containerName, 'sh', '-lc', script],
      { timeout: DOCKER_PROBE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }
    );
    if (stdout.includes('__ERR__')) return { path: target, parent, entries: [], error: 'Not a readable directory' };
    const base = target.endsWith('/') ? target : `${target}/`;
    const entries = stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((name) => {
        const isDir = name.endsWith('/');
        const clean = isDir ? name.slice(0, -1) : name;
        return { name: clean, path: `${base}${clean}`, type: (isDir ? 'directory' : 'file') as 'directory' | 'file' };
      })
      .sort((a, b) => Number(b.type === 'directory') - Number(a.type === 'directory') || a.name.localeCompare(b.name));
    return { path: target, parent, entries };
  } catch (err) {
    return { path: target, parent, entries: [], error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Resolve the host's IP on the default docker bridge (the address a container
 * reaches as `host.docker.internal`), so the server can bind a hooks-only listener
 * there and in-container hooks can call back. Defaults to the conventional
 * 172.17.0.1 when the inspect fails but docker is up; null when docker is absent.
 * No-op canned value under VITEST.
 */
export async function detectDockerBridgeGateway(engine: DockerEngine = 'docker'): Promise<string | null> {
  if (IS_TEST_MODE) return '172.17.0.1';
  const bin = engine === 'podman' ? 'podman' : 'docker';
  try {
    const { stdout } = await execFileAsync(
      bin,
      ['network', 'inspect', 'bridge', '--format', '{{(index .IPAM.Config 0).Gateway}}'],
      { timeout: DOCKER_PROBE_TIMEOUT_MS }
    );
    const ip = stdout.trim();
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) ? ip : '172.17.0.1';
  } catch {
    return null; // docker not available — nothing to bind
  }
}

/**
 * Instance-scoped boot reaper: `docker rm -f` any MANAGED container that belongs
 * to THIS instance (by the `conclavehub.instance` label) but whose case is no longer
 * in `docker-cases.json`. The instance scoping is what stops a beta from reaping
 * prod's containers (the cross-instance hazard). No-op under VITEST. Best-effort.
 */
export async function reapOrphanedDockerContainers(
  configDir: string,
  instance: string,
  engine: DockerEngine = 'docker'
): Promise<string[]> {
  if (IS_TEST_MODE) return [];
  const bin = engine === 'podman' ? 'podman' : 'docker';
  let rows: Array<{ name: string; inst: string }> = [];
  try {
    const { stdout } = await execFileAsync(
      bin,
      [
        'ps',
        '-a',
        '--filter',
        'label=conclavehub.managed=1',
        '--format',
        '{{.Names}}\t{{index .Labels "conclavehub.instance"}}',
      ],
      { timeout: DOCKER_PROBE_TIMEOUT_MS }
    );
    rows = stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [name, inst = ''] = line.split('\t');
        return { name, inst };
      });
  } catch {
    return []; // daemon down / engine absent — nothing to reap
  }
  const cases = await readDockerCases(configDir);
  const expected = new Set(cases.map((c) => c.container ?? dockerContainerName(c.name)));
  // ADOPTED containers are never reapable, and this guard is deliberately
  // independent of the two conditions that already cover them (we never applied
  // the `conclavehub.managed=1` label filtered on above, and they are referenced by a
  // live case so they are in `expected`). An adopted container is the user's
  // property; it must survive even if a future edit narrows either condition.
  const adopted = new Set(
    cases.filter((item) => item.owned === false).map((item) => item.container ?? dockerContainerName(item.name))
  );
  const reaped: string[] = [];
  for (const { name, inst } of rows) {
    if (inst !== instance) continue; // only THIS instance's containers
    if (adopted.has(name)) continue; // never reap a container we do not own
    if (expected.has(name)) continue; // still referenced by a live case
    try {
      await execFileAsync(bin, ['rm', '-f', name], { timeout: DOCKER_PROBE_TIMEOUT_MS });
      reaped.push(name);
    } catch {
      /* best-effort */
    }
  }
  return reaped;
}

/**
 * Read the IN-CONTAINER Claude CLI version (`docker exec <container> claude
 * --version`). Feeds Session.cliVersion for docker sessions (the LOCAL claude
 * would report the wrong version and disable trackpad wheel-forwarding, #154).
 * Returns undefined on any failure. No-op under VITEST.
 */
export async function probeDockerCliVersion(
  docker: Pick<SessionDocker, 'engine' | 'containerName' | 'context' | 'daemonHost'>,
  mode: SessionMode
): Promise<string | undefined> {
  if (IS_TEST_MODE) return undefined;
  // ⚠️ The MODE NAME IS NOT ALWAYS THE BINARY NAME — `antigravity` runs `agy`. This used
  // to pass the mode straight through as the command, which would have probed a binary that
  // does not exist. Claude and codex reach this today (the CLIs with a version gate), and
  // both binaries match their mode, so nothing was actually broken, but the registry is what
  // makes it correct for the next CLI that needs a version.
  const bin = getCli(mode)?.discovery.binaries[0];
  if (!bin) return undefined; // `shell` has no binary of its own
  const argv = dockerEngineArgv(docker);
  try {
    const { stdout } = await execFileAsync(
      argv[0],
      [...argv.slice(1), 'exec', docker.containerName, bin, '--version'],
      {
        timeout: DOCKER_PROBE_TIMEOUT_MS,
      }
    );
    const match = stdout.trim().match(/\d+\.\d+\.\d+/);
    return match ? match[0] : stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}
