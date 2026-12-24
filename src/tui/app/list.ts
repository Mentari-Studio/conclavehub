/**
 * @fileoverview The session list and preview: what to read, and when to redraw.
 */
import {
  type TuiConnectionStatus,
  type TuiPreview,
  type TuiRow,
  type TuiSessionRow,
  type TuiSessionState,
  type TuiUiMode,
} from '../tui-types.js';
import { TuiClient, type TuiLiveSessionMetrics, type TuiTmuxSession } from '../tui-client.js';
import { type Tone } from '../../cli-style.js';
import { rowLabel } from '../tui-render.js';
import { createTuiModel } from '../tui-model.js';

/** A burst of SSE events (one session change fans out to several) becomes one refetch. */
const RESYNC_DEBOUNCE_MS = 250;

/**
 * Floor between two AMBIENT refetches, i.e. the ones an SSE event asks for.
 *
 * `GET /api/sessions/unified` is the expensive read in the app (~550ms measured
 * against 11 live sessions: it scans every Claude transcript plus the lifecycle
 * log, uncached, and republishes the search index), and the server broadcasts
 * `session:updated` per session per 500ms while anything is working. A trailing
 * debounce collapses a BURST but does not rate-limit a stream, so without a
 * floor the dashboard runs those scans back to back for as long as sessions are
 * busy, and the stall lands on every other client of the same server.
 *
 * A user's OWN actions bypass this (they call `refresh()` directly), so what it
 * paces is only "notice what changed elsewhere", where three seconds of
 * staleness on a status dot is invisible.
 */
const RESYNC_MIN_INTERVAL_MS = 3_000;

/** Unified-list page size. RECENT is capped far lower by the model. */
export const UNIFIED_LIMIT = 60;

/** How often the selected session's tail is re-read while it is producing output. */
const PREVIEW_INTERVAL_MS = 1_000;

/**
 * Ceiling the tail poll backs off to once the pane stops changing.
 *
 * `GET /api/sessions/:id/terminal` is not a cheap read either (~80-100ms
 * measured): it runs two `execSync` tmux calls and normalizes the whole byte
 * buffer before it takes the tail, all of it blocking the server's event loop.
 * A pane at its composer prints nothing, so polling it every second buys
 * nothing; anything landing in the tail resets the cadence to fast again.
 */
const PREVIEW_MAX_INTERVAL_MS = 5_000;

// ─────────────────────────────────────────────────────────────────────────────
// Preview policy (pure)
// ─────────────────────────────────────────────────────────────────────────────

export interface TuiPreviewContext {
  mode: TuiUiMode;
  /** Narrow layouts have no preview pane at all, so a poll would be wasted. */
  narrow: boolean;
  connection: TuiConnectionStatus;
  row: TuiRow | null;
}

/**
 * Is the selected row worth polling for a tail? Only a live session that is on
 * screen with the list in focus qualifies: a history row has no buffer to read,
 * and an overlay hides the pane it would repaint.
 */
export function shouldFetchPreview(context: TuiPreviewContext): boolean {
  if (context.mode !== 'list' || context.narrow) return false;
  if (context.connection === 'degraded' || context.connection === 'down') return false;
  const row = context.row;
  return row !== null && row.group !== 'recent';
}

/**
 * The static line a pane shows instead of a tail, or null when a tail is on its
 * way. Says what is true rather than "loading", which would never resolve.
 */
export function previewNoteFor(row: TuiRow | null, connection: TuiConnectionStatus): string | null {
  if (!row) return null;
  if (connection === 'degraded' || connection === 'down') return null;
  if (row.group === 'recent') return 'this session is not running: no live output to show';
  return null;
}

/**
 * Delay before the next AMBIENT refetch: the debounce, unless that would land
 * inside the floor since the last one started, in which case it waits out the
 * rest of the floor. Measured start-to-start, so a slow scan cannot be followed
 * immediately by another one.
 *
 * `lastRefreshAt` of 0 means "never refreshed", which the arithmetic handles on
 * its own: the gap is enormous, so the first refetch pays the debounce only.
 */
export function resyncDelayMs(
  now: number,
  lastRefreshAt: number,
  debounceMs = RESYNC_DEBOUNCE_MS,
  minIntervalMs = RESYNC_MIN_INTERVAL_MS
): number {
  return Math.max(debounceMs, minIntervalMs - (now - lastRefreshAt));
}

/**
 * How long to wait before re-reading the selected session's tail, given how
 * many consecutive reads came back identical.
 *
 * Doubling from one second to a five-second ceiling, and ANY change resets the
 * count, so a pane that is printing is read every second while a pane sitting
 * at its composer costs one read every five. The counter is also reset when the
 * selection moves and when this dashboard sends input, so the read that should
 * show a reply is never the backed-off one.
 */
export function previewIntervalMs(
  unchangedReads: number,
  baseMs = PREVIEW_INTERVAL_MS,
  maxMs = PREVIEW_MAX_INTERVAL_MS
): number {
  const steps = Math.min(Math.max(0, Math.trunc(unchangedReads)), 10);
  return Math.min(baseMs * 2 ** steps, maxMs);
}

/**
 * Would painting `next` change anything? The preview polls on a timer, and a
 * quiet session returns the same bytes every time; comparing here is what keeps
 * that poll from bumping the model's revision and repainting the frame, and it
 * is also what drives the poll's own backoff.
 */
export function samePreview(previous: TuiPreview | null, next: TuiPreview | null): boolean {
  if (previous === next) return true;
  if (!previous || !next) return false;
  if (previous.sessionId !== next.sessionId) return false;
  if (previous.error !== next.error || previous.note !== next.note) return false;
  if (previous.lines.length !== next.lines.length) return false;
  return previous.lines.every((line, i) => line === next.lines[i]);
}

// ─────────────────────────────────────────────────────────────────────────────
// Repaint policy (pure)
// ─────────────────────────────────────────────────────────────────────────────

/** Everything a frame depends on, cheap enough to compare on every event. */
export interface TuiFrameKey {
  revision: number;
  cols: number;
  rows: number;
  tick: number;
}

export function sameFrame(previous: TuiFrameKey | null, next: TuiFrameKey): boolean {
  return (
    previous !== null &&
    previous.revision === next.revision &&
    previous.cols === next.cols &&
    previous.rows === next.rows &&
    previous.tick === next.tick
  );
}

/** Only a WORKING row animates, so only a WORKING row justifies a tick timer. */
export function shouldAnimate(rows: readonly TuiRow[]): boolean {
  return rows.some((row) => row.state === 'working');
}

// ─────────────────────────────────────────────────────────────────────────────
// Rows (pure)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * tmux sessions as dashboard rows, for when no server answered.
 *
 * They are tagged `live` deliberately: a running pane is the only liveness
 * evidence that exists without a server, and the alternative (no `live` source)
 * would classify every attachable session as history and file it under RECENT.
 * With no classification running they land in IDLE, which is honest: unknown
 * state, still attachable.
 */
export function tmuxRowsToSessions(sessions: readonly TuiTmuxSession[]): TuiSessionRow[] {
  return sessions.map((session) => ({
    sessionId: session.sessionId ?? session.muxName,
    muxName: session.muxName,
    sources: ['live', 'mux'],
    ...(session.name ? { name: session.name } : {}),
    ...(session.mode ? { mode: session.mode } : {}),
    ...(session.workingDir ? { workingDir: session.workingDir } : {}),
    ...(session.createdAt ? { createdAt: session.createdAt, lastActivityAt: session.createdAt } : {}),
  }));
}

/**
 * Stamp each row with the tmux session that backs it. The mux name carries only
 * the first 8 characters of the session id (`conclavehub-<prefix>`), so the join is
 * by prefix; a row that matches nothing keeps no mux name and cannot be
 * attached, which is exactly what the attach path then reports.
 */
export function applyMuxNames(sessions: readonly TuiSessionRow[], tmux: readonly TuiTmuxSession[]): TuiSessionRow[] {
  if (tmux.length === 0) return sessions.map((session) => ({ ...session }));
  return sessions.map((session) => {
    const match = tmux.find(
      (entry) => entry.sessionId === session.sessionId || session.sessionId.startsWith(entry.sessionIdPrefix)
    );
    return match ? { ...session, muxName: match.muxName } : { ...session };
  });
}

/**
 * Fold the live-only counters onto the rows the unified list produced: the
 * pane's last Enter (which dates a running turn and orders the WORKING group)
 * and the token totals the wide layout shows.
 *
 * A ZERO is treated as "unknown" rather than merged, and that is the whole
 * reason this is not a spread: `stateSince()` reads `lastSubmitAt ?? createdAt`,
 * and 0 is not nullish, so merging a 0 would date every never-submitted session
 * to the epoch and sort it as the oldest turn on the list. The join is on the
 * FULL id, since both sides come from the same server.
 */
export function applyLiveMetrics(
  sessions: readonly TuiSessionRow[],
  metrics: readonly TuiLiveSessionMetrics[]
): TuiSessionRow[] {
  if (metrics.length === 0) return sessions.map((session) => ({ ...session }));
  const byId = new Map(metrics.map((entry) => [entry.sessionId, entry]));
  return sessions.map((session) => {
    const live = byId.get(session.sessionId);
    if (!live) return { ...session };
    return {
      ...session,
      ...(live.lastSubmitAt ? { lastSubmitAt: live.lastSubmitAt } : {}),
      ...(live.inputTokens ? { inputTokens: live.inputTokens } : {}),
      ...(live.outputTokens ? { outputTokens: live.outputTokens } : {}),
    };
  });
}

export const STATE_TONE: Record<TuiSessionState, Tone> = {
  'blocked-permission': 'err',
  'blocked-question': 'err',
  waiting: 'warn',
  working: 'ok',
  idle: 'idle',
  recent: 'idle',
};

export interface TuiListLine {
  /** 1-based position, the same number `conclavehub tui <n>` takes. */
  index: number;
  state: TuiSessionState;
  label: string;
  workingDir: string;
}

/**
 * Label column cap. History rows are labelled by their opening prompt, and one
 * long prompt pads every other row of the table out to its width.
 */
const LIST_LABEL_WIDTH = 48;

export function truncateLabel(text: string, width: number): string {
  return text.length <= width ? text : `${text.slice(0, Math.max(1, width - 1))}…`;
}

/** `--list` rows, in the dashboard's own order so `<n>` and the TUI agree. */
export function buildListLines(rows: readonly TuiRow[], labelWidth = LIST_LABEL_WIDTH): TuiListLine[] {
  return rows.map((row, i) => ({
    index: i + 1,
    state: row.state,
    label: truncateLabel(rowLabel(row.session), labelWidth),
    workingDir: row.session.workingDir ?? '',
  }));
}

// ─────────────────────────────────────────────────────────────────────────────
// Entry points
// ─────────────────────────────────────────────────────────────────────────────

type Snapshot = { kind: 'ok'; rows: TuiRow[]; degraded: boolean } | { kind: 'auth' };

/**
 * One read of the world for the non-interactive paths. Same client, same
 * classification and same ordering as the dashboard, so `--list`'s numbers are
 * the numbers `conclavehub tui <n>` takes.
 */
export async function snapshot(client: TuiClient): Promise<Snapshot> {
  const server = await client.connect();
  if (server?.authRequired) return { kind: 'auth' };
  const model = createTuiModel();
  if (!server) {
    model.replaceSessions(tmuxRowsToSessions(await client.enumerateTmuxSessions()));
    return { kind: 'ok', rows: model.rows(), degraded: true };
  }
  const [sessions, approvals, tmux, metrics] = await Promise.all([
    client.fetchUnifiedSessions(UNIFIED_LIMIT),
    client.fetchApprovals().catch(() => []),
    client.enumerateTmuxSessions().catch(() => [] as TuiTmuxSession[]),
    client.fetchLiveSessionMetrics().catch(() => [] as TuiLiveSessionMetrics[]),
  ]);
  // Same merge as the dashboard, so `--list`'s numbers stay the numbers
  // `conclavehub tui <n>` takes: the WORKING group's order depends on it.
  model.replaceSessions(applyLiveMetrics(applyMuxNames(sessions, tmux), metrics));
  model.setApprovals(approvals);
  return { kind: 'ok', rows: model.rows(), degraded: false };
}
