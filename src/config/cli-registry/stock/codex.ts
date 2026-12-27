/**
 * @fileoverview Registry entry of Codex.
 */
import { type CliEntry } from '../types.js';
import { CODEX_REASONING_EFFORTS } from '../../../types/session.js';
import { agentDefaults, AGENTS_DIR_SKILL, CODEX_EFFORT_WORDS, HOME_DIRS } from './shared.js';

export const CODEX: CliEntry = {
  id: 'codex' as CliEntry['id'],
  label: 'Codex',
  shortBadge: 'CX',
  accent: '#a855f7',
  enabled: true,
  stock: true,
  order: 20,
  kind: 'agent',
  discovery: {
    binaries: ['codex'],
    searchDirs: [
      '~/.codex/bin',
      HOME_DIRS.local,
      HOME_DIRS.usrLocal,
      HOME_DIRS.bunBin,
      HOME_DIRS.npmGlobal,
      HOME_DIRS.homeBin,
    ],
    version: { arg: '--version', regex: '(\\d+\\.\\d+\\.\\d+)' },
    install: {
      command: { linux: 'npm install -g @openai/codex', darwin: 'npm install -g @openai/codex' },
      npmPackage: '@openai/codex',
      docsUrl: 'https://developers.openai.com/codex/cli',
    },
  },
  launch: {
    params: {
      bypassApprovals: { type: 'bool' },
      networkAccess: { type: 'bool' },
      animations: { type: 'bool' },
      // `model-plain-colon`, not `model`: the custom-model feature forces the selected id
      // onto this param (`launchModel: '{modelId}'` below), and Ollama-style ids carry a
      // `:` (`qwen3:32b`). A leading alphanumeric still keeps `--yolo` from riding a flag.
      model: { type: 'token', pattern: 'model-plain-colon' },
      reasoningEffort: { type: 'enum', values: [...CODEX_REASONING_EFFORTS] },
      agentMcpCommand: { type: 'engine', source: 'agentMcpTomlCommand' },
      agentMcpArgs: { type: 'engine', source: 'agentMcpTomlArgs' },
      agentMcpEnv: { type: 'engine', source: 'agentMcpTomlEnvVars' },
      agentStopHook: { type: 'engine', source: 'agentStopHookToml' },
      agentToolHook: { type: 'engine', source: 'agentToolHookToml' },
      worktreeGitDir: { type: 'engine', source: 'worktreeCommonGitDir' },
      resumeId: { type: 'token', pattern: 'id' },
    },
    variants: [
      {
        id: 'default',
        args: [
          { lit: 'codex' },
          // Codex 0.162 hands every client's tool commands to ONE shared background
          // app-server (`codex app-server --managed-daemon`), started by whichever client
          // came first. Two things break inside a ConclaveHub pane, both measured 2026-11-01 on
          // 0.162.0: the commands run with the STARTER's environment, so
          // `$CONCLAVEHUB_SESSION_ID`/`$CONCLAVEHUB_API_URL` belong to another session (the conclavehub
          // skill's self-check 404s and its delete guard protects the wrong id), and a daemon
          // of another version (a 0.166 one left by a later install) stops every launch on an
          // "incompatible feature settings" dialog before the composer appears. `--no-daemon`
          // runs this session's own in-process server, which is what a pane per session
          // means anyway. Gated at the version it was measured on; an older or unknown
          // codex gets nothing (fail-closed), since an unknown flag makes codex exit.
          { flag: '--no-daemon', when: { capabilityGate: 'noDaemonFlag' } },
          // Its start-up question "Update available" has "Update now" preselected: the first prompt typed into the
          // pane ran `npm install -g @openai/codex` (measured 2026-12-23 on 0.179.0).
          { flag: '--config', value: 'check_for_update_on_startup=false' },
          { flag: '--dangerously-bypass-approvals-and-sandbox', when: { param: 'bypassApprovals', is: true } },
          // Lets commands in codex's workspace-write sandbox open network connections,
          // ConclaveHub's own API on loopback included (the conclavehub skill's curl calls fail
          // with "couldn't connect" without it). Measured on 0.162.0 (`codex sandbox` and
          // a live pane): loopback stays blocked under workspace-write until this is set.
          // ⚠️ Not a safe middle ground below the bypass above: that API can start a session
          // outside the sandbox with no approval prompt, so codex's sandbox no longer contains
          // a command once this is on. Measured 2026-11-06: a `touch` the sandbox refused
          // landed through POST /api/sessions, and with a password set too from inside a
          // ConclaveHub pane, which inherits CONCLAVEHUB_PASSWORD by design.
          // ⚠️ Workspace-write ONLY: a folder codex runs read-only (one it does not trust,
          // such as a fresh non-git case) keeps the network closed and asks per command.
          // Deliberately not paired with `--sandbox workspace-write` (owner decision,
          // 2026-11-06), which would also grant write access to a folder codex itself chose
          // not to trust, under a label that only says "network".
          {
            flag: '--config',
            value: 'sandbox_workspace_write.network_access=true',
            when: { param: 'networkAccess', is: true },
          },
          { flag: '--config', value: 'tui.animations=true', when: { param: 'animations', is: true } },
          { flag: '--config', value: 'tui.animations=false', when: { param: 'animations', is: false } },
          { flag: '--model', valueFrom: 'model', when: { param: 'model', state: 'set' } },
          // One literal per level: an argv token cannot splice a value into a literal, and
          // `model_reasoning_effort=<level>` is a single `--config` value. The enum above is
          // what admits a level, so an unknown one emits nothing.
          ...CODEX_REASONING_EFFORTS.map((level) => ({
            flag: '--config',
            value: `model_reasoning_effort=${level}`,
            when: { param: 'reasoningEffort', is: level },
          })),
          // ConclaveHub memory/skill tools for an agent session: per-launch overrides, ~/.codex/config.toml untouched.
          {
            flag: '--config',
            valueFrom: 'agentMcpCommand',
            quote: 'single',
            when: { param: 'agentMcpCommand', state: 'set' },
          },
          {
            flag: '--config',
            valueFrom: 'agentMcpArgs',
            quote: 'single',
            when: { param: 'agentMcpArgs', state: 'set' },
          },
          // codex hands an MCP server none of its own env unless named: forward the pane's ConclaveHub variables by NAME.
          { flag: '--config', valueFrom: 'agentMcpEnv', quote: 'single', when: { param: 'agentMcpEnv', state: 'set' } },
          // Turn-end hook for agent sessions. The bypass is the owner's choice (2026-11-29): codex otherwise
          // skips an unreviewed hook. It also skips review of every other hook codex finds, so agent sessions only.
          { flag: '--dangerously-bypass-hook-trust', when: { param: 'agentStopHook', state: 'set' } },
          {
            flag: '--config',
            valueFrom: 'agentStopHook',
            quote: 'single',
            when: { param: 'agentStopHook', state: 'set' },
          },
          {
            flag: '--config',
            valueFrom: 'agentToolHook',
            quote: 'single',
            when: { param: 'agentToolHook', state: 'set' },
          },
          // In a Git worktree, `.git` points outside `cwd` into the main repo's `.git/worktrees/<name>`.
          // Grant workspace-write access to the common `.git` dir so `git add`/`git commit` succeed.
          {
            flag: '--add-dir',
            valueFrom: 'worktreeGitDir',
            quote: 'single',
            when: { param: 'worktreeGitDir', state: 'set' },
          },
          { lit: 'resume', when: { param: 'resumeId', state: 'set' } },
          { valueFrom: 'resumeId', when: { param: 'resumeId', state: 'set' } },
        ],
      },
    ],
    legacyConfigAliases: { bypassApprovals: 'dangerouslyBypassApprovals', resumeId: 'resumeSessionId' },
    legacyConfigField: 'codexConfig',
    resumeAppend: { style: 'positional', token: 'resume' },
  },
  env: {
    exports: [
      { name: 'COLORTERM', value: 'truecolor' },
      { name: 'CODEX_INTERNAL_ORIGINATOR_OVERRIDE', value: { engine: 'conclavehubPrefixedSessionId' } },
    ],
    unset: ['NO_COLOR'],
    tmuxSetenvKeys: ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_HOME'],
    dockerExecEnvNames: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
    allowedPrefixes: ['CODEX_'],
    allowedKeys: [],
  },
  capabilities: {
    toolLock: true,
    agentStopHook: 'launch',
    // Measured on 0.179.0 (`codex debug prompt-input`): 41.8K characters at start with a user's own setup, 29.5K without.
    // `features.apps` is the user's ChatGPT connectors; the skill list also reads `~/.agents/skills`, outside this folder.
    agentHome: {
      real: '.codex',
      envVar: 'CODEX_HOME',
      own: [
        'AGENTS.md',
        'AGENTS.override.md',
        'hooks.json',
        '.hook-trust',
        'plugins',
        'skills',
        'prompts',
        'agents',
        'memories',
        'memories_1.sqlite',
        'vendor_imports',
        '.tmp',
        'tmp',
        'app-server-control',
        'app-server-daemon',
      ],
      dirs: ['sessions'],
      files: [
        {
          path: 'config.toml',
          format: 'toml',
          keep: [
            'model',
            'model_provider',
            'model_providers',
            'model_reasoning_effort',
            'approval_policy',
            'sandbox_mode',
            'sandbox_workspace_write',
            'shell_environment_policy',
            'chatgpt_base_url',
            'openai_base_url',
            'forced_login_method',
            'forced_chatgpt_workspace_id',
            'cli_auth_credentials_store',
            'mcp_oauth_credentials_store',
            'projects',
            'notice',
          ],
          set: { features: { plugins: false, apps: false }, skills: { include_instructions: false } },
          servers: 'codex-toml',
          trust: { key: 'projects', as: 'table' },
        },
      ],
    },
    // ConclaveHub review: one headless call; read-only sandbox, the answer is the last message.
    review: {
      oneShot: ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '{prompt}'],
      modelArgs: ['-m', '{model}'],
    },
    ...agentDefaults(),
    ...AGENTS_DIR_SKILL,
    // Codex draws `› Ask Codex to do anything` on its composer row and
    // `Working (2m 49s • esc to interrupt)` above it while a turn runs. It animates no
    // braille spinner, and it never prints `esc to interrupt` at rest, so that phrase
    // alone separates a running turn from an idle one.
    // Codex pins a row of its own while a background terminal it started is still
    // running: `  1 background terminal running · /ps to view · /stop to close`. Unlike
    // Claude's footer chip that row sits ABOVE the composer, which puts it third from the
    // bottom once the status line and the composer are counted, hence `watchingLines`.
    // Measured against a live codex-cli 0.154.0 pane on 2026-09-22: the row appears when
    // the terminal starts, follows the composer down as the conversation grows, and is
    // gone after `/stop`.
    // ⚠️ Codex 0.162.0 (measured 2026-10-09) draws a hint row under the status line at
    // rest (`  ← for agents · ? for shortcuts`) and drops it while a prompt is typed, so
    // the chip is FOURTH from the bottom at rest and third while typing. A three-row
    // window never saw it at rest, which is exactly when the idle probe reads it, so a
    // session waiting on its terminal read as plainly idle. Four rows cover both.
    // ⚠️ This entry CANNOT promise what Claude's does, and the difference is Codex's
    // layout rather than its pattern. The fourth row from the bottom is the chip only
    // while a terminal runs; with none running it is the last row of the transcript,
    // which the agent writes (and while a prompt is typed, the last two). Matching the complete row raises the bar — an assistant
    // message has to end with this exact line, to the character — but nothing here makes
    // forging it impossible, so do not read the Claude comment above as applying here.
    // What contains it is that codex declares `hooks: 'none'`: no IDLE prompt from a codex
    // session ever reaches `notePrompt()` (its screen-read dialogs below open PERMISSION
    // items, which a watching label never acknowledges), so there is no idle item to
    // pre-acknowledge and a forged label costs a wrong badge and nothing else. A CLI that
    // gains idle signals must not keep a pattern this soft.
    // ⚠️ Background TERMINALS are the only background work codex advertises on screen.
    // A sub-agent started without waiting outlives the turn just as a terminal does —
    // measured 2026-09-22, the sandboxed process was still running — and the pane shows
    // nothing at all for it: the last rows are the composer and the status line, and
    // `Sub-agents running` lives in the on-demand `/subagents` panel, not above the
    // composer. So a codex session waiting on a sub-agent reads as plainly idle here.
    // Nothing is misfiled by that (codex raises no idle prompts), and there is no row to
    // match until codex pins one.
    // Codex is the one CLI ConclaveHub launches with its approvals on by default, and it has no
    // hook to say it stopped for one, so its dialogs are read off the screen. Measured on a
    // live codex-cli 0.162.0 pane on 2026-10-14 (`-a on-request -s read-only`, widths 200,
    // 80, 60, 44 and 36): every dialog it blocks on REPLACES the composer and its footer
    // with a numbered option list, the selected one marked `›`, over a key-hint row:
    //   command approval (a network         `› 1. Yes, proceed (y)` ...
    //   escalation too), edit approval
    //                                       `  Press enter to confirm or esc to cancel`
    //   question (request_user_input)       `  › 1. Blue  Write the color blue.` ...
    //                                       `  tab to add notes | enter to submit answer | esc to interrupt`
    //   (its notes field open)              `  tab or esc to clear notes | enter to submit answer`
    //   workspace trust, at startup         `› 1. Trust and continue`
    //                                       `  enter continue · esc quit`
    //   (the same prompt reached after the  `  2. Back to Agent Command Center`
    //   update prompt, 0.162.0, 2026-10-16) `  enter continue · esc back`
    // The pattern needs both: a `› N.` option row, then the key-hint row, which must END
    // the window. Below about 60 columns that hint wraps onto rows of its own
    // (`  Press enter to confirm or esc to` / `  cancel`, or `tab to add notes` /
    // `enter to submit answer` / `esc to interrupt` one per row), so the hint may run on
    // over rows that start with two spaces and a lowercase word or arrow, and must end on
    // one of its own closing words. The transcript can quote every one of those strings
    // (measured: an answer that printed them verbatim) and still not match, because while
    // no dialog is up codex keeps its composer row (`› ...`, column 0, which ends the
    // run) and its footer below anything the agent prints. The longest option list
    // measured, a question at 36 columns, put the `›` row 16 non-blank rows up; 20 leaves
    // room for longer option text, and a dialog whose marker scrolls out of the window is
    // simply not seen (the behaviour before this field). Not matched on purpose:
    // `Implement this plan?` after a plan turn, whose `enter select · esc back` footer is
    // the same as `/model`, `/permissions` and `/review`, menus the user opened at the
    // keyboard; the plan turn has ended there, and the session reads idle as before.
    // ⚠️ The question dialog's hint contains `esc to interrupt`, the working line, so
    // such a pane read as WORKING before this field: a blocked screen now wins over it.
    workDetect: {
      promptGlyph: '›',
      workingLine: '[Ee]sc to interrupt',
      watchingLine: String.raw`^\s{0,4}(\d+ background terminals?) running · /ps to view · /stop to close$`,
      watchingLines: 4,
      blockedLine: String.raw`(?:^|\n) {0,4}› \d\. [\s\S]*\n {2}(?:Press enter to confirm|tab (?:to add|or esc to clear) notes|enter continue)(?:[^\n]|\n {2}(?=[a-z←])){0,120}(?:cancel|interrupt|quit|back|answer|all)$`,
      blockedLines: 20,
      // The rows codex draws under an idle composer, tested one at a time by guarded
      // stage/submit (agent-staging.ts): the model footer (`  gpt-5.6-terra default ·
      // ~/case`, effort words from CODEX_EFFORT_WORDS as in modelDetect below), the
      // `? for shortcuts` / `← for agents` hint row 0.162.0 adds at rest, and the older
      // `NN% context left` footer. Indented, so the `›` composer row itself never matches.
      composerFooterLine: String.raw`^\s+(?:\d+% context left|\? for shortcuts|← for agents|\S+ (?:${CODEX_EFFORT_WORDS}) · )`,
      // Read from codex-rs/tui/src/bottom_pane at rust-v0.162.0 (chat_composer/
      // popup_state.rs, composer_layout.rs and the popups' render code and snapshots):
      // every suggestion popup renders ABOVE the composer and keeps the footer below it,
      // so the footer alone cannot tell `› /stat` with the command list open from an
      // idle draft, and Enter then runs the highlighted `/status`. What sits in the
      // block just above the composer (past its blank top padding row):
      //   command list (`/`)           `› /status      show current session ...`
      //                                `  /statusline  configure which items ...`
      //   skill and mention lists      `  enter insert · esc close` (key-hint row)
      //   (`$`, `@` with mentions on)  `  enter/tab insert · esc close · ↑/↓ select · ←/→ filter`
      //   file search (`@`)            `  loading...` / `  no matches`, else bare path
      //                                rows, which no pattern can tell from prose
      // The last case is why stage also refuses the triggers themselves (below).
      composerPopupLine: String.raw`^ {0,2}(?:enter(?:/tab)? insert · esc close|loading\.\.\.$|no matches$)|^[› ] /[\w:-]+ {2,}\S`,
      // Same source. A draft starting with `/` is a slash command (the popup opens while
      // the caret is in its name, and Enter runs a command either way), and one starting
      // with `!` is a shell command (codex switches its prompt to `!` and runs it). Popups
      // open for the word under the caret only: `@` (file search, or the unified mention
      // list) and `$` (skills and mentions; whether a given `$word` opens it depends on
      // codex's skill catalog, so every `$` word is refused).
      composerCommandPrefixes: '/!',
      composerCompletionSigils: '@$',
    },
    // The footer under the composer, measured on a live 0.147.0 pane:
    // `  gpt-5.6-terra default · ~/conclavehub-cases/th-scratch` (model, reasoning effort,
    // cwd). It sits below the composer, so the transcript never reaches it, and the
    // effort word right after the model is codex's own format: an open slash-command
    // popup or a bare line of prose does not have that shape. A footer without an effort
    // word (a model with no reasoning setting) is not read, and the session keeps its
    // last known or launch model.
    // The effort words are built from CODEX_REASONING_EFFORTS, the same list the
    // `reasoningEffort` launch param above admits, plus `default` (what codex prints when
    // no effort is configured). A hand-kept copy once left out `ultra`, so a session at
    // that level never named its model. Every word is plain letters, so the join adds no
    // quantifier and only a few characters to the 200-character compileVersionRegex cap.
    // ⚠️ It is not always the LAST row. 0.162.0 (measured 2026-10-09) adds a hint row
    // under it at rest, `  ← for agents · ? for shortcuts` or `  ? for shortcuts`, and
    // drops it again while a prompt is being typed. With a one-row window the footer was
    // never seen and every codex tile showed no model. So the window is two rows and the
    // footer is either the last one or followed by exactly one more two-space-indented
    // row. The `$` (no `m` flag: the end of the window) is what keeps the guard the
    // one-row rule had: with the footer hidden, the last two rows are a transcript line
    // and the `›` composer, and a forged footer-shaped transcript line is not followed by
    // an indented row, so it is not read.
    modelDetect: {
      screenLine: String.raw`(?:^|\n) {2}([A-Za-z0-9][\w.:/@+-]{0,79}) (?:${CODEX_EFFORT_WORDS}) · [^\n]*(?:\n {2}[^\n]*)?$`,
      screenLines: 2,
    },
    // App Settings → Codex model / reasoning effort (synced), filled into a LOCAL launch's
    // codexConfig wherever the caller left the field unset. Launch-only: nothing writes
    // codex's own config.toml. Read by applyLaunchDefaults() in src/web/launch-defaults.ts.
    // `networkAccess` (App Settings → Codex → Allow network access) rides the same path, so
    // a codex session started by the conclavehub skill, `conclavehub agent spawn` or the MCP server
    // gets it as well as one started from the browser. Off (the default) fills nothing.
    launchDefaults: {
      model: 'codexModel',
      reasoningEffort: 'codexReasoningEffort',
      networkAccess: 'codexNetworkAccess',
    },
    // Two columns, like claude's, measured on a live 0.154.0 answer: the `•`/`›`/`⚠`
    // markers sit in the gutter, prose continuations sit at 2, and a nested YAML block
    // the model wrote rendered at 2/4/6/8 for its own 0/2/4/6. Replayed at 100, 120,
    // 160, 198, 235 and 282 columns the indents were 0, 2, 4, 6 and 8 at every one,
    // never 1, so the width is not a function of the pane.
    transcriptGutter: 2,
    transcript: 'codex-rollout',
    altScreen: 'strip-full',
    echo: { policy: 'predict', anchor: { kind: 'cursor' }, predictProfile: 'codex' },
    wheelForward: { mode: 'always' }, // 0.163.0 fullscreen: measured SGR scrolling; require observed tracking
    // Without observed mouse tracking, retain PageUp/PageDown fallback. Measured on 0.157.1 (local,
    // alternate screen inside tmux, so xterm holds no history) and 0.160 (remote): PageUp
    // moved the visible transcript while SGR wheel reports and local scrolling did nothing.
    // This is the page-key fallback for a hollow pane, not wheel forwarding.
    transcriptPageKeys: true,
    maxFrameBytes: 32 * 1024,
    // codex's own bare-spawn default (no config sent) is already safe (no bypass flag), so
    // the multi-user clamp only needs to force an EXPLICITLY-SENT bypass back off.
    //
    // `param` names the REGISTRY param, like every other `param` in this file — the clamp
    // resolves it through `legacyConfigAliases` on the way out, exactly as `configSetenv`
    // does. codex is the entry where the two names differ (`bypassApprovals` here,
    // `dangerouslyBypassApprovals` on the wire), so it is the one that would have caught a
    // regression; `schema.ts` now rejects a name that is not a declared param.
    //
    // `networkAccess` widens the sandbox too (any host, not just ConclaveHub's loopback API), so
    // a non-granted owner gets it forced off like the bypass. Only-if-sent is enough here as
    // well: an absent value leaves codex's own no-network default, and the launch default
    // above is filled BEFORE the clamp runs, so a filled `true` is still clamped.
    privilegedParams: [
      { param: 'bypassApprovals', clampTo: false },
      { param: 'networkAccess', clampTo: false },
    ],
    // `--no-daemon` above. Evaluated against codex's OWN version (resolveSessionCliVersion).
    gates: {
      noDaemonFlag: { minVersion: '0.162.0', failClosed: true },
    },
    mcpConfig: {
      path: '.codex/config.toml',
      format: 'codex-toml',
      relocation: { envVar: 'CODEX_HOME', path: 'config.toml' },
    },
    // Verified by hand against a real llama.cpp server. Written to an isolated CODEX_HOME
    // so the user's real ~/.codex/config.toml is never touched.
    customModelInjection: {
      kind: 'configDir',
      dirEnvVar: 'CODEX_HOME',
      fileName: 'config.toml',
      template: 'codex-toml',
      launchModel: '{modelId}',
    },
    // CODEX_HOME already matches the CODEX_ allowedPrefix above, so it was ALREADY
    // reachable via plain envOverrides before this feature existed. It is arguably
    // MORE sensitive than a bare base-url var: a redirected CODEX_HOME points codex at a
    // config.toml a non-granted owner fully controls, which can restate sandbox/approval
    // policy INSIDE that file — a path the argv-level `bypassApprovals` clamp above
    // cannot see or stop.
    // CONCLAVEHUB_CUSTOM_MODEL_API_KEY: the credential config.toml's env_key references
    // (see custom-model-injection.ts) — same reasoning as CODEX_HOME above.
    privilegedEnvKeys: ['CODEX_HOME', 'CONCLAVEHUB_CUSTOM_MODEL_API_KEY'],
  },
  overlays: {
    credStore: {
      rel: '.codex',
      shareDirs: ['sessions'],
      shareFiles: ['history.jsonl'],
      seedFiles: ['auth.json', 'config.toml'],
    },
  },
};
