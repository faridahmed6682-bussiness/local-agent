// Gemini embedding models (gemini-embedding-001 / gemini-embedding-2):
// register only, no feature.
//
// Proves, with fetch stubbed (no live keys, no network):
//   - both embedding ids are present in the catalog after refreshCatalog()
//     with Gemini configured (they seed from CONFIGURED_FREE_MODELS even
//     when the live Gemini fetch fails — and when it succeeds, since live
//     discovery only lists generateContent models and can never see them);
//   - they are NEVER in any text chain: getChainForTask() for every task,
//     and cheapChain() / codingChain() / planningChain() / chatChain().
//   - verifyLive() never verifies them for a text chain, and a stored
//     embedding primary is gated out by gateGeminiPrimary().
//
// Run: npx tsx server/agent/__tests__/test-gemini-embeddings.ts (exit 0 = pass)
import assert from 'node:assert';

process.env.GEMINI_API_KEYS = 'test-embedding-key';
process.env.GEMINI_API_KEY = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.FREE_LLM_API_URL = '';
process.env.FREE_LLM_API_KEY = '';

const EMBEDDINGS = ['gemini-embedding-001', 'gemini-embedding-2'] as const;

// Live catalog fetches fail fast (no network in tests) — the configured
// seed is what must put the embeddings in the catalog.
const realFetch = globalThis.fetch;
globalThis.fetch = (): Promise<Response> =>
  Promise.resolve(new Response('{"error":{"message":"unavailable in tests"}}', { status: 503 }));

const {
  refreshCatalog,
  listCatalogIds,
  getChainForTask,
  verifyLive,
  isNonGenerativeModel,
  isModelExcluded,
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

function assertNoEmbeddings(name: string, chain: string[]): void {
  for (const id of EMBEDDINGS) {
    assert.ok(!chain.includes(id), `${name} must never contain ${id} (got: ${chain.join(', ')})`);
  }
}

// 1. Registry: both embedding ids are in the catalog after a refresh
//    with Gemini configured (live fetches all failed — seed only).
await check('refresh with Gemini configured puts both embeddings in the catalog', async () => {
  const counts = await refreshCatalog();
  assert.strictEqual(counts.live, false, 'no live source answered in tests');
  const ids = listCatalogIds();
  for (const id of EMBEDDINGS) assert.ok(ids.includes(id), `catalog must contain ${id}`);
  // Generative Gemini models seeded alongside — the catalog is not
  // embeddings-only, so the chain assertions below are meaningful.
  assert.ok(ids.includes('gemini-3.8-flash'), 'catalog must also contain gemini-3.8-flash');
});

// 2. Embeddings are NOT excluded from the catalog (isModelExcluded is
//    for paid/retired/media models) — they are non-generative instead.
await check('embeddings are catalogued, not excluded; isNonGenerativeModel flags them', () => {
  for (const id of EMBEDDINGS) {
    assert.strictEqual(isModelExcluded(id), false, `${id} must not be in the paid/retired blocklist`);
    assert.strictEqual(isNonGenerativeModel(id), true, `${id} must be non-generative`);
  }
  assert.strictEqual(isNonGenerativeModel('gemini-3.8-flash'), false);
  assert.strictEqual(isNonGenerativeModel('gemini-4-hydrogen'), false);
});

// 3. No text chain from the quality-ordered builder contains an embedding.
await check('getChainForTask never contains an embedding id (any task)', () => {
  for (const task of ['coding', 'planning', 'chat'] as const) {
    const chain = getChainForTask(task, undefined, 12).map((e) => e.model);
    assert.ok(chain.length > 0, `${task} chain must be non-empty`);
    assertNoEmbeddings(`getChainForTask(${task})`, chain);
  }
  // Provider-filtered too — the Gemini-only chain is where an embedding
  // would otherwise rank (scoreModel gives unknown ids 50).
  const geminiChain = getChainForTask('coding', 'gemini', 12).map((e) => e.model);
  assertNoEmbeddings('getChainForTask(coding, gemini)', geminiChain);
});

// 4. The llmClient chains never contain an embedding id.
await check('cheapChain/codingChain/planningChain/chatChain never contain an embedding id', () => {
  assertNoEmbeddings('cheapChain()', cheapChain());
  assertNoEmbeddings('codingChain()', codingChain());
  assertNoEmbeddings('planningChain()', planningChain());
  assertNoEmbeddings('chatChain()', chatChain());
});

// 5. verifyLive never verifies an embedding id for a text chain.
await check('verifyLive drops embedding ids', () => {
  assert.deepStrictEqual(verifyLive([...EMBEDDINGS]), []);
  assert.deepStrictEqual(verifyLive(['gemini-3.8-flash', ...EMBEDDINGS]), ['gemini-3.8-flash']);
});

// 6. A stored embedding primary is gated out of the Gemini text chain.
await check('gateGeminiPrimary rejects embedding primaries, keeps generative ones', () => {
  for (const id of EMBEDDINGS) assert.strictEqual(gateGeminiPrimary(id), null);
  assert.strictEqual(gateGeminiPrimary('gemini-3.8-flash'), 'gemini-3.8-flash');
  assert.strictEqual(gateGeminiPrimary(null), null);
});

// 7. Even if embeddings entered the catalog via live discovery someday
//    (test-seeded here), the chain builder still keeps them out.
await check('test-seeded embeddings still never enter a text chain', () => {
  setCatalogIdsForTests(['gemini-3.8-flash', ...EMBEDDINGS]);
  try {
    const chain = getChainForTask('coding', undefined, 12).map((e) => e.model);
    assert.ok(chain.includes('gemini-3.8-flash'), 'generative model must stay in the chain');
    assertNoEmbeddings('getChainForTask(coding) with test-seeded embeddings', chain);
    assert.deepStrictEqual(verifyLive([...EMBEDDINGS]), []);
  } finally {
    setCatalogIdsForTests(null);
  }
});

globalThis.fetch = realFetch;

if (failures.length) {
  console.error(`FAIL (${String(failures.length)}/${String(checks)}):\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
console.log(`PASS: test-gemini-embeddings ${String(checks)}/${String(checks)}`);
