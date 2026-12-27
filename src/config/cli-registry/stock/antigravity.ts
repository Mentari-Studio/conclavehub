/**
 * @fileoverview Registry entry of Antigravity.
 */
import { type CliEntry } from '../types.js';
import { agentDefaults, AGENTS_DIR_SKILL, HOME_DIRS } from './shared.js';

export const ANTIGRAVITY: CliEntry = {
  id: 'antigravity' as CliEntry['id'],
  label: 'Antigravity',
  shortBadge: 'AG',
  accent: '#22d3ee',
  enabled: true,
  stock: true,
  order: 40,
  kind: 'agent',
  discovery: {
    // Binary is `agy`, NOT `antigravity` — the mode-name/binary-name split that made
    // probeDockerCliVersion wrong before this registry existed.
    binaries: ['agy'],
    searchDirs: [HOME_DIRS.local, '~/.antigravity/bin', HOME_DIRS.usrLocal, HOME_DIRS.homeBin],
    version: { arg: '--version', regex: '(\\d+\\.\\d+\\.\\d+)' },
    install: {
      command: {
        linux: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
        darwin: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
      },
      docsUrl: 'https://antigravity.google/cli',
    },
  },
  launch: {
    params: {
      dangerouslySkipPermissions: { type: 'bool' },
      model: { type: 'token', pattern: 'model' },
      resumeId: { type: 'token', pattern: 'id-dotted' },
      agentHome: { type: 'engine', source: 'agentHomeDir' },
    },
    variants: [
      {
        id: 'default',
        args: [
          { lit: 'agy' },
          // Not in `--help`; measured on 1.6.4: moves `~/.gemini`, the login (system keyring) still works.
          { flag: '--gemini_dir', valueFrom: 'agentHome', quote: 'single', when: { param: 'agentHome', state: 'set' } },
          { flag: '--dangerously-skip-permissions', when: { param: 'dangerouslySkipPermissions', is: true } },
          { flag: '--model', valueFrom: 'model', when: { param: 'model', state: 'set' } },
          { flag: '--conversation', valueFrom: 'resumeId', when: { param: 'resumeId', state: 'set' } },
        ],
      },
    ],
    legacyConfigAliases: { resumeId: 'resumeConversationId' },
    legacyConfigField: 'antigravityConfig',
    resumeAppend: { style: 'flag', flag: '--conversation' },
  },
  env: {
    exports: [{ name: 'COLORTERM', value: 'truecolor' }],
    unset: ['NO_COLOR'],
    tmuxSetenvKeys: [],
    dockerExecEnvNames: [],
    allowedPrefixes: ['ANTIGRAVITY_'],
    allowedKeys: [],
  },
  capabilities: {
    toolLock: true,
    agentStopHook: 'agy-hooks-json',
    agentHome: {
      real: '.gemini',
      own: [
        'GEMINI.md',
        'AGENTS.md',
        'settings.json',
        'skills',
        'extensions',
        'commands',
        'config/GEMINI.md',
        'config/AGENTS.md',
        'config/hooks.json',
        'config/import_manifest.json',
        ...['plugins', 'skills', 'rules', 'agents', 'workflows', 'sidecars'].map((d) => `config/${d}`),
        ...['knowledge', 'mcp', 'plugin_data', 'plugin_cli_shims', 'daemon', 'persistent_terminals', 'presence'].map(
          (d) => `antigravity-cli/${d}`
        ),
        'antigravity-cli/cli-server.json',
        'antigravity-cli/cli.log',
      ],
      dirs: ['antigravity-cli/conversations', 'antigravity-cli/brain'],
      files: [
        {
          path: 'config/mcp_config.json',
          format: 'json',
          keep: [],
          servers: 'antigravity-json',
          withConclaveHub: true,
        },
        {
          path: 'antigravity-cli/settings.json',
          format: 'json',
          keep: [
            'model',
            'modelProvider',
            'permissions',
            'trustedWorkspaces',
            'orchestrator',
            'verbosity',
            'colorScheme',
          ],
          allow: 'mcp(conclavehub/{tool})',
          trust: { key: 'trustedWorkspaces', as: 'list' },
        },
      ],
    },
    ...agentDefaults(),
    transcript: 'agy-jsonl',
    ...AGENTS_DIR_SKILL,
    altScreen: 'strip-mux-only',
    echo: { policy: 'buffer', anchor: { kind: 'cursor' } },
    // Measured on a live `agy` 1.3.3 pane (capture-pane every second through a prose turn
    // and a shell-call turn, plus the raw PTY stream, 2026-10-11). A running turn animates
    // `⣯  Generating...` (the label also reads `Working...` and `Loading...`) one row above
    // the composer, and the footer's left end reads `esc to cancel`; at rest the footer
    // reads `? for shortcuts` and nothing else on screen matches. A shell call replaces the
    // composer with a `Run this command?` list, the spinner stops, and the pane goes
    // silent. Nothing arms the idle check while the list is up (the footer hint is drawn only
    // at rest), so a pending approval reads as working until it is answered. That differs from
    // gemini, whose `▀` bar comes back on every spinner repaint.
    // ⚠️ The frames are the 8-dot braille set (`⣯ ⡿ ⣻ ⣾ ⣷ ⣟ ⢿ ⣽`), none of which is in
    // SPINNER_PATTERN's Claude set, and this entry used to declare nothing, so no frame
    // ever marked an antigravity tab working and it never showed the activity spinner.
    // The composer's `>` is no arming mark: the submitted prompt is echoed as `> <text>`
    // too. The footer hint is drawn only at rest, and the turn's last repaint carries it.
    // The schema caps a glyph at 8 characters, so this is the head of `? for shortcuts`. It also
    // keeps the submit verifier inert (no row starts with it and holds prompt text).
    // The working line is anchored to the start of a row, like gemini's braille branch: the
    // idle probe tests it against the whole pane, and an answer that QUOTES the spinner row
    // (an agent explaining this entry) would otherwise hold the tab busy while it is on screen.
    // Every `agy` capture draws the spinner at column 0.
    workDetect: {
      promptGlyph: '? for sh',
      workingLine: String.raw`(?:^|\n)[⠀-⣿]  [A-Z][A-Za-z ]{2,30}(?:\.\.\.|…)`,
      blockedLine: String.raw`(?:^|\n) {0,4}(?:Run this command\?|Allow [^\n]{1,60}\?|Do you want to [^\n]{1,60}\?)[\s\S]{0,400}\n {0,4}(?:[›❯>] )?(?:1\. |Yes|Allow|Approve)`,
      blockedLines: 20,
    },
    // Like codex: an ABSENT config already defaults safe (no bypass flag), so only a
    // SENT config needs the flag forced off — nothing is materialized.
    privilegedParams: [{ param: 'dangerouslySkipPermissions', clampTo: false }],
    // No relocation var: `agy` 1.1.12 resolves `~/.gemini/config` from $HOME only.
    mcpConfig: { path: '.gemini/config/mcp_config.json', format: 'antigravity-json' },
    // agy 1.1.x has no per-launch MCP flag (`--settings` rejects mcpServers): register in its user config.
    // `allow`: agy 1.5.20 asks before every MCP tool call; its "always allow (persist)" answer writes
    // `mcp(<server>/<tool>)` into this file's permissions.allow (measured on the member PC).
    agentMcpRegister: {
      add: ['mcp', 'add', '{server}', '--', '{serverArgv}'],
      remove: ['mcp', 'remove', '{server}'],
      allow: { path: '.gemini/antigravity-cli/settings.json', entry: 'mcp({server}/{tool})' },
    },
    // No known CLI/env/config mechanism — Antigravity's own docs describe a GUI-only
    // custom-endpoint setting and explicitly say it "cannot currently" become the core
    // reasoning model. Toolbar entry stays disabled for this mode.
    customModelInjection: { kind: 'unsupported' },
  },
  overlays: {
    // No credStore of its own: agy nests its whole state under ~/.gemini/antigravity-cli/,
    // which gemini's seedWhole entry already covers.
  },
};
