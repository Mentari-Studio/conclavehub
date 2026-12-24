import { html, useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api } from '../api.js';
import { eventClientId, onEventConnection, subscribe } from '../events.js';

const leaseRequests = new Map();

function leaseRequest(path, open, skip = () => false) {
  const prior = leaseRequests.get(path) ?? Promise.resolve();
  const request = prior
    .catch(() => {})
    .then(() => (skip() ? null : api(path, { method: 'POST', body: { clientId: eventClientId, open } })));
  leaseRequests.set(path, request);
  void request
    .catch(() => {})
    .finally(() => {
      if (leaseRequests.get(path) === request) leaseRequests.delete(path);
    });
  return request;
}

export function useRoomActivity(mid) {
  const [feed, setFeed] = useState({ agents: {}, tasks: [] });
  useEffect(() => {
    const path = `api/meetings/${encodeURIComponent(mid)}/activity`;
    let stop = false;
    let connected = false;
    let request = false;
    let version = 0;
    const renew = async () => {
      if (stop || request || !connected) return;
      request = true;
      const start = version;
      const sent = performance.now();
      try {
        const r = await leaseRequest(path, true, () => stop || !connected);
        // The lease round trip doubles as the connection's ping for the tiles' signal bars.
        const ping = Math.round(performance.now() - sent);
        if (!stop && r?.ok && r.json?.data)
          setFeed((previous) => (start === version ? { ...r.json.data, ping } : { ...previous, ping }));
      } catch {
        // The next connection or renewal recovers the snapshot.
      } finally {
        request = false;
      }
    };
    const off = subscribe('agent:meetingActivity', (payload) => {
      if (payload.mid !== mid) return;
      version++;
      setFeed((previous) => ({
        ...previous,
        agents: { ...previous.agents, ...payload.agents },
        tasks: payload.tasks,
      }));
    });
    const disconnect = onEventConnection((online) => {
      connected = online;
      if (online) void renew();
      else {
        version++;
        setFeed((previous) => ({
          ...previous,
          ping: Infinity,
          agents: Object.fromEntries(
            Object.entries(previous.agents).map(([id, data]) => [
              id,
              data && { ...data, active: undefined, long: false },
            ])
          ),
        }));
      }
    });
    const timer = setInterval(renew, 15_000);
    return () => {
      stop = true;
      clearInterval(timer);
      disconnect();
      off();
      void leaseRequest(path, false).catch(() => {});
    };
  }, [mid]);
  return feed;
}

function duration(ms) {
  if (!Number.isFinite(ms)) return '';
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

/** Step timer, kept short so it never runs into the activity pill: 34s, 1:34, 1:02:05. */
function clock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const pad = (n) => String(n).padStart(2, '0');
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}:${pad(s % 60)}` : `${Math.floor(m / 60)}:${pad(m % 60)}:${pad(s % 60)}`;
}

/** 1234 -> 1.2K, 1234567 -> 1.2M. */
export function compactCount(n) {
  if (!Number.isFinite(n)) return '';
  if (n < 1000) return String(Math.round(n));
  const [value, unit] = n < 1e6 ? [n / 1e3, 'K'] : [n / 1e6, 'M'];
  return `${value < 10 ? Math.round(value * 10) / 10 : Math.round(value)}${unit}`;
}

/** claude-opus-5-5 -> Opus 5.5; anything else is shown as sent. */
export function modelLabel(model) {
  const id = String(model ?? '').replace(/^models\//, '');
  const claude = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?:-|$)/i.exec(id);
  if (!claude) return id;
  const [, family, major, minor] = claude;
  return `${family[0].toUpperCase()}${family.slice(1).toLowerCase()} ${major}${minor ? '.' + minor : ''}`;
}

const capitalize = (text) => (text ? text[0].toUpperCase() + text.slice(1) : '');

const TOOL_KINDS = [
  [/(^|_)say$|^speak/, 'Speaking', 'talk'],
  [/^(bash|shell|exec_command|run_command|terminal)$/, 'Terminal', 'term'],
  [/^(read|view|cat|read_file|notebookread)$/, 'Reading', 'tool'],
  [/^(edit|write|multiedit|apply_patch|str_replace\w*|notebookedit|write_file)$/, 'Editing', 'tool'],
  [/^(grep|glob|search|find|ls|list\w*)$/, 'Searching', 'tool'],
  [/web_?(fetch|search)|browser|navigate/, 'Browsing', 'tool'],
  [/todo|plan/, 'Planning', 'tool'],
  [/^(task|agent)$|delegate|assign/, 'Delegating', 'tool'],
];

/** A tool call in words: mcp__conclavehub__web_search -> Browsing, Bash -> Terminal. */
export function toolLabel(call) {
  const short = String(call?.name ?? '')
    .split('__')
    .at(-1)
    .toLowerCase();
  const [, label, icon] = TOOL_KINDS.find(([pattern]) => pattern.test(short)) ?? [
    null,
    capitalize(short.replace(/[_-]+/g, ' ').trim()),
    'tool',
  ];
  return { label: (icon === 'term' && call?.step) || label, icon };
}

const ICONS = {
  talk: 'M21 12a8 8 0 0 1-11.6 7.2L4 20l1-4.6A8 8 0 1 1 21 12z',
  term: 'm4 17 6-6-6-6M12 19h8',
  tool: 'M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18v3h3l6.3-6.3a4 4 0 0 0 5.4-5.4l-2.6 2.6-2.4-.6-.6-2.4z',
};

function useNow(since, visible) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (since === undefined || !visible) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [since, visible]);
  return now;
}

function warnings(activity, delegated, long = true) {
  return [
    long && activity?.long && 'Over 1 min',
    activity?.quiet && 'Quiet 3 min',
    activity?.failed && 'Failed',
    activity?.repeated && 'Repeated',
    activity?.loop && 'Loop',
    delegated && `Task with ${delegated}`,
  ].filter(Boolean);
}

/**
 * The badges over a tile, kept out of the face: Plan / harness + model / tokens at the
 * top left, where it runs and how long the current step has taken at the top right, and what
 * the agent is doing centred along the top edge.
 */
export function TileActivity({ activity, harness, visible, talking, delegated, actions, role }) {
  const active = activity?.active;
  const now = useNow(active?.at, visible);
  const doing = active ? toolLabel(active) : talking ? { label: 'Speaking', icon: 'talk' } : null;
  const detail = active && doing.icon !== 'talk' ? active.detail : '';
  const elapsed = active ? now - active.at : NaN;
  const plan = activity?.planRemaining != null ? Math.round(activity.planRemaining) : null;
  const flags = warnings(activity, delegated, false);
  const model = activity?.model ? modelLabel(activity.model) : 'Model —';
  const tokens = activity?.tokens;
  const context = activity?.context != null ? Math.round(activity.context) : null;
  return html`<span class="tile-hud">
    <span class="hud-tl">
      ${role && html`<span class="hud-chip hud-role" title=${role}>${role}</span>`} ${actions}
      ${doing &&
      html`<${TileTip} cls="hud-chip hud-act" text=${'Now: ' + [doing.label, detail].filter(Boolean).join(': ')}
        ><svg
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          aria-hidden="true"
        >
          <path d=${ICONS[doing.icon]} /></svg
        ><b>${doing.label}</b>${detail && html`<span class="hud-detail">${detail}</span>`}<//
      >`}
      ${flags.map(
        (flag) => html`<${TileTip} key=${flag} cls="hud-chip hud-warn" text=${'Warning: ' + flag}>${flag}<//>`
      )}
    </span>
    <span class="hud-tr">
      <${TileTip}
        wrap="tip-tokens"
        cls="hud-chip hud-tokens"
        text=${tokens == null
          ? 'Token usage unavailable'
          : `Tokens used: ${tokens.toLocaleString()}` + (context != null ? ` · Context ${context}% full` : '')}
        >${tokens == null ? '—' : compactCount(tokens)}<span class="hud-word">${'\u00a0'}tok</span><//
      >
      <${TileTip}
        wrap="tip-plan"
        cls="hud-chip hud-plan"
        text=${plan == null ? 'Plan usage unavailable' : `Plan usage: ${plan}% left before the plan's limit`}
        ><span class="hud-word">Plan</span>
        <span class=${plan != null && plan < 20 ? 'hud-bar low' : 'hud-bar'}
          ><i style=${{ width: (plan ?? 0) + '%' }}></i></span
        >${plan == null ? '—' : plan + '%'}<//
      >
      <span class="hud-row">
        <${TileTip}
          cls="hud-chip hud-agent"
          text=${[
            harness && `Harness: ${capitalize(harness)}`,
            activity?.model ? `Model: ${activity.model}` : 'Model unavailable',
          ]
            .filter(Boolean)
            .join(' · ')}
        >
          ${harness &&
          html`<span class="hud-harness"
            ><i class=${'hud-logo ' + harness} aria-hidden="true">${harness[0].toUpperCase()}</i
            ><span class="hud-name">${capitalize(harness)}</span></span
          >`}
          <span class="hud-model">${model}</span>
        <//>
      </span>
      ${active &&
      html`<${TileTip}
        wrap="tip-time"
        cls=${'hud-chip hud-time ' + (elapsed < 10_000 ? 'ok' : elapsed < 60_000 ? 'slow' : 'late')}
        text=${`Time on this step: ${clock(elapsed)}`}
        ><i></i><span class="hud-clock">${clock(elapsed)}</span><//
      >`}
    </span>
  </span>`;
}

/** Whether the last test run passed, a badge over where the agent runs. */
export function TileTests({ activity }) {
  if (activity?.test === undefined) return null;
  return html`<${TileTip}
    cls=${'hud-chip ' + (activity.test ? 'hud-pass' : 'hud-warn')}
    text=${activity.test ? 'The last test run passed' : 'The last test run failed'}
    ><i class="hud-test-mark" aria-hidden="true">${activity.test ? '✓' : '✕'}</i
    ><span class="hud-test-word">${activity.test ? 'Tests passed' : 'Tests failed'}</span><//
  >`;
}

/** A tile badge that explains itself: its words show on hover, or on a tap for touch screens. */
function TileTip({ cls, wrap = '', label, text, children }) {
  const [open, setOpen] = useState(false);
  return html`<span class=${'tile-tip ' + wrap}>
    <button
      type="button"
      class=${cls}
      aria-label=${label ? label + ': ' + text : text}
      aria-expanded=${open}
      onClick=${() => setOpen((shown) => !shown)}
      onBlur=${() => setOpen(false)}
    >
      ${children}
    </button>
    <span class=${open ? 'sig-pop open' : 'sig-pop'} aria-hidden="true">${text}</span>
  </span>`;
}

/** Connection quality as signal bars; the tip gives the round trip in milliseconds. */
export function TileSignal({ ping }) {
  const offline = ping === Infinity;
  const level = offline || ping >= 600 ? 'poor' : ping >= 200 ? 'fair' : 'good';
  const text = offline ? 'Offline' : ping > 1000 ? 'Ping >1000 ms' : `Ping ${ping} ms`;
  return html`<${TileTip} cls=${'sig sig-' + level} label="Connection" text=${text}><i></i><i></i><i></i><//>`;
}

/** Where the agent runs, as a computer icon; the tip names the host. */
export function TileHost({ host }) {
  return html`<${TileTip} cls="sig host-ic" label="Runs on" text=${host}
    ><svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      aria-hidden="true"
    >
      <path d="M3 4h18v12H3zM8 20h8M12 16v4" /></svg
  ><//>`;
}

export function ActivityTicker({ activity, visible, delegated }) {
  const active = activity?.active;
  const now = useNow(active?.at, visible);
  if (!activity && !delegated) return null;
  const last = active ?? activity?.calls?.at(-1);
  const time = active
    ? duration(now - active.at)
    : last?.end === undefined || !last.running
      ? ''
      : duration(last.end - last.at);
  const label = last && [toolLabel(last).label, last.detail].filter(Boolean).join(' · ');
  const badges = warnings(activity, delegated);
  const context = activity?.context != null ? Math.round(activity.context) : null;
  const plan = activity?.planRemaining != null ? Math.round(activity.planRemaining) : null;
  return html`<dl class="activity-stats">
    ${label &&
    html`<div class="activity-now">
      <dt>${active ? 'Now' : 'Last'}</dt>
      <dd>
        <strong>${toolLabel(last).label}</strong>${time && html`<span class="meta"> · ${time}</span>`}
        ${last.detail && html`<code>${last.detail}</code>`}
      </dd>
    </div>`}
    ${activity?.model &&
    html`<div>
      <dt>Model</dt>
      <dd>${modelLabel(activity.model)}</dd>
    </div>`}
    ${activity?.tokens != null &&
    html`<div>
      <dt>Tokens</dt>
      <dd>${activity.tokens.toLocaleString()}</dd>
    </div>`}
    ${plan != null &&
    html`<div>
      <dt>Plan</dt>
      <dd class="activity-gauge">
        <meter aria-label="Plan left" min="0" max="100" low="20" optimum="100" value=${plan}></meter>${plan}% left
      </dd>
    </div>`}
    ${context != null &&
    html`<div>
      <dt>Context</dt>
      <dd class="activity-gauge">
        <meter aria-label="Context used" min="0" max="100" high="80" optimum="0" value=${context}></meter>${context}%
        used
      </dd>
    </div>`}
    ${activity?.test !== undefined &&
    html`<div>
      <dt>Tests</dt>
      <dd class=${activity.test ? 'activity-pass' : 'activity-fail'}>
        <i aria-hidden="true"></i>${activity.test ? 'Passed' : 'Failed'}
      </dd>
    </div>`}
    ${badges.length > 0 &&
    html`<div>
      <dt>Warning</dt>
      <dd class="activity-badges ellipsis min-0">${badges.join(' · ')}</dd>
    </div>`}
  </dl>`;
}

export function ActivityDetails({ activity, name, visible, delegated }) {
  const counts = Object.entries(activity?.counts ?? {});
  return html`<section class="meet-summary meeting-activity-details" aria-label=${'Activity for ' + name}>
    <h3>${name}</h3>
    <${ActivityTicker} activity=${activity} visible=${visible} delegated=${delegated} />
    ${activity?.prompt &&
    html`<h4>Last prompt</h4>
      <p class="pre">${activity.prompt}</p>`}
    ${activity?.thought &&
    html`<h4>Latest thought</h4>
      <p class="pre">${activity.thought}</p>`}
    ${counts.length > 0 &&
    html`<h4>Tool counts</h4>
      <p>${counts.map(([tool, count]) => `${toolLabel({ name: tool }).label} ×${count}`).join(' · ')}</p>`}
    ${activity?.calls?.length > 0 &&
    html`<h4>Recent calls</h4>
      <ol class="activity-calls">
        ${[...activity.calls].reverse().map(
          (c) =>
            html`<li key=${c.call}>
              <strong title=${c.name}>${toolLabel(c).label}</strong>
              ${c.end !== undefined &&
              html`<span class="meta">
                ${c.running ? duration(c.end - c.at) : ''}${c.ok === false ? ' · Failed' : ''}</span
              >`}
              ${c.detail && html`<div class="pre">${c.detail}</div>`}
            </li>`
        )}
      </ol>`}
    ${!activity && !delegated && html`<p class="meta">No recorded activity.</p>`}
  </section>`;
}

export function DelegationTree({ tasks, name }) {
  const children = new Map();
  const targets = new Set();
  for (const task of tasks) {
    if (!children.has(task.from)) children.set(task.from, new Map());
    const links = children.get(task.from);
    if (!links.has(task.to)) links.set(task.to, task.state);
    targets.add(task.to);
  }
  const expanded = new Set();
  const nodes = (links) =>
    html`<ul>
      ${[...links].map(([id, state]) => {
        const branch = !expanded.has(id) && children.get(id);
        expanded.add(id);
        return html`<li key=${id}>
          <span class="tree-node"
            >${name(id)}${state && html`<span class=${'tree-state st-' + state}>${state}</span>`}</span
          >
          ${branch && nodes(branch)}
        </li>`;
      })}
    </ul>`;
  const roots = [...children.keys()].sort((a, b) => Number(targets.has(a)) - Number(targets.has(b)));
  return html`<section class="meet-summary activity-tree" aria-label="Delegation tree">
    <p class="meta">Who handed work to whom in this room.</p>
    ${roots.length
      ? roots.map((root) => !expanded.has(root) && nodes([[root, null]]))
      : html`<p class="meta">No delegations in this room.</p>`}
  </section>`;
}
