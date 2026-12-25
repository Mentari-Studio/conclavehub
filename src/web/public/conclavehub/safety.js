import { html, useEffect, useState } from './vendor/htm-preact-standalone-3.1.1.js';
import { ActionDot } from './action-dot.js';
import { api } from './api.js';
import { BASE, link, markSaved } from './router.js';
import { uiConfirm } from './modal.js';
import { ActionStatus, actionRequest, LoadStatus, usePageAction } from './page-controls.js';
import { MarkList, SettingList, SettingRow, SettingSection, Sheet, State, Toggle } from './settings-ui.js';
import { reloadOn } from './events.js';

function ShieldIcon({ size = 14 }) {
  return html`<svg
    width=${size}
    height=${size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
    <path d="m9 12 2 2 4-4" />
  </svg>`;
}

/**
 * Compact status control in GlobalHeader (.g-head) matching .ws-search / .g-icon chrome styling.
 */
export function SafetyNetPill() {
  const [state, setState] = useState({ loading: true, active: true, count: 0 });

  useEffect(() => {
    let live = true;
    const check = () => {
      api('api/security/status')
        .then((r) => {
          if (!live || !r.ok || !r.json?.data) return;
          const d = r.json.data;
          setState({
            loading: false,
            active: Boolean(d.active),
            count: d.health?.wrappers?.length ?? 0,
          });
        })
        .catch(() => {
          if (live) setState((prev) => ({ ...prev, loading: false }));
        });
    };
    check();
    const timer = setInterval(check, 60_000);
    const off = reloadOn(['data:security'], check);
    return () => {
      live = false;
      off();
      clearInterval(timer);
    };
  }, []);

  const cls = state.loading ? 'g-safety' : state.active ? 'g-safety is-active' : 'g-safety is-warn';
  const label = state.loading ? 'Safety Net' : state.active ? 'Safety Net' : 'Safety Check';
  const title = state.active
    ? `Safety Net active (${state.count} CLI wrappers verified, fail-closed startup gate ON)`
    : 'Safety Net needs attention — click to inspect and repair';

  return html`<a
    class=${cls}
    href=${BASE + 'settings?tab=Safety'}
    onClick=${link('/settings?tab=Safety')}
    title=${title}
    aria-label=${title}
  >
    ${!state.loading && !state.active
      ? html`<${ActionDot} />`
      : html`<span class="g-safety-dot" aria-hidden="true"></span>`}
    <${ShieldIcon} size=${14} />
    <span class="g-safety-label">${label}</span>
  </a>`;
}

/** What the guards stop, in plain words. The exact rules come from the server and sit under "Exact rules". */
const PLAIN = {
  fs: 'Deleting your home folder or a whole disk',
  db: 'Wiping a database',
  cloud: 'Destroying cloud servers and services',
  git: 'Force-pushing, or throwing away Git work',
  writes: 'Changing SSH keys, cloud logins and .env files',
  secrets: 'Showing known passwords and keys in agent output',
  ssrf: 'Running a script straight from the internet',
  startup: 'Starting an agent while this protection is broken',
};

/** Settings → Safety (also `/safety`, where the header's shield leads). Members only see the state. */
export function SafetySettings({ admin }) {
  const [data, setData] = useState(null);
  const [agents, setAgents] = useState([]);
  const [stopped, setStopped] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [adding, setAdding] = useState(false);
  const [rule, setRule] = useState({ pattern: '', reason: '', isRegex: false });
  const action = usePageAction();

  const loadControls = async () => {
    const [a, e] = await Promise.all([actionRequest('api/agents'), actionRequest('api/agents/estop')]);
    setAgents(a.json.data);
    setStopped(!!e.json.data.active);
  };
  useEffect(() => {
    const fail = (err) => setLoadError(err.message);
    actionRequest('api/security/status')
      .then((r) => setData(r.json.data))
      .catch(fail);
    if (admin) loadControls().catch(fail);
  }, [admin]);

  /** Every Safety Net call answers with the whole new state. */
  const net = (label, done, path, options) =>
    action.run(label, async () => {
      setData((await actionRequest(path, options)).json.data);
      return done;
    });
  const setStop = async (on) => {
    if (on && !(await uiConfirm('Stop every agent now? No new work starts until you turn it off.'))) return markSaved();
    action.run(on ? 'Stopping…' : 'Resuming…', async () => {
      await actionRequest('api/agents/estop', { method: 'POST', body: { on } }, 'Try again.');
      await loadControls();
      return on ? 'All agents are stopped.' : 'Agents can work again.';
    });
  };
  const setHold = (on) =>
    action.run('Saving…', async () => {
      const bad = [];
      for (const a of agents) {
        try {
          await actionRequest(`api/agents/${encodeURIComponent(a.id)}`, {
            method: 'PATCH',
            body: { permissions: { ...a.permissions, autoApproveSkills: !on } },
          });
        } catch {
          bad.push(a.name);
        }
      }
      await loadControls();
      if (bad.length) throw new Error(`Not saved for ${bad.join(', ')}. Try saving again.`);
      return on
        ? 'Saved. New skills wait under Skills → Waiting for OK.'
        : 'Saved. New skills can be used immediately.';
    });
  const addRule = async (e) => {
    e.preventDefault();
    const body = { pattern: rule.pattern.trim(), reason: rule.reason.trim(), isRegex: rule.isRegex };
    if (!(await net('Adding…', 'Blocked for every agent.', 'api/security/rules', { method: 'POST', body }))) return;
    setRule({ pattern: '', reason: '', isRegex: false });
    setAdding(false);
  };

  if (!data) return html`<${LoadStatus} value=${null} error=${loadError} />`;
  const active = !!data.active;
  const protections = data.protections ?? [];
  const plain = (p) => PLAIN[p.id] ?? p.label;
  const broken = protections.filter((p) => !p.active);
  const findings = data.audit?.findings ?? [];
  const rules = data.customBlocklist ?? [];
  const holdSkills = agents.length > 0 && agents.every((a) => a.permissions?.autoApproveSkills === false);

  return html`<${LoadStatus} error=${loadError} />
    <section class=${'st-hero ' + (active ? 'is-good' : 'is-warn')} aria-live="polite">
      <span class="st-hero-icon"><${ShieldIcon} size=${26} /></span>
      <div class="grow">
        <h2>${active ? 'You are protected' : 'Protection needs a repair'}</h2>
        <p class="meta">
          ${active
            ? 'Safety Net checks every command your agents run and stops the dangerous ones.'
            : data.health?.error || 'Some guards did not pass their check. Agents will not start until this is fixed.'}
        </p>
      </div>
      <div class="pg-actions">
        <button
          type="button"
          class="btn small"
          disabled=${!!action.busy}
          onClick=${() => net('Checking…', 'Check finished.', 'api/security/status?deep=1')}
        >
          Check now
        </button>
        ${admin &&
        !active &&
        html`<button
          type="button"
          class="btn small primary"
          disabled=${!!action.busy}
          onClick=${() => net('Repairing…', 'Repaired.', 'api/security/repair', { method: 'POST', body: {} })}
        >
          Repair
        </button>`}
      </div>
    </section>
    <${ActionStatus} action=${action} />

    ${findings.length > 0 &&
    html`<${SettingSection} title="Worth fixing">
      <${SettingList}>
        ${findings.map(
          (f) =>
            html`<${SettingRow}
              key=${`${f.id}:${f.message}`}
              title=${f.message}
              text=${f.remediation}
              state=${html`<${State} tone=${['critical', 'high'].includes(f.severity) ? 'bad' : 'warn'}
                >${f.severity}<//
              >`}
            />`
        )}
      <//>
    <//>`}
    ${admin &&
    html`<${SettingList}>
      <${SettingRow}
        title="Stop all agents"
        state=${stopped && html`<${State} tone="bad">Stopped<//>`}
        text="An emergency brake. Nothing runs until you turn it off."
      >
        <${Toggle}
          label="Stop all agents"
          checked=${!!stopped}
          onChange=${setStop}
          disabled=${stopped === null || !!action.busy}
        />
      <//>
      <${SettingRow} title="Ask me before a new skill is used" text="Skills that agents write wait for your OK first.">
        <${Toggle}
          label="Ask me before a new skill is used"
          checked=${holdSkills}
          onChange=${setHold}
          disabled=${!agents.length || !!action.busy}
        />
      <//>
    <//>`}

    <${SettingSection} title="Always blocked" text="On for every agent. You do not need to do anything.">
      <div class="pg-box st-columns">
        ${broken.length > 0 && html`<${MarkList} items=${broken.map((p) => `Not working now: ${plain(p)}`)} />`}
        <${MarkList}
          yes=${true}
          items=${[...protections.filter((p) => p.active).map(plain), 'Handing work to agents outside the org chart']}
        />
        <details class="st-more">
          <summary>Exact rules</summary>
          <dl>
            ${protections.map(
              (p) =>
                html`<dt>${p.label}</dt>
                  <dd class="meta">${p.detail}</dd>`
            )}
          </dl>
        </details>
      </div>
    <//>

    <${SettingSection}
      title="Your own blocked commands"
      text="Add a command that no agent may ever run."
      action=${admin &&
      html`<button type="button" class="btn small" onClick=${() => (action.clear(), setAdding(true))}>
        Block a command
      </button>`}
    >
      ${rules.length
        ? html`<${SettingList}>
            ${rules.map(
              (r) =>
                html`<${SettingRow} key=${r.id} title=${html`<code class="mono">${r.pattern}</code>`} text=${r.reason}>
                  ${admin &&
                  html`<button
                    class="btn small"
                    type="button"
                    disabled=${!!action.busy}
                    onClick=${() =>
                      net('Removing…', 'Removed.', `api/security/rules/${encodeURIComponent(r.id)}`, {
                        method: 'DELETE',
                      })}
                  >
                    Remove
                  </button>`}
                <//>`
            )}
          <//>`
        : html`<p class="pg-none">None yet.</p>`}
    <//>
    ${adding &&
    html`<${Sheet} title="Block a command" onClose=${() => setAdding(false)}>
      <form class="stack" onSubmit=${addRule}>
        <label class="field">
          <span>Command</span>
          <input
            type="text"
            class="mono"
            required
            placeholder="helm uninstall"
            value=${rule.pattern}
            onInput=${(e) => setRule({ ...rule, pattern: e.currentTarget.value })}
          />
        </label>
        <label class="field">
          <span>Why (optional)</span>
          <input
            type="text"
            placeholder="It would take the live site down"
            value=${rule.reason}
            onInput=${(e) => setRule({ ...rule, reason: e.currentTarget.value })}
          />
        </label>
        <details class="st-more">
          <summary>Advanced</summary>
          <label class="pg-check">
            <input
              type="checkbox"
              checked=${rule.isRegex}
              onChange=${(e) => setRule({ ...rule, isRegex: e.currentTarget.checked })}
            />
            <span>This is a pattern (regex)</span>
          </label>
        </details>
        <${ActionStatus} action=${action} />
        <div class="pg-actions">
          <button class="btn primary" disabled=${!!action.busy || !rule.pattern.trim()}>Block it</button>
        </div>
      </form>
    <//>`}`;
}
