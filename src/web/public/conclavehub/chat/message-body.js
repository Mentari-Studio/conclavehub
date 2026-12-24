/**
 * @fileoverview The text of a message: markdown, mentions, code and files.
 */
import { html, useEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { BASE, currentPath, link } from '../router.js';
import {
  CalloutBlock,
  DetailsBlock,
  PLAIN_TOKEN_RE,
  RichCodeBlock,
  ToolCardBlock,
  renderInlineCode,
  renderPlainToken,
  renderSmartLink,
} from './chat-format.js';
import { BROAD_MENTIONS, isJumbo, textBlocks, userGroups } from './chat-text.js';
import { MATH_LANGS, MathTex } from '../math.js';
import { withCustomEmoji } from '../custom-emoji.js';
import { fileUrl, isImage, isText } from './shared.js';

/** `~channel` in text links to that channel of the open workspace (set by ChatPage). */
let channelPath = () => null;
export const setChannelPath = (fn) => (channelPath = fn);

function activeWorkspaceFromUrl() {
  const m = /^\/w\/([^/]+)/.exec(currentPath());
  return m ? decodeURIComponent(m[1]) : '';
}

function renderPlainSegment(seg, wsId) {
  if (!seg) return withCustomEmoji(seg);
  const parts = seg.split(PLAIN_TOKEN_RE);
  if (parts.length === 1) return withCustomEmoji(seg);
  return parts.map((part, idx) =>
    idx % 2 === 0 ? withCustomEmoji(part) : renderPlainToken(part, wsId, withCustomEmoji)
  );
}

const INLINE =
  /(\$\$[^$\n]+\$\$|`[^`\n]+`|\[[^\]\n]+\]\(https?:\/\/[^)\s]+\)|\*\*[^*\n]+\*\*|(?<![\w*])\*[^*\s](?:[^*\n]*[^*\s])?\*(?![\w*])|(?<!\w)_[^_\s](?:[^_\n]*[^_\s])?_(?!\w)|~~[^~\n]+~~|@[\w-]{1,40}|(?<![\w~])~[a-z0-9][a-z0-9-]{0,43}|https?:\/\/[^\s<>()]+)/g;

export function inline(text, agents, me) {
  const wsId = activeWorkspaceFromUrl();
  return text.split(INLINE).map((p, i) => {
    if (i % 2 === 0) return renderPlainSegment(p, wsId);
    if (p.startsWith('$$')) return html`<${MathTex} tex=${p.slice(2, -2)} />`;
    if (p.startsWith('`')) return renderInlineCode(p.slice(1, -1), wsId);
    if (p.startsWith('[')) {
      const m = /^\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)$/.exec(p);
      if (m) {
        return html`<a class="chat-md-link" href=${m[2]} target="_blank" rel="noopener noreferrer">${m[1]}</a>`;
      }
    }
    if (p.startsWith('**')) return html`<strong>${p.slice(2, -2)}</strong>`;
    if (p.startsWith('~~')) return html`<s>${p.slice(2, -2)}</s>`;
    if (p[0] === '~') {
      const to = channelPath(p.slice(1));
      return to ? html`<a class="chan-link" href=${BASE + to.slice(1)} onClick=${link(to)}>${p}</a>` : p;
    }
    if (p[0] === '*' || p[0] === '_') return html`<em>${p.slice(1, -1)}</em>`;
    if (p.startsWith('@')) {
      const t = p.slice(1).toLowerCase();
      if ((me && t === me.toLowerCase()) || BROAD_MENTIONS.includes(t) || userGroups.mine.includes(t))
        return html`<span class="mention me">${p}</span>`;
      if (userGroups.all.some((g) => g.name === t)) return html`<span class="mention">${p}</span>`;
      const hit = [...agents.values()].some((a) => a.id === t || a.name.toLowerCase() === t);
      return hit ? html`<span class="mention">${p}</span>` : p;
    }
    return renderSmartLink(p);
  });
}

export function Blocks({ blocks, agents, me }) {
  const wsId = activeWorkspaceFromUrl();
  const il = (t) => inline(t, agents, me);
  const sub = (bs) => html`<${Blocks} blocks=${bs} agents=${agents} me=${me} />`;
  return blocks.map((b) => {
    switch (b.kind) {
      case 'code':
        return html`<${RichCodeBlock} b=${b} wsId=${wsId} MathTex=${MathTex} MATH_LANGS=${MATH_LANGS} />`;
      case 'callout':
        return html`<${CalloutBlock} b=${b} renderBlocks=${sub} />`;
      case 'details':
        return html`<${DetailsBlock} b=${b} renderBlocks=${sub} />`;
      case 'tool':
        return html`<${ToolCardBlock} b=${b} />`;
      case 'footnotes':
        return html`<ol class="chat-footnotes">
          ${b.items.map((fn) => html`<li key=${fn.id}><sup class="chat-fn-ref">${fn.id}</sup> ${il(fn.text)}</li>`)}
        </ol>`;
      case 'h': {
        const H = 'h' + Math.min(6, b.level + 1); // the viewer's own title is the h2
        return html`<${H}>${il(b.text)}</${H}>`;
      }
      case 'hr':
        return html`<hr />`;
      case 'quote':
        return html`<blockquote>${sub(b.blocks)}</blockquote>`;
      case 'table':
        return html`<div class="md-table">
          <table>
            <thead>
              <tr>
                ${b.head.map((t) => html`<th>${il(t)}</th>`)}
              </tr>
            </thead>
            <tbody>
              ${b.rows.map(
                (r) =>
                  html`<tr>
                    ${r.map((t) => html`<td>${il(t)}</td>`)}
                  </tr>`
              )}
            </tbody>
          </table>
        </div>`;
      case 'ul':
      case 'ol': {
        const L = b.kind;
        const item = (t, i) =>
          b.checks?.[i] === undefined
            ? html`<li>${il(t)}</li>`
            : html`<li class="task-item">
                <input
                  type="checkbox"
                  checked=${b.checks[i]}
                  disabled
                  aria-label=${b.checks[i] ? 'Done' : 'Not done'}
                />
                <span>${il(t)}</span>
              </li>`;
        return html`<${L} class=${b.checks?.some((x) => x !== undefined) ? 'task-list' : undefined}>${b.items.map(item)}</${L}>`;
      }
      default:
        return html`<p>${il(b.text)}</p>`;
    }
  });
}

const LONG_CHARS = 1500;

const LONG_LINES = 18;

/** A message's text; a long one is cut with "Show more" (like Mattermost), emoji alone shows large. */
export function Body({ text, agents, me, compact = false, full = false }) {
  const lines = text.split('\n').length;
  const preview = compact && (text.length > 220 || lines > 6);
  const box = useRef(null);
  const content = useRef(null);
  const [open, setOpen] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const long = !full && (preview ? overflows : text.length > LONG_CHARS || lines > LONG_LINES);
  useEffect(() => {
    if (!preview || open) return;
    const measure = () => {
      if (box.current) setOverflows(box.current.scrollHeight > box.current.clientHeight + 1);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(content.current);
    return () => observer.disconnect();
  }, [preview, open, text]);
  const cls =
    'msg-text' +
    (isJumbo(text) ? ' jumbo' : '') +
    (preview && !open ? ' msg-preview' : '') +
    (long && !open ? ' clamped' : '');
  const blocks = html`<${Blocks} blocks=${textBlocks(text)} agents=${agents} me=${me} />`;
  return html`<div
      class=${cls}
      ref=${box}
      onFocusCapture=${preview && !open
        ? (e) => {
            const bounds = box.current.getBoundingClientRect();
            const focused = e.target.getBoundingClientRect();
            if (focused.top < bounds.top || focused.bottom > bounds.bottom) setOpen(true);
          }
        : undefined}
    >
      ${preview ? html`<div ref=${content}>${blocks}</div>` : blocks}
    </div>
    ${long &&
    html`<button type="button" class="linkish small show-more" aria-expanded=${open} onClick=${() => setOpen(!open)}>
      ${open ? 'Show less' : 'Show more'}
    </button>`}`;
}

export function Files({ m, c }) {
  const [shut, setShut] = useState(() => localStorage.getItem('conclavehub-images-collapsed') === '1');
  const imgs = m.files.filter(isImage).length;
  return html`${imgs > 0 &&
    html`<button type="button" class="linkish small img-toggle" aria-expanded=${!shut} onClick=${() => setShut(!shut)}>
      ${shut ? '▸ Show' : '▾ Hide'} ${imgs === 1 ? 'image' : imgs + ' images'}
    </button>`}
    <ul class="msg-files">
      ${m.files.map((f) => {
        const url = fileUrl(c.wsId, f);
        const ext = (f.name.split('.').pop() || 'file').slice(0, 4).toUpperCase();
        const card = html`<span class="file-ext" aria-hidden="true">${ext}</span>
          <span class="file-info"
            ><span class="file-name">${f.name}</span
            ><span class="meta">${ext} · ${Math.max(1, Math.round(f.size / 1024))} KB</span></span
          >`;
        return html`<li key=${f.path}>
          ${isImage(f) && shut
            ? html`<button type="button" class="linkish small" onClick=${() => c.onImage(url)}>🖼 ${f.name}</button>`
            : isImage(f)
              ? html`<button
                  type="button"
                  class="msg-img"
                  onClick=${() => c.onImage(url)}
                  aria-label=${'View ' + f.name}
                >
                  <img src=${url} alt=${f.name} loading="lazy" />
                </button>`
              : isText(f)
                ? html`<button type="button" class="file-card" onClick=${() => c.onDoc(m, f)}>${card}</button>`
                : html`<a class="file-card" href=${url} download=${f.name}>${card}</a>`}
        </li>`;
      })}
    </ul>`;
}
