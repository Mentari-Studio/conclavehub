import { describe, it, expect } from 'vitest';
import { createLocalAgreementState, stepLocalAgreement } from '../src/web/public/conclavehub/voice-stt-merge.js';

describe('LocalAgreement-2 streaming STT stabilizer', () => {
  it('ignores low-probability periods and flushes immediately on high-confidence period', () => {
    const state = createLocalAgreementState();

    // Low-probability trailing period (0.45) from a partial buffer does NOT prematurely cut context
    const s1 = stepLocalAgreement(
      state,
      {
        text: 'And so my fellow.',
        words: [
          { word: 'And', start: 0.1, end: 0.3, probability: 0.9 },
          { word: 'so', start: 0.3, end: 0.5, probability: 0.9 },
          { word: 'my', start: 0.5, end: 0.7, probability: 0.9 },
          { word: 'fellow.', start: 0.7, end: 1.0, probability: 0.45 },
        ],
      },
      1.2,
      false
    );
    expect(s1.confirmedDelta).toBe('');
    expect(s1.trimSec).toBe(0);

    // High-confidence period (0.92) immediately locks and resets prompt as a fresh context
    const s2 = stepLocalAgreement(
      state,
      {
        text: 'And so, my fellow Americans.',
        words: [
          { word: 'And', start: 0.1, end: 0.3, probability: 0.95 },
          { word: 'so,', start: 0.3, end: 0.6, probability: 0.9 },
          { word: 'my', start: 0.6, end: 0.9, probability: 0.95 },
          { word: 'fellow', start: 0.9, end: 1.2, probability: 0.96 },
          { word: 'Americans.', start: 1.2, end: 1.8, probability: 0.92 },
        ],
      },
      2.5,
      false
    );
    expect(s2.confirmedDelta).toBe('And so, my fellow Americans.');
    expect(s2.trimSec).toBe(1.8);
    expect(s2.prompt).toBe('');
    expect(state.confirmedBeforeAnchor).toEqual(['And', 'so,', 'my', 'fellow', 'Americans.']);

    const s3 = stepLocalAgreement(state, { text: 'Ask not what your country can do' }, 2.0, true);
    expect(s3.fullText).toBe('And so, my fellow Americans. Ask not what your country can do');
  });

  it('strips repetition hallucinations while locking on punctuation', () => {
    const state = createLocalAgreementState();
    const s = stepLocalAgreement(
      state,
      {
        text: 'Kita lagi coba. gạn gạn gạn gạn',
        words: [
          { word: 'Kita', start: 0.1, end: 0.4 },
          { word: 'lagi', start: 0.4, end: 0.7 },
          { word: 'coba.', start: 0.7, end: 1.1 },
          { word: 'gạn', start: 1.2, end: 1.3 },
          { word: 'gạn', start: 1.3, end: 1.4 },
          { word: 'gạn', start: 1.4, end: 1.5 },
          { word: 'gạn', start: 1.5, end: 1.6 },
        ],
      },
      2.0,
      false
    );
    expect(s.confirmedDelta).toBe('Kita lagi coba.');
    expect(s.trimSec).toBe(1.1);
    expect(s.prompt).toBe('');
    expect(s.fullText).toBe('Kita lagi coba. gạn gạn');
  });
});
