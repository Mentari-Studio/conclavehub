/**
 * @fileoverview `conclavehub tui`: the full-screen dashboard plus the two
 * non-interactive fast paths (`--list`, `<n|name>`).
 *
 * This is the IO half of `src/tui/`: it owns the terminal, the timers, stdin
 * and the tmux handoff. Every decision it makes that can be stated as a
 * function of its inputs lives at the top of this file as an exported pure
 * helper (attach planning, the kill confirmation, footer selection, the
 * repaint test, degraded-row building), because none of those can be tested
 * through a real terminal.
 *
 * TERMINAL LIFECYCLE is the part users judge. A TUI that dies leaving the
 * terminal in raw mode with a hidden cursor is unusable until the user types a
 * blind `reset`, so `leave()` is idempotent and runs from every exit path there
 * is: normal quit, SIGINT/SIGTERM, and a `process.on('exit')` backstop that
 * fires even when someone else's handler calls `process.exit()`. The fatal
 * handlers are installed with `prependListener` on purpose: `src/index.ts`
 * already handles `uncaughtException` by exiting, and a listener registered
 * after it would never run.
 *
 * ATTACH is a handoff, never a proxy: the screen is fully restored and tmux
 * gets the real terminal (`stdio: 'inherit'`), so mouse, paste and colors are
 * tmux's own. Inside tmux on the same socket there is nothing to hand off to,
 * so the TUI issues `switch-client` and EXITS: the client it would draw on is
 * now showing the target session, and a dashboard nobody can see must not keep
 * polling the server.
 *
 * REPAINT POLICY: on state change (the model's revision), on resize, and on a
 * 500ms tick that runs only while a WORKING row is on screen (the glyph
 * animates). An idle dashboard writes nothing at all. The preview's own 1s poll
 * obeys the same rule: an unchanged tail never reaches the model, so it cannot
 * bump the revision and cannot repaint.
 *
 * ANSWERING A DIALOG goes through `POST /api/approvals/:id/answer` and nothing
 * else. That route re-captures the pane before it sends a keystroke and refuses
 * with 409 when the dialog has moved on, which is the only reason it is safe to
 * bind a single digit to it; a blind `send-keys` from here would type into
 * whatever now has focus.
 *
 * NOT HERE YET (phase 3 of docs/tui-plan.md): mouse support, the `--pick` popup
 * switcher, the opt-in attach status line, OSC 9 notifications, and resuming a
 * RECENT row.
 *
 * @module tui/tui-app
 */
import {
  type TuiApprovalAnswer,
  TuiClient,
  type TuiEventStream,
  type TuiLiveSessionMetrics,
  type TuiPlanUsage,
  type TuiQuickStartOptions,
  type TuiTmuxSession,
} from './tui-client.js';
import { type TuiGlyphTier, type TuiPickerItem, type TuiPreview, type TuiRow } from './tui-types.js';
import {
  buildSearchEntries,
  createTuiModel,
  firstSearchIndex,
  moveSearchIndex,
  type TuiModelStore,
} from './tui-model.js';
import { createKeyParser, type TuiInputEvent, type TuiKeyParser } from './tui-keys.js';
import {
  COMPOSER_PREFIX,
  composerCursorCell,
  detectGlyphTier,
  digestCapacity,
  formatPlanUsage,
  glyphsFor,
  renderFrame,
  rowLabel,
  STATE_WORDS,
  type TuiGlyphSet,
  type TuiRenderOptions,
} from './tui-render.js';
import { CONCLAVEHUB_INSTANCE, resolveTmuxSocketName } from '../config/instance.js';
import { getErrorMessage } from '../types/api.js';
import { palette, table, tint } from '../cli-style.js';
import { hostname as osHostname } from 'node:os';
import { type ApprovalItem } from '../web/approval-inbox.js';
import { approvalAnswerForKey, newApprovalIds } from './tui-approvals.js';
import { dropSeveredEscape, foldPreviewGlyphs, toDisplayLines } from './tui-ansi.js';
import { computeLayout, needsBanner, type TuiLayout } from './tui-layout.js';
import { composerScroll, composerStep, composerText, createComposer, type TuiComposerState } from './tui-composer.js';
import { formatAwayDigest } from './tui-digest.js';
import { spawnSync } from 'node:child_process';
import {
  BELL,
  CURSOR_HIDE,
  CURSOR_SHOW,
  SYNC_BEGIN,
  SYNC_END,
  TerminalScreen,
  type TuiStdin,
  type TuiStdout,
} from './app/screen.js';
import {
  beginAttachHandoff,
  nextSessionName,
  ONE_KEY_DETACH,
  planAttach,
  planResume,
  type TuiAttachTab,
} from './app/attach.js';
import {
  applyLiveMetrics,
  applyMuxNames,
  buildListLines,
  previewIntervalMs,
  previewNoteFor,
  resyncDelayMs,
  sameFrame,
  samePreview,
  shouldAnimate,
  shouldFetchPreview,
  snapshot,
  STATE_TONE,
  tmuxRowsToSessions,
  truncateLabel,
  type TuiFrameKey,
  UNIFIED_LIMIT,
} from './app/list.js';
import { confirmKillStep, footerKeysFor, helpKeysFor, isSelfSession, type TuiKeymapContext } from './app/keymap.js';
import chalk from 'chalk';

export {
  tmuxSocketFromEnv,
  planAttach,
  formatPrefixKey,
  ONE_KEY_DETACH,
  heldCtrlAlias,
  detachChord,
  buildAttachBanner,
  buildAttachTabs,
  nextSessionName,
  planResume,
  beginAttachHandoff,
} from './app/attach.js';
export { isSelfSession, confirmKillStep, footerKeysFor, helpKeysFor } from './app/keymap.js';
export {
  shouldFetchPreview,
  previewNoteFor,
  resyncDelayMs,
  previewIntervalMs,
  samePreview,
  sameFrame,
  shouldAnimate,
  tmuxRowsToSessions,
  applyMuxNames,
  applyLiveMetrics,
  buildListLines,
} from './app/list.js';
export { type TuiStdin, type TuiStdout } from './app/screen.js';

// ─────────────────────────────────────────────────────────────────────────────
// Timing
// ─────────────────────────────────────────────────────────────────────────────

/** How long a lone ESC waits for the rest of a sequence before it counts as Escape. */
const ESC_FLUSH_MS = 30;

/** Animation period. Two frames a second is what the plan's WORKING glyph asks for. */
const TICK_MS = 500;

/** Poll period once the client reports SSE is not carrying events. */
const POLL_INTERVAL_MS = 2_000;

/** Degraded mode re-probes this often, so a server that starts upgrades the TUI live. */
const REPROBE_INTERVAL_MS = 10_000;

/** Tail size. Enough for a tall pane's last screens, small enough to poll every second. */
const PREVIEW_TAIL_BYTES = 12 * 1024;

/** Lines kept from a tail. The pane shows a fraction of these; the rest is headroom. */
const PREVIEW_MAX_LINES = 200;

/** Quiet time after the last keystroke before the search query goes to the server. */
const SEARCH_DEBOUNCE_MS = 250;

const SEARCH_LIMIT = 40;

/** How long a "sent" style notice stays up before it clears itself. */
const NOTICE_MS = 1_500;

/**
 * How long a resumed session gets to grow a tmux pane before the TUI stops
 * waiting and simply selects its row. Generous: `POST /interactive` spawns the
 * CLI, and a cold claude start is seconds, not milliseconds.
 */
const RESUME_PANE_TIMEOUT_MS = 8_000;

const RESUME_PANE_POLL_MS = 250;

/** History rows are labelled by their whole opening prompt; the notice shows a slice of it. */
const RESUME_NOTICE_WIDTH = 48;

/** Approval ids remembered for the bell before the set is rebuilt from what is pending. */
const SEEN_APPROVAL_CAP = 500;

// ─────────────────────────────────────────────────────────────────────────────
// Session modes offered by the new-session picker
// ─────────────────────────────────────────────────────────────────────────────

type TuiRunMode = NonNullable<TuiQuickStartOptions['mode']>;

const MODE_ITEMS: ReadonlyArray<{ id: TuiRunMode; label: string; detail: string }> = [
  { id: 'claude', label: 'claude', detail: 'Claude Code' },
  { id: 'shell', label: 'shell', detail: 'plain shell' },
  { id: 'opencode', label: 'opencode', detail: 'OpenCode' },
  { id: 'codex', label: 'codex', detail: 'OpenAI Codex' },
  { id: 'gemini', label: 'gemini', detail: 'Google Gemini' },
  { id: 'antigravity', label: 'antigravity', detail: 'Google Antigravity' },
  { id: 'pi', label: 'pi', detail: 'pi.dev' },
  { id: 'grok', label: 'grok', detail: 'xAI Grok Build' },
  { id: 'deepseek', label: 'deepseek', detail: 'DeepSeek Harness (dsh)' },
  { id: 'jcode', label: 'jcode', detail: 'jcode' },
];

// ─────────────────────────────────────────────────────────────────────────────
// The app
// ─────────────────────────────────────────────────────────────────────────────

export interface TuiRunOptions {
  stdin?: TuiStdin;
  stdout?: TuiStdout;
  env?: NodeJS.ProcessEnv;
  /** Injected by tests; the default builds one from the environment. */
  client?: TuiClient;
  /** Overrides chalk's detection. Chalk owns it everywhere else (see cli-style). */
  color?: boolean;
}

interface PickerRuntime {
  stage: 'case' | 'mode';
  caseName?: string;
  /** Unfiltered items; the model holds the filtered view the renderer paints. */
  all: TuiPickerItem[];
}

class TuiApp {
  private readonly model: TuiModelStore = createTuiModel();
  private readonly parser: TuiKeyParser = createKeyParser();
  private readonly screen: TerminalScreen;
  private readonly stdin: TuiStdin;
  private readonly stdout: TuiStdout;
  private readonly env: NodeJS.ProcessEnv;
  private readonly client: TuiClient;
  private readonly color: boolean;
  private readonly glyphTier: TuiGlyphTier;
  private readonly glyphs: TuiGlyphSet;
  private readonly socket = resolveTmuxSocketName();
  /**
   * How to leave an attach. Read per attach (F1 may be the user's, a session
   * can override the prefix) and remembered for the help overlay; until the
   * first attach it names F1, what an attach claims unless the user's config
   * already holds it.
   */
  private detachChordLabel: string = ONE_KEY_DETACH;
  /** True for the length of one resume. The only thing standing between a resume and a loop. */
  private resuming = false;

  private stream: TuiEventStream | null = null;
  private tick = 0;
  private lastFrame: TuiFrameKey | null = null;
  private escTimer: NodeJS.Timeout | null = null;
  private tickTimer: NodeJS.Timeout | null = null;
  private resyncTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private probeTimer: NodeJS.Timeout | null = null;
  private previewTimer: NodeJS.Timeout | null = null;
  private searchTimer: NodeJS.Timeout | null = null;
  private noticeTimer: NodeJS.Timeout | null = null;
  private refreshing = false;
  private refreshQueued = false;
  /** When the last refresh STARTED, which is what `resyncDelayMs()` paces off. */
  private lastRefreshAt = 0;
  private picker: PickerRuntime | null = null;
  private pendingSelectId: string | null = null;
  /** Whose tail the preview is currently following; null when nothing is polled. */
  private previewSessionId: string | null = null;
  private previewFetching = false;
  /** Is the tail still worth re-reading? The chained timeout stops when it is not. */
  private previewFollowing = false;
  /** Consecutive tail reads that changed nothing; the poll's backoff counter. */
  private previewQuiet = 0;
  /** Bumped per search so a slow response cannot overwrite a newer query's results. */
  private searchSeq = 0;
  /** Approval ids the bell has already rung for. See `newApprovalIds`. */
  private readonly seenApprovals = new Set<string>();
  private exiting = false;
  private resolveExit: ((code: number) => void) | null = null;

  private readonly onData = (chunk: Buffer): void => this.feed(chunk);
  // A resize can cross the narrow breakpoint, where there is no preview pane to
  // poll for.
  private readonly onResize = (): void => {
    this.updatePreview();
    this.paint(true);
  };
  private readonly onProcessExit = (): void => this.screen.leave();
  private readonly onSignal = (): void => this.quit(0);
  private readonly onFatal = (error: unknown): void => {
    this.screen.leave();
    process.stderr.write(`conclavehub tui: ${getErrorMessage(error)}\n`);
    if (error instanceof Error && error.stack) process.stderr.write(`${error.stack}\n`);
    process.exit(1);
  };

  constructor(options: TuiRunOptions) {
    this.stdin = options.stdin ?? process.stdin;
    this.stdout = options.stdout ?? process.stdout;
    this.env = options.env ?? process.env;
    this.client = options.client ?? new TuiClient();
    this.color = options.color ?? chalk.level > 0;
    this.glyphTier = detectGlyphTier(this.env);
    this.glyphs = glyphsFor(this.glyphTier);
    this.screen = new TerminalScreen(this.stdin, this.stdout, this.onResize);
  }

  async run(): Promise<number> {
    const server = await this.client.connect();
    if (server?.authRequired) {
      this.client.close();
      process.stderr.write(
        `${palette.err('The ConclaveHub server rejected these credentials.')}\n` +
          `Set ${palette.info('CONCLAVEHUB_PASSWORD')} (and ${palette.info('CONCLAVEHUB_USERNAME')} if it is not "admin"), ` +
          'or put them in ~/.conclavehub/.env, then run conclavehub tui again.\n'
      );
      return 1;
    }

    if (server) {
      this.model.setConnection('connected');
      this.model.setHeader({
        ...(server.hostname ? { hostname: server.hostname } : {}),
        ...(server.instance ? { instance: server.instance } : {}),
        ...(server.version ? { version: server.version } : {}),
        ...(server.planUsage ? { planUsage: this.planUsageChip(server.planUsage) } : {}),
      });
    } else {
      this.model.setConnection('degraded');
      // No server to name the machine, and tmux is local by definition.
      this.model.setHeader({
        hostname: osHostname(),
        ...(CONCLAVEHUB_INSTANCE ? { instance: CONCLAVEHUB_INSTANCE } : {}),
      });
      this.startProbing();
    }

    this.installSafetyNets();
    this.stdin.on('data', this.onData);
    this.screen.enter();
    this.paint(true);

    await this.refresh();
    if (server) this.subscribe();

    // Fire and forget: a bar stranded by a previous run is cosmetic, so it must
    // never delay the first frame or fail a start.
    void this.client.clearLeakedAttachBanners().catch(() => undefined);
    void this.client.clearLeakedFollowTyping().catch(() => undefined);

    return new Promise<number>((resolve) => {
      this.resolveExit = resolve;
    });
  }

  /** The chip, punctuated with the glyph tier's own separator. */
  private planUsageChip(usage: TuiPlanUsage): string {
    return formatPlanUsage(usage, ` ${this.glyphs.separator} `);
  }

  // ── Data ───────────────────────────────────────────────────────────────────

  private subscribe(): void {
    this.stream = this.client.subscribeEvents({
      onInit: (state) => {
        if (state.version) this.model.setHeader({ version: state.version });
        if (state.planUsage) this.model.setHeader({ planUsage: this.planUsageChip(state.planUsage) });
        this.paint();
      },
      onResync: () => this.scheduleRefresh(),
      // The bell and the card both ride the refetch this schedules: the event
      // carries the item, but the list has to be re-read anyway (an approval
      // changes which group its row is in), and one code path cannot double-ring.
      onApproval: () => this.scheduleRefresh(),
      onPlanUsage: (usage) => {
        this.model.setHeader({ planUsage: this.planUsageChip(usage) });
        this.paint();
      },
      onStatus: (status, detail) => {
        this.model.setConnection(status === 'connected' ? 'connected' : 'reconnecting');
        if (detail.recommendPolling) this.startPolling();
        else this.stopPolling();
        if (status === 'connected') this.scheduleRefresh();
        this.paint();
      },
    });
  }

  private scheduleRefresh(): void {
    if (this.resyncTimer) return;
    this.resyncTimer = setTimeout(
      () => {
        this.resyncTimer = null;
        void this.refresh();
      },
      resyncDelayMs(Date.now(), this.lastRefreshAt)
    );
  }

  /**
   * Re-read everything the dashboard shows. Overlapping calls collapse: a burst
   * of events must not queue a burst of round trips, and the last one has to
   * still run or the list would sit one change behind.
   *
   * A call that arrived while this one was in flight is handed back to
   * `scheduleRefresh()` rather than run on the spot. Recursing there instead
   * (which is what this did) paced the refetches at the endpoint's own latency
   * and chained one pending promise per iteration, so a busy machine kept the
   * server scanning transcripts continuously.
   */
  private async refresh(): Promise<void> {
    if (this.exiting) return;
    if (this.refreshing) {
      this.refreshQueued = true;
      return;
    }
    this.refreshing = true;
    // Stamped at the START, so the floor is start-to-start and a direct call
    // (an action of the user's own) also pushes the next ambient one out.
    this.lastRefreshAt = Date.now();
    try {
      if (this.model.connection === 'degraded') await this.refreshDegraded();
      else await this.refreshConnected();
    } finally {
      this.refreshing = false;
    }
    if (this.refreshQueued && !this.exiting) {
      this.refreshQueued = false;
      this.scheduleRefresh();
    }
  }

  private async refreshConnected(): Promise<void> {
    try {
      const [sessions, approvals, tmux, metrics] = await Promise.all([
        this.client.fetchUnifiedSessions(UNIFIED_LIMIT),
        this.client.fetchApprovals().catch(() => []),
        this.client.enumerateTmuxSessions().catch(() => [] as TuiTmuxSession[]),
        // Best-effort like the other two: without it a running turn is dated by
        // its session's creation, which is worse than the list going stale.
        this.client.fetchLiveSessionMetrics().catch(() => [] as TuiLiveSessionMetrics[]),
      ]);
      this.model.replaceSessions(applyLiveMetrics(applyMuxNames(sessions, tmux), metrics));
      this.model.setApprovals(approvals);
      this.noteApprovals(approvals);
      if (this.pendingSelectId && this.model.select(this.pendingSelectId)) this.pendingSelectId = null;
      this.updatePreview();
      this.paint();
    } catch (error) {
      // A failed refresh is a connection symptom, not a reason to lose the list:
      // the rows on screen stay, the banner explains why they may be stale.
      this.model.setConnection('reconnecting');
      this.paint();
      if (this.env.CONCLAVEHUB_TUI_DEBUG) process.stderr.write(`refresh failed: ${getErrorMessage(error)}\n`);
    }
  }

  private async refreshDegraded(): Promise<void> {
    const tmux = await this.client.enumerateTmuxSessions().catch(() => [] as TuiTmuxSession[]);
    this.model.replaceSessions(tmuxRowsToSessions(tmux));
    // Nothing classifies states without a server, so a prompt that was pending
    // when it went down is no longer a fact we can stand behind, and a card
    // whose answer route is unreachable is worse than no card.
    this.model.setApprovals([]);
    this.updatePreview();
    this.paint();
  }

  /**
   * Ring once for prompts that were not pending a moment ago. Answered ids stay
   * in the set on purpose (the inbox restores a failed write under the SAME id),
   * so the bell cannot stutter on one dialog.
   */
  private noteApprovals(items: readonly ApprovalItem[]): void {
    const fresh = newApprovalIds(this.seenApprovals, items);
    if (fresh.length === 0) return;
    for (const id of fresh) this.seenApprovals.add(id);
    if (this.seenApprovals.size > SEEN_APPROVAL_CAP) {
      this.seenApprovals.clear();
      for (const item of items) this.seenApprovals.add(item.id);
    }
    this.stdout.write(BELL);
  }

  private startPolling(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => void this.refresh(), POLL_INTERVAL_MS);
  }

  private stopPolling(): void {
    if (!this.pollTimer) return;
    clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  /** Degraded mode: re-probe so a server that comes up upgrades the TUI in place. */
  private startProbing(): void {
    if (this.probeTimer) return;
    this.probeTimer = setInterval(() => void this.probe(), REPROBE_INTERVAL_MS);
  }

  private async probe(): Promise<void> {
    if (this.exiting || this.model.connection !== 'degraded') return;
    const server = await this.client.connect().catch(() => null);
    if (!server || server.authRequired) {
      await this.refresh();
      return;
    }
    if (this.probeTimer) {
      clearInterval(this.probeTimer);
      this.probeTimer = null;
    }
    this.model.setConnection('connected');
    this.model.setHeader({
      ...(server.hostname ? { hostname: server.hostname } : {}),
      ...(server.instance ? { instance: server.instance } : {}),
      ...(server.version ? { version: server.version } : {}),
      ...(server.planUsage ? { planUsage: this.planUsageChip(server.planUsage) } : {}),
    });
    await this.refresh();
    this.subscribe();
  }

  // ── Preview ────────────────────────────────────────────────────────────────

  /**
   * Keep the preview pointed at the selected session: start polling when the
   * selection is a live row with the list in focus, stop when it is not, and
   * say why when there is nothing to poll.
   */
  private updatePreview(): void {
    const row = this.model.selectedSession();
    const sessionId = row?.session.sessionId ?? null;
    const changed = sessionId !== this.previewSessionId;
    this.previewSessionId = sessionId;

    const wanted = shouldFetchPreview({
      mode: this.model.mode,
      narrow: this.currentLayout().narrow,
      connection: this.model.connection,
      row,
    });

    if (!wanted) {
      this.stopPreview();
      const note = previewNoteFor(row, this.model.connection);
      if (row && note) this.applyPreview({ sessionId: row.session.sessionId, lines: [], note });
      else if (changed) this.applyPreview(null);
      return;
    }

    this.previewFollowing = true;
    if (changed) {
      // A different pane, so what the last one printed says nothing about how
      // fast this one needs reading.
      this.previewQuiet = 0;
      // Null rather than an empty tail: the renderer reads that as "loading",
      // while empty lines would claim the session has printed nothing.
      this.applyPreview(null);
      void this.fetchPreview();
    }
    this.armPreview();
  }

  /**
   * Arm the next tail read. A chained timeout rather than an interval, because
   * the delay depends on how long the pane has been quiet, and re-arming is the
   * LAST thing each read does so a slow response can never stack two in flight.
   */
  private armPreview(): void {
    if (this.previewTimer || !this.previewFollowing || this.exiting) return;
    this.previewTimer = setTimeout(() => {
      this.previewTimer = null;
      void this.fetchPreview().finally(() => this.armPreview());
    }, previewIntervalMs(this.previewQuiet));
  }

  private stopPreview(): void {
    this.previewFollowing = false;
    if (!this.previewTimer) return;
    clearTimeout(this.previewTimer);
    this.previewTimer = null;
  }

  /** Paint a preview, reporting whether it actually differed from what is up. */
  private applyPreview(preview: TuiPreview | null): boolean {
    if (samePreview(this.model.preview, preview)) return false;
    this.model.setPreview(preview);
    return true;
  }

  private async fetchPreview(): Promise<void> {
    const sessionId = this.previewSessionId;
    if (!sessionId || this.previewFetching || this.exiting) return;
    this.previewFetching = true;
    try {
      const raw = await this.client.fetchTerminalTail(sessionId, PREVIEW_TAIL_BYTES);
      if (this.previewSessionId !== sessionId) return;
      const tail = toDisplayLines(dropSeveredEscape(raw)).slice(-PREVIEW_MAX_LINES);
      // A nerd font can draw anything; every other terminal gets the rare
      // prompt glyphs folded to the arrows they already look like, because a
      // font's per-glyph coverage cannot be detected from in here and tofu is
      // worse than an ASCII arrow.
      const lines = this.glyphTier === 'nerd' ? tail : tail.map(foldPreviewGlyphs);
      // An identical tail is what the backoff counts; anything new resets it, so
      // a pane that starts printing again is back to one read a second.
      if (this.applyPreview({ sessionId, lines })) this.previewQuiet = 0;
      else this.previewQuiet++;
    } catch {
      // A tail that cannot be read is a pane-level fact, not a connection one:
      // the list stays exactly as it is and only this pane says so. It counts as
      // quiet either way, so a pane that cannot be read is not retried hard.
      if (this.previewSessionId !== sessionId) return;
      this.applyPreview({ sessionId, lines: [], error: "could not read that session's terminal" });
      this.previewQuiet++;
    } finally {
      this.previewFetching = false;
    }
    this.paint();
  }

  // ── Painting ───────────────────────────────────────────────────────────────

  private currentLayout(): TuiLayout {
    return computeLayout(this.stdout.columns ?? 80, this.stdout.rows ?? 24, {
      banner: needsBanner(this.model.connection),
    });
  }

  /**
   * The session a dead-row error card is offering to resume, by id.
   *
   * An id rather than the row: by the time the key is pressed the model has
   * resynced at least once, and acting on a captured row would resume whatever
   * that stale object still pointed at. Armed only while the card is up, and
   * cleared the moment anything else happens, so `r` can never resume a session
   * the user is no longer looking at.
   */
  private resumeOffer: string | null = null;

  private keymapContext(): TuiKeymapContext {
    const approval = this.model.selectedSession()?.approval;
    return {
      server: this.model.connection !== 'degraded',
      approval: approval ? (approval.kind === 'idle' ? 'idle' : 'menu') : null,
      detach: this.detachChordLabel,
      resumeOffer: this.resumeOffer !== null,
    };
  }

  private paint(force = false): void {
    if (this.exiting || !this.screen.active) return;
    const layout = this.currentLayout();
    const key: TuiFrameKey = {
      revision: this.model.revision,
      cols: layout.cols,
      rows: layout.rows,
      tick: this.tick,
    };
    if (!force && sameFrame(this.lastFrame, key)) return;
    this.lastFrame = key;

    const keymap = this.keymapContext();
    const options: TuiRenderOptions = {
      color: this.color,
      glyphs: this.glyphTier,
      tick: this.tick,
      now: Date.now(),
      footerKeys: footerKeysFor(this.model.mode, this.glyphs, keymap),
      helpKeys: helpKeysFor(this.glyphs, keymap),
    };
    // The cursor belongs in the composer while one is open and nowhere else: a
    // blinking cursor parked in a dashboard reads as a stuck program.
    const cursor = composerCursorCell(this.model, layout);
    const place = cursor ? `\x1b[${cursor.row};${cursor.col}H${CURSOR_SHOW}` : CURSOR_HIDE;
    this.stdout.write(`${SYNC_BEGIN}${renderFrame(this.model, layout, options)}${place}${SYNC_END}`);
    this.syncAnimation();
  }

  private syncAnimation(): void {
    const wanted = shouldAnimate(this.model.rows());
    if (wanted && !this.tickTimer) {
      this.tickTimer = setInterval(() => {
        this.tick++;
        this.paint();
      }, TICK_MS);
      return;
    }
    if (!wanted && this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  // ── Input ──────────────────────────────────────────────────────────────────

  private feed(chunk: Buffer): void {
    for (const event of this.parser.feed(chunk)) this.handle(event);
    if (this.escTimer) {
      clearTimeout(this.escTimer);
      this.escTimer = null;
    }
    // A held ESC is either a lone Escape or the head of a sequence still in
    // flight; only silence tells the two apart.
    if (this.parser.pending() > 0) {
      this.escTimer = setTimeout(() => {
        this.escTimer = null;
        for (const event of this.parser.flush()) this.handle(event);
        this.afterInput();
      }, ESC_FLUSH_MS);
    }
    this.afterInput();
  }

  /**
   * An Alt chord: `Alt+1`..`Alt+9` switch session, everything else is replayed.
   *
   * Alt+N SELECTS rather than attaches. In the web UI Alt+N switches which tab
   * you are looking at, which is cheap and reversible; the terminal equivalent
   * is moving the selection and its preview, not handing the whole terminal to
   * a pane. Bare 1-9 keeps its documented jump-and-attach meaning.
   *
   * ⚠️ Every OTHER chord is replayed as `escape` then the character, and that
   * fallback is load-bearing rather than tidiness. A terminal encodes Alt+x as
   * ESC then x, so a real Esc that lands in the same read as the next keystroke
   * is byte-identical to a chord. Without the replay, "Esc then q" typed
   * quickly decoded as Alt+Q, matched nothing, and was swallowed — the e2e test
   * caught it as the dashboard refusing to quit. Replaying keeps every overlay
   * dismissal and every existing key working exactly as before.
   */
  private handleAlt(value: string): void {
    if (this.model.mode === 'list' && value >= '1' && value <= '9') {
      this.model.cursorToIndex(Number.parseInt(value, 10));
      return;
    }
    this.handle({ type: 'escape' });
    this.handle({ type: 'char', value });
  }

  /**
   * The live sessions, numbered the way the dashboard numbers them, for the
   * strip the attach bar draws.
   *
   * A SNAPSHOT taken at attach time and not refreshed: the TUI is blocked in
   * `spawnSync` for the whole attach, so there is no loop to update it from,
   * and tmux's own format language cannot map a `conclavehub-<hex>` session name
   * back to the label a human recognises. A strip that is a few minutes stale
   * about a session created elsewhere is worth far more than no strip.
   */
  private attachTabs(activeId: string): TuiAttachTab[] {
    const tabs: TuiAttachTab[] = [];
    let index = 0;
    for (const row of this.model.rows()) {
      if (row.group === 'recent') continue;
      index += 1;
      const muxName = (row.session.muxName ?? '').trim();
      tabs.push({
        index,
        label: rowLabel(row.session),
        active: row.session.sessionId === activeId,
        ...(muxName ? { muxName } : {}),
      });
    }
    return tabs;
  }

  /** Every key can change the selection or the mode, and both steer the preview. */
  private afterInput(): void {
    if (this.exiting) return;
    this.updatePreview();
    this.paint();
  }

  private handle(event: TuiInputEvent): void {
    if (this.exiting) return;
    if (event.type === 'alt') {
      this.handleAlt(event.value);
      return;
    }
    switch (this.model.mode) {
      case 'confirm-kill':
        this.handleConfirm(event);
        return;
      case 'new-session':
        this.handlePicker(event);
        return;
      case 'prompt':
        this.handlePrompt(event);
        return;
      case 'search':
        this.handleSearch(event);
        return;
      case 'digest':
        this.handleDigest(event);
        return;
      case 'message':
        // ⚠️ `r` is checked BEFORE the dismiss, because a message overlay is
        // dismissed by ANY key: without this branch the offer would be consumed
        // as "some key was pressed" and the card would just close.
        if (this.resumeOffer && event.type === 'char' && event.value === 'r') {
          this.takeResumeOffer();
          return;
        }
        this.resumeOffer = null;
        if (event.type !== 'mouse') this.model.closeOverlay();
        return;
      case 'help':
        // Any key dismisses; the footer says esc because that is the one key
        // every overlay in the app answers to.
        if (event.type !== 'mouse') this.model.closeOverlay();
        return;
      default:
        this.handleList(event);
    }
  }

  private handleList(event: TuiInputEvent): void {
    switch (event.type) {
      case 'key':
        if (event.name === 'up') this.model.moveCursor(-1);
        else if (event.name === 'down') this.model.moveCursor(1);
        else if (event.name === 'pageup') this.model.moveCursor(-5);
        else if (event.name === 'pagedown') this.model.moveCursor(5);
        return;
      case 'enter':
        void this.attachSelected();
        return;
      case 'ctrl':
        if (event.key === 'c') this.quit(0);
        return;
      case 'char':
        this.handleListChar(event.value);
        return;
      case 'tab':
        // Ctrl+Tab in the web UI. A terminal cannot report the Ctrl, so plain
        // Tab carries it: nothing else in the list wants the key.
        this.model.moveCursor(1);
        return;
      default:
        return;
    }
  }

  private handleListChar(value: string): void {
    // A pending dialog takes the keys it can answer, and only those: the mapping
    // returns null for a digit the dialog has no option for (and for every key
    // on an idle prompt), which leaves the list's own bindings intact.
    const approval = this.model.selectedSession()?.approval;
    if (approval) {
      const answer = approvalAnswerForKey(approval, value);
      if (answer) {
        void this.answerApproval(approval, answer);
        return;
      }
    }

    if (value >= '1' && value <= '9') {
      // SELECT, never attach. A digit used to jump AND hand the terminal to
      // that pane, which made Alt+N unusable: a terminal sends Alt+N as ESC
      // then N, and when those land in separate reads — routine over SSH — the
      // chord decodes as Escape plus a bare digit, so "switch to tab 2" threw
      // the user into tab 2's pane instead. Selecting matches what Alt+N means
      // in the web UI, and Enter is how you go in.
      this.model.cursorToIndex(Number.parseInt(value, 10));
      return;
    }
    switch (value) {
      case 'j':
        this.model.moveCursor(1);
        return;
      case 'k':
        this.model.moveCursor(-1);
        return;
      // The web UI's Alt+[ / Alt+] for previous/next tab. WITHOUT the Alt,
      // because ESC+[ is byte-identical to the CSI introducer every arrow key
      // arrives on, so the chord cannot be transmitted by a terminal at all.
      case '[':
        this.model.moveCursor(-1);
        return;
      case ']':
        this.model.moveCursor(1);
        return;
      case 'q':
        this.quit(0);
        return;
      case '?':
        this.model.setMode('help');
        return;
      case 'x':
        this.beginKill();
        return;
      case 'n':
        void this.openNewSession();
        return;
      case 'p':
        this.openPrompt();
        return;
      case '/':
        this.openSearch();
        return;
      case 'g':
        void this.openDigest();
        return;
      default:
        return;
    }
  }

  private handleConfirm(event: TuiInputEvent): void {
    const state = this.model.confirm;
    if (!state) {
      this.model.closeOverlay();
      return;
    }
    const step = confirmKillStep(state, event);
    switch (step.kind) {
      case 'cancel':
        this.model.closeOverlay();
        return;
      case 'confirm':
        void this.killSession(state.sessionId, state.name);
        return;
      case 'ignore':
        return;
    }
  }

  // ── Composer, search and digest input ──────────────────────────────────────

  /** Columns the composer's text gets, once its fixed prefix is paid for. */
  private composerWidth(): number {
    return Math.max(1, (this.stdout.columns ?? 80) - COMPOSER_PREFIX.length);
  }

  private handlePrompt(event: TuiInputEvent): void {
    const state = this.model.prompt;
    if (!state) {
      this.model.closeOverlay();
      return;
    }
    const step = composerStep(state.composer, event);
    switch (step.kind) {
      case 'edit':
        this.model.updatePrompt(this.scrolled(step.state));
        return;
      case 'cancel':
        this.model.closeOverlay();
        return;
      case 'submit':
        void this.sendPrompt(state.sessionId, step.text);
        return;
      case 'ignore':
        return;
    }
  }

  private scrolled(state: TuiComposerState): TuiComposerState {
    return composerScroll(state, this.composerWidth());
  }

  private handleSearch(event: TuiInputEvent): void {
    const state = this.model.search;
    if (!state) {
      this.model.closeOverlay();
      return;
    }
    // The arrows drive the RESULT list, not the query caret: the query renders
    // its caret as a trailing underscore, so a caret that could move would move
    // invisibly.
    if (event.type === 'key') {
      if (event.name === 'up') this.moveSearch(-1);
      else if (event.name === 'down') this.moveSearch(1);
      else if (event.name === 'pageup') this.moveSearch(-5);
      else if (event.name === 'pagedown') this.moveSearch(5);
      return;
    }
    if (event.type === 'enter') {
      this.openSearchResult();
      return;
    }
    const step = composerStep(state.composer, event);
    switch (step.kind) {
      case 'edit':
        this.model.updateSearch({ composer: step.state });
        this.scheduleSearch(composerText(step.state));
        return;
      case 'cancel':
        this.closeSearch();
        return;
      default:
        return;
    }
  }

  private moveSearch(delta: number): void {
    const state = this.model.search;
    if (!state || state.entries.length === 0) return;
    this.model.updateSearch({ index: moveSearchIndex(state.entries, state.index, delta) });
  }

  private handleDigest(event: TuiInputEvent): void {
    const capacity = digestCapacity(this.currentLayout());
    const page = Math.max(1, capacity - 1);
    switch (event.type) {
      case 'escape':
        this.closeOverlayAndResume();
        return;
      case 'ctrl':
        if (event.key === 'c') this.closeOverlayAndResume();
        return;
      case 'key':
        if (event.name === 'up') this.model.scrollDigest(-1, capacity);
        else if (event.name === 'down') this.model.scrollDigest(1, capacity);
        else if (event.name === 'pageup') this.model.scrollDigest(-page, capacity);
        else if (event.name === 'pagedown') this.model.scrollDigest(page, capacity);
        else if (event.name === 'home') this.model.scrollDigest(-Number.MAX_SAFE_INTEGER, capacity);
        else if (event.name === 'end') this.model.scrollDigest(Number.MAX_SAFE_INTEGER, capacity);
        return;
      case 'char':
        if (event.value === 'j') this.model.scrollDigest(1, capacity);
        else if (event.value === 'k') this.model.scrollDigest(-1, capacity);
        else if (event.value === 'q' || event.value === 'g') this.closeOverlayAndResume();
        return;
      default:
        return;
    }
  }

  // ── Actions ────────────────────────────────────────────────────────────────

  private message(tone: 'info' | 'warn' | 'err', text: string): void {
    this.model.setMessage({ tone, text });
    // An overlay hides the preview pane, so stop re-reading the tail behind it.
    // Keystroke-driven overlays get this from `afterInput()`; the ones an async
    // action opens (answered, killed, started) would otherwise keep polling.
    this.updatePreview();
  }

  /**
   * A message that clears itself. Used for outcomes the user already expects
   * ("sent"), where a box waiting to be dismissed is one keystroke of ceremony
   * for no information.
   */
  private notice(text: string): void {
    this.model.setMessage({ tone: 'info', text });
    this.updatePreview();
    const shown = this.model.message;
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => {
      this.noticeTimer = null;
      // Only clear the notice this timer armed: anything the user opened in the
      // meantime owns the screen now.
      if (this.model.message !== shown) return;
      this.closeOverlayAndResume();
    }, NOTICE_MS);
  }

  /** Drop the overlay and let the preview start following the list again. */
  private closeOverlayAndResume(): void {
    this.model.closeOverlay();
    this.updatePreview();
    this.paint();
  }

  private async answerApproval(item: ApprovalItem, answer: TuiApprovalAnswer): Promise<void> {
    let result;
    try {
      result = await this.client.answerApproval(item.id, answer);
    } catch (error) {
      this.message('err', `could not answer that prompt: ${getErrorMessage(error)}`);
      this.paint();
      return;
    }
    // Answering a dialog unblocks the agent, so the pane starts printing again.
    if (result.ok) this.previewQuiet = 0;
    await this.refresh();
    if (result.ok) this.notice(`answered ${item.sessionName || item.sessionId.slice(0, 8)}`);
    // The server re-captures the pane before it types, so this is the normal
    // outcome when the dialog was answered in tmux a moment ago.
    else if (result.reason === 'gone') this.message('warn', 'that dialog is no longer on screen');
    else this.message('err', result.message);
    this.paint();
  }

  private openPrompt(): void {
    const row = this.model.selectedSession();
    if (!row) return;
    if (this.model.connection === 'degraded') {
      this.message('warn', 'sending a prompt needs the server; only attach works while it is down');
      return;
    }
    if (row.group === 'recent') {
      this.message('warn', 'that session is not running: there is nothing to type at');
      return;
    }
    this.model.setPrompt({
      sessionId: row.session.sessionId,
      label: rowLabel(row.session),
      composer: createComposer(),
    });
  }

  private async sendPrompt(sessionId: string, text: string): Promise<void> {
    const line = text.trim();
    this.model.closeOverlay();
    if (line === '') {
      this.updatePreview();
      this.paint();
      return;
    }
    try {
      await this.client.sendInput(sessionId, line);
      // The pane is about to print the reply, so read it at the fast cadence
      // however long it had been sitting quiet before this.
      this.previewQuiet = 0;
      await this.refresh();
      this.notice('sent');
    } catch (error) {
      this.message('err', `could not send that prompt: ${getErrorMessage(error)}`);
    }
    this.updatePreview();
    this.paint();
  }

  private openSearch(): void {
    if (this.model.connection === 'degraded') {
      this.message('warn', 'search needs the server; only attach works while it is down');
      return;
    }
    this.model.setSearch({ composer: createComposer(), query: '', entries: [], index: -1, status: 'idle' });
  }

  private closeSearch(): void {
    if (this.searchTimer) {
      clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
    this.closeOverlayAndResume();
  }

  private scheduleSearch(query: string): void {
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(() => {
      this.searchTimer = null;
      void this.runSearch(query);
    }, SEARCH_DEBOUNCE_MS);
  }

  private async runSearch(query: string): Promise<void> {
    if (this.model.mode !== 'search' || !this.model.search) return;
    const needle = query.trim();
    const seq = ++this.searchSeq;
    if (needle === '') {
      this.model.updateSearch({ query: '', entries: [], index: -1, status: 'idle', note: undefined });
      this.paint();
      return;
    }

    this.model.updateSearch({ status: 'searching', note: 'searching…' });
    this.paint();
    try {
      const data = await this.client.search(needle, SEARCH_LIMIT);
      if (seq !== this.searchSeq || this.model.mode !== 'search') return;
      // Only a session that is on the list can be selected; a history hit has a
      // session id but no row to move the cursor to.
      const live = new Set(
        this.model
          .rows()
          .filter((row) => row.group !== 'recent')
          .map((row) => row.session.sessionId)
      );
      const entries = buildSearchEntries(data.groups, (id) => live.has(id));
      this.model.updateSearch({
        query: needle,
        entries,
        index: firstSearchIndex(entries),
        status: 'done',
        note:
          entries.length === 0
            ? 'no matches'
            : `${data.totalResults} result${data.totalResults === 1 ? '' : 's'}${data.truncated ? ' (capped)' : ''}`,
      });
    } catch (error) {
      if (seq !== this.searchSeq || this.model.mode !== 'search') return;
      this.model.updateSearch({
        status: 'error',
        entries: [],
        index: -1,
        note: `search failed: ${getErrorMessage(error)}`,
      });
    }
    this.paint();
  }

  private openSearchResult(): void {
    const state = this.model.search;
    if (!state) return;
    const entry = state.entries[state.index];
    if (!entry || entry.kind !== 'result') return;
    if (entry.live && entry.sessionId && this.model.select(entry.sessionId)) {
      this.closeSearch();
      return;
    }
    // Nothing to switch to (a history or file hit), so the row's own facts are
    // the answer; resuming one is phase 3.
    this.model.updateSearch({ note: [entry.text, entry.detail].filter((part) => part).join(' · ') });
  }

  private async openDigest(): Promise<void> {
    if (this.model.connection === 'degraded') {
      this.message('warn', 'the digest needs the server; only attach works while it is down');
      return;
    }
    this.model.setDigest({ title: 'Away digest', lines: ['loading…'], offset: 0 });
    this.updatePreview();
    this.paint();
    let lines: string[];
    try {
      const digest = await this.client.fetchAwayDigest();
      lines = formatAwayDigest(digest, { now: Date.now() });
    } catch (error) {
      lines = [`could not load the digest: ${getErrorMessage(error)}`];
    }
    // Esc works throughout the round trip, and a digest that lands afterwards
    // must not reopen the overlay the user just closed.
    if (this.model.mode !== 'digest') return;
    this.model.setDigest({ title: 'Away digest', lines, offset: 0 });
    this.paint();
  }

  /**
   * Enter on a RECENT row: resume that conversation and hand the terminal to
   * it, so one key means the same thing everywhere in the list ("put me in
   * this"). The row itself is history and has no pane, so the resumed session
   * is a NEW one carrying the old conversation, exactly like the web UI's
   * Resume Conversation list.
   */
  private async resumeSelected(row: TuiRow): Promise<void> {
    if (this.resuming) return;
    if (this.model.connection === 'degraded') {
      this.message('warn', 'resuming needs the server; only attach works while it is down');
      return;
    }
    const plan = planResume(row.session);
    if (plan.kind === 'refuse') {
      this.message('warn', plan.message);
      return;
    }
    // The flag is the loop breaker, not decoration: a resume ends in an attach,
    // and one that could re-enter this method would spawn a session per pass.
    this.resuming = true;
    let sessionId: string;
    try {
      this.notice(`resuming ${truncateLabel(rowLabel(row.session), RESUME_NOTICE_WIDTH)}…`);
      this.paint(true);
      sessionId = await this.client.resumeSession({
        workingDir: plan.workingDir,
        resumeSessionId: plan.resumeSessionId,
        ...(plan.sessionName ? { sessionName: plan.sessionName } : {}),
      });
    } catch (error) {
      this.message('err', `could not resume that conversation: ${getErrorMessage(error)}`);
      this.paint(true);
      return;
    } finally {
      this.resuming = false;
    }

    // Selected whichever way the race goes: a row that is not in the model yet
    // is picked up by the next resync instead.
    this.pendingSelectId = sessionId;
    const fresh = await this.awaitResumedRow(sessionId);
    if (!fresh) {
      this.message('info', 'resumed; its pane is still starting — press ⏎ on the new row when it appears');
      this.paint(true);
      return;
    }
    this.pendingSelectId = null;
    await this.attachToSession(fresh);
  }

  /**
   * Wait for the resumed session to exist as a LIVE row with a pane, so the
   * attach that follows has something to attach to. Bounded, and it gives up by
   * returning null rather than by trying again from the top.
   */
  private async awaitResumedRow(sessionId: string): Promise<TuiRow | null> {
    const deadline = Date.now() + RESUME_PANE_TIMEOUT_MS;
    for (;;) {
      if (await this.awaitPane(sessionId, 0)) {
        await this.refresh();
        if (this.model.select(sessionId)) {
          const row = this.model.selectedSession();
          if (row && row.group !== 'recent' && (row.session.muxName ?? '').trim()) return row;
        }
      }
      if (Date.now() >= deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, RESUME_PANE_POLL_MS));
    }
  }

  /**
   * Wait for a just-created session's tmux pane to exist, by the same prefix
   * join `applyMuxNames()` uses. Enumeration is the only honest evidence the
   * pane is really there; deriving `conclavehub-<prefix>` by hand would attach to a
   * name that may not exist yet.
   */
  private async awaitPane(sessionId: string, timeoutMs = RESUME_PANE_TIMEOUT_MS): Promise<string | null> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const tmux = await this.client.enumerateTmuxSessions().catch(() => []);
      const match = tmux.find((entry) => entry.sessionId === sessionId || sessionId.startsWith(entry.sessionIdPrefix));
      if (match) return match.muxName;
      if (Date.now() >= deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, RESUME_PANE_POLL_MS));
    }
  }

  private async attachSelected(): Promise<void> {
    const row = this.model.selectedSession();
    if (!row) return;
    if (row.group === 'recent') {
      await this.resumeSelected(row);
      return;
    }
    await this.attachToSession(row);
  }

  /**
   * The attach itself, for a row that is known to be live.
   *
   * ⚠️ Deliberately NOT reachable through `attachSelected()`: resuming ends by
   * attaching, and routing that back through the group dispatch turned one
   * keystroke into an unbounded resume loop (measured: 35 sessions in 40
   * seconds before it was killed) whenever the fresh row was not selectable
   * yet. Nothing here looks at `group` again.
   */
  private async attachToSession(row: TuiRow): Promise<void> {
    const muxName = (row.session.muxName ?? '').trim();
    const plan = planAttach(muxName, {
      socket: this.socket,
      ...(this.env.TMUX ? { tmux: this.env.TMUX } : {}),
    });
    if (plan.kind === 'refuse') {
      this.message('warn', plan.message);
      return;
    }

    // A dead pane still LISTS, because ConclaveHub keeps `remain-on-exit on`: the
    // row looks ordinary and the server still calls it idle. Attaching to one
    // hands the terminal to a pane that reads nothing, which a beta tester
    // experienced as the TUI freezing with no way out.
    if (await this.client.isPaneDead(muxName)) {
      // Its conversation usually survives the pane: tmux's own dead-pane screen
      // says `claude --resume "<name>"`. Offering that turns a dead end into
      // recovery, instead of telling the user to throw the work away.
      const offer = planResume(row.session).kind === 'resume';
      this.resumeOffer = offer ? row.session.sessionId : null;
      this.message(
        'err',
        `${rowLabel(row.session)} has exited — its pane is dead, so there is nothing there to type into. ` +
          (offer
            ? 'Press r to resume the conversation in a fresh pane, or x to close the row.'
            : 'Close the row with x, or start a fresh session with n.')
      );
      // ⚠️ message() only sets state. The keypress that got us here painted
      // BEFORE this await resolved, so without a paint of our own the refusal
      // is invisible and Enter looks like it did nothing at all.
      this.paint();
      return;
    }

    // tmux is about to own this terminal. The dashboard is not on screen, and
    // the pane the preview would keep re-reading is the one the user is now
    // looking at directly, so the poll stops for the whole handoff (an attach
    // can last hours).
    this.stopPreview();

    if (plan.kind === 'switch') {
      // Only the sizing, and no restore: this client keeps showing the other
      // session after the TUI exits, so snapping the window back to the
      // browser's size would put the dots on screen at the moment the user
      // arrives, and a bar reading "back to the dashboard" would point at a
      // dashboard that is gone. The web UI reclaims the size on its next
      // resize, which sets `manual` again on its own.
      await this.client.followAttachingClient(muxName);
      // The client this TUI draws on is about to show another session, so the
      // dashboard has nothing left to draw and no reason to keep polling.
      this.screen.leave();
      const result = spawnSync(plan.file, plan.args, { stdio: 'inherit' });
      if (result.error) {
        process.stderr.write(`conclavehub tui: ${getErrorMessage(result.error)}\n`);
        this.quit(1);
        return;
      }
      this.quit(result.status ?? 0);
      return;
    }

    // The way OUT, set up before tmux takes the terminal: a status bar that
    // stays for the whole attach. The line written below is on a screen tmux
    // repaints a moment later, so it is not what the user reads.
    const handoff = await beginAttachHandoff(
      this.client,
      muxName,
      rowLabel(row.session),
      this.attachTabs(row.session.sessionId),
      this.currentLayout().cols,
      this.currentLayout().rows
    );
    this.detachChordLabel = handoff.chord;
    this.screen.leave();
    this.stdout.write(`${handoff.chord} detaches and brings you back here.\n`);
    const result = spawnSync(plan.file, plan.args, { stdio: 'inherit' });
    await handoff.restore();
    this.screen.enter();
    // Whatever happened in the pane happened while nobody was reading it, so the
    // first tail after a detach must not be a backed-off one.
    this.previewQuiet = 0;
    this.updatePreview();
    this.paint(true);
    if (result.error) {
      this.message('err', `tmux attach failed: ${getErrorMessage(result.error)}`);
      return;
    }
    this.notice(`detached from ${rowLabel(row.session)} · it keeps running`);
    await this.refresh();
    this.paint(true);
  }

  private beginKill(): void {
    const row = this.model.selectedSession();
    if (!row) return;
    if (this.model.connection === 'degraded') {
      this.message('warn', 'killing a session needs the server; only attach works while it is down');
      return;
    }
    if (row.group === 'recent') {
      this.message('warn', 'that row is history: there is no session left to kill');
      return;
    }
    if (isSelfSession(row.session.sessionId, this.env)) {
      this.message('warn', 'that is the session this TUI is running in');
      return;
    }
    this.model.beginConfirmKill(row, rowLabel(row.session));
  }

  private async killSession(sessionId: string, name: string): Promise<void> {
    this.model.closeOverlay();
    try {
      await this.client.deleteSession(sessionId);
      await this.refresh();
      this.message('info', `killed ${name}`);
    } catch (error) {
      this.message('err', `could not kill ${name}: ${getErrorMessage(error)}`);
    }
    this.paint();
  }

  private async openNewSession(): Promise<void> {
    if (this.model.connection === 'degraded') {
      this.message('warn', 'starting a session needs the server; only attach works while it is down');
      return;
    }
    this.picker = { stage: 'case', all: [] };
    this.model.setPicker({ title: 'New session', items: [], index: -1, filter: '', hint: 'loading cases…' });
    this.paint();

    let items: TuiPickerItem[];
    try {
      const cases = await this.client.fetchCases();
      items = cases.map((entry) => ({
        id: entry.name,
        label: entry.name,
        ...(entry.location && entry.location !== 'local' ? { detail: entry.location } : {}),
      }));
    } catch (error) {
      this.picker = null;
      this.message('err', `could not list cases: ${getErrorMessage(error)}`);
      this.paint();
      return;
    }

    // The picker can be gone already: fetching cases takes a round trip and esc
    // works throughout it.
    if (!this.picker || this.picker.stage !== 'case') return;
    this.picker.all = items;
    this.showPicker('Pick a case', items.length > 0 ? 'which case should the session run in?' : 'no cases found');
    this.paint();
  }

  private showPicker(title: string, hint: string, filter = ''): void {
    const runtime = this.picker;
    if (!runtime) return;
    const needle = filter.trim().toLowerCase();
    const items = needle ? runtime.all.filter((item) => item.label.toLowerCase().includes(needle)) : [...runtime.all];
    this.model.setPicker({ title, items, index: items.length > 0 ? 0 : -1, filter, hint });
  }

  private handlePicker(event: TuiInputEvent): void {
    const state = this.model.picker;
    const runtime = this.picker;
    if (!state || !runtime) {
      this.model.closeOverlay();
      return;
    }
    switch (event.type) {
      case 'escape':
        this.picker = null;
        this.model.closeOverlay();
        return;
      case 'ctrl':
        if (event.key === 'c') {
          this.picker = null;
          this.model.closeOverlay();
        }
        return;
      case 'key':
        if (event.name === 'up') this.movePicker(-1);
        else if (event.name === 'down') this.movePicker(1);
        return;
      case 'backspace':
        this.showPicker(state.title, state.hint ?? '', [...(state.filter ?? '')].slice(0, -1).join(''));
        return;
      case 'char':
        this.showPicker(state.title, state.hint ?? '', `${state.filter ?? ''}${event.value}`);
        return;
      case 'enter':
        this.choosePicked();
        return;
      default:
        return;
    }
  }

  private movePicker(delta: number): void {
    const state = this.model.picker;
    if (!state || state.items.length === 0) return;
    const next = (((state.index + delta) % state.items.length) + state.items.length) % state.items.length;
    this.model.setPicker({ ...state, index: next });
  }

  private choosePicked(): void {
    const state = this.model.picker;
    const runtime = this.picker;
    if (!state || !runtime || state.index < 0 || state.index >= state.items.length) return;
    const chosen = state.items[state.index];

    if (runtime.stage === 'case') {
      this.picker = {
        stage: 'mode',
        caseName: chosen.id,
        all: MODE_ITEMS.map((mode) => ({ id: mode.id, label: mode.label, detail: mode.detail })),
      };
      this.showPicker('Pick a CLI', `new session in ${chosen.label}`);
      return;
    }

    const caseName = runtime.caseName;
    // Resolved against the table rather than cast: the picker's ids are strings
    // and quick-start refuses a mode the server does not know.
    const mode = MODE_ITEMS.find((entry) => entry.id === chosen.id);
    this.picker = null;
    this.model.closeOverlay();
    if (caseName && mode) void this.startSession(caseName, mode.id);
  }

  /**
   * Act on the dead-row card's offer: resume the conversation whose pane died.
   *
   * ⚠️ Re-resolved from the model by id and disarmed BEFORE anything async, so
   * a second `r` cannot start a second resume. `resumeSelected()` owns the rest
   * of the loop safety (its own `resuming` flag, and it ends in
   * `attachToSession`, never the group dispatch that once produced 35 sessions
   * in 40 seconds).
   */
  private takeResumeOffer(): void {
    const sessionId = this.resumeOffer;
    this.resumeOffer = null;
    this.model.closeOverlay();
    if (!sessionId) return;
    const row = this.model.rows().find((candidate) => candidate.session.sessionId === sessionId);
    if (!row) {
      this.message('warn', 'that row is gone; the list has moved on since the card opened');
      this.paint();
      return;
    }
    void this.resumeSelected(row);
  }

  private async startSession(caseName: string, mode: TuiRunMode): Promise<void> {
    try {
      const result = await this.client.quickStart({
        caseName,
        mode,
        // Named here rather than left to the server: an unnamed session falls
        // back to whatever rowLabel() can find, and before the user has typed
        // anything that was the CLI's first line of output. `w<n>-<case>` is
        // the web UI's own convention, so a session started from either surface
        // reads the same in both.
        sessionName: nextSessionName(
          caseName,
          this.model.sessions().map((session) => session.name ?? '')
        ),
      });
      // The row appears with the next resync; remember which one to select.
      this.pendingSelectId = result.sessionId;
      this.notice(`starting ${mode} in ${caseName}…`);
      this.paint(true);
      await this.refresh();
      // Starting a session is a request to WORK in it, so the terminal goes
      // there as soon as the pane exists. Leaving the user on the dashboard
      // next to a session they just asked for reads as the create having
      // silently failed (reported from the beta as "it doesn't go into it
      // directly"), and the pane is worth watching while the CLI boots.
      const fresh = await this.awaitResumedRow(result.sessionId);
      if (!fresh) {
        this.message('info', `started ${mode} in ${caseName}; its pane is still starting — press ⏎ on the new row`);
        this.paint(true);
        return;
      }
      this.pendingSelectId = null;
      await this.attachToSession(fresh);
      return;
    } catch (error) {
      this.message('err', `could not start a session in ${caseName}: ${getErrorMessage(error)}`);
    }
    this.paint();
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  private installSafetyNets(): void {
    process.on('exit', this.onProcessExit);
    process.on('SIGINT', this.onSignal);
    process.on('SIGTERM', this.onSignal);
    // Prepended: src/index.ts already handles both by exiting, and a listener
    // registered after it would never run, leaving the terminal in raw mode.
    process.prependListener('uncaughtException', this.onFatal);
    process.prependListener('unhandledRejection', this.onFatal);
  }

  private removeSafetyNets(): void {
    process.off('exit', this.onProcessExit);
    process.off('SIGINT', this.onSignal);
    process.off('SIGTERM', this.onSignal);
    process.off('uncaughtException', this.onFatal);
    process.off('unhandledRejection', this.onFatal);
  }

  private quit(code: number): void {
    if (this.exiting) return;
    this.exiting = true;
    for (const timer of [this.escTimer, this.resyncTimer, this.searchTimer, this.noticeTimer, this.previewTimer]) {
      if (timer) clearTimeout(timer);
    }
    for (const timer of [this.tickTimer, this.pollTimer, this.probeTimer]) {
      if (timer) clearInterval(timer);
    }
    // Not only the timer: the chain re-arms itself, so the flag has to go too.
    this.previewFollowing = false;
    this.escTimer = null;
    this.resyncTimer = null;
    this.searchTimer = null;
    this.noticeTimer = null;
    this.tickTimer = null;
    this.pollTimer = null;
    this.probeTimer = null;
    this.previewTimer = null;
    this.stream?.close();
    this.client.close();
    this.stdin.off('data', this.onData);
    this.screen.leave();
    this.removeSafetyNets();
    this.resolveExit?.(code);
    this.resolveExit = null;
  }
}

function authHint(): string {
  return (
    `${palette.err('The ConclaveHub server rejected these credentials.')}\n` +
    `Set ${palette.info('CONCLAVEHUB_PASSWORD')} (and ${palette.info('CONCLAVEHUB_USERNAME')} if it is not "admin"), ` +
    'or put them in ~/.conclavehub/.env.\n'
  );
}

/** The full-screen dashboard. */
export async function runTui(options: TuiRunOptions = {}): Promise<number> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  if (!stdout.isTTY || !stdin.isTTY) {
    process.stderr.write(
      `${palette.err('conclavehub tui needs an interactive terminal.')}\n` +
        `Use ${palette.info('conclavehub tui --list')} for a plain list, or ${palette.info('conclavehub tui <n|name>')} to attach.\n`
    );
    return 1;
  }
  return new TuiApp(options).run();
}

/**
 * `conclavehub tui --list`: prints and exits, colored when the output is a terminal
 * and plain when it is piped (chalk's call, not ours), so it composes with
 * grep/awk.
 */
export async function runTuiList(options: TuiRunOptions = {}): Promise<number> {
  const stdout = options.stdout ?? process.stdout;
  const client = options.client ?? new TuiClient();
  try {
    const state = await snapshot(client).catch((error: unknown) => {
      process.stderr.write(`${palette.err(getErrorMessage(error))}\n`);
      return null;
    });
    if (!state) return 1;
    if (state.kind === 'auth') {
      process.stderr.write(authHint());
      return 1;
    }
    if (state.degraded) {
      process.stderr.write(`${palette.warn('server not running: listing tmux sessions only')}\n`);
    }
    const lines = buildListLines(state.rows);
    if (lines.length === 0) {
      process.stderr.write(`${palette.muted('no sessions')}\n`);
      return 0;
    }
    const rows = lines.map((line) => [
      palette.muted(String(line.index)),
      tint(STATE_TONE[line.state], STATE_WORDS[line.state]),
      line.label,
      palette.muted(line.workingDir),
    ]);
    stdout.write(`${table(rows, { indent: '  ' })}\n`);
    return 0;
  } finally {
    client.close();
  }
}

/** What `conclavehub tui <session>` points at, resolved against one snapshot of the list. */
export type TuiAttachTarget =
  | { kind: 'row'; row: TuiRow }
  /** A number with no row, or a name nothing in the list carries. */
  | { kind: 'none' }
  /** Several LIVE sessions carry the name; `positions` are their `--list` numbers. */
  | { kind: 'ambiguous'; positions: number[] }
  /** Only a finished (RECENT) row carries the name: nothing to attach to. */
  | { kind: 'finished' };

/**
 * Resolve `conclavehub tui <session>` against the rows `--list` prints.
 *
 * Digits only is a position, exactly as before names were accepted. Anything else
 * is a session name, matched exactly (case-sensitive) and only against the
 * session's name, never its folder or a prompt. Session names are not unique in
 * ConclaveHub, so more than one LIVE match refuses rather than guessing; a RECENT row
 * is history with no pane, so it never counts as a live match.
 */
export function resolveAttachTarget(rows: readonly TuiRow[], target: number | string): TuiAttachTarget {
  if (typeof target === 'number' || /^\d+$/.test(target)) {
    const row = rows[Math.trunc(Number(target)) - 1];
    return row ? { kind: 'row', row } : { kind: 'none' };
  }
  const positions: number[] = [];
  let finished = false;
  rows.forEach((row, index) => {
    if (row.session.name !== target) return;
    if (row.group === 'recent') finished = true;
    else positions.push(index + 1);
  });
  if (positions.length === 1) return { kind: 'row', row: rows[positions[0] - 1] };
  if (positions.length > 1) return { kind: 'ambiguous', positions };
  return finished ? { kind: 'finished' } : { kind: 'none' };
}

/** The stderr text for a target that resolved to no row, ending in a newline. */
export function attachTargetError(
  resolved: Exclude<TuiAttachTarget, { kind: 'row' }>,
  target: number | string
): string {
  const list = palette.info('conclavehub tui --list');
  switch (resolved.kind) {
    case 'ambiguous':
      return (
        `${palette.err(`${resolved.positions.length} live sessions are named ${target} (${resolved.positions.join(', ')} in the list)`)}\n` +
        `Attach by number instead: ${palette.info(`conclavehub tui ${resolved.positions[0]}`)}, or run ${list}.\n`
      );
    case 'finished':
      return `${palette.err(`there is no live session named ${target}, only a finished one`)}\nRun ${list} to see the live ones.\n`;
    case 'none':
      return typeof target === 'number' || /^\d+$/.test(target)
        ? `${palette.err(`there is no session ${target}`)}\nRun ${list} to see the numbers.\n`
        : `${palette.err(`there is no session named ${target}`)}\nNames match exactly. Run ${list} and attach by number instead.\n`;
  }
}

/**
 * `conclavehub tui <session>`: attach straight to a row of `--list`, by its number or
 * by its session name. No screen setup at all, so it is as fast as the API call
 * it makes. The target is resolved before the terminal check, so a script learns
 * that a name does not exist (or is ambiguous) without needing a TTY.
 */
export async function runTuiAttach(target: number | string, options: TuiRunOptions = {}): Promise<number> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const env = options.env ?? process.env;
  const client = options.client ?? new TuiClient();
  try {
    const state = await snapshot(client).catch((error: unknown) => {
      process.stderr.write(`${palette.err(getErrorMessage(error))}\n`);
      return null;
    });
    if (!state) return 1;
    if (state.kind === 'auth') {
      process.stderr.write(authHint());
      return 1;
    }
    const resolved = resolveAttachTarget(state.rows, target);
    if (resolved.kind !== 'row') {
      process.stderr.write(attachTargetError(resolved, target));
      return 1;
    }
    const row = resolved.row;
    if (!stdout.isTTY || !stdin.isTTY) {
      process.stderr.write(`${palette.err('attaching needs an interactive terminal.')}\n`);
      return 1;
    }
    const plan = planAttach(row.session.muxName, {
      socket: resolveTmuxSocketName(),
      ...(env.TMUX ? { tmux: env.TMUX } : {}),
    });
    if (plan.kind === 'refuse') {
      process.stderr.write(`${palette.warn(plan.message)}\n`);
      return 1;
    }
    // Same handoff the dashboard does: the window follows this terminal and
    // wears a bar naming the way out. This path has no dashboard to come back
    // to, so the bar's wording is the only thing the detach hint has to carry.
    const muxName = (row.session.muxName ?? '').trim();
    const handoff = plan.kind === 'attach' ? await beginAttachHandoff(client, muxName, rowLabel(row.session)) : null;
    if (handoff) stdout.write(`${palette.muted(`${handoff.chord} detaches and leaves the session running.`)}\n`);
    const result = spawnSync(plan.file, plan.args, { stdio: 'inherit' });
    await handoff?.restore();
    if (result.error) {
      process.stderr.write(`${palette.err(getErrorMessage(result.error))}\n`);
      return 1;
    }
    return result.status ?? 0;
  } finally {
    client.close();
  }
}
