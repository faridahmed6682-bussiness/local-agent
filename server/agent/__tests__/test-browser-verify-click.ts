// Browser-accuracy Item 2 — verify-after-click with one retry.
//
// Run: npx tsx server/agent/__tests__/test-browser-verify-click.ts
// Exit 0 on pass, non-zero on failure.
//
// No live worker needed: global fetch is stubbed for the worker's
// /api/live/:id/history, /action (click/evaluate/goto) and /input
// (click/key) endpoints, with mutable page state so a click can
// navigate, change the text, or do nothing.
//
// Cases:
//   compareClickOutcome (pure) — URL-change pass, no-change, expected
//     URL met/unmet, expected text met/unmet (case-insensitive),
//     inconclusive when neither read worked.
//   executeNexusTool browser_click — URL-change pass reports "page now
//     shows the result"; no-change with an expectation retries once
//     with the SAME click (selector/ref/coords, re-resolved) and reports
//     failure plainly with before/after evidence — never Tab+Enter and
//     never a direct navigation to the expected URL (BRW-H3); a click
//     whose effect lands only on the retry succeeds; inconclusive reads
//     report the click unverified instead of failing it.
//   Budget — the retry stays inside the same tool call (no nested
//     executeNexusTool, no goto) and the 40-action budget is unchanged;
//     the after-state reuses the live-view slot (no second vision call
//     is made by the click itself).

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

const { compareClickOutcome: compare, executeNexusTool } = await import('../nexusTools.ts');
const { resetLiveSessionOwnersForTests } = await import('../browserWorker.ts');
const { BROWSER_TASK_MAX_ACTIONS } = await import('../browserTaskBudget.ts');

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const nexusToolsSrc = readFileSync(path.join(repoRoot, 'server', 'agent', 'nexusTools.ts'), 'utf8');

// ---------------------------------------------------------------------------
// Fetch stub (worker live endpoints) — mutable page state
// ---------------------------------------------------------------------------
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

let currentUrl = 'https://a.example/page';
let pageText = 'Welcome to A page';
let clickNavigatesTo: string | null = null;
let clickSetsText: string | null = null;
// BRW-H3: which /action click number first takes effect (default 1 —
// the first click navigates/sets text; a test sets 2 so only the retry
// lands, proving the same-click retry can succeed).
let clickEffectOnNumber = 1;
let clickCount = 0;
let historyFails = false;
let evaluateFails = false;
let keyPresses: string[] = [];
let gotoCalls: string[] = [];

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
  const historyMatch = url.match(/\/api\/live\/([^/]+)\/history$/);
  const actionMatch = url.match(/\/api\/live\/([^/]+)\/action$/);
  const inputMatch = url.match(/\/api\/live\/([^/]+)\/input$/);
  if (historyMatch && method === 'GET') {
    if (historyFails) return Promise.resolve(jsonResponse({ ok: false, error: 'history down' }, 500));
    return Promise.resolve(jsonResponse({ ok: true, sessionId: 's1', url: currentUrl, canGoBack: false, canGoForward: false }));
  }
  if (actionMatch && method === 'POST') {
    if (parsed.action === 'evaluate') {
      if (evaluateFails) return Promise.resolve(jsonResponse({ ok: false, error: 'evaluate down' }, 500));
      return Promise.resolve(jsonResponse({ ok: true, sessionId: 's1', result: pageText }));
    }
    if (parsed.action === 'click') {
      clickCount += 1;
      if (clickCount >= clickEffectOnNumber) {
        if (clickNavigatesTo) currentUrl = clickNavigatesTo;
        if (clickSetsText) pageText = clickSetsText;
      }
      return Promise.resolve(jsonResponse({ ok: true, sessionId: 's1', url: currentUrl }));
    }
    if (parsed.action === 'goto' && typeof parsed.url === 'string') {
      currentUrl = parsed.url;
      gotoCalls.push(parsed.url);
      return Promise.resolve(jsonResponse({ ok: true, sessionId: 's1', url: currentUrl }));
    }
    return Promise.resolve(jsonResponse({ ok: true, sessionId: 's1', url: currentUrl }));
  }
  if (inputMatch && method === 'POST') {
    if (parsed.type === 'key' && typeof parsed.key === 'string') keyPresses.push(parsed.key);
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

function resetPage(): void {
  currentUrl = 'https://a.example/page';
  pageText = 'Welcome to A page';
  clickNavigatesTo = null;
  clickSetsText = null;
  clickEffectOnNumber = 1;
  clickCount = 0;
  historyFails = false;
  evaluateFails = false;
  keyPresses = [];
  gotoCalls = [];
}

// ---------------------------------------------------------------------------
// compareClickOutcome (pure)
// ---------------------------------------------------------------------------
await check('comparator: URL change passes, no change fails the change check', () => {
  const before = { url: 'https://a.example/page', text: 'same', urlKnown: true, textRead: true };
  const afterUrl = { url: 'https://b.example/done', text: 'same', urlKnown: true, textRead: true };
  const urlOut = compare(before, afterUrl);
  assert.strictEqual(urlOut.urlChanged, true);
  assert.strictEqual(urlOut.changed, true);
  assert.strictEqual(urlOut.expectedMet, true, 'with no expectation any change passes');
  const afterSame = { url: 'https://a.example/page', text: 'same', urlKnown: true, textRead: true };
  const sameOut = compare(before, afterSame);
  assert.strictEqual(sameOut.changed, false);
  assert.strictEqual(sameOut.expectedMet, false);
  assert.ok(sameOut.summary.includes('URL unchanged'), 'summary must name the unchanged URL');
});

await check('comparator: expected URL / text met and unmet', () => {
  const before = { url: 'https://a.example/page', text: 'Welcome', urlKnown: true, textRead: true };
  const landed = { url: 'https://b.example/done', text: 'Welcome', urlKnown: true, textRead: true };
  assert.strictEqual(compare(before, landed, { expectUrl: 'b.example/done' }).expectedMet, true);
  assert.strictEqual(compare(before, landed, { expectUrl: 'c.example/other' }).expectedMet, false);
  const withText = { url: 'https://a.example/page', text: 'Thank you, signed in', urlKnown: true, textRead: true };
  assert.strictEqual(compare(before, withText, { expectText: 'signed in' }).expectedMet, true, 'text match must be case-insensitive');
  assert.strictEqual(compare(before, withText, { expectText: 'SIGNED IN' }).expectedMet, true);
  assert.strictEqual(compare(before, withText, { expectText: 'goodbye' }).expectedMet, false);
  assert.strictEqual(compare(before, landed, { expectUrl: 'b.example/done', expectText: 'Welcome' }).expectedMet, true, 'both expectations must hold together');
  assert.strictEqual(compare(before, landed, { expectUrl: 'b.example/done', expectText: 'goodbye' }).expectedMet, false);
});

await check('comparator: navigation from a blank/unknown starting URL counts as a change (BRW-L4)', () => {
  const before = { url: '', text: 'same', urlKnown: false, textRead: true };
  const after = { url: 'https://b.example/done', text: 'same', urlKnown: true, textRead: true };
  const out = compare(before, after);
  assert.strictEqual(out.urlChanged, true, 'unknown-before + known-different-after is a URL change');
  assert.strictEqual(out.changed, true);
  const stillBlank = compare(before, { url: '', text: 'same', urlKnown: false, textRead: true });
  assert.strictEqual(stillBlank.urlChanged, false, 'still-blank after is not a change');
});

await check('comparator: inconclusive when neither read worked; text change alone counts', () => {
  const before = { url: 'https://a.example/page', text: '', urlKnown: false, textRead: false };
  const after = { url: 'https://a.example/page', text: '', urlKnown: false, textRead: false };
  assert.strictEqual(compare(before, after).conclusive, false, 'no working read means inconclusive');
  const textOnly = compare(
    { url: 'https://a.example/page', text: 'before', urlKnown: false, textRead: true },
    { url: 'https://a.example/page', text: 'after', urlKnown: false, textRead: true },
  );
  assert.strictEqual(textOnly.textChanged, true);
  assert.strictEqual(textOnly.changed, true);
});

// ---------------------------------------------------------------------------
// executeNexusTool browser_click — verify + retry
// ---------------------------------------------------------------------------
await check('click: URL change passes and reports "page now shows the result"', async () => {
  resetPage();
  clickNavigatesTo = 'https://b.example/done';
  const ctx = clickCtx();
  const result = await executeNexusTool('browser_click', { selector: '#go', expect_url: 'b.example/done' }, ctx);
  assert.ok(!result.error, `navigating click must succeed, got: ${JSON.stringify(result)}`);
  const message = typeof result.message === 'string' ? result.message : '';
  assert.ok(message.includes('page now shows the result'), `message must report the verified result, got: ${message}`);
  assert.ok(message.includes('https://b.example/done'), 'message must carry the after URL as evidence');
});

await check('click: no-change with an expectation retries once with the SAME click, then reports failure with evidence (never Tab+Enter, never goto)', async () => {
  resetPage();
  const ctx = clickCtx();
  const result = await executeNexusTool('browser_click', { selector: '#go', expect_text: 'Welcome aboard' }, ctx);
  assert.ok(result.error, `a click that never produces the expected text must fail, got: ${JSON.stringify(result)}`);
  assert.strictEqual(clickCount, 2, 'the retry must be exactly one more click of the same kind');
  assert.deepStrictEqual(keyPresses, [], 'BRW-H3: the retry must never press Tab/Enter');
  assert.deepStrictEqual(gotoCalls, [], 'BRW-H3: the retry must never navigate directly to the expected URL');
  assert.ok(result.error.includes('did not happen'), `failure must say plainly it did not happen, got: ${result.error}`);
  assert.ok(result.error.includes('Before URL: https://a.example/page'), 'failure must carry the before URL');
  assert.ok(result.error.includes('after URL: https://a.example/page'), 'failure must carry the after URL');
});

await check('click: missed expected URL is NOT retried by direct navigation — it fails honestly', async () => {
  resetPage();
  const ctx = clickCtx();
  const result = await executeNexusTool('browser_click', { selector: '#go', expect_url: 'https://b.example/done' }, ctx);
  assert.ok(result.error, `an unmet expected URL must fail, not navigate there and claim success, got: ${JSON.stringify(result)}`);
  assert.deepStrictEqual(gotoCalls, [], 'BRW-H3: a direct navigation must never be reported as a successful click');
  assert.deepStrictEqual(keyPresses, [], 'BRW-H3: no keyboard retry either');
});

await check('click: an effect that lands only on the retry succeeds via the same-click retry', async () => {
  resetPage();
  clickNavigatesTo = 'https://b.example/done';
  clickEffectOnNumber = 2;
  const ctx = clickCtx();
  const result = await executeNexusTool('browser_click', { selector: '#go', expect_url: 'b.example/done' }, ctx);
  assert.ok(!result.error, `a retry that lands the expectation must succeed, got: ${JSON.stringify(result)}`);
  assert.strictEqual(clickCount, 2, 'exactly two clicks: the first plus one same-click retry');
  assert.deepStrictEqual(gotoCalls, [], 'the success came from the click retry, not a navigation');
  const message = typeof result.message === 'string' ? result.message : '';
  assert.ok(message.includes('retried the same selector click'), `message must name the retry, got: ${message}`);
});

await check('click: no visible effect without an expectation is reported, not retried, still a success', async () => {
  resetPage();
  const ctx = clickCtx();
  const result = await executeNexusTool('browser_click', { selector: '#go' }, ctx);
  assert.ok(!result.error, `a no-effect click without expectations must still succeed, got: ${JSON.stringify(result)}`);
  const message = typeof result.message === 'string' ? result.message : '';
  assert.ok(message.includes('no visible effect'), `message must say the click had no visible effect, got: ${message}`);
  assert.deepStrictEqual(keyPresses, [], 'no expectation means no keyboard retry');
  assert.deepStrictEqual(gotoCalls, [], 'no expectation means no navigation retry');
});

await check('click: inconclusive reads report the click unverified instead of failing it', async () => {
  resetPage();
  historyFails = true;
  evaluateFails = true;
  const ctx = clickCtx();
  const result = await executeNexusTool('browser_click', { selector: '#go', expect_text: 'Welcome aboard' }, ctx);
  assert.ok(!result.error, `an unverifiable click must not fail, got: ${JSON.stringify(result)}`);
  const message = typeof result.message === 'string' ? result.message : '';
  assert.ok(!message.includes('did not happen'), `an unverifiable click must not report failure, got: ${message}`);
  assert.deepStrictEqual(keyPresses, [], 'an inconclusive click must not retry');
});

await check('click: bare substring expect_url is never navigated to and never keyboard-retried', async () => {
  resetPage();
  const ctx = clickCtx();
  const result = await executeNexusTool('browser_click', { selector: '#go', expect_url: 'checkout' }, ctx);
  assert.ok(result.error, 'unmet bare expect_url still reports mismatch cleanly');
  assert.deepStrictEqual(gotoCalls, [], 'bare non-URL substring must NOT be passed to liveAction goto');
  assert.deepStrictEqual(keyPresses, [], 'BRW-H3: bare substring expect_url must not fall back to Tab+Enter');
});

// ---------------------------------------------------------------------------
// Budget accounting
// ---------------------------------------------------------------------------
await check('budget: retry stays inside the same tool call; 40-action budget unchanged', () => {
  assert.strictEqual(BROWSER_TASK_MAX_ACTIONS, 40, 'the 40-action budget must be unchanged');
  const at = nexusToolsSrc.indexOf('async function execBrowserClick');
  const end = nexusToolsSrc.indexOf('async function execBrowserType', at);
  assert.ok(at >= 0 && end > at, 'execBrowserClick must exist');
  const body = nexusToolsSrc.slice(at, end);
  assert.ok(!body.includes('executeNexusTool('), 'the click retry must not recurse into executeNexusTool (no extra drive step)');
  assert.ok(!body.includes("liveAction(id, 'goto'"), 'BRW-H3: the retry must never navigate directly to the expected URL');
  assert.ok(!body.includes("key: 'Tab'"), 'BRW-H3: the retry must never press Tab (blind keyboard retry removed)');
  assert.ok(body.includes('waitForClickSettle'), 'BRW-M2: the after-state capture must settle first');
  assert.ok(body.includes('captureClickState'), 'verification must use the existing history/page-text reads');
  assert.ok(!body.includes('describeLiveView'), 'the click itself must not add a vision call (the after-state reuses the orchestrator live-view slot)');
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
if (failures.length > 0) {
  console.error(`\nFAIL: ${failures.length} of ${checks} checks failed:\n${failures.map((f) => ` - ${f}`).join('\n')}`);
  process.exit(1);
} else {
  console.log(`PASS: ${checks} checks passed (test-browser-verify-click).`);
}
