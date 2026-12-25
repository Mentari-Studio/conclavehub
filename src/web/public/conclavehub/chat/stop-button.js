/**
 * @fileoverview Stops the agents that work in this channel.
 */
import { html, useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api } from '../api.js';
import { reloadOn } from '../events.js';

/**
 * The emergency stop at the bottom of the workspace bar: one click stops every agent (respawn loops pause,
 * reviews end, no new agent sessions); while on, the same button resumes them.
 */
export function StopButton() {
  const [on, setOn] = useState(null); // null = unknown or not allowed (no admin): no button
  const [busy, setBusy] = useState(false);
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    const load = () => api('api/agents/estop').then((r) => r.ok && setOn(!!r.json.data.active));
    void load();
    return reloadOn(['data:agents'], load);
  }, []);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(t);
  }, [armed]);
  if (on === null) return null;
  const toggle = async () => {
    if (!on && !armed) return setArmed(true);
    setArmed(false);
    setBusy(true);
    const r = await api('api/agents/estop', { method: 'POST', body: { on: !on } });
    setBusy(false);
    if (r.ok) setOn(!!r.json.data.active);
  };
  // Same look as the rail's other entries (icon over a short label); red only while armed or stopped.
  return html`<button
    type="button"
    class=${'team-nav-item team-stop' + (on ? ' on' : armed ? ' armed' : '')}
    disabled=${busy}
    aria-pressed=${on}
    onClick=${toggle}
    title=${on
      ? 'Agents are stopped. Click to let them run again.'
      : armed
        ? 'Click again to stop every agent now'
        : 'Emergency stop: stop every agent'}
  >
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d=${on ? 'M8 5.5v13l10.5-6.5z' : 'M8.3 3h7.4L21 8.3v7.4L15.7 21H8.3L3 15.7V8.3zM9.5 9.5v5M14.5 9.5v5'} />
    </svg>
    <span class="team-nav-label">${on ? 'Resume' : armed ? 'Confirm?' : 'Stop'}</span>
  </button>`;
}
