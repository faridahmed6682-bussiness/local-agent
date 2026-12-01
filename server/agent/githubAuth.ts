// GitHub one-click connect — OAuth App flow + PAT fallback.
//
// Token storage: AES-256-GCM encrypted at rest in data/github-token.enc.json.
// The encryption key comes from env GITHUB_TOKEN_ENCRYPTION_KEY (64 hex chars
// or base64 32 bytes) or, if unset, a machine-local key generated once and kept
// in data/github-enc-key (never committed — data/ is gitignored). On Render
// free the disk is ephemeral, so a redeploy may require reconnecting once;
// that is by design and is documented in the README.
// The token value is NEVER logged, NEVER returned by any endpoint, and NEVER
// embedded in a URL (unlike the legacy /api/github/sync git-remote approach).
import crypto from 'node:crypto';
import fs from 'fs/promises';
import path from 'path';
import { Octokit } from 'octokit';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const TOKEN_FILE = path.join(DATA_DIR, 'github-token.enc.json');
const KEY_FILE = path.join(DATA_DIR, 'github-enc-key');

export type GitHubTokenSource = 'oauth' | 'pat' | 'env';

export interface GitHubConnectionMeta {
  source: GitHubTokenSource;
  login: string;
  avatarUrl?: string;
  createdAt: string;
}

interface StoredTokenFile {
  iv: string;
  tag: string;
  data: string;
  meta: GitHubConnectionMeta;
}

// ---------------------------------------------------------------------------
// Encryption key
// ---------------------------------------------------------------------------

function parseKey(value: string): Buffer | null {
  const v = value.trim();
  try {
    if (/^[0-9a-fA-F]{64}$/.test(v)) return Buffer.from(v, 'hex');
    const b = Buffer.from(v, 'base64');
    if (b.length === 32) return b;
  } catch {
    return null;
  }
  return null;
}

async function getEncryptionKey(): Promise<Buffer> {
  const envKey = process.env.GITHUB_TOKEN_ENCRYPTION_KEY;
  if (envKey) {
    const parsed = parseKey(envKey);
    if (parsed) return parsed;
    console.warn('[github-auth] GITHUB_TOKEN_ENCRYPTION_KEY is set but not a 32-byte hex/base64 value; ignoring it.');
  }
  await fs.mkdir(DATA_DIR, { recursive: true });
  let existing: string | null = null;
  try {
    existing = await fs.readFile(KEY_FILE, 'utf-8');
  } catch {
    // no key file yet — generate one below
  }
  if (existing !== null) {
    const parsed = parseKey(existing);
    if (parsed) return parsed;
    // D15: a key file that exists but is unparseable used to be silently
    // overwritten by the generated key below — and every token encrypted
    // with the old key became undecryptable with no trace. Preserve it.
    const backup = `${KEY_FILE}.corrupt-${String(Date.now())}`;
    await fs.rename(KEY_FILE, backup).catch((e: unknown) => { console.error('[github-auth] Could not preserve corrupt encryption key as ' + backup + ':', e); });
    console.error(`[github-auth] GitHub encryption key file is corrupt (unparseable) — preserved as ${backup}; generating a new key. Any stored GitHub token encrypted with the old key can no longer be decrypted and must be reconnected.`);
  }
  const generated = crypto.randomBytes(32);
  await fs.writeFile(KEY_FILE, generated.toString('hex'), { mode: 0o600 });
  return generated;
}

function encryptToken(key: Buffer, token: string): { iv: string; tag: string; data: string } {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

function decryptToken(key: Buffer, stored: StoredTokenFile): string {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(stored.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(stored.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(stored.data, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

// ---------------------------------------------------------------------------
// Store / read / delete
// ---------------------------------------------------------------------------

export async function storeGitHubToken(
  token: string,
  source: 'oauth' | 'pat',
): Promise<GitHubConnectionMeta> {
  const octokit = new Octokit({ auth: token });
  const { data: user } = await octokit.rest.users.getAuthenticated();
  const meta: GitHubConnectionMeta = {
    source,
    login: user.login,
    avatarUrl: user.avatar_url,
    createdAt: new Date().toISOString(),
  };
  const key = await getEncryptionKey();
  const enc = encryptToken(key, token);
  await fs.mkdir(DATA_DIR, { recursive: true });
  const file: StoredTokenFile = { ...enc, meta };
  await fs.writeFile(TOKEN_FILE, JSON.stringify(file, null, 2), { mode: 0o600 });
  return meta;
}

/** Last stored-token read failure, if any (null = no token file, or the
 * last read succeeded). Set by readStoredGitHubToken on a parse/decrypt
 * failure — surfaced in /api/github/status instead of a silent null. */
let lastTokenReadError: string | null = null;
export function getGitHubTokenReadError(): string | null {
  return lastTokenReadError;
}

export async function readStoredGitHubToken(): Promise<{ token: string; meta: GitHubConnectionMeta } | null> {
  let raw: string;
  try {
    raw = await fs.readFile(TOKEN_FILE, 'utf-8');
  } catch {
    // No stored token yet — not an error.
    lastTokenReadError = null;
    return null;
  }
  try {
    const stored = JSON.parse(raw) as StoredTokenFile;
    const key = await getEncryptionKey();
    const token = decryptToken(key, stored);
    lastTokenReadError = null;
    return { token, meta: stored.meta };
  } catch (err) {
    // D15: a stored token that cannot be decrypted used to return null
    // silently — the UI just said "not connected" while a token file sat
    // there unreadable. Record the failure loudly and surface it via
    // getGitHubTokenReadError() / /api/github/status instead.
    lastTokenReadError = 'Stored GitHub token could not be decrypted (key changed or file corrupt). Reconnect GitHub.';
    console.error('[github-auth] Stored GitHub token is unreadable — decryption failed:', err);
    return null;
  }
}

export async function deleteStoredGitHubToken(): Promise<void> {
  try {
    await fs.unlink(TOKEN_FILE);
  } catch {
    // already gone
  }
}

/** Preferred token: the one-click connected token first, GITHUB_TOKEN env as fallback. */
export async function getGitHubToken(): Promise<{ token: string; source: GitHubTokenSource } | null> {
  const stored = await readStoredGitHubToken();
  if (stored) return { token: stored.token, source: stored.meta.source };
  const envToken = process.env.GITHUB_TOKEN;
  if (envToken) return { token: envToken, source: 'env' };
  return null;
}

export async function getGitHubConnection(): Promise<
  | { connected: true; source: GitHubTokenSource; login: string; avatarUrl?: string; createdAt?: string }
  | { connected: false; error?: string }
> {
  const stored = await readStoredGitHubToken();
  if (stored) {
    return {
      connected: true,
      source: stored.meta.source,
      login: stored.meta.login,
      avatarUrl: stored.meta.avatarUrl,
      createdAt: stored.meta.createdAt,
    };
  }
  // D15: a stored token that failed to decrypt is a real problem, not
  // "not connected" — surface it so the UI can say so.
  if (lastTokenReadError) {
    return { connected: false, error: lastTokenReadError };
  }
  const envToken = process.env.GITHUB_TOKEN;
  if (envToken) {
    try {
      const octokit = new Octokit({ auth: envToken });
      const { data: user } = await octokit.rest.users.getAuthenticated();
      return { connected: true, source: 'env', login: user.login, avatarUrl: user.avatar_url };
    } catch {
      return { connected: false };
    }
  }
  return { connected: false };
}

// ---------------------------------------------------------------------------
// OAuth App flow
// ---------------------------------------------------------------------------

export function isOAuthConfigured(): boolean {
  return Boolean(process.env.GITHUB_OAUTH_CLIENT_ID && process.env.GITHUB_OAUTH_CLIENT_SECRET);
}

/**
 * Absolute OAuth callback URL. Fallback chain (R-HIGH-1):
 *   APP_URL → RENDER_EXTERNAL_URL → https://<request Host> → Origin.
 * Never rely on `Origin` for a navigation/redirect flow — browsers often
 * omit it on top-level navigations, and it is the least trustworthy of
 * the three. The Host header is used ONLY to build this absolute URL,
 * never for anything else. Localhost hosts get http://, anything else
 * gets https://.
 */
export function getOAuthCallbackUrl(reqOrigin: string, reqHost?: string): string {
  const appUrl = (process.env.APP_URL || '').replace(/\/$/, '');
  if (appUrl) return `${appUrl}/api/github/oauth/callback`;
  const renderUrl = (process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
  if (renderUrl) return `${renderUrl}/api/github/oauth/callback`;
  const host = (reqHost || '').trim();
  if (host) {
    const scheme = host.startsWith('localhost') || host.startsWith('127.0.0.1') ? 'http' : 'https';
    return `${scheme}://${host}/api/github/oauth/callback`;
  }
  const origin = (reqOrigin || '').replace(/\/$/, '');
  if (/^https?:\/\//i.test(origin)) return `${origin}/api/github/oauth/callback`;
  return '/api/github/oauth/callback';
}

// One-time state values (10 min expiry) to prevent CSRF on the callback.
// R-LOW-10: states live in memory AND in data/github-oauth-states.json,
// so a server restart between /oauth/start and /oauth/callback does not
// invalidate the state. Expired entries are pruned on every call.
const STATES_FILE = path.join(DATA_DIR, 'github-oauth-states.json');
const oauthStates = new Map<string, number>();
let oauthStatesLoadPromise: Promise<void> | null = null;

async function loadOAuthStates(): Promise<void> {
  if (!oauthStatesLoadPromise) {
    oauthStatesLoadPromise = (async () => {
      try {
        const raw = await fs.readFile(STATES_FILE, 'utf-8');
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          const now = Date.now();
          for (const [s, exp] of Object.entries(parsed)) {
            if (typeof exp === 'number' && exp > now) oauthStates.set(s, exp);
          }
        }
      } catch {
        // No persisted states yet (or corrupt — start empty; a corrupt
        // states file only costs a re-click on the connect button).
      }
    })();
  }
  await oauthStatesLoadPromise;
}

function pruneOAuthStates(): void {
  const now = Date.now();
  for (const [s, exp] of oauthStates) {
    if (exp <= now) oauthStates.delete(s);
  }
}

async function persistOAuthStates(): Promise<void> {
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const obj: Record<string, number> = {};
    const now = Date.now();
    for (const [s, exp] of oauthStates) {
      if (exp > now) obj[s] = exp;
    }
    const tmp = `${STATES_FILE}.tmp-${String(process.pid)}`;
    await fs.writeFile(tmp, JSON.stringify(obj), 'utf-8');
    await fs.rename(tmp, STATES_FILE);
  } catch (e) {
    console.error('[github-auth] Failed to persist OAuth states:', e);
  }
}

export async function newOAuthState(): Promise<string> {
  await loadOAuthStates();
  pruneOAuthStates();
  const state = crypto.randomBytes(24).toString('hex');
  oauthStates.set(state, Date.now() + 10 * 60 * 1000);
  await persistOAuthStates();
  return state;
}

export async function consumeOAuthState(state: string): Promise<boolean> {
  await loadOAuthStates();
  pruneOAuthStates();
  const expiry = oauthStates.get(state);
  oauthStates.delete(state);
  await persistOAuthStates();
  return Boolean(expiry && expiry > Date.now());
}

export function buildAuthorizeUrl(callbackUrl: string, state: string): string {
  const params = new URLSearchParams({
    client_id: process.env.GITHUB_OAUTH_CLIENT_ID || '',
    redirect_uri: callbackUrl,
    scope: 'repo',
    state,
  });
  return `https://github.com/login/oauth/authorize?${params.toString()}`;
}

export async function exchangeCodeForToken(code: string, redirectUri: string): Promise<string> {
  const res = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: process.env.GITHUB_OAUTH_CLIENT_ID,
      client_secret: process.env.GITHUB_OAUTH_CLIENT_SECRET,
      code,
      redirect_uri: redirectUri,
    }),
  });
  // R-LOW-9: a non-JSON error body (e.g. an HTML error page) used to
  // throw a raw SyntaxError from res.json() — parse leniently and throw
  // the HTTP status instead, so the caller gets a usable message.
  const body = (await res.json().catch(() => null)) as { access_token?: string; error?: string; error_description?: string } | null;
  if (!res.ok || !body?.access_token) {
    throw new Error(body?.error_description || body?.error || `GitHub token exchange failed (HTTP ${String(res.status)})`);
  }
  return body.access_token;
}

/**
 * Revoke an OAuth App token at GitHub (DELETE /applications/:client_id/token).
 * PATs cannot be revoked via the API — the caller must tell the user to delete
 * the PAT in GitHub Settings. Returns true when GitHub confirmed revocation.
 */
export async function revokeOAuthToken(token: string): Promise<boolean> {
  const clientId = process.env.GITHUB_OAUTH_CLIENT_ID;
  const clientSecret = process.env.GITHUB_OAUTH_CLIENT_SECRET;
  if (!clientId || !clientSecret) return false;
  try {
    const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    const res = await fetch(
      `https://api.github.com/applications/${encodeURIComponent(clientId)}/token`,
      {
        method: 'DELETE',
        headers: {
          Authorization: `Basic ${basic}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        body: JSON.stringify({ access_token: token }),
      },
    );
    return res.status === 204;
  } catch {
    return false;
  }
}
