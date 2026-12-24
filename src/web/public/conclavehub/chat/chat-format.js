/**
 * @fileoverview Rich chat formatting components & pure helpers for ConclaveHub workspace chat.
 *
 * Supports:
 * - Inline: colors, filepaths/filenames (clickable to Monaco), HTTP method+route pills, diff stats (+N -M),
 *   commit SHAs & #PR refs, env vars & CLI flags, status/HTTP badges, <kbd> shortcuts, ||spoilers||,
 *   Discord-style dynamic <t:unix:R> timestamps, inline progress bars, footnotes [^1], smart link chips.
 * - Blocks: GitHub alert callouts ([!NOTE/TIP/IMPORTANT/WARNING/CAUTION]), collapsible <details>,
 *   ANSI colored terminal logs, code block filename headers + line numbers + shell `$ ` copy strip +
 *   JSON pretty/compact toggle, live sortable CSV/TSV tables, lightweight Mermaid SVG renderer,
 *   and structured agent tool-call summary cards.
 */
import { html, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { BASE } from '../router.js';
import { highlight } from './chat-text.js';

const enc = encodeURIComponent;

// --------------------------------------------------------------------------- Inline matchers

export const COLOR_VAL_RE =
  /^(?:#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)|hsla?\(\s*\d{1,3}\s*,\s*\d{1,3}%\s*,\s*\d{1,3}%(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\))$/;
const FILE_EXT =
  'ts|tsx|mts|cts|js|jsx|mjs|cjs|json|css|scss|less|html|htm|md|mdx|py|rs|go|sh|bash|zsh|yml|yaml|toml|ini|env|sql|xml|svg|kt|kts|java|c|h|cpp|hpp|rb|php|swift|dart|vue|svelte|dockerfile|lock|txt|log|csv|pdf|png|jpg|jpeg|webp|gif';
export const FILE_PATH_RE = new RegExp(
  `^(?:\\.{0,2}\\/)?(?:[\\w.@-]+\\/)*[\\w.@-]+\\.(?:${FILE_EXT})(?::(\\d+)(?:-\\d+)?|#L(\\d+)(?:-L?\\d+)?)?$`,
  'i'
);
export const SPECIAL_FILE_RE =
  /^(?:(?:[\w.@-]+\/)*)(Dockerfile|Makefile|Jenkinsfile|Procfile|README|LICENSE|AGENTS\.md|CLAUDE\.md)(?::(\d+))?$/;

const HTTP_ROUTE_RE = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\/\S*)$/;
const KBD_RE =
  /^(?:(?:Cmd|Ctrl|Control|Alt|Opt|Option|Shift|Meta|Super)\+)+(?:[A-Z0-9]|Enter|Esc|Escape|Tab|Space|Backspace|Delete|Up|Down|Left|Right|F\d{1,2})$|^(?:Esc|Escape|Enter|Tab|Shift\+Enter|Cmd\+K|Ctrl\+K)$/i;
const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/;
const ENV_VAR_RE = /^[A-Z][A-Z0-9_]{3,60}$/;
const CLI_FLAG_RE = /^--[a-z][a-z0-9-]*(?:=[^\s]{1,40})?$/;
const HTTP_STATUS_RE = /^HTTP\s+([1-5]\d{2})(?:\s+[A-Za-z ]{2,20})?$/;
const PROGRESS_CODE_RE = /^progress:\s*(\d{1,3})%$/i;

export const PLAIN_TOKEN_RE = new RegExp(
  `(` +
    `<t:\\d{9,12}(?::[tTdDfFR])?>` +
    `|\\|\\|[^|\\n]{1,240}\\|\\|` +
    `|\\[\\^[a-zA-Z0-9_-]{1,24}\\]` +
    `|\\[(?:PASS|PASSED|FAIL|FAILED|WARN|WARNING|WIP|TODO|DONE|BLOCKED|OK|ERROR)\\]` +
    `|\\[[=\\-#>]{3,20}[\\s.\\-]{0,20}\\]\\s*\\d{1,3}%` +
    `|\\+\\d{1,6}\\s*(?:\\/\\s*)?-\\d{1,6}\\b` +
    `|#[0-9a-fA-F]{6}(?![0-9a-fA-F])` +
    `|(?:^|(?<=\\s))#[1-9]\\d{0,6}\\b` +
    `|(?:\\.{0,2}\\/)?(?:[\\w.-]+\\/)+[\\w.-]+\\.(?:${FILE_EXT})(?::\\d+(?:-\\d+)?|#L\\d+(?:-L?\\d+)?)?\\b` +
    `|\\b[\\w.-]+\\.(?:${FILE_EXT})(?::\\d+)?\\b` +
    `)`,
  'gi'
);

// --------------------------------------------------------------------------- Inline Components

export function SpoilerChip({ text }) {
  const [shown, setShown] = useState(false);
  return html`<button
    type="button"
    class=${'chat-spoiler' + (shown ? ' revealed' : '')}
    aria-pressed=${shown}
    title=${shown ? 'Click to hide spoiler' : 'Click to reveal spoiler'}
    onClick=${() => setShown(!shown)}
  >
    ${text}
  </button>`;
}

export function renderColorChip(raw) {
  return html`<span class="chat-color" title=${`Color ${raw}`}
    ><span class="chat-color-dot" style=${{ background: raw }} aria-hidden="true"></span><code>${raw}</code></span
  >`;
}

/**
 * Pure: the workspace file an agent meant by `path`. Agents often name a file from its own folder
 * (`DESIGN.md` for `docs/DESIGN.md`), so a path missing at the root matches the file whose path ends
 * with it; of several, the shallowest. '' when nothing matches.
 */
export function resolveWorkspacePath(paths, path) {
  if (paths.includes(path)) return path;
  const hits = paths.filter((p) => p.endsWith('/' + path));
  return hits.sort((a, b) => a.split('/').length - b.split('/').length || a.length - b.length)[0] ?? '';
}

export function renderFilePath(raw, wsId) {
  const lineMatch = /(?::(\d+)(?:-\d+)?|#L(\d+)(?:-L?\d+)?)$/.exec(raw);
  const lineNum = lineMatch ? lineMatch[1] || lineMatch[2] : '';
  const lineTag = lineMatch ? lineMatch[0] : '';
  const cleanPath = lineTag ? raw.slice(0, -lineTag.length) : raw;
  const normPath = cleanPath.replace(/^\.\//, '');
  const slash = normPath.lastIndexOf('/');
  const dir = slash >= 0 ? normPath.slice(0, slash + 1) : '';
  const name = slash >= 0 ? normPath.slice(slash + 1) : normPath;
  const content = html`<span class="chat-path-ico" aria-hidden="true">📄</span>${dir &&
    html`<span class="chat-path-dir">${dir}</span>`}<span class="chat-path-name">${name}</span>${lineTag &&
    html`<span class="chat-path-line">${lineTag}</span>`}`;
  if (wsId && !normPath.startsWith('..') && !normPath.startsWith('/')) {
    const dest = `/w/${enc(wsId)}/code?file=${enc(normPath)}${lineNum ? `&line=${enc(lineNum)}` : ''}`;
    return html`<a
      class="chat-path"
      href=${BASE + dest.slice(1)}
      onClick=${(e) => {
        // A plain click opens the file in the chat's viewer (which offers the editor); a modified one follows the link.
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
        e.preventDefault();
        window.dispatchEvent(
          new CustomEvent('conclavehub:open-file', { detail: { path: normPath, line: lineNum, editor: dest } })
        );
      }}
      title=${`Open ${normPath}`}
      >${content}</a
    >`;
  }
  return html`<span class="chat-path" title=${cleanPath}>${content}</span>`;
}

export function renderSmartLink(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, '');
    const path = (u.pathname + u.search).replace(/\/$/, '');
    const shortPath = path.length > 34 ? path.slice(0, 32) + '…' : path;
    return html`<a class="chat-link-chip" href=${url} target="_blank" rel="noopener noreferrer" title=${url}>
      <span class="chat-link-host">${host}</span>${shortPath &&
      html`<span class="chat-link-path">${shortPath}</span>`}<span class="chat-link-ext" aria-hidden="true">↗</span>
    </a>`;
  } catch {
    return html`<a href=${url} target="_blank" rel="noopener noreferrer">${url}</a>`;
  }
}

function formatDynamicTimestamp(raw) {
  const m = /^<t:(\d{9,12})(?::([tTdDfFR]))?>$/.exec(raw);
  if (!m) return raw;
  const sec = Number(m[1]);
  const style = m[2] || 'f';
  const date = new Date(sec * 1000);
  if (Number.isNaN(date.getTime())) return raw;
  let label;
  if (style === 'R') {
    const diff = Math.round((date.getTime() - Date.now()) / 1000);
    const abs = Math.abs(diff);
    const fmt = (n, unit) =>
      diff >= 0 ? `in ${n} ${unit}${n === 1 ? '' : 's'}` : `${n} ${unit}${n === 1 ? '' : 's'} ago`;
    label =
      abs < 60
        ? diff >= 0
          ? 'in a moment'
          : 'just now'
        : abs < 3600
          ? fmt(Math.round(abs / 60), 'min')
          : abs < 86400
            ? fmt(Math.round(abs / 3600), 'hour')
            : fmt(Math.round(abs / 86400), 'day');
  } else if (style === 't' || style === 'T') {
    label = date.toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      ...(style === 'T' ? { second: '2-digit' } : {}),
    });
  } else if (style === 'd' || style === 'D') {
    label = date.toLocaleDateString([], style === 'D' ? { dateStyle: 'medium' } : undefined);
  } else {
    label = date.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  }
  return html`<time class="chat-time-chip" datetime=${date.toISOString()} title=${date.toISOString()}
    >🕒 ${label}</time
  >`;
}

function renderProgress(pctRaw) {
  const pct = Math.max(0, Math.min(100, Number(pctRaw) || 0));
  return html`<span class="chat-prog" role="meter" aria-valuenow=${pct} aria-valuemin="0" aria-valuemax="100">
    <span class="chat-prog-track"><span class="chat-prog-fill" style=${{ width: `${pct}%` }}></span></span>
    <span class="chat-prog-val">${pct}%</span>
  </span>`;
}

function renderStatusBadge(label) {
  const up = label.toUpperCase();
  const cls =
    up === 'PASS' || up === 'PASSED' || up === 'DONE' || up === 'OK'
      ? 'is-ok'
      : up === 'FAIL' || up === 'FAILED' || up === 'ERROR' || up === 'BLOCKED'
        ? 'is-err'
        : up === 'WARN' || up === 'WARNING' || up === 'WIP'
          ? 'is-warn'
          : 'is-info';
  return html`<span class=${'chat-badge ' + cls}>${up}</span>`;
}

export function renderInlineCode(code, wsId) {
  const trimmed = code.trim();
  if (COLOR_VAL_RE.test(trimmed)) return renderColorChip(trimmed);

  const http = HTTP_ROUTE_RE.exec(trimmed);
  if (http) {
    const m = http[1].toLowerCase();
    return html`<span class="chat-http">
      <span class=${'chat-http-m is-' + m}>${http[1]}</span>
      <code class="chat-http-p">${http[2]}</code>
    </span>`;
  }

  const httpSt = HTTP_STATUS_RE.exec(trimmed);
  if (httpSt) {
    const codeNum = Number(httpSt[1]);
    const cls = codeNum < 300 ? 'is-ok' : codeNum < 400 ? 'is-info' : codeNum < 500 ? 'is-warn' : 'is-err';
    return html`<span class=${'chat-badge ' + cls}>${trimmed}</span>`;
  }

  const prog = PROGRESS_CODE_RE.exec(trimmed);
  if (prog) return renderProgress(prog[1]);

  if (KBD_RE.test(trimmed)) {
    const keys = trimmed.split('+');
    return html`<span class="chat-kbd-group"
      >${keys.map((k, idx) => html`${idx > 0 ? '+' : ''}<kbd class="chat-kbd">${k}</kbd>`)}</span
    >`;
  }

  if (FILE_PATH_RE.test(trimmed) || SPECIAL_FILE_RE.test(trimmed)) return renderFilePath(trimmed, wsId);
  if (COMMIT_SHA_RE.test(trimmed)) {
    return html`<span class="chat-sha" title=${`Commit ${trimmed}`}>⎇ ${trimmed.slice(0, 7)}</span>`;
  }
  if (ENV_VAR_RE.test(trimmed)) return html`<code class="chat-env">${trimmed}</code>`;
  if (CLI_FLAG_RE.test(trimmed)) return html`<code class="chat-flag">${trimmed}</code>`;
  return html`<code>${code}</code>`;
}

export function renderPlainToken(part, wsId, fallback) {
  if (part.startsWith('<t:')) return formatDynamicTimestamp(part);
  if (part.startsWith('||') && part.endsWith('||') && part.length > 4) {
    return html`<${SpoilerChip} text=${part.slice(2, -2)} />`;
  }
  if (part.startsWith('[^') && part.endsWith(']')) {
    const id = part.slice(2, -1);
    return html`<sup class="chat-fn-ref" title=${`Footnote ${id}`}>${id}</sup>`;
  }
  if (part.startsWith('[') && part.endsWith(']')) {
    return renderStatusBadge(part.slice(1, -1));
  }
  const progBar = /^\[[=\-#>]{3,20}[\s.-]{0,20}\]\s*(\d{1,3})%$/.exec(part);
  if (progBar) return renderProgress(progBar[1]);

  const diffStat = /^\+(\d{1,6})\s*(?:\/\s*)?-(\d{1,6})$/.exec(part);
  if (diffStat) {
    return html`<span class="chat-diffstat"
      ><span class="is-add">+${diffStat[1]}</span><span class="is-del">-${diffStat[2]}</span></span
    >`;
  }
  if (/^#[1-9]\d{0,5}$/.test(part) && part.length !== 7) {
    return html`<span class="chat-ref" title=${`Reference ${part}`}>${part}</span>`;
  }
  if (COLOR_VAL_RE.test(part)) return renderColorChip(part);
  if (FILE_PATH_RE.test(part) || SPECIAL_FILE_RE.test(part)) return renderFilePath(part, wsId);
  return fallback(part);
}

// --------------------------------------------------------------------------- Block Components

const CALLOUT_META = {
  NOTE: { cls: 'is-note', icon: 'ℹ️', label: 'Note' },
  TIP: { cls: 'is-tip', icon: '💡', label: 'Tip' },
  IMPORTANT: { cls: 'is-important', icon: '📌', label: 'Important' },
  WARNING: { cls: 'is-warning', icon: '⚠️', label: 'Warning' },
  CAUTION: { cls: 'is-caution', icon: '🛑', label: 'Caution' },
};

export function CalloutBlock({ b, renderBlocks }) {
  const meta = CALLOUT_META[b.callout] ?? CALLOUT_META.NOTE;
  return html`<div class=${'chat-callout ' + meta.cls} role="note">
    <div class="chat-callout-head"><span aria-hidden="true">${meta.icon}</span> ${meta.label}</div>
    <div class="chat-callout-body">${renderBlocks(b.blocks)}</div>
  </div>`;
}

export function DetailsBlock({ b, renderBlocks }) {
  return html`<details class="chat-details">
    <summary>${b.summary || 'Details'}</summary>
    <div class="chat-details-body">${renderBlocks(b.blocks)}</div>
  </details>`;
}

export function ToolCardBlock({ b }) {
  const ok = b.status !== 'fail' && b.status !== 'error';
  return html`<details class="chat-tool-card">
    <summary>
      <span class=${'chat-badge ' + (ok ? 'is-ok' : 'is-err')}>${ok ? 'OK' : 'ERR'}</span>
      <strong class="chat-tool-name">${b.tool}</strong>
      <code class="chat-tool-cmd">${b.summary}</code>
      ${b.duration && html`<span class="meta">${b.duration}</span>`}
    </summary>
    ${b.body && html`<pre class="chat-tool-out"><code>${b.body}</code></pre>`}
  </details>`;
}

// ANSI SGR color parser (safe React/Preact spans using semantic classes — zero HTML injection).
const ANSI_RE = /\x1b\[([0-9;]*)m/g;
const ANSI_FG = {
  30: 'ansi-dim',
  31: 'ansi-red',
  32: 'ansi-green',
  33: 'ansi-yellow',
  34: 'ansi-blue',
  35: 'ansi-magenta',
  36: 'ansi-cyan',
  37: '',
  90: 'ansi-dim',
  91: 'ansi-red',
  92: 'ansi-green',
  93: 'ansi-yellow',
  94: 'ansi-blue',
  95: 'ansi-magenta',
  96: 'ansi-cyan',
  97: '',
};

export function hasAnsiCodes(text) {
  return /\x1b\[[0-9;]*m/.test(text);
}

export function renderAnsiLines(text) {
  const out = [];
  let fg = '';
  let bold = false;
  let last = 0;
  ANSI_RE.lastIndex = 0;
  for (let m; (m = ANSI_RE.exec(text)); ) {
    if (m.index > last) {
      const chunk = text.slice(last, m.index);
      const cls = [fg, bold ? 'ansi-bold' : ''].filter(Boolean).join(' ');
      out.push(cls ? html`<span class=${cls}>${chunk}</span>` : chunk);
    }
    const codes = (m[1] || '0').split(';').map(Number);
    for (const c of codes) {
      if (c === 0) {
        fg = '';
        bold = false;
      } else if (c === 1) bold = true;
      else if (c === 22) bold = false;
      else if (c === 39) fg = '';
      else if (c in ANSI_FG) fg = ANSI_FG[c];
    }
    last = ANSI_RE.lastIndex;
  }
  if (last < text.length) {
    const chunk = text.slice(last);
    const cls = [fg, bold ? 'ansi-bold' : ''].filter(Boolean).join(' ');
    out.push(cls ? html`<span class=${cls}>${chunk}</span>` : chunk);
  }
  return out;
}

// Sortable CSV/TSV block table
function parseCsv(raw, sep) {
  return raw
    .trim()
    .split('\n')
    .filter((l) => l.trim())
    .slice(0, 80)
    .map((line) => line.split(sep).map((c) => c.trim().replace(/^"|"$/g, '')));
}

export function CsvTableBlock({ text, sep = ',' }) {
  const [rawView, setRawView] = useState(false);
  const [sortCol, setSortCol] = useState(-1);
  const [asc, setAsc] = useState(true);
  const rows = parseCsv(text, sep);
  if (rows.length < 2) return html`<pre><code>${text}</code></pre>`;
  const head = rows[0];
  let body = rows.slice(1);
  if (sortCol >= 0) {
    body = [...body].sort((a, b) => {
      const av = a[sortCol] ?? '';
      const bv = b[sortCol] ?? '';
      const na = Number(av);
      const nb = Number(bv);
      const cmp = Number.isFinite(na) && Number.isFinite(nb) && av !== '' && bv !== '' ? na - nb : av.localeCompare(bv);
      return asc ? cmp : -cmp;
    });
  }
  const toggleSort = (i) => {
    if (sortCol === i) setAsc(!asc);
    else {
      setSortCol(i);
      setAsc(true);
    }
  };
  return html`<div class="code-block">
    <div class="code-head">
      <span>${sep === '\t' ? 'tsv' : 'csv'} · ${body.length} rows</span>
      <button type="button" class="linkish small" onClick=${() => setRawView(!rawView)}>
        ${rawView ? 'Table' : 'Raw'}
      </button>
    </div>
    ${rawView
      ? html`<pre><code>${text}</code></pre>`
      : html`<div class="md-table">
          <table>
            <thead>
              <tr>
                ${head.map(
                  (h, i) =>
                    html`<th key=${i}>
                      <button type="button" class="linkish small" onClick=${() => toggleSort(i)}>
                        ${h}${sortCol === i ? (asc ? ' ↑' : ' ↓') : ''}
                      </button>
                    </th>`
                )}
              </tr>
            </thead>
            <tbody>
              ${body.map(
                (r, ri) =>
                  html`<tr key=${ri}>
                    ${head.map((_, ci) => html`<td key=${ci}>${r[ci] ?? ''}</td>`)}
                  </tr>`
              )}
            </tbody>
          </table>
        </div>`}
  </div>`;
}

// Lightweight zero-dependency Mermaid SVG renderer for flowchart/graph & sequenceDiagram
function renderMermaidSvg(src) {
  const lines = src
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('%%'));
  if (!lines.length) return null;
  const first = lines[0];

  if (/^sequenceDiagram\b/i.test(first)) {
    const actors = [];
    const msgs = [];
    const addActor = (a) => {
      if (a && !actors.includes(a)) actors.push(a);
    };
    for (const l of lines.slice(1)) {
      const p = /^participant\s+(\S+)/i.exec(l);
      if (p) {
        addActor(p[1]);
        continue;
      }
      const m = /^(\S+?)\s*(->>|-->>|->|-->)\s*(\S+?)\s*:\s*(.+)$/.exec(l);
      if (m) {
        addActor(m[1]);
        addActor(m[3]);
        msgs.push({ from: m[1], dashed: m[2].startsWith('--'), to: m[3], text: m[4].trim() });
      }
    }
    if (!actors.length) return null;
    const colW = 150;
    const width = Math.max(320, actors.length * colW + 40);
    const height = Math.max(140, 76 + msgs.length * 42);
    const xOf = (a) => 20 + colW / 2 + actors.indexOf(a) * colW;
    return html`<svg
      class="chat-mermaid-svg"
      viewBox=${`0 0 ${width} ${height}`}
      role="img"
      aria-label="Sequence diagram"
    >
      <defs>
        <marker
          id="mm-arr"
          viewBox="0 0 10 10"
          refX="8"
          refY="5"
          markerWidth="6"
          markerHeight="6"
          orient="auto-start-reverse"
        >
          <path d="M0 1 L10 5 L0 9 Z" fill="var(--ui-accent)" />
        </marker>
      </defs>
      ${actors.map((a) => {
        const x = xOf(a);
        return html`<g key=${a}>
          <line x1=${x} y1="42" x2=${x} y2=${height - 14} stroke="var(--ui-border-strong)" stroke-dasharray="4 3" />
          <rect
            x=${x - 54}
            y="10"
            width="108"
            height="30"
            rx="6"
            fill="var(--ui-surface-2)"
            stroke="var(--ui-accent)"
          />
          <text x=${x} y="29" text-anchor="middle" font-size="12" font-weight="600" fill="var(--ui-text)"
            >${a.slice(0, 14)}</text
          >
        </g>`;
      })}
      ${msgs.map((m, i) => {
        const y = 66 + i * 40;
        const x1 = xOf(m.from);
        const x2 = xOf(m.to);
        return html`<g key=${i}>
          <line
            x1=${x1}
            y1=${y}
            x2=${x2}
            y2=${y}
            stroke="var(--ui-accent)"
            stroke-width="1.8"
            stroke-dasharray=${m.dashed ? '5 3' : undefined}
            marker-end="url(#mm-arr)"
          />
          <text x=${(x1 + x2) / 2} y=${y - 6} text-anchor="middle" font-size="11" fill="var(--ui-text)">
            ${m.text.slice(0, 36)}
          </text>
        </g>`;
      })}
    </svg>`;
  }

  // Flowchart / graph LR or TD
  const horiz = /\b(LR|RL)\b/i.test(first);
  const nodes = new Map();
  const edges = [];
  const parseNode = (raw) => {
    const m = /^([A-Za-z0-9_-]+)(?:\[\s*"?([^"\]]+)"?\s*\]|\(\s*"?([^")]+)"?\s*\)|\{\s*"?([^"}]+)"?\s*\})?/.exec(
      raw.trim()
    );
    if (!m) return null;
    const id = m[1];
    const label = (m[2] || m[3] || m[4] || id).trim();
    const shape = m[4] ? 'diamond' : m[3] ? 'round' : 'box';
    if (!nodes.has(id)) nodes.set(id, { id, label, shape });
    else if (m[2] || m[3] || m[4]) nodes.set(id, { id, label, shape });
    return id;
  };
  for (const l of lines.slice(1)) {
    const edgeRe = /^(.+?)\s*(?:-->|---|-\.->|==>)(?:\|([^|]+)\|)?\s*(.+)$/;
    const em = edgeRe.exec(l);
    if (em) {
      const a = parseNode(em[1]);
      const b = parseNode(em[3]);
      if (a && b) edges.push({ from: a, to: b, label: (em[2] || '').trim() });
    }
  }
  const list = [...nodes.values()];
  if (!list.length) return null;

  // Assign topological layers for clean non-overlapping placement
  const depth = new Map(list.map((n) => [n.id, 0]));
  for (let pass = 0; pass < list.length; pass++) {
    for (const e of edges) {
      depth.set(e.to, Math.max(depth.get(e.to) ?? 0, (depth.get(e.from) ?? 0) + 1));
    }
  }
  const layers = new Map();
  for (const n of list) {
    const d = depth.get(n.id) ?? 0;
    if (!layers.has(d)) layers.set(d, []);
    layers.get(d).push(n);
  }
  const pos = new Map();
  const boxW = 132;
  const boxH = 38;
  let maxX = 240;
  let maxY = 120;
  for (const [d, group] of layers.entries()) {
    group.forEach((n, idx) => {
      const x = horiz ? 24 + d * (boxW + 56) : 24 + idx * (boxW + 32);
      const y = horiz ? 24 + idx * (boxH + 28) : 24 + d * (boxH + 46);
      pos.set(n.id, { x, y });
      maxX = Math.max(maxX, x + boxW + 24);
      maxY = Math.max(maxY, y + boxH + 24);
    });
  }
  return html`<svg class="chat-mermaid-svg" viewBox=${`0 0 ${maxX} ${maxY}`} role="img" aria-label="Flowchart diagram">
    <defs>
      <marker
        id="mm-farr"
        viewBox="0 0 10 10"
        refX="8"
        refY="5"
        markerWidth="6"
        markerHeight="6"
        orient="auto-start-reverse"
      >
        <path d="M0 1 L10 5 L0 9 Z" fill="var(--ui-accent)" />
      </marker>
    </defs>
    ${edges.map((e, i) => {
      const a = pos.get(e.from);
      const b = pos.get(e.to);
      if (!a || !b) return null;
      const x1 = horiz ? a.x + boxW : a.x + boxW / 2;
      const y1 = horiz ? a.y + boxH / 2 : a.y + boxH;
      const x2 = horiz ? b.x : b.x + boxW / 2;
      const y2 = horiz ? b.y + boxH / 2 : b.y;
      return html`<g key=${i}>
        <line
          x1=${x1}
          y1=${y1}
          x2=${x2}
          y2=${y2}
          stroke="var(--ui-accent)"
          stroke-width="1.8"
          marker-end="url(#mm-farr)"
        />
        ${e.label &&
        html`<text x=${(x1 + x2) / 2} y=${(y1 + y2) / 2 - 5} text-anchor="middle" font-size="10" fill="var(--ui-muted)">
          ${e.label.slice(0, 22)}
        </text>`}
      </g>`;
    })}
    ${list.map((n) => {
      const p = pos.get(n.id);
      const rx = n.shape === 'round' ? 18 : n.shape === 'diamond' ? 2 : 6;
      return html`<g key=${n.id}>
        <rect
          x=${p.x}
          y=${p.y}
          width=${boxW}
          height=${boxH}
          rx=${rx}
          fill="var(--ui-surface-2)"
          stroke="var(--ui-border-strong)"
          stroke-width="1.5"
        />
        <text x=${p.x + boxW / 2} y=${p.y + 23} text-anchor="middle" font-size="12" fill="var(--ui-text)">
          ${n.label.slice(0, 18)}
        </text>
      </g>`;
    })}
  </svg>`;
}

export function MermaidBlock({ text }) {
  const [showSrc, setShowSrc] = useState(false);
  const svg = renderMermaidSvg(text);
  if (!svg) return html`<pre><code>${text}</code></pre>`;
  return html`<div class="code-block">
    <div class="code-head">
      <span>mermaid</span>
      <button type="button" class="linkish small" onClick=${() => setShowSrc(!showSrc)}>
        ${showSrc ? 'Diagram' : 'Source'}
      </button>
    </div>
    ${showSrc ? html`<pre><code>${text}</code></pre>` : html`<div class="chat-mermaid-wrap">${svg}</div>`}
  </div>`;
}

const SHELL_LANGS = new Set(['sh', 'bash', 'zsh', 'shell', 'console']);

export function RichCodeBlock({ b, wsId, MathTex, MATH_LANGS }) {
  const [done, setDone] = useState(false);
  const [folded, setFolded] = useState(() => !b.open && b.text.split('\n').length > 22);
  const [prettyJson, setPrettyJson] = useState(false);

  const rawLang = (b.lang ?? '').trim();
  const colonIdx = rawLang.indexOf(':');
  const lang = (colonIdx > 0 ? rawLang.slice(0, colonIdx) : rawLang).toLowerCase();
  const fileHeader = colonIdx > 0 ? rawLang.slice(colonIdx + 1).trim() : '';

  if (MATH_LANGS.has(lang)) return html`<${MathTex} tex=${b.text} display />`;
  if (lang === 'mermaid') return html`<${MermaidBlock} text=${b.text} />`;
  if (lang === 'csv' || lang === 'tsv')
    return html`<${CsvTableBlock} text=${b.text} sep=${lang === 'tsv' ? '\t' : ','} />`;

  let displayText = b.text;
  let jsonKeys = 0;
  if (lang === 'json') {
    try {
      const parsed = JSON.parse(b.text);
      jsonKeys = Array.isArray(parsed)
        ? parsed.length
        : typeof parsed === 'object' && parsed
          ? Object.keys(parsed).length
          : 0;
      if (prettyJson) displayText = JSON.stringify(parsed, null, 2);
    } catch {
      /* invalid json — keep raw */
    }
  }

  const isAnsi = lang === 'ansi' || lang === 'terminal' || hasAnsiCodes(displayText);
  const lineCount = displayText.split('\n').length;
  const shownText = folded ? displayText.split('\n').slice(0, 12).join('\n') + '\n…' : displayText;

  const copy = async () => {
    try {
      const toCopy = SHELL_LANGS.has(lang)
        ? displayText
            .split('\n')
            .map((l) => l.replace(/^\s*\$\s+/, ''))
            .join('\n')
        : displayText;
      await navigator.clipboard.writeText(toCopy);
      setDone(true);
      setTimeout(() => setDone(false), 1500);
    } catch {
      /* clipboard blocked */
    }
  };

  return html`<div class="code-block">
    <div class="code-head">
      <span class="code-head-left">
        <span>${lang || 'code'}</span>
        ${fileHeader && renderFilePath(fileHeader, wsId)}
        ${jsonKeys > 0 && html`<span class="meta">${jsonKeys} keys</span>`}
      </span>
      <span class="code-head-right">
        ${lang === 'json' &&
        jsonKeys > 0 &&
        html`<button type="button" class="linkish small" onClick=${() => setPrettyJson(!prettyJson)}>
          ${prettyJson ? 'Raw' : 'Pretty'}
        </button>`}
        ${lineCount > 22 &&
        html`<button type="button" class="linkish small" onClick=${() => setFolded(!folded)}>
          ${folded ? `Expand (${lineCount} lines)` : 'Collapse'}
        </button>`}
        <button type="button" class="linkish small" onClick=${copy} aria-label="Copy code">
          ${done ? 'Copied' : SHELL_LANGS.has(lang) ? 'Copy cmd' : 'Copy'}
        </button>
      </span>
    </div>
    <pre><code>${isAnsi
      ? renderAnsiLines(shownText)
      : highlight(shownText, lang).map(([k, t]) => (k ? html`<span class=${'tok-' + k}>${t}</span>` : t))}</code></pre>
  </div>`;
}
