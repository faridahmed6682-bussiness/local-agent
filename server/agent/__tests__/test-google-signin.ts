// Google sign-in (GIS ID-token flow) tests — verification, nonce,
// identity store, admin roles.
//
// Run: npx tsx server/agent/__tests__/test-google-signin.ts
// Exit 0 on pass, non-zero on failure.
//
// No live Google needed: verification runs against a stubbed verifier
// (setGoogleIdTokenVerifierForTests); the identity store uses the local
// file fallback (no cloud handle set) with cleanup afterwards.
//
// Pins:
//   - isGoogleSignInConfigured needs GOOGLE_SIGNIN_CLIENT_ID only.
//   - Nonce: unique values, consume-once, unknown rejected, bound to
//     the pairing that minted it.
//   - verifyGoogleIdToken: wrong aud / wrong iss / expired / missing
//     sub / missing email / nonce mismatch all rejected.
//   - Admins (user order 2026-12-06 ~00:12): faridahmed6682@gmail.com
//     and foridahmed6682@gmail.com get role 'admin'; any other email
//     gets 'user'; the check is case-insensitive. The list lives in ONE
//     place (isAdmin in googleSignIn.ts).
//   - Identity: store/read/delete per pairing slot; two pairings never
//     share an identity; disconnect clears it; the connection response
//     carries the role.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';

const CLIENT_ID = 'test-client-id.apps.googleusercontent.com';
const SUB_A = '111111111111111111111';
const SUB_B = '222222222222222222222';
const PAIRING_A = 'a'.repeat(32);
const PAIRING_B = 'b'.repeat(32);

process.env.GOOGLE_SIGNIN_CLIENT_ID = CLIENT_ID;
process.env.SERVER_AUTH_TOKEN = 'test-server-token-for-signin';

const {
  isAdmin,
  roleForEmail,
  isGoogleSignInConfigured,
  getGoogleSignInClientId,
  newGoogleSignInNonce,
  consumeGoogleSignInNonce,
  verifyGoogleIdToken,
  signInWithGoogleCredential,
  storeGoogleIdentity,
  readGoogleIdentity,
  getGoogleConnection,
  disconnectGoogleIdentity,
  setGoogleIdTokenVerifierForTests,
  resetGoogleSignInNoncesForTests,
} = await import('../googleSignIn.ts');

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function setEnv(name: string, value: string | undefined): void {
  process.env[name] = value === undefined ? '' : value;
}

// Stub verifier: the credential string selects the payload. The nonce
// the stub returns is whatever EXPECTED_NONCE holds at call time.
let EXPECTED_NONCE: string | null = null;
setGoogleIdTokenVerifierForTests(async (credential: string) => {
  const base = {
    iss: 'https://accounts.google.com',
    aud: CLIENT_ID,
    exp: Math.floor(Date.now() / 1000) + 3600,
    nonce: EXPECTED_NONCE ?? undefined,
  };
  if (credential === 'good-admin') {
    return { ...base, sub: SUB_A, email: 'faridahmed6682@gmail.com', name: 'Farid Ahmed' };
  }
  if (credential === 'good-admin-upper') {
    return { ...base, sub: SUB_B, email: 'FORIDAHMED6682@GMAIL.COM', name: 'Forid Ahmed' };
  }
  if (credential === 'good-user') {
    return { ...base, sub: '333333333333333333333', email: 'someone.else@example.com', name: 'Someone Else' };
  }
  if (credential === 'wrong-aud') {
    return { ...base, sub: SUB_A, email: 'faridahmed6682@gmail.com', aud: 'other-client.apps.googleusercontent.com' };
  }
  if (credential === 'wrong-iss') {
    return { ...base, sub: SUB_A, email: 'faridahmed6682@gmail.com', iss: 'https://evil.example.com' };
  }
  if (credential === 'expired') {
    return { ...base, sub: SUB_A, email: 'faridahmed6682@gmail.com', exp: Math.floor(Date.now() / 1000) - 60 };
  }
  if (credential === 'no-sub') {
    return { ...base, sub: '', email: 'faridahmed6682@gmail.com' };
  }
  if (credential === 'no-email') {
    return { ...base, sub: SUB_A, email: '' };
  }
  throw new Error('Unknown test credential.');
});

const DATA_DIR = path.resolve(process.cwd(), 'data');
const NONCES_FILE = path.join(DATA_DIR, 'google-signin-nonces.json');
const IDENTITY_A_FILE = path.join(DATA_DIR, `google-identity-${PAIRING_A}.json`);
const IDENTITY_B_FILE = path.join(DATA_DIR, `google-identity-${PAIRING_B}.json`);

async function main(): Promise<void> {
  const savedClientId = process.env.GOOGLE_SIGNIN_CLIENT_ID;
  try {
    await check('config: configured when GOOGLE_SIGNIN_CLIENT_ID is set', () => {
      assert.equal(isGoogleSignInConfigured(), true);
      assert.equal(getGoogleSignInClientId(), CLIENT_ID);
    });
    await check('config: unconfigured when the env var is empty', () => {
      setEnv('GOOGLE_SIGNIN_CLIENT_ID', undefined);
      assert.equal(isGoogleSignInConfigured(), false);
      setEnv('GOOGLE_SIGNIN_CLIENT_ID', savedClientId);
    });

    await check('isAdmin: both admin emails, case-insensitive', () => {
      assert.equal(isAdmin('faridahmed6682@gmail.com'), true);
      assert.equal(isAdmin('FaridAhmed6682@GMAIL.COM'), true);
      assert.equal(isAdmin('foridahmed6682@gmail.com'), true);
      assert.equal(isAdmin('FORIDAHMED6682@GMAIL.COM'), true);
      assert.equal(isAdmin('  foridahmed6682@gmail.com  '), true);
    });
    await check('isAdmin: any other email is not an admin', () => {
      assert.equal(isAdmin('someone.else@example.com'), false);
      assert.equal(isAdmin('faridahmed6682@gmail.org'), false);
      assert.equal(isAdmin(''), false);
      assert.equal(isAdmin(null), false);
      assert.equal(isAdmin(undefined), false);
    });
    await check('roleForEmail: admin vs user', () => {
      assert.equal(roleForEmail('faridahmed6682@gmail.com'), 'admin');
      assert.equal(roleForEmail('FORIDAHMED6682@GMAIL.COM'), 'admin');
      assert.equal(roleForEmail('someone.else@example.com'), 'user');
    });

    await check('nonce: unique, consume-once, unknown rejected', async () => {
      const n1 = await newGoogleSignInNonce(PAIRING_A);
      const n2 = await newGoogleSignInNonce(PAIRING_A);
      assert.notEqual(n1, n2);
      const first = await consumeGoogleSignInNonce(n1);
      assert.equal(first.ok, true);
      if (first.ok) assert.equal(first.pairingId, PAIRING_A);
      assert.deepEqual(await consumeGoogleSignInNonce(n1), { ok: false });
      assert.deepEqual(await consumeGoogleSignInNonce('not-a-real-nonce'), { ok: false });
    });

    await check('verify: valid token passes', async () => {
      const p = await verifyGoogleIdToken('good-admin');
      assert.equal(p.sub, SUB_A);
      assert.equal(p.email, 'faridahmed6682@gmail.com');
    });
    for (const [credential, label] of [
      ['wrong-aud', 'wrong aud'],
      ['wrong-iss', 'wrong iss'],
      ['expired', 'expired'],
      ['no-sub', 'missing sub'],
      ['no-email', 'missing email'],
    ] as const) {
      await check(`verify: ${label} is rejected`, async () => {
        await assert.rejects(() => verifyGoogleIdToken(credential));
      });
    }
    await check('verify: nonce mismatch is rejected', async () => {
      EXPECTED_NONCE = 'some-other-nonce';
      await assert.rejects(() => verifyGoogleIdToken('good-admin', { expectedNonce: 'expected-nonce' }));
      EXPECTED_NONCE = null;
    });

    await check('sign-in: stores identity with admin role, connection carries it', async () => {
      const nonce = await newGoogleSignInNonce(PAIRING_A);
      EXPECTED_NONCE = nonce;
      const identity = await signInWithGoogleCredential('good-admin', nonce, PAIRING_A);
      EXPECTED_NONCE = null;
      assert.equal(identity.sub, SUB_A);
      assert.equal(identity.role, 'admin');
      const conn = await getGoogleConnection(PAIRING_A);
      assert.equal(conn.connected, true);
      if (conn.connected) {
        assert.equal(conn.role, 'admin');
        assert.equal(conn.email, 'faridahmed6682@gmail.com');
      }
    });
    await check('sign-in: second admin email (upper-case) also gets admin role', async () => {
      const nonce = await newGoogleSignInNonce(PAIRING_B);
      EXPECTED_NONCE = nonce;
      const identity = await signInWithGoogleCredential('good-admin-upper', nonce, PAIRING_B);
      EXPECTED_NONCE = null;
      assert.equal(identity.role, 'admin');
    });
    await check('sign-in: regular user gets role user', async () => {
      const nonce = await newGoogleSignInNonce(PAIRING_A);
      EXPECTED_NONCE = nonce;
      const identity = await signInWithGoogleCredential('good-user', nonce, PAIRING_A);
      EXPECTED_NONCE = null;
      assert.equal(identity.role, 'user');
      const stored = await readGoogleIdentity(PAIRING_A);
      assert.equal(stored?.role, 'user');
    });
    await check('sign-in: replayed nonce is refused', async () => {
      const nonce = await newGoogleSignInNonce(PAIRING_A);
      EXPECTED_NONCE = nonce;
      await signInWithGoogleCredential('good-admin', nonce, PAIRING_A);
      EXPECTED_NONCE = nonce;
      await assert.rejects(() => signInWithGoogleCredential('good-admin', nonce, PAIRING_A));
      EXPECTED_NONCE = null;
    });
    await check('sign-in: nonce minted for another pairing is refused', async () => {
      const nonce = await newGoogleSignInNonce(PAIRING_A);
      EXPECTED_NONCE = nonce;
      await assert.rejects(() => signInWithGoogleCredential('good-admin', nonce, PAIRING_B));
      EXPECTED_NONCE = null;
    });

    await check('identity: two pairings never share an identity', async () => {
      await storeGoogleIdentity({ sub: SUB_A, email: 'faridahmed6682@gmail.com', role: 'admin', verifiedAtMs: Date.now() }, PAIRING_A);
      await storeGoogleIdentity({ sub: SUB_B, email: 'foridahmed6682@gmail.com', role: 'admin', verifiedAtMs: Date.now() }, PAIRING_B);
      assert.equal((await readGoogleIdentity(PAIRING_A))?.sub, SUB_A);
      assert.equal((await readGoogleIdentity(PAIRING_B))?.sub, SUB_B);
    });
    await check('disconnect: clears the record, connection reports signed out', async () => {
      const result = await disconnectGoogleIdentity(PAIRING_A);
      assert.equal(result.success, true);
      assert.deepEqual(await getGoogleConnection(PAIRING_A), { connected: false });
      assert.equal((await readGoogleIdentity(PAIRING_B))?.sub, SUB_B);
    });
  } finally {
    setGoogleIdTokenVerifierForTests(null);
    resetGoogleSignInNoncesForTests();
    setEnv('GOOGLE_SIGNIN_CLIENT_ID', savedClientId);
    for (const f of [NONCES_FILE, IDENTITY_A_FILE, IDENTITY_B_FILE]) {
      await fs.unlink(f).catch(() => undefined);
    }
  }

  if (failures.length > 0) {
    console.error(`\ntest-google-signin: ${String(checks - failures.length)}/${String(checks)} checks passed`);
    for (const f of failures) console.error(`  FAIL: ${f}`);
    process.exit(1);
  }
  console.log(`test-google-signin: ${String(checks)}/${String(checks)} checks passed`);
}

await main();
