import { ApiProviderId, KeyConfig } from '../types/secrets';

const STORAGE_KEY = 'nexus_api_keys_pool';
const FREE_ONLY_KEY = 'nexus_prefer_only_custom_keys';

export interface ModelPreset {
  id: string;
  label: string;
  badge: string;
}

export interface ProviderPresetInfo {
  id: ApiProviderId;
  label: string;
  freeTierNote: string;
  keyPlaceholder: string;
  defaultBaseUrl?: string;
  models: ModelPreset[];
}

export const PROVIDER_CATALOG: ProviderPresetInfo[] = [
  {
    id: 'gemini',
    label: 'Google Gemini (Free Tier · AI Studio)',
    freeTierNote: 'Free API key at aistudio.google.com (AIza... or AQ....) — supports tool calling & coding',
    keyPlaceholder: 'AIzaSy... or AQ.Ab8...',
    models: [
      { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite', badge: 'Free · Ultra Fast' },
      { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', badge: 'Free · Coding' },
      { id: 'gemini-3.6-flash', label: 'Gemini 3.6 Flash', badge: 'Free · Coding' },
      { id: 'gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash Lite', badge: 'Free · ≈500 RPD/project' },
      { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', badge: 'Deep Reasoning' },
    ],
  },
  {
    id: 'openrouter',
    label: 'OpenRouter (Free :free Models)',
    freeTierNote: 'Multiple free coding models at openrouter.ai/keys ($0/token)',
    keyPlaceholder: 'sk-or-v1-...',
    models: [
      // F1 (R2): the five :free ids below were removed 2026-12-03 — the
      // live OpenRouter /v1/models list (checked 2026-12-03) no longer
      // lists qwen3-coder:free, deepseek-r1:free,
      // deepseek-chat-v3-0324:free, llama-3.3-70b-instruct:free,
      // mistral-small-3.1-24b-instruct:free or gemma-3-27b-it:free.
      // Only ids verified live + $0 on that list are offered here, kept
      // in sync with the server curated fallback in apiOrchestrator.ts.
      { id: 'openrouter/free', label: 'OpenRouter Free Auto-Router', badge: 'Free · Auto' },
      { id: 'google/gemma-4-31b-it:free', label: 'Gemma 4 31B (:free)', badge: 'Free · Coding' },
      { id: 'google/gemma-4-26b-a4b-it:free', label: 'Gemma 4 26B (:free)', badge: 'Free · Coding' },
      { id: 'nvidia/nemotron-3-ultra-550b-a55b:free', label: 'Nemotron 3 Ultra (:free)', badge: 'Free · Reasoning' },
      // L1 (R3): the live :free roster grew to 11 — the 7 ids below
      // were verified present + $0 on OpenRouter /v1/models 2026-12-03.
      { id: 'baidu/ernie-5.5-flash-preview:free', label: 'Ernie 5.5 Flash Preview (:free)', badge: 'Free · Fast' },
      { id: 'liquid/lfm-3-1.7b:free', label: 'LFM-3 1.7B (:free)', badge: 'Free · Ultra Fast' },
      { id: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free', label: 'Nemotron 3 Nano Omni Reasoning (:free)', badge: 'Free · Reasoning' },
      { id: 'nvidia/nemotron-3.5-lightning:free', label: 'Nemotron 3.5 Lightning (:free)', badge: 'Free · Fast' },
      { id: 'nvidia/nemotron-3.5-super-vl:free', label: 'Nemotron 3.5 Super VL (:free)', badge: 'Free · Multimodal' },
      { id: 'recursive/flint-v1.1:free', label: 'Flint 1.1 (:free)', badge: 'Free · Coding' },
      { id: 'scaledown/toolcall:free', label: 'Scaledown Toolcall (:free)', badge: 'Free · Tools' },
      // R5 L3: particle-1:free is back on the live OpenRouter list
      // (verified 2026-12-03, :free + $0) after its R2 removal as
      // absent — kept in sync with the server curated fallback.
      { id: 'particle-ai/particle-1:free', label: 'Particle-1 (:free)', badge: 'Free · Coding' },
    ],
  },
  {
    id: 'groq',
    label: 'Groq Cloud (Free Tier · Ultra-Fast LPU)',
    freeTierNote: 'Free high-speed API key at console.groq.com/keys',
    keyPlaceholder: 'gsk_...',
    models: [
      // F1 (R2): llama-3.3-70b-versatile and llama-3.1-8b-instant lost
      // free access 16 Aug 2026 (modelChain.ts) — replaced with the same
      // verified Groq free ids the server curated fallback uses. The
      // first entry is the auto-selected default for a new Groq key, so
      // it must be a live id.
      { id: 'openai/gpt-oss-120b', label: 'GPT-OSS 120B', badge: 'Free · 120B' },
      { id: 'openai/gpt-oss-20b', label: 'GPT-OSS 20B', badge: 'Free · Fast' },
      { id: 'qwen/qwen3.8-27b', label: 'Qwen 3.8 27B', badge: 'Free · Reasoning' },
      // R3: qwen/qwen3-32b removed — Groq shut it down 17 Jul 2026
      // (replacement gpt-oss-120b, listed first here); it 404s on
      // free/developer tiers.
    ],
  },
  {
    id: 'cerebras',
    label: 'Cerebras Inference (Free Tier)',
    freeTierNote: 'Free ultra-low-latency API key at cloud.cerebras.ai',
    keyPlaceholder: 'csk-...',
    models: [
      { id: 'llama-3.3-70b', label: 'Llama 3.3 70B', badge: 'Free · Fast' },
      { id: 'qwen-3-32b', label: 'Qwen 3 32B', badge: 'Free · Coding' },
      { id: 'llama3.1-8b', label: 'Llama 3.1 8B', badge: 'Free · Instant' },
    ],
  },
  {
    id: 'mistral',
    label: 'Mistral AI (Free Experiment Tier)',
    freeTierNote: 'Free API key & Codestral at console.mistral.ai',
    keyPlaceholder: 'mistral key...',
    models: [
      { id: 'codestral-latest', label: 'Codestral Latest', badge: 'Free · Coding' },
      { id: 'mistral-small-latest', label: 'Mistral Small Latest', badge: 'Free · Fast' },
      { id: 'devstral-small-latest', label: 'Devstral Small', badge: 'Free · Agents' },
    ],
  },
  {
    id: 'grok',
    label: 'xAI Grok',
    freeTierNote: 'xAI console API key',
    keyPlaceholder: 'xai-...',
    models: [
      { id: 'grok-2-latest', label: 'Grok 2 Latest', badge: 'Default' },
      { id: 'grok-3-mini', label: 'Grok 3 Mini', badge: 'Fast' },
    ],
  },
  {
    id: 'freellmapi',
    label: 'FreeLLMAPI Router (Free · 87 Providers)',
    freeTierNote: 'One unified freellmapi-… key routes across free Gemini/Groq/OpenRouter models — add provider keys on the FreeLLMAPI dashboard (Keys page), then paste the unified key here',
    keyPlaceholder: 'freellmapi-...',
    defaultBaseUrl: 'http://localhost:3001/v1',
    models: [
      { id: 'auto:balanced', label: 'Auto · Balanced (default)', badge: 'Free · Auto' },
      { id: 'auto:fast', label: 'Auto · Fast', badge: 'Free · Fast' },
      { id: 'auto:smart', label: 'Auto · Smart', badge: 'Free · Smart' },
      { id: 'auto:reliable', label: 'Auto · Reliable', badge: 'Free · Reliable' },
      { id: 'auto:cheap', label: 'Auto · Cheap', badge: 'Free · Cheap' },
    ],
  },
  {
    id: 'custom',
    label: 'Custom Free OpenAI-Compatible API',
    freeTierNote: 'GitHub Models, NVIDIA NIM, Together, Ollama, or any /v1/chat/completions endpoint',
    keyPlaceholder: 'Bearer / API Key...',
    defaultBaseUrl: 'https://models.inference.ai.azure.com',
    models: [
      { id: 'gpt-4o-mini', label: 'gpt-4o-mini (GitHub Models Free)', badge: 'Custom' },
      { id: 'deepseek-r1', label: 'deepseek-r1', badge: 'Custom' },
      { id: 'qwen2.5-coder-32b-instruct', label: 'qwen2.5-coder-32b-instruct', badge: 'Custom' },
    ],
  },
];

export function getProviderPreset(provider: ApiProviderId): ProviderPresetInfo {
  return PROVIDER_CATALOG.find(p => p.id === provider) || PROVIDER_CATALOG[0];
}

export function getLocalKeys(): KeyConfig[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    // localStorage data is untrusted — keep only rows shaped like a key.
    return parsed.filter((k): k is KeyConfig =>
      typeof k === 'object' && k !== null &&
      typeof (k as KeyConfig).id === 'string' &&
      typeof (k as KeyConfig).apiKey === 'string',
    );
  } catch (err) {
    console.error('Failed to parse local API keys:', err);
    return [];
  }
}

export function normalizeClientKeyGroup(value: string): { ok: true; group?: string } | { ok: false; reason: string } {
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, group: undefined };
  if (trimmed.length > 64) return { ok: false, reason: 'Gmail/group নাম সর্বোচ্চ ৬৪ অক্ষরের হতে হবে।' };
  if (!/^[A-Za-z0-9._@-]+$/.test(trimmed)) {
    return { ok: false, reason: 'Gmail/group নামে শুধু অক্ষর, সংখ্যা, ".", "_", "@", "-" ব্যবহার করা যাবে।' };
  }
  return { ok: true, group: trimmed };
}

export function saveLocalKeys(keys: KeyConfig[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(keys));
    fetch('/api/secrets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys }),
    }).catch(() => {});
  } catch (err) {
    console.error('Failed to save local API keys:', err);
  }
}

export interface SyncRejectedItem {
  provider?: string;
  name?: string;
  reason?: string;
}

export async function saveLocalKeysAndSync(
  keys: KeyConfig[],
): Promise<{ ok: boolean; rejected: SyncRejectedItem[]; error?: string }> {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(keys));
  try {
    const res = await fetch('/api/secrets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys }),
    });
    const ct = res.headers.get('content-type') || '';
    const data: unknown = ct.includes('application/json') ? await res.json().catch(() => null) : null;
    if (!res.ok) {
      const errText =
        typeof data === 'object' && data !== null && typeof (data as { error?: unknown }).error === 'string'
          ? (data as { error: string }).error
          : `Server rejected save (HTTP ${String(res.status)})`;
      return { ok: false, rejected: [], error: errText };
    }
    const rawRej =
      typeof data === 'object' && data !== null && Array.isArray((data as { rejected?: unknown }).rejected)
        ? ((data as { rejected: unknown[] }).rejected)
        : [];
    const rejected: SyncRejectedItem[] = rawRej
      .filter((r): r is Record<string, unknown> => typeof r === 'object' && r !== null)
      .map((r) => ({
        provider: typeof r.provider === 'string' ? r.provider : undefined,
        name: typeof r.name === 'string' ? r.name : undefined,
        reason: typeof r.reason === 'string' ? r.reason : undefined,
      }));
    return { ok: true, rejected };
  } catch (err: unknown) {
    return {
      ok: false,
      rejected: [],
      error: err instanceof Error ? err.message : 'Network error syncing keys.',
    };
  }
}

// Self-heal after a server redeploy wiped the server's key stores
// (.secrets.json + data/router-keys.json are ephemeral on Render): if this
// browser still holds keys locally but the server's synced pool is empty,
// re-send the full local list through the same endpoint the save path uses
// (POST /api/secrets — replace semantics, idempotent). Runs once on app
// load; silent — chat just works on first load after a deploy.
// - Only sends keys the user already stored locally; never invents keys.
// - Checks pool-status first: when the server already has synced keys,
//   nothing is sent (no needless re-sends, and keys saved from another
//   browser are never overwritten).
// - Env keys (id starts with 'env-') are server-owned: they are never
//   counted as "synced" and never re-sent (saveSecrets strips them anyway).
// - A non-JSON answer (Render free waking up, HTML page) is retried once
//   after 5 s, matching the key-test retry; any other failure is silent
//   and the next app load retries.
const RESTORE_RETRY_MS = 5000;

export async function restoreServerKeysFromLocal(): Promise<boolean> {
  let local: KeyConfig[];
  try {
    local = getLocalKeys().filter((k) => (k.apiKey || '').trim());
  } catch {
    return false;
  }
  if (!local.length) return false;
  const fetchPool = async (): Promise<unknown[] | null> => {
    try {
      const res = await fetch('/api/secrets/pool-status');
      const ct = res.headers.get('content-type') || '';
      if (!ct.includes('application/json')) return null;
      const data: unknown = await res.json().catch(() => null);
      if (typeof data !== 'object' || data === null) return null;
      const pool: unknown = (data as { pool?: unknown }).pool;
      if (!Array.isArray(pool)) return null;
      // Array.isArray narrows unknown to any[] — re-narrow to unknown[]
      // so the return is type-safe.
      return pool as unknown[];
    } catch {
      return null;
    }
  };
  let pool = await fetchPool();
  if (pool === null) {
    await new Promise((r) => setTimeout(r, RESTORE_RETRY_MS));
    pool = await fetchPool();
  }
  if (pool === null) return false;
  // Env keys (id starting 'env-') are server-owned — a pool entry without
  // a string id counts as synced, matching the old String(p?.id || '')
  // behaviour ('' never starts with 'env-').
  const syncedCount = pool.filter((p: unknown) => {
    const id = typeof p === 'object' && p !== null ? (p as { id?: unknown }).id : undefined;
    const idText = typeof id === 'string' ? id : '';
    return !idText.startsWith('env-');
  }).length;
  if (syncedCount > 0) return false;
  try {
    const res = await fetch('/api/secrets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys: local }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export function addLocalKey(keyData: Partial<KeyConfig>): KeyConfig {
  const current = getLocalKeys();
  const provider = keyData.provider || 'gemini';
  const preset = getProviderPreset(provider);
  const normGroup = keyData.group ? normalizeClientKeyGroup(keyData.group) : { ok: true as const, group: undefined };
  const newKey: KeyConfig = {
    id: `key_${String(Date.now())}_${Math.random().toString(36).slice(2, 6)}`,
    provider,
    name: keyData.name || `${provider.toUpperCase()} Free Key`,
    apiKey: (keyData.apiKey || '').trim(),
    model: (keyData.model || preset.models[0]?.id || 'gemini-3.8-flash').trim(),
    baseUrl: keyData.baseUrl?.trim() || preset.defaultBaseUrl,
    isActive: keyData.isActive !== false,
    rpmLimit: keyData.rpmLimit || 15,
    status: 'healthy',
    ...(normGroup.ok && normGroup.group ? { group: normGroup.group } : {}),
  };
  current.push(newKey);
  saveLocalKeys(current);
  return newKey;
}

export function updateLocalKey(id: string, patch: Partial<KeyConfig>): void {
  const current = getLocalKeys();
  const updated = current.map(k => k.id === id ? { ...k, ...patch } : k);
  saveLocalKeys(updated);
}

export function removeLocalKey(id: string): void {
  const current = getLocalKeys();
  const filtered = current.filter(k => k.id !== id);
  saveLocalKeys(filtered);
}

export function toggleKeyActive(id: string): void {
  const current = getLocalKeys();
  const updated = current.map(k => k.id === id ? { ...k, isActive: !k.isActive } : k);
  saveLocalKeys(updated);
}

export function getPreferOnlyCustomKeys(): boolean {
  try {
    return localStorage.getItem(FREE_ONLY_KEY) === 'true';
  } catch {
    return false;
  }
}

export function setPreferOnlyCustomKeys(value: boolean): void {
  try {
    localStorage.setItem(FREE_ONLY_KEY, value ? 'true' : 'false');
  } catch { /* localStorage unavailable — preference is best-effort */ }
}

const STICKY_KEY_STORAGE = 'nexus_last_successful_key_id';

export function getLastSuccessfulKeyId(): string | null {
  try {
    return localStorage.getItem(STICKY_KEY_STORAGE);
  } catch {
    return null;
  }
}

export function setLastSuccessfulKeyId(keyId: string | null): void {
  try {
    if (keyId) {
      localStorage.setItem(STICKY_KEY_STORAGE, keyId);
    } else {
      localStorage.removeItem(STICKY_KEY_STORAGE);
    }
  } catch { /* localStorage unavailable — sticky key is best-effort */ }
}
