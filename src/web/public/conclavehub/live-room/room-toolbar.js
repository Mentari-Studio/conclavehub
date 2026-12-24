/** @fileoverview The Live Room's bottom bar: layout, sound, captions, the More menu, leave, side panels and stop. */
import { html } from '../vendor/htm-preact-standalone-3.1.1.js';
import { ICON, Icon } from './icons.js';

export const REACTIONS = [
  ['👍', 'Thumbs up'],
  ['👏', 'Applause'],
  ['❤️', 'Love'],
  ['😂', 'Laugh'],
  ['🎉', 'Celebrate'],
  ['👀', 'Watching'],
];

/** One menu at a time: opening this one closes the others. */
const closeOthers = (e) => {
  if (!e.currentTarget.open) return;
  for (const d of document.querySelectorAll('details.mpop[open]')) if (d !== e.currentTarget) d.open = false;
};

/** Closes the menu the clicked item is in and gives the focus back to its button. */
const closeMenu = (e) => {
  const menu = e.currentTarget.closest('details');
  if (!menu) return;
  menu.open = false;
  menu.querySelector('summary')?.focus();
};

/** A round button of the bar with its label below. */
const BarButton = ({ icon, size = 18, label, count, cls = '', on, buttonRef, ...rest }) =>
  html`<button
    type="button"
    ref=${buttonRef}
    class=${'mbtn' + (cls && ' ' + cls) + (on ? ' on' : '')}
    aria-pressed=${on}
    ...${rest}
  >
    <span class="mbtn-ic"><${Icon} d=${icon} size=${size} /></span>
    ${count !== undefined && html`<span class="mbtn-n">${count}</span>`}<span class="mbtn-l">${label}</span>
  </button>`;

const SegButton = ({ on, icon, label, onClick }) =>
  html`<button type="button" aria-pressed=${on} onClick=${onClick}>
    <${Icon} d=${icon} size=${14} /><span>${label}</span>
  </button>`;

function ViewMenu({ focus, setFocus, avatarMode, setAvatarMode }) {
  return html`<details class="mpop meet-view" onToggle=${closeOthers}>
    <summary class="mbtn meet-view-btn" title="Layout and avatars">
      <span class="mbtn-ic"><${Icon} d=${focus ? ICON.focus : ICON.grid} size=${18} /></span>
      <span class="meet-view-name">${focus ? 'Speaker' : 'Grid'}</span>
      <span class="mbtn-l">Layout and avatars</span>
    </summary>
    <div class="mpop-menu meet-view-menu">
      <span class="meet-view-h" id="mt-view-layout">Layout</span>
      <div class="meet-seg" role="group" aria-labelledby="mt-view-layout">
        <${SegButton} on=${!focus} icon=${ICON.grid} label="Grid" onClick=${() => setFocus(false)} />
        <${SegButton} on=${focus} icon=${ICON.focus} label="Speaker" onClick=${() => setFocus(true)} />
      </div>
      <span class="meet-view-h" id="mt-view-avatar">Avatars</span>
      <div class="meet-seg" role="group" aria-labelledby="mt-view-avatar">
        <${SegButton}
          on=${avatarMode === '2d'}
          icon=${ICON.avatar2d}
          label="Avatar"
          onClick=${() => setAvatarMode('2d')}
        />
        <${SegButton}
          on=${avatarMode === '3d'}
          icon=${ICON.cube}
          label="3D avatar"
          onClick=${() => setAvatarMode('3d')}
        />
      </div>
      <span class="meet-view-key">Press G to switch layout</span>
    </div>
  </details>`;
}

/** One line of the More menu. `run` gets the click after the menu closed, unless `stay` says to keep it open. */
const MenuItem = ({ icon, label, cls = '', stay, run }) =>
  html`<button
    type="button"
    class=${'btn small meet-icon-btn' + (cls && ' ' + cls)}
    onClick=${(e) => {
      if (!stay) closeMenu(e);
      run();
    }}
  >
    <${Icon} d=${icon} size=${14} /><span>${label}</span>
  </button>`;

function MoreMenu(p) {
  const { focus, setFocus, avatarMode, setAvatarMode, galleryOnly, setGalleryOnly, sharing, stop } = p;
  return html`<details class="mpop live-more" onToggle=${closeOthers}>
    <summary class="mbtn" title="More" aria-label="More">
      <span class="mbtn-ic"><${Icon} d=${ICON.more} size=${18} /></span><span class="mbtn-l">More</span>
    </summary>
    <div class="mpop-menu live-more-menu">
      <header class="live-more-head">
        <h2>Room controls</h2>
        <button class="icon-btn" type="button" aria-label="Close room controls" onClick=${closeMenu}>
          <${Icon} d=${ICON.close} size=${18} />
        </button>
      </header>
      <div class="meet-controls-pop">
        <div class="meet-pop-quick wrap-row">
          <${MenuItem}
            icon=${galleryOnly ? ICON.share : ICON.grid}
            label=${galleryOnly ? 'Follow shared screen' : 'Show gallery'}
            run=${() => setGalleryOnly(!galleryOnly)}
          />
          <${MenuItem}
            cls=${'meet-pop-mobile' + (focus ? ' primary' : '')}
            icon=${focus ? ICON.focus : ICON.grid}
            label=${focus ? 'Switch to grid' : 'Focus speaker'}
            run=${() => setFocus(!focus)}
          />
          <${MenuItem}
            cls="meet-pop-mobile"
            icon=${avatarMode === '3d' ? ICON.cube : ICON.avatar2d}
            label=${avatarMode === '3d' ? 'Use avatars' : 'Use 3D avatars'}
            run=${() => setAvatarMode(avatarMode === '3d' ? '2d' : '3d')}
          />
          ${sharing &&
          html`<${MenuItem} cls="primary meet-pop-mobile" icon=${ICON.share} label="Stop share" run=${p.stopShare} />`}
        </div>
        ${!sharing &&
        html`<div class="meet-pop-field meet-pop-mobile-share">
          <label for="mt-share-mob">Share view</label>
          <select
            id="mt-share-mob"
            value=""
            onChange=${(e) => {
              const v = e.currentTarget.value;
              closeMenu(e);
              e.currentTarget.value = '';
              if (v === 'tasks') p.showTasks();
              else if (v) p.shareTerminal(v.slice('agent:'.length));
            }}
          >
            <option value="">Choose a view</option>
            <option value="tasks">Tasks</option>
            ${p.terminals.map(
              ({ id, name }) => html`<option key=${id} value=${'agent:' + id}>${name} · Harness (view only)</option>`
            )}
          </select>
        </div>`}
        <div role="group" class="meet-react-grid meet-pop-mobile-react" aria-label="Quick reactions">
          ${REACTIONS.map(
            ([emoji, label]) =>
              html`<button
                type="button"
                class="btn small meet-react-btn"
                key=${emoji}
                aria-label=${label}
                onClick=${(e) => {
                  closeMenu(e);
                  p.react(emoji);
                }}
              >
                <span aria-hidden="true">${emoji}</span>
              </button>`
          )}
        </div>
        <div class="meet-pop-actions">
          <${MenuItem} icon=${ICON.settings} label="Thread controls" run=${p.openThreadControls} />
          <${MenuItem}
            cls="meet-pop-transcript"
            icon=${ICON.transcript}
            label="Transcript"
            run=${() => p.toggleDrawer('Transcript', document.activeElement)}
          />
          <${MenuItem}
            icon=${ICON.decisions}
            label="Decisions"
            run=${() => p.toggleDrawer('Decisions', document.activeElement)}
          />
          <${MenuItem}
            icon=${ICON.tree}
            label="Delegation tree"
            run=${() => p.toggleDrawer('Tree', document.activeElement)}
          />
          <${MenuItem} icon=${ICON.help} label="Keyboard shortcuts" run=${p.showHelp} />
          <${MenuItem}
            cls="danger meet-pop-mobile"
            icon=${ICON.stop}
            label=${stop.armed ? 'Confirm stop' : 'Stop room tasks'}
            stay=${!stop.armed}
            run=${stop.press}
          />
        </div>
      </div>
    </div>
  </details>`;
}

/**
 * `sound` is what useRoomAudio returns; `leave` and `stop` are buttons that ask twice ({ armed, press });
 * `open` is the side panel that shows now, or ''.
 */
export function RoomToolbar(p) {
  const { sound, captions, leave, stop, open, toggleDrawer } = p;
  const muted = sound.sound.muted;
  return html`<footer class="meet-bar" aria-label="Room controls">
    <div class="meet-bar-start"><${ViewMenu} ...${p} /></div>
    <div class="meet-bar-mid">
      <${BarButton}
        icon=${muted ? ICON.soundOff : ICON.soundOn}
        label=${muted ? 'Muted' : 'Sound'}
        on=${!muted}
        title=${sound.available ? 'Room sound (M)' : 'Room sound needs a secure browser connection'}
        disabled=${!sound.available}
        onClick=${sound.toggle}
      />
      ${captions &&
      html`<${BarButton}
        icon=${ICON.captions}
        size=${20}
        label="Captions"
        on=${captions.on}
        aria-controls="live-meeting-caption"
        onClick=${captions.toggle}
      />`}
      ${p.sharing &&
      html`<${BarButton} cls="mbtn-desk-only on" icon=${ICON.share} label="Stop share" onClick=${p.stopShare} />`}
      <${MoreMenu} ...${p} />
      <${BarButton}
        cls=${'end' + (leave.armed ? ' armed' : '')}
        icon=${ICON.end}
        label=${leave.armed ? 'Confirm?' : 'Leave'}
        title="Leave Live Room"
        onClick=${leave.press}
      />
    </div>
    <div class="meet-bar-end">
      <${BarButton}
        icon=${ICON.people}
        label="People"
        count=${p.people}
        on=${open === 'Agents'}
        title="People & Agents (L)"
        onClick=${(e) => toggleDrawer('Agents', e.currentTarget)}
      />
      ${p.hasThread &&
      html`<${BarButton}
        icon=${ICON.chat}
        label="Thread"
        on=${open === 'Thread'}
        title="Thread"
        aria-label="Thread"
        onClick=${(e) => p.openThread(e.currentTarget)}
      />`}
      <${BarButton}
        cls="meet-log-control"
        icon=${ICON.transcript}
        label="Log"
        on=${open === 'Transcript'}
        title="Transcript (T)"
        onClick=${(e) => toggleDrawer('Transcript', e.currentTarget)}
      />
      <span class="meet-bar-rule" aria-hidden="true"></span>
      <${BarButton}
        cls=${'mbtn-desk-only warn' + (stop.armed ? ' armed' : '')}
        icon=${ICON.stop}
        label=${stop.armed ? 'Confirm?' : 'Stop'}
        title="Stop work in this room"
        onClick=${stop.press}
      />
    </div>
  </footer>`;
}
