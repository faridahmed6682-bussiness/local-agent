// Embedded router — provider adapters.
//
// All three providers expose an OpenAI-compatible /v1/chat/completions
// endpoint, so the router is one thin fetch per provider. The Gemini
// endpoint is Google's own OpenAI-compatible surface
// (generativelanguage.googleapis.com/v1beta/openai/) — it supports tools,
// streaming and reasoning_effort natively, and translates reasoning_effort
// to the Gemini thinking config server-side.
//
// reasoning_effort mapping: the OpenAI-compatible endpoints accept
// 'low'/'high' but not 'xhigh' (xhigh is a FreeLLMAPI translation of the
// Gemini thinking_level). The embedded router maps xhigh -> high and says so
// in the README; the external FreeLLMAPI path keeps the full xhigh
// translation. 'high' is the default knee — the loss from xhigh is small and
// only affects the hardest plans.
import type { RouterProvider } from './keys.ts';

export interface RouterChatRequest {
  model: string;
  // OpenAI-compatible chat payloads — the router only JSON-serialises them
  // (and narrows message records where it needs to), so `unknown` is the
  // honest type; callers pass their own concrete message/tool shapes.
  messages: unknown[];
  tools?: unknown[];
  tool_choice?: unknown;
  stream?: boolean;
  max_tokens?: number;
  reasoning_effort?: string;
  /**
   * Parallel multi-agent build (2026-11-29): try this router key FIRST
   * whenever a model of its provider is attempted. The pin only sets the
   * first key tried — a 429 / failure still rotates to the next key on the
   * same model through the existing failover below, and a key of another
   * provider is simply ignored for that model. Never a key value, only the
   * key id.
   */
  pinKeyId?: string;
  /**
   * Key-pin follow-up (failover, 2026-12-01): pin by the assigned key's
   * SHA-256 fingerprint (`keyFingerprint` in server/agent/keyState.ts)
   * instead of — or in addition to — its pool id. Pool ids are NOT a
   * shared identity: the router calls an env key `gemini-env-1` while
   * the orchestrator calls the SAME value `env-gemini-1`, so a pin by
   * id can never match across the two pools, and env ids are positional
   * (they shift when the env list changes). The fingerprint is the
   * store's own key identity (provider + SHA-256 of the value) — stable
   * across pools, restarts and list order. Never a key value, only the
   * hex fingerprint. The router tries the fingerprinted key first for
   * models of its provider, then the rest in normal order (deduped) —
   * a 429 on the pinned key still rotates, exactly like pinKeyId.
   */
  pinKeyFingerprint?: string;
  /**
   * Phase 6: the lease holder this request runs under (a parallel
   * coder's run id, e.g. `parallel-build:<sessionId>`). Keys leased to
   * this holder stay selectable for this request — they are the caller's
   * own reservation; keys leased to anyone else are dropped by
   * listRouterKeys. Absent for ordinary (non-parallel) requests, for
   * which any leased key reads as reserved.
   */
  leaseHolder?: string;
  /**
   * R1 M2: the calling pairing's owner key (pairing id, or 'legacy').
   * When threaded, listRouterKeys selects only the caller's own keys
   * (+ shared env keys) — a second pairing's turns can no longer burn
   * the owner's dashboard/secrets keys or park them with 429s. Absent
   * for callers with no pairing identity (the /v1 HTTP mount, whose
   * shared ROUTER_API_KEY auth has no pairing dimension — that pool
   * stays shared by design, see apiOrchestrator's turnOwnerKey note).
   */
  ownerKey?: string;
  /**
   * Google sign-in (2026-12-06): the acting account's Firebase Auth `uid`.
   * When threaded, listRouterKeys also selects the caller's own
   * Firestore pool keys; health state is namespaced by it. Absent for
   * callers with no Google identity (the /v1 HTTP mount — that pool
   * stays shared by design, same as ownerKey above).
   */
  googleSub?: string | null;
  /**
   * ERR-L2: the caller's abort signal (chatOnce's timeout, or a Stop).
   * callProvider combines it with the per-call timeout bound, so an
   * abort cancels the in-flight provider fetch instead of leaving the
   * router call running after the caller gave up. Absent for the /v1
   * HTTP mount (an HTTP client disconnect aborts the response, not the
   * provider call — same as before).
   */
  signal?: AbortSignal;
  /**
   * Optional per-attempt HTTP timeout bound (ms) when multiple keys or
   * fallback models remain in the failover chain — prevents one hung
   * upstream request from consuming the caller's entire budget.
   */
  perAttemptTimeoutMs?: number;
}

const PROVIDER_ENDPOINTS: Record<RouterProvider, string> = {
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
  groq: 'https://api.groq.com/openai/v1/chat/completions',
  openrouter: 'https://openrouter.ai/api/v1/chat/completions',
};

/** Strip a provider prefix for providers that want the bare model id. */
export function bareModelId(provider: RouterProvider, model: string): string {
  if (provider === 'gemini') {
    return model.replace(/^google\//, '').replace(/^gemini\//, '');
  }
  return model;
}

function mapReasoningEffort(effort: string | undefined): string | undefined {
  if (!effort) return undefined;
  if (effort === 'xhigh') return 'high'; // OpenAI-compat endpoints cap at 'high'
  return effort;
}

export async function callProvider(
  provider: RouterProvider,
  model: string,
  req: RouterChatRequest,
  apiKey: string,
  timeoutMs = 120000,
): Promise<Response> {
  const endpoint = PROVIDER_ENDPOINTS[provider];
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  };
  if (provider === 'openrouter') {
    headers['HTTP-Referer'] = 'https://localhost/';
    headers['X-Title'] = 'Website Builder Agent';
  }
  const body: Record<string, unknown> = {
    model: bareModelId(provider, model),
    messages: req.messages,
    stream: Boolean(req.stream),
  };
  // STEP 15 (b): ask for usage on streams — Gemini, Groq and OpenRouter
  // all honour stream_options.include_usage on their OpenAI-compatible
  // endpoints (Gemini: final chunk carries the usage object). Without this
  // the router can only record (0, 0) for every streamed reply.
  if (req.stream) body.stream_options = { include_usage: true };
  if (req.max_tokens) body.max_tokens = req.max_tokens;
  const effort = mapReasoningEffort(req.reasoning_effort);
  if (effort) body.reasoning_effort = effort;
  if (req.tools?.length) {
    body.tools = req.tools;
    body.tool_choice = req.tool_choice || 'auto';
  }
  return fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    // ERR-L2: combine the caller's abort with the per-call timeout
    // bound — either one cancels the provider fetch.
    signal: req.signal
      ? AbortSignal.any([req.signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs),
  });
}
