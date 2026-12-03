// Round 2 routing fixes (F1–F8) — dead model ids in the picker, the
// server curated fallback, env-key cold boot, seeds, router liveness,
// cold-boot depth, and two stale doc/placeholder strings.
//
// Run: npx tsx server/agent/__tests__/test-r2-routing-fixes.ts
// Exit 0 on pass, non-zero on failure.
//
// Grounding: the live OpenRouter /v1/models list, fetched 2026-12-03 in
// the fix sandbox (no key, no account calls). Live + $0: openrouter/free,
// google/gemma-4-31b-it:free, google/gemma-4-26b-a4b-it:free,
// nvidia/nemotron-3-ultra-550b-a55b:free. ABSENT from that list:
// qwen/qwen3-coder:free, deepseek/deepseek-r1:free,
// deepseek/deepseek-chat-v3-0324:free,
// meta-llama/llama-3.3-70b-instruct:free,
// mistralai/mistral-small-3.1-24b-instruct:free,
// google/gemma-3-27b-it:free,
// qwen/qwen3.6-plus:free (qwen3.6-plus exists only as a PAID model).
// R5 L3: particle-ai/particle-1:free — absent on that same list at R2
// time — is BACK on the live list (verified 2026-12-03, 12 :free ids),
// so it is live again, not dead.
// Groq replacements are the repo's own verified free ids (the server
// curated list + CONFIGURED_FREE_MODELS); Groq has no keyless live list.
//
// No live services: env keys are empty/fake, the test chdirs to a temp
// dir so no persisted catalog exists (F3 exercises the true cold-boot
// fallback), and the catalog is seeded only via setCatalogIdsForTests.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.SERVER_AUTH_TOKEN = 'test-token';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = 'sk-or-test-r2-routing';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.NODE_ENV = 'test';
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

// Cold boot, like test-a20-orchestrator.ts: no persisted catalog file can
// exist under the temp cwd, so firstOpenRouterFreeModel() returns null.
const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-r2-routing-'));
process.chdir(tmpDir);

const { PROVIDER_CATALOG } = await import('../../../src/lib/secretsManager.ts');
const { CURATED_PROVIDER_MODELS, buildEnvOpenRouterKeys } = await import('../apiOrchestrator.ts');
const { CODING_SEED, PLANNING_SEED } = await import('../llmClient.ts');
const { setCatalogIdsForTests } = await import('../modelChain.ts');
const { explicitModelGoesFirst, ROUTER_COLD_BOOT_MODELS, providerOfModel } = await import('../../router/index.ts');

const failures: string[] = [];
let checks = 0;

function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  return Promise.resolve()
    .then(fn)
    .catch((err: unknown) => {
      failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    });
}

/** Ids verified ABSENT from the live OpenRouter catalog 2026-12-03.
 * R5 L3: particle-ai/particle-1:free was in this set at R2 time but is
 * BACK on the live list (verified 2026-12-03), so it is no longer dead
 * and no longer belongs here. */
const DEAD_OPENROUTER_IDS: readonly string[] = [
  'qwen/qwen3-coder:free',
  'deepseek/deepseek-r1:free',
  'deepseek/deepseek-chat-v3-0324:free',
  'meta-llama/llama-3.3-70b-instruct:free',
  'mistralai/mistral-small-3.1-24b-instruct:free',
  'google/gemma-3-27b-it:free',
  'qwen/qwen3.6-plus:free',
];

/** Groq ids whose free access ended (llama-3.3/3.1: 16 Aug 2026;
 * qwen3-32b: shut down 17 Jul 2026, R3 — Groq replacement gpt-oss-120b). */
const DEAD_GROQ_IDS: readonly string[] = ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant', 'qwen/qwen3-32b'];

/** The OpenRouter ids verified live + $0 on 2026-12-03 — the :free
 * roster grew from 4 to 11 (R3 L1: 7 new ids, all verified present +
 * $0 on the live /v1/models list the same day), then to 12 (R5 L3:
 * particle-ai/particle-1:free is back on the live list). */
const LIVE_OPENROUTER_IDS: readonly string[] = [
  'openrouter/free',
  'google/gemma-4-31b-it:free',
  'google/gemma-4-26b-a4b-it:free',
  'nvidia/nemotron-3-ultra-550b-a55b:free',
  'baidu/ernie-5.5-flash-preview:free',
  'liquid/lfm-3-1.7b:free',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
  'nvidia/nemotron-3.5-lightning:free',
  'nvidia/nemotron-3.5-super-vl:free',
  'recursive/flint-v1.1:free',
  'scaledown/toolcall:free',
  'particle-ai/particle-1:free',
];

/** The Groq ids the server curated fallback offers (verified free).
 * R3: qwen/qwen3-32b removed — Groq shut it down 17 Jul 2026. */
const LIVE_GROQ_IDS: readonly string[] = [
  'openai/gpt-oss-120b',
  'openai/gpt-oss-20b',
  'qwen/qwen3.8-27b',
];

function catalogModels(providerId: string): string[] {
  const preset = PROVIDER_CATALOG.find((p) => p.id === providerId);
  assert.ok(preset, `PROVIDER_CATALOG must have a ${providerId} preset`);
  return preset.models.map((m) => m.id);
}

// F1: the client picker offers only live-verified OpenRouter ids —
// none of the five dead R1 ids, and no other id absent from the live list.
await check('F1: client OpenRouter catalog is exactly the live-verified set', () => {
  assert.deepStrictEqual([...catalogModels('openrouter')].sort(), [...LIVE_OPENROUTER_IDS].sort());
  for (const dead of DEAD_OPENROUTER_IDS) {
    assert.ok(!catalogModels('openrouter').includes(dead), `client OpenRouter catalog must not offer dead id ${dead}`);
  }
});

// F1: the client Groq catalog is exactly the server's verified Groq list,
// and the auto-selected default (list[0]) is a live id, not llama-3.3.
await check('F1: client Groq catalog is the verified Groq list with a live default', () => {
  assert.deepStrictEqual([...catalogModels('groq')].sort(), [...LIVE_GROQ_IDS].sort());
  const groq = PROVIDER_CATALOG.find((p) => p.id === 'groq');
  assert.ok(groq);
  assert.strictEqual(groq.models[0]?.id, 'openai/gpt-oss-120b', 'first Groq model (auto-selected default) must be live');
  for (const dead of DEAD_GROQ_IDS) {
    assert.ok(!catalogModels('groq').includes(dead), `client Groq catalog must not offer dead id ${dead}`);
  }
});

// F1: no dead id anywhere in the whole client catalog.
await check('F1: no dead model id anywhere in PROVIDER_CATALOG', () => {
  const all = PROVIDER_CATALOG.flatMap((p) => p.models.map((m) => m.id));
  for (const dead of [...DEAD_OPENROUTER_IDS, ...DEAD_GROQ_IDS]) {
    assert.ok(!all.includes(dead), `PROVIDER_CATALOG must not contain dead id ${dead}`);
  }
});

// F2: the server curated OpenRouter fallback is exactly the live set —
// the three audit-flagged ids plus gemma-3-27b-it:free are gone, and the
// duplicate Gemma 4 26B entry is gone too.
await check('F2: server curated OpenRouter fallback is exactly the live-verified set', () => {
  const ids = CURATED_PROVIDER_MODELS.openrouter.map((m) => m.id);
  assert.deepStrictEqual([...ids].sort(), [...LIVE_OPENROUTER_IDS].sort());
  assert.strictEqual(new Set(ids).size, ids.length, 'curated OpenRouter list must not contain duplicates');
  for (const dead of DEAD_OPENROUTER_IDS) {
    assert.ok(!ids.includes(dead), `curated OpenRouter fallback must not offer dead id ${dead}`);
  }
});

// F1+F2 consistency: client and server offer the same OpenRouter list,
// so the picker can never disagree with the fallback.
await check('F1/F2: client and server OpenRouter lists agree', () => {
  assert.deepStrictEqual(
    [...catalogModels('openrouter')].sort(),
    [...CURATED_PROVIDER_MODELS.openrouter.map((m) => m.id)].sort(),
  );
  assert.deepStrictEqual(
    [...catalogModels('groq')].sort(),
    [...CURATED_PROVIDER_MODELS.groq.map((m) => m.id)].sort(),
  );
});

// F2: no curated list (any provider) contains a duplicate id.
await check('F2: no curated provider list contains duplicates', () => {
  for (const [provider, list] of Object.entries(CURATED_PROVIDER_MODELS)) {
    const ids = list.map((m) => m.id);
    assert.strictEqual(new Set(ids).size, ids.length, `curated ${provider} list must not contain duplicates`);
  }
});

// F3: with no catalog loaded (cold boot), an env OpenRouter key defaults
// to the auto-router, never to a hardcoded single :free id (R2: the
// then-dead particle-1:free; R5 L3: it is live again, but the default
// stays the auto-router).
await check('F3: env OpenRouter keys cold-boot to openrouter/free', async () => {
  const keys = await buildEnvOpenRouterKeys();
  assert.strictEqual(keys.length, 1, 'one env key yields one entry');
  assert.strictEqual(keys[0]?.model, 'openrouter/free');
  assert.ok(!DEAD_OPENROUTER_IDS.includes(keys[0]?.model ?? ''), 'cold-boot default must not be a dead id');
});

// F4: the seeds contain no phantom id — deepseek-r1:free and
// the paid-only qwen3.6-plus:free are gone; the planning seed keeps a
// live free reasoner (Gemma 4 31B) as the Hydrogen alternative.
await check('F4: CODING_SEED / PLANNING_SEED contain no dead or phantom id', () => {
  for (const dead of DEAD_OPENROUTER_IDS) {
    assert.ok(!CODING_SEED.includes(dead), `CODING_SEED must not contain ${dead}`);
    assert.ok(!PLANNING_SEED.includes(dead), `PLANNING_SEED must not contain ${dead}`);
  }
  assert.ok(PLANNING_SEED.includes('google/gemma-4-31b-it:free'), 'PLANNING_SEED must keep a live free reasoner');
  assert.ok(CODING_SEED.includes('google/gemma-4-31b-it:free'), 'CODING_SEED must keep Gemma 4 31B');
  assert.ok(CODING_SEED.includes('nvidia/nemotron-3-ultra-550b-a55b:free'), 'CODING_SEED must keep Nemotron 3 Ultra');
});

// F5: with a known catalog, a dead explicit id does NOT go first, a live
// one does, and the gate still enforces keyed-provider + non-generative.
await check('F5: explicit-model gate checks liveness when the catalog is known', () => {
  setCatalogIdsForTests([
    'gemini-3.5-flash-lite',
    'gemini-3.8-flash',
    'google/gemma-4-31b-it:free',
    'openai/gpt-oss-20b',
  ]);
  try {
    const empty = new Set<string>();
    assert.strictEqual(
      explicitModelGoesFirst('qwen/qwen3-coder:free', empty, new Set(['openrouter'])),
      false,
      'dead explicit id must not go first when the catalog is known',
    );
    assert.strictEqual(
      explicitModelGoesFirst('google/gemma-4-31b-it:free', empty, new Set(['openrouter'])),
      true,
      'live explicit OpenRouter id goes first',
    );
    assert.strictEqual(
      explicitModelGoesFirst('gemini-3.8-flash', empty, new Set(['gemini'])),
      true,
      'live explicit Gemini id goes first',
    );
    assert.strictEqual(
      explicitModelGoesFirst('openai/gpt-oss-20b', empty, new Set(['groq'])),
      true,
      'live explicit Groq id goes first',
    );
    assert.strictEqual(
      explicitModelGoesFirst('google/gemma-4-31b-it:free', empty, new Set(['gemini'])),
      false,
      'live id for an unkeyed provider still does not go first',
    );
    assert.strictEqual(
      explicitModelGoesFirst('gemini-embedding-001', empty, new Set(['gemini'])),
      false,
      'non-generative explicit id still never goes first',
    );
  } finally {
    setCatalogIdsForTests(null);
  }
});

// F5: cold boot (empty catalog) still assumes the explicit model live —
// the gate must not drop the user's chosen model before any catalog
// has ever loaded.
await check('F5: cold boot assumes the explicit model live', () => {
  setCatalogIdsForTests(null);
  assert.strictEqual(
    explicitModelGoesFirst('qwen/qwen3-coder:free', new Set<string>(), new Set(['openrouter'])),
    true,
    'with no catalog known, the explicit model is assumed live (cold boot)',
  );
});

// F6: the cold-boot list is cross-provider, not Gemini-only, and every
// entry maps to the provider the audit says it belongs to.
await check('F6: cold-boot list covers Groq and OpenRouter too', () => {
  assert.ok(ROUTER_COLD_BOOT_MODELS.includes('openai/gpt-oss-20b'), 'cold-boot list must include a Groq id');
  assert.ok(ROUTER_COLD_BOOT_MODELS.includes('google/gemma-4-31b-it:free'), 'cold-boot list must include an OpenRouter :free id');
  assert.strictEqual(providerOfModel('openai/gpt-oss-20b'), 'groq');
  assert.strictEqual(providerOfModel('google/gemma-4-31b-it:free'), 'openrouter');
  for (const geminiId of ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']) {
    assert.ok(ROUTER_COLD_BOOT_MODELS.includes(geminiId), `cold-boot list must keep ${geminiId}`);
  }
});

// F7: the llmClient header comment no longer claims Hydrogen leads the
// coding chain — it states cheap-first.
await check('F7: llmClient header comment states cheap-first, not Hydrogen-first', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'server', 'agent', 'llmClient.ts'), 'utf-8');
  assert.ok(!src.includes('puts Gemini 4 Hydrogen first'), 'stale "Hydrogen first" comment must be gone');
  assert.ok(src.includes('CHEAP-FIRST'), 'header comment must state cheap-first routing');
});

// F8: the Keys UI placeholder no longer suggests the dead qwen3-coder id.
await check('F8: SecretsModal placeholder suggests a live model id', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'src', 'components', 'SecretsModal.tsx'), 'utf-8');
  assert.ok(!src.includes('qwen/qwen3-coder:free'), 'SecretsModal must not mention the dead qwen3-coder id');
  assert.ok(src.includes('google/gemma-4-31b-it:free'), 'SecretsModal placeholder must suggest a live id');
});

console.log(`\nr2-routing-fixes: ${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length > 0) {
  console.log('failures:');
  for (const f of failures) console.log(`  - ${f}`);
  process.exitCode = 1;
}
