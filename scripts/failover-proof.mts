// Failover proof tests — mocks/stubs ONLY, no real API keys, no network.
// Run: npx tsx scripts/failover-proof.mts
// Proves:
//  1. Live Gemini discovery feeds the catalog (fetchGeminiModels + refreshCatalog),
//     paid models excluded at ingestion, CONFIGURED ids are fallback-only.
//  2. Router with Gemini+Groq-only keys reaches Gemini (no cap exhaustion on
//     keyless OpenRouter :free skips).
//  3. Router 429 on the first Gemini model with ALL keys -> drops to the next
//     Gemini model, same-model key rotation first (both keys tried on model 1).
//  4. nextAfterFailure returns the entry AFTER the failed model, not the first
//     same-tier entry.
//  5. recordRouterKeyFailure honours an HTTP-date Retry-After (parseRetryAfter,
//     not parseInt -> NaN -> 65 s floor).
//  6. Key-test HTML guard: parseJsonSafe returns null for an HTML body and the
//     Bengali SERVER_WAKING_MESSAGE is shown instead of the raw SyntaxError.
//  7. normalizeModelName accepts a live-discovered Gemini id.
//  8. Orchestrator all-keys-429 rule (shouldDropGeminiModel).
//  9-16. Unified persisted key-state store (failover Phase 2): success
//     survives a simulated restart; 401 parks 24 h as 'limited'; 429 RPD
//     parks until midnight Pacific; 429 RPM honours max(65, Retry-After);
//     a corrupt key-state file is preserved and the store starts empty;
//     the same key value via two pool ids is ONE entry (keyState level,
//     router level, and orchestrator rehydrate level).
import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';

// --- key-state backup -------------------------------------------------------
// The proof's router tests now persist fake-key state to data/key-state.json
// (failover Phase 2 wiring). Back it up up front and restore at the end so
// the proof never leaves fake state behind — or clobbers real state.
const KEY_STATE_PATH = path.resolve(process.cwd(), 'data/key-state.json');
const KEY_STATE_DIR = path.dirname(KEY_STATE_PATH);
let keyStateBackup: Buffer | null = null;
let keyStateExisted = false;
try {
  keyStateBackup = await fs.readFile(KEY_STATE_PATH);
  keyStateExisted = true;
} catch { /* no key-state file yet */ }
const corruptBefore = new Set(
  (await fs.readdir(KEY_STATE_DIR).catch(() => [] as string[])).filter((f) => f.startsWith('key-state.json.corrupt-')),
);
async function restoreKeyStateBackup(): Promise<void> {
  try {
    if (keyStateExisted && keyStateBackup) {
      await fs.mkdir(KEY_STATE_DIR, { recursive: true });
      await fs.writeFile(KEY_STATE_PATH, keyStateBackup);
    } else {
      await fs.rm(KEY_STATE_PATH, { force: true });
    }
    // Remove any .corrupt-* files this proof run created.
    const after = await fs.readdir(KEY_STATE_DIR).catch(() => [] as string[]);
    for (const f of after) {
      if (f.startsWith('key-state.json.corrupt-') && !corruptBefore.has(f)) {
        await fs.rm(path.join(KEY_STATE_DIR, f), { force: true }).catch(() => {});
      }
    }
  } catch { /* best-effort cleanup */ }
}

// --- Fake keys (obviously not real) ---------------------------------------
process.env.GEMINI_API_KEYS = 'AIzaFAKEKEYONE,AIzaFAKEKEYTWO';
process.env.GROQ_API_KEYS = 'gsk_FAKEGROQKEY';
// No OpenRouter keys on purpose: the old 5-attempt cap died skipping :free models.
delete process.env.OPENROUTER_API_KEYS;
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;

const calls: Array<{ url: string; model?: string; key?: string }> = [];

// --- Global fetch stub -----------------------------------------------------
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = String(input);
  const body = init?.body ? JSON.parse(String(init.body)) : null;
  const auth = String(init?.headers?.Authorization || init?.headers?.authorization || '');
  const key = auth.replace(/^Bearer /, '');
  calls.push({ url, model: body?.model, key: key.slice(0, 12) });

  // Catalog discovery
  if (url.startsWith('https://generativelanguage.googleapis.com/v1beta/models?key=')) {
    return new Response(JSON.stringify({ models: [
      { name: 'models/gemini-4-hydrogen', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.1-flash-lite', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-4-argon', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-1.5-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-embedding-001', supportedGenerationMethods: ['embedContent'] },
    ] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (url === 'https://openrouter.ai/api/v1/models') {
    return new Response(JSON.stringify({ data: [
      { id: 'nvidia/nemotron-3-ultra-550b-a55b:free', context_length: 100000 },
      { id: 'google/gemma-4-31b-it:free', context_length: 100000 },
      { id: 'baidu/ernie-5.5-flash:free', context_length: 100000 },
    ] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }

  // Provider chat completions (router path): 429 for gemini-4-hydrogen on
  // BOTH fake keys, success on gemini-3.8-flash.
  if (url.includes('generativelanguage.googleapis.com/v1beta/openai/chat/completions')) {
    if (body?.model === 'gemini-4-hydrogen') {
      return new Response(JSON.stringify({ error: { message: 'Quota exceeded for quota metric generate_requests_per_minute_per_project', code: 429 } }),
        { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '30' } });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok from ' + body?.model } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (url.includes('api.groq.com')) {
    return new Response(JSON.stringify({ choices: [{ message: { content: 'groq ok' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (url.includes('openrouter.ai/api/v1/chat/completions')) {
    return new Response(JSON.stringify({ choices: [{ message: { content: 'or ok' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  throw new Error('Unexpected fetch: ' + url);
}) as any;

const { refreshCatalog, getChainForTask, nextAfterFailure, isModelExcluded, nextMidnightPacificMs } =
  await import('../server/agent/modelChain.ts');
const { routeChatCompletion } = await import('../server/router/index.ts');
const { recordRouterKeyFailure, listRouterKeys, routerKeyStatus } =
  await import('../server/router/keys.ts');
const { parseJsonSafe, SERVER_WAKING_MESSAGE } =
  await import('../src/components/SecretsModal.tsx');
const { normalizeModelName, shouldDropGeminiModel, rehydrateKeyStats, getKeyPoolStatus } = await import('../server/agent/apiOrchestrator.ts');
const {
  getKeyState, listKeyStates, isKeyUsable,
  recordKeySuccess: ksSuccess, recordKeyFailure: ksFailure,
  resetKeyStateCacheForTests, keyFingerprint,
} = await import('../server/agent/keyState.ts');

let passed = 0;
const ok = (name: string, fn: () => void) => { fn(); passed++; console.log(`  PASS ${name}`); };

// 1. Live Gemini discovery --------------------------------------------------
const counts = await refreshCatalog();
console.log('catalog counts:', JSON.stringify(counts));
ok('live Gemini fetch ingested (geminiLive=3, argon/1.5/embedding dropped)', () => {
  assert.equal(counts.geminiLive, 3);
  assert.equal(isModelExcluded('gemini-4-argon'), true);
});
ok('catalog has live Gemini ids, no argon, no ernie', () => {
  const coding = getChainForTask('coding', 'gemini', 12).map((e) => e.model);
  console.log('  gemini coding chain:', coding.join(', '));
  assert.ok(coding.includes('gemini-4-hydrogen'));
  assert.ok(coding.includes('gemini-3.8-flash'));
  assert.ok(!coding.some((m) => /argon|ernie|1\.5/.test(m)));
  assert.equal(coding[0], 'gemini-4-hydrogen'); // Hydrogen still first (score 95)
});
ok('CONFIGURED ids are fallback-only when live fetch succeeds', () => {
  // gemini-2.5-pro is in CONFIGURED_FREE_MODELS but NOT in the live stub list.
  const ids = getChainForTask('coding', 'gemini', 20).map((e) => e.model);
  assert.ok(!ids.includes('gemini-2.5-pro'), '2.5-pro must not seed when live list exists');
});

// 4. nextAfterFailure --------------------------------------------------------
ok('nextAfterFailure returns the entry AFTER the failed model', () => {
  const chain = getChainForTask('coding', undefined, 12);
  const first = chain[0].model;
  const next = nextAfterFailure(first, 'coding');
  assert.ok(next && next.model !== first, `next after ${first} must differ, got ${next?.model}`);
  const idx = chain.findIndex((e) => e.model === first);
  const nextIdx = chain.findIndex((e) => e.model === next.model);
  assert.ok(nextIdx > idx, `next (${nextIdx}) must come after failed (${idx}) in chain`);
});

// 2+3. Router failover -------------------------------------------------------
calls.length = 0;
const result = await routeChatCompletion({
  model: 'auto:smart',
  messages: [{ role: 'user', content: 'build a landing page' }],
  stream: false,
});
const servedText = await result.response.text();
console.log('  served model:', result.model, '| provider:', result.provider, '| key:', result.keyName);
console.log('  provider calls:', calls.filter((c) => c.model).map((c) => `${c.model}@${c.key}`).join(' | '));
ok('router reaches Gemini despite keyless OpenRouter :free models in catalog', () => {
  assert.equal(result.provider, 'gemini');
  assert.ok(!result.model.endsWith(':free'));
});
ok('all keys tried on model 1 before dropping to model 2 (same-model rotation)', () => {
  const hydrogenCalls = calls.filter((c) => c.model === 'gemini-4-hydrogen');
  assert.equal(hydrogenCalls.length, 2, `expected 2 keys tried on hydrogen, got ${hydrogenCalls.length}`);
  assert.equal(result.model, 'gemini-3.8-flash');
  assert.ok(servedText.includes('gemini-3.8-flash'));
});

// 5. HTTP-date Retry-After ----------------------------------------------------
// (STEP 16 (d): selectRouterKey was deleted as dead production code; the
// proof picks its key from the real rotation list, listRouterKeys().)
const geminiKeys = await listRouterKeys('gemini');
const key = geminiKeys[0];
assert.ok(key, 'expected a gemini key');
const httpDate = new Date(Date.now() + 300_000).toUTCString(); // 300 s out
await recordRouterKeyFailure(key.id, 429, httpDate, 'rate limit');
const status = (await routerKeyStatus()).find((k) => k.id === key.id)!;
console.log('  key cooldown retryInSec for HTTP-date Retry-After (300s):', status.retryInSec);
ok('HTTP-date Retry-After honoured (~300 s, not the 65 s floor)', () => {
  assert.ok(status.retryInSec! > 200 && status.retryInSec! <= 300,
    `expected ~300 s, got ${status.retryInSec}`);
});

// 6. Key-test HTML guard -------------------------------------------------------
{
  const html = new Response('<!DOCTYPE html><html><body>waking up</body></html>',
    { status: 503, headers: { 'Content-Type': 'text/html' } });
  assert.equal(await parseJsonSafe(html), null);
  const json = new Response(JSON.stringify({ success: true }), { headers: { 'Content-Type': 'application/json' } });
  assert.deepEqual(await parseJsonSafe(json), { success: true });
  passed++; console.log('  PASS parseJsonSafe returns null for an HTML wake-up page');
}
ok('Bengali waking message says the key was NOT checked', () => {
  assert.ok(SERVER_WAKING_MESSAGE.includes('এখনো যাচাই হয়নি'));
  assert.ok(!/Unexpected token|DOCTYPE/i.test(SERVER_WAKING_MESSAGE));
});

// 7. normalizeModelName ---------------------------------------------------------
ok('normalizeModelName accepts a live-discovered Gemini id', () => {
  assert.equal(normalizeModelName('gemini', 'gemini-3.8-flash'), 'gemini-3.8-flash');
  assert.equal(normalizeModelName('gemini', 'gemini-4-hydrogen'), 'gemini-4-hydrogen');
});

// 8. Orchestrator all-keys-429 rule -------------------------------------------
ok('shouldDropGeminiModel: false until every key 429s, true once all have', () => {
  const all = new Set(['k1', 'k2', 'k3']);
  assert.equal(shouldDropGeminiModel(new Set(['k1']), all), false);
  assert.equal(shouldDropGeminiModel(new Set(['k1', 'k2']), all), false);
  assert.equal(shouldDropGeminiModel(new Set(['k1', 'k2', 'k3']), all), true);
  assert.equal(shouldDropGeminiModel(new Set(), new Set()), false);
});

// 9-16. Unified persisted key-state store (failover Phase 2) ------------------
// Fake keys only. The real data/key-state.json (if any) was backed up at the
// top of this script and is restored in the finally below, so the proof
// never leaves fake state behind.
const KS_ONE = 'AIzaFAKEKEYSTATEONE';
const KS_401 = 'AIzaFAKEKEYSTATE401';
const KS_RPD = 'gsk_FAKEKEYSTATERPD';
const KS_RPM = 'AIzaFAKEKEYSTATERPM';
const KS_SHARED = 'AIzaFAKEKEYSTATESHARED';
const KS_ORCH = 'AIzaFAKEKEYSTATEORCH';
try {
  // 9. persist -> simulated restart -> state survives
  await ksSuccess('gemini', KS_ONE);
  await ksSuccess('gemini', KS_ONE);
  let s = await getKeyState('gemini', KS_ONE);
  assert.ok(s && s.totalRequests === 2 && s.usesToday === 2 && s.status === 'live');
  resetKeyStateCacheForTests(); // simulated restart: drop the in-memory cache
  s = await getKeyState('gemini', KS_ONE);
  ok('keyState: success persists across a simulated restart', () => {
    assert.ok(s && s.totalRequests === 2 && s.usesToday === 2 && s.status === 'live',
      `expected 2 requests / live after reload, got ${JSON.stringify(s && { totalRequests: s.totalRequests, usesToday: s.usesToday, status: s.status })}`);
  });

  // 10. 401 -> status 'limited' with a 24 h park
  const t401Before = Date.now();
  await ksFailure('gemini', KS_401, { status: 401 });
  const s401 = await getKeyState('gemini', KS_401);
  const usable401 = await isKeyUsable('gemini', KS_401);
  ok("keyState: 401 parks 24 h as 'limited' with the invalid-key label", () => {
    assert.ok(s401);
    assert.equal(s401!.status, 'limited');
    assert.equal(s401!.lastError, 'Invalid API key — check the key');
    assert.ok(s401!.cooldownUntil >= t401Before + 24 * 3600 * 1000 - 5000, `cooldownUntil ${s401!.cooldownUntil} too early`);
    assert.ok(s401!.cooldownUntil <= Date.now() + 24 * 3600 * 1000 + 5000, `cooldownUntil ${s401!.cooldownUntil} too late`);
    assert.equal(usable401, false);
  });

  // 11. 429 RPD -> cooldownUntil == next midnight Pacific
  const expectedMidnight = nextMidnightPacificMs();
  await ksFailure('groq', KS_RPD, { status: 429, message: 'Quota exceeded for quota metric generate_requests_per_day_per_project' });
  const sRpd = await getKeyState('groq', KS_RPD);
  console.log('  RPD cooldownUntil vs midnight Pacific:', sRpd?.cooldownUntil, 'vs', expectedMidnight);
  ok('keyState: 429 RPD parks until midnight Pacific', () => {
    assert.ok(sRpd);
    assert.equal(sRpd!.status, 'limited');
    assert.equal(sRpd!.limitKind, 'rpd');
    assert.ok(Math.abs(sRpd!.cooldownUntil - expectedMidnight) < 2000,
      `cooldownUntil ${sRpd!.cooldownUntil} != midnight Pacific ${expectedMidnight}`);
  });

  // 12. 429 RPM -> max(65, Retry-After) seconds (Retry-After 30 -> 65 s floor)
  const tRpmBefore = Date.now();
  await ksFailure('gemini', KS_RPM, { status: 429, retryAfter: '30', message: 'Quota exceeded for quota metric generate_requests_per_minute_per_project' });
  const sRpm = await getKeyState('gemini', KS_RPM);
  ok('keyState: 429 RPM honours max(65, Retry-After)', () => {
    assert.ok(sRpm);
    assert.equal(sRpm!.status, 'cooldown');
    assert.equal(sRpm!.limitKind, 'rpm');
    assert.ok(sRpm!.cooldownUntil >= tRpmBefore + 64_000 && sRpm!.cooldownUntil <= tRpmBefore + 67_000,
      `cooldownUntil ${sRpm!.cooldownUntil} not ~65 s out`);
  });

  // 13. corrupt key-state file -> preserved + empty store + no crash
  await fs.writeFile(KEY_STATE_PATH, '{not json!!!', 'utf-8');
  resetKeyStateCacheForTests();
  const afterCorrupt = await listKeyStates();
  const corruptFiles = (await fs.readdir(KEY_STATE_DIR))
    .filter((f) => f.startsWith('key-state.json.corrupt-') && !corruptBefore.has(f));
  console.log('  corrupt backup file(s):', corruptFiles.join(', ') || '(none)');
  ok('keyState: corrupt file is preserved, store starts empty, no crash', () => {
    assert.equal(afterCorrupt.length, 0);
    assert.ok(corruptFiles.length >= 1, 'expected a preserved .corrupt-* file');
  });

  // 14. same key value via two different ids maps to ONE state entry
  await ksSuccess('gemini', KS_SHARED);
  await ksSuccess('gemini', KS_SHARED);
  const sharedFp = keyFingerprint(KS_SHARED);
  const sharedEntries = (await listKeyStates()).filter((e) => e.fingerprint === sharedFp);
  ok('keyState: same value via two ids is ONE entry', () => {
    assert.equal(sharedEntries.length, 1, `expected 1 entry for ${sharedFp.slice(0, 12)}, got ${sharedEntries.length}`);
    assert.equal(sharedEntries[0].totalRequests, 2);
  });
  // Router level: a failure recorded under the router-pool id for
  // AIzaFAKEKEYONE lands in the store under the same value — still one entry.
  const routerGemini = await listRouterKeys('gemini');
  const rkOne = routerGemini.find((k) => k.key === 'AIzaFAKEKEYONE');
  assert.ok(rkOne, 'expected AIzaFAKEKEYONE in the router pool');
  await recordRouterKeyFailure(rkOne.id, 429, '120', 'rate limit');
  const rkState = await getKeyState('gemini', 'AIzaFAKEKEYONE');
  const rkEntries = (await listKeyStates()).filter((e) => e.fingerprint === keyFingerprint('AIzaFAKEKEYONE'));
  ok('router failure persists to the unified store under the key value', () => {
    assert.ok(rkState && rkState.status === 'cooldown' && rkState.cooldownUntil > Date.now());
    assert.equal(rkEntries.length, 1);
  });

  // 15. orchestrator cold start: an RPD park recorded in the store is still
  // a park after the in-memory stats are cold — both ids sharing the value.
  await ksFailure('gemini', KS_ORCH, { status: 429, message: 'Quota exceeded for quota metric generate_requests_per_day_per_project' });
  resetKeyStateCacheForTests(); // cold store: rehydrate must read from disk
  const orchKeys = [
    { id: 'orch-test-a', provider: 'gemini' as const, name: 'orch a', apiKey: KS_ORCH, model: 'gemini-4-hydrogen', isActive: true, rpmLimit: 15 },
    { id: 'orch-test-b', provider: 'gemini' as const, name: 'orch b', apiKey: KS_ORCH, model: 'gemini-4-hydrogen', isActive: true, rpmLimit: 15 },
  ];
  await rehydrateKeyStats(orchKeys);
  const orchStatus = getKeyPoolStatus(orchKeys);
  const expectedMidnight2 = nextMidnightPacificMs();
  ok('orchestrator rehydrate: RPD park survives restart, both ids parked', () => {
    assert.equal(orchStatus.length, 2);
    for (const st of orchStatus) {
      assert.equal(st.status, 'cooldown');
      assert.equal(st.limitKind, 'rpd');
      assert.ok(st.dailyResetAt && Math.abs(st.dailyResetAt - expectedMidnight2) < 2000,
        `dailyResetAt ${st.dailyResetAt} != midnight Pacific ${expectedMidnight2}`);
    }
  });
} finally {
  await restoreKeyStateBackup();
}

globalThis.fetch = realFetch;
console.log(`\nFAILOVER PROOF: ${passed} checks passed, 0 failed.`);
