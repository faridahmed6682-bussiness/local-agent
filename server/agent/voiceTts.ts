// Voice TTS — POST /api/voice/speak (Slice 1 of voice calling).
//
// The agent's text reply is spoken back with free Gemini TTS. Keys come
// from the modelChain Gemini pool (env lists + dashboard pool + synced
// secrets pool) and are accounted in keyState exactly like the Groq
// Whisper path in server.ts: on 401 the key is parked via
// recordKeyFailure, on 429 the next key is tried. Keys NEVER leave the
// server — the client only ever receives audio bytes.
//
//   POST /api/voice/speak  { text, voice?, conversationId?, userText? }
//     -> { audio, mimeType, sampleRateHz, model, voice, format: 'pcm16' }
//
// `audio` is base64 PCM16 mono (24 kHz) the client plays through one
// shared AudioContext (src/components/voiceTtsPlayer.ts).
//
// Voice turns are recorded in per-chat memory through the same
// recordChatTurn path the orchestrator uses: when the client passes the
// turn's conversationId + userText, the turn is recorded best-effort.
// No tools/files are passed, so no work entry is duplicated — only a due
// summary refresh may run (guarded inside recordChatTurn).
import type { Request, Response } from 'express';
import { resolvePairingId } from '../auth.ts';
import { listProviderKeys, parseRetryAfter } from './modelChain.ts';
import { isKeyUsable, recordKeyFailure, recordKeySuccess, disableKey, INVALID_KEY_MESSAGE } from './keyState.ts';
import { recordChatTurn } from './perChatMemory.ts';
import { ownerKeyForPairing } from './sessionOwnership.ts';

/** Free-tier Gemini TTS models — flash first, flash-lite as the fallback.
 * C4 (2026-12-02): the 2.5 preview TTS models shut down 18 Dec 2026 —
 * both are retired, so the 3.8 GA models are the only ones configured. */
export const TTS_PRIMARY_MODEL = 'gemini-3.8-flash-tts';
export const TTS_FALLBACK_MODEL = 'gemini-3.8-flash-lite-tts';
export const TTS_MODELS: readonly string[] = [TTS_PRIMARY_MODEL, TTS_FALLBACK_MODEL];

/** Prebuilt Gemini voices the client may request (default: Kore).
 * All 30 prebuilt voices (Google TTS docs, verified 2026-12-02) — the
 * allowlist previously missed Zephyr, Orus and Achernar (C4/L88). */
export const TTS_DEFAULT_VOICE = 'Kore';
export const TTS_VOICES: ReadonlySet<string> = new Set([
  'Kore', 'Puck', 'Charon', 'Fenrir', 'Aoede', 'Leda', 'Callirrhoe',
  'Autonoe', 'Enceladus', 'Iapetus', 'Umbriel', 'Algieba', 'Despina',
  'Erinome', 'Algenib', 'Rasalgethi', 'Laomedeia', 'Alnilam', 'Schedar',
  'Gacrux', 'Pulcherrima', 'Achird', 'Zubenelgenubi', 'Vindemiatrix',
  'Sadachbia', 'Sadaltager', 'Sulafat', 'Zephyr', 'Orus', 'Achernar',
]);

export const MAX_TTS_CHARS = 5000;
const TTS_TIMEOUT_MS = 60000;
const DEFAULT_SAMPLE_RATE_HZ = 24000;

export interface TtsResult {
  audioBase64: string;
  mimeType: string;
  sampleRateHz: number;
  model: string;
  voice: string;
}

/** Upstream failure carrying the HTTP status so the handler can map it. */
export class TtsUpstreamError extends Error {
  readonly status: number;
  readonly retryAfter: number | null;
  constructor(status: number, message: string, retryAfter: number | null = null) {
    super(message);
    this.name = 'TtsUpstreamError';
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export interface SpeakOptions {
  voice?: string;
  /** Test seam: key list override (defaults to the modelChain pool). */
  keys?: string[];
  /** Test seam: fetch implementation (defaults to global fetch). */
  fetchImpl?: typeof fetch;
}

// ---- Unknown-value narrowing helpers (repo style: no `any`) -------------
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function upstreamErrorMessage(body: unknown, fallback: string): string {
  if (!isRecord(body)) return fallback;
  const err = body.error;
  if (!isRecord(err)) return fallback;
  return typeof err.message === 'string' && err.message ? err.message : fallback;
}

/** First inlineData audio part in a generateContent response, if any. */
function extractInlineAudio(body: unknown): { data: string; mimeType: string } | null {
  if (!isRecord(body)) return null;
  const candidates = body.candidates;
  if (!Array.isArray(candidates)) return null;
  for (const cand of candidates) {
    if (!isRecord(cand)) continue;
    const content = cand.content;
    if (!isRecord(content)) continue;
    const parts = content.parts;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      if (!isRecord(part)) continue;
      const inline = part.inlineData;
      if (!isRecord(inline)) continue;
      const data = inline.data;
      const mimeType = inline.mimeType;
      if (typeof data === 'string' && data.length > 0) {
        return {
          data,
          mimeType:
            typeof mimeType === 'string' && mimeType
              ? mimeType
              : 'audio/L16;codec=pcm;rate=24000',
        };
      }
    }
  }
  return null;
}

function sampleRateFromMimeType(mimeType: string): number {
  const match = /rate=(\d+)/.exec(mimeType);
  const rate = match ? Number.parseInt(match[1], 10) : Number.NaN;
  return Number.isFinite(rate) && rate > 0 ? rate : DEFAULT_SAMPLE_RATE_HZ;
}

async function generateTtsAudio(
  model: string,
  apiKey: string,
  text: string,
  voice: string,
  fetchImpl: typeof fetch,
): Promise<TtsResult> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  let res: Awaited<ReturnType<typeof fetch>>;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } },
          },
        },
      }),
      signal: AbortSignal.timeout(TTS_TIMEOUT_MS),
    });
  } catch (err: unknown) {
    throw new TtsUpstreamError(
      502,
      err instanceof Error ? err.message : 'Gemini TTS request failed.',
    );
  }
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    throw new TtsUpstreamError(
      res.status,
      upstreamErrorMessage(body, `Gemini TTS failed (HTTP ${String(res.status)}).`),
      parseRetryAfter(res.headers.get('retry-after')),
    );
  }
  const audio = extractInlineAudio(body);
  if (!audio) throw new TtsUpstreamError(502, 'Gemini TTS returned no audio.');
  return {
    audioBase64: audio.data,
    mimeType: audio.mimeType,
    sampleRateHz: sampleRateFromMimeType(audio.mimeType),
    model,
    voice,
  };
}

/**
 * Synthesise `text` with Gemini TTS, iterating the whole Gemini key pool
 * (Groq-Whisper pattern) and falling back to the second free TTS model
 * when every key fails on the first. On 401/429/5xx the key is accounted
 * in keyState before the next key is tried; 4xx other than 401/429 is a
 * bad request, not a bad key, so it is not recorded — the attempt just
 * moves on. HTTP 404 is a MODEL-level failure (the model is retired or
 * removed): no key will succeed on that model, so the remaining keys on
 * it are skipped and the caller gets a distinct "voice model retired"
 * error instead of a misleading key-failure message. Exactly one audio
 * result is returned per call.
 */
export async function speakText(text: string, opts: SpeakOptions = {}): Promise<TtsResult> {
  const clean = (text || '').trim();
  if (!clean) throw new TtsUpstreamError(400, 'No text to speak.');
  const voice = (opts.voice || TTS_DEFAULT_VOICE).trim();
  if (!TTS_VOICES.has(voice)) throw new TtsUpstreamError(400, `Unknown voice: ${voice}.`);
  const spoken = clean.slice(0, MAX_TTS_CHARS);
  const fetchImpl = opts.fetchImpl ?? fetch;

  const allKeys = opts.keys ?? (await listProviderKeys('gemini'));
  if (!allKeys.length) {
    throw new TtsUpstreamError(
      400,
      'No Gemini key configured (GEMINI_API_KEYS env). Voice replies need a free Gemini key.',
    );
  }
  // Skip keys keyState already parked (disabled / cooling down) — a
  // parked key is never tried, so a rate-limited key cannot burn the
  // request's time budget.
  const keys: string[] = [];
  for (const key of allKeys) {
    if (await isKeyUsable('gemini', key)) keys.push(key);
  }
  if (!keys.length) {
    throw new TtsUpstreamError(
      429,
      'All Gemini keys are cooling down (rate limit). Try again shortly.',
    );
  }

  let lastError: TtsUpstreamError | null = null;
  const retiredModels: string[] = [];
  for (const model of TTS_MODELS) {
    for (const key of keys) {
      try {
        const result = await generateTtsAudio(model, key, spoken, voice, fetchImpl);
        await recordKeySuccess('gemini', key).catch(() => undefined);
        return result;
      } catch (err: unknown) {
        if (!(err instanceof TtsUpstreamError)) {
          lastError = new TtsUpstreamError(502, 'Gemini TTS failed.');
          continue;
        }
        lastError = err;
        // C4: HTTP 404 is a model-level failure (retired model) — no key
        // will succeed on this model, so skip the remaining keys on it
        // and move to the next model instead of burning the whole pool.
        if (err.status === 404) {
          retiredModels.push(model);
          break;
        }
        // 401/429/5xx: the key (or Google) is at fault — park it, try next.
        if (err.status === 401 || err.status === 429 || err.status >= 500) {
          await recordKeyFailure('gemini', key, {
            status: err.status,
            retryAfter: err.retryAfter,
            message: err.message,
          }).catch(() => undefined);
          // R2-F05: a 401 means the key itself is invalid — the chat
          // path permanently disables such keys (router Phase 4A), so
          // TTS must too instead of a 24 h park that retries a dead key.
          if (err.status === 401) {
            await disableKey('gemini', key, INVALID_KEY_MESSAGE).catch(() => undefined);
          }
        }
        // Other 4xx: bad request, not a bad key — move on unrecorded.
      }
    }
  }
  if (lastError && lastError.status === 429) throw lastError;
  // C4: distinct "voice model retired" error — a 404 means the model is
  // gone, not that the keys are bad; say so instead of blaming the keys.
  if (retiredModels.length > 0) {
    throw new TtsUpstreamError(
      502,
      `Gemini TTS voice model retired (HTTP 404): ${retiredModels.join(', ')} — the configured voice model is no longer available; update TTS_MODELS in server/agent/voiceTts.ts.`,
    );
  }
  throw new TtsUpstreamError(
    502,
    lastError?.message || 'Gemini TTS failed on every configured key.',
  );
}

function asOptionalString(body: Record<string, unknown>, field: string): string | undefined {
  const value = body[field];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * POST /api/voice/speak handler. Auth comes from the /api
 * requireServerAuth mount in server.ts (this module adds none of its
 * own). Never returns key material — only audio bytes + metadata.
 */
export async function handleVoiceSpeak(req: Request, res: Response): Promise<void> {
  try {
    const body: unknown = req.body;
    if (!isRecord(body)) {
      res.status(400).json({ error: 'Request body must be JSON.' });
      return;
    }
    const text = asOptionalString(body, 'text');
    if (!text) {
      res.status(400).json({ error: 'text is required.' });
      return;
    }
    const voice = asOptionalString(body, 'voice');
    if (voice && !TTS_VOICES.has(voice)) {
      res.status(400).json({ error: `Unknown voice: ${voice}.` });
      return;
    }
    const conversationId = asOptionalString(body, 'conversationId');
    const userText = asOptionalString(body, 'userText');

    const result = await speakText(text, { voice });
    // Voice turn in per-chat memory (best-effort, never blocks the audio):
    // the orchestrator already records the turn itself, but a casual
    // no-work voice turn records nothing there unless a summary refresh
    // fires — this second call is what makes the voice turn land in the
    // chat's memory even then. No tools/files are passed, so no work
    // entry is ever duplicated. M80: the caller's owner key is passed
    // through, so a foreign conversationId records nothing instead of
    // writing into another pairing's memory.
    if (conversationId && userText) {
      void recordChatTurn(
        conversationId,
        {
          userText,
          assistantText: text,
        },
        { ownerKey: ownerKeyForPairing(resolvePairingId(req)) },
      ).catch(() => undefined);
    }
    res.json({
      audio: result.audioBase64,
      mimeType: result.mimeType,
      sampleRateHz: result.sampleRateHz,
      model: result.model,
      voice: result.voice,
      format: 'pcm16',
    });
  } catch (err: unknown) {
    if (err instanceof TtsUpstreamError) {
      res.status(err.status === 429 ? 429 : err.status === 400 ? 400 : 502).json({
        error: err.message,
      });
      return;
    }
    res.status(500).json({ error: err instanceof Error ? err.message : 'Voice synthesis failed.' });
  }
}
