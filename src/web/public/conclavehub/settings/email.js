/**
 * @fileoverview Settings, Email: the mail server and which mails you get.
 */
import { html, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { ActionStatus, LoadStatus, actionRequest, usePageAction } from '../page-controls.js';
import { BASE } from '../router.js';
import { SettingList, SettingRow, SettingSection, Sheet, State, Toggle } from '../settings-ui.js';
import { useApi } from '../pages/shared.js';

/** Pro: email for mentions while away. Shows nothing where the build has no email (Community Edition). */
export function MailMe() {
  const [m] = useApi('api/mail/me');
  const [v, setV] = useState(null);
  const action = usePageAction();
  if (!m || m.error || !m.available) return null;
  const cur = v ?? { email: m.email, enabled: m.enabled };
  const save = (next) =>
    action.run('Saving…', async () => {
      const r = await actionRequest('api/mail/me', { method: 'PUT', body: next }, 'Try saving again.');
      setV({ email: r.json.data.email, enabled: r.json.data.enabled });
      return next.enabled ? 'Saved. Mentions you miss will be emailed.' : 'Saved.';
    });
  return html`<${SettingSection}
    title="Email"
    text=${m.ready
      ? 'For mentions you have not read after 10 minutes, while ConclaveHub is closed everywhere.'
      : 'An admin has not set up the email server yet, so nothing is sent.'}
  >
    <${SettingList}>
      <${SettingRow}
        title="Email me what I miss"
        below=${html`<form
          class="st-add"
          onSubmit=${(e) => {
            e.preventDefault();
            save(cur);
          }}
        >
          <input
            type="email"
            aria-label="Your email address"
            maxlength="320"
            autocomplete="email"
            placeholder="you@example.com"
            value=${cur.email}
            onInput=${(e) => setV({ ...cur, email: e.currentTarget.value })}
          />
          <button class="btn small" disabled=${!!action.busy || (cur.enabled && !cur.email.trim())}>Save</button>
        </form>`}
      >
        <${Toggle}
          label="Email me what I miss"
          checked=${cur.enabled}
          disabled=${!!action.busy || (!cur.enabled && !cur.email.trim())}
          onChange=${(enabled) => save({ ...cur, enabled })}
        />
      <//>
    <//>
    <${ActionStatus} action=${action} />
  <//>`;
}

const SMTP0 = { host: '', port: 587, security: 'starttls', username: '', password: '', from: '', siteUrl: '' };

/** Pro, admin: the SMTP server mention emails go out through. */
export function MailServerSettings() {
  const [d, reload] = useApi('api/mail/smtp');
  const [v, setV] = useState(null);
  const [open, setOpen] = useState(false);
  const [testTo, setTestTo] = useState('');
  const action = usePageAction();
  if (!d || d.error) return html`<${LoadStatus} value=${d} />`;
  const cur = v ?? { ...SMTP0, siteUrl: new URL(BASE, location.origin).href, ...(d ?? {}), password: '' };
  const set = (k, num) => (e) => setV({ ...cur, [k]: num ? Number(e.currentTarget.value) : e.currentTarget.value });
  const body = () => {
    const { hasPassword, last, ...rest } = cur;
    return rest;
  };
  const save = (e) => {
    e.preventDefault();
    action.run('Saving…', async () => {
      await actionRequest('api/mail/smtp', { method: 'PUT', body: body() }, 'Try saving again.');
      await reload();
      setOpen(false);
      setV({ ...cur, password: '', hasPassword: cur.hasPassword || !!cur.password });
      return 'Saved. Send a test to try it.';
    });
  };
  const test = (e) => {
    e?.preventDefault?.();
    action.run('Sending…', async () => {
      const r = await actionRequest(
        'api/mail/test',
        { method: 'POST', body: testTo.trim() ? { to: testTo.trim() } : {} },
        'Check the settings.'
      );
      return `Sent a test email to ${r.json.data.to}.`;
    });
  };
  const last = d?.last;
  const field = (id, label, input, hint) =>
    html`<div class="field">
      <label for=${id}>${label}</label>${input}${hint && html`<p class="hint">${hint}</p>`}
    </div>`;
  const ready = !!d.host;
  return html`<${SettingList}>
      <${SettingRow}
        title="Email server"
        text=${ready
          ? `${d.host}, sending as ${d.from}`
          : 'Any SMTP server works. People choose in Notifications whether they want email.'}
        state=${html`<${State} tone=${!ready ? 'off' : last && !last.ok ? 'bad' : 'good'}
          >${!ready ? 'Not set up' : last && !last.ok ? 'Last email failed' : 'Ready'}<//
        >`}
        below=${ready &&
        html`<form class="st-add" onSubmit=${test}>
          <input
            type="email"
            aria-label="Test email recipient"
            placeholder="Test recipient (optional — uses your Notifications email)"
            value=${testTo}
            onInput=${(e) => setTestTo(e.currentTarget.value)}
          />
          <button class="btn small" disabled=${!!action.busy}>Send a test</button>
        </form>`}
      >
        <button
          type="button"
          class="btn small"
          onClick=${() => {
            action.clear();
            setOpen(true);
          }}
        >
          ${ready ? 'Change' : 'Set up'}
        </button>
      <//>
    <//>
    ${last &&
    html`<p class="meta">
      Last email ${new Date(last.at).toLocaleString()}: ${last.ok ? 'sent' : 'failed: ' + last.error}
    </p>`}
    ${!open && html`<${ActionStatus} action=${action} />`}
    ${open &&
    html`<${Sheet} title="Email server" onClose=${() => setOpen(false)}>
      <form class="stack" onSubmit=${save}>
        <div class="pg-form-grid">
          ${field(
            'smtp-host',
            'Server',
            html`<input id="smtp-host" placeholder="smtp.example.com" value=${cur.host} onInput=${set('host')} />`
          )}
          ${field(
            'smtp-port',
            'Port',
            html`<input
              id="smtp-port"
              type="number"
              min="1"
              max="65535"
              value=${cur.port}
              onInput=${set('port', true)}
            />`
          )}
          ${field(
            'smtp-sec',
            'Security',
            html`<select id="smtp-sec" value=${cur.security} onChange=${set('security')}>
              <option value="starttls">STARTTLS (usually port 587)</option>
              <option value="tls">TLS (usually port 465)</option>
              <option value="none">None (only for a server on this machine)</option>
            </select>`
          )}
          ${field(
            'smtp-from',
            'Send from',
            html`<input
              id="smtp-from"
              type="email"
              placeholder="conclavehub@example.com"
              value=${cur.from}
              onInput=${set('from')}
            />`
          )}
          ${field(
            'smtp-user',
            'Username',
            html`<input id="smtp-user" autocomplete="off" value=${cur.username} onInput=${set('username')} />`,
            'Leave empty if the server needs no login.'
          )}
          ${field(
            'smtp-pass',
            'Password',
            html`<input
              id="smtp-pass"
              type="password"
              autocomplete="new-password"
              placeholder=${cur.hasPassword ? 'Saved (type to replace)' : ''}
              value=${cur.password}
              onInput=${set('password')}
            />`,
            'Stored encrypted. Only sent over TLS or STARTTLS.'
          )}
          <div class="field pg-col-full">
            <label for="smtp-site">ConclaveHub address</label>
            <input id="smtp-site" type="url" value=${cur.siteUrl} onInput=${set('siteUrl')} />
            <p class="hint">Links in emails open this address.</p>
          </div>
        </div>
        <div class="pg-actions">
          <button class="btn primary" disabled=${!!action.busy || !cur.host.trim() || !cur.from.trim()}>Save</button>
        </div>
        <${ActionStatus} action=${action} />
      </form>
    <//>`}`;
}
