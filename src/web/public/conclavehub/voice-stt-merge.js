/**
 * Post-processing for fixed overlapping STT windows:
 * - deduplicates words already committed from the previous overlapping window
 * - holds back the trailing incomplete word while recording (`isFinal = false`)
 */

function normWord(word) {
  return String(word || '')
    .toLowerCase()
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
}

/**
 * @param {string[]} committedWords Tail of already-emitted words.
 * @param {string} windowText Raw transcription from the current overlapping audio window.
 * @param {boolean} isFinal True on Stop/final flush (emits trailing word too).
 * @returns {{ delta: string, committedWords: string[] }}
 */
export function mergeSttWindow(committedWords, windowText, isFinal = false) {
  const winWords = String(windowText || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (winWords.length === 0) {
    return { delta: '', committedWords };
  }

  let skipCount = 0;
  const tail = committedWords.slice(-12);
  const tailNorm = tail.map(normWord);
  const winNorm = winWords.map(normWord);

  // 1. Exact longest suffix(committed) == prefix(window)
  const maxK = Math.min(tailNorm.length, winNorm.length);
  for (let k = maxK; k >= 1; k--) {
    let allMatch = true;
    for (let i = 0; i < k; i++) {
      const a = tailNorm[tailNorm.length - k + i];
      const b = winNorm[i];
      if (!a || a !== b) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) {
      skipCount = k;
      break;
    }
  }

  // 2. Fallback anchor when Whisper shifts 1-2 words at the overlap boundary
  if (skipCount === 0 && tailNorm.length > 0 && winNorm.length >= 2) {
    for (let start = Math.max(0, tailNorm.length - 8); start < tailNorm.length; start++) {
      if (!tailNorm[start] || tailNorm[start] !== winNorm[0]) continue;
      let matched = 1;
      while (
        start + matched < tailNorm.length &&
        matched < winNorm.length &&
        tailNorm[start + matched] === winNorm[matched]
      ) {
        matched++;
      }
      if (matched >= 2) {
        skipCount = matched;
        break;
      }
    }
  }

  const newWords = winWords.slice(skipCount);
  if (newWords.length === 0) {
    return { delta: '', committedWords };
  }

  let emitWords = newWords;
  if (!isFinal) {
    const last = newWords[newWords.length - 1];
    const endsSentence = /[.!?]$/.test(last);
    if (!endsSentence && newWords.length >= 2) {
      emitWords = newWords.slice(0, -1);
    } else if (!endsSentence && newWords.length === 1 && normWord(last).length <= 2) {
      emitWords = [];
    }
  }

  if (emitWords.length === 0) {
    return { delta: '', committedWords };
  }

  return {
    delta: emitWords.join(' '),
    committedWords: [...committedWords, ...emitWords].slice(-24),
  };
}
