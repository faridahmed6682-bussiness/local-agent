// Per-pairing key test (2026-12-04): every pairing can test its OWN keys,
// nobody can probe anyone else's keys.
//
// POST /api/secrets/test-key has two paths now:
//   (1) draft test (raw provider + apiKey, before saving) — open to every
//       authenticated pairing, bounded by a per-pairing rate limit
//       (10/hour); read-only (never saves, never re-enables a disabled key).
//   (2) saved-key test by id — the server resolves the key from the
//       caller's OWN pool only; unknown / foreign keyId → 403.
//
// Run: npx tsx server/agent/__tests__/test-per-pairing-key-test.ts
// Exit 0 on pass, non-zero on failure.
//
// No live services needed: keys are fake values; the no-re-enable check
// runs testApiKey against a localhost stub (provider 'custom' with a
// local baseUrl), never a real provider. All state lives in a temp cwd's
// data/ dir (chdir BEFORE importing — the agent modules resolve data
// paths at load), Firestore is absent.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { KeyConfig } from '../apiOrchestrator.ts';

const PAIRING_A = 'aa'.repeat(16);
const PAIRING_B = 'bb'.repeat(16);
const LEGACY = 'legacy';

process.env.SERVER_AUTH_TOKEN = 'test-token-for-per-pairing-key-test';
process.env.GITHUB_TOKEN_ENCRYPTION_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.GEMINI_API_KEY = '';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';

const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-per-pairing-key-test-'));
process.chdir(TMP_DIR);
await fs.mkdir(path.join(TMP_DIR, 'data'), { recursive: true });

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL: ${name}: ${msg}`);
  }
}

const { resolveSavedKeyForTest, testApiKey } = await import('../apiOrchestrator.ts');
const { checkDraftTestLimit, resetDraftTestLimitsForTests, DRAFT_TEST_LIMIT_PER_HOUR } = await import('../draftTestLimiter.ts');
const { disableKey, enableKey, getKeyState, resetKeyStateCacheForTests } = await import('../keyState.ts');

function fakeKey(id: string, addedBy: string | null | undefined, provider = 'gemini'): KeyConfig {
  return {
    id,
    provider: provider as KeyConfig['provider'],
    name: `key ${id}`,
    apiKey: `fake-value-for-${id}`,
    model: 'gemini-3.8-flash',
    isActive: true,
    rpmLimit: 15,
    ...(addedBy === undefined ? {} : { addedBy }),
  };
}

const pool: KeyConfig[] = [
  fakeKey('sk-a', PAIRING_A),
  fakeKey('sk-b', PAIRING_B),
  fakeKey('sk-legacy', null),
  fakeKey('env-gemini-0', undefined),
];

// ---------------------------------------------------------------------------
// resolveSavedKeyForTest — own pool only, same 403 for unknown vs foreign.
// ---------------------------------------------------------------------------
await check('keyId: own key resolves', () => {
  const r = resolveSavedKeyForTest(pool, PAIRING_A, 'sk-a');
  assert.ok(r.ok, `expected ok, got ${JSON.stringify(r)}`);
  assert.strictEqual(r.key.id, 'sk-a');
});

await check('keyId: other pairing key is 403-shaped', () => {
  const r = resolveSavedKeyForTest(pool, PAIRING_A, 'sk-b');
  assert.ok(!r.ok, `expected refusal, got ${JSON.stringify(r)}`);
});

await check('keyId: unknown id is 403-shaped, same message as foreign', () => {
  const foreign = resolveSavedKeyForTest(pool, PAIRING_A, 'sk-b');
  const unknown = resolveSavedKeyForTest(pool, PAIRING_A, 'sk-nope');
  assert.ok(!foreign.ok && !unknown.ok, 'both must refuse');
  assert.strictEqual(foreign.error, unknown.error, 'unknown vs foreign must not leak which one it is');
});

await check('keyId: legacy key resolves for the legacy caller', () => {
  const r = resolveSavedKeyForTest(pool, LEGACY, 'sk-legacy');
  assert.ok(r.ok, `expected ok, got ${JSON.stringify(r)}`);
});

await check('keyId: legacy key refuses a non-owner pairing', () => {
  const r = resolveSavedKeyForTest(pool, PAIRING_B, 'sk-legacy');
  assert.ok(!r.ok, `expected refusal, got ${JSON.stringify(r)}`);
});

await check('keyId: server-wide env key resolves for any pairing', () => {
  const r = resolveSavedKeyForTest(pool, PAIRING_B, 'env-gemini-0');
  assert.ok(r.ok, `env keys are server-wide (same as chat turns), got ${JSON.stringify(r)}`);
});

// ---------------------------------------------------------------------------
// checkDraftTestLimit — 10/hour per pairing, isolated, resettable.
// ---------------------------------------------------------------------------
await check('limiter: 10 allowed, 11th denied', () => {
  resetDraftTestLimitsForTests();
  assert.strictEqual(DRAFT_TEST_LIMIT_PER_HOUR, 10, 'the documented limit is 10/hour');
  for (let i = 0; i < 10; i += 1) {
    assert.ok(checkDraftTestLimit(PAIRING_A).allowed, `attempt ${String(i + 1)} must be allowed`);
  }
  const denied = checkDraftTestLimit(PAIRING_A);
  assert.ok(!denied.allowed, '11th attempt must be denied');
  assert.ok(denied.retryAfterSec > 0, 'denial must say how long to wait');
});

await check('limiter: pairings are isolated', () => {
  resetDraftTestLimitsForTests();
  for (let i = 0; i < 10; i += 1) checkDraftTestLimit(PAIRING_A);
  assert.ok(!checkDraftTestLimit(PAIRING_A).allowed, 'A must be exhausted');
  assert.ok(checkDraftTestLimit(PAIRING_B).allowed, 'B must be unaffected');
});

await check('limiter: window expiry frees the budget again', () => {
  resetDraftTestLimitsForTests();
  const t0 = Date.now();
  for (let i = 0; i < 10; i += 1) checkDraftTestLimit(PAIRING_A, t0);
  assert.ok(!checkDraftTestLimit(PAIRING_A, t0).allowed, 'exhausted inside the window');
  assert.ok(checkDraftTestLimit(PAIRING_A, t0 + 61 * 60 * 1000).allowed, 'allowed again after the window');
});

await check('limiter: reset clears all buckets', () => {
  resetDraftTestLimitsForTests();
  for (let i = 0; i < 10; i += 1) checkDraftTestLimit(PAIRING_A);
  resetDraftTestLimitsForTests();
  assert.ok(checkDraftTestLimit(PAIRING_A).allowed, 'must be allowed after reset');
});

// ---------------------------------------------------------------------------
// No re-enable: a successful test must NEVER resurrect a disabled key.
// The control (default opts) proves the harness really exercises the
// re-enable path — without it the reenable:false assertion would pass
// vacuously. Provider 'custom' against a localhost stub: the stub
// answers 200 to POST /v1/chat/completions, so testApiKey succeeds
// without any real provider.
// ---------------------------------------------------------------------------
const FAKE_CUSTOM_KEY = 'fake-custom-key-for-no-reenable-test';
let stubHits = 0;
const stub = http.createServer((_req, res) => {
  stubHits += 1;
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
});
await new Promise<void>((resolve) => { stub.listen(0, '127.0.0.1', () => { resolve(); }); });
const stubPort = (stub.address() as { port: number }).port;
const stubBase = `http://127.0.0.1:${String(stubPort)}`;
try {
  resetKeyStateCacheForTests();
  await check('no-reenable: successful test with reenable:false leaves a disabled key disabled', async () => {
    await disableKey('custom', FAKE_CUSTOM_KEY, 'test-disable');
    const before = await getKeyState('custom', FAKE_CUSTOM_KEY);
    assert.strictEqual(before?.status, 'disabled', `setup must disable the key, got ${String(before?.status)}`);
    const hitsBefore = stubHits;
    const result = await testApiKey('custom', FAKE_CUSTOM_KEY, 'gpt-4o-mini', stubBase, { reenable: false });
    assert.ok(result.success, `stubbed test must succeed, got ${JSON.stringify(result)}`);
    assert.ok(stubHits > hitsBefore, 'the provider call must really have happened');
    const after = await getKeyState('custom', FAKE_CUSTOM_KEY);
    assert.strictEqual(after?.status, 'disabled', `disabled key must stay disabled, got ${String(after?.status)}`);
  });

  await check('no-reenable CONTROL: default opts re-enable a disabled key on success', async () => {
    const before = await getKeyState('custom', FAKE_CUSTOM_KEY);
    assert.strictEqual(before?.status, 'disabled', `control setup must still be disabled, got ${String(before?.status)}`);
    const result = await testApiKey('custom', FAKE_CUSTOM_KEY, 'gpt-4o-mini', stubBase);
    assert.ok(result.success, `stubbed test must succeed, got ${JSON.stringify(result)}`);
    const after = await getKeyState('custom', FAKE_CUSTOM_KEY);
    assert.strictEqual(after?.status, 'live', `default opts must re-enable (proves the harness exercises the path), got ${String(after?.status)}`);
    await enableKey('custom', FAKE_CUSTOM_KEY);
  });
} finally {
  await new Promise<void>((resolve) => { stub.close(() => { resolve(); }); });
}

// ---------------------------------------------------------------------------
// Source-level: the route wires both new paths and drops the owner-only
// draft gate (the routes cannot be exercised without booting the app).
// ---------------------------------------------------------------------------
const serverText = await (async (): Promise<string> => {
  const testDir = path.dirname(new URL(import.meta.url).pathname);
  return fs.readFile(path.join(testDir, '..', '..', '..', 'server.ts'), 'utf-8');
})();

await check('source: test-key draft path is rate-limited per pairing', () => {
  assert.ok(serverText.includes('checkDraftTestLimit(callerKey)'), 'route must call checkDraftTestLimit');
  assert.ok(serverText.includes('429'), 'over-limit must answer 429');
});

await check('source: test-key resolves saved keys from the caller pool', () => {
  assert.ok(serverText.includes('resolveSavedKeyForTest(keys, callerOwnerKey, keyId)'), 'route must resolve by id from the caller pool');
});

await check('source: test-key never re-enables on either path', () => {
  const hits = (serverText.match(/reenable: false/g) || []).length;
  assert.ok(hits >= 2, `expected reenable:false on both paths, got ${String(hits)}`);
});

await check('source: owner-only draft gate is gone', () => {
  assert.ok(!serverText.includes('Testing a key directly belongs to the owner'), 'the old owner-only 403 must be gone from server.ts');
});

if (failures.length > 0) {
  console.error(`per-pairing-key-test: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`per-pairing-key-test: all ${String(checks)} checks passed.`);
