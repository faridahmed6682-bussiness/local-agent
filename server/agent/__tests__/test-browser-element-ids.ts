// Browser-accuracy Item 1 — element-id clicking via aria snapshot.
//
// Run: npx tsx server/agent/__tests__/test-browser-element-ids.ts
// Exit 0 on pass, non-zero on failure.
//
// No live worker needed: global fetch is stubbed for the worker's
// /api/live/:id/snapshot, /history, /action (click/evaluate/goto) and
// /input endpoints.
//
// Cases:
//   isLiveRef — eN-shaped ids only.
//   validateLiveAction — click/type accept a ref instead of a selector;
//     a malformed ref is rejected; click with neither still fails with
//     the old "requires selector" wording; unknown fields are stripped.
//   formatLiveElements — the [LIVE ELEMENTS] block names ref clicking
//     and truncates at MAX_LIVE_SNAPSHOT_CHARS.
//   snapshotHasRef — presence check for the stale-ref retry.
//   getLiveSnapshot — maps the worker body; throws when the worker
//     returns no snapshot (older worker).
//   executeNexusTool browser_click — ref click via /action; stale ref
//     re-snapshots once and falls back to coordinates when the ref is
//     gone; ref still present retries the ref click; plain x/y clicks
//     still work when no snapshot/ref is available.
//   Static — server.ts has GET /api/browser/live/snapshot with the
//     S18-H8 owner check; the orchestrator attaches [LIVE ELEMENTS];
//     the browser_click tool def carries ref / expect_url / expect_text.

import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

// Fake keys (obviously not real) — env is read at import time by the
// model-chain modules, so set it before the imports below.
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
process.env.BROWSER_WORKER_URL = 'http://127.0.0.1:1';
process.env.BROWSER_WORKER_KEY = 'fake-worker-key-for-tests-only';

const {
  isLiveRef,
  validateLiveAction,
  getLiveSnapshot,
  formatLiveElements,
  snapshotHasRef,
  MAX_LIVE_SNAPSHOT_CHARS,
  resetLiveSessionOwnersForTests,
} = await import('../browserWorker.ts');
const { nexusTools, executeNexusTool } = await import('../nexusTools.ts');

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const serverSrc = readFileSync(path.join(repoRoot, 'server.ts'), 'utf8');
const orchestratorSrc = readFileSync(path.join(repoRoot, 'server', 'agent', 'apiOrchestrator.ts'), 'utf8');

// ---------------------------------------------------------------------------
// Fetch stub (worker live endpoints) — mutable page state
// ---------------------------------------------------------------------------
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const SNAP_WITH_E12 = '- heading "Welcome"\n- button "Sign in" [ref=e12]\n- textbox "Email" [ref=e5]';
const SNAP_NO_E12 = '- heading "Welcome"\n- button "Other" [ref=e9]\n- textbox "Email" [ref=e5]';

let currentUrl = 'https://a.example/page';
let pageText = 'Welcome to A page';
let snapshotMode: 'with-e12' | 'no-e12' | 'empty' = 'with-e12';
let refClickMode: 'ok' | 'fail-once' = 'ok';
let refClickFailsLeft = 0;
let inputClicks = 0;

globalThis.fetch = (input: unknown, init?: { body?: unknown; method?: string }): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const method = (init?.method || 'GET').toUpperCase();
  let parsed: Record<string, unknown> = {};
  try {
    const bodyText = typeof init?.body === 'string' ? init.body : '{}';
    parsed = JSON.parse(bodyText) as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  const snapshotMatch = url.match(/\/api\/live\/([^/]+)\/snapshot$/);
  const historyMatch = url.match(/\/api\/live\/([^/]+)\/history$/);
  const actionMatch = url.match(/\/api\/live\/([^/]+)\/action$/);
  const inputMatch = url.match(/\/api\/live\/([^/]+)\/input$/);
  if (snapshotMatch && method === 'GET') {
    if (snapshotMode === 'empty') return Promise.resolve(jsonResponse({ ok: true, sessionId: 's1', url: currentUrl }));
    const snap = snapshotMode === 'with-e12' ? SNAP_WITH_E12 : SNAP_NO_E12;
    return Promise.resolve(jsonResponse({ ok: true, sessionId: 's1', url: currentUrl, title: 'A page', ariaSnapshot: snap }));
  }
  if (historyMatch && method === 'GET') {
    return Promise.resolve(jsonResponse({ ok: true, sessionId: 's1', url: currentUrl, canGoBack: false, canGoForward: false }));
  }
  if (actionMatch && method === 'POST') {
    if (parsed.action === 'evaluate') {
      return Promise.resolve(jsonResponse({ ok: true, sessionId: 's1', result: pageText }));
    }
    if (parsed.action === 'click' && typeof parsed.ref === 'string') {
      if (refClickMode === 'fail-once' && refClickFailsLeft > 0) {
        refClickFailsLeft -= 1;
        return Promise.resolve(jsonResponse({ ok: false, error: `ref ${String(parsed.ref)} not found` }, 500));
      }
      return Promise.resolve(jsonResponse({ ok: true, sessionId: 's1', url: currentUrl }));
    }
    if (parsed.action === 'click') {
      return Promise.resolve(jsonResponse({ ok: true, sessionId: 's1', url: currentUrl }));
    }
    if (parsed.action === 'goto' && typeof parsed.url === 'string') {
      currentUrl = parsed.url;
      return Promise.resolve(jsonResponse({ ok: true, sessionId: 's1', url: currentUrl }));
    }
    return Promise.resolve(jsonResponse({ ok: true, sessionId: 's1', url: currentUrl }));
  }
  if (inputMatch && method === 'POST') {
    if (parsed.type === 'mouse' && parsed.kind === 'click') inputClicks += 1;
    return Promise.resolve(jsonResponse({ ok: true, sessionId: 's1', url: currentUrl }));
  }
  return Promise.resolve(jsonResponse({ ok: false, error: `unexpected fetch ${method} ${url}` }, 404));
};

function clickCtx(): { liveSessions: { id: string; url?: string }[]; liveSessionId: string; liveSessionUrl: string; pairingId: null } {
  resetLiveSessionOwnersForTests();
  return {
    liveSessions: [{ id: 's1', url: 'https://a.example/page' }],
    liveSessionId: 's1',
    liveSessionUrl: 'https://a.example/page',
    pairingId: null,
  };
}

// ---------------------------------------------------------------------------
// isLiveRef
// ---------------------------------------------------------------------------
await check('isLiveRef: eN-shaped ids only', () => {
  assert.strictEqual(isLiveRef('e12'), true);
  assert.strictEqual(isLiveRef('e0'), true);
  assert.strictEqual(isLiveRef('e'), false);
  assert.strictEqual(isLiveRef('e12x'), false);
  assert.strictEqual(isLiveRef('x12'), false);
  assert.strictEqual(isLiveRef(''), false);
  assert.strictEqual(isLiveRef(12), false);
  assert.strictEqual(isLiveRef(null), false);
});

// ---------------------------------------------------------------------------
// validateLiveAction — ref on click/type
// ---------------------------------------------------------------------------
await check('allowlist: click accepts a ref instead of a selector, strips unknown fields', () => {
  const out = validateLiveAction('click', { ref: 'e12', button: 'left', injected: 'x' });
  assert.ok('payload' in out, 'ref click must validate');
  assert.deepStrictEqual(out.payload, { ref: 'e12', button: 'left' }, 'only the verb’s known fields reach the worker');
  const typed = validateLiveAction('type', { ref: 'e3', text: 'hi' });
  assert.ok('payload' in typed, 'ref type must validate');
  assert.deepStrictEqual(typed.payload, { ref: 'e3', text: 'hi' });
});

await check('allowlist: a malformed ref is rejected; click with neither still fails with the old wording', () => {
  const bad = validateLiveAction('click', { ref: 'foo' });
  assert.ok('error' in bad && /ref must be an element id like e12/.test(bad.error), `bad ref must fail, got ${JSON.stringify(bad)}`);
  const none = validateLiveAction('click', {});
  assert.ok('error' in none && /click requires selector/.test(none.error), `bare click must still fail with the old wording, got ${JSON.stringify(none)}`);
  const badType = validateLiveAction('type', { ref: 'e3' });
  assert.ok('error' in badType && /type requires text/.test(badType.error), `ref type without text must fail, got ${JSON.stringify(badType)}`);
});

// ---------------------------------------------------------------------------
// formatLiveElements / snapshotHasRef
// ---------------------------------------------------------------------------
await check('formatLiveElements: names ref clicking and truncates at the cap', () => {
  assert.strictEqual(MAX_LIVE_SNAPSHOT_CHARS, 8000, 'snapshot cap must match the page-text cap scale');
  const block = formatLiveElements({ ok: true, sessionId: 's1', url: 'https://a.example/page', title: 'A page', ariaSnapshot: SNAP_WITH_E12 });
  assert.ok(block.includes('[LIVE ELEMENTS'), 'block must be labelled');
  assert.ok(block.includes('ref=e12'), 'block must carry the ref');
  assert.ok(block.includes('browser_click ref=e12'), 'block must tell the model to click by ref');
  assert.ok(block.includes('valid only until the next action'), 'block must warn refs expire');
  const long = formatLiveElements({ ok: true, sessionId: 's1', ariaSnapshot: 'x'.repeat(9000) });
  assert.ok(long.includes('truncated at 8000 chars'), 'an over-cap snapshot must be truncated');
  assert.ok(!long.includes('x'.repeat(9000)), 'the full 9000-char tree must not survive');
});

await check('snapshotHasRef: finds [ref=eN] markers, rejects malformed refs', () => {
  const snap = { ok: true, sessionId: 's1', ariaSnapshot: SNAP_WITH_E12 };
  assert.strictEqual(snapshotHasRef(snap, 'e12'), true);
  assert.strictEqual(snapshotHasRef(snap, 'e9'), false);
  assert.strictEqual(snapshotHasRef(snap, 'foo'), false);
});

// ---------------------------------------------------------------------------
// getLiveSnapshot
// ---------------------------------------------------------------------------
await check('getLiveSnapshot: maps the worker body', async () => {
  snapshotMode = 'with-e12';
  const snap = await getLiveSnapshot('s1');
  assert.strictEqual(snap.sessionId, 's1');
  assert.strictEqual(snap.url, 'https://a.example/page');
  assert.strictEqual(snap.title, 'A page');
  assert.ok(snap.ariaSnapshot.includes('[ref=e12]'));
});

await check('getLiveSnapshot: throws when the worker returns no snapshot (older worker)', async () => {
  snapshotMode = 'empty';
  await assert.rejects(() => getLiveSnapshot('s1'), /no live snapshot/, 'an empty snapshot must throw so callers degrade');
  snapshotMode = 'with-e12';
});

// ---------------------------------------------------------------------------
// executeNexusTool browser_click — ref path
// ---------------------------------------------------------------------------
await check('browser_click (ref): clicks via /action and names the ref', async () => {
  const ctx = clickCtx();
  refClickMode = 'ok';
  const result = await executeNexusTool('browser_click', { ref: 'e12' }, ctx);
  assert.ok(!result.error, `ref click must succeed, got: ${JSON.stringify(result)}`);
  const message = typeof result.message === 'string' ? result.message : '';
  assert.ok(message.includes('ref=e12'), `message must name the ref, got: ${message}`);
});

await check('browser_click (ref): stale ref falls back to coordinates when the ref is gone', async () => {
  const ctx = clickCtx();
  refClickMode = 'fail-once';
  refClickFailsLeft = 1;
  snapshotMode = 'no-e12';
  inputClicks = 0;
  const result = await executeNexusTool('browser_click', { ref: 'e12', x: 50, y: 30 }, ctx);
  assert.ok(!result.error, `stale-ref click must recover, got: ${JSON.stringify(result)}`);
  const message = typeof result.message === 'string' ? result.message : '';
  assert.ok(message.includes('stale'), `message must say the ref was stale, got: ${message}`);
  assert.ok(message.includes('fell back to coordinates'), `message must name the coordinate fallback, got: ${message}`);
  assert.strictEqual(inputClicks, 1, 'the fallback must be one coordinate click via /input');
  snapshotMode = 'with-e12';
});

await check('browser_click (ref): ref still in a fresh snapshot retries the ref click', async () => {
  const ctx = clickCtx();
  refClickMode = 'fail-once';
  refClickFailsLeft = 1;
  snapshotMode = 'with-e12';
  inputClicks = 0;
  const result = await executeNexusTool('browser_click', { ref: 'e12' }, ctx);
  assert.ok(!result.error, `transient ref failure must retry, got: ${JSON.stringify(result)}`);
  const message = typeof result.message === 'string' ? result.message : '';
  assert.ok(message.includes('ref=e12'), `message must name the ref, got: ${message}`);
  assert.strictEqual(inputClicks, 0, 'a present ref must not fall back to coordinates');
});

await check('browser_click (ref): malformed ref is a clear error, not a worker round-trip', async () => {
  const ctx = clickCtx();
  const result = await executeNexusTool('browser_click', { ref: 'foo' }, ctx);
  assert.ok(result.error && /ref must be an element id like e12/.test(result.error), `bad ref must fail clearly, got: ${JSON.stringify(result)}`);
});

await check('browser_click (x/y): plain coordinate clicks still work with no snapshot/ref', async () => {
  const ctx = clickCtx();
  snapshotMode = 'empty';
  const result = await executeNexusTool('browser_click', { x: 50, y: 30 }, ctx);
  assert.ok(!result.error, `coordinate click must succeed, got: ${JSON.stringify(result)}`);
  const message = typeof result.message === 'string' ? result.message : '';
  assert.ok(message.includes('(50, 30)'), `message must name the coordinates, got: ${message}`);
  snapshotMode = 'with-e12';
});

await check('browser_type (ref): types into the ref element', async () => {
  const ctx = clickCtx();
  const result = await executeNexusTool('browser_type', { ref: 'e5', text: 'hello' }, ctx);
  assert.ok(!result.error, `ref type must succeed, got: ${JSON.stringify(result)}`);
  const message = typeof result.message === 'string' ? result.message : '';
  assert.ok(message.includes('ref=e5'), `message must name the ref, got: ${message}`);
});

// ---------------------------------------------------------------------------
// Static — route, orchestrator wiring, tool def
// ---------------------------------------------------------------------------
await check('static: server.ts has GET /api/browser/live/snapshot with the S18-H8 owner check', () => {
  const at = serverSrc.indexOf("app.get('/api/browser/live/snapshot'");
  assert.ok(at >= 0, 'the snapshot route must exist');
  const route = serverSrc.slice(at, at + 2500);
  assert.ok(route.includes('canAccessLiveSession(sessionId'), 'the route must owner-check the session');
  assert.ok(route.includes('getLiveSnapshot(sessionId)'), 'the route must call getLiveSnapshot');
  assert.ok(route.includes('sessionGone: true'), 'a gone session must answer sessionGone');
});

await check('static: orchestrator fetches the snapshot and attaches [LIVE ELEMENTS] in both vision spots', () => {
  assert.ok(orchestratorSrc.includes('getLiveSnapshot('), 'orchestrator must fetch the snapshot');
  assert.ok(orchestratorSrc.includes('formatLiveElements('), 'orchestrator must format the snapshot');
  assert.ok(orchestratorSrc.includes('liveElements'), 'orchestrator must attach liveElements to the tool result');
  const openAt = orchestratorSrc.indexOf('live view on browser open');
  assert.ok(openAt >= 0, 'the browser-open vision block must still exist');
});

await check('static: browser_click def carries ref / expect_url / expect_text; BROWSER_VISION_SEED untouched', () => {
  const def = nexusTools.find((t) => t.name === 'browser_click');
  assert.ok(def, 'browser_click must exist');
  const props = (def.parameters as unknown as { properties: Record<string, unknown> }).properties;
  assert.ok('ref' in props, 'browser_click must take a ref');
  assert.ok('expect_url' in props, 'browser_click must take expect_url');
  assert.ok('expect_text' in props, 'browser_click must take expect_text');
  const typeDef = nexusTools.find((t) => t.name === 'browser_type');
  assert.ok(typeDef, 'browser_type must exist');
  const typeProps = (typeDef.parameters as unknown as { properties: Record<string, unknown> }).properties;
  assert.ok('ref' in typeProps, 'browser_type must take a ref');
  const visionSrc = readFileSync(path.join(repoRoot, 'server', 'agent', 'vision.ts'), 'utf8');
  assert.ok(visionSrc.includes("BROWSER_VISION_SEED = ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'google/gemma-4-31b-it:free']"), 'BROWSER_VISION_SEED must be unchanged');
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
if (failures.length > 0) {
  console.error(`\nFAIL: ${failures.length} of ${checks} checks failed:\n${failures.map((f) => ` - ${f}`).join('\n')}`);
  process.exit(1);
} else {
  console.log(`PASS: ${checks} checks passed (test-browser-element-ids).`);
}
