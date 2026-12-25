/**
 * @fileoverview The numbers on the menu: approvals, unread messages.
 */
import { taskNeedsAction } from '../action-dot.js';
import { useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api } from '../api.js';
import { reloadOn, subscribe } from '../events.js';

const EMPTY_BADGES = Object.freeze({});

/** One source for the desktop rail, mobile menu, and links to outstanding actions. */
export function useNavBadges(user, admin) {
  const [state, setState] = useState(null);
  useEffect(() => {
    if (!user || !admin) return;
    let live = true;
    const requests = new Map();
    const update = async (key, load) => {
      const request = Symbol();
      requests.set(key, request);
      const count = await load();
      if (!live || requests.get(key) !== request || count === undefined) return;
      setState((old) => {
        const previous = old?.user === user ? old.badges : EMPTY_BADGES;
        return previous[key] === count ? old : { user, badges: { ...previous, [key]: count } };
      });
    };
    const activity = () =>
      update('/activity', async () => {
        const [a, r] = await Promise.all([api('api/approvals'), api('api/me/reminders')]);
        if (a.ok && r.ok)
          return (
            (a.json.data.approvals ?? []).filter((item) => item.kind !== 'idle').length +
            r.json.data.filter((item) => item.due <= Date.now()).length
          );
      });
    const tasks = () =>
      update('/tasks', async () => {
        const r = await api('api/tasks');
        if (r.ok) return r.json.data.filter(taskNeedsAction).length;
      });
    const skills = () =>
      update('/skills', async () => {
        const r = await api('api/agents/skills/waiting-count');
        if (r.ok) return r.json.data;
      });
    const refresh = () => {
      void activity();
      void skills();
    };
    refresh();
    void tasks();
    const timer = setInterval(refresh, 10_000);
    const off = [
      subscribe('agent:task', tasks),
      subscribe('approval:pending', activity),
      subscribe('approval:resolved', activity),
    ];
    off.push(reloadOn(['data:workspaces'], tasks), reloadOn(['data:me', 'data:agents', 'agent:skillLearned'], refresh));
    window.addEventListener('conclavehub:skills-changed', skills);
    window.addEventListener('conclavehub:reminders-changed', activity);
    return () => {
      live = false;
      clearInterval(timer);
      off.forEach((fn) => fn());
      window.removeEventListener('conclavehub:skills-changed', skills);
      window.removeEventListener('conclavehub:reminders-changed', activity);
    };
  }, [user, admin]);
  return admin && state?.user === user ? state.badges : EMPTY_BADGES;
}

/** True when a workspace has a channel or DM with a message newer than this device's read mark. */
export function hasUnread(lastTs, marks) {
  return Object.entries(lastTs ?? {}).some(([ch, ts]) => ts > (marks[ch] ?? 0));
}
