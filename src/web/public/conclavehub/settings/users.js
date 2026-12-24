/**
 * @fileoverview Settings, Users (shown by the Pro edition, which has accounts).
 */
import { html, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { uiConfirm } from '../modal.js';
import { ActionStatus, LoadStatus, actionRequest, usePageAction } from '../page-controls.js';
import { SettingList, SettingRow, SettingSection, Sheet, State } from '../settings-ui.js';
import { enc, useFetch } from './shared.js';

export function AdminUsersSettings() {
  const [usersRes, reload, err] = useFetch('api/admin/users');
  const [adding, setAdding] = useState(false);
  const action = usePageAction();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState('user');
  const [spendCap, setSpendCap] = useState('');

  const users = Array.isArray(usersRes) ? usersRes : [];

  const createUser = (e) => {
    e.preventDefault();
    if (!username.trim()) return;
    const cap = Number(spendCap);
    void action.run(`Creating user ${username.trim()}…`, async () => {
      const r = await actionRequest(
        'api/admin/users',
        {
          method: 'POST',
          body: {
            username: username.trim(),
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
      return otp ? `Created user. One-time password: ${otp}` : 'User created.';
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

  return html`<${SettingSection}
      title=${`People (${users.length})`}
      action=${html`<button
        type="button"
        class="btn small primary"
        onClick=${() => {
          action.clear();
          setAdding(true);
        }}
      >
        Add person
      </button>`}
    >
      ${!adding && html`<${ActionStatus} action=${action} />`}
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
              <button type="button" class="btn small" disabled=${!!action.busy} onClick=${() => toggleDisabled(u)}>
                ${u.disabled ? 'Let back in' : 'Block'}
              </button>
              <button type="button" class="btn small" disabled=${!!action.busy} onClick=${() => forceLogout(u)}>
                Sign out
              </button>
              <button type="button" class="btn small" disabled=${!!action.busy} onClick=${() => removeUser(u)}>
                Delete
              </button>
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
    <//>`}`;
}
