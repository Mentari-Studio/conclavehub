/** Free OpenRouter models end in ":free": what an agent may be saved with, its session must accept too. */
import { describe, expect, it } from 'vitest';
import { QuickStartSchema } from '../src/web/schemas.js';

describe('a model name with a colon', () => {
  const start = (model: string) =>
    QuickStartSchema.safeParse({ caseName: 'x', mode: 'opencode', openCodeConfig: { model } }).success;
  it('starts a session; shell characters still do not', () => {
    expect(start('openrouter/nvidia/nemotron-3-ultra-550b-a55b:free')).toBe(true);
    expect(start('a/b;rm -rf')).toBe(false);
    expect(start('a/$(id)')).toBe(false);
  });
});
