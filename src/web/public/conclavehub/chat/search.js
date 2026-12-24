/**
 * @fileoverview Search in the chat: suggestions, message results and file results.
 */
import { html } from '../vendor/htm-preact-standalone-3.1.1.js';
import { preview } from './chat-text.js';
import { ViewRow, placeName } from './views.js';
import { Avatar } from './people.js';
import { day, fileUrl, time } from './shared.js';

/** Pure-ish: the words of a search (filters, quotes and * left out), for highlighting. */
export const searchWords = (q) =>
  (q ?? '')
    .replace(/\b(from|in|on|before|after):\S+/gi, ' ')
    .replace(/["*]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 1);

/** Text with the words marked (FTS matches word starts, so a word prefix is marked). */
function marked(text, words) {
  if (!words?.length) return text;
  const re = new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
  return text.split(re).map((p, i) => (i % 2 ? html`<mark>${p}</mark>` : p));
}

/** Search results or pins: each one jumps to the message in its channel. */
export function ResultList({ items, c, lists, empty, hl, act }) {
  if (!items) return html`<p class="empty">Searching…</p>`;
  if (!items.length) return typeof empty === 'string' ? html`<p class="empty">${empty}</p>` : empty;
  return html`<ol class="view-list">
    ${items.map(
      (m) =>
        html`<${ViewRow}
          key=${m.id}
          lead=${html`<${Avatar} author=${m.author} agents=${c.agents} />`}
          title=${m.author.name}
          where=${placeName(lists, m.channel) + (m.thread ? ' · in a thread' : '')}
          at=${`${day(m.ts)}, ${time(m.ts)}`}
          text=${marked(preview(m.text), hl)}
          onOpen=${() => c.jump(m)}
          openLabel=${`Go to the message from ${m.author.name}`}
        >
          ${act?.(m)}
        <//>`
    )}
  </ol>`;
}

export const FILE_KINDS = [
  ['', 'All types'],
  ['image', 'Images', /\.(png|jpe?g|gif|webp)$/i],
  ['doc', 'Documents', /\.(pdf|docx|pptx|md|txt)$/i],
  ['sheet', 'Spreadsheets', /\.(xlsx|csv|tsv)$/i],
  ['data', 'Data and code', /\.(json|ya?ml|xml|log)$/i],
  ['zip', 'Archives', /\.zip$/i],
];

/** Search results, files tab: each matching file, filtered by kind. */
export function FileResults({ items, c, lists, kind, setKind, hl }) {
  const test = FILE_KINDS.find(([k]) => k === kind)?.[2];
  const rows = (items ?? []).flatMap((m) =>
    (m.files ?? []).filter((f) => !test || test.test(f.name)).map((f) => ({ m, f }))
  );
  const where = (ch) => (ch.startsWith('dm-') ? (lists.dms.find((d) => d.id === ch)?.name ?? ch) : '#' + ch);
  return html`<div class="file-filter">
      <label for="file-kind">Type</label>
      <select id="file-kind" value=${kind} onChange=${(e) => setKind(e.currentTarget.value)}>
        ${FILE_KINDS.map(([k, l]) => html`<option key=${k} value=${k}>${l}</option>`)}
      </select>
    </div>
    ${!items
      ? html`<p class="empty">Searching…</p>`
      : !rows.length
        ? html`<p class="empty">No files match.</p>`
        : html`<ol class="results">
            ${rows.map(
              ({ m, f }) =>
                html`<li key=${m.id + f.path} class="fl-row">
                  <a class="fl-item" href=${fileUrl(c.wsId, f)} target="_blank" rel="noopener"
                    >📎 ${marked(f.name, hl)}</a
                  >
                  <span class="result-where">${where(m.channel)} · ${m.author.name} · ${day(m.ts)}</span>
                  <button type="button" class="linkish small" onClick=${() => c.jump(m)}>Go to message</button>
                </li>`
            )}
          </ol>`}`;
}

/** The search box's suggestions: recent searches and the filters, then people for from: and channels for in:. */
export function suggestItems(query, recent, people, places) {
  const tok = /(?:^|\s)(from|in):(\S*)$/i.exec(query);
  if (tok) {
    const v = tok[2].replace(/^[@#~]/, '').toLowerCase();
    return (tok[1].toLowerCase() === 'from' ? people : places)
      .filter((x) => x.value.toLowerCase().startsWith(v) || x.label.toLowerCase().startsWith(v))
      .slice(0, 8)
      .map((x) => ({
        key: x.value,
        label: x.label,
        apply: query.slice(0, query.length - tok[2].length) + x.value + ' ',
      }));
  }
  if (query.trim()) return [];
  return [
    ...recent.map((r) => ({ key: 'r' + r, label: r, sub: 'Recent search', apply: r, run: true })),
    ...[
      ['from:', 'from: a person or agent'],
      ['in:', 'in: a channel or DM'],
      ['on:', 'on: a day, YYYY-MM-DD'],
      ['before:', 'before: a day'],
      ['after:', 'after: a day'],
    ].map(([k, l]) => ({ key: k, label: l, apply: k })),
  ];
}

export function SearchSuggest({ items, onPick, pick }) {
  if (!items.length) return null;
  return html`<ul class="search-suggest" id="ws-suggest" role="listbox" aria-label="Search suggestions">
    ${items.map(
      (x, i) =>
        html`<li
          key=${x.key}
          id=${'ws-sg-' + i}
          role="option"
          aria-selected=${i === pick}
          class=${i === pick ? 'on' : ''}
          onPointerDown=${(e) => (e.preventDefault(), onPick(x))}
        >
          <span>${x.label}</span>${x.sub && html`<span class="meta">${x.sub}</span>`}
        </li>`
    )}
  </ul>`;
}
