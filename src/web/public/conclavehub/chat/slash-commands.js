/**
 * @fileoverview The `/` commands typed in a composer.
 */
import { api } from '../api.js';
import { enc } from './shared.js';
import { uiConfirm } from '../modal.js';

/** Returns a response when the text was a command (nothing is posted), else null. */
export async function runSlashCommand({
  text,
  agents,
  setEphemeral,
  channel,
  slashList,
  commands,
  base,
  setQuery,
  setSide,
  setResults,
  ws,
  openMeeting,
}) {
  const m = text.match(/^\/([\w-]+)\s*([\s\S]*)$/);
  if (!m) return null;
  const [, cmd, rest] = m;
  const agentArg = () => {
    const a = rest.match(/^@?([\w-]+)\s+([\s\S]+)$/);
    if (!a) return null;
    const ag = [...agents.values()].find(
      (x) => x.id === a[1].toLowerCase() || x.name.toLowerCase() === a[1].toLowerCase()
    );
    return ag ? [ag, a[2].trim()] : null;
  };
  const done = (t) => {
    const ts = Date.now();
    const author = { kind: 'system', id: 'conclavehub', name: 'ConclaveHub' };
    setEphemeral((e) => [...e, { id: 'eph-' + ts, ts, channel, author, text: t, ephemeral: true }]);
    return { ok: true };
  };
  if (cmd === 'help') return done(slashList.map(([k, v]) => `**${k}** ${v}`).join('\n'));
  if (cmd === 'meeting') {
    if (openMeeting) {
      openMeeting(rest.trim());
      return { ok: true };
    }
    return done('Meetings can be started from a workspace channel.');
  }
  if (commands.some((c) => c.trigger === cmd.toLowerCase())) {
    const r = await api(`${base}/commands/run`, {
      method: 'POST',
      body: { command: cmd, text: rest, channel },
    });
    if (!r.ok) return r;
    const out = r.json.data;
    return out.inChannel || !out.text ? { ok: true } : done(`**${out.name}**: ${out.text}`);
  }
  if (cmd === 'search') {
    setQuery(rest);
    setSide({ kind: 'search', q: rest });
    setResults(null);
    const r = await api(`${base}/search?q=${enc(rest)}`);
    setResults(r.ok ? r.json.data : []);
    return { ok: true };
  }
  if (cmd === 'stop') {
    if (!(await uiConfirm('Emergency stop: stop every agent now?'))) return { ok: true };
    const r = await api('api/agents/estop', { method: 'POST', body: { on: true, reason: 'chat /stop' } });
    return r.ok ? done('Every agent is stopped. Resume from the STOP button.') : r;
  }
  if (cmd === 'goal' || cmd === 'learn') {
    const a = agentArg();
    if (!a) return done(`Write /${cmd} @agent and then the text.`);
    const r =
      cmd === 'goal'
        ? await api(`api/agents/${enc(a[0].id)}/sessions`, {
            method: 'POST',
            body: { caseName: ws.caseName, goal: a[1] },
          })
        : await api(`api/agents/${enc(a[0].id)}/learn`, { method: 'POST', body: { text: a[1] } });
    return r.ok ? done(cmd === 'goal' ? `${a[0].name} got the goal.` : `${a[0].name} is learning it.`) : r;
  }
  return done(`Unknown command /${cmd}. Type /help.`);
}
