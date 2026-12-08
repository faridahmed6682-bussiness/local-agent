// Local-only chatOnce gate (Termux llama-server) — unit tests.
//
// Run: npx tsx server/agent/__tests__/test-local-model-chat.ts
// Exit 0 on pass, non-zero on failure. No live network: global fetch is
// stubbed. Section G proves the no-cloud-call guarantee in local-only
// mode (WBA_LOCAL_ONLY=true) — chatOnce calls ONLY the local endpoint
// with the pinned model, no API key and no reasoning_effort, even when
// a cloud chain and an effort are requested. Section H proves cloud
// mode (default): chatOnce uses the configured external API with the
// requested chain and never touches the local endpoint.
import assert from 'node:assert';
import { chatOnce } from '../llmClient.ts';
import { LOCAL_MODEL_ID, DEFAULT_LOCAL_BASE_URL, isLocalOnly } from '../localModel.ts';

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

type SeenCall = { url: string; headers: Record<string, string>; body: Record<string, unknown> };
let seen: SeenCall[] = [];
let fetchThrows = false;
function stubFetch(): void {
  seen = [];
  fetchThrows = false;
  globalThis.fetch = (async (url: unknown, init?: { headers?: Record<string, string>; body?: string }) => {
    const u = String(url);
    let body: Record<string, unknown> = {};
    try {
      body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    } catch {
      body = {};
    }
    seen.push({ url: u, headers: { ...(init?.headers ?? {}) }, body });
    if (fetchThrows) throw new Error('connect ECONNREFUSED 127.0.0.1:8080');
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'hello from local' } }],
        usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
      }),
    } as unknown as Response;
  }) as typeof fetch;
}

const DEFAULT_CHAT_URL = `${DEFAULT_LOCAL_BASE_URL}/chat/completions`;

// ---- Section G: chatOnce gate (local-only mode) ---------------------------
// Local-only is opt-in (WBA_LOCAL_ONLY=true); these checks pin the
// no-cloud-call guarantee for that mode.
const savedLocalOnlyEnv = process.env.WBA_LOCAL_ONLY;
process.env.WBA_LOCAL_ONLY = 'true';

// ---- Section G: chatOnce gate ---------------------------------------------
await check('G1 default base URL + pinned model + keyless + no effort', async () => {
  stubFetch();
  const out = await chatOnce({ user: 'hi', timeoutMs: 5000 });
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0].url, DEFAULT_CHAT_URL);
  assert.strictEqual(seen[0].body.model, LOCAL_MODEL_ID);
  assert.strictEqual(seen[0].headers.Authorization, undefined);
  assert.strictEqual('reasoning_effort' in seen[0].body, false);
  assert.strictEqual(out.text, 'hello from local');
  assert.strictEqual(out.model, LOCAL_MODEL_ID);
});

await check('G2 caller-supplied local base URL is honoured', async () => {
  stubFetch();
  await chatOnce({ user: 'hi', localBaseUrl: 'http://192.168.1.5:8080', timeoutMs: 5000 });
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0].url, 'http://192.168.1.5:8080/v1/chat/completions');
  assert.strictEqual(seen[0].body.model, LOCAL_MODEL_ID);
});

await check('G3 cloud chain + reasoning effort requested: still local only', async () => {
  stubFetch();
  await chatOnce({
    user: 'hi',
    chain: ['gemini-3.8-flash', 'gemini-3.6-flash'],
    reasoningEffort: 'high',
    timeoutMs: 5000,
  });
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0].url, DEFAULT_CHAT_URL);
  assert.strictEqual(seen[0].body.model, LOCAL_MODEL_ID);
  assert.strictEqual('reasoning_effort' in seen[0].body, false);
  assert.strictEqual(seen[0].headers.Authorization, undefined);
});

await check('G4 local server down: throws, never falls back to a cloud URL', async () => {
  stubFetch();
  fetchThrows = true;
  await assert.rejects(chatOnce({ user: 'hi', timeoutMs: 5000 }));
  assert.ok(seen.length >= 1);
  for (const call of seen) {
    assert.ok(call.url.startsWith(DEFAULT_LOCAL_BASE_URL), `non-local URL called: ${call.url}`);
  }
});

// Restore local-only env before the cloud-mode section.
if (savedLocalOnlyEnv === undefined) delete process.env.WBA_LOCAL_ONLY;
else process.env.WBA_LOCAL_ONLY = savedLocalOnlyEnv;

// ---- Section H: cloud mode (default) --------------------------------------
// With WBA_LOCAL_ONLY unset, chatOnce must never touch the local
// endpoint. The external API path is used here (FREE_LLM_API_URL/KEY
// set) so the check stays hermetic — no router key-pool reads.
const savedFreeUrl = process.env.FREE_LLM_API_URL;
const savedFreeKey = process.env.FREE_LLM_API_KEY;
process.env.FREE_LLM_API_URL = 'https://llm.example.test/v1';
process.env.FREE_LLM_API_KEY = 'test-key-123';

await check('H1 cloud mode: requested chain + effort go to the external API, never local', async () => {
  assert.strictEqual(isLocalOnly(), false);
  stubFetch();
  const out = await chatOnce({
    user: 'hi',
    chain: ['gemini-3.8-flash', 'gemini-3.6-flash'],
    reasoningEffort: 'high',
    timeoutMs: 5000,
  });
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0].url, 'https://llm.example.test/v1/chat/completions');
  assert.strictEqual(seen[0].body.model, 'gemini-3.8-flash');
  assert.strictEqual(seen[0].headers.Authorization, 'Bearer test-key-123');
  assert.strictEqual(seen[0].body.reasoning_effort, 'high');
  assert.strictEqual(out.model, 'gemini-3.8-flash');
  assert.strictEqual(out.text, 'hello from local');
});

await check('H2 cloud mode: default chain is not the local model', async () => {
  assert.strictEqual(isLocalOnly(), false);
  stubFetch();
  const out = await chatOnce({ user: 'hi', timeoutMs: 5000 });
  assert.strictEqual(seen.length, 1);
  assert.ok(!String(seen[0].url).startsWith(DEFAULT_LOCAL_BASE_URL), `local URL called: ${seen[0].url}`);
  assert.notStrictEqual(seen[0].body.model, LOCAL_MODEL_ID);
  assert.notStrictEqual(out.model, LOCAL_MODEL_ID);
});

if (savedFreeUrl === undefined) delete process.env.FREE_LLM_API_URL;
else process.env.FREE_LLM_API_URL = savedFreeUrl;
if (savedFreeKey === undefined) delete process.env.FREE_LLM_API_KEY;
else process.env.FREE_LLM_API_KEY = savedFreeKey;

globalThis.fetch = realFetch;

if (failures.length) {
  console.error(`FAIL ${checks - failures.length}/${checks} passed`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`PASS ${checks}/${checks} local-model chatOnce checks`);
