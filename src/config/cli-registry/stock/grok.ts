/**
 * @fileoverview Registry entry of Grok.
 */
import { type CliEntry } from '../types.js';
import { agentDefaults, AGENTS_DIR_SKILL, HOME_DIRS } from './shared.js';

// Grok Build (xAI, `grok`). Transcribed from the hand-written buildGrokCommand into
// registry data; enabled by default, like every other shipped mode.
export const GROK: CliEntry = {
  id: 'grok' as CliEntry['id'],
  label: 'Grok',
  shortBadge: 'GK',
  // Upstream hand-authored a charcoal GRADIENT across 4+ CSS spots (welcome button, tab
  // badge, run-mode dot, mobile skin overrides) rather than one flat colour; our registry's
  // `accent` is a single hex, so this is the closest single value (zinc-300, the run-button
  // border and tab-badge colour). Nothing reads `accent` yet: the frontend keeps its own
  // hand-authored CSS; the field is here so the entry is complete.
  accent: '#d4d4d8',
  enabled: true,
  stock: true,
  order: 70,
  kind: 'agent',
  discovery: {
    binaries: ['grok'],
    searchDirs: ['~/.grok/bin', HOME_DIRS.local, HOME_DIRS.usrLocal, HOME_DIRS.homeBin],
    // `grok` has a known npm squatter (@vibe-kit/grok-cli also installs a `grok` bin), so a
    // bare `which grok` hit is not evidence of the right program — same defence as pi,
    // byte-identical regex.
    version: { arg: '--version', regex: '(?:^|\\s)(\\d+\\.\\d+\\.\\d+)', requireVersionMatch: true },
    install: {
      command: {
        linux: 'curl -fsSL https://x.ai/cli/install.sh | bash',
        darwin: 'curl -fsSL https://x.ai/cli/install.sh | bash',
      },
      // Not on npm — xAI ships a standalone installer/binary, same shape as Antigravity.
      docsUrl: 'https://github.com/xai-org/grok-build',
    },
  },
  launch: {
    params: {
      alwaysApprove: { type: 'bool' },
      model: { type: 'token', pattern: 'model' },
      resumeId: { type: 'token', pattern: 'id-dotted' },
      continueSession: { type: 'bool' },
    },
    variants: [
      {
        id: 'default',
        args: [
          { lit: 'grok' },
          { flag: '--always-approve', when: { param: 'alwaysApprove', is: true } },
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
    legacyConfigField: 'grokConfig',
    resumeAppend: { style: 'flag', flag: '--resume' },
  },
  env: {
    exports: [
      { name: 'COLORTERM', value: 'truecolor' },
      { name: 'CONCLAVEHUB_MCP_CONFIG', value: { engine: 'agentMcpConfigFile' } },
    ],
    unset: ['NO_COLOR'],
    // No tmuxSetenvKeys: XAI_API_KEY (xAI's documented headless auth var) is covered by the
    // XAI_ prefix allowlist below, same "rely on the prefix, not an explicit key list"
    // reasoning as pi's ~34 provider keys.
    tmuxSetenvKeys: [],
    dockerExecEnvNames: [],
    allowedPrefixes: ['GROK_', 'XAI_'],
    allowedKeys: [],
  },
  capabilities: {
    ...agentDefaults(),
    ...AGENTS_DIR_SKILL,
    // Fullscreen alt-screen TUI with mouse support, same strip as antigravity until measured
    // (opencode's mouse strip is #443): only the tmux-attach-time smcup strip, not Ink's full
    // erase-scrollback+DECSET strip.
    altScreen: 'strip-mux-only',
    // Buffer-policy fallthrough default, unmeasured against an authenticated grok composer
    // (the existing hedge, preserved verbatim) — same as gemini/antigravity/pi.
    echo: { policy: 'buffer', anchor: { kind: 'cursor' } },
    // codex/antigravity-shaped clamp: grok's own bare-spawn default (no config sent) is
    // already its safe interactive ask-mode, so the multi-user clamp only needs to force an
    // EXPLICITLY-SENT bypass flag back off — nothing is materialized when config is absent.
    privilegedParams: [{ param: 'alwaysApprove', clampTo: false }],
    // CORRECTED after live-testing against a real grok binary: the original `env` kind
    // (GROK_BASE_URL/GROK_MODEL/XAI_API_KEY) produced "Not signed in" — those env vars
    // are NOT grok's real custom-endpoint mechanism. The real one (verified against
    // xAI's own docs) is a `[model.<name>]` block in a config.toml under GROK_HOME,
    // the same configDir shape as codex/pi/omp. `api_backend = "chat_completions"` is
    // explicitly supported (unlike codex, which dropped it) — grok CAN talk to a plain
    // OpenAI Chat-Completions server directly.
    customModelInjection: {
      kind: 'configDir',
      dirEnvVar: 'GROK_HOME',
      fileName: 'config.toml',
      template: 'grok-toml',
      // The `[model.<name>]` block the grok-toml template writes; `--model <name>` is what
      // selects it (GROK_CUSTOM_MODEL_NAME in custom-model-injection.ts, pinned equal by
      // test/custom-model-injection.test.ts so the two cannot drift).
      launchModel: 'conclavehub-custom',
    },
    // GROK_HOME already matches the GROK_ allowedPrefix above, so it was ALREADY
    // reachable via plain envOverrides before this feature existed — same reasoning
    // as CODEX_HOME: a redirected config dir can restate policy the argv-level
    // `alwaysApprove` clamp above cannot see.
    privilegedEnvKeys: ['GROK_HOME'],
  },
  overlays: {
    // ~/.grok also holds sessions/, memory/, downloads/ (the ~160MB binary), completions/,
    // docs/, bin/ — per-file seeding like pi's credStore, not a whole-dir seedWhole copy.
    credStore: { rel: '.grok', seedFiles: ['auth.json', 'config.toml', 'pager.toml'] },
    // No remote/docker overlay needed: the defaults (exec grok / login-shell `grok`) are
    // already correct, verified against upstream's own pinned test/grok-mode.test.ts.
  },
};
