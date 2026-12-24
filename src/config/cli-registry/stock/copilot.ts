/**
 * @fileoverview Registry entry of Copilot.
 */
import { type CliEntry } from '../types.js';
import { agentDefaults, HOME_DIRS } from './shared.js';

// GitHub Copilot CLI (`copilot`, github/copilot-cli, npm @github/copilot). Measured on a live
// 1.0.94 pane inside tmux (capture-pane through real turns, a shell tool call and /model,
// 2026-10-09). It is an ALTERNATE-SCREEN TUI with mouse tracking on (tmux `alternate_on=1`,
// `mouse_any_flag=1`, `history_size=0`), so like opencode its mouse DECSETs are stripped
// (`altScreen: 'strip-mux-and-mouse'` below): a drag selects locally and the wheel is forwarded.
// Keystrokes sent with `tmux send-keys` reach its composer and a shell tool call completes
// inside tmux, which github/copilot-cli#4180 (a driven PTY ignoring input) and #4223 (a shell
// command never reported done under tmux) say they do not on 1.0.70 to 1.0.74: neither
// reproduces on 1.0.94, and the register of `version` below is what would show a regression.
export const COPILOT: CliEntry = {
  id: 'copilot' as CliEntry['id'],
  label: 'GitHub Copilot',
  shortBadge: 'CP',
  accent: '#a371f7',
  enabled: true,
  stock: true,
  order: 100,
  kind: 'agent',
  discovery: {
    binaries: ['copilot'],
    searchDirs: [HOME_DIRS.local, HOME_DIRS.usrLocal, HOME_DIRS.bunBin, HOME_DIRS.npmGlobal, HOME_DIRS.homeBin],
    // `copilot --version` prints `GitHub Copilot CLI 1.0.94.`; anchoring on the product name
    // keeps an unrelated `copilot` binary on PATH from passing the probe.
    version: { arg: '--version', regex: 'GitHub Copilot CLI (\\d+\\.\\d+\\.\\d+)', requireVersionMatch: true },
    install: {
      command: { linux: 'npm install -g @github/copilot', darwin: 'npm install -g @github/copilot' },
      npmPackage: '@github/copilot',
      docsUrl: 'https://github.com/github/copilot-cli',
    },
  },
  // `--yolo` (allow every tool, path and URL) is opt-in through `allowAll`, which the Run button
  // sends like the other agent CLIs' bypass switches; an absent config spawns a bare `copilot`
  // in its own Manual Approval mode. `--model` and `--resume=<id>` are Copilot's own flags
  // (`copilot --help`, 1.0.94). `--resume` takes an id, id prefix or session NAME and its value
  // is optional, so the token must be a single plain word that cannot start with `-`: a value
  // like `--yolo` would otherwise be parsed as its own flag and get around the `allowAll` clamp.
  launch: {
    params: {
      allowAll: { type: 'bool' },
      // `model-plain`, not `model`: the leading alphanumeric keeps a flag-shaped value out.
      model: { type: 'token', pattern: 'model-plain' },
      // `path-segment`, not `id-dotted`: the leading alphanumeric keeps a flag-shaped value out.
      resumeId: { type: 'token', pattern: 'path-segment' },
      continueSession: { type: 'bool' },
      // The tab's name, so the CLI's own session list reads the same as the tab.
      sessionName: { type: 'engine', source: 'sessionName' },
      // ConclaveHub: the agent tools (meeting, chat, tasks), and only those pre-approved for this run.
      agentMcp: { type: 'engine', source: 'agentMcpCopilotConfigArg' },
    },
    variants: [
      {
        id: 'default',
        args: [
          { lit: 'copilot' },
          { flag: '--yolo', when: { param: 'allowAll', is: true } },
          {
            flag: '--additional-mcp-config',
            valueFrom: 'agentMcp',
            quote: 'single',
            when: { param: 'agentMcp', state: 'set' },
          },
          { lit: '--allow-tool=conclavehub', when: { param: 'agentMcp', state: 'set' } },
          // `--name` is refused next to `--resume` and `--continue` (copilot 1.0.95: "cannot be used
          // with"), and a resumed session keeps the name it was created with.
          {
            flag: '--name',
            valueFrom: 'sessionName',
            quote: 'double',
            when: {
              allOf: [
                { param: 'sessionName', state: 'set' },
                { param: 'resumeId', state: 'unset' },
                { not: { param: 'continueSession', is: true } },
              ],
            },
          },
          { flag: '--model', valueFrom: 'model', when: { param: 'model', state: 'set' } },
          { flag: '--resume', valueFrom: 'resumeId', when: { param: 'resumeId', state: 'set' } },
          {
            lit: '--continue',
            when: {
              allOf: [
                { param: 'continueSession', is: true },
                { param: 'resumeId', state: 'unset' },
              ],
            },
          },
        ],
      },
    ],
    legacyConfigAliases: { resumeId: 'resumeSessionId' },
    legacyConfigField: 'copilotConfig',
    resumeAppend: { style: 'flag', flag: '--resume' },
  },
  env: {
    exports: [{ name: 'COLORTERM', value: 'truecolor' }],
    unset: ['NO_COLOR'],
    // Sign-in is the CLI's own (`copilot login`, kept under ~/.copilot). A headless host sets
    // COPILOT_GITHUB_TOKEN, which the COPILOT_ prefix already admits. GH_TOKEN / GITHUB_TOKEN are
    // deliberately NOT allowlisted: the env allowlist is one global list with no mode context, so
    // admitting them would make them settable on every session (see allowedEnvPrefixes()).
    tmuxSetenvKeys: [],
    dockerExecEnvNames: [],
    allowedPrefixes: ['COPILOT_'],
    allowedKeys: [],
  },
  capabilities: {
    ...agentDefaults(),
    transcript: 'copilot-jsonl',
    // A full-screen TUI that turns mouse tracking on itself (measured on 1.0.94: alt screen,
    // mouse reporting on). Kept, xterm reports a plain drag to the TUI instead of selecting, so
    // Auto Copy and "mark text, copy on select" silently do nothing; stripped, a drag is a local
    // selection and clicks still reach the CLI through the browser's hand-encoded tap
    // (`cliMouseTracking`). Same shape and reason as opencode. The wheel keeps working because
    // `_shouldForwardWheelToApp` forwards it as SGR reports while the CLI is tracking.
    altScreen: 'strip-mux-and-mouse',
    // Forwards the wheel as SGR reports while the CLI is tracking the mouse, at any version:
    // `always` is what keeps `_shouldForwardWheelToApp` (terminal-ui.js) from checking one.
    wheelForward: { mode: 'always' },
    // Pages its own transcript on PageUp/PageDown (1.0.95, measured in tmux: three PageUp moved
    // lines 109-140 to 010-042 and PageDown returned). This is the fallback when the
    // wheel-forward flag is stale after a server restart, so the wheel and a swipe never go dead.
    transcriptPageKeys: true,
    echo: { policy: 'buffer', anchor: { kind: 'cursor' } },
    // What `conclavehub agent spawn` waits for. The composer's footer hint, NOT the `❯` glyph: the
    // folder-trust dialog draws `❯ 1. Yes` for its selected row, so the glyph would call a worker
    // ready while it is still asking for trust (measured on 1.0.95: the dialog's footer reads
    // `↑/↓ to navigate`, the composer's `/ commands · ? help`).
    composerReadyMark: '/ commands · ? help',
    // The composer row is a `❯` between two rules, and the submitted prompt is echoed as
    // ` ❯ <text>  <time>` above it. While a turn runs the footer's left end reads
    // `◉ Working esc edit prompt` (the dot alternates `◉` and `◎`); at rest it reads
    // `← open sidebar · Interactive · Manual Approval · / commands · ? help · tab next tab`.
    // A tool call that is waiting for approval replaces the composer and the footer's
    // `Working` goes with it, so it reads as idle (waiting on the user), like gemini.
    workDetect: {
      promptGlyph: '❯',
      workingLine: String.raw`[◉◎] Working\b`,
    },
    // The model is the right-hand field of the last row, both at rest and mid-turn
    // (`... tab next tab        Claude Sonnet 5.5`, `◎ Working esc edit prompt     GPT-6 Luna`).
    // Anchored on the footer's own words so a model-looking string in the transcript cannot match.
    modelDetect: {
      screenLine: String.raw`(?:tab next tab|\? help|esc edit prompt|github-mcp-server) {3,}([A-Za-z0-9][\w.:/@ -]{1,60}?) *(?:\n|$)`,
      screenLines: 2,
    },
    // `copilot mcp add` writes `~/.copilot/mcp-config.json`; COPILOT_HOME replaces ~/.copilot
    // (checked: `COPILOT_HOME=<dir> copilot mcp list` reads <dir>).
    mcpConfig: {
      path: '.copilot/mcp-config.json',
      format: 'copilot-json',
      relocation: { envVar: 'COPILOT_HOME', path: 'mcp-config.json' },
    },
    // Every one of these matches the COPILOT_ allowedPrefix, so a non-granted multi-user owner
    // must not be able to set it through envOverrides. Read from the 1.0.98 bundle (copilot reads
    // far more COPILOT_* variables than `copilot help environment` lists), by what each hands back:
    // - approval: COPILOT_ALLOW_ALL turns every tool on; COPILOT_PLAN_THEN_AUTOPILOT switches a
    //   plan into autopilot; COPILOT_ASSISTED_APPROVAL; COPILOT_HOME restates the permission config.
    // - code at boot or without an approval row: COPILOT_CLI_DIST_DIR runs `<dir>/index.js` in place
    //   of the CLI, the package caches pick which CLI build runs, COPILOT_EDITOR,
    //   COPILOT_PROVIDER_API_KEY_COMMAND and COPILOT_AHP_HOST_BIN are run as commands, skills and
    //   provider configs are loaded from the named paths, and the hook switches widen what hooks run.
    // - credential redirects: the Copilot and GitHub API bases receive the CLI's sign-in token, which
    //   in multi-user mode is the operator's (every user shares the OS account and ~/.copilot), and
    //   the BYOK provider family aims a ConclaveHub custom endpoint elsewhere.
    // The prefix stays because COPILOT_GITHUB_TOKEN and the harmless knobs live in it; a variable a
    // later release adds is NOT covered until it is listed here.
    privilegedEnvKeys: [
      'COPILOT_HOME',
      'COPILOT_ALLOW_ALL',
      'COPILOT_PLAN_THEN_AUTOPILOT',
      'COPILOT_ASSISTED_APPROVAL',
      'COPILOT_CLI_DIST_DIR',
      'COPILOT_CLI_RESOLVED_DIST_DIR',
      'COPILOT_PKG_CACHE_HOME',
      'COPILOT_CACHE_HOME',
      'COPILOT_EDITOR',
      'COPILOT_AHP_HOST_BIN',
      'COPILOT_DEBUG_VOICE_ENGINE_SCRIPT',
      'COPILOT_SKILLS_DIRS',
      'COPILOT_PROVIDERS_CONFIG',
      'COPILOT_HOOK_ALLOW_HTTP_AUTH_HOOKS',
      'COPILOT_HOOK_ALLOW_LOCALHOST',
      'COPILOT_E2E_TEST_HOOKS',
      'COPILOT_API_URL',
      'COPILOT_DEBUG_GITHUB_API_URL',
      'COPILOT_GH_HOST',
      'COPILOT_MC_BASE_URL',
      'COPILOT_AHP_URL',
      'COPILOT_DEBUG_ENTRA_BROKER_URL',
      'COPILOT_CAFE_METRICS_URL',
      'COPILOT_PROVIDER_BASE_URL',
      'COPILOT_PROVIDER_API_KEY',
      'COPILOT_PROVIDER_API_KEY_COMMAND',
      'COPILOT_PROVIDER_BEARER_TOKEN',
      'COPILOT_PROVIDER_HEADERS',
      'COPILOT_PROVIDER_TYPE',
      'COPILOT_PROVIDER_WIRE_MODEL',
      'COPILOT_PROVIDER_MODEL_ID',
      'COPILOT_PROVIDER_GHES_HOST',
      'COPILOT_PROVIDER_GHES_TOKEN',
      'COPILOT_MODEL',
    ],
    // Grok/codex-shaped clamp: a bare spawn is already Manual Approval, so the multi-user clamp
    // only forces an EXPLICITLY-SENT `--yolo` back off; nothing is materialized when absent.
    privilegedParams: [{ param: 'allowAll', clampTo: false }],
    // BYOK (`copilot help environment`, 1.0.95): COPILOT_PROVIDER_BASE_URL switches the CLI to a
    // custom provider and drops the GitHub sign-in requirement; COPILOT_PROVIDER_TYPE defaults to
    // "openai", which is what a ConclaveHub custom endpoint is (llama.cpp, vLLM, Ollama).
    // COPILOT_MODEL names the model and COPILOT_PROVIDER_MODEL_ID / _WIRE_MODEL default to it.
    // The OpenAI-style route is `<base>/v1/chat/completions`, so the base gets the `/v1`
    // suffix via appendV1Suffix below. All four already match the COPILOT_ prefix allowlist, so
    // they are privileged env keys below: a non-granted multi-user owner must not be able to
    // redirect the session's endpoint or credentials through plain envOverrides.
    customModelInjection: {
      kind: 'env',
      baseUrlVar: 'COPILOT_PROVIDER_BASE_URL',
      apiKeyVar: 'COPILOT_PROVIDER_API_KEY',
      modelVars: ['COPILOT_MODEL'],
      appendV1Suffix: true,
    },
  },
  overlays: {
    // No credStore: Docker seeding is CRED_STORES in docker-hosts.ts, which has no `.copilot` row,
    // and the sign-in token sits in plain text in config.json on a host without a keyring, so it
    // is not copied into a container by default. Sign in inside the container instead.
  },
};
