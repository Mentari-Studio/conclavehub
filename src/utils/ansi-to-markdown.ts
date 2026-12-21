/**
 * @fileoverview Converts terminal ANSI SGR styling into clean Markdown so CLI replies
 * preserve bold, italic, strikethrough, lists, headings, code blocks, links, and tables
 * in ConclaveHub chat. Plain Markdown without ESC sequences passes through untouched.
 */

// eslint-disable-next-line no-control-regex
const SGR_RE = /\x1b\[([0-9;]*)m/g;
// eslint-disable-next-line no-control-regex
const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
// eslint-disable-next-line no-control-regex
const NON_SGR_CSI_RE = /\x1b\[[0-9;?]*[A-Za-ln-z]/g;
// eslint-disable-next-line no-control-regex
const OTHER_ESC_RE = /\x1b[@-Z\\-_]/g;

interface StyleState {
  bold: boolean;
  italic: boolean;
  strike: boolean;
}

function wrapSegment(seg: string, st: StyleState): string {
  if (!seg) return '';
  if (!st.bold && !st.italic && !st.strike) return seg;
  // Keep leading/trailing whitespace outside Markdown delimiters so `**foo **` never breaks rendering.
  const lead = /^\s*/.exec(seg)?.[0] ?? '';
  const trail = /\s*$/.exec(seg)?.[0] ?? '';
  const core = seg.slice(lead.length, seg.length - trail.length);
  if (!core) return seg;
  let out = core;
  if (st.strike) out = `~~${out}~~`;
  if (st.italic) out = `*${out}*`;
  if (st.bold) out = `**${out}**`;
  return `${lead}${out}${trail}`;
}

function convertLine(line: string): string {
  if (!line.includes('\x1b')) return line;
  const cleaned = line.replace(OSC_RE, '').replace(NON_SGR_CSI_RE, '').replace(OTHER_ESC_RE, '');
  const state: StyleState = { bold: false, italic: false, strike: false };
  let out = '';
  let last = 0;
  SGR_RE.lastIndex = 0;

  for (let m: RegExpExecArray | null; (m = SGR_RE.exec(cleaned)); ) {
    if (m.index > last) {
      out += wrapSegment(cleaned.slice(last, m.index), state);
    }
    const rawCodes = m[1] ? m[1].split(';').map((n) => Number(n)) : [0];
    for (const c of rawCodes) {
      if (c === 0) {
        state.bold = false;
        state.italic = false;
        state.strike = false;
      } else if (c === 1) state.bold = true;
      else if (c === 3) state.italic = true;
      else if (c === 9) state.strike = true;
      else if (c === 22) state.bold = false;
      else if (c === 23) state.italic = false;
      else if (c === 29) state.strike = false;
    }
    last = SGR_RE.lastIndex;
  }
  if (last < cleaned.length) {
    out += wrapSegment(cleaned.slice(last), state);
  }
  return out;
}

/**
 * Convert ANSI-styled terminal output into Markdown while keeping fenced code blocks
 * (` ```ansi ` / ` ```terminal ` or regular code fences) intact.
 * Returns `text` unchanged if it contains no ESC (`\x1b`) character.
 */
export function ansiToMarkdown(text: string): string {
  if (!text || !text.includes('\x1b')) return text;
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let inFence = false;
  let keepAnsiInFence = false;

  for (const line of lines) {
    const fenceMatch = /^\s*```\s*([\w+#./:@-]*)/.exec(line);
    if (!inFence && fenceMatch) {
      inFence = true;
      const lang = (fenceMatch[1] || '').toLowerCase();
      keepAnsiInFence = lang === 'ansi' || lang === 'terminal';
      out.push(line);
      continue;
    }
    if (inFence) {
      if (/^\s*```/.test(line)) {
        inFence = false;
        keepAnsiInFence = false;
        out.push(line);
        continue;
      }
      if (keepAnsiInFence) {
        out.push(line);
      } else {
        out.push(line.replace(OSC_RE, '').replace(SGR_RE, '').replace(NON_SGR_CSI_RE, '').replace(OTHER_ESC_RE, ''));
      }
      continue;
    }
    out.push(convertLine(line));
  }

  return out.join('\n');
}
