// Shared web search (server/agent/webSearch.ts) + time-sensitive intent routing.
//
// Run: npx tsx server/agent/__tests__/test-web-search.ts
// Exit 0 on pass, non-zero on failure.
//
// No live network needed: global fetch is stubbed for the worker search
// endpoint, SearXNG, DuckDuckGo instant answers and Wikipedia OpenSearch.
// Env is set before the import (same pattern as test-render-auto-deploy.ts).
//
// Cases: worker leg wins (multi-provider chain); worker unconfigured ->
// SearXNG leg; worker slow (race cap) -> SearXNG; irrelevant worker /
// SearXNG results are dropped (relevance filter) and the next leg runs;
// worker + SearXNG empty -> DuckDuckGo abstract; DDG empty -> Wikipedia;
// all empty -> provider 'none' with no invented answer; formatSearchResults
// carries a Sources footer; intent gate routes time-sensitive questions
// (gold price today, news) to the agent loop (task) while explanations and
// greetings stay casual.

import assert from 'node:assert';

process.env.BROWSER_WORKER_URL = 'http://worker.test';
process.env.BROWSER_WORKER_KEY = 'test-worker-key';
process.env.BROWSER_WORKER_URL2 = '';
process.env.SEARXNG_URL = 'https://searxng.test';

const { searchWeb, formatSearchResults, clearSearchCacheForTests } = await import('../webSearch.ts');
const { classifyIntentLocal } = await import('../intentGate.ts');

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  // A20 M53: searchWeb caches identical queries for 60 s — each case
  // below reuses the same query under a different stub mode, so the
  // cache must be cleared or every case after the first would replay
  // the first outcome.
  clearSearchCacheForTests();
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// Stub mode, switched per case.
let mode = 'worker-ok';

const realFetch = globalThis.fetch;
globalThis.fetch = (input: unknown): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  // Worker search endpoint (browserWorker workerFetch: POST /api/search).
  if (url.startsWith('http://worker.test/api/search')) {
    if (mode === 'worker-junk') {
      return Promise.resolve(jsonResponse(200, {
        provider: 'tavily',
        results: [
          { title: 'NBA News Today', url: 'https://example.com/nba', snippet: 'Basketball news.' },
        ],
      }));
    }
    if (mode === 'worker-ok') {
      return Promise.resolve(jsonResponse(200, {
        provider: 'tavily',
        results: [
          { title: 'Gold Price Today', url: 'https://example.com/gold', snippet: 'Gold is $3,500 per ounce today.' },
          { title: 'Live Gold Rates', url: 'https://example.com/rates', snippet: 'Live rates updated hourly.' },
        ],
      }));
    }
    if (mode === 'worker-slow') {
      // Hangs past the race cap, then fails — the race must move on.
      return new Promise((_resolve, reject) => {
        setTimeout(() => { reject(new Error('worker too slow')); }, 200);
      });
    }
    // 'worker-empty' / 'worker-throw': no results, or an HTTP error.
    if (mode === 'worker-throw') return Promise.resolve(jsonResponse(500, { error: 'worker down' }));
    return Promise.resolve(jsonResponse(200, { provider: 'tavily', results: [] }));
  }
  // SearXNG JSON API. Empty for every mode at or below the DDG/Wikipedia
  // cases, so each fallback case actually reaches its intended leg.
  if (url.startsWith('https://searxng.test/search')) {
    if (mode === 'searxng-junk') {
      return Promise.resolve(jsonResponse(200, {
        query: 'x',
        results: [
          { title: 'NBA News Today', url: 'https://example.com/nba', content: 'Basketball news.' },
        ],
      }));
    }
    if (mode === 'searxng-empty' || mode === 'ddg-empty' || mode === 'wiki-empty' || mode === 'wiki-token') return Promise.resolve(jsonResponse(200, { query: 'x', results: [] }));
    return Promise.resolve(jsonResponse(200, {
      query: 'x',
      results: [
        { title: 'SearXNG Gold Result', url: 'https://example.com/searxng-gold', content: 'SearXNG found the gold price.' },
      ],
    }));
  }
  // DuckDuckGo instant answers. Empty for the Wikipedia and all-empty cases.
  if (url.startsWith('https://api.duckduckgo.com/')) {
    if (mode === 'ddg-empty' || mode === 'wiki-empty' || mode === 'wiki-token') return Promise.resolve(jsonResponse(200, { AbstractText: '', RelatedTopics: [] }));
    return Promise.resolve(jsonResponse(200, {
      AbstractText: 'Gold is a chemical element.',
      AbstractURL: 'https://en.wikipedia.org/wiki/Gold',
      Heading: 'Gold',
      RelatedTopics: [
        { Text: 'Gold price history', FirstURL: 'https://example.com/gold-history' },
        // R2-F06: grouped Topics entries — one with a plain-string
        // FirstURL, one with the nested { URL } record shape. Both
        // must survive as results (the old code dropped both).
        { Name: 'Gold topics', Topics: [
          { Text: 'Gold mining history', FirstURL: 'https://example.com/gold-mining' },
          { Text: 'Gold reserves', FirstURL: { URL: 'https://example.com/gold-reserves' } },
        ] },
      ],
    }));
  }
  // Wikipedia OpenSearch. The full query "Bangladesh news today" matches
  // no article title, but the distinctive-word retry ("bangladesh") does.
  if (url.startsWith('https://en.wikipedia.org/w/api.php')) {
    const m = url.match(/[?&]search=([^&]*)/);
    const term = m ? decodeURIComponent(m[1]) : '';
    if (mode === 'wiki-empty') return Promise.resolve(jsonResponse(200, ['x', [], [], []]));
    if (term === 'bangladesh') {
      return Promise.resolve(jsonResponse(200, [
        'Bangladesh',
        ['Bangladesh'],
        ['Bangladesh is a country in South Asia.'],
        ['https://en.wikipedia.org/wiki/Bangladesh'],
      ]));
    }
    if (term === 'Bangladesh news today') return Promise.resolve(jsonResponse(200, ['Bangladesh news today', [], [], []]));
    return Promise.resolve(jsonResponse(200, [
      'Gold',
      ['Gold', 'Gold price'],
      ['A chemical element.', 'The price of gold.'],
      ['https://en.wikipedia.org/wiki/Gold', 'https://en.wikipedia.org/wiki/Gold_price'],
    ]));
  }
  return Promise.resolve(jsonResponse(404, { error: `unexpected URL in test stub: ${url}` }));
};

try {
  await check('worker leg wins: provider worker, results with title/url/snippet', async () => {
    mode = 'worker-ok';
    const out = await searchWeb('gold price today');
    assert.strictEqual(out.provider, 'worker');
    assert.strictEqual(out.results.length, 2);
    assert.strictEqual(out.results[0]?.title, 'Gold Price Today');
    assert.strictEqual(out.results[0]?.url, 'https://example.com/gold');
    assert.ok((out.results[0]?.snippet || '').includes('$3,500'));
  });

  await check('worker unconfigured -> SearXNG leg', async () => {
    mode = 'worker-ok';
    process.env.BROWSER_WORKER_URL = '';
    process.env.BROWSER_WORKER_KEY = '';
    const out = await searchWeb('gold price today');
    assert.strictEqual(out.provider, 'searxng');
    assert.strictEqual(out.results.length, 1);
    assert.strictEqual(out.results[0]?.url, 'https://example.com/searxng-gold');
    process.env.BROWSER_WORKER_URL = 'http://worker.test';
    process.env.BROWSER_WORKER_KEY = 'test-worker-key';
  });

  await check('worker slow past the race cap -> SearXNG leg (no 30 s hang)', async () => {
    mode = 'worker-slow';
    const started = Date.now();
    const out = await searchWeb('gold price today', { workerRaceMs: 50 });
    assert.strictEqual(out.provider, 'searxng');
    assert.ok(Date.now() - started < 5000, `took ${String(Date.now() - started)} ms`);
  });

  await check('worker empty + SearXNG empty -> DuckDuckGo abstract', async () => {
    mode = 'searxng-empty';
    const out = await searchWeb('gold');
    assert.strictEqual(out.provider, 'duckduckgo');
    assert.ok(out.results.length >= 1);
    assert.ok(out.results[0]?.snippet.includes('chemical element'));
    // R2-F06: nested Topics FirstURLs (string + { URL } record) survive.
    const urls = out.results.map((r) => r.url);
    assert.ok(urls.includes('https://example.com/gold-mining'), `nested string FirstURL missing: ${urls.join(', ')}`);
    assert.ok(urls.includes('https://example.com/gold-reserves'), `nested record FirstURL missing: ${urls.join(', ')}`);
  });

  await check('DDG empty -> Wikipedia leg', async () => {
    mode = 'ddg-empty';
    const out = await searchWeb('gold');
    assert.strictEqual(out.provider, 'wikipedia');
    assert.ok(out.results.length >= 1);
    assert.strictEqual(out.results[0]?.url, 'https://en.wikipedia.org/wiki/Gold');
  });

  await check('Wikipedia falls back to the distinctive word for news queries', async () => {
    mode = 'wiki-token';
    const out = await searchWeb('Bangladesh news today');
    assert.strictEqual(out.provider, 'wikipedia');
    assert.strictEqual(out.results[0]?.url, 'https://en.wikipedia.org/wiki/Bangladesh');
  });

  await check('all legs empty -> provider none, no invented answer', async () => {
    mode = 'wiki-empty';
    const out = await searchWeb('gold');
    assert.strictEqual(out.provider, 'none');
    assert.deepStrictEqual(out.results, []);
    const text = formatSearchResults(out, 'gold');
    assert.ok(text.includes('No web results found'));
    assert.ok(!text.includes('Sources:'));
  });

  await check('irrelevant worker results are dropped, SearXNG answers', async () => {
    mode = 'worker-junk';
    const out = await searchWeb('gold price today');
    assert.strictEqual(out.provider, 'searxng');
    assert.ok(out.results.every((r) => /gold/i.test(`${r.title} ${r.snippet} ${r.url}`)));
  });

  await check('irrelevant SearXNG results are dropped, DuckDuckGo answers', async () => {
    mode = 'searxng-junk';
    const out = await searchWeb('gold price today');
    assert.strictEqual(out.provider, 'duckduckgo');
    assert.ok(out.results[0]?.snippet.includes('chemical element'));
  });

  await check('worker HTTP 500 -> falls through to SearXNG', async () => {
    mode = 'worker-throw';
    const out = await searchWeb('gold price today');
    assert.strictEqual(out.provider, 'searxng');
  });

  await check('formatSearchResults carries a Sources footer with URLs', async () => {
    mode = 'worker-ok';
    const out = await searchWeb('gold price today');
    const text = formatSearchResults(out, 'gold price today');
    assert.ok(text.includes('Sources:'));
    assert.ok(text.includes('https://example.com/gold'));
    assert.ok(text.includes('https://example.com/rates'));
  });

  await check('intent: time-sensitive questions are tasks (search can run)', () => {
    assert.strictEqual(classifyIntentLocal('আজ সোনার দাম কত?'), 'task');
    assert.strictEqual(classifyIntentLocal('what is the gold price today?'), 'task');
    assert.strictEqual(classifyIntentLocal('Bangladesh news today'), 'task');
    assert.strictEqual(classifyIntentLocal('আজকের খবর কি?'), 'task');
  });

  await check('intent: explanations and greetings stay casual (no tool loop)', () => {
    assert.strictEqual(classifyIntentLocal('explain what a database is'), 'casual');
    assert.strictEqual(classifyIntentLocal('what is the capital of France?'), 'casual');
    assert.strictEqual(classifyIntentLocal('hello'), 'casual');
    // A greeting with a time word ("how are you today?") must NOT be
    // routed to the task loop — it stays unclear locally and the fast
    // model calls it casual, exactly as before this change.
    assert.notStrictEqual(classifyIntentLocal('আজ কেমন আছো?'), 'task');
  });
} finally {
  globalThis.fetch = realFetch;
}

if (failures.length > 0) {
  console.error(`web-search: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`web-search: all ${String(checks)} checks passed`);
