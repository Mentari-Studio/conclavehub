/** Calls meeting UI from 95b085b42 for the thread-backed Live Room.
 * Keep its gallery, stage, drawers, speech and controls together. live-room.js adapts the data.
 */
import {
  html,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from './vendor/htm-preact-standalone-3.1.1.js';
import { ActionDot } from './action-dot.js';
import { api, errorText } from './api.js';
import { BASE } from './router.js';
import { agentAvatar } from './avatar.js';
import { Body, SidePanel } from './chat.js';
import { APPEARANCE_KEY, appearance, saveAppearance, useReducedMotion } from './pages.js';
import {
  BREATH_MS,
  SETTLE_MS,
  enqueueSpeech,
  focusSideFit,
  GRID_PAGER_H,
  gridPageSize,
  swipeEnd,
  swipeStart,
  galleryLayout,
  stepSpotlight,
  tileState,
  urgencyOrder,
} from './meeting-logic.js';
import {
  ActivityDetails,
  DelegationTree,
  TileActivity,
  TileHost,
  TileSignal,
  TileTests,
  useMeetingActivity,
} from './meeting-activity.js';
import {
  CharacterTile,
  confetti,
  TileCaption,
  useCaptionsForced,
  useStickySpeaker,
  useTileVisibility,
} from './meeting-motion.js';
import { SharedScreen, useSharedScreen } from './live-screen.js';
import { createMeetingAudio } from './meeting-audio.js';
import {
  REPLAY_SOURCE,
  ReplayControls,
  ReplayTranscript,
  recapFacts,
  recapMarkdown,
  replayFrame,
  useReplay,
} from './meeting-replay.js';

const enc = encodeURIComponent;
const MODES = [
  ['standup', 'Standup', 'One round, each says what they did and what is next.'],
  ['brainstorm', 'Brainstorm', 'Round 1 all at once (no anchoring), then in turn.'],
  ['review', 'Technical review', 'In turn; the moderator closes each round.'],
  ['research', 'Research', 'In turn; the moderator closes each round.'],
  ['planning', 'Planning', 'The moderator opens each round with the plan; ends with decisions.'],
  ['debate', 'Debate', 'In turn, alternating in the order you list them.'],
  ['free', 'Free', 'The moderator picks who speaks next.'],
];
/** A slow GET or POST answer must not overwrite a newer SSE update. */
// Office photos shipped in public/backgrounds (CREDITS.md there); an agent gets one by its id.
const BACKGROUNDS = Array.from({ length: 10 }, (_, i) => `backgrounds/office-${String(i + 1).padStart(2, '0')}.webp`);

const REACTIONS = [
  ['👍', 'Thumbs up'],
  ['👏', 'Applause'],
  ['❤️', 'Love'],
  ['😂', 'Laugh'],
  ['🎉', 'Celebrate'],
  ['👀', 'Watching'],
];

const SHORTCUTS = [
  ['Space', 'Play or pause replay'],
  ['M', 'Mute or unmute sound'],
  ['T', 'Toggle transcript'],
  ['R', 'Toggle recap after the meeting'],
  ['L', 'Toggle agents list'],
  ['G', 'Switch grid and speaker layout'],
  ['C', 'Captions on or off'],
  ['J / K', 'Spotlight next or previous agent'],
  ['?', 'Show shortcuts'],
];

const STATE_LABEL = {
  draft: 'Not started',
  running: 'Live',
  closing: 'Wrapping up',
  ended: 'Ended',
};

/** Stroke icons for the meeting toolbar (24-unit paths, drawn like the chat page's icons). */
const ICON = {
  play: 'M7 4.5v15l12-7.5z',
  next: 'M5 5l9 7-9 7zM18 5v14',
  mode: 'M4 6h16M4 12h11M4 18h7',
  invite: 'M15 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M8.5 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M19 8v6M22 11h-6',
  share: 'M3 4h18v12H3zM8 20h8M12 16v4M9 10l3-3 3 3M12 7v6',
  chat: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z',
  stop: 'M7.9 2h8.2L22 7.9v8.2L16.1 22H7.9L2 16.1V7.9zM12 8v4M12 16h.01',
  end: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9',
  term: 'M4 17l6-6-6-6M12 19h8',
  note: 'M2 6h20v12H2zM22 6l-10 7L2 6',
  pin: 'M16 4l4 4-4 3v5l-3 3-4-4-5 5m5-5-4-4 3-3h5z',
  people:
    'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75',
  back: 'M19 12H5M12 19l-7-7 7-7',
  collapse: 'M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7',
  soundOn: 'M11 5L6 9H2v6h4l5 4V5zM15.54 8.46a5 5 0 0 1 0 7.07M19.07 4.93a10 10 0 0 1 0 14.14',
  soundOff: 'M11 5L6 9H2v6h4l5 4V5zM23 9l-6 6M17 9l6 6',
  grid: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  captions: 'M3 5h18v14H3zM10 10a2 2 0 1 0 0 4m7-4a2 2 0 1 0 0 4',
  focus: 'M3 3h18v12H3zM3 18h5v3H3zM10 18h4v3h-4zM16 18h5v3h-5z',
  react: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM8 14s1.5 2 4 2 4-2 4-2M9 9h.01M15 9h.01',
  tree: 'M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9a9 9 0 0 1-9 9',
  transcript: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M8 13h8M8 17h6',
  decisions: 'M9 11l3 3L22 4M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11',
  recap: 'M4 19.5A2.5 2.5 0 0 1 6.5 17H20M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  settings:
    'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z',
  help: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3M12 17h.01',
  close: 'M18 6L6 18M6 6l12 12',
  send: 'M22 2L11 13M22 2l-7 20-4-9-9-4 20-7z',
  copy: 'M9 9h11v11H9zM5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1',
  cube: 'M12 2l8.5 5v10L12 22l-8.5-5V7L12 2zM12 22V12M20.5 7L12 12 3.5 7',
  avatar2d: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 20a8 8 0 0 1 16 0',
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

const AVATAR_MODE_KEY = 'conclavehub-meeting-avatar-mode';
const CAPTIONS_KEY = 'conclavehub-live-meeting-captions';

function initialsSvg(name = 'U') {
  const letters =
    String(name)
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((p) => p[0]?.toUpperCase() || '')
      .join('') || 'U';
  const hue = ([...String(name)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 185) + 360) % 360;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="hsl(${hue},58%,42%)"/><stop offset="100%" stop-color="hsl(${(hue + 28) % 360},62%,26%)"/></linearGradient></defs><rect width="96" height="96" rx="48" fill="url(#g)"/><text x="50%" y="54%" dominant-baseline="middle" text-anchor="middle" fill="#fff" font-family="system-ui,sans-serif" font-size="34" font-weight="700">${letters.replace(/[<>&"]/g, '')}</text></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

/**
 * A participant's face with animated state + 3D/2D presentation toggle:
 * idle breathes, working bobs with typing dots, speaking pulses a ring with sound bars
 * (and in 3D mode adds depth perspective, talking bounce, and volumetric voice wave rings).
 */
function AnimatedAvatar({ src, mood, size = 96, name = '' }) {
  const fallback = initialsSvg(name);
  const resolved = src || fallback;
  return html`<span class=${'avs mood-' + mood}>
    <img
      class="av"
      src=${resolved}
      alt=""
      width=${size}
      height=${size}
      onError=${(e) => {
        if (e.currentTarget.src !== fallback) e.currentTarget.src = fallback;
      }}
    />
    ${mood === 'working' && html`<span class="av-typing" aria-hidden="true"><i></i><i></i><i></i></span>`}
    ${mood === 'speaking' && html`<span class="av-bars" aria-hidden="true"><i></i><i></i><i></i><i></i></span>`}
    ${mood === 'needs' && html`<span class="av-badge" aria-hidden="true">!</span>`}
  </span>`;
}

/** Background photo of an agent's meeting tile, with the dark scrim that keeps its name readable. */
function tileBackground(url) {
  return `linear-gradient(180deg, rgba(21,57,63,.25) 0%, rgba(21,57,63,.55) 55%, rgba(21,57,63,.92) 100%), url(${url})`;
}

/** One line of an agent's speech: **bold** kept as bold, other markdown marks dropped. */
function inlineMarkdown(text) {
  const line = String(text ?? '')
    .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|>\s*)/gm, '')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return line.split(/\*\*(.+?)\*\*/g).map((part, i) => (i % 2 ? html`<b>${part}</b>` : part.replace(/\*/g, '')));
}

function Tile({
  a,
  agents,
  human,
  m,
  live,
  state,
  onStage,
  presenting,
  showingTerminal,
  onNote,
  onPin,
  onDetail,
  activity,
  ping,
  waitingOn,
  delegatedTo,
  pageVisible,
  pinned,
  spotlight,
  tiles,
  quality,
  avatarMode = '3d',
  motion,
  audio,
  speech,
  speaker,
  leaving,
  glance,
  layout,
  replayTime,
  hidden,
}) {
  const isHuman = Boolean(human);
  const ag = human ?? agents.get(a) ?? { id: a, name: a };
  const { mood, label, pose, thought, bubble: humanBubble } = state;
  const ended = m.state === 'ended';
  const replaying = replayTime !== undefined;
  const tile = useRef(null);
  const visible = useTileVisibility(tile) && !hidden;
  useLayoutEffect(() => {
    const element = tile.current;
    tiles.current.set(a, element);
    return () => tiles.current.delete(a);
  }, [a]);
  const failure = activity?.failure?.call;
  const previousFailure = useRef(failure);
  useEffect(() => {
    const changed = previousFailure.current !== failure;
    previousFailure.current = failure;
    if (!changed || !failure || Date.now() - activity.failure.at > 8000 || !motion || !visible || leaving) return;
    const frame = tile.current?.querySelector('.tile-character, .avs');
    const shake = frame?.animate?.(
      [{ translate: '0' }, { translate: '-4px' }, { translate: '4px' }, { translate: '-2px' }, { translate: '0' }],
      { duration: 480, easing: 'ease-out' }
    );
    return () => shake?.cancel();
  }, [failure, motion, visible, leaving]);
  const talking = isHuman ? mood === 'speaking' : speech?.by === a && speech.phase === 'line';
  const use3D = avatarMode === '3d';
  const avatar2dSrc = isHuman ? ag.avatarUrl || initialsSvg(ag.name) : ag.still ? BASE + ag.still : agentAvatar(ag);
  const [shownThought, setShownThought] = useState(false);
  const [reveal, setReveal] = useState(false);
  // The role, short (the part before its colon), as a chip in the top-left corner; a tile too small for
  // the chip shows it in a popover when the name is clicked.
  const roleShort = ag.role?.split(':')[0].trim();
  const [rolePop, setRolePop] = useState(false);
  useEffect(() => {
    if (!rolePop) return;
    const close = (e) => !e.target.closest?.('.tile-role-pop, .tile-who .name') && setRolePop(false);
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [rolePop]);
  const openName = (e) => {
    const chip = e.currentTarget.closest('.tile')?.querySelector('.hud-role');
    if (roleShort && (!chip || getComputedStyle(chip).display === 'none')) setRolePop((open) => !open);
    else onDetail(a);
  };
  useEffect(() => {
    if (replaying || !thought || !visible || leaving) return;
    setShownThought(true);
    const timer = setTimeout(() => setShownThought(false), 2600);
    return () => clearTimeout(timer);
  }, [mood, visible, leaving, replaying]);
  const moderatorStar =
    !isHuman &&
    m.moderator === a &&
    html`<span class="mod-star" title="Moderator" role="img" aria-label="Moderator"
      ><svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M12 2l3 7 7 .6-5.3 4.7 1.6 7.2L12 17.8 5.7 21.5l1.6-7.2L2 9.6 9 9z" /></svg
    ></span>`;
  const bg = ag.background
    ? `backgrounds/${ag.background}.webp`
    : BACKGROUNDS[[...ag.id].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 0) % BACKGROUNDS.length];
  const tileBtns = html`<span class="tile-btns">
    <button
      class="tbtn"
      aria-label=${'Spotlight ' + ag.name}
      title=${replaying ? 'Spotlight' : 'Spotlight for 25 seconds'}
      aria-pressed=${pinned}
      onClick=${() => onPin(a)}
    >
      <${Icon} d=${ICON.pin} size=${14} /><span>${pinned ? 'Pinned' : 'Pin'}</span>
    </button>
    ${!isHuman &&
    !replaying &&
    !ended &&
    html`<button
      class="tbtn"
      disabled=${!live?.sessionId}
      title=${showingTerminal ? 'Stop showing harness' : 'Show harness terminal (view only)'}
      aria-label=${(showingTerminal ? 'Stop showing harness of ' : 'Show harness terminal, view only, of ') + ag.name}
      aria-pressed=${showingTerminal}
      onClick=${() => onStage(showingTerminal ? null : a)}
    >
      <${Icon} d=${ICON.term} size=${14} /><span>${showingTerminal ? 'Stop' : 'Harness'}</span>
    </button>`}
    ${!isHuman &&
    !ended &&
    onNote &&
    html`<button
      class="tbtn"
      title="Private message"
      aria-label=${'Private message to ' + ag.name}
      onClick=${() => onNote(a)}
    >
      <${Icon} d=${ICON.note} size=${14} /><span>Note</span>
    </button>`}
  </span>`;
  return html`<li
    ref=${tile}
    hidden=${hidden}
    class=${'tile mood-' +
    mood +
    (isHuman ? ' is-human' : '') +
    (avatarMode === '3d' ? ' mode-3d' : ' mode-2d') +
    (spotlight ? ' spotlight' : '') +
    (talking ? ' speaking' : '') +
    (presenting ? ' shared' : '') +
    (leaving ? ' leaving' : '') +
    (reveal ? ' show-btns' : '') +
    (!visible ? ' call-offscreen' : '')}
    style=${{ backgroundImage: tileBackground(BASE + bg) }}
    onClick=${(e) => {
      if (!isHuman && !replaying && !leaving && !e.target.closest('button') && !window.getSelection()?.toString()) {
        // Touch has no hover: a tap shows the tile's actions, the name still opens the details.
        if (matchMedia('(hover: none)').matches) setReveal((shown) => !shown);
        else onDetail(a);
      }
    }}
    inert=${leaving || undefined}
  >
    ${!isHuman &&
    !leaving &&
    html`<${TileActivity}
      activity=${activity}
      harness=${activity?.harness ?? ag.preferredCli}
      live=${!replaying}
      showMissing=${true}
      visible=${visible && pageVisible}
      talking=${talking}
      waiting=${waitingOn}
      delegated=${delegatedTo}
      stalled=${mood === 'stuck'}
      actions=${tileBtns}
      role=${roleShort}
    />`}
    ${use3D
      ? html`<${CharacterTile}
          key=${ag.avatar || ag.id}
          agent=${ag}
          fitFrame=${true}
          isHuman=${isHuman}
          fallbackSrc=${avatar2dSrc}
          visible=${visible}
          leaving=${leaving}
          quality=${quality === 'avatar' ? 'high' : quality}
          pose=${isHuman ? (talking ? 'speaking' : 'listening') : pose}
          speech=${speech}
          talking=${talking}
          speaker=${speaker}
          tiles=${tiles}
          motion=${motion}
          mouthLevel=${audio.level}
          glance=${glance}
          layout=${layout}
          replayTime=${replayTime}
        />`
      : html`<${AnimatedAvatar}
          src=${avatar2dSrc}
          name=${ag.name}
          mood=${talking
            ? 'speaking'
            : mood === 'speaking' || (mood === 'working' && !activity?.active)
              ? 'idle'
              : mood}
        />`}
    ${leaving ? html`<span class="call-particles" aria-hidden="true"></span>` : null}
    ${thought &&
    (shownThought || mood === 'waiting') &&
    visible &&
    !leaving &&
    html`<span
      class=${mood === 'waiting' && !shownThought ? 'call-thought call-wait' : 'call-thought'}
      key=${mood}
      aria-hidden="true"
      >${thought}</span
    >`}
    <span class="tile-bar">
      <span class="tile-who">
        <span class=${'tile-state st-' + mood} title=${leaving ? 'Leaving' : label}>
          ${leaving ? 'Leaving' : label === 'Waiting for a turn' ? 'Waiting' : label}
        </span>
        ${replaying || isHuman
          ? html`<strong class="name">${moderatorStar}${ag.name}</strong>`
          : html`<button type="button" class="name" aria-label=${'Activity for ' + ag.name} onClick=${openName}>
              ${moderatorStar}${ag.name}
            </button>`}
        ${rolePop &&
        html`<span class="tile-role-pop" role="dialog" aria-label=${ag.name + ' role'}>
          <strong>${roleShort}</strong>
          ${ag.role !== roleShort && html`<span>${ag.role.slice(roleShort.length + 1).trim()}</span>`}
          <button type="button" class="btn small" onClick=${() => (setRolePop(false), onDetail(a))}>Activity</button>
        </span>`}
      </span>
      ${leaving
        ? html`<span class="call-bubble"><span>Goodbye</span></span>`
        : talking &&
          html`<${TileCaption}
            text=${isHuman ? humanBubble || 'Talking…' : speech.text}
            rich=${isHuman ? humanBubble || 'Talking…' : inlineMarkdown(speech.text)}
          />`}
      <span class="spacer"></span>
      ${isHuman && ag.isSelf && html`<span class="badge human-badge">You</span>`}
      ${isHuman && !ag.isSelf && html`<span class="badge human-badge">Member</span>`} ${isHuman && tileBtns}
      ${!isHuman &&
      !leaving &&
      !ag.still &&
      html`<span class="tile-net">
        <${TileTests} activity=${activity} live=${!replaying} />
        <span class="net-row">
          <${TileHost} host=${!ag.host || ag.host === 'local' ? 'This computer' : ag.host} />
          ${!replaying && !ended && ping !== undefined && html`<${TileSignal} ping=${ping} />`}
        </span>
      </span>`}
    </span>
  </li>`;
}

/** One caption: who and what. On phones it is the "now speaking" card, so it carries the avatar and role. */
function CaptionLine({ who, ag, text }) {
  const role = ag?.role?.split(':')[0];
  return html`<img class="cap-av" src=${ag ? ag.avatarUrl || agentAvatar(ag) : initialsSvg(who)} alt="" />
    <span class="cap-who"><strong>${who}</strong>${role && html`<small class="cap-role">${role}</small>`}</span>
    <span class="cap-line">${inlineMarkdown(text)}</span>`;
}

/** Minutes and seconds since the meeting started, ticking once a second. */
function Elapsed({ since, visible }) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!visible) return;
    tick((x) => x + 1);
    const t = setInterval(() => tick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, [visible]);
  const s = Math.max(0, Math.round((Date.now() - since) / 1000));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return html`<span class="meta" aria-label="Elapsed time">${h ? `${h}:` : ''}${mm}:${ss}</span>`;
}

export function LiveMeeting({ room, language = 'en', me = null, profile = null, avatarUrl = '', children }) {
  const {
    meeting,
    workspace: ws,
    agents,
    sessions: live,
    onAction,
    onClose,
    renderThread,
    threadControls,
    threadSubtitle,
  } = room;
  const { id: mid } = meeting;
  const [shared, setShared] = useState(null);
  const m = useMemo(() => ({ ...meeting, shared }), [meeting, shared]);
  const [replaying, setReplaying] = useState(false);
  const [captions, setCaptions] = useState(() => {
    try {
      return localStorage.getItem(CAPTIONS_KEY) !== 'off';
    } catch {
      return true;
    }
  });
  const toggleCaptions = () => {
    setCaptions((enabled) => {
      try {
        localStorage.setItem(CAPTIONS_KEY, enabled ? 'off' : 'on');
      } catch {}
      return !enabled;
    });
  };
  // Captions or speech bubbles, one or the other: captions put the line in a fixed slot under the tiles.
  const captionsForced = useCaptionsForced();
  const ended = m.state === 'ended';
  const [err, setErr] = useState('');
  const [to, setTo] = useState('');
  const [avatarMode, setAvatarMode] = useState(() => {
    try {
      const saved = localStorage.getItem(AVATAR_MODE_KEY);
      if (saved === '2d' || saved === '3d') return saved;
    } catch {}
    return '3d';
  });
  const toggleAvatarMode = () => {
    setAvatarMode((cur) => {
      const next = cur === '3d' ? '2d' : '3d';
      try {
        localStorage.setItem(AVATAR_MODE_KEY, next);
      } catch {}
      return next;
    });
  };
  const [selfSpoken, setSelfSpoken] = useState(null);
  const spokenTimer = useRef(null);
  const selfUsername = me?.username || 'owner';
  const selfId = `user:${selfUsername}`;
  const selfHuman = useMemo(
    () => ({
      id: selfId,
      isHuman: true,
      isSelf: true,
      username: selfUsername,
      name: profile?.name || me?.username || 'You',
      role: profile?.role || 'Host',
      avatarUrl: avatarUrl || '',
    }),
    [selfId, selfUsername, profile?.name, profile?.role, me?.username, avatarUrl]
  );
  const [tab, setTab] = useState('Thread');
  const [threadSettings, setThreadSettings] = useState(false);
  const threadControlsButton = useRef(null);
  const [detail, setDetail] = useState(null);
  const recapControl = useRef(null);
  const [panel, setPanel] = useState(false);
  const [focus, setFocus] = useState(false);
  // Speaker view never shows the card: the spotlight is wide enough for the line in its own tile.
  const captionsOn = (captions || captionsForced) && !focus;
  const [focusSide, setFocusSide] = useState(false);
  const [focusFit, setFocusFit] = useState({ cols: 1, rows: 3 });
  const [participantPage, setParticipantPage] = useState(0);
  const [gridPer, setGridPer] = useState(100);
  const [gridPage, setGridPage] = useState(0);
  const swipe = useRef(null);
  // Phones show the meeting upright only; where the browser allows it (installed app, fullscreen), hold it there.
  useEffect(() => {
    window.screen?.orientation?.lock?.('portrait').catch(() => {});
  }, []);
  const [pin, setPin] = useState(null);
  const [toast, setToast] = useState(null);
  const [reaction, setReaction] = useState(null);
  const [glance, setGlance] = useState(null);
  const [celebration, setCelebration] = useState(false);
  const [departures, setDepartures] = useState([]);
  const [queued, setQueued] = useState([]);
  const [liveSpeech, setSpeech] = useState(null);
  const [pageVisible, setPageVisible] = useState(() => !document.hidden);
  const replay = useReplay(m, ended, pageVisible);
  const frame = replaying ? replayFrame(replay.model, replay.time) : null;
  const speech = frame ? frame.speech : liveSpeech;
  const feed = useMeetingActivity(mid, !ended);
  const [galleryOnly, setGalleryOnly] = useState(false);
  const {
    view: sharedScreen,
    pinned: screenPinned,
    setPin: setScreenPin,
  } = useSharedScreen(replaying ? null : m, feed, live, pageVisible);
  const screen = galleryOnly ? null : sharedScreen;
  const pinScreen = (view) => {
    setGalleryOnly(false);
    setScreenPin(view);
  };
  const [device, setDevice] = useState(appearance);
  const [audio] = useState(createMeetingAudio);
  const [replayAudio] = useState(createMeetingAudio);
  const [replayMuted, setReplayMuted] = useState(true);
  const sound = useMemo(
    () => (replaying ? { ...device.meetingSound, muted: replayMuted } : device.meetingSound),
    [device.meetingSound, replaying, replayMuted]
  );
  const roomAudio = replaying ? replayAudio : audio;
  const soundAvailable = !!(navigator.locks && globalThis.AudioContext);
  const soundActive = !!m && (!ended || replaying);
  const reduced = useReducedMotion();
  const motion = !reduced && pageVisible;
  const speechMotion = useRef(motion);
  speechMotion.current = motion;
  const tiles = useRef(new Map());
  const gallery = useRef(null);
  const positions = useRef(new Map());
  const previous = useRef(null);
  const help = useRef(null);
  const flight = useRef(null);
  const confettiCanvas = useRef(null);
  const subtitle = useRef(null);
  const pinControl = useRef(null);
  const header = useRef(null);
  const meetingRoot = useRef(null);
  const [asking, setAsking] = useState(new Set()); // session ids with an approval waiting
  useEffect(() => {
    if (!m || ended) return;
    const load = () =>
      api('api/approvals')
        .then(
          (r) =>
            r.ok &&
            setAsking(new Set((r.json.data.approvals ?? []).filter((x) => x.kind !== 'idle').map((x) => x.sessionId)))
        )
        .catch(() => {});
    load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [!!m, ended]);
  const drawerTrigger = useRef(null);
  const drawerClose = useRef(null);

  const who = m.participants.join(',');

  useLayoutEffect(() => {
    if (panel) drawerClose.current?.focus();
  }, [panel, tab, detail, threadSettings]);

  useLayoutEffect(() => {
    const visibility = () => {
      audio.visibility();
      replayAudio.visibility();
      setPageVisible(!document.hidden);
    };
    const storage = (event) => {
      if (event.key === APPEARANCE_KEY || event.key === null) setDevice(appearance());
    };
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('storage', storage);
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('storage', storage);
      audio.destroy();
      replayAudio.destroy();
    };
  }, []);
  useLayoutEffect(() => roomAudio.configure(sound), [roomAudio, sound]);
  useLayoutEffect(() => {
    if (!soundActive || !soundAvailable || sound.muted) return;
    document.addEventListener('click', roomAudio.gesture);
    document.addEventListener('keydown', roomAudio.gesture);
    return () => {
      document.removeEventListener('click', roomAudio.gesture);
      document.removeEventListener('keydown', roomAudio.gesture);
    };
  }, [roomAudio, soundActive, soundAvailable, sound.muted]);
  const toggleSound = (event) => {
    if (!soundActive || !soundAvailable) return;
    const next = { ...sound, muted: !sound.muted };
    roomAudio.configure(next);
    roomAudio.gesture(event);
    if (replaying) setReplayMuted(next.muted);
    else {
      setDevice({ ...device, meetingSound: next });
      saveAppearance({ meetingSound: { muted: next.muted } });
    }
  };
  useLayoutEffect(() => {
    if (!replaying || !replay.playing || sound.muted || !pageVisible || speech?.phase !== 'line') return;
    const ms = (speech.end - replay.time) / replay.speed;
    replayAudio.say({ ...speech, ms }, language, () => {}, replay.speed);
    return replayAudio.stopVoice;
  }, [replaying, replay.playing, replay.speed, speech, sound, pageVisible, language]);
  useEffect(() => {
    if (!pin || replaying) return;
    const timer = setTimeout(() => setPin(null), 25000);
    return () => clearTimeout(timer);
  }, [pin, replaying]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(timer);
  }, [toast]);
  useEffect(() => {
    if (!reaction) return;
    const timer = setTimeout(() => setReaction(null), 2600);
    return () => clearTimeout(timer);
  }, [reaction]);
  useEffect(() => {
    if (!departures.length) return;
    const timer = setTimeout(() => setDepartures([]), motion ? 2700 : 0);
    return () => clearTimeout(timer);
  }, [departures, motion]);
  useLayoutEffect(() => {
    if (!m) return;
    const old = previous.current;
    previous.current = m;
    if (replaying) return;
    if (!old) {
      const latest = m.turns.findLast((turn) => m.participants.includes(turn.by));
      if (latest) setQueued(enqueueSpeech([], [latest], m.participants));
      return;
    }
    const gone = old.participants.filter((a) => !m.participants.includes(a));
    if (gone.length) {
      if (motion) setDepartures((cur) => [...new Set([...cur, ...gone])]);
      setToast({ text: gone.map((a) => agents.get(a)?.name ?? a).join(', ') + ' left the meeting.' });
    }
    if (old.state !== 'ended' && m.state === 'ended') {
      audio.finish();
      setToast({ text: 'The meeting has ended.' });
      if (m.decisions.length && motion) setCelebration(true);
    }
    const seen = new Set(old.turns.map((turn) => turn.id));
    const fresh = m.turns.filter((turn) => !seen.has(turn.id));
    if (m.state !== 'ended' && fresh.some((turn) => m.participants.includes(turn.by) && !turn.skipped))
      audio.ring('finished');
    if (fresh.length) setQueued((q) => enqueueSpeech(q, fresh, m.participants));
  }, [m]);
  useEffect(() => {
    if (!celebration) return;
    if (!motion) {
      setCelebration(false);
      return;
    }
    const stop = confetti(confettiCanvas.current);
    const timer = setTimeout(() => setCelebration(false), 1800);
    return () => {
      clearTimeout(timer);
      stop?.();
    };
  }, [celebration, motion]);

  const line = replaying ? null : queued[0];
  const inRoom = m?.participants.includes(line?.by);
  useLayoutEffect(() => {
    if (!line || !pageVisible) {
      setSpeech(null);
      return;
    }
    const next = () => setQueued((q) => q.slice(1));
    if (!inRoom) {
      next();
      return;
    }
    let timer;
    let disposed = false;
    let browser = false;
    let read = false;
    const advance = () => {
      if (disposed) return;
      clearTimeout(timer);
      audio.stopVoice();
      setSpeech(null);
      if (line.settle && speechMotion.current) timer = setTimeout(next, SETTLE_MS);
      else next();
    };
    const show = () => {
      setSpeech({ ...line, phase: 'line' });
      browser = audio.say(line, language, () => {
        browser = false;
        if (read) advance();
      });
      timer = setTimeout(() => {
        read = true;
        if (!browser) advance();
        else {
          // Keep the bubble up for a slow voice, with a deadline for engines that never finish.
          timer = setTimeout(() => audio.stopVoice(), Math.max(1000, 16_000 - line.ms));
        }
      }, line.ms);
    };
    if (line.breath && speechMotion.current) {
      setSpeech({ ...line, phase: 'breath' });
      timer = setTimeout(show, BREATH_MS);
    } else show();
    return () => {
      disposed = true;
      clearTimeout(timer);
      audio.stopVoice();
    };
  }, [line, inRoom, pageVisible, language]);

  const thoughts = useRef({ seen: new Map(), count: 0 });
  useEffect(() => {
    if (!soundActive || replaying) return;
    const { seen } = thoughts.current;
    for (const by of m.participants) {
      const thought = feed.agents[by]?.thought;
      if (!thought || thought === seen.get(by)) continue;
      seen.set(by, thought);
      if (++thoughts.current.count % 5 === 0 && !line) audio.mumble(by);
    }
  }, [soundActive, replaying, who, feed.agents, line]);

  useEffect(
    () => () => {
      clearTimeout(spokenTimer.current);
    },
    []
  );

  const speaker =
    frame?.speaker ||
    (inRoom && speech?.by) ||
    m.discussionSpeaker ||
    (m && (m.state === 'running' || m.state === 'closing') && m.waiting[0]) ||
    '';
  const participants = replaying ? replay.model.participants : (m?.participants ?? []);
  const humanParticipants = useMemo(() => (replaying ? [] : [selfHuman]), [replaying, selfHuman]);
  const humanById = useMemo(() => new Map(humanParticipants.map((h) => [h.id, h])), [humanParticipants]);
  const allParticipantIds = useMemo(
    () => [...humanParticipants.map((h) => h.id), ...participants],
    [humanParticipants, participants]
  );
  const pinned = allParticipantIds.includes(pin?.id) ? pin.id : '';
  const presenter = screen?.kind === 'live' ? screen.agent : null;
  const activeSpeaker = speaker === 'human' && !replaying ? selfId : speaker;
  const lastSpeaker = useStickySpeaker(activeSpeaker, (id) => allParticipantIds.includes(id) && !humanById.has(id));
  const spotlight =
    presenter ||
    pinned ||
    (allParticipantIds.includes(lastSpeaker) && lastSpeaker) ||
    (focus && (allParticipantIds.find((id) => !humanById.has(id)) ?? allParticipantIds[0])) ||
    '';
  const leavingIds =
    !replaying && motion && m
      ? [...new Set([...departures, ...(previous.current?.participants ?? [])])].filter(
          (a) => !m.participants.includes(a)
        )
      : [];
  const order = m ? [...humanParticipants.map((h) => h.id), ...participants, ...leavingIds] : [];
  const firstCamera = presenter || pinned || (focus || screen ? screen?.agent || spotlight : null);
  if (firstCamera) {
    const i = order.indexOf(firstCamera);
    if (i > 0) order.unshift(...order.splice(i, 1));
  }
  const focusLayout = focus && !screen && order.length > 0;
  const otherCount = Math.max(0, order.length - 1);
  const focusColumns = focusSide && !panel ? Math.min(focusFit.cols, otherCount || 1) : 1;
  const participantsPerPage = focusColumns * (focusSide ? focusFit.rows : 3);
  const pageCount = Math.max(1, Math.ceil(otherCount / participantsPerPage));
  const page = Math.min(participantPage, pageCount - 1);
  const pageStart = page * participantsPerPage + 1;
  const pageEnd = Math.min(order.length, pageStart + participantsPerPage);
  const showPager = focusLayout && pageCount > 1;
  // Grid view pages instead of shrinking tiles under their minimum height (gridPageSize); swipe or arrows turn.
  const gridLayout = !focus && !screen && order.length > 0;
  const gridPages = gridLayout ? Math.max(1, Math.ceil(order.length / gridPer)) : 1;
  const gridPageNow = Math.min(gridPage, gridPages - 1);
  const gridStart = gridPageNow * gridPer;
  const gridEnd = Math.min(order.length, gridStart + gridPer);
  const shownCount = gridPages > 1 ? gridEnd - gridStart : order.length;
  const turnPage = (step) => {
    if (gridPages > 1) setGridPage(Math.max(0, Math.min(gridPages - 1, gridPageNow + step)));
    else if (showPager) setParticipantPage(Math.max(0, Math.min(pageCount - 1, page + step)));
  };

  useLayoutEffect(() => {
    if (!focusLayout) return;
    const el = gallery.current;
    const measure = () => {
      const minSideWidth = panel && window.innerWidth > 900 ? 560 : 800;
      // A wide or landscape box puts the others beside the camera; a phone landscape is short, not narrow.
      const w = el.clientWidth;
      const h = el.clientHeight;
      setFocusSide(w >= minSideWidth || (w >= 480 && w > h * 1.6));
      const gap = parseFloat(getComputedStyle(el).getPropertyValue('--focus-gap')) || 0;
      const fit = focusSideFit(otherCount, w, h, gap, panel ? 1 : 2);
      setFocusFit((old) => (old.cols === fit.cols && old.rows === fit.rows ? old : fit));
      el.style.setProperty('--focus-camera-width', `${fit.camera}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [focusLayout, panel, otherCount]);
  useEffect(() => {
    setParticipantPage((current) => (focus ? Math.min(current, pageCount - 1) : 0));
  }, [focus, pageCount]);
  useEffect(() => {
    if (!motion || speaker || !m || m.state === 'ended') return;
    const timer = setInterval(() => {
      const idle = [...tiles.current].filter(
        ([, el]) => el.matches('.mood-idle:not(.call-offscreen)') && el.querySelector('canvas:not([hidden])')
      );
      if (idle.length) setGlance({ id: idle[Math.floor(Math.random() * idle.length)][0] });
    }, 9000);
    return () => clearInterval(timer);
  }, [speaker, motion, m?.state]);

  const layout = JSON.stringify([
    order,
    spotlight,
    focus,
    panel,
    !!screen,
    leavingIds,
    page,
    focusSide,
    gridPageNow,
    gridPer,
  ]);
  // Zoom-style gallery: tiles take the size that fills the room for this many people. Runs before the FLIP effect below.
  useLayoutEffect(() => {
    const el = gallery.current;
    if (!el?.classList.contains('fit')) return;
    const fit = () => {
      const count = el.querySelectorAll(':scope > .tile:not([hidden])').length;
      if (!count) return;
      // Tiles keep 16:9, so a short screen gets smaller tiles (or one row) instead of stretched letterboxes.
      const gap = parseFloat(getComputedStyle(el).columnGap) || 0;
      const phone = matchMedia('(max-width: 768px)').matches;
      const per = gridPageSize(order.length, el.clientWidth, el.clientHeight, gap, phone);
      setGridPer(per);
      const height = el.clientHeight - (per < order.length ? GRID_PAGER_H : 0);
      const { cols, width } = galleryLayout(count, el.clientWidth, height, gap, 16 / 9);
      el.style.setProperty('--tile-w', `${width}px`);
      el.style.setProperty('--fit-cols', String(cols));
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(el);
    return () => observer.disconnect();
  }, [layout]);
  useLayoutEffect(() => {
    const prior = positions.current;
    positions.current = new Map();
    const animations = [];
    for (const [a, el] of tiles.current) {
      if (el.hidden) continue;
      const rect = el.getBoundingClientRect();
      positions.current.set(a, rect);
      if (replaying || !motion || !el.animate || el.classList.contains('leaving')) continue;
      const old = prior.get(a);
      if (!old) {
        animations.push(
          el.animate(
            [
              { opacity: 0, scale: '.92' },
              { opacity: 1, scale: '1' },
            ],
            350
          )
        );
        continue;
      }
      const dx = old.left - rect.left;
      const dy = old.top - rect.top;
      const sx = rect.width ? old.width / rect.width : 1;
      const sy = rect.height ? old.height / rect.height : 1;
      if (dx || dy || sx !== 1 || sy !== 1) {
        animations.push(
          el.animate([{ transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})` }, { transform: 'none' }], {
            duration: 340,
            easing: 'ease-out',
          })
        );
      }
    }
    return () => animations.forEach((animation) => animation.cancel());
  }, [layout, motion, replaying]);
  useLayoutEffect(() => {
    pinControl.current?.focus({ preventScroll: true });
    pinControl.current = null;
  }, [pin]);

  const lastTurn = m?.turns.at(-1);
  const humanFlight = lastTurn?.by === 'human' ? m.turns.length : 0;
  const agentFlight = speech?.breath && speech.phase === 'line' ? speech : null;
  const lastHumanFlight = useRef(undefined);
  const didMountFlight = useRef(false);
  const flightFrom = agentFlight?.by;
  const flightTo = m?.waiting.find((a) => a !== flightFrom) ?? m?.queue.find((a) => a !== flightFrom);
  useLayoutEffect(() => {
    const human = didMountFlight.current && humanFlight && humanFlight !== lastHumanFlight.current;
    lastHumanFlight.current = humanFlight;
    didMountFlight.current ||= !!m;
    if (replaying || (!human && !flightFrom) || !motion || !flight.current?.animate) return;
    const source = human ? header.current : tiles.current.get(flightFrom);
    const destination = tiles.current.get(flightTo) ?? (subtitle.current?.hidden ? header.current : subtitle.current);
    if (source?.hidden || destination?.hidden) return;
    const from = source?.getBoundingClientRect();
    const to = destination?.getBoundingClientRect();
    if (!from || !to) return;
    const animation = flight.current.animate(
      [
        { opacity: 1, transform: `translate(${from.left + from.width / 2}px, ${from.top + from.height / 2}px)` },
        { opacity: 0, transform: `translate(${to.left + to.width / 2}px, ${to.top + to.height / 2}px)` },
      ],
      { duration: 900, easing: 'ease-in-out' }
    );
    return () => animation.cancel();
  }, [agentFlight, humanFlight, motion, replaying]);

  const act = async (action, body) => {
    setErr('');
    if (action === 'share') {
      setShared(body?.agentId ?? null);
      return { ok: true };
    }
    if (action === 'react') {
      setReaction({ emoji: body.emoji, at: Date.now() });
      return { ok: true };
    }
    if (action === 'end') {
      onClose();
      return { ok: true };
    }
    const r = await onAction(action, body);
    if (!r.ok) setErr(errorText(r, 'That did not work.'));
    return r;
  };
  const [armedEnd, setArmedEnd] = useState(false);
  const [armedStop, setArmedStop] = useState(false);
  const stopAgents = () => {
    setArmedStop(false);
    void act('stop');
  };
  useEffect(() => {
    if (!armedEnd && !armedStop) return;
    const t = setTimeout(() => {
      setArmedEnd(false);
      setArmedStop(false);
    }, 4000);
    return () => clearTimeout(t);
  }, [armedEnd, armedStop]);
  const select = (a) => {
    if (document.activeElement?.closest('.tile, .meet-agents')) pinControl.current = document.activeElement;
    setPin(pinned === a ? null : { id: a });
  };
  const openDetail = (a) => {
    setDetail(a);
    setTab('Activity');
    setPanel(true);
  };
  const toggleTranscript = () => {
    if (panel && tab === 'Transcript') setPanel(false);
    else {
      setTab('Transcript');
      setPanel(true);
    }
  };
  const toggleRecap = () => {
    if (panel && tab === 'Recap') {
      setPanel(false);
      recapControl.current?.focus();
    } else {
      setTab('Recap');
      setPanel(true);
    }
  };
  const openReplay = () => {
    setPin(null);
    setQueued([]);
    setCelebration(false);
    setTab('Transcript');
    setReplaying(true);
  };
  const states = {
    ...(frame?.states ??
      Object.fromEntries(
        (m ? [...m.participants, ...leavingIds] : []).map((a) => [
          a,
          tileState(
            m,
            a,
            live[a],
            feed.agents[a]?.needsApproval || asking.has(live[a]?.sessionId),
            inRoom ? speech?.by : null,
            feed.agents[a]
          ),
        ])
      )),
    ...Object.fromEntries(
      humanParticipants.map((h) => {
        if (h.isSelf) {
          if (selfSpoken) {
            return [h.id, { mood: 'speaking', label: 'Speaking', pose: 'talk', bubble: selfSpoken.text }];
          }
          return [h.id, { mood: 'idle', label: 'In room', pose: 'idle' }];
        }
        if (h.typing || h.speakingText) {
          return [
            h.id,
            {
              mood: 'speaking',
              label: h.typing ? 'Talking…' : 'Speaking',
              pose: 'talk',
              bubble: h.speakingText || 'Typing…',
            },
          ];
        }
        return [h.id, { mood: 'idle', label: 'In room', pose: 'idle' }];
      })
    ),
  };
  const urgent = urgencyOrder(participants, states);
  const alerting = urgent.filter((a) => states[a].mood === 'needs' || states[a].mood === 'stuck');
  const priorAlerts = useRef(null);
  useLayoutEffect(() => {
    if (!soundActive || replaying) return;
    if (priorAlerts.current && alerting.some((a) => !priorAlerts.current.has(a))) audio.ring('needs');
    priorAlerts.current = new Set(alerting);
  }, [soundActive, replaying, JSON.stringify(alerting)]);

  const onKey = (e) => {
    const target = e.target;
    if (e.key === 'Escape' && panel && !e.defaultPrevented && !help.current?.open && target.closest?.('.meeting')) {
      closeDrawer();
      e.preventDefault();
      return;
    }
    if (
      e.defaultPrevented ||
      e.isComposing ||
      e.repeat ||
      e.altKey ||
      e.ctrlKey ||
      e.metaKey ||
      (e.shiftKey && e.key !== '?') ||
      help.current?.open ||
      target.closest?.('.meeting-activity-details, .activity-tree, .screen-scroll') ||
      target.isContentEditable ||
      target.closest?.('input, textarea, select, [role="textbox"]')
    )
      return;
    const key = e.key.toLowerCase();
    if (key === ' ' && replaying) {
      if (target.closest?.('button, a, summary, [role="button"]')) return;
      replay.toggle();
    } else if (key === 'm' && soundActive && soundAvailable) toggleSound(e);
    else if (key === 't') toggleTranscript();
    else if (key === 'r' && ended) toggleRecap();
    else if (key === 'l') {
      if (panel && tab === 'Agents') {
        setPanel(false);
      } else {
        setTab('Agents');
        setPanel(true);
      }
    } else if (key === 'g') setFocus(!focus);
    else if (key === 'c') toggleCaptions();
    else if (key === '?') help.current?.showModal();
    else if ((key === 'j' || key === 'k') && urgent.length) {
      select(stepSpotlight(urgent, spotlight, key === 'j' ? 1 : -1));
    } else return;
    e.preventDefault();
  };
  const keyHandler = useRef(null);
  keyHandler.current = m ? onKey : null;
  useEffect(() => {
    const key = (e) => keyHandler.current?.(e);
    let frameFocus;
    const dismissOutside = (target) => {
      for (const d of document.querySelectorAll('details.mpop[open]')) {
        if (!d.contains(target)) d.open = false;
      }
    };
    const onOutside = (e) => dismissOutside(e.target);
    const dismissOnFrameFocus = () => {
      clearTimeout(frameFocus);
      // A click in a shared terminal reaches only the iframe document.
      frameFocus = setTimeout(() => {
        if (document.activeElement?.matches('.term-frame')) dismissOutside(document.activeElement);
      });
    };
    const onEsc = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      for (const d of document.querySelectorAll('details.mpop[open]')) {
        const restoreFocus = d.contains(document.activeElement);
        d.open = false;
        if (restoreFocus) d.querySelector('summary')?.focus();
        e.preventDefault();
      }
    };
    document.addEventListener('keydown', onEsc);
    document.addEventListener('keydown', key);
    document.addEventListener('pointerdown', onOutside, true);
    document.addEventListener('click', onOutside, true);
    window.addEventListener('blur', dismissOnFrameFocus);
    return () => {
      document.removeEventListener('keydown', key);
      document.removeEventListener('keydown', onEsc);
      document.removeEventListener('pointerdown', onOutside, true);
      document.removeEventListener('click', onOutside, true);
      window.removeEventListener('blur', dismissOnFrameFocus);
      clearTimeout(frameFocus);
    };
  }, []);

  useLayoutEffect(() => {
    const room = meetingRoot.current;
    const viewport = window.visualViewport;
    if (!room || !viewport) return;
    let frame;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const panel = room.querySelector('.live-thread-panel');
        const editing =
          panel?.contains(document.activeElement) &&
          document.activeElement.matches('textarea, input, [contenteditable="true"]');
        const keyboard =
          viewport.scale === 1 &&
          window.innerHeight - viewport.height > 100 &&
          (editing || (panel && room.hasAttribute('data-live-keyboard')));
        room.toggleAttribute('data-live-keyboard', !!keyboard);
        if (keyboard) {
          const available = viewport.offsetTop + viewport.height - room.getBoundingClientRect().top;
          room.style.setProperty('--live-keyboard-height', `${Math.max(0, Math.floor(available))}px`);
        } else {
          room.style.removeProperty('--live-keyboard-height');
        }
      });
    };
    viewport.addEventListener('resize', update);
    viewport.addEventListener('scroll', update);
    room.addEventListener('focusin', update);
    room.addEventListener('focusout', update);
    update();
    return () => {
      cancelAnimationFrame(frame);
      viewport.removeEventListener('resize', update);
      viewport.removeEventListener('scroll', update);
      room.removeEventListener('focusin', update);
      room.removeEventListener('focusout', update);
    };
  }, [panel, tab]);

  const name = useCallback((a) => (a === 'human' ? 'You' : (agents.get(a)?.name ?? a)), [agents]);
  /** The summary and decisions, in the Decisions panel and the recap. */
  const outcome = () =>
    html`${m.summary &&
    html`<div class="dec-card">
      <h3 class="dec-label">Summary</h3>
      <${Body} text=${m.summary} agents=${agents} />
    </div>`}
    ${m.decisions.length > 0 &&
    html`<h3 class="dec-label">Decisions · ${m.decisions.length}</h3>
      <ol class="dec-list">
        ${m.decisions.map(
          (d, i) =>
            html`<li key=${i}>
              <span class="dec-check" aria-hidden="true"><${Icon} d=${ICON.decisions} size=${14} /></span>
              <${Body} text=${d} agents=${agents} />
            </li>`
        )}
      </ol>`}`;
  /** One turn as a Mattermost post: avatar, name and round, then the text with its Markdown. */
  const post = (t, i) => {
    const ag = agents.get(t.by) ?? { id: t.by, name: t.by };
    return html`<li key=${i} class=${'turn' + (t.by === 'human' ? ' mine' : '')}>
      ${t.by === 'human'
        ? html`<span class="turn-av turn-av-me" aria-hidden="true">Y</span>`
        : html`<img
            class="turn-av"
            src=${ag.still ? BASE + ag.still : agentAvatar(ag)}
            alt=""
            width="32"
            height="32"
          />`}
      <div class="turn-main">
        <div class="meet-message-meta">
          <strong class="msg-who">${name(t.by)}</strong>
          <span class="meta"
            >${t.round
              ? `Round ${t.round}`
              : new Date(t.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span
          >
        </div>
        ${t.skipped
          ? html`<em class="meta">Skipped (${t.skipped})</em>`
          : t.pass
            ? html`<em class="meta">Passed</em>`
            : html`<${Body} text=${t.text} agents=${agents} />`}
      </div>
    </li>`;
  };
  const copy = useCallback(async (text, label) => {
    try {
      await navigator.clipboard.writeText(text);
      setToast({ text: `${label} copied.` });
    } catch {
      setToast({ text: `Could not copy ${label.toLowerCase()}.` });
    }
  }, []);
  const copyTranscript = useCallback(
    () =>
      copy(
        m.turns
          .filter((t) => !t.skipped && !t.pass)
          .map((t) => `${name(t.by)}: ${t.text}`)
          .join('\n\n'),
        'Transcript'
      ),
    [m, name, copy]
  );

  const liveStage = !ended && m.shared && live[m.shared]?.sessionId;
  const shareTerminal = async (agentId) => {
    const result = await act('share', agentId ? { agentId } : {});
    if (result.ok) pinScreen(null);
  };
  const modeLabel = MODES.find(([v]) => v === m.mode)?.[1] ?? m.mode;

  const toggleDrawer = (targetTab, trigger) => {
    if (trigger) drawerTrigger.current = trigger;
    setThreadSettings(false);
    if (panel && tab === targetTab) {
      setPanel(false);
    } else {
      setTab(targetTab);
      setPanel(true);
    }
  };
  const closeDrawer = () => {
    if (panel && tab === 'Thread' && threadSettings) {
      setThreadSettings(false);
      requestAnimationFrame(() => threadControlsButton.current?.focus());
      return;
    }
    setPanel(false);
    requestAnimationFrame(() => drawerTrigger.current?.focus());
  };

  /** A toolbar button that opens a small menu above it (a native <details>, closed on outside click / Esc / pick). */
  const pop = (icon, label, body, extraClass = '') =>
    html`<details
      class=${'mpop' + (label === 'More' ? ' live-more' : '')}
      onToggle=${(e) => {
        if (!e.currentTarget.open) return;
        for (const d of document.querySelectorAll('details.mpop[open]')) {
          if (d !== e.currentTarget) d.open = false;
        }
      }}
    >
      <summary class=${'mbtn' + (extraClass ? ' ' + extraClass : '')} title=${label} aria-label=${label}>
        <span class="mbtn-ic"><${Icon} d=${icon} size=${18} /></span><span class="mbtn-l">${label}</span>
      </summary>
      <div class=${'mpop-menu' + (label === 'More' ? ' live-more-menu' : '')}>
        ${label === 'More' &&
        html`<header class="live-more-head">
          <h2>Meeting controls</h2>
          <button class="icon-btn" type="button" aria-label="Close meeting controls" onClick=${closePop}>
            <${Icon} d=${ICON.close} size=${18} />
          </button>
        </header>`}
        ${body}
      </div>
    </details>`;
  const closePop = (e) => {
    const d = e.currentTarget.closest('details');
    if (d) {
      d.open = false;
      d.querySelector('summary')?.focus();
    }
  };
  const tabLabel = (key) => {
    if (key === 'Agents') return `People (${allParticipantIds.length})`;
    if (key === 'Settings') return 'Thread controls';
    if (key === 'Tree') return 'Delegation tree';
    if (key === 'Decisions') return m.decisions.length ? `Decisions (${m.decisions.length})` : 'Decisions';
    return key;
  };
  const facts = ended && panel && tab === 'Recap' ? recapFacts(replay.model, name) : null;
  const needs =
    !ended &&
    urgent
      .filter((a) => states[a].mood === 'needs' || states[a].mood === 'stuck')
      .map((a) => `${name(a)} · ${states[a].mood === 'needs' ? 'approval' : 'stalled'}`)
      .join(' / ');
  const waitingOn = (a) =>
    m.state === 'running' && m.queue.includes(a)
      ? m.waiting
          .filter((id) => id !== a)
          .map(name)
          .join(', ')
      : '';
  const delegatedTo = (a) => {
    if (ended) return '';
    const targets = new Set(
      feed.tasks.filter((t) => t.from === a && (t.state === 'queued' || t.state === 'running')).map((t) => name(t.to))
    );
    return [...targets].join(', ');
  };
  const caption = captionsOn && (inRoom || replaying) && speech && speech.phase !== 'breath' ? speech : null;

  const threadOpen = panel && tab === 'Thread';

  return html`<div
    ref=${meetingRoot}
    class=${'meeting' +
    (threadOpen ? ' with-live-thread' : panel ? ' with-panel' : '') +
    (captionsOn ? ' captions-on' : '') +
    (!pageVisible ? ' call-hidden' : '') +
    (replaying ? ' replaying' : '')}
  >
    <div class="meet-rotate" role="status">
      <svg
        width="40"
        height="40"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.6"
        aria-hidden="true"
      >
        <rect x="7" y="2" width="10" height="20" rx="2" />
        <path d="M11 18h2" />
      </svg>
      <strong>Turn your phone upright</strong>
      <span>The meeting is laid out for a phone held upright.</span>
    </div>
    <div class="live-meeting-content">
      <header class="meet-head" ref=${header}>
        <button type="button" class="btn small meet-back-btn" aria-label="Close Live Room" onClick=${onClose}>
          <${Icon} d=${ICON.collapse} size=${18} /><span>#${m.channel}</span>
        </button>
        <span class=${'meet-dot mstate-' + m.state} aria-hidden="true"></span>
        <div class="meet-title">
          <h1 id="mt-title">${m.topic}</h1>
          <span class="meta" role="status">
            ${[
              ws?.name,
              modeLabel,
              replaying ? 'Replay' : STATE_LABEL[m.state],
              !replaying && m.round && `Round ${m.round}/${m.limits.maxRounds}`,
              m.moderator && `Mod: ${name(m.moderator)}`,
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
        </div>
        <span class="spacer"></span>
        ${!ended &&
        m.startedAt &&
        html`<span class=${'meet-pill' + (m.state === 'running' ? ' live' : '')}
          ><span class="meet-live-dot" aria-hidden="true"></span
          ><${Elapsed} since=${m.startedAt} visible=${pageVisible}
        /></span>`}
      </header>
      ${needs &&
      html`<p class="error meet-note meet-needs" role="status">
        <strong><${ActionDot} /> Needs you</strong> · ${needs}
      </p>`}
      ${err &&
      html`<div class="error meet-note meet-err" role="alert">
        <span>${err}</span>
        <button type="button" class="icon-btn" aria-label="Dismiss error" onClick=${() => setErr('')}>
          <${Icon} d=${ICON.close} size=${15} />
        </button>
      </div>`}
      ${replaying
        ? html`<p class="meta meet-note">${REPLAY_SOURCE}</p>`
        : ended && m.endedReason && html`<p class="meta meet-note">Ended: ${m.endedReason}.</p>`}

      <div class="meet-body">
        <section class="meet-main" aria-labelledby="mt-title">
          ${screen &&
          html`<${SharedScreen}
            view=${screen}
            presenter=${screen.agent && (agents.get(screen.agent) ?? { id: screen.agent, name: screen.agent })}
            name=${name}
            tasks=${feed.tasks}
            pinned=${screenPinned}
            setPin=${setScreenPin}
            motion=${motion}
            stopShare=${() => shareTerminal(null)}
            ended=${ended}
            data=${screen.agent && feed.agents[screen.agent]}
            live=${live}
          />`}
          <ul
            ref=${gallery}
            class=${'gallery' +
            (screen ? ' small' : focus ? ' call-focus' : ' fit') +
            (focusLayout && focusSide ? ' focus-side' : '') +
            (focusLayout && focusColumns === 2 && (pageEnd - pageStart) % 2 === 1 ? ' focus-odd-row' : '') +
            (showPager ? ' has-focus-pages' : '') +
            (gridPages > 1 ? ' grid-paged' : '') +
            ` n${Math.min(shownCount, 6)}`}
            onTouchStart=${(e) => swipeStart(swipe, e)}
            onTouchEnd=${(e) => swipeEnd(swipe, e, turnPage)}
            style=${{
              '--call-tiles': Math.max(1, focusLayout ? pageEnd - pageStart : otherCount),
              '--gallery-rows-wide': Math.ceil(shownCount / 3),
              '--gallery-rows-narrow': Math.ceil(shownCount / 2),
              '--focus-columns': focusColumns,
              '--focus-rows': Math.max(1, Math.ceil((pageEnd - pageStart) / focusColumns)),
            }}
            aria-label="Participants"
          >
            ${order.map(
              (a, i) =>
                html`<${Tile}
                  key=${a}
                  hidden=${(focusLayout && i > 0 && (i < pageStart || i >= pageEnd)) ||
                  (gridPages > 1 && (i < gridStart || i >= gridEnd))}
                  a=${a}
                  m=${m}
                  agents=${agents}
                  human=${humanById.get(a) ?? null}
                  live=${live[a]}
                  state=${states[a]}
                  tiles=${tiles}
                  pinned=${pinned === a}
                  spotlight=${spotlight === a}
                  onPin=${select}
                  onDetail=${openDetail}
                  activity=${ended ? null : feed.agents[a]}
                  ping=${feed.ping}
                  pageVisible=${pageVisible}
                  waitingOn=${waitingOn(a)}
                  delegatedTo=${delegatedTo(a)}
                  quality=${reduced ? 'avatar' : device.characterQuality}
                  avatarMode=${avatarMode}
                  motion=${motion}
                  audio=${audio}
                  speech=${inRoom || replaying ? speech : null}
                  replayTime=${replaying ? replay.time : undefined}
                  speaker=${speaker}
                  leaving=${leavingIds.includes(a)}
                  glance=${glance}
                  layout=${layout}
                  presenting=${screen?.agent === a}
                  showingTerminal=${screen?.kind === 'live' && screen.agent === a}
                  onStage=${shareTerminal}
                  onNote=${renderThread
                    ? (x) => {
                        setTo(x);
                        setTab('Thread');
                        setPanel(true);
                        queueMicrotask(() => document.getElementById('compose-thread')?.focus());
                      }
                    : undefined}
                />`
            )}
            ${gridPages > 1 &&
            html`<li class="grid-pager" key="grid-pages">
              <div class="focus-page-nav" role="group" aria-label="Participant pages">
                <button
                  type="button"
                  class="btn small"
                  aria-label="Previous participants"
                  disabled=${gridPageNow === 0}
                  onClick=${() => turnPage(-1)}
                >
                  <${Icon} d=${ICON.back} size=${16} />
                </button>
                <span class="grid-dots" role="status" aria-label=${`Page ${gridPageNow + 1} of ${gridPages}`}>
                  ${Array.from(
                    { length: gridPages },
                    (_, i) => html`<i key=${i} class=${i === gridPageNow ? 'on' : ''}></i>`
                  )}
                </span>
                <button
                  type="button"
                  class="btn small focus-page-next"
                  aria-label="Next participants"
                  disabled=${gridPageNow === gridPages - 1}
                  onClick=${() => turnPage(1)}
                >
                  <${Icon} d=${ICON.back} size=${16} />
                </button>
              </div>
            </li>`}
            ${showPager &&
            html`<li class="focus-carousel" key="participant-pages">
              <div class="focus-page-nav" role="group" aria-label="Participant pages">
                <button
                  type="button"
                  class="btn small"
                  aria-label="Previous participants"
                  disabled=${page === 0}
                  onClick=${() => setParticipantPage(page - 1)}
                >
                  <${Icon} d=${ICON.back} size=${16} />
                </button>
                <span role="status">${page + 1} / ${pageCount}</span>
                <button
                  type="button"
                  class="btn small focus-page-next"
                  aria-label="Next participants"
                  disabled=${page === pageCount - 1}
                  onClick=${() => setParticipantPage(page + 1)}
                >
                  <${Icon} d=${ICON.back} size=${16} />
                </button>
              </div>
            </li>`}
          </ul>
          <div
            id="live-meeting-caption"
            class="live-meeting-caption"
            ref=${subtitle}
            hidden=${!captionsOn}
            aria-live=${captionsOn && !(panel && tab === 'Thread') ? 'polite' : 'off'}
          >
            ${caption &&
            html`<${CaptionLine} who=${name(caption.by)} ag=${agents.get(caption.by)} text=${caption.text} />`}
          </div>
        </section>

        ${panel &&
        !threadOpen &&
        html`<div class="meet-drawer-backdrop" aria-hidden="true" onClick=${closeDrawer}></div>`}
        ${panel &&
        tab !== 'Thread' &&
        html`<aside
          id="meeting-panel"
          class=${'meet-chat meet-drawer drawer-' + tab.toLowerCase()}
          aria-labelledby="mt-chat"
          style=${replaying && tab === 'Transcript'
            ? { '--replay-position': `${(replay.time / (replay.model.duration || 1)) * 100}%` }
            : undefined}
        >
          <div class="meet-drawer-head">
            <h2 id="mt-chat">${tabLabel(tab)}</h2>
            <button
              type="button"
              ref=${drawerClose}
              class="btn small meet-icon-btn meet-drawer-close"
              aria-label="Close panel"
              onClick=${closeDrawer}
            >
              <${Icon} d=${ICON.close} size=${18} />
            </button>
          </div>
          ${tab === 'Agents' &&
          html`<div class="meet-drawer-people">
            <ol class="meet-people-list">
              ${humanParticipants.map((h) => {
                const st = states[h.id] ?? { label: 'In room' };
                return html`<li key=${h.id} class="meet-person-row">
                  <img
                    class="meet-person-av"
                    src=${h.avatarUrl || initialsSvg(h.name)}
                    onError=${(e) => {
                      e.currentTarget.src = initialsSvg(h.name);
                    }}
                    alt=""
                    width="24"
                    height="24"
                  />
                  <span class="meet-person-name"
                    >${h.name}${h.isSelf ? html` <span class="meet-person-you">(you)</span>` : ''}</span
                  >
                  <span class="meet-person-state">${st.label}</span>
                  <span class="meet-person-acts">
                    <button
                      type="button"
                      class="meet-person-btn"
                      aria-label=${'Pin ' + h.name}
                      title=${pinned === h.id ? 'Unpin' : 'Pin'}
                      aria-pressed=${pinned === h.id}
                      onClick=${() => select(h.id)}
                    >
                      <${Icon} d=${ICON.pin} size=${16} />
                    </button>
                  </span>
                </li>`;
              })}
              ${participants.map((a) => {
                const ag = agents.get(a) ?? { id: a, name: a };
                return html`<li key=${a} class="meet-person-row">
                  <img
                    class="meet-person-av"
                    src=${ag.still ? BASE + ag.still : agentAvatar(ag)}
                    alt=""
                    width="24"
                    height="24"
                  />
                  <span class="meet-person-name"
                    >${name(a)}${m.moderator === a && html` <span class="meet-person-tag">Mod</span>`}</span
                  >
                  <span class="meet-person-state">${states[a].label}</span>
                  <span class="meet-person-acts">
                    <button
                      type="button"
                      class="meet-person-btn"
                      aria-label=${'Pin ' + name(a)}
                      title=${pinned === a ? 'Unpin' : 'Pin'}
                      aria-pressed=${pinned === a}
                      onClick=${() => select(a)}
                    >
                      <${Icon} d=${ICON.pin} size=${16} />
                    </button>
                    ${!ended &&
                    renderThread &&
                    html`<button
                      type="button"
                      class="meet-person-btn"
                      aria-label=${'Private note to ' + name(a)}
                      title="Private note"
                      onClick=${() => {
                        setTo(a);
                        setTab('Thread');
                        queueMicrotask(() => document.getElementById('compose-thread')?.focus());
                      }}
                    >
                      <${Icon} d=${ICON.note} size=${16} />
                    </button>`}
                  </span>
                </li>`;
              })}
            </ol>
          </div>`}
          ${tab === 'Settings' &&
          html`<div class="meet-settings live-room-thread-settings">
            ${threadControls ? threadControls() : children}
          </div>`}
          ${tab === 'Activity' &&
          detail &&
          html`<${ActivityDetails}
            activity=${feed.agents[detail] && { ...feed.agents[detail], prompt: undefined, thought: undefined }}
            name=${name(detail)}
            visible=${pageVisible && !ended}
            waiting=${waitingOn(detail)}
            delegated=${delegatedTo(detail)}
            stalled=${states[detail]?.mood === 'stuck'}
          />`}
          ${tab === 'Tree' && html`<${DelegationTree} tasks=${feed.tasks} name=${name} />`}
          ${tab === 'Decisions' &&
          html`<section class="meet-decisions">
            ${!m.summary &&
            !m.decisions.length &&
            html`<p class="meta">Summaries and decisions posted in the thread appear here.</p>`}
            ${outcome()}
          </section>`}
          ${facts &&
          html`<section class="meet-summary replay-panel" aria-label="Meeting recap">
            <button
              type="button"
              class="btn small meet-icon-btn"
              onClick=${() => copy(recapMarkdown(m, facts), 'Recap')}
            >
              <${Icon} d=${ICON.copy} size=${14} /><span>Copy Markdown</span>
            </button>
            <ul>
              ${facts.map((fact, i) => html`<li key=${i}>${fact}</li>`)}
            </ul>
            <p class="meta">${REPLAY_SOURCE}</p>
            <div class="meet-decisions">${outcome()}</div>
          </section>`}
          ${tab === 'Transcript' &&
          (replaying
            ? html`<${ReplayTranscript}
                model=${replay.model}
                name=${name}
                seek=${replay.seek}
                copy=${copyTranscript}
              />`
            : html`<div class="meet-transcript">
                <button class="btn small meet-icon-btn" onClick=${copyTranscript}>
                  <${Icon} d=${ICON.copy} size=${14} /><span>Copy transcript</span>
                </button>
                <ol class="turns">
                  ${m.turns.filter((t) => !t.skipped && !t.pass).map(post)}
                </ol>
              </div>`)}
        </aside>`}
      </div>

      <div class="call-notices" role="status">
        ${toast && html`<span>${toast.text}</span>`}
        ${reaction &&
        html`<span key=${reaction} class="call-reaction">
          <span class="sr-only">${REACTIONS.find(([e]) => e === reaction.emoji)?.[1]}</span>
          <span aria-hidden="true">${reaction.emoji}</span></span
        >`}
      </div>
      <span class="call-flight" ref=${flight} aria-hidden="true"><${Icon} d=${ICON.note} size=${18} /></span>
      ${celebration &&
      html`<canvas ref=${confettiCanvas} class="call-confetti" width="420" height="260" aria-hidden="true"></canvas>`}
      <dialog ref=${help} class="dialog" aria-labelledby="call-help-title">
        <form method="dialog">
          <h2 id="call-help-title">Meeting shortcuts</h2>
          <dl class="call-shortcuts">
            ${SHORTCUTS.map(
              ([key, action]) =>
                html`<dt key=${key}><kbd>${key}</kbd></dt>
                  <dd>${action}</dd>`
            )}
          </dl>
          <button class="btn meet-icon-btn"><${Icon} d=${ICON.close} size=${15} /><span>Close</span></button>
        </form>
      </dialog>

      <footer class="meet-bar" aria-label="Meeting controls">
        ${replaying && html`<${ReplayControls} replay=${replay} />`}
        <div class="meet-bar-start">
          ${html`<details
            class="mpop meet-view"
            onToggle=${(e) => {
              if (!e.currentTarget.open) return;
              for (const d of document.querySelectorAll('details.mpop[open]')) {
                if (d !== e.currentTarget) d.open = false;
              }
            }}
          >
            <summary class="mbtn meet-view-btn" title="Layout and avatars">
              <span class="mbtn-ic"><${Icon} d=${focus ? ICON.focus : ICON.grid} size=${18} /></span>
              <span class="meet-view-name">${focus ? 'Speaker' : 'Grid'}</span>
              <span class="mbtn-l">Layout and avatars</span>
            </summary>
            <div class="mpop-menu meet-view-menu">
              <span class="meet-view-h" id="mt-view-layout">Layout</span>
              <div class="meet-seg" role="group" aria-labelledby="mt-view-layout">
                <button type="button" aria-pressed=${!focus} onClick=${() => setFocus(false)}>
                  <${Icon} d=${ICON.grid} size=${14} /><span>Grid</span>
                </button>
                <button type="button" aria-pressed=${focus} onClick=${() => setFocus(true)}>
                  <${Icon} d=${ICON.focus} size=${14} /><span>Speaker</span>
                </button>
              </div>
              <span class="meet-view-h" id="mt-view-avatar">Avatars</span>
              <div class="meet-seg" role="group" aria-labelledby="mt-view-avatar">
                <button
                  type="button"
                  aria-pressed=${avatarMode !== '3d'}
                  onClick=${() => avatarMode === '3d' && toggleAvatarMode()}
                >
                  <${Icon} d=${ICON.avatar2d} size=${14} /><span>Avatar</span>
                </button>
                <button
                  type="button"
                  aria-pressed=${avatarMode === '3d'}
                  onClick=${() => avatarMode !== '3d' && toggleAvatarMode()}
                >
                  <${Icon} d=${ICON.cube} size=${14} /><span>3D avatar</span>
                </button>
              </div>

              <span class="meet-view-key">Press G to switch layout</span>
            </div>
          </details>`}
        </div>
        <div class="meet-bar-mid">
          ${ended &&
          !replaying &&
          html`<button class="mbtn go" onClick=${openReplay}>
            <span class="mbtn-ic"><${Icon} d=${ICON.play} size=${18} /></span><span class="mbtn-l">Replay</span>
          </button>`}
          ${soundActive &&
          html`<button
            class=${'mbtn' + (!sound.muted ? ' on' : '')}
            aria-pressed=${!sound.muted}
            title=${soundAvailable ? 'Meeting sound (M)' : 'Meeting sound needs a secure browser connection'}
            disabled=${!soundAvailable}
            onClick=${toggleSound}
          >
            <span class="mbtn-ic"><${Icon} d=${sound.muted ? ICON.soundOff : ICON.soundOn} size=${18} /></span>
            <span class="mbtn-l">${sound.muted ? 'Muted' : 'Sound'}</span>
          </button>`}
          ${!captionsForced &&
          (!ended || replaying) &&
          html`<button
            type="button"
            class=${'mbtn' + (captions ? ' on' : '')}
            aria-pressed=${captions}
            aria-controls="live-meeting-caption"
            onClick=${toggleCaptions}
          >
            <span class="mbtn-ic"><${Icon} d=${ICON.captions} size=${20} /></span>
            <span class="mbtn-l">Captions</span>
          </button>`}
          ${!ended &&
          liveStage &&
          html`<button class="mbtn mbtn-desk-only on" onClick=${() => shareTerminal(null)}>
            <span class="mbtn-ic"><${Icon} d=${ICON.share} size=${18} /></span><span class="mbtn-l">Stop share</span>
          </button>`}
          ${pop(
            ICON.more,
            'More',
            html`<div class="meet-controls-pop">
              <div class="meet-pop-quick">
                ${!ended &&
                html`<button
                  type="button"
                  class="btn small meet-icon-btn"
                  onClick=${(e) => {
                    closePop(e);
                    setGalleryOnly(!galleryOnly);
                  }}
                >
                  <${Icon} d=${galleryOnly ? ICON.share : ICON.grid} size=${14} />
                  <span>${galleryOnly ? 'Follow shared screen' : 'Show gallery'}</span>
                </button>`}
                <button
                  type="button"
                  class=${'btn small meet-icon-btn meet-pop-mobile' + (focus ? ' primary' : '')}
                  onClick=${(e) => {
                    closePop(e);
                    setFocus(!focus);
                  }}
                >
                  <${Icon} d=${focus ? ICON.focus : ICON.grid} size=${14} /><span
                    >${focus ? 'Switch to grid' : 'Focus speaker'}</span
                  >
                </button>
                <button
                  type="button"
                  class="btn small meet-icon-btn meet-pop-mobile"
                  onClick=${(e) => {
                    closePop(e);
                    toggleAvatarMode();
                  }}
                >
                  <${Icon} d=${avatarMode === '3d' ? ICON.cube : ICON.avatar2d} size=${14} /><span
                    >${avatarMode === '3d' ? 'Use avatars' : 'Use 3D avatars'}</span
                  >
                </button>
                ${liveStage &&
                html`<button
                  type="button"
                  class="btn small primary meet-icon-btn meet-pop-mobile"
                  onClick=${(e) => {
                    closePop(e);
                    shareTerminal(null);
                  }}
                >
                  <${Icon} d=${ICON.share} size=${14} /><span>Stop share</span>
                </button>`}
              </div>
              ${!ended &&
              !liveStage &&
              html`<div class="meet-pop-field meet-pop-mobile-share">
                <label for="mt-share-mob">Share view</label>
                <select
                  id="mt-share-mob"
                  value=""
                  onChange=${(e) => {
                    const v = e.currentTarget.value;
                    closePop(e);
                    e.currentTarget.value = '';
                    if (v === 'tasks') pinScreen({ kind: 'tasks' });
                    else if (v) void shareTerminal(v.slice('agent:'.length));
                  }}
                >
                  <option value="">Choose a view</option>
                  <option value="tasks">Tasks</option>
                  ${m.participants
                    .filter((a) => live[a]?.sessionId)
                    .map((a) => html`<option key=${a} value=${'agent:' + a}>${name(a)} · Harness (view only)</option>`)}
                </select>
              </div>`}
              ${!ended &&
              html`<div role="group" class="meet-react-grid meet-pop-mobile-react" aria-label="Quick reactions">
                ${REACTIONS.map(
                  ([emoji, label]) =>
                    html`<button
                      type="button"
                      class="btn small meet-react-btn"
                      key=${emoji}
                      aria-label=${label}
                      onClick=${(e) => {
                        closePop(e);
                        act('react', { emoji });
                      }}
                    >
                      <span aria-hidden="true">${emoji}</span>
                    </button>`
                )}
              </div>`}
              <div class="meet-pop-actions">
                ${!replaying &&
                [
                  ...(!ended && m.state !== 'draft' ? [['Settings', ICON.settings, '', 'Thread controls']] : []),
                  ['Transcript', ICON.transcript, ' meet-pop-transcript'],
                  ['Decisions', ICON.decisions, ''],
                  ['Tree', ICON.tree, '', 'Delegation tree'],
                ].map(
                  ([key, icon, className, label = key]) =>
                    html`<button
                      key=${key}
                      type="button"
                      class=${'btn small meet-icon-btn' + className}
                      onClick=${(e) => {
                        closePop(e);
                        if (key === 'Settings' && threadControls) {
                          drawerTrigger.current = document.activeElement;
                          setTab('Thread');
                          setPanel(true);
                          setThreadSettings(true);
                        } else toggleDrawer(key, document.activeElement);
                      }}
                    >
                      <${Icon} d=${icon} size=${14} /><span>${label}</span>
                    </button>`
                )}
                <button
                  type="button"
                  class="btn small meet-icon-btn"
                  onClick=${(e) => {
                    closePop(e);
                    help.current?.showModal();
                  }}
                >
                  <${Icon} d=${ICON.help} size=${14} /><span>Keyboard shortcuts</span>
                </button>
                ${!ended &&
                html`<button
                  type="button"
                  class="btn small danger meet-icon-btn meet-pop-mobile"
                  onClick=${(e) => {
                    if (!armedStop) return setArmedStop(true);
                    closePop(e);
                    stopAgents();
                  }}
                >
                  <${Icon} d=${ICON.stop} size=${14} /><span>${armedStop ? 'Confirm stop' : 'Stop room tasks'}</span>
                </button>`}
              </div>
            </div>`
          )}
          ${!ended &&
          html`<button
            class=${'mbtn end' + (armedEnd ? ' armed' : '')}
            title="Leave Live Room"
            onClick=${() => {
              if (!armedEnd) return setArmedEnd(true);
              setArmedEnd(false);
              act('end');
            }}
          >
            <span class="mbtn-ic"><${Icon} d=${ICON.end} size=${18} /></span>
            <span class="mbtn-l">${armedEnd ? 'Confirm?' : 'Leave'}</span>
          </button>`}
        </div>

        <div class="meet-bar-end">
          <button
            class=${'mbtn' + (panel && tab === 'Agents' ? ' on' : '')}
            aria-pressed=${panel && tab === 'Agents'}
            title="People & Agents (L)"
            onClick=${(e) => toggleDrawer('Agents', e.currentTarget)}
          >
            <span class="mbtn-ic"><${Icon} d=${ICON.people} size=${18} /></span>
            <span class="mbtn-n">${allParticipantIds.length}</span><span class="mbtn-l">People</span>
          </button>
          ${(renderThread || children) &&
          html`<button
            class=${'mbtn' + (panel && tab === 'Thread' ? ' on' : '')}
            aria-pressed=${panel && tab === 'Thread'}
            title="Thread"
            aria-label="Thread"
            onClick=${(e) => {
              setTo('');
              toggleDrawer('Thread', e.currentTarget);
            }}
          >
            <span class="mbtn-ic"><${Icon} d=${ICON.chat} size=${18} /></span>
            <span class="mbtn-l">Thread</span>
          </button>`}
          <button
            class=${'mbtn meet-log-control' + (panel && tab === 'Transcript' ? ' on' : '')}
            aria-pressed=${panel && tab === 'Transcript'}
            title="Transcript (T)"
            onClick=${(e) => toggleDrawer('Transcript', e.currentTarget)}
          >
            <span class="mbtn-ic"><${Icon} d=${ICON.transcript} size=${18} /></span>
            <span class="mbtn-l">Log</span>
          </button>
          ${ended &&
          html`<button
            ref=${recapControl}
            class=${'mbtn' + (panel && tab === 'Recap' ? ' on' : '')}
            aria-pressed=${panel && tab === 'Recap'}
            title="Meeting recap (R)"
            onClick=${(e) => toggleDrawer('Recap', e.currentTarget)}
          >
            <span class="mbtn-ic"><${Icon} d=${ICON.recap} size=${18} /></span>
            <span class="mbtn-l">Recap</span>
          </button>`}
          <span class="meet-bar-rule" aria-hidden="true"></span>
          ${!ended &&
          html`
            <button
              class=${'mbtn mbtn-desk-only warn' + (armedStop ? ' armed' : '')}
              title="Stop work in this room"
              onClick=${() => {
                if (!armedStop) return setArmedStop(true);
                stopAgents();
              }}
            >
              <span class="mbtn-ic"><${Icon} d=${ICON.stop} size=${18} /></span>
              <span class="mbtn-l">${armedStop ? 'Confirm?' : 'Stop'}</span>
            </button>
          `}
        </div>
      </footer>
    </div>
    ${threadOpen &&
    html`<${SidePanel}
      title=${threadSettings ? 'Thread controls' : 'Thread'}
      sub=${threadSubtitle}
      cls="live-thread-panel"
      onClose=${closeDrawer}
      closeRef=${drawerClose}
      actions=${threadControls &&
      !threadSettings &&
      html`<button
        class="btn small live-thread-controls-toggle"
        type="button"
        ref=${threadControlsButton}
        aria-controls="live-thread-controls"
        onClick=${() => setThreadSettings(true)}
      >
        <${Icon} d=${ICON.settings} size=${18} />
        <span>Thread controls</span>
        <span class="live-thread-controls-alert">
          <${ActionDot} /><span class="sr-only">Token limit reached</span>
        </span>
      </button>`}
    >
      ${threadControls &&
      html`<div
        id="live-thread-controls"
        class="live-room-thread-settings live-thread-settings"
        hidden=${!threadSettings}
      >
        ${threadControls()}
      </div>`}
      <div class="live-thread-conversation" hidden=${threadSettings}>
        ${renderThread
          ? renderThread({
              inlineControls: false,
              noteTo: to,
              clearNote: () => setTo(''),
              onPublished: (text) => {
                clearTimeout(spokenTimer.current);
                setSelfSpoken({ text: text.slice(0, 140), at: Date.now() });
                spokenTimer.current = setTimeout(() => setSelfSpoken(null), 3200);
              },
            })
          : children}
      </div>
    <//>`}
  </div>`;
}
