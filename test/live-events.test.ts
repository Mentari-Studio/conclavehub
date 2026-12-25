/** Pages follow the server without a refresh: which writes announce a change, and what a page does with it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { changedArea } from '../src/web/server/core-plugins.js';

describe('changedArea', () => {
  it('announces lists, never chat or reads of a route that has its own event', () => {
    expect(changedArea('/api/workspaces')).toBe('workspaces');
    expect(changedArea('/api/agents/:id')).toBe('agents');
    expect(changedArea('/api/workspaces/:id/channels')).toBe('workspaces');
    expect(changedArea('/api/agents/:id/skills/:name/state')).toBe('agents');
    expect(changedArea('/api/cases/:name/rename')).toBe('cases');
    expect(changedArea('/api/cases/link')).toBe('cases');
    expect(changedArea('/api/agents/usage/refresh')).toBeUndefined();
    expect(changedArea('/api/settings')).toBe('settings');
    expect(changedArea('/api/me/reminders')).toBe('me');
    expect(changedArea('/api/me/drafts')).toBeUndefined();
    expect(changedArea('/api/agents/self/post')).toBeUndefined();
    expect(changedArea('/api/workspaces/:id/channels/:ch/messages')).toBeUndefined();
    expect(changedArea('/api/sessions/:id/input')).toBeUndefined();
    expect(changedArea(undefined)).toBeUndefined();
  });
});

class FakeStream {
  static OPEN = 1;
  static all: FakeStream[] = [];
  readyState = 1;
  on = new Map<string, (e: { data: string }) => void>();
  onopen = () => {};
  onerror = () => {};
  constructor(readonly url: string) {
    FakeStream.all.push(this);
  }
  addEventListener(name: string, fn: (e: { data: string }) => void) {
    this.on.set(name, fn);
  }
  close() {}
  emit(name: string) {
    this.on.get(name)?.({ data: '{}' });
  }
}

describe('reloadOn', () => {
  const doc = Object.assign(new EventTarget(), { hidden: false, visibilityState: 'visible' });
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
    FakeStream.all = [];
    doc.hidden = false;
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('EventSource', FakeStream);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function start() {
    const { connectEvents, reloadOn } = await import('../src/web/public/conclavehub/events.js');
    const load = vi.fn();
    const off = reloadOn(['agent:task'], load);
    connectEvents(() => {});
    FakeStream.all[0].onopen();
    return { load, off, stream: FakeStream.all[0] };
  }

  it('asks for no terminal output, and loads once for a burst of events', async () => {
    const { load, off, stream } = await start();
    expect(stream.url).toContain('sessions=none');
    vi.advanceTimersByTime(2000);
    expect(load).not.toHaveBeenCalled(); // the first connection missed nothing
    for (let i = 0; i < 5; i++) stream.emit('agent:task');
    vi.advanceTimersByTime(1000);
    expect(load).toHaveBeenCalledTimes(1);
    off();
    stream.emit('agent:task');
    vi.advanceTimersByTime(2000);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('loads again after dropped events and after a reconnect', async () => {
    const { load, stream } = await start();
    stream.emit('session:needsRefresh');
    vi.advanceTimersByTime(1000);
    expect(load).toHaveBeenCalledTimes(1);
    stream.onerror();
    vi.advanceTimersByTime(2000);
    FakeStream.all[1].onopen();
    vi.advanceTimersByTime(1000);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('a write announces itself to the pages that show that part, whatever the page', async () => {
    await start();
    const { liveEvents, reloadOn } = await import('../src/web/public/conclavehub/events.js');
    const settings = vi.fn();
    reloadOn(liveEvents('api/settings'), settings);
    const say = (area: string) => FakeStream.all[0].on.get('data:changed')?.({ data: JSON.stringify({ area }) });
    say('agents');
    vi.advanceTimersByTime(1000);
    expect(settings).not.toHaveBeenCalled();
    say('settings');
    vi.advanceTimersByTime(1000);
    expect(settings).toHaveBeenCalledTimes(1);
  });

  it('opens a new stream when the old one went silent without an error', async () => {
    const { load, stream } = await start();
    stream.emit('sse:heartbeat');
    vi.advanceTimersByTime(35_000);
    expect(FakeStream.all).toHaveLength(1);
    vi.advanceTimersByTime(15_000);
    expect(FakeStream.all).toHaveLength(2);
    FakeStream.all[1].onopen();
    vi.advanceTimersByTime(1000);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('a hidden page loads when it is looked at', async () => {
    const { load, stream } = await start();
    doc.hidden = true;
    stream.emit('agent:task');
    vi.advanceTimersByTime(5000);
    expect(load).not.toHaveBeenCalled();
    doc.hidden = false;
    doc.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(1000);
    expect(load).toHaveBeenCalledTimes(1);
  });
});
