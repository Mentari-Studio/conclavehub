/**
 * @fileoverview Every chunk the pane prints: cleaned, buffered and sent on.
 */
import { ANSI_ESCAPE_PATTERN_FULL } from '../utils/index.js';
import { getCli } from '../config/cli-registry/registry.js';
import { parseTerminalAttachmentRequests } from '../attachment-magic.js';
import type { Session } from '../session.js';
import {
  isExternalCliMode,
  isAltScreenStripMode,
  isMuxAltScreenOnlyStripMode,
  isMuxMouseStripMode,
} from './cli-traits.js';

/** What this file reads and calls on the session. */
type Host = Pick<
  Session,
  | '_altScreenSeqCarry'
  | '_attachmentMagicSeen'
  | '_autoOps'
  | '_bashToolParser'
  | '_cliInfoParsed'
  | '_cliMouseModes'
  | '_cliMouseTracking'
  | '_isWorking'
  | '_markActivity'
  | '_markWorking'
  | '_ralphTracker'
  | '_terminalBuffer'
  | '_useMux'
  | '_workingLinePattern'
  | 'emit'
  | 'id'
  | 'mode'
  | 'parseClaudeCodeInfo'
  | 'parseTokensFromStatusLine'
>;

/**
 * Remember whether the CLI currently wants to be told about mouse clicks.
 *
 * The strip in {@link _handleTerminalOutput} is the ONLY place these sequences
 * exist. After it, neither the browser nor xterm can ever learn that the CLI
 * asked for mouse tracking, so `terminal.modes.mouseTrackingMode` is
 * permanently 'none' for a stripped mode. The browser hand-encodes SGR reports
 * to compensate (`_sendSyntheticSgrTap` in terminal-ui.js), and with no state
 * to consult it had to do that on EVERY click, delivering mouse reports to a
 * CLI that never asked for them. Publishing this through `toState()` is what
 * lets the browser report a click only when the CLI is listening.
 *
 * Only the TRACKING modes count. 1005/1006 select an encoding and 1007 is
 * alt-scroll; a CLI that picks SGR encoding without turning a tracking mode on
 * is not asking about clicks, and counting those would put the stray reports
 * straight back.
 *
 * This must stay in lockstep with the strip regex that calls it: a sequence
 * removed from the stream but not recorded here is one the browser can neither
 * see nor be told about.
 */
export function recordStrippedMouseMode(session: Host, seq: string): void {
  // eslint-disable-next-line no-control-regex
  const match = /\x1b\[\?(\d+)([hl])$/.exec(seq);
  if (!match) return;
  const mode = Number(match[1]);
  if (mode !== 1000 && mode !== 1001 && mode !== 1002 && mode !== 1003) return;
  if (match[2] === 'h') session._cliMouseModes.add(mode);
  else session._cliMouseModes.delete(mode);
  syncCliMouseTracking(session);
}

/** Emit only on a real transition: a TUI re-emitting its enable on every repaint costs nothing. */
export function syncCliMouseTracking(session: Host): void {
  const active = session._cliMouseModes.size > 0;
  if (active === session._cliMouseTracking) return;
  session._cliMouseTracking = active;
  session.emit('mouseTrackingChanged', active);
}

export function handleTerminalOutput(session: Host, data: string): void {
  // Codex AND Claude Code emit sequences that wipe xterm.js scrollback, plus
  // mouse-tracking enables that hijack the scroll wheel so the user can't reach
  // scrollback. Claude Code does this intermittently (e.g. full-screen pickers /
  // dialogs), which is why terminal scroll-up "randomly" breaks for Claude
  // sessions on mobile and desktop until the dialog closes:
  //   - \x1b[?1049h / \x1b[?47h / \x1b[?1047h: switch to the alt buffer (no
  //     scrollback) — \x1b[?...l switches back.
  //   - \x1b[3J: erase saved lines (scrollback). (\x1b[2J / \x1b[J — erase
  //     the visible viewport — are left intact; the TUI repaints those rows.)
  //   - \x1b[?1000h / 1002h / 1003h / 1005h / 1006h / 1007h: mouse-tracking
  //     modes (X10, button-event, any-event, UTF-8, SGR, alt-scroll). Once on,
  //     xterm.js forwards wheel events to the CLI instead of scrolling the
  //     viewport, so the conversation is in scrollback but unreachable.
  //     (Focus events at ?1004 are left alone — conclavehub uses them for
  //     active-tab detection.)
  // Strip them at the source so neither the persisted buffer nor the live
  // SSE/WS stream carries them, keeping everything in the main buffer with
  // scrollback intact. These are controlled TUIs whose cursor-positioned
  // redraws overwrite only the cells they target, so non-erased rows keep
  // their content. Gated to Codex/Claude/Gemini (isAltScreenStripMode).
  //
  // Every OTHER mode (shell/antigravity/grok/deepseek/omp) gets the NARROW strip
  // when it is tmux-backed: alt-screen toggles only, because the sequence that breaks
  // scrollback there is tmux's own client-side smcup at attach, not anything the
  // program in the pane emitted (issue #205, see isMuxAltScreenOnlyStripMode).
  // 3J and the mouse DECSETs stay, so `clear` and mouse-aware TUIs keep working.
  //
  // The MIDDLE case (isMuxMouseStripMode) is a mouse-capable full-screen TUI:
  // it needs smcup AND the mouse DECSETs gone — otherwise the pane's tracking
  // reaches xterm and every drag becomes a mouse report instead of a text
  // selection, which is what killed mark-and-copy in opencode — while 3J stays,
  // because a TUI is not a `clear` consumer.
  const fullStrip = isAltScreenStripMode(session.mode);
  const mouseStrip = isMuxMouseStripMode(session.mode, session._useMux);
  const altOnlyStrip = !fullStrip && !mouseStrip && isMuxAltScreenOnlyStripMode(session.mode, session._useMux);
  if (fullStrip || mouseStrip || altOnlyStrip) {
    // Reassemble sequences split across PTY chunk boundaries first: a chunk
    // ending mid-sequence ('\x1b[?104' now, '9h' next) would slip past the
    // strip below and leave xterm stuck in the scrollback-less alt buffer
    // until the next buffer replay. Hold back an incomplete digit-only CSI
    // tail (≤7 chars — the longest strippable intro is '\x1b[?1049') and
    // prepend it to the next chunk; complete sequences are never held.
    data = session._altScreenSeqCarry + data;
    session._altScreenSeqCarry = '';
    // eslint-disable-next-line no-control-regex
    const splitTail = data.match(/\x1b(?:\[\??[0-9]{0,4})?$/);
    if (splitTail) {
      session._altScreenSeqCarry = splitTail[0];
      data = data.slice(0, -splitTail[0].length);
      if (!data) return;
    }
    // eslint-disable-next-line no-control-regex
    data = data.replace(/\x1b\[\?(?:47|1047|1049)[hl]/g, '');
    if (fullStrip) {
      // eslint-disable-next-line no-control-regex
      data = data.replace(/\x1b\[3J/g, '');
    }
    if (fullStrip || mouseStrip) {
      data = data.replace(
        // eslint-disable-next-line no-control-regex
        /\x1b\[\?(?:1000|1001|1002|1003|1005|1006|1007)[hl]/g,
        (seq) => {
          recordStrippedMouseMode(session, seq);
          return '';
        }
      );
    }
  }

  // Scan terminal output for attachment requests. `conclavehub://attach?...` is an
  // explicit magic link (all modes); Codex generated images report
  // `Saved to: file://...` — that scanner (and its relaxed trust policy) is
  // only enabled for codex-mode sessions. The web server applies the trust
  // boundary for each request source.
  // Codex is the only CLI that announces generated artifacts in its pane output, and it
  // is also the only one whose transcript is a rollout file — one implies the other.
  const attachmentRequests = parseTerminalAttachmentRequests(data, {
    codexArtifacts: getCli(session.mode)?.capabilities.transcript === 'codex-rollout',
  });
  for (const request of attachmentRequests) {
    const seenKey = `${request.source}:${request.path}`;
    if (session._attachmentMagicSeen.has(seenKey)) continue;
    session._attachmentMagicSeen.add(seenKey);
    if (session._attachmentMagicSeen.size > 200) {
      const oldest = session._attachmentMagicSeen.values().next().value;
      if (oldest) session._attachmentMagicSeen.delete(oldest);
    }
    session.emit('attachmentRequested', {
      sessionId: session.id,
      path: request.path,
      source: request.source,
      timestamp: Date.now(),
    });
  }

  // BufferAccumulator handles auto-trimming when max size exceeded
  session._terminalBuffer.append(data);
  session._markActivity();
  session.emit('terminal', data);
  session.emit('output', data);
}

/**
 * Process expensive parsers (ANSI strip, Ralph, bash tool, token, CLI info).
 * Called on a throttled schedule (every EXPENSIVE_PROCESS_INTERVAL_MS) instead of on every
 * PTY data chunk. Receives accumulated raw data to process in one batch.
 */
export function processExpensiveParsers(session: Host, rawData: string): void {
  // Lazy ANSI strip: only compute cleanData when a consumer actually needs it.
  let _cleanData: string | null = null;
  const getCleanData = (): string => {
    if (_cleanData === null) {
      _cleanData = rawData.replace(ANSI_ESCAPE_PATTERN_FULL, '');
    }
    return _cleanData;
  };

  // Work detection by status line, ahead of the external-CLI gate below. The pattern
  // comes from the CLI's own registry entry, so this is the one parser here that is not
  // Claude-specific — and it sat under that gate, which is why an external CLI reported
  // itself idle through an entire turn. Guarded on the descriptor so a CLI without one
  // still skips the ANSI strip the gate used to save it.
  if (!session._isWorking && getCli(session.mode)?.capabilities.workDetect) {
    if (session._workingLinePattern().test(getCleanData())) session._markWorking();
  }

  // Skip Claude-specific parsers for external CLI sessions (Ralph tracker,
  // BashToolParser, token + CLI-info parsing all depend on Claude's output format).
  if (isExternalCliMode(session.mode)) return;

  // Forward to Ralph tracker to detect Ralph loops and todos
  // (opencode sessions already returned early at line 1209)
  if (session._ralphTracker.enabled || !session._ralphTracker.autoEnableDisabled) {
    session._ralphTracker.processCleanData(getCleanData());
  }

  // Forward to Bash tool parser to detect file-viewing commands
  if (session._bashToolParser.enabled) {
    session._bashToolParser.processCleanData(getCleanData());
  }

  // Usage-limit pause detection (auto-resume on usage limit)
  if (session._autoOps.autoResumeEnabled) {
    session._autoOps.processCleanData(getCleanData());
  }

  // Parse token count from status line (e.g., "123.4k tokens" or "5234 tokens")
  if (rawData.includes('token')) {
    session.parseTokensFromStatusLine(getCleanData());
  }

  // Parse Claude Code CLI info (version, model, account type) from startup
  if (!session._cliInfoParsed) {
    session.parseClaudeCodeInfo(getCleanData());
  }

  // Legacy gerunds, Claude-only. The status-line pattern above already ran for every
  // CLI that declares one, so this adds only the older wording. Current Claude
  // randomizes the word ("Actualizing…", "Finagling…"), so these catch a fraction of
  // turns; the pattern above and the activity streak carry the rest.
  if (!session._isWorking) {
    const cleanData = getCleanData();
    if (
      cleanData.includes('Thinking') ||
      cleanData.includes('Writing') ||
      cleanData.includes('Reading') ||
      cleanData.includes('Running')
    ) {
      session._markWorking();
    }
  }
}
