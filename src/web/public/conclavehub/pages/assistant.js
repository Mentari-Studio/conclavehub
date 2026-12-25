/**
 * @fileoverview Personal Assistant page (/assistant): visit your PA's desk from the global nav.
 * Shows an animated avatar stage (reusing tile.js AnimatedAvatar + tileBackground), direct desk
 * chat with quick-brief prompt chips, upcoming reminders, pending approvals, and cross-workspace scope.
 */
import { useLive } from './shared.js';
import { html, useEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { ActionDot, actionLabel } from '../action-dot.js';
import { api, errorText } from '../api.js';
import { onResync, subscribe } from '../events.js';
import {
  ActionStatus,
  actionRequest,
  Empty,
  LoadStatus,
  PageHead,
  PromptChips,
  usePageAction,
} from '../page-controls.js';
import { uiAlert, uiConfirm } from '../modal.js';
import { BASE, link } from '../router.js';
import { agentAvatar } from '../avatar.js';
import { AnimatedAvatar, tileBackground } from '../live-room/tile.js';
import { isFreeTierAgent } from '../wizard/team-options.js';

const enc = encodeURIComponent;
const QUICK_PROMPTS = [
  ["Today's brief", "Give me today's brief across all workspaces: deadlines, blockers, and what needs my answer."],
  ["What's blocked?", 'What tasks or agents are currently blocked or waiting for me?'],
  ['Weekly review', 'Summarize what got done this week, what slipped, and top 3 priorities next.'],
  ['Set a reminder', 'Remind me tomorrow at 09:00 to '],
];

const list = (r) => (r.ok ? (Array.isArray(r.json) ? r.json : (r.json?.data ?? [])) : []);

function PaSetup({ agents, endpoints, onDone }) {
  const action = usePageAction();
  const eligible = agents.filter((a) => !isFreeTierAgent(a, endpoints));
  const [pick, setPick] = useState(eligible[0]?.id || '');

  const promote = (e) => {
    e.preventDefault();
    if (!pick) return;
    action.run('Setting up Personal Assistant…', async () => {
      await actionRequest(
        `api/agents/${enc(pick)}`,
        { method: 'PATCH', body: { permissions: { assistant: true } } },
        'Check the agent profile and try again.'
      );
      await onDone();
      return 'Personal Assistant enabled.';
    });
  };

  return html`<section class="pg-box pa-setup form-box">
    <h2>Set up your Personal Assistant</h2>
    <p class="lead">
      A Personal Assistant reads your non-sensitive workspaces, prepares daily briefs, tracks open questions, and sets
      reminders.
    </p>
    <${ActionStatus} action=${action} />
    ${eligible.length > 0
      ? html`<form class="folder-add" onSubmit=${promote}>
          <div class="field grow">
            <label for="pa-pick">Choose an existing agent</label>
            <select id="pa-pick" value=${pick} onChange=${(e) => setPick(e.currentTarget.value)}>
              ${eligible.map(
                (a) =>
                  html`<option key=${a.id} value=${a.id}>
                    ${a.name}${a.role ? ` · ${a.role.split(':')[0].trim()}` : ''}
                  </option>`
              )}
            </select>
          </div>
          <button class="btn primary" disabled=${!!action.busy || !pick}>
            ${action.busy || 'Make Personal Assistant'}
          </button>
        </form>`
      : html`<p class="hint">
          Create a non-free-tier agent first on the
          <a href=${BASE + 'agents'} onClick=${link('/agents')}>Agents</a> page, or pick the Personal Assistant role
          there.
        </p>`}
  </section>`;
}

export function AssistantPage() {
  const [agents, setAgents] = useState(null);
  const [endpoints, setEndpoints] = useState([]);
  const [workspaces, setWorkspaces] = useState([]);
  const [reminders, setReminders] = useState([]);
  const [approvals, setApprovals] = useState([]);
  const [paId, setPaId] = useState('');
  const [wsId, setWsId] = useState('');
  const [msgs, setMsgs] = useState([]);
  const [loadingMsgs, setLoadingMsgs] = useState(false);
  const [typing, setTyping] = useState(false);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [err, setErr] = useState('');
  const [now, setNow] = useState(Date.now());
  const inputRef = useRef(null);
  const feedRef = useRef(null);

  const loadAll = async () => {
    const [a, e, w, r, ap] = await Promise.all([
      api('api/agents'),
      api('api/model-endpoints'),
      api('api/workspaces'),
      api('api/me/reminders'),
      api('api/approvals'),
    ]);
    if (a.ok && a.json?.success !== false) setAgents(list(a));
    else setAgents((old) => (Array.isArray(old) ? old : { error: errorText(a, 'Could not load agents.') }));
    if (e.ok) setEndpoints(list(e));
    if (w.ok) setWorkspaces(list(w));
    if (r.ok) setReminders(list(r));
    if (ap.ok) setApprovals((ap.json?.data?.approvals ?? []).filter((x) => x.kind !== 'idle'));
  };

  useLive(['api/agents', 'api/model-endpoints', 'api/workspaces', 'api/me/reminders', 'api/approvals'], loadAll);
  useEffect(() => {
    void loadAll();
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const assistants = Array.isArray(agents) ? agents.filter((a) => !!a.permissions?.assistant) : [];
  const pa = assistants.find((a) => a.id === paId) ?? assistants[0] ?? null;
  const paWorkspaces = pa ? workspaces.filter((w) => w.agents?.includes(pa.id)) : [];
  const activeWs = paWorkspaces.find((w) => w.id === wsId) ?? paWorkspaces[0] ?? null;

  const loadChat = async (w, a) => {
    if (!w || !a) {
      setMsgs([]);
      return;
    }
    setLoadingMsgs(true);
    const ch = `dm-${a.id}`;
    const r = await api(`api/workspaces/${enc(w.id)}/channels/${enc(ch)}/messages?limit=30`);
    setLoadingMsgs(false);
    if (r.ok) setMsgs(r.json?.data?.messages ?? []);
  };

  useEffect(() => {
    void loadChat(activeWs, pa);
  }, [activeWs?.id, pa?.id]);

  useEffect(() => {
    if (!activeWs || !pa) return;
    const ch = `dm-${pa.id}`;
    const offChat = subscribe('chat:message', ({ workspace, message }) => {
      if (workspace === activeWs.id && message?.channel === ch && !message.thread) {
        setMsgs((prev) => (prev.some((m) => m.id === message.id) ? prev : [...prev, message]));
      }
    });
    const offMissed = onResync(() => void loadChat(activeWs, pa));
    const offTyping = subscribe('chat:typing', ({ workspace, channel, typers }) => {
      if (workspace === activeWs.id && channel === ch) setTyping(typers.length > 0);
    });
    return () => {
      offChat();
      offTyping();
      offMissed();
    };
  }, [activeWs?.id, pa?.id]);

  useEffect(() => {
    if (feedRef.current) feedRef.current.scrollTop = feedRef.current.scrollHeight;
  }, [msgs.length, typing]);

  const send = async (e) => {
    e.preventDefault();
    const body = text.trim();
    if (!body || !activeWs || !pa || sending) return;
    setSending(true);
    setErr('');
    const ch = `dm-${pa.id}`;
    const r = await api(`api/workspaces/${enc(activeWs.id)}/channels/${enc(ch)}/messages`, {
      method: 'POST',
      body: { text: body },
    });
    setSending(false);
    if (!r.ok) return setErr(errorText(r, 'Could not send message to your Personal Assistant.'));
    setText('');
    if (r.json?.data?.message) {
      const m = r.json.data.message;
      setMsgs((prev) => (prev.some((x) => x.id === m.id) ? prev : [...prev, m]));
    } else {
      void loadChat(activeWs, pa);
    }
  };

  const doneReminder = async (rid) => {
    const done = await api(`api/me/reminders/${enc(rid)}`, { method: 'DELETE' });
    if (done.ok) window.dispatchEvent(new Event('conclavehub:reminders-changed'));
    const r = await api('api/me/reminders');
    if (r.ok) setReminders(list(r));
  };

  const stop = async () => {
    if (!(await uiConfirm(`${pa.name} will no longer read other workspaces or set reminders. Its chats stay.`))) return;
    const r = await api(`api/agents/${enc(pa.id)}`, { method: 'PATCH', body: { permissions: { assistant: false } } });
    if (!r.ok) return uiAlert(errorText(r, 'Could not change it.'));
    await loadAll();
  };
  const mood = !pa ? 'idle' : approvals.length > 0 ? 'needs' : typing || sending ? 'working' : 'idle';
  const bgStyle = pa?.background ? { backgroundImage: tileBackground(pa.background) } : undefined;
  const readableWs = workspaces.filter((w) => !w.sensitive);
  const sensitiveCount = workspaces.filter((w) => w.sensitive).length;

  return html`<main class="page wide pa-page">
    <${PageHead}
      title="Personal Assistant"
      lead="Visit your PA's desk for cross-workspace briefs, reminders, and direct help."
    >
      ${assistants.length > 1 &&
      html`<select
        aria-label="Choose Personal Assistant"
        value=${pa?.id || ''}
        onChange=${(e) => setPaId(e.target.value)}
      >
        ${assistants.map((a) => html`<option key=${a.id} value=${a.id}>${a.name}</option>`)}
      </select>`}
      ${pa &&
      html`<a class="btn" href=${`${BASE}agents/${enc(pa.id)}`} onClick=${link(`/agents/${enc(pa.id)}`)}>
        PA settings
      </a>`}
      ${pa && html`<button type="button" class="btn" onClick=${stop}>Stop as assistant</button>`}
    <//>

    ${!Array.isArray(agents)
      ? html`<${LoadStatus} value=${agents} />`
      : !pa
        ? html`<${PaSetup} agents=${agents} endpoints=${endpoints} onDone=${loadAll} />`
        : html`<div class="pa-grid">
            <section class="pa-desk">
              <div class=${'pa-stage' + (pa.background ? ' has-bg' : '')} style=${bgStyle}>
                <${AnimatedAvatar} src=${agentAvatar(pa)} mood=${mood} size=${108} />
                <div class="pa-stage-meta">
                  <h2>${pa.name}</h2>
                  <p class="pa-status">
                    ${mood === 'needs'
                      ? `${approvals.length} item${approvals.length === 1 ? '' : 's'} waiting for your approval`
                      : mood === 'working'
                        ? 'Checking workspaces and preparing a reply…'
                        : 'At desk · Ready for your brief'}
                  </p>
                  <span class="pa-scope muted-small">
                    Reads ${readableWs.length} workspace${readableWs.length === 1 ? '' : 's'}
                    ${sensitiveCount > 0 ? ` · ${sensitiveCount} sensitive hidden` : ''}
                  </span>
                </div>
              </div>

              ${!activeWs
                ? html`<${Empty}
                    title=${`${pa.name} is not in a workspace yet`}
                    action=${html`<a class="btn primary" href=${BASE + 'home'} onClick=${link('/home')}
                      >Open Workspaces</a
                    >`}
                  >
                    Add ${pa.name} to any workspace so you can chat here and receive daily briefs.
                  <//>`
                : html`<div class="pg-box pa-chat">
                    <div class="pa-chat-head">
                      <strong>Desk chat</strong>
                      ${paWorkspaces.length > 1 &&
                      html`<select
                        aria-label="Workspace channel"
                        value=${activeWs.id}
                        onChange=${(e) => setWsId(e.currentTarget.value)}
                      >
                        ${paWorkspaces.map((w) => html`<option key=${w.id} value=${w.id}>${w.name}</option>`)}
                      </select>`}
                      <a
                        class="btn small push-end"
                        href=${`${BASE}w/${enc(activeWs.id)}/c/${enc('dm-' + pa.id)}`}
                        onClick=${link(`/w/${enc(activeWs.id)}/c/${enc('dm-' + pa.id)}`)}
                      >
                        Open full DM
                      </a>
                    </div>
                    <${PromptChips}
                      label="Quick prompts"
                      prompts=${QUICK_PROMPTS}
                      onPick=${(prompt) => {
                        setText(prompt);
                        inputRef.current?.focus();
                      }}
                    />
                    <div class="pa-feed" ref=${feedRef} aria-live="polite">
                      ${loadingMsgs
                        ? html`<${LoadStatus} value=${null} loadingText="Loading conversation…" />`
                        : msgs.length === 0
                          ? html`<p class="hint">Ask ${pa.name} for today's brief, open questions, or a reminder.</p>`
                          : msgs.map(
                              (m) =>
                                html`<div
                                  key=${m.id}
                                  class=${'pa-msg ' + (m.author?.kind === 'human' ? 'from-me' : 'from-pa')}
                                >
                                  <span class="pa-msg-who">${m.author?.name || 'System'}</span>
                                  <p class="pa-msg-text">${m.text}</p>
                                </div>`
                            )}
                      ${typing && html`<p class="hint">${pa.name} is typing…</p>`}
                    </div>
                    <${LoadStatus} error=${err} />
                    <form class="pa-compose" onSubmit=${send}>
                      <label class="sr-only" for="pa-input">Message ${pa.name}</label>
                      <input
                        id="pa-input"
                        ref=${inputRef}
                        value=${text}
                        onInput=${(e) => setText(e.currentTarget.value)}
                        placeholder=${`Ask ${pa.name} for a brief or reminder…`}
                        disabled=${sending}
                      />
                      <button class="btn primary" disabled=${sending || !text.trim()}>
                        ${sending ? 'Sending…' : 'Send'}
                      </button>
                    </form>
                  </div>`}
            </section>

            <aside class="pa-side stack">
              <section class="pg-box">
                <div class="row-head">
                  <h3>Needs your approval</h3>
                  <span class="badge">${approvals.length}</span>
                </div>
                ${approvals.length > 0
                  ? html`<p class="meta">
                        ${approvals.length} pending request${approvals.length === 1 ? '' : 's'} waiting across your
                        workspaces.
                      </p>
                      <a
                        class="btn small primary"
                        href=${BASE + 'activity'}
                        onClick=${link('/activity')}
                        aria-label=${actionLabel('Review in Activity', approvals.length)}
                      >
                        Review in Activity <${ActionDot} />
                      </a>`
                  : html`<p class="hint">All caught up.</p>`}
              </section>

              <section class="pg-box">
                <div class="row-head">
                  <h3>Reminders</h3>
                  <span class="badge">${reminders.length}</span>
                </div>
                ${reminders.length > 0
                  ? html`<ul class="list compact">
                      ${reminders.map(
                        (r) =>
                          html`<li key=${r.rid} class=${'row reminder' + (r.due <= now ? ' due' : '')}>
                            <span class="grow">
                              <span class="name"
                                >${r.due <= now && html`<${ActionDot} />`}
                                ${r.due <= now
                                  ? '⏰ Due now'
                                  : new Date(r.due).toLocaleString([], {
                                      weekday: 'short',
                                      hour: '2-digit',
                                      minute: '2-digit',
                                    })}</span
                              >
                              <span class="meta block">${(r.text || '').slice(0, 120)}</span>
                            </span>
                            <button
                              type="button"
                              class="btn small"
                              aria-label=${`${r.due <= now ? 'Done' : 'Cancel'} reminder`}
                              onClick=${() => doneReminder(r.rid)}
                            >
                              ${r.due <= now ? 'Done' : 'Cancel'}
                            </button>
                          </li>`
                      )}
                    </ul>`
                  : html`<p class="hint">No active reminders. Ask ${pa.name} to set one.</p>`}
              </section>
            </aside>
          </div>`}
  </main>`;
}
