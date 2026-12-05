// SEC-H1 + BRW-H1 + SEC-L3 (full-code audit, Phase 2): "no pairing cookie
// means no data access" close + agent-path live-tab owner filter.
//
// Every check is a NEGATIVE CONTROL — it FAILS on the pre-fix behaviour
// and passes only with the fix.
//
// Run: npx tsx server/agent/__tests__/test-sec-h1-close.ts (exit 0 = pass)
// No live services: all state lives in a temp cwd; no network use.
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.SERVER_AUTH_TOKEN = 'test-server-token-for-sec-h1-close';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.RENDER_EXTERNAL_URL = 'https://sec-h1-test.onrender.com';
process.env.NODE_ENV = 'test';

const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-sec-h1-'));
await fs.promises.mkdir(path.join(tmpDir, 'data'), { recursive: true });
await fs.promises.mkdir(path.join(tmpDir, 'projects'), { recursive: true });
process.chdir(tmpDir);

const { pairingAccessDecision } = await import('../../auth.ts');
const { initServerAuth } = await import('../../auth.ts');
const { selfFetchHeaders } = await import('../geminiService.ts');
const {
  setLiveSessionOwnerForTests,
  resetLiveSessionOwnersForTests,
  setLiveSessionOwnersFileForTests,
  setLiveSessionOwnersMirrorForTests,
  screenshotAuthCookies,
  canAccessLiveSession,
} = await import('../browserWorker.ts');
const { filterOwnedLiveTabs } = await import('../apiOrchestrator.ts');

await initServerAuth();

const PAIRING_A = 'aa'.repeat(16);
const PAIRING_B = 'bb'.repeat(16);
const VICTIM_SESSION = 'live-victim-session';
const OWN_SESSION = 'live-own-session';
const UNKNOWN_SESSION = 'live-unknown-session';

const failures: string[] = [];
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL: ${name}: ${msg}`);
  }
}

// ---------------------------------------------------------------------------
// 1. pairingAccessDecision — the /api gate (SEC-H1)
// ---------------------------------------------------------------------------
await check('gate: /api/auth/pair with no pairing is allowed (pair flow)', () => {
  assert.strictEqual(pairingAccessDecision('/api/auth/pair', null, false), 'allow');
});
await check('gate: /api/health with no pairing is allowed', () => {
  assert.strictEqual(pairingAccessDecision('/api/health', null, false), 'allow');
  assert.strictEqual(pairingAccessDecision('/api/health?x=1', null, false), 'allow');
});
await check('gate: revoked pairing is refused even on data routes', () => {
  assert.strictEqual(pairingAccessDecision('/api/chats', PAIRING_B, true), 'revoked');
  assert.strictEqual(pairingAccessDecision('/api/tools/bash', PAIRING_B, true), 'revoked');
});
await check('gate: GitHub OAuth callback with no pairing is allowed (state-bound)', () => {
  assert.strictEqual(pairingAccessDecision('/api/github/oauth/callback', null, false), 'allow');
  assert.strictEqual(pairingAccessDecision('/api/github/oauth/callback?code=x&state=y', null, false), 'allow');
});
await check('gate: no pairing id on a data route needs pairing (the close)', () => {
  assert.strictEqual(pairingAccessDecision('/api/chats', null, false), 'pairing-required');
  assert.strictEqual(pairingAccessDecision('/api/secrets', null, false), 'pairing-required');
  assert.strictEqual(pairingAccessDecision('/api/router/keys/abc', null, false), 'pairing-required');
  assert.strictEqual(pairingAccessDecision('/api/tools/bash', null, false), 'pairing-required');
  assert.strictEqual(pairingAccessDecision('/api/projects/x/files', null, false), 'pairing-required');
});
await check('gate: a valid pairing id is allowed on data routes', () => {
  assert.strictEqual(pairingAccessDecision('/api/chats', PAIRING_A, false), 'allow');
  assert.strictEqual(pairingAccessDecision('/api/tools/bash', PAIRING_A, false), 'allow');
});

// ---------------------------------------------------------------------------
// 2. filterOwnedLiveTabs — the agent-path owner filter (BRW-H1)
// ---------------------------------------------------------------------------
setLiveSessionOwnersFileForTests(path.join(tmpDir, 'live-owners.json'));
setLiveSessionOwnersMirrorForTests(null);
resetLiveSessionOwnersForTests();
setLiveSessionOwnerForTests(VICTIM_SESSION, PAIRING_B);
setLiveSessionOwnerForTests(OWN_SESSION, PAIRING_A);

await check('liveTabs: a foreign session id is dropped for the caller', () => {
  const kept = filterOwnedLiveTabs(
    [{ id: VICTIM_SESSION, url: 'https://example.com/' }, { id: OWN_SESSION, url: 'https://example.org/' }],
    PAIRING_A,
  );
  assert.deepStrictEqual(kept.map((t) => t.id), [OWN_SESSION]);
});
await check('liveTabs: the victim pairing keeps its own session', () => {
  const kept = filterOwnedLiveTabs(
    [{ id: VICTIM_SESSION, url: 'https://example.com/' }, { id: OWN_SESSION }],
    PAIRING_B,
  );
  assert.deepStrictEqual(kept.map((t) => t.id), [VICTIM_SESSION]);
});
await check('liveTabs: an unrecorded session id is dropped (fail closed)', () => {
  const kept = filterOwnedLiveTabs([{ id: UNKNOWN_SESSION }], PAIRING_A);
  assert.deepStrictEqual(kept, []);
});
await check('liveTabs: empty input stays empty', () => {
  assert.deepStrictEqual(filterOwnedLiveTabs([], PAIRING_A), []);
});

// ---------------------------------------------------------------------------
// 3. selfFetchHeaders — the turn's pairing id rides the self-fetch (SEC-H1)
// ---------------------------------------------------------------------------
await check('selfFetch: loopback preview fetch carries the pairing header', () => {
  const headers = selfFetchHeaders('http://127.0.0.1:3000/projects/session_x/index.html', { pairingId: PAIRING_A });
  assert.strictEqual(headers.Authorization, 'Bearer test-server-token-for-sec-h1-close');
  assert.strictEqual(headers['x-nexus-pairing'], PAIRING_A);
});
await check('selfFetch: no pairing id means no pairing header (fails closed)', () => {
  const headers = selfFetchHeaders('http://127.0.0.1:3000/projects/session_x/index.html', { pairingId: null });
  assert.strictEqual(headers.Authorization, 'Bearer test-server-token-for-sec-h1-close');
  assert.ok(!('x-nexus-pairing' in headers));
});
await check('selfFetch: model-supplied URLs get no credentials at all', () => {
  const headers = selfFetchHeaders('http://127.0.0.1:3000/projects/session_x/index.html', { pairingId: PAIRING_A }, true);
  assert.deepStrictEqual(headers, {});
});
await check('selfFetch: public-origin preview fetch carries the pairing header', () => {
  const headers = selfFetchHeaders('https://sec-h1-test.onrender.com/projects/session_x/index.html', {
    pairingId: PAIRING_B,
    origin: 'https://sec-h1-test.onrender.com',
  });
  assert.strictEqual(headers.Authorization, 'Bearer test-server-token-for-sec-h1-close');
  assert.strictEqual(headers['x-nexus-pairing'], PAIRING_B);
});
await check('selfFetch: foreign hosts get no credentials', () => {
  const headers = selfFetchHeaders('https://evil.example.com/projects/x/index.html', { pairingId: PAIRING_A });
  assert.deepStrictEqual(headers, {});
});

// ---------------------------------------------------------------------------
// 4. screenshotAuthCookies — the pairing cookie rides the worker browser
// ---------------------------------------------------------------------------
await check('screenshot cookies: self-host gets auth + pairing cookies', () => {
  const cookies = screenshotAuthCookies('https://sec-h1-test.onrender.com/projects/session_x/index.html', PAIRING_A);
  assert.ok(cookies);
  assert.strictEqual(cookies.find((c) => c.name === 'nexus_auth')?.value, 'test-server-token-for-sec-h1-close');
  assert.strictEqual(cookies.find((c) => c.name === 'nexus_pair_id')?.value, PAIRING_A);
});
await check('screenshot cookies: no pairing id means auth cookie only', () => {
  const cookies = screenshotAuthCookies('https://sec-h1-test.onrender.com/projects/session_x/index.html', null);
  assert.ok(cookies);
  assert.strictEqual(cookies.length, 1);
  assert.strictEqual(cookies[0].name, 'nexus_auth');
});
await check('screenshot cookies: a malformed pairing id is never sent', () => {
  const cookies = screenshotAuthCookies('https://sec-h1-test.onrender.com/projects/session_x/index.html', 'not-a-pairing-id');
  assert.ok(cookies);
  assert.strictEqual(cookies.find((c) => c.name === 'nexus_pair_id'), undefined);
});
await check('screenshot cookies: foreign hosts get no cookies', () => {
  assert.strictEqual(screenshotAuthCookies('https://evil.example.com/page', PAIRING_A), undefined);
});

// ---------------------------------------------------------------------------
// 4b. Null-token behaviour — the server lock is removed, so in production
// the token is null; the pairing header / cookie must still ride (HIGH
// blocker fix: verify_live_preview of a pairing-claimed session project
// and worker screenshots of it 403'd without them). Runs in a child
// process because this file's own process has a token (SERVER_AUTH_TOKEN
// is set at the top for sections 3–4), so it cannot observe null-token
// behaviour itself. The child never sets SERVER_AUTH_TOKEN and never
// calls initServerAuth(), so getServerAuthToken() is null there.
// ---------------------------------------------------------------------------
await check('no-token: pairing header + cookie ride with a null token', () => {
  const repoRootNoToken = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const helper = path.join(tmpDir, 'no-token-helper.mts');
  const helperSrc = `// Null-token probe (server lock removed): no
// SERVER_AUTH_TOKEN is set and initServerAuth() is never called, so
// getServerAuthToken() is null.
import assert from 'node:assert';
process.env.RENDER_EXTERNAL_URL = 'https://sec-h1-test.onrender.com';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
const { selfFetchHeaders } = await import('${repoRootNoToken}/server/agent/geminiService.ts');
const { screenshotAuthCookies } = await import('${repoRootNoToken}/server/agent/browserWorker.ts');
const PAIRING_A = 'aa'.repeat(16);
// selfFetchHeaders: the pairing header rides with a null token, and no
// Authorization is ever attached.
assert.deepStrictEqual(
  selfFetchHeaders('http://127.0.0.1:3000/projects/session_x/index.html', { pairingId: PAIRING_A }),
  { 'x-nexus-pairing': PAIRING_A },
);
assert.deepStrictEqual(
  selfFetchHeaders('https://sec-h1-test.onrender.com/projects/session_x/index.html', {
    pairingId: PAIRING_A,
    origin: 'https://sec-h1-test.onrender.com',
  }),
  { 'x-nexus-pairing': PAIRING_A },
);
assert.deepStrictEqual(
  selfFetchHeaders('http://127.0.0.1:3000/projects/session_x/index.html', { pairingId: null }),
  {},
);
assert.deepStrictEqual(
  selfFetchHeaders('https://evil.example.com/projects/x/index.html', { pairingId: PAIRING_A }),
  {},
);
assert.deepStrictEqual(
  selfFetchHeaders('http://127.0.0.1:3000/projects/session_x/index.html', { pairingId: PAIRING_A }, true),
  {},
);
// screenshotAuthCookies: the pairing cookie rides with a null token,
// with no auth cookie alongside it.
const cookies = screenshotAuthCookies('https://sec-h1-test.onrender.com/projects/session_x/index.html', PAIRING_A);
assert.ok(cookies);
assert.strictEqual(cookies.length, 1);
assert.strictEqual(cookies[0].name, 'nexus_pair_id');
assert.strictEqual(cookies[0].value, PAIRING_A);
assert.strictEqual(screenshotAuthCookies('https://sec-h1-test.onrender.com/projects/session_x/index.html', null), undefined);
assert.strictEqual(screenshotAuthCookies('https://evil.example.com/page', PAIRING_A), undefined);
console.log(JSON.stringify({ nullTokenProbe: 'pass' }));
`;
  fs.writeFileSync(helper, helperSrc);
  const childEnv = { ...process.env };
  delete childEnv.SERVER_AUTH_TOKEN;
  const out = execFileSync(path.join(repoRootNoToken, 'node_modules', '.bin', 'tsx'), [helper], {
    cwd: tmpDir,
    encoding: 'utf-8',
    timeout: 60000,
    env: childEnv,
  });
  const parsed = JSON.parse(out.trim().split('\n').pop() ?? '{}') as { nullTokenProbe?: string };
  assert.strictEqual(parsed.nullTokenProbe, 'pass', `null-token probe failed, output: ${out}`);
});

// ---------------------------------------------------------------------------
// 5. Wiring — the gates are actually mounted (source-level, same pattern
//    as test-browser-phase1.ts route-wiring assertions)
// ---------------------------------------------------------------------------
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const serverSrc = await fs.promises.readFile(path.join(repoRoot, 'server.ts'), 'utf-8');
const voiceSrc = await fs.promises.readFile(path.join(repoRoot, 'server', 'agent', 'voiceLive.ts'), 'utf-8');
const screencastSrc = await fs.promises.readFile(path.join(repoRoot, 'server', 'agent', 'liveScreencastProxy.ts'), 'utf-8');

await check('wiring: CORS preflight allows X-Nexus-Pairing (SEC-L3)', () => {
  assert.ok(
    serverSrc.includes("Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Nexus-Pairing'"),
    'Allow-Headers must list X-Nexus-Pairing',
  );
});
await check('wiring: /api middleware applies pairingAccessDecision', () => {
  assert.ok(serverSrc.includes('pairingAccessDecision(url, resolvePairingId(req)'), '/api gate must call pairingAccessDecision');
});
await check('wiring: /projects mount refuses a missing pairing id', () => {
  const idx = serverSrc.indexOf('// S18-H5 / S01 H-1 (R1)');
  assert.ok(idx >= 0, '/projects ownership middleware must exist');
  assert.ok(
    serverSrc.slice(idx, idx + 1400).includes('resolvePairingId(req) === null'),
    '/projects middleware must refuse a missing pairing id',
  );
});
await check('wiring: /generated mount refuses a missing pairing id', () => {
  const idx = serverSrc.indexOf("app.use('/generated'");
  assert.ok(idx >= 0, '/generated mount must exist');
  assert.ok(
    serverSrc.slice(idx, idx + 600).includes('resolvePairingId(req) === null'),
    '/generated mount must refuse a missing pairing id',
  );
});
await check('wiring: voice-live WS upgrade refuses a missing pairing id', () => {
  assert.ok(voiceSrc.includes('resolvePairingId(req) === null'), 'voiceLive must refuse a missing pairing id');
});
await check('wiring: screencast WS upgrade refuses a missing pairing id', () => {
  assert.ok(screencastSrc.includes('resolvePairingId(req) === null'), 'liveScreencastProxy must refuse a missing pairing id');
});

// ---------------------------------------------------------------------------
// 6. canAccessLiveSession — the owner pairing claims the legacy slot
//    (SEC-H1 follow-through). The pairing close requires every caller to
//    present a pairing id, whose ownerKey is the id itself — the old
//    strict equality (unrecorded session <=> ownerKey 'legacy' only)
//    would have locked the owner out of their own pre-tracking live
//    sessions. ownerMatches is the designed rule (R3 S01 C-1).
// ---------------------------------------------------------------------------
const { registerPairing, resetPairingRegistryForTests } = await import('../pairingRegistry.ts');
resetPairingRegistryForTests();
resetLiveSessionOwnersForTests();
// Fresh temp cwd: no registry file yet, so the first registration
// claims ownership — this is the owner's browser.
registerPairing(PAIRING_A);
await check('live access: an owner pairing reaches an unrecorded (legacy) session', () => {
  assert.strictEqual(canAccessLiveSession('live-legacy-session', PAIRING_A), true);
});
await check('live access: a non-owner pairing cannot reach an unrecorded session', () => {
  assert.strictEqual(canAccessLiveSession('live-legacy-session', PAIRING_B), false);
});
await check('live access: legacy ownerKey still reaches an unrecorded session', () => {
  assert.strictEqual(canAccessLiveSession('live-legacy-session', 'legacy'), true);
});
setLiveSessionOwnerForTests('live-recorded-legacy', 'legacy');
await check('live access: an owner pairing reaches a legacy-recorded session', () => {
  assert.strictEqual(canAccessLiveSession('live-recorded-legacy', PAIRING_A), true);
});
await check('live access: a non-owner pairing cannot reach a legacy-recorded session', () => {
  assert.strictEqual(canAccessLiveSession('live-recorded-legacy', PAIRING_B), false);
});
setLiveSessionOwnerForTests('live-foreign', PAIRING_B);
await check('live access: an owner pairing cannot reach another pairing session', () => {
  assert.strictEqual(canAccessLiveSession('live-foreign', PAIRING_A), false);
});
await check('live access: the owning pairing reaches its own session', () => {
  assert.strictEqual(canAccessLiveSession('live-foreign', PAIRING_B), true);
});
resetLiveSessionOwnersForTests();
resetPairingRegistryForTests();

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed:\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
console.log('\ntest-sec-h1-close: all checks passed');
