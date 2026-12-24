/**
 * @fileoverview Talk mode: reads the agents' answers aloud.
 */
import { html, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { BASE } from '../router.js';

const TALK_MODE_KEY = 'conclavehub-talk-mode';

let activeAudioEl = null;

const spokenMessageIds = new Set();

export function isTalkModeEnabled() {
  try {
    return localStorage.getItem(TALK_MODE_KEY) === '1';
  } catch {
    return false;
  }
}

export function stopSpeaking() {
  try {
    if (activeAudioEl) {
      activeAudioEl.pause();
      activeAudioEl.src = '';
      activeAudioEl = null;
    }
    if (typeof window !== 'undefined' && window.speechSynthesis) {
      window.speechSynthesis.cancel();
    }
  } catch {
    /* ignore */
  }
}

/** Speak text aloud via server TTS (/api/voice/tts) with seamless browser SpeechSynthesis fallback. */
export async function speakText(rawText, messageId) {
  const clean = String(rawText || '')
    .replace(/```[\s\S]*?```/g, ' code block ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/[#*_~>\[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1200);
  if (!clean) return;
  if (messageId) {
    if (spokenMessageIds.has(messageId)) return;
    spokenMessageIds.add(messageId);
    if (spokenMessageIds.size > 200) spokenMessageIds.clear();
  }
  stopSpeaking();
  try {
    const res = await fetch(`${BASE}api/voice/tts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: clean }),
    });
    if (res.ok) {
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      activeAudioEl = audio;
      audio.onended = () => URL.revokeObjectURL(url);
      audio.onerror = () => URL.revokeObjectURL(url);
      await audio.play();
      return;
    }
  } catch {
    /* fall back to browser Web Speech API */
  }
  if (typeof window !== 'undefined' && window.speechSynthesis && typeof SpeechSynthesisUtterance !== 'undefined') {
    const u = new SpeechSynthesisUtterance(clean);
    u.rate = 1.04;
    window.speechSynthesis.speak(u);
  }
}

export function TalkModeButton() {
  const [on, setOn] = useState(isTalkModeEnabled);
  const toggle = () => {
    const next = !on;
    setOn(next);
    try {
      localStorage.setItem(TALK_MODE_KEY, next ? '1' : '0');
    } catch {
      /* ignore */
    }
    if (!next) stopSpeaking();
  };
  return html`<button
    type="button"
    class=${'icon-btn' + (on ? ' on' : '')}
    aria-pressed=${on}
    aria-label=${on ? 'Disable Talk Mode (auto-read agent replies)' : 'Enable Talk Mode (auto-read agent replies)'}
    title=${on ? 'Talk Mode ON — reading agent replies aloud' : 'Talk Mode OFF — click to auto-speak agent replies'}
    onClick=${toggle}
  >
    ${on ? '🔊' : '🔈'}
  </button>`;
}
