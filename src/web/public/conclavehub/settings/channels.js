/**
 * @fileoverview Settings, Channels: Discord, Telegram, webhooks and other places agents can talk.
 */
import { html, useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { ActionStatus, actionRequest, usePageAction } from '../page-controls.js';
import { SettingList, SettingRow, Sheet, State, Steps, Toggle } from '../settings-ui.js';
import { BASE, link } from '../router.js';
import { useFetch } from './shared.js';

function isLocalOrigin(u) {
  try {
    const h = new URL(u).hostname.toLowerCase();
    return (
      h === 'localhost' ||
      h === '127.0.0.1' ||
      h === '::1' ||
      h === '[::1]' ||
      /^10\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|\.local$/.test(h)
    );
  } catch {
    return true;
  }
}

export function ChannelsSettings() {
  const [tg, reloadTg] = useFetch('api/messaging/telegram');
  const [sl, reloadSl] = useFetch('api/messaging/slack');
  const [wa, reloadWa] = useFetch('api/messaging/whatsapp');
  const [mx, reloadMx] = useFetch('api/messaging/matrix');
  const [dc, reloadDc] = useFetch('api/discord');
  const [wh, reloadWh] = useFetch('api/webhook');
  const [wss] = useFetch('api/workspaces');
  const [relay] = useFetch('api/relay/status');
  const [tunnel] = useFetch('api/tunnel/status');
  const action = usePageAction();
  const [open, setOpen] = useState('');
  useEffect(() => void (open && action.clear()), [open]);
  const origin = location.origin;
  const publicBase = [relay?.publicUrl, tunnel?.publicUrl, origin]
    .map((u) => (u ? String(u).replace(/\/+$/, '') : ''))
    .find((u) => u && !isLocalOrigin(u));
  const webhookOrigin = publicBase || origin;
  const webhookIsLocal = !publicBase;

  // WhatsApp Cloud API + DM pairing state
  const [waEnabled, setWaEnabled] = useState(false);
  const [waToken, setWaToken] = useState('');
  const [waAppSecret, setWaAppSecret] = useState('');
  const [waPhoneId, setWaPhoneId] = useState('');
  const [waVerify, setWaVerify] = useState('');
  const [waNumbers, setWaNumbers] = useState('');
  const [waWorkspaceId, setWaWorkspaceId] = useState('');
  const [waChannel, setWaChannel] = useState('general');
  const [waPairCode, setWaPairCode] = useState('');
  useEffect(() => {
    if (!wa?.config) return;
    setWaEnabled(!!wa.config.enabled);
    setWaPhoneId(wa.config.phoneNumberId ?? '');
    setWaVerify(wa.config.verifyToken ?? '');
    setWaNumbers((wa.config.allowedNumbers ?? []).join(', '));
    setWaWorkspaceId(wa.config.workspaceId ?? '');
    setWaChannel(wa.config.channel ?? 'general');
  }, [wa]);

  const saveWhatsApp = (e) => {
    e.preventDefault();
    void action.run('Saving…', async () => {
      await actionRequest('api/messaging/whatsapp', {
        method: 'PUT',
        body: {
          enabled: waEnabled || !wa?.config?.hasAccessToken,
          accessToken: waToken.trim() ? waToken.trim() : '__KEEP__',
          appSecret: waAppSecret.trim() ? waAppSecret.trim() : '__KEEP__',
          phoneNumberId: waPhoneId.trim(),
          verifyToken: waVerify.trim(),
          allowedNumbers: waNumbers,
          workspaceId: waWorkspaceId.trim(),
          channel: waChannel.trim() || 'general',
        },
      });
      setWaToken('');
      setWaAppSecret('');
      await reloadWa();
      return 'Saved. Use “Send test” to try it.';
    });
  };

  const approveWaPair = (code) =>
    action.run(`Pairing WhatsApp code ${code}…`, async () => {
      await actionRequest('api/messaging/whatsapp/pair', { method: 'POST', body: { code } }, 'Invalid pairing code.');
      setWaPairCode('');
      await reloadWa();
      return 'WhatsApp number paired and added to allowlist.';
    });

  // Matrix bridge state
  const [mxEnabled, setMxEnabled] = useState(false);
  const [mxUrl, setMxUrl] = useState('');
  const [mxToken, setMxToken] = useState('');
  const [mxRooms, setMxRooms] = useState('');
  const [mxWs, setMxWs] = useState('');
  const [mxChan, setMxChan] = useState('general');
  useEffect(() => {
    if (!mx?.config) return;
    setMxEnabled(!!mx.config.enabled);
    setMxUrl(mx.config.homeserverUrl ?? '');
    setMxRooms((mx.config.roomIds ?? []).join(', '));
    setMxWs(mx.config.workspaceId ?? '');
    setMxChan(mx.config.channel ?? 'general');
  }, [mx]);

  const saveMatrix = (e) => {
    e.preventDefault();
    void action.run('Saving…', async () => {
      await actionRequest('api/messaging/matrix', {
        method: 'PUT',
        body: {
          enabled: mxEnabled || !mx?.config?.hasAccessToken,
          homeserverUrl: mxUrl.trim(),
          accessToken: mxToken.trim() ? mxToken.trim() : '__KEEP__',
          roomIds: mxRooms,
          workspaceId: mxWs.trim(),
          channel: mxChan.trim() || 'general',
        },
      });
      setMxToken('');
      await reloadMx();
      return 'Saved. Use “Send test” to try it.';
    });
  };

  // Slack form state
  const [slEnabled, setSlEnabled] = useState(false);
  const [slToken, setSlToken] = useState('');
  const [slSecret, setSlSecret] = useState('');
  const [slChannel, setSlChannel] = useState('');
  const [slWs, setSlWs] = useState('');
  const [slWsChan, setSlWsChan] = useState('general');
  const [slScope, setSlScope] = useState('attention');

  useEffect(() => {
    if (!sl?.config) return;
    setSlEnabled(!!sl.config.enabled);
    setSlChannel(sl.config.channelId ?? '');
    setSlWs(sl.config.workspaceId ?? '');
    setSlWsChan(sl.config.channel ?? 'general');
    setSlScope(sl.config.scope ?? 'attention');
  }, [sl]);

  const saveSlack = (e) => {
    e.preventDefault();
    void action.run('Saving…', async () => {
      await actionRequest('api/messaging/slack', {
        method: 'PUT',
        body: {
          enabled: slEnabled || !sl?.config?.hasToken,
          token: slToken.trim() ? slToken.trim() : '__KEEP__',
          signingSecret: slSecret.trim() ? slSecret.trim() : '__KEEP__',
          channelId: slChannel.trim(),
          workspaceId: slWs.trim(),
          channel: slWsChan.trim() || 'general',
          scope: slScope,
        },
      });
      setSlToken('');
      setSlSecret('');
      await reloadSl();
      return 'Saved. Use “Send test” to try it.';
    });
  };

  // Telegram form state
  const [tgEnabled, setTgEnabled] = useState(false);
  const [tgToken, setTgToken] = useState('');
  const [tgChats, setTgChats] = useState('');
  const [tgWs, setTgWs] = useState('');
  const [tgChan, setTgChan] = useState('general');
  const [tgScope, setTgScope] = useState('attention');

  useEffect(() => {
    if (!tg?.config) return;
    setTgEnabled(!!tg.config.enabled);
    setTgChats((tg.config.allowedChatIds ?? []).join(', '));
    setTgWs(tg.config.workspaceId ?? '');
    setTgChan(tg.config.channel ?? 'general');
    setTgScope(tg.config.scope ?? 'attention');
  }, [tg]);

  // Discord form state
  const [dcEnabled, setDcEnabled] = useState(false);
  const [dcToken, setDcToken] = useState('');
  const [dcGuild, setDcGuild] = useState('');
  const [dcChannel, setDcChannel] = useState('');
  const [dcUsers, setDcUsers] = useState('');

  useEffect(() => {
    if (!dc) return;
    setDcEnabled(!!dc.enabled);
    setDcGuild(dc.guildId ?? '');
    setDcChannel(dc.parentChannelId ?? '');
    setDcUsers((dc.allowedUserIds ?? []).join(', '));
  }, [dc]);

  // Webhook form state
  const [whEnabled, setWhEnabled] = useState(false);
  const [whUrl, setWhUrl] = useState('');
  const [whFormat, setWhFormat] = useState('generic');

  useEffect(() => {
    if (!wh) return;
    setWhEnabled(!!wh.enabled);
    setWhUrl('');
    setWhFormat(wh.kind ?? 'generic');
  }, [wh]);

  // Every save below turns the app on the first time: a connection someone just set up is meant to work.
  const saveTelegram = (e) => {
    e.preventDefault();
    void action.run('Saving…', async () => {
      await actionRequest('api/messaging/telegram', {
        method: 'PUT',
        body: {
          enabled: tgEnabled || !tg?.config?.hasToken,
          token: tgToken.trim() ? tgToken.trim() : '__KEEP__',
          allowedChatIds: tgChats,
          workspaceId: tgWs,
          channel: tgChan.trim() || 'general',
          scope: tgScope,
        },
      });
      setTgToken('');
      await reloadTg();
      return 'Saved. Use “Send test” to try it.';
    });
  };

  const saveDiscord = (e) => {
    e.preventDefault();
    void action.run('Saving…', async () => {
      const body = {
        enabled: dcEnabled || !dc?.hasToken,
        guildId: dcGuild.trim(),
        parentChannelId: dcChannel.trim(),
        allowedUserIds: dcUsers
          .split(/[\s,]+/)
          .map((s) => s.trim())
          .filter(Boolean),
      };
      if (dcToken.trim()) body.token = dcToken.trim();
      await actionRequest('api/discord', { method: 'PUT', body });
      setDcToken('');
      await reloadDc();
      return 'Saved. Use “Send test” to try it.';
    });
  };

  const saveWebhook = (e) => {
    e.preventDefault();
    void action.run('Saving…', async () => {
      const body = { enabled: whEnabled || !wh?.hasUrl, kind: whFormat };
      if (whUrl.trim()) body.url = whUrl.trim();
      await actionRequest('api/webhook', {
        method: 'PUT',
        body,
      });
      setWhUrl('');
      await reloadWh();
      return 'Saved. Use “Send test” to try it.';
    });
  };

  const APPS = [
    {
      id: 'telegram',
      title: 'Telegram',
      text: 'The easiest to start with. Free, about 3 minutes.',
      saved: !!tg?.config?.hasToken,
      enabled: !!tg?.config?.enabled,
      live: !!tg?.status?.polling,
      steps: [
        'In Telegram, open @BotFather and send /newbot. It gives you a token.',
        'Paste the token here.',
        'Send any message to your new bot. Ask @userinfobot for your chat number, and fill it in.',
      ],
    },
    {
      id: 'discord',
      title: 'Discord',
      text: 'One thread per session on your own server.',
      saved: !!dc?.hasToken,
      enabled: !!dc?.enabled,
      live: dc?.gateway === 'connected',
      steps: [
        'In the Discord Developer Portal, create an application, add a bot, and copy its token.',
        'Invite the bot to your server.',
        'Turn on Developer Mode in Discord. Then right-click your server, channel and name to copy each ID.',
      ],
    },
    {
      id: 'slack',
      title: 'Slack',
      text: 'Alerts and answers in one Slack channel.',
      saved: !!sl?.config?.hasToken,
      enabled: !!sl?.config?.enabled,
      live: !!sl?.status?.connected,
      steps: [
        'On api.slack.com/apps, create an app and install it. Copy the bot token and the signing secret.',
        'Invite the app to your channel.',
        html`To answer from Slack, set its events address to <code>${webhookOrigin}/api/webhooks/slack</code>. Slack
          must be able to reach it.`,
      ],
    },
    {
      id: 'whatsapp',
      title: 'WhatsApp',
      text: 'Needs a WhatsApp Business account with Meta.',
      saved: !!wa?.config?.hasAccessToken,
      enabled: !!wa?.config?.enabled,
      live: !!wa?.status?.connected,
      steps: [
        'On developers.facebook.com, create an app with WhatsApp and copy the values below.',
        html`Set its webhook address to <code>${webhookOrigin}/api/webhooks/whatsapp</code>, with the same verify token.`,
        'Somebody new who writes to it gets a 6-digit code. Approve that code here.',
      ],
    },
    {
      id: 'matrix',
      title: 'Matrix',
      text: 'For Element and other Matrix apps.',
      saved: !!mx?.config?.hasAccessToken,
      enabled: !!mx?.config?.enabled,
      live: !!mx?.status?.connected,
      steps: ['Make an account for the bot and copy its access token.', 'Invite it to the room, and copy the room ID.'],
    },
    {
      id: 'webhook',
      title: 'ntfy or another app',
      text: 'Only sends messages out. Good for phone alerts with ntfy.',
      saved: !!wh?.hasUrl,
      enabled: !!wh?.enabled,
      live: !!wh?.enabled,
      steps: ['For ntfy: choose a topic name in the ntfy app, then use https://ntfy.sh/your-topic here.'],
    },
  ];
  const PATHS = {
    telegram: ['api/messaging/telegram', reloadTg],
    discord: ['api/discord', reloadDc],
    slack: ['api/messaging/slack', reloadSl],
    whatsapp: ['api/messaging/whatsapp', reloadWa],
    matrix: ['api/messaging/matrix', reloadMx],
    webhook: ['api/webhook', reloadWh],
  };
  const LOADED = { telegram: tg, discord: dc, slack: sl, whatsapp: wa, matrix: mx, webhook: wh };
  const toggle = (app, on) =>
    action.run('Saving…', async () => {
      const [path, reload] = PATHS[app.id];
      await actionRequest(path, { method: 'PUT', body: { enabled: on } }, 'Open Settings and check the connection.');
      await reload();
      return `${app.title} is ${on ? 'on' : 'off'}.`;
    });
  const app = APPS.find((x) => x.id === open);

  return html`${!open && html`<${ActionStatus} action=${action} />`}
    <${SettingList}>
      ${APPS.map(
        (x) =>
          html`<${SettingRow}
            key=${x.id}
            title=${x.title}
            text=${x.text}
            state=${x.enabled &&
            html`<${State} tone=${x.live ? 'good' : 'warn'}>${x.live ? 'Connected' : 'Not connected'}<//>`}
          >
            <button
              type="button"
              class="btn small"
              aria-label=${`${x.saved ? 'Settings' : 'Set up'}: ${x.title}`}
              disabled=${!LOADED[x.id]}
              onClick=${() => setOpen(x.id)}
            >
              ${x.saved ? 'Settings' : 'Set up'}
            </button>
            ${x.saved &&
            html`<${Toggle}
              label=${x.title}
              checked=${x.enabled}
              disabled=${!!action.busy}
              onChange=${(on) => toggle(x, on)}
            />`}
          <//>`
      )}
    <//>
    <p class="meta">Tokens and keys are stored encrypted on this computer.</p>
    ${app &&
    html`<${Sheet} title=${app.title} onClose=${() => setOpen('')}>
      ${app.saved
        ? html`<details class="st-more">
            <summary>How to connect it</summary>
            <${Steps} items=${app.steps} />
          </details>`
        : html`<${Steps} items=${app.steps} />`}
      ${(open === 'slack' || open === 'whatsapp') &&
      webhookIsLocal &&
      html`<p class="pg-box meta">
        Your current address (<code>${origin}</code>) is local, so ${app.title} cannot reach it to deliver replies. Turn
        on a public address in
        <a href=${BASE + 'settings?tab=Remote%20access'} onClick=${link('/settings?tab=Remote%20access')}
          >Settings → Remote access</a
        >
        first.
      </p>`}
      ${open === 'telegram' &&
      html`<form class="stack" onSubmit=${saveTelegram}>
        <div class="pg-form-grid">
          <div class="field pg-col-full">
            <label for="tg-tok">Bot token ${tg?.config?.hasToken ? `(saved: ${tg.config.maskedToken})` : ''}</label>
            <input
              id="tg-tok"
              type="password"
              placeholder="123456:ABC-DEF… (leave empty to keep)"
              value=${tgToken}
              onInput=${(e) => setTgToken(e.currentTarget.value)}
            />
          </div>
          <div class="field pg-col-full">
            <label for="tg-chats">Your chat number (more than one: separate with commas)</label>
            <input
              id="tg-chats"
              class="mono"
              placeholder="123456789"
              value=${tgChats}
              onInput=${(e) => setTgChats(e.currentTarget.value)}
            />
          </div>
          <div class="field">
            <label for="tg-ws">Workspace</label>
            <select id="tg-ws" value=${tgWs} onChange=${(e) => setTgWs(e.currentTarget.value)}>
              <option value="">First workspace</option>
              ${(Array.isArray(wss) ? wss : []).map((w) => html`<option key=${w.id} value=${w.id}>${w.name}</option>`)}
            </select>
          </div>
          <div class="field">
            <label for="tg-chan">Channel in it</label>
            <input id="tg-chan" value=${tgChan} onInput=${(e) => setTgChan(e.currentTarget.value)} />
          </div>
          <div class="field pg-col-full">
            <label for="tg-scope">What to send</label>
            <select id="tg-scope" value=${tgScope} onChange=${(e) => setTgScope(e.currentTarget.value)}>
              <option value="attention">Only what needs me</option>
              <option value="all">Everything</option>
            </select>
          </div>
        </div>
        <div class="pg-actions">
          <button class="btn primary" disabled=${!!action.busy}>${action.busy || 'Save'}</button>
          <button
            type="button"
            class="btn"
            disabled=${!!action.busy}
            onClick=${() =>
              action.run('Sending Telegram test…', async () => {
                await actionRequest('api/messaging/telegram/test', { method: 'POST' }, 'Telegram test failed.');
                return 'Test message sent to Telegram.';
              })}
          >
            Send test
          </button>
        </div>
      </form>`}
      ${open === 'discord' &&
      html`<form class="stack" onSubmit=${saveDiscord}>
        <div class="pg-form-grid">
          <div class="field pg-col-full">
            <label for="dc-tok">Bot token ${dc?.hasToken ? `(saved: ${dc.tokenMasked})` : ''}</label>
            <input
              id="dc-tok"
              type="password"
              placeholder="Leave empty to keep the saved token"
              value=${dcToken}
              onInput=${(e) => setDcToken(e.currentTarget.value)}
            />
          </div>
          <div class="field pg-col-full">
            <label for="dc-users">People who may answer (Discord user IDs)</label>
            <input id="dc-users" class="mono" value=${dcUsers} onInput=${(e) => setDcUsers(e.currentTarget.value)} />
          </div>
          <div class="field">
            <label for="dc-guild">Server ID</label>
            <input id="dc-guild" class="mono" value=${dcGuild} onInput=${(e) => setDcGuild(e.currentTarget.value)} />
          </div>
          <div class="field">
            <label for="dc-chan">Channel ID</label>
            <input id="dc-chan" class="mono" value=${dcChannel} onInput=${(e) => setDcChannel(e.currentTarget.value)} />
          </div>
        </div>
        <div class="pg-actions">
          <button class="btn primary" disabled=${!!action.busy}>${action.busy || 'Save'}</button>
          <button
            type="button"
            class="btn"
            disabled=${!!action.busy}
            onClick=${() =>
              action.run('Sending Discord test…', async () => {
                await actionRequest('api/discord/test', { method: 'POST' }, 'Discord test failed.');
                return 'Discord test message sent.';
              })}
          >
            Send test
          </button>
        </div>
      </form>`}
      ${open === 'slack' &&
      html`<form class="stack" onSubmit=${saveSlack}>
        <div class="pg-form-grid">
          <div class="field">
            <label for="sl-tok">Bot token (starts with xoxb-)</label>
            <input
              id="sl-tok"
              type="password"
              placeholder=${sl?.config?.hasToken ? 'Saved (leave empty to keep)' : 'xoxb-…'}
              value=${slToken}
              onInput=${(e) => setSlToken(e.currentTarget.value)}
            />
          </div>
          <div class="field">
            <label for="sl-sec">Signing secret</label>
            <input
              id="sl-sec"
              type="password"
              placeholder=${sl?.config?.hasSigningSecret ? 'Saved (leave empty to keep)' : 'Slack Signing Secret'}
              value=${slSecret}
              onInput=${(e) => setSlSecret(e.currentTarget.value)}
            />
          </div>
          <div class="field">
            <label for="sl-ch">Slack channel ID</label>
            <input
              id="sl-ch"
              class="mono"
              placeholder="C0123456789"
              value=${slChannel}
              onInput=${(e) => setSlChannel(e.currentTarget.value)}
            />
          </div>
          <div class="field">
            <label for="sl-sc">What to send</label>
            <select id="sl-sc" value=${slScope} onChange=${(e) => setSlScope(e.currentTarget.value)}>
              <option value="attention">Only what needs me</option>
              <option value="all">Everything</option>
            </select>
          </div>
          <div class="field">
            <label for="sl-ws">Workspace</label>
            <select id="sl-ws" value=${slWs} onChange=${(e) => setSlWs(e.currentTarget.value)}>
              <option value="">None: only send, do not receive</option>
              ${(Array.isArray(wss) ? wss : []).map((w) => html`<option key=${w.id} value=${w.id}>${w.name}</option>`)}
            </select>
          </div>
          <div class="field">
            <label for="sl-wsch">Channel in it</label>
            <input id="sl-wsch" class="mono" value=${slWsChan} onInput=${(e) => setSlWsChan(e.currentTarget.value)} />
          </div>
        </div>
        <div class="pg-actions">
          <button class="btn primary" disabled=${!!action.busy}>${action.busy || 'Save'}</button>
          <button
            type="button"
            class="btn"
            disabled=${!!action.busy}
            onClick=${() =>
              action.run('Sending Slack test…', async () => {
                await actionRequest('api/messaging/slack/test', { method: 'POST' }, 'Slack test failed.');
                return 'Slack test message sent.';
              })}
          >
            Send test
          </button>
        </div>
      </form>`}
      ${open === 'whatsapp' &&
      html`<form class="stack" onSubmit=${saveWhatsApp}>
        <div class="pg-form-grid">
          <div class="field">
            <label for="wa-tok">Access token</label>
            <input
              id="wa-tok"
              type="password"
              placeholder=${wa?.config?.hasAccessToken ? 'Saved (leave empty to keep)' : 'EAAG…'}
              value=${waToken}
              onInput=${(e) => setWaToken(e.currentTarget.value)}
            />
          </div>
          <div class="field">
            <label for="wa-sec">App secret</label>
            <input
              id="wa-sec"
              type="password"
              placeholder=${wa?.config?.hasAppSecret ? 'Saved (leave empty to keep)' : 'Meta App Secret'}
              value=${waAppSecret}
              onInput=${(e) => setWaAppSecret(e.currentTarget.value)}
            />
          </div>
          <div class="field">
            <label for="wa-pid">Phone number ID</label>
            <input id="wa-pid" class="mono" value=${waPhoneId} onInput=${(e) => setWaPhoneId(e.currentTarget.value)} />
          </div>
          <div class="field">
            <label for="wa-vt">Verify token</label>
            <input id="wa-vt" class="mono" value=${waVerify} onInput=${(e) => setWaVerify(e.currentTarget.value)} />
          </div>
          <div class="field">
            <label for="wa-ws">Workspace</label>
            <select id="wa-ws" value=${waWorkspaceId} onChange=${(e) => setWaWorkspaceId(e.currentTarget.value)}>
              <option value="">None: only send, do not receive</option>
              ${(Array.isArray(wss) ? wss : []).map((w) => html`<option key=${w.id} value=${w.id}>${w.name}</option>`)}
            </select>
          </div>
          <div class="field">
            <label for="wa-ch">Channel in it</label>
            <input
              id="wa-ch"
              class="mono"
              placeholder="general"
              value=${waChannel}
              onInput=${(e) => setWaChannel(e.currentTarget.value)}
            />
          </div>
        </div>
        <div class="field">
          <label for="wa-nums">Phone numbers that may write to your agents (separate with commas)</label>
          <input
            id="wa-nums"
            class="mono"
            placeholder="14155550199, 628123456789"
            value=${waNumbers}
            onInput=${(e) => setWaNumbers(e.currentTarget.value)}
          />
        </div>
        ${Array.isArray(wa?.config?.pendingPairings) &&
        wa.config.pendingPairings.length > 0 &&
        html`<div class="pg-actions">
          <span class="meta">Pending pairings:</span>
          ${wa.config.pendingPairings.map(
            (p) =>
              html`<button
                type="button"
                key=${p.code}
                class="chip"
                disabled=${!!action.busy}
                onClick=${() => approveWaPair(p.code)}
              >
                Approve ${p.from} (${p.code})
              </button>`
          )}
        </div>`}
        <div class="pg-actions">
          <button class="btn primary" disabled=${!!action.busy}>${action.busy || 'Save'}</button>
          <button
            type="button"
            class="btn"
            disabled=${!!action.busy}
            onClick=${() =>
              action.run('Sending WhatsApp test…', async () => {
                await actionRequest('api/messaging/whatsapp/test', { method: 'POST' }, 'WhatsApp test failed.');
                return 'WhatsApp test message sent.';
              })}
          >
            Send test
          </button>
          <input
            aria-label="Approve 6-digit DM pairing code"
            class="mono"
            placeholder="6-digit pair code"
            value=${waPairCode}
            onInput=${(e) => setWaPairCode(e.currentTarget.value)}
          />
          <button
            type="button"
            class="btn small"
            disabled=${!!action.busy || !waPairCode.trim()}
            onClick=${() => approveWaPair(waPairCode.trim())}
          >
            Approve code
          </button>
        </div>
      </form>`}
      ${open === 'matrix' &&
      html`<form class="stack" onSubmit=${saveMatrix}>
        <div class="pg-form-grid">
          <div class="field">
            <label for="mx-url">Matrix server</label>
            <input
              id="mx-url"
              type="url"
              placeholder="https://matrix.org"
              value=${mxUrl}
              onInput=${(e) => setMxUrl(e.currentTarget.value)}
            />
          </div>
          <div class="field">
            <label for="mx-tok">Access token</label>
            <input
              id="mx-tok"
              type="password"
              placeholder=${mx?.config?.hasAccessToken ? 'Saved (leave empty to keep)' : 'syt_…'}
              value=${mxToken}
              onInput=${(e) => setMxToken(e.currentTarget.value)}
            />
          </div>
          <div class="field">
            <label for="mx-ws">Workspace</label>
            <select id="mx-ws" value=${mxWs} onChange=${(e) => setMxWs(e.currentTarget.value)}>
              <option value="">None: only send, do not receive</option>
              ${(Array.isArray(wss) ? wss : []).map((w) => html`<option key=${w.id} value=${w.id}>${w.name}</option>`)}
            </select>
          </div>
          <div class="field">
            <label for="mx-ch">Channel in it</label>
            <input id="mx-ch" class="mono" value=${mxChan} onInput=${(e) => setMxChan(e.currentTarget.value)} />
          </div>
        </div>
        <div class="field">
          <label for="mx-rooms">Room IDs (separate with commas)</label>
          <input
            id="mx-rooms"
            class="mono"
            placeholder="!roomid:matrix.org"
            value=${mxRooms}
            onInput=${(e) => setMxRooms(e.currentTarget.value)}
          />
        </div>
        <div class="pg-actions">
          <button class="btn primary" disabled=${!!action.busy}>${action.busy || 'Save'}</button>
          <button
            type="button"
            class="btn"
            disabled=${!!action.busy}
            onClick=${() =>
              action.run('Sending Matrix test…', async () => {
                await actionRequest('api/messaging/matrix/test', { method: 'POST' }, 'Matrix test failed.');
                return 'Matrix test message sent.';
              })}
          >
            Send test
          </button>
        </div>
      </form>`}
      ${open === 'webhook' &&
      html`<form class="stack" onSubmit=${saveWebhook}>
        <div class="pg-form-grid">
          <div class="field pg-col-full">
            <label for="wh-url">Web address</label>
            <input
              id="wh-url"
              type="url"
              placeholder=${wh?.hasUrl ? wh.urlMasked || 'Saved (leave empty to keep)' : 'https://ntfy.sh/my-topic'}
              value=${whUrl}
              onInput=${(e) => setWhUrl(e.currentTarget.value)}
            />
          </div>
          <div class="field pg-col-full">
            <label for="wh-fmt">Made for</label>
            <select id="wh-fmt" value=${whFormat} onChange=${(e) => setWhFormat(e.currentTarget.value)}>
              <option value="generic">Any app (JSON)</option>
              <option value="ntfy">ntfy</option>
              <option value="slack">Slack</option>
              <option value="discord">Discord</option>
            </select>
          </div>
        </div>
        <div class="pg-actions">
          <button class="btn primary" disabled=${!!action.busy}>${action.busy || 'Save'}</button>
          <button
            type="button"
            class="btn"
            disabled=${!!action.busy}
            onClick=${() =>
              action.run('Sending webhook test…', async () => {
                await actionRequest('api/webhook/test', { method: 'POST' }, 'Webhook test failed.');
                return 'Webhook test sent.';
              })}
          >
            Send test
          </button>
        </div>
      </form>`}
      <${ActionStatus} action=${action} />
    <//>`}`;
}
