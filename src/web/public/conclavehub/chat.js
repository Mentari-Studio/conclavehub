/**
 * @fileoverview ConclaveHub workspace chat (BRAINSTORM K, L step 4): channels and DMs on the left, the
 * channel in the middle, a side panel on the right (thread, agent, search results or pins). Live through
 * the `chat:message` event, which also re-sends a message whose reactions, pin or text changed (replaced
 * by id). Every message is rendered as text (htm escapes it), never HTML: agents write it, and agents
 * read web pages.
 *
 * Unread marks are per user, kept by the server (GET /api/reads, PUT /api/workspaces/:id/reads): per channel,
 * the time of the newest message the user has seen; the server's `lastTs` per channel is compared with it.
 */
import { ActionDot, actionLabel, taskNeedsAction } from './action-dot.js';
import { html, useEffect, useLayoutEffect, useRef, useState } from './vendor/htm-preact-standalone-3.1.1.js';
import { api, errorText } from './api.js';
import { uiConfirm } from './modal.js';
import { NAV, clockOpts } from './pages.js';
import { onEventConnection, subscribe } from './events.js';
import { BASE, currentPath, link, navigate } from './router.js';
import { ProBanner } from './pro-panels.js';
import { agentAvatar } from './avatar.js';
import { AddAgentsDialog, WorkspacePage, noteOpened } from './workspaces.js';
import { WorkspaceLogo } from './workspace-logo.js';
import { SegmentedUsageBar, segmentsForWindow, useDismiss, useMenu } from './page-controls.js';
import { WorkspaceCodeEditor } from './monaco-editor.js';
import { PreviewPage } from './preview-pane.js';
import { AgentPanel } from './agent-panel.js';
import { SafetyNetPill } from './safety.js';
import { LiveCard, ThreadTokenBudget, liveRoomId, threadKey, useThreadLive } from './thread-live.js';
import { LivePip, LiveRoom } from './live-room.js';
import { LeadWorkflowCard, ThreadGoalMiniBar } from './lead-workflow.js';
import {
  DecisionGatesBanner,
  STT_LANGUAGES,
  TalkModeButton,
  VoiceDictationButton,
  isTalkModeEnabled,
  restartConclaveHubServer,
  speakText,
} from './v2-panels.js';
import {
  CalloutBlock,
  DetailsBlock,
  PLAIN_TOKEN_RE,
  RichCodeBlock,
  ToolCardBlock,
  renderInlineCode,
  renderPlainToken,
  renderSmartLink,
  resolveWorkspacePath,
} from './chat-format.js';
import {
  BROAD_MENTIONS,
  REACTIONS,
  continues,
  firstNewIndex,
  highlight,
  isJumbo,
  mdBlocks,
  mentionQuery,
  mentionsMe,
  setUserGroups,
  userGroups,
  pendingRepliers,
  textBlocks,
} from './chat-text.js';
import { NOTIFY0, refreshNotifyPrefs } from './notify.js';
import { MATH_LANGS, MathTex } from './math.js';
import { customImg, customOf, emojiFace, searchCustom, useCustomEmoji, withCustomEmoji } from './custom-emoji.js';
import {
  EMOJI_CATS,
  EMOJI,
  SKIN_TONES,
  isOneEmoji,
  replaceShortcodes,
  searchEmoji,
  shortcodeQuery,
  withTone,
} from './emoji.js';

const enc = encodeURIComponent;
const time = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', ...clockOpts() });
const DAY_MS = 86_400_000;
/** "Today", "Yesterday", else e.g. "Monday, Nov 30" (local days). */
const day = (ts) => {
  const d = new Date(ts).setHours(0, 0, 0, 0);
  const today = new Date().setHours(0, 0, 0, 0);
  if (d === today) return 'Today';
  if (Math.round((today - d) / DAY_MS) === 1) return 'Yesterday';
  return new Date(ts).toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' });
};
const fileUrl = (wsId, f) => `api/workspaces/${enc(wsId)}/files/${enc(f.path.split('/').pop())}`;
const isImage = (f) => f.mime.startsWith('image/');
// Files the viewer shows as text; Markdown is rendered, the rest shown as it is.
const TEXT_EXT = /\.(md|markdown|txt|csv|tsv|json|log|ya?ml|xml)$/i;
const isText = (f) => TEXT_EXT.test(f.name);
const MAX_VIEW_BYTES = 2 * 1024 * 1024;

/** Unread counted from the last 50 messages; that many or more shows as "50+". */
const UNREAD_CAP = 50;

// Read marks live on the server per user (GET /api/reads), so a channel read on the phone is read on the
// PC too. This cache answers synchronously; `chat:read` (any of the user's devices moved a mark) reloads it.
let marksCache = {};
const marksListeners = new Set();
const marksChanged = () => marksListeners.forEach((fn) => fn());
function loadReads() {
  return api('api/reads').then((r) => {
    if (!r.ok) return;
    marksCache = r.json.data ?? {};
    marksChanged();
    migrateLocalMarks();
  });
}
/** Marks kept per device before 2026-12-01 (`conclavehub-read:<ws>`): sent up once, then dropped. */
function migrateLocalMarks() {
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith('conclavehub-read:')) continue;
    try {
      const ws = key.slice('conclavehub-read:'.length);
      for (const [ch, ts] of Object.entries(JSON.parse(localStorage.getItem(key) || '{}')))
        if (typeof ts === 'number') markRead(ws, ch, ts);
    } catch {
      /* unreadable: drop it */
    }
    localStorage.removeItem(key);
  }
}
let marksReady = null; // the first load; started on first use, not at import (the login page has no session)

function startReads() {
  if (!marksReady) {
    marksReady = loadReads();
    subscribe('chat:read', loadReads);
  }
  return marksReady;
}

export function readMarks(wsId) {
  return marksCache[wsId] ?? {};
}
function markRead(wsId, channel, ts) {
  const marks = (marksCache[wsId] ??= {});
  if ((marks[channel] ?? 0) >= ts) return;
  marks[channel] = ts;
  marksChanged();
  api(`api/workspaces/${encodeURIComponent(wsId)}/reads`, { method: 'PUT', body: { channel, ts } });
}
/** Mark as unread: the mark goes back to just before `ts` (the server allows this one step back). */
function markUnread(wsId, channel, ts) {
  (marksCache[wsId] ??= {})[channel] = ts - 1;
  marksChanged();
  return api(`api/workspaces/${encodeURIComponent(wsId)}/reads`, {
    method: 'PUT',
    body: { channel, ts, unread: true },
  });
}

/** Re-renders the caller whenever the read marks change (this device or another). */
export function useReadMarks() {
  const [, bump] = useState(0);
  useEffect(() => {
    startReads();
    const fn = () => bump((n) => n + 1);
    marksListeners.add(fn);
    return () => marksListeners.delete(fn);
  }, []);
}

function Avatar({ author, agents, size = 36 }) {
  if (author.kind === 'agent') {
    const a = agents.get(author.id) ?? { name: author.name };
    return html`<img class="av" src=${agentAvatar(a)} alt="" width=${size} height=${size} />`;
  }
  const letter = author.kind === 'system' ? '!' : (author.name || '?').slice(0, 1).toUpperCase();
  return html`<span
    class=${'av letter ' + author.kind}
    aria-hidden="true"
    style=${size !== 36 ? `width:${size}px;height:${size}px;font-size:${size / 2.4}px` : undefined}
    >${letter}</span
  >`;
}

/** Agent state as a dot: working (amber, pulsing), session open (green), offline (hollow). */
const STATUS_LABEL = { working: 'Working', idle: 'Idle', offline: 'Offline' };
const statusOf = (s) => (s?.working ? 'working' : s?.alive ? 'idle' : 'offline');
function StatusDot({ state }) {
  return html`<span
    class=${'status-dot ' + state}
    role="img"
    aria-label=${STATUS_LABEL[state]}
    title=${STATUS_LABEL[state]}
  ></span>`;
}

/** `~channel` in text links to that channel of the open workspace (set by ChatPage). */
let channelPath = () => null;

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
function inline(text, agents, me) {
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

function Blocks({ blocks, agents, me }) {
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

function Files({ m, c }) {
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

const previews = new Map(); // url -> Promise<preview|null>, for the page's life
const previewsOn = () => localStorage.getItem('conclavehub-link-previews') !== '0';
/** The first link of a message (outside code) as a card: title, description, site. */
function LinkCard({ text }) {
  const url = previewsOn()
    ? text
        .replace(/```[\s\S]*?```|`[^`]*`/g, ' ')
        .match(URL_RE)?.[0]
        ?.replace(/[.,;:!?'"]+$/, '')
    : null;
  const [p, setP] = useState(null);
  useEffect(() => {
    if (!url) return;
    if (!previews.has(url))
      previews.set(
        url,
        api(`api/link-preview?url=${enc(url)}`).then((r) => (r.ok ? r.json.data : null))
      );
    let live = true;
    previews.get(url).then((v) => live && setP(v));
    return () => (live = false);
  }, [url]);
  if (!url || !p) return null;
  return html`<a class="link-card" href=${p.url} target="_blank" rel="noopener noreferrer">
    <span class="meta">${p.site}</span>
    <strong>${p.title}</strong>
    ${p.description && html`<span class="link-card-desc">${p.description}</span>`}
  </a>`;
}

function Replies({ m, c }) {
  const r = m.replies;
  return html`<button class="msg-thread" onClick=${() => c.onThread(m.id)}>
    <span class="msg-thread-avs" aria-hidden="true">
      ${(r.authors ?? []).slice(0, 3).map((a) => html`<${Avatar} author=${a} agents=${c.agents} size=${20} />`)}
    </span>
    <span class="msg-thread-n">${r.count} ${r.count === 1 ? 'reply' : 'replies'}</span>
    <span class="msg-thread-last">Last reply ${time(r.lastTs)}</span>
    <span class="msg-thread-view">View thread</span>
    <span class="msg-thread-go" aria-hidden="true">›</span>
  </button>`;
}

function Reactions({ m, c }) {
  const list = Object.entries(m.reactions ?? {});
  if (!list.length) return null;
  return html`<div class="reactions">
    ${list.map(([emoji, ids]) => {
      const mine = ids.includes(c.me);
      return html`<button
        type="button"
        key=${emoji}
        class=${'reaction' + (mine ? ' mine' : '')}
        aria-pressed=${mine}
        title=${(customOf(emoji) ? emoji + ' ' : '') + ids.join(', ')}
        onClick=${() => c.react(m, emoji)}
      >
        <span aria-hidden="true">${emojiFace(emoji)}</span> ${ids.length}
      </button>`;
    })}
  </div>`;
}

/**
 * The emoji picker (reactions and the composer), as Mattermost's: a category bar (jumps, follows the scroll),
 * search by name with the skin tone beside it, the ones used last, then every category. Escape closes it.
 */
export function EmojiPicker({ onPick, onClose, label = 'Pick an emoji' }) {
  const [q, setQ] = useState('');
  const [tone, setTone] = useState(savedTone);
  const [toneOpen, setToneOpen] = useState(false);
  const [cat, setCat] = useState('');
  const box = useRef(null);
  const scroll = useRef(null);
  useEffect(() => box.current?.querySelector('input')?.focus(), []);
  const custom = [...useCustomEmoji()].sort();
  const recent = recentEmoji()
    .filter((e) => !e.startsWith(':') || customOf(e))
    .slice(0, 9);
  const found = q.trim() ? searchEmoji(q, 80) : null;
  const foundCustom = q.trim() ? searchCustom(q) : [];
  const tabs = [
    ...(recent.length > 0 ? [['recent', 'Recently used', '🕘']] : []),
    ...EMOJI_CATS.map((c) => [c, c, EMOJI.find((e) => e.cat === c).emoji]),
    ...(custom.length > 0 ? [['custom', 'Custom', customImg(custom[0])]] : []),
  ];
  const pickTone = (t) => {
    setTone(t);
    setToneOpen(false);
    try {
      localStorage.setItem(TONE_KEY, t);
    } catch {
      /* kept for this visit */
    }
  };
  const jump = (id) => {
    setQ('');
    setCat(id);
    requestAnimationFrame(() => {
      const h = scroll.current?.querySelector(`[data-cat="${id}"]`);
      if (h) scroll.current.scrollTop = h.offsetTop;
    });
  };
  const follow = () => {
    const s = scroll.current;
    let cur = '';
    const heads = [...s.querySelectorAll('[data-cat]')];
    for (const h of heads) if (h.offsetTop <= s.scrollTop + 8) cur = h.dataset.cat;
    // At the bottom a short last section (Custom) can never reach the top: it is the one in view.
    if (heads.length && s.scrollTop + s.clientHeight >= s.scrollHeight - 2) cur = heads[heads.length - 1].dataset.cat;
    setCat(cur);
  };
  const cell = (e) => {
    const shown = withTone(e.emoji, tone);
    return html`<button
      type="button"
      key=${e.emoji}
      class="emoji-cell"
      title=${':' + e.name + ':'}
      aria-label=${e.name}
      onClick=${() => onPick(shown)}
    >
      ${shown}
    </button>`;
  };
  const customCell = (n) =>
    html`<button
      type="button"
      key=${':' + n}
      class="emoji-cell"
      title=${':' + n + ':'}
      aria-label=${n}
      onClick=${() => onPick(':' + n + ':')}
    >
      ${customImg(n)}
    </button>`;
  const head = (id, text) => html`<p class="emoji-cat" key=${'h' + id} data-cat=${id}>${text}</p>`;
  return html`<div
    class="pop emoji-pop"
    role="dialog"
    aria-label=${label}
    ref=${box}
    onKeyDown=${(e) => e.key === 'Escape' && (e.preventDefault(), e.stopPropagation(), onClose())}
  >
    <div class="emoji-tabs" role="toolbar" aria-label="Emoji categories">
      ${tabs.map(
        ([id, name, icon]) =>
          html`<button
            type="button"
            key=${id}
            class=${'emoji-tab' + (!found && (cat || tabs[0][0]) === id ? ' on' : '')}
            title=${name}
            aria-label=${name}
            onClick=${() => jump(id)}
          >
            ${icon}
          </button>`
      )}
    </div>
    <div class="emoji-search">
      <label class="sr-only" for="emoji-q">Search emoji</label>
      <input
        id="emoji-q"
        type="search"
        placeholder="Search emoji"
        value=${q}
        onInput=${(e) => setQ(e.currentTarget.value)}
      />
      <button
        type="button"
        class="emoji-tone"
        aria-label="Skin tone"
        title="Skin tone"
        aria-expanded=${toneOpen}
        onClick=${() => setToneOpen(!toneOpen)}
      >
        ${withTone('✋', tone)}
      </button>
    </div>
    ${toneOpen &&
    html`<div class="emoji-tones" role="radiogroup" aria-label="Skin tone">
      ${SKIN_TONES.map(
        (t, i) =>
          html`<button
            type="button"
            key=${i}
            role="radio"
            aria-checked=${t === tone}
            aria-label=${TONE_NAMES[i]}
            title=${TONE_NAMES[i]}
            class=${'emoji-cell' + (t === tone ? ' on' : '')}
            onClick=${() => pickTone(t)}
          >
            ${withTone('✋', t)}
          </button>`
      )}
    </div>`}
    <div class="emoji-scroll" ref=${scroll} onScroll=${found ? undefined : follow}>
      ${found
        ? found.length + foundCustom.length
          ? html`<div class="emoji-grid">${foundCustom.map(customCell)}${found.map(cell)}</div>`
          : html`<p class="empty">No emoji called “${q}”.</p>`
        : html`${recent.length > 0 &&
          html`${head('recent', 'Recently used')}
            <div class="emoji-grid">
              ${recent.map(
                (e) =>
                  html`<button type="button" key=${e} class="emoji-cell" aria-label=${e} onClick=${() => onPick(e)}>
                    ${emojiFace(e)}
                  </button>`
              )}
            </div>`}
          ${EMOJI_CATS.map(
            (c) =>
              html`${head(c, c)}
                <div class="emoji-grid" key=${c}>${EMOJI.filter((e) => e.cat === c).map(cell)}</div>`
          )}
          ${custom.length > 0 &&
          html`${head('custom', 'Custom')}
            <div class="emoji-grid" key="custom">${custom.map(customCell)}</div>`}`}
    </div>
  </div>`;
}

/** The skin tone this device picked last (Mattermost keeps it per user). */
const TONE_KEY = 'conclavehub-emoji-tone';
const TONE_NAMES = ['Default', 'Light', 'Medium light', 'Medium', 'Medium dark', 'Dark'];
const savedTone = () => {
  try {
    const t = localStorage.getItem(TONE_KEY) ?? '';
    return SKIN_TONES.includes(t) ? t : '';
  } catch {
    return '';
  }
};

/** The last reactions this device used, newest first (the hover bar offers three). */
const RECENT_KEY = 'conclavehub-recent-emoji';
const recentEmoji = () => {
  try {
    return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
  } catch {
    return [];
  }
};
const noteEmoji = (e) => {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify([e, ...recentEmoji().filter((x) => x !== e)].slice(0, 12)));
  } catch {
    /* storage full */
  }
};
const REMIND = [
  ['30 minutes', () => Date.now() + 30 * 60_000],
  ['1 hour', () => Date.now() + 3_600_000],
  ['2 hours', () => Date.now() + 7_200_000],
  ['Tomorrow 9:00', () => new Date(Date.now() + 86_400_000).setHours(9, 0, 0, 0)],
];

/**
 * The hover bar: three recent emoji, react, reply in thread, and a menu (follow, mark unread, remind, forward,
 * copy, link, pin, save, edit, delete).
 */
const RATING_REASON_CHOICES = [
  ['wrong', 'Wrong answer'],
  ['incomplete', 'Incomplete'],
  ['too_slow', 'Too slow'],
  ['too_expensive', 'Too expensive'],
  ['ignored_instructions', 'Ignored instructions'],
];

function MessageActions({ m, c, inThread, onEdit }) {
  const [open, setOpen] = useState(''); // '' | 'react' | 'more' | 'remind' | 'rate'
  const [rated, setRated] = useState('');
  const [rateNote, setRateNote] = useState('');
  const ref = useRef(null);
  useDismiss(!!open, ref, () => setOpen(''));
  useLayoutEffect(() => {
    const actions = ref.current;
    const panel = open && actions?.closest('.live-thread-panel');
    const menu = panel && actions.querySelector('.pop');
    if (!menu) return;

    const place = () => {
      const anchor = actions.getBoundingClientRect();
      const top = panel.getBoundingClientRect().top + panel.clientTop;
      const limit = panel.clientHeight - menu.offsetHeight - 8;
      const below = anchor.bottom - top + 4;
      const above = anchor.top - top - menu.offsetHeight - 4;
      const preferred = below <= limit ? below : above;
      menu.style.setProperty('--live-message-menu-top', `${Math.max(8, Math.min(limit, preferred))}px`);
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(panel);
    observer.observe(menu);
    panel.addEventListener('scroll', place, true);
    return () => {
      observer.disconnect();
      panel.removeEventListener('scroll', place, true);
    };
  }, [open]);
  const mine = m.author.kind === 'human' && m.author.id === c.me;
  const run = (fn) => () => {
    setOpen('');
    fn();
  };
  const react = (e) => {
    noteEmoji(e);
    c.react(m, e);
  };
  const sendRating = async (rating, reason, note) => {
    setOpen('');
    setRated(rating);
    const body = {
      workspaceId: c.wsId,
      channelId: m.channel,
      messageId: m.id,
      ...(m.taskId ? { taskId: m.taskId } : {}),
      agentId: m.author.id,
      rating,
      ...(reason ? { reason } : {}),
      ...(note ? { note } : {}),
    };
    const r = await api('api/agents/ratings', { method: 'POST', body });
    if (!r.ok) {
      setRated('');
      toast(errorText(r, 'Could not save rating.'));
    } else {
      setRateNote('');
      toast(rating === 'up' ? 'Marked helpful' : 'Feedback saved locally');
    }
  };
  const root = !m.thread;
  const quick = [...new Set([...recentEmoji().filter((e) => isOneEmoji(e) || customOf(e)), ...REACTIONS])].slice(0, 3);
  return html`<div class=${'msg-actions' + (open ? ' open' : '')} ref=${ref}>
    ${quick.map(
      (e) =>
        html`<button
          type="button"
          key=${e}
          class="icon-btn quick-emoji"
          aria-label=${'React ' + e}
          onClick=${() => react(e)}
        >
          ${emojiFace(e)}
        </button>`
    )}
    <button
      type="button"
      class="icon-btn"
      aria-label="Add reaction"
      title="Add reaction"
      aria-expanded=${open === 'react'}
      onClick=${() => setOpen(open === 'react' ? '' : 'react')}
    >
      ☺
    </button>
    ${m.author.kind === 'agent' &&
    html`<button
        type="button"
        class=${'icon-btn' + (rated === 'up' ? ' active' : '')}
        aria-label="Rate answer helpful"
        title="Helpful (thumbs up)"
        aria-pressed=${rated === 'up'}
        onClick=${() => void sendRating('up')}
      >
        👍
      </button>
      <button
        type="button"
        class=${'icon-btn' + (rated === 'down' ? ' active' : '')}
        aria-label="Rate answer unhelpful"
        title="Needs work (thumbs down)"
        aria-expanded=${open === 'rate'}
        onClick=${() => setOpen(open === 'rate' ? '' : 'rate')}
      >
        👎
      </button>`}
    ${!inThread &&
    html`<button
      type="button"
      class="icon-btn"
      onClick=${() => c.onThread(m.id)}
      aria-label=${'Reply in thread to ' + m.author.name}
      title="Reply in thread"
    >
      ↩
    </button>`}
    <button
      type="button"
      class="icon-btn"
      aria-label="More actions"
      title="More actions"
      aria-haspopup="menu"
      aria-expanded=${open === 'more'}
      onClick=${() => setOpen(open === 'more' ? '' : 'more')}
    >
      ⋯
    </button>
    ${open === 'react' &&
    html`<${EmojiPicker} label="Add reaction" onPick=${(e) => (setOpen(''), react(e))} onClose=${() => setOpen('')} />`}
    ${open === 'rate' &&
    html`<div class="pop menu-pop" role="dialog" aria-label="What went wrong?">
      ${RATING_REASON_CHOICES.map(
        ([key, label]) =>
          html`<button type="button" key=${key} role="menuitem" onClick=${() => void sendRating('down', key, rateNote)}>
            ${label}
          </button>`
      )}
      <div class="row-btns" style="padding:6px">
        <input
          class="field"
          type="text"
          placeholder="Optional note…"
          value=${rateNote}
          onInput=${(e) => setRateNote(e.target.value)}
        />
        <button type="button" class="btn small primary" onClick=${() => void sendRating('down', undefined, rateNote)}>
          Send
        </button>
      </div>
    </div>`}
    ${open === 'remind' &&
    html`<div class="pop menu-pop" role="menu" aria-label="Remind me">
      ${REMIND.map(
        ([label, due]) =>
          html`<button type="button" key=${label} role="menuitem" onClick=${run(() => c.remind(m, due()))}>
            ${label}
          </button>`
      )}
      <button type="button" role="menuitem" onClick=${() => setOpen('more')}>‹ Back</button>
    </div>`}
    ${open === 'more' &&
    html`<div class="pop menu-pop" role="menu">
      ${root &&
      html`<button type="button" role="menuitem" onClick=${run(() => c.follow(m))}>
        ${c.following(m) ? 'Unfollow thread' : 'Follow thread'}
      </button>`}
      ${root &&
      !m.channel === 'agent-chat' &&
      html`<button type="button" role="menuitem" onClick=${run(() => c.markUnread(m))}>Mark as unread</button>`}
      <button type="button" role="menuitem" onClick=${() => setOpen('remind')}>Remind me… ›</button>
      <button type="button" role="menuitem" onClick=${run(() => c.forward(m))}>Forward…</button>
      <button type="button" role="menuitem" onClick=${run(() => c.copy(m.text, 'Text copied'))}>Copy text</button>
      <button type="button" role="menuitem" onClick=${run(() => void speakText(m.text))}>Read aloud</button>
      <button type="button" role="menuitem" onClick=${run(() => c.copy(c.linkTo(m), 'Link copied'))}>Copy link</button>
      <button type="button" role="menuitem" onClick=${run(() => c.patch(m, { pinned: !m.pinned }))}>
        ${m.pinned ? 'Unpin' : 'Pin to channel'}
      </button>
      ${c.save &&
      html`<button type="button" role="menuitem" onClick=${run(() => c.save(m))}>
        ${c.isSaved(m) ? 'Remove from saved' : 'Save'}
      </button>`}
      ${mine && html`<button type="button" role="menuitem" onClick=${run(onEdit)}>Edit message</button>`}
      ${(mine || c.admin) &&
      html`<button type="button" role="menuitem" class="danger" onClick=${run(() => c.del(m))}>Delete message</button>`}
    </div>`}
  </div>`;
}

/** "(edited)": a button that lists the earlier texts of the message. */
function Edited({ m }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useDismiss(open, ref, () => setOpen(false));
  return html`<span class="edited-wrap" ref=${ref}>
    <button
      type="button"
      class="edited"
      title=${'Edited ' + new Date(m.editedAt).toLocaleString()}
      aria-expanded=${open}
      onClick=${() => setOpen(!open)}
    >
      (edited)
    </button>
    ${open &&
    html`<div class="pop edit-history" role="dialog" aria-label="Edit history">
      <p class="meta">Edit history</p>
      <ol>
        ${(m.history ?? []).map(
          (h, i) =>
            html`<li key=${i}>
              <span class="meta">${new Date(h.at).toLocaleString()}</span>
              <p class="pre">${h.text}</p>
            </li>`
        )}
        <li>
          <span class="meta">Now · ${new Date(m.editedAt).toLocaleString()}</span>
          <p class="pre">${m.text}</p>
        </li>
      </ol>
    </div>`}
  </span>`;
}

const STATE_DOT = { online: 'Online', away: 'Away', dnd: 'Do not disturb', offline: 'Offline' };
/** A person's name in a message: a popover with their username and status (Mattermost's profile popover). */
function HumanName({ author }) {
  const [open, setOpen] = useState(false);
  const [st, setSt] = useState(null);
  const ref = useRef(null);
  useDismiss(open, ref, () => setOpen(false));
  const show = () => {
    setOpen(!open);
    if (!open) api(`api/users/${enc(author.id)}/status`).then((r) => r.ok && setSt(r.json.data));
  };
  return html`<span class="who-wrap" ref=${ref}>
    <button type="button" class="msg-who link" onClick=${show} aria-expanded=${open}>${author.name}</button>
    ${open &&
    html`<div class="pop profile-pop" role="dialog" aria-label=${'About ' + author.name}>
      <strong>${author.name}</strong>
      <span class="meta">@${author.id}</span>
      ${st &&
      html`<span><span class=${'st-dot st-' + st.state} aria-hidden="true"></span>${STATE_DOT[st.state]}</span>
        ${st.text && html`<span>${st.emoji} ${st.text}</span>`}`}
    </div>`}
  </span>`;
}

function EditBox({ m, c, onDone }) {
  const [text, setText] = useState(m.text);
  const [err, setErr] = useState('');
  const box = useRef(null);
  useEffect(() => {
    box.current?.focus();
    box.current?.setSelectionRange(text.length, text.length);
  }, []);
  async function save() {
    if (!text.trim()) return;
    if (text.trim() === m.text) return onDone();
    const r = await c.patch(m, { text: text.trim() });
    if (r.ok) onDone();
    else setErr(errorText(r, 'Could not save.'));
  }
  return html`<div class="edit-box">
    <label class="sr-only" for=${'edit-' + m.id}>Edit message</label>
    <textarea
      id=${'edit-' + m.id}
      ref=${box}
      rows="2"
      value=${text}
      maxlength="8000"
      onInput=${(e) => setText(e.currentTarget.value)}
      onKeyDown=${(e) => {
        if (e.key === 'Escape') (e.preventDefault(), onDone());
        else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) (e.preventDefault(), save());
      }}
    ></textarea>
    <div class="edit-bar">
      <span class="meta">Escape to cancel · Enter to save</span>
      <span class="spacer"></span>
      <button type="button" class="btn small" onClick=${onDone}>Cancel</button>
      <button type="button" class="btn small primary" onClick=${save}>Save</button>
    </div>
    ${err && html`<p class="error" role="alert">${err}</p>`}
  </div>`;
}

/** "Acknowledge" on a message that asks for it: who did, and my toggle. */
function AckBar({ m, c }) {
  const acks = m.acks ?? [];
  const mine = acks.includes(c.me);
  const requested = !!c.me && !mine && (m.author.kind !== 'human' || m.author.id !== c.me);
  return html`<div class="ack-bar">
    <button
      type="button"
      class=${'btn small' + (mine ? ' on' : '')}
      aria-pressed=${mine}
      aria-label=${requested ? 'Acknowledge, requested' : undefined}
      onClick=${() => c.ack(m)}
    >
      ✓ ${mine ? 'Acknowledged' : 'Acknowledge'} ${requested && html`<${ActionDot} />`}
    </button>
    ${acks.length > 0 && html`<span class="meta" title=${acks.join(', ')}>${acks.length} acknowledged</span>`}
  </div>`;
}

const TASK_STATE = {
  blocked: ['Waiting on another task', ''],
  queued: ['Waiting to start', ''],
  running: ['Working…', 'state-running'],
  review: ['Needs lead check', 'warn'],
  done: ['Done', 'good'],
  failed: ['Failed', 'state-failed'],
  cancelled: ['Cancelled', 'state-cancelled'],
};

/** A hand-off's brief, result evidence and files: what the chat line leaves out. */
function TaskBrief({ taskId, c, onClose }) {
  const ref = useRef(null);
  const [task, setTask] = useState(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    ref.current?.showModal?.();
    api(`api/tasks/${encodeURIComponent(taskId)}`).then((r) => (r.ok ? setTask(r.json.data) : setErr(errorText(r))));
  }, [taskId]);
  const name = (id) => (id === 'human' ? 'You' : (c.agents.get?.(id)?.name ?? id));
  return html`<dialog
    class="modal-sheet task-brief"
    ref=${ref}
    aria-labelledby="task-brief-title"
    onClose=${onClose}
    onCancel=${onClose}
    onClick=${(e) => e.target === ref.current && onClose()}
  >
    <header class="modal-sheet-head">
      <div>
        <h2 id="task-brief-title">${task?.title ?? 'Task brief'}</h2>
        ${task && html`<p class="meta">${name(task.from)} → ${name(task.to)}</p>`}
      </div>
      <button type="button" class="icon-btn" onClick=${onClose} aria-label="Close brief" title="Close">×</button>
    </header>
    <div class="modal-sheet-body">
      ${err && html`<p class="error" role="alert">${err}</p>`} ${!task && !err && html`<p class="meta">Loading…</p>`}
      ${task &&
      html`<section class="task-brief-sec">
          <h3>Brief</h3>
          <${Body} text=${task.brief} agents=${c.agents} me=${c.me} full />
        </section>
        ${task.result?.files?.length > 0 &&
        html`<section class="task-brief-sec">
          <h3>Files (${task.result.files.length})</h3>
          <ul class="task-brief-list mono">
            ${task.result.files.map((f) => html`<li key=${f}>${f}</li>`)}
          </ul>
        </section>`}
        ${task.result?.evidence?.length > 0 &&
        html`<section class="task-brief-sec">
          <h3>Evidence</h3>
          <ul class="task-brief-list mono">
            ${task.result.evidence.map((e, i) => html`<li key=${i}>${e}</li>`)}
          </ul>
        </section>`}`}
    </div>
  </dialog>`;
}

/**
 * A #agent-chat thread root: the sender's line to the worker, with a card for the task's live state. Roots from
 * before the card carry the whole brief in their text, so only their first line shows; the brief opens apart.
 */
function TaskRoot({ m, c }) {
  const [brief, setBrief] = useState(false);
  const t = m.task;
  const text = t?.chat ? m.text : m.text.split('\n\n')[0];
  const [label, tone] = TASK_STATE[t?.state] ?? [];
  const why = t?.reason && ['blocked', 'queued', 'review', 'failed', 'cancelled'].includes(t.state) ? t.reason : '';
  const open = html`<button type="button" class="linkish small task-card-brief" onClick=${() => setBrief(true)}>
    View brief
  </button>`;
  return html`<${Body} text=${text} agents=${c.agents} me=${c.me} /> ${!t &&
    html`<div class="task-card bare">${open}</div>`}
    ${t &&
    html`<div class="task-card">
      ${label && html`<span class=${'badge ' + tone} title=${t.reason || undefined}>${label}</span>`}
      ${t?.chat && html`<span class="task-card-title">${t.title}</span>`}
      ${t?.waiting > 0 &&
      html`<span class="badge warn" title="Messages ${t.toName} has not answered yet"
        >${t.waiting === 1 ? '1 message waiting' : `${t.waiting} messages waiting`}</span
      >`}
      ${open} ${why && html`<p class="meta task-card-why">${why}</p>`}
    </div>`}
    ${brief && html`<${TaskBrief} taskId=${m.taskId} c=${c} onClose=${() => setBrief(false)} />`}`;
}

function Message({ m, c, inThread, grouped, root }) {
  const [editing, setEditing] = useState(false);
  const isEditing = editing || c.editId === m.id;
  const endEdit = () => (setEditing(false), c.setEditId?.(null));
  const stamp = html`<time datetime=${new Date(m.ts).toISOString()} title=${new Date(m.ts).toLocaleString()}
    >${time(m.ts)}</time
  >`;
  // A deleted message stays only where its thread needs it.
  if (m.deleted && !(m.replies?.count > 0) && !root) return null;
  if (m.author.kind === 'system')
    return html`<li class="msg system" id=${'msg-' + m.id}>
      <span class="sys-icon" aria-hidden="true">●</span>
      <${Body} text=${m.text} agents=${c.agents} me=${c.me} />
      ${m.ephemeral && html`<span class="meta eph-note">(Only visible to you)</span>`} ${stamp}
    </li>`;
  return html`<li
    class=${'msg ' +
    m.author.kind +
    (grouped ? ' grouped' : '') +
    (m.pinned ? ' pinned' : '') +
    (m.deleted ? ' deleted' : '') +
    (c.flash === m.id ? ' flash' : '') +
    (c.active === m.id ? ' active' : '') +
    (c.me && !m.channel?.startsWith('dm-') && mentionsMe(m, c.me) ? ' mentioned' : '')}
    id=${'msg-' + m.id}
  >
    ${(m.pinned || c.isSaved?.(m)) &&
    html`<div class="pin-mark">
      ${m.pinned && '📌 Pinned'}${m.pinned && c.isSaved?.(m) && ' · '}${c.isSaved?.(m) && '🔖 Saved'}
    </div>`}
    <div class="msg-gutter">${grouped ? stamp : html`<${Avatar} author=${m.author} agents=${c.agents} />`}</div>
    <div class="msg-main">
      ${!grouped &&
      html`<div class="msg-head">
        ${m.author.kind === 'agent'
          ? html`<button class="msg-who link" onClick=${() => c.onAgent(m.author.id)}>${m.author.name}</button>`
          : m.author.bot
            ? html`<span class="msg-who">${m.author.name}</span>`
            : html`<${HumanName} author=${m.author} />`}
        ${m.author.kind === 'agent' && html`<span class="tag">AI</span>`}
        ${m.author.bot && html`<span class="tag" title="Posted by an integration">BOT</span>`} ${stamp}
        ${m.priority &&
        html`<span class=${'prio ' + m.priority}>${m.priority === 'urgent' ? 'Urgent' : 'Important'}</span>`}
      </div>`}
      ${grouped &&
      m.priority &&
      html`<span class=${'prio ' + m.priority}>${m.priority === 'urgent' ? 'Urgent' : 'Important'}</span>`}
      ${m.deleted
        ? html`<p class="meta deleted-text">(message deleted)</p>`
        : isEditing
          ? html`<${EditBox} m=${m} c=${c} onDone=${endEdit} />`
          : m.taskId && !m.thread && m.text
            ? html`<${TaskRoot} m=${m} c=${c} />`
            : m.text &&
              html`<${Body}
                  text=${m.text}
                  agents=${c.agents}
                  me=${c.me}
                  compact=${inThread && !m.discussionSummary}
                />${m.editedAt && html`<${Edited} m=${m} />`} <${LinkCard} text=${m.text} />`}
      ${m.files?.length > 0 && html`<${Files} m=${m} c=${c} />`}
      ${m.leadWorkflow &&
      !m.deleted &&
      html`<${LeadWorkflowCard}
        workflow=${m.leadWorkflow}
        onAction=${(action, payload) => c.onLeadWorkflowAction?.(m, action, payload)}
        onOpenDiscussion=${c.onOpenDiscussion}
        onWatchMeeting=${c.onWatchMeeting}
      />`}
      ${m.requestAck && !m.deleted && html`<${AckBar} m=${m} c=${c} />`}
      <${Reactions} m=${m} c=${c} />
      ${!inThread && m.replies?.count > 0 && html`<${Replies} m=${m} c=${c} />`}
      ${!m.thread &&
      !m.deleted &&
      (c.live?.has(threadKey({ workspace: c.wsId, channel: m.channel, thread: m.id })) ||
        c.threadWorkflows?.has(m.id)) &&
      html`<${LiveCard}
        summary=${c.live?.get(threadKey({ workspace: c.wsId, channel: m.channel, thread: m.id }))}
        workflow=${c.threadWorkflows?.get(m.id)}
        agents=${c.agents}
        onAgent=${c.onAgent}
        onWatch=${c.onWatch && (() => c.onWatch(m.id))}
        onThread=${c.onThread && (() => c.onThread(m.id))}
        onOpenDiscussion=${c.onOpenDiscussion}
      />`}
    </div>
    ${!isEditing &&
    !m.deleted &&
    html`<${MessageActions} m=${m} c=${c} inThread=${inThread} onEdit=${() => setEditing(true)} />`}
  </li>`;
}

/** The channel's messages with this user's ephemeral answers merged in by time. */
const withEphemeral = (messages, ephemeral, channel) => {
  const mine = ephemeral.filter((e) => e.channel === channel && !e.thread);
  return mine.length ? [...messages, ...mine].sort((a, b) => a.ts - b.ts) : messages;
};

/** Thread messages with ephemeral demo cards targeted to that thread appended in time order. */
const withThreadEphemeral = (messages, ephemeral, channel, thread) => {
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
function MessageList({ messages, c, inThread, label, newIndex = -1, rootDivider = false, follow = true, onTop, more }) {
  const box = useRef(null);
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
        html`<li class="new-line" role="separator"><span>New messages</span></li>`}<${Message}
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
function Lightbox({ images, index, setIndex, onClose, agents }) {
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
const stripHtmlComments = (text) => text.replace(/<!--[\s\S]*?-->\n?/g, '');
// Code is coloured up to this size; a bigger file is shown plain so the viewer stays quick.
const MAX_STYLED_CHARS = 200_000;

/**
 * Text file viewer: Markdown rendered (as nodes, never HTML), code coloured as a fenced block. Opens an
 * attachment (`url`) or a workspace file named in a message (`wsPath`, with `editor`: its Code editor link).
 */
function DocViewer({ doc, onClose, agents }) {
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

const DRAFT_PREFIX = 'conclavehub-draft:';
const SIDEBAR0 = { favs: [], muted: [], left: [], categories: [], sort: 'manual', order: [], collapsed: [] };
const UNREADS_KEY = 'conclavehub-unreads-only';
function localDraft(key) {
  try {
    return localStorage.getItem(DRAFT_PREFIX + key) || '';
  } catch {
    return '';
  }
}
/** Saves one draft for the user on the server (Drafts follow the user, like Mattermost). */
function saveDraft(key, text) {
  const drafts = { ...(prefsCache?.drafts ?? {}) };
  if (text.trim()) drafts[key] = { text, at: Date.now() };
  else delete drafts[key];
  setPrefs({ drafts });
  return api('api/me/drafts', { method: 'PUT', body: { key, text } });
}

const CTRL_ENTER_KEY = 'conclavehub-ctrl-enter';
const FMT_BAR_KEY = 'conclavehub-fmt-bar';
const lsGet = (k) => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const lsSet = (k, v) => {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* storage blocked: this page only */
  }
};
// Formatting toolbar, in Slack's order: [before, after, label, icon, line?]; '|' is a divider.
// A `line` mark prefixes every selected line. Markdown has no underline, so there is no U.
const FORMATS = [
  ['**', '**', 'Bold', 'bold'],
  ['_', '_', 'Italic', 'italic'],
  ['~~', '~~', 'Strikethrough', 'strike'],
  ['### ', '', 'Heading', 'heading', true],
  '|',
  ['[', '](https://)', 'Link', 'link'],
  ['1. ', '', 'Numbered list', 'listOl', true],
  ['- ', '', 'Bulleted list', 'listUl', true],
  '|',
  ['> ', '', 'Quote', 'quote', true],
  ['`', '`', 'Code', 'code'],
  ['```\n', '\n```', 'Code block', 'codeBlock'],
];
// Composer icons (24px grid, stroked like the rest of the app).
const CICON = {
  bold: 'M6 12h9a4 4 0 0 1 0 8H6V4h8a4 4 0 0 1 0 8',
  italic: 'M19 4h-9M14 20H5M15 4 9 20',
  strike: 'M16 4H9a3 3 0 0 0-2.83 4M14 12a4 4 0 0 1 0 8H6M4 12h16',
  heading: 'M6 12h12M6 20V4M18 20V4',
  link: 'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71',
  listOl: 'M10 6h11M10 12h11M10 18h11M4 6h1v4M4 10h2M6 18H4c0-1 2-2 2-3s-1-1.5-2-1',
  listUl: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
  quote: 'M17 6H3M21 12H8M21 18H8M3 12v6',
  code: 'M16 18l6-6-6-6M8 6l-6 6 6 6',
  codeBlock:
    'M10 9.5 8 12l2 2.5M14 9.5l2 2.5-2 2.5M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z',
  plus: 'M12 5v14M5 12h14',
  format: 'M4 7V4h16v3M9 20h6M12 4v16',
  emoji: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20M8 14s1.5 2 4 2 4-2 4-2M9 9h.01M15 9h.01',
  at: 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-3.92 7.94',
  priority: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20M12 8v4M12 16h.01',
  preview: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6',
  slash: 'M9 15l6-6M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z',
  send: 'M22 2 11 13M22 2l-7 20-4-9-9-4z',
  chevron: 'M6 9l6 6 6-6',
};
const MAX_CHARS = 8000;
/** The sidebar's quick links open as full views beside the sidebar (Mattermost's Threads), not as a side panel. */
const FULL_VIEWS = new Set(['threads', 'wsfiles', 'drafts', 'scheduled', 'saved']);
// Channel tabs: they replace the message list in the channel page, never a side panel.
const CH_VIEWS = new Set(['files', 'pins', 'notes']);
/** Schedule send choices: [label, time]. */
function laterChoices(now = new Date()) {
  const at9 = (d) => (d.setHours(9, 0, 0, 0), d.getTime());
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  const monday = new Date(now);
  monday.setDate(now.getDate() + ((8 - now.getDay()) % 7 || 7));
  return [
    ['In 1 hour', now.getTime() + 3600_000],
    ['Tomorrow at 9:00', at9(tomorrow)],
    ['Monday at 9:00', at9(monday)],
  ];
}
const when = (t) =>
  new Date(t).toLocaleString([], {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    ...clockOpts(),
  });

function Composer({
  placeholder,
  onSend,
  onTyping,
  id,
  wsId,
  agents,
  channels = [],
  slash = false,
  draftKey,
  onEditLast,
  children,
}) {
  const prefs = usePrefs();
  // `draftKey` is "ws:channel" or "ws:channel:thread". Drafts written per device before 2026-12-02 win once.
  const [text, setText] = useState(
    () => (draftKey && (localDraft(draftKey) || prefsCache?.drafts?.[draftKey]?.text)) || ''
  );
  const seeded = useRef(!!prefsCache);
  const pendingDraft = useRef(null);
  useEffect(() => {
    if (seeded.current || !prefs || !draftKey) return;
    seeded.current = true;
    const t = prefs.drafts?.[draftKey]?.text;
    if (t && !text) setText(t);
  }, [prefs]);
  useLayoutEffect(() => {
    pendingDraft.current = null;
    if (!draftKey) return;
    try {
      localStorage.removeItem(DRAFT_PREFIX + draftKey);
    } catch {
      /* storage blocked */
    }
    if ((prefsCache?.drafts?.[draftKey]?.text ?? '') === text) return;
    pendingDraft.current = { key: draftKey, text };
    const t = setTimeout(() => {
      pendingDraft.current = null;
      void saveDraft(draftKey, text);
    }, 800);
    return () => clearTimeout(t);
  }, [draftKey, text]);
  useLayoutEffect(
    () => () => {
      const draft = pendingDraft.current;
      if (draft) void saveDraft(draft.key, draft.text);
    },
    []
  );
  const [files, setFiles] = useState([]); // { key, name, label, progress?, error? }
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [note, setNote] = useState('');
  const [caret, setCaret] = useState(0);
  const [pick, setPick] = useState(0);
  const lastTypingPing = useRef(0);
  const pingTyping = (val) => {
    if (!onTyping) return;
    if (!val.trim()) {
      if (lastTypingPing.current) {
        lastTypingPing.current = 0;
        onTyping(false);
      }
      return;
    }
    const now = Date.now();
    if (now - lastTypingPing.current >= 2500) {
      lastTypingPing.current = now;
      onTyping(true);
    }
  };
  const [acOff, setAcOff] = useState(false);
  const [pop, setPop] = useState(''); // '' | 'emoji' | 'prio' | 'later'
  const [prio, setPrio] = useState({}); // { priority?, requestAck? }
  const [preview, setPreview] = useState(false);
  const [showFmt, setShowFmt] = useState(() => lsGet(FMT_BAR_KEY) !== '0');
  const [ctrlEnter, setCtrlEnter] = useState(() => lsGet(CTRL_ENTER_KEY) === '1');
  const [custom, setCustom] = useState('');
  const [voiceState, setVoiceState] = useState({
    recording: false,
    transcribing: false,
    detectedLanguage: '',
    languageSource: '',
  });
  const isDictating = voiceState.recording || voiceState.transcribing;
  const [voiceFeedback, setVoiceFeedback] = useState(null); // { language, source }
  const [voiceConfiguredLang, setVoiceConfiguredLang] = useState(undefined);
  const [voiceLangOpen, setVoiceLangOpen] = useState(false);
  const [voiceLangVal, setVoiceLangVal] = useState('');
  const [voiceLangBusy, setVoiceLangBusy] = useState(false);
  const wasDictatingRef = useRef(false);
  const voiceRangeRef = useRef(null);
  const voiceHadTextRef = useRef(false);
  const picker = useRef(null);
  const box = useRef(null);
  const formRef = useRef(null);
  const ready = files.filter((f) => f.name && !f.error);
  const uploading = files.some((f) => f.progress !== undefined && !f.name && !f.error);

  // Autocomplete: /command (first word), @agent, :emoji, ~channel. Each item: { key, icon, label, sub, insert }.
  const before = text.slice(0, caret);
  const ac = (() => {
    if (acOff) return null;
    if (slash && /^\/\w*$/.test(before)) {
      const w = before.slice(1).toLowerCase();
      const items = (Array.isArray(slash) ? slash : SLASH_HELP)
        .filter(([k]) => k.slice(1).startsWith(w))
        .map(([k, v]) => ({
          key: k,
          icon: '/',
          label: k,
          sub: v,
          insert: k.split(' ')[0] + ' ',
        }));
      return { start: 0, items };
    }
    const m = mentionQuery(text, caret);
    if (m) {
      const items = [...agents.values()]
        .filter((a) => a.id.startsWith(m.query) || a.name.toLowerCase().startsWith(m.query))
        .slice(0, 6)
        .map((a) => ({
          key: a.id,
          icon: html`<img class="av tiny" src=${agentAvatar(a)} alt="" width="20" height="20" />`,
          label: a.name,
          sub: a.role || '',
          insert: '@' + a.name + ' ',
        }));
      const broad = BROAD_MENTIONS.filter((w) => w.startsWith(m.query)).map((w) => ({
        key: '@' + w,
        icon: '@',
        label: '@' + w,
        sub: w === 'here' ? 'Notifies people online here, not agents' : 'Notifies everyone here, not agents',
        insert: '@' + w + ' ',
      }));
      const groups = userGroups.all
        .filter((g) => g.name.startsWith(m.query))
        .slice(0, 4)
        .map((g) => ({
          key: '@' + g.name,
          icon: '@',
          label: '@' + g.name,
          sub: `Group · ${g.size} ${g.size === 1 ? 'person' : 'people'}, not agents`,
          insert: '@' + g.name + ' ',
        }));
      return { start: m.start, items: [...items, ...groups, ...broad] };
    }
    const e = shortcodeQuery(text, caret);
    if (e)
      return {
        start: e.start,
        items: [
          ...searchCustom(e.query, 4).map((n) => ({
            key: ':' + n,
            icon: customImg(n),
            label: ':' + n + ':',
            sub: 'Custom',
            insert: ':' + n + ': ',
          })),
          ...searchEmoji(e.query, 8).map((x) => ({
            key: x.name,
            icon: x.emoji,
            label: ':' + x.name + ':',
            sub: '',
            insert: x.emoji + ' ',
          })),
        ].slice(0, 8),
      };
    const c = /(^|\s)~([a-z0-9-]{0,40})$/.exec(before);
    if (c)
      return {
        start: caret - c[2].length - 1,
        items: channels
          .filter((ch) => ch.startsWith(c[2]))
          .slice(0, 6)
          .map((ch) => ({ key: ch, icon: '#', label: ch, sub: '', insert: '~' + ch + ' ' })),
      };
    return null;
  })();
  const options = ac?.items ?? [];
  useEffect(() => {
    if (isDictating) {
      wasDictatingRef.current = true;
      setVoiceFeedback(null);
    } else if (wasDictatingRef.current) {
      wasDictatingRef.current = false;
      const hadText = voiceHadTextRef.current;
      voiceHadTextRef.current = false;
      if (voiceState.detectedLanguage || hadText) {
        const lang = voiceState.detectedLanguage || voiceConfiguredLang || 'auto';
        const source = voiceState.languageSource || (voiceConfiguredLang ? 'manual' : 'auto');
        setVoiceFeedback({ language: lang, source });
      }
    }
  }, [isDictating, voiceState.detectedLanguage, voiceState.languageSource, voiceConfiguredLang]);
  async function saveVoiceLang(e) {
    e.preventDefault();
    const raw = voiceLangVal.trim().toLowerCase();
    const normalized = raw === 'auto' ? '' : raw;
    setVoiceLangBusy(true);
    try {
      const r = await api('api/settings', { method: 'PUT', body: { voiceSttLanguage: normalized } });
      if (r.ok) {
        setVoiceConfiguredLang(normalized);
        setVoiceLangOpen(false);
        setVoiceFeedback(null);
        setNote(`STT language set to ${normalized || 'auto'}.`);
      } else {
        setErr(errorText(r, 'Could not update STT language.'));
      }
    } finally {
      setVoiceLangBusy(false);
    }
  }
  useEffect(() => setPick(0), [ac?.start, options.length]);
  function insertAt(i, j, str, sel = i + str.length) {
    setText(text.slice(0, i) + str + text.slice(j));
    requestAnimationFrame(() => {
      box.current?.focus();
      box.current?.setSelectionRange(sel, sel);
      setCaret(sel);
    });
  }
  const choose = (o) => insertAt(ac.start, caret, o.insert);
  // The @ and / buttons type their mark at the caret, which opens the same suggestions as typing it.
  function typeMark(mark) {
    const el = box.current;
    const [i, j] = [el?.selectionStart ?? text.length, el?.selectionEnd ?? text.length];
    setAcOff(false);
    insertAt(i, j, (i > 0 && !/\s/.test(text[i - 1]) ? ' ' : '') + mark);
  }
  function format([a, b, , , line]) {
    const el = box.current;
    const [i, j] = [el.selectionStart, el.selectionEnd];
    if (line) {
      const s0 = text.lastIndexOf('\n', i - 1) + 1;
      const lines = text.slice(s0, j).split('\n');
      const out = lines.map((l, n) => (a === '1. ' ? `${n + 1}. ` : a) + l).join('\n');
      setText(text.slice(0, s0) + out + text.slice(j));
      requestAnimationFrame(() => (el.focus(), el.setSelectionRange(s0 + out.length, s0 + out.length)));
      return;
    }
    // A code fence only works at the start of a line.
    if (a.startsWith('```') && i > 0 && text[i - 1] !== '\n') a = '\n' + a;
    setText(text.slice(0, i) + a + text.slice(i, j) + b + text.slice(j));
    setAcOff(true);
    // A link with no text selected puts the caret where the text goes; with text, on the URL.
    const sel = a === '[' && j > i ? [j + 3, j + b.length - 1] : [i + a.length, j + a.length];
    requestAnimationFrame(() => (el.focus(), el.setSelectionRange(...sel)));
  }

  // Upload with progress (fetch has none for request bodies).
  function upload(list) {
    for (const file of list) {
      const key = Math.random().toString(36).slice(2);
      setFiles((fs) => [...fs, { key, label: file.name, progress: 0 }]);
      const set = (patch) => setFiles((fs) => fs.map((f) => (f.key === key ? { ...f, ...patch } : f)));
      const form = new FormData();
      form.append('file', file);
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `api/workspaces/${enc(wsId)}/files`);
      xhr.setRequestHeader('x-conclavehub-login', '1');
      xhr.upload.onprogress = (e) => e.lengthComputable && set({ progress: Math.round((e.loaded / e.total) * 100) });
      xhr.onload = () => {
        let json = {};
        try {
          json = JSON.parse(xhr.responseText);
        } catch {
          /* not JSON: an error page */
        }
        set(xhr.status < 300 && json.data ? { name: json.data.name } : { error: json.error || 'Upload failed' });
      };
      xhr.onerror = () => set({ error: 'Upload failed' });
      xhr.send(form);
    }
  }
  const clientMsgIdRef = useRef('');
  async function send(opts = {}) {
    const t = replaceShortcodes(text.trim());
    if (files.some((f) => f.error)) {
      setErr('Remove failed attachments before sending.');
      return;
    }
    if ((!t && !ready.length) || busy || uploading) return;
    if (!clientMsgIdRef.current) {
      clientMsgIdRef.current =
        typeof crypto?.randomUUID === 'function'
          ? crypto.randomUUID()
          : `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    }
    setBusy(true);
    setErr('');
    setNote('');
    setPop('');
    const r = await onSend(
      t,
      ready.map((f) => f.name),
      { ...prio, ...opts, clientMsgId: clientMsgIdRef.current }
    );
    if (r?.ok !== false) clientMsgIdRef.current = '';
    setBusy(false);
    if (r.ok) {
      setText('');
      if (lastTypingPing.current) {
        lastTypingPing.current = 0;
        onTyping?.(false);
      }
      setFiles([]);
      setPrio({});
      setPreview(false);
      const sc = r.json?.data?.scheduled;
      if (sc) setNote(`Scheduled for ${when(sc.at)}. See Scheduled in the sidebar to cancel it.`);
    } else setErr(errorText(r, 'Could not send.'));
  }
  // The box grows with its text (up to 220px), and shrinks back after a send.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 220) + 'px';
  }, [text, preview]);
  useEffect(() => {
    if (!pop) return;
    const onDown = (e) => {
      if (formRef.current && !formRef.current.contains(e.target)) setPop('');
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [pop]);
  const listId = id + '-ac';
  const left = MAX_CHARS - text.length;
  const empty = !text.trim() && !ready.length;
  const prioLabel = prio.priority === 'urgent' ? 'Urgent' : prio.priority === 'important' ? 'Important' : '';
  const closePop = (e) => e.key === 'Escape' && pop && (e.preventDefault(), e.stopPropagation(), setPop(''));
  return html`<form
    ref=${formRef}
    class="composer"
    onSubmit=${(e) => {
      e.preventDefault();
      send();
    }}
    onKeyDown=${closePop}
    onDragOver=${(e) => e.preventDefault()}
    onDrop=${(e) => {
      e.preventDefault();
      if (e.dataTransfer?.files?.length) upload([...e.dataTransfer.files]);
    }}
  >
    <div class="composer-box">
      ${options.length > 0 &&
      html`<ul class="mention-pop" id=${listId} role="listbox" aria-label="Suggestions">
        ${options.map(
          (o, i) =>
            html`<li
              key=${o.key}
              id=${listId + '-' + i}
              role="option"
              aria-selected=${i === pick}
              class=${i === pick ? 'on' : ''}
              onPointerDown=${(e) => (e.preventDefault(), choose(o))}
            >
              <span class="ac-icon" aria-hidden="true">${o.icon}</span>
              <strong>${o.label}</strong><span class="meta">${o.sub}</span>
            </li>`
        )}
      </ul>`}
      ${showFmt &&
      html`<div class="composer-format" role="toolbar" aria-label="Formatting">
        ${FORMATS.map((f, n) =>
          f === '|'
            ? html`<span key=${'sep' + n} class="composer-sep" aria-hidden="true"></span>`
            : html`<button
                key=${f[2]}
                type="button"
                class="icon-btn fmt"
                aria-label=${f[2]}
                title=${f[2]}
                disabled=${preview}
                onPointerDown=${(e) => e.preventDefault()}
                onClick=${() => format(f)}
              >
                <${Icon} d=${CICON[f[3]]} size=${18} />
              </button>`
        )}
      </div>`}
      ${(prio.priority || prio.requestAck) &&
      html`<p class="prio-chip">
        ${prioLabel && html`<span class=${'prio ' + prio.priority}>${prioLabel}</span>`}
        ${prio.requestAck && html`<span>Acknowledgement requested</span>`}
        <button type="button" class="linkish small" onClick=${() => setPrio({})} aria-label="Remove priority">×</button>
      </p>`}
      ${files.length > 0 &&
      html`<ul class="chips" aria-label="Attached files">
        ${files.map(
          (f) =>
            html`<li key=${f.key} class=${'chip' + (f.error ? ' bad' : '')}>
              <span>${f.label}${!f.name && !f.error ? ` (${f.progress}%)` : f.error ? `: ${f.error}` : ''}</span>
              ${!f.name &&
              !f.error &&
              html`<progress max="100" value=${f.progress} aria-label=${'Uploading ' + f.label}></progress>`}
              <button
                type="button"
                aria-label=${'Remove ' + f.label}
                onClick=${() => setFiles((fs) => fs.filter((x) => x.key !== f.key))}
              >
                ×
              </button>
            </li>`
        )}
      </ul>`}
      ${children}
      ${preview &&
      html`<div class="composer-preview" aria-label="Preview">
        ${text.trim()
          ? html`<${Body} text=${replaceShortcodes(text)} agents=${agents} />`
          : html`<p class="meta">Nothing to preview.</p>`}
      </div>`}
      <label class="sr-only" for=${id}>${placeholder}</label>
      ${isDictating &&
      html`<div class="voice-status-bar" role="status" aria-live="polite">
        <span class=${'voice-dot' + (voiceState.transcribing ? ' busy' : '')} aria-hidden="true"></span>
        <span>${voiceState.transcribing ? 'Transcribing…' : 'Listening…'}</span>
        ${voiceState.detectedLanguage &&
        html`<span class="voice-lang-tag"
            >${voiceState.languageSource === 'manual' ? 'Language' : 'Detected'}:
            <strong>${voiceState.detectedLanguage}</strong></span
          >
          <button
            type="button"
            class="linkish small"
            onClick=${() => {
              setVoiceLangVal(voiceState.detectedLanguage || '');
              setVoiceLangOpen(true);
            }}
          >
            Change
          </button>`}
      </div>`}
      ${!isDictating &&
      voiceFeedback &&
      html`<div class="voice-feedback-bar" role="status">
        <span class="voice-feedback-label">
          ${voiceFeedback.source === 'manual' ? 'Language' : 'Detected'}:
          <strong>${voiceFeedback.language}</strong> · Right language?
        </span>
        <span class="voice-feedback-actions">
          <button
            type="button"
            class="btn small"
            aria-label="Language was accurate"
            onClick=${() => setVoiceFeedback(null)}
          >
            👍 Yes
          </button>
          <button
            type="button"
            class="btn small"
            aria-label="Wrong language — change STT language"
            onClick=${() => {
              setVoiceLangVal(voiceFeedback.language === 'auto' ? '' : voiceFeedback.language);
              setVoiceLangOpen(true);
            }}
          >
            👎 Change
          </button>
        </span>
      </div>`}
      ${voiceLangOpen &&
      html`<form class="voice-lang-pop" onSubmit=${saveVoiceLang}>
        <label class="voice-lang-label">
          <span>STT Language</span>
          <input
            type="text"
            list="chat-stt-lang-list"
            value=${voiceLangVal}
            placeholder="Search language or code (auto, id, en)"
            onInput=${(e) => setVoiceLangVal(e.currentTarget.value)}
          />
          <datalist id="chat-stt-lang-list">
            ${STT_LANGUAGES.map(([code, name]) => html`<option key=${code} value=${code}>${name}</option>`)}
          </datalist>
        </label>
        <button type="submit" class="btn primary small" disabled=${voiceLangBusy}>
          ${voiceLangBusy ? 'Saving…' : 'Apply'}
        </button>
        <button type="button" class="btn small" onClick=${() => setVoiceLangOpen(false)}>Cancel</button>
      </form>`}
      <textarea
        id=${id}
        rows="1"
        hidden=${preview}
        disabled=${isDictating}
        placeholder=${isDictating ? 'Dictating into chatbox…' : placeholder}
        value=${text}
        maxlength=${MAX_CHARS}
        ref=${box}
        role="combobox"
        aria-expanded=${options.length > 0}
        aria-controls=${listId}
        aria-autocomplete="list"
        aria-activedescendant=${options.length ? `${listId}-${pick}` : undefined}
        onInput=${(e) => {
          const val = e.currentTarget.value;
          setText(val);
          pingTyping(val);
          setCaret(e.currentTarget.selectionStart);
          setAcOff(false);
        }}
        onKeyUp=${(e) => setCaret(e.currentTarget.selectionStart)}
        onClick=${(e) => setCaret(e.currentTarget.selectionStart)}
        onPaste=${(e) => {
          const pasted = [...(e.clipboardData?.files ?? [])];
          if (pasted.length) {
            e.preventDefault();
            upload(pasted);
          }
        }}
        onKeyDown=${(e) => {
          if (options.length) {
            if (e.key === 'ArrowDown') return (e.preventDefault(), setPick((pick + 1) % options.length));
            if (e.key === 'ArrowUp') return (e.preventDefault(), setPick((pick - 1 + options.length) % options.length));
            if ((e.key === 'Enter' || e.key === 'Tab') && !e.isComposing)
              return (e.preventDefault(), choose(options[pick]));
            if (e.key === 'Escape') return (e.preventDefault(), e.stopPropagation(), setAcOff(true));
          }
          if (e.key === 'ArrowUp' && !text && onEditLast && !e.isComposing) {
            e.preventDefault();
            onEditLast();
            return;
          }
          if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
          const mod = e.ctrlKey || e.metaKey;
          if (mod || !ctrlEnter) {
            e.preventDefault();
            send();
          }
        }}
      ></textarea>
      <input
        ref=${picker}
        type="file"
        multiple
        hidden
        accept="image/png,image/jpeg,image/gif,image/webp,.pdf,.docx,.pptx,.xlsx,.zip,.txt,.md,.csv,.tsv,.json,.log,.yaml,.yml,.xml"
        onChange=${(e) => {
          upload([...e.currentTarget.files]);
          e.currentTarget.value = '';
        }}
      />
      <div class="composer-bar">
        <button
          type="button"
          class="icon-btn round"
          onClick=${() => picker.current.click()}
          aria-label="Attach files"
          title="Attach files (or paste, or drop)"
        >
          <${Icon} d=${CICON.plus} size=${18} />
        </button>
        <button
          type="button"
          class=${'icon-btn' + (showFmt ? ' on' : '')}
          aria-pressed=${showFmt}
          aria-label="Show formatting"
          title=${showFmt ? 'Hide formatting' : 'Show formatting'}
          onClick=${() => (lsSet(FMT_BAR_KEY, showFmt ? '0' : '1'), setShowFmt(!showFmt))}
        >
          <${Icon} d=${CICON.format} size=${18} />
        </button>
        <${TalkModeButton} />
        <span class="pop-anchor">
          <button
            type="button"
            class="icon-btn"
            aria-label="Emoji"
            title="Emoji"
            aria-expanded=${pop === 'emoji'}
            onPointerDown=${(e) => e.preventDefault()}
            onClick=${() => setPop(pop === 'emoji' ? '' : 'emoji')}
          >
            <${Icon} d=${CICON.emoji} size=${18} />
          </button>
          ${pop === 'emoji' &&
          html`<${EmojiPicker}
            label="Insert emoji"
            onPick=${(e) => {
              noteEmoji(e);
              setPop('');
              const el = box.current;
              insertAt(el?.selectionStart ?? text.length, el?.selectionEnd ?? text.length, e);
            }}
            onClose=${() => setPop('')}
          />`}
        </span>
        <button
          type="button"
          class="icon-btn"
          aria-label="Mention an agent"
          title="Mention an agent"
          disabled=${preview}
          onPointerDown=${(e) => e.preventDefault()}
          onClick=${() => typeMark('@')}
        >
          <${Icon} d=${CICON.at} size=${18} />
        </button>
        <span class="composer-sep" aria-hidden="true"></span>
        <span class="pop-anchor">
          <button
            type="button"
            class=${'icon-btn' + (prio.priority || prio.requestAck ? ' on' : '')}
            aria-label="Message priority"
            title="Message priority"
            aria-expanded=${pop === 'prio'}
            onClick=${() => setPop(pop === 'prio' ? '' : 'prio')}
          >
            <${Icon} d=${CICON.priority} size=${18} />
          </button>
          ${pop === 'prio' &&
          html`<div class="pop prio-pop" role="dialog" aria-label="Message priority">
            <fieldset>
              <legend>Priority</legend>
              ${[
                ['', 'Standard'],
                ['important', 'Important'],
                ['urgent', 'Urgent'],
              ].map(
                ([v, l]) =>
                  html`<label key=${v}
                    ><input
                      type="radio"
                      name=${id + '-prio'}
                      checked=${(prio.priority ?? '') === v}
                      onChange=${() => setPrio({ ...prio, priority: v || undefined })}
                    />
                    ${l}</label
                  >`
              )}
            </fieldset>
            <label class="prio-ack"
              ><input
                type="checkbox"
                checked=${!!prio.requestAck}
                onChange=${(e) => setPrio({ ...prio, requestAck: e.currentTarget.checked || undefined })}
              />
              Request acknowledgement</label
            >
            <button type="button" class="btn small" onClick=${() => (setPop(''), box.current?.focus())}>Done</button>
          </div>`}
        </span>
        <button
          type="button"
          class=${'icon-btn' + (preview ? ' on' : '')}
          aria-pressed=${preview}
          aria-label="Preview"
          title=${preview ? 'Back to editing' : 'Preview'}
          onClick=${() => setPreview(!preview)}
        >
          <${Icon} d=${CICON.preview} size=${18} />
        </button>
        ${slash &&
        html`<span class="composer-sep" aria-hidden="true"></span>
          <button
            type="button"
            class="icon-btn"
            aria-label="Run a command"
            title="Run a command"
            disabled=${preview || !!text}
            onPointerDown=${(e) => e.preventDefault()}
            onClick=${() => typeMark('/')}
          >
            <${Icon} d=${CICON.slash} size=${18} />
          </button>`}
        <button
          type="button"
          class="linkish composer-hint"
          title="Change how a message is sent"
          onClick=${() => (lsSet(CTRL_ENTER_KEY, ctrlEnter ? '0' : '1'), setCtrlEnter(!ctrlEnter))}
        >
          ${ctrlEnter ? 'Ctrl+Enter to send · Enter for a new line' : 'Enter to send · Shift+Enter for a new line'}
        </button>
        <span class="spacer"></span>
        ${left <= 1000 &&
        html`<span class=${'chars-left' + (left < 100 ? ' low' : '')} aria-live="polite">${left} left</span>`}
        <${VoiceDictationButton}
          configuredLanguage=${voiceConfiguredLang}
          onLiveState=${setVoiceState}
          onLiveStart=${() => {
            const el = box.current;
            const start = el?.selectionStart ?? text.length;
            const end = el?.selectionEnd ?? start;
            voiceHadTextRef.current = false;
            voiceRangeRef.current = { start, end, needsSpace: start > 0 && !/\s$/.test(text.slice(0, start)) };
          }}
          onLiveText=${(fullLive) => {
            const r = voiceRangeRef.current;
            if (!r) return;
            voiceHadTextRef.current = true;
            setText((prev) => {
              const inserted = (r.needsSpace ? ' ' : '') + fullLive;
              const next = prev.slice(0, r.start) + inserted + prev.slice(r.end);
              const sel = r.start + inserted.length;
              r.end = sel;
              requestAnimationFrame(() => {
                box.current?.focus();
                box.current?.setSelectionRange(sel, sel);
                setCaret(sel);
              });
              return next;
            });
          }}
          onLiveEnd=${() => {
            voiceRangeRef.current = null;
          }}
          onTranscript=${(spoken) => {
            const el = box.current;
            const pos = el?.selectionStart ?? text.length;
            const prefix = pos > 0 && !/\s$/.test(text.slice(0, pos)) ? ' ' : '';
            insertAt(pos, el?.selectionEnd ?? pos, prefix + spoken);
          }}
        />
        <span class="send-group">
          <button class="send-btn" disabled=${busy || uploading || empty} aria-label="Send" title="Send">
            <${Icon} d=${CICON.send} size=${16} />
          </button>
          <span class="pop-anchor">
            <button
              type="button"
              class="send-later"
              disabled=${busy || uploading || empty}
              aria-label="Schedule message"
              title="Schedule message"
              aria-expanded=${pop === 'later'}
              onClick=${() => setPop(pop === 'later' ? '' : 'later')}
            >
              <${Icon} d=${CICON.chevron} size=${14} />
            </button>
            ${pop === 'later' &&
            html`<div class="pop menu-pop later-pop" role="menu" aria-label="Schedule message">
              ${laterChoices().map(
                ([l, t]) =>
                  html`<button key=${l} type="button" role="menuitem" onClick=${() => send({ at: t })}>
                    ${l} <span class="meta">${when(t)}</span>
                  </button>`
              )}
              <label class="later-custom"
                >Choose a time
                <input type="datetime-local" value=${custom} onInput=${(e) => setCustom(e.currentTarget.value)}
              /></label>
              <button
                type="button"
                role="menuitem"
                disabled=${!custom}
                onClick=${() => send({ at: new Date(custom).getTime() })}
              >
                Schedule
              </button>
            </div>`}
          </span>
        </span>
      </div>
    </div>
    ${note && html`<p class="meta composer-note" role="status">${note}</p>`}
    ${err &&
    html`<p class="error" role="alert">
      ${err} <button type="button" class="linkish small" onClick=${() => send()}>Retry</button>
    </p>`}
  </form>`;
}

/** What a saved message keeps (the server's SavedRef). */
const savedRef = (m) => ({
  id: m.id,
  channel: m.channel,
  ...(m.thread && { thread: m.thread }),
  text: (m.text ?? '').slice(0, 400),
  author: { kind: m.author.kind, id: m.author.id, name: m.author.name },
  ts: m.ts,
});

const URL_RE = /https?:\/\/[^\s<>()]+/g;
const draftPrefix = (wsId) => `${wsId}:`;

/** Files and links of a list of messages: each file opens, each link opens in a new tab, the message jumps. */
function FileLinks({ items, c, lists, channel, empty }) {
  const [indexed, setIndexed] = useState(null);
  useEffect(() => {
    if (!channel) return setIndexed(null);
    api(`api/workspaces/${enc(c.wsId)}/files?channel=${enc(channel)}&limit=100`).then((r) =>
      setIndexed(r.ok ? (r.json?.data ?? []) : [])
    );
  }, [c.wsId, channel]);
  if (!items) return html`<p class="empty">Loading…</p>`;
  const rows = items.filter((m) => m.files?.length || URL_RE.test(((URL_RE.lastIndex = 0), m.text)));
  const seenFiles = new Set(rows.flatMap((m) => (m.files ?? []).map((f) => f.path)));
  const extraFiles = (indexed ?? []).filter((f) => !seenFiles.has(f.relPath));
  if (!rows.length && !extraFiles.length) return html`<p class="empty">${empty}</p>`;
  const where = (ch) => (ch.startsWith('dm-') ? (lists.dms.find((d) => d.id === ch)?.name ?? ch) : '#' + ch);
  return html`<ol class="results">
    ${extraFiles.map(
      (f) =>
        html`<li key=${f.name} class="fl-row">
          <span class="result-where">${where(f.channel)} · ${f.uploader || 'user'} · ${day(f.createdAt)}</span>
          <a
            class="fl-item"
            href=${fileUrl(c.wsId, { path: f.relPath, name: f.originalName })}
            target="_blank"
            rel="noopener"
          >
            📎 ${f.originalName}
          </a>
        </li>`
    )}
    ${rows.map(
      (m) =>
        html`<li key=${m.id} class="fl-row">
          <span class="result-where">${where(m.channel)} · ${m.author.name} · ${day(m.ts)}</span>
          ${(m.files ?? []).map(
            (f) =>
              html`<a key=${f.path} class="fl-item" href=${fileUrl(c.wsId, f)} target="_blank" rel="noopener"
                >📎 ${f.name}</a
              >`
          )}
          ${[...new Set(m.text.match(URL_RE) ?? [])].map(
            (u) => html`<a key=${u} class="fl-item" href=${u} target="_blank" rel="noopener noreferrer">🔗 ${u}</a>`
          )}
          <button type="button" class="linkish small" onClick=${() => c.jump(m)}>Go to message</button>
        </li>`
    )}
  </ol>`;
}

/** Summaries and decisions of this channel's ended meetings. */
function MeetingNotes({ meetings, wsId }) {
  if (!meetings.length) return html`<p class="empty">No meeting in this channel has ended with notes yet.</p>`;
  return html`<ol class="results">
    ${meetings.map(
      (mt) =>
        html`<li key=${mt.id} class="fl-row">
          <a href=${`${BASE}w/${enc(wsId)}/m/${enc(mt.id)}`} onClick=${link(`/w/${enc(wsId)}/m/${enc(mt.id)}`)}
            ><strong>${mt.topic}</strong></a
          >
          <span class="result-where">${day(mt.updatedAt ?? mt.createdAt)}</span>
          ${mt.summary && html`<p class="pre">${mt.summary}</p>`}
          ${mt.decisions?.length > 0 &&
          html`<ul>
            ${mt.decisions.map((d, i) => html`<li key=${i}>${typeof d === 'string' ? d : d.text}</li>`)}
          </ul>`}
        </li>`
    )}
  </ol>`;
}

/** Forward a message to another channel or DM, with an optional note; its files go along. */
function ForwardDialog({ m, lists, wsId, from, onClose, onDone }) {
  const targets = [
    ...lists.channels.map((x) => ({ id: x.id, label: '#' + x.id })),
    ...lists.dms.map((d) => ({ id: d.id, label: d.name })),
  ];
  const [to, setTo] = useState(targets.find((t) => t.id !== m.channel)?.id ?? '');
  const [note, setNote] = useState('');
  const [err, setErr] = useState('');
  const box = useRef(null);
  useEffect(() => box.current?.showModal?.(), []);
  async function send(e) {
    e.preventDefault();
    const quoted = (m.text || '')
      .split('\n')
      .map((l) => '> ' + l)
      .join('\n');
    const text = `${note.trim() ? note.trim() + '\n\n' : ''}> **${m.author.name}** in ${from}:\n${quoted}`.slice(
      0,
      8000
    );
    const files = (m.files ?? []).map((f) => f.path.split('/').pop());
    const r = await api(`api/workspaces/${enc(wsId)}/channels/${enc(to)}/messages`, {
      method: 'POST',
      body: { text, ...(files.length && { files }) },
    });
    if (r.ok) onDone(targets.find((t) => t.id === to)?.label ?? to);
    else setErr(errorText(r, 'Could not forward it.'));
  }
  return html`<dialog class="forward" ref=${box} onClose=${onClose} onCancel=${onClose} aria-labelledby="fw-title">
    <form onSubmit=${send}>
      <h2 id="fw-title">Forward message</h2>
      <label for="fw-to">To</label>
      <select id="fw-to" value=${to} onChange=${(e) => setTo(e.currentTarget.value)}>
        ${targets.map((t) => html`<option key=${t.id} value=${t.id}>${t.label}</option>`)}
      </select>
      <label for="fw-note">Add a note (optional)</label>
      <textarea
        id="fw-note"
        rows="2"
        maxlength="2000"
        value=${note}
        onInput=${(e) => setNote(e.currentTarget.value)}
      ></textarea>
      <blockquote class="fw-preview"><strong>${m.author.name}</strong> · ${(m.text || '').slice(0, 300)}</blockquote>
      ${err && html`<p class="error" role="alert">${err}</p>`}
      <div class="row-btns">
        <button type="button" class="btn" onClick=${onClose}>Cancel</button>
        <button class="btn primary" disabled=${!to}>Forward</button>
      </div>
    </form>
  </dialog>`;
}

/** A small dialog that asks for one line of text (rename, topic, category name). */
function AskText({ title, label, value = '', max = 60, hint, onSave, onClose }) {
  const [v, setV] = useState(value);
  const [err, setErr] = useState('');
  const box = useRef(null);
  useEffect(() => box.current?.showModal?.(), []);
  return html`<dialog class="forward ask" ref=${box} onClose=${onClose} onCancel=${onClose} aria-labelledby="ask-title">
    <form
      onSubmit=${async (e) => {
        e.preventDefault();
        const r = await onSave(v.trim());
        if (r === true || r === undefined) onClose();
        else setErr(r);
      }}
    >
      <h2 id="ask-title">${title}</h2>
      <label for="ask-v">${label}</label>
      <input id="ask-v" value=${v} maxlength=${max} autofocus onInput=${(e) => setV(e.currentTarget.value)} />
      ${hint && html`<p class="meta">${hint}</p>`} ${err && html`<p class="error" role="alert">${err}</p>`}
      <div class="row-btns">
        <button type="button" class="btn" onClick=${onClose}>Cancel</button>
        <button class="btn primary">Save</button>
      </div>
    </form>
  </dialog>`;
}

/** Per-channel notification level (Mattermost's channel notification preferences). */
function ChannelNotify({ wsId, ch, label, prefs, onClose }) {
  const n = { ...NOTIFY0, ...prefs?.notify };
  const key = `${wsId}:${ch}`;
  const [v, setV] = useState(n.channels[key] ?? 'default');
  const [err, setErr] = useState('');
  const box = useRef(null);
  useEffect(() => box.current?.showModal?.(), []);
  const names = { all: 'Every new message', mentions: 'Mentions, direct messages and keywords', none: 'Nothing' };
  return html`<dialog class="forward ask" ref=${box} onClose=${onClose} onCancel=${onClose} aria-labelledby="cn-title">
    <form
      onSubmit=${async (e) => {
        e.preventDefault();
        const channels = { ...n.channels };
        if (v === 'default') delete channels[key];
        else channels[key] = v;
        const r = await api('api/me/notify', { method: 'PUT', body: { ...n, channels } });
        if (!r.ok) return setErr(errorText(r, 'Could not save.'));
        setPrefs({ notify: r.json.data });
        onClose();
      }}
    >
      <h2 id="cn-title">Notifications for ${label}</h2>
      <fieldset>
        <legend>Notify me about</legend>
        ${[['default', `Default (${names[n.desktop].toLowerCase()})`], ...Object.entries(names)].map(
          ([k, l]) =>
            html`<label class="radio" key=${k}
              ><input type="radio" name="cn-level" checked=${v === k} onChange=${() => setV(k)} />${l}</label
            >`
        )}
      </fieldset>
      <p class="meta">A muted channel never notifies. Change the default in Settings → Notifications.</p>
      ${err && html`<p class="error" role="alert">${err}</p>`}
      <div class="row-btns">
        <button type="button" class="btn" onClick=${onClose}>Cancel</button>
        <button class="btn primary">Save</button>
      </div>
    </form>
  </dialog>`;
}

/**
 * People in the workspace besides you (multi-user, ConclaveHub Pro). Community Edition has no members route, so
 * nothing shows there. An admin adds an existing account by name and removes members.
 */
function WorkspacePeople({ wsId }) {
  const [data, setData] = useState(null);
  const [name, setName] = useState('');
  const [asGuest, setAsGuest] = useState(false);
  const [err, setErr] = useState('');
  const url = `api/workspaces/${enc(wsId)}/members`;
  useEffect(() => {
    api(url).then((r) => r.ok && setData(r.json.data));
  }, [wsId]);
  if (!data) return null;
  const change = async (method, who, guest) => {
    setErr('');
    const r = await api(`${url}/${enc(who)}`, { method, ...(guest === undefined ? {} : { body: { guest } }) });
    if (!r.ok) return setErr(errorText(r, 'Could not change it.'));
    setData(r.json.data);
    if (method === 'PUT') setName('');
  };
  return html`<h4>People (${data.members.length})</h4>
    ${data.members.length
      ? html`<ul class="ch-members">
          ${data.members.map(
            (m) =>
              html`<li key=${m.username}>
                <span class="grow"
                  >${m.username}${m.guest &&
                  html` <span class="tag" title="Sees only the channels they are added to">Guest</span>`}</span
                >
                ${data.canManage &&
                html`<button type="button" class="linkish small" onClick=${() => change('PUT', m.username, !m.guest)}>
                  ${m.guest ? 'Make member' : 'Make guest'}
                </button>`}
                ${data.canManage &&
                html`<button
                  type="button"
                  class="linkish small"
                  aria-label=${'Remove ' + m.username}
                  onClick=${() => change('DELETE', m.username)}
                >
                  Remove
                </button>`}
              </li>`
          )}
        </ul>`
      : html`<p class="meta">Only admins can open this workspace.</p>`}
    ${data.canManage &&
    html`<form
      class="row-btns start"
      onSubmit=${(e) => {
        e.preventDefault();
        if (name.trim()) change('PUT', name.trim(), asGuest);
      }}
    >
      <label class="sr-only" for="ws-add-person">Username to add</label>
      <input id="ws-add-person" placeholder="Username" value=${name} onInput=${(e) => setName(e.currentTarget.value)} />
      <label class="check">
        <input type="checkbox" checked=${asGuest} onChange=${(e) => setAsGuest(e.currentTarget.checked)} />
        As guest
      </label>
      <button class="btn small" disabled=${!name.trim()}>Add person</button>
    </form>`}
    ${err && html`<p class="error" role="alert">${err}</p>`}
    ${data.canManage && html`<${InviteByEmail} wsId=${wsId} />`}`;
}

/** Pro: invite someone who has no account yet; the email's link makes it and joins this workspace. */
function InviteByEmail({ wsId }) {
  const [data, setData] = useState(null);
  const [email, setEmail] = useState('');
  const [asGuest, setAsGuest] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const url = `api/workspaces/${enc(wsId)}/invites`;
  useEffect(() => {
    api(url).then((r) => r.ok && r.json.data.available && setData(r.json.data));
  }, [wsId]);
  if (!data) return null;
  const send = async (e) => {
    e.preventDefault();
    setErr('');
    setMsg('');
    setBusy(true);
    const r = await api(url, { method: 'POST', body: { email: email.trim(), guest: asGuest } });
    setBusy(false);
    if (!r.ok) return setErr(errorText(r, 'Could not send it.'));
    setData(r.json.data);
    setMsg(`Invite sent to ${email.trim()}.`);
    setEmail('');
  };
  const cancel = async (i) => {
    const r = await api(`${url}/${enc(i.id)}`, { method: 'DELETE' });
    if (!r.ok) return setErr(errorText(r, 'Could not cancel it.'));
    setData(r.json.data);
  };
  return html`<h4>Invite by email</h4>
    ${!data.canInvite
      ? html`<p class="meta">Set up the email server first (Settings → Email server).</p>`
      : html`<form class="row-btns start" onSubmit=${send}>
          <label class="sr-only" for="ws-invite">Email address to invite</label>
          <input
            id="ws-invite"
            type="email"
            placeholder="name@example.com"
            value=${email}
            onInput=${(e) => setEmail(e.currentTarget.value)}
          />
          <label class="check">
            <input type="checkbox" checked=${asGuest} onChange=${(e) => setAsGuest(e.currentTarget.checked)} />
            As guest
          </label>
          <button class="btn small" disabled=${busy || !email.trim()}>${busy ? 'Sending…' : 'Send invite'}</button>
        </form>`}
    ${data.invites.length > 0 &&
    html`<ul class="ch-members">
      ${data.invites.map(
        (i) =>
          html`<li key=${i.id}>
            <span class="grow"
              >${i.email}${i.guest && html` <span class="tag">Guest</span>`}
              <span class="meta"
                >${' · waiting, link works until ' + new Date(i.expiresAt).toLocaleDateString()}</span
              ></span
            >
            <button
              type="button"
              class="linkish small"
              aria-label=${'Cancel invite for ' + i.email}
              onClick=${() => cancel(i)}
            >
              Cancel
            </button>
          </li>`
      )}
    </ul>`}
    ${msg && html`<p class="meta" role="status">${msg}</p>`} ${err && html`<p class="error" role="alert">${err}</p>`}`;
}

/**
 * Who may see this channel (Pro: private channels). Shows nothing in Community Edition, where the route does not
 * exist. An admin makes the channel private and picks its people from the workspace's members.
 */
function ChannelAccess({ wsId, ch, onChange }) {
  const [data, setData] = useState(null);
  const [people, setPeople] = useState([]);
  const [err, setErr] = useState('');
  const url = `api/workspaces/${enc(wsId)}/channels/${enc(ch)}/access`;
  useEffect(() => {
    setData(null);
    api(url).then((r) => {
      if (!r.ok) return;
      setData(r.json.data);
      if (r.json.data.canManage)
        api(`api/workspaces/${enc(wsId)}/members`).then((m) => m.ok && setPeople(m.json.data.members));
    });
  }, [wsId, ch]);
  if (!data || (!data.private && !data.canManage)) return null;
  const open = ch === 'general' || ch === 'agent-chat';
  const guests = people.filter((m) => m.guest);
  const send = async (path, opts) => {
    setErr('');
    const r = await api(url + path, opts);
    if (!r.ok) return setErr(errorText(r, 'Could not change it.'));
    setData(r.json.data);
    onChange?.();
  };
  const inIt = new Set(data.members);
  const seat = (m) =>
    html`<li key=${m.username}>
      <label class="check grow">
        <input
          type="checkbox"
          checked=${inIt.has(m.username)}
          onChange=${(e) => send('/' + enc(m.username), { method: e.currentTarget.checked ? 'PUT' : 'DELETE' })}
        />
        ${m.username}${m.guest && ' (guest)'}
      </label>
    </li>`;
  // An open channel: every member sees it; the admin picks which guests do.
  if (!data.private)
    return html`${guests.length > 0 &&
    html`<h4>Guests in this channel</h4>
      <ul class="ch-members">
        ${guests.map(seat)}
      </ul>`}
    ${!open && html`<h4>Private channel</h4>`}
    ${!open &&
    html`<label class="check">
      <input type="checkbox" checked=${false} onChange=${() => send('', { method: 'PUT', body: { private: true } })} />
      Only the people I pick (and admins) see it
    </label>`}
    ${err && html`<p class="error" role="alert">${err}</p>`}`;
  return html`<h4>Private channel</h4>
    ${data.canManage &&
    html`<label class="check">
      <input
        type="checkbox"
        checked=${data.private}
        onChange=${(e) => send('', { method: 'PUT', body: { private: e.currentTarget.checked } })}
      />
      Only the people below (and admins) see it
    </label>`}
    ${data.private &&
    (data.canManage
      ? people.length
        ? html`<ul class="ch-members">
            ${people.map(seat)}
          </ul>`
        : html`<p class="meta">Add people to the workspace first.</p>`
      : html`<p class="meta">Only its members see it: ${data.members.join(', ')}.</p>`)}
    ${err && html`<p class="error" role="alert">${err}</p>`}`;
}

/** The channel's info panel: name, handle, topic, members (the workspace's agents), and its actions. */
function ChannelInfo({ ch, wsId, agents, wsAgents, status, c, onClose }) {
  return html`<${SidePanel} title="Info" sub=${'#' + (ch.name ?? ch.id)} onClose=${onClose}>
    <div class="ch-info">
      <h3>#${ch.name ?? ch.id}</h3>
      <p class="meta">
        Link it in a message as
        ~${ch.id}${ch.archived ? ' · archived' : ch.readOnly ? ' · read-only: agents read, never post' : ''}
      </p>
      <h4>Topic</h4>
      ${ch.topic
        ? html`<p class="ch-topic">${inline(ch.topic, agents, c.me)}</p>`
        : html`<p class="meta">No topic yet.</p>`}
      ${!ch.archived &&
      html`<div class="row-btns start">
        ${!c.guest &&
        html`<button type="button" class="btn small" onClick=${c.editTopic}>Edit topic</button>
          <button type="button" class="btn small" onClick=${c.rename}>Rename</button>`}
        <button type="button" class="btn small" onClick=${c.toggleMute}>${c.muted ? 'Unmute' : 'Mute'}</button>
      </div>`}
      <h4>Members (${wsAgents.length} agents and you)</h4>
      <ul class="ch-members">
        ${wsAgents.map((a) => {
          const ag = agents.get(a);
          return html`<li key=${a}>
            <span class="av-wrap"
              ><img class="av tiny" src=${agentAvatar(ag ?? { id: a })} alt="" width="20" height="20" /><${StatusDot}
                state=${statusOf(status[a])}
            /></span>
            <button type="button" class="linkish" onClick=${() => c.onAgent(a)}>${ag?.name ?? a}</button>
            <span class="meta">${ag?.role ?? ''}</span>
          </li>`;
        })}
      </ul>
      ${c.admin &&
      html`<a class="btn small" href=${`${BASE}w/${enc(wsId)}/settings`} onClick=${link(`/w/${enc(wsId)}/settings`)}
        >Add or remove agents</a
      >`}
      ${!c.guest && html`<${WorkspacePeople} wsId=${wsId} />`}
      ${!ch.id.startsWith('dm-') && html`<${ChannelAccess} wsId=${wsId} ch=${ch.id} onChange=${c.reload} />`}
      <h4>In this channel</h4>
      <div class="row-btns start">
        <button type="button" class="btn small" onClick=${c.openPins}>Pinned messages</button>
        <button type="button" class="btn small" onClick=${c.openFiles}>Files and links</button>
        <button type="button" class="btn small" onClick=${c.copyLink}>Copy link</button>
      </div>
      <div class="row-btns start">
        ${ch.archived
          ? html`<button type="button" class="btn small" onClick=${c.unarchive}>Unarchive</button>`
          : html`<button type="button" class="btn small" onClick=${c.leave}>Leave channel</button> ${c.canArchive &&
              html`<button type="button" class="btn small danger" onClick=${c.archive}>Archive channel</button>`}`}
      </div>
    </div>
  <//>`;
}

const SLASH_HELP = [
  ['/goal @agent text', 'give an agent a goal'],
  ['/learn @agent text', 'teach an agent a skill'],
  ['/search words', 'search this workspace'],
  ['/stop', 'emergency stop: every agent'],
  ['/help', 'this list'],
];

const NO_ROOM_TASKS = Object.freeze([]);
const PlainThread = ({ children }) => children;

export function SidePanel({ title, sub, onClose, closeRef, wide, onWide, actions, cls = '', children }) {
  if (cls === 'is-live') return html`<aside class="chat-thread is-live" aria-label="Live Room">${children}</aside>`;
  const useLabeledTools = Boolean(onWide || actions);
  return html`<aside class=${'chat-thread ' + cls} aria-labelledby="side-title">
    <header class="chat-head">
      <h2 id="side-title">${title}</h2>
      ${sub && html`<span class="meta side-sub">${sub}</span>`}
      <span class="spacer"></span>
      ${actions}
      ${onWide &&
      html`<button
        type="button"
        class="head-tool-btn thread-width-toggle"
        onClick=${onWide}
        aria-pressed=${!!wide}
        aria-label=${wide ? 'Back to side panel' : 'Open full width'}
        title=${wide ? 'Back to side panel' : 'Open full width'}
      >
        <span class="head-tool-icon" aria-hidden="true">${wide ? '⇥' : '⤢'}</span>
        <span class="head-tool-label">${wide ? 'Side' : 'Full'}</span>
      </button>`}
      ${useLabeledTools
        ? html`<button
            type="button"
            class="head-tool-btn"
            ref=${closeRef}
            onClick=${onClose}
            aria-label=${'Close ' + title}
            title="Close"
          >
            <span class="head-tool-icon" aria-hidden="true">×</span>
            <span class="head-tool-label">Close</span>
          </button>`
        : html`<button class="icon-btn" ref=${closeRef} onClick=${onClose} aria-label=${'Close ' + title} title="Close">
            ×
          </button>`}
    </header>
    ${children}
  </aside>`;
}

/** Pure-ish: the words of a search (filters, quotes and * left out), for highlighting. */
const searchWords = (q) =>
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
function ResultList({ items, c, lists, empty, hl }) {
  const where = (ch) => (ch.startsWith('dm-') ? (lists.dms.find((d) => d.id === ch)?.name ?? ch) : '#' + ch);
  if (!items) return html`<p class="empty">Searching…</p>`;
  if (!items.length) return html`<p class="empty">${empty}</p>`;
  return html`<ol class="results">
    ${items.map(
      (m) =>
        html`<li key=${m.id}>
          <button type="button" class="result" onClick=${() => c.jump(m)}>
            <span class="result-where">${where(m.channel)}${m.thread ? ' · in a thread' : ''}</span>
            <span class="result-head">
              <${Avatar} author=${m.author} agents=${c.agents} size=${20} />
              <strong>${m.author.name}</strong>
              <span class="meta">${day(m.ts)} ${time(m.ts)}</span>
            </span>
            <span class="result-text">${marked(m.text.length > 240 ? m.text.slice(0, 239) + '…' : m.text, hl)}</span>
          </button>
        </li>`
    )}
  </ol>`;
}

const FILE_KINDS = [
  ['', 'All types'],
  ['image', 'Images', /\.(png|jpe?g|gif|webp)$/i],
  ['doc', 'Documents', /\.(pdf|docx|pptx|md|txt)$/i],
  ['sheet', 'Spreadsheets', /\.(xlsx|csv|tsv)$/i],
  ['data', 'Data and code', /\.(json|ya?ml|xml|log)$/i],
  ['zip', 'Archives', /\.zip$/i],
];
/** Search results, files tab: each matching file, filtered by kind. */
function FileResults({ items, c, lists, kind, setKind, hl }) {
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
function suggestItems(query, recent, people, places) {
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
function SearchSuggest({ items, onPick, pick }) {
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

/** The Threads view: followed threads, newest reply first, with All / Unread and Mark all as read. */
function ThreadList({ items, c, lists, tab, setTab, onReadAll }) {
  const where = (ch) =>
    ch.startsWith('dm-')
      ? (lists.dms.find((d) => d.id === ch)?.name ?? ch)
      : '#' + (lists.channels.find((x) => x.id === ch)?.name ?? ch);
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
        ? html`<p class="empty">
            ${tab === 'unread'
              ? 'No unread threads.'
              : 'No threads yet. Reply in a thread, or follow one from a message’s ⋯ menu.'}
          </p>`
        : html`<ol class="results thread-items">
            ${shown.map(
              (t) =>
                html`<li key=${t.root.id} class=${t.unread ? 'unread' : ''}>
                  <button type="button" class="result" onClick=${() => c.openThread(t)}>
                    <span class="result-where">${where(t.root.channel)}</span>
                    <span class="result-head">
                      <${Avatar} author=${t.root.author} agents=${c.agents} size=${20} />
                      <strong>${t.root.author.name}</strong>
                      <span class="spacer"></span>
                      ${t.unread > 0 &&
                      html`<span class=${t.mentioned ? 'count' : 'new-count'} aria-label=${t.unread + ' new replies'}
                        >${t.unread}</span
                      >`}
                    </span>
                    <span class="result-text"
                      >${t.root.deleted
                        ? '(message deleted)'
                        : t.root.text.length > 200
                          ? t.root.text.slice(0, 199) + '…'
                          : t.root.text}</span
                    >
                    <span class="thread-foot meta">
                      <span class="thread-avs">
                        ${t.root.replies.authors.map(
                          (a) => html`<${Avatar} key=${a.kind + a.id} author=${a} agents=${c.agents} size=${18} />`
                        )}
                      </span>
                      ${t.root.replies.count} ${t.root.replies.count === 1 ? 'reply' : 'replies'} · last
                      ${day(t.root.replies.lastTs)} ${time(t.root.replies.lastTs)}
                    </span>
                  </button>
                </li>`
            )}
          </ol>`}`;
}

const ICON = {
  team: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75',
  help: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3M12 17h.01',
  search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16M21 21l-4.3-4.3',
  saved: 'M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z',
};
const Icon = ({ d, size = 20 }) =>
  html`<svg
    width=${size}
    height=${size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d=${d} />
  </svg>`;

const LIVE_LABEL = { live: 'Connected', offline: 'Reconnecting', connecting: 'Connecting' };

/** The first line of a message as plain words, for one-line previews. */
function firstLine(text) {
  const line = (text ?? '').split('\n').find((l) => l.trim() && !l.trim().startsWith('```')) ?? '';
  return line
    .replace(/^\s*(#{1,6}|>|[-*]|\d+\.)\s+/, '')
    .replace(/[*_`~]/g, '')
    .trim();
}

/**
 * The pinned bar: stuck between the channel header and the messages, so it stays while you scroll.
 * It shows one pin's first line; a click jumps to it and moves on to the next pin (newest first).
 */
function PinBar({ pins, onJump, onList }) {
  const [at, setAt] = useState(0);
  if (!pins.length) return null;
  const i = at % pins.length;
  const m = pins[i];
  return html`<div class="pin-bar">
    ${pins.length > 1 &&
    html`<span class="pin-bar-ticks" aria-hidden="true">
      ${pins.slice(0, 6).map((_, k) => html`<i class=${k === Math.min(i, 5) ? 'on' : ''}></i>`)}
    </span>`}
    <button
      class="pin-bar-main"
      onClick=${() => {
        onJump(m);
        setAt(i + 1);
      }}
      title="Go to the pinned message"
    >
      <span class="pin-bar-ico" aria-hidden="true">📌</span>
      <span class="pin-bar-txt">
        <strong>Pinned message${pins.length > 1 ? ` ${i + 1} of ${pins.length}` : ''}</strong>
        <span class="pin-bar-line"
          ><b>${m.author.name}:</b> ${firstLine(m.text) || (m.files?.length ? m.files[0].name : '…')}</span
        >
      </span>
    </button>
    <button
      class="icon-btn"
      onClick=${onList}
      aria-label=${`All pinned messages (${pins.length})`}
      title="All pinned messages"
    >
      ☰
    </button>
  </div>`;
}

/** The 44px global header every signed-in page shares: brand, an optional centre (the search), help and you. */
/** Phones hide the workspace bar; this menu carries its global entries instead. */
function PhoneNav({ badges = {} }) {
  const waiting = Object.values(badges).reduce((n, count) => n + count, 0);
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useDismiss(open, ref, () => setOpen(false));
  const cur = currentPath();
  return html`<div class="g-phone" ref=${ref}>
    <button
      class="g-phone-btn"
      aria-expanded=${open}
      aria-label=${actionLabel('Menu', waiting)}
      onClick=${() => setOpen(!open)}
    >
      ☰ ${waiting > 0 && html`<${ActionDot} />`}
    </button>
    ${open &&
    html`<nav class="g-phone-menu" aria-label="Menu">
      ${[
        ['/home', 'Home'],
        ...NAV.filter(([p]) => p !== '/settings'),
        ['/support', 'Support'],
        ['/settings', 'Settings'],
      ].map(
        ([p, label]) =>
          html`<a
            key=${p}
            href=${BASE + p.slice(1)}
            aria-label=${actionLabel(label, badges[p])}
            aria-current=${cur === p || (p !== '/home' && cur.startsWith(p + '/')) ? 'page' : undefined}
            onClick=${(e) => {
              setOpen(false);
              link(p)(e);
            }}
            >${label} ${badges[p] > 0 && html`<${ActionDot} />`}</a
          >`
      )}
    </nav>`}
  </div>`;
}

/** The user's prefs (status, rail order), per user on the server; loaded once, shared by every component. */
let prefsCache = null;
let prefsLoad = null;
const prefsListeners = new Set();
const prefsChanged = () => prefsListeners.forEach((fn) => fn());
function usePrefs() {
  const [, tick] = useState(0);
  useEffect(() => {
    const fn = () => tick((n) => n + 1);
    prefsListeners.add(fn);
    prefsLoad ??= api('api/me/prefs').then((r) => {
      if (r.ok) ((prefsCache = r.json.data), prefsChanged());
    });
    return () => prefsListeners.delete(fn);
  }, []);
  return prefsCache;
}
function setPrefs(patch) {
  prefsCache = { ...(prefsCache ?? {}), ...patch };
  prefsChanged();
  refreshNotifyPrefs();
}
/** The status as it stands now (an ended DND timer is online, a cleared custom status gone), like the server. */
function liveStatus(st) {
  const now = Date.now();
  let s = st ?? { state: 'online' };
  if (s.until && s.until <= now) s = { ...s, state: 'online', until: undefined };
  if (s.clearAt && s.clearAt <= now) s = { ...s, emoji: undefined, text: undefined, clearAt: undefined };
  return s;
}

/** Keyboard shortcuts that work now (Ctrl+/ opens this list). */
const SHORTCUTS = [
  ['Ctrl K', 'Jump to a channel or DM'],
  ['Ctrl Shift F', 'Search this workspace'],
  ['Alt ↑ / ↓', 'Previous / next channel'],
  ['Alt Shift ↑ / ↓', 'Previous / next unread channel'],
  ['Ctrl /', 'Show keyboard shortcuts'],
  ['Ctrl Alt ↑ / ↓', 'Previous / next workspace'],
  ['Enter', 'Send the message'],
  ['Shift Enter', 'New line in the message'],
  ['↑ / ↓, Enter, Esc', 'Move, pick and close in the @mention list'],
  ['Esc', 'Cancel an edit, close a viewer'],
];

function ShortcutsDialog({ onClose }) {
  const box = useRef(null);
  useEffect(() => {
    box.current?.showModal?.();
  }, []);
  return html`<dialog class="shortcuts" ref=${box} onClose=${onClose} onCancel=${onClose} aria-labelledby="sc-title">
    <div class="dlg-head">
      <h2 id="sc-title">Keyboard shortcuts</h2>
      <button class="icon-btn" onClick=${onClose} aria-label="Close" title="Close">×</button>
    </div>
    <table>
      <tbody>
        ${SHORTCUTS.map(
          ([k, what]) =>
            html`<tr key=${k}>
              <td>${what}</td>
              <td>${k.split(' ').map((x) => (x === '/' ? ' / ' : html`<kbd>${x}</kbd>`))}</td>
            </tr>`
        )}
      </tbody>
    </table>
  </dialog>`;
}

/** The help button: keyboard shortcuts for everyone, the Support agent for an admin. */
function HelpMenu({ me }) {
  const [open, setOpen] = useState(false);
  const [keys, setKeys] = useState(false);
  const box = useRef(null);
  useDismiss(open, box, () => setOpen(false));
  useEffect(() => {
    const key = (e) => {
      if (e.key === '/' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        setKeys((k) => !k);
      }
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, []);
  return html`<div class="help-menu" ref=${box}>
    <button
      class="g-icon"
      aria-haspopup="menu"
      aria-expanded=${open}
      aria-label="Help"
      title="Help"
      onClick=${() => setOpen(!open)}
    >
      <${Icon} d=${ICON.help} size=${18} />
    </button>
    ${open &&
    html`<div class="pop menu-pop me-menu" role="menu">
      <div class="help-cheat" role="presentation">
        <strong>Quick basics</strong>
        <span><code>#general</code> — talk to team</span>
        <span><code>@name</code> — ask one agent</span>
        <span><code>/help</code> — list slash commands</span>
      </div>
      <button role="menuitem" onClick=${() => (setOpen(false), setKeys(true))}>Keyboard shortcuts</button>
      ${me?.role === 'admin' &&
      html`<a role="menuitem" href=${BASE + 'support'} onClick=${(e) => (setOpen(false), link('/support')(e))}
        >Ask Support to change ConclaveHub</a
      >`}
    </div>`}
    ${keys && html`<${ShortcutsDialog} onClose=${() => setKeys(false)} />`}
  </div>`;
}

/** The admin's banner for everyone, under the header; each person can close it (per device, per text). */
function AnnouncementBar() {
  const [a, setA] = useState(null);
  const [gone, setGone] = useState(() => localStorage.getItem('conclavehub-announce-closed') ?? '');
  useEffect(() => {
    api('api/announcement').then((r) => r.ok && setA(r.json.data));
  }, []);
  if (!a || gone === String(a.at)) return null;
  return html`<div class="announce" role="status">
    <span class="grow">${a.text}</span>
    <button
      class="icon-btn"
      aria-label="Close the announcement"
      title="Close"
      onClick=${() => {
        localStorage.setItem('conclavehub-announce-closed', String(a.at));
        setGone(String(a.at));
      }}
    >
      ×
    </button>
  </div>`;
}

function UsageMenu() {
  const [open, setOpen] = useState(false);
  const [usage, setUsage] = useState(null);
  const [overview, setOverview] = useState(null);
  const [busy, setBusy] = useState(false);
  const box = useRef(null);
  const lastRefreshRef = useRef(0);
  useDismiss(open, box, () => setOpen(false));
  const load = async (refresh = false) => {
    setBusy(true);
    try {
      if (refresh) {
        lastRefreshRef.current = Date.now();
        await api('api/agents/usage/refresh', { method: 'POST', body: {} });
      }
      const [uRes, oRes] = await Promise.all([api('api/agents/usage'), api('api/agents/usage/overview')]);
      if (uRes.ok) setUsage(uRes.json?.data ?? []);
      if (oRes.ok) setOverview(oRes.json?.data ?? null);
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    void load(false);
    const maybeSync = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastRefreshRef.current >= 15_000) {
        void load(true);
      }
    };
    const onUsageChanged = () => void load(false);
    const offSse = subscribe('agent:usage', onUsageChanged);
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') void load(true);
    }, 60_000);
    window.addEventListener('focus', maybeSync);
    document.addEventListener('visibilitychange', maybeSync);
    window.addEventListener('conclavehub:usage-changed', onUsageChanged);
    return () => {
      clearInterval(t);
      offSse();
      window.removeEventListener('focus', maybeSync);
      document.removeEventListener('visibilitychange', maybeSync);
      window.removeEventListener('conclavehub:usage-changed', onUsageChanged);
    };
  }, []);
  useEffect(() => {
    if (open) void load(Date.now() - lastRefreshRef.current >= 15_000);
  }, [open]);

  const subs = (usage ?? []).filter((u) => u.tier === 'subscription');
  const providers = (usage ?? []).filter((u) => u.tier !== 'subscription');
  const byId = new Map((overview?.providers ?? []).map((p) => [p.id, p]));

  const primarySubPct = (u, ov) => {
    const wins = Array.isArray(u.windows) ? u.windows : [];
    const hasGemini = wins.some((w) => w.group && /^gemini$/i.test(w.group));
    const primaryWins = hasGemini ? wins.filter((w) => w.group && /^gemini$/i.test(w.group)) : wins;
    const weeklyWin = primaryWins.find((w) => w.id === 'sevenDay' || /week/i.test(w.label || ''));
    const pct =
      typeof weeklyWin?.remainingPct === 'number'
        ? weeklyWin.remainingPct
        : typeof ov?.weekly?.remainingPct === 'number'
          ? ov.weekly.remainingPct
          : typeof u.remainingPct === 'number'
            ? u.remainingPct
            : null;
    return { pct, hasGemini };
  };

  // Combined remaining % across all Pro (subscription) and Free providers (prefers primary/Gemini weekly window).
  const combinedItems = [...subs, ...providers.filter((p) => p.tier === 'free')]
    .map((u) => {
      const { pct } = primarySubPct(u, byId.get(u.source));
      if (pct === null) return null;
      return {
        short: String(u.label || u.source).split(/[\s(]/)[0],
        pct: Math.max(0, Math.min(100, Math.round(pct))),
      };
    })
    .filter(Boolean);

  let summaryLabel = 'Usage';
  let tone = 'idle';
  let ringPct = 0;
  if (combinedItems.length > 0) {
    ringPct = Math.round(combinedItems.reduce((sum, x) => sum + x.pct, 0) / combinedItems.length);
    tone = ringPct < 15 ? 'low' : ringPct < 35 ? 'warn' : 'ok';
    summaryLabel = `${ringPct}% total (${combinedItems.map((x) => `${x.short} ${x.pct}%`).join(', ')})`;
  } else if (providers.some((p) => p.remainingPct > 0)) {
    const readyCount = providers.filter((p) => p.remainingPct > 0).length;
    summaryLabel = `${readyCount} ready`;
    tone = 'ok';
    ringPct = 100;
  } else if (subs.length > 0) {
    tone = 'warn';
  }

  const r = 8.5;
  const circ = 2 * Math.PI * r;
  const dashOffset = circ * (1 - ringPct / 100);

  return html`<div class="help-menu" ref=${box}>
    <button
      type="button"
      class=${'g-icon usage-ring-btn tone-' + tone}
      aria-haspopup="dialog"
      aria-expanded=${open}
      aria-label=${`Usage & plan limits (${summaryLabel})`}
      title=${`Usage · ${summaryLabel}`}
      onClick=${() => setOpen(!open)}
    >
      <svg class="usage-ring" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
        <circle class="usage-ring-track" cx="12" cy="12" r=${r} />
        <circle
          class="usage-ring-arc"
          cx="12"
          cy="12"
          r=${r}
          stroke-dasharray=${circ.toFixed(2)}
          stroke-dashoffset=${dashOffset.toFixed(2)}
          transform="rotate(-90 12 12)"
        />
      </svg>
    </button>
    ${open &&
    html`<div class="pop me-menu usage-pop" role="dialog" aria-label="Usage summary">
      <div class="usage-pop-head">
        <strong>Usage</strong>
        <button
          type="button"
          class=${'icon-btn usage-pop-refresh' + (busy ? ' spinning' : '')}
          disabled=${busy}
          aria-label="Refresh usage"
          title="Refresh usage"
          onClick=${() => void load(true)}
        >
          <${Icon} d="M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6" size=${15} />
        </button>
      </div>
      <div class="usage-pop-body">
        ${usage === null
          ? html`<p class="meta usage-pop-empty">Loading…</p>`
          : !usage.length
            ? html`<p class="meta usage-pop-empty">No readings yet. Click refresh to check.</p>`
            : html`${subs.length > 0 &&
              html`<div class="usage-pop-sec">
                <span class="usage-pop-kicker">Harness Subscriptions</span>
                ${subs.map((u) => {
                  const ov = byId.get(u.source);
                  const { pct: rawPct, hasGemini } = primarySubPct(u, ov);
                  const pct = rawPct === null ? null : Math.round(rawPct);
                  const wins = Array.isArray(u.windows) ? u.windows : [];
                  const primaryWins = hasGemini ? wins.filter((w) => w.group && /^gemini$/i.test(w.group)) : wins;
                  const primaryWin =
                    primaryWins.find((w) => w.id === 'sevenDay' || /week/i.test(w.label || '')) ||
                    primaryWins[0] ||
                    null;
                  const fiveHourWin = primaryWins.find((w) => w.id === 'fiveHour' || /5[\s-]*h/i.test(w.label || ''));
                  const resetTs = primaryWin?.resetsAt ?? ov?.weekly?.resetsAt ?? u.resetsAt;
                  const fmtRelReset = (ts) => {
                    if (!ts) return '';
                    const diff = ts - Date.now();
                    if (diff <= 0) return '';
                    if (diff > 60_000) {
                      const mins = Math.floor(diff / 60_000);
                      const days = Math.floor(mins / 1440);
                      const hrs = Math.floor((mins % 1440) / 60);
                      const remM = mins % 60;
                      if (days > 0) return hrs > 0 ? `${days}d ${hrs}h` : `${days}d`;
                      if (hrs > 0) return remM > 0 ? `${hrs}h ${remM}m` : `${hrs}h`;
                      return `${remM}m`;
                    }
                    return `${Math.ceil(diff / 1000)}s`;
                  };
                  const rel = resetTs ? fmtRelReset(resetTs) : ov?.weekly?.resetsIn || '';
                  const shortTag = (w) => {
                    const s = `${w?.id || ''} ${w?.label || ''}`.toLowerCase();
                    if (/seven|week|7[\s-]*d/.test(s)) return '7d';
                    if (/five|5[\s-]*h/.test(s)) return '5h';
                    if (/month/.test(s)) return '1m';
                    if (/daily|24/.test(s)) return '24h';
                    return 'lim';
                  };
                  const compactWins = [];
                  if (primaryWin && typeof primaryWin.remainingPct === 'number') compactWins.push(primaryWin);
                  if (fiveHourWin && fiveHourWin !== primaryWin && typeof fiveHourWin.remainingPct === 'number') {
                    compactWins.push(fiveHourWin);
                  }
                  const resetBadge = rel ? `↻ ${rel}` : hasGemini ? 'Gemini' : '';
                  const resetTitle = rel ? `Resets in ${rel}` : hasGemini ? 'Gemini primary quota' : u.note || '';
                  return html`<div key=${u.source} class="usage-pop-row">
                    <div class="usage-pop-row-top">
                      <span class="usage-pop-name">
                        ${String(u.label || '')
                          .replace('OpenRouter (free models)', 'OpenRouter Free')
                          .replace('OpenCode Zen (free models)', 'OpenCode Zen')}
                      </span>
                      ${resetBadge
                        ? html`<span class="mono usage-pop-reset" title=${resetTitle}>${resetBadge}</span>`
                        : pct === null && html`<span class="mono usage-pop-pct">—</span>`}
                    </div>
                    ${compactWins.length > 0
                      ? compactWins.map((w) => {
                          const wPct = Math.round(w.remainingPct);
                          return html`<div key=${w.id || w.label} class="usage-pop-win-row">
                            <span class="mono usage-pop-win-tag">${shortTag(w)}</span>
                            <${SegmentedUsageBar} pct=${wPct} segments=${segmentsForWindow(w)} compact=${true} />
                            <span class="mono usage-pop-win-pct">${wPct}%</span>
                          </div>`;
                        })
                      : pct !== null
                        ? html`<div class="usage-pop-win-row">
                            <span class="mono usage-pop-win-tag">7d</span>
                            <${SegmentedUsageBar} pct=${pct} segments=${7} compact=${true} />
                            <span class="mono usage-pop-win-pct">${pct}%</span>
                          </div>`
                        : html`<span class="meta">${u.note || 'No reading'}</span>`}
                  </div>`;
                })}
              </div>`}
              ${providers.length > 0 &&
              html`<div class="usage-pop-sec">
                <span class="usage-pop-kicker">Model Providers</span>
                ${providers.map((u) => {
                  const tag = u.tier === 'local' ? 'Local' : u.tier === 'free' ? 'Free' : 'API';
                  const benched = u.benchedUntil && u.benchedUntil > Date.now();
                  const noQuotaApi = u.tier === 'local' || u.source === 'gemini' || u.source === 'nvidia';
                  const pct = !noQuotaApi && typeof u.remainingPct === 'number' ? Math.round(u.remainingPct) : null;
                  return html`<div key=${u.source} class="usage-pop-row">
                    <div class="usage-pop-row-top">
                      <span class="usage-pop-name">
                        ${String(u.label || '')
                          .replace('OpenRouter (free models)', 'OpenRouter Free')
                          .replace('OpenCode Zen (free models)', 'OpenCode Zen')}
                      </span>
                      <span class="badge">${tag}</span>
                    </div>
                    ${pct !== null
                      ? html`<div class="usage-pop-win-row is-single">
                          <${SegmentedUsageBar} pct=${pct} segments=${0} compact=${true} />
                          <span class="mono usage-pop-win-pct">${pct}%</span>
                        </div>`
                      : html`<span class="meta"
                          >${benched
                            ? 'Benched'
                            : noQuotaApi && u.remainingPct > 0
                              ? u.tier === 'local'
                                ? 'Running'
                                : 'Ready · quota not exposed'
                              : u.note || (u.remainingPct > 0 ? 'Ready' : 'Offline')}</span
                        >`}
                  </div>`;
                })}
              </div>`}`}
      </div>
      <div class="usage-pop-foot">
        <a
          class="usage-pop-more"
          href=${BASE + 'usage'}
          onClick=${(e) => {
            setOpen(false);
            link('/usage')(e);
          }}
        >
          <${Icon} d="M4 20V10M10 20V4M16 20v-7M22 20H2" size=${15} />
          <span>More usage details</span>
          <span class="usage-pop-arrow" aria-hidden="true">→</span>
        </a>
      </div>
    </div>`}
  </div>`;
}

export function GlobalHeader({ me, shell, children }) {
  return html`<header class="g-head">
      <${PhoneNav} badges=${shell?.badges} />
      <a class="g-brand" href=${BASE + 'home'} onClick=${link('/home')}
        ><img src="conclavehub/logo.png" alt="" width="22" height="22" />Conclave<span>Hub</span></a
      >
      ${children}
      <div class="g-right">
        <${SafetyNetPill} />
        <${UsageMenu} />
        <${HelpMenu} me=${me} />
        <${MeMenu} me=${me} shell=${shell} />
      </div>
    </header>
    <${ProBanner} me=${me} />
    <${AnnouncementBar} />`;
}

const EMPTY_BADGES = Object.freeze({});

/** One source for the desktop rail, mobile menu, and links to outstanding actions. */
export function useNavBadges(user, admin) {
  const [state, setState] = useState(null);
  useEffect(() => {
    if (!user || !admin) return;
    let live = true;
    const requests = new Map();
    const update = async (key, load) => {
      const request = Symbol();
      requests.set(key, request);
      const count = await load();
      if (!live || requests.get(key) !== request || count === undefined) return;
      setState((old) => {
        const previous = old?.user === user ? old.badges : EMPTY_BADGES;
        return previous[key] === count ? old : { user, badges: { ...previous, [key]: count } };
      });
    };
    const activity = () =>
      update('/activity', async () => {
        const [a, r] = await Promise.all([api('api/approvals'), api('api/me/reminders')]);
        if (a.ok && r.ok)
          return (
            (a.json.data.approvals ?? []).filter((item) => item.kind !== 'idle').length +
            r.json.data.filter((item) => item.due <= Date.now()).length
          );
      });
    const tasks = () =>
      update('/tasks', async () => {
        const r = await api('api/tasks');
        if (r.ok) return r.json.data.filter(taskNeedsAction).length;
      });
    const skills = () =>
      update('/skills', async () => {
        const r = await api('api/agents/skills/waiting-count');
        if (r.ok) return r.json.data;
      });
    const refresh = () => {
      void activity();
      void skills();
    };
    refresh();
    void tasks();
    const timer = setInterval(refresh, 10_000);
    const off = [
      subscribe('agent:task', tasks),
      subscribe('approval:pending', activity),
      subscribe('approval:resolved', activity),
    ];
    window.addEventListener('conclavehub:skills-changed', skills);
    window.addEventListener('conclavehub:reminders-changed', activity);
    return () => {
      live = false;
      clearInterval(timer);
      off.forEach((fn) => fn());
      window.removeEventListener('conclavehub:skills-changed', skills);
      window.removeEventListener('conclavehub:reminders-changed', activity);
    };
  }, [user, admin]);
  return admin && state?.user === user ? state.badges : EMPTY_BADGES;
}

/** True when a workspace has a channel or DM with a message newer than this device's read mark. */
export function hasUnread(lastTs, marks) {
  return Object.entries(lastTs ?? {}).some(([ch, ts]) => ts > (marks[ch] ?? 0));
}

/**
 * The emergency stop at the bottom of the workspace bar: one click stops every agent (respawn loops pause,
 * reviews end, no new agent sessions); while on, the same button resumes them.
 */
function StopButton() {
  const [on, setOn] = useState(null); // null = unknown or not allowed (no admin): no button
  const [busy, setBusy] = useState(false);
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    api('api/agents/estop').then((r) => r.ok && setOn(!!r.json.data.active));
  }, []);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(t);
  }, [armed]);
  if (on === null) return null;
  const toggle = async () => {
    if (!on && !armed) return setArmed(true);
    setArmed(false);
    setBusy(true);
    const r = await api('api/agents/estop', { method: 'POST', body: { on: !on } });
    setBusy(false);
    if (r.ok) setOn(!!r.json.data.active);
  };
  // Same look as the rail's other entries (icon over a short label); red only while armed or stopped.
  return html`<button
    type="button"
    class=${'team-nav-item team-stop' + (on ? ' on' : armed ? ' armed' : '')}
    disabled=${busy}
    aria-pressed=${on}
    onClick=${toggle}
    title=${on
      ? 'Agents are stopped. Click to let them run again.'
      : armed
        ? 'Click again to stop every agent now'
        : 'Emergency stop: stop every agent'}
  >
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d=${on ? 'M8 5.5v13l10.5-6.5z' : 'M8.3 3h7.4L21 8.3v7.4L15.7 21H8.3L3 15.7V8.3zM9.5 9.5v5M14.5 9.5v5'} />
    </svg>
    <span class="team-nav-label">${on ? 'Resume' : armed ? 'Confirm?' : 'Stop'}</span>
  </button>`;
}

/**
 * The workspace bar (after Mattermost's team sidebar): one tile per workspace, the open one marked, a red
 * dot on any other with unread messages, and the emergency stop at the bottom.
 */
const RAIL_SHORT = {
  '/activity': 'Activity',
  '/assistant': 'Assist',
  '/tasks': 'Tasks',
  '/agents': 'Agents',
  '/sessions': 'Sess',
  '/skills': 'Skills',
  '/learning': 'Learn',
  '/usage': 'Usage',
  '/traces': 'Traces',
  '/computers': 'Nodes',
};

function RailLink({ p, label, d, badges, path, short }) {
  const n = badges[p] ?? 0;
  const on = path === p || path.startsWith(p + '/');
  return html`<li key=${p}>
    <a
      class=${'team-nav-item' + (on ? ' on' : '')}
      href=${BASE + p.slice(1)}
      onClick=${link(p)}
      aria-current=${on ? 'page' : undefined}
      aria-label=${actionLabel(label, n)}
      title=${label}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d=${d} /></svg>
      <span class="team-nav-label">${short || label}</span>
      ${n > 0 && html`<${ActionDot} />`}
    </a>
  </li>`;
}

// The rail's workspaces from the last answer, so a page (re)mount draws them at once instead of
// pushing the nav icons down when the request returns. sessionStorage covers a reload of the tab.
const RAIL_KEY = 'conclavehub:rail-workspaces';
let railCache = null;
function cachedRail() {
  if (railCache) return railCache;
  try {
    railCache = JSON.parse(sessionStorage.getItem(RAIL_KEY) || 'null');
  } catch {
    /* blocked storage: no cache */
  }
  return railCache;
}
function rememberRail(list) {
  railCache = list;
  try {
    // Ids and names only: an uploaded logo can be a large data URL.
    sessionStorage.setItem(RAIL_KEY, JSON.stringify(list.map(({ id, name }) => ({ id, name }))));
  } catch {
    /* blocked or full storage */
  }
}

export function TeamBar({ id, path = '', admin = true, badges = {} }) {
  useReadMarks();
  const prefs = usePrefs();
  const [list, setList] = useState(cachedRail);
  const [moreOpen, setMoreOpen] = useState(false);
  const [morePos, setMorePos] = useState({ top: 120, left: 72 });
  const moreRef = useRef(null);
  useDismiss(moreOpen, moreRef, () => setMoreOpen(false));
  const [wsOpen, setWsOpen] = useState(false);
  const [wsPos, setWsPos] = useState({ top: 48, left: 72 });
  const [wsQuery, setWsQuery] = useState('');
  const wsRef = useRef(null);
  const wsSearchRef = useRef(null);
  useDismiss(wsOpen, wsRef, () => setWsOpen(false));
  const railRef = useRef(null);
  const [railHeight, setRailHeight] = useState(() =>
    typeof window !== 'undefined' ? Math.max(320, window.innerHeight - 48) : 720
  );
  useEffect(() => {
    const el = railRef.current;
    if (!el) return;
    const measure = () => {
      if (el.clientHeight > 0) setRailHeight(el.clientHeight);
    };
    measure();
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);
  const [mentions, setMentions] = useState({}); // workspace -> mentions of me since my read marks
  const [last, setLast] = useState({}); // workspace -> { channel -> newest message ts }
  useEffect(() => {
    let live = true;
    api('api/workspaces').then((r) => {
      if (!r.ok || !live) return;
      setList(r.json.data);
      rememberRail(r.json.data);
      for (const w of r.json.data)
        api(`api/workspaces/${enc(w.id)}/channels`).then(
          (c) => c.ok && live && setLast((x) => ({ ...x, [w.id]: c.json.data.lastTs ?? {} }))
        );
    });
    // Mention counts come from the server (it holds the read marks); asked again, at most every 2 s, after
    // a message or a read anywhere.
    let timer = null;
    const counts = () => {
      clearTimeout(timer);
      timer = setTimeout(() => api('api/mentions').then((r) => r.ok && live && setMentions(r.json.data)), 2000);
    };
    api('api/mentions').then((r) => r.ok && live && setMentions(r.json.data));
    const off = subscribe('chat:message', ({ workspace, message: m }) => {
      counts();
      setLast((x) => {
        const ws = x[workspace] ?? {};
        return m.ts > (ws[m.channel] ?? 0) ? { ...x, [workspace]: { ...ws, [m.channel]: m.ts } } : x;
      });
    });
    const offRead = subscribe('chat:read', counts);
    const updateLogo = ({ detail }) =>
      setList((current) => current?.map((ws) => (ws.id === detail.id ? { ...ws, logo: detail.logo } : ws)) ?? current);
    window.addEventListener('conclavehub:workspace-logo', updateLogo);
    return () => {
      window.removeEventListener('conclavehub:workspace-logo', updateLogo);
      live = false;
      clearTimeout(timer);
      off();
      offRead();
    };
  }, []);
  // The person's own order (dragged), then the rest as the server lists them.
  const order = prefs?.teamOrder ?? [];
  const rank = (w) => (order.includes(w.id) ? order.indexOf(w.id) : order.length);
  const shown = [...(list ?? (id ? [{ id, name: id }] : []))].sort((a, b) => rank(a) - rank(b));
  const activeWs = shown.find((w) => w.id === id) || shown[0] || null;
  const otherWorkspaces = shown.filter((w) => w.id !== activeWs?.id);
  const otherMentions = otherWorkspaces.reduce((n, w) => n + (mentions[w.id] ?? 0), 0);
  const otherUnread = otherWorkspaces.some((w) => hasUnread(last[w.id], readMarks(w.id)));
  const allNav = NAV.filter(([p]) => p !== '/settings');
  const topWsHeight = shown.length <= 2 ? Math.max(1, shown.length) * 52 + 52 : 108;
  const reservedHeight = topWsHeight + (admin ? 142 : 88);
  const navSlots = Math.max(1, Math.floor((railHeight - reservedHeight) / 46));
  const primaryNav = navSlots >= allNav.length ? allNav : allNav.slice(0, Math.max(1, navSlots - 1));
  const more = navSlots >= allNav.length ? [] : allNav.slice(Math.max(1, navSlots - 1));
  const moreWaiting = more.reduce((n, [p]) => n + (badges[p] ?? 0), 0);
  const filteredWs = wsQuery.trim()
    ? shown.filter((w) => (w.name || w.id).toLowerCase().includes(wsQuery.trim().toLowerCase()))
    : shown;
  // Ctrl+Alt+↑/↓: the workspace above / below in the bar.
  const shownRef = useRef(shown);
  shownRef.current = shown;
  useEffect(() => {
    const key = (e) => {
      if (!(e.ctrlKey && e.altKey) || !['ArrowUp', 'ArrowDown'].includes(e.key)) return;
      const ws = shownRef.current;
      if (!ws.length) return;
      e.preventDefault();
      const i = ws.findIndex((w) => w.id === id);
      const next = ws[(i + (e.key === 'ArrowUp' ? -1 : 1) + ws.length) % ws.length];
      navigate(`/w/${enc(next.id)}`);
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [id]);
  const waiting =
    (badges['/activity'] ?? 0) + Object.entries(mentions).reduce((n, [w, k]) => n + (w === id ? 0 : k), 0);
  useEffect(() => {
    const base = document.title.replace(/^\(\d+\) /, '');
    document.title = waiting ? `(${waiting}) ${base}` : base;
  }, [waiting]);
  return html`<nav class="team-bar" ref=${railRef} aria-label="Workspaces">
    ${shown.length <= 2
      ? html`<ul>
            ${shown.map((w) => {
              const unread = w.id !== id && hasUnread(last[w.id], readMarks(w.id));
              const n = w.id === id ? 0 : (mentions[w.id] ?? 0);
              return html`<li key=${w.id}>
                <a
                  class=${'team-tile' + (w.id === id ? ' on' : '')}
                  href=${`${BASE}w/${enc(w.id)}`}
                  onClick=${link(`/w/${enc(w.id)}`)}
                  aria-current=${w.id === id ? 'page' : undefined}
                  aria-label=${w.name + (n ? `, ${n} mentions` : unread ? ', unread messages' : '')}
                  title=${w.name}
                >
                  <${WorkspaceLogo} ws=${w} variant="rail" />
                  ${n > 0
                    ? html`<span class="team-count" aria-hidden="true">${n > 99 ? '99+' : n}</span>`
                    : unread && html`<span class="team-dot" aria-hidden="true"></span>`}
                </a>
              </li>`;
            })}
          </ul>
          <a
            class="team-add"
            href=${BASE + 'home'}
            onClick=${link('/home')}
            title="All workspaces"
            aria-label="All workspaces"
          >
            +
          </a>`
      : html`<div class="team-ws-stack">
          ${activeWs &&
          html`<a
            class=${'team-tile' + (activeWs.id === id ? ' on' : '')}
            href=${`${BASE}w/${enc(activeWs.id)}`}
            onClick=${link(`/w/${enc(activeWs.id)}`)}
            aria-current=${activeWs.id === id ? 'page' : undefined}
            aria-label=${activeWs.name}
            title=${activeWs.name}
          >
            <${WorkspaceLogo} ws=${activeWs} variant="rail" />
          </a>`}
          <div class="team-ws-wrap" ref=${wsRef}>
            <button
              type="button"
              class=${'team-folder-btn' + (wsOpen ? ' on' : '')}
              aria-haspopup="menu"
              aria-expanded=${wsOpen}
              aria-label=${`Other workspaces (${otherWorkspaces.length})`}
              title=${`All workspaces (${shown.length})`}
              onClick=${(e) => {
                if (!wsOpen) {
                  const r = e.currentTarget.getBoundingClientRect();
                  setWsPos({ top: Math.max(8, Math.min(r.top, window.innerHeight - 380)), left: r.right + 8 });
                  setWsQuery('');
                  setTimeout(() => wsSearchRef.current?.focus(), 20);
                }
                setWsOpen(!wsOpen);
              }}
            >
              <span class="team-folder-grid" aria-hidden="true">
                ${otherWorkspaces.slice(0, 4).map((w) => html`<${WorkspaceLogo} key=${w.id} ws=${w} variant="mini" />`)}
              </span>
              ${otherMentions > 0
                ? html`<span class="team-count" aria-hidden="true">${otherMentions > 99 ? '99+' : otherMentions}</span>`
                : otherUnread && html`<span class="team-dot" aria-hidden="true"></span>`}
            </button>
            ${wsOpen &&
            html`<div
              class="pop team-ws-pop"
              role="menu"
              aria-label="Workspaces"
              style=${{ position: 'fixed', top: `${wsPos.top}px`, left: `${wsPos.left}px` }}
            >
              <div class="team-ws-head">
                <strong>Workspaces</strong>
                <span class="badge">${shown.length}</span>
              </div>
              ${shown.length > 4 &&
              html`<input
                ref=${wsSearchRef}
                type="search"
                class="team-ws-search"
                placeholder="Filter workspaces…"
                aria-label="Filter workspaces"
                value=${wsQuery}
                onInput=${(e) => setWsQuery(e.currentTarget.value)}
              />`}
              <div class="team-ws-list">
                ${filteredWs.length === 0
                  ? html`<p class="meta">No workspaces match.</p>`
                  : filteredWs.map((w) => {
                      const unread = w.id !== id && hasUnread(last[w.id], readMarks(w.id));
                      const n = w.id === id ? 0 : (mentions[w.id] ?? 0);
                      const on = w.id === id;
                      return html`<a
                        key=${w.id}
                        role="menuitem"
                        class=${'team-ws-item' + (on ? ' on' : '')}
                        href=${`${BASE}w/${enc(w.id)}`}
                        onClick=${(e) => {
                          setWsOpen(false);
                          link(`/w/${enc(w.id)}`)(e);
                        }}
                      >
                        <${WorkspaceLogo} ws=${w} variant="side" />
                        <span class="team-ws-name">${w.name}</span>
                        ${n > 0
                          ? html`<span class="badge">${n > 99 ? '99+' : n}</span>`
                          : unread
                            ? html`<span class="team-ws-unread" aria-label="Unread"></span>`
                            : on && html`<span class="meta">Active</span>`}
                      </a>`;
                    })}
              </div>
              <div class="team-ws-foot">
                <a
                  role="menuitem"
                  class="team-ws-item"
                  href=${BASE + 'home'}
                  onClick=${(e) => {
                    setWsOpen(false);
                    link('/home')(e);
                  }}
                >
                  <span class="team-ws-plus" aria-hidden="true">+</span>
                  <span>All / New workspace</span>
                </a>
              </div>
            </div>`}
          </div>
        </div>`}
    ${admin &&
    html`<ul class="team-nav" aria-label="ConclaveHub">
      ${primaryNav.map(
        ([p, label, d]) =>
          html`<${RailLink}
            key=${p}
            p=${p}
            label=${label}
            short=${RAIL_SHORT[p]}
            d=${d}
            badges=${badges}
            path=${path}
          />`
      )}
      ${more.length > 0 &&
      html`<li class="team-more-wrap" ref=${moreRef}>
        <button
          type="button"
          class=${'team-nav-item' +
          (moreOpen || more.some(([p]) => path === p || path.startsWith(p + '/')) ? ' on' : '')}
          aria-haspopup="menu"
          aria-expanded=${moreOpen}
          aria-label=${actionLabel('More tools', moreWaiting)}
          title=${actionLabel('More tools', moreWaiting)}
          onClick=${(e) => {
            if (!moreOpen) {
              const r = e.currentTarget.getBoundingClientRect();
              setMorePos({ top: Math.min(r.top, window.innerHeight - 240), left: r.right + 8 });
            }
            setMoreOpen(!moreOpen);
          }}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="5" cy="12" r="1.5" />
            <circle cx="12" cy="12" r="1.5" />
            <circle cx="19" cy="12" r="1.5" />
          </svg>
          <span class="team-nav-label">More</span>
          ${moreWaiting > 0 && html`<${ActionDot} />`}
        </button>
        ${moreOpen &&
        html`<div
          class="pop team-more-pop"
          role="menu"
          aria-label="More tools"
          style=${{ position: 'fixed', top: `${morePos.top}px`, left: `${morePos.left}px` }}
        >
          ${more.map(
            ([p, label, d]) =>
              html`<a
                key=${p}
                role="menuitem"
                aria-label=${actionLabel(label, badges[p])}
                class=${path === p || path.startsWith(p + '/') ? 'on' : ''}
                href=${BASE + p.slice(1)}
                onClick=${(e) => {
                  setMoreOpen(false);
                  link(p)(e);
                }}
              >
                <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d=${d} /></svg>
                <span>${label}</span> ${badges[p] > 0 && html`<${ActionDot} />`}
              </a>`
          )}
        </div>`}
      </li>`}
    </ul>`}
    <span class="spacer"></span>
    ${(() => {
      const s = NAV.find(([p]) => p === '/settings');
      return s
        ? html`<ul class="team-nav team-nav-bottom" aria-label="Settings">
            <${RailLink} p=${s[0]} label=${s[1]} short="Settings" d=${s[2]} badges=${badges} path=${path} />
          </ul>`
        : null;
    })()}
    ${admin && html`<${StopButton} />`}
  </nav>`;
}

const STATE_LABEL = { online: 'Online', away: 'Away', dnd: 'Do not disturb', offline: 'Offline' };
const HOUR = 3_600_000;
/** Time a status lasts: an end time from now, or the end of today. */
const ends = (k) => {
  if (k === 'today') return new Date().setHours(23, 59, 59, 0);
  if (k === 'tomorrow') return new Date(Date.now() + 86_400_000).setHours(9, 0, 0, 0);
  return k ? Date.now() + Number(k) * HOUR : undefined;
};
const DND_FOR = [
  ['0.5', '30 minutes'],
  ['1', '1 hour'],
  ['2', '2 hours'],
  ['tomorrow', 'Tomorrow 9:00'],
  ['', 'Until I turn it off'],
];
const CLEAR_AFTER = [
  ['', "Don't clear"],
  ['0.5', '30 minutes'],
  ['1', '1 hour'],
  ['4', '4 hours'],
  ['today', 'Today'],
];

/** Custom status: an emoji and a few words, cleared after a while if asked. */
function CustomStatus({ st, onSave, onDone }) {
  const [emoji, setEmoji] = useState(st.emoji ?? '💬');
  const [text, setText] = useState(st.text ?? '');
  const [after, setAfter] = useState('');
  return html`<form
    class="custom-status"
    onSubmit=${(e) => {
      e.preventDefault();
      onSave(text.trim() ? { emoji: emoji.trim() || '💬', text: text.trim(), clearAt: ends(after) } : {});
      onDone();
    }}
  >
    <div class="cs-row">
      <label class="sr-only" for="cs-emoji">Emoji</label>
      <input
        id="cs-emoji"
        class="cs-emoji"
        value=${emoji}
        maxlength="16"
        onInput=${(e) => setEmoji(e.currentTarget.value)}
      />
      <label class="sr-only" for="cs-text">Status</label>
      <input
        id="cs-text"
        placeholder="What's your status?"
        value=${text}
        maxlength="100"
        onInput=${(e) => setText(e.currentTarget.value)}
      />
    </div>
    <label class="cs-after">
      Clear after
      <select value=${after} onChange=${(e) => setAfter(e.currentTarget.value)}>
        ${CLEAR_AFTER.map(([k, l]) => html`<option key=${k} value=${k}>${l}</option>`)}
      </select>
    </label>
    <div class="cs-row">
      ${st.text &&
      html`<button type="button" class="btn small" onClick=${() => (onSave({}), onDone())}>Clear status</button>`}
      <span class="spacer"></span>
      <button type="button" class="btn small" onClick=${onDone}>Cancel</button>
      <button class="btn small primary">Set</button>
    </div>
  </form>`;
}

/**
 * The signed-in person, top right: avatar with a dot (the status while connected, else the connection),
 * and a menu: custom status, online / away / do not disturb (with a timer) / offline, sign out.
 */
function MeMenu({ me, shell }) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState(''); // '' | 'custom' | 'dnd'
  const box = useRef(null);
  useDismiss(open, box, () => (setOpen(false), setView('')));
  const prefs = usePrefs();
  const st = liveStatus(prefs?.status);
  const live = shell?.live ?? 'connecting';
  const name = shell?.profile?.displayName || me?.username;
  const dot = live === 'live' ? 'st-' + st.state : live;
  async function save(next) {
    const body = { state: st.state, ...(st.until && { until: st.until }), ...next };
    for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
    const prev = prefs?.status;
    setPrefs({ status: body });
    const r = await api('api/me/status', { method: 'PUT', body });
    if (!r.ok) setPrefs({ status: prev });
  }
  const custom = (c) => {
    const { emoji: _e, text: _t, clearAt: _c, ...rest } = st;
    return save({ ...rest, ...c, emoji: c.emoji, text: c.text, clearAt: c.clearAt });
  };
  const setState = (state, until) => {
    const { until: _u, ...rest } = st;
    save({ ...rest, state, until });
    setOpen(false);
    setView('');
  };
  return html`<div class="me" ref=${box}>
    <button
      class="me-btn"
      aria-haspopup="menu"
      aria-expanded=${open}
      aria-label=${`${name}, ${live === 'live' ? STATE_LABEL[st.state] : LIVE_LABEL[live]}`}
      title=${st.text ? `${st.emoji ?? ''} ${st.text}` : undefined}
      onClick=${() => setOpen(!open)}
    >
      ${shell?.profile
        ? html`<img src=${shell.avatarUrl} alt="" width="28" height="28" />`
        : html`<span>${(me?.username || '?').charAt(0).toUpperCase()}</span>`}
      <span class=${'me-live ' + dot} aria-hidden="true"></span>
    </button>
    ${open &&
    html`<div class="pop menu-pop me-menu" role="menu">
      <p class="me-menu-who">
        <strong>${name}</strong>
        <span>${[me?.username, me?.role === 'admin' && 'admin', LIVE_LABEL[live]].filter(Boolean).join(' · ')}</span>
      </p>
      ${view === 'custom'
        ? html`<${CustomStatus} st=${st} onSave=${custom} onDone=${() => setView('')} />`
        : view === 'dnd'
          ? html`${DND_FOR.map(
                ([k, l]) =>
                  html`<button key=${k} role="menuitem" onClick=${() => setState('dnd', ends(k))}>${l}</button>`
              )} <button role="menuitem" onClick=${() => setView('')}>‹ Back</button>`
          : html`<button role="menuitem" class="me-custom" onClick=${() => setView('custom')}>
                ${st.text ? html`${st.emoji} ${st.text}` : html`<span class="meta">💬 Set a custom status</span>`}
              </button>
              ${['online', 'away'].map(
                (k) =>
                  html`<button
                    key=${k}
                    role="menuitemradio"
                    aria-checked=${st.state === k}
                    onClick=${() => setState(k)}
                  >
                    <span class=${'st-dot st-' + k} aria-hidden="true"></span>${STATE_LABEL[k]}
                  </button>`
              )}
              <button role="menuitemradio" aria-checked=${st.state === 'dnd'} onClick=${() => setView('dnd')}>
                <span class="st-dot st-dnd" aria-hidden="true"></span>Do not disturb
                ${st.state === 'dnd' &&
                html`<span class="meta"
                  >${st.until
                    ? 'until ' +
                      new Date(st.until).toLocaleString([], {
                        weekday: 'short',
                        hour: '2-digit',
                        minute: '2-digit',
                        ...clockOpts(),
                      })
                    : ''}</span
                >`}
                <span class="meta">›</span>
              </button>
              <button role="menuitemradio" aria-checked=${st.state === 'offline'} onClick=${() => setState('offline')}>
                <span class="st-dot st-offline" aria-hidden="true"></span>Offline
              </button>
              <hr class="g-me-sep" />
              <a
                role="menuitem"
                href=${BASE + 'settings'}
                onClick=${(e) => {
                  setOpen(false);
                  setView('');
                  link('/settings')(e);
                }}
              >
                Profile & settings
              </a>
              ${me?.role === 'admin' &&
              html`<button
                role="menuitem"
                onClick=${() => {
                  setOpen(false);
                  setView('');
                  void restartConclaveHubServer();
                }}
              >
                Restart server…
              </button>`}
              <button role="menuitem" class="danger-item" onClick=${() => shell?.onLogout?.()}>Sign out</button>`}
    </div>`}
  </div>`;
}

/** A drag (or arrow-key) handle that sets one column width on the chat grid, remembered per device. */
// The range comes from the stylesheet (--lhs-min/max, --rhs-min/max), which sets Mattermost's
// limits per window width, so a drag and the layout always agree.
function Resizer({ prop, from, label, onSet }) {
  const bounds = (root) => {
    const cs = getComputedStyle(root);
    const side = from === 'left' ? 'lhs' : 'rhs';
    return [parseFloat(cs.getPropertyValue(`--${side}-min`)), parseFloat(cs.getPropertyValue(`--${side}-max`))];
  };
  const set = (root, w) => {
    const [min, max] = bounds(root);
    w = Math.round(Math.max(min, Math.min(max, w)));
    root.style.setProperty(prop, w + 'px');
    return w;
  };
  const save = (w) => {
    localStorage.setItem('conclavehub' + prop, String(w));
    onSet(w);
  };
  const width = (root) => parseFloat(getComputedStyle(root).getPropertyValue(prop)) || undefined;
  const current = (el) => {
    const panel =
      from === 'left' ? el.parentElement.querySelector('.chat-side') : el.parentElement.querySelector('.chat-thread');
    return panel ? panel.getBoundingClientRect().width : bounds(el.parentElement)[0];
  };
  return html`<div
    class=${'resizer ' + from}
    role="separator"
    aria-orientation="vertical"
    aria-label=${label}
    tabindex="0"
    title="Drag to resize"
    onPointerDown=${(e) => {
      // Stops the browser starting a native drag of a link under the handle, which cancels ours.
      e.preventDefault();
      const el = e.currentTarget;
      const root = el.parentElement;
      const r = root.getBoundingClientRect();
      el.setPointerCapture(e.pointerId);
      root.classList.add('resizing');
      let w = current(el);
      const move = (ev) => (w = set(root, from === 'left' ? ev.clientX - r.left : r.right - ev.clientX));
      const up = () => {
        el.removeEventListener('pointermove', move);
        el.removeEventListener('pointerup', up);
        el.removeEventListener('pointercancel', up);
        root.classList.remove('resizing');
        save(w);
      };
      el.addEventListener('pointermove', move);
      el.addEventListener('pointerup', up);
      el.addEventListener('pointercancel', up);
    }}
    onKeyDown=${(e) => {
      const step = { ArrowLeft: -16, ArrowRight: 16 }[e.key];
      if (!step) return;
      e.preventDefault();
      const el = e.currentTarget;
      const w0 = width(el.parentElement) ?? current(el);
      save(set(el.parentElement, w0 + (from === 'left' ? step : -step)));
    }}
  ></div>`;
}

/** A sidebar section with the clone's caret toggle and a hover "+" action. */
const SIDE_DRAG = 'application/x-conclavehub-side';

/** A sidebar section: folds (kept per user by the caller), takes dropped rows, and has a ⋯ menu. */
function Section({ label, onNew, newLabel, open = true, onToggle, drop, menu, children }) {
  const [own, setOwn] = useState(true);
  const on = onToggle ? open : own;
  const [menuOn, setMenuOn] = useState(false);
  const menuRef = useRef(null);
  useMenu(menuOn, menuRef, () => setMenuOn(false));
  return html`<section class="side-sec" ...${drop ?? {}}>
    <div class="side-sec-head">
      <h2 class="side-label">
        <button class="side-caret" aria-expanded=${on} onClick=${() => (onToggle ? onToggle() : setOwn(!own))}>
          <span class=${on ? 'chev' : 'chev shut'} aria-hidden="true">⌄</span>${label}
        </button>
      </h2>
      ${menu &&
      html`<span class="row-menu-wrap" ref=${menuRef}>
        <button
          type="button"
          class="side-new"
          aria-label=${label + ' options'}
          title=${label + ' options'}
          aria-haspopup="menu"
          aria-expanded=${menuOn}
          onClick=${() => setMenuOn(!menuOn)}
        >
          ⋯
        </button>
        ${menuOn &&
        html`<div class="pop menu-pop side-pop" role="menu" onClick=${() => setMenuOn(false)}>${menu}</div>`}
      </span>`}
      ${onNew && html`<button class="side-new" onClick=${onNew} aria-label=${newLabel} title=${newLabel}>+</button>`}
    </div>
    ${on && children}
  </section>`;
}

/** The ⋯ menu of a sidebar section: mark read (with unreads), sort, new category, and rename/delete for a category. */
function SectionMenu({ sort, onSort, onNewCategory, cat, onRename, onDelete, onMarkRead }) {
  return html`${onMarkRead &&
    html`<button type="button" role="menuitem" onClick=${onMarkRead}>Mark category as read</button>`}
    ${[
      ['manual', 'Sort: manually (drag)'],
      ['alpha', 'Sort: A–Z'],
      ['recent', 'Sort: recent activity'],
    ].map(
      ([v, l]) =>
        html`<button key=${v} type="button" role="menuitemradio" aria-checked=${sort === v} onClick=${() => onSort(v)}>
          ${sort === v ? '✓ ' : ''}${l}
        </button>`
    )}
    <button type="button" role="menuitem" onClick=${onNewCategory}>New category…</button>
    ${cat &&
    html`<button type="button" role="menuitem" onClick=${onRename}>Rename category…</button>
      <button type="button" role="menuitem" class="danger" onClick=${onDelete}>Delete category</button>`}`;
}

/** The ⋯ menu of one sidebar row. */
function RowMenu({ x, label, c, onClose }) {
  const [sub, setSub] = useState(false);
  const run = (fn) => () => (onClose(), fn());
  const cat = c.catOf(x);
  const menuRef = useRef(null);
  // The row's wrapper holds the ⋯ trigger too, so pressing it again is not an outside press.
  useMenu(
    true,
    {
      get current() {
        return menuRef.current?.parentElement;
      },
    },
    onClose
  );
  return html`<div class="pop menu-pop row-pop" role="menu" ref=${menuRef}>
    ${c.unread(x) &&
    html`<button type="button" role="menuitem" onClick=${run(() => c.markRead(x))}>Mark as read</button>`}
    <button type="button" role="menuitem" onClick=${run(() => c.toggleFav(x))}>
      ${c.isFav(x) ? 'Remove from favorites' : 'Add to favorites'}
    </button>
    <button type="button" role="menuitem" onClick=${run(() => c.toggleMute(x))}>
      ${c.isMuted(x) ? 'Unmute' : 'Mute'} ${c.isChannel(x) ? 'channel' : 'conversation'}
    </button>
    <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded=${sub} onClick=${() => setSub(!sub)}>
      Move to… ›
    </button>
    ${sub &&
    html`<div class="sub-menu" role="menu" aria-label=${'Move ' + label}>
      ${cat &&
      html`<button type="button" role="menuitem" onClick=${run(() => c.moveTo(x, c.isChannel(x) ? 'channels' : 'dms'))}>
        ${c.isChannel(x) ? 'Channels' : 'Direct messages'}
      </button>`}
      ${!c.isFav(x) &&
      html`<button type="button" role="menuitem" onClick=${run(() => c.moveTo(x, 'favorites'))}>Favorites</button>`}
      ${c.categories
        .filter((k) => k.id !== cat?.id)
        .map(
          (k) =>
            html`<button key=${k.id} type="button" role="menuitem" onClick=${run(() => c.moveTo(x, k.id))}>
              ${k.name}
            </button>`
        )}
      <button type="button" role="menuitem" onClick=${run(() => c.newCategory(x))}>New category…</button>
    </div>`}
    <button type="button" role="menuitem" onClick=${run(() => c.copyLink(x))}>Copy link</button>
    ${c.isChannel(x) &&
    html`<button type="button" role="menuitem" onClick=${run(() => c.leave(x))}>Leave channel</button>`}
    ${c.canArchive(x) &&
    html`<button type="button" role="menuitem" class="danger" onClick=${run(() => c.archive(x))}>
      Archive channel
    </button>`}
  </div>`;
}

/** Every channel of the workspace, the left and archived ones too: view, join again, unarchive. */
function BrowseChannels({ channels, left, current, onView, onJoin, onUnarchive, onClose }) {
  const [q, setQ] = useState('');
  const [archived, setArchived] = useState(false);
  const box = useRef(null);
  useEffect(() => box.current?.showModal?.(), []);
  const list = channels
    .filter((c) => !!c.archived === archived)
    .filter(
      (c) =>
        !q.trim() ||
        (c.id + ' ' + (c.name ?? '') + ' ' + (c.topic ?? '')).toLowerCase().includes(q.trim().toLowerCase())
    );
  return html`<dialog class="browse" ref=${box} onClose=${onClose} onCancel=${onClose} aria-labelledby="br-title">
    <div class="dlg-head">
      <h2 id="br-title">Browse channels</h2>
      <button class="icon-btn" onClick=${onClose} aria-label="Close" title="Close">×</button>
    </div>
    <div class="browse-tools">
      <label class="sr-only" for="br-q">Search channels</label>
      <input
        id="br-q"
        type="search"
        placeholder="Search channels"
        value=${q}
        onInput=${(e) => setQ(e.currentTarget.value)}
      />
      <button
        type="button"
        class="browse-archived"
        aria-pressed=${archived}
        title=${archived ? 'Show open channels' : 'Show archived channels'}
        onClick=${() => setArchived(!archived)}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M3 4h18v4H3zM5 8v12h14V8M10 12h4" />
        </svg>
        Archived
      </button>
    </div>
    ${list.length === 0
      ? html`<p class="empty">${archived ? 'No archived channels.' : 'No channels match.'}</p>`
      : html`<ul class="browse-list">
          ${list.map(
            (c) =>
              html`<li key=${c.id}>
                <div class="grow">
                  <strong>#${c.name ?? c.id}</strong>
                  ${left.includes(c.id) && html`<span class="tag">Left</span>`}
                  ${c.id === current && html`<span class="tag">Open</span>`}
                  <span class="meta">${c.topic || 'No topic'}</span>
                </div>
                <button type="button" class="btn small" onClick=${() => onView(c.id)}>View</button>
                ${c.archived
                  ? html`<button type="button" class="btn small" onClick=${() => onUnarchive(c.id)}>Unarchive</button>`
                  : left.includes(c.id) &&
                    html`<button type="button" class="btn small primary" onClick=${() => onJoin(c.id)}>Join</button>`}
              </li>`
          )}
        </ul>`}
  </dialog>`;
}

/** Ctrl+K: type to find a channel or DM of this workspace, arrows to move, Enter to open. */
function Switcher({ items, onPick, onClose }) {
  const [q, setQ] = useState('');
  const [i, setI] = useState(0);
  const box = useRef(null);
  useEffect(() => box.current?.showModal?.(), []);
  const t = q
    .trim()
    .toLowerCase()
    .replace(/^[#~@]/, '');
  const list = items
    .filter((x) => !t || x.label.toLowerCase().includes(t))
    .sort(
      (a, b) => (t ? a.label.toLowerCase().indexOf(t) - b.label.toLowerCase().indexOf(t) : 0) || b.recent - a.recent
    )
    .slice(0, 12);
  useEffect(() => setI(0), [t]);
  return html`<dialog class="switcher" ref=${box} onClose=${onClose} onCancel=${onClose} aria-label="Jump to">
    <label class="sr-only" for="sw-q">Jump to a channel or conversation</label>
    <input
      id="sw-q"
      type="search"
      autofocus
      placeholder="Jump to…"
      value=${q}
      role="combobox"
      aria-expanded="true"
      aria-controls="sw-list"
      aria-activedescendant=${list.length ? 'sw-' + i : undefined}
      onInput=${(e) => setQ(e.currentTarget.value)}
      onKeyDown=${(e) => {
        if (e.key === 'ArrowDown') (e.preventDefault(), setI((i + 1) % Math.max(list.length, 1)));
        else if (e.key === 'ArrowUp') (e.preventDefault(), setI((i - 1 + list.length) % Math.max(list.length, 1)));
        else if (e.key === 'Enter' && list[i]) (e.preventDefault(), onPick(list[i].id));
      }}
    />
    <ul id="sw-list" role="listbox" class="switch-list">
      ${list.map(
        (x, n) =>
          html`<li
            key=${x.id}
            id=${'sw-' + n}
            role="option"
            aria-selected=${n === i}
            class=${(n === i ? 'on' : '') + (x.unread ? ' unread' : '')}
            onPointerDown=${(e) => (e.preventDefault(), onPick(x.id))}
          >
            <span class="hash" aria-hidden="true">${x.icon}</span><span class="grow">${x.label}</span>
            ${x.mentions > 0 && html`<span class="count">${x.mentions}</span>`}
          </li>`
      )}
      ${list.length === 0 && html`<li class="meta">Nothing called “${q}”.</li>`}
    </ul>
    <p class="meta switch-hint">↑ ↓ to move · Enter to open · Esc to close</p>
  </dialog>`;
}

export function ChatPage({ id, channel, me, shell, view }) {
  useCustomEmoji(); // re-render messages and reactions once the list arrives or changes
  const { live, channels: channelRooms } = useThreadLive();
  const [ws, setWs] = useState(null);
  const [lists, setLists] = useState({ channels: [], dms: [], lastTs: {} });
  const [agents, setAgents] = useState(new Map());
  const [status, setStatus] = useState({});
  const [msgs, setMsgs] = useState({ messages: [], more: false, loaded: false });
  // Answers to `/` commands: shown in the channel to this user only, never stored (Mattermost's ephemeral posts).
  const [ephemeral, setEphemeral] = useState([]);
  const [liveTypers, setLiveTypers] = useState(() => new Map());
  // Custom slash commands (Pro): an admin's /name that calls a URL. Community Edition lists none.
  const [commands, setCommands] = useState([]);
  useEffect(() => {
    api(`api/workspaces/${enc(id)}/commands`).then((r) => r.ok && setCommands(r.json.data.commands));
  }, [id]);
  const slashList = [
    ...SLASH_HELP,
    ...commands.map((c) => ['/' + c.trigger + (c.hint ? ' ' + c.hint : ''), c.description || 'custom command']),
  ];
  const [sideState, setSide] = useState(null);
  const side = sideState?.kind === 'thread' && sideState.channel !== channel ? null : sideState;
  const [threadMsgs, setThreadMsgs] = useState([]);
  const [results, setResults] = useState(null);
  const [unread, setUnread] = useState({});
  useReadMarks();
  const reads = readMarks(id);
  useEffect(() => {
    setUnread((u) => {
      const next = { ...u };
      for (const x of Object.keys(u)) if ((reads[x] ?? 0) >= (lists.lastTs?.[x] ?? Infinity)) next[x] = 0;
      return next;
    });
  }, [JSON.stringify(reads)]);
  const [newAfter, setNewAfter] = useState(0);
  const [err, setErr] = useState('');
  const [note, setNote] = useState('');
  const [adding, setAdding] = useState(false);
  const [newCh, setNewCh] = useState('');
  const [menu, setMenu] = useState(false);
  const [meetings, setMeetings] = useState([]);
  const [query, setQuery] = useState('');
  const [find, setFind] = useState('');
  const [widths, setWidths] = useState(() => ({
    side: +localStorage.getItem('conclavehub--side-w') || 0,
    thread: +localStorage.getItem('conclavehub--thread-w') || 0,
  }));
  const searchBox = useRef(null);
  const [viewer, setViewer] = useState(-1);
  const [doc, setDoc] = useState(null);
  // A workspace path in a message (chat-format.js) opens here first; the viewer links on to the Code editor.
  useEffect(() => {
    const open = (e) => {
      const { path, line, editor } = e.detail;
      setDoc({ ws: id, wsPath: path, path, line, name: path.split('/').pop(), editor });
    };
    window.addEventListener('conclavehub:open-file', open);
    return () => window.removeEventListener('conclavehub:open-file', open);
  }, [id]);
  const [jumpTo, setJumpTo] = useState(() => new URLSearchParams(location.search).get('m'));
  const [pins, setPins] = useState([]);
  const [flash, setFlash] = useState('');
  const [alsoSend, setAlsoSend] = useState(false);
  const [newMenu, setNewMenu] = useState(false);
  const newMenuRef = useRef(null);
  useMenu(newMenu, newMenuRef, () => setNewMenu(false));
  const [taskWorker, setTaskWorker] = useState('');
  const prefs = usePrefs();
  const saved = prefs?.saved?.[id] ?? [];
  // The sidebar follows the user (C4): favorites, muted, left, categories, sort, folded sections.
  const sb = { ...SIDEBAR0, ...(prefs?.sidebar?.[id] ?? {}) };
  const favs = sb.favs;
  const putSb = (patch) => {
    const next = { ...SIDEBAR0, ...(prefsCache?.sidebar?.[id] ?? {}), ...patch };
    setPrefs({ sidebar: { ...(prefsCache?.sidebar ?? {}), [id]: next } });
    return api('api/me/sidebar', { method: 'PUT', body: { ws: id, sidebar: next } }).then(
      (r) => r.ok || toast(errorText(r, 'Could not save the sidebar.'))
    );
  };
  const toggleFav = (x) => putSb({ favs: favs.includes(x) ? favs.filter((f) => f !== x) : [...favs, x] });
  // Favorites kept per device before 2026-12-02: merged once.
  useEffect(() => {
    if (!prefs) return;
    try {
      const key = 'conclavehub-fav:' + id;
      const local = JSON.parse(localStorage.getItem(key) || '[]');
      localStorage.removeItem(key);
      const add = local.filter((x) => typeof x === 'string' && !favs.includes(x));
      if (add.length) putSb({ favs: [...favs, ...add] });
    } catch {
      /* storage blocked */
    }
  }, [!!prefs, id]);
  const [unreadsOnly, setUnreadsOnly] = useState(() => lsGet(UNREADS_KEY) === '1');
  const [rowMenu, setRowMenu] = useState(null);
  const [browse, setBrowse] = useState(false);
  const [addingAgents, setAddingAgents] = useState(false);
  const [switcher, setSwitcher] = useState(false);
  const [ask, setAsk] = useState(null); // AskText props
  const [threadTab, setThreadTab] = useState('all');
  const [notifyCh, setNotifyCh] = useState(null);
  const [searchTab, setSearchTab] = useState('messages');
  const [fileKind, setFileKind] = useState('');
  const [suggestOn, setSuggestOn] = useState(false);
  const [suggestPick, setSuggestPick] = useState(-1);
  const recentKey = 'conclavehub-recent-search:' + id;
  const recentSearches = (() => {
    try {
      return JSON.parse(localStorage.getItem(recentKey) || '[]');
    } catch {
      return [];
    }
  })();
  const [threadWide, setThreadWide] = useState(false);
  const [threadUnread, setThreadUnread] = useState(0);
  const [nameMenu, setNameMenu] = useState(false);
  const nameMenuRef = useRef(null);
  useMenu(nameMenu, nameMenuRef, () => setNameMenu(false));
  const navRef = useRef({ order: [], unread: () => false, go: () => {} });
  const follows = prefs?.follows?.[id] ?? {};
  const [editId, setEditId] = useState(null);
  const [forwarding, setForwarding] = useState(null);
  const putSaved = (list) => {
    setPrefs({ saved: { ...(prefsCache?.saved ?? {}), [id]: list } });
    return api('api/me/saved', { method: 'PUT', body: { ws: id, items: list } });
  };
  // Saved messages kept per device before 2026-12-02: merged into the user's list once, then dropped.
  useEffect(() => {
    if (!prefs) return;
    const key = 'conclavehub-saved:' + id;
    let local = [];
    try {
      local = JSON.parse(localStorage.getItem(key) || '[]');
      localStorage.removeItem(key);
    } catch {
      return;
    }
    const known = new Set(saved.map((x) => x.id));
    const add = local.filter((x) => x?.id && !known.has(x.id)).map(savedRef);
    if (add.length) putSaved([...saved, ...add].slice(0, 200));
  }, [!!prefs, id]);
  const base = `api/workspaces/${enc(id)}`;
  const chRef = useRef(channel);
  const sideRef = useRef(side);
  chRef.current = channel;
  sideRef.current = side;
  const listsRef = useRef(lists);
  listsRef.current = lists;
  const thread = side?.kind === 'thread' ? side.id : null;
  // Live Room: the thread panel watches the thread's work while it has any (closing it only stops watching).
  const threadSummary = thread ? live.get(threadKey({ workspace: id, channel, thread })) : undefined;
  const roomSummary = side?.live ? threadSummary : undefined;
  const planningMeeting = side?.planningMeeting;
  const watchingChannel = side?.kind === 'channel-live';
  const viewingLive = !!planningMeeting || !!roomSummary || watchingChannel;
  const ThreadLayout = roomSummary ? LiveRoom : PlainThread;
  const channelRoom = channelRooms.get(liveRoomId({ workspace: id, channel }));
  // Live Room phase 5: leaving the room (closing it, another thread, another channel) leaves a mini room.
  // shortcut: it lives in this page, so leaving the chat for another page drops it; lift it to the shell then.
  const [pip, setPip] = useState(null); // { channel, thread }
  const roomRef = useRef(null);
  useEffect(() => {
    if (roomSummary) {
      roomRef.current = { channel, thread };
      setPip(null);
    } else if (roomRef.current) {
      setPip(roomRef.current);
      roomRef.current = null;
    }
  }, [!!roomSummary, channel, thread]);
  const pipSummary = pip ? live.get(threadKey({ workspace: id, ...pip })) : undefined;
  const meName = me?.username ?? '';
  const amAdmin = me?.role === 'admin'; // a member in a multi-user (Pro) build only uses the chat
  const guest = !!lists.guest; // Pro: a guest only reads and posts in the channels they are added to
  const [, setGroupsLoaded] = useState(false);
  useEffect(() => {
    // User groups (Pro): @group mentions. The route is not there in Community Edition.
    api('api/groups').then((r) => {
      if (!r.ok) return;
      const g = r.json.data.groups;
      setUserGroups(
        g,
        g.filter((x) => x.mine).map((x) => x.name)
      );
      setGroupsLoaded(true);
    });
  }, []);

  const toast = (t) => {
    setNote(t);
    setTimeout(() => setNote((n) => (n === t ? '' : n)), 2200);
  };

  useEffect(() => noteOpened(id), [id]);
  /** Mentions that came while the page was closed: per unread channel, the ones after the read mark (DMs count whole). */
  const seedUnread = async (lastTs) => {
    await startReads();
    const marks = readMarks(id);
    for (const [x, ts] of Object.entries(lastTs ?? {})) {
      if (x === chRef.current || ts <= (marks[x] ?? 0)) continue;
      api(`${base}/channels/${enc(x)}/messages?limit=${UNREAD_CAP}`).then((r) => {
        if (!r.ok) return;
        const n = r.json.data.messages.filter((m) => m.ts > (marks[x] ?? 0) && mentionsMe(m, meName, x)).length;
        if (n) setUnread((u) => (x === chRef.current ? u : { ...u, [x]: Math.max(u[x] ?? 0, n) }));
      });
    }
  };
  useEffect(() => {
    // A member who is not an admin cannot list every agent: only this workspace's (names, roles, avatars).
    Promise.all([api(base), api(base + '/channels'), api(amAdmin ? 'api/agents' : base + '/agents')]).then(
      ([w, c, a]) => {
        if (!w.ok) return setErr(errorText(w, 'Workspace not found.'));
        setWs(w.json.data);
        if (c.ok) {
          setLists(c.json.data);
          seedUnread(c.json.data.lastTs);
        }
        const list = a.ok ? (Array.isArray(a.json) ? a.json : (a.json.data ?? [])) : [];
        setAgents(new Map(list.map((x) => [x.id, x])));
      }
    );
  }, [id]);

  // Agent state for the sidebar dots: no event carries it, so ask every 10 s while the page is visible.
  useEffect(() => {
    const load = () =>
      document.visibilityState === 'visible' &&
      api(`${base}/agents/status`).then((r) => r.ok && setStatus(r.json.data));
    load();
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, [id]);

  // Catch up missed messages whenever SSE recovers from an offline gap.
  useEffect(() => {
    let wasOffline = false;
    return onEventConnection((connected) => {
      if (!connected) {
        wasOffline = true;
        return;
      }
      if (!wasOffline) return;
      wasOffline = false;
      const ch = chRef.current;
      api(`${base}/channels/${enc(ch)}/messages?limit=50`).then((r) => {
        if (!r.ok || chRef.current !== ch) return;
        const incoming = r.json?.data?.messages ?? [];
        if (!incoming.length) return;
        setMsgs((cur) => {
          const seen = new Set(cur.messages.map((m) => m.id));
          const added = incoming.filter((m) => !seen.has(m.id));
          return added.length ? { ...cur, messages: [...cur.messages, ...added] } : cur;
        });
      });
    });
  }, [id]);

  const replyTo = {
    me: meName,
    agents: [...agents.values()],
    lead: ws?.lead,
    dmAgent: lists.dms.find((d) => d.id === channel)?.agentId,
  };
  const typing = pendingRepliers(msgs.messages, { ...replyTo, working: (a) => !!status[a]?.working });
  const awaiting = pendingRepliers(msgs.messages, { ...replyTo, working: () => true }).length > 0;
  // While an agent owes me a reply, ask for its state every 3 s, so "is typing…" follows closely.
  useEffect(() => {
    if (!awaiting) return;
    const t = setInterval(() => api(`${base}/agents/status`).then((r) => r.ok && setStatus(r.json.data)), 3000);
    return () => clearInterval(t);
  }, [awaiting, id]);

  useEffect(() => {
    if (!amAdmin) return; // meetings are an admin's
    const load = () => api(`${base}/meetings`).then((r) => r.ok && setMeetings(r.json.data));
    load();
    return subscribe('agent:meeting', ({ meeting }) => meeting.workspace === id && load());
  }, [id]);

  // Workspace settings, the code editor and the preview are pages of their own: close side panels on entry.
  useEffect(() => {
    if (view) setSide(null);
  }, [view]);

  useEffect(() => {
    setErr('');
    setMsgs({ messages: [], more: false, loaded: false });
    // A cross-channel jump opens its thread with the destination channel.
    setSide((s) => {
      if (s?.kind === 'thread') return s.channel === channel ? s : null;
      return ['channel-live', 'pins', 'files', 'notes', 'agent', 'info'].includes(s?.kind) ? null : s;
    });
    setUnread((u) => ({ ...u, [channel]: 0 }));
    startReads().then(() => setNewAfter(readMarks(id)[channel] ?? 0));
    let active = true;
    api(`${base}/channels/${enc(channel)}/messages?limit=50`).then((r) => {
      if (!active || chRef.current !== channel) return;
      if (r.ok) setMsgs({ ...r.json.data, loaded: true, channel });
      else setErr(errorText(r, 'Could not load messages.'));
    });
    return () => {
      active = false;
    };
  }, [id, channel]);

  // Everything on screen counts as read.
  const lastTs = msgs.messages[msgs.messages.length - 1]?.ts;
  useEffect(() => {
    if (!lastTs) return;
    markRead(id, channel, lastTs);
  }, [lastTs, channel]);

  // A linked message (?m=): load older pages until it is there, then scroll to it and flash it.
  useEffect(() => {
    // Wait for this channel's list: right after a switch `msgs` still holds the old channel's.
    if (!jumpTo || !msgs.loaded || msgs.channel !== channel) return;
    const hit = msgs.messages.find((m) => m.id === jumpTo);
    if (!hit) {
      if (msgs.more && msgs.messages.length < 500) older();
      else {
        // The link points at a message this channel no longer has: say so instead of ignoring it.
        setJumpTo(null);
        toast('That message is no longer in this channel.');
        if (location.search) history.replaceState(null, '', location.pathname);
      }
      return;
    }
    requestAnimationFrame(() => {
      document.getElementById('msg-' + jumpTo)?.scrollIntoView({ block: 'center' });
      setFlash(jumpTo);
      setTimeout(() => setFlash(''), 2000);
      setJumpTo(null);
      if (location.search) history.replaceState(null, '', location.pathname); // a reload should not jump again
    });
  }, [jumpTo, msgs]);

  useEffect(() => {
    setThreadMsgs([]);
    if (!thread) return;
    let active = true;
    api(`${base}/channels/${enc(channel)}/messages?thread=${enc(thread)}`).then((r) => {
      if (!active || chRef.current !== channel || sideRef.current?.id !== thread) return;
      if (r.ok) setThreadMsgs(r.json.data.messages);
      else setErr(errorText(r, 'Could not load the thread.'));
    });
    return () => {
      active = false;
    };
  }, [thread, channel]);
  // An open thread is read up to its newest reply (the Threads view's unread count).
  const threadLast = threadMsgs.length > 1 ? threadMsgs[threadMsgs.length - 1].ts : 0;
  useEffect(() => {
    if (thread && threadLast) readThreads({ [thread]: threadLast });
  }, [thread, threadLast]);
  useEffect(() => {
    if (side?.kind !== 'thread' && side?.kind !== 'threads') setThreadWide(false);
  }, [side?.kind]);

  useEffect(
    () =>
      subscribe('chat:typing', ({ workspace, channel: chId, thread: thId, typers }) => {
        if (workspace !== id) return;
        const k = `${chId}:${thId || ''}`;
        setLiveTypers((prev) => {
          const next = new Map(prev);
          if (typers?.length) next.set(k, typers);
          else next.delete(k);
          return next;
        });
      }),
    [id]
  );

  const sendTyping = (chId, thId, active) => {
    void api(`${base}/channels/${enc(chId)}/typing`, {
      method: 'POST',
      body: { ...(thId ? { thread: thId } : {}), active },
    });
  };

  const renderTypingBar = (chId, thId = '', extraAgentIds = []) => {
    const k = `${chId}:${thId || ''}`;
    const sseTypers = (liveTypers.get(k) ?? []).filter((t) => !(t.kind === 'human' && t.id === meName));
    const seen = new Set(sseTypers.map((t) => t.id));
    const combined = [...sseTypers];
    for (const aid of extraAgentIds) {
      if (seen.has(aid)) continue;
      seen.add(aid);
      combined.push({ id: aid, name: agents.get(aid)?.name ?? aid, kind: 'agent' });
    }
    if (!combined.length) return null;
    const label =
      combined.length === 1
        ? `${combined[0].name} is typing…`
        : combined.length === 2
          ? `${combined[0].name} and ${combined[1].name} are typing…`
          : `${combined[0].name}, ${combined[1].name}, and ${combined.length - 2} ${
              combined.length - 2 === 1 ? 'other' : 'others'
            } are typing…`;
    return html`<div class="typing-bar" aria-live="polite">
      <span class="typing-dots" aria-hidden="true"><span></span><span></span><span></span></span>
      <span>${label}</span>
    </div>`;
  };

  useEffect(
    () =>
      subscribe('chat:message', ({ workspace, message: m }) => {
        if (workspace !== id) return;
        const known = [...listsRef.current.channels, ...listsRef.current.dms].some((c) => c.id === m.channel);
        if (!known) api(base + '/channels').then((r) => r.ok && setLists(r.json.data)); // added in another tab
        // A changed message (reaction, pin, edit) comes again with the same id: replace it where it is.
        const swap = (list) => list.map((x) => (x.id === m.id ? { ...m, replies: x.replies } : x));
        if (m.channel !== chRef.current) {
          if (!m.thread) {
            setLists((l) => ({
              ...l,
              lastTs: { ...l.lastTs, [m.channel]: Math.max(l.lastTs?.[m.channel] ?? 0, m.ts) },
            }));
            if (mentionsMe(m, meName)) setUnread((u) => ({ ...u, [m.channel]: (u[m.channel] ?? 0) + 1 }));
          }
          return;
        }
        setThreadMsgs((list) =>
          list.some((x) => x.id === m.id)
            ? swap(list)
            : sideRef.current?.kind === 'thread' && sideRef.current.id === m.thread
              ? [...list, m]
              : list
        );
        if (!m.thread) {
          setMsgs((s) => ({
            ...s,
            messages: s.messages.some((x) => x.id === m.id) ? swap(s.messages) : [...s.messages, m],
          }));
          if (m.author?.kind === 'agent' && m.text && isTalkModeEnabled()) {
            void speakText(m.text, m.id);
          }
        } else
          setMsgs((s) => ({
            ...s,
            messages: s.messages.map((x) =>
              x.id !== m.thread || threadHas(x, m)
                ? x
                : {
                    ...x,
                    replies: {
                      count: (x.replies?.count ?? 0) + 1,
                      lastTs: m.ts,
                      authors: [...(x.replies?.authors ?? []).filter((a) => a.id !== m.author.id), m.author].slice(-3),
                    },
                  }
            ),
          }));
      }),
    [id]
  );
  // #agent-chat: the thread's root names its task; the reply hint names who works on it.
  const rootTask = channel === 'agent-chat' ? threadMsgs[0]?.taskId : null;
  useEffect(() => {
    setTaskWorker('');
    if (rootTask && amAdmin) api(`api/tasks/${enc(rootTask)}`).then((r) => r.ok && setTaskWorker(r.json.data.to ?? ''));
  }, [rootTask]);

  /** The last 100 messages of every channel and DM of this workspace, newest first (Threads, Files). */
  async function gather() {
    const all = [...listsRef.current.channels.map((x) => x.id), ...listsRef.current.dms.map((d) => d.id)];
    const got = await Promise.all(
      all.map((ch) =>
        api(`${base}/channels/${enc(ch)}/messages?limit=100`).then((r) => (r.ok ? r.json.data.messages : []))
      )
    );
    return got.flat().sort((a, b) => b.ts - a.ts);
  }
  async function openWide(kind) {
    setMenu(false);
    setSide({ kind });
    setResults(null);
    if (kind === 'threads') {
      const r = await api(`${base}/threads`);
      const list = r.ok ? r.json.data : [];
      setThreadUnread(list.filter((t) => t.unread > 0).length);
      return setResults(list);
    }
    setResults(await gather());
  }
  const readThreads = async (roots) => {
    if (!Object.keys(roots).length) return;
    const r = await api(`${base}/threads/read`, { method: 'PUT', body: { roots } });
    if (!r.ok) return;
    setResults((list) =>
      side?.kind === 'threads' && Array.isArray(list)
        ? list.map((t) => (roots[t.root.id] ? { ...t, unread: 0, mentioned: false } : t))
        : list
    );
    loadThreadCount();
  };
  const people = [
    ...(meName ? [{ value: meName, label: meName + ' (you)' }] : []),
    ...[...agents.values()].map((a) => ({ value: a.id, label: a.name })),
  ];
  const places = [
    ...lists.channels.map((x) => ({ value: x.id, label: '#' + (x.name ?? x.id) })),
    ...lists.dms.map((d) => ({ value: d.agentId, label: '@' + d.name + ' (DM)' })),
  ];
  function pickSuggest(x) {
    setQuery(x.apply);
    setSuggestPick(-1);
    if (x.run) search(null, x.apply);
  }
  const loadThreadCount = () =>
    api(`${base}/threads`).then((r) => r.ok && setThreadUnread(r.json.data.filter((t) => t.unread > 0).length));
  useEffect(() => {
    loadThreadCount();
    let t;
    const off = subscribe('chat:message', () => (clearTimeout(t), (t = setTimeout(loadThreadCount, 2000))));
    return () => (off(), clearTimeout(t));
  }, [id]);
  async function openScheduled() {
    setMenu(false);
    setResults(null);
    setSide({ kind: 'scheduled' });
    const r = await api(`api/me/scheduled?ws=${enc(id)}`);
    setResults(r.ok ? r.json.data : []);
  }

  function openDrafts() {
    setMenu(false);
    const pre = draftPrefix(id);
    const out = Object.entries(prefsCache?.drafts ?? {})
      .filter(([k]) => k.startsWith(pre))
      .sort((a, b) => b[1].at - a[1].at)
      .map(([k, d]) => ({ ch: k.slice(pre.length), text: d.text }));
    setResults(out);
    setSide({ kind: 'drafts' });
  }

  // A changed reply is re-sent too; it must not count as a new reply. Its ts is older than the summary's.
  const threadHas = (root, m) => (root.replies?.lastTs ?? 0) >= m.ts;

  async function older() {
    const first = msgs.messages[0];
    if (!first) return;
    const r = await api(`${base}/channels/${enc(channel)}/messages?limit=50&before=${first.ts}`);
    if (r.ok) setMsgs((s) => ({ ...s, messages: [...r.json.data.messages, ...s.messages], more: r.json.data.more }));
  }
  const post = (body) => api(`${base}/channels/${enc(channel)}/messages`, { method: 'POST', body });
  // Comments made in the preview go back where it was opened from.
  const previewPath = (t) => `/w/${enc(id)}/preview?channel=${enc(channel)}${t ? `&thread=${enc(t)}` : ''}`;
  const previewBtn = (t) =>
    html`<button
      type="button"
      class="head-tool-btn"
      title="See the app and comment on it for an agent"
      aria-label="Preview the app"
      onClick=${() => navigate(previewPath(t))}
    >
      <span class="head-tool-icon" aria-hidden="true">▶</span>
      <span class="head-tool-label">Preview</span>
    </button>`;
  async function addChannel(e) {
    e.preventDefault();
    const r = await api(base + '/channels', { method: 'POST', body: { id: newCh.trim().toLowerCase() } });
    if (!r.ok) return setErr(errorText(r, 'Could not add the channel.'));
    setLists((l) => ({ ...l, channels: r.json.data }));
    setAdding(false);
    setNewCh('');
  }
  useEffect(() => {
    const key = (e) => {
      const k = e.key.toLowerCase();
      if (k === 'k' && (e.ctrlKey || e.metaKey) && !e.shiftKey) {
        e.preventDefault();
        setSwitcher((v) => !v);
      } else if (k === 'f' && (e.ctrlKey || e.metaKey) && e.shiftKey) {
        e.preventDefault();
        searchBox.current?.focus();
      } else if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        // Alt+↑/↓: previous / next channel in the sidebar; with Shift, the previous / next unread one.
        const { order, unread, go: open, current } = navRef.current;
        const list = e.shiftKey ? order.filter((x) => x === current || unread(x)) : order;
        const i = list.indexOf(current);
        if (list.length < 2) return;
        e.preventDefault();
        const step = e.key === 'ArrowDown' ? 1 : -1;
        open(list[(i + step + list.length) % list.length]);
      }
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, []);

  async function search(e, text = query, tab = searchTab) {
    e?.preventDefault();
    const q = text.trim();
    if (!q) return;
    setSuggestOn(false);
    lsSet(recentKey, JSON.stringify([q, ...recentSearches.filter((x) => x !== q)].slice(0, 5)));
    setSide({ kind: 'search', q });
    setSearchTab(tab);
    setResults(null);
    const r = await api(`${base}/search?q=${enc(q)}${tab === 'files' ? '&files=1' : ''}`);
    setResults(r.ok ? r.json.data : []);
    if (!r.ok) setErr(errorText(r, 'Search failed.'));
  }
  async function openMentions() {
    setMenu(false);
    setSide({ kind: 'mentions' });
    setResults(null);
    const r = await api(`${base}/mentions`);
    setResults(r.ok ? r.json.data : []);
  }
  async function openPins() {
    setSide({ kind: 'pins' });
    setResults(null);
    const r = await api(`${base}/channels/${enc(channel)}/pins`);
    setResults(r.ok ? r.json.data : []);
  }

  // What every message needs, in one object.
  const threadWorkflows = new Map();
  for (const m of msgs.messages) {
    if (m.threadWorkflow?.workflow) threadWorkflows.set(m.id, m.threadWorkflow.workflow);
  }
  for (const m of threadMsgs) {
    if (m.thread && m.leadWorkflow && !m.deleted) threadWorkflows.set(m.thread, m.leadWorkflow);
  }
  for (const e of ephemeral) {
    if (e.channel === channel && e.thread && e.leadWorkflow) {
      threadWorkflows.set(e.thread, e.leadWorkflow);
    }
  }

  const c = {
    agents,
    live,
    threadWorkflows,
    wsId: id,
    me: meName,
    onThread: (tid) => setSide({ kind: 'thread', id: tid, channel }),
    onWatch: (tid) => {
      const summary = live.get(threadKey({ workspace: id, channel, thread: tid }));
      if (summary?.live || summary?.needs) setSide({ kind: 'thread', id: tid, channel, live: true });
    },
    backToRoom: (r) => {
      if (r.channel !== channel) navigate(`/w/${enc(id)}/c/${enc(r.channel)}?m=${enc(r.thread)}`);
      setJumpTo(r.thread);
      setSide({ kind: 'thread', id: r.thread, channel: r.channel, live: true });
    },
    onAgent: (aid) => setSide({ kind: 'agent', id: aid }),
    onLeadWorkflowAction: async (m, action, payload = {}) => {
      const r = await api(`${base}/channels/${enc(m.channel)}/messages/${enc(m.id)}/workflow`, {
        method: 'POST',
        body: { action, ...payload },
      });
      if (!r.ok) toast(errorText(r, 'Could not update workflow.'));
    },
    onOpenDiscussion: (ch, tid) => {
      if (ch !== channel) navigate(`/w/${enc(id)}/c/${enc(ch)}?m=${enc(tid)}`);
      setJumpTo(tid);
      setSide({ kind: 'thread', id: tid, channel: ch });
    },
    onWatchMeeting: async (ch, tid) => {
      const r = await api(`${base}/channels/${enc(ch)}/threads/${enc(tid)}/discussion`);
      if (sideRef.current !== side) return;
      if (!r.ok) return toast(errorText(r, 'Could not open the meeting.'));
      const discussion = r.json.data;
      if (!discussion || discussion.phase === 'ended') return toast('Meeting over');
      setSide({ ...side, planningMeeting: discussion });
    },
    onImage: (url) => setViewer(images.findIndex((x) => x.url === url)),
    onDoc: (m, f) => setDoc({ url: fileUrl(id, f), name: f.name, size: f.size, author: m.author, ts: m.ts }),
    react: async (m, emoji) => {
      const r = await api(`${base}/channels/${enc(m.channel)}/messages/${enc(m.id)}/reactions`, {
        method: 'POST',
        body: { emoji },
      });
      if (!r.ok) toast(errorText(r, 'Could not react.'));
    },
    patch: async (m, body) => {
      const r = await api(`${base}/channels/${enc(m.channel)}/messages/${enc(m.id)}`, { method: 'PATCH', body });
      if (!r.ok) toast(errorText(r, 'Could not change the message.'));
      else if (body.pinned !== undefined) {
        toast(body.pinned ? 'Pinned to the channel' : 'Unpinned');
        if (sideRef.current?.kind === 'pins') openPins();
      }
      return r;
    },
    linkTo: (m) => `${location.origin}${BASE}w/${enc(id)}/c/${enc(m.channel)}?m=${enc(m.thread ?? m.id)}`,
    copy: async (text, done) => {
      try {
        await navigator.clipboard.writeText(text);
        toast(done);
      } catch {
        toast('Copy failed: the browser blocked the clipboard.');
      }
    },
    save: (m) => {
      const next = saved.some((x) => x.id === m.id) ? saved.filter((x) => x.id !== m.id) : [savedRef(m), ...saved];
      putSaved(next.slice(0, 200)).then((r) => !r.ok && toast(errorText(r, 'Could not save.')));
      toast(next.length > saved.length ? 'Saved' : 'Removed from saved');
    },
    admin: me?.role === 'admin',
    editId,
    setEditId,
    following: (m) =>
      follows[m.id] ??
      ((m.author.kind === 'human' && m.author.id === meName) ||
        (m.replies?.authors ?? []).some((a) => a.kind === 'human' && a.id === meName)),
    follow: async (m) => {
      const on = !c.following(m);
      setPrefs({ follows: { ...(prefsCache?.follows ?? {}), [id]: { ...follows, [m.id]: on } } });
      const r = await api('api/me/follows', { method: 'PUT', body: { ws: id, thread: m.id, follow: on } });
      toast(
        r.ok
          ? on
            ? 'Following the thread: replies show in Activity'
            : 'Not following the thread'
          : errorText(r, 'Could not change it.')
      );
    },
    markUnread: async (m) => {
      const r = await markUnread(id, m.channel, m.ts);
      if (!r.ok) return toast(errorText(r, 'Could not mark it unread.'));
      if (m.channel === channel) setNewAfter(m.ts - 1);
      toast('Marked as unread');
    },
    remind: async (m, due) => {
      const r = await api('api/me/reminders', { method: 'POST', body: { ws: id, channel: m.channel, id: m.id, due } });
      if (r.ok) window.dispatchEvent(new Event('conclavehub:reminders-changed'));
      toast(
        r.ok
          ? `I'll remind you ${new Date(due).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit', ...clockOpts() })} (in Activity)`
          : errorText(r, 'Could not set the reminder.')
      );
    },
    forward: (m) => setForwarding(m),
    ack: async (m) => {
      const r = await api(`${base}/channels/${enc(m.channel)}/messages/${enc(m.id)}/ack`, { method: 'POST' });
      if (!r.ok) toast(errorText(r, 'Could not acknowledge it.'));
    },
    del: async (m) => {
      if (!(await uiConfirm('Delete this message? This cannot be undone.'))) return;
      const r = await api(`${base}/channels/${enc(m.channel)}/messages/${enc(m.id)}`, { method: 'DELETE' });
      if (!r.ok) toast(errorText(r, 'Could not delete it.'));
    },
    isSaved: (m) => saved.some((x) => x.id === m.id),
    jump: (m) => {
      const target = m.thread ?? m.id;
      if (m.channel === channel) setJumpTo(target);
      else {
        navigate(`/w/${enc(id)}/c/${enc(m.channel)}?m=${enc(target)}`);
        setJumpTo(target);
      }
      if (m.thread) setSide({ kind: 'thread', id: m.thread, channel: m.channel });
    },
  };

  // The image viewer steps through the images of the channel, then the open thread.
  const images = [...msgs.messages, ...threadMsgs.slice(1)].flatMap((m) =>
    (m.files ?? []).filter(isImage).map((f) => ({ url: fileUrl(id, f), name: f.name, author: m.author, ts: m.ts }))
  );

  // Re-read the channel's pins when it changes or a loaded message is pinned or unpinned.
  const pinKey = msgs.messages
    .filter((m) => m.pinned)
    .map((m) => m.id)
    .join();
  useEffect(() => {
    let live = true;
    api(`api/workspaces/${enc(id)}/channels/${enc(channel)}/pins`).then(
      (r) => live && setPins(r.ok ? r.json.data : [])
    );
    return () => (live = false);
  }, [id, channel, pinKey]);
  /** `/` commands typed in a composer. Returns a response when the text was a command (nothing is posted). */
  async function slash(text) {
    const m = text.match(/^\/([\w-]+)\s*([\s\S]*)$/);
    if (!m) return null;
    const [, cmd, rest] = m;
    const agentArg = () => {
      const a = rest.match(/^@?([\w-]+)\s+([\s\S]+)$/);
      if (!a) return null;
      const ag = [...agents.values()].find(
        (x) => x.id === a[1].toLowerCase() || x.name.toLowerCase() === a[1].toLowerCase()
      );
      return ag ? [ag, a[2].trim()] : null;
    };
    const done = (t) => {
      const ts = Date.now();
      const author = { kind: 'system', id: 'conclavehub', name: 'ConclaveHub' };
      setEphemeral((e) => [...e, { id: 'eph-' + ts, ts, channel, author, text: t, ephemeral: true }]);
      return { ok: true };
    };
    if (cmd === 'help') return done(slashList.map(([k, v]) => `**${k}** ${v}`).join('\n'));
    if (commands.some((c) => c.trigger === cmd.toLowerCase())) {
      const r = await api(`${base}/commands/run`, {
        method: 'POST',
        body: { command: cmd, text: rest, channel },
      });
      if (!r.ok) return r;
      const out = r.json.data;
      return out.inChannel || !out.text ? { ok: true } : done(`**${out.name}**: ${out.text}`);
    }
    if (cmd === 'search') {
      setQuery(rest);
      setSide({ kind: 'search', q: rest });
      setResults(null);
      const r = await api(`${base}/search?q=${enc(rest)}`);
      setResults(r.ok ? r.json.data : []);
      return { ok: true };
    }
    if (cmd === 'stop') {
      if (!(await uiConfirm('Emergency stop: stop every agent now?'))) return { ok: true };
      const r = await api('api/agents/estop', { method: 'POST', body: { on: true, reason: 'chat /stop' } });
      return r.ok ? done('Every agent is stopped. Resume from the STOP button.') : r;
    }
    if (cmd === 'goal' || cmd === 'learn') {
      const a = agentArg();
      if (!a) return done(`Write /${cmd} @agent and then the text.`);
      const r =
        cmd === 'goal'
          ? await api(`api/agents/${enc(a[0].id)}/sessions`, {
              method: 'POST',
              body: { caseName: ws.caseName, goal: a[1] },
            })
          : await api(`api/agents/${enc(a[0].id)}/learn`, { method: 'POST', body: { text: a[1] } });
      return r.ok ? done(cmd === 'goal' ? `${a[0].name} got the goal.` : `${a[0].name} is learning it.`) : r;
    }
    return done(`Unknown command /${cmd}. Type /help.`);
  }
  const send = async (body) =>
    body.text.startsWith('/') && !body.files && !body.at ? ((await slash(body.text)) ?? post(body)) : post(body);

  if (!ws)
    return html`<main class="page">
      ${err ? html`<p class="error" role="alert">${err}</p>` : html`<p class="lead">Loading…</p>`}
      <a class="btn" href=${BASE + 'home'} onClick=${link('/home')} style="align-self:flex-start">All workspaces</a>
    </main>`;

  const dm = lists.dms.find((d) => d.id === channel);
  const ch = lists.channels.find((x) => x.id === channel);
  const chName = (x) => lists.channels.find((y) => y.id === x)?.name ?? x;
  const title = dm ? dm.name : `#${chName(channel)}`;
  // A channel click leaves a full view (Threads, All files, Drafts, Scheduled, Saved), even onto the same channel.
  const go = (x) => (e) => {
    if (!(e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0))
      setSide((s) => (s && FULL_VIEWS.has(s.kind) ? null : s));
    return link(`/w/${enc(id)}/c/${enc(x)}`)(e);
  };
  channelPath = (n) => (lists.channels.some((x) => x.id === n) ? `/w/${enc(id)}/c/${enc(n)}` : null);
  const href = (x) => `${BASE}w/${enc(id)}/c/${enc(x)}`;
  const isUnread = (x) => x !== channel && (lists.lastTs?.[x] ?? 0) > (reads[x] ?? 0);
  const shown = (label) => !find || label.toLowerCase().includes(find.trim().toLowerCase());
  const muted = (x) => sb.muted.includes(x);
  const dropOn = (skey, before) => ({
    onDragOver: (e) => e.dataTransfer.types.includes(SIDE_DRAG) && e.preventDefault(),
    onDrop: (e) => {
      const x = e.dataTransfer.getData(SIDE_DRAG);
      if (!x) return;
      e.preventDefault();
      e.stopPropagation();
      moveItem(x, skey, before);
    },
  });
  const item = (x, label, extra, meta, skey) =>
    shown(label) &&
    html`<li key=${x} class=${'side-row' + (muted(x) ? ' muted' : '')} ...${dropOn(skey, x)}>
      <a
        href=${href(x)}
        draggable="true"
        onDragStart=${(e) => {
          e.dataTransfer.setData(SIDE_DRAG, x);
          e.dataTransfer.effectAllowed = 'move';
        }}
        onClick=${(e) => {
          setMenu(false);
          go(x)(e);
        }}
        aria-current=${x === channel ? 'page' : undefined}
        class=${(x === channel ? 'on' : '') + (isUnread(x) && !muted(x) ? ' unread' : '')}
      >
        ${extra}<span class="grow">${label}</span>
        ${channelRooms.get(liveRoomId({ workspace: id, channel: x }))?.needs &&
        html`<span class="action-dot" role="img" aria-label="Needs your approval"></span>`}
        ${muted(x) && html`<span class="side-meta" aria-label="muted" title="Muted">🔕</span>`}
        ${meta && html`<span class="side-meta">${meta}</span>`}
        ${unread[x] > 0 &&
        x !== channel &&
        !muted(x) &&
        html`<span class="count" aria-label=${unread[x] + (unread[x] === 1 ? ' mention' : ' mentions')}
          >${unread[x] >= UNREAD_CAP ? UNREAD_CAP + '+' : unread[x]}</span
        >`}
      </a>
      <span class="row-menu-wrap">
        <button
          type="button"
          class="row-menu-btn"
          aria-label=${'Options for ' + label}
          aria-haspopup="menu"
          aria-expanded=${rowMenu === x}
          onClick=${() => setRowMenu(rowMenu === x ? null : x)}
        >
          ⋯
        </button>
        ${rowMenu === x && html`<${RowMenu} x=${x} label=${label} c=${sideApi} onClose=${() => setRowMenu(null)} />`}
      </span>
    </li>`;
  const newIndex = newAfter ? firstNewIndex(msgs.messages, newAfter, meName) : -1;
  const dmState = dm ? statusOf(status[dm.agentId]) : null;

  const gridVars =
    (widths.side ? `--side-w:${widths.side}px;` : '') + (widths.thread ? `--thread-w:${widths.thread}px;` : '');
  const dmIcon = (d) =>
    html`<span class="av-wrap"
      ><img class="av tiny" src=${agentAvatar(agents.get(d.agentId) ?? d)} alt="" width="20" height="20" /><${StatusDot}
        state=${statusOf(status[d.agentId])}
    /></span>`;
  const hashIcon = html`<span class="hash" aria-hidden="true">#</span>`;
  const archivedIcon = html`<span class="hash" aria-hidden="true">🗄</span>`;
  const lockIcon = html`<span class="hash" title="Private channel" aria-label="Private">🔒</span>`;
  // Where each item sits: favorites, else a category of the user's, else Channels / Direct messages.
  const visibleCh = lists.channels.filter((x) => x.id === channel || (!x.archived && !sb.left.includes(x.id)));
  const catOf = (x) => sb.categories.find((k) => k.items.includes(x));
  const label = (x) => (x.startsWith('dm-') ? (lists.dms.find((d) => d.id === x)?.name ?? x) : chName(x));
  const exists = (x) => visibleCh.some((y) => y.id === x) || lists.dms.some((d) => d.id === x);
  const sortItems = (ids, manual) => {
    const by =
      sb.sort === 'alpha'
        ? (a, b) => label(a).localeCompare(label(b))
        : sb.sort === 'recent'
          ? (a, b) => (lists.lastTs?.[b] ?? 0) - (lists.lastTs?.[a] ?? 0)
          : (a, b) => {
              const [i, j] = [manual.indexOf(a), manual.indexOf(b)];
              return (i < 0 ? 1e9 : i) - (j < 0 ? 1e9 : j);
            };
    return [...ids].sort(by);
  };
  const keep = (x) => !unreadsOnly || x === channel || isUnread(x) || unread[x] > 0;
  const render = (x, skey) => {
    const d = lists.dms.find((y) => y.id === x);
    if (d) return item(d.id, d.name, dmIcon(d), agents.get(d.agentId)?.preferredCli, skey);
    const ch = lists.channels.find((y) => y.id === x);
    return item(x, ch?.name ?? x, ch?.archived ? archivedIcon : ch?.private ? lockIcon : hashIcon, null, skey);
  };
  const free = (x) => !favs.includes(x) && !catOf(x);
  const groups = [
    { key: 'favorites', label: 'Favorites', ids: favs.filter(exists), manual: favs },
    ...sb.categories.map((k) => ({ key: k.id, label: k.name, ids: k.items.filter(exists), manual: k.items, cat: k })),
    {
      key: 'channels',
      label: 'Channels',
      ids: visibleCh.map((x) => x.id).filter(free),
      manual: sb.order,
      always: true,
    },
    {
      key: 'dms',
      label: 'Direct messages',
      ids: lists.dms.map((d) => d.id).filter(free),
      manual: sb.order,
      always: true,
    },
  ].map((g) => ({ ...g, ids: sortItems(g.ids, g.manual).filter(keep) }));
  // What Alt+↑/↓ walks: the sidebar as drawn (folded sections still count).
  navRef.current = {
    order: groups.flatMap((g) => g.ids),
    unread: (x) => !muted(x) && (isUnread(x) || unread[x] > 0),
    current: channel,
    go: (x) => navigate(`/w/${enc(id)}/c/${enc(x)}`),
  };
  function moveItem(x, skey, before) {
    const strip = (list) => list.filter((y) => y !== x);
    const put = (list) => {
      const out = strip(list);
      const i = before && before !== x ? out.indexOf(before) : -1;
      i < 0 ? out.push(x) : out.splice(i, 0, x);
      return out;
    };
    const cats = sb.categories.map((k) => ({ ...k, items: k.id === skey ? put(k.items) : strip(k.items) }));
    const patch = {
      favs: skey === 'favorites' ? put(favs) : strip(favs),
      categories: cats,
      order: skey === 'channels' || skey === 'dms' ? put(sb.order) : sb.order,
    };
    if (before && sb.sort !== 'manual') patch.sort = 'manual';
    putSb(patch);
  }
  const newCategory = (x) =>
    setAsk({
      title: 'New category',
      label: 'Name',
      max: 40,
      onSave: (name) => name && addCategory(x, name),
    });
  const addCategory = (x, name) => {
    const k = { id: 'cat-' + Math.random().toString(36).slice(2, 10), name: name.trim().slice(0, 40), items: [] };
    const strip = (list) => list.filter((y) => y !== x);
    putSb({
      favs: x ? strip(favs) : favs,
      categories: [
        ...sb.categories.map((c) => ({ ...c, items: x ? strip(c.items) : c.items })),
        { ...k, items: x ? [x] : [] },
      ],
    });
  };
  const sideApi = {
    unread: (x) => isUnread(x) || unread[x] > 0,
    markRead: (x) => {
      markRead(id, x, lists.lastTs?.[x] ?? Date.now());
      setUnread((u) => ({ ...u, [x]: 0 }));
    },
    isFav: (x) => favs.includes(x),
    toggleFav,
    isMuted: muted,
    toggleMute: (x) => putSb({ muted: muted(x) ? sb.muted.filter((y) => y !== x) : [...sb.muted, x] }),
    categories: sb.categories,
    catOf,
    moveTo: (x, key) => moveItem(x, key),
    newCategory,
    copyLink: async (x) => {
      try {
        await navigator.clipboard.writeText(new URL(href(x), location.href).href);
        toast('Link copied');
      } catch {
        toast('Could not copy the link.');
      }
    },
    isChannel: (x) => !x.startsWith('dm-'),
    leave: (x) => {
      putSb({ left: [...sb.left.filter((y) => y !== x), x], favs: favs.filter((y) => y !== x) });
      toast(`You left #${x}. Find it again in Browse channels.`);
      if (x === channel) navigate(`/w/${enc(id)}/c/general`);
    },
    canArchive: (x) => amAdmin && !x.startsWith('dm-') && x !== 'general' && x !== 'agent-chat',
    archive: (x) => setArchived(x, true),
    rename: (x) => renameChannel(x),
    editTopic: (x) => editTopic(x),
  };
  async function patchChannel(x, body) {
    const r = await api(`${base}/channels/${enc(x)}`, { method: 'PATCH', body });
    if (!r.ok) return errorText(r, 'Could not change it.');
    setLists((l) => ({ ...l, channels: r.json.data }));
    return true;
  }
  const editTopic = (x) =>
    setAsk({
      title: `Topic of #${chName(x)}`,
      label: 'Topic',
      value: lists.channels.find((y) => y.id === x)?.topic ?? '',
      max: 200,
      hint: 'Markdown and links work. Leave empty to remove it.',
      onSave: (topic) => patchChannel(x, { topic }),
    });
  const renameChannel = (x) =>
    setAsk({
      title: `Rename #${chName(x)}`,
      label: 'Display name',
      value: chName(x),
      hint: `Links and ~${x} keep working. Leave empty to go back to “${x}”.`,
      onSave: (name) => patchChannel(x, { name: name === x ? '' : name }),
    });
  async function setArchived(x, on) {
    if (
      on &&
      !(await uiConfirm(
        `Archive #${x}? It becomes read-only and leaves everyone's sidebar. You can unarchive it from Browse channels.`
      ))
    )
      return;
    const r = await api(`${base}/channels/${enc(x)}`, { method: 'PATCH', body: { archived: on } });
    if (!r.ok) return toast(errorText(r, 'Could not change it.'));
    setLists((l) => ({ ...l, channels: r.json.data }));
    toast(on ? `#${x} is archived` : `#${x} is back`);
  }
  async function setReadOnly(x, on) {
    if (
      on &&
      !(await uiConfirm(
        `Make #${chName(x)} read-only? Only you can post. Agents can read it but are never woken and cannot write there.`
      ))
    )
      return;
    const r = await patchChannel(x, { readOnly: on });
    toast(r !== true ? r : on ? `#${chName(x)} is read-only` : `Agents can post in #${chName(x)} again`);
  }
  const [wsMenu, setWsMenu] = useState(false);
  const wsMenuRef = useRef(null);
  useDismiss(wsMenu, wsMenuRef, () => setWsMenu(false));
  if (view !== 'settings' && lists.channels.length > 0 && !ch && !dm)
    return html`<main class="page" aria-labelledby="missing-channel-title">
      <h1 id="missing-channel-title">Channel not found</h1>
      <p>This channel is no longer available in this workspace.</p>
      <a class="btn" href=${href('general')} onClick=${go('general')} style="align-self:flex-start">Open #general</a>
    </main>`;
  const threadControls = (mode = 'inline') =>
    html`${thread &&
    threadMsgs.length > 0 &&
    html`<${ThreadTokenBudget}
      key=${`tokens-${mode}-${thread}`}
      mode=${mode}
      workspace=${id}
      channel=${channel}
      thread=${thread}
      canEdit=${amAdmin}
    />`}`;
  const threadHeaderActions = () => html`${previewBtn(thread)}`;
  const activeThreadGoal = thread
    ? ([...threadMsgs].reverse().find((m) => !m.deleted && m.leadWorkflow)?.leadWorkflow ??
      [...ephemeral]
        .reverse()
        .find((e) => e.channel === channel && e.thread === thread && e.leadWorkflow?.stage === 'goal')?.leadWorkflow)
    : null;
  const renderThread = ({ noteTo, clearNote, onPublished, inlineControls = true } = {}) =>
    html`${inlineControls && threadControls('inline')}
      ${activeThreadGoal &&
      html`<${ThreadGoalMiniBar}
        workflow=${activeThreadGoal}
        meeting=${threadSummary}
        onWatch=${() => c.onWatch(thread)}
      />`}
      <div class="thread-stage">
        ${!inlineControls &&
        thread &&
        threadMsgs.length > 0 &&
        html`<${ThreadTokenBudget}
          key=${`tokens-corner-${thread}`}
          mode="corner"
          workspace=${id}
          channel=${channel}
          thread=${thread}
          canEdit=${amAdmin}
        />`}
        <${MessageList}
          messages=${withThreadEphemeral(threadMsgs, ephemeral, channel, thread)}
          c=${c}
          inThread=${true}
          label="Thread messages"
          rootDivider=${true}
        />
      </div>
      ${renderTypingBar(channel, thread)}
      <${Composer}
        id="compose-thread"
        key=${'t-' + thread + (noteTo ? '/note/' + noteTo : '')}
        draftKey=${draftPrefix(id) + channel + ':' + thread + (noteTo ? ':note:' + noteTo : '')}
        onTyping=${noteTo ? undefined : (active) => sendTyping(channel, thread, active)}
        onEditLast=${noteTo
          ? undefined
          : () => {
              const last = [...threadMsgs]
                .reverse()
                .find((m) => !m.deleted && m.author.kind === 'human' && m.author.id === meName);
              if (last) setEditId(last.id);
            }}
        placeholder=${noteTo
          ? 'Write a private note…'
          : channel === 'agent-chat'
            ? `Your reply goes to ${taskWorker ? (agents.get(taskWorker)?.name ?? taskWorker) : 'the worker'} as an instruction…`
            : 'Reply to thread…'}
        wsId=${id}
        agents=${agents}
        channels=${lists.channels.map((x) => x.id)}
        onSend=${async (text, files, o) => {
          if (noteTo) {
            return api(`${base}/channels/${enc('dm-' + noteTo)}/messages`, {
              method: 'POST',
              body: {
                text: `${text}\n\nAbout this thread: ${c.linkTo({ channel, id: thread })}`,
                ...(files.length ? { files } : {}),
                ...o,
              },
            });
          }
          const r = await post({ text, thread, ...(files.length ? { files } : {}), ...o });
          if (r.ok && !o.at) onPublished?.(text);
          if (r.ok && alsoSend && !dm && !o.at) {
            const root = firstLine(threadMsgs[0]?.text ?? '').slice(0, 120);
            await post({ text: `> ${threadMsgs[0]?.author.name ?? ''}: ${root}\n\n${text}` });
          }
          return r;
        }}
      >
        ${noteTo &&
        html`<p class="live-thread-note meta">
          Private note to <strong>${agents.get(noteTo)?.name ?? noteTo}</strong>
          <button class="linkish" type="button" onClick=${clearNote}>Back to thread reply</button>
        </p>`}
        ${!dm &&
        !noteTo &&
        html`<label class="also-send">
          <input type="checkbox" checked=${alsoSend} onChange=${(e) => setAlsoSend(e.currentTarget.checked)} />
          Also send to #${channel}
        </label>`}
      <//>`;
  const isFav = favs.includes(channel);
  return html`<div class="ws-shell">
    <${GlobalHeader} me=${me} shell=${shell}>
      <form class="ws-search" role="search" onSubmit=${search}>
        <label class="sr-only" for="ws-search">Search ${ws.name}</label>
        <${Icon} d=${ICON.search} size=${16} />
        <input
          id="ws-search"
          ref=${searchBox}
          type="search"
          placeholder=${`Search ${ws.name}…`}
          value=${query}
          autocomplete="off"
          role="combobox"
          aria-expanded=${suggestOn}
          aria-controls="ws-suggest"
          aria-activedescendant=${suggestOn && suggestPick >= 0 ? 'ws-sg-' + suggestPick : undefined}
          onFocus=${() => (setSuggestOn(true), setSuggestPick(-1))}
          onBlur=${() => setSuggestOn(false)}
          onInput=${(e) => (setQuery(e.currentTarget.value), setSuggestOn(true), setSuggestPick(-1))}
          onKeyDown=${(e) => {
            const list = suggestOn ? suggestItems(query, recentSearches, people, places) : [];
            if (e.key === 'Escape') return setSuggestOn(false);
            if (!list.length) return;
            if (e.key === 'ArrowDown') (e.preventDefault(), setSuggestPick((suggestPick + 1) % list.length));
            else if (e.key === 'ArrowUp')
              (e.preventDefault(), setSuggestPick((suggestPick - 1 + list.length) % list.length));
            else if (e.key === 'Enter' && suggestPick >= 0) {
              e.preventDefault();
              pickSuggest(list[suggestPick]);
            }
          }}
        />
        <kbd aria-hidden="true">Ctrl ⇧ F</kbd>
        ${suggestOn &&
        html`<${SearchSuggest}
          items=${suggestItems(query, recentSearches, people, places)}
          pick=${suggestPick}
          onPick=${pickSuggest}
        />`}
      </form>
      <button
        class=${'g-icon g-at' + (side?.kind === 'mentions' ? ' on' : '')}
        onClick=${openMentions}
        aria-label="Recent mentions"
        title="Recent mentions"
      >
        @
      </button>
      <button
        class=${'g-icon' + (side?.kind === 'saved' ? ' on' : '')}
        onClick=${() => (setMenu(false), setSide({ kind: 'saved' }))}
        aria-label="Saved messages"
        title="Saved messages"
      >
        <${Icon} d=${ICON.saved} size=${18} />
      </button>
    <//>
    <div class="ws-body">
      <${TeamBar} id=${id} admin=${amAdmin} badges=${shell?.badges} />
      <div
        class=${'chat' +
        (side && !CH_VIEWS.has(side.kind) ? ' with-thread' : '') +
        (side && (viewingLive || threadWide || FULL_VIEWS.has(side.kind)) ? ' thread-wide' : '') +
        (viewingLive ? ' with-live' : '') +
        (menu ? ' menu-open' : '')}
        style=${gridVars}
      >
        <nav class="chat-side" aria-label="Channels and direct messages">
          <div class="side-head">
            <div class="ws-menu-wrap" ref=${wsMenuRef}>
              <button
                type="button"
                class="side-ws"
                aria-haspopup="menu"
                aria-expanded=${wsMenu}
                onClick=${() => setWsMenu(!wsMenu)}
                title="Workspace menu"
              >
                <${WorkspaceLogo} ws=${ws} variant="side" />
                <strong>${ws.name}</strong><span class="side-ws-caret" aria-hidden="true">⌄</span>
              </button>
              ${wsMenu &&
              html`<div class="pop menu-pop ws-menu-pop" role="menu" aria-label="Workspace menu">
                <button
                  type="button"
                  role="menuitem"
                  onClick=${() => {
                    setWsMenu(false);
                    setAdding(true);
                  }}
                >
                  New channel
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick=${() => {
                    setWsMenu(false);
                    setBrowse(true);
                  }}
                >
                  Browse channels
                </button>
                <a
                  role="menuitem"
                  href=${BASE + 'home'}
                  onClick=${(e) => {
                    setWsMenu(false);
                    link('/home')(e);
                  }}
                >
                  All workspaces
                </a>
              </div>`}
            </div>
            <span class="side-head-btns">
              ${amAdmin &&
              html`<a
                class="icon-btn"
                href=${`${BASE}w/${enc(id)}/settings`}
                onClick=${link(`/w/${enc(id)}/settings`)}
                aria-current=${view === 'settings' ? 'page' : undefined}
                title="Workspace settings"
                aria-label="Workspace settings"
              >
                <${Icon} d=${NAV.find(([p]) => p === '/settings')[2]} size=${16} />
              </a>`}
              <span class="new-wrap" ref=${newMenuRef}>
                <button
                  class="icon-btn new-msg"
                  aria-haspopup="menu"
                  aria-expanded=${newMenu}
                  onClick=${() => setNewMenu(!newMenu)}
                  title="Browse or create channels"
                  aria-label="Browse or create channels"
                >
                  <${Icon} d=${CICON.plus} size=${16} />
                </button>
                ${newMenu &&
                html`<div class="pop menu-pop new-pop" role="menu">
                  <button
                    type="button"
                    role="menuitem"
                    onClick=${() => {
                      setNewMenu(false);
                      setAdding(true);
                    }}
                  >
                    New channel
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick=${() => {
                      setNewMenu(false);
                      setBrowse(true);
                    }}
                  >
                    Browse channels
                  </button>
                  ${lists.dms.map(
                    (d) =>
                      html`<a
                        key=${d.id}
                        role="menuitem"
                        href=${href(d.id)}
                        onClick=${(e) => {
                          setNewMenu(false);
                          go(d.id)(e);
                        }}
                        >Message ${d.name}</a
                      >`
                  )}
                </div>`}
              </span>
            </span>
          </div>
          <div class="side-find">
            <label class="sr-only" for="side-find">Find a channel or agent</label>
            <input
              id="side-find"
              type="search"
              placeholder="Filter channels or DMs"
              value=${find}
              onInput=${(e) => setFind(e.currentTarget.value)}
            />
            <button
              type="button"
              class=${'unreads-btn' + (unreadsOnly ? ' on' : '')}
              aria-pressed=${unreadsOnly}
              title="Show only unread channels"
              onClick=${() => (lsSet(UNREADS_KEY, unreadsOnly ? '0' : '1'), setUnreadsOnly(!unreadsOnly))}
            >
              Unreads
            </button>
          </div>
          <ul class="side-list side-quick" aria-label="Quick links">
            ${[
              ['threads', 'Threads', () => openWide('threads')],
              ['wsfiles', 'All files', () => openWide('wsfiles')],
              ['code', 'Code editor', () => (setMenu(false), navigate(`/w/${enc(id)}/code`))],
              ['preview', 'Preview', () => (setMenu(false), navigate(previewPath()))],
              ['drafts', 'Drafts', openDrafts],
              ['scheduled', 'Scheduled', openScheduled],
              ['saved', 'Saved', () => (setMenu(false), setSide({ kind: 'saved' }))],
            ].map(
              ([k, label, fn]) =>
                html`<li key=${k}>
                  <button
                    type="button"
                    class=${'side-btn side-link' + (side?.kind === k || k === view ? ' on' : '')}
                    onClick=${() => {
                      // The editor and settings are pages: leave them for the channel before opening a panel.
                      if (view && k !== 'code' && k !== 'preview') navigate(`/w/${enc(id)}/c/${enc(channel)}`);
                      fn();
                    }}
                  >
                    <span class="grow">${label}</span>
                    ${k === 'saved' && saved.length > 0 && html`<span class="side-meta">${saved.length}</span>`}
                    ${k === 'threads' &&
                    threadUnread > 0 &&
                    html`<span class="new-count" aria-label=${threadUnread + ' threads with new replies'}
                      >${threadUnread}</span
                    >`}
                  </button>
                </li>`
            )}
          </ul>
          ${groups.map(
            (g) =>
              (g.always || g.ids.length > 0 || (g.cat && !unreadsOnly)) &&
              (!unreadsOnly || g.ids.length > 0) &&
              html`<${Section}
                key=${g.key}
                label=${g.label}
                open=${!sb.collapsed.includes(g.key)}
                onToggle=${() =>
                  putSb({
                    collapsed: sb.collapsed.includes(g.key)
                      ? sb.collapsed.filter((k) => k !== g.key)
                      : [...sb.collapsed, g.key],
                  })}
                drop=${dropOn(g.key)}
                menu=${html`<${SectionMenu}
                  sort=${sb.sort}
                  onMarkRead=${g.ids.some(sideApi.unread)
                    ? () => g.ids.filter(sideApi.unread).forEach(sideApi.markRead)
                    : undefined}
                  onSort=${(v) => putSb({ sort: v })}
                  onNewCategory=${() => newCategory()}
                  cat=${g.cat}
                  onRename=${() =>
                    setAsk({
                      title: 'Rename category',
                      label: 'Name',
                      value: g.cat.name,
                      max: 40,
                      onSave: (name) =>
                        name &&
                        putSb({ categories: sb.categories.map((k) => (k.id === g.cat.id ? { ...k, name } : k)) }),
                    })}
                  onDelete=${() => putSb({ categories: sb.categories.filter((k) => k.id !== g.cat.id) })}
                />`}
                newLabel=${g.key === 'channels' && !guest ? 'Add channel' : undefined}
                onNew=${g.key === 'channels' && !guest ? () => setAdding(true) : undefined}
              >
                <ul class="side-list">
                  ${g.ids.map((x) => render(x, g.key))}
                  ${g.ids.length === 0 && g.cat && html`<li class="side-empty meta">Drag channels here</li>`}
                </ul>
                ${g.key === 'channels' &&
                !unreadsOnly &&
                html`${guest
                    ? null
                    : adding
                      ? html`<form class="side-add" onSubmit=${addChannel}>
                          <label class="sr-only" for="new-ch">New channel name</label>
                          <input
                            id="new-ch"
                            value=${newCh}
                            placeholder="design"
                            pattern="[a-z0-9][a-z0-9\\-]{0,39}"
                            title="Lowercase letters, digits and dashes"
                            onInput=${(e) => setNewCh(e.currentTarget.value)}
                            required
                          />
                          <button class="btn">Add</button>
                        </form>`
                      : html`<button class="side-btn" onClick=${() => setAdding(true)}>
                          <span class="hash" aria-hidden="true">+</span>Add channel
                        </button>`}
                  <button class="side-btn" onClick=${() => setBrowse(true)}>
                    <span class="hash" aria-hidden="true">⌕</span>Browse channels
                  </button>`}
                ${g.key === 'dms' &&
                amAdmin &&
                !unreadsOnly &&
                html`<button class="side-btn side-add-agent" onClick=${() => setAddingAgents(true)}>
                  <span class="side-add-av" aria-hidden="true">+</span>Add agents
                </button>`}
              <//>`
          )}
          ${amAdmin &&
          meetings.length > 0 &&
          !unreadsOnly &&
          html`<${Section} label="Meetings">
            <ul class="side-list">
              ${me?.role === 'admin' &&
              shown('Demo meeting') &&
              html`<li>
                <a href=${`${BASE}w/${enc(id)}/m/demo`} onClick=${link(`/w/${enc(id)}/m/demo`)}>
                  <span class="hash" aria-hidden="true">◷</span><span class="grow">Demo meeting</span>
                </a>
              </li>`}
              ${meetings
                .filter((mt) => shown(mt.topic))
                .slice(0, 8)
                .map(
                  (mt) =>
                    html`<li key=${mt.id}>
                      <a href=${`${BASE}w/${enc(id)}/m/${enc(mt.id)}`} onClick=${link(`/w/${enc(id)}/m/${enc(mt.id)}`)}>
                        ${['running', 'closing'].includes(mt.state)
                          ? html`<span class="live-dot" aria-label="live">●</span>`
                          : html`<span class="hash" aria-hidden="true">◷</span>`}
                        <span class="grow">${mt.topic}</span>
                        ${mt.state === 'paused' && html`<span class="meta">paused</span>`}
                      </a>
                    </li>`
                )}
            </ul>
          <//>`}
        </nav>
        ${menu &&
        html`<button
          type="button"
          class="drawer-scrim"
          aria-label="Close channels"
          onClick=${() => setMenu(false)}
        ></button>`}
        <${Resizer}
          prop="--side-w"
          from="left"
          label="Resize the sidebar"
          onSet=${(w) => setWidths((x) => ({ ...x, side: w }))}
        />

        ${view === 'settings'
          ? html`<div class="chat-main ws-settings-main">
              <${WorkspacePage}
                key=${id}
                id=${id}
                onLogoChange=${(logo) => setWs((current) => (current?.id === id ? { ...current, logo } : current))}
              />
            </div>`
          : view === 'preview'
            ? html`<main class="chat-main ws-preview-main" aria-label="Preview">
                ${ws &&
                html`<${PreviewPage}
                  key=${id + location.search}
                  ws=${ws}
                  ...${Object.fromEntries(
                    ['file', 'channel', 'thread'].map((k) => [k, new URLSearchParams(location.search).get(k) ?? ''])
                  )}
                />`}
              </main>`
            : view === 'code'
              ? html`<main class="chat-main ws-code-main" aria-label="Code editor">
                  ${ws &&
                  html`<${WorkspaceCodeEditor}
                    key=${id}
                    ws=${ws}
                    renderMarkdown=${(text) =>
                      html`<div class="msg-text md">
                        <${Blocks} blocks=${mdBlocks(stripHtmlComments(text))} agents=${agents} />
                      </div>`}
                  />`}
                </main>`
              : html`<main class="chat-main" aria-labelledby="ch-title">
                  <header class="chat-head">
                    <button class="btn menu-btn" aria-expanded=${menu} onClick=${() => setMenu(!menu)}>Channels</button>
                    <span class="row-menu-wrap" ref=${nameMenuRef}>
                      <h1 id="ch-title">
                        <button
                          type="button"
                          class="ch-name-btn"
                          aria-haspopup="menu"
                          aria-expanded=${nameMenu}
                          onClick=${() => setNameMenu(!nameMenu)}
                        >
                          ${title} <span aria-hidden="true">⌄</span>
                        </button>
                      </h1>
                      ${nameMenu &&
                      html`<div class="pop menu-pop name-pop" role="menu" onClick=${() => setNameMenu(false)}>
                        <button
                          type="button"
                          role="menuitem"
                          onClick=${() => (dm ? setSide({ kind: 'agent', id: dm.agentId }) : setSide({ kind: 'info' }))}
                        >
                          ${dm ? `About ${dm.name}` : 'View info'}
                        </button>
                        ${ch &&
                        !ch.archived &&
                        !guest &&
                        html`<button type="button" role="menuitem" onClick=${() => renameChannel(channel)}>
                            Rename channel…
                          </button>
                          <button type="button" role="menuitem" onClick=${() => editTopic(channel)}>Edit topic…</button>
                          ${sideApi.canArchive(channel) &&
                          html`<button
                            type="button"
                            role="menuitem"
                            onClick=${() => setReadOnly(channel, !ch.readOnly)}
                          >
                            ${ch.readOnly ? 'Let agents post here' : 'Make read-only…'}
                          </button>`}`}
                        <button
                          type="button"
                          role="menuitem"
                          onClick=${() => (setNameMenu(false), setNotifyCh(channel))}
                        >
                          Notification preferences…
                        </button>
                        <button type="button" role="menuitem" onClick=${() => sideApi.toggleMute(channel)}>
                          ${muted(channel) ? 'Unmute' : 'Mute'} ${dm ? 'conversation' : 'channel'}
                        </button>
                        <button type="button" role="menuitem" onClick=${() => toggleFav(channel)}>
                          ${isFav ? 'Remove from favorites' : 'Add to favorites'}
                        </button>
                        <button type="button" role="menuitem" onClick=${() => sideApi.copyLink(channel)}>
                          Copy link
                        </button>
                        ${ch &&
                        !ch.archived &&
                        html`<button type="button" role="menuitem" onClick=${() => sideApi.leave(channel)}>
                          Leave channel
                        </button>`}
                        ${ch &&
                        (ch.archived
                          ? html`<button type="button" role="menuitem" onClick=${() => setArchived(channel, false)}>
                              Unarchive channel
                            </button>`
                          : sideApi.canArchive(channel) &&
                            html`<button
                              type="button"
                              role="menuitem"
                              class="danger"
                              onClick=${() => setArchived(channel, true)}
                            >
                              Archive channel
                            </button>`)}
                      </div>`}
                    </span>
                    ${ch?.archived && html`<span class="tag">Archived</span>`}
                    ${ch?.readOnly &&
                    !ch.archived &&
                    html`<span class="tag" title="Only you post here. Agents read it but never answer."
                      >Read-only</span
                    >`}
                    <button
                      class=${'fav-btn' + (isFav ? ' on' : '')}
                      aria-pressed=${isFav}
                      onClick=${() => toggleFav(channel)}
                      title=${isFav ? 'Remove from favorites' : 'Add to favorites'}
                      aria-label=${isFav ? 'Remove from favorites' : 'Add to favorites'}
                    >
                      ${isFav ? '★' : '☆'}
                    </button>
                    <span class="meta">
                      ${dm
                        ? html`<${StatusDot} state=${dmState} /> ${STATUS_LABEL[dmState]}`
                        : ch?.topic
                          ? html`<span class="ch-topic">${inline(ch.topic, agents, meName)}</span>`
                          : ch &&
                            !ch.archived &&
                            !guest &&
                            html`<button type="button" class="linkish small" onClick=${() => editTopic(channel)}>
                              Add a topic
                            </button>`}
                    </span>
                    <span class="spacer"></span>
                    ${!dm && !guest && previewBtn()}
                    ${!dm &&
                    (() => {
                      const canWatch = Boolean(channelRoom?.live || channelRoom?.needs);
                      const cls = 'head-tool-btn' + (channelRoom?.needs ? ' is-warn' : canWatch ? ' is-live' : '');
                      return html`<button
                        type="button"
                        class=${cls}
                        disabled=${!canWatch}
                        title=${canWatch ? 'Watch live meeting in this channel' : 'Nothing active in this channel'}
                        aria-label=${channelRoom?.needs ? 'Watch meeting, needs your approval' : 'Watch meeting'}
                        onClick=${() => canWatch && setSide({ kind: 'channel-live' })}
                      >
                        <span class="head-tool-icon" aria-hidden="true">
                          <svg
                            width="16"
                            height="16"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                          >
                            <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
                            <circle cx="12" cy="12" r="3" />
                          </svg>
                        </span>
                        <span class="head-tool-label">Watch meeting</span>
                        ${(channelRoom?.needs || canWatch) &&
                        html`<span class="head-tool-dot" aria-hidden="true"></span>`}
                      </button>`;
                    })()}
                    ${!dm &&
                    amAdmin &&
                    html`<a
                      class="head-count"
                      href=${`${BASE}w/${enc(id)}/settings`}
                      onClick=${link(`/w/${enc(id)}/settings`)}
                      title="Team"
                      aria-label=${`${ws.agents.length} agents in this workspace`}
                      ><${Icon} d=${ICON.team} size=${16} />${ws.agents.length}</a
                    >`}
                    ${dm &&
                    html`<button class="btn small" onClick=${() => setSide({ kind: 'agent', id: dm.agentId })}>
                      About ${dm.name}
                    </button>`}
                  </header>
                  <div class="ch-tabs" role="toolbar" aria-label="Channel views">
                    ${[
                      ['', 'Messages', () => setSide(null)],
                      ['files', 'Files', () => setSide({ kind: 'files' })],
                      ['pins', `Pins${pins.length ? ` (${pins.length})` : ''}`, openPins],
                      ...(dm ? [] : [['notes', 'Meeting notes', () => setSide({ kind: 'notes' })]]),
                    ].map(
                      ([k, label, fn]) =>
                        html`<button
                          key=${k}
                          type="button"
                          class=${(side?.kind ?? '') === k || (!k && !['files', 'pins', 'notes'].includes(side?.kind))
                            ? 'on'
                            : ''}
                          aria-pressed=${(side?.kind ?? '') === k}
                          onClick=${fn}
                        >
                          ${label}
                        </button>`
                    )}
                  </div>
                  ${!dm &&
                  meetings
                    .filter((mt) => mt.channel === channel && ['running', 'paused'].includes(mt.state))
                    .slice(0, 1)
                    .map(
                      (mt) =>
                        html`<div class="live-banner" key=${mt.id}>
                          <span class=${'live-banner-dot ' + mt.state} aria-hidden="true"></span>
                          <span class="grow"
                            ><strong>${mt.topic}</strong> · ${mt.state === 'paused' ? 'paused' : 'live'} ·
                            ${mt.participants.length} agents in the room</span
                          >
                          <a
                            class="btn small primary"
                            href=${`${BASE}w/${enc(id)}/m/${enc(mt.id)}`}
                            onClick=${link(`/w/${enc(id)}/m/${enc(mt.id)}`)}
                            >Join</a
                          >
                        </div>`
                    )}
                  <${DecisionGatesBanner} workspaceId=${id} compact=${true} />
                  ${CH_VIEWS.has(side?.kind)
                    ? html`<div
                        class="ch-view"
                        role="region"
                        aria-label=${side.kind === 'pins'
                          ? 'Pinned messages'
                          : side.kind === 'files'
                            ? 'Files and links'
                            : 'Meeting notes'}
                      >
                        ${side.kind === 'pins' &&
                        html`<${ResultList}
                          items=${results}
                          c=${c}
                          lists=${lists}
                          empty="Nothing pinned yet. Use a message's ⋯ menu to pin it."
                        />`}
                        ${side.kind === 'files' &&
                        html`<${FileLinks}
                          items=${[...msgs.messages].reverse()}
                          c=${c}
                          lists=${lists}
                          channel=${channel}
                          empty="No files or links in this channel yet."
                        />`}
                        ${side.kind === 'notes' &&
                        html`<${MeetingNotes}
                          meetings=${meetings.filter(
                            (mt) =>
                              mt.channel === channel && mt.state === 'ended' && (mt.summary || mt.decisions?.length)
                          )}
                          wsId=${id}
                        />`}
                      </div>`
                    : html`<${PinBar} key=${channel} pins=${pins} onJump=${c.jump} onList=${openPins} />`}
                  ${err &&
                  html`<div class="error chat-err" role="alert">
                    <span>${err}</span>
                    <button type="button" class="icon-btn" aria-label="Dismiss error" onClick=${() => setErr('')}>
                      ×
                    </button>
                  </div>`}
                  ${!CH_VIEWS.has(side?.kind) &&
                  html`${!msgs.loaded && !err
                    ? html`<p class="hint chat-loading">Loading messages…</p>`
                    : msgs.loaded && msgs.messages.length === 0
                      ? html`<div class="ch-intro">
                          <h2>${dm ? dm.name : `Beginning of ${title}`}</h2>
                          <p>
                            ${dm
                              ? `This is your direct message with ${dm.name}. Anything you write here goes to them.`
                              : channel === 'agent-chat'
                                ? 'Work agents hand to each other shows up here, one thread per task.'
                                : ch?.readOnly
                                  ? 'Only you post here. Agents can read it but never answer or write.'
                                  : `Write here to talk to the team. ${ws.lead ? 'Messages without a mention go to the lead; ' : ''}@mention an agent to ask them directly.`}
                          </p>
                          ${!dm &&
                          !ch?.archived &&
                          html`<div class="row-btns start">
                            ${amAdmin &&
                            html`<a
                              class="btn small"
                              href=${`${BASE}w/${enc(id)}/settings`}
                              onClick=${link(`/w/${enc(id)}/settings`)}
                              >Add agents</a
                            >`}
                            ${!guest &&
                            html`<button type="button" class="btn small" onClick=${() => editTopic(channel)}>
                              ${ch?.topic ? 'Edit topic' : 'Set a topic'}
                            </button>`}
                          </div>`}
                          ${!dm &&
                          !ch?.archived &&
                          !ch?.readOnly &&
                          channel !== 'agent-chat' &&
                          ws.agents.length > 0 &&
                          html`<div class="starter-prompts" aria-label="Suggested prompts">
                            ${[
                              'Summarize this workspace and recent files',
                              'List open tasks and suggest next steps',
                              'Run a quick status check with the team',
                            ].map(
                              (prompt) =>
                                html`<button
                                  key=${prompt}
                                  type="button"
                                  class="starter-chip"
                                  onClick=${() => send({ text: prompt })}
                                >
                                  ${prompt}
                                </button>`
                            )}
                          </div>`}
                          ${dm &&
                          html`<button
                            type="button"
                            class="btn small"
                            onClick=${() => setSide({ kind: 'agent', id: dm.agentId })}
                          >
                            About ${dm.name}
                          </button>`}
                        </div>`
                      : html`<${MessageList}
                          messages=${withEphemeral(msgs.messages, ephemeral, channel)}
                          c=${{ ...c, flash, active: thread }}
                          label=${'Messages in ' + title}
                          newIndex=${newIndex}
                          follow=${!jumpTo}
                          more=${msgs.more}
                          onTop=${older}
                        />`}
                  ${renderTypingBar(channel, '', typing)}
                  ${ch?.archived
                    ? html`<p class="archived-note" role="status">
                        You are viewing an archived channel. New messages cannot be posted.
                        <button type="button" class="btn small" onClick=${() => setArchived(channel, false)}>
                          Unarchive
                        </button>
                      </p>`
                    : html`<${Composer}
                        id="compose-main"
                        placeholder=${dm
                          ? `Message ${dm.name}`
                          : ch?.readOnly
                            ? `Announce in #${chName(channel)} (agents read, never reply)`
                            : !amAdmin && (guest || !ws.membersWakeAgents)
                              ? `Message #${chName(channel)} (agents answer only admins here)`
                              : `Message #${chName(channel)}`}
                        wsId=${id}
                        agents=${agents}
                        key=${'c-' + channel}
                        draftKey=${draftPrefix(id) + channel}
                        onEditLast=${() => {
                          const last = [...msgs.messages]
                            .reverse()
                            .find((m) => !m.deleted && m.author.kind === 'human' && m.author.id === meName);
                          if (last) setEditId(last.id);
                        }}
                        channels=${lists.channels.map((x) => x.id)}
                        slash=${slashList}
                        onSend=${(text, files, o) => send({ text, ...(files.length ? { files } : {}), ...o })}
                        onTyping=${(active) => sendTyping(channel, '', active)}
                      />`}`}
                </main>`}
        ${ask && html`<${AskText} ...${ask} onClose=${() => setAsk(null)} />`}
        ${notifyCh &&
        html`<${ChannelNotify}
          wsId=${id}
          ch=${notifyCh}
          label=${notifyCh.startsWith('dm-')
            ? (lists.dms.find((d) => d.id === notifyCh)?.name ?? notifyCh)
            : '#' + chName(notifyCh)}
          prefs=${prefs}
          onClose=${() => setNotifyCh(null)}
        />`}
        ${side?.kind === 'info' &&
        ch &&
        html`<${ChannelInfo}
          ch=${ch}
          wsId=${id}
          agents=${agents}
          wsAgents=${ws.agents}
          status=${status}
          c=${{
            me: meName,
            admin: amAdmin,
            guest,
            muted: muted(channel),
            editTopic: () => editTopic(channel),
            rename: () => renameChannel(channel),
            toggleMute: () => sideApi.toggleMute(channel),
            onAgent: (a) => setSide({ kind: 'agent', id: a }),
            openPins,
            openFiles: () => setSide({ kind: 'files' }),
            copyLink: () => sideApi.copyLink(channel),
            leave: () => sideApi.leave(channel),
            canArchive: sideApi.canArchive(channel),
            archive: () => setArchived(channel, true),
            unarchive: () => setArchived(channel, false),
            reload: () =>
              api(`${base}/channels`).then((r) => r.ok && setLists((l) => ({ ...l, channels: r.json.data.channels }))),
          }}
          onClose=${() => setSide(null)}
        />`}
        ${addingAgents &&
        ws &&
        html`<${AddAgentsDialog}
          agents=${[...agents.values()]}
          ws=${ws}
          onClose=${() => setAddingAgents(false)}
          onAdd=${async (ids) => {
            const r = await api(base, { method: 'PUT', body: { agents: [...ws.agents, ...ids] } });
            if (!r.ok) return errorText(r, 'Could not add the agents.');
            setWs(r.json.data);
            const c = await api(base + '/channels');
            if (c.ok) setLists(c.json.data);
            toast(ids.length > 1 ? `${ids.length} agents added.` : 'Agent added.');
          }}
        />`}
        ${browse &&
        html`<${BrowseChannels}
          channels=${lists.channels}
          left=${sb.left}
          current=${channel}
          onView=${(x) => (setBrowse(false), navigate(`/w/${enc(id)}/c/${enc(x)}`))}
          onJoin=${(x) => (
            putSb({ left: sb.left.filter((y) => y !== x) }),
            setBrowse(false),
            navigate(`/w/${enc(id)}/c/${enc(x)}`)
          )}
          onUnarchive=${(x) => setArchived(x, false)}
          onClose=${() => setBrowse(false)}
        />`}
        ${switcher &&
        html`<${Switcher}
          items=${[
            ...lists.channels.filter((x) => !x.archived).map((x) => ({ id: x.id, label: x.name ?? x.id, icon: '#' })),
            ...lists.dms.map((d) => ({ id: d.id, label: d.name, icon: '@' })),
          ].map((x) => ({
            ...x,
            recent: lists.lastTs?.[x.id] ?? 0,
            unread: isUnread(x.id),
            mentions: unread[x.id] ?? 0,
          }))}
          onPick=${(x) => (setSwitcher(false), navigate(`/w/${enc(id)}/c/${enc(x)}`))}
          onClose=${() => setSwitcher(false)}
        />`}
        ${forwarding &&
        html`<${ForwardDialog}
          m=${forwarding}
          lists=${lists}
          wsId=${id}
          from=${title}
          onClose=${() => setForwarding(null)}
          onDone=${(to) => (setForwarding(null), toast('Forwarded to ' + to))}
        />`}
        ${(pipSummary?.live || pipSummary?.needs) &&
        !roomSummary &&
        html`<${LivePip}
          summary=${pipSummary}
          agents=${agents}
          where=${pip.channel.startsWith('dm-')
            ? (lists.dms.find((d) => d.id === pip.channel)?.name ?? pip.channel)
            : '#' + chName(pip.channel)}
          onReturn=${() => c.backToRoom(pip)}
          onClose=${() => setPip(null)}
        />`}
        ${side?.kind === 'agent' &&
        html`<${AgentPanel} wsId=${id} ws=${ws} agentId=${side.id} agents=${agents} onClose=${() => setSide(null)} />`}
        ${watchingChannel &&
        html`<${SidePanel} title="Live Room" sub=${title} cls="is-live" onClose=${() => setSide(null)}>
          ${channelRoom
            ? html`<${LiveRoom}
                key=${channel}
                origin=${{ workspace: id, channel }}
                summary=${channelRoom}
                agents=${agents}
                workspace=${ws}
                topic=${title}
                me=${me}
                profile=${shell?.profile}
                avatarUrl=${shell?.avatarUrl}
                onClose=${() => setSide(null)}
              >
                <ul class="live-agents live-channel-tasks" aria-label="Active work across threads">
                  ${channelRoom.tasks.map(
                    (task) =>
                      html`<li class="live-agent" key=${task.id}>
                        <button type="button" class="linkish" onClick=${() => c.onWatch(task.origin.thread)}>
                          ${task.title}
                        </button>
                        <span class="meta">${agents.get(task.to)?.name ?? task.to}</span>
                      </li>`
                  )}
                </ul>
              <//>`
            : html`<header class="chat-head">
                  <h2>Live Room</h2>
                  <span class="spacer"></span>
                  <button class="icon-btn" onClick=${() => setSide(null)} aria-label="Close Live Room">×</button>
                </header>
                <p class="live-room-empty" role="status">Meeting over</p>`}
        <//>`}
        ${side?.kind === 'thread' &&
        html`<${SidePanel}
          title=${planningMeeting || roomSummary ? 'Live Room' : 'Thread'}
          sub=${roomSummary ? `${title} › ${firstLine(threadMsgs[0]?.text ?? '').slice(0, 60)}` : title}
          cls=${planningMeeting || roomSummary ? 'is-live' : ''}
          onClose=${() => (planningMeeting ? setSide({ ...side, planningMeeting: undefined }) : setSide(null))}
          wide=${threadWide}
          onWide=${() => setThreadWide(!threadWide)}
          actions=${!planningMeeting && !roomSummary && threadHeaderActions()}
        >
          ${planningMeeting
            ? html`<${LiveRoom}
                key=${planningMeeting.thread}
                origin=${{ workspace: id, channel: planningMeeting.channel, thread: planningMeeting.thread }}
                summary=${{ tasks: NO_ROOM_TASKS, startedAt: planningMeeting.startedAt }}
                initialDiscussion=${planningMeeting}
                agents=${agents}
                workspace=${ws}
                topic=${planningMeeting.topic}
                me=${me}
                profile=${shell?.profile}
                avatarUrl=${shell?.avatarUrl}
                onClose=${() => setSide({ ...side, planningMeeting: undefined })}
              />`
            : html`<${ThreadLayout}
                key=${thread}
                origin=${{ workspace: id, channel, thread }}
                summary=${roomSummary}
                agents=${agents}
                messages=${threadMsgs}
                workspace=${ws}
                topic=${firstLine(threadMsgs[0]?.text ?? '') || title}
                threadSubtitle=${title}
                me=${me}
                profile=${shell?.profile}
                avatarUrl=${shell?.avatarUrl}
                onClose=${() => setSide(null)}
                renderThread=${renderThread}
                threadControls=${() => threadControls('inline')}
              >
                ${roomSummary ? null : renderThread({ inlineControls: false })}
              <//>`}
        <//>`}
        ${side?.kind === 'search' &&
        html`<${SidePanel} title=${`Results for “${side.q}”`} onClose=${() => setSide(null)}>
          <div class="thread-tabs" role="tablist" aria-label="Search results">
            ${[
              ['messages', 'Messages'],
              ['files', 'Files'],
            ].map(
              ([k, l]) =>
                html`<button
                  key=${k}
                  type="button"
                  role="tab"
                  aria-selected=${searchTab === k}
                  class=${searchTab === k ? 'on' : ''}
                  onClick=${() => search(null, side.q, k)}
                >
                  ${l}
                </button>`
            )}
          </div>
          ${searchTab === 'files'
            ? html`<${FileResults}
                items=${results}
                c=${c}
                lists=${lists}
                kind=${fileKind}
                setKind=${setFileKind}
                hl=${searchWords(side.q)}
              />`
            : html`<${ResultList}
                items=${results}
                c=${c}
                lists=${lists}
                hl=${searchWords(side.q)}
                empty="No messages match. Try fewer words, a word* prefix, or from: in: on: before: after:."
              />`}
        <//>`}
        ${side?.kind === 'threads' &&
        html`<${SidePanel} title="Threads" sub=${ws.name} onClose=${() => setSide(null)}>
          <${ThreadList}
            items=${results}
            c=${{ ...c, openThread: (t) => c.jump({ ...t.root, thread: t.root.id }) }}
            lists=${lists}
            tab=${threadTab}
            setTab=${setThreadTab}
            onReadAll=${(list) => readThreads(Object.fromEntries(list.map((t) => [t.root.id, t.root.replies.lastTs])))}
          />
        <//>`}
        ${side?.kind === 'wsfiles' &&
        html`<${SidePanel} title="Files and links" sub=${ws.name} onClose=${() => setSide(null)}>
          <${FileLinks} items=${results} c=${c} lists=${lists} empty="No files or links in recent messages." />
        <//>`}
        ${side?.kind === 'mentions' &&
        html`<${SidePanel} title="Recent mentions" sub=${ws.name} onClose=${() => setSide(null)}>
          <${ResultList} items=${results} c=${c} lists=${lists} empty="Nobody has mentioned you here yet." />
        <//>`}
        ${side?.kind === 'saved' &&
        html`<${SidePanel} title="Saved" sub=${ws.name} onClose=${() => setSide(null)}>
          <${ResultList}
            items=${saved}
            c=${c}
            lists=${lists}
            empty="Nothing saved. Use a message's ⋯ menu to save it."
          />
        <//>`}
        ${side?.kind === 'scheduled' &&
        html`<${SidePanel} title="Scheduled" sub=${ws.name} onClose=${() => setSide(null)}>
          ${results === null
            ? html`<p class="meta">Loading…</p>`
            : !results.length
              ? html`<p class="empty">No scheduled messages. Use ▾ next to Send to schedule one.</p>`
              : html`<ol class="results">
                  ${results.map(
                    (p) =>
                      html`<li key=${p.id} class="result">
                        <span class="result-where"
                          >${p.channel.startsWith('dm-')
                            ? (lists.dms.find((x) => x.id === p.channel)?.name ?? p.channel)
                            : '#' + p.channel}${p.thread ? ' · in a thread' : ''}
                          ·
                          ${new Date(p.at).toLocaleString([], {
                            weekday: 'short',
                            hour: '2-digit',
                            minute: '2-digit',
                            ...clockOpts(),
                          })}</span
                        >
                        <span class="result-text">${p.text.slice(0, 240)}</span>
                        <button
                          type="button"
                          class="linkish small"
                          onClick=${async () => {
                            const r = await api(`api/me/scheduled/${enc(p.id)}`, { method: 'DELETE' });
                            if (r.ok) setResults(results.filter((x) => x.id !== p.id));
                            else toast(errorText(r, 'Could not cancel it.'));
                          }}
                        >
                          Cancel
                        </button>
                      </li>`
                  )}
                </ol>`}
        <//>`}
        ${side?.kind === 'drafts' &&
        html`<${SidePanel} title="Drafts" sub=${ws.name} onClose=${() => setSide(null)}>
          ${!results?.length
            ? html`<p class="empty">No unsent messages.</p>`
            : html`<ol class="results">
                ${results.map(
                  (d) =>
                    html`<li key=${d.ch}>
                      <a class="result" href=${href(d.ch.split(':')[0])} onClick=${go(d.ch.split(':')[0])}>
                        <span class="result-where"
                          >${d.ch.startsWith('dm-')
                            ? (lists.dms.find((x) => x.id === d.ch.split(':')[0])?.name ?? d.ch)
                            : '#' + d.ch.split(':')[0]}${d.ch.includes(':') ? ' · in a thread' : ''}</span
                        >
                        <span class="result-text">${d.text.slice(0, 240)}</span>
                      </a>
                    </li>`
                )}
              </ol>`}
        <//>`}
        ${doc && html`<${DocViewer} doc=${doc} onClose=${() => setDoc(null)} agents=${agents} />`}
        ${viewer >= 0 &&
        html`<${Lightbox}
          images=${images}
          index=${viewer}
          setIndex=${setViewer}
          onClose=${() => setViewer(-1)}
          agents=${agents}
        />`}
        ${side &&
        html`<${Resizer}
          prop="--thread-w"
          from="right"
          label="Resize the side panel"
          onSet=${(w) => setWidths((x) => ({ ...x, thread: w }))}
        />`}
        ${note && html`<div class="toast" role="status">${note}</div>`}
      </div>
    </div>
  </div>`;
}
