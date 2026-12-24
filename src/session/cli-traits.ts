/**
 * @fileoverview What the CLI registry says about a mode, as the questions a session asks.
 */
import { type SessionMode } from '../types.js';
import { getCli } from '../config/cli-registry/registry.js';

/**
 * True for external-CLI run modes (non-Claude) that use their own TUI and output format:
 * no Claude transcript, no hooks, no Claude-format token/BashTool parsing.
 *
 * ⚠️ Reads its OWN capability flag rather than being derived from `hooks` or `kind`, and
 * that independence is load-bearing. `shell` has no hooks but is NOT external, so a
 * predicate derived from hooks would sweep it in here; `deepseek` HAS hooks but IS
 * external. Deriving one of these three predicates from another has already shipped a bug
 * (see CliCapabilities' own doc comment), which is why they are three separate fields.
 *
 * An UNREGISTERED mode is treated as external — the conservative answer, since it disables
 * Claude-specific parsing rather than pointing it at output that was never Claude's.
 */
export function isExternalCliMode(mode: SessionMode): boolean {
  return getCli(mode)?.capabilities.external ?? true;
}

/**
 * Does this CLI take the top-level session `model` (claude's per-session `--model`)?
 *
 * Read off the registry's model-source capability: only a `claude-settings-file` CLI
 * (claude) launches on that field. Every other CLI takes its model in its own config object
 * (`codexConfig.model` and so on), so for them the field is inert, and cron hands the
 * app-wide default (always a Claude id) to any CLI that has a model at all. `toState()`
 * publishes and persists the field only where this holds, so a codex cron session never
 * reports a Claude model it did not run on, and `POST /api/sessions` refuses a `model` for
 * any CLI where it does not.
 */
export function cliTakesSessionModel(mode: SessionMode): boolean {
  return getCli(mode)?.capabilities.model.source === 'claude-settings-file';
}

/** Display name for a run mode. Falls back to the raw id for an unregistered one. */
export function getModeLabel(mode: SessionMode): string {
  return getCli(mode)?.label ?? mode;
}

/**
 * Does this CLI's launch spec gate anything on its own version?
 *
 * Only such a CLI needs its version probed at session start — probing one with no gates
 * would spawn a `--version` subprocess whose answer nothing reads. Today that is claude
 * (the `--name` flag, gated at 2.1.224) and codex (`--no-daemon`, gated at 0.162.0). The
 * probe used to be written as `mode === 'claude'`, when claude was the only one.
 */
export function cliNeedsVersionProbe(mode: SessionMode): boolean {
  return Object.keys(getCli(mode)?.capabilities.gates ?? {}).length > 0;
}

/**
 * Does this CLI ask for `COLORTERM=truecolor`?
 *
 * Read off the SAME `env.exports` list that `buildEnvExports()` emits into the tmux
 * session, so the attach client and the pane cannot disagree about colour depth. These
 * used to be two hand-maintained lists of mode names in two files that had to be edited
 * together, with a comment in each asking the next person to remember.
 */
export function cliExportsTruecolor(mode: SessionMode): boolean {
  return (getCli(mode)?.env.exports ?? []).some((entry) => entry.name === 'COLORTERM' && entry.value === 'truecolor');
}

/**
 * Modes whose TUI emits alt-screen / scrollback-erase / mouse-tracking sequences
 * that we strip so the browser keeps everything in the main buffer with scrollback
 * reachable (the strip runs on both the live stream and the buffer replay).
 *
 * Codex, Claude Code, and Gemini are known, controlled (Ink/React) TUIs that
 * repaint via cursor positioning, so dropping the alt-screen switch is safe —
 * content stays in the normal buffer. Excluded: `shell` (arbitrary programs like
 * vim/less/htop legitimately need the alt screen), `opencode`, `copilot` and `pi` (their own
 * MIDDLE strip, isMuxMouseStripMode) and `grok` (a fullscreen alt-screen TUI with
 * mouse support). Keep parity with the replay-side strip (`stripReplayBuffer` in
 * session-routes.ts); the table in `CliCapabilities.altScreen` is pinned for every
 * stock CLI in test/claude-scrollback-strip.test.ts.
 *
 * ⚠️ Being excluded here does NOT preserve the alt screen. Every excluded mode
 * falls through to isMuxMouseStripMode() or isMuxAltScreenOnlyStripMode(), which
 * strip the alt-screen toggles too whenever the session is tmux-backed, and
 * pi/opencode ALWAYS are (both refuse the direct-PTY fallback). What exclusion
 * actually buys is the rest of the full strip: `\x1b[3J` survives, and for the
 * narrow strip the mouse-tracking DECSETs too. pi (fullscreen by default since
 * 1.0.0) is a mouse-aware TUI like opencode and copilot, so it takes the mouse
 * strip (isMuxMouseStripMode): a drag selects locally and `cliMouseTracking`
 * keeps the wheel working across a buffer replay.
 */
export function isAltScreenStripMode(mode: SessionMode): boolean {
  return getCli(mode)?.capabilities.altScreen === 'strip-full';
}

/**
 * Modes that need the NARROW strip: alt-screen toggles only, leaving `\x1b[3J`
 * and the mouse-tracking DECSETs alone. Applies to every mode that is neither
 * `strip-full` (isAltScreenStripMode) nor `strip-mux-and-mouse` (isMuxMouseStripMode),
 * so `strip-mux-only` and `preserve` alike, but ONLY when the session is tmux-backed
 * (`useMux`).
 *
 * The bug (issue #205): the tmux CLIENT emits `smcup` (`\x1b[?1049h`) as its first
 * bytes on attach, before any program has run. Unstripped, xterm.js parks in the
 * alternate buffer for the whole session, where `baseY` is pinned at 0 (no
 * scrollback to reach, so touch scrolling is a no-op) and xterm's own wheel handler
 * translates the wheel into `\x1bOA`/`\x1bOB` cursor keys — which readline receives
 * as shell history navigation. Both reported symptoms, one sequence.
 *
 * Why this is safe under tmux, despite the old "shell must keep the alt screen for
 * vim/less/htop" reasoning: tmux is a full terminal emulator and NEVER forwards a
 * pane's alt-screen toggles to its client, it repaints instead. Captured from a real
 * attach, `\x1b[?1049h` appears exactly once (at attach) and vim/less/htop sessions
 * inside the pane emit zero. So the only thing stripped here is tmux's own smcup.
 *
 * Why it is gated on `useMux`: `startShell()`/`startInteractive()` fall back to a
 * DIRECT PTY when mux creation fails. There the inner program's `\x1b[?1049h` really
 * does reach xterm, and stripping it would break vim/less/htop for real.
 *
 * Why it is narrower than the full strip: with tmux `mouse off`, a mouse-aware
 * program in the pane (htop, vim with `set mouse=a`) still gets its DECSETs passed
 * through to the client, so stripping those would break its mouse support. And
 * `\x1b[3J` from a user's own `clear` is a deliberate "wipe my scrollback".
 */
export function isMuxAltScreenOnlyStripMode(mode: SessionMode, useMux: boolean): boolean {
  if (!useMux) return false;
  const altScreen = getCli(mode)?.capabilities.altScreen;
  return altScreen !== 'strip-full' && altScreen !== 'strip-mux-and-mouse';
}

/**
 * Modes whose mouse-tracking DECSETs must be stripped, leaving `3J` alone:
 * `altScreen: 'strip-mux-and-mouse'`, i.e. a mouse-capable full-screen TUI.
 *
 * Why this exists (opencode, measured 2026-09-16): the TUI enables tracking
 * DECSETs, tmux runs with `mouse off` and therefore passes the PANE's DECSETs
 * straight through to the tmux client, and the browser's xterm obeyed them —
 * `mouseTrackingMode` flipped to `'any'` and xterm then reported DRAGS to the TUI
 * instead of selecting locally. "Mark text, copy on select" silently did nothing
 * (measured 62 `none` / 18 `any` over 16s, and 5/5 dead drags while `any`), and
 * the obvious fallback — Ctrl+C — is opencode's `app_exit`, so the failure also
 * ended sessions. Stripping at the source keeps xterm in selection mode; clicks
 * still reach the CLI through the browser's hand-encoded tap, which this strip
 * publishes as `cliMouseTracking` (`_recordStrippedMouseMode`).
 *
 * Gated on `useMux` for the same reason as the narrow strip: on the direct-PTY
 * fallback the program's own DECSETs really do reach xterm and must be honoured.
 */
export function isMuxMouseStripMode(mode: SessionMode, useMux: boolean): boolean {
  return useMux && getCli(mode)?.capabilities.altScreen === 'strip-mux-and-mouse';
}
