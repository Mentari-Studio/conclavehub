/**
 * @fileoverview Settings, Automations: scheduled and event-driven jobs.
 */
import { html, useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { uiConfirm } from '../modal.js';
import { ActionStatus, LoadStatus, RowMenu, actionRequest, usePageAction } from '../page-controls.js';
import { SettingList, SettingRow, SettingSection, Sheet, State, Toggle } from '../settings-ui.js';
import { enc, useFetch } from './shared.js';
import { BackgroundDaemonsSection } from './background-agents.js';

export const HISTORY_PAGE = 8;

const HOOK_EVENTS = [
  ['task:done', 'A task is finished'],
  ['task:failed', 'A task failed'],
  ['task:review', 'A task waits for review'],
  ['decision:created', 'An agent asks you something'],
  ['session:ended', 'A session ended'],
];

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const WORKDAYS = '1,2,3,4,5';

const DEFAULT_CLIS = [
  ['claude', 'Claude'],
  ['codex', 'Codex'],
  ['antigravity', 'Antigravity'],
  ['opencode', 'OpenCode'],
];

/** A 5-field cron expression preview in plain words. */
function describeCronInput(expr) {
  const parts = String(expr || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length !== 5) return 'Needs 5 fields: minute hour day month weekday (e.g. 0 9 * * 1-5)';
  const [m, h, dom, mon, dow] = parts;
  const hhmm = (hour, min) => `${hour.padStart(2, '0')}:${min.padStart(2, '0')}`;
  if (/^\*\/\d+$/.test(m) && h === '*' && dom === '*' && mon === '*' && dow === '*') {
    return `Runs every ${m.slice(2)} minutes`;
  }
  if (/^\d+$/.test(m) && h === '*' && dom === '*' && mon === '*' && dow === '*') {
    return `Runs every hour at :${m.padStart(2, '0')}`;
  }
  if (/^\d+$/.test(m) && /^\d+$/.test(h) && dom === '*' && mon === '*') {
    if (dow === '*') return `Runs every day at ${hhmm(h, m)}`;
    if (dow === '1-5') return `Runs Monday to Friday at ${hhmm(h, m)}`;
    if (/^[0-6]$/.test(dow)) return `Runs every ${DAYS[Number(dow)]} at ${hhmm(h, m)}`;
  }
  return `5-field cron: minute ${m}, hour ${h}, day ${dom}, month ${mon}, weekday ${dow}`;
}

/** A saved job's schedule in plain words. */
function describeSchedule(j) {
  if (j.scheduleType === 'daily') return `Every day at ${j.dailyTime}`;
  if (j.scheduleType === 'weekly') {
    const days = [...(j.weeklyDays ?? [])].sort();
    return `${days.join() === WORKDAYS ? 'Monday to Friday' : 'Every ' + days.map((d) => DAYS[d]).join(', ')} at ${j.weeklyTime}`;
  }
  if (j.scheduleType === 'interval')
    return j.intervalMinutes === 60 ? 'Every hour' : `Every ${j.intervalMinutes} minutes`;
  if (j.scheduleType === 'once') return `Once, ${new Date(j.runAt).toLocaleString()}`;
  return `Cron: ${j.cronExpr}`;
}

export function CronSettings() {
  const [jobsRes, reloadJobs, err] = useFetch('api/cron/jobs');
  const [runsRes, reloadRuns] = useFetch('api/cron/runs');
  const [cases] = useFetch('api/cases');
  const [clisRes] = useFetch('api/clis?readiness=1');
  const [hooksRes, reloadHooks] = useFetch('api/lifecycle-hooks');
  const action = usePageAction();
  const [name, setName] = useState('');
  const [schedule, setSchedule] = useState('0 9 * * 1-5');
  const [prompt, setPrompt] = useState('');
  const [caseName, setCaseName] = useState('');
  const [cli, setCli] = useState('claude');
  const [repeat, setRepeat] = useState('workdays');
  const [time, setTime] = useState('09:00');
  const [day, setDay] = useState('1');
  const [open, setOpen] = useState('');
  useEffect(() => void (open && action.clear()), [open]);
  const cliList = Array.isArray(clisRes) ? clisRes : Array.isArray(clisRes?.data) ? clisRes.data : [];
  const agentClis = cliList
    .filter((c) => c.kind === 'agent' && c.enabled !== false)
    .sort((a, b) => Number(!!b.installed) - Number(!!a.installed));
  useEffect(() => {
    if (!agentClis.length) return;
    if (agentClis.some((c) => c.id === cli && c.installed)) return;
    const next = agentClis.find((c) => c.installed)?.id || agentClis[0].id;
    if (next && next !== cli) setCli(next);
  }, [clisRes]);
  // Lifecycle hook form
  const [hkName, setHkName] = useState('');
  const [hkEvent, setHkEvent] = useState('task:done');
  const [hkKind, setHkKind] = useState('webhook');
  const [hkTarget, setHkTarget] = useState('');

  const hooks = Array.isArray(hooksRes) ? hooksRes : [];

  const addHook = (e) => {
    e.preventDefault();
    if (!hkName.trim() || !hkTarget.trim()) return;
    void action.run('Adding…', async () => {
      await actionRequest(
        'api/lifecycle-hooks',
        { method: 'POST', body: { name: hkName.trim(), event: hkEvent, kind: hkKind, target: hkTarget.trim() } },
        'Check the address or command.'
      );
      setHkName('');
      setHkTarget('');
      await reloadHooks();
      setOpen('');
      return 'Added.';
    });
  };

  const deleteHook = async (h) =>
    (await uiConfirm(`Remove “${h.name}”?`)) &&
    action.run('Removing…', async () => {
      await actionRequest(`api/lifecycle-hooks/${enc(h.id)}`, { method: 'DELETE' });
      await reloadHooks();
      return 'Removed.';
    });

  const jobs = Array.isArray(jobsRes?.jobs) ? jobsRes.jobs : Array.isArray(jobsRes) ? jobsRes : [];
  const runs = Array.isArray(runsRes?.runs) ? runsRes.runs : Array.isArray(runsRes) ? runsRes : [];
  const caseList = Array.isArray(cases) ? cases : [];
  const jobNameById = new Map(jobs.map((j) => [j.id, j.name]));

  const createJob = (e) => {
    e.preventDefault();
    if (!name.trim() || !prompt.trim()) return;
    const pickedCase = caseList.find((c) => c.name === caseName) ?? caseList[0];
    const workingDir = pickedCase?.path || pickedCase?.workingDir || '';
    if (!workingDir) {
      return void action.run('Saving…', async () => {
        throw new Error('Create a workspace first, so the task has a folder to work in.');
      });
    }
    void action.run('Saving…', async () => {
      await actionRequest(
        'api/cron/jobs',
        {
          method: 'POST',
          body: {
            name: name.trim(),
            agentType: cli,
            workingDir,
            promptMode: 'inline_text',
            promptText: prompt.trim().replace(/[\r\n]+/g, ' '),
            inputMode: 'paste',
            ...{
              daily: { scheduleType: 'daily', dailyTime: time },
              workdays: { scheduleType: 'weekly', weeklyDays: [1, 2, 3, 4, 5], weeklyTime: time },
              weekly: { scheduleType: 'weekly', weeklyDays: [Number(day)], weeklyTime: time },
              hourly: { scheduleType: 'interval', intervalMinutes: 60 },
              cron: { scheduleType: 'cron', cronExpr: schedule.trim() },
            }[repeat],
            concurrencyPolicy: 'skip_if_same_agent_running',
            enabled: true,
          },
        },
        'Check when it should run, then try again.'
      );
      setName('');
      setPrompt('');
      await reloadJobs();
      setOpen('');
      return 'Saved. It runs by itself from now on.';
    });
  };

  const toggleJob = (job) =>
    action.run('Updating job…', async () => {
      await actionRequest(`api/cron/jobs/${enc(job.id)}/enabled`, {
        method: 'PUT',
        body: { enabled: !job.enabled },
      });
      await reloadJobs();
      return job.enabled ? 'Job paused.' : 'Job enabled.';
    });

  const runNow = (job) =>
    action.run(`Running ${job.name}…`, async () => {
      await actionRequest(`api/cron/jobs/${enc(job.id)}/run`, { method: 'POST' }, 'Could not trigger job.');
      await Promise.all([reloadJobs(), reloadRuns()]);
      return `Triggered "${job.name}".`;
    });

  const deleteJob = async (job) =>
    (await uiConfirm(`Delete “${job.name}”? It will not run again.`)) &&
    action.run('Deleting…', async () => {
      await actionRequest(`api/cron/jobs/${enc(job.id)}`, { method: 'DELETE' });
      await reloadJobs();
      return `Deleted "${job.name}".`;
    });

  return html`${!open && html`<${ActionStatus} action=${action} />`}
    <${LoadStatus} error=${err} />
    <${SettingSection}
      title="Scheduled tasks"
      text="Let an agent do something at a fixed time."
      action=${html`<button type="button" class="btn small primary" onClick=${() => setOpen('job')}>New task</button>`}
    >
      ${jobs.length === 0
        ? html`<p class="pg-none">
            Nothing planned yet. For example: every morning, run the tests and tell me what broke.
          </p>`
        : html`<${SettingList}>
            ${jobs.map(
              (j) =>
                html`<${SettingRow}
                  key=${j.id}
                  title=${j.name}
                  state=${!j.enabled && html`<${State}>Paused<//>`}
                  text=${`${describeSchedule(j)} · ${(j.promptText || j.promptFilePath || '').slice(0, 120)}`}
                >
                  <${RowMenu} label=${`Actions for ${j.name}`}>
                    <button type="button" role="menuitem" disabled=${!!action.busy} onClick=${() => runNow(j)}>
                      Run now
                    </button>
                    <button type="button" role="menuitem" disabled=${!!action.busy} onClick=${() => deleteJob(j)}>
                      Delete
                    </button>
                  <//>
                  <${Toggle}
                    label=${j.name}
                    checked=${!!j.enabled}
                    disabled=${!!action.busy}
                    onChange=${() => toggleJob(j)}
                  />
                <//>`
            )}
          <//>`}
    <//>

    <${SettingSection}
      title="Tell another app"
      text="When something happens here, call a web address or run a command."
      action=${html`<button type="button" class="btn small" onClick=${() => setOpen('hook')}>Add</button>`}
    >
      ${hooks.length === 0
        ? html`<p class="pg-none">None yet. Most people do not need this.</p>`
        : html`<${SettingList}>
            ${hooks.map(
              (h) =>
                html`<${SettingRow}
                  key=${h.id}
                  title=${h.name}
                  text=${`${HOOK_EVENTS.find(([id]) => id === h.event)?.[1] ?? h.event} → ${h.target}`}
                >
                  <button type="button" class="btn small" disabled=${!!action.busy} onClick=${() => deleteHook(h)}>
                    Remove
                  </button>
                <//>`
            )}
          <//>`}
    <//>

    <${BackgroundDaemonsSection} cronRuns=${runs} jobNames=${jobNameById} />

    ${open === 'job' &&
    html`<${Sheet} title="New scheduled task" onClose=${() => setOpen('')}>
      <form class="stack" onSubmit=${createJob}>
        <div class="field">
          <label for="cron-prompt">What should the agent do?</label>
          <textarea
            id="cron-prompt"
            rows="3"
            placeholder="Run the tests and tell me what broke."
            value=${prompt}
            onInput=${(e) => setPrompt(e.currentTarget.value)}
            required
          />
        </div>
        <div class="field">
          <label for="cron-name">Name</label>
          <input
            id="cron-name"
            placeholder="Morning check"
            value=${name}
            onInput=${(e) => setName(e.currentTarget.value)}
            required
          />
        </div>
        <div class="pg-form-grid">
          <div class="field">
            <label for="cron-repeat">When</label>
            <select id="cron-repeat" value=${repeat} onChange=${(e) => setRepeat(e.currentTarget.value)}>
              <option value="workdays">Monday to Friday</option>
              <option value="daily">Every day</option>
              <option value="weekly">Once a week</option>
              <option value="hourly">Every hour</option>
              <option value="cron">Custom (cron)</option>
            </select>
          </div>
          ${['workdays', 'daily', 'weekly'].includes(repeat) &&
          html`<div class="field">
            <label for="cron-time">Time</label>
            <input id="cron-time" type="time" value=${time} onInput=${(e) => setTime(e.currentTarget.value)} required />
          </div>`}
          ${repeat === 'weekly' &&
          html`<div class="field">
            <label for="cron-day">Day</label>
            <select id="cron-day" value=${day} onChange=${(e) => setDay(e.currentTarget.value)}>
              ${DAYS.map((d, n) => html`<option key=${d} value=${String(n)}>${d}</option>`)}
            </select>
          </div>`}
          ${repeat === 'cron' &&
          html`<div class="field">
            <label for="cron-expr">Cron (5 fields)</label>
            <input
              id="cron-expr"
              class="mono"
              value=${schedule}
              onInput=${(e) => setSchedule(e.currentTarget.value)}
              required
            />
            <span class="hint">${describeCronInput(schedule)}</span>
          </div>`}
          <div class="field">
            <label for="cron-case">Project</label>
            <select id="cron-case" value=${caseName} onChange=${(e) => setCaseName(e.currentTarget.value)}>
              ${caseList.map((c, n) => html`<option key=${c.name} value=${n ? c.name : ''}>${c.name}</option>`)}
            </select>
          </div>
          <div class="field">
            <label for="cron-cli">Done by</label>
            <select id="cron-cli" value=${cli} onChange=${(e) => setCli(e.currentTarget.value)}>
              ${agentClis.length > 0
                ? agentClis.map(
                    (c) =>
                      html`<option key=${c.id} value=${c.id}>
                        ${c.label || c.id}${c.installed ? '' : ' (not installed)'}
                      </option>`
                  )
                : DEFAULT_CLIS.map(([id, label]) => html`<option key=${id} value=${id}>${label}</option>`)}
            </select>
          </div>
        </div>
        <${ActionStatus} action=${action} />
        <div class="pg-actions">
          <button class="btn primary" disabled=${!cases || !!action.busy}>${action.busy || 'Save task'}</button>
        </div>
      </form>
    <//>`}
    ${open === 'hook' &&
    html`<${Sheet} title="Tell another app" onClose=${() => setOpen('')}>
      <form class="stack" onSubmit=${addHook}>
        <div class="field">
          <label for="hk-event">When</label>
          <select id="hk-event" value=${hkEvent} onChange=${(e) => setHkEvent(e.currentTarget.value)}>
            ${HOOK_EVENTS.map(([id, text]) => html`<option key=${id} value=${id}>${text}</option>`)}
          </select>
        </div>
        <div class="field">
          <label for="hk-kind">Do this</label>
          <select id="hk-kind" value=${hkKind} onChange=${(e) => setHkKind(e.currentTarget.value)}>
            <option value="webhook">Call a web address</option>
            <option value="command">Run a command on this computer</option>
          </select>
        </div>
        <div class="field">
          <label for="hk-target">${hkKind === 'webhook' ? 'Web address' : 'Command'}</label>
          <input
            id="hk-target"
            class="mono"
            placeholder=${hkKind === 'webhook'
              ? 'https://example.com/hook'
              : 'echo "$CONCLAVEHUB_HOOK_EVENT" >> /tmp/hooks.log'}
            value=${hkTarget}
            onInput=${(e) => setHkTarget(e.currentTarget.value)}
            required
          />
        </div>
        <div class="field">
          <label for="hk-name">Name</label>
          <input
            id="hk-name"
            placeholder="Tell our build server"
            value=${hkName}
            onInput=${(e) => setHkName(e.currentTarget.value)}
            required
          />
        </div>
        <${ActionStatus} action=${action} />
        <div class="pg-actions">
          <button class="btn primary" disabled=${!!action.busy}>${action.busy || 'Add'}</button>
        </div>
      </form>
    <//>`}`;
}
