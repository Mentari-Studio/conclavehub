/**
 * @fileoverview The Live Room on screen: header, tiles, shared screen, side panel, captions and bottom bar.
 * live-room.js brings the data. The parts: use-speech.js (voices), use-gallery.js (where tiles go),
 * use-room-keys.js (keyboard), room-drawer.js, room-toolbar.js, tile.js and screen.js.
 */
import {
  html,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from '../vendor/htm-preact-standalone-3.1.1.js';
import { ActionDot } from '../action-dot.js';
import { api } from '../api.js';
import { SidePanel } from '../chat/side-panel.js';
import { useReducedMotion } from '../appearance.js';
import { swipeEnd, swipeStart, stepSpotlight, tileState, urgencyOrder } from './room-logic.js';
import { useCaptionsForced, useStickySpeaker } from './character-tile.js';
import { ICON, Icon } from './icons.js';
import { RoomDrawer } from './room-drawer.js';
import { REACTIONS, RoomToolbar } from './room-toolbar.js';
import { SharedScreen } from './screen.js';
import { useSharedScreen } from './screen-parts.js';
import { useRoomActivity } from './tile-activity.js';
import { CaptionLine, Elapsed, Tile } from './tile.js';
import { useGallery } from './use-gallery.js';
import { SHORTCUTS, useKeyboardInset, useMenuDismiss, useRoomShortcuts } from './use-room-keys.js';
import { useRoomAudio, useRoomSounds, useSpeech } from './use-speech.js';

const AVATAR_MODE_KEY = 'conclavehub-meeting-avatar-mode';
const CAPTIONS_KEY = 'conclavehub-live-meeting-captions';

/** A choice kept on this device, one of `values`; the first is the default. */
function useDeviceChoice(key, values) {
  const [value, setValue] = useState(() => {
    try {
      const saved = localStorage.getItem(key);
      if (values.includes(saved)) return saved;
    } catch {}
    return values[0];
  });
  const save = (next) => {
    setValue(next);
    try {
      localStorage.setItem(key, next);
    } catch {}
  };
  return [value, save];
}

/** A value that clears itself after `ms`. */
function useFleeting(ms) {
  const [value, setValue] = useState(null);
  useEffect(() => {
    if (!value) return;
    const timer = setTimeout(() => setValue(null), ms);
    return () => clearTimeout(timer);
  }, [value]);
  return [value, setValue];
}

/** A button that asks twice: the first press arms it for 4 seconds, the second runs. */
function useConfirm(run) {
  const [armed, setArmed] = useFleeting(4000);
  const press = () => {
    setArmed(armed ? null : true);
    if (armed) run();
  };
  return { armed: !!armed, press };
}

/** Session ids that wait for an approval. */
function useApprovals() {
  const [asking, setAsking] = useState(new Set());
  useEffect(() => {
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
  }, []);
  return asking;
}

/** Now and then an idle character looks aside, while nobody talks. */
function useGlance(tiles, enabled) {
  const [glance, setGlance] = useState(null);
  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(() => {
      const idle = [...tiles.current].filter(
        ([, el]) => el.matches('.mood-idle:not(.call-offscreen)') && el.querySelector('canvas:not([hidden])')
      );
      if (idle.length) setGlance({ id: idle[Math.floor(Math.random() * idle.length)][0] });
    }, 9000);
    return () => clearInterval(timer);
  }, [enabled]);
  return glance;
}

/** An envelope flies from who just wrote to who is next (or to the caption, or the header). */
function useMessageFlight({ m, speech, tiles, header, subtitle, motion }) {
  const flight = useRef(null);
  const mine = m.turns.at(-1)?.by === 'human' ? m.turns.length : 0;
  const spoken = speech?.breath && speech.phase === 'line' ? speech : null;
  const lastMine = useRef(undefined);
  const mounted = useRef(false);
  const from = spoken?.by;
  const next = m.queue.find((a) => a !== from);
  useLayoutEffect(() => {
    const human = mounted.current && mine && mine !== lastMine.current;
    lastMine.current = mine;
    mounted.current = true;
    if ((!human && !from) || !motion || !flight.current?.animate) return;
    const source = human ? header.current : tiles.current.get(from);
    const target = tiles.current.get(next) ?? (subtitle.current?.hidden ? header.current : subtitle.current);
    if (!source || !target || source.hidden || target.hidden) return;
    const at = (el) => {
      const r = el.getBoundingClientRect();
      return `translate(${r.left + r.width / 2}px, ${r.top + r.height / 2}px)`;
    };
    const animation = flight.current.animate(
      [
        { opacity: 1, transform: at(source) },
        { opacity: 0, transform: at(target) },
      ],
      { duration: 900, easing: 'ease-in-out' }
    );
    return () => animation.cancel();
  }, [spoken, mine, motion]);
  return flight;
}

/** Previous / next page of people, under the tiles. */
function Pager({ pager, turnPage }) {
  const { dots, page, count } = pager;
  return html`<li class=${dots ? 'grid-pager' : 'focus-carousel'}>
    <div class="focus-page-nav" role="group" aria-label="Participant pages">
      <button
        type="button"
        class="btn small"
        aria-label="Previous participants"
        disabled=${page === 0}
        onClick=${() => turnPage(-1)}
      >
        <${Icon} d=${ICON.back} size=${16} />
      </button>
      ${dots
        ? html`<span class="grid-dots" role="status" aria-label=${`Page ${page + 1} of ${count}`}>
            ${Array.from({ length: count }, (_, i) => html`<i key=${i} class=${i === page ? 'on' : ''}></i>`)}
          </span>`
        : html`<span role="status">${page + 1} / ${count}</span>`}
      <button
        type="button"
        class="btn small focus-page-next"
        aria-label="Next participants"
        disabled=${page === count - 1}
        onClick=${() => turnPage(1)}
      >
        <${Icon} d=${ICON.back} size=${16} />
      </button>
    </div>
  </li>`;
}

const RotateHint = () =>
  html`<div class="meet-rotate" role="status">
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
    <span>The room is laid out for a phone held upright.</span>
  </div>`;

const ShortcutsDialog = ({ dialogRef }) =>
  html`<dialog ref=${dialogRef} class="dialog" aria-labelledby="call-help-title">
    <form method="dialog">
      <h2 id="call-help-title">Room shortcuts</h2>
      <dl class="call-shortcuts">
        ${SHORTCUTS.map(
          ([key, action]) =>
            html`<dt key=${key}><kbd>${key}</kbd></dt>
              <dd>${action}</dd>`
        )}
      </dl>
      <button class="btn meet-icon-btn"><${Icon} d=${ICON.close} size=${15} /><span>Close</span></button>
    </form>
  </dialog>`;

/** The thread beside the room, with its controls behind a button in the panel's header. */
function ThreadPanel({ sub, settings, setSettings, controls, controlsButton, onClose, closeRef, children }) {
  return html`<${SidePanel}
    title=${settings ? 'Thread controls' : 'Thread'}
    sub=${sub}
    cls="live-thread-panel"
    onClose=${onClose}
    closeRef=${closeRef}
    actions=${controls &&
    !settings &&
    html`<button
      class="btn small live-thread-controls-toggle"
      type="button"
      ref=${controlsButton}
      aria-controls="live-thread-controls"
      onClick=${() => setSettings(true)}
    >
      <${Icon} d=${ICON.settings} size=${18} />
      <span>Thread controls</span>
      <span class="live-thread-controls-alert"><${ActionDot} /><span class="sr-only">Token limit reached</span></span>
    </button>`}
  >
    ${controls &&
    html`<div id="live-thread-controls" class="live-room-thread-settings live-thread-settings" hidden=${!settings}>
      ${controls()}
    </div>`}
    <div class="live-thread-conversation" hidden=${settings}>${children}</div>
  <//>`;
}

/** @param room who is here, what was said and whose turn it is (built in live-room.js) */
export function Room({
  room: m,
  workspace,
  agents,
  sessions,
  onStop,
  onClose,
  renderThread,
  threadControls,
  threadSubtitle,
  me = null,
  profile = null,
  avatarUrl = '',
  language = 'en',
  children,
}) {
  const [captions, saveCaptions] = useDeviceChoice(CAPTIONS_KEY, ['on', 'off']);
  const [avatarMode, setAvatarMode] = useDeviceChoice(AVATAR_MODE_KEY, ['3d', '2d']);
  const captionsForced = useCaptionsForced();
  const toggleCaptions = () => saveCaptions(captions === 'on' ? 'off' : 'on');
  const [focus, setFocus] = useState(false);
  // Captions or speech bubbles, one or the other: captions put the line in a fixed slot under the tiles.
  // Speaker view never shows them: the spotlight is wide enough for the line in its own tile.
  const captionsOn = (captions === 'on' || captionsForced) && !focus;
  const [err, setErr] = useState('');
  const [toast, setToast] = useFleeting(4000);
  const [reaction, setReaction] = useFleeting(2600);
  const [pin, setPin] = useFleeting(25_000);
  const [selfSpoken, setSelfSpoken] = useFleeting(3200);

  // The side panel: which one, and what it is about.
  const [tab, setTab] = useState('Thread');
  const [panel, setPanel] = useState(false);
  const [detail, setDetail] = useState(null);
  const [threadSettings, setThreadSettings] = useState(false);
  const [noteTo, setNoteTo] = useState('');
  const open = panel ? tab : '';
  const drawerTrigger = useRef(null);
  const drawerClose = useRef(null);
  const threadControlsButton = useRef(null);

  const root = useRef(null);
  const header = useRef(null);
  const subtitle = useRef(null);
  const help = useRef(null);
  const swipe = useRef(null);
  const pinControl = useRef(null);

  // Phones show the room upright only; where the browser allows it (installed app, fullscreen), hold it there.
  useEffect(() => {
    window.screen?.orientation?.lock?.('portrait').catch(() => {});
  }, []);
  useLayoutEffect(() => {
    if (panel) drawerClose.current?.focus();
  }, [panel, tab, detail, threadSettings]);
  useMenuDismiss();
  useKeyboardInset(root, [panel, tab]);

  const name = useCallback((a) => (a === 'human' ? 'You' : (agents.get(a)?.name ?? a)), [agents]);
  const sound = useRoomAudio();
  const { audio, pageVisible } = sound;
  const reduced = useReducedMotion();
  const motion = !reduced && pageVisible;
  const feed = useRoomActivity(m.id);
  const asking = useApprovals();
  const { speech, line, leaving } = useSpeech(m, {
    audio,
    motion,
    pageVisible,
    language,
    onLeft: (gone) => setToast(gone.map(name).join(', ') + ' left the room.'),
  });

  // The shared screen: what the room picks by itself, one agent's harness, or what you pinned.
  const [shared, setShared] = useState(null);
  const [galleryOnly, setGalleryOnly] = useState(true);
  const shown = useSharedScreen({ participants: m.participants, shared }, feed, sessions, pageVisible);
  const screen = galleryOnly ? null : shown.view;
  const showScreen = (view) => {
    setGalleryOnly(false);
    shown.setPin(view);
  };
  const shareTerminal = (agentId) => {
    setErr('');
    setShared(agentId);
    if (agentId) showScreen(null);
    else {
      shown.setPin(null);
      setGalleryOnly(true);
    }
  };
  const sharing = !!(shared && sessions[shared]?.sessionId);

  // People: you first, then the agents, then the ones on their way out.
  const username = me?.username || 'owner';
  const self = useMemo(
    () => ({
      id: `user:${username}`,
      name: profile?.displayName || me?.username || 'You',
      role: profile?.role || 'Host',
      avatarUrl,
    }),
    [username, me?.username, profile?.displayName, profile?.role, avatarUrl]
  );
  const everyone = [self.id, ...m.participants];
  const speaker = speech?.by || m.discussionSpeaker || '';
  const pinned = everyone.includes(pin?.id) ? pin.id : '';
  const presenter = screen?.kind === 'live' ? screen.agent : null;
  const lastSpeaker = useStickySpeaker(speaker, (id) => m.participants.includes(id));
  const spotlight =
    presenter ||
    pinned ||
    (m.participants.includes(lastSpeaker) && lastSpeaker) ||
    (focus && (m.participants[0] ?? self.id)) ||
    '';
  const place = useGallery({
    ids: [...everyone, ...leaving],
    first: presenter || pinned || (focus || screen ? screen?.agent || spotlight : ''),
    focus,
    screen,
    panel,
    motion,
    layoutKey: [spotlight, leaving],
  });
  const { tiles } = place;
  const glance = useGlance(tiles, motion && !speaker);
  const flight = useMessageFlight({ m, speech, tiles, header, subtitle, motion });

  const states = {
    ...Object.fromEntries(
      [...m.participants, ...leaving].map((a) => [
        a,
        tileState(
          m,
          a,
          sessions[a],
          feed.agents[a]?.needsApproval || asking.has(sessions[a]?.sessionId),
          speech?.by,
          feed.agents[a]
        ),
      ])
    ),
    [self.id]: selfSpoken
      ? { mood: 'speaking', label: 'Speaking', pose: 'talk', bubble: selfSpoken }
      : { mood: 'idle', label: 'In room', pose: 'idle' },
  };
  const urgent = urgencyOrder(m.participants, states);
  const alerting = urgent.filter((a) => states[a].mood === 'needs');
  useRoomSounds({ audio, participants: m.participants, agents: feed.agents, line, alerting });

  const select = (a) => {
    if (document.activeElement?.closest('.tile, .meet-agents')) pinControl.current = document.activeElement;
    setPin(pinned === a ? null : { id: a });
  };
  useLayoutEffect(() => {
    pinControl.current?.focus({ preventScroll: true });
    pinControl.current = null;
  }, [pin]);

  const openPanel = (next) => {
    setTab(next);
    setPanel(true);
  };
  const togglePanel = (next) => (open === next ? setPanel(false) : openPanel(next));
  const toggleDrawer = (next, trigger) => {
    drawerTrigger.current = trigger;
    setThreadSettings(false);
    togglePanel(next);
  };
  const closeDrawer = () => {
    if (open === 'Thread' && threadSettings) {
      setThreadSettings(false);
      requestAnimationFrame(() => threadControlsButton.current?.focus());
      return;
    }
    setPanel(false);
    requestAnimationFrame(() => drawerTrigger.current?.focus());
  };
  const openDetail = (a) => {
    setDetail(a);
    openPanel('Activity');
  };
  const writeNote = (a) => {
    setNoteTo(a);
    openPanel('Thread');
    queueMicrotask(() => document.getElementById('compose-thread')?.focus());
  };

  const leave = useConfirm(onClose);
  const stop = useConfirm(async () => {
    setErr('');
    setErr(await onStop());
  });
  const copy = useCallback(async (text, label) => {
    try {
      await navigator.clipboard.writeText(text);
      setToast(`${label} copied.`);
    } catch {
      setToast(`Could not copy ${label.toLowerCase()}.`);
    }
  }, []);

  const step = (by) => urgent.length && select(stepSpotlight(urgent, spotlight, by));
  useRoomShortcuts({
    blocked: () => help.current?.open,
    close: panel && closeDrawer,
    actions: {
      m: sound.toggle,
      t: () => togglePanel('Transcript'),
      l: () => togglePanel('Agents'),
      g: () => setFocus(!focus),
      c: toggleCaptions,
      j: () => step(1),
      k: () => step(-1),
      '?': () => help.current?.showModal(),
    },
  });

  const delegatedTo = (a) =>
    [
      ...new Set(
        feed.tasks.filter((t) => t.from === a && (t.state === 'queued' || t.state === 'running')).map((t) => name(t.to))
      ),
    ].join(', ');
  const caption = captionsOn && speech && speech.phase !== 'breath' ? speech : null;
  const threadOpen = open === 'Thread';
  const status = [
    workspace?.name,
    'Live',
    m.round && `Round ${m.round}/${m.rounds}`,
    m.moderator && `Mod: ${name(m.moderator)}`,
  ];

  return html`<div
    ref=${root}
    class=${'meeting' +
    (threadOpen ? ' with-live-thread' : panel ? ' with-panel' : '') +
    (captionsOn ? ' captions-on' : '') +
    (!pageVisible ? ' call-hidden' : '')}
  >
    <${RotateHint} />
    <div class="live-meeting-content">
      <header class="meet-head" ref=${header}>
        <button type="button" class="btn small meet-back-btn" aria-label="Close Live Room" onClick=${onClose}>
          <${Icon} d=${ICON.collapse} size=${18} /><span>#${m.channel}</span>
        </button>
        <span class="meet-dot mstate-running" aria-hidden="true"></span>
        <div class="meet-title">
          <h1 id="mt-title">${m.topic}</h1>
          <span class="meta" role="status">${status.filter(Boolean).join(' · ')}</span>
        </div>
        <span class="spacer"></span>
        <span class="meet-pill live"
          ><span class="meet-live-dot" aria-hidden="true"></span
          ><${Elapsed} since=${m.startedAt} visible=${pageVisible}
        /></span>
      </header>
      ${alerting.length > 0 &&
      html`<p class="error meet-note meet-needs" role="status">
        <strong><${ActionDot} /> Needs you</strong> · ${alerting.map((a) => `${name(a)} · approval`).join(' / ')}
      </p>`}
      ${err &&
      html`<div class="error meet-note meet-err" role="alert">
        <span>${err}</span>
        <button type="button" class="icon-btn" aria-label="Dismiss error" onClick=${() => setErr('')}>
          <${Icon} d=${ICON.close} size=${15} />
        </button>
      </div>`}

      <div class="meet-body">
        <section class="meet-main" aria-labelledby="mt-title">
          ${screen &&
          html`<${SharedScreen}
            view=${screen}
            presenter=${screen.agent && (agents.get(screen.agent) ?? { id: screen.agent, name: screen.agent })}
            name=${name}
            tasks=${feed.tasks}
            pinned=${shown.pinned}
            setPin=${shown.setPin}
            motion=${motion}
            stopShare=${() => shareTerminal(null)}
            data=${screen.agent && feed.agents[screen.agent]}
            live=${sessions}
          />`}
          <ul
            ref=${place.gallery}
            class=${place.className}
            style=${place.style}
            onTouchStart=${(e) => swipeStart(swipe, e)}
            onTouchEnd=${(e) => swipeEnd(swipe, e, place.turnPage)}
            aria-label="Participants"
          >
            ${place.order.map(
              (a, i) =>
                html`<${Tile}
                  key=${a}
                  hidden=${place.isHidden(i)}
                  a=${a}
                  agents=${agents}
                  human=${a === self.id ? self : null}
                  moderator=${m.moderator === a}
                  hasSession=${!!sessions[a]?.sessionId}
                  state=${states[a]}
                  tiles=${tiles}
                  pinned=${pinned === a}
                  spotlight=${spotlight === a}
                  onPin=${select}
                  onDetail=${openDetail}
                  activity=${feed.agents[a]}
                  ping=${feed.ping}
                  pageVisible=${pageVisible}
                  delegatedTo=${delegatedTo(a)}
                  quality=${reduced ? 'avatar' : sound.quality}
                  avatarMode=${avatarMode}
                  motion=${motion}
                  audio=${audio}
                  speech=${speech}
                  speaker=${speaker}
                  leaving=${leaving.includes(a)}
                  glance=${glance}
                  layout=${place.layout}
                  presenting=${screen?.agent === a}
                  showingTerminal=${presenter === a}
                  onStage=${shareTerminal}
                  onNote=${renderThread && writeNote}
                />`
            )}
            ${place.pager && html`<${Pager} key="pages" pager=${place.pager} turnPage=${place.turnPage} />`}
          </ul>
          <div
            id="live-meeting-caption"
            class="live-meeting-caption"
            ref=${subtitle}
            hidden=${!captionsOn}
            aria-live=${captionsOn && !threadOpen ? 'polite' : 'off'}
          >
            ${caption &&
            html`<${CaptionLine} who=${name(caption.by)} ag=${agents.get(caption.by)} text=${caption.text} />`}
          </div>
        </section>

        ${panel &&
        !threadOpen &&
        html`<div class="meet-drawer-backdrop" aria-hidden="true" onClick=${closeDrawer}></div>
          <${RoomDrawer}
            tab=${tab}
            detail=${detail}
            m=${m}
            me=${self}
            agents=${agents}
            name=${name}
            states=${states}
            feed=${feed}
            pinned=${pinned}
            pageVisible=${pageVisible}
            delegatedTo=${delegatedTo}
            onPin=${select}
            onNote=${renderThread && writeNote}
            copy=${copy}
            onClose=${closeDrawer}
            closeRef=${drawerClose}
            >${children}<//
          >`}
      </div>

      <div class="call-notices" role="status">
        ${toast && html`<span>${toast}</span>`}
        ${reaction &&
        html`<span key=${reaction} class="call-reaction">
          <span class="sr-only">${REACTIONS.find(([e]) => e === reaction.emoji)?.[1]}</span>
          <span aria-hidden="true">${reaction.emoji}</span></span
        >`}
      </div>
      <span class="call-flight" ref=${flight} aria-hidden="true"><${Icon} d=${ICON.note} size=${18} /></span>
      <${ShortcutsDialog} dialogRef=${help} />

      <${RoomToolbar}
        focus=${focus}
        setFocus=${setFocus}
        avatarMode=${avatarMode}
        setAvatarMode=${setAvatarMode}
        galleryOnly=${galleryOnly}
        setGalleryOnly=${setGalleryOnly}
        sound=${sound}
        captions=${!captionsForced && { on: captions === 'on', toggle: toggleCaptions }}
        sharing=${sharing}
        stopShare=${() => shareTerminal(null)}
        shareTerminal=${shareTerminal}
        showTasks=${() => showScreen({ kind: 'tasks' })}
        terminals=${m.participants.filter((a) => sessions[a]?.sessionId).map((id) => ({ id, name: name(id) }))}
        react=${(emoji) => setReaction({ emoji })}
        leave=${leave}
        stop=${stop}
        open=${open}
        people=${everyone.length}
        hasThread=${!!(renderThread || children)}
        toggleDrawer=${toggleDrawer}
        openThread=${(trigger) => {
          setNoteTo('');
          toggleDrawer('Thread', trigger);
        }}
        openThreadControls=${() => {
          if (!threadControls) return toggleDrawer('Settings', document.activeElement);
          drawerTrigger.current = document.activeElement;
          openPanel('Thread');
          setThreadSettings(true);
        }}
        showHelp=${() => help.current?.showModal()}
      />
    </div>
    ${threadOpen &&
    html`<${ThreadPanel}
      sub=${threadSubtitle}
      settings=${threadSettings}
      setSettings=${setThreadSettings}
      controls=${threadControls}
      controlsButton=${threadControlsButton}
      onClose=${closeDrawer}
      closeRef=${drawerClose}
      >${renderThread
        ? renderThread({
            inlineControls: false,
            noteTo,
            clearNote: () => setNoteTo(''),
            onPublished: (text) => setSelfSpoken(text.slice(0, 140)),
          })
        : children}<//
    >`}
  </div>`;
}
