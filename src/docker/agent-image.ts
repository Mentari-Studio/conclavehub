/**
 * @fileoverview Builds the image agents run in.
 */
import { STOCK_CLIS } from '../config/cli-registry/stock.js';
import { join } from 'node:path';
import { PACKAGE_ROOT } from '../package-root.js';
import { existsSync } from 'node:fs';
import { type SessionDocker } from '../types.js';
import { spawn } from 'node:child_process';
import { IS_TEST_MODE } from '../docker-hosts.js';
import { checkDockerImagePresent, dockerEngineArgv } from './probes.js';
import { DEFAULT_AGENT_IMAGE } from './naming.js';

/**
 * PURE argv for building the agent base image locally (the programmatic mirror of
 * scripts/build-agent-image.mjs): `build -f <dockerfile> -t <image> [--no-cache]
 * <contextDir>`. Kept pure + unit-testable; the caller prepends the engine binary.
 */
export function agentImageBuildArgs(
  dockerfile: string,
  image: string,
  contextDir: string,
  noCache = false,
  buildArgs: Array<[string, string]> = []
): string[] {
  return [
    'build',
    '-f',
    dockerfile,
    '-t',
    image,
    ...(noCache ? ['--no-cache'] : []),
    ...buildArgs.flatMap(([name, value]) => ['--build-arg', `${name}=${value}`]),
    contextDir,
  ];
}

/** Tokens allowed in an npm package name reaching a Dockerfile build arg unquoted. */
const SAFE_PACKAGE = /^[@A-Za-z0-9][@A-Za-z0-9/._-]*$/;

/**
 * npm packages the agent image installs in its shared layer, from the STOCK catalogue.
 *
 * ⚠️ Stock, deliberately, NOT the merged registry. A user's `~/.conclavehub/clis.json` must not
 * change what lands inside an image tagged `conclavehub/agent:base`, or two machines holding that
 * same tag hold different images and every cache-hit decision downstream is a lie.
 *
 * ⚠️ An entry carrying `discovery.install.agentImageLayer` is excluded here — see that field's
 * doc comment in `types.ts` for why some CLIs need their own hand-written Dockerfile layer
 * instead of the shared one, and `test/docker-agent-image-coverage.test.ts` for the guard that
 * an exclusion here still lands in the Dockerfile somewhere.
 *
 * ⚠️ This mirrors `agentImageNpmPackages()` in `scripts/lib/cli-catalog.mjs`, which the CLI
 * build path uses because a `.mjs` cannot import TypeScript. Two producers of one command
 * line drift; `test/agent-image-build-args-parity.test.ts` is what stops them — including the
 * SAFE_PACKAGE regex below, which is duplicated (not imported) in that file for the same
 * reason and must stay byte-identical to it.
 */
export function agentImageNpmPackages(): string[] {
  const packages: string[] = [];
  for (const entry of STOCK_CLIS) {
    if (!entry.enabled || entry.discovery.install.agentImageLayer) continue;
    const pkg = entry.discovery.install.npmPackage;
    if (!pkg) continue;
    // The value is interpolated into a Dockerfile ARG expanded UNQUOTED (word splitting is
    // how the list becomes several arguments), so a token with whitespace or shell
    // metacharacters would change what the RUN line means. The source is `stock.ts`, so the
    // practical risk is nil, but this is the in-app auto-build path and the only one of the
    // two producers where that had gone unchecked.
    if (!SAFE_PACKAGE.test(pkg)) {
      throw new Error(`Refusing unsafe npm package name for "${String(entry.id)}": ${JSON.stringify(pkg)}`);
    }
    packages.push(pkg);
  }
  return packages;
}

/**
 * Environment variable → agent.Dockerfile ARG for the optional git-host CLIs (gh, az).
 * ⚠️ Mirrors `GIT_HOST_CLI_BUILD_ARGS` in `scripts/lib/cli-catalog.mjs`; the parity test pins them.
 */
export const GIT_HOST_CLI_BUILD_ARGS: ReadonlyArray<readonly [string, string]> = [
  ['CONCLAVEHUB_AGENT_IMAGE_INSTALL_GH', 'CONCLAVEHUB_INSTALL_GH'],
  ['CONCLAVEHUB_AGENT_IMAGE_INSTALL_AZ', 'CONCLAVEHUB_INSTALL_AZ'],
];

/**
 * Environment variable → Dockerfile ARG for the image's system Git identity.
 * ⚠️ Mirrors `GIT_IDENTITY_BUILD_ARGS` in `scripts/lib/cli-catalog.mjs`; the parity test pins them.
 */
export const GIT_IDENTITY_BUILD_ARGS: ReadonlyArray<readonly [string, string]> = [
  ['CONCLAVEHUB_AGENT_IMAGE_GIT_USER_NAME', 'GIT_USER_NAME'],
  ['CONCLAVEHUB_AGENT_IMAGE_GIT_USER_EMAIL', 'GIT_USER_EMAIL'],
];

/**
 * The `--build-arg` pairs for the optional git-host CLIs. PURE. An unset or empty variable
 * contributes NOTHING, so the Dockerfile's own default (off) applies and the argv is the same
 * as before these existed; anything other than 0/1 is refused rather than guessed at.
 */
export function gitHostCliBuildArgPairs(env: NodeJS.ProcessEnv): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  for (const [envName, argName] of GIT_HOST_CLI_BUILD_ARGS) {
    const value = env[envName];
    if (value === undefined || value === '') continue;
    if (value !== '0' && value !== '1') {
      throw new Error(`${envName} must be 0 or 1, got ${JSON.stringify(value)}`);
    }
    pairs.push([argName, value]);
  }
  return pairs;
}

/**
 * The `--build-arg` pairs for a configured Git identity. An absent pair leaves
 * Git unconfigured, preserving existing deployments; a partial pair is refused.
 * ⚠️ Mirrors `gitIdentityBuildArgPairs()` in `scripts/lib/cli-catalog.mjs`; the parity test pins them.
 */
export function gitIdentityBuildArgPairs(env: NodeJS.ProcessEnv): Array<[string, string]> {
  const pairs = GIT_IDENTITY_BUILD_ARGS.map(([envName, argName]) => [argName, env[envName] ?? ''] as [string, string]);
  const configured = pairs.filter(([, value]) => value !== '');
  if (configured.length === 0) return [];
  if (configured.length !== pairs.length) {
    const names = GIT_IDENTITY_BUILD_ARGS.map(([envName]) => envName).join(' and ');
    throw new Error(`${names} must both be set when configuring Git identity`);
  }
  return pairs;
}

/** The `--build-arg` pairs the agent image takes. PURE given `env`. */
export function agentImageBuildArgPairs(env: NodeJS.ProcessEnv = process.env): Array<[string, string]> {
  return [
    ['CLI_NPM_PACKAGES', agentImageNpmPackages().join(' ')],
    ...gitHostCliBuildArgPairs(env),
    ...gitIdentityBuildArgPairs(env),
  ];
}

export interface EnsureImageResult {
  ok: boolean;
  /** true when this call actually ran a build (vs. the image already existing). */
  built: boolean;
  alreadyPresent: boolean;
  error?: string;
}

/** In-flight builds keyed by `engine:image`, so concurrent callers share ONE build. */
const inFlightImageBuilds = new Map<string, Promise<EnsureImageResult>>();

/**
 * Resolve the repo's Dockerfile + build context.  Returns null when the Dockerfile is absent (npm-global
 * installs don't ship docker/ — Docker cases are a git-clone feature).
 */
function resolveAgentDockerfile(): { dockerfile: string; contextDir: string } | null {
  const dockerfile = join(PACKAGE_ROOT, 'docker', 'agent.Dockerfile');
  return existsSync(dockerfile) ? { dockerfile, contextDir: PACKAGE_ROOT } : null;
}

/**
 * Ensure the agent base image exists, BUILDING it locally on first use so a missing
 * image is never a hard blocker (decision: "build locally on first use",
 * docs/docker-cases-plan.md). Idempotent, concurrency-safe (one build per
 * engine:image shared by concurrent callers), and a no-op under VITEST. Only the
 * DEFAULT image is auto-built — we can never build a user's custom ref, and the
 * `--pull=never` invariant forbids pulling. `onProgress` receives build output
 * lines for SSE surfacing.
 */
export async function ensureAgentBaseImage(
  docker: Pick<SessionDocker, 'engine' | 'context' | 'daemonHost'>,
  image: string,
  opts: { onProgress?: (line: string) => void; noCache?: boolean } = {}
): Promise<EnsureImageResult> {
  if (IS_TEST_MODE) return { ok: true, built: false, alreadyPresent: true };
  if (await checkDockerImagePresent(docker, image)) {
    return { ok: true, built: false, alreadyPresent: true };
  }
  if (image !== DEFAULT_AGENT_IMAGE) {
    return {
      ok: false,
      built: false,
      alreadyPresent: false,
      error: `image ${image} is not present and only ${DEFAULT_AGENT_IMAGE} is auto-built. Build or pull ${image} yourself.`,
    };
  }
  const key = `${docker.engine}:${image}`;
  const existing = inFlightImageBuilds.get(key);
  if (existing) return existing;
  const build = buildAgentImage(docker, image, opts).finally(() => inFlightImageBuilds.delete(key));
  inFlightImageBuilds.set(key, build);
  return build;
}

function buildAgentImage(
  docker: Pick<SessionDocker, 'engine' | 'context' | 'daemonHost'>,
  image: string,
  opts: { onProgress?: (line: string) => void; noCache?: boolean }
): Promise<EnsureImageResult> {
  const resolved = resolveAgentDockerfile();
  if (!resolved) {
    return Promise.resolve({
      ok: false,
      built: false,
      alreadyPresent: false,
      error: `docker/agent.Dockerfile not found in this install; clone the repo or build ${image} manually`,
    });
  }
  let buildArgPairs: Array<[string, string]>;
  try {
    buildArgPairs = agentImageBuildArgPairs();
  } catch (err) {
    // A malformed CONCLAVEHUB_AGENT_IMAGE_* value: report it like any other build failure.
    return Promise.resolve({ ok: false, built: false, alreadyPresent: false, error: String((err as Error).message) });
  }
  const argv = dockerEngineArgv(docker);
  const args = [
    ...argv.slice(1),
    ...agentImageBuildArgs(resolved.dockerfile, image, resolved.contextDir, opts.noCache, buildArgPairs),
  ];
  return new Promise<EnsureImageResult>((resolve) => {
    // async spawn (NEVER spawnSync) so a multi-minute build never wedges the event loop.
    const child = spawn(argv[0], args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const forward = (buf: Buffer) => {
      for (const line of buf.toString('utf-8').split('\n')) {
        const trimmed = line.trimEnd();
        if (trimmed) opts.onProgress?.(trimmed);
      }
    };
    child.stdout?.on('data', forward);
    child.stderr?.on('data', forward);
    child.on('error', (err) => {
      resolve({
        ok: false,
        built: false,
        alreadyPresent: false,
        error: `could not spawn ${argv[0]} build: ${err.message}`,
      });
    });
    child.on('exit', (code) => {
      if (code === 0) resolve({ ok: true, built: true, alreadyPresent: false });
      else resolve({ ok: false, built: false, alreadyPresent: false, error: `${argv[0]} build failed (exit ${code})` });
    });
  });
}
