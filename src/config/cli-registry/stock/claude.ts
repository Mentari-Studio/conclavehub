/**
 * @fileoverview Registry entry of Claude.
 */
import { type CliEntry } from '../types.js';
import { HOME_DIRS } from './shared.js';

// `accent` on every entry below (except SHELL, which the frontend renders no
// distinct color for) is measured from the actual `.btn-toolbar.btn-run.mode-<id>`
// CSS rule's `border-color` on the OG skin (styles.css) — the single cleanest
// representative hex each entry's own multi-stop gradient resolves around.
// Corrected 2026-09-21 after PR #458's review found several were simply wrong
// (e.g. claude was registered as Anthropic's brand orange, `#d97757`, but the
// button renders blue): `docs/cli-registry.md`'s own "transcribed, not
// authoritative, re-measure before wiring one up" warning for this
// DECLARED-FOR-LATER field, taken literally. The one exception is GEMINI, whose
// run-button border (#60a5fa) is the only one that disagrees with its own tab badge
// and run-mode dot (#8ab4f8); it takes the badge colour, so every accent names the
// same hex the frontend uses as that CLI's flat identity. This is a data-accuracy fix only —
// `accent` still has no reader, so nothing rendered changes because of it.
/**
 * Built-in tools a team agent has a ConclaveHub way for (delegate_task, ask_user, skill_view, cron_create, worktrees)
 * or no use for. Their descriptions cost about 12K tokens at every start, and a question asked in the pane is seen by nobody.
 */
const AGENT_UNUSED_BUILTINS =
  'Agent,AskUserQuestion,CronCreate,CronDelete,CronList,EnterPlanMode,EnterWorktree,ExitPlanMode,ExitWorktree,' +
  'Monitor,NotebookEdit,PushNotification,RemoteTrigger,ScheduleWakeup,SendMessage,Skill,Workflow';

/**
 * An agent session gets its own MCP servers only (chosen per agent), never the user's personal ones. Leaving `user` out
 * of the sources drops `~/.claude`'s CLAUDE.md, skills, hooks, plugins and settings; what must stay is in `--settings`
 * (claudeAgentSettings). ConclaveHub's own hooks are in the workspace, so they stay.
 */
const AGENT_ONLY_ARGS: CliEntry['launch']['variants'][number]['args'] = [
  { flag: '--disallowedTools', value: AGENT_UNUSED_BUILTINS, when: { param: 'agentMcp', state: 'set' } },
  { flag: '--strict-mcp-config', when: { param: 'agentMcp', state: 'set' } },
  { flag: '--setting-sources', value: 'project,local', when: { param: 'agentMcp', state: 'set' } },
];

export const CLAUDE: CliEntry = {
  id: 'claude' as CliEntry['id'],
  label: 'Claude Code',
  shortBadge: 'CC',
  accent: '#3b82f6',
  enabled: true,
  stock: true,
  order: 0,
  kind: 'agent',
  discovery: {
    binaries: ['claude'],
    searchDirs: [HOME_DIRS.local, '~/.claude/local', HOME_DIRS.usrLocal, HOME_DIRS.npmGlobal, HOME_DIRS.homeBin],
    version: { arg: '--version', regex: '(\\d+\\.\\d+\\.\\d+)', retryOnTransientFailure: true },
    install: {
      command: {
        linux: 'curl -fsSL https://claude.ai/install.sh | bash',
        darwin: 'curl -fsSL https://claude.ai/install.sh | bash',
        wsl: 'curl -fsSL https://claude.ai/install.sh | bash',
      },
      npmPackage: '@anthropic-ai/claude-code',
      docsUrl: 'https://docs.claude.com/claude-code',
    },
  },
  launch: {
    chain: 'fallback',
    params: {
      claudeMode: {
        type: 'enum',
        values: ['dangerously-skip-permissions', 'auto', 'normal', 'allowedTools'],
        default: 'dangerously-skip-permissions',
      },
      allowedTools: { type: 'token', pattern: 'tool-list' },
      model: { type: 'token', pattern: 'model-claude' },
      resumeId: { type: 'token', pattern: 'uuid' },
      // buildEffortCliArgs carries `ultracode` as a settings JSON blob and every other
      // level as a plain `--effort <level>` flag — two engine values because the two
      // shapes are mutually exclusive and neither is user-typed text (both are produced
      // from the EFFORT_LEVELS allowlist upstream, same as every other engine value).
      effortLevel: { type: 'engine', source: 'effortLevel' },
      effortJson: { type: 'engine', source: 'effortSettingsJson' },
      discordHint: { type: 'engine', source: 'appendSystemPrompt' },
      agentSnapshot: { type: 'engine', source: 'agentSnapshotFile' },
      agentMcp: { type: 'engine', source: 'agentMcpConfigFile' },
      sessionId: { type: 'engine', source: 'sessionId' },
      sessionName: { type: 'engine', source: 'sessionName' },
    },
    variants: [
      {
        id: 'resume',
        when: { param: 'resumeId', state: 'set' },
        args: [
          { lit: 'claude' },
          { flag: '--dangerously-skip-permissions', when: { param: 'claudeMode', is: 'dangerously-skip-permissions' } },
          { flag: '--permission-mode', value: 'auto', when: { param: 'claudeMode', is: 'auto' } },
          {
            flag: '--allowedTools',
            valueFrom: 'allowedTools',
            quote: 'double',
            when: {
              allOf: [
                { param: 'claudeMode', is: 'allowedTools' },
                { param: 'allowedTools', state: 'set' },
              ],
            },
          },
          { flag: '--resume', valueFrom: 'resumeId', quote: 'double' },
          { flag: '--model', valueFrom: 'model', quote: 'double', when: { param: 'model', state: 'set' } },
          { flag: '--effort', valueFrom: 'effortLevel', quote: 'single', when: { param: 'effortLevel', state: 'set' } },
          { flag: '--settings', valueFrom: 'effortJson', quote: 'single', when: { param: 'effortJson', state: 'set' } },
          { flag: '--name', valueFrom: 'sessionName', quote: 'double', when: { capabilityGate: 'nameFlag' } },
          {
            flag: '--append-system-prompt',
            valueFrom: 'discordHint',
            quote: 'single',
            when: { param: 'discordHint', state: 'set' },
          },
          {
            flag: '--append-system-prompt-file',
            valueFrom: 'agentSnapshot',
            quote: 'single',
            when: { param: 'agentSnapshot', state: 'set' },
          },
          ...AGENT_ONLY_ARGS,
          { flag: '--mcp-config', valueFrom: 'agentMcp', quote: 'single', when: { param: 'agentMcp', state: 'set' } },
        ],
      },
      {
        id: 'new',
        args: [
          { lit: 'claude' },
          { flag: '--dangerously-skip-permissions', when: { param: 'claudeMode', is: 'dangerously-skip-permissions' } },
          { flag: '--permission-mode', value: 'auto', when: { param: 'claudeMode', is: 'auto' } },
          {
            flag: '--allowedTools',
            valueFrom: 'allowedTools',
            quote: 'double',
            when: {
              allOf: [
                { param: 'claudeMode', is: 'allowedTools' },
                { param: 'allowedTools', state: 'set' },
              ],
            },
          },
          { flag: '--session-id', valueFrom: 'sessionId', quote: 'double' },
          { flag: '--model', valueFrom: 'model', quote: 'double', when: { param: 'model', state: 'set' } },
          { flag: '--effort', valueFrom: 'effortLevel', quote: 'single', when: { param: 'effortLevel', state: 'set' } },
          { flag: '--settings', valueFrom: 'effortJson', quote: 'single', when: { param: 'effortJson', state: 'set' } },
          { flag: '--name', valueFrom: 'sessionName', quote: 'double', when: { capabilityGate: 'nameFlag' } },
          {
            flag: '--append-system-prompt',
            valueFrom: 'discordHint',
            quote: 'single',
            when: { param: 'discordHint', state: 'set' },
          },
          {
            flag: '--append-system-prompt-file',
            valueFrom: 'agentSnapshot',
            quote: 'single',
            when: { param: 'agentSnapshot', state: 'set' },
          },
          ...AGENT_ONLY_ARGS,
          { flag: '--mcp-config', valueFrom: 'agentMcp', quote: 'single', when: { param: 'agentMcp', state: 'set' } },
        ],
      },
    ],
    // Claude has no `<Mode>Config` object of its own — the bridge synthesizes one from its
    // discrete top-level spawn fields, under their EXISTING field name `resumeSessionId`.
    legacyConfigAliases: { resumeId: 'resumeSessionId' },
  },
  env: {
    // Claude asks for truecolor, like every CLI here except `shell` and `opencode`.
    // tmux hands the pane TERM=screen, which supports-color reads as 16 colors, and
    // Claude then quantizes every RGB color its theme asks for down to that palette.
    // Each dark background lands on ESC[40m, the terminal's own black, so the block
    // Claude draws behind the user's own messages renders invisible. PR #3 unset
    // COLORTERM here against xterm.js#484, which xterm.js had already closed in 2019,
    // and ConclaveHub now ships @xterm/xterm 6 and sets `terminal-overrides *:Tc` itself.
    // The other truecolor CLIs also unset NO_COLOR. Claude does not, so a user who
    // exports NO_COLOR globally keeps the monochrome panes they asked for.
    // CLAUDECODE stays unset, because Claude reads it as a signal that it is running
    // nested inside itself.
    exports: [{ name: 'COLORTERM', value: 'truecolor' }],
    unset: ['CLAUDECODE'],
    tmuxSetenvKeys: [],
    dockerExecEnvNames: [],
    // Deliberately excludes ANTHROPIC_* (base URL / API key / default-model overrides):
    // custom-model-injection.ts's claude recipe uses those names, but they must reach a
    // session ONLY through the admin-configured, SSRF-guarded custom-model route, never
    // through a plain client-supplied envOverrides field. Widening this prefix would let
    // any session-create caller redirect a session's Anthropic traffic and credentials to
    // an arbitrary, unvalidated URL.
    allowedPrefixes: ['CLAUDE_CODE_'],
    allowedKeys: ['CLAUDE_CONFIG_DIR'],
  },
  capabilities: {
    toolLock: true,
    external: false,
    // Claude indents its transcript body two columns and puts its own ●/✻/❯ markers
    // in them, so a copy can drop two and paste flush. Claude and codex are the only
    // entries that declare this, because theirs are the only gutters that have been measured.
    transcriptGutter: 2,
    // The composer's own hint text (`⏵⏵ … (shift+tab to cycle)`), not `❯`, which the
    // trust dialog's selected row also carries. Measured by the agent skill's spawn_worker.
    composerReadyMark: 'shift+tab',
    // ConclaveHub review: a headless COPY of the conversation; hooks off so the fork's own Stop
    // never reaches /api/hook-event as the live pane's; memory/skill tools only.
    review: {
      fork: [
        '-p',
        '--resume',
        '{resumeId}',
        '--fork-session',
        '--settings',
        '{"disableAllHooks":true}',
        '--mcp-config',
        '{mcpConfig}',
        '--strict-mcp-config',
        '--allowedTools',
        'mcp__conclavehub__memory_view,mcp__conclavehub__memory_add,mcp__conclavehub__memory_replace,mcp__conclavehub__memory_remove,mcp__conclavehub__skill_list,mcp__conclavehub__skill_view,mcp__conclavehub__skill_create,mcp__conclavehub__skill_patch,mcp__conclavehub__skill_write_file,mcp__conclavehub__session_summary_save',
        '--disallowedTools',
        'Bash,Edit,Write,MultiEdit,NotebookEdit',
        // variadic --allowedTools/--disallowedTools would swallow the prompt without this
        '--',
        '{prompt}',
      ],
      // Text in, JSON out: no tools, servers or personal settings, which cost 34k tokens before the first word (2.1).
      oneShot: [
        '-p',
        '--settings',
        '{"disableAllHooks":true}',
        '--setting-sources=',
        '--strict-mcp-config',
        '--no-session-persistence',
        '--tools=',
        // `--model` goes before this mark and the prompt after it
        '--',
        '{prompt}',
      ],
      modelArgs: ['--model', '{model}'],
      // Taking notes needs no strong model; the agent's own review model still wins.
      defaultModel: 'haiku',
    },
    // The historical hard-coded pair, now stated as data. `workingLine` matches both the
    // `✻ Actualizing… (39s · ↓ 2.0k tokens)` status line and the bare `esc to interrupt`
    // footer, because tmux repaints partially and only one of the two may land in a chunk.
    workDetect: {
      promptGlyph: '❯',
      workingLine: String.raw`…\s*\((?:\d+h\s+)?(?:\d+m\s+)?\d+s\b|esc to interrupt`,
      // Claude prints what it started in the background on the footer row beneath its
      // composer, as `⏵⏵ bypass permissions on · 1 monitor · ← for agents`. The labels are
      // the CLI's own words for each kind of background task, and group 1 is the one
      // ConclaveHub badges the session with. Verified against a live 2.1.278 pane on
      // 2026-09-21.
      // ⚠️ Two things keep an agent from writing its own label here, and both matter.
      // The footer is the LAST row, so the default one-row window (`WATCHING_TAIL_LINES`)
      // holds nothing but Ink's own chrome — in particular it leaves out the status line
      // directly above, whose content comes from a `statusLine` command a bypassed
      // session can write into its own `.claude/settings.json`. And the leading `·` keeps
      // the match on the footer's own item list rather than on any text that happens to
      // carry a count. A footer that ever drew the chip as its only item would report no
      // watching rather than open that door. See `watchingLabel()` in
      // `session-activity.ts`.
      // ⚠️ An Artifact comment monitor is the one chip that waits on the user. The agent
      // has published a page and hears nothing until somebody comments on it, so the
      // lookahead refuses the whole row while that chip is on it, whatever else is
      // running beside it. The `^` is what makes the lookahead judge the row once:
      // without it the engine retries from each later position, and a start past the
      // chip reports the shell beside it. The lookahead keys on "Artifact" alone, so a
      // footer cut off mid-chip (`· 1 Artifact…`, `· 1 Artifact comm…`) is still refused;
      // no other chip on this row says "Artifact". Counting the chip as watching kept the
      // idle alert quiet for a session that was waiting for a human.
      watchingLine: String.raw`^(?!.*Artifact).*?·\s*(\d+ (?:monitors?|shells?|teams?|local agents?|cloud sessions?|MCP tasks?|background tasks?|(?:background|remote) dynamic workflows?))`,
      // When a turn ends while background agents or an ultracode workflow are still
      // running, Claude swaps its `✻ Brewed for 1m 18s` closing row for
      // `✻ Waiting for 2 background agents and 1 dynamic workflow to finish` and resumes
      // by itself when they report back. Read from the 2.1.283 bundle (the turn-duration
      // renderer) and a live pane on 2026-09-28. The row is a snapshot taken at turn end
      // and never redrawn, which is why only the newest row above the composer counts.
      // Anchored on column 0: Claude's own rows start there, the agent's prose never does.
      awaitingLine: String.raw`^✻ Waiting for \d+ (?:background agents?|dynamic workflows?)\b`,
    },
    requiresMux: false,
    // Claude installs ConclaveHub's own hooks block into every workspace it runs in, so its
    // stop/idle signals are unconditional — no per-session veto, unlike deepseek's bridge.
    hooks: 'always',
    transcript: 'claude-jsonl',
    altScreen: 'strip-full',
    echo: { policy: 'buffer', anchor: { kind: 'glyph', glyph: '❯', offset: 2 } },
    // Read by `_shouldForwardWheelToApp` (terminal-ui.js) through `window.__conclavehubWheelForward`;
    // forwarding also needs the server-published `cliMouseTracking` flag (#498).
    wheelForward: { mode: 'version-gated', minVersion: '2.1.187' },
    // A repaint-mode Claude pane keeps no local history, so when the wheel is not
    // forwarded (older CLI, inline renderer, the local-scrollback opt-out) a scroll is
    // turned into PageUp/PageDown, which Claude pages its transcript on (#205).
    transcriptPageKeys: true,
    // Claude's default renderer is inline, and each keyboard-driven PTY height change made
    // it reprint only the tail that fits, erasing transcript rows from tmux (measured on
    // 2.1.306: 25 of 100 lines over five keyboard cycles). See CliCapabilities.keyboardHold.
    keyboardHold: 'inline',
    keyboardAccessory: 'agent',
    privilegedCommandGate: false,
    startMode: 'interactive',
    stripInkBloat: true,
    ralph: true,
    respawn: true,
    effort: true,
    agentSkillInjection: true,
    agentSkillDir: '.claude/skills',
    statusLineTelemetry: true,
    model: { source: 'claude-settings-file' },
    privilegedParams: [],
    // ANTHROPIC_* is NOT in allowedPrefixes/allowedKeys above (deliberately — see the
    // allowedPrefixes comment nearby), so these are unreachable via plain envOverrides
    // today. privilegedEnvKeys has exactly one consumer, ownerClampedEnvKeys() in
    // session-env-clamp.ts, which feeds the generic envOverrides clamp on
    // POST /api/sessions, POST /api/quick-start and reboot-restore — no custom-model
    // route reads this field at all, and the values it injects are merged in AFTER
    // that clamp runs regardless of what's listed here.
    privilegedEnvKeys: [
      'ANTHROPIC_BASE_URL',
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_DEFAULT_SONNET_MODEL',
      'ANTHROPIC_DEFAULT_HAIKU_MODEL',
      'ANTHROPIC_DEFAULT_OPUS_MODEL',
      // CLAUDE_CODE_MAX_CONTEXT_TOKENS already matches the CLAUDE_CODE_* allowedPrefix, and
      // CLAUDE_CONFIG_DIR is already an allowed exact key (docs/wiki/Agent-CLIs.md), so both
      // were already reachable via plain envOverrides before this pair existed and this
      // feature does not strictly need either listed. They stay listed anyway, because
      // types.ts's rule ("every traffic-redirecting var this feature introduces MUST also
      // appear in privilegedEnvKeys") is meant to hold literally, not with an exception
      // carved out for the two vars that happen not to need it today. The real
      // consequence lands on the GENERIC envOverrides clamp above, not on this feature:
      // a non-granted multi-user owner can no longer set CLAUDE_CONFIG_DIR through
      // envOverrides at all (the per-client-account override, #255), and a PERSISTED one
      // is now stripped on reboot-restore for such an owner too — see
      // session-env-clamp.ts's own fileoverview.
      'CLAUDE_CODE_MAX_CONTEXT_TOKENS',
      'CLAUDE_CONFIG_DIR',
    ],
    // idleCompactionSetting: the `idleCompaction` settings key first ships in 2.1.290 (2.1.289
    // already idle-compacts with no opt-out); see TmuxManager._resolveIdleCompactionOptOut.
    gates: {
      nameFlag: { minVersion: '2.1.224', failClosed: true },
      idleCompactionSetting: { minVersion: '2.1.290', failClosed: true },
    },
    // claude reads `$CLAUDE_CONFIG_DIR/.claude.json` when that is set (checked in 2.1.289).
    mcpConfig: {
      path: '.claude.json',
      format: 'claude-json',
      relocation: { envVar: 'CLAUDE_CONFIG_DIR', path: '.claude.json' },
    },
    // Custom Model Endpoint Profiles (docs/custom-model-endpoints-plan.md) — verified by hand against a real
    // llama.cpp server. Claude reads these at process start only, so switching requires a
    // respawn, never a live hot-swap.
    customModelInjection: {
      kind: 'env',
      baseUrlVar: 'ANTHROPIC_BASE_URL',
      apiKeyVar: 'ANTHROPIC_API_KEY',
      modelVars: ['ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL'],
      // Verified via Claude Code's own docs: CLAUDE_CODE_MAX_CONTEXT_TOKENS overrides the
      // assumed context window and applies directly for a model name Claude Code doesn't
      // recognize as one of its own — exactly the custom-model case. Without it, Claude Code
      // assumes a large (200k) window for any unrecognized model id and never compacts,
      // eventually overflowing a much smaller real local context (see plan doc reasoning
      // above the interface for the confirmed failure).
      contextLengthVar: 'CLAUDE_CODE_MAX_CONTEXT_TOKENS',
      // Isolates this session's config/credential directory so an injected ANTHROPIC_API_KEY
      // never shares a directory with a stored claude.ai OAuth login — see the doc comment on
      // customModelInjection in cli-registry/types.ts for the traded-off side effect.
      configDirVar: 'CLAUDE_CONFIG_DIR',
      // ⚠️ Required alongside configDirVar, not optional in practice: verified live that an
      // isolated, otherwise-empty config directory makes claude stop at an interactive
      // "Detected a custom API key — use it?" prompt on EVERY launch, defaulting to "No" with
      // no one at the TTY to answer — silently refusing the very key this feature injected.
      // Pre-seeding this file's customApiKeyResponses.approved list (verified against a real
      // ~/.claude.json after answering the prompt once by hand) answers it in advance instead.
      apiKeyTrustFile: { relPath: '.claude.json', shape: 'claude-api-key-responses' },
      // ⚠️ Same isolated-directory root cause, one step further: verified live that on top
      // of the API-key prompt above, a fresh CLAUDE_CONFIG_DIR also replays claude's ENTIRE
      // first-run sequence on every launch — the theme picker, the security-notes screen,
      // the per-project "trust this folder?" dialog, and (running with
      // --dangerously-skip-permissions) a one-time bypass-permissions warning — none of
      // which a real, already-onboarded profile shows again. Pre-seeds that same
      // already-onboarded state instead of leaving a human to click through it.
      skipFirstRunPrompts: true,
    },
  },
  overlays: {
    // Mirrors the local default so the remote/in-container agent runs non-interactively
    // (no trust-folder/permission prompt that nothing on that side can answer). A per-host
    // `commands.claude` override, or the docker multi-user clamp, stays the escape hatch.
    remote: { command: 'claude --dangerously-skip-permissions' },
    // ⚠️ As root the flag is not merely unnecessary, it is REFUSED ("cannot be used with
    // root/sudo privileges"), and only inside the container — so an adopted root container
    // would just show a dead pane. Drop it there and let claude ask.
    docker: { command: 'claude --dangerously-skip-permissions', rootCommand: 'claude' },
    // Claude's docker/remote credential handling has its own dedicated code path
    // (claudeDockerPaneCommand, artifacts at docker-hosts.ts:537-575) — no generic credStore.
  },
};
