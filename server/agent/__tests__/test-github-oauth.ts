// GitHub OAuth "Connect GitHub" tests — authorize flow + server-lock hardening.
//
// Run: npx tsx server/agent/__tests__/test-github-oauth.ts
// Exit 0 on pass, non-zero on failure.
//
// Pins (no live GitHub needed — the token exchange is tested against a
// stubbed fetch, and the token store is never touched):
//   - requireServerAuth: /github/oauth/start needs the paired token
//     (Bearer or cookie) — an unauthenticated start is 401. Anyone with
//     the public URL could otherwise start the flow and complete it with
//     THEIR GitHub account, overwriting the stored token with theirs and
//     hijacking the site's GitHub connection. /github/oauth/callback
//     stays open (GitHub's redirect cannot carry the site token; the
//     one-time state protects it), as does /health. A no-Origin OPTIONS
//     request is 401 by design (A20-H1: no blanket OPTIONS bypass);
//     legitimate preflights carry Origin and are terminated by the CORS
//     middleware in server.ts before auth ever runs.
//   - OAuth state: unique values, consume-once, unknown states rejected.
//   - buildAuthorizeUrl: github.com authorize URL, scope=repo, state.
//   - getOAuthCallbackUrl: APP_URL > RENDER_EXTERNAL_URL > Host > Origin.
//   - isOAuthConfigured: needs BOTH client id and secret.
//   - exchangeCodeForToken: success returns the token; a GitHub error
//     body throws its description; a non-JSON body throws the HTTP status.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NextFunction, Request, Response } from 'express';
import { initServerAuth, requireServerAuth } from '../../auth.ts';
import {
  buildAuthorizeUrl,
  consumeOAuthState,
  exchangeCodeForToken,
  getOAuthCallbackUrl,
  isOAuthConfigured,
  newOAuthState,
} from '../githubAuth.ts';

const failures: string[] = [];
let checks = 0;

function check(name: string, fn: () => void): void {
  checks += 1;
  try {
    fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

// ---------------------------------------------------------------------------
// requireServerAuth fakes
// ---------------------------------------------------------------------------

interface AuthOutcome {
  nextCalled: boolean;
  status: number;
  body: unknown;
}

function runAuth(req: Request): AuthOutcome {
  const out: AuthOutcome = { nextCalled: false, status: 0, body: null };
  const res = {
    status(code: number) {
      out.status = code;
      return res;
    },
    json(payload: unknown) {
      out.body = payload;
      return res;
    },
  } as unknown as Response;
  const next = (() => {
    out.nextCalled = true;
  }) as unknown as NextFunction;
  requireServerAuth(req, res, next);
  return out;
}

function makeReq(pathname: string, headers: Record<string, string> = {}, method = 'GET'): Request {
  return { method, path: pathname, headers } as unknown as Request;
}

// ---------------------------------------------------------------------------
// fetch stub for exchangeCodeForToken
// ---------------------------------------------------------------------------

const origFetch = globalThis.fetch;

interface CapturedCall {
  url: string;
  init: RequestInit;
}

function stubFetch(ok: boolean, status: number, jsonValue: unknown): CapturedCall[] {
  const calls: CapturedCall[] = [];
  globalThis.fetch = ((url: unknown, init?: unknown) => {
    calls.push({ url: String(url), init: init ?? {} });
    return Promise.resolve({
      ok,
      status,
      json: () => {
        if (jsonValue instanceof Error) return Promise.reject(jsonValue);
        return Promise.resolve(jsonValue);
      },
    } as unknown as Response);
  }) as unknown as typeof fetch;
  return calls;
}

function restoreFetch(): void {
  globalThis.fetch = origFetch;
}

// ---------------------------------------------------------------------------
// env helpers
// ---------------------------------------------------------------------------

const ENV_KEYS = [
  'SERVER_AUTH_TOKEN',
  'GITHUB_OAUTH_CLIENT_ID',
  'GITHUB_OAUTH_CLIENT_SECRET',
  'APP_URL',
  'RENDER_EXTERNAL_URL',
] as const;

type EnvKey = (typeof ENV_KEYS)[number];

function saveEnv(): Record<EnvKey, string | undefined> {
  const saved = {} as Record<EnvKey, string | undefined>;
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  return saved;
}

function restoreEnv(saved: Record<EnvKey, string | undefined>): void {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) Reflect.deleteProperty(process.env, k);
    else process.env[k] = saved[k];
  }
}

function setEnv(key: EnvKey, value: string | undefined): void {
  if (value === undefined) Reflect.deleteProperty(process.env, key);
  else process.env[key] = value;
}

async function main(): Promise<void> {
  const savedEnv = saveEnv();
  const statesFile = path.join(process.cwd(), 'data', 'github-oauth-states.json');
  try {
    // --- Server lock: the OAuth start redirect is authenticated. --------
    process.env.SERVER_AUTH_TOKEN = 'test-server-token-0123456789abcdef0123456789abcdef';
    await initServerAuth();
    const goodBearer = 'Bearer test-server-token-0123456789abcdef0123456789abcdef';
    const goodCookie = 'nexus_auth=test-server-token-0123456789abcdef0123456789abcdef';

    check('start without auth is 401', () => {
      const out = runAuth(makeReq('/github/oauth/start'));
      assert.strictEqual(out.nextCalled, false);
      assert.strictEqual(out.status, 401);
    });
    check('start with valid Bearer passes', () => {
      const out = runAuth(makeReq('/github/oauth/start', { authorization: goodBearer }));
      assert.strictEqual(out.nextCalled, true);
    });
    check('start with valid cookie passes', () => {
      const out = runAuth(makeReq('/github/oauth/start', { cookie: goodCookie }));
      assert.strictEqual(out.nextCalled, true);
    });
    check('start with wrong Bearer is 401', () => {
      const out = runAuth(makeReq('/github/oauth/start', { authorization: 'Bearer nope' }));
      assert.strictEqual(out.nextCalled, false);
      assert.strictEqual(out.status, 401);
    });
    check('callback without auth stays open', () => {
      const out = runAuth(makeReq('/github/oauth/callback'));
      assert.strictEqual(out.nextCalled, true);
    });
    check('health without auth stays open', () => {
      const out = runAuth(makeReq('/health'));
      assert.strictEqual(out.nextCalled, true);
    });
    check('other /api paths without auth are 401', () => {
      const out = runAuth(makeReq('/github/connection'));
      assert.strictEqual(out.nextCalled, false);
      assert.strictEqual(out.status, 401);
    });
    check('OPTIONS without Origin is 401 by design (A20-H1: no blanket OPTIONS bypass)', () => {
      // R3 L5: the old check expected requireServerAuth to pass every
      // OPTIONS request — that was the pre-hardening behaviour. A
      // direct no-Origin OPTIONS request is exactly what A20-H1 is
      // designed to 401; legitimate preflights carry Origin and are
      // terminated by the CORS middleware before auth ever runs.
      const out = runAuth(makeReq('/github/oauth/start', {}, 'OPTIONS'));
      assert.strictEqual(out.nextCalled, false);
      assert.strictEqual(out.status, 401);
    });
    check('CORS terminates Origin-carrying OPTIONS before auth (server.ts ordering)', () => {
      const here = path.dirname(fileURLToPath(import.meta.url));
      const serverSrc = fsSync.readFileSync(path.join(here, '../../../server.ts'), 'utf-8');
      const optionsAt = serverSrc.indexOf("if (req.method === 'OPTIONS')");
      const authMountAt = serverSrc.indexOf("app.use('/api', requireServerAuth)");
      assert.ok(optionsAt >= 0, 'CORS OPTIONS termination not found in server.ts');
      assert.ok(authMountAt > optionsAt, 'the CORS middleware must run before the auth mount');
      const corsBlock = serverSrc.slice(optionsAt, authMountAt);
      assert.ok(
        corsBlock.includes('res.status(allowed ? 204 : 403).end()'),
        'CORS must end Origin-carrying OPTIONS itself (204 allowed / 403 otherwise) so no legitimate preflight reaches requireServerAuth',
      );
    });

    // --- OAuth configured flag. ------------------------------------------
    setEnv('GITHUB_OAUTH_CLIENT_ID', undefined);
    setEnv('GITHUB_OAUTH_CLIENT_SECRET', undefined);
    check('unconfigured when both env vars are missing', () => {
      assert.strictEqual(isOAuthConfigured(), false);
    });
    setEnv('GITHUB_OAUTH_CLIENT_ID', 'id-only');
    check('unconfigured when only the client id is set', () => {
      assert.strictEqual(isOAuthConfigured(), false);
    });
    setEnv('GITHUB_OAUTH_CLIENT_SECRET', 'secret-here');
    check('configured when both env vars are set', () => {
      assert.strictEqual(isOAuthConfigured(), true);
    });

    // --- Callback URL precedence. ----------------------------------------
    setEnv('APP_URL', 'https://app.example.com/');
    setEnv('RENDER_EXTERNAL_URL', 'https://render.example.com');
    check('APP_URL wins for the callback URL', () => {
      assert.strictEqual(
        getOAuthCallbackUrl('', 'other.example.com'),
        'https://app.example.com/api/github/oauth/callback',
      );
    });
    setEnv('APP_URL', undefined);
    check('RENDER_EXTERNAL_URL is next for the callback URL', () => {
      assert.strictEqual(
        getOAuthCallbackUrl('', 'other.example.com'),
        'https://render.example.com/api/github/oauth/callback',
      );
    });
    setEnv('RENDER_EXTERNAL_URL', undefined);
    check('localhost host gets http for the callback URL', () => {
      assert.strictEqual(
        getOAuthCallbackUrl('', 'localhost:3000'),
        'http://localhost:3000/api/github/oauth/callback',
      );
    });
    check('remote host without APP_URL / RENDER_EXTERNAL_URL is refused (L-R2-12)', () => {
      // A spoofed Host header used to steer the post-OAuth redirect to
      // an attacker host; the OAuth start is refused instead.
      assert.throws(
        () => getOAuthCallbackUrl('', 'site.onrender.com'),
        /APP_URL/,
      );
    });
    check('no host or origin gives a relative callback URL', () => {
      assert.strictEqual(getOAuthCallbackUrl('', ''), '/api/github/oauth/callback');
    });

    // --- Authorize URL shape. --------------------------------------------
    setEnv('GITHUB_OAUTH_CLIENT_ID', 'test-client-id');
    setEnv('GITHUB_OAUTH_CLIENT_SECRET', 'test-client-secret');
    {
      const url = new URL(
        buildAuthorizeUrl('https://site.example.com/api/github/oauth/callback', 'state-abc'),
      );
      check('authorize URL points at github.com', () => {
        assert.strictEqual(url.hostname, 'github.com');
        assert.strictEqual(url.pathname, '/login/oauth/authorize');
      });
      check('authorize URL carries client_id, redirect_uri, scope=repo, state', () => {
        assert.strictEqual(url.searchParams.get('client_id'), 'test-client-id');
        assert.strictEqual(
          url.searchParams.get('redirect_uri'),
          'https://site.example.com/api/github/oauth/callback',
        );
        assert.strictEqual(url.searchParams.get('scope'), 'repo');
        assert.strictEqual(url.searchParams.get('state'), 'state-abc');
      });
    }

    // --- State lifecycle: unique, consume-once, unknown rejected. --------
    {
      const a = await newOAuthState();
      const b = await newOAuthState();
      check('states are unique', () => {
        assert.notStrictEqual(a, b);
      });
      const firstConsume = await consumeOAuthState(a);
      check('a fresh state consumes once', () => {
        assert.strictEqual(firstConsume, true);
      });
      const secondConsume = await consumeOAuthState(a);
      check('the same state cannot be consumed twice', () => {
        assert.strictEqual(secondConsume, false);
      });
      const unknownConsume = await consumeOAuthState('no-such-state');
      check('an unknown state is rejected', () => {
        assert.strictEqual(unknownConsume, false);
      });
      // b stays valid for later manual runs; leave it to expire (10 min).
      check('the second state is a non-empty value', () => {
        assert.ok(b.length > 0);
      });
    }

    // --- Token exchange (stubbed fetch). ----------------------------------
    {
      const calls = stubFetch(true, 200, { access_token: 'gho_test_token' });
      try {
        const token = await exchangeCodeForToken(
          'code-123',
          'https://site.example.com/api/github/oauth/callback',
        );
        check('exchange returns the access token', () => {
          assert.strictEqual(token, 'gho_test_token');
        });
        check('exchange posts to github.com with client_id, code, redirect_uri', () => {
          assert.strictEqual(calls.length, 1);
          assert.strictEqual(calls[0].url, 'https://github.com/login/oauth/access_token');
          assert.strictEqual(calls[0].init.method, 'POST');
          const rawBody = calls[0].init.body;
          assert.ok(typeof rawBody === 'string', 'request body must be a string');
          const body: unknown = JSON.parse(rawBody);
          assert.ok(isRecord(body), 'request body must be a JSON object');
          assert.strictEqual(body.client_id, 'test-client-id');
          assert.strictEqual(body.code, 'code-123');
          assert.strictEqual(body.redirect_uri, 'https://site.example.com/api/github/oauth/callback');
          assert.strictEqual(typeof body.client_secret, 'string');
        });
      } finally {
        restoreFetch();
      }
    }
    {
      stubFetch(false, 400, { error: 'bad_verification_code', error_description: 'The code has expired.' });
      try {
        let message = '';
        try {
          await exchangeCodeForToken('code-bad', 'https://site.example.com/api/github/oauth/callback');
        } catch (err) {
          message = err instanceof Error ? err.message : String(err);
        }
        check('a GitHub error body throws its description', () => {
          assert.strictEqual(message, 'The code has expired.');
        });
      } finally {
        restoreFetch();
      }
    }
    {
      stubFetch(false, 502, new SyntaxError('Unexpected token <'));
      try {
        let message = '';
        try {
          await exchangeCodeForToken('code-bad', 'https://site.example.com/api/github/oauth/callback');
        } catch (err) {
          message = err instanceof Error ? err.message : String(err);
        }
        check('a non-JSON error body throws the HTTP status', () => {
          assert.ok(message.includes('502'), `got: ${message}`);
        });
      } finally {
        restoreFetch();
      }
    }
    {
      stubFetch(true, 200, {});
      try {
        let threw = false;
        try {
          await exchangeCodeForToken('code-ok', 'https://site.example.com/api/github/oauth/callback');
        } catch {
          threw = true;
        }
        check('a 200 without an access_token throws', () => {
          assert.strictEqual(threw, true);
        });
      } finally {
        restoreFetch();
      }
    }

    console.log(`\ngithub-oauth: ${String(checks - failures.length)}/${String(checks)} checks passed`);
    if (failures.length > 0) {
      console.log('failures:');
      for (const f of failures) console.log(`  - ${f}`);
      process.exitCode = 1;
    }
  } finally {
    restoreEnv(savedEnv);
    restoreFetch();
    await fs.rm(statesFile, { force: true }).catch(() => {});
  }
}

main().catch((err: unknown) => {
  console.log(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
