/**
 * @fileoverview Registry entry of Opencode.
 */
import { type CliEntry } from '../types.js';
import { agentDefaults, AGENTS_DIR_SKILL, HOME_DIRS } from './shared.js';

export const OPENCODE: CliEntry = {
  id: 'opencode' as CliEntry['id'],
  label: 'OpenCode',
  shortBadge: 'OC',
  accent: '#10b981',
  enabled: true,
  stock: true,
  order: 10,
  kind: 'agent',
  discovery: {
    binaries: ['opencode'],
    searchDirs: [
      '~/.opencode/bin',
      HOME_DIRS.local,
      HOME_DIRS.usrLocal,
      '~/go/bin',
      HOME_DIRS.bunBin,
      HOME_DIRS.npmGlobal,
      HOME_DIRS.homeBin,
    ],
    version: { arg: '--version', regex: '(\\d+\\.\\d+\\.\\d+)' },
    install: {
      command: {
        linux: 'curl -fsSL https://opencode.ai/install | bash',
        darwin: 'curl -fsSL https://opencode.ai/install | bash',
      },
      npmPackage: 'opencode-ai',
      docsUrl: 'https://opencode.ai/docs',
    },
  },
  launch: {
    params: {
      model: { type: 'token', pattern: 'model-pi' },
      resumeId: { type: 'token', pattern: 'id' },
      forkSession: { type: 'bool' },
    },
    variants: [
      {
        id: 'default',
        args: [
          { lit: 'opencode' },
          { flag: '--model', valueFrom: 'model', when: { param: 'model', state: 'set' } },
          { flag: '--session', valueFrom: 'resumeId', when: { param: 'resumeId', state: 'set' } },
          {
            flag: '--fork',
            when: {
              allOf: [
                { param: 'resumeId', state: 'set' },
                { param: 'forkSession', is: true },
              ],
            },
          },
        ],
      },
    ],
    legacyConfigAliases: { resumeId: 'continueSession' },
    legacyConfigField: 'openCodeConfig',
  },
  env: {
    // ConclaveHub: an agent session's extra config file (the conclavehub MCP server); opencode merges
    // OPENCODE_CONFIG with its own configs and with OPENCODE_CONFIG_CONTENT (custom models).
    exports: [{ name: 'OPENCODE_CONFIG', value: { engine: 'agentMcpOpencodeConfigFile' } }],
    unset: ['COLORTERM'],
    tmuxSetenvKeys: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GOOGLE_API_KEY'],
    dockerExecEnvNames: [],
    allowedPrefixes: ['OPENCODE_'],
    allowedKeys: [],
    configContentVar: 'OPENCODE_CONFIG_CONTENT',
  },
  capabilities: {
    toolLock: true,
    // ConclaveHub: the footer hint (`ctrl+p commands`) is painted only once the composer takes input;
    // a typed first prompt sent during the splash was lost (live, 1.19.5). The text is split by
    // colour codes in the stream, so only `ctrl+p` matches.
    composerReadyMark: 'ctrl+p',
    agentStopHook: 'opencode-plugin',
    // `$XDG_CONFIG_HOME` is every program's settings folder, so the rest of it (git, gh, ...) stays linked.
    agentHome: {
      real: '.config',
      envVar: 'XDG_CONFIG_HOME',
      own: [
        'opencode/config.json',
        'opencode/opencode.jsonc',
        'opencode/tui.json',
        'opencode/tui.jsonc',
        'opencode/AGENTS.md',
        ...['agent', 'command', 'mode', 'plugin', 'skill', 'tool'].flatMap((d) => [`opencode/${d}`, `opencode/${d}s`]),
        'opencode/local-plugins',
      ],
      // Without the first one OpenCode also lists `~/.claude/skills` and `~/.agents/skills`; without the second it reads `~/.claude/CLAUDE.md`.
      env: { OPENCODE_DISABLE_EXTERNAL_SKILLS: '1', OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: '1' },
      files: [
        {
          path: 'opencode/opencode.json',
          alt: ['opencode/opencode.jsonc', 'opencode/config.json'],
          format: 'json',
          keep: ['provider', 'model', 'small_model', 'enabled_providers', 'disabled_providers', 'permission', 'share'],
          set: { autoupdate: false },
        },
      ],
    },
    // ConclaveHub review: one headless call (a local model through a Custom Model Endpoint, budget mode).
    review: { oneShot: ['run', '{prompt}'], modelArgs: ['-m', '{model}'] },
    ...agentDefaults(),
    transcript: 'opencode-sqlite',
    ...AGENTS_DIR_SKILL,
    altScreen: 'strip-mux-and-mouse',
    echo: { policy: 'buffer', anchor: { kind: 'cursor' }, predictProfile: undefined },
    // Scrolls its own transcript on SGR wheel reports (1.19.5; 1.18.31 ignored them) and on
    // PageUp/PageDown (`messages_page_up/down`), and its TUI runs on the alternate screen (1.18.31: tmux
    // `alternate_on=1`, `history_size=0`), so a pane keeps no local history and the
    // wheel is turned into page keys or it does nothing at all (#555).
    transcriptPageKeys: true,
    // Measured on a live opencode 1.3.0 pane (capture-pane every 250-300 ms through real
    // turns at 40, 60, 120 and 200 columns, plus the raw PTY stream, 2026-10-09). Every
    // composer row starts with a `┃` bar, and the submitted prompt lands in the transcript
    // with the same bar, so a turn's first repaint arms the idle confirmation and tmux's
    // reattach repaint does the same for a restored pane. While a turn runs the footer row
    // starts with an 8-cell knight-rider spinner, `⬝■■■■■■⬝  esc interrupt`, redrawn about
    // every 40 ms (never a 2.5 s gap mid-turn, so silence cannot end one early); at rest the
    // row holds only the key hints and nothing on screen draws a `⬝`/`■` run, the wide
    // layout's sidebar included. The working line is the spinner run, not the label: tmux
    // ships `esc` and `interrupt` as separate words joined by cursor moves, and below about
    // 45 columns the footer wraps the label itself. A pending permission prompt replaces
    // the composer and stops the spinner, so it reads as idle (waiting on the user).
    // ⚠️ Without this entry an opencode session latched `busy` after any turn that ran a
    // tool: the braille spinner on a running tool row trips SPINNER_PATTERN, and opencode
    // never draws Claude's `❯`, the fallback that would have armed the idle check. The
    // last `┃` row on screen is the composer's agent/model row (or the permission box's
    // closing bar), never the prompt text, so the submit verifier stands down.
    workDetect: {
      promptGlyph: '┃',
      workingLine: '[⬝■]{8}',
    },
    // The composer's agent row, measured on live opencode 1.3.0 panes (home screen and in
    // session, at 40, 60, 120 and 200 columns, 2026-10-09): `┃  Build  Big Pickle OpenCode
    // Zen`, directly above the box's bottom edge `╹▀▀▀`. opencode renders it as the agent,
    // then the model's name, then the provider's name (then `· <variant>` when the model
    // has one), and only colour tells model from provider, so the field is all of it: what
    // opencode itself shows, owner's choice. A double space ends it, which is where the
    // 200-column layout's sidebar shares the row. The lookahead takes the LAST such row in
    // the window, so nothing the agent prints higher up can stand in for it; below the
    // composer there is only opencode's own chrome (key hints, a tip, the cwd/version
    // row), which is why the window can be 8 rows: the home screen puts up to 5 of those
    // rows under it. A permission prompt or shell mode hides the row, and the last model
    // is kept. `No provider ` is opencode's placeholder before a provider is connected.
    modelDetect: {
      screenLine: String.raw`┃ {2}[^\s·]+ {2}(?!No provider )([^ \n](?:[^ \n]| (?! ))*)(?: {2}.*)?\n *╹(?![\s\S]*\n *╹)`,
      screenLines: 8,
    },
    // opencode's global config dir is xdg-basedir's `$XDG_CONFIG_HOME/opencode`.
    mcpConfig: {
      path: '.config/opencode/opencode.json',
      altPath: '.config/opencode/opencode.jsonc',
      format: 'opencode-json',
      relocation: { envVar: 'XDG_CONFIG_HOME', path: 'opencode/opencode.json' },
    },
    // Verified by hand against a real llama.cpp server. Reuses the SAME env var opencode's
    // own `env.configContentVar` already declares — the builder in custom-model-injection.ts
    // must merge into whatever opencode config ConclaveHub would otherwise send, not clobber it.
    customModelInjection: { kind: 'configContentEnv', envVar: 'OPENCODE_CONFIG_CONTENT', template: 'opencode-json' },
    // OPENCODE_CONFIG_CONTENT already matches the OPENCODE_ allowedPrefix above, so it was
    // ALREADY reachable via plain envOverrides before this feature existed — it replaces
    // opencode's whole config, provider api keys included, so a non-granted multi-user owner
    // sending it is a pre-existing credential-redirection gap, not one this feature opens.
    privilegedEnvKeys: ['OPENCODE_CONFIG_CONTENT'],
  },
  overlays: {
    credStore: { rel: '.config/opencode', seedWhole: true },
  },
};
