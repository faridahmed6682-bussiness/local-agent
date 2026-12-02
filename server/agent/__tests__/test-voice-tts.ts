// Voice TTS tests — POST /api/voice/speak (Slice 1 of voice calling).
//
// Run: npx tsx server/agent/__tests__/test-voice-tts.ts
// Exit 0 on pass, non-zero on failure.
//
// Pins server/agent/voiceTts.ts against a stubbed Gemini fetch (no real
// Google call, no real key): the Gemini key pool is iterated Groq-style,
//   - first key 429 -> second key 200 (failover, exactly one success)
//   - first key 401 -> second key 200 (bad key parked, not retried)
//   - all keys 500 on the primary model -> fallback model succeeds
//   - all keys 429 on both models -> 429, four attempts, no success
//   - no keys / empty text / unknown voice -> 400
//   - one successful call makes exactly one upstream request
// and the Express handler end-to-end (real local HTTP, stubbed Gemini):
//   - 200 with base64 PCM audio + metadata, no key material anywhere in
//     the response body
//   - {} -> 400, unknown voice -> 400
//   - conversationId + userText accepted (voice turn recorded best-effort)
//
// Key-state assertions read the real keyState store (data/key-state.json,
// gitignored); every check uses distinct fake keys, so no real key state
// is ever touched. No key VALUE is ever asserted on or printed.

import assert from 'node:assert';
import express from 'express';
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { speakText, handleVoiceSpeak, TtsUpstreamError } from '../voiceTts.ts';
import { getKeyState, resetKeyStateCacheForTests } from '../keyState.ts';

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

// ---- Stubbed Gemini fetch -------------------------------------------------
const realFetch = globalThis.fetch;
/** Scripted Gemini responses, consumed in call order. */
let scripted: Response[] = [];
/** Gemini URLs actually called, in order (key + model visible in each). */
const calledUrls: string[] = [];

const stubFetch: typeof fetch = async (input) => {
  const url =
    typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  // The handler end-to-end check talks real HTTP on localhost.
  if (url.startsWith('http://127.0.0.1') || url.startsWith('http://localhost')) {
    return realFetch(input);
  }
  calledUrls.push(url);
  const next = scripted.shift();
  if (!next) throw new Error(`no scripted Gemini response left for ${url}`);
  return next;
};

function geminiAudioResponse(audioB64: string): Response {
  return new Response(
    JSON.stringify({
      candidates: [
        {
          content: {
            parts: [
              {
                inlineData: {
                  mimeType: 'audio/L16;codec=pcm;rate=24000',
                  data: audioB64,
                },
              },
            ],
          },
        },
      ],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function geminiErrorResponse(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { code: status, message } }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// Run-unique fake keys: keyState persists to data/key-state.json, so a
// second run must not inherit the first run's parks (a 401-parked key
// would be skipped as unusable and the failover assertions would fail).
const RUN_ID = Date.now().toString(36);
const fakeKey = (name: string): string => name + '-' + RUN_ID;

const FAKE_AUDIO_B64 = Buffer.from(new Int16Array([0, 1000, -1000, 0]).buffer).toString('base64');

async function main(): Promise<void> {
  resetKeyStateCacheForTests();
  const savedGeminiKeys = process.env.GEMINI_API_KEYS;
  const savedGeminiKey = process.env.GEMINI_API_KEY;
  globalThis.fetch = stubFetch;
  try {
    // 1. First key 429 -> second key 200: failover, exactly one success.
    await check('429 on first key fails over to second key', async () => {
      scripted = [
        geminiErrorResponse(429, 'Quota exceeded.'),
        geminiAudioResponse(FAKE_AUDIO_B64),
      ];
      calledUrls.length = 0;
      const result = await speakText('হ্যালো', {
        keys: [fakeKey('tts-key-a1'), fakeKey('tts-key-a2')],
        fetchImpl: stubFetch,
      });
      assert.strictEqual(result.audioBase64, FAKE_AUDIO_B64);
      assert.strictEqual(result.model, 'gemini-2.5-flash-preview-tts');
      assert.strictEqual(result.sampleRateHz, 24000);
      assert.strictEqual(calledUrls.length, 2);
      assert.ok(calledUrls[0].includes('key=tts-key-a1'), 'first attempt uses key 1');
      assert.ok(calledUrls[1].includes('key=tts-key-a2'), 'second attempt uses key 2');
      const parked = await getKeyState('gemini', fakeKey('tts-key-a1'));
      assert.strictEqual(parked?.status, 'cooldown');
    });

    // 2. First key 401 -> second key 200: bad key disabled, not retried.
    // R2-F05: a 401 means the key itself is invalid — TTS permanently
    // disables it like the chat path (router Phase 4A), not a 24 h park.
    await check('401 on first key disables it and fails over', async () => {
      scripted = [
        geminiErrorResponse(401, 'API key not valid.'),
        geminiAudioResponse(FAKE_AUDIO_B64),
      ];
      calledUrls.length = 0;
      const result = await speakText('হ্যালো', {
        keys: [fakeKey('tts-key-b1'), fakeKey('tts-key-b2')],
        fetchImpl: stubFetch,
      });
      assert.strictEqual(result.audioBase64, FAKE_AUDIO_B64);
      assert.strictEqual(calledUrls.length, 2);
      assert.ok(calledUrls[0].includes('key=tts-key-b1'));
      assert.ok(calledUrls[1].includes('key=tts-key-b2'));
      const parked = await getKeyState('gemini', fakeKey('tts-key-b1'));
      assert.strictEqual(parked?.status, 'disabled');
    });

    // 3. Primary model 500 on every key -> fallback model succeeds.
    await check('500 on primary model falls back to second TTS model', async () => {
      scripted = [
        geminiErrorResponse(500, 'Internal error.'),
        geminiErrorResponse(500, 'Internal error.'),
        geminiAudioResponse(FAKE_AUDIO_B64),
      ];
      calledUrls.length = 0;
      const result = await speakText('হ্যালো', {
        keys: [fakeKey('tts-key-d1'), fakeKey('tts-key-d2')],
        fetchImpl: stubFetch,
      });
      assert.strictEqual(result.model, 'gemini-2.5-pro-preview-tts');
      assert.strictEqual(calledUrls.length, 3);
      assert.ok(calledUrls[0].includes('gemini-2.5-flash-preview-tts'));
      assert.ok(calledUrls[2].includes('gemini-2.5-pro-preview-tts'));
    });

    // 4. All keys 429 on both models -> 429 after four attempts.
    await check('all keys 429 on both models throws 429', async () => {
      scripted = [
        geminiErrorResponse(429, 'Quota exceeded.'),
        geminiErrorResponse(429, 'Quota exceeded.'),
        geminiErrorResponse(429, 'Quota exceeded.'),
        geminiErrorResponse(429, 'Quota exceeded.'),
      ];
      calledUrls.length = 0;
      let caught: unknown = null;
      try {
        await speakText('হ্যালো', {
          keys: [fakeKey('tts-key-c1'), fakeKey('tts-key-c2')],
          fetchImpl: stubFetch,
        });
      } catch (err: unknown) {
        caught = err;
      }
      assert.ok(caught instanceof TtsUpstreamError, 'throws TtsUpstreamError');
      assert.strictEqual(caught.status, 429);
      assert.strictEqual(calledUrls.length, 4);
    });

    // 5. One successful call makes exactly one upstream request.
    await check('first key success makes exactly one upstream request', async () => {
      scripted = [geminiAudioResponse(FAKE_AUDIO_B64)];
      calledUrls.length = 0;
      const result = await speakText('হ্যালো', {
        keys: [fakeKey('tts-key-e1'), fakeKey('tts-key-e2')],
        fetchImpl: stubFetch,
      });
      assert.strictEqual(result.audioBase64, FAKE_AUDIO_B64);
      assert.strictEqual(calledUrls.length, 1);
      assert.ok(calledUrls[0].includes('key=tts-key-e1'));
    });

    // 6. No keys / empty text / unknown voice -> 400, no upstream call.
    await check('no keys throws 400 without calling Gemini', async () => {
      scripted = [];
      calledUrls.length = 0;
      let caught: unknown = null;
      try {
        await speakText('হ্যালো', { keys: [], fetchImpl: stubFetch });
      } catch (err: unknown) {
        caught = err;
      }
      assert.ok(caught instanceof TtsUpstreamError);
      assert.strictEqual(caught.status, 400);
      assert.strictEqual(calledUrls.length, 0);
    });

    await check('empty text throws 400', async () => {
      let caught: unknown = null;
      try {
        await speakText('   ', { keys: [fakeKey('tts-key-f1')], fetchImpl: stubFetch });
      } catch (err: unknown) {
        caught = err;
      }
      assert.ok(caught instanceof TtsUpstreamError);
      assert.strictEqual(caught.status, 400);
    });

    await check('unknown voice throws 400', async () => {
      let caught: unknown = null;
      try {
        await speakText('হ্যালো', {
          keys: [fakeKey('tts-key-f1')],
          voice: 'NotARealVoice',
          fetchImpl: stubFetch,
        });
      } catch (err: unknown) {
        caught = err;
      }
      assert.ok(caught instanceof TtsUpstreamError);
      assert.strictEqual(caught.status, 400);
    });

    // 7. Handler end-to-end over real local HTTP (stubbed Gemini).
    await check('handler returns audio, no key material in the response', async () => {
      process.env.GEMINI_API_KEYS = fakeKey('handler-key-1');
      process.env.GEMINI_API_KEY = '';
      scripted = [geminiAudioResponse(FAKE_AUDIO_B64)];
      calledUrls.length = 0;
      const app = express();
      app.use(express.json());
      app.post('/api/voice/speak', (req, res) => {
        void handleVoiceSpeak(req, res);
      });
      const server = createHttpServer(app);
      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          resolve();
        });
      });
      try {
        const port = (server.address() as AddressInfo).port;
        const base = `http://127.0.0.1:${String(port)}`;
        const res = await realFetch(`${base}/api/voice/speak`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: 'হ্যালো, আমি শুনছি।',
            conversationId: 'test-chat-tts',
            userText: 'হ্যালো বলো',
          }),
        });
        assert.strictEqual(res.status, 200);
        const body: unknown = await res.json();
        assert.strictEqual(asString(isRecord(body) ? body.audio : undefined), FAKE_AUDIO_B64);
        assert.strictEqual(
          isRecord(body) ? body.sampleRateHz : undefined,
          24000,
        );
        assert.strictEqual(
          isRecord(body) ? body.format : undefined,
          'pcm16',
        );
        assert.ok(
          !JSON.stringify(body).includes(fakeKey('handler-key-1')),
          'response must never contain a key',
        );

        const empty = await realFetch(`${base}/api/voice/speak`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        assert.strictEqual(empty.status, 400);

        const badVoice = await realFetch(`${base}/api/voice/speak`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: 'hi', voice: 'Nope' }),
        });
        assert.strictEqual(badVoice.status, 400);
      } finally {
        await new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        });
      }
    });
  } finally {
    globalThis.fetch = realFetch;
    if (savedGeminiKeys === undefined) delete process.env.GEMINI_API_KEYS;
    else process.env.GEMINI_API_KEYS = savedGeminiKeys;
    if (savedGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = savedGeminiKey;
  }

  if (failures.length) {
    console.error(`\nFAIL: ${String(failures.length)} of ${String(checks)} voice-tts checks failed:`);
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log(`PASS: ${String(checks)} voice-tts checks passed.`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
