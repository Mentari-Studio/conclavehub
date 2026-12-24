/**
 * @fileoverview Docker cases: storage, pure command-arg builders, and daemon probes.
 *
 * Docker mode is a LOCATION OVERLAY on cases (not a 6th SessionMode), the direct
 * analog of the remote-SSH feature in `remote-hosts.ts`. Instead of a local tmux
 * pane running `ssh host` into a durable remote tmux server, a local tmux pane
 * runs `docker exec -it` into a durable IN-CONTAINER tmux server. The container is
 * scoped to the CASE (`conclavehub-case-<name>`), so multiple sessions can `docker
 * exec` into the same long-lived container.
 *
 * This module mirrors `remote-hosts.ts`:
 *  - JSON storage for hosts (`docker-hosts.json`) and cases (`docker-cases.json`)
 *  - `toSessionDocker()` (mirror of `toSessionRemote`)
 *  - `buildDockerBaseArgs()` / `buildDockerCreateArgs()` (mirror of `buildSshConnectionArgs`)
 *  - `checkDockerAvailable()` / `checkDockerTmuxAvailable()` (mirror of `checkRemoteTmuxAvailable`)
 *
 * The launch/kill command orchestration (`buildDockerLaunchCommand`,
 * `buildDockerKillCommand`, `dockerTmuxSessionName`) lives in `tmux-manager.ts`,
 * mirroring where `buildRemoteLaunchCommand` lives.
 *
 * @module docker-hosts
 */
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';

export {
  DEFAULT_AGENT_IMAGE,
  CONTAINER_HOME,
  dockerAdoptProbeModes,
  DEFAULT_DOCKER_RESOURCES,
  dockerContainerName,
  defaultDockerCommandForMode,
  dockerDisplayPath,
  hostGatewayAlias,
  containerApiUrl,
  dockerConfigHash,
  toSessionDocker,
  classifyAdoptContainerConflict,
  isAdoptedContainer,
} from './docker/naming.js';
export {
  readDockerHosts,
  writeDockerHosts,
  readDockerCases,
  readDockerCasesOrThrow,
  writeDockerCases,
  persistDockerCaseClaudeSessionId,
} from './docker/case-store.js';
export {
  type DockerMount,
  resolveDockerDaemonMountSource,
  type DockerCreateContext,
  buildDockerBaseArgs,
  buildDockerCreateArgs,
} from './docker/create-command.js';
export {
  agentImageBuildArgs,
  agentImageNpmPackages,
  GIT_HOST_CLI_BUILD_ARGS,
  GIT_IDENTITY_BUILD_ARGS,
  gitHostCliBuildArgPairs,
  gitIdentityBuildArgPairs,
  agentImageBuildArgPairs,
  ensureAgentBaseImage,
} from './docker/agent-image.js';
export {
  CLAUDE_JSON_SEED,
  buildSeamlessClaudeConfig,
  resolveClaudeJsonSeedMount,
  type DockerSeedCopy,
  resolveDockerClaudeArtifacts,
  resolveDockerCredentialArtifacts,
} from './docker/credentials.js';
export {
  dockerEngineArgv,
  checkDockerConfigDrift,
  removeDockerContainer,
  checkDockerAvailable,
  checkDockerImagePresent,
  checkDockerTmuxAvailable,
  type AdoptedContainerProbe,
  type DockerContainerInfo,
  listDockerContainers,
  probeAdoptableContainer,
  type DockerBrowseResult,
  browseInContainer,
  detectDockerBridgeGateway,
  reapOrphanedDockerContainers,
  probeDockerCliVersion,
} from './docker/probes.js';

export const execFileAsync = promisify(execFile);

/** Under vitest, all real `docker` invocations no-op (mirror of tmux-manager's IS_TEST_MODE). */
export const IS_TEST_MODE = !!process.env.VITEST;
