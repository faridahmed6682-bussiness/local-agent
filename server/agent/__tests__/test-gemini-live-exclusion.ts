// Gemini Live-API-only models must NEVER enter a text chain.
//
// getChainForTask builds text chains from the live Gemini catalog, and
// Live model ids are generateContent-incompatible: a text-chain call on
// one fails. They are excluded at ingestion (EXCLUDED_MODEL_PATTERNS:
// /-live/ and /native-audio/) so that even if Google's live model list
// ever returns them, they can never enter a chain.
//
// Proves, with fetch stubbed (no live keys, no network):
//   - isModelExcluded() is true for every known Live id, and false for
//     every legitimate free text id (the patterns cannot over-match);
//   - a stubbed live Gemini list containing Live ids still leaves them
//     OUT of the catalog after refreshCatalog() (generative ids kept);
//   - seeded Live ids (the way the existing tests seed the catalog)
//     never enter getChainForTask() / cheapChain() / codingChain() /
//     planningChain(), including through env-override chains;
//   - a stored Live primary is gated out by gateGeminiPrimary().
//
// The voice Live proxy is unaffected by design: it uses
// gemini-3.8-live* directly through the Live API (voiceLive.ts
// VOICE_LIVE_MODELS), never via the catalog or a text chain.
//
// Run: npx tsx server/agent/__tests__/test-gemini-live-exclusion.ts (exit 0 = pass)
import assert from 'node:assert';

process.env.GEMINI_API_KEYS = 'test-live-key';
process.env.GEMINI_API_KEY = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.FREE_LLM_API_URL = '';
process.env.FREE_LLM_API_KEY = '';
process.env.FREE_LLM_API_MODEL_CHEAP = '';
process.env.FREE_LLM_API_MODEL_CODING = '';
process.env.FREE_LLM_API_MODEL_PLANNING = '';

// Every known Live-API-only id (brief, 2026-12-03).
const LIVE_IDS = [
  'gemini-4-live',
  'gemini-3.8-live',
  'gemini-3.8-live-extended-thinking',
  'gemini-3.1-flash-live-preview',
  'gemini-4-live-translate',
  'gemini-3.5-live-translate-preview',
  'gemini-3.5-transcribe-live',
  'gemini-2.5-flash-native-audio',
] as const;

// Every legitimate free text id the patterns must NOT match.
const FREE_TEXT_IDS = [
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-2.5-flash-lite',
  'gemma-3-27b-it',
  'openai/gpt-oss-120b',
  'openai/gpt-oss-20b',
  'qwen/qwen3.8-27b',
  'particle-ai/particle-1:free',
  'nvidia/nemotron-3-ultra-550b-a55b:free',
  'google/gemma-4-31b-it:free',
  'google/gemma-4-26b-a4b-it:free',
  'gemini-embedding-001',
  'gemini-embedding-2',
] as const;

const realFetch = globalThis.fetch;
globalThis.fetch = (input: unknown): Promise<Response> => {
  const url = String(input);
  if (url.includes('generativelanguage.googleapis.com/v1beta/models')) {
    // Google's live list, as it would look if it ever returned Live ids
    // WITH generateContent listed — the exclusion must still drop them.
    const models = [...LIVE_IDS, 'gemini-3.8-flash', 'gemini-4-hydrogen'].map((id) => ({
      name: `models/${id}`,
      supportedGenerationMethods: ['generateContent'],
    }));
    return Promise.resolve(new Response(JSON.stringify({ models }), { status: 200 }));
  }
  return Promise.resolve(new Response('{"error":{"message":"unavailable in tests"}}', { status: 503 }));
};

const {
  refreshCatalog,
  listCatalogIds,
  getChainForTask,
  verifyLive,
  isModelExcluded,
  isNonGenerativeModel,
  setCatalogIdsForTests,
} = await import('../modelChain.ts');
const { cheapChain, codingChain, planningChain, chatChain } = await import('../llmClient.ts');
const { gateGeminiPrimary } = await import('../apiOrchestrator.ts');

const failures: string[] = [];
let checks = 0;
function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  return Promise.resolve()
    .then(fn)
    .catch((e: unknown) => {
      failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
    });
}

function assertNoLiveIds(name: string, chain: string[]): void {
  for (const id of LIVE_IDS) {
    assert.ok(!chain.includes(id), `${name} must never contain ${id} (got: ${chain.join(', ')})`);
  }
}

// 1. The patterns match every Live id and no legitimate free text id.
await check('isModelExcluded: all Live ids excluded, all free text ids kept', () => {
  for (const id of LIVE_IDS) assert.strictEqual(isModelExcluded(id), true, `${id} must be excluded`);
  for (const id of FREE_TEXT_IDS) assert.strictEqual(isModelExcluded(id), false, `${id} must NOT be excluded`);
});

// 2. Live ids in Google's live list are dropped at ingestion; generative
//    ids from the same list are kept; embeddings still seed.
await check('refreshCatalog drops Live ids from a live Gemini list', async () => {
  const counts = await refreshCatalog();
  assert.strictEqual(counts.live, true, 'stubbed Gemini live fetch must count as a live source');
  assert.strictEqual(counts.geminiLive, 2, 'only the 2 generative ids survive the live list');
  const ids = listCatalogIds();
  for (const id of LIVE_IDS) assert.ok(!ids.includes(id), `catalog must not contain ${id}`);
  assert.ok(ids.includes('gemini-3.8-flash'), 'catalog must contain gemini-3.8-flash');
  assert.ok(ids.includes('gemini-4-hydrogen'), 'catalog must contain gemini-4-hydrogen');
  assert.ok(ids.includes('gemini-embedding-001'), 'embeddings must still seed when live fetch succeeds');
  assert.ok(ids.includes('gemini-embedding-2'), 'embeddings must still seed when live fetch succeeds');
});

// 3. Seeded Live ids (direct catalog injection, as the existing tests
//    do) never enter any quality-ordered text chain.
await check('seeded Live ids never enter getChainForTask (any task)', () => {
  setCatalogIdsForTests(['gemini-3.8-flash', ...LIVE_IDS]);
  try {
    for (const task of ['coding', 'planning', 'chat'] as const) {
      const chain = getChainForTask(task, undefined, 12).map((e) => e.model);
      assert.ok(chain.includes('gemini-3.8-flash'), `${task} chain must keep gemini-3.8-flash`);
      assertNoLiveIds(`getChainForTask(${task})`, chain);
    }
    const geminiChain = getChainForTask('coding', 'gemini', 12).map((e) => e.model);
    assertNoLiveIds('getChainForTask(coding, gemini)', geminiChain);
  } finally {
    setCatalogIdsForTests(null);
  }
});

// 4. The llmClient chains never contain a Live id, even with the ids
//    in the catalog — including through env-override chains (verifyLive).
await check('cheapChain/codingChain/planningChain/chatChain never contain a Live id', () => {
  setCatalogIdsForTests(['gemini-3.5-flash-lite', 'gemini-3.8-flash', ...LIVE_IDS]);
  try {
    assertNoLiveIds('codingChain()', codingChain());
    assertNoLiveIds('planningChain()', planningChain());
    assertNoLiveIds('chatChain()', chatChain());
    assert.ok(codingChain().includes('gemini-3.8-flash'), 'coding chain must keep gemini-3.8-flash');

    // Env overrides naming a Live id: verifyLive drops it, the
    // generative id in the same override survives.
    process.env.FREE_LLM_API_MODEL_CHEAP = 'gemini-4-live,gemini-3.5-flash-lite';
    try {
      const cheap = cheapChain();
      assert.ok(cheap.includes('gemini-3.5-flash-lite'), 'cheap override must keep gemini-3.5-flash-lite');
      assertNoLiveIds('cheapChain() env override', cheap);
    } finally {
      process.env.FREE_LLM_API_MODEL_CHEAP = '';
    }
    process.env.FREE_LLM_API_MODEL_CODING = 'gemini-3.8-live,gemini-3.8-flash';
    try {
      const coding = codingChain();
      assert.ok(coding.includes('gemini-3.8-flash'), 'coding override must keep gemini-3.8-flash');
      assertNoLiveIds('codingChain() env override', coding);
    } finally {
      process.env.FREE_LLM_API_MODEL_CODING = '';
    }
    process.env.FREE_LLM_API_MODEL_PLANNING = 'gemini-3.5-transcribe-live,gemini-3.8-flash';
    try {
      const planning = planningChain();
      assert.ok(planning.includes('gemini-3.8-flash'), 'planning override must keep gemini-3.8-flash');
      assertNoLiveIds('planningChain() env override', planning);
    } finally {
      process.env.FREE_LLM_API_MODEL_PLANNING = '';
    }
    assert.deepStrictEqual(verifyLive([...LIVE_IDS]), []);
  } finally {
    setCatalogIdsForTests(null);
  }
});

// 5. A stored Live primary is gated out of the Gemini text chain.
await check('gateGeminiPrimary rejects Live primaries, keeps generative ones', () => {
  for (const id of LIVE_IDS) assert.strictEqual(gateGeminiPrimary(id), null);
  assert.strictEqual(gateGeminiPrimary('gemini-3.8-flash'), 'gemini-3.8-flash');
  assert.strictEqual(gateGeminiPrimary('gemini-4-hydrogen'), 'gemini-4-hydrogen');
});

// (R1 L3) Decision 1 is non-generative: it has no generateContent
// method, so it must never enter a text chain even when catalogued.
await check('isNonGenerativeModel covers gemini-decision-1; seeded Decision ids never enter a chain', () => {
  assert.strictEqual(isNonGenerativeModel('gemini-decision-1'), true, 'decision-1 must be non-generative');
  assert.strictEqual(isNonGenerativeModel('gemini-embedding-001'), true, 'embedding must stay non-generative');
  assert.strictEqual(isNonGenerativeModel('gemini-3.8-flash'), false, 'a generative id must not match');
  setCatalogIdsForTests(['gemini-decision-1', 'gemini-3.8-flash', 'gemini-3.5-flash-lite']);
  try {
    for (const task of ['chat', 'coding', 'planning'] as const) {
      const chain = getChainForTask(task, undefined, 8).map((e) => e.model);
      assert.ok(!chain.includes('gemini-decision-1'), `decision-1 entered the ${task} chain: ${chain.join(', ')}`);
    }
  } finally {
    setCatalogIdsForTests(null);
  }
});

globalThis.fetch = realFetch;

if (failures.length) {
  console.error(`FAIL (${String(failures.length)}/${String(checks)}):\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
console.log(`PASS: test-gemini-live-exclusion ${String(checks)}/${String(checks)}`);
