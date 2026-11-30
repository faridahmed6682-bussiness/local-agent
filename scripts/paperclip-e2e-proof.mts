// Paperclip E2E proof — stubs ONLY, no real API keys, no network to providers.
// Run: npx tsx scripts/paperclip-e2e-proof.mts
// Proves:
//  (a) A chat turn that runs a parallel build records per-agent usage
//      (planner / parallel-coder / coder) with provider-reported tokens,
//      persisted to data/agent-usage.json and served by GET /api/agent-usage.
//  (b) A finished background job's record carries filesChanged +
//      tokenUsage (by agent) + a computable duration, via the real pump().
//  (c) The Dashboard renders the per-agent Usage section and the clickable
//      job detail at 360px in a real headless Chromium (CDP), with no
//      horizontal overflow.
//
// How it works: the real server (server.ts) is imported in-process on
// PORT 3456 with a known test-only auth token; global fetch is stubbed so
// every provider call (Gemini SDK stream, router chat/completions, model
// catalogs) returns canned content + canned usage, while localhost traffic
// (our own HTTP calls + CDP) passes through to the real fetch.
import assert from 'node:assert';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, writeFile, mkdir, symlink, access } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKTREE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST_TOKEN = 'e2e-paperclip-test-token'; // test-only, fake — never a real secret
const PORT = 3456;
const BASE = `http://localhost:${PORT}`;

// --- Fake keys (obviously not real) ---------------------------------------
process.env.GEMINI_API_KEYS = 'AIzaFAKEGEMINIONE,AIzaFAKEGEMINITWO,AIzaFAKEGEMINITHREE';
process.env.GROQ_API_KEYS = 'gsk_FAKEGROQONE,gsk_FAKEGROQTWO';
process.env.OPENROUTER_API_KEYS = 'sk-or-v1-FAKEORONE,sk-or-v1-FAKEORTWO';
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;
process.env.SERVER_AUTH_TOKEN = TEST_TOKEN;
process.env.PORT = String(PORT);
process.env.NODE_ENV = 'production';

// --- Temp workspace (the server resolves data/ + projects/ from cwd) -------
const tmp = await mkdtemp(path.join(tmpdir(), 'paperclip-e2e-'));
process.chdir(tmp);
await symlink(path.join(WORKTREE, 'dist'), path.join(tmp, 'dist'), 'dir');
console.log(`[e2e] temp workspace: ${tmp}`);

// --- Canned model content ---------------------------------------------------
const PLAN_TEXT = [
  'ARCHITECTURE: A three-page shop. Shared design: indigo theme, system font.',
  'FILE OPERATIONS: create projects/index.html, projects/shop.html, projects/styles.css, projects/app.js.',
  'PARTS:',
  '1. Structure — files: projects/index.html, projects/shop.html',
  '2. Styling — files: projects/styles.css',
  '3. Logic — files: projects/app.js',
].join('\n');

const CODER_TEXT = [
  '--- FILE: projects/index.html ---',
  '<!DOCTYPE html><html><head><title>Shop</title></head><body><h1>MARKER-index</h1></body></html>',
  '--- END FILE ---',
  '--- FILE: projects/shop.html ---',
  '<!DOCTYPE html><html><head><title>Shop page</title></head><body><h1>MARKER-shop</h1></body></html>',
  '--- END FILE ---',
  '--- FILE: projects/styles.css ---',
  '/* MARKER-styles */ body { font-family: system-ui; }',
  '--- END FILE ---',
  '--- FILE: projects/app.js ---',
  '// MARKER-app\nconsole.log("shop");',
  '--- END FILE ---',
].join('\n');

// --- Global fetch stub (installed BEFORE importing the server) --------------
const realFetch = globalThis.fetch;
let streamCalls = 0;
const fetchLog: string[] = [];

globalThis.fetch = (async (input: any, init?: any) => {
  const url = String(input);
  fetchLog.push(url);
  // Localhost (our own HTTP calls + CDP) passes through to the real fetch.
  if (url.startsWith('http://localhost:') || url.startsWith('http://127.0.0.1:')) {
    return realFetch(input, init);
  }
  // Model catalogs.
  if (url.startsWith('https://generativelanguage.googleapis.com/v1beta/models?key=')) {
    return new Response(JSON.stringify({ models: [
      { name: 'models/gemini-4-hydrogen', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.1-flash-lite', supportedGenerationMethods: ['generateContent'] },
    ] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (url === 'https://openrouter.ai/api/v1/models') {
    return new Response(JSON.stringify({ data: [{ id: 'google/gemma-4-31b-it:free', context_length: 100000 }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (url.includes('api.groq.com') && url.includes('/models')) {
    return new Response(JSON.stringify({ data: [{ id: 'llama-3.3-70b-versatile' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  // Gemini SDK streaming (main agent loop): odd calls -> omo_coordinate,
  // even calls -> final summary text. Usage is provider-reported per round.
  if (url.includes('streamGenerateContent')) {
    streamCalls++;
    const isFirst = streamCalls % 2 === 1;
    const chunk = isFirst
      ? { candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'omo_coordinate', args: { task: 'Build a three-page shop with a home page, a shop page, styles and app logic' } } }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 150, totalTokenCount: 1350 } }
      : { candidates: [{ content: { role: 'model', parts: [{ text: 'Built your three-page shop — home, shop, styles and app logic are live in the preview.' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 2400, candidatesTokenCount: 220, totalTokenCount: 2620 } };
    return new Response(`data: ${JSON.stringify(chunk)}\n\n`, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  }
  // Gemini SDK non-streaming (sub-calls).
  if (url.includes(':generateContent')) {
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }], usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10, totalTokenCount: 60 } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  // OpenAI-compatible chat completions (router: planner, coders, reviewer).
  if (url.includes('/chat/completions')) {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    const sys = String(msgs.find((m: any) => m.role === 'system')?.content || '');
    let content: string;
    let usage: any;
    if (sys.includes('Planner Sub-Agent')) {
      content = PLAN_TEXT; usage = { prompt_tokens: 900, completion_tokens: 260, total_tokens: 1160 };
    } else if (sys.includes('background Coder worker')) {
      content = CODER_TEXT; usage = { prompt_tokens: 1100, completion_tokens: 700, total_tokens: 1800 };
    } else if (sys.includes('senior code reviewer')) {
      content = 'APPROVED'; usage = { prompt_tokens: 1500, completion_tokens: 10, total_tokens: 1510 };
    } else {
      content = 'ok'; usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
    }
    return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }], usage }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  throw new Error('Unexpected fetch (stub has no canned response): ' + url);
}) as any;

// --- Start the real server in-process ---------------------------------------
await import('../server.ts');
const authHeaders = { Authorization: `Bearer ${TEST_TOKEN}`, 'Content-Type': 'application/json' };

async function waitForHealth(): Promise<void> {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await realFetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('server did not become healthy within 60s');
}
await waitForHealth();
console.log('[e2e] server healthy on', BASE);
const pair = await realFetch(`${BASE}/api/auth/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: TEST_TOKEN }) });
assert.ok(pair.ok, `pairing with the test token must succeed, got ${pair.status}`);
console.log('[e2e] paired with test token');

// --- Helpers ------------------------------------------------------------------
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** POST a chat turn over real HTTP SSE; drains the stream to the end. */
async function postChat(sessionId: string, text: string): Promise<{ events: any[] }> {
  const res = await realFetch(`${BASE}/api/gemini/chat`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ messages: [{ role: 'user', parts: [{ text }] }], mode: 'coding', sessionId }),
  });
  assert.ok(res.ok, `chat POST must be 200, got ${res.status}`);
  const events: any[] = [];
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const raw = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      for (const line of raw.split('\n')) {
        if (line.startsWith('data: ')) {
          try { events.push(JSON.parse(line.slice(6))); } catch { /* ignore */ }
        }
      }
    }
  }
  try { await reader.cancel(); } catch { /* ignore */ }
  return { events };
}

// --- (a) Chat turn that runs a parallel build ---------------------------------
console.log('[e2e] (a) driving a chat turn (parallel build) ...');
const turn1 = await postChat(
  'e2e-paperclip-turn',
  'Build a three-page shop with a home page, a shop page, styles and app logic',
);
const turnErr = turn1.events.find((e) => e.type === 'error');
assert.ok(!turnErr, `turn must not error, got: ${JSON.stringify(turnErr)}`);
assert.ok(turn1.events.some((e) => e.type === 'done'), 'turn must emit a done event');
const usageSummaryEv = turn1.events.find((e) => e.type === 'usage_summary');
assert.ok(usageSummaryEv, 'turn must emit a usage_summary event');
console.log(`[e2e] (a) turn events: ${turn1.events.length} (done + usage_summary present)`);

// The parallel coders must have written all four files with their markers.
for (const f of ['projects/index.html', 'projects/shop.html', 'projects/styles.css', 'projects/app.js']) {
  const c = await readFile(path.join(tmp, f), 'utf-8');
  assert.ok(c.includes('MARKER-'), `${f} must contain the coder marker`);
}
console.log('[e2e] (a) parallel coders wrote all 4 files with markers');

// Per-agent usage via the real API route.
const usageRes = await realFetch(`${BASE}/api/agent-usage`, { headers: authHeaders });
assert.ok(usageRes.ok, `/api/agent-usage must be 200, got ${usageRes.status}`);
const usage = await usageRes.json();
assert.ok(usage.turnCount >= 1, `expected >=1 persisted turn, got ${usage.turnCount}`);
const turn = usage.turns.find((t: any) => t.sessionId === 'e2e-paperclip-turn');
assert.ok(turn, 'the turn must be persisted with its session id');
const stepAgents = new Set(turn.steps.map((s: any) => s.agent));
for (const a of ['planner', 'parallel-coder', 'coder']) {
  assert.ok(stepAgents.has(a), `turn steps must include agent ${a}, got [${[...stepAgents].join(', ')}]`);
}
const pcSteps = turn.steps.filter((s: any) => s.agent === 'parallel-coder');
assert.ok(pcSteps.length >= 2, `expected >=2 parallel-coder steps (one per part), got ${pcSteps.length}`);
assert.ok(pcSteps.every((s: any) => s.estimated === false), 'parallel-coder steps must be provider-reported (estimated=false)');
assert.ok(pcSteps.every((s: any) => (s.note || '').startsWith('parallel coder')), 'parallel-coder steps must name the part in the note');
// Exact provider-reported totals: planner 900/260 + 3 coders x (1100/700)
// + coder aggregate (last usageMetadata wins: 2400/220).
assert.strictEqual(turn.promptTokens, 900 + 3 * 1100 + 2400, `turn prompt tokens must be the exact stubbed sum, got ${turn.promptTokens}`);
assert.strictEqual(turn.completionTokens, 260 + 3 * 700 + 220, `turn completion tokens must be the exact stubbed sum, got ${turn.completionTokens}`);
assert.strictEqual(usage.byAgent['parallel-coder'].tokens, 3 * 1800, `byAgent parallel-coder tokens must be 5400, got ${usage.byAgent['parallel-coder'].tokens}`);
assert.ok(usage.byAgent.planner.tokens > 0, 'byAgent planner must have tokens');
assert.ok(usage.byAgent.coder.tokens > 0, 'byAgent coder must have tokens');
assert.strictEqual(usage.byAgent.tester.tokens, 0, 'tester must be 0 tokens (no model calls by design)');
assert.strictEqual(usage.costUsd, 0, 'cost must stay $0.00 (free tiers only)');
console.log(`[e2e] (a) per-agent usage OK: planner ${usage.byAgent.planner.tokens} tok, parallel-coder ${usage.byAgent['parallel-coder'].tokens} tok, coder ${usage.byAgent.coder.tokens} tok, tester 0, cost $0.00`);

// Persisted on disk too (the Dashboard reads this file via the API).
let diskTurn: any = null;
for (let i = 0; i < 20; i++) {
  try {
    const raw = await readFile(path.join(tmp, 'data', 'agent-usage.json'), 'utf-8');
    const parsed = JSON.parse(raw);
    const turns = Array.isArray(parsed) ? parsed : parsed.turns || [];
    diskTurn = turns.find((t: any) => t.sessionId === 'e2e-paperclip-turn');
    if (diskTurn) break;
  } catch { /* not written yet */ }
  await sleep(500);
}
assert.ok(diskTurn, 'data/agent-usage.json must contain the turn on disk');
console.log('[e2e] (a) turn persisted to data/agent-usage.json');

// --- (b) Background job via the real pump() -----------------------------------
console.log('[e2e] (b) queueing a background job ...');
const jobRes = await realFetch(`${BASE}/api/jobs`, {
  method: 'POST',
  headers: authHeaders,
  body: JSON.stringify({ prompt: 'Build a three-page bakery website with home, menu, styles and cart logic', sessionId: 'e2e-paperclip-job' }),
});
assert.ok(jobRes.status === 202, `POST /api/jobs must be 202, got ${jobRes.status}`);
const createdJob: any = await jobRes.json();
assert.ok(createdJob.id, 'created job must have an id');

let job: any = null;
for (let i = 0; i < 150; i++) {
  const r = await realFetch(`${BASE}/api/jobs/${createdJob.id}`, { headers: authHeaders });
  assert.ok(r.ok, `GET /api/jobs/:id must be 200, got ${r.status}`);
  job = await r.json();
  if (job.status === 'done' || job.status === 'failed') break;
  await sleep(1000);
}
assert.ok(job, 'job must be readable');
assert.strictEqual(job.status, 'done', `job must finish done, got ${job.status}: ${job.error || ''}`);
assert.ok(job.startedAt && job.finishedAt && job.finishedAt > job.startedAt, 'job duration (finishedAt-startedAt) must be positive');
assert.deepStrictEqual(
  [...(job.filesChanged || [])].sort(),
  ['projects/app.js', 'projects/index.html', 'projects/shop.html', 'projects/styles.css'],
  `job filesChanged must be the 4 coder files, got ${JSON.stringify(job.filesChanged)}`,
);
assert.ok(job.tokenUsage && job.tokenUsage.promptTokens > 0 && job.tokenUsage.completionTokens > 0, 'job tokenUsage must have real totals');
for (const a of ['planner', 'parallel-coder', 'coder']) {
  const t = job.tokenUsage.byAgent?.[a];
  assert.ok(t && t.promptTokens + t.completionTokens > 0, `job tokenUsage.byAgent.${a} must have tokens, got ${JSON.stringify(t)}`);
}
assert.ok(job.summary && job.summary.length > 0, 'job must have a summary');
assert.ok(job.previewUrl, 'job must have a previewUrl');
console.log(`[e2e] (b) job done in ${job.finishedAt - job.startedAt}ms: ${job.filesChanged.length} files, ${job.tokenUsage.promptTokens + job.tokenUsage.completionTokens} tok (planner/coder/parallel-coder present)`);

// --- (c) Dashboard at 360px in a real headless Chromium (CDP) ----------------
console.log('[e2e] (c) launching headless Chromium for the 360px Dashboard check ...');
const chromeCandidates = [
  path.join(homedir(), '.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell'),
  '/opt/meta-chromium/chrome',
];
let chromeBin = '';
for (const c of chromeCandidates) {
  try { await access(c); chromeBin = c; break; } catch { /* try next */ }
}
assert.ok(chromeBin, 'no headless chromium binary found (checked playwright cache + /opt/meta-chromium)');
console.log(`[e2e] (c) chromium: ${chromeBin}`);

const CDP_PORT = 9223;
const userDataDir = path.join(tmp, 'chrome-profile');
await mkdir(userDataDir, { recursive: true });
const browser: ChildProcess = spawn(chromeBin, [
  `--remote-debugging-port=${CDP_PORT}`,
  `--user-data-dir=${userDataDir}`,
  '--window-size=360,800',
  '--no-sandbox',
  '--disable-gpu',
  'about:blank',
], { stdio: 'ignore' });

try {
  // Wait for the DevTools endpoint and a page target.
  let targets: any[] = [];
  for (let i = 0; i < 30; i++) {
    try {
      const r = await realFetch(`http://localhost:${CDP_PORT}/json/list`);
      targets = await r.json();
      if (targets.some((t: any) => t.type === 'page')) break;
    } catch { /* not up yet */ }
    await sleep(500);
  }
  const pageTarget = targets.find((t: any) => t.type === 'page');
  assert.ok(pageTarget, 'CDP must expose a page target');

  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => { resolve(); };
    ws.onerror = () => { reject(new Error('CDP websocket failed to open')); };
  });
  let msgId = 0;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>();
  ws.onmessage = (ev: any) => {
    let msg: any;
    try { msg = JSON.parse(String(ev.data)); } catch { return; }
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id)!;
      pending.delete(msg.id);
      p.resolve(msg);
    }
  };
  const send = (method: string, params: any = {}): Promise<any> => new Promise((resolve, reject) => {
    const id = ++msgId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => {
      if (pending.has(id)) { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }
    }, 30000);
  });
  const evalJs = async (expr: string): Promise<any> => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result?.exceptionDetails) {
      throw new Error(`page JS error: ${JSON.stringify(r.result.exceptionDetails).slice(0, 500)}`);
    }
    return r.result?.result?.value;
  };
  const waitFor = async (expr: string, label: string, timeoutMs = 30000): Promise<any> => {
    const deadline = Date.now() + timeoutMs;
    let last: any = null;
    while (Date.now() < deadline) {
      last = await evalJs(expr).catch(() => null);
      if (last) return last;
      await sleep(500);
    }
    throw new Error(`timeout waiting for ${label}; last=${JSON.stringify(last)}`);
  };

  await send('Page.enable');
  await send('Runtime.enable');
  // Capture page JS errors / console errors for diagnosis.
  const pageErrors: string[] = [];
  ws.addEventListener('message', (ev: any) => {
    let msg: any;
    try { msg = JSON.parse(String(ev.data)); } catch { return; }
    if (msg.method === 'Runtime.exceptionThrown') {
      pageErrors.push('exception: ' + JSON.stringify(msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || msg.params).slice(0, 400));
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
      pageErrors.push('console.error: ' + JSON.stringify(msg.params?.args?.map((a: any) => a.value ?? a.description ?? '').join(' ')).slice(0, 400));
    }
  });
  await send('Emulation.setDeviceMetricsOverride', { width: 360, height: 800, deviceScaleFactor: 2, mobile: true });
  await send('Page.navigate', { url: `${BASE}/` });
  // First load shows the lock screen (no token in this fresh browser
  // profile yet) — wait for the page to settle, then pair via localStorage.
  await waitFor(`document.readyState === 'complete' ? 'loaded' : null`, 'first page load');
  await sleep(1500);
  const firstPaint = await evalJs(`({ title: document.title, text: document.body.innerText.slice(0, 160), hasDashBtn: !!document.querySelector('[title^="Dashboard"]') })`);
  console.log(`[e2e] (c) first load: title=${JSON.stringify(firstPaint.title)} hasDashBtn=${firstPaint.hasDashBtn} text=${JSON.stringify(firstPaint.text)}`);
  // Pair this browser tab (localStorage token; the cookie was set by /pair
  // for fetch, but the lock UI hides only when the token is in localStorage).
  await evalJs(`localStorage.setItem('nexus_server_token', ${JSON.stringify(TEST_TOKEN)}); 'ok'`);
  await send('Page.navigate', { url: `${BASE}/` });
  // Diagnose the reload instead of failing blind: log state while waiting.
  const mountDeadline = Date.now() + 30000;
  let mounted: any = null;
  while (Date.now() < mountDeadline) {
    mounted = await evalJs(`document.querySelector('[title^="Dashboard"]') ? 'mounted' : null`).catch(() => null);
    if (mounted) break;
    await sleep(2000);
    const st = await evalJs(`({ rs: document.readyState, title: document.title, text: document.body.innerText.slice(0, 200), btns: document.querySelectorAll('button').length })`).catch(() => null);
    console.log(`[e2e] (c) waiting for mount: ${JSON.stringify(st)} errors=${JSON.stringify(pageErrors.slice(-2))}`);
  }
  assert.ok(mounted, `app must mount after auth (Dashboard button visible); page errors: ${JSON.stringify(pageErrors)}`);
  // Control: does el.click() reach React handlers at all in this shell?
  // (The mode badge opens its menu via React onClick; a real mouse event
  // did it earlier, so compare the two dispatch methods on the same button.)
  await evalJs(`document.querySelector('[title="Switch Mode"]').click(); 'ok'`);
  await sleep(800);
  const menuViaElClick = await evalJs(`document.body.innerText.includes('SELECT AGENT MODE') ? 'menu-open' : 'menu-closed'`);
  console.log(`[e2e] (c) control — Switch Mode via el.click(): ${menuViaElClick}`);
  if (menuViaElClick === 'menu-open') {
    // Close it via the backdrop's own el.click() (same dispatch method).
    await evalJs(`document.querySelector('[aria-label="Close mode menu"]')?.click(); 'ok'`);
    await sleep(500);
  }
  await evalJs(`document.querySelector('[title^="Dashboard"]').click(); 'ok'`);
  await sleep(1000);
  const rightAfter = await evalJs(`({ hasDashH3: [...document.querySelectorAll('h3')].some(h => h.textContent === 'Dashboard'), hasUsageBtn: [...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Usage') })`);
  console.log(`[e2e] (c) right after click: ${JSON.stringify(rightAfter)}`);
  await waitFor(`[...document.querySelectorAll('h3')].some(h => h.textContent === 'Dashboard') ? 'dashboard-open' : null`, 'dashboard modal');

  // Usage tab: per-agent section.
  await evalJs(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Usage').click(); 'ok'`);
  await sleep(2000);
  const usageText: string = await evalJs(`document.body.innerText`);
  for (const s of ['Per-agent tokens', 'planner', 'parallel-coder', 'coder', 'Per-turn history']) {
    assert.ok(usageText.includes(s), `Usage tab must show ${JSON.stringify(s)}`);
  }
  console.log('[e2e] (c) Usage tab shows Per-agent tokens + planner/parallel-coder/coder + per-turn history');

  // Jobs tab: list, then click the finished job -> detail view.
  await evalJs(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Jobs').click(); 'ok'`);
  await sleep(2000);
  const jobsText: string = await evalJs(`document.body.innerText`);
  assert.ok(jobsText.includes('Build a three-page bakery'), 'Jobs tab must list the finished job');
  await evalJs(`[...document.querySelectorAll('[role="button"]')].find(el => el.textContent.includes('Build a three-page bakery')).click(); 'ok'`);
  await sleep(1000);
  const detailText: string = await evalJs(`document.body.innerText`);
  for (const s of ['Timeline', 'Queued', 'Started', 'Finished', 'Duration', 'Files changed (4)', 'projects/index.html', 'Tokens by agent', 'Total', 'Open chat', 'Open project']) {
    assert.ok(detailText.includes(s), `Job detail must show ${JSON.stringify(s)}`);
  }
  console.log('[e2e] (c) Job detail shows timeline, duration, 4 files, tokens by agent, Open chat/project');

  // 360px: no horizontal overflow.
  const overflow = await evalJs(`({ sw: document.documentElement.scrollWidth, iw: window.innerWidth })`);
  assert.ok(overflow.sw <= overflow.iw, `no horizontal overflow at 360px (scrollWidth ${overflow.sw} > innerWidth ${overflow.iw})`);
  console.log(`[e2e] (c) no horizontal overflow at 360px (scrollWidth=${overflow.sw}, innerWidth=${overflow.iw})`);

  // Screenshots for the record.
  await mkdir('/tmp/paperclip-e2e', { recursive: true });
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  await writeFile('/tmp/paperclip-e2e/dashboard-jobs-detail-360.png', Buffer.from(shot.result.data, 'base64'));
  console.log('[e2e] (c) screenshot: /tmp/paperclip-e2e/dashboard-jobs-detail-360.png');
  ws.close();
} finally {
  browser.kill();
}

console.log('\npaperclip-e2e-proof: ALL PASSED');
console.log(`  (a) turn usage: planner/coder/parallel-coder recorded, exact stubbed totals, tester 0, $0.00`);
console.log(`  (b) job ${createdJob.id}: done, files + tokens by agent, duration ${job.finishedAt - job.startedAt}ms`);
console.log('  (c) Dashboard at 360px: per-agent Usage + job detail render, no horizontal overflow');
console.log(`  temp workspace kept at: ${tmp}`);
process.exit(0);
