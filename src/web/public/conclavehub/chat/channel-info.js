/**
 * @fileoverview A channel: its details, notifications, members, invites and access.
 */
import { html, useEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api, errorText } from '../api.js';
import { BASE, link } from '../router.js';
import { agentAvatar } from '../avatar.js';
import { NOTIFY0 } from '../notify.js';
import { setPrefs } from './prefs.js';
import { enc } from './shared.js';
import { SidePanel } from './side-panel.js';
import { inline } from './message-body.js';
import { StatusDot, statusOf } from './people.js';
import { reloadOn } from '../events.js';

/** Per-channel notification level (Mattermost's channel notification preferences). */
export function ChannelNotify({ wsId, ch, label, prefs, onClose }) {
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

/** Pro: invite someone who has no account yet; the link or email makes it and joins this workspace. */
function InviteByEmail({ wsId }) {
  const [data, setData] = useState(null);
  const [email, setEmail] = useState('');
  const [asGuest, setAsGuest] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [inviteLink, setInviteLink] = useState('');
  const [copied, setCopied] = useState(false);
  const url = `api/workspaces/${enc(wsId)}/invites`;
  useEffect(() => {
    api(url).then((r) => r.ok && r.json.data.available && setData(r.json.data));
  }, [wsId]);
  if (!data) return null;
  const canCreateLink = data.canCreateLink !== false;
  const send = async (e) => {
    e.preventDefault();
    if (!email.trim()) return;
    setErr('');
    setMsg('');
    setInviteLink('');
    setBusy(true);
    const r = await api(url, { method: 'POST', body: { email: email.trim(), guest: asGuest, delivery: 'email' } });
    setBusy(false);
    if (!r.ok) return setErr(errorText(r, 'Could not send it.'));
    setData(r.json.data);
    setMsg(`Invite sent to ${email.trim()}.`);
    setEmail('');
  };
  const createLink = async () => {
    setErr('');
    setMsg('');
    setCopied(false);
    setBusy(true);
    const body = { delivery: 'link', guest: asGuest, ...(email.trim() ? { email: email.trim() } : {}) };
    const r = await api(url, { method: 'POST', body });
    setBusy(false);
    if (!r.ok) return setErr(errorText(r, 'Could not create link.'));
    setData(r.json.data);
    const target = r.json.data.invitePath || r.json.data.inviteUrl || '';
    const full = target ? new URL(target.replace(/^\/+/, ''), new URL(BASE, location.origin)).href : '';
    setInviteLink(full);
    setMsg('One-time invite link created. Works once and for 7 days.');
    setEmail('');
  };
  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(inviteLink);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* selectable fallback */
    }
  };
  const cancel = async (i) => {
    const r = await api(`${url}/${enc(i.id)}`, { method: 'DELETE' });
    if (!r.ok) return setErr(errorText(r, 'Could not cancel it.'));
    setData(r.json.data);
  };
  return html`<h4>Invite someone</h4>
    ${(data.canInvite || canCreateLink) &&
    html`<form
      class="row-btns start"
      onSubmit=${(e) => {
        if (data.canInvite) return send(e);
        e.preventDefault();
        void createLink();
      }}
    >
      <label class="sr-only" for="ws-invite">Email address to invite</label>
      <input
        id="ws-invite"
        type="email"
        placeholder=${data.canInvite ? 'name@example.com' : 'Email (optional for link)'}
        value=${email}
        onInput=${(e) => setEmail(e.currentTarget.value)}
      />
      <label class="check">
        <input type="checkbox" checked=${asGuest} onChange=${(e) => setAsGuest(e.currentTarget.checked)} />
        As guest
      </label>
      ${data.canInvite
        ? html`<button class="btn small" disabled=${busy || !email.trim()}>${busy ? 'Sending…' : 'Send email'}</button>
            <button type="button" class="btn small" disabled=${busy} onClick=${createLink}>Create link</button>`
        : html`<button class="btn small" disabled=${busy}>${busy ? 'Creating…' : 'Create invite link'}</button>`}
    </form>`}
    ${!data.canInvite &&
    html`<p class="meta">Email invites unlock once the email server is set up (Settings → Email server).</p>`}
    ${inviteLink &&
    html`<div class="row-btns start">
      <input class="grow mono" type="text" readonly aria-label="One-time invite link" value=${inviteLink} />
      <button type="button" class="btn small" onClick=${copyLink}>${copied ? 'Copied' : 'Copy'}</button>
    </div>`}
    ${data.invites.length > 0 &&
    html`<ul class="ch-members">
      ${data.invites.map(
        (i) =>
          html`<li key=${i.id}>
            <span class="grow"
              >${i.email || 'One-time invite link'}${i.guest && html` <span class="tag">Guest</span>`}
              <span class="meta"
                >${' · waiting, link works until ' + new Date(i.expiresAt).toLocaleDateString()}</span
              ></span
            >
            <button
              type="button"
              class="linkish small"
              aria-label=${'Cancel invite for ' + (i.email || 'invite link')}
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
    const load = () =>
      api(url).then((r) => {
        if (!r.ok) return;
        setData(r.json.data);
        if (r.json.data.canManage)
          api(`api/workspaces/${enc(wsId)}/members`).then((m) => m.ok && setPeople(m.json.data.members));
      });
    void load();
    return reloadOn(['data:workspaces'], load);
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
export function ChannelInfo({ ch, wsId, agents, wsAgents, status, c, onClose }) {
  return html`<${SidePanel} title="Info" sub=${'#' + (ch.name ?? ch.id)} onClose=${onClose}>
    <div class="ch-info">
      <h3>#${ch.name ?? ch.id}</h3>
      <p class="meta">
        Link it in a message as
        ~${ch.id}${ch.archived ? ' · archived' : ch.readOnly ? ' · read-only: agents read, never post' : ''}
      </p>
      <h4>Topic</h4>
      ${ch.topic
        ? html`<p class="ch-topic ellipsis">${inline(ch.topic, agents, c.me)}</p>`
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
