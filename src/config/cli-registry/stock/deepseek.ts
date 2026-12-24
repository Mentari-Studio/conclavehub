/**
 * @fileoverview Registry entry of Deepseek.
 */
import { type CliEntry } from '../types.js';
import { agentDefaults, AGENTS_DIR_SKILL, HOME_DIRS } from './shared.js';

// DeepSeek Harness (`dsh`, deepseek-ai/deepseek-harness). The awkward one, and worth
// reading before assuming it looks like its siblings — it breaks four of this catalog's
// normal assumptions at once, which is why the schema carries four extensions for it:
//
//   1. `dsh` is a PROFILE LAUNCHER, not the agent. It boots $DSH_HOME/profiles/<name>, and
//      DeepSeek ships only `web`/`headless`/`base`, none of which can drive a terminal
//      pane — so the terminal front door is ALWAYS third-party and "installed" is not
//      "runnable". Hence `discovery.launcherProfile`.
//   2. Its permission switch is the `DSH_PERMISSION_MODE` ENV VAR, not a flag — the
//      harness has none. Hence `env.configSetenv` (so the ordinary privilegedParams clamp
//      still reaches it) plus `capabilities.privilegedEnvKeys` (so an envOverrides send
//      cannot hand the privilege straight back).
//   3. It is the only non-claude mode with real hook signals, and for it alone that is a
//      per-SESSION question. Hence `hooks: 'supervised'`.
//   4. Its transcript is zstd session files, one frame per write. Hence
//      `transcript: 'deepseek-zstd'`.
//
// The identity probe is the strictest in the catalog for a sharper reason than pi's or
// grok's npm squatters: Debian ships an unrelated `dsh` (dancer's shell, `apt install
// dsh`) that would pass a version probe perfectly happily.
export const DEEPSEEK: CliEntry = {
  id: 'deepseek' as CliEntry['id'],
  label: 'DeepSeek',
  shortBadge: 'DS',
  accent: '#7c93ff',
  enabled: true,
  stock: true,
  order: 80,
  kind: 'agent',
  discovery: {
    binaries: ['dsh'],
    searchDirs: [HOME_DIRS.local, HOME_DIRS.usrLocal, HOME_DIRS.npmGlobal, HOME_DIRS.homeBin],
    // Checked BEFORE the version probe: dancer's shell answers --version happily, so a
    // version match alone would accept it.
    identity: { arg: '--help', regex: 'DeepSeek\\s+Harness' },
    // Keeps the `-rc.2` prerelease tail — dsh ships them, and the `conclavehub doctor` row
    // shares this regex so the two cannot disagree about what version a binary reports.
    version: {
      arg: '--version',
      regex: '(?:^|\\s)v?(\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?)',
      requireVersionMatch: true,
    },
    launcherProfile: 'deepseek-profile',
    launcherTargetParam: 'profile',
    install: {
      command: {
        // pnpm rides along: `dsh plugin` spawns a literal `pnpm` with no npm fallback, so the
        // terminal profile this CLI needs before it can run cannot be installed without it (#352).
        // ⚠️ Only when none is on PATH. `corepack enable` puts a `pnpm` shim in node's own bin
        // directory, which is npm's global bin for nvm and Homebrew, and `npm install -g pnpm`
        // refuses to overwrite it (EEXIST). Asked for in the same command as dsh, that failure
        // took dsh down with it, on exactly the machines that already had a working pnpm.
        linux: 'npm install -g @deepseek-ai/dsh && (command -v pnpm >/dev/null || npm install -g pnpm)',
        darwin: 'npm install -g @deepseek-ai/dsh && (command -v pnpm >/dev/null || npm install -g pnpm)',
      },
      npmPackage: '@deepseek-ai/dsh',
      docsUrl: 'https://github.com/deepseek-ai/deepseek-harness',
      agentImageLayer: {
        kind: 'dedicated',
        reason: 'needs pnpm alongside it (dsh plugin, issue #352) and a dsh-tui profile install',
      },
    },
  },
  launch: {
    params: {
      // A single path segment: interpolated into the shell line AND joined into a
      // filesystem path, so `path-segment` rather than the looser `id-dotted`.
      profile: { type: 'token', pattern: 'path-segment' },
      // Resolved at spawn time from what is actually installed — see launcherProfile.
      defaultProfile: { type: 'engine', source: 'launcherDefaultTarget' },
      resumeId: { type: 'token', pattern: 'id-dotted' },
      resumeSession: { type: 'bool' },
      // Never appears in argv. Declared so `configSetenv` can export it and, more to the
      // point, so `privilegedParams` can clamp it — see capabilities below.
      permissionMode: { type: 'enum', values: ['read-only', 'workspace-write', 'danger-full-access'] },
      // Never appears in argv either; read by the status-bridge setenv profile.
      statusReporting: { type: 'bool' },
    },
    variants: [
      {
        id: 'default',
        args: [
          { lit: 'dsh' },
          { flag: '--profile', valueFrom: 'profile', when: { param: 'profile', state: 'set' } },
          // An invalid profile name resolves to undefined, so `profile` reads as UNSET and
          // this arm takes over — reproducing the hand-written builder's fall back to the
          // resolved default rather than failing the spawn outright.
          {
            flag: '--profile',
            valueFrom: 'defaultProfile',
            when: {
              allOf: [
                { param: 'profile', state: 'unset' },
                { param: 'defaultProfile', state: 'set' },
              ],
            },
          },
          // The launcher forwards everything after its own flags to the profile's app,
          // which is where --resume is understood. An explicit id wins over the
          // most-recent-session form, mirroring the sibling builders.
          { flag: '--resume', valueFrom: 'resumeId', when: { param: 'resumeId', state: 'set' } },
          {
            flag: '--resume',
            when: {
              allOf: [
                { param: 'resumeId', state: 'unset' },
                { param: 'resumeSession', is: true },
              ],
            },
          },
        ],
      },
    ],
    legacyConfigAliases: { resumeId: 'resumeSessionId' },
    legacyConfigField: 'deepSeekConfig',
    resumeAppend: { style: 'flag', flag: '--resume' },
  },
  env: {
    exports: [
      { name: 'COLORTERM', value: 'truecolor' },
      { name: 'CONCLAVEHUB_MCP_CONFIG', value: { engine: 'agentMcpConfigFile' } },
    ],
    unset: ['NO_COLOR'],
    // DEEPSEEK_BASE_URL is forwarded from the SERVER's own env alongside the API key,
    // which is exactly why a non-granted owner may not override it — see privilegedEnvKeys.
    tmuxSetenvKeys: ['DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL', 'DSH_HOME'],
    dockerExecEnvNames: [],
    configSetenv: [{ name: 'DSH_PERMISSION_MODE', fromParam: 'permissionMode' }],
    // Only the vendor namespaces. A dsh settings.yaml can nominate ANY env var as a
    // provider credential (`apiKeyEnv`), so admitting foreign provider keys here would
    // widen one GLOBAL allowlist for every mode at once — the same lesson pi taught.
    allowedPrefixes: ['DSH_', 'DEEPSEEK_'],
    allowedKeys: [],
    setenvProfile: 'deepseek-status-bridge',
  },
  capabilities: {
    ...agentDefaults(),
    ...AGENTS_DIR_SKILL,
    // Definitive rather than inferred: the harness TUI reports idle/working/blocked to a
    // supervisor and ConclaveHub is that supervisor. 'supervised' rather than 'always' because
    // the session can disarm the bridge, and docker/remote cannot reach it at all.
    hooks: 'supervised',
    // dsh's composer glyph, drawn once the harness TUI can take a prompt.
    composerReadyMark: '❯',
    transcript: 'deepseek-zstd',
    altScreen: 'strip-mux-only',
    echo: { policy: 'buffer', anchor: { kind: 'cursor' } },
    // Model is NOT a session field for dsh — it is a profile composition entry.
    model: { source: 'none' },
    // So the screen is where the model is known: dsh-TUI resolves the route itself
    // (profile cordis.yml pin, else the persisted `/model` choice, else its default;
    // lib/types/modelRoute.js) and its status line draws "the route requests actually
    // take", model first (StatusLine.js; `statusBar.model` is on by default and forced
    // on in minimal mode). Measured on dsh-TUI 0.10.0-beta.1: the composer's rounded box
    // and, on the row right under its bottom border, ` qwen3.8-27b · medium · <cwd>`.
    // The border anchors it: nothing the agent writes can sit below the composer, and a
    // suggestion popup there starts with `/` or `+`, never a model id.
    // ⚠ The first field is the model only while the status bar's model field is on (the
    // default). Switched off, the first field is the next one (StatusLine.js): tokens per
    // second (`12 t/s`) and the token count (`1.2k→3.4k`), which the pattern cannot match,
    // then the reasoning effort (` medium · th-config`, measured live), then the session
    // mode, then the cwd's basename. So `rejectWords` lists what those can be, from the
    // dsh 0.1.1-rc.2 / dsh-TUI 0.10.0-beta.1 sources: every effort id (pi-ai's
    // THINKING_LEVELS and the DeepSeek adapter's off/low/high/max), and the shipped mode
    // ids. A mode's drawn label (`plan mode`, `full access`, CJK) never matches one token,
    // and a field equal to the session's folder name is refused by the shared reader.
    // Known gaps, all off by default: a custom mode id drawn raw, a git branch or a
    // one-word session title as the first field; and the non-compact layout, whose
    // left/right justification never ends a field with ` · `, so nothing is read there
    // and the session shows its route config.
    modelDetect: {
      screenLine: String.raw`╰─+╯\n ?([A-Za-z0-9][\w.:/@+-]{0,79})(?= · |\n|$)`,
      screenLines: 3,
      rejectWords: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'default', 'plan', 'full'],
      // With the status bar's model field off (or before it paints), the route the
      // session's profile pins, read the way dsh-TUI resolves it: src/deepseek-route-config.ts.
      configResolver: 'deepseek-route',
    },
    // Only-if-sent, like codex/antigravity/grok: an ABSENT permissionMode means the
    // launcher's own default, `workspace-write`, which already asks. Clamping to
    // `read-only` instead would break the workspace rather than protect it.
    privilegedParams: [{ param: 'permissionMode', clampTo: 'workspace-write' }],
    // The half no other CLI needs. `DSH_*` is an allowlisted envOverrides prefix and
    // applyEnvOverrides() runs LAST, so without this a non-granted owner could send
    // DSH_PERMISSION_MODE on the same request and land after the config clamp.
    // ⚠️ DEEPSEEK_API_KEY deliberately stays OUT of this list (see the docstring on
    // clampEnvOverridesForOwner() in session-routes.ts): _configureCliEnv() forwards the
    // SERVER's own key into every dsh pane, so DEEPSEEK_BASE_URL is the exfiltration
    // vector, not the key itself — a non-granted owner supplying THEIR OWN key removes
    // privilege rather than granting it, and clamping it here was a real regression
    // (test/deepseek-mode.test.ts) fixed before this shipped. CONCLAVEHUB_CUSTOM_MODEL_API_KEY
    // joins it (like codex's entry): the dedicated custom-endpoint key rides the same
    // allowlisted-envOverrides path as the redirect itself.
    privilegedEnvKeys: ['DSH_PERMISSION_MODE', 'DSH_HOME', 'DEEPSEEK_BASE_URL', 'CONCLAVEHUB_CUSTOM_MODEL_API_KEY'],
    // The installed profile supplies the transport; a per-session patch selects its exact model.
    customModelInjection: {
      kind: 'configDir',
      dirEnvVar: 'DSH_HOME',
      fileName: 'cordis.patch.yml',
      template: 'deepseek-patch-json',
      // dsh keeps state in its home that the redirect must NOT swallow: `sessions` is the
      // session-log root (deleting it would take the user's transcripts with it on clear/
      // close), `profiles` are the installed bundles the patch composes over, and
      // `settings.yaml` must keep applying (read through the link only until the session's
      // first settings write: dsh saves by rename, which replaces the link with a local file
      // that goes away with the session). The generated home-level `cordis.patch.yml`
      // deliberately replaces the user's own for the session rather than linking it.
      // `sessions` and `profiles` are directories: dsh creates them itself on a first
      // turn, and a fresh/relocated $DSH_HOME that never ran one would otherwise get a
      // dangling link whose every write fails ENOENT: the consumer creates missing
      // directory targets and skips missing file targets like `settings.yaml`.
      linkFromRealHome: ['profiles', 'sessions', 'settings.yaml'],
      linkFromRealHomeDirs: ['profiles', 'sessions'],
      realHomeFallback: '.dsh',
    },
  },
  overlays: {
    // No credStore: dsh keeps everything under $DSH_HOME (default ~/.dsh), which is
    // forwarded as a plain env var above rather than seeded as a credential directory.
  },
};
