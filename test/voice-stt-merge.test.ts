import { describe, it, expect } from 'vitest';
import { createLocalAgreementState, stepLocalAgreement } from '../src/web/public/conclavehub/voice-stt-merge.js';

describe('LocalAgreement-2 streaming STT stabilizer', () => {
  it('commits agreed words incrementally, trims buffer, and flushes final tail without duplicates', () => {
    const state = createLocalAgreementState();
    const committed: string[] = [];

    const s1 = stepLocalAgreement(state, { text: 'And so my fellow -' }, 2.0, false);
    expect(s1.confirmedDelta).toBe('');
    expect(s1.tentative).toBe('And so my fellow -');

    const s2 = stepLocalAgreement(state, { text: 'And so, my fellow Americans.' }, 5.0, false);
    expect(s2.confirmedDelta).toBe('And so, my fellow');
    expect(s2.tentative).toBe('Americans.');
    committed.push(s2.confirmedDelta);

    const s3 = stepLocalAgreement(
      state,
      {
        text: 'And so, my fellow Americans, ask not what your country can do for you.',
        words: [
          { word: 'And', start: 0.1, end: 0.4 },
          { word: 'so,', start: 0.4, end: 0.7 },
          { word: 'my', start: 0.7, end: 1.0 },
          { word: 'fellow', start: 1.0, end: 1.4 },
          { word: 'Americans,', start: 1.4, end: 2.2 },
          { word: 'ask', start: 3.1, end: 3.5 },
          { word: 'not', start: 3.5, end: 3.9 },
          { word: 'what', start: 4.0, end: 4.3 },
          { word: 'your', start: 4.3, end: 4.6 },
          { word: 'country', start: 4.6, end: 5.0 },
          { word: 'can', start: 5.0, end: 5.2 },
          { word: 'do', start: 5.2, end: 5.4 },
          { word: 'for', start: 5.4, end: 5.6 },
          { word: 'you.', start: 5.6, end: 6.0 },
        ],
      },
      7.9,
      false
    );
    expect(s3.confirmedDelta).toBe('Americans,');
    expect(s3.trimSec).toBe(2.2);
    expect(s3.prompt).toBe('And so, my fellow Americans,');
    committed.push(s3.confirmedDelta);

    const s4 = stepLocalAgreement(
      state,
      { text: 'ask not what your country can do for you. Ask what you can do for your country.' },
      6.8,
      true
    );
    expect(s4.confirmedDelta).toBe('ask not what your country can do for you. Ask what you can do for your country.');
    committed.push(s4.confirmedDelta);

    expect(committed.join(' ')).toBe(
      'And so, my fellow Americans, ask not what your country can do for you. Ask what you can do for your country.'
    );
  });

  it('cuts a new context on sentence punctuation and strips repetition hallucinations', () => {
    const state = createLocalAgreementState();
    stepLocalAgreement(state, { text: 'Kita lagi coba.' }, 1.5, false);
    const s2 = stepLocalAgreement(
      state,
      {
        text: 'Kita lagi coba. gạn gạn gạn gạn gạn gạn',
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
    expect(s2.confirmedDelta).toBe('Kita lagi coba.');
    expect(s2.trimSec).toBe(1.1);
    expect(s2.prompt).toBe('');
    expect(s2.fullText).toBe('Kita lagi coba. gạn gạn');
  });
});
