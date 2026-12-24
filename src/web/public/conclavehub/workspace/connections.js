/**
 * @fileoverview Workspace connections: webhooks, slash commands and bot accounts.
 */
import { html, useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api, errorText } from '../api.js';
import { uiConfirm } from '../modal.js';
import { BASE } from '../router.js';

/**
 * Incoming webhooks (Pro): a secret URL another service posts to, landing in one channel as a bot that never
 * wakes an agent. Shows nothing in Community Edition, where the route does not exist.
 */
export function IncomingWebhooks({ ws }) {
  const [hooks, setHooks] = useState(null);
  const [name, setName] = useState('');
  const [channel, setChannel] = useState('general');
  const [made, setMade] = useState(null);
  const [err, setErr] = useState('');
  const url = `api/workspaces/${encodeURIComponent(ws.id)}/webhooks`;
  useEffect(() => {
    api(url).then((r) => r.ok && setHooks(r.json.data));
  }, [ws.id]);
  if (!hooks) return null;
  const channels = ws.channels.filter((c) => !c.archived);
  const add = async (e) => {
    e.preventDefault();
    setErr('');
    const r = await api(url, { method: 'POST', body: { name: name.trim(), channel } });
    if (!r.ok) return setErr(errorText(r, 'Could not make it.'));
    setMade({ name: r.json.data.hook.name, url: new URL(BASE + r.json.data.path, location.origin).href });
    setHooks([...hooks, r.json.data.hook]);
    setName('');
  };
  const del = async (h) => {
    if (!(await uiConfirm(`Delete the webhook "${h.name}"? Anything still posting to it gets an error.`))) return;
    const r = await api(`${url}/${encodeURIComponent(h.id)}`, { method: 'DELETE' });
    if (!r.ok) return setErr(errorText(r, 'Could not delete it.'));
    setHooks(r.json.data);
  };
  return html`<section class="panel stack" aria-labelledby="ws-hooks">
    <h2 id="ws-hooks">Incoming webhooks</h2>
    <p class="hint">
      Another service (CI, monitoring, a script) posts to a secret URL and the message shows up in a channel, marked
      BOT. Send <code>{"text": "..."}</code> as JSON. Agents are never woken by it.
    </p>
    ${made &&
    html`<div class="panel stack" role="status">
      <p><strong>${made.name}</strong>: copy this URL now. It is shown only once; anyone who has it can post.</p>
      <div class="row-btns start">
        <input
          class="grow mono"
          readonly
          value=${made.url}
          aria-label="Webhook URL"
          onFocus=${(e) => e.currentTarget.select()}
        />
        <button type="button" class="btn small" onClick=${() => navigator.clipboard?.writeText(made.url)}>Copy</button>
        <button type="button" class="btn small" onClick=${() => setMade(null)}>Done</button>
      </div>
    </div>`}
    ${hooks.length > 0 &&
    html`<ul class="ch-members">
      ${hooks.map(
        (h) =>
          html`<li key=${h.id}>
            <span class="grow"
              >${h.name} → #${h.channel} ·
              <span class="meta"
                >${h.lastUsed ? 'last used ' + new Date(h.lastUsed).toLocaleString() : 'not used yet'}</span
              ></span
            >
            <button type="button" class="linkish small" onClick=${() => del(h)}>Delete</button>
          </li>`
      )}
    </ul>`}
    <form class="row-btns start" onSubmit=${add}>
      <label class="sr-only" for="hook-name">Webhook name</label>
      <input
        id="hook-name"
        placeholder="Name, e.g. CI"
        maxlength="60"
        value=${name}
        onInput=${(e) => setName(e.currentTarget.value)}
      />
      <label class="sr-only" for="hook-ch">Channel</label>
      <select id="hook-ch" value=${channel} onChange=${(e) => setChannel(e.currentTarget.value)}>
        ${channels.map((c) => html`<option value=${c.id}>#${c.name ?? c.id}</option>`)}
      </select>
      <button class="btn" disabled=${!name.trim()}>Make webhook</button>
    </form>
    ${err && html`<p class="error" role="alert">${err}</p>`}
  </section>`;
}

/**
 * Outgoing webhooks (Pro): a person's message in a channel (or one starting with a trigger word) is POSTed to a
 * URL; a `{"text"}` answer comes back as a bot reply. Shows nothing in Community Edition.
 */
export function OutgoingWebhooks({ ws }) {
  const [hooks, setHooks] = useState(null);
  const [f, setF] = useState({ name: '', channel: 'general', url: '', triggers: '' });
  const [err, setErr] = useState('');
  const url = `api/workspaces/${encodeURIComponent(ws.id)}/webhooks/outgoing`;
  useEffect(() => {
    api(url).then((r) => r.ok && setHooks(r.json.data));
  }, [ws.id]);
  if (!hooks) return null;
  const set = (k) => (e) => setF({ ...f, [k]: e.currentTarget.value });
  const add = async (e) => {
    e.preventDefault();
    setErr('');
    const triggers = f.triggers.split(/[\s,]+/).filter(Boolean);
    const r = await api(url, {
      method: 'POST',
      body: { name: f.name.trim(), channel: f.channel, url: f.url.trim(), triggers },
    });
    if (!r.ok) return setErr(errorText(r, 'Could not make it.'));
    setHooks([...hooks, r.json.data]);
    setF({ ...f, name: '', url: '', triggers: '' });
  };
  const del = async (h) => {
    if (!(await uiConfirm(`Delete the outgoing webhook "${h.name}"?`))) return;
    const r = await api(`${url}/${encodeURIComponent(h.id)}`, { method: 'DELETE' });
    if (!r.ok) return setErr(errorText(r, 'Could not delete it.'));
    setHooks(r.json.data);
  };
  const last = (h) => {
    if (!h.lastStatus) return 'not sent yet';
    const [at, ...what] = h.lastStatus.split(' ');
    return `last sent ${new Date(Number(at)).toLocaleString()}: ${what.join(' ')}`;
  };
  return html`<section class="panel stack" aria-labelledby="ws-hooks-out">
    <h2 id="ws-hooks-out">Outgoing webhooks</h2>
    <p class="hint">
      When a person posts in the channel, ConclaveHub sends the message as JSON to your URL (with the token below, so
      your service can check it). With trigger words, only messages that start with one are sent. If your service
      answers
      <code>{"text": "..."}</code>, that answer is posted in the thread, marked BOT. Agents' and bots' messages are
      never sent.
    </p>
    ${hooks.length > 0 &&
    html`<ul class="ch-members">
      ${hooks.map(
        (h) =>
          html`<li key=${h.id}>
            <span class="grow"
              >${h.name}: #${h.channel}${h.triggers.length ? ' starting with ' + h.triggers.join(', ') : ''}
              ${' → ' + h.url}<br /><span class="meta">token <code>${h.token}</code> · ${last(h)}</span></span
            >
            <button type="button" class="linkish small" onClick=${() => del(h)}>Delete</button>
          </li>`
      )}
    </ul>`}
    <form class="stack" onSubmit=${add}>
      <div class="row-btns start">
        <label class="sr-only" for="out-name">Name</label>
        <input id="out-name" placeholder="Name, e.g. Deployer" maxlength="60" value=${f.name} onInput=${set('name')} />
        <label class="sr-only" for="out-ch">Channel</label>
        <select id="out-ch" value=${f.channel} onChange=${set('channel')}>
          ${ws.channels.filter((c) => !c.archived).map((c) => html`<option value=${c.id}>#${c.name ?? c.id}</option>`)}
        </select>
        <label class="sr-only" for="out-trig">Trigger words</label>
        <input id="out-trig" placeholder="Trigger words (optional)" value=${f.triggers} onInput=${set('triggers')} />
      </div>
      <div class="row-btns start">
        <label class="sr-only" for="out-url">Callback URL</label>
        <input
          id="out-url"
          class="grow"
          type="url"
          placeholder="https://example.com/hook"
          value=${f.url}
          onInput=${set('url')}
        />
        <button class="btn" disabled=${!f.name.trim() || !f.url.trim()}>Make webhook</button>
      </div>
    </form>
    ${err && html`<p class="error" role="alert">${err}</p>`}
  </section>`;
}

/** Custom slash commands (Pro): `/name` in this workspace calls a URL. Admins only; nothing in Community Edition. */
export function SlashCommands({ ws }) {
  const [cmds, setCmds] = useState(null);
  const [f, setF] = useState({ trigger: '', url: '', description: '', hint: '' });
  const [err, setErr] = useState('');
  const url = `api/workspaces/${encodeURIComponent(ws.id)}/commands`;
  useEffect(() => {
    api(url).then((r) => r.ok && r.json.data.canManage && setCmds(r.json.data.commands));
  }, [ws.id]);
  if (!cmds) return null;
  const set = (k) => (e) => setF({ ...f, [k]: e.currentTarget.value });
  const add = async (e) => {
    e.preventDefault();
    setErr('');
    const r = await api(url, { method: 'POST', body: f });
    if (!r.ok) return setErr(errorText(r, 'Could not make it.'));
    setCmds([...cmds, r.json.data]);
    setF({ trigger: '', url: '', description: '', hint: '' });
  };
  const del = async (c) => {
    if (!(await uiConfirm(`Delete /${c.trigger}?`))) return;
    const r = await api(`${url}/${encodeURIComponent(c.id)}`, { method: 'DELETE' });
    if (!r.ok) return setErr(errorText(r, 'Could not delete it.'));
    setCmds(r.json.data.commands);
  };
  return html`<section class="panel stack" aria-labelledby="ws-cmds">
    <h2 id="ws-cmds">Slash commands</h2>
    <p class="hint">
      Typing <code>/name</code> in a channel here sends it, with the rest of the line, to your URL (Mattermost's form
      fields and the token below). The answer <code>{"text": "..."}</code> is shown only to the person who typed it; add
      <code>"response_type": "in_channel"</code> to post it in the channel, marked BOT.
    </p>
    ${cmds.length > 0 &&
    html`<ul class="ch-members">
      ${cmds.map(
        (c) =>
          html`<li key=${c.id}>
            <span class="grow"
              >/${c.trigger}${c.hint ? ' ' + c.hint : ''}${c.description ? ': ' + c.description : ''}
              ${' → ' + c.url}<br /><span class="meta">token <code>${c.token}</code></span></span
            >
            <button type="button" class="linkish small" onClick=${() => del(c)}>Delete</button>
          </li>`
      )}
    </ul>`}
    <form class="stack" onSubmit=${add}>
      <div class="row-btns start">
        <label class="sr-only" for="cmd-trigger">Command</label>
        <input id="cmd-trigger" placeholder="/deploy" maxlength="33" value=${f.trigger} onInput=${set('trigger')} />
        <label class="sr-only" for="cmd-hint">Arguments hint</label>
        <input id="cmd-hint" placeholder="Hint, e.g. [service]" maxlength="60" value=${f.hint} onInput=${set('hint')} />
        <label class="sr-only" for="cmd-desc">Description</label>
        <input
          id="cmd-desc"
          class="grow"
          placeholder="What it does"
          maxlength="100"
          value=${f.description}
          onInput=${set('description')}
        />
      </div>
      <div class="row-btns start">
        <label class="sr-only" for="cmd-url">Request URL</label>
        <input
          id="cmd-url"
          class="grow"
          type="url"
          placeholder="https://example.com/command"
          value=${f.url}
          onInput=${set('url')}
        />
        <button class="btn" disabled=${!f.trigger.trim() || !f.url.trim()}>Make command</button>
      </div>
    </form>
    ${err && html`<p class="error" role="alert">${err}</p>`}
  </section>`;
}

/** Bot accounts (Pro): a token another program uses to read and post here. Nothing in Community Edition. */
export function BotAccounts({ ws }) {
  const [bots, setBots] = useState(null);
  const [name, setName] = useState('');
  const [made, setMade] = useState(null);
  const [err, setErr] = useState('');
  const url = `api/workspaces/${encodeURIComponent(ws.id)}/bots`;
  useEffect(() => {
    api(url).then((r) => r.ok && setBots(r.json.data));
  }, [ws.id]);
  if (!bots) return null;
  const add = async (e) => {
    e.preventDefault();
    setErr('');
    const r = await api(url, { method: 'POST', body: { name: name.trim() } });
    if (!r.ok) return setErr(errorText(r, 'Could not make it.'));
    setMade(r.json.data);
    setBots([...bots, r.json.data.bot]);
    setName('');
  };
  const del = async (b) => {
    if (!(await uiConfirm(`Delete the bot "${b.name}"? Its token stops working at once; its messages stay.`))) return;
    const r = await api(`${url}/${encodeURIComponent(b.id)}`, { method: 'DELETE' });
    if (!r.ok) return setErr(errorText(r, 'Could not delete it.'));
    setBots(r.json.data);
  };
  const api_ = new URL(BASE + 'api/bot/channels/general/messages', location.origin).href;
  return html`<section class="panel stack" aria-labelledby="ws-bots">
    <h2 id="ws-bots">Bot accounts</h2>
    <p class="hint">
      A bot reads and posts in this workspace's channels from another program, marked BOT. It never wakes an agent. Send
      <code>${'Authorization: Bearer <token>'}</code> to <code>${api_}</code> (GET to read, POST
      <code>{"text": "..."}</code> to post; any channel in place of general).
    </p>
    ${made &&
    html`<div class="panel stack" role="status">
      <p><strong>${made.bot.name}</strong>: copy this token now. It is shown only once.</p>
      <div class="row-btns start">
        <input
          class="grow mono"
          readonly
          value=${made.token}
          aria-label="Bot token"
          onFocus=${(e) => e.currentTarget.select()}
        />
        <button type="button" class="btn small" onClick=${() => navigator.clipboard?.writeText(made.token)}>
          Copy
        </button>
        <button type="button" class="btn small" onClick=${() => setMade(null)}>Done</button>
      </div>
    </div>`}
    ${bots.length > 0 &&
    html`<ul class="ch-members">
      ${bots.map(
        (b) =>
          html`<li key=${b.id}>
            <span class="grow"
              >${b.name + ' · '}
              <span class="meta"
                >${b.lastUsed ? 'last posted ' + new Date(b.lastUsed).toLocaleString() : 'not used yet'}</span
              ></span
            >
            <button type="button" class="linkish small" onClick=${() => del(b)}>Delete</button>
          </li>`
      )}
    </ul>`}
    <form class="row-btns start" onSubmit=${add}>
      <label class="sr-only" for="bot-name">Bot name</label>
      <input
        id="bot-name"
        placeholder="Name, e.g. Release bot"
        maxlength="60"
        value=${name}
        onInput=${(e) => setName(e.currentTarget.value)}
      />
      <button class="btn" disabled=${!name.trim()}>Make bot</button>
    </form>
    ${err && html`<p class="error" role="alert">${err}</p>`}
  </section>`;
}
