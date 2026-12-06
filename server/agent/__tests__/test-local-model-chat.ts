// Local-only chatOnce gate (Termux llama-server) — unit tests.
//
// Run: npx tsx server/agent/__tests__/test-local-model-chat.ts
// Exit 0 on pass, non-zero on failure. No live network: global fetch is
// stubbed. Proves the no-cloud-call guarantee — chatOnce in this repo
// calls ONLY the local endpoint with the pinned model, no API key and no
// reasoning_effort, even when a cloud chain and an effort are requested.
import assert from 'node:assert';
import { chatOnce } from '../llmClient.ts';
import { LOCAL_MODEL_ID, DEFAULT_LOCAL_BASE_URL } from '../localModel.ts';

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

globalThis.fetch = realFetch;

if (failures.length) {
  console.error(`FAIL ${checks - failures.length}/${checks} passed`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`PASS ${checks}/${checks} local-model chatOnce checks`);
