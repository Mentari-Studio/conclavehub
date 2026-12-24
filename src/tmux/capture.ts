/**
 * @fileoverview Turns a tmux capture into terminal text: widths, scrollback, frame and cursor.
 */

type GraphemeSegmenter = {
  segment(input: string): Iterable<{ segment: string }>;
};

const GRAPHEME_SEGMENTER: GraphemeSegmenter | null = (() => {
  try {
    const Segmenter = (
      Intl as typeof Intl & {
        Segmenter?: new (locale?: string, options?: { granularity: 'grapheme' }) => GraphemeSegmenter;
      }
    ).Segmenter;
    return Segmenter ? new Segmenter(undefined, { granularity: 'grapheme' }) : null;
  } catch {
    return null;
  }
})();

function findEscapeEnd(text: string, start: number): number {
  const type = text[start + 1];
  if (type === '[') {
    for (let i = start + 2; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code >= 0x40 && code <= 0x7e) return i;
    }
    return text.length - 1;
  }

  if (type === ']') {
    for (let i = start + 2; i < text.length; i++) {
      if (text.charCodeAt(i) === 0x07) return i;
      if (text[i] === '\x1b' && text[i + 1] === '\\') return i + 1;
    }
    return text.length - 1;
  }

  if (type === 'P' || type === '^' || type === '_' || type === 'X') {
    for (let i = start + 2; i < text.length; i++) {
      if (text.charCodeAt(i) === 0x07) return i;
      if (text[i] === '\x1b' && text[i + 1] === '\\') return i + 1;
    }
    return text.length - 1;
  }

  return Math.min(start + 1, text.length - 1);
}

function sanitizePaneLineStyles(line: string): string {
  let result = '';
  for (let i = 0; i < line.length; i++) {
    if (line[i] !== '\x1b') {
      result += line[i];
      continue;
    }

    const end = findEscapeEnd(line, i);
    const sequence = line.slice(i, end + 1);
    if (isSgrSequence(sequence)) {
      result += sequence;
    }
    i = end;
  }
  return result;
}

function isSgrSequence(sequence: string): boolean {
  return (
    sequence.length >= 3 &&
    sequence.charCodeAt(0) === 27 &&
    sequence[1] === '[' &&
    sequence.endsWith('m') &&
    /^[0-9;:]*$/.test(sequence.slice(2, -1))
  );
}

function isZeroWidthCodePoint(codePoint: number): boolean {
  return (
    codePoint === 0x00ad ||
    codePoint === 0x034f ||
    codePoint === 0x061c ||
    codePoint === 0x115f ||
    codePoint === 0x1160 ||
    codePoint === 0x17b4 ||
    codePoint === 0x17b5 ||
    codePoint === 0x180e ||
    codePoint === 0x200b ||
    codePoint === 0x200c ||
    codePoint === 0x200d ||
    codePoint === 0x2060 ||
    codePoint === 0xfeff ||
    (codePoint >= 0x0300 && codePoint <= 0x036f) ||
    (codePoint >= 0x0483 && codePoint <= 0x0489) ||
    (codePoint >= 0x0591 && codePoint <= 0x05bd) ||
    codePoint === 0x05bf ||
    (codePoint >= 0x05c1 && codePoint <= 0x05c2) ||
    (codePoint >= 0x05c4 && codePoint <= 0x05c5) ||
    codePoint === 0x05c7 ||
    (codePoint >= 0x0610 && codePoint <= 0x061a) ||
    (codePoint >= 0x064b && codePoint <= 0x065f) ||
    codePoint === 0x0670 ||
    (codePoint >= 0x06d6 && codePoint <= 0x06dc) ||
    (codePoint >= 0x06df && codePoint <= 0x06e4) ||
    (codePoint >= 0x06e7 && codePoint <= 0x06e8) ||
    (codePoint >= 0x06ea && codePoint <= 0x06ed) ||
    codePoint === 0x0711 ||
    (codePoint >= 0x0730 && codePoint <= 0x074a) ||
    (codePoint >= 0x07a6 && codePoint <= 0x07b0) ||
    (codePoint >= 0x07eb && codePoint <= 0x07f3) ||
    (codePoint >= 0x0816 && codePoint <= 0x0819) ||
    (codePoint >= 0x081b && codePoint <= 0x0823) ||
    (codePoint >= 0x0825 && codePoint <= 0x0827) ||
    (codePoint >= 0x0829 && codePoint <= 0x082d) ||
    (codePoint >= 0x0859 && codePoint <= 0x085b) ||
    (codePoint >= 0x08d3 && codePoint <= 0x08e1) ||
    (codePoint >= 0x08e3 && codePoint <= 0x0902) ||
    (codePoint >= 0x093a && codePoint <= 0x093c) ||
    codePoint === 0x094d ||
    (codePoint >= 0x0951 && codePoint <= 0x0957) ||
    (codePoint >= 0x0962 && codePoint <= 0x0963) ||
    (codePoint >= 0x1ab0 && codePoint <= 0x1aff) ||
    (codePoint >= 0x1dc0 && codePoint <= 0x1dff) ||
    (codePoint >= 0x20d0 && codePoint <= 0x20ff) ||
    (codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
    (codePoint >= 0xfe20 && codePoint <= 0xfe2f) ||
    (codePoint >= 0xe0100 && codePoint <= 0xe01ef)
  );
}

function isWideCodePoint(codePoint: number): boolean {
  return (
    codePoint >= 0x1100 &&
    (codePoint <= 0x115f ||
      codePoint === 0x2329 ||
      codePoint === 0x232a ||
      (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
      (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
      (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
      (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
      (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
      (codePoint >= 0xff00 && codePoint <= 0xff60) ||
      (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
      (codePoint >= 0x1f300 && codePoint <= 0x1faff) ||
      (codePoint >= 0x20000 && codePoint <= 0x3fffd))
  );
}

function nextGrapheme(text: string, start: number): { value: string; nextIndex: number } {
  if (GRAPHEME_SEGMENTER) {
    const iterator = GRAPHEME_SEGMENTER.segment(text.slice(start))[Symbol.iterator]();
    const next = iterator.next();
    if (!next.done && next.value.segment) {
      return { value: next.value.segment, nextIndex: start + next.value.segment.length };
    }
  }

  const first = text.codePointAt(start);
  if (first === undefined) return { value: '', nextIndex: start + 1 };
  let value = String.fromCodePoint(first);
  let nextIndex = start + value.length;
  while (nextIndex < text.length) {
    const codePoint = text.codePointAt(nextIndex);
    if (codePoint === undefined || !isZeroWidthCodePoint(codePoint)) break;
    const mark = String.fromCodePoint(codePoint);
    value += mark;
    nextIndex += mark.length;
  }
  return { value, nextIndex };
}

function terminalCellWidth(grapheme: string): number {
  let hasVisible = false;
  let hasWide = false;
  for (let i = 0; i < grapheme.length; i++) {
    const codePoint = grapheme.codePointAt(i);
    if (codePoint === undefined) continue;
    if (codePoint > 0xffff) i++;
    if (isZeroWidthCodePoint(codePoint) || codePoint < 0x20 || (codePoint >= 0x7f && codePoint < 0xa0)) {
      continue;
    }
    hasVisible = true;
    if (isWideCodePoint(codePoint)) hasWide = true;
  }
  if (!hasVisible) return 0;
  return hasWide ? 2 : 1;
}

function truncatePaneLineByVisibleColumns(line: string, maxColumns: number): string {
  let result = '';
  let visibleColumns = 0;
  let sawSgr = false;

  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\x1b') {
      const end = findEscapeEnd(line, i);
      const sequence = line.slice(i, end + 1);
      if (isSgrSequence(sequence)) {
        result += sequence;
        sawSgr = true;
      }
      i = end;
      continue;
    }

    const grapheme = nextGrapheme(line, i);
    const width = terminalCellWidth(grapheme.value);
    if (width === 0) {
      result += grapheme.value;
    } else if (visibleColumns + width <= maxColumns) {
      result += grapheme.value;
      visibleColumns += width;
    } else {
      break;
    }
    i = grapheme.nextIndex - 1;
    if (visibleColumns >= maxColumns) {
      continue;
    }
  }

  if (sawSgr) {
    result += '\x1b[0m';
  }
  return result;
}

/**
 * Normalize scrollback line endings to `\r\n` so a fresh xterm replays each line
 * at column 0 (COD-138).
 *
 * `capture-pane -p -e -S -` (full-history capture) joins scrollback rows with a
 * BARE `\n`. The browser xterm is created with the default `convertEol: false`
 * (correct for the live PTY stream, which already carries real `\r\n`), so a bare
 * `\n` drops a row without returning the cursor to column 0. Replaying that raw
 * buffer on a full page reload makes every line start one column further right —
 * the diagonal "staircase". The visible/tab-switch path avoids this by repainting
 * each row with an absolute cursor CSI (`formatPaneSnapshot`); the full-history
 * path returns raw scrollback, so it must be CRLF-normalized here.
 *
 * `\r?\n → \r\n` is idempotent on already-CRLF input and leaves a lone `\r` (an
 * intentional in-line column reset / overwrite) untouched.
 */
export function normalizeScrollbackEol(buffer: string): string {
  return buffer.replace(/\r?\n/g, '\r\n');
}

/** `capture-pane -p` text as rows: tmux ends it with one `\n`, and '' has none. */
function captureRows(text: string): string[] {
  return text === '' ? [] : text.replace(/\n$/, '').split('\n');
}

/**
 * Least overlap that places a frame in a screen: rows compared, and how many
 * of them hold text. A placement too LOW repeats the rows between the true one
 * and it, so a short overlap (one `$` or `❯` row, a rule line) is not trusted:
 * past this, the plain join, which can only lose rows, is the safer answer.
 */
const FRAME_MATCH_MIN_ROWS = 3;

const FRAME_MATCH_MIN_CONTENT_ROWS = 2;

/**
 * A captured row as plain text: escape sequences (SGR, OSC 8 links) and
 * trailing blanks dropped. Two tmuxes render the same cell content, but need
 * not encode its attributes the same way.
 */
function capturedRowText(row: string): string {
  // eslint-disable-next-line no-control-regex
  return row.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g, '').trimEnd();
}

/**
 * Where a later frame of the same pane begins among the rows of an earlier
 * screen capture, or -1 when that cannot be told.
 *
 * The frame's top rows must equal the screen's rows from that index on, as
 * text. Two rows are left out of the comparison: the screen's trailing blank
 * rows (output after the screen read fills them in the frame) and its last
 * content row (output in flight may have finished it since). Every compared
 * row must match, the overlap must reach FRAME_MATCH_MIN_ROWS rows with
 * FRAME_MATCH_MIN_CONTENT_ROWS of them non-blank, and the SMALLEST index wins,
 * so a block that merely repeats further down is only chosen when nothing
 * above it matches. A row that changed between the two reads (a spinner, a
 * clock) fails the true placement; the minimum keeps a lower one from being
 * taken on a row or two that happen to be equal.
 *
 * An agent TUI mid-turn (Claude Code, codex, opencode) is not placed: it keeps
 * a live region (spinner, composer, footer) pinned to the bottom and inserts new
 * rows above it, so the frame is not a shifted copy of the screen and the
 * comparison down to the screen's last content row fails. The caller then falls
 * back to the plain join. A plain shell places, unless the frame starts on the
 * second half of a wrapped line: -J holds that line as one screen row, so it
 * matches nothing and the plain join applies too.
 */
export function findFrameInScreen(screenRows: string[], frameRows: string[]): number {
  const screen = screenRows.map(capturedRowText);
  const frame = frameRows.map(capturedRowText);
  let lastContent = screen.length - 1;
  while (lastContent >= 0 && screen[lastContent] === '') lastContent--;
  for (let start = 0; start < lastContent; start++) {
    const overlap = Math.min(lastContent - start, frame.length);
    if (overlap < FRAME_MATCH_MIN_ROWS) break; // only shrinks from here on
    let matches = true;
    let contentRows = 0;
    for (let k = 0; k < overlap && matches; k++) {
      if (screen[start + k] !== frame[k]) matches = false;
      else if (frame[k] !== '') contentRows++;
    }
    if (matches && contentRows >= FRAME_MATCH_MIN_CONTENT_ROWS) return start;
  }
  return -1;
}

/**
 * Put scrollback rows read elsewhere (`PaneCaptureOptions.scrollbackOverride`)
 * above a visible-frame capture, as one capture in tmux's own shape: rows joined
 * by a bare `\n`. Undefined or empty scrollback leaves the frame as it is.
 *
 * `screen` is that other pane's screen, read right after its scrollback. The
 * frame is captured later, so rows can have scrolled out of it in between, and
 * a frame showing part of a taller screen starts below that screen's top.
 * Either way the screen rows above the frame's first row are in neither the
 * scrollback nor the frame, so they go between the two. When the frame cannot
 * be placed in the screen ({@link findFrameInScreen}), the join is the plain
 * scrollback-over-frame one.
 */
export function joinScrollbackAndFrame(scrollback: string | undefined, frame: string, screen?: string): string {
  let above = scrollback ? captureRows(scrollback) : [];
  if (screen) {
    const screenRows = captureRows(screen);
    const frameStart = findFrameInScreen(screenRows, captureRows(frame));
    if (frameStart > 0) {
      // The remote screen is a capture of its own too, encoded from the default
      // state: the history's last row must not leave its attributes active.
      if (above.length > 0) above[above.length - 1] += '\x1b[0m';
      above = above.concat(screenRows.slice(0, frameStart));
    }
  }
  // Separate captures: tmux encodes the frame relative to the DEFAULT state, so
  // the rows above it must not leave their attributes active.
  return above.length > 0 ? `${above.join('\n')}\x1b[0m\n${frame}` : frame;
}

/** Pane geometry and caret position, as `display-message` reports them. */
interface PaneCursorGeometry {
  cols: number;
  rows: number;
  cursorX: number;
  cursorY: number;
  /**
   * `#{history_size}`: rows tmux holds ABOVE the visible frame, i.e. what a
   * full-history capture can add. Absent when the query did not return it.
   * Optional and validated on its own, so a bad value never voids the caret.
   */
  historyLines?: number;
  /** Whether the pane is in the alternate screen (`#{alternate_on}`), when tmux reported it. */
  alternateOn?: boolean;
}

/**
 * Read the pane's cursor and size, or null when tmux cannot say.
 *
 * The four geometry fields are validated together: a caller that gets a value
 * back can place a caret with it, and one that gets null must not try. The
 * optional fifth and sixth fields, the history depth and the alternate-screen
 * flag, are only informational, so a bad one is dropped rather than
 * discarding a good caret.
 */
export function queryPaneCursor(run: () => string): PaneCursorGeometry | null {
  let raw: string;
  try {
    raw = run().trim();
  } catch (cursorErr) {
    console.error('[TmuxManager] Failed to query pane cursor after capture:', cursorErr);
    return null;
  }
  const [cursorX, cursorY, cols, rows, historyLines, alternateOn] = raw
    .split(/\s+/)
    .map((value) => parseInt(value, 10));
  if (
    !Number.isFinite(cursorX) ||
    !Number.isFinite(cursorY) ||
    !Number.isFinite(cols) ||
    !Number.isFinite(rows) ||
    cursorX < 0 ||
    cursorY < 0 ||
    cols <= 0 ||
    rows <= 0
  ) {
    return null;
  }
  const geometry: PaneCursorGeometry = { cols, rows, cursorX, cursorY };
  if (Number.isFinite(historyLines) && historyLines >= 0) geometry.historyLines = historyLines;
  if (alternateOn === 0 || alternateOn === 1) geometry.alternateOn = alternateOn === 1;
  return geometry;
}

/** SGR attributes, which is all `capture-pane -e` emits. */
// eslint-disable-next-line no-control-regex
const CAPTURE_STYLE_SEQUENCE = /\x1b\[[0-9;:]*m/g;

/** Whether a capture holds anything a reader would see, styles discounted. */
export function hasVisibleContent(capture: string): boolean {
  return /\S/.test(capture.replace(CAPTURE_STYLE_SEQUENCE, ''));
}

/**
 * Put the caret back where the pane has it, counting UP from the bottom of what
 * was just replayed.
 *
 * Relative rather than absolute (`CUP`) on purpose. `\x1b[<row>;<col>H` numbers
 * rows from the top of the browser's screen, so it only lands correctly while
 * the browser's row count equals the pane's — and it need not, because
 * `resizeWindow` fires its tmux resize without waiting, so a capture can be
 * taken before a requested resize has been applied. Counting up from the last
 * replayed row is anchored to the content instead, which is the thing both ends
 * genuinely share.
 */
export function formatCursorRestore(geometry: PaneCursorGeometry): string {
  const up = Math.max(0, geometry.rows - 1 - geometry.cursorY);
  const right = Math.max(0, geometry.cursorX);
  // `\r` first so the column is known: the replay leaves the caret wherever the
  // last row's text ended.
  return `${up > 0 ? `\x1b[${up}A` : ''}\r${right > 0 ? `\x1b[${right}C` : ''}`;
}

/**
 * Split the output of `capture-pane -p \; display-message -p '<cursor format>'`
 * into the captured rows and the cursor line, which tmux prints last. Null unless
 * that last line has the cursor query's shape (four leading integers), so a query
 * that printed nothing can never have the frame's own last row taken for it.
 */
export function splitFrameAndCursor(output: string): { frame: string; cursor: string } | null {
  const body = output.endsWith('\n') ? output.slice(0, -1) : output;
  const split = body.lastIndexOf('\n');
  const cursor = body.slice(split + 1);
  if (!/^\d+ \d+ \d+ \d+(?: |$)/.test(cursor)) return null;
  return { frame: body.slice(0, split + 1), cursor };
}

export function formatPaneSnapshot(
  lines: string[],
  geometry: { cols: number; rows: number; cursorX: number; cursorY: number }
): string {
  const cols = Math.max(1, geometry.cols);
  // Paint the full pane width. Earlier this dropped the rightmost column
  // (cols - 1) out of caution about last-column autowrap, but every painted
  // row is immediately followed by an absolute cursor-position CSI (the next
  // row's `\x1b[r;1H`, or the final cursor move), which cancels xterm's
  // pending-wrap state before any further glyph — so the last column is safe.
  const paintCols = cols;
  const rows = Math.max(1, geometry.rows);
  const parts: string[] = [];
  for (let row = 0; row < Math.min(lines.length, rows); row++) {
    const safeLine = truncatePaneLineByVisibleColumns(sanitizePaneLineStyles(lines[row]), paintCols);
    parts.push(`\x1b[${row + 1};1H${safeLine}`);
  }
  const cursorX = Math.max(0, Math.min(cols - 1, geometry.cursorX));
  const cursorY = Math.max(0, Math.min(rows - 1, geometry.cursorY));
  parts.push(`\x1b[${cursorY + 1};${cursorX + 1}H`);
  return parts.join('');
}
