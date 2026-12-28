/**
 * @fileoverview ConclaveHub web UI shell (BRAINSTORM H, build step 1): router, auth gate, first-run
 * admin, login, home, SSE client. Preact + htm, vendored, no build step.
 *
 * Every URL is relative to <base href> so a reverse-proxy sub-path works. Every request sends
 * `x-conclavehub-login: 1`, which stops the server's Basic challenge from opening the browser's
 * own login dialog over ours. Server text is rendered as text (htm escapes), never as HTML.
 */
import './tooltip.js';
import './button-icons.js';
import { html, render, useEffect, useRef, useState } from './vendor/htm-preact-standalone-3.1.1.js';
import { api, basic, errorText } from './api.js';
import { avatarUrl } from './avatar.js';
import { TaskBoardPage } from './pages/task-board.js';
import { ForgotPassword, ResetPassword } from './password-reset.js';
import { ProfileStep } from './wizard/profile-step.js';
import { Wizard } from './wizard/wizard.js';
import { BASE, currentPath, link, navigate, onNavigate } from './router.js';
import { PageHead } from './page-controls.js';
import { Home } from './pages/home.js';
import { EditionTag } from './pro-panels.js';
import { ChatPage } from './chat/chat-page.js';
import { GlobalHeader } from './shell/global-header.js';
import { PhoneTabs } from './shell/phone-nav.js';
import { TeamBar } from './shell/team-bar.js';
import { useNavBadges } from './shell/nav-badges.js';
import { AssistantPage } from './pages/assistant.js';
import { SupportPage } from './pages/support.js';
import { TracesPage } from './pages/traces.js';
import { connectEvents, reloadOn } from './events.js';
import { startNotifications } from './notify.js';
import { GlobalSearchPalette } from './search-palette.js';
import { PageErrorBoundary, installGlobalErrorReporting } from './error-boundary.js';
import { ActivityPage } from './pages/activity.js';
import { AgentsPage } from './pages/agents.js';
import { ComputersPage } from './pages/computers.js';
import { LearningPage } from './pages/learning.js';
import { SessionsPage } from './pages/sessions.js';
import { SettingsPage } from './settings/settings-page.js';
import { SkillsPage } from './pages/skills.js';
import { UsagePage } from './pages/usage.js';
import { ModelPrioritySettings } from './settings/model-priority.js';

export { currentPath, navigate };

// ---------------------------------------------------------------- live events

function useEvents(enabled) {
  const [state, setState] = useState('connecting');
  useEffect(() => (enabled ? connectEvents(setState) : undefined), [enabled]);
  return state;
}

// ---------------------------------------------------------------- screens

function Brand() {
  return html`<p class="brand">
    <img src="conclavehub/logo.png" alt="" width="32" height="32" />Conclave<span>Hub</span><${EditionTag} />
  </p>`;
}

function SetupAdmin({ onDone }) {
  const [form, setForm] = useState({ code: '', username: '', password: '', confirm: '' });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setForm({ ...form, [k]: e.currentTarget.value });

  async function submit(e) {
    e.preventDefault();
    if (form.password !== form.confirm) return setErr('The two passwords are not the same.');
    setBusy(true);
    setErr('');
    const r = await api('api/conclavehub/setup-admin', {
      method: 'POST',
      body: { code: form.code, username: form.username, password: form.password },
    });
    if (!r.ok) {
      setBusy(false);
      return setErr(errorText(r, 'Could not create the admin.'));
    }
    const login = await api('api/me', { headers: { Authorization: basic(r.json.data.username, form.password) } });
    setBusy(false);
    if (!login.ok) return navigate('/login?created=1', true);
    onDone(login.json.data);
  }

  return html`<div class="center">
    <form class="card auth-card" onSubmit=${submit} aria-labelledby="sa-h">
      <div class="auth-head">
        <${Brand} />
        <h1 id="sa-h" class="auth-title">Create the admin account</h1>
        <p class="lead">First run. The setup code is printed in the terminal where the ConclaveHub server started.</p>
      </div>
      ${err && html`<p class="error" role="alert">${err}</p>`}
      <div class="field">
        <label for="sa-code">Setup code</label>
        <input
          id="sa-code"
          value=${form.code}
          onInput=${set('code')}
          autocomplete="one-time-code"
          autocapitalize="characters"
          required
        />
      </div>
      <div class="field">
        <label for="sa-user">Username</label>
        <input
          id="sa-user"
          value=${form.username}
          onInput=${set('username')}
          autocomplete="username"
          autocapitalize="none"
          aria-describedby="sa-user-hint"
          required
        />
        <span id="sa-user-hint" class="hint">Lowercase letters, digits, - or _.</span>
      </div>
      <div class="field">
        <label for="sa-pass">Password</label>
        <input
          id="sa-pass"
          type="password"
          value=${form.password}
          onInput=${set('password')}
          autocomplete="new-password"
          minlength="10"
          aria-describedby="sa-pass-hint"
          required
        />
        <span id="sa-pass-hint" class="hint">At least 10 characters.</span>
      </div>
      <div class="field">
        <label for="sa-confirm">Password again</label>
        <input
          id="sa-confirm"
          type="password"
          value=${form.confirm}
          onInput=${set('confirm')}
          autocomplete="new-password"
          required
        />
      </div>
      <button class="btn primary auth-submit" disabled=${busy}>${busy ? 'Creating…' : 'Create admin'}</button>
    </form>
  </div>`;
}

/** Pro: an email invite's link. The token is the credential; the account is made with the workspace's seat. */
function AcceptInvite({ token, onDone }) {
  const [inv, setInv] = useState(null);
  const [form, setForm] = useState({ username: '', password: '', confirm: '' });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setForm({ ...form, [k]: e.currentTarget.value });
  const url = 'api/invites/' + encodeURIComponent(token);
  useEffect(() => {
    api(url).then((r) => setInv(r.ok ? r.json.data : { error: errorText(r, 'This invite link does not work.') }));
  }, [token]);

  async function submit(e) {
    e.preventDefault();
    if (form.password !== form.confirm) return setErr('The two passwords are not the same.');
    setBusy(true);
    setErr('');
    const r = await api(url + '/accept', {
      method: 'POST',
      body: { username: form.username, password: form.password },
    });
    if (!r.ok) {
      setBusy(false);
      return setErr(errorText(r, 'Could not make the account.'));
    }
    const login = await api('api/me', { headers: { Authorization: basic(r.json.data.user.username, form.password) } });
    setBusy(false);
    if (!login.ok) return navigate('/login?created=1', true);
    onDone(login.json.data);
  }

  if (!inv) return html`<p class="boot">Loading…</p>`;
  if (inv.error)
    return html`<div class="center">
      <div class="card auth-card">
        <div class="auth-head">
          <${Brand} />
          <h1 class="auth-title">This invite link does not work</h1>
          <p class="lead">${inv.error}. Ask whoever invited you for a new one.</p>
        </div>
        <a class="btn auth-submit" href=${BASE + 'login'}>Sign in</a>
      </div>
    </div>`;
  return html`<div class="center">
    <form class="card auth-card" onSubmit=${submit} aria-labelledby="iv-h">
      <div class="auth-head">
        <${Brand} />
        <h1 id="iv-h" class="auth-title">Join ${inv.workspace}</h1>
        <p class="lead">
          ${inv.invitedBy} invited ${inv.email || 'you'}${inv.guest ? ' as a guest' : ''}. Choose how you will sign in.
        </p>
      </div>
      ${err && html`<p class="error" role="alert">${err}</p>`}
      <div class="field">
        <label for="iv-user">Username</label>
        <input
          id="iv-user"
          value=${form.username}
          onInput=${set('username')}
          autocomplete="username"
          autocapitalize="none"
          aria-describedby="iv-user-hint"
          required
        />
        <span id="iv-user-hint" class="hint">Lowercase letters, digits, - or _.</span>
      </div>
      <div class="field">
        <label for="iv-pass">Password</label>
        <input
          id="iv-pass"
          type="password"
          value=${form.password}
          onInput=${set('password')}
          autocomplete="new-password"
          minlength="10"
          aria-describedby="iv-pass-hint"
          required
        />
        <span id="iv-pass-hint" class="hint">At least 10 characters.</span>
      </div>
      <div class="field">
        <label for="iv-confirm">Password again</label>
        <input
          id="iv-confirm"
          type="password"
          value=${form.confirm}
          onInput=${set('confirm')}
          autocomplete="new-password"
          required
        />
      </div>
      <button class="btn primary auth-submit" disabled=${busy}>${busy ? 'Creating…' : 'Create account'}</button>
    </form>
  </div>`;
}

const SSO_ERRORS = {
  cancelled: 'Sign-in was cancelled.',
  state: 'Your sign-in session expired. Please try again.',
  token: 'Could not finish sign-in with your identity provider.',
  username: 'Your identity provider did not share a username.',
  disabled: 'Your account is not enabled on this server. Ask your workspace admin.',
  license: 'Single Sign-On requires an active ConclaveHub Pro license.',
  unconfigured: 'Single Sign-On is not configured on this server.',
};

function ChangePassword({ me, onDone }) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setErr('');
    if (newPassword.length < 8) return setErr('New password must be at least 8 characters.');
    if (newPassword !== confirm) return setErr('New passwords do not match.');
    setBusy(true);
    const r = await api('api/me/password', {
      method: 'POST',
      body: { currentPassword, newPassword },
    });
    setBusy(false);
    if (!r.ok) return setErr(errorText(r, 'Could not change password.'));
    onDone({ ...me, mustChangePassword: false });
  }

  return html`<div class="center">
    <form class="card auth-card" onSubmit=${submit} aria-labelledby="cp-h">
      <div class="auth-head">
        <${Brand} />
        <h1 id="cp-h" class="auth-title">Change your password</h1>
        <p class="lead">Your account uses a temporary password. Choose a new one to continue.</p>
      </div>
      ${err && html`<p class="error" role="alert">${err}</p>`}
      <label class="field"
        >Current password
        <input
          type="password"
          value=${currentPassword}
          onInput=${(e) => setCurrentPassword(e.currentTarget.value)}
          autocomplete="current-password"
          required
      /></label>
      <label class="field"
        >New password
        <input
          type="password"
          minlength="8"
          value=${newPassword}
          onInput=${(e) => setNewPassword(e.currentTarget.value)}
          autocomplete="new-password"
          required
      /></label>
      <label class="field"
        >Confirm new password
        <input
          type="password"
          minlength="8"
          value=${confirm}
          onInput=${(e) => setConfirm(e.currentTarget.value)}
          autocomplete="new-password"
          required
      /></label>
      <button class="btn primary auth-submit" disabled=${busy}>${busy ? 'Saving…' : 'Save new password'}</button>
    </form>
  </div>`;
}

function Login({ onDone }) {
  const query = new URLSearchParams(location.search);
  const ssoErrorCode = query.get('sso_error');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [err, setErr] = useState(
    ssoErrorCode ? SSO_ERRORS[ssoErrorCode] || 'Single Sign-On failed. Try again or sign in with your password.' : ''
  );
  const [busy, setBusy] = useState(false);
  const [sso, setSso] = useState(null);
  const [canReset, setCanReset] = useState(false);
  const created = query.get('created') === '1';

  useEffect(() => {
    api('api/auth/sso/status').then((r) => {
      if (r.ok && r.json?.data) setSso(r.json.data);
    });
    api('api/password/forgot').then((r) => setCanReset(!!(r.ok && r.json?.data?.available)));
  }, []);

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setErr('');
    const r = await api('api/me', { headers: { Authorization: basic(username.trim(), password) } });
    setBusy(false);
    if (!r.ok) return setErr(errorText(r, 'Wrong username or password.'));
    onDone(r.json.data);
  }

  return html`<div class="center">
    <form class="card auth-card" onSubmit=${submit} aria-labelledby="li-h">
      <div class="auth-head">
        <${Brand} />
        <h1 id="li-h" class="auth-title">Sign in</h1>
        <p class="lead">Your distributed multi-agent workspace.</p>
      </div>
      ${created && html`<p class="ok" role="status">Admin account created. Sign in with your new credentials.</p>`}
      ${query.get('reset') === '1' && html`<p class="ok" role="status">Password changed. Sign in with the new one.</p>`}
      ${err && html`<p class="error" role="alert">${err}</p>`}
      <label class="field"
        >Username
        <input
          value=${username}
          onInput=${(e) => setUsername(e.currentTarget.value)}
          autocomplete="username"
          autocapitalize="none"
          required
      /></label>
      <label class="field"
        >Password
        <input
          type="password"
          value=${password}
          onInput=${(e) => setPassword(e.currentTarget.value)}
          autocomplete="current-password"
          required
      /></label>
      <button class="btn primary auth-submit" disabled=${busy}>${busy ? 'Signing in…' : 'Sign in'}</button>
      ${sso?.enabled &&
      html`<a class="btn auth-submit" href="api/auth/sso/login">Sign in with ${sso.providerName || 'SSO'}</a>`}
      ${canReset
        ? html`<a class="auth-forgot" href=${BASE + 'forgot'} onClick=${link('/forgot')}>Forgot password?</a>`
        : html`<p class="meta">Forgot password? Ask your workspace admin to reset it.</p>`}
      <p class="auth-foot">Self-hosted · Private instance</p>
    </form>
  </div>`;
}

// ---------------------------------------------------------------- app + gate

/** Where the gate sends a visitor. Pure, so tests can pin it. */
export function routeFor(path, { needsAdmin, me, setupDone, profile }) {
  if (needsAdmin) return path === '/setup/admin' ? null : '/setup/admin';
  // An invite link opens without an account; signed in, it is spent on someone else, so go home.
  if (path.startsWith('/invite/')) return me ? '/home' : null;
  // A reset link works signed in too: it signs every device out.
  if (path.startsWith('/reset/') || (path === '/forgot' && !me)) return null;
  if (!me) return path === '/login' ? null : '/login';
  if (me.mustChangePassword) return path === '/change-password' ? null : '/change-password';
  const admin = me.role === 'admin';
  if (admin && !setupDone) return path === '/setup' ? null : '/setup';
  if (!profile) return path === '/setup/profile' ? null : '/setup/profile';
  if (admin && path === '/setup') return null;
  if (
    path === '/' ||
    path === '/login' ||
    ['/setup', '/setup/admin', '/setup/profile', '/change-password'].includes(path)
  )
    return '/home';
  return null;
}

function workspaceRoute(path) {
  const match = /^\/w\/([^/]+)(?:\/(settings|code|preview|c)(?:\/([^/]+))?)?\/?$/.exec(path);
  const kind = match?.[2];
  const valid = !!match && (kind === 'c' ? !!match[3] : !match[3]);
  let id;
  try {
    id = decodeURIComponent(path.split('/')[2] ?? '');
    if (id.includes('/')) return {};
    return { id, kind, valid, target: valid && match[3] ? decodeURIComponent(match[3]) : '' };
  } catch {
    return { id };
  }
}

function MissingPage({ workspace }) {
  return html`<main class="page">
    <${PageHead}
      title=${workspace ? 'Workspace page not found' : 'Page not found'}
      lead="Check the link or use the navigation to get back to your work."
    />
    <div class="pg-actions">
      ${workspace &&
      html`<a class="btn primary" href=${BASE + workspace.slice(1)} onClick=${link(workspace)}>Back to workspace</a>`}
      <a class=${workspace ? 'btn' : 'btn primary'} href=${BASE + 'home'} onClick=${link('/home')}>Go to Home</a>
    </div>
  </main>`;
}

function App() {
  const [, tick] = useState(0);
  const [boot, setBoot] = useState(null); // { needsAdmin, me }
  onNavigate(() => tick((n) => n + 1));

  useEffect(() => {
    (async () => {
      // The server may still be starting (a restart, an update): wait for it. No answer is not "signed out".
      let st = await api('api/conclavehub/state');
      while (!st.ok) {
        await new Promise((r) => setTimeout(r, 2000));
        st = await api('api/conclavehub/state');
      }
      const needsAdmin = !!st.json?.data?.needsAdmin;
      const me = needsAdmin ? null : await api('api/me');
      const signed = me && me.ok ? me.json.data : null;
      const prof = signed && !signed.mustChangePassword ? await api('api/conclavehub/profile') : null;
      setBoot({
        needsAdmin,
        setupDone: !!st.json?.data?.setupDone,
        multiUser: !!st.json?.data?.multiUser,
        me: signed,
        profile: prof && prof.ok ? prof.json.data.profile : null,
      });
    })();
  }, []);

  const live = useEvents(!!boot?.me);
  const signedInAs = boot?.me?.username;
  useEffect(() => {
    if (!signedInAs) return;
    const load = async () => {
      const r = await api('api/conclavehub/profile');
      if (r.ok) setBoot((b) => ({ ...b, profile: r.json.data.profile }));
    };
    return reloadOn(['data:conclavehub'], load);
  }, [signedInAs]);
  const back = useRef('');
  useEffect(() => {
    if (live !== 'signed-out' || !boot?.me) return;
    back.current = currentPath() + location.search;
    setBoot({ ...boot, me: null, profile: null });
  }, [live]);
  const meId = boot?.me?.username;
  const badges = useNavBadges(meId, boot?.me?.role === 'admin');
  useEffect(() => (meId ? startNotifications(meId) : undefined), [meId]);
  if (!boot) return html`<p class="boot">Loading ConclaveHub…</p>`;

  const path = currentPath();
  const go = path === '/safety' ? '/settings?tab=Safety' : routeFor(path, boot);
  if (go) {
    queueMicrotask(() => navigate(go, true));
    return html`<p class="boot">Loading ConclaveHub…</p>`;
  }

  // A fresh sign-in re-reads state and profile through the gate.
  const signedIn = async (me) => {
    const st = await api('api/conclavehub/state');
    const prof = me && !me.mustChangePassword ? await api('api/conclavehub/profile') : null;
    const nextBoot = {
      needsAdmin: false,
      setupDone: !!st.json?.data?.setupDone,
      multiUser: !!st.json?.data?.multiUser,
      me,
      profile: prof && prof.ok ? prof.json.data.profile : null,
    };
    setBoot(nextBoot);
    navigate(routeFor('/home', nextBoot) || back.current || '/home', true);
    back.current = '';
  };
  if (path === '/setup/admin') return html`<${SetupAdmin} onDone=${signedIn} />`;
  if (path === '/login') return html`<${Login} onDone=${signedIn} />`;
  if (path === '/change-password') return html`<${ChangePassword} me=${boot.me} onDone=${signedIn} />`;
  if (path === '/forgot') return html`<${ForgotPassword} />`;
  if (path.startsWith('/reset/')) return html`<${ResetPassword} token=${decodeURIComponent(path.slice(7))} />`;
  if (path.startsWith('/invite/'))
    return html`<${AcceptInvite} token=${decodeURIComponent(path.slice(8))} onDone=${signedIn} />`;

  async function logout() {
    await api('api/conclavehub/logout', { method: 'POST', body: {} });
    setBoot({ needsAdmin: false, me: null, setupDone: boot.setupDone, profile: null });
    navigate('/login', true);
  }

  const profile = boot.profile;
  const shell = {
    profile,
    avatarUrl: profile
      ? profile.characterHash
        ? `api/conclavehub/profile/character/still/${profile.characterHash}.webp`
        : avatarUrl(profile.avatar.style, profile.avatar.seed)
      : '',
    live,
    badges,
    onLogout: logout,
  };
  let page;
  let wid = null;
  if (path === '/w' || path.startsWith('/w/')) {
    const { id, kind, target, valid } = workspaceRoute(path);
    wid = id;
    if (!valid) {
      page = html`<${MissingPage} workspace=${id && '/w/' + encodeURIComponent(id)} />`;
    } else {
      // The chat supplies its own global header and workspace bar.
      return html`<div>
        <${PageErrorBoundary} path=${path}>
          <${ChatPage}
            key=${id}
            id=${id}
            channel=${kind === 'c' ? target : 'general'}
            view=${['settings', 'code', 'preview'].includes(kind) ? kind : undefined}
            me=${boot.me}
            shell=${shell}
          />
        <//>
        <${GlobalSearchPalette} />
      </div>`;
    }
  } else if (path === '/setup')
    page = html`<${Wizard}
      me=${boot.me}
      PriorityStep=${ModelPrioritySettings}
      onDone=${(profile) => {
        setBoot({ ...boot, setupDone: true, profile });
        navigate('/home', true);
      }}
    />`;
  else if (path === '/setup/profile')
    page = html`<main class="page">
      <${PageHead} title="Your profile" lead="Before you start: how should agents and other people see you?" />
      <${ProfileStep}
        me=${boot.me}
        saveLabel="Save and continue"
        firstTime
        onSaved=${(profile) => {
          setBoot({ ...boot, profile });
          navigate('/home', true);
        }}
      />
    </main>`;
  else if (path === '/assistant') page = html`<${AssistantPage} />`;
  else if (path === '/support') page = html`<${SupportPage} />`;
  else if (path === '/activity') page = html`<${ActivityPage} />`;
  else if (path === '/tasks') page = html`<${TaskBoardPage} />`;
  else if (path === '/agents') page = html`<${AgentsPage} />`;
  else if (path.startsWith('/agents/') && path.endsWith('/look'))
    page = html`<${AgentsPage} id=${decodeURIComponent(path.slice(8, -5))} tab="Appearance" />`;
  else if (path.startsWith('/agents/')) page = html`<${AgentsPage} id=${decodeURIComponent(path.slice(8))} />`;
  else if (path === '/skills') page = html`<${SkillsPage} waitingCount=${badges['/skills']} />`;
  else if (path === '/learning') page = html`<${LearningPage} waitingCount=${badges['/skills']} />`;
  else if (path === '/usage') page = html`<${UsagePage} />`;
  else if (path === '/traces') page = html`<${TracesPage} />`;
  else if (path === '/sessions') page = html`<${SessionsPage} me=${boot.me} />`;
  else if (path === '/computers') page = html`<${ComputersPage} />`;
  else if (path === '/settings') page = html`<${SettingsPage} me=${boot.me} multiUser=${boot.multiUser} />`;
  else if (path === '/home') page = html`<${Home} admin=${boot.me?.role === 'admin'} />`;
  else page = html`<${MissingPage} />`;
  // Every other signed-in page sits in the same frame as the chat: global header, workspace bar (not while
  // setting up), and a white page that scrolls on its own.
  return html`<div class="ws-shell">
    <${GlobalHeader} me=${boot.me} shell=${shell} />
    <div class="ws-body">
      ${!path.startsWith('/setup') &&
      html`<${TeamBar} id=${wid} path=${path} admin=${boot.me?.role === 'admin'} badges=${badges} />`}
      <div class="ws-page">
        <${PageErrorBoundary} path=${path}>${page}<//>
      </div>
    </div>
    ${!path.startsWith('/setup') && html`<${PhoneTabs} badges=${badges} admin=${boot.me?.role === 'admin'} />`}
    <${GlobalSearchPalette} />
  </div>`;
}

if (document.getElementById('app')) {
  installGlobalErrorReporting();
  render(html`<${App} />`, document.getElementById('app'));
}
