/**
 * @fileoverview Pro: "Forgot password?": asking for the link, choosing the new password, and in Settings the address
 * the link goes to. Community Edition has none of these API routes, so nothing links here and Settings shows nothing.
 */
import { html, useEffect, useState } from './vendor/htm-preact-standalone-3.1.1.js';
import { api, errorText } from './api.js';
import { ActionStatus, actionRequest, usePageAction } from './page-controls.js';
import { useApi } from './pages/shared.js';
import { EditionTag } from './pro-panels.js';
import { BASE, link } from './router.js';
import { SettingList, SettingRow, SettingSection, Sheet, State } from './settings-ui.js';

const toLogin = () =>
  html`<a class="btn auth-submit" href=${BASE + 'login'} onClick=${link('/login')}>Back to sign in</a>`;

const card = (title, lead, body, onSubmit) =>
  html`<div class="center">
    <form class="card auth-card" onSubmit=${onSubmit ?? ((e) => e.preventDefault())} aria-labelledby="pr-h">
      <div class="auth-head">
        <p class="brand">
          <img src="conclavehub/logo.png" alt="" width="32" height="32" />Conclave<span>Hub</span><${EditionTag} />
        </p>
        <h1 id="pr-h" class="auth-title">${title}</h1>
        <p class="lead">${lead}</p>
      </div>
      ${body}
    </form>
  </div>`;

export function ForgotPassword() {
  const [login, setLogin] = useState('');
  const [sent, setSent] = useState(false);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setErr('');
    const r = await api('api/password/forgot', { method: 'POST', body: { login: login.trim() } });
    setBusy(false);
    if (!r.ok) return setErr(errorText(r, 'Could not ask for a link.'));
    setSent(true);
  }

  if (sent)
    return card(
      'Check your email',
      'If this account has a recovery address, a link is on its way. It works for 30 minutes.',
      html`<p class="hint">Nothing after a few minutes? Look in Spam, or ask an admin for a new password.</p>
        ${toLogin()}`
    );
  return card(
    'Forgot your password?',
    'We email you a link to choose a new one.',
    html`${err && html`<p class="error" role="alert">${err}</p>`}
      <label class="field"
        >Username or email
        <input
          value=${login}
          onInput=${(e) => setLogin(e.currentTarget.value)}
          autocomplete="username"
          autocapitalize="none"
          maxlength="320"
          required
      /></label>
      <button class="btn primary auth-submit" disabled=${busy}>${busy ? 'Sending…' : 'Email me a link'}</button>
      ${toLogin()}`,
    submit
  );
}

export function ResetPassword({ token }) {
  const [who, setWho] = useState(null);
  const [form, setForm] = useState({ password: '', confirm: '' });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const url = 'api/password/reset/' + encodeURIComponent(token);
  useEffect(() => {
    api(url).then((r) => setWho(r.ok ? r.json.data : { error: errorText(r, 'This reset link does not work') }));
  }, [token]);

  async function submit(e) {
    e.preventDefault();
    if (form.password !== form.confirm) return setErr('The two passwords are not the same.');
    setBusy(true);
    setErr('');
    const r = await api(url, { method: 'POST', body: { password: form.password } });
    setBusy(false);
    if (!r.ok) return setErr(errorText(r, 'Could not change the password.'));
    // A full load: this browser's own sign-in has ended too.
    location.replace(BASE + 'login?reset=1');
  }

  if (!who) return html`<p class="boot">Loading…</p>`;
  if (who.error)
    return card(
      'This link does not work',
      'It is used, expired or replaced by a newer one.',
      html`<a class="btn primary auth-submit" href=${BASE + 'forgot'} onClick=${link('/forgot')}>Get a new link</a>
        ${toLogin()}`
    );
  const field = (key, label) =>
    html`<label class="field"
      >${label}
      <input
        type="password"
        value=${form[key]}
        onInput=${(e) => setForm({ ...form, [key]: e.currentTarget.value })}
        autocomplete="new-password"
        minlength="10"
        required
    /></label>`;
  return card(
    'Choose a new password',
    `For "${who.username}". Every device is signed out afterwards.`,
    html`${err && html`<p class="error" role="alert">${err}</p>`}
      <input type="hidden" name="username" autocomplete="username" value=${who.username} />
      ${field('password', 'New password (at least 10 characters)')} ${field('confirm', 'New password again')}
      <button class="btn primary auth-submit" disabled=${busy}>${busy ? 'Saving…' : 'Change password'}</button>`,
    submit
  );
}

/** Settings, Notifications: the address a reset link may go to, proven with the password and an emailed code. */
export function RecoveryAddress() {
  const [d, reload] = useApi('api/me/recovery');
  const [open, setOpen] = useState(false);
  const [sentTo, setSentTo] = useState('');
  const [form, setForm] = useState({ email: '', password: '', code: '' });
  const action = usePageAction();
  if (!d || d.error || !d.ready) return null;
  const input = (key, label, props) =>
    html`<label class="field"
      >${label}
      <input
        ...${props}
        value=${form[key]}
        onInput=${(e) => setForm({ ...form, [key]: e.currentTarget.value })}
        required
    /></label>`;
  const start = () => {
    action.clear();
    setSentTo('');
    setForm({ email: d.email, password: '', code: '' });
    setOpen(true);
  };
  const submit = (e) => {
    e.preventDefault();
    if (!sentTo)
      return action.run('Sending…', async () => {
        const body = { email: form.email.trim(), password: form.password };
        await actionRequest('api/me/recovery', { method: 'POST', body });
        setForm({ ...form, password: '' });
        setSentTo(body.email);
        return `We sent a code to ${body.email}.`;
      });
    return action.run('Checking…', async () => {
      await actionRequest('api/me/recovery/confirm', { method: 'POST', body: { code: form.code } });
      await reload();
      setOpen(false);
      return 'Saved.';
    });
  };
  return html`<${SettingSection} title="Password recovery" text="Where a link goes when you forget your password.">
    <${SettingList}>
      <${SettingRow}
        title="Recovery address"
        text=${d.email || 'Without one, only an admin can give you a new password.'}
        state=${html`<${State} tone=${d.email ? 'good' : 'off'}>${d.email ? 'Confirmed' : 'Not set'}<//>`}
      >
        <button type="button" class="btn small" onClick=${start}>${d.email ? 'Change' : 'Set up'}</button>
      <//>
    <//>
    ${!open && html`<${ActionStatus} action=${action} />`}
    ${open &&
    html`<${Sheet} title="Recovery address" onClose=${() => setOpen(false)}>
      <form class="stack" onSubmit=${submit}>
        ${sentTo
          ? input('code', '6-digit code', { inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6 })
          : html`${input('email', 'Email address', { type: 'email', autocomplete: 'email', maxlength: 320 })}
            ${input('password', 'Your current password', { type: 'password', autocomplete: 'current-password' })}`}
        <div class="pg-actions">
          <button class="btn primary" disabled=${!!action.busy}>${sentTo ? 'Confirm' : 'Email me a code'}</button>
        </div>
        <${ActionStatus} action=${action} />
      </form>
    <//>`}
  <//>`;
}
