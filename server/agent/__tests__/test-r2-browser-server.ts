// Final audit Round 2 — cluster G2 (browser server-side): S03 M1 / M2 /
// L3 / L4 / L5.
//
// Run: npx tsx server/agent/__tests__/test-r2-browser-server.ts
// Exit 0 on pass, non-zero on failure.
//
// No live worker needed: global fetch is stubbed for the worker's
// /health, /api/live/:id (status probe), /api/live/start and the
// free-model chat completions; the screencast check runs against a
// fake worker WebSocket server on localhost (same pattern as
// test-browser-phase1.ts).
//
// Cases:
//   M2 — cookie-store owner allow-list: an OWNER pairing (or legacy)
//     may import into an unclaimed store and then owns it; any other
//     pairing gets 403; the claim is first-wins and is released when
//     the store is deleted (R1 M4: first-claim is owner-only — a
//     non-owner first import is refused, so a second pairing can
//     never claim an empty store and overwrite the owner's sign-in).
//     R4 S03-M4: the old "legacy always allowed" blanket pass is
//     removed — no HTTP request ever reaches the allow-list with
//     ownerKey 'legacy' (the routes 403 cookie-less callers first),
//     so 'legacy' now matches only a store recorded as owned by
//     'legacy', like any other owner key. Static: all six
//     /api/browser/live/*-cookies routes still call the guard, the
//     guard consults the allow-list, POST claims, DELETE releases.
//   M1 — cap probe: a transient (502) probe keeps the record and its
//     cap slot; a session-gone 404 drops the record and restore
//     proceeds; the worker is woken BEFORE any probe (fetch order
//     proves it) so a sleeping worker never deletes records; the
//     probe is a cheap status GET, never a frame fetch.
//   L4 — session-gone: structural 'session_gone' code counts on any
//     4xx/5xx; a structured 404 naming another problem does not; the
//     prose regex survives only as a fallback for non-JSON bodies.
//     R1 L2 — the cap is checked before the worker is woken: an
//     at-cap caller is refused fast, with zero wake pings, while the
//     worker is still asleep.
//   L3 — screencast proxy: after frames flowed, a dead worker WS
//     still closes the browser socket (1011, SSE fallback signal).
//     Static: onWorkerGone no longer has the !hadFrame guard.
//   L5 — translateText: one empty chunk is skipped (the good pieces
//     survive, skippedEmptyChunks counts it); all-empty still throws.

import assert from 'node:assert';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import WebSocket, { WebSocketServer } from 'ws';
import { initServerAuth } from '../../auth.ts';

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function waitFor(cond: () => boolean, timeoutMs = 5000, label = 'condition'): Promise<void> {
  const started = Date.now();
  while (!cond()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}


// Fake credentials — never real values.
const TEST_SERVER_TOKEN = 'test-server-token-r2-browser';
const TEST_WORKER_KEY = 'fake-worker-key-for-tests-only';
const TEST_SESSION_ID = 'test-session-r2browser';

process.env.GEMINI_API_KEYS = 'AIzaFAKEKEYONE';
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_KEY;
process.env.FREE_LLM_API_URL = 'https://llm.example.test';
process.env.FREE_LLM_API_KEY = 'fake-free-llm-key';
process.env.FREE_LLM_API_ROUTING = 'off';
delete process.env.GEMINI_API_KEY;
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;
process.env.BROWSER_WORKER_URL = 'http://127.0.0.1:1';
process.env.BROWSER_WORKER_KEY = TEST_WORKER_KEY;
process.env.SERVER_AUTH_TOKEN = TEST_SERVER_TOKEN;

const {
  canAccessCookieStore,
  claimCookieStoreOwner,
  releaseCookieStoreOwner,
  getCookieStoreOwnerForTests,
  resetCookieStoreOwnersForTests,
  setCookieStoreOwnersFileForTests,
  isWorkerSessionGoneError,
  startLiveSession,
  adoptLiveSession,
  setLiveSessionOwnerForTests,
  setLiveSessionOwnersFileForTests,
  resetLiveSessionOwnersForTests,
  getLiveSessionOwner,
  canAccessLiveSession,
} = await import('../browserWorker.ts');
const { translateText } = await import('../liveTranslate.ts');
const {
  attachLiveScreencast,
  closeAllLiveScreencasts,
  LIVE_SCREENCAST_WS_PATH,
} = await import('../liveScreencastProxy.ts');
const {
  registerPairing,
  setPairingRegistryFileForTests,
} = await import('../pairingRegistry.ts');

await initServerAuth();

// R1 M4: first-claim is owner-only — point the pairing registry at a
// temp file and register pair-a first (first-pair-wins claims
// ownership), so the M2 checks can tell an owner first-claim apart
// from a non-owner one. pair-b is never registered: a plain pairing.
setPairingRegistryFileForTests(path.join(tmpdir(), `r2-pairings-${String(process.pid)}.json`));
registerPairing('pair-a');

// R3: cookie claims persist to disk — point the registry at a temp file
// so these tests never touch the real data/cookie-store-owners.json.
setCookieStoreOwnersFileForTests(path.join(tmpdir(), `r2-cookie-owners-${String(process.pid)}.json`));
// R4 S03-M5: live-session owners persist too — same temp-file treatment.
setLiveSessionOwnersFileForTests(path.join(tmpdir(), `r2-live-owners-${String(process.pid)}.json`));

// ---------------------------------------------------------------------------
// Fetch stub (worker health / live status / start / popups + free model)
// ---------------------------------------------------------------------------
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

type StatusBehaviour = 'alive' | 'gone' | 'gone-code' | 'flaky';
const statusBehaviour: Record<string, StatusBehaviour> = {
  'alive-1': 'alive',
  'dead-1': 'gone',
  'dead-2': 'gone',
  'dead-3': 'gone',
  'flaky-1': 'flaky',
  'sleepy-1': 'alive',
  o1: 'alive',
  o2: 'alive',
};
let healthSucceedAfter = 1; // health call number that first answers ok
let healthCalls = 0;
let workerAsleep = false; // while true, status probes answer 502
let frameCalls = 0;
const fetchLog: string[] = [];
let modelReplies: string[] = [];
let modelCalls = 0;

function workerGoneError(body: Record<string, unknown>): Response {
  return jsonResponse({ ok: false, ...body }, 404);
}

globalThis.fetch = (input: unknown, init?: { body?: unknown; method?: string }): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const method = (init?.method || 'GET').toUpperCase();
  fetchLog.push(`${method} ${url}`);
  if (url.startsWith('https://llm.example.test/chat/completions') && method === 'POST') {
    const reply = modelReplies[modelCalls] ?? 'হ্যালো বিশ্ব।';
    modelCalls += 1;
    return Promise.resolve(jsonResponse({
      choices: [{ message: { content: reply } }],
      usage: { prompt_tokens: 10, completion_tokens: 12, total_tokens: 22 },
    }));
  }
  if (url.endsWith('/health')) {
    healthCalls += 1;
    if (healthCalls >= healthSucceedAfter) {
      workerAsleep = false;
      return Promise.resolve(jsonResponse({ ok: true }));
    }
    return Promise.reject(new Error('connect ECONNREFUSED'));
  }
  const frameMatch = url.match(/\/api\/live\/([^/]+)\/frame$/);
  if (frameMatch && method === 'GET') {
    frameCalls += 1;
    return Promise.resolve(new Response('fake-jpeg', { status: 200 }));
  }
  if (url.endsWith('/api/live/start') && method === 'POST') {
    return Promise.resolve(jsonResponse({ ok: true, sessionId: 'new-1', url: 'https://a.example/page' }));
  }
  const popupsMatch = url.match(/\/api\/live\/([^/]+)\/popups$/);
  if (popupsMatch && method === 'GET') {
    return Promise.resolve(jsonResponse({
      ok: true,
      sessionId: decodeURIComponent(popupsMatch[1]),
      popups: [{ sessionId: 'popup-9', url: 'https://popup.example/', title: 'Popup' }],
    }));
  }
  const statusMatch = url.match(/\/api\/live\/([^/]+)$/);
  if (statusMatch && method === 'GET') {
    const id = decodeURIComponent(statusMatch[1]);
    if (workerAsleep) return Promise.resolve(jsonResponse({ ok: false, error: 'Bad Gateway' }, 502));
    switch (statusBehaviour[id] ?? 'alive') {
      case 'alive':
        return Promise.resolve(jsonResponse({ ok: true, sessionId: id, url: 'https://a.example/page' }));
      case 'gone':
        return Promise.resolve(workerGoneError({ error: 'live session not found' }));
      case 'gone-code':
        return Promise.resolve(workerGoneError({ error: 'session_gone', code: 'session_gone' }));
      case 'flaky':
        return Promise.resolve(jsonResponse({ ok: false, error: 'Bad Gateway' }, 502));
    }
  }
  return Promise.resolve(jsonResponse({ ok: false, error: `unexpected fetch ${method} ${url}` }, 404));
};

function resetStub(): void {
  healthSucceedAfter = 1;
  healthCalls = 0;
  workerAsleep = false;
  frameCalls = 0;
  fetchLog.length = 0;
  modelReplies = [];
  modelCalls = 0;
}

// ---------------------------------------------------------------------------
// S03 M2 — cookie-store owner allow-list
// ---------------------------------------------------------------------------
await check('M2: legacy (cookie-less) no longer blanket-passes (R4 S03-M4)', () => {
  resetCookieStoreOwnersForTests();
  // Unclaimed store: a cookie-less caller may only import (the import
  // claims it) — read/delete are refused, exactly like any pairing.
  assert.strictEqual(canAccessCookieStore('google', 'legacy'), false, 'legacy must NOT read an unclaimed store');
  assert.strictEqual(canAccessCookieStore('google', 'legacy', { forImport: true }), true, 'legacy may still import into an unclaimed store (first claim wins)');
  assert.strictEqual(canAccessCookieStore('google', 'legacy', { forImport: false }), false);
});

await check('M2: unclaimed store — a non-owner may not import; an owner pairing may (R1 M4)', () => {
  resetCookieStoreOwnersForTests();
  assert.strictEqual(canAccessCookieStore('google', 'pair-b'), false, 'read of an unclaimed store must be refused (it may hold pre-fix owner cookies)');
  assert.strictEqual(canAccessCookieStore('google', 'pair-b', { forImport: false }), false);
  assert.strictEqual(canAccessCookieStore('google', 'pair-b', { forImport: true }), false, 'a non-owner first import must be refused — first-claim is owner-only');
  assert.strictEqual(canAccessCookieStore('google', 'pair-a'), false, 'an owner pairing must not read an unclaimed store either');
  assert.strictEqual(canAccessCookieStore('google', 'pair-a', { forImport: true }), true, 'an owner pairing may import into an unclaimed store — the import claims it');
});

await check('M2: first importer owns the store; any other pairing gets 403; legacy is refused too', () => {
  resetCookieStoreOwnersForTests();
  claimCookieStoreOwner('google', 'pair-a');
  assert.strictEqual(getCookieStoreOwnerForTests('google'), 'pair-a');
  assert.strictEqual(canAccessCookieStore('google', 'pair-a'), true, 'the owning pairing may read');
  assert.strictEqual(canAccessCookieStore('google', 'pair-a', { forImport: true }), true, 'the owning pairing may import again');
  assert.strictEqual(canAccessCookieStore('google', 'pair-b'), false, 'a foreign pairing must be refused');
  assert.strictEqual(canAccessCookieStore('google', 'pair-b', { forImport: true }), false, 'a foreign pairing must not import over the owner\'s cookies');
  assert.strictEqual(canAccessCookieStore('google', 'legacy'), false, 'a cookie-less caller must be refused on a pairing-owned store (R4 S03-M4: the routes 403 it before this function)');
  // The claim is first-wins: a later claim does not steal the store.
  claimCookieStoreOwner('google', 'pair-b');
  assert.strictEqual(getCookieStoreOwnerForTests('google'), 'pair-a', 'a second claim must not steal ownership');
});

await check('M2: deleting the store releases the claim — the next owner importer owns it', () => {
  resetCookieStoreOwnersForTests();
  claimCookieStoreOwner('google', 'pair-a');
  releaseCookieStoreOwner('google');
  assert.strictEqual(getCookieStoreOwnerForTests('google'), null);
  assert.strictEqual(canAccessCookieStore('google', 'pair-b', { forImport: true }), false, 'after release, a non-owner still may not claim (R1 M4)');
  assert.strictEqual(canAccessCookieStore('google', 'pair-a', { forImport: true }), true, 'after release, an owner pairing may import again');
  claimCookieStoreOwner('google', 'pair-a');
  assert.strictEqual(getCookieStoreOwnerForTests('google'), 'pair-a');
  resetCookieStoreOwnersForTests();
});

await check('M2: a legacy import records legacy ownership (R3: a second pairing must not claim a store legacy just imported into)', () => {
  resetCookieStoreOwnersForTests();
  releaseCookieStoreOwner('google');
  claimCookieStoreOwner('google', 'legacy');
  assert.strictEqual(getCookieStoreOwnerForTests('google'), 'legacy', 'a legacy import records the legacy owner');
  assert.strictEqual(canAccessCookieStore('google', 'legacy'), true, 'legacy matches its own recorded claim (equality — not a blanket pass, R4 S03-M4)');
  assert.strictEqual(canAccessCookieStore('google', 'pair-a', { forImport: true }), false, 'a pairing must not import into a legacy-owned store');
  releaseCookieStoreOwner('google');
  resetCookieStoreOwnersForTests();
});

await check('M4: a non-owner claim of an unclaimed store is a no-op', () => {
  resetCookieStoreOwnersForTests();
  claimCookieStoreOwner('google', 'pair-b');
  assert.strictEqual(getCookieStoreOwnerForTests('google'), null, 'a non-owner claim must not record ownership');
  assert.strictEqual(canAccessCookieStore('google', 'pair-b', { forImport: true }), false, 'the failed claim must not grant import access');
  claimCookieStoreOwner('google', 'pair-a');
  assert.strictEqual(getCookieStoreOwnerForTests('google'), 'pair-a', 'an owner claim after the refused one must still win');
  resetCookieStoreOwnersForTests();
});

await check('L7 static: the stale cookie-store comment is gone; the rule says owner-only first-claim', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const workerSrc = readFileSync(path.join(repoRoot, 'server', 'agent', 'browserWorker.ts'), 'utf8');
  assert.ok(!workerSrc.includes('legacy (no pairing cookie) may always read / import / delete'), 'the stale legacy blanket-pass line must be gone');
  assert.ok(!workerSrc.includes('a non-owner pairing CAN claim an empty store first'), 'the stale first-claim limitation line must be gone');
  assert.ok(workerSrc.includes('only an OWNER pairing (or legacy) may first-claim (R1 M4)'), 'the comment must state the owner-only first-claim rule');
});

// ---------------------------------------------------------------------------
// S03 M2 — static: the six cookie routes carry the allow-list guard
// ---------------------------------------------------------------------------
const HERE = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(HERE, '..', '..', '..');
const serverSrc = readFileSync(path.join(repoRoot, 'server.ts'), 'utf8');

await check('M2 static: all six cookie routes still call the guard (per-store calls)', () => {
  for (const route of [
    "app.get('/api/browser/live/google-cookies'",
    "app.post('/api/browser/live/google-cookies'",
    "app.delete('/api/browser/live/google-cookies'",
    "app.get('/api/browser/live/site-cookies'",
    "app.post('/api/browser/live/site-cookies'",
    "app.delete('/api/browser/live/site-cookies'",
  ]) {
    assert.ok(serverSrc.includes(route), `missing route: ${route}`);
  }
  const calls = serverSrc.match(/forbidNonLegacyCookieStore\(req, res, '(google|site)'\)/g) || [];
  assert.strictEqual(calls.length, 6, `expected 6 guard calls, got ${String(calls.length)}`);
  assert.ok(serverSrc.includes("forbidNonLegacyCookieStore(req, res, 'google')"), 'google routes must guard the google store');
  assert.ok(serverSrc.includes("forbidNonLegacyCookieStore(req, res, 'site')"), 'site routes must guard the site store');
});

await check('M2 static: the guard consults the owner allow-list and names the owning browser in the 403', () => {
  const from = serverSrc.indexOf('const forbidNonLegacyCookieStore');
  assert.ok(from >= 0, 'the guard must still exist in server.ts');
  const guard = serverSrc.slice(from, serverSrc.indexOf('app.get(\'/api/browser/live/google-cookies\'', from));
  assert.ok(guard.includes('canAccessCookieStore'), 'the guard must consult the cookie-store allow-list');
  assert.ok(guard.includes("forImport: req.method === 'POST'"), 'an import into an unclaimed store must be allowed through the guard');
  // R4 S03: the 403 distinguishes an unknown-sealed store (says what
  // happened + what to do) from a foreign-owned store (says which
  // browser can import). Both messages live in named constants just
  // above the guard; the guard selects between them.
  assert.ok(serverSrc.includes('Only the browser that first imported them'), 'the foreign-store 403 must say which browser can import');
  assert.ok(serverSrc.includes('no longer knows which browser imported them'), 'the sealed-store 403 must say the owner record was lost');
  assert.ok(guard.includes('sealedStoreMessage'), 'the guard must use the sealed-store message');
  assert.ok(guard.includes('foreignStoreMessage'), 'the guard must use the foreign-store message');
  // Per-route sliced checks: every handler still refuses through the
  // guard before touching the worker (standing S18 lesson).
  const handlers: Array<[string, string]> = [
    ["app.get('/api/browser/live/google-cookies'", "app.post('/api/browser/live/google-cookies'"],
    ["app.post('/api/browser/live/google-cookies'", "app.delete('/api/browser/live/google-cookies'"],
    ["app.delete('/api/browser/live/google-cookies'", "app.get('/api/browser/live/site-cookies'"],
    ["app.get('/api/browser/live/site-cookies'", "app.post('/api/browser/live/site-cookies'"],
    ["app.post('/api/browser/live/site-cookies'", "app.delete('/api/browser/live/site-cookies'"],
    ["app.delete('/api/browser/live/site-cookies'", '// Secrets: Get stored keys'],
  ];
  for (const [start, end] of handlers) {
    const s = serverSrc.indexOf(start);
    const e = serverSrc.indexOf(end, s + start.length);
    assert.ok(s >= 0 && e > s, `cannot slice the ${start} handler`);
    assert.ok(/forbidNonLegacyCookieStore\(req, res, '(google|site)'\)/.test(serverSrc.slice(s, e)), `${start} must call the guard first`);
  }
  // Claim on import, release on delete — in both stores, per store.
  assert.strictEqual((serverSrc.match(/claimCookieStoreOwner\('(google|site)', owner\)/g) || []).length, 2, 'both POST handlers must claim their own store after a successful import');
  assert.strictEqual((serverSrc.match(/releaseCookieStoreOwner\('(google|site)'\)/g) || []).length, 4, 'both DELETE handlers must release only their own store claim, plus both POST handlers roll back on a failed import (R3 S03-L6)');
  // R3 S03-L6: claim-before-import — both POST handlers try-claim
  // before touching the worker and roll back on a failed import.
  assert.strictEqual((serverSrc.match(/tryClaimCookieStoreOwner\('(google|site)', owner\)/g) || []).length, 2, 'both POST handlers must claim before the import');
  // R4 S03-M3: ONLY the mutating handlers seal (POST/DELETE × 2 stores
  // = 4) — a status GET never seals, so merely opening the cookie
  // panel cannot seal a store out from under its first importer. The
  // two GET handlers load the durable record (ensure) instead.
  assert.strictEqual((serverSrc.match(/sealCookieStoreIfOccupied\('(google|site)', get(Google|Site)CookiesStatus\)/g) || []).length, 4, 'only the four POST/DELETE cookie handlers must seal the store before the guard');
  assert.strictEqual((serverSrc.match(/await ensureCookieStoreClaimsReady\(\);/g) || []).length, 6, 'all six cookie handlers must load the durable record before the gate');
});

// ---------------------------------------------------------------------------
// S03 M1 — cap probe: transient failure keeps the record
// ---------------------------------------------------------------------------
await check('M1: a transient 502 probe keeps the record and its cap slot (no frame fetch)', async () => {
  resetStub();
  resetLiveSessionOwnersForTests();
  setLiveSessionOwnerForTests('alive-1', 'pair-x');
  setLiveSessionOwnerForTests('flaky-1', 'pair-x');
  let caught: unknown = null;
  try {
    await startLiveSession('https://a.example/page', 'pair-x');
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error && /Live browser tab limit reached/.test(caught.message), `a full cap must refuse, got: ${caught instanceof Error ? caught.message : 'no error'}`);
  assert.strictEqual(getLiveSessionOwner('flaky-1'), 'pair-x', 'a 502 probe must NOT delete the ownership record');
  assert.strictEqual(getLiveSessionOwner('alive-1'), 'pair-x');
  assert.strictEqual(canAccessLiveSession('flaky-1', 'pair-x'), true, 'the pairing must still drive its own tab after the transient failure');
  assert.strictEqual(frameCalls, 0, `the probe must use the cheap status check, never a frame fetch (got ${String(frameCalls)} frame calls)`);
  resetLiveSessionOwnersForTests();
});

await check('M1: a session-gone 404 DOES drop the record, and restore proceeds', async () => {
  resetStub();
  resetLiveSessionOwnersForTests();
  // R1 L2: the pre-wake cap check refuses an at-cap caller before any
  // probe, so this restore is set up one slot under the cap (3 of 4)
  // — the probe still has dead slots to drop, which is what this
  // check proves. A full house with dead slots now needs a close
  // first (the panel's Restore already closes the known-dead session
  // before retrying, so a single-tab restore still works).
  setLiveSessionOwnerForTests('alive-1', 'legacy');
  setLiveSessionOwnerForTests('dead-1', 'legacy');
  setLiveSessionOwnerForTests('dead-2', 'legacy');
  const restored = await startLiveSession('https://a.example/restored', 'legacy');
  assert.strictEqual(restored.id, 'new-1', 'restore must open a fresh session once dead slots are released');
  assert.strictEqual(getLiveSessionOwner('dead-1'), undefined, 'a session-gone record must be dropped');
  assert.strictEqual(getLiveSessionOwner('dead-2'), undefined);
  assert.strictEqual(getLiveSessionOwner('alive-1'), 'legacy', 'a live record must survive the probe');
  assert.strictEqual(getLiveSessionOwner('new-1'), 'legacy', 'the restored session must be registered under the opener');
  assert.strictEqual(frameCalls, 0, 'the probe must not fetch frames');
  resetLiveSessionOwnersForTests();
});

await check('M1: the worker is woken BEFORE any probe — a sleeping worker deletes nothing', async () => {
  resetStub();
  resetLiveSessionOwnersForTests();
  healthSucceedAfter = 2; // first health ping fails (asleep), second wakes it
  workerAsleep = true;
  // R1 L2: the pre-wake cap check refuses an at-cap caller before any
  // wake, so this check runs one slot under the cap (1 of 2) — the
  // wake-before-probe order it proves is unchanged.
  setLiveSessionOwnerForTests('sleepy-1', 'pair-x');
  const restored = await startLiveSession('https://a.example/page', 'pair-x');
  assert.strictEqual(restored.id, 'new-1', 'a below-cap start must open a fresh session after the wake');
  assert.ok(healthCalls >= 2, `the worker must have been woken (health calls: ${String(healthCalls)})`);
  const firstHealth = fetchLog.findIndex((l) => l.includes('/health'));
  const firstStatus = fetchLog.findIndex((l) => l.includes('/api/live/') && !l.includes('/health'));
  assert.ok(firstHealth >= 0 && firstStatus > firstHealth, 'the first probe must come after the first wake ping');
  assert.strictEqual(getLiveSessionOwner('sleepy-1'), 'pair-x', 'the sleeping-worker probe must not delete the record');
  resetLiveSessionOwnersForTests();
});

await check('M1: adopt at a full cap refuses (not a wake error) and keeps the opener records', async () => {
  resetStub();
  resetLiveSessionOwnersForTests();
  setLiveSessionOwnerForTests('o1', 'pair-x');
  setLiveSessionOwnerForTests('o2', 'pair-x');
  await assert.rejects(
    () => adoptLiveSession('popup-9', 'o1', 'pair-x'),
    /Live browser tab limit reached/,
    'a full per-pairing cap must refuse the adoption',
  );
  assert.strictEqual(getLiveSessionOwner('o1'), 'pair-x', 'the cap probe must keep the opener record');
  assert.strictEqual(getLiveSessionOwner('o2'), 'pair-x');
  resetLiveSessionOwnersForTests();
});

await check('M1 static: startLiveSession wakes before the cap probe; adopt does too', () => {
  const workerSrc = readFileSync(path.join(repoRoot, 'server', 'agent', 'browserWorker.ts'), 'utf8');
  const startFrom = workerSrc.indexOf('export async function startLiveSession(');
  const startTo = workerSrc.indexOf('/** POST /api/live/:id/action', startFrom);
  const startFn = workerSrc.slice(startFrom, startTo);
  assert.ok(
    startFn.indexOf('waitForWorkerReady()') < startFn.indexOf('liveSessionCountFor(owner)') && startFn.indexOf('waitForWorkerReady()') >= 0,
    'startLiveSession must wake the worker before probing the cap',
  );
  assert.ok(!startFn.includes('getLiveFrame'), 'startLiveSession must not probe with a frame fetch');
  const adoptFrom = workerSrc.indexOf('export async function adoptLiveSession(');
  const adoptTo = workerSrc.indexOf('/** POST /api/search', adoptFrom);
  const adoptFn = workerSrc.slice(adoptFrom, adoptTo);
  assert.ok(
    adoptFn.indexOf('waitForWorkerReady(30000, 5000)') < adoptFn.indexOf('liveSessionCountFor(owner)') && adoptFn.indexOf('waitForWorkerReady(30000, 5000)') >= 0,
    'adoptLiveSession must best-effort wake before probing the cap',
  );
  assert.ok(workerSrc.includes("await getLiveSessionStatus(sessionId, 5000)"), 'the probe must use the cheap status check');
  assert.ok(workerSrc.includes("return isWorkerSessionGoneError(err) ? 'gone' : 'unknown'"), 'only a session-gone 404 may drop a record');
});

await check('L2: an at-cap caller is refused BEFORE the worker is woken (no wake pings at all)', async () => {
  resetStub();
  resetLiveSessionOwnersForTests();
  healthSucceedAfter = 1_000_000; // the worker never answers — a wake would take the full 90 s
  setLiveSessionOwnerForTests('s1', 'pair-x');
  setLiveSessionOwnerForTests('s2', 'pair-x'); // cap is 2 for a non-owner pairing
  const started = Date.now();
  let caught: unknown = null;
  try {
    await startLiveSession('https://a.example/page', 'pair-x');
  } catch (err) {
    caught = err;
  }
  const elapsed = Date.now() - started;
  assert.ok(caught instanceof Error && /Live browser tab limit reached/.test(caught.message), `an at-cap start must be refused, got: ${String(caught)}`);
  assert.ok(elapsed < 5000, `the refusal must be fast (no 90 s wake), took ${String(elapsed)} ms`);
  assert.strictEqual(healthCalls, 0, 'no wake ping may be sent for an at-cap caller');
  assert.strictEqual(getLiveSessionOwner('s1'), 'pair-x', 'the refusal must not drop the existing records');
  assert.strictEqual(getLiveSessionOwner('s2'), 'pair-x');
  resetLiveSessionOwnersForTests();
});

// ---------------------------------------------------------------------------
// S03 L4 — session-gone detection is structural first
// ---------------------------------------------------------------------------
function goneError(message: string, status?: number): Error & { status?: number } {
  const err = new Error(message) as Error & { status?: number };
  if (status !== undefined) err.status = status;
  return err;
}

await check('L4: structural session_gone code counts; other structured 404s do not', () => {
  assert.strictEqual(
    isWorkerSessionGoneError(goneError('Browser worker HTTP 404: {"error":"session_gone","code":"session_gone"}', 404)),
    true,
    'a machine session_gone code must count',
  );
  assert.strictEqual(
    isWorkerSessionGoneError(goneError('Browser worker HTTP 410: {"error":"session_gone","code":"session_gone"}', 410)),
    true,
    'R1 L4: a session_gone code on 410 must count too',
  );
  assert.strictEqual(
    isWorkerSessionGoneError(goneError('Browser worker HTTP 503: {"code":"session_gone","detail":"tab closed"}', 503)),
    true,
    'R1 L4: a session_gone code on 503 must count too',
  );
  assert.strictEqual(
    isWorkerSessionGoneError(goneError('Browser worker HTTP 409: {"errorCode":"session_gone"}', 409)),
    true,
    'R1 L4: the code may arrive under errorCode as well',
  );
  assert.strictEqual(
    isWorkerSessionGoneError(goneError('Browser worker HTTP 410: {"error":"session_gone","code":"session_gone"}', 410)),
    true,
    'R1 L4: the code must be read from the JSON body, not only the status',
  );
  assert.strictEqual(
    isWorkerSessionGoneError(goneError('Browser worker HTTP 404: {"error":"live session not found"}', 404)),
    true,
    'the current worker text must still count',
  );
  assert.strictEqual(
    isWorkerSessionGoneError(goneError('Browser worker HTTP 404: {"error":"session not found"}', 404)),
    true,
  );
  assert.strictEqual(
    isWorkerSessionGoneError(goneError('Browser worker HTTP 410: {"error":"download not found"}', 410)),
    false,
    'R1 L4: a structured non-404 WITHOUT the session_gone code must not count',
  );
  assert.strictEqual(
    isWorkerSessionGoneError(goneError('Browser worker HTTP 502: {"error":"bad gateway"}', 502)),
    false,
    'a structured 502 without the code must not count',
  );
  assert.strictEqual(
    isWorkerSessionGoneError(goneError('Browser worker HTTP 404: {"error":"download not found"}', 404)),
    false,
    'a structured 404 naming a download must not report sessionGone',
  );
  assert.strictEqual(
    isWorkerSessionGoneError(goneError('Browser worker HTTP 404: {"error":"not found"}', 404)),
    false,
    'a bare structured not-found must not report sessionGone',
  );
  assert.strictEqual(
    isWorkerSessionGoneError(goneError('Browser worker HTTP 404: not found', 404)),
    false,
    'a bare prose 404 must not report sessionGone',
  );
  assert.strictEqual(
    isWorkerSessionGoneError(goneError('Browser worker HTTP 502: bad gateway', 502)),
    false,
    'a 502 must never report sessionGone',
  );
  assert.strictEqual(
    isWorkerSessionGoneError(goneError('live session not found', 404)),
    true,
    'the prose regex survives as a fallback for non-JSON bodies',
  );
});

// ---------------------------------------------------------------------------
// S03 L5 — translateText skips empty chunks
// ---------------------------------------------------------------------------
function threeParagraphs(): string {
  const p1 = 'First passage. '.repeat(133).trim();
  const p2 = 'Second passage. '.repeat(133).trim();
  const p3 = 'Third passage. '.repeat(133).trim();
  return `${p1}\n\n${p2}\n\n${p3}`;
}

await check('L5: one empty chunk is skipped — the good pieces survive', async () => {
  resetStub();
  modelReplies = ['অনুবাদ এক।', '', 'অনুবাদ তিন।'];
  const out = await translateText(threeParagraphs(), 'bn');
  assert.strictEqual(out.chunks, 3, `the text must split into 3 chunks, got ${String(out.chunks)}`);
  assert.strictEqual(out.skippedEmptyChunks, 1, 'exactly one empty chunk must be skipped');
  assert.ok(out.translatedText.includes('অনুবাদ এক'), 'the first translated chunk must survive');
  assert.ok(out.translatedText.includes('অনুবাদ তিন'), 'the third translated chunk must survive');
});

await check('L5: all chunks empty still throws (nothing to return)', async () => {
  resetStub();
  modelReplies = ['', '   ', ''];
  await assert.rejects(() => translateText(threeParagraphs(), 'bn'), /The translation came back empty/, 'an all-empty translation must still throw');
});

await check('L5: no empty chunks — skippedEmptyChunks is 0', async () => {
  resetStub();
  modelReplies = ['হ্যালো বিশ্ব।'];
  const out = await translateText('Hello world. This is a test page.', undefined);
  assert.strictEqual(out.skippedEmptyChunks, 0);
  assert.ok(out.translatedText.includes('হ্যালো বিশ্ব'));
});

// ---------------------------------------------------------------------------
// S03 L3 — screencast proxy closes the browser socket when the worker
// WS dies mid-stream (after frames flowed)
// ---------------------------------------------------------------------------
function rawDataToString(d: WebSocket.RawData): string {
  if (typeof d === 'string') return d;
  if (Buffer.isBuffer(d)) return d.toString('utf-8');
  if (Array.isArray(d)) return Buffer.concat(d).toString('utf-8');
  return Buffer.from(d).toString('utf-8');
}

await check('L3 static: onWorkerGone closes unconditionally (no !hadFrame guard left)', () => {
  const proxySrc = readFileSync(path.join(repoRoot, 'server', 'agent', 'liveScreencastProxy.ts'), 'utf8');
  assert.ok(!proxySrc.includes('hadFrame'), 'no hadFrame tracking may remain in the proxy');
  const from = proxySrc.indexOf('const onWorkerGone');
  assert.ok(from >= 0, 'onWorkerGone must exist');
  const fn = proxySrc.slice(from, proxySrc.indexOf('workerWs.on(\'open\'', from));
  assert.ok(fn.includes("ws.close(1011, 'Worker stream unavailable')"), 'onWorkerGone must close the browser socket');
});

await check('L3: worker WS dies after frames flowed -> browser socket closes with 1011', async () => {
  // Fake worker: hello + one frame, then the worker socket dies.
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => {
    wss.on('listening', resolve);
  });
  const workerPort = (wss.address() as AddressInfo).port;
  wss.on('connection', (ws, req) => {
    const key = new URL(req.url || '', 'http://localhost').searchParams.get('key') || '';
    assert.strictEqual(key, TEST_WORKER_KEY, 'proxy must pass the worker key to the worker');
    ws.send(JSON.stringify({ type: 'hello', sessionId: TEST_SESSION_ID, width: 1366, height: 768, paused: false }));
    ws.send(JSON.stringify({ type: 'frame', data: Buffer.from('fake-frame').toString('base64'), ts: Date.now() }));
    setTimeout(() => {
      try {
        ws.close();
      } catch {
        /* already closed */
      }
    }, 50);
  });
  process.env.BROWSER_WORKER_URL = `http://127.0.0.1:${String(workerPort)}`;

  const server: Server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  attachLiveScreencast(server, {
    workerOpenTimeoutMs: 2000,
    startKeepAlive: () => () => undefined,
  });
  const port = (server.address() as AddressInfo).port;
  const client = new WebSocket(`http://127.0.0.1:${String(port)}${LIVE_SCREENCAST_WS_PATH}?sessionId=${TEST_SESSION_ID}&token=${TEST_SERVER_TOKEN}`);
  const messages: unknown[] = [];
  let closeCode: number | null = null;
  client.on('message', (d) => {
    try {
      messages.push(JSON.parse(rawDataToString(d)));
    } catch {
      messages.push(rawDataToString(d));
    }
  });
  client.on('close', (code) => {
    closeCode = code;
  });
  await new Promise<void>((resolve, reject) => {
    client.once('open', resolve);
    client.once('error', reject);
  });
  try {
    await waitFor(() => messages.length >= 2, 5000, 'hello + frame');
    await waitFor(() => closeCode !== null, 5000, 'browser socket close after worker death');
    assert.strictEqual(closeCode, 1011, `the browser socket must close with 1011 after mid-stream worker death, got ${String(closeCode)}`);
  } finally {
    try {
      client.close();
    } catch {
      /* already closed */
    }
    closeAllLiveScreencasts();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
    await new Promise<void>((resolve) => {
      wss.close(() => {
        resolve();
      });
    });
  }
});

// ---------------------------------------------------------------------------
if (failures.length > 0) {
  console.error(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`FAIL ${f}`);
  process.exit(1);
}
console.log(`${String(checks)}/${String(checks)} checks passed`);
