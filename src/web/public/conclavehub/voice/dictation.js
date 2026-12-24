/**
 * @fileoverview Dictation: speech from the microphone to text in the message box.
 */
import { html, useEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { BASE } from '../router.js';
import { createLocalAgreementState, stepLocalAgreement } from './stt-merge.js';
import { useFetch } from '../settings/shared.js';

function downsampleTo16kPcm(float32, inputRate) {
  const ratio = inputRate / 16000;
  const outLen = Math.max(1, Math.round(float32.length / ratio));
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const idx = Math.min(float32.length - 1, Math.floor(i * ratio));
    const s = Math.max(-1, Math.min(1, float32[idx]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

export const STT_LANGUAGES = [
  ['auto', 'Auto-detect'],
  ['id', 'Indonesian (Bahasa Indonesia)'],
  ['en', 'English'],
  ['ms', 'Malay (Bahasa Melayu)'],
  ['jv', 'Javanese (Basa Jawa)'],
  ['su', 'Sundanese (Basa Sunda)'],
  ['ja', 'Japanese'],
  ['ko', 'Korean'],
  ['zh', 'Chinese'],
  ['ar', 'Arabic'],
  ['de', 'German'],
  ['es', 'Spanish'],
  ['fr', 'French'],
  ['hi', 'Hindi'],
  ['it', 'Italian'],
  ['nl', 'Dutch'],
  ['pt', 'Portuguese'],
  ['ru', 'Russian'],
  ['th', 'Thai'],
  ['tr', 'Turkish'],
  ['vi', 'Vietnamese'],
];

const ID_TIMEZONES = new Set(['Asia/Jakarta', 'Asia/Pontianak', 'Asia/Makassar', 'Asia/Jayapura']);

function inferBrowserSttLanguage() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    if (ID_TIMEZONES.has(tz)) return 'id';
    const langs = navigator.languages?.length ? navigator.languages : [navigator.language || ''];
    for (const raw of langs) {
      const base = String(raw || '')
        .toLowerCase()
        .split('-')[0];
      if (base && base !== 'en') return base;
    }
  } catch {
    /* ignore */
  }
  return '';
}

const CUSTOM_STT_SAMPLE_RATE = 16000;

const CUSTOM_STT_MIN_START_SAMPLES = 16000;

// 1.0s initial buffer for fast first word
const CUSTOM_STT_MIN_HOP_SAMPLES = 11200;

// 0.7s hop between live updates
const CUSTOM_STT_MAX_BUF_SEC = 10.0;

const CUSTOM_STT_HARD_BUF_SEC = 20.0;

// headroom above soft trim so in-flight hops never double-drop audio
const CUSTOM_STT_HARD_BUF_SAMPLES = CUSTOM_STT_SAMPLE_RATE * CUSTOM_STT_HARD_BUF_SEC;

const CUSTOM_STT_PREROLL_SAMPLES = 4096;

// keep tiny pre-roll when trimming silence/noise

function chunkStats(int16) {
  let sum = 0;
  let peak = 0;
  for (let i = 0; i < int16.length; i++) {
    const f = Math.abs(int16[i] / 32768);
    sum += f * f;
    if (f > peak) peak = f;
  }
  return { rms: Math.sqrt(sum / Math.max(1, int16.length)), peak };
}

export function VoiceDictationButton({
  onTranscript,
  onLiveStart,
  onLiveText,
  onLiveEnd,
  onLiveState,
  configuredLanguage,
}) {
  const [status] = useFetch('api/voice/status');
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [flushing, setFlushing] = useState(false);
  const [detectedLanguage, setDetectedLanguage] = useState('');
  const [languageSource, setLanguageSource] = useState('');
  const stateRef = useRef({ ws: null, stream: null, ctx: null, proc: null, recog: null, flushTail: null });
  const cbRef = useRef({ onTranscript, onLiveStart, onLiveText, onLiveEnd, onLiveState });
  cbRef.current = { onTranscript, onLiveStart, onLiveText, onLiveEnd, onLiveState };
  const effectiveConfiguredLang = (
    configuredLanguage !== undefined ? configuredLanguage : typeof status?.language === 'string' ? status.language : ''
  )
    .trim()
    .toLowerCase();
  const busyTranscribing = transcribing || flushing;

  useEffect(() => {
    cbRef.current.onLiveState?.({ recording, transcribing: busyTranscribing, detectedLanguage, languageSource });
  }, [recording, busyTranscribing, detectedLanguage, languageSource]);

  const stopAudioCapture = () => {
    const s = stateRef.current;
    try {
      s.recog?.stop();
      s.proc?.disconnect();
      s.ctx?.close();
      s.stream?.getTracks().forEach((t) => t.stop());
      if (s.ws && s.ws.readyState <= 1) s.ws.close(1000, 'done');
    } catch {
      /* ignore teardown errors */
    }
    const flushTail = s.flushTail;
    stateRef.current = { ws: null, stream: null, ctx: null, proc: null, recog: null, flushTail: null };
    setRecording(false);
    return flushTail;
  };

  const stop = () => {
    stopAudioCapture();
  };

  useEffect(() => stop, []);

  const SpeechRec = typeof window !== 'undefined' ? window.SpeechRecognition || window.webkitSpeechRecognition : null;
  const useServerStt = Boolean(status?.available);
  const isCustomStt = status?.provider === 'custom';
  if (!status || (isCustomStt && !useServerStt) || (!useServerStt && !SpeechRec)) return null;

  const toggle = async () => {
    if (recording) {
      const hasFlush = typeof stateRef.current.flushTail === 'function';
      if (hasFlush) setFlushing(true);
      const flushTail = stopAudioCapture();
      if (typeof flushTail === 'function') {
        try {
          await flushTail();
        } finally {
          setFlushing(false);
          cbRef.current.onLiveEnd?.();
        }
      }
      return;
    }
    if (!useServerStt && SpeechRec) {
      try {
        const recog = new SpeechRec();
        recog.continuous = true;
        recog.interimResults = false;
        recog.onresult = (ev) => {
          let spoken = '';
          for (let i = ev.resultIndex; i < ev.results.length; i++) {
            if (ev.results[i]?.isFinal) spoken += ' ' + (ev.results[i][0]?.transcript || '');
          }
          if (spoken.trim()) onTranscript?.(spoken.trim());
        };
        recog.onerror = stop;
        recog.onend = () => setRecording(false);
        recog.start();
        stateRef.current = { ws: null, stream: null, ctx: null, proc: null, recog, flushTail: null };
        setRecording(true);
      } catch {
        stop();
      }
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const ctx = new AudioCtx();
      if (ctx.state === 'suspended') await ctx.resume();
      const src = ctx.createMediaStreamSource(stream);
      const proc = ctx.createScriptProcessor(4096, 1, 1);

      if (isCustomStt) {
        let buf = new Int16Array(0);
        let newSamplesSinceSend = 0;
        let droppedSinceSend = 0;
        let hopHasSpeech = false;
        let hadSpeechInBuf = false;
        let noiseFloorRms = 0.008;
        let speechStreak = 0;
        let inFlight = false;
        let inFlightPromise = null;
        let stopped = false;
        let prompt = '';
        const agreement = createLocalAgreementState();
        const initialLang =
          effectiveConfiguredLang && effectiveConfiguredLang !== 'auto' ? effectiveConfiguredLang : '';
        setDetectedLanguage(initialLang);
        setLanguageSource(initialLang ? 'manual' : '');
        cbRef.current.onLiveStart?.();

        const runStep = (isFinal) => {
          if (inFlight || buf.length === 0) return Promise.resolve();
          if (!hopHasSpeech && !isFinal) {
            newSamplesSinceSend = 0;
            return Promise.resolve();
          }
          if (isFinal && !hadSpeechInBuf && agreement.prevWords.length === 0) {
            buf = new Int16Array(0);
            newSamplesSinceSend = 0;
            return Promise.resolve();
          }
          const sendLen = buf.length;
          const payload = buf.slice();
          newSamplesSinceSend = 0;
          droppedSinceSend = 0;
          hopHasSpeech = false;
          inFlight = true;
          setTranscribing(true);
          const p = (async () => {
            try {
              const qs = new URLSearchParams({
                sampleRate: String(CUSTOM_STT_SAMPLE_RATE),
                timestamps: '1',
              });
              const hint = inferBrowserSttLanguage();
              if (hint) qs.set('langHint', hint);
              if (prompt) qs.set('prompt', prompt);
              const res = await fetch(`${BASE}api/voice/transcribe?${qs.toString()}`, {
                method: 'POST',
                headers: { 'content-type': 'application/octet-stream' },
                body: payload.buffer,
              });
              if (res.ok) {
                const json = await res.json();
                const data = json?.data || {};
                if (typeof data.language === 'string' && data.language.trim()) {
                  setDetectedLanguage(data.language.trim());
                  if (typeof data.languageSource === 'string' && data.languageSource) {
                    setLanguageSource(data.languageSource);
                  }
                }
                const step = stepLocalAgreement(
                  agreement,
                  data,
                  sendLen / CUSTOM_STT_SAMPLE_RATE,
                  isFinal,
                  CUSTOM_STT_MAX_BUF_SEC
                );
                prompt = step.prompt;
                if (cbRef.current.onLiveText) {
                  if (step.fullText) cbRef.current.onLiveText(step.fullText);
                } else if (step.confirmedDelta) {
                  cbRef.current.onTranscript?.(step.confirmedDelta);
                }
                if (isFinal) {
                  buf = new Int16Array(0);
                  hadSpeechInBuf = false;
                } else if (step.trimSec > 0) {
                  const rawTrimSamples = Math.min(sendLen, Math.floor(step.trimSec * CUSTOM_STT_SAMPLE_RATE));
                  const trimSamples = Math.max(0, rawTrimSamples - droppedSinceSend);
                  if (trimSamples > 0 && trimSamples <= buf.length) {
                    buf = buf.subarray(trimSamples).slice();
                  }
                }
              }
            } catch {
              /* ignore transient transcription errors */
            } finally {
              inFlight = false;
              inFlightPromise = null;
              setTranscribing(false);
              if (!stopped && newSamplesSinceSend >= CUSTOM_STT_MIN_HOP_SAMPLES && hopHasSpeech) {
                void runStep(false);
              }
            }
          })();
          inFlightPromise = p;
          return p;
        };

        proc.onaudioprocess = (ev) => {
          const pcm = downsampleTo16kPcm(ev.inputBuffer.getChannelData(0), ctx.sampleRate);
          const { rms, peak } = chunkStats(pcm);
          const speechThreshold = Math.max(0.015, noiseFloorRms * 2.5);
          if (rms >= speechThreshold && peak >= 0.04) {
            speechStreak++;
            if (speechStreak >= 2) {
              hopHasSpeech = true;
              hadSpeechInBuf = true;
            }
          } else {
            speechStreak = 0;
            noiseFloorRms = Math.min(0.03, Math.max(0.005, noiseFloorRms * 0.9 + rms * 0.1));
          }

          if (!hadSpeechInBuf && agreement.prevWords.length === 0) {
            // Keep only a tiny pre-roll while waiting for real voice (drops pure silence/noise)
            const keep = buf.subarray(Math.max(0, buf.length - CUSTOM_STT_PREROLL_SAMPLES));
            const next = new Int16Array(keep.length + pcm.length);
            next.set(keep, 0);
            next.set(pcm, keep.length);
            buf = next;
            return;
          }

          const totalLen = buf.length + pcm.length;
          if (totalLen > CUSTOM_STT_HARD_BUF_SAMPLES) {
            const drop = totalLen - CUSTOM_STT_HARD_BUF_SAMPLES;
            if (inFlight) droppedSinceSend += drop;
            const kept = buf.subarray(Math.min(buf.length, drop));
            const next = new Int16Array(kept.length + pcm.length);
            next.set(kept, 0);
            next.set(pcm, kept.length);
            buf = next;
          } else {
            const next = new Int16Array(totalLen);
            next.set(buf, 0);
            next.set(pcm, buf.length);
            buf = next;
          }
          newSamplesSinceSend += pcm.length;

          const readyThreshold =
            agreement.prevWords.length === 0 && agreement.confirmedBeforeAnchor.length === 0
              ? CUSTOM_STT_MIN_START_SAMPLES
              : CUSTOM_STT_MIN_HOP_SAMPLES;
          if (!inFlight && buf.length >= readyThreshold && newSamplesSinceSend >= readyThreshold && hopHasSpeech) {
            void runStep(false);
          }
        };

        src.connect(proc);
        proc.connect(ctx.destination);
        stateRef.current = {
          ws: null,
          stream,
          ctx,
          proc,
          recog: null,
          flushTail: async () => {
            stopped = true;
            if (inFlightPromise) {
              await inFlightPromise;
            }
            if (buf.length > 0 && (hopHasSpeech || agreement.prevWords.length > 0)) {
              await runStep(true);
            }
          },
        };
        setRecording(true);
        return;
      }

      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const base = BASE.replace(/^\/+|\/+$/g, '');
      const wsUrl = `${proto}//${location.host}/${base ? `${base}/` : ''}ws/voice/stream`;
      const ws = new WebSocket(wsUrl);

      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data || '{}'));
          if (msg.t === 'transcript' && msg.final && typeof msg.text === 'string' && msg.text.trim()) {
            onTranscript?.(msg.text.trim());
          }
        } catch {
          /* ignore non-json frames */
        }
      };
      ws.onerror = stop;
      ws.onclose = () => setRecording(false);

      proc.onaudioprocess = (ev) => {
        if (ws.readyState !== 1) return;
        const pcm = downsampleTo16kPcm(ev.inputBuffer.getChannelData(0), ctx.sampleRate);
        ws.send(pcm.buffer);
      };
      src.connect(proc);
      proc.connect(ctx.destination);
      stateRef.current = { ws, stream, ctx, proc, recog: null, flushTail: null };
      setRecording(true);
    } catch {
      stop();
    }
  };

  const micSvg = html`<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
    <path
      d="M12 14a3 3 0 0 0 3-3V6a3 3 0 1 0-6 0v5a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11h-2z"
    />
  </svg>`;
  const stopSvg = html`<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true">
    <rect x="6" y="6" width="12" height="12" rx="2" />
  </svg>`;

  return html`<button
    type="button"
    class=${'icon-btn voice-mic-btn' + (recording ? ' on' : '')}
    disabled=${busyTranscribing && !recording}
    aria-pressed=${recording}
    aria-label=${busyTranscribing && !recording
      ? 'Transcribing audio'
      : recording
        ? 'Stop voice dictation'
        : 'Voice dictation'}
    title=${busyTranscribing && !recording
      ? 'Transcribing audio…'
      : recording
        ? 'Stop voice dictation'
        : isCustomStt
          ? 'Voice dictation (Custom STT — live)'
          : useServerStt
            ? 'Voice dictation (Claude STT)'
            : 'Voice dictation (Browser Speech)'}
    onClick=${toggle}
  >
    ${recording ? stopSvg : micSvg}
  </button>`;
}
