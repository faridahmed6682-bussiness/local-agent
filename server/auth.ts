import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';
import { isOwnerPairing, isPairingRevoked } from './agent/pairingRegistry.ts';

export const SERVER_AUTH_COOKIE = 'nexus_auth';
export const PAIRING_ID_COOKIE = 'nexus_pair_id';
export const SERVER_AUTH_REQUIRED_CODE = 'SERVER_AUTH_REQUIRED';

const COOKIE_MAX_AGE_MS = 365 * 24 * 60 * 60 * 1000;
const PAIRING_ID_RE = /^[0-9a-f]{32}$/;

const AUTH_EXEMPT_PATHS = new Set([
  '/health',
  '/api/health',
  '/auth/pair',
  '/api/auth/pair',
  '/github/oauth/callback',
  '/api/github/oauth/callback',
]);

let cachedToken: string | null = null;

function tokenFilePath(): string {
  return path.join(path.resolve(process.cwd(), 'data'), '.server-auth-token');
}

function readOrInitTokenSync(): string {
  const envTok = (process.env.SERVER_AUTH_TOKEN || '').trim();
  if (envTok) {
    cachedToken = envTok;
    return envTok;
  }
  if (cachedToken) return cachedToken;
  const file = tokenFilePath();
  try {
    if (existsSync(file)) {
      const stored = readFileSync(file, 'utf-8').trim();
      if (stored.length >= 32) {
        cachedToken = stored;
        return stored;
      }
    }
  } catch { /* fall through */ }
  const fresh = crypto.randomBytes(32).toString('hex');
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, fresh, { mode: 0o600 });
  } catch { /* ignore in read-only env */ }
  cachedToken = fresh;
  return fresh;
}

export async function initServerAuth(): Promise<string> {
  const envTok = (process.env.SERVER_AUTH_TOKEN || '').trim();
  if (envTok) {
    cachedToken = envTok;
    return envTok;
  }
  const file = tokenFilePath();
  try {
    const stored = (await fs.readFile(file, 'utf-8')).trim();
    if (stored.length >= 32) {
      cachedToken = stored;
      return stored;
    }
  } catch { /* generate below */ }
  const fresh = crypto.randomBytes(32).toString('hex');
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, fresh, { mode: 0o600 });
  } catch { /* ignore */ }
  cachedToken = fresh;
  return fresh;
}

export function getServerAuthToken(): string {
  return readOrInitTokenSync();
}

export function timingSafeTokenEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, 'utf-8');
  const bufB = Buffer.from(b, 'utf-8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function checkServerAuthToken(token?: string | null): boolean {
  if (!token || typeof token !== 'string') return false;
  return timingSafeTokenEqual(token.trim(), getServerAuthToken());
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header || typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    let val = part.slice(eq + 1).trim();
    if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export function extractRequestAuthToken(req: { headers?: Record<string, string | string[] | undefined> }): string | null {
  const headers = req.headers || {};
  const authHeader = typeof headers.authorization === 'string' ? headers.authorization : '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  const cookieHeader = typeof headers.cookie === 'string' ? headers.cookie : undefined;
  const cookies = parseCookies(cookieHeader);
  if (cookies[SERVER_AUTH_COOKIE]) return cookies[SERVER_AUTH_COOKIE];
  return null;
}

export function requireServerAuth(req: Request, res: Response, next: NextFunction): void {
  const reqPath = (req.path || '').split('?')[0];
  const origPath = (req.originalUrl || '').split('?')[0];
  if (AUTH_EXEMPT_PATHS.has(reqPath) || AUTH_EXEMPT_PATHS.has(origPath)) {
    next();
    return;
  }
  const token = extractRequestAuthToken(req as { headers?: Record<string, string | string[] | undefined> });
  if (checkServerAuthToken(token)) {
    next();
    return;
  }
  res.status(401).json({
    success: false,
    error: 'Authentication required. Enter your server token to pair this browser.',
    code: SERVER_AUTH_REQUIRED_CODE,
  });
}

export function setServerAuthCookie(res: Response): void {
  res.cookie(SERVER_AUTH_COOKIE, getServerAuthToken(), {
    httpOnly: true,
    sameSite: 'strict',
    path: '/',
    maxAge: COOKIE_MAX_AGE_MS,
  });
}

export function clearServerAuthCookie(res: Response): void {
  res.clearCookie(SERVER_AUTH_COOKIE, { path: '/' });
}

export function resolvePairingId(req: { headers?: Record<string, string | string[] | undefined> }): string | null {
  const headers = req.headers || {};
  const cookieHeader = typeof headers.cookie === 'string' ? headers.cookie : undefined;
  const cookies = parseCookies(cookieHeader);
  const fromCookie = (cookies[PAIRING_ID_COOKIE] || '').trim();
  if (PAIRING_ID_RE.test(fromCookie)) return fromCookie;
  const fromHeader = (typeof headers['x-nexus-pairing'] === 'string' ? headers['x-nexus-pairing'] : '').trim();
  if (PAIRING_ID_RE.test(fromHeader)) return fromHeader;
  return null;
}

export function setPairingIdCookie(req: Request, res: Response): string {
  const existing = resolvePairingId(req as { headers?: Record<string, string | string[] | undefined> });
  const pairingId = existing && !isPairingRevoked(existing)
    ? existing
    : crypto.randomBytes(16).toString('hex');
  res.cookie(PAIRING_ID_COOKIE, pairingId, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: COOKIE_MAX_AGE_MS,
  });
  return pairingId;
}

export function clearPairingIdCookie(res: Response): void {
  res.clearCookie(PAIRING_ID_COOKIE, { path: '/' });
}

export function isOwnerRequest(req: { headers?: Record<string, string | string[] | undefined> }): boolean {
  const pairingId = resolvePairingId(req);
  if (!pairingId) return false;
  if (isPairingRevoked(pairingId)) return false;
  return isOwnerPairing(pairingId);
}
