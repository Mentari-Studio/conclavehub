/**
 * @fileoverview One person's tile in the Live Room, with the small parts around it: moving avatar, caption, clock.
 */
import { html, useEffect, useLayoutEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { BASE } from '../router.js';
import { agentAvatar } from '../avatar.js';
import { ICON, Icon } from './icons.js';
import { TileActivity, TileHost, TileSignal, TileTests } from './tile-activity.js';
import { CharacterTile, TileCaption, useTileVisibility } from './character-tile.js';

// Office photos shipped in public/backgrounds (CREDITS.md there); an agent gets one by its id.
const BACKGROUNDS = Array.from({ length: 10 }, (_, i) => `backgrounds/office-${String(i + 1).padStart(2, '0')}.webp`);

export function initialsSvg(name = 'U') {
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
export function AnimatedAvatar({ src, mood, size = 96, name = '' }) {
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

/** Background photo of an agent's tile, with the dark scrim that keeps its name readable. */
export function tileBackground(url) {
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

export function Tile({
  a,
  agents,
  human,
  moderator,
  hasSession,
  state,
  onStage,
  presenting,
  showingTerminal,
  onNote,
  onPin,
  onDetail,
  activity,
  ping,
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
  hidden,
}) {
  const isHuman = Boolean(human);
  const ag = human ?? agents.get(a) ?? { id: a, name: a };
  const { mood, label, pose, thought, bubble: humanBubble } = state;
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
    if (!thought || !visible || leaving) return;
    setShownThought(true);
    const timer = setTimeout(() => setShownThought(false), 2600);
    return () => clearTimeout(timer);
  }, [mood, visible, leaving]);
  const moderatorStar =
    !isHuman &&
    moderator &&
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
      title="Spotlight for 25 seconds"
      aria-pressed=${pinned}
      onClick=${() => onPin(a)}
    >
      <${Icon} d=${ICON.pin} size=${14} /><span>${pinned ? 'Pinned' : 'Pin'}</span>
    </button>
    ${!isHuman &&
    html`<button
      class="tbtn"
      disabled=${!hasSession}
      title=${showingTerminal ? 'Stop showing harness' : 'Show harness terminal (view only)'}
      aria-label=${(showingTerminal ? 'Stop showing harness of ' : 'Show harness terminal, view only, of ') + ag.name}
      aria-pressed=${showingTerminal}
      onClick=${() => onStage(showingTerminal ? null : a)}
    >
      <${Icon} d=${ICON.term} size=${14} /><span>${showingTerminal ? 'Stop' : 'Harness'}</span>
    </button>`}
    ${!isHuman &&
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
      if (!isHuman && !leaving && !e.target.closest('button') && !window.getSelection()?.toString()) {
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
      visible=${visible && pageVisible}
      talking=${talking}
      delegated=${delegatedTo}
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
        ${isHuman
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
      ${isHuman && html`<span class="badge human-badge">You</span>`} ${isHuman && tileBtns}
      ${!isHuman &&
      !leaving &&
      !ag.still &&
      html`<span class="tile-net">
        <${TileTests} activity=${activity} />
        <span class="net-row">
          <${TileHost} host=${!ag.host || ag.host === 'local' ? 'This computer' : ag.host} />
          ${ping !== undefined && html`<${TileSignal} ping=${ping} />`}
        </span>
      </span>`}
    </span>
  </li>`;
}

/** One caption: who and what. On phones it is the "now speaking" card, so it carries the avatar and role. */
export function CaptionLine({ who, ag, text }) {
  const role = ag?.role?.split(':')[0];
  return html`<img class="cap-av" src=${ag ? ag.avatarUrl || agentAvatar(ag) : initialsSvg(who)} alt="" />
    <span class="cap-who"><strong>${who}</strong>${role && html`<small class="cap-role">${role}</small>`}</span>
    <span class="cap-line">${inlineMarkdown(text)}</span>`;
}

/** Minutes and seconds since the room started, ticking once a second. */
export function Elapsed({ since, visible }) {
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
