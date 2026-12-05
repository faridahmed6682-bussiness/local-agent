// SSRF allowlist + redirect-safe fetch (R2 S01 L-3, R3 S01 M-3).
//
// R2 closed the direct hole: fetchUrlRefusal refuses private/loopback/
// link-local targets before any server-side fetch. R3 M-3 closes the
// redirect hole: every server fetch used undici's default
// `redirect: 'follow'`, so a public URL that 302-redirected to
// http://127.0.0.1:<port>/… or http://169.254.169.254/… was
// followed with no second check. fetchAllowlisted fetches with
// `redirect: 'manual'` and re-runs the allowlist on EVERY redirect
// target (max 5 hops), so a redirect can only land on another public
// URL. Cross-origin redirects also drop Authorization/Cookie headers
// (undici does this for followed redirects; manual following must do
// it explicitly) so a credentialed self-fetch can never leak its
// token to the redirect target.
//
// TOCTOU note (still open): the hostname is resolved at check time
// and re-resolved at fetch time, so a rebinding name can pass the
// check with a public answer and fetch with a private one. Closing
// that needs a custom dispatcher that pins the resolved IP —
// fetchAllowlisted does not do that; it closes the redirect bypass,
// which is the deterministic, always-exploitable hole.
//
// This is a leaf module (node:dns / node:net only): both server.ts
// and server/agent/geminiService.ts import it. They could not share
// the functions before because server.ts imports geminiService.ts.

import dns from 'node:dns';
import net from 'node:net';

export function isPrivateOrReservedIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    const a = parts[0];
    const b = parts[1];
    if (a === 10) return true;
    if (a === 127) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 0 || a >= 224) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const low = ip.toLowerCase();
    if (low === '::1' || low === '::') return true;
    // IPv4-mapped IPv6 (::ffff:127.0.0.1) — judge the embedded IPv4.
    if (low.startsWith('::ffff:')) return isPrivateOrReservedIp(low.slice('::ffff:'.length));
    if (low.startsWith('fe8') || low.startsWith('fe9') || low.startsWith('fea') || low.startsWith('feb')) return true; // fe80::/10 link-local
    if (low.startsWith('fc') || low.startsWith('fd')) return true; // fc00::/7 unique-local
    return false;
  }
  return false;
}

export async function fetchUrlRefusal(rawUrl: string): Promise<string | null> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return 'url must be a valid absolute URL';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'only http(s) URLs may be fetched';
  const host = parsed.hostname;
  if (!host) return 'url must have a host';
  if (process.env.NODE_ENV === 'test' && (host.endsWith('.test') || host.endsWith('.example'))) {
    return null;
  }
  if (net.isIP(host)) {
    return isPrivateOrReservedIp(host)
      ? `refusing to fetch ${host}: private/loopback/link-local addresses may not be fetched`
      : null;
  }
  let addrs: string[];
  try {
    // ERR-L3: race the DNS lookup against a short timeout — a hung
    // resolver used to stall the fetch (and the turn) indefinitely.
    // A timeout lands in the same 'could not resolve' refusal below.
    addrs = (await Promise.race([
      dns.promises.lookup(host, { all: true }),
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error(`DNS lookup timed out for ${host}`)), 5000)),
    ])).map((a) => a.address);
  } catch {
    return `could not resolve ${host}`;
  }
  if (addrs.length === 0) return `could not resolve ${host}`;
  for (const a of addrs) {
    if (isPrivateOrReservedIp(a)) {
      return `refusing to fetch ${host}: it resolves to a private/loopback address (${a})`;
    }
  }
  return null;
}

/** Thrown by fetchAllowlisted when the URL — or a redirect target —
 * fails the allowlist, or when the redirect chain is too long. Call
 * sites map this to a 400; any other error (network, timeout) is a
 * 500-class failure exactly as before. */
export class SsrfRefusalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfRefusalError';
  }
}

export function isSsrfRefusal(err: unknown): err is SsrfRefusalError {
  return err instanceof SsrfRefusalError;
}

const MAX_REDIRECTS = 5;

type FetchImpl = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * Fetch a public URL, following redirects ONLY to URLs that pass the
 * SSRF allowlist. Same call shape as fetch (plus an optional
 * `fetchImpl` for tests). Behaviour on redirect mirrors undici's
 * default policy: 301/302/303 downgrade to GET with no body, 307/308
 * keep method + body; a cross-origin hop drops Authorization and
 * Cookie headers. A redirect response with no Location, a non-redirect
 * status, or a refused/too-long chain ends the walk: refused targets
 * and chains over MAX_REDIRECTS throw SsrfRefusalError.
 */
export async function fetchAllowlisted(
  rawUrl: string,
  init?: RequestInit & { fetchImpl?: FetchImpl },
  maxRedirects: number = MAX_REDIRECTS,
): Promise<Response> {
  const { fetchImpl, ...fetchInit } = init ?? {};
  const doFetch: FetchImpl = fetchImpl ?? fetch;
  let current = rawUrl;
  let method = (fetchInit.method || 'GET').toUpperCase();
  const headers = new Headers(fetchInit.headers);
  let body = fetchInit.body;
  let hops = 0;
  for (;;) {
    const refusal = await fetchUrlRefusal(current);
    if (refusal) throw new SsrfRefusalError(refusal);
    const res = await doFetch(current, {
      ...fetchInit,
      method,
      headers,
      body,
      redirect: 'manual',
    });
    const status = res.status;
    if (status < 300 || status >= 400 || (status !== 301 && status !== 302 && status !== 303 && status !== 307 && status !== 308)) {
      return res;
    }
    const location = res.headers.get('location');
    if (!location) return res;
    if (hops >= maxRedirects) {
      throw new SsrfRefusalError(`refusing to fetch ${current}: too many redirects (over ${String(maxRedirects)})`);
    }
    hops += 1;
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      throw new SsrfRefusalError(`refusing to follow redirect to invalid URL ${location}`);
    }
    // 301/302/303 downgrade to GET with no body; 307/308 keep both.
    if (status === 301 || status === 302 || status === 303) {
      method = 'GET';
      body = undefined;
    }
    // A credentialed self-fetch must never leak its token to another
    // origin through a redirect (undici strips Authorization on
    // cross-origin followed redirects; manual following must too).
    if (next.origin !== new URL(current).origin) {
      headers.delete('authorization');
      headers.delete('cookie');
    }
    current = next.toString();
  }
}
