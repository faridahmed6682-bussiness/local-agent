// Live-page translation (browser-parity Phase 6) — the live tab's
// text translated by the site's own FREE model (chatOnce, cheap
// chain), never a paid translation API and never a key: the earlier
// probes showed the keyless endpoints are not reliable from here
// (Google's gtx endpoint answers empty, MyMemory's shared-IP daily
// quota was already exhausted), while the free model chain is the
// same one browse_vision / describeLiveView already use.
//
// The panel's Translate button and the agent's browser_translate tool
// share this: livePageText (capped at 8000 chars) is chunked, each
// chunk is translated on its own, and the pieces are joined back in
// order. Default target is Bengali (bn) — the user's language.

import { chatOnce, cheapChain } from './llmClient.ts';
import { livePageText, MAX_LIVE_PAGE_TEXT_CHARS } from './browserWorker.ts';

/** Languages the translate target accepts (code -> English name for
 * the model prompt). Anything else falls back to Bengali. */
export const TRANSLATE_TARGET_LANGS: Record<string, string> = {
  bn: 'Bengali',
  en: 'English',
  hi: 'Hindi',
  ur: 'Urdu',
  ar: 'Arabic',
  es: 'Spanish',
  fr: 'French',
  de: 'German',
  pt: 'Portuguese',
  zh: 'Chinese',
  ja: 'Japanese',
  ru: 'Russian',
  tr: 'Turkish',
};

/** The default translate target — the user's language. */
export const DEFAULT_TRANSLATE_LANG = 'bn';

/** Free Live Translate models, in try order — gemini-4-live-translate
 * first (verified FREE on the API free tier, Google pricing page,
 * released 2 Dec 2026). User's AI Studio rate-limits table (his
 * account, no billing, 2026-12-03): Unlimited RPM/RPD, TPM 20K for
 * both models below (gemini-4-live-translate,
 * gemini-3.5-live-translate-preview).
 *
 * These are Live API (WebSocket BidiGenerateContent) models, NOT
 * generateContent models: they CANNOT be called via chatOnce /
 * cheapChain or any text chain — the text translate path below keeps
 * using chatOnce + cheapChain. This list is for a FUTURE real-time
 * translation session (a live session like voiceLive.ts opens, picking
 * its model from here); nothing calls it yet. */
export const LIVE_TRANSLATE_MODELS: readonly string[] = [
  'gemini-4-live-translate',
  'gemini-3.5-live-translate-preview',
];

/** Copy of LIVE_TRANSLATE_MODELS for a future live translation session
 * to pick its model from (same shape as the voice module's accessors). */
export function liveTranslateModels(): string[] {
  return [...LIVE_TRANSLATE_MODELS];
}

/** A translate target the model understands: a supported code, else
 * the Bengali default. Lower-cased, so 'BN' / 'Bn' still work. */
export function normalizeTranslateLang(code: unknown): string {
  const c = typeof code === 'string' ? code.trim().toLowerCase() : '';
  if (c && Object.prototype.hasOwnProperty.call(TRANSLATE_TARGET_LANGS, c)) return c;
  return DEFAULT_TRANSLATE_LANG;
}

/** Longest chunk sent to the model in one call (chars) — short enough
 * to keep the translation prompt + reply inside one cheap completion. */
export const MAX_TRANSLATE_CHUNK_CHARS = 3000;

/** Split page text into translatable chunks: paragraph breaks first,
 * then sentence ends, then a hard cut — never an empty chunk, never
 * over the cap. Pure function — exported for tests. */
export function splitTranslateChunks(text: string, maxChars = MAX_TRANSLATE_CHUNK_CHARS): string[] {
  const chunks: string[] = [];
  const push = (piece: string): void => {
    const trimmed = piece.trim();
    if (trimmed) chunks.push(trimmed);
  };
  let rest = (text || '').replace(/\r\n/g, '\n');
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars);
    // Prefer a paragraph break, then a sentence end, then a space.
    let cut = window.lastIndexOf('\n\n');
    if (cut < maxChars / 2) cut = window.lastIndexOf('. ');
    if (cut < maxChars / 2) cut = window.lastIndexOf('\n');
    if (cut < maxChars / 2) cut = window.lastIndexOf(' ');
    if (cut <= 0) cut = maxChars;
    else if (window[cut] === ' ') cut += 1;
    else if (window.slice(cut, cut + 2) === '. ') cut += 2;
    else if (window.slice(cut, cut + 2) === '\n\n') cut += 2;
    else if (window[cut] === '\n') cut += 1;
    push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  push(rest);
  return chunks;
}

/** Overall translate timeout (A20 M47): up to 3 sequential chatOnce
 * calls at 60 s each meant ~3 min with no overall bound. 90 s total;
 * per-chunk calls are capped at the time still remaining. */
export const MAX_TRANSLATE_OVERALL_TIMEOUT_MS = 90_000;

export interface LiveTranslation {
  translatedText: string;
  targetLang: string;
  targetName: string;
  sourceChars: number;
  chunks: number;
  truncated: boolean;
  /** Chunks the model answered empty and were skipped (S03-L5, R2) —
   * the returned text is missing those passages, not garbled. */
  skippedEmptyChunks: number;
  /** Chunks that failed outright (model error / timeout, A20 M47) —
   * their passages are missing, but the chunks that DID translate are
   * still returned instead of failing the whole translation. */
  failedChunks: number;
}

/** Translate page text with the free model. Throws when the text is
 * empty or no model answers — callers surface that plainly instead
 * of returning a half-translated page. */
export async function translateText(
  text: string,
  targetLangCode: unknown,
  opts?: { overallTimeoutMs?: number },
): Promise<LiveTranslation> {
  const targetLang = normalizeTranslateLang(targetLangCode);
  const targetName = TRANSLATE_TARGET_LANGS[targetLang] || 'Bengali';
  const source = (text || '').trim();
  if (!source) throw new Error('Nothing to translate — the page has no text.');
  const capped = source.slice(0, MAX_LIVE_PAGE_TEXT_CHARS);
  const truncated = source.length > MAX_LIVE_PAGE_TEXT_CHARS;
  const chunks = splitTranslateChunks(capped);
  const chain = cheapChain();
  const out: string[] = [];
  let skippedEmptyChunks = 0;
  let failedChunks = 0;
  // A20 M47: overall deadline across all chunks (default ~90 s).
  const deadlineMs = Date.now() + Math.max(1000, opts?.overallTimeoutMs ?? MAX_TRANSLATE_OVERALL_TIMEOUT_MS);
  for (const chunk of chunks) {
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) {
      failedChunks += 1;
      continue;
    }
    let translated = '';
    try {
      const result = await chatOnce({
        system: `You are a translator. Translate the following web-page text into ${targetName}. Output ONLY the translation — no introduction, no explanation, no commentary, no quotation marks around it. Keep the same line breaks and structure. Leave URLs, numbers, and proper names as they are unless they have a natural ${targetName} translation.`,
        user: chunk,
        chain,
        maxTokens: 4000,
        timeoutMs: Math.min(60000, remainingMs),
      });
      translated = result.text;
    } catch {
      // A20 M47: a failed chunk no longer fails the whole translation
      // — keep the chunks that translated and count the failed one.
      failedChunks += 1;
      continue;
    }
    const piece = (translated || '').trim();
    // S03-L5 (R2): one empty chunk used to discard the whole
    // translation — skip the empty chunk and keep the rest instead.
    // Only when EVERY chunk comes back empty is there nothing to
    // return, and the call still throws.
    if (!piece) {
      skippedEmptyChunks += 1;
      continue;
    }
    out.push(piece);
  }
  if (out.length === 0) throw new Error('The translation came back empty.');
  return {
    translatedText: out.join('\n\n'),
    targetLang,
    targetName,
    sourceChars: capped.length,
    chunks: chunks.length,
    truncated,
    skippedEmptyChunks,
    failedChunks,
  };
}

/** Translate the live tab's visible text: read it (same capped read
 * as browser_copy_text), then translate it. */
export async function translateLivePage(sessionId: string, targetLangCode: unknown): Promise<LiveTranslation> {
  if (!sessionId) throw new Error('translateLivePage needs a session id.');
  const page = await livePageText(sessionId);
  return translateText(page.text, targetLangCode);
}
