import { describe, it, expect } from 'vitest';
import { createLocalAgreementState, stepLocalAgreement } from '../src/web/public/conclavehub/voice/stt-merge.js';

describe('LocalAgreement-2 streaming STT stabilizer', () => {
  it('keeps context open across punctuation and confirms agreed prefixes until final flush', () => {
    const state = createLocalAgreementState();

    // Even high-confidence periods do NOT prematurely cut or reset context
    const s1 = stepLocalAgreement(
      state,
      {
        text: 'And so my fellow.',
        words: [
          { word: 'And', start: 0.1, end: 0.3, probability: 0.9 },
          { word: 'so', start: 0.3, end: 0.5, probability: 0.9 },
          { word: 'my', start: 0.5, end: 0.7, probability: 0.9 },
          { word: 'fellow.', start: 0.7, end: 1.0, probability: 0.95 },
        ],
      },
      1.2,
      false
    );
    expect(s1.confirmedDelta).toBe('');
    expect(s1.trimSec).toBe(0);
    expect(state.confirmedBeforeAnchor).toEqual([]);

    // Next hypothesis agrees on prefix while keeping the same rolling context
    const s2 = stepLocalAgreement(
      state,
      {
        text: 'And so, my fellow Americans.',
        words: [
          { word: 'And', start: 0.1, end: 0.3, probability: 0.95 },
          { word: 'so,', start: 0.3, end: 0.6, probability: 0.9 },
          { word: 'my', start: 0.6, end: 0.9, probability: 0.95 },
          { word: 'fellow', start: 0.9, end: 1.2, probability: 0.96 },
          { word: 'Americans.', start: 1.2, end: 1.8, probability: 0.98 },
        ],
      },
      2.5,
      false
    );
    expect(s2.confirmedDelta).toBe('And so, my fellow');
    expect(s2.trimSec).toBe(0);
    expect(state.confirmedBeforeAnchor).toEqual([]);

    const s3 = stepLocalAgreement(
      state,
      { text: 'And so, my fellow Americans. Ask not what your country can do' },
      4.0,
      true
    );
    expect(s3.fullText).toBe('And so, my fellow Americans. Ask not what your country can do');
  });

  it('strips repetition hallucinations without prematurely resetting context', () => {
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
    expect(s.trimSec).toBe(0);
    expect(s.fullText).toBe('Kita lagi coba. gạn gạn');
  });

  it('trims only when buffer hits maxBufSec while preserving prompt context', () => {
    const state = createLocalAgreementState();
    const words = [
      { word: 'Satu', start: 0.1, end: 0.5 },
      { word: 'dua', start: 0.5, end: 1.0 },
      { word: 'tiga', start: 1.0, end: 1.5 },
      { word: 'empat', start: 1.5, end: 2.0 },
    ];
    stepLocalAgreement(state, { text: 'Satu dua tiga empat', words }, 5.0, false, 10.0);
    const trimmed = stepLocalAgreement(
      state,
      { text: 'Satu dua tiga empat lima', words: [...words, { word: 'lima', start: 2.0, end: 2.5 }] },
      10.0,
      false,
      10.0
    );
    expect(trimmed.trimSec).toBe(2.0);
    expect(trimmed.prompt).toBe('Satu dua tiga empat');
    expect(state.confirmedBeforeAnchor).toEqual(['Satu', 'dua', 'tiga', 'empat']);

    // When all words in buffer are already confirmed at maxBufSec, keep trailing word as overlap
    const state2 = createLocalAgreementState();
    stepLocalAgreement(state2, { text: 'Satu dua tiga', words: words.slice(0, 3) }, 5.0, false, 10.0);
    const trimmed2 = stepLocalAgreement(state2, { text: 'Satu dua tiga', words: words.slice(0, 3) }, 10.0, false, 10.0);
    expect(trimmed2.trimSec).toBe(1.0);
    expect(state2.confirmedBeforeAnchor).toEqual(['Satu', 'dua']);
    expect(state2.prevWords).toEqual(['tiga']);
  });
});
