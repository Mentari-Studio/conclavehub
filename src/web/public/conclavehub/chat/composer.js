/**
 * @fileoverview The message box: formatting, mentions, commands, files, schedule and send.
 */
import { html, useEffect, useLayoutEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api, errorText } from '../api.js';
import { clockOpts } from '../appearance.js';
import { agentAvatar } from '../avatar.js';
import { STT_LANGUAGES, VoiceDictationButton } from '../voice/dictation.js';
import { TalkModeButton } from '../voice/talk.js';
import { BROAD_MENTIONS, mentionQuery, userGroups } from './chat-text.js';
import { customImg, searchCustom } from '../custom-emoji.js';
import { replaceShortcodes, searchEmoji, shortcodeQuery } from '../emoji.js';
import { prefsCache, usePrefs } from './prefs.js';
import { CTRL_ENTER_KEY, DRAFT_PREFIX, FMT_BAR_KEY, localDraft, lsGet, lsSet, saveDraft } from './drafts.js';
import { SLASH_HELP } from './side-panel.js';
import { enc } from './shared.js';
import { Icon } from './icons.js';
import { Body } from './message-body.js';
import { EmojiPicker, noteEmoji } from './emoji-picker.js';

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
export const CICON = {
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
  one: 'M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M5 21a7 7 0 0 1 14 0',
  team: 'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M2 21a7 7 0 0 1 14 0M16 3.5a4 4 0 0 1 0 7M18 14.5a7 7 0 0 1 4 6.5',
  priority: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20M12 8v4M12 16h.01',
  preview: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6',
  slash: 'M9 15l6-6M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z',
  send: 'M22 2 11 13M22 2l-7 20-4-9-9-4z',
  chevron: 'M6 9l6 6 6-6',
};

const MAX_CHARS = 8000;

/** The sidebar's quick links open as full views beside the sidebar (Mattermost's Threads), not as a side panel. */
export const FULL_VIEWS = new Set(['threads', 'wsfiles', 'drafts', 'scheduled', 'saved']);

// Channel tabs: they replace the message list in the channel page, never a side panel.
export const CH_VIEWS = new Set(['files', 'pins', 'session']);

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

export const when = (t) =>
  new Date(t).toLocaleString([], {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    ...clockOpts(),
  });

export function Composer({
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
  crew = false, // show the choice between the team and one agent
  lead = false, // the workspace has a lead: offer @Lead
  autoLead = false, // #general: route plain messages to @Lead unless toggled to Note only
  children,
}) {
  const crewKey = 'conclavehub-one-agent:' + wsId;
  const [oneAgent, setOneAgent] = useState(() => crew && lsGet(crewKey) === '1');
  const [askLead, setAskLead] = useState(true);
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
      const toLead =
        lead && 'lead'.startsWith(m.query)
          ? [{ key: '@lead', icon: '@', label: '@Lead', sub: 'Gives work to the team', insert: '@Lead ' }]
          : [];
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
      return { start: m.start, items: [...toLead, ...items, ...groups, ...broad] };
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
      // A file for a person's DM is kept apart from the workspace's files.
      const ch = draftKey?.split(':')[1] ?? '';
      xhr.open('POST', `api/workspaces/${enc(wsId)}/files${ch.startsWith('dm--') ? `?channel=${enc(ch)}` : ''}`);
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
    const finalText =
      autoLead && askLead && t && !t.startsWith('/') && !/(^|\s)@[\w-]+/i.test(t) ? `@Lead ${t}` : t;
    const r = await onSend(
      finalText,
      ready.map((f) => f.name),
      { ...prio, ...(crew && oneAgent && { oneAgent: true }), ...opts, clientMsgId: clientMsgIdRef.current }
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
        <span class="voice-feedback-actions inline-row">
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
        ${crew &&
        html`<button
          type="button"
          role="switch"
          class="composer-crew"
          aria-checked=${oneAgent}
          aria-label="One agent does the work"
          title=${oneAgent
            ? 'One agent does the whole request. Click to use the team.'
            : 'The team plans and shares the work. Click to use one agent.'}
          onClick=${() => (lsSet(crewKey, oneAgent ? '0' : '1'), setOneAgent(!oneAgent))}
        >
          <${Icon} d=${oneAgent ? CICON.one : CICON.team} size=${16} /> ${oneAgent ? 'One agent' : 'Team'}
        </button>`}
        ${autoLead &&
        html`<button
          type="button"
          role="switch"
          class="composer-crew"
          aria-checked=${askLead}
          aria-label="Route messages to Lead automatically"
          title=${askLead
            ? 'Normal messages in #general go to @Lead. Click to post a silent note instead.'
            : 'Posting without waking any agent. Click to route messages to @Lead.'}
          onClick=${() => setAskLead((v) => !v)}
        >
          ${askLead ? 'Asking @Lead' : 'Note only'}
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
