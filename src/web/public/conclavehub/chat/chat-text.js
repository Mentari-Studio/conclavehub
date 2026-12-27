/**
 * @fileoverview Pure helpers of the workspace chat (no DOM): message text as blocks, and message grouping.
 */
const day = (ts) => new Date(ts).toDateString();

/** Pure: message text as blocks: the file viewer's Markdown, with a paragraph's line breaks kept. */
export const textBlocks = (text) => mdBlocks(text, '\n');

const GROUP_MS = 5 * 60_000;
/** Pure: the message continues the one before it (same author, same day, within 5 minutes). */
export const continues = (prev, m) =>
  !!prev &&
  m.author.kind !== 'system' &&
  prev.author.kind === m.author.kind &&
  prev.author.id === m.author.id &&
  m.ts - prev.ts < GROUP_MS &&
  day(prev.ts) === day(m.ts);

const PLAIN_LANGS = new Set(['', 'code', 'text', 'txt', 'plain', 'plaintext', 'output', 'log']);
const HASH_LANGS = new Set(
  'py python sh bash zsh shell console yaml yml rb ruby toml r perl pl dockerfile make makefile ini conf nix'.split(' ')
);
const DASH_LANGS = new Set(['sql', 'lua', 'haskell', 'hs']);
const KEYWORDS = new Set(
  `if else elif for while do return function func fn def lambda const let var val class struct enum interface type
  impl trait new delete import export from as package use mod try catch except finally raise throw throws with yield
  async await break continue switch case default match when typeof instanceof in of is not and or pass go defer
  chan select range extends implements static public private protected readonly abstract final override pub mut
  ref self this super null nil none None undefined void true false True False then fi done esac echo local end begin`.split(
    /\s+/
  )
);
const SQL_KEYWORDS = new Set(
  `select from where insert into update delete create drop alter table index view join left right inner outer
  on group by order having limit offset and or not null is as values set distinct union all exists in like
  between case when then else end primary key foreign references default returning with`.split(/\s+/)
);
const HL_MAX = 20_000; // shortcut: longer code stays plain, a regex pass per render is cheap below this

/**
 * Pure: code as `[kind, text]` runs for colouring; kind is '' (plain), 'kw', 'str', 'num', 'com',
 * or for diff/patch fences 'add', 'del', 'hunk'.
 * A small tokenizer, not a parser: comments by language family (`#`, `--`, else `//` and `/* *\/`),
 * quoted strings, numbers and a shared keyword list. No language, or a plain one, gives one plain run.
 */
export function highlight(code, lang) {
  const l = (lang ?? '').toLowerCase();
  if (PLAIN_LANGS.has(l) || code.length > HL_MAX) return [['', code]];
  if (l === 'diff' || l === 'patch') {
    const out = [];
    const push = (kind, text) => {
      if (!text) return;
      const prev = out[out.length - 1];
      if (prev && prev[0] === kind) prev[1] += text;
      else out.push([kind, text]);
    };
    const lines = code.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const kind = line.startsWith('@@')
        ? 'hunk'
        : line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')
          ? 'com'
          : line.startsWith('+')
            ? 'add'
            : line.startsWith('-')
              ? 'del'
              : '';
      push(kind, line);
      if (i < lines.length - 1) push('', '\n');
    }
    return out;
  }
  const com = HASH_LANGS.has(l)
    ? String.raw`#.*`
    : DASH_LANGS.has(l)
      ? String.raw`--.*`
      : String.raw`\/\/.*|\/\*[\s\S]*?(?:\*\/|$)`;
  const str =
    String.raw`"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|` + '`' + String.raw`(?:\\.|[^\\` + '`' + String.raw`])*` + '`';
  const num = String.raw`\b(?:0[xX][\da-fA-F]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)\b`;
  const re = new RegExp(`(${com})|(${str})|(${num})|([A-Za-z_$][\\w$]*)`, 'g');
  const sql = l === 'sql';
  const out = [];
  let last = 0;
  const push = (kind, text) => {
    const prev = out[out.length - 1];
    if (prev && prev[0] === kind) prev[1] += text;
    else out.push([kind, text]);
  };
  for (let m; (m = re.exec(code)); ) {
    if (m.index > last) push('', code.slice(last, m.index));
    const word = m[4];
    const kind = m[1]
      ? 'com'
      : m[2]
        ? 'str'
        : m[3]
          ? 'num'
          : (sql ? SQL_KEYWORDS.has(word.toLowerCase()) : KEYWORDS.has(word))
            ? 'kw'
            : '';
    push(kind, m[0]);
    last = re.lastIndex;
  }
  if (last < code.length) push('', code.slice(last));
  return out;
}

/** `@channel`, `@here`, `@all`: notify the people in the channel, never an agent (server: chat-store BROAD_MENTIONS). */
export const BROAD_MENTIONS = ['channel', 'here', 'all'];
/** Other names for the workspace's lead (server: chat-store LEAD_ALIASES). */
const LEAD_ALIASES = ['lead', 'leader', 'teamlead', 'team-lead', 'ketua'];
/** Pure: the text has `@channel`, `@here` or `@all`. */
export const hasBroadMention = (text) => /(?:^|[^\w@])@(?:channel|here|all)(?![\w-])/i.test(text);

/** The reactions offered; the server accepts exactly these (chat-store REACTIONS). */
export const REACTIONS = ['👍', '❤️', '😄', '🎉', '👀', '🙏', '✅', '🚀'];

/** Pure: index of the first message newer than `after` that someone else wrote, or -1. */
export function firstNewIndex(messages, after, me) {
  return messages.findIndex((m) => m.ts > after && !(m.author.kind === 'human' && m.author.id === me));
}

/** Pure: the @mention being typed just before the caret, as { start (index of @), query (lowercase) }, or null. */
export function mentionQuery(text, caret) {
  const m = /(^|\s)@([\w-]{0,40})$/.exec(text.slice(0, caret));
  return m ? { start: caret - m[2].length - 1, query: m[2].toLowerCase() } : null;
}

const cells = (line) =>
  line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((c) => c.trim());

/**
 * Pure: Markdown for the file viewer, as blocks (no HTML): fenced code, # headings, ---, > quotes,
 * | tables |, lists and paragraphs. Inline marks are left to the renderer.
 */
export function mdBlocks(text, sep = ' ') {
  const blocks = [];
  const footnotes = [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let para = [];
  let list = null;
  const flush = () => {
    if (para.length) blocks.push({ kind: 'p', text: para.join(sep) });
    if (list) blocks.push(list);
    para = [];
    list = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m;
    if ((m = /^\s*```\s*([\w+#./:@-]*)/.exec(line))) {
      flush();
      const lang = m[1];
      const code = [];
      while (++i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i]);
      blocks.push({ kind: 'code', text: code.join('\n'), ...(lang && { lang }) });
    } else if ((m = /^\s*:::details(?:\s+(.*))?$/.exec(line))) {
      flush();
      const summary = (m[1] || 'Details').trim();
      const inner = [];
      while (++i < lines.length && !/^\s*:::\s*$/.test(lines[i])) inner.push(lines[i]);
      blocks.push({ kind: 'details', summary, blocks: mdBlocks(inner.join('\n'), sep) });
    } else if ((m = /^\[\^([a-zA-Z0-9_-]{1,24})\]:\s+(.+)$/.exec(line.trim()))) {
      flush();
      footnotes.push({ id: m[1], text: m[2].trim() });
    } else if (
      (m = /^⚙\s+([a-zA-Z0-9_.:-]+)\s*\|\s*([^|\n]+?)(?:\s*\|\s*(ok|pass|fail|error))?(?:\s*\|\s*([^\n]+))?$/i.exec(
        line.trim()
      ))
    ) {
      flush();
      blocks.push({
        kind: 'tool',
        tool: m[1],
        summary: m[2].trim(),
        status: (m[3] || 'ok').toLowerCase(),
        duration: (m[4] || '').trim(),
        body: '',
      });
    } else if ((m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line))) {
      flush();
      blocks.push({ kind: 'h', level: m[1].length, text: m[2] });
    } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush();
      blocks.push({ kind: 'hr' });
    } else if (/^\s*>/.test(line)) {
      flush();
      const quote = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++) quote.push(lines[i].replace(/^\s*>\s?/, ''));
      i--;
      const calloutM = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i.exec((quote[0] || '').trim());
      if (calloutM) {
        const rest = [calloutM[2], ...quote.slice(1)]
          .filter((x) => x !== undefined)
          .join('\n')
          .trim();
        blocks.push({
          kind: 'callout',
          callout: calloutM[1].toUpperCase(),
          blocks: mdBlocks(rest || calloutM[1], sep),
        });
      } else {
        blocks.push({ kind: 'quote', blocks: mdBlocks(quote.join('\n'), sep) });
      }
    } else if (
      /^\s*\|.*\|\s*$/.test(line) &&
      /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i + 1] ?? '') &&
      lines[i + 1].includes('-')
    ) {
      flush();
      const head = cells(line);
      const rows = [];
      for (i += 2; i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]); i++) rows.push(cells(lines[i]));
      i--;
      blocks.push({ kind: 'table', head, rows });
    } else if ((m = /^\s*(?:([-*+])|(\d+)[.)])\s+(?:\[([ xX])\]\s+)?(.*)$/.exec(line))) {
      const kind = m[1] ? 'ul' : 'ol';
      if (para.length || (list && list.kind !== kind)) flush();
      list ??= { kind, items: [] };
      // A task list item `- [ ]` / `- [x]`: checks[i] is true / false, undefined for a plain item.
      if (m[3] !== undefined) (list.checks ??= [])[list.items.length] = m[3] !== ' ';
      list.items.push(m[4]);
    } else if (!line.trim()) flush();
    else if (list && /^\s+\S/.test(line)) list.items[list.items.length - 1] += ' ' + line.trim();
    else {
      if (list) flush();
      para.push(sep === ' ' ? line.trim() : line.trimEnd());
    }
  }
  flush();
  if (footnotes.length) blocks.push({ kind: 'footnotes', items: footnotes });
  return blocks;
}

/** User groups (Pro, `GET api/groups`): every group's name, and the ones I am in. Empty elsewhere. */
export const userGroups = { all: [], mine: [] };
export function setUserGroups(all, mine) {
  userGroups.all = all;
  userGroups.mine = mine;
}

/**
 * Pure: the message counts toward my mention badge (Mattermost's rule): someone else wrote it, and it is
 * in a direct message or names me (@me, any case), an @group I am in, or @channel / @here / @all.
 */
export function mentionsMe(m, me, channel = m.channel) {
  if (!me || (m.author.kind === 'human' && m.author.id === me)) return false;
  if (channel.startsWith('dm-') || hasBroadMention(m.text ?? '')) return true;
  const alt = [me, ...userGroups.mine].map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return new RegExp(`(^|[^\\w@])@(?:${alt})(?![\\w-])`, 'i').test(m.text ?? '');
}

/** Pure: the text is one to four emoji and nothing else (shown large, like Mattermost). */
export function isJumbo(text) {
  const t = (text ?? '').replace(/\s+/g, '');
  if (!t || /[\p{L}\p{N}]/u.test(t)) return false;
  const n = t.match(/\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic}|\p{Emoji_Modifier})*/gu);
  return !!n && n.length <= 4 && n.join('') === t;
}

/**
 * Pure: the agents still answering my latest message in this list: the ones it went to (its @mentions,
 * else the DM's agent) that are working and have not posted since. For "X is typing…".
 */
export function pendingRepliers(messages, { me, agents, lead, dmAgent, working }) {
  let i = messages.length - 1;
  while (i >= 0 && !(messages[i].author.kind === 'human' && messages[i].author.id === me)) i--;
  if (i < 0) return [];
  const text = messages[i].text.toLowerCase();
  let to = agents
    .filter((a) =>
      new RegExp(`@(${a.id}|${a.name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})(?![\\w-])`).test(text)
    )
    .map((a) => a.id);
  if (lead && !to.includes(lead) && new RegExp(`@(${LEAD_ALIASES.join('|')})(?![\\w-])`).test(text)) to.push(lead);
  if (!to.length && dmAgent) to = [dmAgent];
  const answered = new Set(messages.slice(i + 1).map((m) => m.author.kind === 'agent' && m.author.id));
  return to.filter((a) => working(a) && !answered.has(a));
}

/** Notification defaults (Mattermost parity C10); the user's own are `notify` in /api/me/prefs. */
export const NOTIFY0 = { desktop: 'mentions', sound: true, keywords: [], channels: {} };

const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Pure: why this message should notify me ('mention' | 'keyword' | 'message'), or null.
 * ctx: { me, ws, prefs (from /api/me/prefs), here (the channel is open in a focused tab), now }.
 * Never for my own or a deleted message, while I am on do not disturb, in a muted channel, or where I am reading.
 */
export function notifyReason(m, { me, ws, prefs, here, now = Date.now() }) {
  if (!me || m.deleted || (m.author?.kind === 'human' && m.author.id === me)) return null;
  if (here) return null;
  const st = prefs?.status;
  if (st?.state === 'dnd' && !(st.until && st.until <= now)) return null;
  if (prefs?.sidebar?.[ws]?.muted?.includes(m.channel)) return null;
  const n = { ...NOTIFY0, ...prefs?.notify };
  const level = n.channels?.[`${ws}:${m.channel}`] ?? n.desktop;
  if (level === 'none') return null;
  if (mentionsMe(m, me)) return 'mention';
  const words = (n.keywords ?? []).filter(Boolean);
  if (words.length && new RegExp(`(^|\\W)(${words.map(escRe).join('|')})(?!\\w)`, 'i').test(m.text ?? ''))
    return 'keyword';
  return level === 'all' && !m.thread ? 'message' : null;
}

/** A message as one run of plain words, for a two-line preview. */
export const preview = (text) =>
  (text ?? '')
    .replace(/```[\s\S]*?(```|$)/g, ' [code] ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s*(#{1,6}|>|[-*]|\d+\.)\s+/gm, '')
    .replace(/[*`~]|(?<!\w)_|_(?!\w)/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400);
