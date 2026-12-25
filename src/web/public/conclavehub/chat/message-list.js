/**
 * @fileoverview The scrolling list of messages, with day lines and the "new" mark.
 */
import { html, useEffect, useLayoutEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { continues } from './chat-text.js';
import { day } from './shared.js';
import { Message } from './message.js';

/** The channel's messages with this user's ephemeral answers merged in by time. */
export const withEphemeral = (messages, ephemeral, channel) => {
  const mine = ephemeral.filter((e) => e.channel === channel && !e.thread);
  return mine.length ? [...messages, ...mine].sort((a, b) => a.ts - b.ts) : messages;
};

/** Thread messages with ephemeral demo cards targeted to that thread appended in time order. */
export const withThreadEphemeral = (messages, ephemeral, channel, thread) => {
  if (!thread) return messages;
  const mine = ephemeral.filter((e) => e.channel === channel && e.thread === thread);
  return mine.length ? [...messages, ...mine] : messages;
};

/**
 * A list of messages. `newIndex` puts the "New" line before that message; `rootDivider` (threads) puts
 * "N replies" after the first one. Scrolled near the top with `more`, it calls `onTop` (older messages) and
 * keeps the reader's place; scrolled up, new messages show as a "N new messages" button. Three or more
 * system rows in a row fold into one.
 */
export function MessageList({
  messages,
  c,
  inThread,
  label,
  newIndex = -1,
  rootDivider = false,
  follow = true,
  onTop,
  more,
}) {
  const box = useRef(null);
  const newLineRef = useRef(null);
  const scrolledNewKey = useRef('');
  // Follow new messages (and images that finish loading) only while the reader is at the bottom.
  const stick = useRef(follow);
  const [below, setBelow] = useState(0);
  const [openRuns, setOpenRuns] = useState(() => new Set());
  const loading = useRef(false);
  const toEnd = () => {
    if (stick.current && box.current) box.current.scrollTop = box.current.scrollHeight;
  };
  useEffect(() => {
    stick.current = follow;
    setBelow(0);
  }, [label, follow]);
  const lastId = messages[messages.length - 1]?.id;
  const prevLast = useRef(lastId);
  useEffect(() => {
    const m = messages[messages.length - 1];
    if (
      prevLast.current &&
      lastId !== prevLast.current &&
      !stick.current &&
      m &&
      !(m.author.kind === 'human' && m.author.id === c.me)
    )
      setBelow((n) => n + 1);
    prevLast.current = lastId;
    toEnd();
  }, [messages.length, lastId]);
  useLayoutEffect(() => {
    if (newIndex < 0) {
      scrolledNewKey.current = '';
      return;
    }
    if (!newLineRef.current || !box.current) return;
    const key = `${label}:${messages[0]?.id ?? ''}:${newIndex}`;
    if (scrolledNewKey.current === key) return;
    scrolledNewKey.current = key;
    stick.current = false;
    box.current.scrollTop = Math.max(0, newLineRef.current.offsetTop - 24);
  }, [label, newIndex, messages.length]);
  // Older messages put above: keep what the reader was looking at in place.
  const firstId = messages[0]?.id;
  const prev = useRef({ first: firstId, height: 0 });
  useLayoutEffect(() => {
    const el = box.current;
    if (prev.current.first && firstId !== prev.current.first && !stick.current)
      el.scrollTop += el.scrollHeight - prev.current.height;
    prev.current = { first: firstId, height: el.scrollHeight };
    // Too few to scroll: nothing would ever reach the top, so load more now.
    if (more && onTop && !loading.current && el.scrollHeight <= el.clientHeight) {
      loading.current = true;
      Promise.resolve(onTop()).finally(() => (loading.current = false));
    }
  });
  useEffect(() => {
    const el = box.current;
    el.addEventListener('load', toEnd, true);
    return () => el.removeEventListener('load', toEnd, true);
  }, []);
  const jumpEnd = () => {
    stick.current = true;
    setBelow(0);
    box.current.scrollTop = box.current.scrollHeight;
  };
  let lastDay = '';
  let prevMsg = null;
  const out = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const d = day(m.ts);
    const sep = !rootDivider && d !== lastDay ? html`<li class="day" role="separator"><span>${d}</span></li>` : null;
    const isNew = i === newIndex;
    const replies =
      rootDivider && i === 1
        ? html`<li class="day replies-line" role="separator">
            <span>${messages.length - 1} ${messages.length === 2 ? 'reply' : 'replies'}</span>
          </li>`
        : null;
    const grouped = !sep && !isNew && !replies && continues(prevMsg, m);
    lastDay = d;
    prevMsg = m;
    out.push(
      html`${sep}${replies}${isNew &&
        html`<li class="new-line" ref=${newLineRef} role="separator"><span>New messages</span></li>`}<${Message}
          key=${m.id}
          m=${m}
          c=${c}
          inThread=${inThread}
          grouped=${grouped}
          root=${rootDivider && i === 0}
        />`
    );
    // A run of system rows (same day, nothing marked inside it) shows its first row and a fold.
    let j = i;
    while (
      j + 1 < messages.length &&
      messages[j + 1].author.kind === 'system' &&
      m.author.kind === 'system' &&
      !m.ephemeral &&
      !messages[j + 1].ephemeral &&
      day(messages[j + 1].ts) === d &&
      j + 1 !== newIndex
    )
      j++;
    if (!rootDivider && j - i >= 2 && !openRuns.has(m.id)) {
      out.push(
        html`<li class="msg system fold" key=${'fold-' + m.id}>
          <button type="button" class="linkish small" onClick=${() => setOpenRuns((x) => new Set(x).add(m.id))}>
            Show ${j - i} more updates
          </button>
        </li>`
      );
      prevMsg = messages[j];
      i = j;
    }
  }
  return html`<div class="msgs-wrap">
    <ol
      class="msgs"
      aria-label=${label}
      ref=${box}
      onScroll=${(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        if (stick.current && below) setBelow(0);
        if (el.scrollTop < 120 && more && onTop && !loading.current) {
          loading.current = true;
          Promise.resolve(onTop()).finally(() => (loading.current = false));
        }
      }}
    >
      ${out}
    </ol>
    ${below > 0 &&
    html`<button type="button" class="jump-new" onClick=${jumpEnd}>
      ↓ ${below} new ${below === 1 ? 'message' : 'messages'}
    </button>`}
  </div>`;
}
