// Round-3 verify/planner cluster.
// S04 F-01 refused writes must not mark the turn mutated; F-02 a broken
// external .js fails single-page verification; F-03 explain-gate work
// objects (build it / update the design / change the colour of my site);
// F-04 backend mentions no longer veto a front-end signal; F-05 the
// round cap is 16 base + up to 4 repair rounds; F-06 silent Gemini
// rounds are estimated, not dropped; F-07 dirContainsSecret fails closed
// on unreadable dirs; F-08 assets past the cap are HEAD-checked and
// non-JS bytes are measured, not trusted from content-length; F-09 a
// generic 400 parameter rejection drops stream_options; F-10 voice-Live
// 401 sniffing needs HTTP-error phrasing. S06 R3-F02 game/দোকান
// narrowing and R3-F03 stable RSS guids.
//
// F-01 / F-06 / F-09 live inside the agent-loop closures, for which no
// turn harness exists in this repo (same caveat as H32 in
// test-r2-verify-planner.ts): they are proven by source-shape
// assertions on the gating code plus the behavioural tests around them
// (the refusal shape the F-01 gate keys on, the usage-ledger helpers).
//
// Run: npx tsx server/agent/__tests__/test-r3-verify.ts (exit 0 = pass)
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r3-verify-'));
process.chdir(tmp);

process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';

const { classifyIntentLocal } = await import('../intentGate.ts');
const { isFrontendBuildPrompt } = await import('../apiOrchestrator.ts');
const { checkPreviewPage, dirContainsSecret, executeServerTool } = await import('../geminiService.ts');
const { classifyLiveError } = await import('../voiceLive.ts');
const { BLOG_RSS_XML, SEED_POSTS } = await import('../../../src/lib/blogTemplate.ts');

const orchestratorSrcReal = await fs.readFile(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../apiOrchestrator.ts'),
  'utf-8',
);

const failures: string[] = [];
let total = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  total++;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL: ${name}: ${msg}`);
  }
}

// --- F-01: refused/failed writes must not mark the turn mutated ------------
await check('F-01: a secret write is refused with an error (the shape the gate keys on)', async () => {
  const r = (await executeServerTool('write_to_file', { TargetFile: 'data/router-keys.json', CodeContent: 'x' }, () => {}, { sessionId: 'session_test' })) as Record<string, unknown>;
  assert.ok(typeof r.error === 'string' && r.error.length > 0, `expected a refusal error, got ${JSON.stringify(r)}`);
  assert.equal(r.success, undefined, 'a refused write must not report success');
});
await check('F-01: all four write branches + noteToolCall gate on success', () => {
  const src = orchestratorSrcReal;
  // R4 M-1/L-2: every write branch and noteToolCall now decide mutation
  // through the one shared helper, and the helper itself gates file
  // tools on success (a refused/failed write changed nothing).
  for (const call of ['toolCallMutation(toolName, toolResult, parsedArgs)', 'toolCallMutation(tc.name, toolResult, tc.args)', 'toolCallMutation(call.name, toolResult, callArgs)', 'toolCallMutation(toolName, toolResult, args)']) {
    assert.ok(src.includes(call), `missing shared mutation gate: ${call}`);
  }
  assert.ok(src.includes('if (res.error || res.success === false) return { mutated: false, files: [] };'), 'toolCallMutation must refuse failed writes');
  // No unconditional write branch may remain: every FILE_WRITE_TOOL_NAMES
  // block that sets didMutateFiles must carry the success gate.
  const ungated = src.match(/FILE_WRITE_TOOL_NAMES\.has\(\w+(?:\.\w+)?\)\) \{\s*\n?\s*didMutateFiles = true/g);
  assert.equal(ungated?.length ?? 0, 0, `ungated didMutateFiles block(s) remain: ${JSON.stringify(ungated)}`);
});

// --- F-02: broken external .js fails single-page verification --------------
const PAGE = (extra: string) =>
  `<!DOCTYPE html><html lang="en"><head><title>T</title><meta name="description" content="d"><meta property="og:title" content="T"></head><body><h1>T</h1><p>Hi.</p>${extra}</body></html>`;
async function withMockFetch<T>(fn: () => Promise<T>): Promise<T> {
  const prevFetch = globalThis.fetch;
  (globalThis as unknown as { fetch: typeof fetch }).fetch = (url: unknown, opts?: { method?: string }) => {
    const u = String(url);
    if (opts?.method === 'HEAD') return Promise.resolve(new Response(null, { status: 200 }));
    // H18: stubs mirror real static serving — a .js served as text/plain
    // would now (correctly) fail the content-type check.
    if (u.endsWith('/app.js')) return Promise.resolve(new Response('function (', { status: 200, headers: { 'content-type': 'text/javascript' } }));
    if (u.endsWith('/good.js')) return Promise.resolve(new Response('console.log("ok");', { status: 200, headers: { 'content-type': 'text/javascript' } }));
    if (/\/i\d+\.png$/.test(u)) {
      if (u.endsWith('/i19.png')) return Promise.resolve(new Response('not found', { status: 404 }));
      return Promise.resolve(new Response('x'.repeat(100), { status: 200, headers: { 'content-type': 'image/png' } }));
    }
    return Promise.resolve(new Response(PAGE('<script src="./app.js"></script>')));
  };
  try {
    return await fn();
  } finally {
    (globalThis as unknown as { fetch: typeof fetch }).fetch = prevFetch;
  }
}
await check('F-02: single page + broken external .js fails verification', async () => {
  await withMockFetch(async () => {
    const r = await checkPreviewPage('http://127.0.0.1:3000/projects/x/index.html', '/projects/x/index.html', true);
    assert.equal(r.ok, false, `broken app.js verified ok: ${JSON.stringify(r.jsSyntaxErrors)}`);
    assert.ok(r.jsSyntaxErrors.length > 0, 'jsSyntaxErrors must name the broken asset');
    assert.ok(r.jsSyntaxErrors[0]?.url.includes('app.js'), 'jsSyntaxErrors must point at app.js');
  });
});
await check('F-02: single page + valid external .js still verifies ok', async () => {
  const prevFetch = globalThis.fetch;
  (globalThis as unknown as { fetch: typeof fetch }).fetch = (url: unknown) => {
    const u = String(url);
    if (u.endsWith('/good.js')) return Promise.resolve(new Response('console.log("ok");', { status: 200, headers: { 'content-type': 'text/javascript' } }));
    return Promise.resolve(new Response(PAGE('<script src="./good.js"></script>')));
  };
  try {
    const r = await checkPreviewPage('http://127.0.0.1:3000/projects/x/index.html', '/projects/x/index.html', true);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.jsSyntaxErrors.length, 0);
  } finally {
    (globalThis as unknown as { fetch: typeof fetch }).fetch = prevFetch;
  }
});
await check('F-02: broken INLINE script still fails (no regression)', async () => {
  const prevFetch = globalThis.fetch;
  (globalThis as unknown as { fetch: typeof fetch }).fetch = () => Promise.resolve(new Response(PAGE('<script>function (</script>')));
  try {
    const r = await checkPreviewPage('http://127.0.0.1:3000/projects/x/index.html', '/projects/x/index.html', false);
    assert.equal(r.ok, false, 'inline syntax error must still fail');
    assert.ok(r.syntaxErrors.length > 0);
  } finally {
    (globalThis as unknown as { fetch: typeof fetch }).fetch = prevFetch;
  }
});

// --- F-03: explain gate routes genuine build prompts to the task -----------
await check('F-03: "explain how to build it / update the design / change the colour of my site" are tasks', () => {
  assert.equal(classifyIntentLocal('explain how to build it'), 'task');
  assert.equal(classifyIntentLocal('explain how to update the design'), 'task');
  assert.equal(classifyIntentLocal('explain how to change the colour of my site'), 'task');
  assert.equal(classifyIntentLocal('explain how to change the color of my site'), 'task');
  assert.equal(classifyIntentLocal('explain how to build a website'), 'task');
});
await check('F-03: bare "explain how to build" is unclear (fast-model decides), not casual', () => {
  assert.equal(classifyIntentLocal('explain how to build'), 'unclear');
  assert.equal(classifyIntentLocal('explain how to build?'), 'unclear');
});
await check('F-03: pure-topic explains stay casual (R2-F03 preserved)', () => {
  assert.equal(classifyIntentLocal('explain what a copy is'), 'casual');
  assert.equal(classifyIntentLocal('explain what a database is'), 'casual');
  assert.equal(classifyIntentLocal('explain what a list is'), 'casual');
  assert.equal(classifyIntentLocal('explain what a design is'), 'casual');
});

// --- F-04 + S06 R3-F02: frontend prompt, backend mention, game/দোকান -------
await check('F-04: a backend mention no longer vetoes a front-end signal', () => {
  assert.equal(isFrontendBuildPrompt('build a shop page with an API'), true);
  assert.equal(isFrontendBuildPrompt('make a store page that posts to my server'), true);
  assert.equal(isFrontendBuildPrompt('create a shop page with a contact form that calls my endpoint'), true);
  assert.equal(isFrontendBuildPrompt('build a website with an API'), true);
});
await check('S06 R3-F02: backend-only game/shop/দোকান prompts are not frontend builds', () => {
  assert.equal(isFrontendBuildPrompt('add a shop API endpoint'), false);
  assert.equal(isFrontendBuildPrompt('add a game API endpoint'), false);
  assert.equal(isFrontendBuildPrompt('দোকানে পণ্যের দাম API দিয়ে আনো'), false);
});
await check('S06 R3-F02: real frontend prompts still match (incl. Bengali)', () => {
  assert.equal(isFrontendBuildPrompt('add a shop page'), true);
  assert.equal(isFrontendBuildPrompt('দোকান বানাও'), true);
  assert.equal(isFrontendBuildPrompt('গেম বানাও'), true);
  assert.equal(isFrontendBuildPrompt('build a landing page'), true);
  assert.equal(isFrontendBuildPrompt('fix the login bug'), false);
});

// --- F-05: round-cap wording -------------------------------------------------
await check('F-05: cap wording is 16 base + up to 4 repair rounds (20 total)', () => {
  const src = orchestratorSrcReal;
  assert.ok(src.includes('up to 4 repair rounds'), 'comment must state the +4 repair extension');
  assert.ok(src.includes('20 total'), 'comment must state the 20-round total');
  assert.ok(!src.includes('capped at 16 — a'), 'old "capped at 16" wording must be gone');
});

// --- F-06: silent Gemini rounds are estimated --------------------------------
await check('F-06: Gemini loop tracks silent rounds and marks the aggregate estimated', () => {
  const src = orchestratorSrcReal;
  assert.ok(src.includes('geminiEstimatedRounds'), 'silent-round counter must exist');
  assert.ok(src.includes('geminiEstimatedPromptTokens'), 'silent-round prompt estimate must exist');
  assert.ok(src.includes('mixed:'), 'aggregate note must say mixed when some rounds were estimated');
  assert.ok(src.includes('geminiRoundsRun > 0'), 'aggregate step must run whenever any round ran');
});

// --- F-07: dirContainsSecret fails closed on unreadable dirs ----------------
await check('F-07: missing dir is clean, secret/budget/unreadable dirs refuse', async () => {
  const cleanDir = path.join(tmp, 'clean');
  const secretDir = path.join(tmp, 'secret');
  const bigDir = path.join(tmp, 'big');
  await fs.mkdir(cleanDir, { recursive: true });
  await fs.mkdir(secretDir, { recursive: true });
  await fs.mkdir(bigDir, { recursive: true });
  await fs.writeFile(path.join(secretDir, '.env'), 'K=1\n', 'utf-8');
  for (let i = 0; i < 10; i++) await fs.writeFile(path.join(bigDir, `f${String(i)}.txt`), 'clean\n', 'utf-8');
  assert.equal(await dirContainsSecret(path.join(tmp, 'does-not-exist')), false, 'ENOENT stays clean');
  assert.equal(await dirContainsSecret(cleanDir), false);
  assert.equal(await dirContainsSecret(secretDir), true);
  assert.equal(await dirContainsSecret(bigDir, 5), true, 'budget exhaustion stays fail-closed');
  // A readdir failure that is NOT ENOENT (ENOTDIR: a file in the path)
  // must also fail closed — the old code returned false for any error.
  const blocker = path.join(tmp, 'blocker.txt');
  await fs.writeFile(blocker, 'x', 'utf-8');
  assert.equal(await dirContainsSecret(path.join(blocker, 'sub')), true, 'non-ENOENT readdir error must read as secret');
});

// --- F-08: asset coverage past the cap + measured bytes ----------------------
await check('F-08: 20 images with no content-length are all checked and measured', async () => {
  const imgs = Array.from({ length: 20 }, (_, i) => `<img src="./i${String(i)}.png" alt="x" width="10" height="10" loading="lazy">`).join('');
  const prevFetch = globalThis.fetch;
  (globalThis as unknown as { fetch: typeof fetch }).fetch = (url: unknown, opts?: { method?: string }) => {
    const u = String(url);
    if (opts?.method === 'HEAD') return Promise.resolve(new Response(null, { status: 200 }));
    if (/\/i\d+\.png$/.test(u)) return Promise.resolve(new Response('x'.repeat(100), { status: 200, headers: { 'content-type': 'image/png' } }));
    return Promise.resolve(new Response(PAGE(imgs)));
  };
  try {
    const r = await checkPreviewPage('http://127.0.0.1:3000/projects/x/index.html', '/projects/x/index.html', true);
    assert.equal(r.assetsCheckedCount, 20, `all 20 assets must be checked, got ${String(r.assetsCheckedCount)}`);
    assert.equal(r.perfNumbers.assetBytes, 2000, `bytes must be measured (20x100), got ${String(r.perfNumbers.assetBytes)}`);
    assert.equal(r.assetsWithUnknownBytes?.length ?? 0, 0, 'GET-measured assets must not be unknown');
    assert.equal(r.brokenAssets.length, 0);
  } finally {
    (globalThis as unknown as { fetch: typeof fetch }).fetch = prevFetch;
  }
});
await check('F-08: assets past the GET cap are HEAD-checked (status, not silently passed)', async () => {
  const imgs = Array.from({ length: 35 }, (_, i) => `<img src="./i${String(i)}.png" alt="x" width="10" height="10" loading="lazy">`).join('');
  const prevFetch = globalThis.fetch;
  (globalThis as unknown as { fetch: typeof fetch }).fetch = (url: unknown, opts?: { method?: string }) => {
    const u = String(url);
    if (opts?.method === 'HEAD') return Promise.resolve(new Response(null, { status: 200 }));
    if (/\/i\d+\.png$/.test(u)) return Promise.resolve(new Response('x'.repeat(100), { status: 200, headers: { 'content-type': 'image/png' } }));
    return Promise.resolve(new Response(PAGE(imgs)));
  };
  try {
    const r = await checkPreviewPage('http://127.0.0.1:3000/projects/x/index.html', '/projects/x/index.html', true);
    assert.equal(r.assetsCheckedCount, 35, `all 35 assets must be checked, got ${String(r.assetsCheckedCount)}`);
    assert.equal(r.assetsWithUnknownBytes?.length, 5, 'the 5 HEAD-only assets must be reported as unknown-bytes');
    assert.equal(r.brokenAssets.length, 0);
  } finally {
    (globalThis as unknown as { fetch: typeof fetch }).fetch = prevFetch;
  }
});
await check('F-08: a broken 20th asset (past the old 15 cap) is caught', async () => {
  const imgs = Array.from({ length: 20 }, (_, i) => `<img src="./i${String(i)}.png" alt="x" width="10" height="10" loading="lazy">`).join('');
  const prevFetch = globalThis.fetch;
  (globalThis as unknown as { fetch: typeof fetch }).fetch = (url: unknown, opts?: { method?: string }) => {
    const u = String(url);
    if (opts?.method === 'HEAD') return Promise.resolve(new Response(null, { status: 200 }));
    if (u.endsWith('/i19.png')) return Promise.resolve(new Response('not found', { status: 404 }));
    if (/\/i\d+\.png$/.test(u)) return Promise.resolve(new Response('x'.repeat(100), { status: 200, headers: { 'content-type': 'image/png' } }));
    return Promise.resolve(new Response(PAGE(imgs)));
  };
  try {
    const r = await checkPreviewPage('http://127.0.0.1:3000/projects/x/index.html', '/projects/x/index.html', true);
    assert.equal(r.ok, false, 'broken 20th asset must fail the page');
    assert.ok(r.brokenAssets.some((b) => b.url.includes('i19.png')), `brokenAssets must include i19.png: ${JSON.stringify(r.brokenAssets)}`);
  } finally {
    (globalThis as unknown as { fetch: typeof fetch }).fetch = prevFetch;
  }
});

// --- F-09: generic 400 parameter rejections drop stream_options --------------
await check('F-09: generic parameter-rejection phrasing takes the include_usage retry', () => {
  const src = orchestratorSrcReal;
  assert.ok(src.includes('isGenericParamRejection'), 'generic-rejection detection must exist');
  assert.ok(src.includes('unknown parameter|invalid (parameter|option)|unsupported (parameter|option)'), 'generic phrasing must be matched');
  assert.ok(src.includes('/stream_options|include_usage/i.test(msg) || isGenericParamRejection'), 'either naming the field or generic phrasing must trigger the retry');
});

// --- F-10: voice-Live 401 sniffing needs HTTP-error phrasing -----------------
await check('F-10: only a real 401 status/response disables a key', () => {
  // Free-form mentions must NOT yield a status.
  assert.equal(classifyLiveError(new Error('after 401 attempts the request failed')).status, undefined);
  assert.equal(classifyLiveError(new Error('transcript mentions 401 in passing')).status, undefined);
  assert.equal(classifyLiveError(new Error('request id 429-xyz failed')).status, undefined);
  // Real HTTP-error phrasing still yields the status.
  assert.equal(classifyLiveError(new Error('request failed with status 401')).status, 401);
  assert.equal(classifyLiveError(new Error('HTTP 401 Unauthorized')).status, 401);
  assert.equal(classifyLiveError(new Error('401 Unauthorized')).status, 401);
  assert.equal(classifyLiveError(new Error('error 503')).status, 503);
  assert.equal(classifyLiveError(new Error('429 Too Many Requests')).status, 429);
  // Numeric props still win (a real status from the SDK).
  assert.equal(classifyLiveError({ status: 401, message: 'x' }).status, 401);
  assert.equal(classifyLiveError({ code: 429, message: 'x' }).status, 429);
});

// --- S06 R3-F03: stable RSS guids --------------------------------------------
await check('S06 R3-F03: shipped feed items carry a stable non-URL guid', () => {
  const guids = [...BLOG_RSS_XML.matchAll(/<guid isPermaLink="false">([^<]+)<\/guid>/g)].map((m) => m[1]);
  assert.equal(guids.length, SEED_POSTS.length, `one guid per seed post, got ${String(guids.length)}`);
  assert.equal(new Set(guids).size, guids.length, 'guids must be unique');
  for (const p of SEED_POSTS) assert.ok(guids.includes(p.slug), `missing guid for slug ${p.slug}`);
  assert.ok(!BLOG_RSS_XML.includes('<guid isPermaLink="true"'), 'no guid may claim to be a permalink URL');
});

console.log(`test-r3-verify: ${String(total - failures.length)}/${String(total)} checks passed`);
if (failures.length > 0) {
  for (const f of failures) console.log(`  FAIL: ${f}`);
  process.exit(1);
}
