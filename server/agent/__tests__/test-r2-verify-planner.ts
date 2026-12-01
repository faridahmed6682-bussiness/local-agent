// Round-2 HIGHs, verify/planner cluster (commit 3).
// H31 shared verb list; H33 mid-task confirmation; H34 word-boundary
// verbs; H35 plan counts only on a real result; H47 built-in ready page
// fails verification; H48 a skipped visual QA is not a pass; H50 the
// reviewer fails closed; S20-M1 a mobile pass needs a real mobile width.
// H32 (chat-HTML auto-deploy gated on didMutateFiles + verifyBuiltSite)
// lives inside handleOrchestratedChat — no turn harness exists in this
// repo, so it is verified by code review + tsc; the verify step it calls
// (checkPreviewPage) IS covered here (H47).
//
// Run: npx tsx server/agent/__tests__/test-r2-verify-planner.ts (exit 0 = pass)
import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';

process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';

const { classifyIntentLocal, isMidTaskConfirmation, TASK_VERBS } = await import('../intentGate.ts');
const {
  isActionOrBuildPrompt,
  isRealPlanResult,
  runReviewerPass,
  runVisualQA,
  isUsableMobileShot,
} = await import('../apiOrchestrator.ts');
const { checkPreviewPage } = await import('../geminiService.ts');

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

const toolHistory = [{ role: 'assistant', text: '[TOOL EXECUTION RESULTS] write_to_file created projects/x/index.html' }];
const questionHistory = [{ role: 'assistant', text: 'Which colour do you want?' }];

// --- H34: word-boundary verbs ------------------------------------------------
await check('H34: "already" no longer matches via "read"', () => {
  assert.equal(TASK_VERBS.test('I already know how it works'), false);
  assert.notEqual(classifyIntentLocal('I already know how it works'), 'task');
});
await check('H34: "mistake" no longer matches via "make"', () => {
  assert.equal(TASK_VERBS.test('that was a mistake'), false);
  assert.notEqual(classifyIntentLocal('that was a mistake'), 'task');
});
await check('H34: "listen" no longer matches via "list"', () => {
  assert.equal(TASK_VERBS.test('listen to music'), false);
  assert.notEqual(classifyIntentLocal('listen to music'), 'task');
});
await check('H34: real verbs still match (build/make/fix + Bengali)', () => {
  assert.equal(TASK_VERBS.test('build a shop for me'), true);
  assert.equal(TASK_VERBS.test('make a landing page'), true);
  assert.equal(TASK_VERBS.test('fix the button'), true);
  assert.equal(TASK_VERBS.test('বানাও দোকান'), true);
  assert.equal(TASK_VERBS.test('পরিবর্তন করো'), true);
  assert.equal(classifyIntentLocal('build a shop for me'), 'task');
});

// --- H31: the guard shares the gate's verb list ------------------------------
await check('H31: isActionOrBuildPrompt sees make/change/delete/move/test + Bengali', () => {
  for (const p of ['make a site', 'change the colour', 'remove this section', 'delete the file', 'move it down', 'rename it', 'copy this', 'generate a logo', 'publish it', 'test the form', 'পরিবর্তন করো', 'মুছে দাও', 'সরাও এটা', 'লিখো']) {
    assert.equal(isActionOrBuildPrompt(p), true, `missed: ${p}`);
  }
  assert.equal(isActionOrBuildPrompt('hello there'), false);
});

// --- H33: mid-task confirmation ----------------------------------------------
await check('H33: "ok" mid-build (tool activity) is a task, not casual', () => {
  assert.equal(isMidTaskConfirmation('ok', toolHistory), true);
  assert.equal(classifyIntentLocal('ok', toolHistory), 'task');
  assert.equal(classifyIntentLocal('ঠিক আছে', questionHistory), 'task');
});
await check('H33: "ok" with no history stays casual', () => {
  assert.equal(isMidTaskConfirmation('ok', []), false);
  assert.equal(classifyIntentLocal('ok', []), 'casual');
  assert.equal(isMidTaskConfirmation('hello', toolHistory), false);
});

// --- H35: a plan counts only on a real result --------------------------------
await check('H35: read_skill counts only for a real skill', () => {
  assert.equal(isRealPlanResult('read_skill', { instructions: 'do X step by step' }), true);
  assert.equal(isRealPlanResult('read_skill', { availableSkills: [{ name: 'a' }] }), false);
  assert.equal(isRealPlanResult('read_skill', { error: 'Skill "nope" not found.' }), false);
});
await check('H35: plan counts only with non-empty steps', () => {
  assert.equal(isRealPlanResult('plan', { success: true, steps: ['a', 'b'] }), true);
  assert.equal(isRealPlanResult('plan', { success: true, steps: [] }), false);
  assert.equal(isRealPlanResult('plan', { success: false, steps: ['a'] }), false);
});
await check('H35: omo_coordinate counts only with phases', () => {
  assert.equal(isRealPlanResult('omo_coordinate', { coordinationPhases: [{ output: 'x' }] }), true);
  assert.equal(isRealPlanResult('omo_coordinate', { coordinationPhases: [] }), false);
  assert.equal(isRealPlanResult('omo_coordinate', { error: 'failed' }), false);
});
await check('H35: ask_question counts only when answers arrived', () => {
  assert.equal(isRealPlanResult('ask_question', { answers: ['blue'], skipped: false }), true);
  assert.equal(isRealPlanResult('ask_question', { answers: [], skipped: true }), false);
  assert.equal(isRealPlanResult('ask_question', { questions: [{ question: 'q?' }] }), false);
});
await check('H35: a non-plan tool never satisfies plan-first', () => {
  assert.equal(isRealPlanResult('write_to_file', { success: true }), false);
});

// --- H47: the built-in ready page fails verification --------------------------
const READY_HTML = '<!DOCTYPE html>\n<!-- nexus-built-in-ready-page -->\n<html lang="en"><head><title>Ready</title></head><body><h2>Live Canvas Ready</h2></body></html>';
const REAL_HTML = '<!DOCTYPE html><html lang="en"><head><title>My Shop</title></head><body><h1>Welcome</h1><p>Real content here.</p></body></html>';
await check('H47: a page with the ready marker fails ok', async () => {
  const prevFetch = globalThis.fetch;
  (globalThis as unknown as { fetch: typeof fetch }).fetch = () => Promise.resolve(new Response(READY_HTML, { status: 200, headers: { 'Content-Type': 'text/html' } }));
  try {
    const r = await checkPreviewPage('http://127.0.0.1:3000/projects/x/index.html', '/projects/x/index.html', false);
    assert.equal(r.ok, false, `ready page verified ok: ${JSON.stringify(r)}`);
    assert.equal(r.isBuiltInReadyPage, true);
  } finally {
    (globalThis as unknown as { fetch: typeof fetch }).fetch = prevFetch;
  }
});
await check('H47: a real page still verifies ok', async () => {
  const prevFetch = globalThis.fetch;
  (globalThis as unknown as { fetch: typeof fetch }).fetch = () => Promise.resolve(new Response(REAL_HTML, { status: 200, headers: { 'Content-Type': 'text/html' } }));
  try {
    const r = await checkPreviewPage('http://127.0.0.1:3000/projects/x/index.html', '/projects/x/index.html', false);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.isBuiltInReadyPage, false);
  } finally {
    (globalThis as unknown as { fetch: typeof fetch }).fetch = prevFetch;
  }
});
await check('H47: the server ready-page template carries the marker', async () => {
  const src = await fs.readFile(path.resolve(process.cwd(), 'server.ts'), 'utf-8');
  assert.ok(src.includes('nexus-built-in-ready-page'), 'marker missing from server.ts ready page');
});

// --- H48: a skipped visual QA is not a pass ----------------------------------
await check('H48: visual QA with no worker returns ran:false passed:false + reason', async () => {
  const events: unknown[] = [];
  const r = await runVisualQA('https://example.com/projects/x/index.html', (e: unknown) => { events.push(e); }, { origin: 'https://example.com' });
  assert.equal(r.ran, false);
  assert.equal(r.passed, false, `skipped visual QA still passes: ${JSON.stringify(r)}`);
  assert.ok(r.brief.includes('visual QA skipped'), `brief hides the skip: ${r.brief}`);
});

// --- H50: the reviewer fails closed -------------------------------------------
function reviewerFetch(text: string | null, status = 200, throws = false): typeof fetch {
  return (() => {
    if (throws) return Promise.reject(new Error('network down'));
    if (status !== 200) return Promise.resolve(new Response('error', { status }));
    return Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: text ?? '' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  });
}
await check('H50: reviewer HTTP failure is skipped, not approved', async () => {
  const prevFetch = globalThis.fetch;
  (globalThis as unknown as { fetch: typeof fetch }).fetch = reviewerFetch(null, 500);
  try {
    const r = await runReviewerPass('https://example.com/v1/chat', 'k', 'm', {}, 'brief');
    assert.equal(r.approved, false);
    assert.equal(r.skipped, true);
  } finally {
    (globalThis as unknown as { fetch: typeof fetch }).fetch = prevFetch;
  }
});
await check('H50: bare APPROVED passes', async () => {
  const prevFetch = globalThis.fetch;
  (globalThis as unknown as { fetch: typeof fetch }).fetch = reviewerFetch('APPROVED');
  try {
    const r = await runReviewerPass('https://example.com/v1/chat', 'k', 'm', {}, 'brief');
    assert.equal(r.approved, true);
    assert.equal(r.findings, '');
  } finally {
    (globalThis as unknown as { fetch: typeof fetch }).fetch = prevFetch;
  }
});
await check('H50: "Approved, but …" is NOT a pass — findings returned', async () => {
  const prevFetch = globalThis.fetch;
  (globalThis as unknown as { fetch: typeof fetch }).fetch = reviewerFetch('Approved, but the footer is missing');
  try {
    const r = await runReviewerPass('https://example.com/v1/chat', 'k', 'm', {}, 'brief');
    assert.equal(r.approved, false, 'qualified approval passed');
    assert.ok(r.findings.includes('footer'), JSON.stringify(r));
  } finally {
    (globalThis as unknown as { fetch: typeof fetch }).fetch = prevFetch;
  }
});
await check('H50: empty reviewer text is skipped, not approved', async () => {
  const prevFetch = globalThis.fetch;
  (globalThis as unknown as { fetch: typeof fetch }).fetch = reviewerFetch('');
  try {
    const r = await runReviewerPass('https://example.com/v1/chat', 'k', 'm', {}, 'brief');
    assert.equal(r.approved, false);
    assert.equal(r.skipped, true);
  } finally {
    (globalThis as unknown as { fetch: typeof fetch }).fetch = prevFetch;
  }
});
await check('H50: reviewer network error is skipped, not approved', async () => {
  const prevFetch = globalThis.fetch;
  (globalThis as unknown as { fetch: typeof fetch }).fetch = reviewerFetch(null, 200, true);
  try {
    const r = await runReviewerPass('https://example.com/v1/chat', 'k', 'm', {}, 'brief');
    assert.equal(r.approved, false);
    assert.equal(r.skipped, true);
  } finally {
    (globalThis as unknown as { fetch: typeof fetch }).fetch = prevFetch;
  }
});

// --- S20-M1: mobile pass needs a real mobile width ---------------------------
await check('S20-M1: undefined/null/oversize width is unusable, 360 is usable', () => {
  const vp = { width: 360, height: 800 };
  assert.equal(isUsableMobileShot({ width: undefined }, vp), false);
  assert.equal(isUsableMobileShot({ width: null }, vp), false);
  assert.equal(isUsableMobileShot({}, vp), false);
  assert.equal(isUsableMobileShot({ width: 1366 }, vp), false);
  assert.equal(isUsableMobileShot({ width: 401 }, vp), false);
  assert.equal(isUsableMobileShot({ width: 360 }, vp), true);
  assert.equal(isUsableMobileShot({ width: 400 }, vp), true);
  assert.equal(isUsableMobileShot({ width: undefined }, undefined), true);
});

console.log(`test-r2-verify-planner: ${String(22 - failures.length)}/22 checks passed`);
if (failures.length > 0) {
  for (const f of failures) console.log(`  FAIL: ${f}`);
  process.exit(1);
}
