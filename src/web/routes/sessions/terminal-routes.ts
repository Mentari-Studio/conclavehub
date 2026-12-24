/**
 * @fileoverview The terminal buffer of a session and its per-session switches.
 */
import { type SessionRouteContext } from './shared.js';
import { ApiErrorCode, createErrorResponse, type SessionMode } from '../../../types.js';
import { isAltScreenStripMode, isMuxAltScreenOnlyStripMode, isMuxMouseStripMode } from '../../../session.js';
import { performance } from 'node:perf_hooks';
import {
  canAccessOwned,
  findSessionOrFail,
  getAuthUser,
  parseBody,
  persistAndBroadcastSession,
} from '../../route-helpers.js';
import { type PaneCaptureOptions } from '../../../mux-interface.js';
import { fetchRemoteScrollback } from '../../../remote-pane-history.js';
import { getCli } from '../../../config/cli-registry/registry.js';
import {
  AutoClearSchema,
  AutoCompactSchema,
  AutoResumeSchema,
  FlickerFilterSchema,
  GitFetchSettingsSchema,
  ImageWatcherSchema,
  KeepWarmSchema,
  PinSessionSchema,
} from '../../schemas.js';
import { SseEvent } from '../../sse-events.js';
import { imageWatcher } from '../../../image-watcher.js';
import { FastifyInstance } from 'fastify';

// Pre-compiled regex for terminal buffer cleaning (avoids per-request compilation)
// eslint-disable-next-line no-control-regex
const CLAUDE_BANNER_PATTERN = /\x1b\[1mClaud/;

// eslint-disable-next-line no-control-regex
const CTRL_L_PATTERN = /\x0c/g;

const LEADING_WHITESPACE_PATTERN = /^[\s\r\n]+/;

/**
 * Match xterm alternate-screen mode toggles + the standalone scrollback-erase.
 *
 * - DECSET/DECRST 47, 1047, 1049 = enter/exit alternate screen buffer
 *   (1049 also saves cursor and clears the alt buffer).
 * - CSI 3 J = erase saved lines (scrollback).
 *
 * Codex AND Claude Code emit `\x1b[?1049h` and clear-scrollback sequences (the
 * latter intermittently, e.g. full-screen pickers/dialogs). xterm.js obeys them
 * by switching to the alt buffer (no native scrollback) and wiping saved lines,
 * so the user's conversation history disappears on every tab switch / pane
 * refresh (and scroll-up breaks live). Stripping these from the replayed byte
 * stream keeps everything in the main buffer with scrollback intact. Mirrors the
 * live-stream strip in Session._handleTerminalOutput (isAltScreenStripMode).
 */
// eslint-disable-next-line no-control-regex
const ALT_SCREEN_TOGGLE_PATTERN = /\x1b\[\?(?:47|1047|1049)[hl]/g;

// eslint-disable-next-line no-control-regex
const ERASE_SCROLLBACK_PATTERN = /\x1b\[3J/g;

// Mouse-tracking enables (X10/button/any-event/UTF-8/SGR/alt-scroll) — once on,
// xterm.js forwards wheel events to the app instead of scrolling the viewport.
// Live streams are stripped at the source, but buffers persisted BEFORE that
// strip existed can still carry them; strip on replay for parity.
// eslint-disable-next-line no-control-regex
const MOUSE_TRACKING_PATTERN = /\x1b\[\?(?:1000|1001|1002|1003|1005|1006|1007)[hl]/g;

/**
 * The replay half of the strip parity triangle: what `_handleTerminalOutput` (session.ts)
 * removes from the live stream, removed again from a stored buffer before it is replayed,
 * because a buffer recorded before the live-side strip existed (or by an older server)
 * still carries the sequences, and one replayed enable is enough to re-park xterm.
 *
 * - `strip-full` (claude/codex/gemini): alt-screen toggles, `3J` and mouse DECSETs.
 *   xterm obeys the toggles by switching to its scrollback-less alt buffer and wiping
 *   saved lines, so history disappeared on tab switch.
 * - `strip-mux-and-mouse` (tmux-backed): alt-screen toggles and mouse DECSETs.
 *   A replayed tracking enable parks xterm in report mode, where a drag goes to the CLI
 *   instead of selecting text (and Ctrl+C without a selection is opencode's app_exit).
 *   `3J` stays: a TUI is not a `clear` consumer.
 * - every other mode, tmux-backed: tmux's own client smcup only (#205).
 *
 * Exported so the parity with the live strip is a test (claude-scrollback-strip.test.ts).
 */
export function stripReplayBuffer(buffer: string, mode: SessionMode, usesMux: boolean): string {
  if (isAltScreenStripMode(mode)) {
    return buffer
      .replace(ALT_SCREEN_TOGGLE_PATTERN, '')
      .replace(ERASE_SCROLLBACK_PATTERN, '')
      .replace(MOUSE_TRACKING_PATTERN, '');
  }
  if (isMuxMouseStripMode(mode, usesMux)) {
    return buffer.replace(ALT_SCREEN_TOGGLE_PATTERN, '').replace(MOUSE_TRACKING_PATTERN, '');
  }
  if (isMuxAltScreenOnlyStripMode(mode, usesMux)) return buffer.replace(ALT_SCREEN_TOGGLE_PATTERN, '');
  return buffer;
}

/**
 * Strip redundant Ink spinner/status-bar redraw frames from the terminal buffer.
 * Ink (Claude Code's TUI) uses absolute cursor positioning (CSI n d = VPA) to animate
 * the spinner and update the status bar. During long thinking phases, these frames
 * accumulate to 500KB+ of repeated overwrites to the same rows.
 *
 * Strategy: detect "redraw clusters" — dense runs of VPA escapes where each is within
 * FRAME_GAP bytes of the previous (i.e. continuous rerendering of the same UI region).
 * Collapse each big cluster down to just the bytes from its last VPA onwards (the final
 * frame). Content *between* clusters (Claude's streamed response text) is preserved.
 *
 * Without clustering, a single first-VPA-finds-all approach would discard the entire
 * conversation after Claude's first render — losing 100KB+ of legitimate scrollback.
 */
export function stripInkRedrawBloat(buffer: string): string {
  // eslint-disable-next-line no-control-regex
  const vpaRe = /\x1b\[\d+d/g;
  const positions: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = vpaRe.exec(buffer)) !== null) {
    positions.push(m.index);
  }
  if (positions.length < 10) return buffer; // Too few VPAs to be bloat

  // Group consecutive VPAs into clusters separated by gaps > FRAME_GAP.
  // Within a cluster, VPAs are close together (continuous rerenders).
  // Between clusters, real terminal output (response text) lives.
  const FRAME_GAP = 8 * 1024; // 8KB — one Ink frame is typically 1-4KB
  const MIN_BLOAT_SIZE = 32 * 1024; // Only collapse clusters spanning >= 32KB

  const clusters: { start: number; end: number }[] = [];
  let cs = positions[0];
  let ce = positions[0];
  for (let i = 1; i < positions.length; i++) {
    if (positions[i] - ce <= FRAME_GAP) {
      ce = positions[i];
    } else {
      clusters.push({ start: cs, end: ce });
      cs = positions[i];
      ce = positions[i];
    }
  }
  clusters.push({ start: cs, end: ce });

  // For each big cluster, replace [start..end] with the bytes from `end` onwards
  // (which contains the last frame's content up to where the next cluster, or
  // post-cluster content, begins).
  const parts: string[] = [];
  let cursor = 0;
  for (const cl of clusters) {
    if (cl.end - cl.start < MIN_BLOAT_SIZE) continue;
    parts.push(buffer.slice(cursor, cl.start));
    cursor = cl.end;
  }
  parts.push(buffer.slice(cursor));
  return parts.join('');
}

/**
 * The tmux history lines a full capture may read (`capture-pane -S -<n>`): the
 * optional `lines` query parameter, an integer of at least 1, never more than
 * the configured history limit; absent or malformed, the limit itself, as
 * before. A grid tile sends its own scrollback size: its xterm keeps no more
 * than that, while a capture of the whole history (tens of thousands of lines,
 * cut to `tail` only afterwards) is synchronous work on this event loop.
 */
function captureHistoryLines(raw: string | undefined, historyLimit: number): number {
  if (typeof raw !== 'string' || !/^\d{1,9}$/.test(raw)) return historyLimit;
  const lines = Number(raw);
  return lines >= 1 ? Math.min(lines, historyLimit) : historyLimit;
}

export function registerSessionTerminalRoutes(app: FastifyInstance, ctx: SessionRouteContext): void {
  // ========== Get Terminal Buffer ==========

  // Query params:
  //   tail=<bytes> - Only return last N bytes (faster initial load)
  //   full=1       - Explicitly request the entire tmux scrollback (COD-47)
  //   alt=recording - With full=1: if the pane is in the alternate screen, load
  //                  the visible frame over the byte recording instead
  app.get('/api/sessions/:id/terminal', async (req, reply) => {
    const routeStartedAt = performance.now();
    const { id } = req.params as { id: string };
    const query = req.query as { tail?: string; full?: string; lines?: string; alt?: string };
    const session = findSessionOrFail(ctx, id, req);

    // `full=1` is the EXPLICIT full-history signal (COD-47): capture the ENTIRE
    // tmux scrollback so history beyond the server byte buffer can be recovered.
    // Requests WITHOUT it — shell selection/tab switches (`tail=`) and legacy
    // no-param callers — keep the fast visible-frame capture.
    const tailBytes = query.tail ? parseInt(query.tail, 10) : 0;
    let isFullReload = query.full === '1' || query.full === 'true';
    const { tmuxHistoryLimit, terminalBufferMaxBytes } = await ctx.getTerminalHistoryConfig();

    // Prepend the live tmux pane buffer so tab-switch replay shows the current
    // on-screen frame, not just the accumulated byte history. This matters for
    // TUI modes (codex/opencode) that repaint only their latest frame: the
    // accumulated buffer alone replays as the idle banner. We clear the viewport
    // (`\x1b[H\x1b[2J`) between the history and the live pane so they don't
    // overlap. `captureActivePaneBuffer` is a no-op ('') under test mode and
    // returns null when unavailable, in which case we fall back to history.
    const muxName = session.muxName;
    const captureStartedAt = performance.now();
    // The visible path used to pass no options at all. It passes one now for a
    // single reason: `capturedGeometry` comes BACK on it, and the response has
    // to tell the client what size the frame it is about to render was built
    // for. See PaneCaptureOptions.capturedGeometry.
    // `lines` bounds only the history a FULL capture reads; the visible-frame
    // path reads no history and is untouched by it.
    let captureOpts: PaneCaptureOptions = isFullReload
      ? {
          fullHistory: true,
          historyLimitLines: captureHistoryLines(query.lines, tmuxHistoryLimit),
          maxCaptureBytes: terminalBufferMaxBytes,
        }
      : {};
    // A remote session's local pane only sees the remote tmux client's repaints,
    // so its own scrollback is a fraction of the real one: read that from the
    // remote tmux and splice it above the local frame. Null (host unreachable,
    // no remote session, back-off) keeps the local capture as before.
    if (isFullReload && session.remote && muxName && captureOpts.historyLimitLines !== undefined) {
      const remoteScrollback = await fetchRemoteScrollback(
        session.remote,
        session.id,
        captureOpts.historyLimitLines,
        terminalBufferMaxBytes
      );
      if (remoteScrollback !== null) {
        captureOpts.scrollbackOverride = remoteScrollback.scrollback;
        captureOpts.scrollbackOverrideScreen = remoteScrollback.screen;
      }
    }
    const capture = (opts: PaneCaptureOptions): string | null =>
      muxName && typeof ctx.mux.captureActivePaneBuffer === 'function'
        ? ctx.mux.captureActivePaneBuffer(muxName, opts)
        : null;
    let liveMuxBuffer = capture(captureOpts);
    // tmux adds no history while a pane is in the alternate screen, and a
    // nested tmux client (a remote SSH or Docker case, or `tmux` run by hand
    // in a shell) holds its pane there for good, so the full capture above is
    // one screen plus whatever came before. The byte recording still carries
    // the scrollback, so a caller that opts in (a shell's automatic load,
    // `alt=recording`) gets the old visible-frame load over it, tailed, rather
    // than losing everything above the screen. `alternate_on` cannot tell a
    // nested tmux from vim or less, so those take this path too while open:
    // the load the shell had before tmux-rendered loads existed. Not when the
    // history came from the remote tmux (`scrollbackOverride`): a remote pane is
    // in the alternate screen only because it hosts that tmux's client, and
    // the fallback would throw the remote scrollback away.
    if (
      isFullReload &&
      query.alt === 'recording' &&
      captureOpts.scrollbackOverride === undefined &&
      captureOpts.capturedAlternateOn === true
    ) {
      isFullReload = false;
      captureOpts = {};
      liveMuxBuffer = capture(captureOpts);
    }
    const captureFinishedAt = performance.now();
    const hasLiveMuxBuffer = liveMuxBuffer !== null && liveMuxBuffer.length > 0;
    const source: 'history' | 'mux-visible' | 'mux-full-history' = hasLiveMuxBuffer
      ? isFullReload
        ? 'mux-full-history'
        : 'mux-visible'
      : 'history';
    // What the three row-preserving skips below must key on. `isFullReload` is
    // only what the CLIENT ASKED FOR: when the capture comes back null — ENOBUFS,
    // a timeout, a vanished pane, or a session with no mux at all — rawBuffer
    // falls back to the byte history, which is a stream of successive frames with
    // no row alignment to protect and every reason to be stripped.
    const isFullCapture = isFullReload && hasLiveMuxBuffer;
    let rawBuffer: string;
    if (liveMuxBuffer !== null && liveMuxBuffer.length > 0) {
      // Full-history capture is the RENDERED form of everything already in the
      // byte buffer (up to tmux eviction) — return it alone. Prepending the byte
      // history would replay the whole conversation twice: `\x1b[2J` clears only
      // the viewport, not xterm scrollback. The history+clear+frame concat stays
      // for the visible-frame path, where the single pane frame lacks history.
      rawBuffer = isFullReload
        ? liveMuxBuffer
        : session.terminalBufferLength > 0
          ? `${session.terminalBuffer}\x1b[H\x1b[2J${liveMuxBuffer}`
          : liveMuxBuffer;
    } else {
      rawBuffer = session.terminalBuffer;
    }
    const fullSize = rawBuffer.length;
    let truncated = false;
    // WHY the reason and not just the boolean (#258): `truncated` is set at two
    // sites that mean opposite things to a user. 'tail' is an intentional
    // partial replay and the rest is still retained, so a `full=1` pull recovers
    // it. 'capped' means we hit the byte ceiling — and on a full-history capture
    // that is already everything tmux holds, so the oldest output is genuinely
    // out of reach rather than one click away. Collapsing both into one flag is
    // why the UI could only ever say "truncated for performance".
    let truncationReason: 'capped' | 'tail' | null = null;
    let cleanBuffer: string;

    // A `lines=` bound shallower than tmux's history left the older lines in
    // tmux: an intentional partial read, so 'tail', and a later pull with a
    // deeper (or no) bound recovers them. Without this a bounded window looks
    // like the whole history to the client. The byte cap below still wins.
    // Only a bound the CLIENT set and below the configured ceiling counts:
    // without `lines=` the bound is the ceiling itself, and on tmux before 3.7
    // a live pane can hold more than a lowered ceiling, which no request can
    // read, so calling that a recoverable cut would offer a button that can
    // never return more.
    // `historyLinesCut` tells the client this happened, apart from any byte
    // cut below: `fullSize` counts only what tmux returned, so the bytes a
    // later `tail` cut are not all that is left, and the client must not name
    // them as the remainder.
    const capturedHistoryLines = captureOpts.capturedHistoryLines;
    const historyLinesCut =
      isFullCapture &&
      captureOpts.historyLimitLines !== undefined &&
      captureOpts.historyLimitLines < tmuxHistoryLimit &&
      capturedHistoryLines !== undefined &&
      capturedHistoryLines > captureOpts.historyLimitLines;
    if (historyLinesCut) {
      truncated = true;
      truncationReason = 'tail';
    }

    // Cap the payload EARLY — before the regex normalization passes below run
    // over it. A full-history tmux capture can be tens of MB of scrollback;
    // normalizing all of it would stall the event loop only to discard most
    // bytes anyway. Keep the most RECENT bytes (slice from the end) and align
    // to a line boundary so we never start mid-ANSI-escape.
    if (terminalBufferMaxBytes > 0 && rawBuffer.length > terminalBufferMaxBytes) {
      rawBuffer = rawBuffer.slice(-terminalBufferMaxBytes);
      truncated = true;
      truncationReason = 'capped';
      const capNewline = rawBuffer.indexOf('\n');
      if (capNewline > 0 && capNewline < 4096) {
        rawBuffer = rawBuffer.slice(capNewline + 1);
      }
    }

    // Strip redundant Ink spinner/status redraws BEFORE tailing.
    // During long thinking phases, Ink rewrites the same rows thousands of times
    // (500KB+). Without stripping, tail mode returns only spinner frames and
    // the terminal appears empty when switching tabs.
    // A full reload's buffer IS the rendered pane, one line per screen row, and
    // it ends with an absolute cursor move back to the pane's own position.
    // Every transform below that can DELETE A LINE would shift the rows out from
    // under that position, leaving the caret a row off — on the composer's
    // border rather than its input line. Redraw-bloat stripping exists for a
    // byte stream of successive frames; a capture holds no successive frames.
    let strippedBuffer =
      isFullCapture || getCli(session.mode)?.capabilities.stripInkBloat === false
        ? rawBuffer
        : stripInkRedrawBloat(rawBuffer);

    // Same strip as the live stream (session.ts), so a buffer recorded before the
    // live-side strip existed cannot re-park xterm on replay. See stripReplayBuffer.
    strippedBuffer = stripReplayBuffer(strippedBuffer, session.mode, session.usesMux);

    if (tailBytes > 0 && strippedBuffer.length > tailBytes) {
      // Fast path: tail from the end, skip expensive banner search on full 2MB buffer.
      // Banner is near the top and gets discarded by tail anyway.
      cleanBuffer = strippedBuffer.slice(-tailBytes);
      truncated = true;
      // 'capped' already means the oldest bytes are gone for good; a tail cut on
      // top of it does not soften that, so the stronger reason wins.
      truncationReason ??= 'tail';
      // Avoid starting mid-ANSI-escape: find first newline within the first 4KB
      // and start from there. This prevents xterm.js from parsing a partial escape
      // sequence which corrupts cursor position for all subsequent Ink redraws.
      const firstNewline = cleanBuffer.indexOf('\n');
      if (firstNewline > 0 && firstNewline < 4096) {
        cleanBuffer = cleanBuffer.slice(firstNewline + 1);
      }
    } else {
      // Full buffer: clean junk before actual Claude content
      cleanBuffer = strippedBuffer;

      // Find where Claude banner starts (has color codes before "Claude")
      // Skipped for a full reload: the banner sits at whatever row the pane has
      // it, and cutting to it would drop the blank rows above and move every
      // row up by that many.
      const claudeMatch = isFullCapture ? null : cleanBuffer.match(CLAUDE_BANNER_PATTERN);
      if (claudeMatch && claudeMatch.index !== undefined && claudeMatch.index > 0) {
        let lineStart = claudeMatch.index;
        while (lineStart > 0 && cleanBuffer[lineStart - 1] !== '\n') {
          lineStart--;
        }
        cleanBuffer = cleanBuffer.slice(lineStart);
      }
    }

    // Remove Ctrl+L and leading whitespace (cheap on tailed subset)
    // Leading whitespace goes too, except on a full reload where a leading
    // blank line is the pane's own first row and dropping it shifts every row
    // up by one.
    cleanBuffer = cleanBuffer.replace(CTRL_L_PATTERN, '');
    if (!isFullCapture) cleanBuffer = cleanBuffer.replace(LEADING_WHITESPACE_PATTERN, '');

    const finishedAt = performance.now();
    reply.header(
      'Server-Timing',
      `capture;dur=${(captureFinishedAt - captureStartedAt).toFixed(1)}, ` +
        `prepare;dur=${(finishedAt - captureFinishedAt).toFixed(1)}, ` +
        `total;dur=${(finishedAt - routeStartedAt).toFixed(1)}`
    );

    return {
      terminalBuffer: cleanBuffer,
      status: session.status,
      fullSize,
      truncated,
      truncationReason,
      // The `lines=` bound left older lines in tmux (see above): the remainder
      // is more than `fullSize - retainedBytes`, by an amount unknown here.
      historyLinesCut,
      // `retainedBytes` is what this response actually carries; `fullSize` is
      // what existed before the cut. The gap is what the indicator reports.
      retainedBytes: cleanBuffer.length,
      source,
      // The pane geometry this frame was drawn for. A visible-frame capture
      // positions every row absolutely, so a client whose terminal has fewer
      // rows than this overwrites its last line with the overflow and loses
      // the rows underneath. The client compares these against its own size.
      //
      // BOTH FIELDS ARE ABSENT unless this response really carries a capture,
      // and that is the honest answer rather than a gap to paper over. Two
      // separate things can leave a frame unpositioned. The cursor query is
      // what produces the absolute addressing in the first place, so a capture
      // that lost it returned a raw frame with no row positioning in it. And a
      // capture can report geometry and STILL hand back nothing: the
      // full-history path returns '' for a pane holding nothing visible, which
      // drops `source` to `history` while `capturedGeometry` is already
      // written, so the geometry has to be suppressed HERE rather than trusted
      // to be missing. Naming a size for a body that is the byte stream would
      // describe a frame that was never drawn and invite the client to repair
      // damage that does not exist.
      captureCols: hasLiveMuxBuffer ? captureOpts.capturedGeometry?.cols : undefined,
      captureRows: hasLiveMuxBuffer ? captureOpts.capturedGeometry?.rows : undefined,
      // Rows tmux holds above the visible frame, which is the most a `full=1`
      // pull can add. `truncated` measures the BYTE stream, and for a pane that
      // keeps no scrollback (a fullscreen CLI in the alternate screen) the bytes
      // a tail cut drops are old repaints that no request can bring back, so a
      // client must not offer to load them. Absent when the pane was not read,
      // and for a remote session: its local pane hosts the remote tmux client in
      // the alternate screen, so it always reports 0, while a `full=1` load reads
      // the real scrollback from the remote tmux (`fetchRemoteScrollback`).
      paneHistoryLines: hasLiveMuxBuffer && !session.remote ? captureOpts.capturedHistoryLines : undefined,
    };
  });

  // ═══════════════════════════════════════════════════════════════
  // Session Settings (auto-clear, auto-compact, image watcher, flicker filter)
  // ═══════════════════════════════════════════════════════════════

  // ========== Auto-Clear ==========

  app.post('/api/sessions/:id/auto-clear', async (req) => {
    const { id } = req.params as { id: string };
    const body = parseBody(AutoClearSchema, req.body, 'Invalid request body');
    const session = findSessionOrFail(ctx, id, req);
    // ⚠️ Separate from the external-CLI gate on purpose: an adopted session's mode
    // can perfectly well BE claude, and this drives the pane of a session someone
    // else is using. Merging the two checks means a future change to the
    // external-CLI rule silently reopens this one.
    if (session.isAdopted) {
      return createErrorResponse(
        ApiErrorCode.INVALID_INPUT,
        'Auto-clear is not available for adopted sessions: ConclaveHub did not start this agent and must not drive it'
      );
    }

    session.setAutoClear(body.enabled, body.threshold);
    persistAndBroadcastSession(ctx, session);

    return {
      success: true,
      data: {
        autoClear: {
          enabled: session.autoClearEnabled,
          threshold: session.autoClearThreshold,
        },
      },
    };
  });

  // ========== Auto-Compact ==========

  app.post('/api/sessions/:id/auto-compact', async (req) => {
    const { id } = req.params as { id: string };
    const body = parseBody(AutoCompactSchema, req.body, 'Invalid request body');
    const session = findSessionOrFail(ctx, id, req);
    // ⚠️ Separate from the external-CLI gate on purpose: an adopted session's mode
    // can perfectly well BE claude, and this drives the pane of a session someone
    // else is using. Merging the two checks means a future change to the
    // external-CLI rule silently reopens this one.
    if (session.isAdopted) {
      return createErrorResponse(
        ApiErrorCode.INVALID_INPUT,
        'Auto-compact is not available for adopted sessions: ConclaveHub did not start this agent and must not drive it'
      );
    }

    session.setAutoCompact(body.enabled, body.threshold, body.prompt);
    persistAndBroadcastSession(ctx, session);

    return {
      success: true,
      data: {
        autoCompact: {
          enabled: session.autoCompactEnabled,
          threshold: session.autoCompactThreshold,
          prompt: session.autoCompactPrompt,
        },
      },
    };
  });

  // ========== Prompt-cache keep-warm ==========

  // Per-session opt-in for the keep-alive nudge (prompt-cache-keepwarm.ts). `enabled: null`
  // clears the choice so the app-wide default applies again. Refused for a CLI that reports
  // no cache telemetry on its statusline: without `expires_at` there is nothing to schedule.
  app.post('/api/sessions/:id/keep-warm', async (req) => {
    const { id } = req.params as { id: string };
    const body = parseBody(KeepWarmSchema, req.body, 'Invalid request body');
    const session = findSessionOrFail(ctx, id, req);
    if (!getCli(session.mode)?.capabilities.statusLineTelemetry) {
      return createErrorResponse(
        ApiErrorCode.INVALID_INPUT,
        'Prompt-cache keep-warm needs the cache telemetry this CLI does not report'
      );
    }

    session.setKeepWarmEnabled(body.enabled ?? undefined);
    // Re-evaluate BEFORE the state broadcast and the response: both carry `keepWarm`, and a
    // page that received the previous status would overwrite the one the toggle just produced.
    await ctx.keepWarm.schedule(id);
    persistAndBroadcastSession(ctx, session);

    return {
      success: true,
      data: {
        keepWarm: {
          enabled: session.keepWarmEnabled ?? null,
          status: session.keepWarm,
        },
      },
    };
  });

  // ========== Git fetch on an interval ==========

  // Per-session override for the fetch interval (src/git-fetch-scheduler.ts), which is what the Session
  // Options rows say it is: two sessions on one folder can hold different choices, and that folder is
  // fetched when the first of them is due. `null` on either field clears this session's choice so the
  // app-wide setting applies again, and a field left out of the body leaves the other half as it was: the
  // Session Options rows save on their own. Refused for a remote or Docker session, exactly as the Git
  // panel excludes them: a container can write to the repository it mounts, so git there would run that
  // repository's own configuration on the host.
  app.post('/api/sessions/:id/git-fetch-settings', async (req) => {
    const { id } = req.params as { id: string };
    const body = parseBody(GitFetchSettingsSchema, req.body, 'Invalid request body');
    const session = findSessionOrFail(ctx, id, req);
    if (session.remote || session.docker || session.isAdopted) {
      return createErrorResponse(
        ApiErrorCode.INVALID_INPUT,
        'Git fetch does not run for remote, Docker or adopted sessions'
      );
    }

    const enabled = 'enabled' in body ? (body.enabled ?? undefined) : session.gitFetchEnabled;
    const intervalSeconds =
      'intervalSeconds' in body ? (body.intervalSeconds ?? undefined) : session.gitFetchIntervalSeconds;
    session.setGitFetchSettings(enabled, intervalSeconds);
    persistAndBroadcastSession(ctx, session);

    return {
      success: true,
      data: {
        gitFetchSettings: {
          enabled: session.gitFetchEnabled ?? null,
          intervalSeconds: session.gitFetchIntervalSeconds ?? null,
        },
      },
    };
  });

  // ========== Auto-Resume (usage-limit pause) ==========

  app.post('/api/sessions/:id/auto-resume', async (req) => {
    const { id } = req.params as { id: string };
    const body = parseBody(AutoResumeSchema, req.body, 'Invalid request body');
    const session = findSessionOrFail(ctx, id, req);
    // ⚠️ Separate from the external-CLI gate on purpose: an adopted session's mode
    // can perfectly well BE claude, and this drives the pane of a session someone
    // else is using. Merging the two checks means a future change to the
    // external-CLI rule silently reopens this one.
    if (session.isAdopted) {
      return createErrorResponse(
        ApiErrorCode.INVALID_INPUT,
        'Auto-resume is not available for adopted sessions: ConclaveHub did not start this agent and must not drive it'
      );
    }

    session.setAutoResume(body.enabled);
    persistAndBroadcastSession(ctx, session);

    return {
      success: true,
      data: {
        autoResume: {
          enabled: session.autoResumeEnabled,
          resumeAt: session.autoResumeAt ?? undefined,
        },
      },
    };
  });

  // ========== Pin (float to top of the session manager list, COD-139) ==========

  app.post('/api/sessions/:id/pin', async (req) => {
    const { id } = req.params as { id: string };
    const body = parseBody(PinSessionSchema, req.body, 'Invalid request body');

    const session = ctx.sessions.get(id);
    if (session) {
      if (!canAccessOwned(getAuthUser(req), session.owner)) {
        return createErrorResponse(ApiErrorCode.NOT_FOUND, `Session ${id} not found`);
      }
      session.setPinned(body.pinned);
      // Persist + broadcast session:updated (keeps tabs/state consistent), then a
      // dedicated session:pinned event so the session manager list re-sorts live.
      persistAndBroadcastSession(ctx, session);
      ctx.broadcast(SseEvent.SessionPinned, {
        id,
        pinned: session.pinned,
        pinnedAt: session.pinnedAt ?? undefined,
      });

      return {
        success: true,
        data: {
          pinned: session.pinned,
          pinnedAt: session.pinnedAt ?? undefined,
        },
      };
    }

    // COD-142 keeps a pinned session's record after kill (demoteOrRemoveSession),
    // so pin toggles must also work WITHOUT a live Session — otherwise a
    // pinned-then-killed record could never be unpinned (cleanup skips pinned
    // records, and the record has no live session to route through).
    const persisted = ctx.store.getSession(id);
    if (!persisted || !canAccessOwned(getAuthUser(req), persisted.owner)) {
      return createErrorResponse(ApiErrorCode.NOT_FOUND, `Session ${id} not found`);
    }
    const pinnedAt = body.pinned ? Date.now() : undefined;
    ctx.store.setSession(id, { ...persisted, pinned: body.pinned || undefined, pinnedAt });
    ctx.broadcast(SseEvent.SessionPinned, { id, pinned: body.pinned, pinnedAt });
    return { success: true, data: { pinned: body.pinned, pinnedAt } };
  });

  // ========== Image Watcher ==========

  app.post('/api/sessions/:id/image-watcher', async (req) => {
    const { id } = req.params as { id: string };
    const body = parseBody(ImageWatcherSchema, req.body, 'Invalid request body');
    const session = findSessionOrFail(ctx, id, req);
    // A remote session's workingDir is a path on the remote host; the watcher would watch it on the
    // LOCAL disk (a missing folder, or a same-named local one whose images are not the session's).
    if (body.enabled && session.remote) {
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Image watching does not run for remote sessions');
    }
    // An adopted session's folder is the neutral wrapper folder, not the foreign pane's work.
    if (body.enabled && session.isAdopted) {
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Image watching does not run for adopted sessions');
    }

    if (body.enabled) {
      imageWatcher.watchSession(session.id, session.workingDir);
    } else {
      imageWatcher.unwatchSession(session.id);
    }

    // Store state on session for persistence
    session.imageWatcherEnabled = body.enabled;
    ctx.persistSessionState(session);

    return {
      success: true,
      data: {
        imageWatcherEnabled: body.enabled,
      },
    };
  });

  // ========== Flicker Filter ==========

  app.post('/api/sessions/:id/flicker-filter', async (req) => {
    const { id } = req.params as { id: string };
    const body = parseBody(FlickerFilterSchema, req.body, 'Invalid request body');
    const session = findSessionOrFail(ctx, id, req);

    session.flickerFilterEnabled = body.enabled;
    persistAndBroadcastSession(ctx, session);

    return {
      success: true,
      data: {
        flickerFilterEnabled: body.enabled,
      },
    };
  });
}
