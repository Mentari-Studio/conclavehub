/**
 * @fileoverview Registry entry of Pi.
 */
import { type CliEntry } from '../types.js';
import { agentDefaults, HOME_DIRS } from './shared.js';

export const PI: CliEntry = {
  id: 'pi' as CliEntry['id'],
  label: 'Pi',
  shortBadge: 'PI',
  accent: '#f472b6',
  enabled: true,
  stock: true,
  order: 50,
  kind: 'agent',
  discovery: {
    binaries: ['pi'],
    searchDirs: [HOME_DIRS.local, HOME_DIRS.usrLocal, HOME_DIRS.bunBin, HOME_DIRS.npmGlobal, HOME_DIRS.homeBin],
    // pi is a generic binary name (Raspberry Pi tooling, personal scripts), so a `which`
    // hit alone is not evidence of the right program — require the version match.
    version: { arg: '--version', regex: '(?:^|\\s)(\\d+\\.\\d+\\.\\d+)', requireVersionMatch: true },
    install: {
      command: {
        linux: 'npm install -g --ignore-scripts @earendil-works/pi-coding-agent',
        darwin: 'npm install -g --ignore-scripts @earendil-works/pi-coding-agent',
      },
      npmPackage: '@earendil-works/pi-coding-agent',
      docsUrl: 'https://pi.dev',
      agentImageLayer: {
        kind: 'dedicated',
        reason: 'installed with --ignore-scripts in its own layer, so the flag cannot leak to the shared block',
      },
    },
  },
  launch: {
    params: {
      approveProjectTrust: { type: 'bool' },
      model: { type: 'token', pattern: 'model-pi' },
      provider: { type: 'token', pattern: 'slug' },
      thinking: { type: 'enum', values: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] },
      resumeId: { type: 'token', pattern: 'id-dotted' },
      continueSession: { type: 'bool' },
    },
    variants: [
      {
        id: 'default',
        args: [
          { lit: 'pi' },
          { flag: '--approve', when: { param: 'approveProjectTrust', is: true } },
          { flag: '--no-approve', when: { param: 'approveProjectTrust', is: false } },
          { flag: '--model', valueFrom: 'model', when: { param: 'model', state: 'set' } },
          { flag: '--provider', valueFrom: 'provider', when: { param: 'provider', state: 'set' } },
          { flag: '--thinking', valueFrom: 'thinking', when: { param: 'thinking', state: 'set' } },
          { flag: '--session', valueFrom: 'resumeId', when: { param: 'resumeId', state: 'set' } },
          {
            lit: '-c',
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
    legacyConfigField: 'piConfig',
    resumeAppend: { style: 'flag', flag: '--session' },
  },
  env: {
    exports: [
      { name: 'COLORTERM', value: 'truecolor' },
      { name: 'CONCLAVEHUB_MCP_CONFIG', value: { engine: 'agentMcpConfigFile' } },
    ],
    unset: ['NO_COLOR'],
    // Pi's ~34 provider keys share no common prefix, so they are deliberately NOT
    // allowlisted here — same reasoning as today's PI_ only prefix. Pi users authenticate
    // via `/login` or the server process's own env.
    tmuxSetenvKeys: [],
    dockerExecEnvNames: [],
    allowedPrefixes: ['PI_'],
    allowedKeys: [],
  },
  capabilities: {
    ...agentDefaults(),
    // No agent skill (agentSkillInjection stays false): any project-level `.agents/skills`
    // or `.pi/skills` makes pi ask "Trust project folder?" at startup
    // (hasTrustRequiringProjectResources, pi 1.1.0), which would stall a spawned worker on
    // a dialog. pi reads the user-level `~/.agents/skills` without that prompt, so a pi
    // user installs it there (`npx skills add Mentari-Studio/conclavehub --skill conclavehub -g`).
    // Fullscreen is pi's default `tuiMode` since 1.0.0 (measured 1.0.0, 1.1.0, 1.4.0, 1.5.0 in
    // tmux: alternate_on=1, history_size=0, mouse on, SGR): a TUI that enables tracking once at
    // start. ConclaveHub's replay (tab switch, reload) drops that mode in xterm, so the wheel hit an
    // empty local buffer and went dead until a redraw. Same shape as copilot: strip the DECSETs
    // (a drag selects locally), publish `cliMouseTracking`, and forward the wheel by hand from
    // that flag. pi scrolls on SGR wheel reports, one row each at a low rate, faster on a spin.
    // `tuiMode: regular`, the default below 1.0.0, is inline and emits no mouse DECSET, so the
    // strip finds nothing and the flag stays false. A pi from 0.84.0 set to fullscreen does emit
    // them (0.84.1 and 0.99.2 measured: alternate_on=1, mouse_any_flag=1, SGR) and the flag
    // covers it.
    // ⚠️ No `transcriptPageKeys`, though fullscreen pi does page on PageUp/PageDown. pi binds
    // those keys to its editor in regular mode too, where they page nothing and move the caret
    // of a multi-line draft, so a wheel over a fresh regular pane sent the next keystroke to the
    // wrong line (measured). The cost: a fullscreen pi with "Wheel scrolls local history" on
    // has no paging fallback.
    altScreen: 'strip-mux-and-mouse',
    wheelForward: { mode: 'always' },
    echo: { policy: 'buffer', anchor: { kind: 'cursor' } },
    // Measured on a live pi 1.1.0 pane (capture-pane every 250 ms through a turn,
    // 2026-10-09): pi has no composer glyph. Its composer sits between two `─` rules, and
    // while a turn runs it embeds its status in the TOP rule as `── ⠏ Working ───…`, the
    // braille frame animating every ~80 ms; at rest both rules are plain `─`. So the rule
    // is the glyph that arms the idle confirmation, and a spinner frame inside it is the
    // working line (the frame, not the word: an extension can replace "Working").
    // ⚠️ Without this entry a pi session never left `busy` once marked working: the
    // braille spinner trips SPINNER_PATTERN, and pi never draws Claude's `❯`, the
    // fallback that would have armed the idle check. The rules carry no prompt text, so
    // the submit verifier reading them stands down instead of re-pressing Enter.
    workDetect: {
      promptGlyph: '─',
      workingLine: '── [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] ',
    },
    // pi's footer stats row, read from pi 1.1.0's footer code (0.84.4's is the same) and
    // measured live as `0.8%/253k (auto)            qwen3.8-27b-pi • xhigh`: usage and
    // context on the left, then at least two spaces and `[(provider) ]<model>` followed
    // by ` • <thinking>` for a reasoning model and ` → <routed model>` when routed. Only
    // the last two rows are read, which sit below the composer where the transcript never
    // reaches (an extension's status row may sit under the stats row), and the context
    // field (`12.3%/253k`, `?/128k`) picks the stats row out of them.
    // ⚠️ A narrow pane truncates the right side with NO ellipsis, leaving exactly two
    // spaces of padding. So a model with nothing after it is read only with 3+ spaces in
    // front; with two, only when a following ` •`/` →` proves the name is whole (the
    // bullet only ever follows a complete name, even when the cut lands right after it).
    // A cut name is never shown. `no-model` is pi's placeholder when none is selected.
    modelDetect: {
      screenLine: String.raw`[%?]/[\d.]+[kKM]?(?: \(auto\))?(?: • xp)? {2}(?: +|(?=(?:\(\S{1,40}\) )?\S{1,80} [•→]))(?:\([\w.@-]{1,40}\) )?([A-Za-z0-9][\w.:/@+-]{0,79})(?= [•→]|\n|$)`,
      screenLines: 2,
      rejectWords: ['no-model'],
    },
    // pi's absent-config default is an interactive trust PROMPT the session user could
    // just answer "yes" to, so omitting --approve is not itself a clamp — MATERIALIZE
    // approveProjectTrust:false so buildPiCommand emits --no-approve outright.
    privilegedParams: [{ param: 'approveProjectTrust', clampTo: false, materializeWhenAbsent: true }],
    // CORRECTED after live-testing: `PI_CONFIG_DIR` does NOT exist anywhere in pi's own
    // bundled source (grepped the installed package directly) — it does nothing for pi
    // itself, despite being a real ConclaveHub env var that OTHER things (omp) read. The
    // confirmed working redirect is `HOME` itself: pi hardcodes `~/.pi/agent/models.json`
    // with no dedicated override, so redirecting the CHILD PROCESS's HOME is what
    // actually relocates it (verified: a model written under an isolated HOME's
    // `.pi/agent/models.json` shows up in `pi --list-models` and answers a real prompt
    // against a real llama-swap server; PI_CONFIG_DIR alone left it silently unable to
    // see any provider). ⚠️ This is a bigger blast radius than a dedicated config-dir
    // var: it also redirects pi's real sessions/auth/extensions for the DURATION of a
    // custom-model session, not just its provider config — document this trade-off
    // wherever this capability is surfaced.
    customModelInjection: {
      kind: 'configDir',
      dirEnvVar: 'HOME',
      fileName: '.pi/agent/models.json',
      template: 'pi-models-json',
      // Writing models.json is not enough: without `--model custom/<id>` pi stays on its
      // own default provider and fails with "No API key found for the selected model"
      // (confirmed live). `custom` is the provider name pi-models-json declares.
      launchModel: 'custom/{modelId}',
    },
    // HOME is not `PI_`-prefixed, so unlike the old (wrong) PI_CONFIG_DIR guess this was
    // never reachable via the generic envOverrides allowlist at all — listed here anyway,
    // matching the documented pattern for every other CLI's dir-redirect var, since a
    // redirected HOME is at least as sensitive as CODEX_HOME/GROK_HOME (pi executes
    // repo-local .pi/extensions TypeScript — see the External CLI modes note in CLAUDE.md).
    privilegedEnvKeys: ['HOME'],
  },
  overlays: {
    credStore: {
      rel: '.pi/agent',
      seedFiles: ['auth.json', 'settings.json', 'trust.json', 'models.json', 'models-store.json'],
    },
  },
};
