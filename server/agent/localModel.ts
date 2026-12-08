// Local-only model provider (Termux llama-server).
// Single source of truth for the pinned local model in the website-builder-agent-local repo.
// The user runs Qwen2.5-Coder-1.5B-Instruct Q4_K_M in Termux via llama-server; the site talks to
// its OpenAI-compatible API (GET {base}/models, POST {base}/chat/completions).
// Local-only is OPT-IN via WBA_LOCAL_ONLY=true (phone/Termux use). By default the agent runs
// in cloud mode and uses the Gemini/Groq/OpenRouter key pool — that is what the Render
// deployment needs, because the phone's localhost is unreachable from Render.

export const LOCAL_MODEL_ID = 'Qwen2.5-Coder-1.5B-Instruct';
export const LOCAL_MODEL_FILE = 'Qwen2.5-Coder-1.5B-Instruct-Q4_K_M.gguf';
export const DEFAULT_LOCAL_BASE_URL = 'http://127.0.0.1:8080/v1';
/** Id of the synthetic local key the orchestrator injects in place of the cloud pool. */
export const LOCAL_KEY_ID = 'local_termux_model';

/** Local-only mode: true only when WBA_LOCAL_ONLY=true (phone/Termux use).
 * Default (unset/anything else) is cloud mode: turns and chat use the
 * provider key pool, and no local endpoint is contacted. */
export function isLocalOnly(): boolean {
  return process.env.WBA_LOCAL_ONLY === 'true';
}

/**
 * Normalize a user-supplied Termux base URL to the OpenAI-compatible root:
 * trim, drop trailing slashes, and ensure the path is exactly `/v1` (a
 * pasted `/v1/chat/completions` or `/v1/models` suffix is collapsed back to
 * `/v1`). Throws on a non-http(s) URL or a missing host.
 */
export function normalizeLocalBaseUrl(raw: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) throw new Error('Local base URL is empty.');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid local base URL: ${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Local base URL must start with http:// or https://.');
  }
  if (!parsed.hostname) throw new Error('Local base URL has no host.');
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  parsed.pathname = cleanPath === '/v1' || cleanPath.startsWith('/v1/') ? '/v1' : `${cleanPath}/v1`;
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
}

/**
 * Effective Termux API base URL for a user: Firestore preference
 * `nexus_users/{uid}/settings/preferences` field `localBaseUrl` wins,
 * then env LOCAL_LLM_BASE_URL, then DEFAULT_LOCAL_BASE_URL.
 * Pure (no Firestore read here): pass the already-read preference value.
 * An unparseable preference/env value falls through to the next source.
 */
export function resolveLocalBaseUrl(preferred?: string | null): string {
  const raw = (preferred || '').trim();
  if (raw) {
    try {
      return normalizeLocalBaseUrl(raw);
    } catch {
      // Fall through to env/default below.
    }
  }
  return getLocalBaseUrl();
}

/**
 * Sync env/default fallback (no preference read): env LOCAL_LLM_BASE_URL
 * wins when set and parseable, else DEFAULT_LOCAL_BASE_URL.
 */
export function getLocalBaseUrl(_uid?: string | null): string {
  const env = (process.env.LOCAL_LLM_BASE_URL || '').trim();
  if (env) {
    try {
      return normalizeLocalBaseUrl(env);
    } catch (err) {
      console.warn('[local-model] Ignoring unparseable LOCAL_LLM_BASE_URL:', err instanceof Error ? err.message : String(err));
    }
  }
  return DEFAULT_LOCAL_BASE_URL;
}

export type LocalConnectionTest = { ok: boolean; modelId?: string; error?: string };

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function localError(base: string, err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes(base) ? msg : `Local model at ${base}: ${msg}`;
}

/**
 * Discover the served model id via GET {base}/models (first entry).
 * llama.cpp reports its own id; never guess the Q4_K_M suffix spelling.
 */
export async function discoverLocalModelId(baseUrl: string): Promise<string> {
  const base = normalizeLocalBaseUrl(baseUrl);
  let res: Response;
  try {
    res = await fetchWithTimeout(`${base}/models`, { method: 'GET', headers: { Accept: 'application/json' } }, 10_000);
  } catch (err) {
    throw new Error(localError(base, err));
  }
  if (!res.ok) throw new Error(`Local model server answered HTTP ${String(res.status)} at ${base}/models`);
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new Error(`Local model server returned unparseable JSON at ${base}/models`);
  }
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error(`Local model server at ${base} reports no models`);
  }
  const id = (data[0] as { id?: unknown } | null)?.id;
  if (typeof id !== 'string' || !id) {
    throw new Error(`Local model server at ${base} reports a model without an id`);
  }
  return id;
}

/**
 * Probe a llama-server base URL: GET {base}/models, then a tiny
 * POST {base}/chat/completions probe. Used by the Keys-page Test button.
 * Never throws for a bad server — the failure rides in `error`.
 */
export async function testLocalConnection(baseUrl: string): Promise<LocalConnectionTest> {
  let base: string;
  try {
    base = normalizeLocalBaseUrl(baseUrl);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  let modelId: string;
  try {
    modelId = await discoverLocalModelId(base);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  try {
    const res = await fetchWithTimeout(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        model: modelId,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 1,
        stream: false,
      }),
    }, 30_000);
    if (!res.ok) return { ok: false, modelId, error: `Chat probe failed (HTTP ${String(res.status)})` };
    const body: unknown = await res.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return { ok: false, modelId, error: 'Chat probe returned unparseable JSON' };
    }
    return { ok: true, modelId };
  } catch (err) {
    return { ok: false, modelId, error: localError(base, err) };
  }
}
