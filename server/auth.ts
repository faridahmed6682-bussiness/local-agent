// Server lock — per-install bearer token for /api/* (bug-hunt 2026-11-29).
//
// The bug: NO auth on any /api/* route + open CORS — anyone with the public
// Render URL could read the key pool (GET /api/secrets), run shell
// (POST /api/tools/bash), delete files, burn quota, and read .secrets.json.
// Only /v1 (the embedded router) was authenticated.
//
// The fix: every /api/* call (except /api/health and the GitHub OAuth
// callback, which cannot carry a header) must present the
// per-install token — as an `Authorization: Bearer <token>` header or as
// the `nexus_auth` cookie set by the one-time pairing step below.
//
// The token: env SERVER_AUTH_TOKEN when set (durable — survives redeploys),
// else a boot-generated token persisted in data/.server-auth-token (0600).
// A boot-generated token is printed ONCE in the server log at startup so
// the owner can copy it (Render dashboard -> Logs) and paste it once in the
// app's lock screen; the app then stores it in localStorage and the server
// sets the HttpOnly cookie, so later loads need no paste. NOTE: on Render
// free, data/ is wiped on redeploy, so a boot-generated token changes on
// redeploy and must be re-paired — set SERVER_AUTH_TOKEN in Render env vars
// for a token that never changes.
//
// Why a paste-once step instead of a cookie issued on first visit: a cookie
// handed to any visitor is no auth at all against a direct attacker (curl
// GET / and reuse the cookie). The demonstrated attack was a direct request,
// so only a secret the attacker does not have — the token — stops it. The
// cookie here is issued ONLY after presenting that token, so it is a
// bearer credential, not a free pass.
import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import type { NextFunction, Request, Response } from 'express';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const TOKEN_FILE = path.join(DATA_DIR, '.server-auth-token');
export const SERVER_AUTH_COOKIE = 'nexus_auth';
export const SERVER_AUTH_REQUIRED_CODE = 'SERVER_AUTH_REQUIRED';

let serverAuthToken: string | null = null;

/** Resolve the token (env wins, else the persisted file, else generate). */
export async function initServerAuth(): Promise<string> {
  if (serverAuthToken) return serverAuthToken;
  const env = (process.env.SERVER_AUTH_TOKEN || '').trim();
  if (env) {
    serverAuthToken = env;
    return env;
  }
  let existing: string | null = null;
  try {
    existing = await fs.readFile(TOKEN_FILE, 'utf-8');
  } catch { /* no token file yet — generate one below */ }
  if (existing !== null) {
    const saved = existing.trim();
    if (saved.length >= 32) {
      serverAuthToken = saved;
      return saved;
    }
    // D15: a token file that exists but is too short/corrupt used to be
    // silently overwritten by the generated token below — the old value
    // vanished with no trace. Preserve it for inspection first.
    const backup = `${TOKEN_FILE}.corrupt-${String(Date.now())}`;
    await fs.rename(TOKEN_FILE, backup).catch((e: unknown) => { console.error('[auth] Could not preserve corrupt server auth token as ' + backup + ':', e); });
    console.error(`[auth] Server auth token file is corrupt (too short) — preserved as ${backup}; generating a new token. Clients must re-pair with the new token.`);
  }
  const generated = crypto.randomBytes(32).toString('hex');
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(TOKEN_FILE, generated + '\n', { encoding: 'utf-8', mode: 0o600 });
  } catch (err) {
    // The token still works for this boot (in memory), but it will change
    // on restart — say so loudly instead of failing silently.
    console.error('[auth] Could not persist the server auth token — it will change on restart:', err);
  }
  serverAuthToken = generated;
  return generated;
}

/** True when the presented token matches (constant-time). */
export function checkServerAuthToken(presented: string): boolean {
  if (!serverAuthToken || !presented) return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(serverAuthToken);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function parseCookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    // R-LOW-3: an undecodable cookie value (bad % escape) used to throw
    // out of decodeURIComponent and 500 the request — treat it as absent
    // (401) instead.
    try {
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    } catch { /* undecodable cookie — ignore it */ }
  }
  return out;
}

/** Paths under /api that must stay open: health, the pair endpoint itself,
 * and the GitHub OAuth callback. The callback stays open because a redirect
 * from github.com cannot carry an Authorization header — the one-time
 * `state` parameter protects that flow, and the token exchange itself
 * stays server-side. `/github/oauth/start` is deliberately NOT exempt:
 * it is a same-origin navigation from the paired UI, so the `nexus_auth`
 * cookie (SameSite=Strict, sent on same-site navigations) authenticates
 * it. Leaving it open let anyone with the public URL start the flow and
 * complete it with THEIR GitHub account, overwriting the stored token
 * with theirs and hijacking the site's GitHub connection. */
const AUTH_EXEMPT_PATHS = new Set([
  '/health',
  '/auth/pair',
  '/github/oauth/callback',
]);

/** Express middleware: require the per-install token on /api/*. Mounted as
 * `app.use('/api', requireServerAuth)` — req.path is relative to /api. */
export function requireServerAuth(req: Request, res: Response, next: NextFunction): void {
  if (req.method === 'OPTIONS') { next(); return; } // CORS preflight carries no auth
  if (AUTH_EXEMPT_PATHS.has(req.path)) { next(); return; }
  const auth = req.headers.authorization || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const cookie = parseCookies(req)[SERVER_AUTH_COOKIE] || '';
  if (checkServerAuthToken(bearer) || checkServerAuthToken(cookie)) { next(); return; }
  res.status(401).json({
    error: 'This server is locked — paste the per-install token once (see the lock screen, or set SERVER_AUTH_TOKEN).',
    code: SERVER_AUTH_REQUIRED_CODE,
  });
}

/** Set the auth cookie (HttpOnly, SameSite=Strict, 1 year) after pairing.
 * Same-origin only: the UI and the API are served by this same server, so
 * the cookie also authenticates EventSource streams, which cannot send an
 * Authorization header. No `Secure` flag: the site also runs over plain
 * http on localhost (Termux/dev), where a Secure cookie would never send. */
export function setServerAuthCookie(res: Response): void {
  res.cookie(SERVER_AUTH_COOKIE, serverAuthToken || '', {
    httpOnly: true,
    sameSite: 'strict',
    path: '/',
    maxAge: 365 * 24 * 60 * 60 * 1000,
  });
}

export function clearServerAuthCookie(res: Response): void {
  res.clearCookie(SERVER_AUTH_COOKIE, { path: '/' });
}
