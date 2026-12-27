import { describe, expect, it, vi } from 'vitest';
import { createChoiceChecker } from '../src/web/choice-check.js';

const setup = (screen: (question: string) => string, holder?: string) => {
  let asked = '';
  const d = {
    resolve: async (c: { cli: string }) => c,
    holder: () => holder,
    open: vi.fn(async () => 's1'),
    send: async (_id: string, text: string) => void (asked = text),
    screen: () => `> ${asked}\n${screen(asked)}`,
    exited: () => false,
    stop: vi.fn(async () => {}),
    bench: vi.fn(async () => {}),
    unbench: vi.fn(async () => {}),
    sleep: async () => {},
  };
  return { d, checker: createChoiceChecker(d) };
};
const sum = (q: string) => String((q.match(/\d+/g) ?? []).reduce((n, x) => n + Number(x), 0));
const choice = { cli: 'opencode', endpoint: 'nvidia', model: 'nemotron' };

describe('choice check', () => {
  it('an answer passes, lifts the rest period, and is not asked again soon', async () => {
    const { d, checker } = setup(sum);
    expect(await checker.check(choice)).toMatchObject({ state: 'ok', cli: 'opencode' });
    expect(d.unbench).toHaveBeenCalledWith(['nvidia', 'nvidia#nemotron']);
    await checker.checkAll([choice]);
    expect(d.open).toHaveBeenCalledTimes(1);
    expect(d.stop).toHaveBeenCalledWith('s1');
  });

  it('a refused login fails, rests that model, and says why', async () => {
    const { d, checker } = setup(() => 'User not found.');
    const r = await checker.check(choice);
    expect(r).toMatchObject({ state: 'failed', reason: expect.stringContaining('login refused') });
    expect(d.bench).toHaveBeenCalledWith('nvidia#nemotron', expect.any(Number), expect.any(String));
    expect(d.stop).toHaveBeenCalled();
    // Waiting does not mend a login: the user is told, once.
    expect(await checker.checkAll([choice])).toEqual([
      expect.stringMatching(/^nvidia · nemotron needs a new login or key: /),
    ]);
    expect(await checker.checkAll([choice])).toEqual([]);
  });

  it('no answer without a known cause fails but rests nothing', async () => {
    const { d, checker } = setup(() => 'thinking');
    expect(await checker.check(choice)).toMatchObject({ state: 'failed' });
    expect(d.bench).not.toHaveBeenCalled();
  });

  it('a provider an agent is using is left alone', async () => {
    const { d, checker } = setup(sum, 'Lena');
    expect(await checker.check(choice)).toMatchObject({ state: 'in-use', reason: expect.stringContaining('Lena') });
    expect(d.open).not.toHaveBeenCalled();
  });
});
