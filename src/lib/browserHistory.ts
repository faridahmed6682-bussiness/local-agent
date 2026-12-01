// Address history for the live browser tab (browser-parity Phase 6):
// the URLs the user / agent visited in live tabs, remembered in the
// browser's localStorage so the URL bar can offer them instead of
// retyping. Pure functions over a tiny storage interface — the panel
// passes localStorage, the tests pass a fake. Nothing leaves the
// browser: history is per-browser, never sent to the server.

/** localStorage key for the recent-address list. */
export const ADDRESS_HISTORY_KEY = 'nexus-live-browser-history';

/** How many recent addresses are kept (most recent first). */
export const MAX_ADDRESS_HISTORY = 10;

/** The storage surface the helpers need (localStorage shape). */
export interface AddressHistoryStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** A URL worth remembering: http(s) only, no about:blank, no empty
 * input. Fragments are dropped (same page, different anchor). */
export function normalizeHistoryUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  parsed.hash = '';
  return parsed.toString();
}

/** Read the stored history (most recent first). A missing / corrupt /
 * unavailable store reads as empty — history is best-effort. */
export function loadAddressHistory(store: AddressHistoryStore | null | undefined): string[] {
  if (!store) return [];
  try {
    const raw = store.getItem(ADDRESS_HISTORY_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    for (const entry of parsed) {
      const url = normalizeHistoryUrl(entry);
      if (url && !out.includes(url)) out.push(url);
      if (out.length >= MAX_ADDRESS_HISTORY) break;
    }
    return out;
  } catch {
    return [];
  }
}

/** Record a visited URL: most recent first, de-duplicated, capped at
 * MAX_ADDRESS_HISTORY. A failing store is swallowed (history is
 * best-effort) and the new list is returned either way. */
export function recordAddress(store: AddressHistoryStore | null | undefined, rawUrl: unknown): string[] {
  const url = normalizeHistoryUrl(rawUrl);
  const current = loadAddressHistory(store);
  if (!url) return current;
  const next = [url, ...current.filter((u) => u !== url)].slice(0, MAX_ADDRESS_HISTORY);
  if (store) {
    try {
      store.setItem(ADDRESS_HISTORY_KEY, JSON.stringify(next));
    } catch {
      /* history is best-effort — a full/blocked store loses nothing else */
    }
  }
  return next;
}
