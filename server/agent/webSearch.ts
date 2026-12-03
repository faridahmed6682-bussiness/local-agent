import { searchWorkerSites } from './browserWorker.ts';

export const MAX_SEARCH_QUERY_CHARS = 500;
const MAX_RESULTS = 8;
const SNIPPET_MAX = 300;
const MAX_RESPONSE_BYTES = 2_000_000;
const CACHE_TTL_MS = 60_000;
const DEFAULT_BUDGET_MS = 20_000;
const DEFAULT_WORKER_RACE_MS = 12_000;

export type SearchProviderName = 'worker' | 'searxng' | 'duckduckgo' | 'wikipedia' | 'none';

export interface SearchResultItem {
  title: string;
  url: string;
  snippet: string;
}

export interface SearchOutcome {
  provider: SearchProviderName;
  results: SearchResultItem[];
  staleFallback?: boolean;
}

export interface SearchOptions {
  budgetMs?: number;
  workerRaceMs?: number;
}

interface CacheEntry {
  expiresAt: number;
  outcome: SearchOutcome;
}

const searchCache = new Map<string, CacheEntry>();
const providerCooldownUntil = new Map<string, number>();

export function clearSearchCacheForTests(): void {
  searchCache.clear();
  providerCooldownUntil.clear();
}

export function isTimeSensitiveQuery(query: string): boolean {
  const q = (query || '').toLowerCase();
  if (!q.trim()) return false;
  if (/\b(today|now|latest|current|tonight|this\s+week|this\s+month|tomorrow|yesterday|live|score|scores|breaking|weather|price|prices|news|results?|stock|rate|rates)\b/.test(q)) {
    return true;
  }
  return /(?:^|[\s,?.!।])(আজ|আজকের|আগামীকাল|আগামীকালের|গতকাল|গতকালের|এখন|সর্বশেষ|বর্তমান|খবর|দাম|আবহাওয়া|লাইভ|স্কোর|ফলাফল|আপডেট)(?=$|[\s,?.!।ের])/.test(query);
}

const BENGALI_TO_ENGLISH_MAP: Array<[RegExp, string]> = [
  [/^সোনা/u, 'gold'],
  [/^দাম/u, 'price'],
  [/^খবর/u, 'news'],
  [/^আবহাওয়া/u, 'weather'],
  [/^বাংলাদেশ/u, 'bangladesh'],
  [/^ঢাকা/u, 'dhaka'],
  [/^চট্টগ্রাম/u, 'chattogram'],
  [/^বই/u, 'book'],
  [/^বিশ্ববিদ্যালয়/u, 'university'],
  [/^চাল/u, 'rice'],
  [/^ডলার/u, 'dollar'],
  [/^টাকা/u, 'taka'],
  [/^ক্রিকেট/u, 'cricket'],
  [/^ফুটবল/u, 'football'],
  [/^তেল/u, 'oil'],
  [/^গ্যাস/u, 'gas'],
  [/^বাজার/u, 'market'],
  [/^শিক্ষা/u, 'education'],
  [/^স্বাস্থ্য/u, 'health'],
  [/^ফোন/u, 'phone'],
  [/^ল্যাপটপ/u, 'laptop'],
  [/^শেয়ার/u, 'stock'],
  [/^নির্বাচন/u, 'election'],
  [/^রেল/u, 'train'],
  [/^বিমান/u, 'flight'],
  [/^হোটেল/u, 'hotel'],
  [/^হাসপাতাল/u, 'hospital'],
  [/^স্কুল/u, 'school'],
  [/^কলেজ/u, 'college'],
];

const STOPWORDS = new Set([
  'the', 'is', 'in', 'at', 'of', 'on', 'to', 'for', 'and', 'or', 'what', 'how',
  'when', 'where', 'who', 'which', 'why', 'today', 'now', 'latest', 'current',
  'tonight', 'tomorrow', 'yesterday', 'price', 'prices', 'news', 'weather',
  'rate', 'rates', 'live', 'score', 'results', 'result', 'schedule', 'guide',
  'about', 'with', 'from', 'this', 'that', 'are', 'was', 'were', 'can', 'does',
  'কি', 'কী', 'কেমন', 'কত', 'কবে', 'কোথায়', 'আজ', 'আজকের', 'আগামীকাল',
  'গতকাল', 'এখন', 'সর্বশেষ', 'বর্তমান', 'দাম', 'খবর', 'নিয়ে', 'একটা', 'একটি',
  'এবং', 'বা', 'হয়', 'আছে', 'প্রশ্ন',
]);

interface TokenExtraction {
  latinTokens: string[];
  unmappedBengaliOnly: boolean;
}

function extractDistinctiveTokens(query: string): TokenExtraction {
  const rawWords = (query || '')
    .toLowerCase()
    .split(/[\s,?.!।;:'"()[\]{}]+/)
    .map((w) => w.trim())
    .filter(Boolean);

  const latinTokens: string[] = [];
  let hasUnmappedBengali = false;
  let hasMappedBengali = false;

  for (const w of rawWords) {
    if (STOPWORDS.has(w)) continue;
    const isBengali = /[\u0980-\u09FF]/.test(w);
    if (isBengali) {
      let matched = false;
      for (const [re, eng] of BENGALI_TO_ENGLISH_MAP) {
        if (re.test(w)) {
          if (!STOPWORDS.has(eng) && !latinTokens.includes(eng)) {
            latinTokens.push(eng);
          }
          matched = true;
          hasMappedBengali = true;
          break;
        }
      }
      if (!matched && w.length >= 3) {
        hasUnmappedBengali = true;
      }
    } else if (/^[a-z0-9-]+$/i.test(w)) {
      if (w.length >= 3 && !latinTokens.includes(w)) {
        latinTokens.push(w);
      }
    }
  }

  return {
    latinTokens,
    unmappedBengaliOnly: hasUnmappedBengali && !hasMappedBengali && latinTokens.length === 0,
  };
}

function relevantResults(results: SearchResultItem[], query: string): SearchResultItem[] {
  if (results.length === 0) return [];
  const { latinTokens, unmappedBengaliOnly } = extractDistinctiveTokens(query);

  // H21 negative: if query is pure unmapped Bengali and all results are Latin-script,
  // don't drop everything with a false "no results".
  if (unmappedBengaliOnly) {
    return results;
  }
  if (latinTokens.length === 0) {
    return results;
  }

  // Majority rule (M49): for <=2 tokens require all; for 3+ require > 60%.
  const requiredHits = latinTokens.length <= 2
    ? latinTokens.length
    : Math.ceil(latinTokens.length * 0.65);

  return results.filter((r) => {
    const hay = `${r.title} ${r.snippet} ${r.url}`.toLowerCase();
    let hits = 0;
    for (const tok of latinTokens) {
      if (hay.includes(tok)) hits += 1;
    }
    return hits >= requiredHits;
  });
}

function normalizeUrl(url: string): string {
  return (url || '').trim().toLowerCase().replace(/\/+$/, '');
}

function dedupeAndCap(items: SearchResultItem[]): SearchResultItem[] {
  const seen = new Set<string>();
  const out: SearchResultItem[] = [];
  for (const item of items) {
    if (!item.url) continue;
    const norm = normalizeUrl(item.url);
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push({
      title: String(item.title || '').trim(),
      url: String(item.url || '').trim(),
      snippet: String(item.snippet || '').trim().slice(0, SNIPPET_MAX),
    });
    if (out.length >= MAX_RESULTS) break;
  }
  return out;
}

function isCoolingDown(provider: string): boolean {
  const until = providerCooldownUntil.get(provider);
  if (!until) return false;
  if (Date.now() >= until) {
    providerCooldownUntil.delete(provider);
    return false;
  }
  return true;
}

function setCooldown(provider: string, retryAfterHeader?: string | null): void {
  let sec = 60;
  if (retryAfterHeader) {
    const parsed = Number(retryAfterHeader);
    if (Number.isFinite(parsed) && parsed > 0) {
      sec = Math.min(300, Math.max(1, parsed));
    }
  }
  providerCooldownUntil.set(provider, Date.now() + sec * 1000);
}

async function fetchJsonCapped(
  provider: string,
  url: string,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<unknown> {
  if (isCoolingDown(provider)) {
    throw new Error(`${provider} is cooling down`);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(10, timeoutMs));
  const onParentAbort = () => ctrl.abort();
  if (parentSignal) {
    if (parentSignal.aborted) ctrl.abort();
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (res.status === 429 || res.status === 503) {
      setCooldown(provider, res.headers.get('Retry-After'));
      throw new Error(`${provider} HTTP ${String(res.status)}`);
    }
    if (!res.ok) {
      throw new Error(`${provider} HTTP ${String(res.status)}`);
    }
    const contentLen = Number(res.headers.get('Content-Length') || '0');
    if (Number.isFinite(contentLen) && contentLen > MAX_RESPONSE_BYTES) {
      throw new Error(`${provider} response exceeds byte limit`);
    }
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf-8') > MAX_RESPONSE_BYTES) {
      throw new Error(`${provider} response exceeds byte limit`);
    }
    return JSON.parse(text) as unknown;
  } finally {
    clearTimeout(timer);
    if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
  }
}

async function searchWorkerLeg(
  query: string,
  raceMs: number,
): Promise<SearchResultItem[]> {
  if (!process.env.BROWSER_WORKER_URL || !process.env.BROWSER_WORKER_KEY) {
    return [];
  }
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const raceTimeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        ctrl.abort();
        resolve(null);
      }, Math.max(5, raceMs));
    });
    const workerPromise = searchWorkerSites(query, ctrl.signal).catch(() => []);
    const res = await Promise.race([workerPromise, raceTimeout]);
    if (!res) return [];
    return res.map((r) => ({
      title: r.title || '',
      url: r.url || '',
      snippet: r.snippet || '',
    }));
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function searchSearxngLeg(query: string, timeoutMs: number): Promise<SearchResultItem[]> {
  const base = (process.env.SEARXNG_URL || '').trim().replace(/\/+$/, '');
  if (!base) return [];
  const url = `${base}/search?q=${encodeURIComponent(query)}&format=json`;
  const data = await fetchJsonCapped('searxng', url, timeoutMs);
  if (!data || typeof data !== 'object') return [];
  const raw = (data as { results?: unknown }).results;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((r): r is Record<string, unknown> => !!r && typeof r === 'object')
    .map((r) => ({
      title: typeof r.title === 'string' ? r.title : '',
      url: typeof r.url === 'string' ? r.url : '',
      snippet: typeof r.content === 'string' ? r.content : (typeof r.snippet === 'string' ? r.snippet : ''),
    }));
}

function collectDdgTopics(items: unknown, out: SearchResultItem[]): void {
  if (!Array.isArray(items)) return;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (Array.isArray(rec.Topics)) {
      collectDdgTopics(rec.Topics, out);
      continue;
    }
    const text = typeof rec.Text === 'string' ? rec.Text : '';
    let firstUrl = '';
    if (typeof rec.FirstURL === 'string') {
      firstUrl = rec.FirstURL;
    } else if (rec.FirstURL && typeof rec.FirstURL === 'object') {
      const nested = rec.FirstURL as Record<string, unknown>;
      if (typeof nested.URL === 'string') firstUrl = nested.URL;
      else if (typeof nested.url === 'string') firstUrl = nested.url;
    }
    if (firstUrl && text) {
      out.push({
        title: text.slice(0, 80),
        url: firstUrl,
        snippet: text,
      });
    }
  }
}

async function searchDuckDuckGoLeg(query: string, timeoutMs: number): Promise<SearchResultItem[]> {
  const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;
  const data = await fetchJsonCapped('duckduckgo', url, timeoutMs);
  if (!data || typeof data !== 'object') return [];
  const rec = data as Record<string, unknown>;
  const out: SearchResultItem[] = [];
  const absText = typeof rec.AbstractText === 'string' ? rec.AbstractText.trim() : '';
  const absUrl = typeof rec.AbstractURL === 'string' ? rec.AbstractURL.trim() : '';
  const heading = typeof rec.Heading === 'string' ? rec.Heading.trim() : '';
  if (absText && absUrl) {
    out.push({
      title: heading || query,
      url: absUrl,
      snippet: absText,
    });
  }
  collectDdgTopics(rec.RelatedTopics, out);
  return out;
}

async function fetchWikiOpenSearch(term: string, timeoutMs: number): Promise<SearchResultItem[]> {
  const url = `https://en.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(term)}&limit=8&namespace=0&format=json`;
  const data = await fetchJsonCapped('wikipedia', url, timeoutMs);
  if (!Array.isArray(data) || data.length < 4) return [];
  const titles = Array.isArray(data[1]) ? data[1] : [];
  const descs = Array.isArray(data[2]) ? data[2] : [];
  const urls = Array.isArray(data[3]) ? data[3] : [];
  const out: SearchResultItem[] = [];
  for (let i = 0; i < urls.length; i++) {
    const link = typeof urls[i] === 'string' ? urls[i] : '';
    if (!link) continue;
    out.push({
      title: typeof titles[i] === 'string' ? titles[i] : '',
      url: link,
      snippet: typeof descs[i] === 'string' ? descs[i] : '',
    });
  }
  return out;
}

async function searchWikipediaLeg(
  query: string,
  remainingMs: () => number,
): Promise<SearchResultItem[]> {
  const direct = await fetchWikiOpenSearch(query, Math.min(5_000, remainingMs()));
  if (direct.length > 0) return direct;
  const { latinTokens } = extractDistinctiveTokens(query);
  if (latinTokens.length > 0 && remainingMs() > 100) {
    const retryTerm = latinTokens[0];
    if (retryTerm.toLowerCase() !== query.trim().toLowerCase()) {
      return fetchWikiOpenSearch(retryTerm, Math.min(5_000, remainingMs()));
    }
  }
  return [];
}

export async function searchWeb(
  query: string,
  opts?: SearchOptions,
): Promise<SearchOutcome> {
  const q = (query || '').trim();
  if (!q) return { provider: 'none', results: [] };
  if (q.length > MAX_SEARCH_QUERY_CHARS) {
    throw new Error(`Search query is too long (${String(q.length)} chars; max ${String(MAX_SEARCH_QUERY_CHARS)}).`);
  }

  const cacheKey = q.toLowerCase();
  const cached = searchCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.outcome;
  }

  const budgetMs = opts?.budgetMs ?? DEFAULT_BUDGET_MS;
  const workerRaceMs = opts?.workerRaceMs ?? DEFAULT_WORKER_RACE_MS;
  const startedAt = Date.now();
  const remainingMs = () => budgetMs - (Date.now() - startedAt);
  const timeSensitive = isTimeSensitiveQuery(q);

  const cacheAndReturn = (outcome: SearchOutcome): SearchOutcome => {
    searchCache.set(cacheKey, {
      expiresAt: Date.now() + CACHE_TTL_MS,
      outcome,
    });
    return outcome;
  };

  if (remainingMs() <= 5) {
    return { provider: 'none', results: [] };
  }

  // Leg 1: Browser worker multi-provider search
  if (process.env.BROWSER_WORKER_URL && process.env.BROWSER_WORKER_KEY) {
    const raceBudget = Math.min(workerRaceMs, remainingMs());
    if (raceBudget > 5) {
      try {
        const raw = await searchWorkerLeg(q, raceBudget);
        const filtered = dedupeAndCap(relevantResults(raw, q));
        if (filtered.length > 0) {
          return cacheAndReturn({ provider: 'worker', results: filtered });
        }
      } catch { /* fall through */ }
    }
  }

  if (remainingMs() <= 15) {
    return { provider: 'none', results: [] };
  }

  // Leg 2: SearXNG
  if (process.env.SEARXNG_URL && !isCoolingDown('searxng')) {
    try {
      const raw = await searchSearxngLeg(q, Math.min(10_000, remainingMs()));
      const filtered = dedupeAndCap(relevantResults(raw, q));
      if (filtered.length > 0) {
        return cacheAndReturn({ provider: 'searxng', results: filtered });
      }
    } catch { /* fall through */ }
  }

  if (remainingMs() <= 15) {
    return { provider: 'none', results: [] };
  }

  // Leg 3: DuckDuckGo instant answers
  if (!isCoolingDown('duckduckgo')) {
    try {
      const raw = await searchDuckDuckGoLeg(q, Math.min(5_000, remainingMs()));
      const filtered = dedupeAndCap(relevantResults(raw, q));
      if (filtered.length > 0) {
        return cacheAndReturn({
          provider: 'duckduckgo',
          results: filtered,
          ...(timeSensitive ? { staleFallback: true } : {}),
        });
      }
    } catch { /* fall through */ }
  }

  if (remainingMs() <= 15) {
    return { provider: 'none', results: [] };
  }

  // Leg 4: Wikipedia OpenSearch
  if (!isCoolingDown('wikipedia')) {
    try {
      const raw = await searchWikipediaLeg(q, remainingMs);
      const filtered = dedupeAndCap(relevantResults(raw, q));
      if (filtered.length > 0) {
        return cacheAndReturn({
          provider: 'wikipedia',
          results: filtered,
          ...(timeSensitive ? { staleFallback: true } : {}),
        });
      }
    } catch { /* fall through */ }
  }

  return cacheAndReturn({ provider: 'none', results: [] });
}

export async function performWebSearch(query: string): Promise<SearchResultItem[]> {
  const outcome = await searchWeb(query);
  return outcome.results;
}

export function formatSearchResults(outcome: SearchOutcome, query: string): string {
  if (!outcome || outcome.results.length === 0) {
    return `No web results found for "${query}". Say so honestly — do not invent an answer or URLs.`;
  }

  const MAX_OUT_CHARS = 3000;
  const header = outcome.staleFallback
    ? `Web search results for "${query}" (via ${outcome.provider} — note: live search was unavailable, so these fallback results may be stale for time-sensitive queries):\n`
    : `Web search results for "${query}" (via ${outcome.provider}):\n`;
  const footerLines = [
    '',
    'Sources:',
    ...outcome.results.map((r) => `- ${r.url}`),
    'Answer strictly from these results and cite the Sources above.',
  ];
  const footer = footerLines.join('\n');

  const availableForBody = Math.max(200, MAX_OUT_CHARS - header.length - footer.length - 4);
  const perItemCap = Math.max(60, Math.floor(availableForBody / outcome.results.length) - 4);

  const bodyLines: string[] = [];
  let usedChars = 0;
  for (let i = 0; i < outcome.results.length; i++) {
    const r = outcome.results[i];
    const title = r.title || r.url;
    const rawLine = r.snippet ? `${String(i + 1)}. ${title} — ${r.snippet}` : `${String(i + 1)}. ${title}`;
    const line = rawLine.length > perItemCap ? `${rawLine.slice(0, perItemCap - 1)}…` : rawLine;
    if (usedChars + line.length + 1 <= availableForBody) {
      bodyLines.push(line);
      usedChars += line.length + 1;
    }
  }

  const full = `${header}${bodyLines.join('\n')}${footer}`;
  if (full.length <= MAX_OUT_CHARS) return full;
  const trimBody = bodyLines.join('\n').slice(0, Math.max(0, MAX_OUT_CHARS - header.length - footer.length - 2));
  return `${header}${trimBody}${footer}`;
}
