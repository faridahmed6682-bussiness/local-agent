// Local-only model provider (Termux llama-server) — unit tests.
//
// Run: npx tsx server/agent/__tests__/test-local-model.ts
// Exit 0 on pass, non-zero on failure. No live network: global fetch is
// stubbed for the /v1/models and /v1/chat/completions probes.
import assert from 'node:assert';
import {
  LOCAL_MODEL_ID,
  LOCAL_MODEL_FILE,
  DEFAULT_LOCAL_BASE_URL,
  isLocalOnly,
  normalizeLocalBaseUrl,
  resolveLocalBaseUrl,
  getLocalBaseUrl,
  discoverLocalModelId,
  testLocalConnection,
} from '../localModel.ts';

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (e) {
    failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

const realFetch = globalThis.fetch;
const savedEnvBase = process.env.LOCAL_LLM_BASE_URL;

type StubRoute = { status: number; body: unknown; throws?: string };
let routes: Record<string, StubRoute> = {};
let seenUrls: string[] = [];
function stubFetch(): void {
  routes = {};
  seenUrls = [];
  globalThis.fetch = (async (url: unknown) => {
    const u = String(url);
    seenUrls.push(u);
    const route = routes[u];
    if (route?.throws) throw new Error(route.throws);
    const status = route?.status ?? 404;
    const body = route?.body ?? { error: 'not stubbed' };
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
      text: async () => JSON.stringify(body),
    } as unknown as Response;
  }) as typeof fetch;
}

function setEnvBase(value: string | undefined): void {
  if (value === undefined) delete process.env.LOCAL_LLM_BASE_URL;
  else process.env.LOCAL_LLM_BASE_URL = value;
}

const MODELS_URL = 'http://127.0.0.1:8080/v1/models';
const CHAT_URL = 'http://127.0.0.1:8080/v1/chat/completions';
const SERVED_ID = 'Qwen2.5-Coder-1.5B-Instruct-Q4_K_M';

// --- A. normalizeLocalBaseUrl ---
await check('A1: default-shaped URL passes through unchanged', () => {
  assert.strictEqual(normalizeLocalBaseUrl('http://127.0.0.1:8080/v1'), 'http://127.0.0.1:8080/v1');
});
await check('A2: trailing slash is stripped', () => {
  assert.strictEqual(normalizeLocalBaseUrl('http://127.0.0.1:8080/v1/'), 'http://127.0.0.1:8080/v1');
});
await check('A3: missing /v1 is appended', () => {
  assert.strictEqual(normalizeLocalBaseUrl('http://192.168.1.5:8080'), 'http://192.168.1.5:8080/v1');
});
await check('A4: pasted /v1/chat/completions suffix collapses back to /v1', () => {
  assert.strictEqual(normalizeLocalBaseUrl('http://192.168.1.5:8080/v1/chat/completions'), 'http://192.168.1.5:8080/v1');
});
await check('A5: pasted /v1/models suffix collapses back to /v1', () => {
  assert.strictEqual(normalizeLocalBaseUrl('http://192.168.1.5:8080/v1/models'), 'http://192.168.1.5:8080/v1');
});
await check('A6: whitespace is trimmed, https kept', () => {
  assert.strictEqual(normalizeLocalBaseUrl('  https://example.com:8080/  '), 'https://example.com:8080/v1');
});
await check('A7: non-http(s) protocol throws', () => {
  assert.throws(() => normalizeLocalBaseUrl('ftp://example.com/'), /http:\/\/ or https:\/\//);
});
await check('A8: empty string throws', () => {
  assert.throws(() => normalizeLocalBaseUrl('   '), /empty/);
});
await check('A9: bare host without protocol throws (no guessing)', () => {
  assert.throws(() => normalizeLocalBaseUrl('localhost:8080'), /must start with http:\/\/ or https:\/\//);
});

// --- B. resolveLocalBaseUrl precedence: preference > env > default ---
await check('B1: preference wins over env', () => {
  setEnvBase('http://10.0.0.3:8080');
  try {
    assert.strictEqual(resolveLocalBaseUrl('http://10.0.0.2:8080'), 'http://10.0.0.2:8080/v1');
  } finally {
    setEnvBase(savedEnvBase);
  }
});
await check('B2: unparseable preference falls through to env', () => {
  setEnvBase('http://10.0.0.3:8080');
  try {
    assert.strictEqual(resolveLocalBaseUrl('not a url'), 'http://10.0.0.3:8080/v1');
  } finally {
    setEnvBase(savedEnvBase);
  }
});
await check('B3: no preference falls through to env', () => {
  setEnvBase('http://10.0.0.3:8080');
  try {
    assert.strictEqual(resolveLocalBaseUrl(null), 'http://10.0.0.3:8080/v1');
    assert.strictEqual(resolveLocalBaseUrl(''), 'http://10.0.0.3:8080/v1');
  } finally {
    setEnvBase(savedEnvBase);
  }
});
await check('B4: nothing set falls through to the default', () => {
  setEnvBase(undefined);
  try {
    assert.strictEqual(resolveLocalBaseUrl(null), DEFAULT_LOCAL_BASE_URL);
  } finally {
    setEnvBase(savedEnvBase);
  }
});

// --- C. getLocalBaseUrl (sync env/default fallback) ---
await check('C1: env wins when set', () => {
  setEnvBase('http://10.0.0.9:8080');
  try {
    assert.strictEqual(getLocalBaseUrl(), 'http://10.0.0.9:8080/v1');
  } finally {
    setEnvBase(savedEnvBase);
  }
});
await check('C2: default when env is unset', () => {
  setEnvBase(undefined);
  try {
    assert.strictEqual(getLocalBaseUrl(), DEFAULT_LOCAL_BASE_URL);
  } finally {
    setEnvBase(savedEnvBase);
  }
});
await check('C3: unparseable env falls back to default', () => {
  setEnvBase('::bad::');
  try {
    assert.strictEqual(getLocalBaseUrl(), DEFAULT_LOCAL_BASE_URL);
  } finally {
    setEnvBase(savedEnvBase);
  }
});

// --- D. discoverLocalModelId ---
await check('D1: first model id is returned from /v1/models', async () => {
  stubFetch();
  routes[MODELS_URL] = { status: 200, body: { data: [{ id: SERVED_ID }] } };
  assert.strictEqual(await discoverLocalModelId('http://127.0.0.1:8080/v1'), SERVED_ID);
  assert.deepStrictEqual(seenUrls, [MODELS_URL]);
});
await check('D2: empty model list rejects', async () => {
  stubFetch();
  routes[MODELS_URL] = { status: 200, body: { data: [] } };
  await assert.rejects(discoverLocalModelId('http://127.0.0.1:8080/v1'), /reports no models/);
});
await check('D3: non-OK models response rejects with the status', async () => {
  stubFetch();
  routes[MODELS_URL] = { status: 500, body: { error: 'boom' } };
  await assert.rejects(discoverLocalModelId('http://127.0.0.1:8080/v1'), /HTTP 500/);
});
await check('D4: unreachable server rejects with a reachability error', async () => {
  stubFetch();
  routes[MODELS_URL] = { status: 0, body: null, throws: 'fetch failed' };
  await assert.rejects(discoverLocalModelId('http://127.0.0.1:8080/v1'), /Local model at http:\/\/127\.0\.0\.1:8080\/v1: fetch failed/);
});

// --- E. testLocalConnection ---
await check('E1: models + chat probe both OK', async () => {
  stubFetch();
  routes[MODELS_URL] = { status: 200, body: { data: [{ id: SERVED_ID }] } };
  routes[CHAT_URL] = { status: 200, body: { choices: [{ message: { content: 'pong' } }] } };
  const out = await testLocalConnection('http://127.0.0.1:8080/v1');
  assert.deepStrictEqual(out, { ok: true, modelId: SERVED_ID });
  assert.deepStrictEqual(seenUrls, [MODELS_URL, CHAT_URL]);
});
await check('E2: models failure short-circuits before any chat probe', async () => {
  stubFetch();
  routes[MODELS_URL] = { status: 404, body: { error: 'nope' } };
  const out = await testLocalConnection('http://127.0.0.1:8080/v1');
  assert.strictEqual(out.ok, false);
  assert.ok(out.error && out.error.length > 0);
  assert.deepStrictEqual(seenUrls, [MODELS_URL]);
});
await check('E3: chat probe failure returns ok:false with the discovered model id', async () => {
  stubFetch();
  routes[MODELS_URL] = { status: 200, body: { data: [{ id: SERVED_ID }] } };
  routes[CHAT_URL] = { status: 500, body: { error: 'boom' } };
  const out = await testLocalConnection('http://127.0.0.1:8080/v1');
  assert.strictEqual(out.ok, false);
  assert.strictEqual(out.modelId, SERVED_ID);
  assert.match(out.error || '', /Chat probe failed \(HTTP 500\)/);
});
await check('E4: unparseable base URL returns ok:false without any fetch', async () => {
  stubFetch();
  const out = await testLocalConnection('ftp://example.com/');
  assert.strictEqual(out.ok, false);
  assert.deepStrictEqual(seenUrls, []);
});

// --- F. pinned constants + local-only opt-in ---
await check('F1: local-only is opt-in via WBA_LOCAL_ONLY (default off)', () => {
  const saved = process.env.WBA_LOCAL_ONLY;
  try {
    delete process.env.WBA_LOCAL_ONLY;
    assert.strictEqual(isLocalOnly(), false);
    process.env.WBA_LOCAL_ONLY = 'true';
    assert.strictEqual(isLocalOnly(), true);
    process.env.WBA_LOCAL_ONLY = 'false';
    assert.strictEqual(isLocalOnly(), false);
    process.env.WBA_LOCAL_ONLY = '1';
    assert.strictEqual(isLocalOnly(), false);
  } finally {
    if (saved === undefined) delete process.env.WBA_LOCAL_ONLY;
    else process.env.WBA_LOCAL_ONLY = saved;
  }
  assert.strictEqual(LOCAL_MODEL_ID, 'Qwen2.5-Coder-1.5B-Instruct');
  assert.strictEqual(LOCAL_MODEL_FILE, 'Qwen2.5-Coder-1.5B-Instruct-Q4_K_M.gguf');
  assert.strictEqual(DEFAULT_LOCAL_BASE_URL, 'http://127.0.0.1:8080/v1');
});

globalThis.fetch = realFetch;
setEnvBase(savedEnvBase);

if (failures.length > 0) {
  console.error(`local-model: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`local-model: all ${String(checks)} checks passed`);
