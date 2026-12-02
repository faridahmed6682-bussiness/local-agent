// Server-lock client support (bug-hunt 2026-11-29: /api/* now requires the
// per-install token — see server/auth.ts).
//
// How it works:
// - The token is pasted ONCE in the lock screen (ServerLock.tsx) and stored
//   in localStorage; the server also sets the HttpOnly `nexus_auth` cookie
//   on pairing, which authenticates even EventSource streams (the live
//   browser frame stream) that cannot send an Authorization header.
// - installServerAuthFetch() wraps window.fetch ONCE (called from main.tsx):
//   every same-origin /api/* request gets `Authorization: Bearer <token>`
//   when a token is stored, and a 401 with code SERVER_AUTH_REQUIRED pops
//   the lock screen via the 'nexus:auth-required' window event.
// - The token is never logged and never sent to any other origin.
const TOKEN_KEY = 'nexus_server_token';
export const SERVER_AUTH_REQUIRED_CODE = 'SERVER_AUTH_REQUIRED';

export function getServerToken(): string {
  try {
    return localStorage.getItem(TOKEN_KEY) || '';
  } catch {
    return '';
  }
}

export function setServerToken(token: string): void {
  try {
    localStorage.setItem(TOKEN_KEY, token);
  } catch { /* private mode — the cookie still authenticates this session */ }
}

export function clearServerToken(): void {
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch { /* ignore */ }
}

/** Pair this browser with the server lock: POST the token once; the server
 * verifies it and sets the HttpOnly cookie. Returns true on success. */
export async function pairServerToken(token: string): Promise<boolean> {
  const res = await fetch('/api/auth/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: token.trim() }),
  });
  if (!res.ok) return false;
  setServerToken(token.trim());
  return true;
}

// R4 S05 H1: the boolean pair result hid the one fact the "Pair this
// browser" button needs — whether the pairing actually claimed owner
// access. The server answers that now (POST /api/auth/pair returns the
// pairing id + isOwner), so the detailed variant reports it instead of
// letting the button claim success it cannot deliver.
export interface PairResult {
  ok: boolean;
  /** True when this pairing holds owner powers (first pair, or adopted). */
  isOwner?: boolean;
  /** This browser's pairing id (32 hex chars) — stored locally so the
   * pairings list can tag "This browser". The id itself is not a secret
   * (it rides in the pairing cookie), but it is never rendered in full. */
  pairingId?: string;
}

const OWN_PAIRING_ID_KEY = 'nexus_pairing_id';

export function getOwnPairingId(): string {
  try {
    return localStorage.getItem(OWN_PAIRING_ID_KEY) || '';
  } catch {
    return '';
  }
}

function setOwnPairingId(id: string): void {
  try {
    if (id) localStorage.setItem(OWN_PAIRING_ID_KEY, id);
  } catch { /* private mode — the list just won't tag this browser */ }
}

export async function pairServerTokenDetailed(token: string): Promise<PairResult> {
  let res: Response;
  try {
    res = await fetch('/api/auth/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: token.trim() }),
    });
  } catch {
    return { ok: false };
  }
  if (!res.ok) return { ok: false };
  setServerToken(token.trim());
  let data: unknown = null;
  try {
    data = await res.json();
  } catch { /* non-JSON success body — pair still succeeded */ }
  const rec = (typeof data === 'object' && data !== null) ? data as Record<string, unknown> : {};
  const pairingId = typeof rec.pairingId === 'string' ? rec.pairingId : '';
  const isOwner = typeof rec.isOwner === 'boolean' ? rec.isOwner : undefined;
  if (pairingId) setOwnPairingId(pairingId);
  return { ok: true, isOwner, pairingId: pairingId || undefined };
}

/** One paired browser, as the owner sees it in Settings. Ids + owner
 * state + last-seen only — never tokens or secrets. */
export interface PairingInfo {
  id: string;
  createdAt: number;
  lastSeenAt: number;
  isOwner: boolean;
}

/** GET /api/auth/pairings — owner-only. Resolves with the list, or
 * rejects with an Error whose message is 'not-owner' when the caller
 * is paired but not an owner (HTTP 403), so the UI can say so plainly
 * instead of showing a generic failure. */
export async function fetchPairings(): Promise<PairingInfo[]> {
  const res = await fetch('/api/auth/pairings');
  if (res.status === 403) throw new Error('not-owner');
  if (!res.ok) throw new Error(`Pairings list failed (HTTP ${String(res.status)})`);
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    throw new Error('Pairings list was not JSON');
  }
  const rec = (typeof data === 'object' && data !== null) ? data as Record<string, unknown> : {};
  if (!Array.isArray(rec.pairings)) throw new Error('Pairings list was not JSON');
  return rec.pairings as PairingInfo[];
}

/** POST /api/auth/pairings/:id/adopt-owner — owner-only. Promotes a
 * paired browser into the owner set, so its Verify/Lint/Install and
 * other owner-only routes stop 403ing. The adopted browser picks the
 * powers up on its next request — no reload needed there. */
export async function adoptPairing(id: string): Promise<boolean> {
  const res = await fetch(`/api/auth/pairings/${encodeURIComponent(id)}/adopt-owner`, { method: 'POST' });
  return res.ok;
}

/** GET /api/auth/me — this browser's own pairing id + owner state, so
 * the UI can tell (without the pairings list) whether this browser is
 * an owner, and tag itself in the list. Never reveals other pairings. */
export async function fetchOwnPairingStatus(): Promise<{ pairingId: string | null; isOwner: boolean }> {
  const res = await fetch('/api/auth/me');
  if (!res.ok) return { pairingId: getOwnPairingId() || null, isOwner: false };
  try {
    const data = await res.json() as { pairingId?: unknown; isOwner?: unknown };
    const pairingId = typeof data.pairingId === 'string' ? data.pairingId : null;
    if (pairingId) setOwnPairingId(pairingId);
    return { pairingId, isOwner: data.isOwner === true };
  } catch {
    return { pairingId: getOwnPairingId() || null, isOwner: false };
  }
}

let fetchWrapped = false;

/** Install the fetch wrapper (idempotent). Only same-origin /api/* calls
 * get the header; external fetches are untouched. */
export function installServerAuthFetch(): void {
  if (fetchWrapped || typeof window === 'undefined' || typeof window.fetch !== 'function') return;
  fetchWrapped = true;
  const origFetch = window.fetch.bind(window);
  const wrappedFetch: typeof window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    let isApi = false;
    try {
      const parsed = new URL(url, window.location.origin);
      isApi = parsed.origin === window.location.origin && parsed.pathname.startsWith('/api/');
    } catch { /* relative URL that failed to parse — leave untouched */ }
    let nextInit = init;
    if (isApi) {
      const token = getServerToken();
      if (token) {
        const headers = new Headers(init?.headers);
        if (!headers.has('Authorization')) headers.set('Authorization', `Bearer ${token}`);
        nextInit = { ...init, headers };
      }
    }
    const res = await origFetch(input, nextInit);
    if (res.status === 401 && isApi) {
      // Peek at the error body without consuming it (clone): only the
      // server-lock 401 pops the lock screen, not other 401s.
      try {
        const body: unknown = await res.clone().json();
        if (typeof body === 'object' && body !== null && 'code' in body && body.code === SERVER_AUTH_REQUIRED_CODE) {
          window.dispatchEvent(new CustomEvent('nexus:auth-required'));
        }
      } catch { /* non-JSON 401 — not the lock screen's business */ }
    }
    return res;
  };

  try {
    const desc = Object.getOwnPropertyDescriptor(window, 'fetch');
    if (desc && !desc.configurable) {
      if (desc.writable || desc.set) {
        window.fetch = wrappedFetch;
      }
      return;
    }
    // Use defineProperty rather than direct assignment so a getter-only
    // fetch on Window or Window.prototype (e.g. iframe shims) is shadowed
    // cleanly without throwing "which has only a getter".
    Object.defineProperty(window, 'fetch', {
      value: wrappedFetch,
      writable: true,
      configurable: true,
      enumerable: desc?.enumerable ?? true,
    });
  } catch {
    // Host runtime prevents overriding window.fetch; keep app booting and
    // rely on the HttpOnly cookie set by /api/auth/pair.
  }
}
