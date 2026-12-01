// Voice reply playback — client side of POST /api/voice/speak.
//
// One shared AudioContext for the whole chat (created/resumed on a user
// gesture — browsers block autoplay otherwise — and reused for every
// reply), one AudioBufferSourceNode at a time, exactly-once completion.
// The server returns base64 PCM16 mono; keys and model names never reach
// the client — only audio bytes.
import { useSyncExternalStore } from 'react';

export interface SpeakOptions {
  voice?: string;
  /** Chat session id — lets the server record the voice turn in memory. */
  conversationId?: string;
  /** The user's text for this turn (same memory record). */
  userText?: string;
}

let audioCtx: AudioContext | null = null;
let currentSource: AudioBufferSourceNode | null = null;
let currentAbort: AbortController | null = null;
let speaking = false;
/** Generation counter: a stale speak's finally must never clear the
 * speaking flag of a newer speak that already started. */
let speakSeq = 0;

const listeners = new Set<() => void>();

function setSpeaking(value: boolean): void {
  if (speaking === value) return;
  speaking = value;
  listeners.forEach((l) => { l(); });
}

/** React binding for the speaking state (mic button + speaker buttons). */
export function useSpeaking(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      listeners.add(onChange);
      return () => { listeners.delete(onChange); };
    },
    () => speaking,
  );
}

export function isSpeaking(): boolean {
  return speaking;
}

interface WindowWithWebkitAudio extends Window {
  webkitAudioContext?: typeof AudioContext;
  AudioContext?: typeof AudioContext;
}

/** Create (or resume) the shared context. Call from a tap gesture —
 * VoiceInput does this when the mic is tapped — so the context is
 * already running when the agent's spoken reply arrives. */
export function ensureAudioContext(): AudioContext | null {
  try {
    if (!audioCtx) {
      const win = window as unknown as WindowWithWebkitAudio;
      const Ctor = win.AudioContext || win.webkitAudioContext;
      if (!Ctor) return null;
      audioCtx = new Ctor();
    }
    if (audioCtx.state === 'suspended') void audioCtx.resume().catch(() => undefined);
    return audioCtx;
  } catch {
    return null;
  }
}

/** Strip what must never be read aloud: code fences, HTML, markdown
 * markup. Returns '' when the reply has nothing speakable (code only). */
export function sanitizeForSpeech(text: string): string {
  return (text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/<[^>]*>/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, '$1')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim()
    .slice(0, 4000);
}

function base64ToFloat32(base64: string): Float32Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const pcm = new Int16Array(bytes.buffer);
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] / 32768;
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** Stop any in-flight speak: aborts the fetch and halts playback. */
export function stopSpeaking(): void {
  speakSeq += 1;
  try { currentAbort?.abort(); } catch { /* already settled */ }
  currentAbort = null;
  const source = currentSource;
  currentSource = null;
  if (source) {
    try { source.onended = null; source.stop(); } catch { /* already stopped */ }
  }
  setSpeaking(false);
}

/**
 * Fetch the spoken reply and play it. Resolves when playback ends (or
 * is stopped); rejects on fetch/HTTP/decode failure. Starting a new
 * speak stops the previous one. The completion settles exactly once —
 * stop() also fires onended, so a guard owns the settle.
 */
export async function speakReply(text: string, opts: SpeakOptions = {}): Promise<void> {
  const spoken = sanitizeForSpeech(text);
  if (!spoken) return;
  stopSpeaking();
  const ctx = ensureAudioContext();
  if (!ctx) throw new Error('Audio playback is not available in this browser.');
  const abort = new AbortController();
  currentAbort = abort;
  const seq = speakSeq;
  let source: AudioBufferSourceNode | null = null;
  setSpeaking(true);
  try {
    const res = await fetch('/api/voice/speak', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: spoken,
        ...(opts.voice ? { voice: opts.voice } : {}),
        ...(opts.conversationId ? { conversationId: opts.conversationId } : {}),
        ...(opts.userText ? { userText: opts.userText } : {}),
      }),
      signal: abort.signal,
    });
    const data: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const message = (isRecord(data) ? asString(data.error) : undefined) || 'Voice reply failed.';
      throw new Error(message);
    }
    const audioBase64 = isRecord(data) ? asString(data.audio) : undefined;
    const sampleRate =
      isRecord(data) && typeof data.sampleRateHz === 'number' && data.sampleRateHz > 0
        ? data.sampleRateHz
        : 24000;
    if (!audioBase64) throw new Error('Voice reply contained no audio.');
    // Stopped while fetching (stopSpeaking bumps the generation) — do
    // not start playback. The generation counter is the live check: the
    // AbortSignal's `aborted` flag is narrowed to false by control flow
    // after the first check, so it cannot see a stop here.
    if (speakSeq !== seq) return;
    const samples = base64ToFloat32(audioBase64);
    const buffer = ctx.createBuffer(1, samples.length, sampleRate);
    buffer.copyToChannel(samples as Float32Array<ArrayBuffer>, 0);
    if (ctx.state === 'suspended') await ctx.resume().catch(() => undefined);
    if (speakSeq !== seq) return;
    // The source is created outside the promise so the finally block can
    // compare against a plain local — a source assigned only inside the
    // executor is narrowed to null by control flow after the await.
    source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    currentSource = source;
    const started = source;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      started.onended = finish;
      try {
        started.start();
      } catch {
        finish();
      }
    });
  } finally {
    if (currentAbort === abort) currentAbort = null;
    // Only clear the source this call owns — a newer speak may already
    // have replaced it, and its onended must stay live.
    const owned = currentSource;
    if (owned && owned === source) {
      owned.onended = null;
      currentSource = null;
    }
    // Only this generation may clear the flag — a newer speak that
    // started while this one settled keeps speaking=true.
    if (seq === speakSeq) setSpeaking(false);
  }
}
