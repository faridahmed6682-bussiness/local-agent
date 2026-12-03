// Round 5 browser fixes — M-1 (the R4 M-1 fix is not staleness-aware:
// a pending mirror recorded while a write's mirror fetch was still in
// flight is dropped by that write landing, and an in-flight flush
// snapshot replays a stale mirror after a fresher write lands), L-1
// (refreshStatus never clears the divergence warning once the mirror
// has landed).
//
// Run: npx tsx server/agent/__tests__/test-r5-browser-fixes.ts
// Exit 0 on pass, non-zero on failure.
//
// No live worker needed: global fetch is stubbed for the worker's
// /health, /api/live/google-cookies, /api/live/site-cookies and
// /api/live/start. The secondary worker is switchable between
// ok / refuse / ok-slow, and individual request bodies can be delayed
// or refused, so the two R5 concurrency orderings can be executed:
// a second write while a mirror fetch is in flight, and a fresh write
// while a flush replay is in flight. Calls are recorded in invocation
// order AND in completion order (what the secondary last applied —
// a slow replay can complete after a fast fresh write that was
// invoked later).
//
// Cases:
//   M-1 — concurrent clear during a slow import mirror: the NEWER
//     pending DELETE survives the import landing, and the flush
//     replays it after the import — the secondary ends deleted, not
//     signed in. Mirror image: a pending POST recorded while a
//     DELETE's mirror is in flight survives the DELETE landing and
//     is replayed after it. Fresh import during a slow flush replay:
//     the secondary's last write is the fresh POST v2, never the
//     stale v1 replay. Out-of-order failures: an older write failing
//     after a newer one never clobbers the newer pending entry.
//     Sequential case (R4 behaviour kept): a landed write still
//     drops an OLDER pending entry for the same store.
//   L-1 — static: refreshStatus clears exactly the mirror warning it
//     set when the GET comes back clean, and never wipes an
//     unrelated error.

import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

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

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// Fake keys (obviously not real) — env is read at call time by the
// worker helpers, so set it before the imports below.
process.env.GEMINI_API_KEYS = 'AIzaFAKEKEYONE';
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;
delete process.env.GEMINI_API_KEY;
process.env.FREE_LLM_API_ROUTING = 'off';
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;
const PRIMARY = 'http://primary.example';
const SECONDARY = 'http://secondary.example';
process.env.BROWSER_WORKER_URL = PRIMARY;
process.env.BROWSER_WORKER_URL2 = SECONDARY;
process.env.BROWSER_WORKER_KEY = 'fake-worker-key-for-tests-only';

const {
  setLiveSessionOwnersFileForTests,
  importGoogleCookies,
  clearGoogleCookies,
  getPendingCookieStoreMirrorsForTests,
  resetPendingCookieStoreMirrorsForTests,
  hasPendingCookieStoreMirror,
  retryPendingCookieStoreMirrors,
} = await import('../browserWorker.ts');

setLiveSessionOwnersFileForTests(path.join(tmpdir(), `r5-fixes-live-owners-${String(process.pid)}.json`));

const HERE = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(HERE, '..', '..', '..');
const workerSrc = readFileSync(path.join(repoRoot, 'server', 'agent', 'browserWorker.ts'), 'utf8');
const cookieImportSrc = readFileSync(path.join(repoRoot, 'src', 'components', 'GoogleCookieImport.tsx'), 'utf8');

// ---------------------------------------------------------------------------
// Fetch stub (worker, primary + secondary, secondary switchable)
// ---------------------------------------------------------------------------
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

type SecondaryMode = 'ok' | 'refuse' | 'ok-slow';
let secondaryMode: SecondaryMode = 'ok';
// Bodies whose secondary response is delayed (completion-order model:
// a slow replay can complete after a fast fresh write invoked later).
let secondaryDelayBodyIncludes: string | null = null;
// Bodies the secondary refuses (after any delay above).
let secondaryRejectBodyIncludes: string | null = null;
// Calls record the request body too, so a stale POST v1 can be told
// apart from the fresh POST v2 for the same store.
const calls: string[] = [];
const resolved: string[] = [];

globalThis.fetch = (input: unknown, init?: { body?: unknown; method?: string }): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const method = (init?.method || 'GET').toUpperCase();
  const base = url.startsWith(SECONDARY) ? SECONDARY : PRIMARY;
  const pathOnly = url.slice(base.length);
  const body = typeof init?.body === 'string' ? init.body : '';
  const label = `${method} ${base}${pathOnly}${body ? ` ${body}` : ''}`;
  calls.push(label);
  if (url.includes('/health')) return Promise.resolve(jsonResponse({ ok: true }));
  if (base === SECONDARY) {
    if (secondaryMode === 'refuse') return Promise.reject(new Error('connect ECONNREFUSED secondary'));
    // Mode/delay captured at call time: a slow in-flight response
    // still resolves (or refuses) on its own schedule even if the
    // mode flips while it is in flight.
    const delay = secondaryMode === 'ok-slow' ? 200 : (secondaryDelayBodyIncludes && body.includes(secondaryDelayBodyIncludes) ? 300 : 0);
    const reject = secondaryRejectBodyIncludes !== null && body.includes(secondaryRejectBodyIncludes);
    if (reject) return sleep(delay).then(() => Promise.reject(new Error('connect ECONNREFUSED secondary')));
    return sleep(delay).then(() => {
      resolved.push(label);
      return jsonResponse({ stored: true, domains: ['.example.com'], count: 2 });
    });
  }
  return Promise.resolve(jsonResponse({ stored: true, domains: ['.example.com'], count: 2 }));
};

const V1 = 'google.com\tTRUE\t/\tTRUE\t0\tSID\tv1-secret';
const V2 = 'google.com\tTRUE\t/\tTRUE\t0\tSID\tv2-secret';

function secondaryGoogleCalls(): string[] {
  return calls.filter((c) => c.includes(`${SECONDARY}/api/live/google-cookies`));
}

function resetStub(): void {
  secondaryMode = 'ok';
  secondaryDelayBodyIncludes = null;
  secondaryRejectBodyIncludes = null;
  calls.length = 0;
  resolved.length = 0;
  resetPendingCookieStoreMirrorsForTests();
}

/** Settle before a check: a fire-and-forget flush from the previous
 * check (a landing write's flush, or a slow replay) can still be in
 * flight when this check starts — most importantly when the previous
 * check threw early and never slept for its own flush. The stub's
 * slowest replay is 300 ms, so 500 ms guarantees the one-flush-at-a
 * time guard is clear before the next check's flush starts; without
 * it an early throw in one check poisons the next check's flush
 * result with { retried: 0, ... }. Sleep FIRST, then reset — resetting
 * the map while a replay is in flight would hide that replay's
 * entry from its own post-replay check. */
async function settleAndResetStub(): Promise<void> {
  await sleep(500);
  resetStub();
}

// ---------------------------------------------------------------------------
// R5 M-1 — a landed write supersedes ONLY pending entries older
// than itself; a newer pending entry recorded while its mirror fetch
// was in flight must survive
// ---------------------------------------------------------------------------
await check('M-1: clear during a slow import mirror — the NEWER pending DELETE survives the import landing and is replayed after it', async () => {
  await settleAndResetStub();
  secondaryMode = 'ok-slow';
  // 1. Import starts; its secondary mirror POST is slow (200 ms).
  const importP = importGoogleCookies(V1);
  await sleep(50); // primary POST done, mirror POST in flight
  // 2. While the import mirror is in flight, the user clears: the
  //    secondary refuses, so the DELETE is recorded as pending and
  //    reported honestly.
  secondaryMode = 'refuse';
  const cleared = await clearGoogleCookies();
  assert.deepStrictEqual(cleared, { cleared: true, secondaryMirrorFailed: true }, 'the clear must record the failed mirror');
  assert.deepStrictEqual(getPendingCookieStoreMirrorsForTests(), [{ store: 'google', method: 'DELETE' }], 'precondition: the google DELETE mirror must be pending');
  // 3. Secondary recovers; the import mirror lands.
  secondaryMode = 'ok-slow';
  const importRes = await importP;
  assert.strictEqual(importRes.secondaryMirrorFailed, undefined, 'the import mirror itself landed, so the import must report clean');
  // The landed import must NOT drop the newer pending DELETE — it is
  // still pending right after the import returns (the fire-and-forget
  // flush replay takes another 200 ms to land).
  assert.deepStrictEqual(getPendingCookieStoreMirrorsForTests(), [{ store: 'google', method: 'DELETE' }], 'the newer pending DELETE must survive the import landing');
  assert.strictEqual(hasPendingCookieStoreMirror('google'), true, 'the status flag must stay up while the DELETE is pending');
  // 4. The flush replays the DELETE after the import, so the
  //    secondary ends deleted — the state the user just chose.
  await sleep(400);
  assert.deepStrictEqual(getPendingCookieStoreMirrorsForTests(), [], 'the surviving DELETE must be flushed once the secondary is back');
  const secondaryGoogle = secondaryGoogleCalls();
  assert.strictEqual(
    secondaryGoogle[secondaryGoogle.length - 1],
    `DELETE ${SECONDARY}/api/live/google-cookies`,
    `the secondary's last google call must be the replayed DELETE, got: ${JSON.stringify(secondaryGoogle)}`,
  );
  assert.ok(
    secondaryGoogle.some((c) => c === `POST ${SECONDARY}/api/live/google-cookies ${JSON.stringify({ cookiesText: V1 })}`),
    `the secondary must still have received the import POST, got: ${JSON.stringify(secondaryGoogle)}`,
  );
});

await check('M-1 mirror image: import during a slow clear mirror — the NEWER pending POST survives the DELETE landing and is replayed after it', async () => {
  await settleAndResetStub();
  secondaryMode = 'ok-slow';
  // 1. Clear starts; its secondary mirror DELETE is slow (200 ms).
  const clearP = clearGoogleCookies();
  await sleep(50); // primary DELETE done, mirror DELETE in flight
  // 2. While the clear mirror is in flight, the user imports: the
  //    secondary refuses, so the POST v2 is recorded as pending.
  secondaryMode = 'refuse';
  const importRes = await importGoogleCookies(V2);
  assert.strictEqual(importRes.secondaryMirrorFailed, true, 'the import must record the failed mirror');
  assert.deepStrictEqual(getPendingCookieStoreMirrorsForTests(), [{ store: 'google', method: 'POST' }], 'precondition: the google POST v2 mirror must be pending');
  // 3. Secondary recovers; the clear mirror lands.
  secondaryMode = 'ok-slow';
  const clearRes = await clearP;
  assert.strictEqual(clearRes.secondaryMirrorFailed, false, 'the clear mirror itself landed, so the clear must report clean');
  // The landed DELETE must NOT drop the newer pending POST v2.
  assert.deepStrictEqual(getPendingCookieStoreMirrorsForTests(), [{ store: 'google', method: 'POST' }], 'the newer pending POST v2 must survive the DELETE landing');
  // 4. The flush replays the POST v2 after the DELETE, so the
  //    secondary ends with the fresh sign-in.
  await sleep(400);
  assert.deepStrictEqual(getPendingCookieStoreMirrorsForTests(), [], 'the surviving POST v2 must be flushed once the secondary is back');
  const secondaryGoogle = secondaryGoogleCalls();
  assert.strictEqual(
    secondaryGoogle[secondaryGoogle.length - 1],
    `POST ${SECONDARY}/api/live/google-cookies ${JSON.stringify({ cookiesText: V2 })}`,
    `the secondary's last google call must be the replayed POST v2, got: ${JSON.stringify(secondaryGoogle)}`,
  );
});

await check('M-1: fresh import during a slow flush replay — the secondary ends on POST v2, never on the stale v1 replay', async () => {
  await settleAndResetStub();
  // 1. Import v1 while the secondary is down -> pending POST v1.
  secondaryMode = 'refuse';
  const v1Status = await importGoogleCookies(V1);
  assert.strictEqual(v1Status.secondaryMirrorFailed, true, 'the v1 import must record the failed mirror');
  assert.deepStrictEqual(getPendingCookieStoreMirrorsForTests(), [{ store: 'google', method: 'POST' }], 'precondition: the google POST v1 mirror must be pending');
  // 2. Secondary back; start the flush — its v1 replay takes 300 ms.
  secondaryMode = 'ok';
  secondaryDelayBodyIncludes = 'v1-secret';
  calls.length = 0;
  resolved.length = 0;
  const flushP = retryPendingCookieStoreMirrors();
  await sleep(50); // v1 replay in flight
  // 3. Fresh import v2 lands immediately; the pending v1 entry is
  //    dropped (older than v2) — but the in-flight flush still holds
  //    v1 in its snapshot.
  const importRes = await importGoogleCookies(V2);
  assert.strictEqual(importRes.secondaryMirrorFailed, undefined, 'the v2 import must land cleanly');
  assert.deepStrictEqual(getPendingCookieStoreMirrorsForTests(), [], 'the superseded v1 entry must be dropped by the v2 landing');
  // 4. The in-flight flush finishes — its stale v1 replay must not
  //    be the secondary's last write: the flush repairs it by
  //    re-sending the fresh v2.
  const flushRes = await flushP;
  assert.deepStrictEqual(flushRes, { retried: 1, succeeded: 1, failed: 0 }, 'the flush must report its one replay as succeeded');
  const secondaryResolved = resolved.filter((c) => c.includes(`${SECONDARY}/api/live/google-cookies`));
  const lastGooglePost = [...secondaryResolved].reverse().find((c) => c.startsWith('POST'));
  assert.ok(
    lastGooglePost !== undefined && lastGooglePost.includes('v2-secret'),
    `the secondary's last google POST (completion order) must be v2, got: ${JSON.stringify(secondaryResolved)}`,
  );
  assert.deepStrictEqual(getPendingCookieStoreMirrorsForTests(), [], 'nothing may stay pending after the repair');
});

await check('M-1: an older write failing after a newer one never clobbers the newer pending entry', async () => {
  await settleAndResetStub();
  secondaryMode = 'ok';
  secondaryDelayBodyIncludes = 'v1-secret';
  secondaryRejectBodyIncludes = 'secret';
  // 1. Import v1 starts; its mirror is slow to refuse (300 ms).
  const importP1 = importGoogleCookies(V1);
  await sleep(50); // primary POST done, mirror refusal in flight
  // 2. Import v2 fails immediately and records pending POST v2.
  const v2Status = await importGoogleCookies(V2);
  assert.strictEqual(v2Status.secondaryMirrorFailed, true, 'the v2 import must record the failed mirror');
  assert.deepStrictEqual(getPendingCookieStoreMirrorsForTests(), [{ store: 'google', method: 'POST' }], 'precondition: the google POST mirror must be pending');
  // 3. The older v1 mirror now fails too — it must NOT overwrite the
  //    newer pending v2 entry for the same store + method.
  const v1Status = await importP1;
  assert.strictEqual(v1Status.secondaryMirrorFailed, true, 'the v1 import must report its failed mirror');
  secondaryMode = 'ok';
  secondaryDelayBodyIncludes = null;
  secondaryRejectBodyIncludes = null;
  calls.length = 0;
  // 4. The flush must replay v2 (the newer payload), never v1.
  assert.deepStrictEqual(await retryPendingCookieStoreMirrors(), { retried: 1, succeeded: 1, failed: 0 }, 'the flush must land the surviving pending mirror');
  assert.deepStrictEqual(getPendingCookieStoreMirrorsForTests(), [], 'the mirror must be flushed');
  const secondaryGoogle = secondaryGoogleCalls();
  assert.deepStrictEqual(
    secondaryGoogle,
    [`POST ${SECONDARY}/api/live/google-cookies ${JSON.stringify({ cookiesText: V2 })}`],
    `the flush must re-POST v2 only, never the older v1, got: ${JSON.stringify(secondaryGoogle)}`,
  );
});

await check('M-1: a landed write still drops an OLDER pending entry for the same store (R4 behaviour kept)', async () => {
  await settleAndResetStub();
  secondaryMode = 'refuse';
  try {
    const cleared = await clearGoogleCookies();
    assert.deepStrictEqual(cleared, { cleared: true, secondaryMirrorFailed: true }, 'the clear must record the failed mirror');
  } finally {
    secondaryMode = 'ok';
  }
  assert.deepStrictEqual(getPendingCookieStoreMirrorsForTests(), [{ store: 'google', method: 'DELETE' }], 'precondition: the google DELETE mirror must be pending');
  calls.length = 0;
  const status = await importGoogleCookies(V2);
  assert.strictEqual(status.secondaryMirrorFailed, undefined, 'the import must report a clean mirror — no stale replay may undo it');
  await sleep(200);
  assert.deepStrictEqual(getPendingCookieStoreMirrorsForTests(), [], 'the older pending DELETE must be dropped by the newer landed import');
  assert.deepStrictEqual(
    secondaryGoogleCalls(),
    [`POST ${SECONDARY}/api/live/google-cookies ${JSON.stringify({ cookiesText: V2 })}`],
    `the secondary must see ONLY the fresh POST after the import, got: ${JSON.stringify(secondaryGoogleCalls())}`,
  );
});

// ---------------------------------------------------------------------------
// R5 M-1 static: the drop is sequence-gated, the flush re-validates
// each snapshot entry, and a superseded in-flight replay is repaired
// ---------------------------------------------------------------------------
await check('M-1 static: drop is sequence-gated, flush re-validates snapshot entries, stale replays are repaired from the freshest landed write', () => {
  assert.ok(workerSrc.includes('function dropPendingCookieStoreMirrorsForStore(store: \'google\' | \'site\', writeSeq: number)'), 'dropPendingCookieStoreMirrorsForStore must take the landed write\'s sequence');
  assert.ok(workerSrc.includes('mirror.seq < writeSeq'), 'the drop must remove only entries OLDER than the landed write');
  assert.ok(workerSrc.includes('current.seq !== mirror.seq'), 'the flush must re-validate each snapshot entry against the map before replaying it');
  assert.ok(workerSrc.includes('stillCurrent.seq === mirror.seq'), 'the flush must only delete the entry it replayed if it is still that exact entry');
  assert.ok(workerSrc.includes('lastLandedCookieStoreMirror'), 'the flush must track the freshest landed write per store as the repair target');
  assert.ok(workerSrc.includes('freshest.seq <= sentSeq'), 'the repair must only re-send a write NEWER than the stale replay');
});

// ---------------------------------------------------------------------------
// R5 L-1 static: refreshStatus clears the divergence warning once
// the mirror has landed — and only that banner
// ---------------------------------------------------------------------------
await check('L-1 static: refreshStatus clears exactly its own mirror warning on a clean refresh, and keeps any other error', () => {
  assert.ok(
    cookieImportSrc.includes('const MIRROR_WARNING_TEXT = \'ব্যাকআপ worker-এ পৌঁছায়নি'),
    'the mirror warning text must be one shared constant so the clear can recognise it',
  );
  const refresh = cookieImportSrc.slice(cookieImportSrc.indexOf('const refreshStatus'), cookieImportSrc.indexOf('useEffect', cookieImportSrc.indexOf('const refreshStatus')));
  assert.ok(refresh.includes('if (s.secondaryMirrorFailed)'), 'refreshStatus must still show the warning while a mirror is pending');
  assert.ok(refresh.includes('text: MIRROR_WARNING_TEXT'), 'refreshStatus must show the shared mirror warning text');
  const elseAt = refresh.indexOf('} else {', refresh.indexOf('if (s.secondaryMirrorFailed)'));
  assert.ok(elseAt >= 0, 'refreshStatus must have an else branch for the clean status');
  const elseBranch = refresh.slice(elseAt);
  assert.ok(elseBranch.includes('setMsg((prev)'), 'the else branch must clear via a functional update (latest message, not a stale closure)');
  assert.ok(elseBranch.includes('prev.text === MIRROR_WARNING_TEXT ? null : prev'), 'the else branch must clear ONLY the mirror warning — any other error stays');
  assert.ok(!elseBranch.includes('setMsg(null)'), 'the else branch must NOT wipe the message unconditionally');
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
if (failures.length > 0) {
  console.error(`\ntest-r5-browser-fixes: ${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`FAIL: ${f}`);
  process.exit(1);
} else {
  console.log(`test-r5-browser-fixes: all ${String(checks)} checks passed`);
}
