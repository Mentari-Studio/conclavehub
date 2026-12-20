/**
 * LocalAgreement-2 streaming STT stabilizer for overlapping Whisper windows.
 * Proven against Systran/faster-whisper-small (int8, 2 CPU threads):
 * - Confirms only words agreed upon by 2 consecutive overlapping hypotheses
 * - Returns newly confirmed delta + live tentative tail
 * - Trims confirmed audio prefix when buffer exceeds maxSec using word timestamps
 */

function normWord(word) {
  return String(word || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

function lcpLen(a, b) {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n) {
    const na = normWord(a[i]);
    const nb = normWord(b[i]);
    if (!na || na !== nb) break;
    i++;
  }
  return i;
}

export function createLocalAgreementState() {
  return {
    confirmedBeforeAnchor: [],
    confirmedInBuf: 0,
    prevWords: [],
  };
}

/**
 * @param {ReturnType<typeof createLocalAgreementState>} state
 * @param {{ text?: string, words?: Array<{ word: string, start: number, end: number }> }} result
 * @param {number} bufSec Duration of the audio buffer sent in seconds
 * @param {boolean} isFinal True on Stop/final flush
 * @param {number} maxBufSec Buffer trim threshold in seconds
 * @returns {{ confirmedDelta: string, tentative: string, trimSec: number, prompt: string }}
 */
export function stepLocalAgreement(state, result, bufSec, isFinal = false, maxBufSec = 6.0) {
  const wordsMeta = Array.isArray(result?.words) && result.words.length > 0 ? result.words : null;
  const currWords = wordsMeta
    ? wordsMeta.map((w) => String(w.word || '').trim()).filter(Boolean)
    : String(result?.text || '')
        .trim()
        .split(/\s+/)
        .filter(Boolean);

  if (isFinal) {
    const newlyConfirmed = currWords.slice(state.confirmedInBuf);
    state.confirmedBeforeAnchor.push(...currWords);
    state.confirmedInBuf = 0;
    state.prevWords = [];
    return {
      confirmedDelta: newlyConfirmed.join(' '),
      tentative: '',
      fullText: state.confirmedBeforeAnchor.join(' '),
      trimSec: bufSec,
      prompt: state.confirmedBeforeAnchor.slice(-30).join(' '),
    };
  }

  const agree = lcpLen(state.prevWords, currWords);
  let newlyConfirmed = [];
  if (agree > state.confirmedInBuf) {
    newlyConfirmed = currWords.slice(state.confirmedInBuf, agree);
    state.confirmedInBuf = agree;
  }

  const tentativeWords = currWords.slice(state.confirmedInBuf);
  const fullText = [...state.confirmedBeforeAnchor, ...currWords].join(' ');
  state.prevWords = currWords;

  let trimSec = 0;
  if (bufSec >= maxBufSec && state.confirmedInBuf > 0) {
    const cutIdx = Math.min(state.confirmedInBuf, currWords.length) - 1;
    let candidate = 0;
    if (wordsMeta && cutIdx >= 0 && wordsMeta[cutIdx] && Number.isFinite(wordsMeta[cutIdx].end)) {
      candidate = Number(wordsMeta[cutIdx].end);
    } else if (currWords.length > 0) {
      candidate = (bufSec * (cutIdx + 1)) / currWords.length - 0.3;
    }
    if (candidate > 0.5) {
      trimSec = candidate;
      state.confirmedBeforeAnchor.push(...currWords.slice(0, state.confirmedInBuf));
      state.prevWords = currWords.slice(state.confirmedInBuf);
      state.confirmedInBuf = 0;
    }
  }

  return {
    confirmedDelta: newlyConfirmed.join(' '),
    tentative: tentativeWords.join(' '),
    fullText,
    trimSec,
    prompt: state.confirmedBeforeAnchor.slice(-30).join(' '),
  };
}
