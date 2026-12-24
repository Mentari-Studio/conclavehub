/**
 * @fileoverview Registry entry of Omp.
 */
import { type CliEntry } from '../types.js';
import { agentDefaults, AGENTS_DIR_SKILL, HOME_DIRS } from './shared.js';

// OMP (`omp`, omp.sh). The plainest entry in the catalog after opencode: no permission
// flags at all — omp reads its model routing, approval mode and user hooks from
// `~/.omp/agent`, so the CLI's own config governs and there is deliberately nothing
// bypass-shaped to clamp. The one thing ConclaveHub adds is a project hook module that
// reports approval dialogs (`approvalHookFile` below). Its only privileged surface is a
// pair of ENV keys (see privilegedEnvKeys below).
export const OMP: CliEntry = {
  id: 'omp' as CliEntry['id'],
  label: 'OMP',
  shortBadge: 'OM',
  accent: '#818cf8',
  enabled: true,
  stock: true,
  order: 90,
  kind: 'agent',
  discovery: {
    binaries: ['omp'],
    // `~/.local/bin` leads: omp.sh's installer targets it with no `--dir` override
    // (verified against a real `--no-cache` docker build); `~/.omp/bin` is a defensive
    // fallback only.
    searchDirs: [
      HOME_DIRS.local,
      '~/.omp/bin',
      HOME_DIRS.usrLocal,
      HOME_DIRS.bunBin,
      HOME_DIRS.npmGlobal,
      HOME_DIRS.homeBin,
    ],
    // A real `omp --version` prints `omp/<semver>`. `omp` is another short generic name, so
    // the `omp/` prefix is what distinguishes the coding agent from anything else of that
    // name — same defence as pi and grok, one notch stricter because the prefix is checked.
    version: { arg: '--version', regex: '(?:^|\\s)omp/(\\d+\\.\\d+\\.\\d+)', requireVersionMatch: true },
    install: {
      command: {
        linux: 'curl -fsSL https://omp.sh/install | sh',
        darwin: 'brew install can1357/tap/omp',
      },
      docsUrl: 'https://omp.sh',
    },
  },
  launch: {
    params: {
      model: { type: 'token', pattern: 'model' },
      resumeId: { type: 'token', pattern: 'id-dotted' },
      continueSession: { type: 'bool' },
    },
    variants: [
      {
        id: 'default',
        args: [
          { lit: 'omp' },
          { flag: '--model', valueFrom: 'model', when: { param: 'model', state: 'set' } },
          // `--resume` and `--continue` conflict; a valid explicit id wins, mirroring the
          // sibling builders (grok/pi/opencode).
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
    legacyConfigField: 'ompConfig',
    resumeAppend: { style: 'flag', flag: '--resume' },
  },
  env: {
    exports: [
      { name: 'COLORTERM', value: 'truecolor' },
      { name: 'CONCLAVEHUB_MCP_CONFIG', value: { engine: 'agentMcpConfigFile' } },
    ],
    unset: ['NO_COLOR'],
    // omp's provider credentials live in `~/.omp` config files, not env vars, so there is
    // nothing for the server to forward into the pane.
    tmuxSetenvKeys: [],
    dockerExecEnvNames: [],
    allowedPrefixes: ['OMP_'],
    allowedKeys: [],
  },
  capabilities: {
    ...agentDefaults(),
    ...AGENTS_DIR_SKILL,
    // omp emits REAL approval events (`tool_approval_requested` / `tool_approval_resolved`),
    // so an omp pane can report a pending dialog first-hand instead of by inference.
    // ConclaveHub installs the hook module named by `approvalHookFile` into
    // `<workspace>/.claude/hooks/pre/` when a session is created (both create paths); it
    // forwards those two events to /api/hook-event as `permission_prompt` /
    // `elicitation_complete`, so the tab alert, the desktop notification and an ALERT-ONLY
    // Approvals Inbox item (answer in the terminal) work.
    // ⚠️ `hooks` stays 'none' (inherited from agentDefaults): that value means Claude's full
    // hook set (`stop`, `idle_prompt`, answerable dialogs, `.claude/settings.local.json`),
    // and omp has none of it. `approvalHookFile` is the separate, narrower capability;
    // `approvalHookAvailableForMode()` is its predicate. Idle stays screen-read via
    // `workDetect` below.
    approvalHookFile: 'conclavehub-approval.ts',
    // Fullscreen alt-screen TUI, same shape as antigravity/grok: only the
    // tmux-attach-time smcup strip, not Ink's full erase-scrollback+DECSET strip.
    altScreen: 'strip-mux-only',
    // ConclaveHub reads omp's own `~/.omp/agent/sessions/**/*.jsonl` host-side, which is what
    // makes an omp conversation survive a full session kill.
    transcript: 'omp-jsonl',
    echo: { policy: 'buffer', anchor: { kind: 'cursor' } },
    // Measured on live omp 18.8.6 and 18.0.11 panes (2026-10-09, a turn held open against
    // an endpoint that never answers): the input row is `╰─ <text>`, redrawn when a turn
    // ends, at launch and on reattach. While a turn runs the status bar's leading `π`
    // becomes a braille spinner plus the elapsed time (` ⠼ 14s > ⬢ model > 📁 ~/dir ▶──`;
    // 18.0.11 pads it with two spaces, past a minute it reads `1m`), and a `⎋ Working…`
    // row appears above it. At rest the bar starts ` π > `.
    // ⚠️ Without this entry an omp session never left `busy` once marked working, like pi:
    // the spinner trips SPINNER_PATTERN and omp never draws Claude's `❯` after setup.
    // The glyph also switches the submit verifier on for omp. A prompt sent mid-turn goes
    // to omp's `Steering` queue and clears the input row, so the verifier stands down.
    workDetect: {
      promptGlyph: '╰─',
      workingLine: '[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] [0-9hms ]+> |⎋ Working',
    },
    // No permission FLAGS (omp's approval mode lives in its own config, `tools.approvalMode`)
    // and no bypass flag, so nothing config-shaped to clamp — the
    // whole privileged surface here is env-shaped.
    privilegedParams: [],
    // Where omp resolves its auth from. No known concrete exfiltration path today (omp
    // forwards no operator-held key into a pane), but a non-granted owner redirecting where
    // a shared multi-tenant deployment resolves auth is not something to allow silently.
    // HOME added for custom-model-injection.ts's omp recipe (see below). Unlike pi,
    // PI_CONFIG_DIR genuinely IS one of the env vars omp reads (per the DeepSeek/OMP
    // note in CLAUDE.md) — but live-testing this feature found it did NOT relocate
    // omp's model config the way expected, while redirecting HOME itself (like pi)
    // worked immediately (verified end-to-end: a real "hello world" reply came back).
    privilegedEnvKeys: ['OMP_AUTH_BROKER_URL', 'OMP_AUTH_BROKER_TOKEN', 'HOME'],
    // Verified end-to-end against a real llama-swap server (live-tested, not just
    // researched — a real "hello world" reply came back). Same HOME-redirect mechanism
    // as pi (see its customModelInjection comment for the full reasoning) — omp hardcodes
    // `~/.omp/agent/models.yml` with no dedicated config-dir override either.
    customModelInjection: {
      kind: 'configDir',
      dirEnvVar: 'HOME',
      fileName: '.omp/agent/models.yml',
      template: 'omp-models-yml',
      // Same as pi: omp's own default model has no credential, so without an explicit
      // `--model custom/<id>` it never reaches the injected provider at all.
      launchModel: 'custom/{modelId}',
    },
  },
  overlays: {
    // `~/.omp/agent` also holds agent.db/history.db/models.db (SQLite caches) and
    // terminal-sessions/blobs/cache (large, regenerable), so only the config files are
    // seeded. UNLIKE pi/grok, `sessions/` is SHARED (RW) rather than host-invisible:
    // ConclaveHub reads it HOST-SIDE for history recovery and `--resume` pinning, the same
    // reason codex's `sessions/` is shared — without it an in-container omp conversation
    // would be invisible to ConclaveHub's own resume logic.
    credStore: {
      rel: '.omp/agent',
      shareDirs: ['sessions'],
      seedFiles: ['config.yml', 'mcp.json', 'models.yml', 'settings.yml'],
    },
  },
};
