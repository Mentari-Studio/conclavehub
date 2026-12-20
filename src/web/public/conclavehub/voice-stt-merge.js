/**
 * LocalAgreement-2 streaming STT stabilizer for overlapping Whisper windows.
 * - Immediately flushes & locks a new session context when punctuation (. , ! ?) appears
 * - Otherwise confirms words agreed upon by 2 consecutive hypotheses
 * - Drops Whisper repetition hallucination loops (same word 3+ times in a row)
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

/** Drop Whisper repetition loops both within a response and across previous committed words. */
function stripRepetitionLoop(items, getWord, prevCommitted = []) {
  const out = [];
  let lastNorm = prevCommitted.length > 0 ? normWord(prevCommitted[prevCommitted.length - 1]) : '';
  let streak =
    prevCommitted.length >= 2 && lastNorm && normWord(prevCommitted[prevCommitted.length - 2]) === lastNorm ? 2 : 1;
  for (const item of items) {
    const n = normWord(getWord(item));
    if (n && n === lastNorm) {
      streak++;
      if (streak >= 3) break;
    } else {
      lastNorm = n;
      streak = 1;
    }
    out.push(item);
  }
  return out;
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
 * @returns {{ confirmedDelta: string, tentative: string, fullText: string, trimSec: number, prompt: string }}
 */
export function stepLocalAgreement(state, result, bufSec, isFinal = false, maxBufSec = 10.0) {
  const rawWordsMeta = Array.isArray(result?.words) && result.words.length > 0 ? result.words : null;
  const wordsMeta = rawWordsMeta ? stripRepetitionLoop(rawWordsMeta, (w) => w.word, state.confirmedBeforeAnchor) : null;
  const rawCurrWords = wordsMeta
    ? wordsMeta.map((w) => String(w.word || '').trim()).filter(Boolean)
    : String(result?.text || '')
        .trim()
        .split(/\s+/)
        .filter(Boolean);
  const currWords = wordsMeta ? rawCurrWords : stripRepetitionLoop(rawCurrWords, (w) => w, state.confirmedBeforeAnchor);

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
      prompt: '',
    };
  }

  // Immediate context flush on high-confidence sentence punctuation (. ! ?)
  let punctIdx = -1;
  for (let i = currWords.length - 1; i >= 0; i--) {
    if (/[.!?]$/.test(currWords[i])) {
      const prob = wordsMeta && typeof wordsMeta[i]?.probability === 'number' ? wordsMeta[i].probability : 1;
      if (prob >= 0.88) {
        punctIdx = i;
        break;
      }
    }
  }

  if (punctIdx >= 0) {
    const lockedSlice = currWords.slice(0, punctIdx + 1);
    const newlyConfirmed = lockedSlice.slice(state.confirmedInBuf);
    const fullText = [...state.confirmedBeforeAnchor, ...currWords].join(' ');
    let trimSec = 0;
    if (wordsMeta && wordsMeta[punctIdx] && Number.isFinite(wordsMeta[punctIdx].end)) {
      trimSec = Number(wordsMeta[punctIdx].end);
    } else if (currWords.length > 0) {
      trimSec = Math.max(0.25, (bufSec * (punctIdx + 1)) / currWords.length - 0.1);
    }
    state.confirmedBeforeAnchor.push(...lockedSlice);
    state.prevWords = currWords.slice(punctIdx + 1);
    state.confirmedInBuf = 0;
    return {
      confirmedDelta: newlyConfirmed.join(' '),
      tentative: state.prevWords.join(' '),
      fullText,
      trimSec,
      prompt: '',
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
  if (bufSec >= maxBufSec && currWords.length > 0) {
    const commitCount = state.confirmedInBuf > 0 ? state.confirmedInBuf : Math.max(1, Math.floor(currWords.length / 2));
    const cutIdx = Math.min(commitCount, currWords.length) - 1;
    let candidate = 0;
    if (wordsMeta && cutIdx >= 0 && wordsMeta[cutIdx] && Number.isFinite(wordsMeta[cutIdx].end)) {
      candidate = Number(wordsMeta[cutIdx].end);
    } else {
      candidate = (bufSec * (cutIdx + 1)) / currWords.length - 0.25;
    }
    if (candidate > 0.35) {
      trimSec = candidate;
      const forced = currWords.slice(state.confirmedInBuf, commitCount);
      if (forced.length > 0) {
        newlyConfirmed.push(...forced);
      }
      state.confirmedBeforeAnchor.push(...currWords.slice(0, commitCount));
      state.prevWords = currWords.slice(commitCount);
      state.confirmedInBuf = 0;
    }
  }

  return {
    confirmedDelta: newlyConfirmed.join(' '),
    tentative: tentativeWords.join(' '),
    fullText,
    trimSec,
    prompt: state.confirmedBeforeAnchor.slice(-25).join(' '),
  };
}
