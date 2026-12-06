// Local-only model provider (Termux llama-server).
// Single source of truth for the pinned local model in the website-builder-agent-local repo.
// The user runs Qwen2.5-Coder-1.5B-Instruct Q4_K_M in Termux via llama-server; the site talks to
// its OpenAI-compatible API (GET {base}/v1/models, POST {base}/v1/chat/completions).
// No cloud provider (Gemini/Groq/OpenRouter) is ever called from the agent routes in this repo.
// NOTE: function bodies below are stubs — slice A implements them. Do not change the exports.

export const LOCAL_MODEL_ID = 'Qwen2.5-Coder-1.5B-Instruct';
export const LOCAL_MODEL_FILE = 'Qwen2.5-Coder-1.5B-Instruct-Q4_K_M.gguf';
export const DEFAULT_LOCAL_BASE_URL = 'http://127.0.0.1:8080/v1';

/** Hard-coded true in this repo: the agent runs only on the local Termux model. */
export function isLocalOnly(): boolean {
  return true;
}

/**
 * Effective Termux API base URL for a user: Firestore preference
 * `nexus_users/{uid}/settings/preferences` field `localBaseUrl` wins,
 * then env LOCAL_LLM_BASE_URL, then DEFAULT_LOCAL_BASE_URL.
 * (Preferences read is implemented by slice A; env/default fallback lives here.)
 */
export function getLocalBaseUrl(_uid?: string | null): string {
  const env = (process.env.LOCAL_LLM_BASE_URL || '').trim();
  return env || DEFAULT_LOCAL_BASE_URL;
}

export type LocalConnectionTest = { ok: boolean; modelId?: string; error?: string };

/**
 * Probe a llama-server base URL: GET {base}/v1/models, then a tiny
 * POST {base}/v1/chat/completions probe. Used by the Keys-page Test button.
 */
export async function testLocalConnection(_baseUrl: string): Promise<LocalConnectionTest> {
  throw new Error('testLocalConnection not implemented yet');
}

/**
 * Discover the served model id via GET {base}/v1/models (first entry).
 * llama.cpp reports its own id; never guess the Q4_K_M suffix spelling.
 */
export async function discoverLocalModelId(_baseUrl: string): Promise<string> {
  throw new Error('discoverLocalModelId not implemented yet');
}
