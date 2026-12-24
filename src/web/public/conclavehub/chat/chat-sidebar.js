/**
 * @fileoverview The channel sidebar: workspace menu, quick links, and the channel and direct message lists.
 */
import { html } from '../vendor/htm-preact-standalone-3.1.1.js';
import { WorkspaceLogo } from '../workspace/workspace-logo.js';
import { BASE, link, navigate } from '../router.js';
import { enc } from './shared.js';
import { ICON, Icon } from './icons.js';
import { NAV } from '../nav.js';
import { CICON } from './composer.js';
import { UNREADS_KEY, lsSet } from './drafts.js';
import { Section, SectionMenu } from './sidebar.js';

/** The whole left column. */
export function chatSidebar({
  wsMenuRef,
  wsMenu,
  setWsMenu,
  ws,
  setAdding,
  setBrowse,
  amAdmin,
  id,
  view,
  newMenuRef,
  newMenu,
  setNewMenu,
  canDm,
  setNewDm,
  lists,
  href,
  go,
  find,
  setFind,
  unreadsOnly,
  setUnreadsOnly,
  openWide,
  setMenu,
  previewPath,
  openDrafts,
  openScheduled,
  setSide,
  side,
  channel,
  saved,
  threadUnread,
  groups,
  sb,
  putSb,
  dropOn,
  sideApi,
  newCategory,
  setAsk,
  guest,
  isPerson,
  render,
  adding,
  addChannel,
  newCh,
  setNewCh,
  setAddingAgents,
}) {
  return html`<nav class="chat-side" aria-label="Channels and direct messages">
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
            ${canDm &&
            html`<button
              type="button"
              role="menuitem"
              onClick=${() => {
                setNewMenu(false);
                setNewDm(true);
              }}
            >
              New direct message
            </button>`}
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
              <${Icon} d=${ICON[k === 'wsfiles' ? 'files' : k]} size=${16} />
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
                  name && putSb({ categories: sb.categories.map((k) => (k.id === g.cat.id ? { ...k, name } : k)) }),
              })}
            onDelete=${() => putSb({ categories: sb.categories.filter((k) => k.id !== g.cat.id) })}
          />`}
          newLabel=${g.key === 'dms' ? 'New direct message' : 'Add channel'}
          onNew=${g.key === 'channels' && !guest
            ? () => setAdding(true)
            : g.key === 'dms' && canDm
              ? () => setNewDm(true)
              : undefined}
        >
          <ul class="side-list">
            ${g.ids.map(
              (x, i) =>
                html`${g.key === 'dms' &&
                g.ids.some(isPerson) &&
                (i === 0 || isPerson(g.ids[i - 1]) !== isPerson(x)) &&
                html`<li class="side-kind">${isPerson(x) ? 'People' : 'Agents'}</li>`}${render(x, g.key)}`
            )}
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
          canDm &&
          !unreadsOnly &&
          html`<button class="side-btn" onClick=${() => setNewDm(true)}>
            <span class="hash" aria-hidden="true">+</span>Message a person
          </button>`}
          ${g.key === 'dms' &&
          amAdmin &&
          !unreadsOnly &&
          html`<button class="side-btn side-add-agent" onClick=${() => setAddingAgents(true)}>
            <span class="side-add-av" aria-hidden="true">+</span>Add agents
          </button>`}
        <//>`
    )}
  </nav>`;
}
