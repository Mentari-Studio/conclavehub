import { describe, expect, it } from 'vitest';
// @ts-expect-error plain browser module without types
import { TRAITS, hasTrait, withTrait } from '../src/web/public/conclavehub/personality.js';

const [a, b] = TRAITS.map((t: string[]) => t[2]);
const own = 'I build server code.\n\n**Voice:** concrete.';

describe('personality habits', () => {
  it('turns on and off without touching the text the person wrote', () => {
    const one = withTrait(own, a, true);
    const two = withTrait(one, b, true);
    expect(two.startsWith(own)).toBe(true);
    expect([hasTrait(two, a), hasTrait(two, b)]).toEqual([true, true]);
    expect(two.match(/\*\*Habits\*\*/g)).toHaveLength(1);
    expect(withTrait(withTrait(two, a, false), b, false)).toBe(own);
  });
  it('works on an empty text and is a no-op when nothing changes', () => {
    expect(withTrait('', a, true)).toBe(`**Habits**\n- ${a}`);
    expect(withTrait(withTrait('', a, true), a, false)).toBe('');
    expect(withTrait(own, a, false)).toBe(own);
  });
  it('keeps other lines the person added under the heading', () => {
    const text = `**Habits**\n- ${a}\n- My own rule`;
    expect(withTrait(text, a, false)).toBe('**Habits**\n- My own rule');
  });
});
