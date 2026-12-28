/**
 * @fileoverview Settings, Users (shown by the Pro edition, which has accounts).
 */
import { html, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { uiConfirm } from '../modal.js';
import { ActionStatus, LoadStatus, RowMenu, actionRequest, usePageAction } from '../page-controls.js';
import { SettingList, SettingRow, SettingSection, Sheet, State } from '../settings-ui.js';
import { CodeCopyBox, enc, useFetch } from './shared.js';

export function AdminUsersSettings() {
  const [usersRes, reload, err] = useFetch('api/admin/users');
  const [lic] = useFetch('api/license');
  const [wss] = useFetch('api/workspaces');
  const [relay] = useFetch('api/relay/status');
  const [tunnel] = useFetch('api/tunnel/status');
  const [adding, setAdding] = useState(false);
  const [inviting, setInviting] = useState(false);
  const [editing, setEditing] = useState(null);
  const [credential, setCredential] = useState(null);
  const action = usePageAction();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState('user');
  const [spendCap, setSpendCap] = useState('');
  // Invite link state
  const [invWs, setInvWs] = useState('');
  const [invEmail, setInvEmail] = useState('');
  const [invGuest, setInvGuest] = useState(false);
  // Edit user state
  const [editRole, setEditRole] = useState('user');
  const [editCap, setEditCap] = useState('');
  const [editBypass, setEditBypass] = useState(false);

  const users = Array.isArray(usersRes) ? usersRes : [];
  const workspaces = Array.isArray(wss) ? wss : [];
  const maxSeats = Number(lic?.effectiveMaxUsers) || 0;
  const seatTitle = maxSeats > 1 ? `People (${users.length} / ${maxSeats} seats)` : `People (${users.length})`;
  const atSeatLimit = maxSeats > 1 && users.length >= maxSeats;

  const openInvite = () => {
    action.clear();
    setInvWs(workspaces[0]?.id || '');
    setInvEmail('');
    setInvGuest(false);
    setInviting(true);
  };

  const openEdit = (u) => {
    action.clear();
    setEditRole(u.role || 'user');
    setEditCap(u.monthlySpendCapUsd ? String(u.monthlySpendCapUsd) : '');
    setEditBypass(!!u.canBypassPermissions);
    setEditing(u);
  };

  const createUser = (e) => {
    e.preventDefault();
    if (!username.trim()) return;
    const cap = Number(spendCap);
    const createdName = username.trim();
    void action.run(`Creating user ${createdName}…`, async () => {
      const r = await actionRequest(
        'api/admin/users',
        {
          method: 'POST',
          body: {
            username: createdName,
            role,
            ...(password.trim() ? { password: password.trim() } : {}),
            ...(Number.isFinite(cap) && cap > 0 ? { monthlySpendCapUsd: cap } : {}),
          },
        },
        'Could not create user.'
      );
      setAdding(false);
      setUsername('');
      setPassword('');
      setSpendCap('');
      await reload();
      const otp = r.json?.data?.oneTimePassword;
      if (otp) {
        setCredential({
          title: `One-time password for ${createdName}`,
          value: otp,
          hint: 'Share this once. They will be asked to choose a new password when signing in.',
        });
        return `Created ${createdName}.`;
      }
      return 'User created.';
    });
  };

  const createInviteLink = (e) => {
    e.preventDefault();
    const targetWs = invWs || workspaces[0]?.id;
    if (!targetWs) return;
    void action.run('Creating invite link…', async () => {
      const r = await actionRequest(
        `api/workspaces/${enc(targetWs)}/invites`,
        {
          method: 'POST',
          body: {
            delivery: 'link',
            guest: invGuest,
            ...(invEmail.trim() ? { email: invEmail.trim() } : {}),
          },
        },
        'Could not create invite link.'
      );
      const path = r.json?.data?.invitePath || '';
      const base = [relay?.publicUrl, tunnel?.publicUrl, location.origin]
        .map((u) => (u ? String(u).replace(/\/+$/, '') : ''))
        .find(Boolean);
      const shareUrl = path ? `${base}/${String(path).replace(/^\/+/, '')}` : r.json?.data?.inviteUrl || '';
      setInviting(false);
      setCredential({
        title: `One-time invite link${invEmail.trim() ? ` for ${invEmail.trim()}` : ''}`,
        value: shareUrl,
        hint: 'Works once and expires in 7 days.',
      });
      return 'Invite link created.';
    });
  };

  const saveEdit = (e) => {
    e.preventDefault();
    if (!editing) return;
    const rawCap = editCap.trim();
    const cap = rawCap === '' ? null : Number(rawCap);
    const body = {
      role: editRole,
      canBypassPermissions: editBypass,
      monthlySpendCapUsd: cap === null ? null : Number.isFinite(cap) && cap >= 0 ? cap : null,
    };
    const target = editing.username;
    void action.run(`Saving ${target}…`, async () => {
      await actionRequest(`api/admin/users/${enc(target)}`, { method: 'PATCH', body }, 'Could not update user.');
      setEditing(null);
      await reload();
      return `Updated ${target}. They will sign in again to pick up changes.`;
    });
  };

  const resetPassword = async (u) => {
    if (
      !(await uiConfirm(`Reset password for "${u.username}"? Their current sessions will be signed out.`, {
        title: 'Reset password?',
        confirmText: 'Reset password',
      }))
    )
      return;
    void action.run(`Resetting password for ${u.username}…`, async () => {
      const r = await actionRequest(
        `api/admin/users/${enc(u.username)}/reset-password`,
        { method: 'POST', body: {} },
        'Could not reset password.'
      );
      const otp = r.json?.data?.oneTimePassword;
      if (otp) {
        setCredential({
          title: `New one-time password for ${u.username}`,
          value: otp,
          hint: 'Share this once. They will be asked to choose a new password on next sign-in.',
        });
      }
      await reload();
      return `Reset password for ${u.username}.`;
    });
  };

  const toggleDisabled = (u) =>
    action.run(`${u.disabled ? 'Enabling' : 'Disabling'} ${u.username}…`, async () => {
      await actionRequest(`api/admin/users/${enc(u.username)}`, {
        method: 'PATCH',
        body: { disabled: !u.disabled },
      });
      await reload();
      return u.disabled ? `Enabled ${u.username}.` : `Disabled ${u.username}.`;
    });

  const forceLogout = (u) =>
    action.run(`Signing out ${u.username}…`, async () => {
      await actionRequest(`api/admin/users/${enc(u.username)}/logout`, { method: 'POST', body: {} });
      await reload();
      return `Revoked active sessions for ${u.username}.`;
    });

  const removeUser = async (u) => {
    if (!(await uiConfirm(`Delete user "${u.username}"?`))) return;
    void action.run(`Deleting ${u.username}…`, async () => {
      await actionRequest(`api/admin/users/${enc(u.username)}`, { method: 'DELETE', body: {} });
      await reload();
      return `Deleted ${u.username}.`;
    });
  };

  const sheetOpen = adding || inviting || !!editing;

  return html`<${SettingSection}
      title=${seatTitle}
      action=${html`<div class="pg-actions">
        ${workspaces.length > 0 &&
        html`<button type="button" class="btn small" disabled=${atSeatLimit} onClick=${openInvite}>
          Invite link
        </button>`}
        <button
          type="button"
          class="btn small primary"
          disabled=${atSeatLimit}
          onClick=${() => {
            action.clear();
            setAdding(true);
          }}
        >
          Add person
        </button>
      </div>`}
    >
      ${atSeatLimit &&
      html`<p class="meta">All ${maxSeats} licensed seats are in use. Remove or upgrade seats to add more people.</p>`}
      ${credential &&
      html`<div class="pg-box stack" role="status">
        <div class="pg-row-between">
          <strong>${credential.title}</strong>
          <button type="button" class="btn small" onClick=${() => setCredential(null)}>Dismiss</button>
        </div>
        <${CodeCopyBox} value=${credential.value} />
        <p class="hint flush">${credential.hint}</p>
      </div>`}
      ${!sheetOpen && html`<${ActionStatus} action=${action} />`}
      <${LoadStatus} error=${err} />
      <${SettingList}>
        ${users.map(
          (u) =>
            html`<${SettingRow}
              key=${u.username}
              title=${u.username}
              state=${html`<${State} tone=${u.disabled ? 'warn' : 'good'}
                >${u.disabled ? 'Cannot sign in' : ({ admin: 'Admin', viewer: 'Can only look' }[u.role] ?? 'Member')}<//
              >`}
              text=${[
                u.stats && `${u.stats.liveSessions} running now`,
                u.stats && `${u.stats.caseCount} folders`,
                u.monthlySpendCapUsd && `up to $${u.monthlySpendCapUsd} a month`,
              ]
                .filter(Boolean)
                .join(' · ')}
            >
              <button type="button" class="btn small" disabled=${!!action.busy} onClick=${() => openEdit(u)}>
                Edit
              </button>
              <${RowMenu} label=${`More actions for ${u.username}`}>
                <button type="button" role="menuitem" disabled=${!!action.busy} onClick=${() => resetPassword(u)}>
                  Reset password
                </button>
                <button type="button" role="menuitem" disabled=${!!action.busy} onClick=${() => toggleDisabled(u)}>
                  ${u.disabled ? 'Let back in' : 'Block'}
                </button>
                <button type="button" role="menuitem" disabled=${!!action.busy} onClick=${() => forceLogout(u)}>
                  Sign out
                </button>
                <button type="button" role="menuitem" disabled=${!!action.busy} onClick=${() => removeUser(u)}>
                  Delete
                </button>
              <//>
            <//>`
        )}
      <//>
    <//>
    ${adding &&
    html`<${Sheet} title="Add person" onClose=${() => setAdding(false)}>
      <form class="stack" onSubmit=${createUser}>
        <div class="pg-form-grid">
          <div class="field">
            <label for="adm-u-name">Username</label>
            <input
              id="adm-u-name"
              placeholder="username"
              value=${username}
              onInput=${(e) => setUsername(e.currentTarget.value)}
              required
            />
          </div>
          <div class="field">
            <label for="adm-u-pass">Password</label>
            <input
              id="adm-u-pass"
              type="password"
              placeholder="Empty: we make a one-time one"
              value=${password}
              onInput=${(e) => setPassword(e.currentTarget.value)}
            />
          </div>
          <div class="field">
            <label for="adm-u-role">Role</label>
            <select id="adm-u-role" value=${role} onChange=${(e) => setRole(e.currentTarget.value)}>
              <option value="user">User</option>
              <option value="admin">Admin</option>
              <option value="viewer">Viewer</option>
            </select>
          </div>
          <div class="field">
            <label for="adm-u-cap">Monthly spend cap (USD)</label>
            <input
              id="adm-u-cap"
              type="number"
              min="0"
              step="1"
              placeholder="No cap"
              value=${spendCap}
              onInput=${(e) => setSpendCap(e.currentTarget.value)}
            />
          </div>
        </div>
        <${ActionStatus} action=${action} />
        <div class="pg-actions">
          <button class="btn primary" disabled=${!!action.busy}>${action.busy || 'Add person'}</button>
        </div>
      </form>
    <//>`}
    ${inviting &&
    html`<${Sheet} title="Create 1-time invite link" onClose=${() => setInviting(false)}>
      <p class="meta">Works even without an email server. Share the link once; it expires in 7 days.</p>
      <form class="stack" onSubmit=${createInviteLink}>
        <div class="pg-form-grid">
          <div class="field">
            <label for="adm-inv-ws">Workspace</label>
            <select id="adm-inv-ws" value=${invWs} onChange=${(e) => setInvWs(e.currentTarget.value)}>
              ${workspaces.map((w) => html`<option key=${w.id} value=${w.id}>${w.name}</option>`)}
            </select>
          </div>
          <div class="field">
            <label for="adm-inv-email">Email (optional)</label>
            <input
              id="adm-inv-email"
              type="email"
              placeholder="name@example.com"
              value=${invEmail}
              onInput=${(e) => setInvEmail(e.currentTarget.value)}
            />
          </div>
        </div>
        <label class="check">
          <input type="checkbox" checked=${invGuest} onChange=${(e) => setInvGuest(e.currentTarget.checked)} />
          Invite as guest
        </label>
        <${ActionStatus} action=${action} />
        <div class="pg-actions">
          <button class="btn primary" disabled=${!!action.busy || !workspaces.length}>
            ${action.busy || 'Create link'}
          </button>
        </div>
      </form>
    <//>`}
    ${editing &&
    html`<${Sheet} title=${`Edit ${editing.username}`} onClose=${() => setEditing(null)}>
      <form class="stack" onSubmit=${saveEdit}>
        <div class="pg-form-grid">
          <div class="field">
            <label for="adm-e-role">Role</label>
            <select id="adm-e-role" value=${editRole} onChange=${(e) => setEditRole(e.currentTarget.value)}>
              <option value="user">User</option>
              <option value="admin">Admin</option>
              <option value="viewer">Viewer</option>
            </select>
          </div>
          <div class="field">
            <label for="adm-e-cap">Monthly spend cap (USD)</label>
            <input
              id="adm-e-cap"
              type="number"
              min="0"
              step="1"
              placeholder="No cap"
              value=${editCap}
              onInput=${(e) => setEditCap(e.currentTarget.value)}
            />
          </div>
        </div>
        <label class="check">
          <input type="checkbox" checked=${editBypass} onChange=${(e) => setEditBypass(e.currentTarget.checked)} />
          Allow shell & privileged commands
        </label>
        <${ActionStatus} action=${action} />
        <div class="pg-actions">
          <button class="btn primary" disabled=${!!action.busy}>${action.busy || 'Save changes'}</button>
        </div>
      </form>
    <//>`}`;
}
