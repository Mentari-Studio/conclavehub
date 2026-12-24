/**
 * @fileoverview First-run setup: the frame around the steps. Every step is its own file in this folder.
 */
import { html, useEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api } from '../api.js';
import { PageHead, actionRequest } from '../page-controls.js';
import { Msg, RoleStep } from './role-step.js';
import { AgentsStep } from './agents-step.js';
import { ModelsStep } from './models-step.js';
import { ComputersStep } from './computers-step.js';
import { TeamStep } from './team-step.js';
import { ProfileStep } from './profile-step.js';

/** A host keeps workspaces, agents and chat; a member only runs agent work for a host, so it skips those steps. */
export const STEPS = {
  host: [
    ['role', 'This computer'],
    ['agents', 'Harnesses (CLIs)'],
    ['models', 'Model Providers'],
    ['priority', 'Model priority'],
    ['computers', 'Computers'],
    ['team', 'First agents'],
    ['profile', 'Your profile'],
  ],
  member: [
    ['role', 'This computer'],
    ['agents', 'Harnesses (CLIs)'],
    ['profile', 'Your profile'],
  ],
};

const STEP_KEY = 'conclavehub-setup-step';

const ROLE_KEY = 'conclavehub-setup-role';

/** `PriorityStep` comes from settings/model-priority.js, which itself imports this file. */
export function Wizard({ me, onDone, PriorityStep }) {
  const stored = Number(localStorage.getItem(STEP_KEY));
  const [role, setRole_] = useState(localStorage.getItem(ROLE_KEY) === 'member' ? 'member' : 'host');
  const [member, setMember] = useState(null);
  const steps = STEPS[role];
  const [i, setI] = useState(Number.isInteger(stored) && stored >= 0 && stored < steps.length ? stored : 0);
  const [err, setErr] = useState('');
  // A step may take over Next (the team step creates its agents there): { label, run } → run() true = go on.
  const nextRun = useRef(null);
  const [nextLabel, setNextLabel] = useState(null);
  const [moving, setMoving] = useState(false);
  const onNext = (spec) => {
    nextRun.current = spec?.run ?? null;
    setNextLabel(spec?.label ?? null);
  };
  async function next() {
    if (nextRun.current) {
      setMoving(true);
      try {
        if (!(await nextRun.current())) return;
      } catch {
        setErr('Could not finish this step. Check the connection to ConclaveHub and try again.');
        return;
      } finally {
        setMoving(false);
      }
    }
    go(i + 1);
  }
  const loadMember = () =>
    api('api/member').then((r) => {
      if (!r.ok) return;
      setMember(r.json.data);
      if (r.json.data.configured) setRole('member');
    });
  useEffect(() => void loadMember(), []);
  function setRole(r) {
    localStorage.setItem(ROLE_KEY, r);
    setRole_(r);
    setI((prev) => {
      const clamped = Math.min(prev, STEPS[r].length - 1);
      localStorage.setItem(STEP_KEY, String(clamped));
      return clamped;
    });
  }
  const go = (n) => {
    localStorage.setItem(STEP_KEY, String(n));
    setI(n);
    setErr('');
    window.scrollTo(0, 0);
  };
  async function finish(profile) {
    await actionRequest(
      'api/conclavehub/setup-done',
      { method: 'POST', body: {} },
      'Select Save and finish setup to try again.'
    );
    localStorage.removeItem(STEP_KEY);
    localStorage.removeItem(ROLE_KEY);
    onDone(profile);
  }
  async function quickSkip() {
    setMoving(true);
    setErr('');
    try {
      await finish(null);
    } catch (e) {
      setErr(e?.message || 'Could not finish setup.');
    } finally {
      setMoving(false);
    }
  }
  const stepIndex = Math.min(i, steps.length - 1);
  const [key, title] = steps[stepIndex];
  const canSkip = !!nextLabel || key === 'agents' || ['models', 'priority', 'computers'].includes(key);
  // A member must have joined before it goes on: its other steps assume a host to work for.
  const blocked = key === 'role' && role === 'member' && !member?.configured;
  const body = {
    role: html`<${RoleStep} role=${role} setRole=${setRole} member=${member} onJoined=${loadMember} />`,
    agents: html`<${AgentsStep} inWizard=${true} />`,
    models: html`<${ModelsStep} inWizard=${true} />`,
    priority: html`<${PriorityStep} onNext=${onNext} />`,
    computers: html`<${ComputersStep} inWizard=${true} />`,
    team: html`<${TeamStep} onNext=${onNext} />`,
    profile: html`<${ProfileStep} me=${me} onSaved=${finish} saveLabel="Save and finish setup" firstTime />`,
  }[key];

  return html`<main class=${key === 'models' || key === 'priority' ? 'page wizard wizard-models' : 'page wizard'}>
    <nav aria-label="Setup steps">
      <ol class="steps">
        ${steps.map(
          ([k, t], n) =>
            html`<li
              key=${k}
              class=${n === stepIndex ? 'now' : n < stepIndex ? 'done' : ''}
              aria-current=${n === stepIndex ? 'step' : undefined}
            >
              <button
                type="button"
                disabled=${moving || (blocked && n > stepIndex) || (n > stepIndex + 1 && !canSkip)}
                onClick=${() => go(n)}
              >
                <span class="num">${n < stepIndex ? '✓' : n + 1}</span><span class="label">${t}</span>
              </button>
            </li>`
        )}
      </ol>
    </nav>
    <section aria-labelledby="wz-h" class="stack wz-body">
      <${PageHead} id="wz-h" title=${title} />
      ${body}
      <${Msg} err=${err} />
      <div class="wz-foot">
        ${stepIndex > 0 &&
        html`<button type="button" class="btn" disabled=${moving} onClick=${() => go(stepIndex - 1)}>Back</button>`}
        ${role !== 'member' &&
        stepIndex < steps.length - 1 &&
        html`<button type="button" class="btn ghost" disabled=${moving} onClick=${quickSkip}>Skip setup</button>`}
        <span class="spacer"></span>
        ${stepIndex < steps.length - 1 &&
        canSkip &&
        html`<button type="button" class="btn ghost" disabled=${moving || blocked} onClick=${() => go(stepIndex + 1)}>
          Skip
        </button>`}
        ${stepIndex < steps.length - 1 &&
        html`<button type="button" class="btn primary" disabled=${blocked || moving} onClick=${next}>
          ${moving ? 'Working…' : nextLabel || 'Next'}
        </button>`}
      </div>
    </section>
  </main>`;
}
