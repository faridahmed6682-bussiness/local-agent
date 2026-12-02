// Front-end setup (user-approved 2026-12-02): the site writes AI-Studio-level
// flawless production-ready front-end code with the right tool per job.
//
// Run: npx tsx server/agent/__tests__/test-frontend-setup.ts
// Exit 0 on pass, non-zero on failure.
//
// No live APIs: global fetch is stubbed for the worker screenshot endpoint
// + the Gemini OpenAI-compatible endpoint the vision chain calls.
//
// Cases:
//   A. Planner/skill matching — a front-end prompt matches frontend-design;
//      its instructions carry the production checklist (360px, a11y,
//      loading/empty/error states, no placeholders); the system prompt makes
//      read_skill('frontend-design') mandatory for front-end builds and
//      carries the tool-selection rubric.
//   B. Placeholder scan — TODO / lorem ipsum / dummy data fail; a clean page,
//      a real input placeholder="..." attribute, and a "coming soon" page
//      do NOT fail (both exclusions are deliberate).
//   C. Visual QA mobile shot — when the worker honours the 360px viewport
//      the mobile pass runs (2 vision calls) and mobile issues fail the
//      check with a "Mobile 360px:" prefix; when the worker ignores the
//      viewport (returns a desktop-width shot) the mobile pass is skipped
//      and the desktop result stands (1 vision call, no false mobile claim).

import assert from 'node:assert';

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
delete process.env.BROWSER_WORKER_URL;
delete process.env.BROWSER_WORKER_KEY;

const { matchSkillsForPrompt, CODING_SKILLS_REGISTRY } = await import('../skillsRegistry.ts');
const { getNexusSystemInstruction } = await import('../websiteDeployer.ts');
const { scanForPlaceholderMarkers } = await import('../geminiService.ts');
const { runVisualQA } = await import('../apiOrchestrator.ts');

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

// Tiny 1x1 white JPEG (base64) — the vision call is stubbed, so the pixels
// do not matter; it only has to pass the size cap and be non-empty.
const FAKE_JPEG_B64 =
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AvwH/2Q==';

function urlOf(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function jsonBody(init?: RequestInit): Record<string, unknown> {
  try {
    return typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function collectEvents(): { events: Array<Record<string, unknown>>; sendEvent: (data: unknown) => void } {
  const events: Array<Record<string, unknown>> = [];
  return {
    events,
    sendEvent: (e: unknown): void => {
      events.push(e as Record<string, unknown>);
    },
  };
}

// Stub fetch: the worker screenshot endpoint (viewport-aware) + the Gemini
// OpenAI-compatible endpoint the embedded router calls for the vision chain.
// Anything else is an error — the test must not touch the real network.
function makeFetchStub(opts: { honorViewport: boolean; visionReplies: string[]; visionCalls: { n: number } }): (input: string | URL | Request, init?: RequestInit) => Promise<Response> {
  return (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = urlOf(input);
    if (url.startsWith('https://worker.test/api/screenshot')) {
      const body = jsonBody(init);
      const viewport = body.viewport as { width?: number } | undefined;
      if (viewport?.width === 360) {
        // Mobile request: an honouring worker returns a 360px shot, an
        // older worker ignores the viewport and returns its desktop shot.
        const width = opts.honorViewport ? 360 : 800;
        return Promise.resolve(new Response(JSON.stringify({ jpegBase64: FAKE_JPEG_B64, width, height: 800 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }));
      }
      return Promise.resolve(new Response(JSON.stringify({ jpegBase64: FAKE_JPEG_B64, width: 1280, height: 800 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }));
    }
    if (url.startsWith('https://generativelanguage.googleapis.com/v1beta/openai/')) {
      if (url.includes('/models')) {
        return Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      opts.visionCalls.n += 1;
      const text = opts.visionReplies[opts.visionCalls.n - 1] ?? 'PASS';
      return Promise.resolve(new Response(JSON.stringify({
        choices: [{ message: { content: text }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1100, completion_tokens: 25, total_tokens: 1125 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }
    return Promise.reject(new Error('Unexpected fetch: ' + url));
  };
}

// --- A. Planner / skill matching ------------------------------------------
console.log('skill matching + mandatory front-end rule:');
await check('landing-page prompt matches frontend-design', () => {
  const names = matchSkillsForPrompt('build me a landing page website').map((s) => s.name);
  assert.ok(names.includes('frontend-design'), `frontend-design not matched: ${names.join(', ')}`);
});
await check('dashboard UI prompt matches frontend-design', () => {
  const names = matchSkillsForPrompt('build a dashboard UI for my shop').map((s) => s.name);
  assert.ok(names.includes('frontend-design'), `frontend-design not matched: ${names.join(', ')}`);
});
await check('frontend-design instructions carry the production checklist', () => {
  const skill = CODING_SKILLS_REGISTRY.find((s) => s.name === 'frontend-design');
  assert.ok(skill, 'frontend-design missing from the registry');
  const text = skill.instructions;
  assert.ok(text.includes('360px'), 'no 360px rule in frontend-design');
  assert.ok(/loading/i.test(text), 'no loading-state rule in frontend-design');
  assert.ok(/lorem ipsum/i.test(text), 'no no-placeholder rule in frontend-design');
  assert.ok(text.includes('frontend-developer'), 'no pointer to frontend-developer in frontend-design');
});
await check('system prompt makes frontend-design mandatory + carries the rubric', () => {
  const prompt = getNexusSystemInstruction('general');
  assert.ok(prompt.includes("read_skill('frontend-design')"), 'system prompt does not mandate frontend-design');
  assert.ok(prompt.includes('TOOL-SELECTION RUBRIC'), 'system prompt has no tool-selection rubric');
  assert.ok(prompt.includes('FRONT-END ONLY'), 'system prompt does not state the front-end-only backend rule');
});

// --- B. Placeholder scan ----------------------------------------------------
console.log('placeholder scan:');
await check('clean page passes', () => {
  assert.deepEqual(scanForPlaceholderMarkers('<!doctype html><html><body><h1>Real shop</h1><p>Fresh bread daily.</p></body></html>'), []);
});
await check('TODO comment does NOT fail (M35: comments stripped before scanning)', () => {
  assert.deepEqual(scanForPlaceholderMarkers('<!-- TODO: add pricing here -->'), []);
});
await check('visible TODO still fails', () => {
  assert.ok(scanForPlaceholderMarkers('<p>TODO: add pricing here</p>').includes('TODO'));
});
await check('lorem ipsum fails', () => {
  assert.ok(scanForPlaceholderMarkers('<p>Lorem ipsum dolor sit amet.</p>').includes('lorem ipsum'));
});
await check('dummy data fails', () => {
  assert.ok(scanForPlaceholderMarkers('<p>Dummy data for testing.</p>').includes('dummy data'));
});
await check('real input placeholder attribute does NOT fail', () => {
  assert.deepEqual(scanForPlaceholderMarkers('<input placeholder="Search products...">'), []);
});
await check('"coming soon" page does NOT fail (deliberate exclusion)', () => {
  assert.deepEqual(scanForPlaceholderMarkers('<h1>Coming soon</h1><p>We open next month.</p>'), []);
});

// --- C. Visual QA mobile shot ----------------------------------------------
console.log('visual QA mobile 360px shot:');
process.env.BROWSER_WORKER_URL = 'https://worker.test';
process.env.BROWSER_WORKER_KEY = 'fake-key-for-proof-only';

await check('worker honours viewport + both PASS -> 2 vision calls, passed', async () => {
  const calls = { n: 0 };
  globalThis.fetch = makeFetchStub({ honorViewport: true, visionReplies: ['PASS', 'PASS'], visionCalls: calls });
  const { events, sendEvent } = collectEvents();
  const r = await runVisualQA('/projects/proof/index.html', sendEvent, { sessionId: 'proof', origin: 'https://site.test' });
  assert.deepEqual(r, { ran: true, passed: true, brief: '', skippedReasons: [] });
  assert.equal(calls.n, 2, `expected 2 vision calls (desktop + mobile), got ${String(calls.n)}`);
  assert.equal(events.length, 0);
});
await check('worker ignores viewport -> mobile skipped, desktop result stands, 1 vision call', async () => {
  const calls = { n: 0 };
  globalThis.fetch = makeFetchStub({ honorViewport: false, visionReplies: ['PASS', 'PASS'], visionCalls: calls });
  const { events, sendEvent } = collectEvents();
  const r = await runVisualQA('/projects/proof/index.html', sendEvent, { sessionId: 'proof', origin: 'https://site.test' });
  // M41: the mobile skip is recorded in skippedReasons, not dropped.
  assert.deepEqual(r, { ran: true, passed: true, brief: '', skippedReasons: ['mobile 360px screenshot unavailable'] });
  assert.equal(calls.n, 1, `expected 1 vision call (desktop only), got ${String(calls.n)}`);
  assert.equal(events.length, 0);
});
await check('desktop PASS + mobile ISSUES -> failed with Mobile 360px prefix', async () => {
  const calls = { n: 0 };
  globalThis.fetch = makeFetchStub({ honorViewport: true, visionReplies: ['PASS', 'ISSUES:\n- nav overflows on the right at 360px'], visionCalls: calls });
  const { events, sendEvent } = collectEvents();
  const r = await runVisualQA('/projects/proof/index.html', sendEvent, { sessionId: 'proof', origin: 'https://site.test' });
  assert.equal(r.ran, true);
  assert.equal(r.passed, false);
  assert.ok(r.brief.includes('Mobile 360px:'), `brief missing Mobile 360px prefix: ${r.brief}`);
  assert.ok(r.brief.includes('nav overflows on the right'), `brief missing mobile finding: ${r.brief}`);
  assert.equal(calls.n, 2);
  assert.ok(events.some((e) => e.type === 'action' && typeof e.action === 'string' && e.action.includes('Visual QA found issues')));
});
await check('desktop ISSUES + mobile PASS -> failed with desktop finding only', async () => {
  const calls = { n: 0 };
  globalThis.fetch = makeFetchStub({ honorViewport: true, visionReplies: ['ISSUES:\n- hero heading overlaps the nav button', 'PASS'], visionCalls: calls });
  const { events, sendEvent } = collectEvents();
  const r = await runVisualQA('/projects/proof/index.html', sendEvent, { sessionId: 'proof', origin: 'https://site.test' });
  assert.equal(r.ran, true);
  assert.equal(r.passed, false);
  assert.ok(r.brief.includes('hero heading overlaps the nav button'), `brief missing desktop finding: ${r.brief}`);
  assert.ok(!r.brief.includes('Mobile 360px:'), `brief must not carry a mobile prefix: ${r.brief}`);
  assert.equal(calls.n, 2);
  assert.ok(events.some((e) => e.type === 'action' && typeof e.action === 'string' && e.action.includes('Visual QA found issues')));
});

if (failures.length > 0) {
  console.error(`frontend-setup: ${String(failures.length)} of ${String(checks)} checks failed:\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
console.log(`frontend-setup: all ${String(checks)} checks passed`);
