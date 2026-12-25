/**
 * @fileoverview Views of a channel next to its messages: files and pins.
 */
import { reloadOn } from '../events.js';
import { html, useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api } from '../api.js';
import { ICON, Icon } from './icons.js';
import { day, enc, fileUrl } from './shared.js';
import { FILE_KINDS } from './search.js';

/** What a saved message keeps (the server's SavedRef). */
export const savedRef = (m) => ({
  id: m.id,
  channel: m.channel,
  ...(m.thread && { thread: m.thread }),
  text: (m.text ?? '').slice(0, 400),
  author: { kind: m.author.kind, id: m.author.id, name: m.author.name },
  ts: m.ts,
});

export const URL_RE = /https?:\/\/[^\s<>()]+/g;

export const draftPrefix = (wsId) => `${wsId}:`;

export const placeName = (lists, ch) =>
  ch.startsWith('dm-')
    ? (lists.dms.find((d) => d.id === ch)?.name ?? ch)
    : '#' + (lists.channels.find((x) => x.id === ch)?.name ?? ch);

/** What a full view (Threads, All files, Drafts, Scheduled, Saved) shows while it is empty. */
export const ViewEmpty = ({ icon, title, children }) =>
  html`<div class="view-empty">
    <span class="view-empty-icon"><${Icon} d=${ICON[icon]} size=${26} /></span>
    <strong>${title}</strong>
    <p>${children}</p>
  </div>`;

/** One card of those views: title, a two-line preview, then place and time as badges; its button on the right. */
export function ViewRow({ lead, title, where, at, text, foot, unread, onOpen, openLabel, children }) {
  return html`<li class=${'view-row' + (unread ? ' unread' : '')}>
    <span class="view-lead">${lead}</span>
    <div class="view-main">
      ${onOpen
        ? html`<button type="button" class="view-open" aria-label=${openLabel} onClick=${onOpen}>${title}</button>`
        : html`<strong class="view-open">${title}</strong>`}
      ${text && html`<p class="view-text">${text}</p>`}
      <div class="view-foot">
        ${where && html`<span class="view-badge">${where}</span>`}
        ${at && html`<span class="view-badge"><${Icon} d=${ICON.scheduled} size=${13} />${at}</span>`} ${foot}
      </div>
    </div>
    ${children && html`<div class="view-acts">${children}</div>`}
  </li>`;
}

export const ViewButton = ({ icon, label, onClick }) =>
  html`<button type="button" class="btn small inline-row" onClick=${onClick}>
    <${Icon} d=${ICON[icon]} size=${15} />${label}
  </button>`;

/** A full view: its own page header (icon, title, what it holds) and the content under it. */
export function ViewPanel({ icon, title, lead, tools, onClose, children }) {
  return html`<aside class="chat-thread view-panel" aria-labelledby="side-title">
    <header class="view-top">
      <span class="view-top-icon"><${Icon} d=${ICON[icon]} size=${20} /></span>
      <div class="view-top-text">
        <h2 id="side-title">${title}</h2>
        <p>${lead}</p>
      </div>
      ${tools}
      <button type="button" class="icon-btn" onClick=${onClose} aria-label=${'Close ' + title} title="Close">×</button>
    </header>
    ${children}
  </aside>`;
}

const LINK_KIND = 'link';

const extOf = (name) => (/\.([a-z0-9]{1,5})$/i.exec(name)?.[1] ?? 'file').toUpperCase();

/** Files and links of a list of messages, with a filter by kind and by name; each one opens in a new tab. */
export function FileLinks({ items, c, lists, channel, empty }) {
  const [indexed, setIndexed] = useState(null);
  const [kind, setKind] = useState('');
  const [q, setQ] = useState('');
  useEffect(() => {
    if (!channel) return setIndexed(null);
    const load = () =>
      api(`api/workspaces/${enc(c.wsId)}/files?channel=${enc(channel)}&limit=100`).then((r) =>
        setIndexed(r.ok ? (r.json?.data ?? []) : [])
      );
    void load();
    return reloadOn(['chat:message'], load);
  }, [c.wsId, channel]);
  if (!items) return html`<p class="empty">Loading…</p>`;
  const kindOf = (name) => FILE_KINDS.find(([k, , test]) => k && test.test(name))?.[0] ?? 'other';
  const rows = items.flatMap((m) => [
    ...(m.files ?? []).map((f) => ({ m, name: f.name, url: fileUrl(c.wsId, f), path: f.path, kind: kindOf(f.name) })),
    ...[...new Set(m.text.match(URL_RE) ?? [])].map((u) => ({ m, name: u, url: u, kind: LINK_KIND })),
  ]);
  const seen = new Set(rows.map((x) => x.path).filter(Boolean));
  for (const f of indexed ?? [])
    if (!seen.has(f.relPath))
      rows.push({
        m: { id: f.name, channel: f.channel, ts: f.createdAt, author: { name: f.uploader || 'user' } },
        name: f.originalName,
        url: fileUrl(c.wsId, { path: f.relPath, name: f.originalName }),
        kind: kindOf(f.originalName),
        loose: true,
      });
  if (!rows.length) return html`<${ViewEmpty} icon="files" title="No files yet">${empty}<//>`;
  const kinds = [...FILE_KINDS.map(([k, l]) => [k, k ? l : 'All']), ['other', 'Other files'], [LINK_KIND, 'Links']]
    .map(([k, l]) => [k, l, k ? rows.filter((x) => x.kind === k).length : rows.length])
    .filter(([, , n]) => n);
  const on = kinds.some(([k]) => k === kind) ? kind : '';
  const words = q.trim().toLowerCase();
  const shown = rows.filter((x) => (!on || x.kind === on) && x.name.toLowerCase().includes(words));
  return html`<div class="view-tools">
      <div class="pg-chips" role="group" aria-label="Kind">
        ${kinds.map(
          ([k, l, n]) =>
            html`<button
              key=${k}
              type="button"
              class=${k === on ? 'on' : ''}
              aria-pressed=${k === on}
              onClick=${() => setKind(k)}
            >
              ${l} <span class="n">${n}</span>
            </button>`
        )}
      </div>
      <input
        type="search"
        class="picker-search"
        aria-label="Search files and links"
        placeholder="Search files and links…"
        value=${q}
        onInput=${(e) => setQ(e.currentTarget.value)}
      />
    </div>
    ${shown.length
      ? html`<ol class="view-list">
          ${shown.map(
            (x) =>
              html`<${ViewRow}
                key=${x.m.id + x.url}
                lead=${x.kind === 'image'
                  ? html`<img class="file-thumb" src=${x.url} alt="" loading="lazy" />`
                  : html`<span class=${'file-tile k-' + x.kind}>
                      ${x.kind === LINK_KIND ? html`<${Icon} d=${ICON.link} size=${18} />` : extOf(x.name)}
                    </span>`}
                title=${html`<a href=${x.url} target="_blank" rel="noopener noreferrer"
                  >${x.kind === LINK_KIND ? x.name.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '') : x.name}</a
                >`}
                where=${placeName(lists, x.m.channel)}
                at=${day(x.m.ts)}
                text=${`Shared by ${x.m.author.name}`}
              >
                ${!x.loose && html`<${ViewButton} icon="goto" label="Go to message" onClick=${() => c.jump(x.m)} />`}
              <//>`
          )}
        </ol>`
      : html`<p class="empty">Nothing matches your search.</p>`}`;
}
