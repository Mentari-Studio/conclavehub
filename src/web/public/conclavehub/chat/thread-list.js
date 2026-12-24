/**
 * @fileoverview Threads you follow.
 */
import { html } from '../vendor/htm-preact-standalone-3.1.1.js';
import { preview } from './chat-text.js';
import { ViewEmpty, ViewRow, placeName } from './views.js';
import { Avatar } from './people.js';
import { day, time } from './shared.js';

/** The Threads view: followed threads, newest reply first, with All / Unread and Mark all as read. */
export function ThreadList({ items, c, lists, tab, setTab, onReadAll }) {
  const unread = (items ?? []).filter((t) => t.unread > 0);
  const shown = tab === 'unread' ? unread : (items ?? []);
  return html`<div class="thread-tabs" role="tablist" aria-label="Threads">
      ${[
        ['all', 'All your threads'],
        ['unread', `Unreads${unread.length ? ` (${unread.length})` : ''}`],
      ].map(
        ([k, l]) =>
          html`<button
            key=${k}
            type="button"
            role="tab"
            aria-selected=${tab === k}
            class=${tab === k ? 'on' : ''}
            onClick=${() => setTab(k)}
          >
            ${l}
          </button>`
      )}
      <span class="spacer"></span>
      <button type="button" class="linkish small" disabled=${!unread.length} onClick=${() => onReadAll(unread)}>
        Mark all as read
      </button>
    </div>
    ${!items
      ? html`<p class="empty">Loading…</p>`
      : !shown.length
        ? html`<${ViewEmpty} icon="threads" title=${tab === 'unread' ? 'No unread threads' : 'No threads yet'}>
            ${tab === 'unread'
              ? 'You have read every reply in the threads you follow.'
              : 'Reply in a thread, or follow one from a message’s ⋯ menu.'}
          <//>`
        : html`<ol class="view-list">
            ${shown.map(
              ({ root, unread: n, mentioned }) =>
                html`<${ViewRow}
                  key=${root.id}
                  unread=${n > 0}
                  lead=${html`<${Avatar} author=${root.author} agents=${c.agents} />`}
                  title=${root.author.name}
                  where=${placeName(lists, root.channel)}
                  at=${`${day(root.replies.lastTs)}, ${time(root.replies.lastTs)}`}
                  text=${root.deleted ? '(message deleted)' : preview(root.text)}
                  onOpen=${() => c.openThread({ root })}
                  openLabel=${`Open the thread from ${root.author.name}`}
                  foot=${html`
                    <span class="thread-avs">
                      ${root.replies.authors.map(
                        (a) => html`<${Avatar} key=${a.kind + a.id} author=${a} agents=${c.agents} size=${20} />`
                      )}
                    </span>
                    <span>${root.replies.count} ${root.replies.count === 1 ? 'reply' : 'replies'}</span>
                    ${n > 0 && html`<span class=${mentioned ? 'count' : 'view-new'}>${n} new</span>`}
                  `}
                />`
            )}
          </ol>`}`;
}
