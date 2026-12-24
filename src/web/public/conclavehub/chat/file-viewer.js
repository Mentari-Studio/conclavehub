/**
 * @fileoverview Opens a picture or a document from the chat on the full screen.
 */
import { html, useEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api, errorText } from '../api.js';
import { BASE, link } from '../router.js';
import { resolveWorkspacePath } from './chat-format.js';
import { mdBlocks } from './chat-text.js';
import { Avatar } from './people.js';
import { MAX_VIEW_BYTES, day, enc, time } from './shared.js';
import { Blocks } from './message-body.js';

/** Viewer chrome: who posted the file, when, and download / new tab / close. Escape closes. */
function ViewerHead({ item, agents, count, onClose }) {
  const close = useRef(null);
  useEffect(() => {
    const before = document.activeElement;
    close.current?.focus();
    const key = (e) => e.key === 'Escape' && (e.preventDefault(), e.stopPropagation(), onClose());
    document.addEventListener('keydown', key, true);
    return () => {
      document.removeEventListener('keydown', key, true);
      before?.focus?.();
    };
  }, []);
  // A workspace file named in a message has no author or download URL: its head shows the path.
  return html`<header class="lb-head">
    ${item.author
      ? html`<${Avatar} author=${item.author} agents=${agents} size=${32} />
          <div class="lb-who">
            <strong>${item.author.name}</strong>
            <span class="meta">${day(item.ts)} at ${time(item.ts)} · ${item.name}</span>
          </div>`
      : html`<div class="lb-who">
          <strong>${item.name}</strong>
          <span class="meta mono">${item.path}</span>
        </div>`}
    <span class="spacer"></span>
    ${count && html`<span class="meta lb-count">${count}</span>`}
    ${item.url &&
    html`<a class="icon-btn" href=${item.url} download=${item.name} aria-label="Download" title="Download">⤓</a>
      <a
        class="icon-btn"
        href=${item.url}
        target="_blank"
        rel="noopener"
        aria-label="Open in new tab"
        title="Open in new tab"
        >↗</a
      >`}
    <button type="button" class="icon-btn" ref=${close} onClick=${onClose} aria-label="Close" title="Close (Esc)">
      ×
    </button>
  </header>`;
}

/**
 * Full-screen image viewer: arrows step through the images of the open channel and thread. A click zooms
 * to twice the fitted size (or the real size, if larger) around the point clicked; another click fits it.
 */
export function Lightbox({ images, index, setIndex, onClose, agents }) {
  const img = images[index];
  const [zoomW, setZoomW] = useState(0); // 0 = fitted
  const stage = useRef(null);
  const focus = useRef(null); // the clicked point as a fraction of the image, kept centred after the zoom
  useEffect(() => setZoomW(0), [index]);
  useEffect(() => {
    const key = (e) => {
      if (e.key === 'ArrowLeft' && index > 0) setIndex(index - 1);
      else if (e.key === 'ArrowRight' && index < images.length - 1) setIndex(index + 1);
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [index, images.length]);
  useEffect(() => {
    const el = stage.current;
    const f = focus.current;
    if (!zoomW || !el || !f) return;
    const im = el.querySelector('img');
    el.scrollLeft = im.offsetLeft + f.x * im.offsetWidth - el.clientWidth / 2;
    el.scrollTop = im.offsetTop + f.y * im.offsetHeight - el.clientHeight / 2;
  }, [zoomW]);
  function toggle(e) {
    if (zoomW) return setZoomW(0);
    const r = e.currentTarget.getBoundingClientRect();
    focus.current = { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
    setZoomW(Math.round(Math.max(e.currentTarget.naturalWidth, r.width * 2)));
  }
  if (!img) return null;
  return html`<div
    class="lightbox"
    role="dialog"
    aria-modal="true"
    aria-label=${'Image: ' + img.name}
    onClick=${(e) => e.target === e.currentTarget && onClose()}
  >
    <${ViewerHead}
      item=${img}
      agents=${agents}
      count=${images.length > 1 ? `${index + 1} of ${images.length}` : ''}
      onClose=${onClose}
    />
    <div
      class=${'lb-stage' + (zoomW ? ' zoomed' : '')}
      ref=${stage}
      onClick=${(e) => e.target === e.currentTarget && onClose()}
    >
      <img
        src=${img.url}
        alt=${img.name}
        style=${zoomW ? `width:${zoomW}px` : undefined}
        onClick=${toggle}
        title=${zoomW ? 'Click to fit' : 'Click to zoom'}
      />
    </div>
    ${index > 0 &&
    html`<button type="button" class="lb-nav prev" onClick=${() => setIndex(index - 1)} aria-label="Previous image">
      ‹
    </button>`}
    ${index < images.length - 1 &&
    html`<button type="button" class="lb-nav next" onClick=${() => setIndex(index + 1)} aria-label="Next image">
      ›
    </button>`}
  </div>`;
}

// A file's HTML comments are notes for its source, not part of the rendered page (as on GitHub).
export const stripHtmlComments = (text) => text.replace(/<!--[\s\S]*?-->\n?/g, '');

// Code is coloured up to this size; a bigger file is shown plain so the viewer stays quick.
const MAX_STYLED_CHARS = 200_000;

/**
 * Text file viewer: Markdown rendered (as nodes, never HTML), code coloured as a fenced block. Opens an
 * attachment (`url`) or a workspace file named in a message (`wsPath`, with `editor`: its Code editor link).
 */
export function DocViewer({ doc, onClose, agents }) {
  const [state, setState] = useState({ text: null, err: '' });
  const [raw, setRaw] = useState(false);
  const md = /\.(md|markdown)$/i.test(doc.name);
  const ext = /\.([\w]+)$/.exec(doc.name)?.[1]?.toLowerCase() ?? '';
  useEffect(() => {
    if (doc.size > MAX_VIEW_BYTES)
      return setState({ text: null, err: 'This file is too big to show here. Download it instead.' });
    const wsApi = `api/workspaces/${enc(doc.ws)}/code`;
    const readWs = (path) =>
      api(`${wsApi}/file-content?path=${enc(path)}`).then((r) =>
        r.ok ? { text: String(r.json?.data?.content ?? ''), path } : Promise.reject(new Error(errorText(r)))
      );
    // A path not at the workspace root is looked up by its tail (`DESIGN.md` → `docs/DESIGN.md`).
    const load = doc.wsPath
      ? readWs(doc.wsPath).catch(() =>
          api(`${wsApi}/files`).then((r) => {
            const paths = (r.json?.data?.entries ?? []).filter((e) => e.kind === 'file').map((e) => e.path);
            const found = resolveWorkspacePath(paths, doc.wsPath);
            return found ? readWs(found) : Promise.reject(new Error('not found'));
          })
        )
      : fetch(doc.url, { headers: { 'x-conclavehub-login': '1' } }).then((r) =>
          r.ok ? r.text().then((text) => ({ text })) : Promise.reject(new Error(String(r.status)))
        );
    load
      .then(({ text, path }) => setState({ text, err: '', path }))
      .catch(() => setState({ text: null, err: 'Could not open the file.' }));
  }, [doc.url, doc.wsPath]);
  const editor =
    doc.editor && state.path
      ? `/w/${enc(doc.ws)}/code?file=${enc(state.path)}${doc.line ? `&line=${enc(doc.line)}` : ''}`
      : doc.editor;
  const styled = !md && state.text !== null && state.text.length <= MAX_STYLED_CHARS && !/^(txt|log)$/.test(ext);
  return html`<div
    class="lightbox doc"
    role="dialog"
    aria-modal="true"
    aria-label=${'File: ' + doc.name}
    onClick=${(e) => e.target === e.currentTarget && onClose()}
  >
    <${ViewerHead} item=${state.path ? { ...doc, path: state.path } : doc} agents=${agents} onClose=${onClose} />
    <div class="doc-stage" onClick=${(e) => e.target === e.currentTarget && onClose()}>
      <article class="doc-page">
        <div class="doc-bar">
          <h2>${doc.name}</h2>
          <span class="spacer"></span>
          ${md &&
          state.text !== null &&
          html`<div class="seg" role="group" aria-label="View">
            <button type="button" aria-pressed=${!raw} onClick=${() => setRaw(false)}>Preview</button>
            <button type="button" aria-pressed=${raw} onClick=${() => setRaw(true)}>Source</button>
          </div>`}
          ${doc.editor &&
          html`<a class="btn small" href=${BASE + editor.slice(1)} onClick=${(e) => (onClose(), link(editor)(e))}
            >Open in code editor</a
          >`}
        </div>
        ${state.err
          ? html`<p class="error" role="alert">${state.err}</p>`
          : state.text === null
            ? html`<p class="meta">Loading…</p>`
            : md && !raw
              ? html`<div class="msg-text md">
                  <${Blocks} blocks=${mdBlocks(stripHtmlComments(state.text))} agents=${agents} />
                </div>`
              : styled
                ? html`<div class="msg-text doc-code">
                    <${Blocks}
                      blocks=${[{ kind: 'code', text: state.text.replace(/\n$/, ''), lang: ext, open: true }]}
                      agents=${agents}
                    />
                  </div>`
                : html`<pre class="doc-raw">${state.text}</pre>`}
      </article>
    </div>
  </div>`;
}
