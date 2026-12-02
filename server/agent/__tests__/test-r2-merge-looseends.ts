// Final audit Round 2, merge branch — loose ends closed on the merge.
//
// Run: npx tsx server/agent/__tests__/test-r2-merge-looseends.ts
// Exit 0 on pass, non-zero on failure.
//
// - R2-F08: verifyNewSecretsKeys rejects an empty key value (it used to
//   ACCEPT it without verification, landing a blank key in the pool).
// - R2 L-7: repoSourceWriteDenied guards file-edit / file-delete /
//   move-file — a second pairing may not write repo source outside
//   projects/, the owner keeps full access.
// - R2-F05: voice's defaultLiveKeyStore.recordFailure permanently
//   disables a key on 401 (chat parity, router Phase 4A) instead of a
//   24 h park; a 429 stays a cooldown, not a disable.

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SERVER_AUTH_TOKEN = 'test-token';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.NODE_ENV = 'test';

const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-r2-merge-looseends-'));
await fs.promises.mkdir(path.join(tmpDir, 'projects'), { recursive: true });
process.chdir(tmpDir);

// Import AFTER chdir — keyState resolves data/ at import time.
const { verifyNewSecretsKeys, repoSourceWriteDenied } = await import('../../../server.ts');
const { defaultLiveKeyStore } = await import('../voiceLive.ts');
const { getKeyState, resetKeyStateCacheForTests } = await import('../keyState.ts');

const failures: string[] = [];
let total = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  total++;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// R3 S01 C-1: the owner is a RECORDED owner pairing, not "no cookie".
// The old test used a cookie-less request as the owner — that WAS the
// bypass. The first registration claims ownership (first-pair-wins).
const { registerPairing } = await import('../pairingRegistry.ts');
const OWNER_ID = 'aa'.repeat(16);
registerPairing(OWNER_ID);
const ownerReq = { headers: { cookie: `nexus_pair_id=${OWNER_ID}` } } as unknown as Parameters<typeof repoSourceWriteDenied>[1];
const noCookieReq = { headers: { cookie: '' } } as unknown as Parameters<typeof repoSourceWriteDenied>[1];
const secondReq = { headers: { cookie: 'nexus_pair_id=abcdef0123456789abcdef0123456789' } } as unknown as Parameters<typeof repoSourceWriteDenied>[1];

const testKey = (name: string, apiKey: string) => ({
  id: `test-${name}`,
  provider: 'gemini' as const,
  name,
  apiKey,
  model: '',
  isActive: true,
  rpmLimit: 0,
});

// --- R2-F08: empty key values are rejected, known values skip verify ---
await check('F08: empty key value is rejected, not accepted', async () => {
  let verifyCalls = 0;
  const { accepted, rejected } = await verifyNewSecretsKeys(
    [testKey('blank', '   ')],
    new Set<string>(),
    () => { verifyCalls++; return Promise.resolve({ success: true, latencyMs: 0 }); },
  );
  assert.strictEqual(accepted.length, 0, 'empty value must not be accepted');
  assert.strictEqual(rejected.length, 1);
  assert.strictEqual(verifyCalls, 0, 'empty value must not even reach verification');
});

await check('F08: known value is accepted without re-verification; new bad key is rejected', async () => {
  let verifyCalls = 0;
  const { accepted, rejected } = await verifyNewSecretsKeys(
    [
      testKey('existing', 'known-key-value'),
      testKey('bad-new', 'new-bad-key'),
      testKey('good-new', 'new-good-key'),
    ],
    new Set<string>(['known-key-value']),
    (_provider: string, value: string) => { verifyCalls++; return Promise.resolve({ success: value === 'new-good-key', latencyMs: 0 }); },
  );
  assert.deepStrictEqual(accepted.map((k) => k.name).sort(), ['existing', 'good-new']);
  assert.deepStrictEqual(rejected.map((k) => k.name), ['bad-new']);
  assert.strictEqual(verifyCalls, 2, 'only the two unknown values are verified');
});

// --- R2 L-7: repo-source writes confined to the owner ---
await check('L-7: owner may write repo source; second pairing may not', () => {
  assert.strictEqual(repoSourceWriteDenied('server/agent/x.ts', ownerReq), false, 'owner keeps full access');
  assert.strictEqual(repoSourceWriteDenied('server/agent/x.ts', noCookieReq), true, 'no cookie is NEVER the owner (R3 S01 C-1)');
  assert.strictEqual(repoSourceWriteDenied('server/agent/x.ts', secondReq), true, 'second pairing may not write repo source');
  assert.strictEqual(repoSourceWriteDenied('src/App.tsx', secondReq), true);
  assert.strictEqual(repoSourceWriteDenied('package.json', secondReq), true);
  assert.strictEqual(repoSourceWriteDenied('projects/session_a/index.html', secondReq), false, 'own project writes stay allowed');
  assert.strictEqual(repoSourceWriteDenied('data/key-state.json', secondReq), false, 'data/ is the deny-list’s job, not this guard’s');
});

// --- R2-F05: voice 401 permanently disables (chat parity) ---
await check('F05: voice recordFailure(401) disables the key; 429 only cools down', async () => {
  resetKeyStateCacheForTests();
  const runId = Date.now().toString(36);
  const badKey = `r2-merge-401-${runId}`;
  await defaultLiveKeyStore.recordFailure(badKey, 401, 'API key not valid.');
  const disabled = await getKeyState('gemini', badKey);
  assert.strictEqual(disabled?.status, 'disabled', `401 must disable, got ${String(disabled?.status)}`);
  const limitedKey = `r2-merge-429-${runId}`;
  await defaultLiveKeyStore.recordFailure(limitedKey, 429, 'Quota exceeded.');
  const cooled = await getKeyState('gemini', limitedKey);
  assert.strictEqual(cooled?.status, 'cooldown', `429 must cool down, not disable, got ${String(cooled?.status)}`);
});

console.log(`test-r2-merge-looseends: ${String(total - failures.length)}/${String(total)} checks passed`);
if (failures.length > 0) {
  for (const f of failures) console.log(`  FAIL: ${f}`);
  process.exit(1);
}
