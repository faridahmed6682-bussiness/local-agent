// Shared web search — ONE implementation for the whole site, so a search
// question is answered from live web results with sources, like Muse AI /
// Gemini search — never from stale model knowledge, and never from the
// DuckDuckGo instant-answer API alone (it returns an empty abstract and
// zero RelatedTopics for prices, news and "latest" queries — live-proven
// 2026-12-02 for "gold price today", "Bangladesh news today" and "latest
// Android version"; only encyclopaedic queries answer at all).
//
// Legs, in order — first non-empty answer wins, each leg time-boxed so a
// dead leg cannot hang the turn:
//   1. Worker chain (searchWorkerSites -> worker POST /api/search, the
//      11-leg free chain Tavily -> ... -> Wikipedia; Tavily + Firecrawl
//      keys live on the worker). Raced at WORKER_RACE_MS so a sleeping
//      Render worker falls through fast instead of burning the 30 s
//      workerFetch timeout; returns [] when unconfigured.
//   2. SearXNG JSON (public instance, no key) — real web results even
//      when the worker is down/asleep.
//   3. DuckDuckGo instant answers (abstract + related topics).
//   4. Wikipedia OpenSearch (last resort).
// No keys are used here at all (the worker key stays server-side inside
// browserWorker.ts); no provider URL or key is ever logged or returned.
// Brave is NOT a leg (user dropped it 2026-11-24, card-gated); Exa and
// Google CSE are worker-side legs only (Exa is Turnstile-blocked, CSE is
// example.com-only) — the worker skips them when unconfigured.
//
// Used by: nexusTools execWebSearch (agent `web_search` tool),
// geminiService `search_web`/`webSearch` case, server.ts
// /api/tools/web-search and GET /api/search. browserWorker.ts is a leaf
// module (no imports), so this static import cannot create a cycle.
import { searchWorkerSites } from './browserWorker.ts';

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export type WebSearchProvider = 'worker' | 'searxng' | 'duckduckgo' | 'wikipedia' | 'none';

export interface WebSearchOutcome {
  provider: WebSearchProvider;
  results: WebSearchResult[];
}

export interface SearchWebOptions {
  /** Cap on the worker leg (default 12000 ms). Test override only. */
  workerRaceMs?: number;
}

const WORKER_RACE_MS = 12000;
const SEARXNG_TIMEOUT_MS = 10000;
const DDG_TIMEOUT_MS = 5000;
const WIKIPEDIA_TIMEOUT_MS = 5000;
const MAX_RESULTS = 8;
const SNIPPET_MAX = 300;

/** SearXNG instance: env override, else the user's own public instance. */
function searxngBaseUrl(): string {
  const env = (process.env.SEARXNG_URL || '').trim().replace(/\/+$/, '');
  return env || 'https://nexus-searxng-j6bd.onrender.com';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function cleanResult(title: unknown, url: unknown, snippet: unknown): WebSearchResult | null {
  const t = typeof title === 'string' ? title.trim() : '';
  const u = typeof url === 'string' ? url.trim() : '';
  const s = typeof snippet === 'string' ? snippet.trim().slice(0, SNIPPET_MAX) : '';
  if (!u || (!t && !s)) return null;
  return { title: t || u, url: u, snippet: s };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

async function fetchJson(url: string, timeoutMs: number): Promise<unknown> {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'NexusAI/1.1' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
  return (await res.json()) as unknown;
}

/** Leg 1 — worker multi-provider chain. [] when unconfigured or on error. */
async function searchWorker(query: string, raceMs: number): Promise<WebSearchResult[]> {
  const raced = await Promise.race([
    searchWorkerSites(query).catch(() => [] as WebSearchResult[]),
    sleep(raceMs).then(() => [] as WebSearchResult[]),
  ]);
  return raced;
}

/** Leg 2 — SearXNG JSON API (no key). */
async function searchSearxng(query: string): Promise<WebSearchResult[]> {
  const url = `${searxngBaseUrl()}/search?q=${encodeURIComponent(query)}&format=json`;
  const body = await fetchJson(url, SEARXNG_TIMEOUT_MS);
  if (!isRecord(body) || !Array.isArray(body.results)) return [];
  const out: WebSearchResult[] = [];
  for (const r of body.results as unknown[]) {
    if (out.length >= MAX_RESULTS) break;
    if (!isRecord(r)) continue;
    const hit = cleanResult(r.title, r.url, r.content);
    if (hit) out.push(hit);
  }
  return out;
}

/** Leg 3 — DuckDuckGo instant answers (abstract + related topics). */
async function searchDuckDuckGo(query: string): Promise<WebSearchResult[]> {
  const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;
  const body = await fetchJson(url, DDG_TIMEOUT_MS);
  if (!isRecord(body)) return [];
  const out: WebSearchResult[] = [];
  const abstract = typeof body.AbstractText === 'string' ? body.AbstractText.trim() : '';
  const abstractUrl = typeof body.AbstractURL === 'string' ? body.AbstractURL.trim() : '';
  const heading = typeof body.Heading === 'string' && body.Heading ? body.Heading.trim() : query;
  if (abstract && abstractUrl) {
    const hit = cleanResult(heading, abstractUrl, abstract);
    if (hit) out.push(hit);
  }
  if (Array.isArray(body.RelatedTopics)) {
    for (const t of body.RelatedTopics as unknown[]) {
      if (out.length >= MAX_RESULTS) break;
      if (!isRecord(t)) continue;
      // RelatedTopics may nest a Topics array (category groups).
      if (Array.isArray(t.Topics)) {
        for (const st of t.Topics as unknown[]) {
          if (out.length >= MAX_RESULTS) break;
          if (!isRecord(st)) continue;
          const firstUrl = isRecord(st.FirstURL) ? st.FirstURL.URL : undefined;
          const hit = cleanResult(st.Text, firstUrl, st.Text);
          if (hit) out.push(hit);
        }
        continue;
      }
      const hit = cleanResult(t.Text, t.FirstURL, t.Text);
      if (hit) out.push(hit);
    }
  }
  return out;
}

/** Leg 4 — Wikipedia OpenSearch (last resort). */
async function searchWikipedia(query: string): Promise<WebSearchResult[]> {
  const url = `https://en.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(query)}&limit=5&namespace=0&format=json`;
  const body = await fetchJson(url, WIKIPEDIA_TIMEOUT_MS);
  if (!Array.isArray(body) || !Array.isArray(body[1])) return [];
  const titles: unknown[] = body[1] as unknown[];
  const descriptions: unknown[] = Array.isArray(body[2]) ? (body[2] as unknown[]) : [];
  const links: unknown[] = Array.isArray(body[3]) ? (body[3] as unknown[]) : [];
  const out: WebSearchResult[] = [];
  for (let i = 0; i < titles.length && out.length < 5; i += 1) {
    const titleValue: unknown = titles[i];
    const titleText = typeof titleValue === 'string' ? titleValue : '';
    const descValue: unknown = descriptions[i];
    const desc = typeof descValue === 'string' && descValue
      ? descValue
      : `Reference documentation for ${titleText}`;
    const hit = cleanResult(titles[i], links[i], desc);
    if (hit) out.push(hit);
  }
  return out;
}

/**
 * Search the live web. First non-empty leg wins; every leg is time-boxed
 * and a failed leg falls through to the next. Never throws for "no
 * results" — that is `{ provider: 'none', results: [] }` so the caller
 * can say so honestly instead of inventing an answer.
 */
export async function searchWeb(query: string, opts: SearchWebOptions = {}): Promise<WebSearchOutcome> {
  const q = (query || '').trim();
  if (!q) return { provider: 'none', results: [] };
  const raceMs = typeof opts.workerRaceMs === 'number' && opts.workerRaceMs > 0 ? opts.workerRaceMs : WORKER_RACE_MS;

  try {
    const workerResults = await searchWorker(q, raceMs);
    if (workerResults.length > 0) return { provider: 'worker', results: workerResults.slice(0, MAX_RESULTS) };
  } catch { /* worker leg failed — fall through */ }

  try {
    const searxngResults = await searchSearxng(q);
    if (searxngResults.length > 0) return { provider: 'searxng', results: searxngResults };
  } catch { /* SearXNG failed — fall through */ }

  try {
    const ddgResults = await searchDuckDuckGo(q);
    if (ddgResults.length > 0) return { provider: 'duckduckgo', results: ddgResults };
  } catch { /* DDG failed — fall through */ }

  try {
    const wikiResults = await searchWikipedia(q);
    if (wikiResults.length > 0) return { provider: 'wikipedia', results: wikiResults };
  } catch { /* Wikipedia failed — no results */ }

  return { provider: 'none', results: [] };
}

/**
 * Tool-result text for a search outcome: one line per result with its
 * source URL, plus a Sources footer the model can cite. The answer must
 * come from these results — the footer is what makes "answer with
 * sources" possible.
 */
export function formatSearchResults(outcome: WebSearchOutcome, query: string): string {
  if (outcome.results.length === 0) {
    return `No web results found for "${query}". Say so honestly — do not invent an answer.`;
  }
  const lines: string[] = [`Search: ${query} (via ${outcome.provider})`];
  for (const r of outcome.results) {
    lines.push(`• ${r.title}${r.snippet ? ` — ${r.snippet}` : ''} (${r.url})`);
  }
  lines.push('Sources:');
  for (const r of outcome.results) lines.push(`- ${r.url}`);
  return lines.join('\n');
}
