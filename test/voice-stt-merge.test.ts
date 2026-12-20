import { describe, it, expect } from 'vitest';
import { mergeSttWindow } from '../src/web/public/conclavehub/voice-stt-merge.js';

describe('mergeSttWindow (overlapped STT post-processing)', () => {
  it('holds back trailing incomplete word while recording and deduplicates across overlap', () => {
    const w1 = mergeSttWindow([], 'halo saya mau makan na', false);
    expect(w1.delta).toBe('halo saya mau makan');
    expect(w1.committedWords).toEqual(['halo', 'saya', 'mau', 'makan']);

    const w2 = mergeSttWindow(w1.committedWords, 'mau makan nasi gor', false);
    expect(w2.delta).toBe('nasi');
    expect(w2.committedWords).toEqual(['halo', 'saya', 'mau', 'makan', 'nasi']);

    const w3 = mergeSttWindow(w2.committedWords, 'nasi goreng enak', true);
    expect(w3.delta).toBe('goreng enak');
  });

  it('handles punctuation-insensitive overlap and repeated full-window text', () => {
    const w1 = mergeSttWindow([], 'Hello, world', false);
    expect(w1.delta).toBe('Hello,');

    const w2 = mergeSttWindow(w1.committedWords, 'hello world today!', false);
    expect(w2.delta).toBe('world today!');

    const dup = mergeSttWindow(w2.committedWords, 'hello world today!', true);
    expect(dup.delta).toBe('');
  });
});
