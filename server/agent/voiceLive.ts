// Voice Live proxy — Slice B of the website-builder site calling system.
//
// The server holds a WebSocket to Google's Gemini Live API (`ai.live.connect`)
// and relays audio + transcripts to/from the browser over WS /api/voice/live.
// API keys NEVER leave the server: the browser only ever sees relayed audio,
// transcripts and status messages.
//
// Design doc: ~/workspace/wba-site-calling/docs/voice-calling-design.md
// (endpoint shapes, failover reuse, file list). Reference: the Nexus-ai6 app
// calling system, FIXED design (20 s setup watchdog, cancellation handlers,
// mic-leak / lease-release on every close path) — not its bugs.
//
// Wire protocol (browser <-> this server; the client in
// src/lib/liveCall.ts implements exactly this contract — audit A20 C3:
// the two sides used to speak different dialects and every transcript /
// speaking / barge-in message was dropped):
//   browser -> server (JSON):
//     { type: 'config', conversationId?: string }   // first message, optional
//     { type: 'audio', data: '<base64 PCM16 mono 16 kHz>' }
//     { type: 'mute', muted: boolean }             // R1 voice M1: server
//       drops audio frames while muted; the client re-sends it on
//       re-connect while still muted
//     { type: 'end' }                              // client ends the call
//   server -> browser (JSON):
//     { type: 'ready' }                            // Live session is open
//     { type: 'audio', data: '<base64 PCM16>', mimeType, sampleRate: 24000 }
//     { type: 'transcript', role: 'user' | 'model', text, final: true, turnId }
//       // final transcripts carry the turnId dedupe key; the same shape
//       // with final: false is the LIVE interim text, sent as each
//       // transcription fragment arrives so the UI shows words AS they
//       // are spoken (user bar #2/#3), not only at turn end.
//     { type: 'speaking', speaking: boolean }       // model audio started / ended
//     { type: 'interrupted' }                      // barge-in: stop playback
//     { type: 'turn-complete' }
//     { type: 'status', message }                  // e.g. wake-retry notice
//     { type: 'error', code, message, fallback: 'push-to-talk' }
//       // code 'pool-full' (cap reached) is sent as a pre-close message
//       // and the socket then closes with code 1013 — the client fails
//       // fast on it instead of burning wake-retries (audit A20 M78).
//     { type: 'ended', reason }
//   No message in either direction ever carries an API key or a model name.
//
// Recording ownership (audit A20 M77 — decided BEFORE the C3 protocol
// fix, revised for user bar #7): the SERVER owns the durable
// server-side record (saveChatTurn + recordTurn at close, exactly once).
// The client mirrors each final transcript into the UI session
// (IndexedDB) exactly like a typed turn, so the call stays in the open
// chat after reload — one copy per store, no visible duplication (the
// UI reads IndexedDB only; the server file feeds memory/handoff).
// Dedupe key: every final transcript carries `turnId`
// (`live-<sessionId>-<role>-<n>-<hash of the text>`, `n` the per-session
// turn counter — R1 voice H1); the client skips a turnId it already
// displayed, and the server's close-time save runs once per session
// by construction.
//
// Auth: WS cannot set an Authorization header, so the upgrade is accepted on
// the paired `nexus_auth` cookie (same credential as /api/*) or — only as a
// retry after the server closes a no-auth upgrade with close code 4401
// (R2 voice N3) — a `?token=` query param, checked with
// checkServerAuthToken. The token is never logged (req.url is never logged
// on this path).
//
// Failover: keys come from the modelChain pool (env + dashboard + secrets
// pool — the same list the chat chain uses) via readGeminiKeysFromStores,
// never the single-key geminiService client. Each attempt leases its key
// (10-min keyState lease); on 401 the key is parked 24 h, on 429 it is
// parked per keyState rules, and the next key/model is tried. A call never
// dies on one model's failure: models are tried in VOICE_LIVE_MODELS order
// (free models only), keys within each model, with bounded retries inside
// the 20 s setup watchdog.
//
// Render Free sleep: the server-side connect retries transient failures with
// backoff inside the watchdog budget; the wake itself is the client's job —
// the Slice-3 client retries the WS connect like LiveBrowserPanel retries
// the browser worker (3x, 5 s / 15 s / 30 s), which wakes a sleeping server.
//
// Recording: at session end, when any transcript exists, the full transcript
// is saved with saveChatTurn (the normal chat-history path, so it is never
// lost) and then recordChatTurn once (toolsUsed: ['voice-live'] so the turn
// is actually recorded — a casual no-work turn would otherwise record
// nothing). Both calls are best-effort and never throw into close().
// OWNERSHIP (audit A20 M77, revised for user bar #7): the server is
// the owner of the durable SERVER-SIDE record — the client mirrors each
// final transcript into the UI session (IndexedDB) exactly like a typed
// turn, so the call stays in the open chat after reload. One copy per
// store; the client dedupes by turnId.
//
// Concurrency: one Live session per browser connection, capped at 4
// (Render Free, 512 MB — same as the browser-worker tab cap). Extras get
// a pre-close { type: 'error', code: 'pool-full' } over the accepted
// upgrade, then close 1013 (audit A20 M78) — never a bare 503, which a
// browser WebSocket cannot tell from a sleeping server. SIGTERM closes
// live sessions first (server.ts calls closeAllVoiceLiveSessions() in
// gracefulShutdown).
import http from 'node:http';
import type { Duplex } from 'node:stream';
import {
  GoogleGenAI,
  Modality,
  type LiveConnectConfig,
  type LiveSendClientContentParameters,
  type LiveSendRealtimeInputParameters,
  type LiveServerMessage,
} from '@google/genai';
import { WebSocketServer, WebSocket } from 'ws';
import { checkServerAuthToken, SERVER_AUTH_COOKIE } from '../auth.ts';
import { readGeminiKeysFromStores } from './modelChain.ts';
import {
  isKeyUsable,
  isKeyOverDailyBudget,
  leaseKey,
  releaseKey,
  recordKeySuccess,
  recordKeyFailure,
  disableKey,
  INVALID_KEY_MESSAGE,
  KEY_LEASE_TTL_MS,
} from './keyState.ts';
import { saveChatTurn } from './memory.ts';
import { recordChatTurn } from './perChatMemory.ts';
import { ensureSessionAccess, ownerKeyForPairing } from './sessionOwnership.ts';
import { isPairingRevoked, isOwnerPairing } from './pairingRegistry.ts';
import { resolvePairingId } from '../auth.ts';

export const VOICE_LIVE_PATH = '/api/voice/live';
/** Free Live models only, in try order (design doc). No paid model anywhere.
 * gemini-4-live is the new primary — verified FREE on the API free tier
 * (Google pricing page, released 2 Dec 2026). User's AI Studio
 * rate-limits table (his account, no billing, 2026-12-03): the whole
 * Live family is Unlimited RPM/RPD; TPM 65K for all four models below
 * (gemini-4-live, gemini-3.8-live, gemini-3.8-live-extended-thinking,
 * gemini-3.1-flash-live-preview). 3.1 Flash Live Preview stays LAST as
 * the fallback. */
export const VOICE_LIVE_MODELS: readonly string[] = [
  'gemini-4-live',
  'gemini-3.8-live',
  'gemini-3.8-live-extended-thinking',
  'gemini-3.1-flash-live-preview',
];
/** Live transcription model (also a Live API / WebSocket model, NOT a
 * generateContent model). Available for a future live transcription
 * session; the existing /api/voice/transcribe keeps using Groq Whisper
 * as its default — this list never replaces it. User's AI Studio
 * rate-limits table (his account, no billing, 2026-12-03): Unlimited
 * RPM/RPD, TPM 20K — same as the Live Translate models. */
export const VOICE_TRANSCRIBE_LIVE_MODELS: readonly string[] = [
  'gemini-3.5-transcribe-live',
];
/** V1 (app fix): setup must complete in 20 s or the call fails over to
 * push-to-talk instead of hanging on "connecting" forever. */
export const VOICE_LIVE_SETUP_WATCHDOG_MS = 20_000;
/** Render Free cap: same as the browser-worker tab cap. */
export const VOICE_LIVE_MAX_SESSIONS = 4;
/** R2 MEMORY F9: voice transcripts used to accumulate unboundedly for
 * the session lifetime (every turn pushed, nothing ever trimmed). Keep
 * only the last 200 turns per side — the full transcript is already
 * saved turn-by-turn to chat history via saveChatTurn, so trimming
 * the in-memory copy loses nothing the user can re-read. */
export const VOICE_LIVE_MAX_TRANSCRIPT_TURNS = 200;
/** R3 MEMORY M3: the 200-line cap bounded the COUNT, not the bytes —
 * `pendingUser` / `pendingAssistant` are plain string concatenations
 * flushed only on turnComplete/interrupted, so one turn that never
 * completes (long monologue, rambling model output) grew them without
 * bound, and each flushed line was one whole turn's text. Cap the
 * pending turn at 16 KB (further text in the same turn is dropped,
 * marked once) and each stored line at 8 KB, matching
 * CHAT_MAX_MESSAGE_CHARS in memory.ts. Worst case retained per session
 * is now 200 × 8 KB per side ≈ 1.6 MB, and the close-time join of both
 * sides is bounded by the same 200 × 8 KB (saveChatTurn then truncates
 * the joined text to 8 KB for storage). */
export const VOICE_LIVE_MAX_PENDING_CHARS = 16 * 1024;
export const VOICE_LIVE_MAX_TRANSCRIPT_LINE_CHARS = 8 * 1024;
/** R3 MEMORY M3: append `addition` to a pending turn transcript without
 * letting it grow past `VOICE_LIVE_MAX_PENDING_CHARS`. Once the cap is
 * hit the turn is marked truncated and further text in the same turn is
 * dropped — a monologue that never completes cannot grow the string
 * without bound.
 *
 * R1 voice L4: the fragments are ASSUMED incremental (each one the next
 * piece of the turn), but no live call was ever run from the sandbox to
 * confirm the Live API's streaming semantics — if it ever sends
 * cumulative text, a plain `+=` doubles/garbles the transcript. Guard
 * both shapes here (this covers all three append sites — modelTurn
 * part.text, inputTranscription, outputTranscription):
 *  - cumulative: the new fragment already contains everything so far
 *    -> it REPLACES the pending text instead of appending to it;
 *  - exact re-send: the fragment is already the pending tail (longer
 *    than one char) -> drop it.
 * A genuine repeat inside one turn still appends: a real continuation
 * carries its leading space/punctuation, so it is never exactly the
 * pending tail. */
export function appendCappedTranscript(current: string, addition: string): string {
  if (!addition) return current;
  if (current.endsWith('…[turn transcript truncated]')) return current;
  if (addition.startsWith(current)) return capTranscriptText(addition);
  if (addition.length > 1 && current.endsWith(addition)) return current;
  return capTranscriptText(current + addition);
}

/** Cap one pending-turn string at VOICE_LIVE_MAX_PENDING_CHARS, marking
 * it truncated once the cap is hit (see appendCappedTranscript). */
function capTranscriptText(text: string): string {
  const cap = VOICE_LIVE_MAX_PENDING_CHARS;
  if (text.length <= cap) return text;
  return `${text.slice(0, cap)}\n…[turn transcript truncated]`;
}

/** R3 MEMORY M3: cap one stored transcript line at 8 KB (the same
 * bound memory.ts stores per message). */
export function truncateTranscriptLine(line: string): string {
  if (line.length <= VOICE_LIVE_MAX_TRANSCRIPT_LINE_CHARS) return line;
  return `${line.slice(0, VOICE_LIVE_MAX_TRANSCRIPT_LINE_CHARS)}\n…[line truncated to ${String(VOICE_LIVE_MAX_TRANSCRIPT_LINE_CHARS / 1024)} KB]`;
}

/** Per-pairing share of the live-call cap (S18-M3, R1): one second
 * pairing holding all 4 sessions used to lock the owner out — the
 * same starvation shape H8 fixed for browser tabs. */
export const VOICE_LIVE_MAX_SESSIONS_OTHER = 2;

/** Audit A20 M74: the key lease (10 min) is never refreshed during a
 * live call, so after 10 minutes another session can lease the same key
 * mid-call. Re-lease every 5 min while live (same holder, same key —
 * leaseKey refreshes for the holder that already holds it). */
export const VOICE_LIVE_LEASE_HEARTBEAT_MS = 5 * 60 * 1000;

/** Close code sent when the pool is full (audit A20 M78): the upgrade is
 * accepted, a pre-close { type: 'error', code: 'pool-full' } is sent, and
 * the socket closes with this code so the client can tell a full pool
 * from a sleeping server and fail fast instead of wake-retrying. */
export const VOICE_LIVE_POOL_FULL_CLOSE_CODE = 1013;

/** R2 voice N3: close code sent when the WS upgrade carries no usable
 * auth (no paired cookie, no valid `?token=`). A browser WebSocket
 * cannot see an HTTP status, so — like the pool-full path above — the
 * upgrade is ACCEPTED and the socket closes at once with this code, so
 * the client can tell "unauthenticated" from a sleeping server and
 * retry ONCE with the stored token instead of burning wake-retries.
 * Must match LIVE_UNAUTHENTICATED_CLOSE_CODE in src/lib/liveCall.ts
 * (pinned by test-r2-voice-fixes.ts). */
export const VOICE_LIVE_UNAUTHENTICATED_CLOSE_CODE = 4401;

/** Dedupe key for one final transcript line (audit A20 M77): the session
 * id + the speaking side + a hash of the text. R1 voice H1: a per-session
 * turn counter (`n`, monotonically increasing per final transcript)
 * distinguishes distinct turns with identical text — without it, saying
 * "হ্যাঁ" twice in one call shared one turnId and the client skipped the
 * second turn. The hash stays so a REPLAY of the same turn (same `n`,
 * same text) still dedupes. */
export function voiceTurnId(sessionId: string, role: 'user' | 'model', text: string, turnNumber?: number): string {
  let hash = 5381;
  const input = `${sessionId}|${role}|${text}`;
  for (let i = 0; i < input.length; i += 1) {
    hash = ((hash << 5) + hash + input.charCodeAt(i)) | 0;
  }
  const hex = (hash >>> 0).toString(16);
  return turnNumber === undefined
    ? `live-${sessionId}-${role}-${hex}`
    : `live-${sessionId}-${role}-${String(turnNumber)}-${hex}`;
}

/** Live-call cap for one owner key (4 for the owner — legacy caller
 * or an owner pairing, R3 S01 C-1 — 2 else). */
export function voiceLiveCapFor(ownerKey: string): number {
  return ownerKey === 'legacy' || isOwnerPairing(ownerKey) ? VOICE_LIVE_MAX_SESSIONS : VOICE_LIVE_MAX_SESSIONS_OTHER;
}

/** The conversation a call records into when the client names none:
 * the shared 'default' for the legacy owner, an owner-scoped id for
 * every other pairing — a second pairing must never land in the
 * owner's shared conversation. */
export function voiceDefaultConversationId(ownerKey: string): string {
  const owner = ownerKey || 'legacy';
  return owner === 'legacy' ? 'default' : `voice-${owner}`;
}

/**
 * Bind a client-supplied conversationId to the caller's pairing
 * (S18-M3, R1): the id must belong to the caller (first use claims it,
 * like the chat route). Returns the id to record into, or null when
 * the id belongs to another pairing — including the shared 'default',
 * which is legacy-only even when it has never been claimed. A null
 * result must never fall through to the shared conversation.
 */
export function bindVoiceConversationId(
  requested: string | undefined,
  ownerKey: string,
): string | null {
  const owner = ownerKeyForPairing(ownerKey);
  if (!requested || !requested.trim()) return voiceDefaultConversationId(owner);
  const id = requested.trim().slice(0, 128);
  if (id === 'default' && owner !== 'legacy') return null;
  if (!ensureSessionAccess(id, owner)) return null;
  return id;
}
export const VOICE_LIVE_INPUT_SAMPLE_RATE = 16000;
export const VOICE_LIVE_OUTPUT_SAMPLE_RATE = 24000;
/** Backoff between full key/model rounds, inside the watchdog budget. */
export const VOICE_LIVE_RETRY_DELAYS_MS: readonly number[] = [3000, 7000];
/** Largest single audio chunk accepted from the browser (~2 s of 16 kHz
 * mono PCM16). Oversize chunks are dropped, never buffered unboundedly. */
const MAX_AUDIO_CHUNK_BYTES = 64000;

const VOICE_LIVE_SYSTEM_INSTRUCTION =
  'You are the voice interface of this website-builder agent. ' +
  'The user speaks Bengali (Bangla) — reply in Bengali unless they speak English. ' +
  'Keep replies short and spoken-friendly: one or two sentences at a time.';

// ---------------------------------------------------------------------------
// Inbound Live message (structural subset — the real SDK message is mapped
// onto this, and tests stub it with plain objects).
// ---------------------------------------------------------------------------
export interface LiveInboundMessage {
  setupComplete?: boolean;
  serverContent?: {
    modelTurn?: {
      parts?: Array<{
        inlineData?: { mimeType?: string; data?: string };
        text?: string;
      }>;
    };
    turnComplete?: boolean;
    interrupted?: boolean;
    inputTranscription?: { text?: string };
    outputTranscription?: { text?: string };
  };
}

function mapLiveServerMessage(msg: LiveServerMessage): LiveInboundMessage {
  const sc = msg.serverContent;
  const out: LiveInboundMessage = {};
  if (msg.setupComplete) out.setupComplete = true;
  if (!sc) return out;
  out.serverContent = {
    modelTurn: sc.modelTurn
      ? {
          parts: (sc.modelTurn.parts ?? []).map((p) => ({
            inlineData: p.inlineData
              ? { mimeType: p.inlineData.mimeType, data: p.inlineData.data }
              : undefined,
            text: p.text,
          })),
        }
      : undefined,
    turnComplete: sc.turnComplete ?? undefined,
    interrupted: sc.interrupted ?? undefined,
    inputTranscription: sc.inputTranscription?.text
      ? { text: sc.inputTranscription.text }
      : undefined,
    outputTranscription: sc.outputTranscription?.text
      ? { text: sc.outputTranscription.text }
      : undefined,
  };
  return out;
}

// ---------------------------------------------------------------------------
// Error classification — the SDK throws plain Errors whose message may
// carry the HTTP status; props win over message sniffing.
// R3 F-10: the message-sniff fallback used to take ANY bare 401/429/…
// in the text — a transcript fragment merely mentioning 401
// permanently disabled the key via disableKey below. Only a real
// HTTP-error phrase may now yield a status from the message.
// ---------------------------------------------------------------------------
export function classifyLiveError(err: unknown): { status?: number; message: string } {
  const e = err as { status?: unknown; code?: unknown; message?: unknown } | null;
  const message = typeof e?.message === 'string' && e.message ? e.message : 'Live error';
  let status: number | undefined;
  if (typeof e?.status === 'number') status = e.status;
  else if (typeof e?.code === 'number') status = e.code;
  else {
    // R3 F-10: HTTP-error phrasing only — "status 401", "HTTP 401",
    // "error 401", "401 Unauthorized" (or the matching reason phrase
    // for the others). A bare 401 in free-form text (a transcript
    // fragment, a request id, "after 401 attempts") must NOT disable
    // the key, so it leaves status undefined here.
    const m =
      /(?:http(?:\s+error)?|status(?:\s+code)?|error)\b[^0-9a-z]{0,30}?(401|429|404|500|502|503)\b/i.exec(message) ??
      /\b(401|429|404|500|502|503)\b\s*(unauthorized|too many requests|not found|internal server error|bad gateway|service unavailable)\b/i.exec(message);
    if (m) status = Number(m[1]);
  }
  return { status, message };
}

// ---------------------------------------------------------------------------
// Injectable dependencies (production defaults below; tests inject fakes so
// no real key, file, or Google socket is ever touched by the test file).
// ---------------------------------------------------------------------------
export interface LiveKeyStore {
  isUsable(apiKey: string): Promise<boolean>;
  isOverBudget(apiKey: string): Promise<boolean>;
  lease(apiKey: string, holder: string): Promise<boolean>;
  release(apiKey: string, holder: string): Promise<void>;
  recordSuccess(apiKey: string): Promise<void>;
  recordFailure(apiKey: string, status?: number, message?: string | null): Promise<void>;
}

export const defaultLiveKeyStore: LiveKeyStore = {
  isUsable: (key) => isKeyUsable('gemini', key),
  isOverBudget: (key) => isKeyOverDailyBudget('gemini', key),
  lease: (key, holder) => leaseKey('gemini', key, holder, KEY_LEASE_TTL_MS),
  release: (key, holder) => releaseKey('gemini', key, holder),
  recordSuccess: (key) => recordKeySuccess('gemini', key).then(() => undefined),
  recordFailure: (key, status, message) =>
    recordKeyFailure('gemini', key, { status, message })
      .then(async () => {
        // R2-F05: a 401 means the key itself is invalid — the chat path
        // permanently disables such keys (router Phase 4A); a 24 h park
        // here would keep retrying a dead key every day.
        if (status === 401) await disableKey('gemini', key, INVALID_KEY_MESSAGE).catch(() => undefined);
      })
      .then(() => undefined),
};

export interface LiveRecorder {
  /** Normal chat-history path (saveChatTurn) — the transcript survives. */
  saveTurn(conversationId: string, userText: string, assistantText: string): Promise<void>;
  /** Per-chat memory (recordChatTurn, once per session). Audit A20 H35,
   * two layers: the caller forwards its owner key so the merge branch's
   * recordChatTurn can enforce per-chat ownership (memory cluster,
   * 42360cc — a call with no owner defaults to 'legacy' and is silently
   * refused for a paired owner's conversation). The session passes its
   * ownerKey here; the default recorder forwards it as opts.ownerKey. */
  recordTurn(conversationId: string, userText: string, assistantText: string, ownerKey?: string): Promise<void>;
}

export const defaultLiveRecorder: LiveRecorder = {
  saveTurn: (conversationId, userText, assistantText) =>
    saveChatTurn(conversationId, userText, assistantText),
  recordTurn: (conversationId, userText, assistantText, ownerKey) =>
    recordChatTurn(conversationId, {
      userText,
      assistantText,
      toolsUsed: ['voice-live'],
    }, { ownerKey }).then(() => undefined),
};

export interface LiveSessionHandle {
  sendRealtimeInput(params: LiveSendRealtimeInputParameters): void;
  sendClientContent(params: LiveSendClientContentParameters): void;
  close(): void;
}

export interface LiveConnectCallbacks {
  onopen?: () => void;
  onmessage: (msg: LiveInboundMessage) => void;
  onerror?: (err: Error) => void;
  onclose?: () => void;
}

export interface LiveConnectInput {
  apiKey: string;
  model: string;
  config: LiveConnectConfig;
  callbacks: LiveConnectCallbacks;
}

export type LiveConnectFn = (input: LiveConnectInput) => Promise<LiveSessionHandle>;

export function defaultLiveConnect(input: LiveConnectInput): Promise<LiveSessionHandle> {
  const ai = new GoogleGenAI({ apiKey: input.apiKey });
  return ai.live
    .connect({
      model: input.model,
      config: input.config,
      callbacks: {
        onopen: () => {
          input.callbacks.onopen?.();
        },
        onmessage: (msg: LiveServerMessage) => {
          input.callbacks.onmessage(mapLiveServerMessage(msg));
        },
        onerror: (e) => {
          input.callbacks.onerror?.(new Error(e.message || 'Live connection error'));
        },
        onclose: () => {
          input.callbacks.onclose?.();
        },
      },
    })
    .then((session) => ({
      sendRealtimeInput: (params) => {
        session.sendRealtimeInput(params);
      },
      sendClientContent: (params) => {
        session.sendClientContent(params);
      },
      close: () => {
        session.close();
      },
    }));
}

export interface VoiceLiveOptions {
  watchdogMs?: number;
  retryDelaysMs?: readonly number[];
  maxSessions?: number;
  /** Audit A20 M74 test seam: lease re-lease interval while live
   * (defaults to VOICE_LIVE_LEASE_HEARTBEAT_MS). */
  leaseHeartbeatMs?: number;
  models?: readonly string[];
  listKeys?: () => Promise<string[]>;
  keyStore?: LiveKeyStore;
  connectLive?: LiveConnectFn;
  recorder?: LiveRecorder;
}

interface ResolvedDeps {
  watchdogMs: number;
  retryDelaysMs: readonly number[];
  maxSessions: number;
  leaseHeartbeatMs: number;
  models: readonly string[];
  listKeys: () => Promise<string[]>;
  keyStore: LiveKeyStore;
  connectLive: LiveConnectFn;
  recorder: LiveRecorder;
}

function resolveDeps(options: VoiceLiveOptions): ResolvedDeps {
  return {
    watchdogMs: options.watchdogMs ?? VOICE_LIVE_SETUP_WATCHDOG_MS,
    retryDelaysMs: options.retryDelaysMs ?? VOICE_LIVE_RETRY_DELAYS_MS,
    maxSessions: options.maxSessions ?? VOICE_LIVE_MAX_SESSIONS,
    leaseHeartbeatMs: options.leaseHeartbeatMs ?? VOICE_LIVE_LEASE_HEARTBEAT_MS,
    models: options.models ?? VOICE_LIVE_MODELS,
    listKeys: options.listKeys ?? readGeminiKeysFromStores,
    keyStore: options.keyStore ?? defaultLiveKeyStore,
    connectLive: options.connectLive ?? defaultLiveConnect,
    recorder: options.recorder ?? defaultLiveRecorder,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Auth for the WS upgrade: paired cookie first, else `?token=` — but ONLY
// as a retry after a 4401 close (R2 voice N3). Browsers cannot set an
// Authorization header on a WebSocket handshake. req.url is NEVER
// logged — it may contain the token.
//
// R1 L6 (ACCEPTED RISK — documented, not rebuilt), CORRECTED in R2 (N3):
// the ?token= fallback puts the install-wide server token in the URL. The
// cookie path is primary and is what browsers use; the query path exists
// only for non-browser WS clients that cannot send the cookie, AND for a
// browser whose cookie is absent — the client first connects WITHOUT the
// token, and only appends ?token= after the server closes that upgrade
// with code 4401 (unauthenticated). A paired browser with a valid cookie
// therefore NEVER sends ?token=. (The R1 record claimed the query path
// was fallback-only, but the shipped client sent ?token= on EVERY
// connect — R2 N3 makes the record true.)
// A ?token= URL must NEVER be shared, pasted into chat/logs/tickets,
// bookmarked, or recorded by a proxy/CDN in front of the site — anyone
// holding it bypasses the server lock until SERVER_AUTH_TOKEN is rotated.
// The one-time upgrade-ticket alternative was considered and deliberately
// NOT built (carried as accepted risk): the exposure requires the URL
// itself to leak, and the cookie already covers every browser client.
// This auth is also reused by the screencast proxy
// (liveScreencastProxy.ts) — the same warning applies there.
// ---------------------------------------------------------------------------
export function checkVoiceLiveAuth(req: {
  headers: { cookie?: string | string[] };
  url?: string;
}): boolean {
  const rawCookie = Array.isArray(req.headers.cookie) ? req.headers.cookie.join('; ') : req.headers.cookie || '';
  for (const part of rawCookie.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    let value = '';
    try {
      value = decodeURIComponent(part.slice(idx + 1).trim());
    } catch {
      continue;
    }
    if (part.slice(0, idx).trim() === SERVER_AUTH_COOKIE && checkServerAuthToken(value)) return true;
  }
  try {
    const token = new URL(req.url || '', 'http://localhost').searchParams.get('token') || '';
    if (token && checkServerAuthToken(token)) return true;
  } catch {
    /* malformed URL — unauthenticated */
  }
  return false;
}

// ---------------------------------------------------------------------------
// One browser connection <-> one Live session.
// ---------------------------------------------------------------------------
export type VoiceLiveState = 'connecting' | 'live' | 'closed';

export class VoiceLiveSession {
  readonly id: string;
  private readonly holder: string;
  private readonly socket: WebSocket;
  private readonly deps: ResolvedDeps;
  private state: VoiceLiveState = 'connecting';
  private liveHandle: LiveSessionHandle | null = null;
  private leasedKey: string | null = null;
  private watchdog: NodeJS.Timeout | null = null;
  /** Audit A20 M74: re-lease timer while live (cleared on every close). */
  private leaseHeartbeat: NodeJS.Timeout | null = null;
  /** Audit A20 C3: the client drives its speaking UI from this — true
   * from the first model-audio part until turn-complete / interrupted. */
  private speaking = false;
  private setupWaiter: ((result: { ok: boolean; status?: number; message?: string }) => void) | null = null;
  /** R4 voice R4-1 / R5 voice R5-1: attempt epoch — incremented per
   * attemptConnect, so a late message/handle/error/close from an
   * already-failed attempt can be told apart from the current
   * attempt's (see attemptConnect / onLiveMessage). Every callback
   * the attempt registers captures its epoch and ignores the event
   * when it is no longer current. */
  private setupEpoch = 0;
  private ready = false;
  private conversationId = 'default';
  private readonly ownerKey: string;
  private userLines: string[] = [];
  private assistantLines: string[] = [];
  private pendingUser = '';
  private pendingAssistant = '';
  /** R1 voice H1: per-session final-transcript counter, fed into
   * voiceTurnId so identical repeated utterances get distinct ids. */
  private turnSeq = 0;
  /** R1 voice M1: set by the client's { type: 'mute' } message — audio
   * frames are dropped while muted (defence in depth: the client also
   * gates its mic frames, but a muted client that reconnects must not
   * stream until it re-sends its mute state). */
  private muted = false;

  constructor(socket: WebSocket, options: VoiceLiveOptions = {}, conversationId?: string, ownerKey?: string) {
    this.socket = socket;
    this.deps = resolveDeps(options);
    this.id = `live-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    this.holder = `voice-live:${this.id}`;
    this.ownerKey = ownerKeyForPairing(ownerKey);
    // R1 M2: the default key list is the SESSION owner's pool — a live
    // call must not burn another pairing's dashboard/secrets keys (the
    // bare readGeminiKeysFromStores default is env-only since R3 L1).
    // A caller-supplied listKeys (tests) is used as-is.
    if (!options.listKeys) {
      this.deps.listKeys = () => readGeminiKeysFromStores(this.ownerKey);
    }
    // S18-M3: a foreign conversationId never lands here — an unusable
    // id falls back to the caller's own default conversation.
    this.conversationId = bindVoiceConversationId(conversationId, this.ownerKey)
      ?? voiceDefaultConversationId(this.ownerKey);
  }

  getState(): VoiceLiveState {
    return this.state;
  }

  getOwnerKey(): string {
    return this.ownerKey;
  }

  getConversationId(): string {
    return this.conversationId;
  }

  isClosed(): boolean {
    return this.state === 'closed';
  }

  // -- setup ---------------------------------------------------------------
  async start(): Promise<void> {
    this.armWatchdog();
    const result = await this.connectWithFailover();
    if (this.isClosed()) return;
    if (result.ok) return; // ready: setupComplete cleared the watchdog
    await this.failSetup(result.code, result.message);
  }

  private armWatchdog(): void {
    this.clearWatchdog();
    this.watchdog = setTimeout(() => {
      void this.failSetup(
        'setup-timeout',
        'Live session did not open within 20 s — falling back to push-to-talk.',
      );
    }, this.deps.watchdogMs);
  }

  private clearWatchdog(): void {
    if (this.watchdog) {
      clearTimeout(this.watchdog);
      this.watchdog = null;
    }
  }

  private liveConfig(): LiveConnectConfig {
    return {
      responseModalities: [Modality.AUDIO],
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      systemInstruction: { parts: [{ text: VOICE_LIVE_SYSTEM_INSTRUCTION }] },
    };
  }

  /**
   * Try every (model, key) pair until one opens, retrying whole rounds with
   * backoff while the watchdog budget remains. Returns the first failure
   * reason when the budget is spent or no usable key exists at all.
   */
  private async connectWithFailover(): Promise<
    { ok: true } | { ok: false; code: string; message: string }
  > {
    const deadline = Date.now() + this.deps.watchdogMs;
    let round = 0;
    /** Audit A20 L90: "no keys" must mean no keys are configured — when
     * keys exist but every one is unusable / over budget / leased by
     * another holder, the user is told the keys are busy, not missing. */
    let anyKeysListed = false;
    for (;;) {
      let keys: string[] = [];
      try {
        keys = await this.deps.listKeys();
      } catch (err) {
        console.error('[voice-live] Could not list Gemini keys:', err);
      }
      if (keys.length > 0) anyKeysListed = true;
      let triedAny = false;
      for (const model of this.deps.models) {
        for (const key of keys) {
          if (this.isClosed() || Date.now() >= deadline) {
            return { ok: false, code: 'setup-timeout', message: 'Live session did not open within 20 s — falling back to push-to-talk.' };
          }
          if (!(await this.deps.keyStore.isUsable(key).catch(() => false))) continue;
          if (await this.deps.keyStore.isOverBudget(key).catch(() => false)) continue;
          if (!(await this.deps.keyStore.lease(key, this.holder).catch(() => false))) continue;
          this.leasedKey = key;
          triedAny = true;
          const attempt = await this.attemptConnect(key, model, deadline);
          if (this.isClosed()) return { ok: false, code: 'closed', message: 'Session closed.' };
          if (attempt.ok) return { ok: true };
          // Failed attempt: close the half-open Live session so its late
          // messages can never mark a later attempt ready.
          const stale = this.liveHandle;
          this.liveHandle = null;
          try {
            stale?.close();
          } catch {
            /* already closed */
          }
          // 401/429 (or any failure): park the key per keyState rules and
          // move on — the call must never die on one key/model.
          await this.deps.keyStore
            .recordFailure(key, attempt.status, attempt.message)
            .catch(() => undefined);
          await this.releaseLease();
          if (Date.now() >= deadline) {
            return { ok: false, code: 'setup-timeout', message: 'Live session did not open within 20 s — falling back to push-to-talk.' };
          }
        }
      }
      if (!triedAny) {
        // Audit A20 L90: distinguish "no key configured" from "keys
        // exist but all are busy / cooling down".
        if (!anyKeysListed) {
          return {
            ok: false,
            code: 'no-keys',
            message: 'No usable Gemini key is configured for live calls.',
          };
        }
        return {
          ok: false,
          code: 'keys-unavailable',
          message: 'All Gemini keys are busy or cooling down — try again shortly.',
        };
      }
      // Whole round failed (transient Google failure / Render waking up):
      // back off and retry while the watchdog budget remains.
      const delay = this.deps.retryDelaysMs[Math.min(round, this.deps.retryDelaysMs.length - 1)];
      round += 1;
      const waitMs = Math.min(delay, Math.max(0, deadline - Date.now()));
      if (waitMs <= 0) {
        return { ok: false, code: 'setup-timeout', message: 'Live session did not open within 20 s — falling back to push-to-talk.' };
      }
      this.sendToBrowser({ type: 'status', message: 'Live is waking up — retrying…' });
      await sleep(waitMs);
    }
  }

  /**
   * One connect attempt. Resolves true on setupComplete, false on any
   * pre-setup error/close/timeout. After setup, the same callbacks keep
   * routing messages to the live handlers.
   */
  private attemptConnect(
    apiKey: string,
    model: string,
    deadline: number,
  ): Promise<{ ok: boolean; status?: number; message?: string }> {
    return new Promise((resolve) => {
      // R4 voice R4-1: attempt epoch — captured by the callbacks and
      // the .then below, so a stale attempt's messages/handles are
      // recognised as stale once the failover loop has moved on.
      const epoch = ++this.setupEpoch;
      let settled = false;
      const timer = setTimeout(() => {
        settle({ ok: false, message: 'Live connect timed out before setup.' });
      }, Math.max(0, deadline - Date.now()));
      const settle = (result: { ok: boolean; status?: number; message?: string }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.setupWaiter = null;
        resolve(result);
      };
      this.setupWaiter = settle;
      void this.deps
        .connectLive({
          apiKey,
          model,
          config: this.liveConfig(),
          callbacks: {
            onopen: () => {
              /* socket open — setupComplete still pending */
            },
            onmessage: (msg) => {
              this.onLiveMessage(msg, settle, epoch);
            },
            onerror: (err) => {
              // R5 voice R5-1: a stale attempt's socket can still fire
              // after the failover loop moved on (its connectLive
              // promise never resolved, so no handle was ever stored
              // for the loop to close). Without this check its error
              // kills a healthy live call after ready.
              if (epoch !== this.setupEpoch) return;
              const classified = classifyLiveError(err);
              if (!this.ready) {
                settle({ ok: false, status: classified.status, message: classified.message });
              } else {
                this.sendToBrowser({
                  type: 'error',
                  code: 'live-error',
                  message: 'Live connection error — falling back to push-to-talk.',
                  fallback: 'push-to-talk',
                });
                void this.close('live-error');
              }
            },
            onclose: () => {
              // R5 voice R5-1: same stale-attempt guard as onerror —
              // a stale socket closing after ready must not silently
              // end the live call.
              if (epoch !== this.setupEpoch) return;
              if (!this.ready) {
                settle({ ok: false, message: 'Live connection closed before setup.' });
              } else {
                void this.close('live-closed');
              }
            },
          },
        })
        .then((handle) => {
          // R3 voice R3-2: the connect may resolve AFTER close() ran
          // (the user taps End during the 20 s setup window, or the
          // watchdog fired) — storing the handle then would orphan the
          // upstream Live session: close() already ran, the failover
          // loop already exited, and nothing would ever close it.
          // Close a late handle at once instead of storing it.
          if (this.isClosed()) {
            try {
              handle.close();
            } catch {
              /* already closed */
            }
            return;
          }
          // R4 voice R4-1: the connect may resolve AFTER the failover
          // loop has moved on to a later attempt (the earlier attempt
          // failed via onerror while its socket stayed open) — storing
          // that stale handle would overwrite the current attempt's
          // live session. Close it at once instead of storing it.
          if (epoch !== this.setupEpoch) {
            try {
              handle.close();
            } catch {
              /* already closed */
            }
            return;
          }
          this.liveHandle = handle;
        })
        .catch((err: unknown) => {
          const classified = classifyLiveError(err);
          settle({ ok: false, status: classified.status, message: classified.message });
        });
    });
  }

  private onLiveMessage(
    msg: LiveInboundMessage,
    setupSettle: (result: { ok: boolean; status?: number; message?: string }) => void,
    // R5 voice R5-1: the firing attempt's epoch, captured in
    // attemptConnect. Omitted only by direct unit probes that drive
    // the session without an attempt (test-r3-memory) — those are
    // treated as the current attempt. When supplied and stale, the
    // message is dropped: after ready a stale socket's serverContent
    // would otherwise inject a phantom final model turn into the
    // live call and, via flushTurn, into the durable chat record.
    epoch?: number,
  ): void {
    if (epoch !== undefined && epoch !== this.setupEpoch) return;
    if (this.isClosed()) return;
    if (!this.ready) {
      // R4 voice R4-1: only the attempt currently awaiting setup may
      // complete it — compare the firing attempt's settle with the
      // current waiter. A bare truthiness check on setupWaiter accepts
      // a late setupComplete from an already-failed attempt (the SDK
      // flushes queued messages to onmessage even after the attempt
      // settled false), which would mark us live with no live session.
      if (msg.setupComplete && setupSettle === this.setupWaiter) {
        this.ready = true;
        this.state = 'live';
        this.clearWatchdog();
        if (this.leasedKey) {
          void this.deps.keyStore.recordSuccess(this.leasedKey).catch(() => undefined);
        }
        this.startLeaseHeartbeat();
        this.sendToBrowser({ type: 'ready' });
        setupSettle({ ok: true });
      }
      return; // pre-setup chatter is ignored
    }
    const sc = msg.serverContent;
    if (!sc) return;
    for (const part of sc.modelTurn?.parts ?? []) {
      if (part.inlineData?.data) {
        // Audit A20 C3: the client never entered `speaking` because the
        // server never sent it — emit it on the first model-audio part
        // of a turn so the call bar / barge-in can work.
        if (!this.speaking) {
          this.speaking = true;
          this.sendToBrowser({ type: 'speaking', speaking: true });
        }
        this.sendToBrowser({
          type: 'audio',
          data: part.inlineData.data,
          mimeType: part.inlineData.mimeType ?? 'audio/pcm;rate=24000',
          sampleRate: VOICE_LIVE_OUTPUT_SAMPLE_RATE,
        });
      }
      // R3 MEMORY M3: pending text is capped per turn (see
      // appendCappedTranscript) — the old `+=` grew without bound
      // while a turn never completed.
      if (part.text) this.pendingAssistant = appendCappedTranscript(this.pendingAssistant, part.text);
    }
    if (sc.inputTranscription?.text) {
      this.pendingUser = appendCappedTranscript(this.pendingUser, sc.inputTranscription.text);
      // Audit A20 user bar #2 (live call like Muse AI): the user's words
      // must appear in the UI AS they speak, not only when the turn
      // completes — emit the running turn as an interim transcript. The
      // final message (flushTurn, turnId-carrying) replaces it.
      this.sendToBrowser({ type: 'transcript', role: 'user', text: this.pendingUser, final: false });
    }
    if (sc.outputTranscription?.text) {
      this.pendingAssistant = appendCappedTranscript(this.pendingAssistant, sc.outputTranscription.text);
      // Same live treatment for the model's reply text (bar #3): the
      // reply appears as it is spoken, then the final replaces it.
      this.sendToBrowser({ type: 'transcript', role: 'model', text: this.pendingAssistant, final: false });
    }
    if (sc.interrupted) {
      // Barge-in: the client must stop playback; keep the partial turn.
      this.flushTurn();
      this.setSpeaking(false);
      this.sendToBrowser({ type: 'interrupted' });
    }
    if (sc.turnComplete) {
      this.flushTurn();
      this.setSpeaking(false);
      this.sendToBrowser({ type: 'turn-complete' });
    }
  }

  /** Emit a speaking transition only when the state actually changes. */
  private setSpeaking(speaking: boolean): void {
    if (this.speaking === speaking) return;
    this.speaking = speaking;
    this.sendToBrowser({ type: 'speaking', speaking });
  }

  /** Audit A20 M74: re-lease the held key every few minutes while live
   * so a long call never loses key exclusivity to another session. A
   * failed re-lease is best-effort — the Live socket itself keeps
   * working; only the exclusivity lapses. */
  private startLeaseHeartbeat(): void {
    this.stopLeaseHeartbeat();
    const interval = setInterval(() => {
      const key = this.leasedKey;
      if (!key || this.isClosed()) {
        this.stopLeaseHeartbeat();
        return;
      }
      void this.deps.keyStore.lease(key, this.holder).catch(() => undefined);
    }, this.deps.leaseHeartbeatMs);
    // Never keep the process alive for a dead session's timer.
    if (typeof interval.unref === 'function') interval.unref();
    this.leaseHeartbeat = interval;
  }

  private stopLeaseHeartbeat(): void {
    if (this.leaseHeartbeat) {
      clearInterval(this.leaseHeartbeat);
      this.leaseHeartbeat = null;
    }
  }

  /** Move the current turn's transcripts into the session transcript and
   * forward them to the browser as final transcript messages. */
  private flushTurn(): void {
    const user = truncateTranscriptLine(this.pendingUser.trim());
    const assistant = truncateTranscriptLine(this.pendingAssistant.trim());
    this.pendingUser = '';
    this.pendingAssistant = '';
    if (user) {
      this.userLines.push(user);
      // R2 MEMORY F9: cap the transcript (see VOICE_LIVE_MAX_TRANSCRIPT_TURNS).
      if (this.userLines.length > VOICE_LIVE_MAX_TRANSCRIPT_TURNS) {
        this.userLines.splice(0, this.userLines.length - VOICE_LIVE_MAX_TRANSCRIPT_TURNS);
      }
      // Audit A20 M77: every final transcript carries its dedupe key
      // (R1 voice H1: with the per-session turn counter, so a repeated
      // identical utterance is a new turn, not a replay).
      this.turnSeq += 1;
      this.sendToBrowser({ type: 'transcript', role: 'user', text: user, final: true, turnId: voiceTurnId(this.id, 'user', user, this.turnSeq) });
    }
    if (assistant) {
      this.assistantLines.push(assistant);
      if (this.assistantLines.length > VOICE_LIVE_MAX_TRANSCRIPT_TURNS) {
        this.assistantLines.splice(0, this.assistantLines.length - VOICE_LIVE_MAX_TRANSCRIPT_TURNS);
      }
      this.turnSeq += 1;
      this.sendToBrowser({ type: 'transcript', role: 'model', text: assistant, final: true, turnId: voiceTurnId(this.id, 'model', assistant, this.turnSeq) });
    }
  }

  // -- browser messages ------------------------------------------------------
  handleBrowserMessage(data: unknown): void {
    if (this.isClosed()) return;
    let msg: unknown;
    try {
      msg = JSON.parse(String(data));
    } catch {
      this.sendToBrowser({ type: 'error', code: 'bad-message', message: 'Expected a JSON message.' });
      return;
    }
    if (!isRecord(msg)) return;
    switch (msg.type) {
      case 'config': {
        if (typeof msg.conversationId === 'string' && msg.conversationId.trim()) {
          // S18-M3: a mid-call conversation switch into another
          // pairing's chat is refused — the call keeps recording into
          // its own conversation and the client is told why.
          const bound = bindVoiceConversationId(msg.conversationId, this.ownerKey);
          if (bound === null) {
            this.sendToBrowser({ type: 'error', code: 'forbidden-conversation', message: 'That voice conversation belongs to another browser.' });
          } else {
            this.conversationId = bound;
          }
        }
        break;
      }
      case 'audio': {
        if (this.state !== 'live' || !this.liveHandle) break; // drop pre-ready audio
        if (this.muted) break; // R1 voice M1: muted — drop, never relay
        if (typeof msg.data !== 'string' || !msg.data) break;
        let buf: Buffer;
        try {
          buf = Buffer.from(msg.data, 'base64');
        } catch {
          break;
        }
        if (buf.length === 0 || buf.length > MAX_AUDIO_CHUNK_BYTES) break;
        try {
          this.liveHandle.sendRealtimeInput({
            audio: { data: buf.toString('base64'), mimeType: `audio/pcm;rate=${VOICE_LIVE_INPUT_SAMPLE_RATE.toString()}` },
          });
        } catch {
          /* a failed send surfaces as a Live error/close via callbacks */
        }
        break;
      }
      case 'mute': {
        // R1 voice M1: the client sends this on toggle AND on
        // re-connect while still muted — the flag gates the audio case
        // above, so a muted mic never reaches the Live session.
        if (typeof msg.muted === 'boolean') this.muted = msg.muted;
        break;
      }
      case 'end': {
        void this.close('client-ended');
        break;
      }
      default:
        // R2 voice N5: there is deliberately NO { type: 'text' } case
        // here — no client sends it (LiveClientMessage has no text
        // variant), and a typed message sent this way would reach the
        // model without ever landing in pendingUser/userLines, so the
        // server record would miss it. If a typed-during-call path is
        // ever wanted, it needs a client sendText + a pendingUser
        // append together — do not re-add the bare case.
        break;
    }
  }

  // -- teardown (every path releases the lease) -------------------------------
  private async failSetup(code: string, message: string): Promise<void> {
    if (this.isClosed()) return;
    this.clearWatchdog();
    await this.releaseLease();
    this.sendToBrowser({ type: 'error', code, message, fallback: 'push-to-talk' });
    await this.close('setup-failed');
  }

  private async releaseLease(): Promise<void> {
    const key = this.leasedKey;
    this.leasedKey = null;
    if (!key) return;
    try {
      await this.deps.keyStore.release(key, this.holder);
    } catch (err) {
      // Never log the key value; the holder identifies the session.
      console.error('[voice-live] Failed to release key lease for', this.holder, err);
    }
  }

  private sendToBrowser(msg: Record<string, unknown>): void {
    try {
      if (this.socket.readyState === WebSocket.OPEN) {
        this.socket.send(JSON.stringify(msg));
      }
    } catch {
      /* socket going away — close() handles teardown */
    }
  }

  /**
   * Idempotent close from ANY path (client disconnect, End, Live close,
   * watchdog, shutdown). Cancels the Live session, releases the key lease,
   * records the transcript, then closes the browser socket.
   */
  async close(reason: string): Promise<void> {
    if (this.state === 'closed') return;
    this.state = 'closed';
    this.clearWatchdog();
    this.stopLeaseHeartbeat();
    // Unblock a connect attempt still awaiting setup, so the loop exits
    // promptly instead of waiting out its timer.
    const waiter = this.setupWaiter;
    this.setupWaiter = null;
    waiter?.({ ok: false, message: 'Session closed.' });
    // Flush the in-progress turn so a mid-turn disconnect keeps its words.
    this.flushTurn();
    const handle = this.liveHandle;
    this.liveHandle = null;
    try {
      handle?.close();
    } catch {
      /* already closed */
    }
    await this.releaseLease();
    const userText = this.userLines.join('\n');
    const assistantText = this.assistantLines.join('\n');
    if (userText || assistantText) {
      try {
        await this.deps.recorder.saveTurn(this.conversationId, userText, assistantText);
      } catch (err) {
        console.error('[voice-live] Failed to save voice turn to chat history:', err);
      }
      try {
        // Audit A20 H35: forward the session owner so the merge branch's
        // recordChatTurn accepts the turn for a paired owner (no owner
        // defaults to 'legacy' and is silently refused).
        await this.deps.recorder.recordTurn(this.conversationId, userText, assistantText, this.ownerKey);
      } catch (err) {
        console.error('[voice-live] Failed to record voice turn in per-chat memory:', err);
      }
    }
    try {
      if (this.socket.readyState === WebSocket.OPEN) {
        this.sendToBrowser({ type: 'ended', reason });
        this.socket.close(1000, reason);
      } else if (
        this.socket.readyState === WebSocket.CONNECTING ||
        this.socket.readyState === WebSocket.CLOSING
      ) {
        try {
          this.socket.close(1000, reason);
        } catch {
          /* already closing */
        }
      }
    } catch {
      /* socket already gone */
    }
  }
}

// ---------------------------------------------------------------------------
// Mounting on the existing http server.
// ---------------------------------------------------------------------------
const liveSessions = new Set<VoiceLiveSession>();
const attachedServers = new WeakMap<object, { closeAll(): Promise<void>; activeCount(): number }>();

export function activeVoiceLiveCount(): number {
  return liveSessions.size;
}

export async function closeAllVoiceLiveSessions(): Promise<void> {
  await Promise.all([...liveSessions].map((s) => s.close('server-shutdown')));
}

/** R2 L-4: close only one pairing's live sessions (pairing revoke).
 * Revoke only ever names a real pairing id, never the legacy owner,
 * so this cannot close the owner's sessions by accident. */
export async function closeVoiceLiveSessionsForOwner(ownerKey: string): Promise<void> {
  const target = ownerKeyForPairing(ownerKey);
  const mine = [...liveSessions].filter((s) => s.getOwnerKey() === target);
  await Promise.all(mine.map((s) => s.close('pairing-revoked')));
}

function rejectUpgrade(
  socket: Duplex,
  status: number,
  statusText: string,
  message: string,
): void {
  try {
    socket.write(
      `HTTP/1.1 ${status.toString()} ${statusText}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n${JSON.stringify({ error: message })}`,
    );
  } catch {
    /* socket already gone */
  }
  try {
    socket.destroy();
  } catch {
    /* already destroyed */
  }
}

/**
 * Attach WS /api/voice/live to the existing httpServer (same port, dev +
 * prod). Uses `noServer: true` + a manual 'upgrade' listener that ONLY
 * handles this path and returns otherwise — the design doc's
 * `new WebSocketServer({ server, path })` would 400-abort every other
 * upgrade, which breaks Vite HMR in dev (HMR shares this same server).
 * Attaching twice to the same server is a no-op returning the first handle.
 */
export function attachVoiceLive(
  httpServer: http.Server,
  options: VoiceLiveOptions = {},
): { closeAll(): Promise<void>; activeCount(): number } {
  const existing = attachedServers.get(httpServer);
  if (existing) return existing;
  const deps = resolveDeps(options);
  const wss = new WebSocketServer({ noServer: true });
  httpServer.on('upgrade', (req, socket, head) => {
    let pathname = '';
    let conversationId: string | undefined;
    try {
      const url = new URL(req.url || '', 'http://localhost');
      pathname = url.pathname;
      conversationId = url.searchParams.get('conversationId') || undefined;
    } catch {
      try {
        socket.destroy();
      } catch {
        /* already destroyed */
      }
      return;
    }
    if (pathname !== VOICE_LIVE_PATH) return; // not ours — Vite HMR etc.
    if (!checkVoiceLiveAuth(req)) {
      // R2 voice N3: a bare HTTP 401 is indistinguishable from a sleeping
      // server to a browser WebSocket (no status is exposed), so — like
      // the pool-full path below — the upgrade is ACCEPTED and the socket
      // closes at once with 4401 (unauthenticated). The client retries
      // ONCE with the stored ?token= on that code, and only on that
      // code; a paired browser with a valid cookie never sends the
      // token at all. Nothing is created for the rejected upgrade.
      wss.handleUpgrade(req, socket, head, (ws) => {
        try {
          ws.close(VOICE_LIVE_UNAUTHENTICATED_CLOSE_CODE, 'unauthenticated');
        } catch {
          /* already closed */
        }
      });
      return;
    }
    // R2 L-4: a revoked pairing may not open new voice sessions (the
    // /api middleware refuses it, but the WS upgrade path never checked).
    if (isPairingRevoked(resolvePairingId(req))) {
      rejectUpgrade(socket, 403, 'Forbidden', 'This browser pairing has been revoked.');
      return;
    }
    // S18-M3 (R1): the 4-call cap is per pairing, not global — a
    // second pairing holds at most 2 calls and can never lock the
    // owner out. Bearer/?token= clients carry no pairing cookie, so
    // they count as the legacy owner.
    const ownerKey = ownerKeyForPairing(resolvePairingId(req));
    const ownSessions = [...liveSessions].filter((s) => s.getOwnerKey() === ownerKey).length;
    // Audit A20 H33: the global cap binds FIRST — the per-pairing check
    // alone let owner (4) + a second pairing (2) hold 6 sessions on a
    // 512 MB Render instance. Audit A20 M78: a bare HTTP 503 is
    // indistinguishable from a sleeping server to a browser WebSocket
    // (no status is exposed), so the upgrade is ACCEPTED and the pool
    // is signalled over the socket instead: a pre-close error with
    // code 'pool-full', then close 1013. The client fails fast on it
    // instead of burning wake-retries.
    if (liveSessions.size >= deps.maxSessions || ownSessions >= Math.min(deps.maxSessions, voiceLiveCapFor(ownerKey))) {
      wss.handleUpgrade(req, socket, head, (ws) => {
        try {
          ws.send(JSON.stringify({
            type: 'error',
            code: 'pool-full',
            message: 'Too many live calls — close one and retry.',
            fallback: 'push-to-talk',
          }));
        } catch {
          /* socket going away */
        }
        try {
          ws.close(VOICE_LIVE_POOL_FULL_CLOSE_CODE, 'pool-full');
        } catch {
          /* already closed */
        }
      });
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const session = new VoiceLiveSession(ws, options, conversationId, ownerKey);
      liveSessions.add(session);
      ws.on('message', (data) => {
        session.handleBrowserMessage(data);
      });
      ws.on('close', () => {
        liveSessions.delete(session);
        void session.close('client-disconnected');
      });
      ws.on('error', () => {
        liveSessions.delete(session);
        void session.close('client-error');
      });
      void session.start();
    });
  });
  const handle = { closeAll: closeAllVoiceLiveSessions, activeCount: activeVoiceLiveCount };
  attachedServers.set(httpServer, handle);
  return handle;
}
