/**
 * @fileoverview Claude voice dictation routes.
 *
 * - `GET  /api/voice/status`   — can this server transcribe? (settings gate + credential state)
 * - `GET  /ws/voice/stream`    — one dictation: PCM16 audio up, transcripts down
 *
 * Design and the upstream protocol: `docs/claude-voice-plan.md`. The relay itself
 * lives in `../voice-stream.ts`; this file is the auth, gating and lifetime shell
 * around it.
 *
 * ⚠️ `/api/voice/status` reports STATE, never the token: `{ available, reason,
 * subscriptionType?, expiresAt? }`. The Claude OAuth access token stays inside the
 * server process — the browser sends audio and receives text, nothing else.
 *
 * ⚠️ The WebSocket carries the same upgrade guard as `/ws/sessions/:id/terminal`
 * (allowed Host + same-site Origin, on top of the global auth hook that already ran
 * on the handshake). Without it a cross-site page could open a dictation stream on
 * the user's credentials and bill their subscription.
 *
 * ⚠️ The feature is OFF unless `claudeVoiceEnabled` is set: turning it on spends the
 * server owner's Claude subscription on transcription for anyone who can reach the
 * UI, which is a decision for the operator rather than a default.
 */

import { createRequire } from 'module';
import { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import { ApiErrorCode, createErrorResponse } from '../../types.js';
import { isAllowedRequestHost, isAllowedRequestOrigin, type HostPolicy } from '../network-auth-policy.js';
import { readClaudeOAuthCredentials } from '../../claude-credentials.js';
import { VoiceStreamRelay } from '../voice-stream.js';
import { MAX_AUDIO_FRAME_BYTES, MAX_CONCURRENT_STREAMS } from '../../config/voice.js';
import type { ConfigPort, VoiceSttConfig } from '../ports/index.js';

const require = createRequire(import.meta.url);
const { version: APP_VERSION } = require('../../../package.json') as { version: string };

/** Why voice is unavailable, in a form the frontend can branch on. */
export type VoiceUnavailableReason = 'disabled' | 'no-credentials' | 'expired' | 'malformed' | 'no-url' | 'unreachable';

export interface VoiceStatus {
  available: boolean;
  provider?: 'claude' | 'custom';
  reason?: VoiceUnavailableReason;
  /** Configured STT language code (omitted when set to auto-detect). */
  language?: string;
  /** Display-only ('max', 'pro'); present when the credential store reported one. */
  subscriptionType?: string;
  expiresAt?: number;
}

/** Normalize a custom STT base URL or full `/v1/audio/transcriptions` URL. */
export function buildSttTranscriptionsUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (cleanPath.endsWith('/audio/transcriptions')) {
      parsed.pathname = cleanPath;
    } else if (cleanPath.endsWith('/v1')) {
      parsed.pathname = `${cleanPath}/audio/transcriptions`;
    } else {
      parsed.pathname = `${cleanPath}/v1/audio/transcriptions`;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/** Wrap raw signed 16-bit little-endian PCM into a standard RIFF/WAVE buffer. */
export function encodePcm16Wav(pcm16: Buffer, sampleRate = 16000, channels = 1): Buffer {
  const safeRate =
    Number.isFinite(sampleRate) && sampleRate >= 8000 && sampleRate <= 48000 ? Math.round(sampleRate) : 16000;
  const safeChannels = channels === 2 ? 2 : 1;
  const byteRate = safeRate * safeChannels * 2;
  const blockAlign = safeChannels * 2;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm16.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16); // PCM subchunk size
  header.writeUInt16LE(1, 20); // AudioFormat = PCM
  header.writeUInt16LE(safeChannels, 22);
  header.writeUInt32LE(safeRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(16, 34); // BitsPerSample
  header.write('data', 36);
  header.writeUInt32LE(pcm16.length, 40);
  return Buffer.concat([header, pcm16]);
}

const CF_COUNTRY_TO_LANG: Record<string, string> = {
  ID: 'id',
  MY: 'ms',
  JP: 'ja',
  KR: 'ko',
  CN: 'zh',
  TW: 'zh',
  HK: 'zh',
  TH: 'th',
  VN: 'vi',
  DE: 'de',
  FR: 'fr',
  ES: 'es',
  IT: 'it',
  NL: 'nl',
  PT: 'pt',
  BR: 'pt',
  RU: 'ru',
  TR: 'tr',
  IN: 'hi',
  SA: 'ar',
  AE: 'ar',
  EG: 'ar',
  US: 'en',
  GB: 'en',
  AU: 'en',
  CA: 'en',
  NZ: 'en',
  IE: 'en',
};

/** Infer Whisper language code from Cloudflare CF-IPCountry header when user left language on auto. */
export function inferLanguageFromCountryHeader(rawCountry: unknown): string {
  const code = typeof rawCountry === 'string' ? rawCountry.trim().toUpperCase() : '';
  return CF_COUNTRY_TO_LANG[code] || '';
}

/** Probe custom OpenAI-compatible STT server reachability (`/health`, fallback `/v1/models`). */
export async function probeCustomSttHealth(transcriptionsUrl: string, apiKey?: string): Promise<boolean> {
  const headers = apiKey ? { authorization: `Bearer ${apiKey}` } : undefined;
  const parsed = new URL(transcriptionsUrl);
  const basePath = parsed.pathname.replace(/\/(?:v1\/)?audio\/transcriptions$/, '');
  const candidates = [`${parsed.origin}${basePath}/health`, `${parsed.origin}${basePath}/v1/models`];
  for (const url of candidates) {
    try {
      const res = await fetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(1500) });
      if (res.ok) return true;
    } catch {
      /* try next candidate */
    }
  }
  return false;
}

/**
 * Resolve the server's dictation readiness. Split out and exported so the status
 * endpoint and the WebSocket upgrade cannot drift apart: the socket must never
 * accept a stream the status endpoint calls unavailable.
 */
export async function resolveVoiceStatus(enabled: boolean, customStt?: VoiceSttConfig): Promise<VoiceStatus> {
  if (customStt?.provider === 'custom') {
    const targetUrl = buildSttTranscriptionsUrl(customStt.url);
    if (!targetUrl) {
      return { available: false, provider: 'custom', reason: 'no-url' };
    }
    const ok = await probeCustomSttHealth(targetUrl, customStt.apiKey);
    if (!ok) {
      return { available: false, provider: 'custom', reason: 'unreachable' };
    }
    const configuredLang = customStt.language?.trim().toLowerCase() || '';
    return {
      available: true,
      provider: 'custom',
      ...(configuredLang && configuredLang !== 'auto' ? { language: configuredLang } : {}),
    };
  }
  if (!enabled) return { available: false, provider: 'claude', reason: 'disabled' };
  const creds = await readClaudeOAuthCredentials();
  switch (creds.status) {
    case 'ok':
      return {
        available: true,
        provider: 'claude',
        subscriptionType: creds.subscriptionType,
        expiresAt: creds.expiresAt,
      };
    case 'expired':
      return { available: false, provider: 'claude', reason: 'expired', expiresAt: creds.expiresAt };
    case 'malformed':
      return { available: false, provider: 'claude', reason: 'malformed' };
    default:
      return { available: false, provider: 'claude', reason: 'no-credentials' };
  }
}

/** Live relays, server-wide. Dictation is human-paced, so the cap is small. */
let activeStreams = 0;

/** Test seam: the cap is process-wide state, so suites must be able to reset it. */
export function _resetVoiceStreamCountForTesting(): void {
  activeStreams = 0;
}

/** Split a comma-separated keyterms query value into terms. */
function parseKeyterms(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  return raw
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 100);
}

export function registerVoiceRoutes(app: FastifyInstance, ctx: ConfigPort, getHostPolicy: () => HostPolicy): void {
  app.get('/api/voice/status', async (_req, reply) => {
    try {
      const customStt = await ctx.getVoiceSttConfig?.();
      const st = await resolveVoiceStatus(await ctx.getClaudeVoiceEnabled(), customStt);
      const ttsConfigured = Boolean(
        process.env.CONCLAVEHUB_TTS_URL?.trim() ||
        process.env.CONCLAVEHUB_TTS_API_KEY?.trim() ||
        process.env.OPENAI_API_KEY?.trim()
      );
      return { success: true, data: { ...st, ttsConfigured } };
    } catch {
      reply.code(500);
      return createErrorResponse(ApiErrorCode.INTERNAL_ERROR, 'Failed to read voice status');
    }
  });

  app.register(async (sttScope) => {
    sttScope.addContentTypeParser(
      ['application/octet-stream', 'audio/pcm', 'audio/wav'],
      { parseAs: 'buffer', bodyLimit: 16 * 1024 * 1024 },
      (_req, payload, done) => done(null, payload)
    );

    sttScope.post<{
      Querystring: { sampleRate?: string; language?: string; langHint?: string; prompt?: string; timestamps?: string };
      Body: Buffer | { audioBase64?: string; sampleRate?: number; language?: string; prompt?: string };
    }>('/api/voice/transcribe', { bodyLimit: 16 * 1024 * 1024 }, async (req, reply) => {
      const stt = await ctx.getVoiceSttConfig?.();
      const targetUrl = buildSttTranscriptionsUrl(stt?.url || '');
      if (!targetUrl) {
        reply.code(400);
        return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Custom STT URL is not configured');
      }

      let rawBuf: Buffer;
      let sampleRate = Number(req.query?.sampleRate) || 16000;
      let reqLanguage = typeof req.query?.language === 'string' ? req.query.language.trim() : '';
      const langHint = typeof req.query?.langHint === 'string' ? req.query.langHint.trim() : '';
      let reqPrompt = typeof req.query?.prompt === 'string' ? req.query.prompt.trim() : '';
      const wantTimestamps = req.query?.timestamps === '1';

      if (Buffer.isBuffer(req.body)) {
        rawBuf = req.body;
      } else if (req.body && typeof req.body === 'object' && typeof req.body.audioBase64 === 'string') {
        rawBuf = Buffer.from(req.body.audioBase64, 'base64');
        if (typeof req.body.sampleRate === 'number') sampleRate = req.body.sampleRate;
        if (typeof req.body.language === 'string') reqLanguage = req.body.language.trim();
        if (typeof req.body.prompt === 'string') reqPrompt = req.body.prompt.trim();
      } else {
        reply.code(400);
        return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Audio payload is required');
      }

      if (rawBuf.length === 0) {
        return { success: true, data: { text: '' } };
      }

      const isWav = rawBuf.length >= 12 && rawBuf.subarray(0, 4).toString('ascii') === 'RIFF';
      const wavBuf = isWav ? rawBuf : encodePcm16Wav(rawBuf, sampleRate, 1);

      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(wavBuf)], { type: 'audio/wav' }), 'audio.wav');
      form.append('model', stt?.model || 'Systran/faster-whisper-base');
      form.append('vad_filter', 'true');
      form.append('temperature', '0');
      if (wantTimestamps) {
        form.append('response_format', 'verbose_json');
        form.append('timestamp_granularities[]', 'word');
      }
      if (reqPrompt) {
        form.append('prompt', reqPrompt.slice(-400));
      }
      const normReqLang = reqLanguage.trim().toLowerCase();
      const normCfgLang = stt?.language?.trim().toLowerCase() || '';
      const normHint = langHint.trim().toLowerCase();
      const explicitLang =
        (normReqLang && normReqLang !== 'auto' ? normReqLang : '') ||
        (normCfgLang && normCfgLang !== 'auto' ? normCfgLang : '');
      const cfLang = inferLanguageFromCountryHeader(req.headers['cf-ipcountry']);
      const language = explicitLang || cfLang || (normHint && normHint !== 'auto' ? normHint : '');
      if (language) {
        form.append('language', language);
      }

      try {
        const res = await fetch(targetUrl, {
          method: 'POST',
          headers: stt?.apiKey ? { authorization: `Bearer ${stt.apiKey}` } : undefined,
          body: form,
          signal: AbortSignal.timeout(30_000),
        });
        if (!res.ok) {
          reply.code(502);
          return createErrorResponse(ApiErrorCode.INTERNAL_ERROR, `STT upstream HTTP ${res.status}`);
        }
        const json = (await res.json()) as {
          text?: string;
          language?: string;
          words?: Array<{ word?: string; start?: number; end?: number; probability?: number }>;
          segments?: Array<{
            text?: string;
            no_speech_prob?: number;
            compression_ratio?: number;
            words?: Array<{ word?: string; start?: number; end?: number; probability?: number }>;
          }>;
        };
        const cleanSegments = Array.isArray(json.segments)
          ? json.segments.filter(
              (s) =>
                (typeof s.no_speech_prob !== 'number' || s.no_speech_prob <= 0.65) &&
                (typeof s.compression_ratio !== 'number' || s.compression_ratio <= 2.4)
            )
          : null;
        const rawWords = cleanSegments
          ? cleanSegments.flatMap((s) => (Array.isArray(s.words) ? s.words : []))
          : Array.isArray(json.words)
            ? json.words
            : [];
        const words = rawWords
          .filter((w) => typeof w?.word === 'string' && w.word.trim() && Number.isFinite(w.end))
          .map((w) => ({
            word: String(w.word).trim(),
            start: Number(w.start ?? 0),
            end: Number(w.end ?? 0),
            ...(typeof w.probability === 'number' ? { probability: w.probability } : {}),
          }));
        const text = cleanSegments
          ? cleanSegments
              .map((s) => (typeof s.text === 'string' ? s.text.trim() : ''))
              .filter(Boolean)
              .join(' ')
          : typeof json.text === 'string'
            ? json.text.trim()
            : '';
        const upstreamLang = typeof json.language === 'string' ? json.language.trim() : '';
        const resolvedLanguage = explicitLang || upstreamLang || language;
        const languageSource = explicitLang ? 'manual' : upstreamLang ? 'detected' : language ? 'inferred' : undefined;
        return {
          success: true,
          data: {
            text,
            ...(resolvedLanguage ? { language: resolvedLanguage } : {}),
            ...(languageSource ? { languageSource } : {}),
            ...(words.length > 0 ? { words } : {}),
          },
        };
      } catch (err) {
        reply.code(502);
        return createErrorResponse(
          ApiErrorCode.INTERNAL_ERROR,
          err instanceof Error ? err.message : 'STT request failed'
        );
      }
    });
  });

  app.post<{ Body: { text?: string; voice?: string; model?: string } }>('/api/voice/tts', async (req, reply) => {
    const text = String(req.body?.text ?? '').trim();
    if (!text) {
      reply.code(400);
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'text is required');
    }
    const ttsUrl = process.env.CONCLAVEHUB_TTS_URL?.trim() || 'https://api.openai.com/v1/audio/speech';
    const apiKey = process.env.CONCLAVEHUB_TTS_API_KEY?.trim() || process.env.OPENAI_API_KEY?.trim() || '';
    if (!process.env.CONCLAVEHUB_TTS_URL?.trim() && !apiKey) {
      return reply.code(503).send({
        ok: false,
        fallback: 'browser',
        error: 'No server TTS provider configured (set OPENAI_API_KEY or CONCLAVEHUB_TTS_URL)',
      });
    }
    try {
      const res = await fetch(ttsUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: req.body?.model?.trim() || process.env.CONCLAVEHUB_TTS_MODEL?.trim() || 'gpt-4o-mini-tts',
          voice: req.body?.voice?.trim() || process.env.CONCLAVEHUB_TTS_VOICE?.trim() || 'alloy',
          input: text.slice(0, 4000),
          response_format: 'mp3',
        }),
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) {
        return reply.code(502).send({ ok: false, fallback: 'browser', error: `TTS upstream HTTP ${res.status}` });
      }
      const buf = Buffer.from(await res.arrayBuffer());
      return reply
        .header('content-type', res.headers.get('content-type') || 'audio/mpeg')
        .header('cache-control', 'no-store')
        .send(buf);
    } catch (err) {
      return reply.code(502).send({
        ok: false,
        fallback: 'browser',
        error: err instanceof Error ? err.message : 'TTS request failed',
      });
    }
  });

  app.get<{ Querystring: { language?: string; keyterms?: string } }>(
    '/ws/voice/stream',
    { websocket: true },
    async (socket: WebSocket, req) => {
      // Cross-site upgrade guard first: this socket spends the operator's Claude
      // subscription, so it must be reachable only from ConclaveHub's own origin.
      const policy = getHostPolicy();
      if (!isAllowedRequestHost(req.headers.host, policy) || !isAllowedRequestOrigin(req.headers.origin, policy)) {
        socket.close(4003, 'Forbidden');
        return;
      }

      const status = await resolveVoiceStatus(await ctx.getClaudeVoiceEnabled());
      if (!status.available) {
        socket.close(4004, status.reason ?? 'unavailable');
        return;
      }
      // Re-read rather than trusting resolveVoiceStatus's discarded token: the
      // status helper deliberately never returns it.
      const creds = await readClaudeOAuthCredentials();
      if (creds.status !== 'ok' || !creds.accessToken) {
        socket.close(4004, 'no-credentials');
        return;
      }

      if (activeStreams >= MAX_CONCURRENT_STREAMS) {
        socket.close(4008, 'Too many voice streams');
        return;
      }
      activeStreams++;

      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        activeStreams--;
      };

      const send = (payload: Record<string, unknown>) => {
        if (socket.readyState !== 1) return;
        try {
          socket.send(JSON.stringify(payload));
        } catch {
          /* client vanished mid-write */
        }
      };

      const relay = new VoiceStreamRelay({
        accessToken: creds.accessToken,
        appVersion: APP_VERSION,
        language: req.query.language,
        keyterms: parseKeyterms(req.query.keyterms),
        onReady: () => send({ t: 'ready' }),
        onTranscript: (text, final) => send({ t: 'transcript', text, final }),
        onError: (message) => send({ t: 'error', message }),
        onClose: () => {
          release();
          send({ t: 'closed' });
          if (socket.readyState === 1) {
            try {
              socket.close(1000, 'Voice stream ended');
            } catch {
              /* already closing */
            }
          }
        },
      });

      // Handlers are attached synchronously before any further await
      // (@fastify/websocket drops messages that arrive before they exist).
      socket.on('message', (raw: Buffer, isBinary: boolean) => {
        if (isBinary) {
          if (raw.length === 0 || raw.length > MAX_AUDIO_FRAME_BYTES) return;
          relay.sendAudio(raw);
          return;
        }
        try {
          const msg = JSON.parse(String(raw)) as { t?: string };
          if (msg.t === 'finalize') relay.finalize();
          else if (msg.t === 'stop') relay.close();
        } catch {
          /* non-JSON control frame — ignore */
        }
      });

      socket.on('close', () => {
        relay.close();
        release();
      });
      socket.on('error', () => {
        relay.close();
        release();
      });

      relay.connect();
    }
  );
}
