// Google sign-in — shared session hook (user order 2026-12-06 ~00:02:
// "রেন্ডার থেকে কি সরাও আর গুগল সাইন ইন সিস্টেম করো").
//
// Google Identity Services ID-token flow: the client loads the GIS script,
// receives a one-time ID token (JWT) from Google in the browser and POSTs
// it ONCE to /api/google/signin for server-side verification. The ID token
// is NEVER stored — not in localStorage, not in state — and the client
// holds only the profile the session endpoints return, exactly like the
// GitHub button holds only { connected, login, avatarUrl, source } from
// GET /api/github/connection.
//
// One hook, one session fetch: the drawer account row, SecretsModal and the
// Dashboard Keys tab all read the same identity from here (App creates the
// hook once and passes it down) instead of each fetching the session.
//
// The session profile carries a `role: 'admin' | 'user'` (main admins:
// the two admin accounts, decided server-side from the verified email).
// The role comes from the server session response ONLY — it is never
// derived or hardcoded in the client — and is carried through so a future
// admin panel can reuse it. No admin panel is built here.

import { useState, useEffect, useCallback, useRef } from 'react';

export interface GoogleUserProfile {
  /** Stable Google account id (the ID-token `sub` claim). */
  sub?: string;
  name?: string;
  email?: string;
  picture?: string;
  /** 'admin' for the site's main admins, 'user' for everyone else.
      Server-decided, from the verified session — never set client-side. */
  role: 'admin' | 'user';
}

export interface GoogleAuthState {
  user: GoogleUserProfile | null;
  /** True while the first session probe is in flight. */
  loading: boolean;
  /** True once /api/google/config has answered that sign-in is set up. */
  configured: boolean;
  /** True while a sign-in attempt is running (GIS prompt open). */
  signingIn: boolean;
  error: string | null;
  signIn: () => Promise<void>;
  signOut: () => Promise<void>;
  refresh: () => Promise<void>;
}

const GIS_SCRIPT_SRC = 'https://accounts.google.com/gsi/client';

// Minimal local declarations for the GIS global — there is no
// @types/google-one-tap in package.json and a hand-rolled declaration
// keeps the dependency list untouched.
interface GisCredentialResponse {
  credential?: string;
}

interface GisPromptNotification {
  isNotDisplayed: () => boolean;
  isSkippedMoment: () => boolean;
  getNotDisplayedReason: () => string;
  getSkippedReason: () => string;
}

interface GisId {
  initialize: (config: {
    client_id: string;
    callback: (response: GisCredentialResponse) => void;
    nonce?: string;
    auto_select?: boolean;
  }) => void;
  prompt: (listener?: (notification: GisPromptNotification) => void) => void;
  cancel: () => void;
}

declare global {
  interface Window {
    google?: {
      accounts?: {
        id?: GisId;
      };
    };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** The session profile, narrowed from an unknown JSON payload. The role
    defaults to 'user' — only an explicit 'admin' from the server counts. */
function asGoogleUserProfile(value: unknown): GoogleUserProfile | null {
  if (!isRecord(value)) return null;
  const name = asString(value.name);
  const email = asString(value.email);
  const picture = asString(value.picture);
  const sub = asString(value.sub);
  if (!name && !email && !sub) return null;
  return {
    ...(sub ? { sub } : {}),
    ...(name ? { name } : {}),
    ...(email ? { email } : {}),
    ...(picture ? { picture } : {}),
    role: value.role === 'admin' ? 'admin' : 'user',
  };
}

async function parseJsonSafe(res: Response): Promise<unknown> {
  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('application/json')) return null;
  try {
    return (await res.json()) as unknown;
  } catch {
    return null;
  }
}

// GIS script loader — promise-cached, loads at most once per page even
// when several components ask for it. A dynamic loader (not a <script>
// tag in index.html) so the extra request only happens for sign-in.
let gisLoadPromise: Promise<GisId> | null = null;

function loadGis(): Promise<GisId> {
  if (gisLoadPromise) return gisLoadPromise;
  gisLoadPromise = new Promise<GisId>((resolve, reject) => {
    const existing = window.google?.accounts?.id;
    if (existing) {
      resolve(existing);
      return;
    }
    const script = document.createElement('script');
    script.src = GIS_SCRIPT_SRC;
    script.async = true;
    script.defer = true;
    script.onload = () => {
      const loaded = window.google?.accounts?.id;
      if (loaded) resolve(loaded);
      else reject(new Error('Google sign-in script loaded but google.accounts.id is missing'));
    };
    script.onerror = () => {
      // A failed load must be retryable (e.g. a transient network
      // failure) — clear the cached promise so the next attempt reloads.
      gisLoadPromise = null;
      reject(new Error('Google sign-in script failed to load — check the network connection and try again'));
    };
    document.head.appendChild(script);
  });
  return gisLoadPromise;
}

export function useGoogleAuth(): GoogleAuthState {
  const [user, setUser] = useState<GoogleUserProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [configured, setConfigured] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The credential callback resolves this ref: signIn() awaits the GIS
  // prompt result instead of returning as soon as the prompt opens.
  const signInSettleRef = useRef<((result: { ok: true; profile: GoogleUserProfile } | { ok: false; error: string }) => void) | null>(null);

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const res = await fetch('/api/google/connection');
      const data = await parseJsonSafe(res);
      if (isRecord(data) && data.connected === true) {
        const profile = asGoogleUserProfile(data);
        setUser(profile);
      } else {
        setUser(null);
      }
    } catch {
      // Best-effort probe, mirroring GitHubConnectButton.refresh():
      // a failed probe leaves the previous state (signed out on first load).
      setUser(null);
    }
  }, []);

  const refreshConfig = useCallback(async (): Promise<void> => {
    try {
      const res = await fetch('/api/google/config');
      const data = await parseJsonSafe(res);
      setConfigured(isRecord(data) && data.configured === true);
    } catch {
      setConfigured(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      await Promise.all([refresh(), refreshConfig()]);
      if (!cancelled) setLoading(false);
    })().catch(() => {
      if (!cancelled) setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [refresh, refreshConfig]);

  const signIn = useCallback(async (): Promise<void> => {
    if (signingIn) return;
    setError(null);
    setSigningIn(true);
    try {
      // 1. The Client ID is public by design but is served from the
      // server (never hardcoded) — same pattern as /api/github/oauth/config.
      const configRes = await fetch('/api/google/config');
      const configData = await parseJsonSafe(configRes);
      const clientId = isRecord(configData) ? asString(configData.clientId) : undefined;
      const isConfigured = isRecord(configData) && configData.configured === true;
      setConfigured(isConfigured);
      if (!isConfigured || !clientId) {
        throw new Error('Google sign-in is not set up on this server yet — the one-time Google Cloud Console step (OAuth client ID) is still pending.');
      }
      // 2. A server-minted single-use nonce, bound to this browser:
      // the ID token is only accepted when its nonce matches, so a
      // captured token cannot be replayed.
      const nonceRes = await fetch('/api/google/nonce', { method: 'POST' });
      const nonceData = await parseJsonSafe(nonceRes);
      const nonce = isRecord(nonceData) ? asString(nonceData.nonce) : undefined;
      if (!nonceRes.ok || !nonce) {
        throw new Error('Could not start Google sign-in — the server did not issue a sign-in nonce.');
      }
      // 3. GIS prompt (user gesture — this call runs inside the click
      // handler). The credential callback below exchanges the token.
      const gis = await loadGis();
      const result = await new Promise<{ ok: true; profile: GoogleUserProfile } | { ok: false; error: string }>((resolve) => {
        signInSettleRef.current = resolve;
        gis.initialize({
          client_id: clientId,
          nonce,
          auto_select: false,
          callback: (response) => {
            const credential = response.credential;
            if (!credential) {
              signInSettleRef.current?.({ ok: false, error: 'Google did not return a sign-in credential.' });
              signInSettleRef.current = null;
              return;
            }
            // The ID token is POSTed once for the server exchange and
            // never stored anywhere on the client.
            fetch('/api/google/signin', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ credential }),
            })
              .then(async (res) => {
                const data = await parseJsonSafe(res);
                if (!res.ok) {
                  const message = isRecord(data) && typeof data.error === 'string' ? data.error : 'Google sign-in failed on the server.';
                  throw new Error(message);
                }
                const profile = asGoogleUserProfile(data);
                if (!profile) throw new Error('Google sign-in succeeded but the server returned no profile.');
                return profile;
              })
              .then((profile) => {
                signInSettleRef.current?.({ ok: true, profile });
                signInSettleRef.current = null;
              })
              .catch((err: unknown) => {
                signInSettleRef.current?.({ ok: false, error: err instanceof Error ? err.message : 'Google sign-in failed.' });
                signInSettleRef.current = null;
              });
          },
        });
        gis.prompt((notification) => {
          if (notification.isNotDisplayed() || notification.isSkippedMoment()) {
            const reason = notification.isNotDisplayed()
              ? notification.getNotDisplayedReason()
              : notification.getSkippedReason();
            signInSettleRef.current?.({ ok: false, error: `Google sign-in prompt could not be shown (${reason || 'dismissed'}). Try again, or check that third-party cookies are allowed for this site.` });
            signInSettleRef.current = null;
          }
        });
      });
      if (!result.ok) throw new Error(result.error);
      setUser(result.profile);
      void refreshConfig();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Google sign-in failed.');
    } finally {
      setSigningIn(false);
      signInSettleRef.current = null;
    }
  }, [signingIn, refreshConfig]);

  // Sign-out mirrors GitHubConnectButton.disconnect(): on failure, stay
  // signed in and show the error — a failed disconnect must not claim a
  // sign-out. Nothing is cleared from localStorage for the session
  // itself (nothing was stored); the per-account key list is server-side.
  const signOut = useCallback(async (): Promise<void> => {
    setError(null);
    try {
      const res = await fetch('/api/google/disconnect', { method: 'POST' });
      const data = await parseJsonSafe(res).catch(() => null);
      if (!res.ok) {
        const message = isRecord(data) && typeof data.error === 'string' ? data.error : 'Failed to sign out of Google';
        throw new Error(message);
      }
      setUser(null);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to sign out of Google');
      throw err;
    }
  }, []);

  return { user, loading, configured, signingIn, error, signIn, signOut, refresh };
}
