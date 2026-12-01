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
