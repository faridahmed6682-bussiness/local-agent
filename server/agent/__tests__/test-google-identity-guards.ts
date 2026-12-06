// Identity guards + stored-identity TTL — runtime tests (F2 + TTL,
// NO-API-KEY-TURN-FINDINGS.md §2 F2 / NO-API-KEY-TURN-AUDIT.md F2).
//
// Run: npx tsx server/agent/__tests__/test-google-identity-guards.ts
// Exit 0 on pass, non-zero on failure.
//
// No live Firebase needed: the Firestore handle is a fake
// (setCloudHandleForTests), exactly as
// test-google-signin-identity-retry.ts does; the identity store's
// local-file cases use the real data/ dir under an isolated tmp cwd,
// with cleanup.
//
// What these checks pin (the REQUIRED behaviour):
//   - GET /api/google/connection returns { connected: false } for a
//     cookie-less caller — never the legacy identity. The route
//     (server.ts) calls getGoogleConnection(resolvePairingId(req)),
//     and resolvePairingId returns null with no cookie and no
//     x-nexus-pairing header, so getGoogleConnection(null) IS the
//     route's behaviour for that caller. A legacy doc/file must not
//     leak through it.
//   - POST /api/google/disconnect does NOT delete the legacy record
//     for a cookie-less caller. The route calls
//     disconnectFirebaseIdentity(resolvePairingId(req)); the legacy
//     doc/file must survive a null-pairing disconnect.
//   - The turn does NOT inherit the legacy slot for pool access when
//     pairingId is null and no live token exists:
//     resolveTurnGoogleSub({ pairingId: null }) must be null even
//     with a legacy identity stored, so the turn's pool read (gated
//     on a non-null uid — server/router/keys.ts pool branch, only
//     when opts.googleSub is set) sees no pool. A stale token must
//     not silently downgrade to the legacy slot either.
//   - Stored-identity TTL: an identity whose verifiedAtMs is grossly
//     stale is treated as absent (no connection, no turn uid). The
//     TTL value itself is a product decision for the fix — these
//     checks pin only the boundary loosely (90 days old = absent,
//     10 minutes old = present), so any sane TTL (hours to weeks)
//     satisfies them.
//
// STATUS AT CHECKPOINT e761740: the guards do NOT exist in production
// code yet (the checkpoint's own message lists "legacy-slot turn
// inheritance" as open; the audit confirms no null guard on either
// route and no TTL/revalidation of verifiedAtMs anywhere in
// server/). The checks that assert the required behaviour therefore
// FAIL here — each failure is runtime proof of a specific missing
// guard, not a test bug: the green controls beside them prove the
// harness works and the surrounding behaviour (paired callers, live
// tokens, job googleSub, fresh identities, null-uid pool reads) is
// already correct. The production fix (null guards + TTL in
// googleSignIn.ts / the two routes / resolveTurnGoogleSub) is a
// separate slice; when it lands, this file must go green.
//
// Guard placement note: these checks call the exact functions the
// routes/turn call, with the exact argument (null) a cookie-less
// caller produces. The recommended placement is IN the googleSignIn
// functions — null pairingId means "no browser slot" everywhere, so
// one guard covers connection, disconnect, the turn and
// googleSubForRequest. A route-only guard would make the routes safe
// while these function-level checks stay red.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Firestore } from 'firebase-admin/firestore';

// Fake Firebase uids (test fixtures only — not real account ids).
const UID_A = 'firebase-uid-aaa-00000000000000000001';
const UID_B = 'firebase-uid-bbb-00000000000000000002';
const UID_C = 'firebase-uid-ccc-00000000000000000003';
const PAIRING_A = 'c'.repeat(32);

// The live case: the legacy slot holds the owner's admin identity.
const ADMIN_EMAIL = 'faridahmed6682@gmail.com';
const USER_EMAIL = 'someone.else@example.com';

// TTL boundary (see header): grossly stale vs clearly fresh. Any sane
// TTL (hours to weeks) treats 90 days as expired and 10 minutes as fresh.
const STALE_MS = 90 * 24 * 60 * 60 * 1000;
const RECENT_MS = 10 * 60 * 1000;

process.env.SERVER_AUTH_TOKEN = 'test-server-token-for-identity-guards';

// Isolated cwd: identity files land in a tmp dir, never in the repo's
// data/ dir.
const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-identity-guards-'));
process.chdir(TMP_DIR);

const {
  getGoogleIdentity,
  googleUidForPairing,
  readLegacyIdentity,
  getGoogleConnection,
  disconnectFirebaseIdentity,
  setCloudHandleForTests,
  setFirebaseIdTokenVerifierForTests,
} = await import('../googleSignIn.ts');

const { resolveTurnGoogleSub } = await import('../apiOrchestrator.ts');
const { readPoolKeysForCall } = await import('../userKeyPools.ts');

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

// --- In-memory fake Firestore (only the chain googleSignIn uses) --------
class FakeRef {
  constructor(
    private readonly store: Map<string, unknown>,
    private readonly path: string,
  ) {}

  collection(name: string): FakeRef {
    return new FakeRef(this.store, `${this.path}/${name}`);
  }

  doc(id: string): FakeRef {
    return new FakeRef(this.store, `${this.path}/${id}`);
  }

  get(): Promise<{ exists: boolean; data: () => unknown }> {
    const data = this.store.get(this.path);
    return Promise.resolve({ exists: data !== undefined, data: () => data });
  }

  set(data: Record<string, unknown>): Promise<void> {
    this.store.set(this.path, { ...data });
    return Promise.resolve();
  }

  delete(): Promise<void> {
    this.store.delete(this.path);
    return Promise.resolve();
  }
}

class FakeFirestore {
  readonly store = new Map<string, unknown>();

  collection(name: string): FakeRef {
    return new FakeRef(this.store, name);
  }
}

function identityDocPath(pairingId: string): string {
  return `nexus_users/test-uid/googleIdentities/${pairingId}`;
}

const LEGACY_DOC_PATH = identityDocPath('legacy');

function validIdentity(email: string, uid: string, verifiedAtMs: number) {
  return { uid, email, role: email === ADMIN_EMAIL ? ('admin' as const) : ('user' as const), verifiedAtMs };
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const LEGACY_IDENTITY_FILE = path.join(DATA_DIR, 'google-identity.json');
const IDENTITY_A_FILE = path.join(DATA_DIR, `google-identity-${PAIRING_A}.json`);

async function main(): Promise<void> {
  try {
    // --- A. GET /api/google/connection: cookie-less caller --------------
    await check('connection: cookie-less caller never receives the legacy identity (Firestore)', async () => {
      const fake = new FakeFirestore();
      fake.store.set(LEGACY_DOC_PATH, validIdentity(ADMIN_EMAIL, UID_A, Date.now()));
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      // The route calls getGoogleConnection(resolvePairingId(req));
      // resolvePairingId is null for a caller with no cookie/header.
      assert.deepEqual(await getGoogleConnection(null), { connected: false });
    });

    await check('connection: cookie-less caller never receives the legacy identity (file)', async () => {
      setCloudHandleForTests(null);
      await fs.mkdir(DATA_DIR, { recursive: true });
      await fs.writeFile(LEGACY_IDENTITY_FILE, JSON.stringify(validIdentity(ADMIN_EMAIL, UID_A, Date.now())), { mode: 0o600 });
      try {
        assert.deepEqual(await getGoogleConnection(null), { connected: false });
      } finally {
        await fs.unlink(LEGACY_IDENTITY_FILE).catch(() => undefined);
      }
    });

    await check('connection: a paired caller still sees its own identity', async () => {
      const fake = new FakeFirestore();
      fake.store.set(identityDocPath(PAIRING_A), validIdentity(USER_EMAIL, UID_B, Date.now()));
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      const connection = await getGoogleConnection(PAIRING_A);
      assert.equal(connection.connected, true);
      if (connection.connected) {
        assert.equal(connection.uid, UID_B);
        assert.equal(connection.email, USER_EMAIL);
      }
    });

    await check('connection: no identity anywhere reads as signed out', async () => {
      const fake = new FakeFirestore();
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      assert.deepEqual(await getGoogleConnection(null), { connected: false });
      assert.deepEqual(await getGoogleConnection(PAIRING_A), { connected: false });
    });

    // --- B. POST /api/google/disconnect: cookie-less caller -------------
    await check('disconnect: cookie-less caller does not delete the legacy Firestore record', async () => {
      const fake = new FakeFirestore();
      fake.store.set(LEGACY_DOC_PATH, validIdentity(ADMIN_EMAIL, UID_A, Date.now()));
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      // The route calls disconnectFirebaseIdentity(resolvePairingId(req));
      // null for a caller with no cookie/header.
      await disconnectFirebaseIdentity(null);
      assert.equal(fake.store.has(LEGACY_DOC_PATH), true, 'the legacy identity record must survive a cookie-less disconnect');
      // Fix 5 (2026-12-06): getGoogleIdentity(null) is structurally
      // null now, so the record's survival is proven through the
      // migration-only legacy read instead — same proof, correct
      // reader.
      assert.equal((await readLegacyIdentity())?.uid, UID_A);
    });

    await check('disconnect: cookie-less caller does not delete the legacy file record', async () => {
      setCloudHandleForTests(null);
      await fs.mkdir(DATA_DIR, { recursive: true });
      await fs.writeFile(LEGACY_IDENTITY_FILE, JSON.stringify(validIdentity(ADMIN_EMAIL, UID_A, Date.now())), { mode: 0o600 });
      try {
        await disconnectFirebaseIdentity(null);
        const fileExists = await fs.access(LEGACY_IDENTITY_FILE).then(() => true).catch(() => false);
        assert.equal(fileExists, true, 'the legacy identity file must survive a cookie-less disconnect');
      } finally {
        await fs.unlink(LEGACY_IDENTITY_FILE).catch(() => undefined);
      }
    });

    await check('disconnect: a paired caller deletes only its own record', async () => {
      const fake = new FakeFirestore();
      fake.store.set(identityDocPath(PAIRING_A), validIdentity(USER_EMAIL, UID_B, Date.now()));
      fake.store.set(LEGACY_DOC_PATH, validIdentity(ADMIN_EMAIL, UID_A, Date.now()));
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      const result = await disconnectFirebaseIdentity(PAIRING_A);
      assert.equal(result.success, true);
      assert.equal(fake.store.has(identityDocPath(PAIRING_A)), false, 'the pairing identity must be deleted');
      assert.equal(fake.store.has(LEGACY_DOC_PATH), true, 'the legacy record must survive another pairing disconnecting');
    });

    // --- C. Turn: no legacy-slot inheritance for pool access ------------
    await check('turn: pairingId null + no token resolves to null despite a legacy Firestore identity', async () => {
      const fake = new FakeFirestore();
      fake.store.set(LEGACY_DOC_PATH, validIdentity(ADMIN_EMAIL, UID_A, Date.now()));
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      assert.equal(await resolveTurnGoogleSub({ pairingId: null }), null);
    });

    await check('turn: pairingId null + no token resolves to null despite a legacy file identity', async () => {
      setCloudHandleForTests(null);
      await fs.mkdir(DATA_DIR, { recursive: true });
      await fs.writeFile(LEGACY_IDENTITY_FILE, JSON.stringify(validIdentity(ADMIN_EMAIL, UID_A, Date.now())), { mode: 0o600 });
      try {
        assert.equal(await resolveTurnGoogleSub({ pairingId: null }), null);
      } finally {
        await fs.unlink(LEGACY_IDENTITY_FILE).catch(() => undefined);
      }
    });

    await check('turn: stale token + null pairing does not fall back to the legacy slot', async () => {
      const fake = new FakeFirestore();
      fake.store.set(LEGACY_DOC_PATH, validIdentity(ADMIN_EMAIL, UID_A, Date.now()));
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      setFirebaseIdTokenVerifierForTests(async (idToken: string) => {
        if (idToken === 'good-token') {
          return { uid: UID_C, email: 'token@example.com', email_verified: true };
        }
        throw new Error('Invalid Firebase ID token.');
      });
      // Absent/invalid token must NOT silently downgrade to the slot:
      // with no pairing, there is no slot to fall back to.
      assert.equal(await resolveTurnGoogleSub({ pairingId: null, idToken: 'stale-token' }), null);
    });

    await check('turn: paired caller still resolves its slot uid', async () => {
      const fake = new FakeFirestore();
      fake.store.set(identityDocPath(PAIRING_A), validIdentity(USER_EMAIL, UID_B, Date.now()));
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      assert.equal(await resolveTurnGoogleSub({ pairingId: PAIRING_A }), UID_B);
    });

    await check('turn: live token still wins over the slot', async () => {
      const fake = new FakeFirestore();
      fake.store.set(identityDocPath(PAIRING_A), validIdentity(USER_EMAIL, UID_B, Date.now()));
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      assert.equal(await resolveTurnGoogleSub({ pairingId: PAIRING_A, idToken: 'good-token' }), UID_C);
    });

    await check('turn: server-trusted job googleSub still resolves for a headless turn', async () => {
      const fake = new FakeFirestore();
      fake.store.set(LEGACY_DOC_PATH, validIdentity(ADMIN_EMAIL, UID_A, Date.now()));
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      // A headless job turn has no pairing and no token; the queue-time
      // uid is the only way it still acts as the account that queued it.
      assert.equal(await resolveTurnGoogleSub({ pairingId: null, googleSub: UID_A }), UID_A);
    });

    await check('turn: pool read with a null uid returns no pool keys', async () => {
      // The pool side already honours a null uid (readPool returns null
      // for it) — the hole is only that the turn supplies the legacy
      // uid instead of null. Once resolveTurnGoogleSub returns null,
      // the turn's pool read is empty by construction.
      assert.deepEqual(await readPoolKeysForCall(null, 'gemini'), []);
      assert.deepEqual(await readPoolKeysForCall(undefined, 'gemini'), []);
    });

    // --- D. Stored-identity TTL / revalidation ---------------------------
    await check('ttl: a 90-day-old Firestore identity is treated as absent', async () => {
      const fake = new FakeFirestore();
      fake.store.set(identityDocPath(PAIRING_A), validIdentity(USER_EMAIL, UID_B, Date.now() - STALE_MS));
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      assert.equal(await getGoogleIdentity(PAIRING_A), null);
    });

    await check('ttl: an epoch (verifiedAtMs 0) file identity is treated as absent', async () => {
      setCloudHandleForTests(null);
      await fs.mkdir(DATA_DIR, { recursive: true });
      await fs.writeFile(IDENTITY_A_FILE, JSON.stringify(validIdentity(USER_EMAIL, UID_B, 0)), { mode: 0o600 });
      try {
        assert.equal(await getGoogleIdentity(PAIRING_A), null);
      } finally {
        await fs.unlink(IDENTITY_A_FILE).catch(() => undefined);
      }
    });

    await check('ttl: a fresh identity is present', async () => {
      const fake = new FakeFirestore();
      fake.store.set(identityDocPath(PAIRING_A), validIdentity(USER_EMAIL, UID_B, Date.now()));
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      assert.equal((await getGoogleIdentity(PAIRING_A))?.uid, UID_B);
    });

    await check('ttl: a 10-minute-old identity is present', async () => {
      const fake = new FakeFirestore();
      fake.store.set(identityDocPath(PAIRING_A), validIdentity(USER_EMAIL, UID_B, Date.now() - RECENT_MS));
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      assert.equal((await getGoogleIdentity(PAIRING_A))?.uid, UID_B);
    });

    await check('ttl: an expired identity does not leak through the connection probe', async () => {
      const fake = new FakeFirestore();
      fake.store.set(identityDocPath(PAIRING_A), validIdentity(USER_EMAIL, UID_B, Date.now() - STALE_MS));
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      assert.deepEqual(await getGoogleConnection(PAIRING_A), { connected: false });
    });

    await check('ttl: an expired identity resolves no turn uid', async () => {
      const fake = new FakeFirestore();
      fake.store.set(identityDocPath(PAIRING_A), validIdentity(USER_EMAIL, UID_B, Date.now() - STALE_MS));
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      assert.equal(await resolveTurnGoogleSub({ pairingId: PAIRING_A }), null);
    });

    // --- E. Fix 5: structural legacy closure ---------------------------
    // getGoogleIdentity(null) / googleUidForPairing(null) must return
    // null even when a legacy doc/file exists — the null → legacy
    // fallback is gone from the shared read path, so no future caller
    // can reopen it by forgetting a guard. The legacy slot itself
    // stays readable only through the migration-only readLegacyIdentity.
    await check('fix5: getGoogleIdentity(null) returns null even with a legacy Firestore doc present', async () => {
      const fake = new FakeFirestore();
      fake.store.set(LEGACY_DOC_PATH, validIdentity(ADMIN_EMAIL, UID_A, Date.now()));
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      assert.equal(await getGoogleIdentity(null), null);
      assert.equal(await getGoogleIdentity(undefined), null);
    });

    await check('fix5: getGoogleIdentity(null) returns null even with a legacy file present', async () => {
      setCloudHandleForTests(null);
      await fs.mkdir(DATA_DIR, { recursive: true });
      await fs.writeFile(LEGACY_IDENTITY_FILE, JSON.stringify(validIdentity(ADMIN_EMAIL, UID_A, Date.now())), { mode: 0o600 });
      try {
        assert.equal(await getGoogleIdentity(null), null);
      } finally {
        await fs.unlink(LEGACY_IDENTITY_FILE).catch(() => undefined);
      }
    });

    await check('fix5: googleUidForPairing(null) returns null even with a legacy doc present; a paired uid still resolves', async () => {
      const fake = new FakeFirestore();
      fake.store.set(LEGACY_DOC_PATH, validIdentity(ADMIN_EMAIL, UID_A, Date.now()));
      fake.store.set(identityDocPath(PAIRING_A), validIdentity(USER_EMAIL, UID_B, Date.now()));
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      assert.equal(await googleUidForPairing(null), null);
      assert.equal(await googleUidForPairing(undefined), null);
      assert.equal(await googleUidForPairing(PAIRING_A), UID_B);
    });

    await check('fix5: the migration-only read still sees the legacy slot (Firestore)', async () => {
      const fake = new FakeFirestore();
      fake.store.set(LEGACY_DOC_PATH, validIdentity(ADMIN_EMAIL, UID_A, Date.now()));
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      assert.equal((await readLegacyIdentity())?.uid, UID_A);
      assert.equal((await readLegacyIdentity())?.email, ADMIN_EMAIL);
      assert.equal(await getGoogleIdentity(null), null);
    });

    await check('fix5: the migration-only read still sees the legacy slot (file)', async () => {
      setCloudHandleForTests(null);
      await fs.mkdir(DATA_DIR, { recursive: true });
      await fs.writeFile(LEGACY_IDENTITY_FILE, JSON.stringify(validIdentity(ADMIN_EMAIL, UID_A, Date.now())), { mode: 0o600 });
      try {
        assert.equal((await readLegacyIdentity())?.uid, UID_A);
        assert.equal(await getGoogleIdentity(null), null);
      } finally {
        await fs.unlink(LEGACY_IDENTITY_FILE).catch(() => undefined);
      }
    });
  } finally {
    setCloudHandleForTests(null);
    setFirebaseIdTokenVerifierForTests(null);
    for (const f of [LEGACY_IDENTITY_FILE, IDENTITY_A_FILE]) {
      await fs.unlink(f).catch(() => undefined);
    }
    await fs.rm(TMP_DIR, { recursive: true, force: true });
  }

  if (failures.length > 0) {
    console.error(`\ntest-google-identity-guards: ${String(checks - failures.length)}/${String(checks)} checks passed`);
    for (const f of failures) console.error(`  FAIL: ${f}`);
    process.exit(1);
  }
  console.log(`test-google-identity-guards: ${String(checks)}/${String(checks)} checks passed`);
}

await main();
