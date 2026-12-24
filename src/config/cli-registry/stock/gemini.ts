/**
 * @fileoverview Registry entry of Gemini.
 */
import { type CliEntry } from '../types.js';
import { agentDefaults, AGENTS_DIR_SKILL, HOME_DIRS } from './shared.js';

export const GEMINI: CliEntry = {
  id: 'gemini' as CliEntry['id'],
  label: 'Gemini',
  shortBadge: 'GM',
  // The tab badge / run-mode-dot colour, not the run-button border (see the note above CLAUDE).
  accent: '#8ab4f8',
  // Disabled by default: Gemini Code Assist individual OAuth is deprecated; use Antigravity (agy) or Google Gemini API.
  enabled: false,
  stock: true,
  order: 30,
  kind: 'agent',
  discovery: {
    binaries: ['gemini'],
    searchDirs: [
      '~/.gemini/bin',
      HOME_DIRS.local,
      HOME_DIRS.usrLocal,
      HOME_DIRS.bunBin,
      HOME_DIRS.npmGlobal,
      HOME_DIRS.homeBin,
    ],
    version: { arg: '--version', regex: '(\\d+\\.\\d+\\.\\d+)' },
    install: {
      command: { linux: 'npm install -g @google/gemini-cli', darwin: 'npm install -g @google/gemini-cli' },
      npmPackage: '@google/gemini-cli',
      docsUrl: 'https://github.com/google-gemini/gemini-cli',
    },
  },
  launch: {
    params: {
      approvalMode: { type: 'enum', values: ['default', 'auto_edit', 'yolo', 'plan'], default: 'yolo' },
      model: { type: 'token', pattern: 'model' },
      resumeId: { type: 'token', pattern: 'id-dotted' },
    },
    variants: [
      {
        id: 'default',
        args: [
          { lit: 'gemini' },
          { flag: '--skip-trust' },
          { flag: '--approval-mode', valueFrom: 'approvalMode' },
          { flag: '--model', valueFrom: 'model', when: { param: 'model', state: 'set' } },
          { flag: '--resume', valueFrom: 'resumeId', when: { param: 'resumeId', state: 'set' } },
        ],
      },
    ],
    legacyConfigAliases: { resumeId: 'resumeSession' },
    legacyConfigField: 'geminiConfig',
    resumeAppend: { style: 'flag', flag: '--resume' },
  },
  env: {
    exports: [
      { name: 'COLORTERM', value: 'truecolor' },
      { name: 'GEMINI_CLI_SYSTEM_SETTINGS_PATH', value: { engine: 'agentMcpConfigFile' } },
    ],
    unset: ['NO_COLOR'],
    tmuxSetenvKeys: [
      'GEMINI_API_KEY',
      'GEMINI_MODEL',
      'GOOGLE_API_KEY',
      'GOOGLE_CLOUD_PROJECT',
      'GOOGLE_CLOUD_LOCATION',
      'GOOGLE_APPLICATION_CREDENTIALS',
      'GOOGLE_GENAI_USE_VERTEXAI',
    ],
    dockerExecEnvNames: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    allowedPrefixes: ['GEMINI_', 'GOOGLE_'],
    allowedKeys: [],
  },
  capabilities: {
    ...agentDefaults(),
    ...AGENTS_DIR_SKILL,
    altScreen: 'strip-full',
    echo: { policy: 'buffer', anchor: { kind: 'cursor' } },
    // Measured on a live Gemini CLI 0.63.0 pane (capture-pane every 300 ms through real
    // turns with a shell call at 40, 120 and 200 columns, YOLO and default approval mode,
    // plus the raw PTY stream, 2026-10-09). The TUI repaints its whole bottom region on
    // every frame, composer included, and the composer sits between a `▄` bar and a `▀`
    // bar; the submitted prompt is echoed between the same bars. So the `▀` bar arms the
    // idle confirmation (every repaint and tmux's reattach repaint carry it), and it is the
    // glyph rather than the composer's prompt character, which follows the approval mode
    // (`*` in YOLO) and whose `>` also starts the echoed prompt. While a turn runs a line
    // `⠦ Thinking... (esc to cancel, 6s)` animates about every 80 ms (largest gap mid-turn:
    // 214 ms); the label can be any loading phrase, so the working line is the
    // `(esc to cancel, <n>` suffix, or a spinner frame opening a line where a long phrase
    // pushed that suffix onto the next one. At rest nothing on screen matches either. A tool
    // confirmation (default mode) replaces the composer and stops the spinner, and the pane
    // goes silent, so it reads as idle (waiting on the user).
    // ⚠️ Without this entry a gemini session latched `busy` after its first turn: the braille
    // spinner trips SPINNER_PATTERN, and gemini never draws Claude's `❯`, the fallback that
    // would have armed the idle check. A line starting with `▀` is a bar, never prompt text,
    // so the submit verifier stands down.
    workDetect: {
      promptGlyph: '▀',
      workingLine: String.raw`\(esc to cancel, \d|(?:^|\n) ?[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] `,
    },
    // gemini's builder defaults an ABSENT approvalMode to 'yolo', so the clamp must
    // MATERIALIZE a config (not just touch an already-sent one) or a non-granted owner who
    // sends no geminiConfig at all would still get yolo for free.
    privilegedParams: [{ param: 'approvalMode', clampTo: 'auto_edit', materializeWhenAbsent: true }],
    // gemini-cli's `homedir()` returns `GEMINI_CLI_HOME` when set (packages/core/src/utils/paths.ts).
    mcpConfig: {
      path: '.gemini/settings.json',
      format: 'gemini-json',
      relocation: { envVar: 'GEMINI_CLI_HOME', path: '.gemini/settings.json' },
    },
    // Web-researched, unverified — needs a restart to pick up (CLI reads these at process
    // start). Confirm the exact model-override env var name against the installed
    // gemini-cli version before shipping.
    customModelInjection: {
      kind: 'env',
      baseUrlVar: 'GOOGLE_GEMINI_BASE_URL',
      apiKeyVar: 'GEMINI_API_KEY',
      modelVars: ['GEMINI_MODEL'],
    },
    // All three already match the GEMINI_/GOOGLE_ allowedPrefixes above, so they were
    // ALREADY reachable via plain envOverrides before this feature existed — a non-granted
    // multi-user owner redirecting a gemini session's endpoint/credentials is a
    // pre-existing gap this feature's analysis surfaced, not one it opens.
    privilegedEnvKeys: ['GOOGLE_GEMINI_BASE_URL', 'GEMINI_API_KEY', 'GEMINI_MODEL'],
  },
  overlays: {
    credStore: { rel: '.gemini', seedWhole: true }, // also covers antigravity — see its own entry
  },
};
