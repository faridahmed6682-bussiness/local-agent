// Legacy → pairing migration tests (F9/F6, 2026-12-06).
//
// Run: npx tsx server/agent/__tests__/test-legacy-pairing-migration.ts
// Exit 0 on pass, non-zero on failure.
//
// No live Firebase needed: the Firestore handle is a fake
// (setCloudHandleForTests) seeded with legacy-slot and pairing-slot
// docs; the legacy file-fallback case uses the real data/ dir with
// cleanup.
//
// SPEC (NO-API-KEY-TURN-FINDINGS.md F6, NO-API-KEY-TURN-AUDIT.md F9):
// no migration exists on base 3d35065 / checkpoint e761740 — fresh
// sign-ins store under the minted pairing, existing legacy-slot docs
// are never moved. The migration this file tests is:
//   - sign-in with a minted pairing ADOPTS an existing legacy-slot
//     identity (same email) into the pairing slot;
//   - adoption NEVER OVERWRITES an existing pairing doc;
//   - adoption REFUSES a legacy record that fails isGoogleIdentity
//     or has a DIFFERENT email;
//   - the legacy record is NOT DELETED by the adoption;
//   - the adopted identity's role is RE-DERIVED from its email via
//     isAdmin (never trusted as stored).
//
// ASSUMED INTERFACE (the migration implementation is being written in
// parallel on its own branch — reconcile names with it before merging):
//   1. A standalone export in server/agent/googleSignIn.ts:
//        adoptLegacyIdentity(pairingId: string, profile:
//          FirebaseIdentityProfile) => Promise<{
//            adopted: boolean;
//            reason?: 'no-legacy-identity' | 'pairing-identity-exists'
//                  | 'legacy-invalid' | 'email-mismatch';
//            identity: GoogleIdentity | null; }>
//      Semantics: copies the legacy-slot identity VERBATIM into the
//      pairing slot (uid/email/name/verifiedAtMs preserved, role
//      re-derived from email) when — and only when — the pairing slot
//      is empty, a legacy record exists, it passes isGoogleIdentity,
//      and its email matches the sign-in profile's email
//      (case-insensitive). Returns adopted:false with the reason
//      otherwise, and writes nothing. Never deletes the legacy record.
//   2. The sign-in seam: signInWithFirebaseIdToken(idToken, pairingId)
//      is expected to adopt the same way (adopt-first when the pairing
//      slot is empty; the fresh verified profile is stored otherwise).
//      At the sign-in seam the "never overwrite" guarantee is the
//      adoption-specific one: an existing pairing identity must never
//      be replaced by the LEGACY copy (the fresh verified profile may
//      still replace it — that is the normal sign-in store, not the
//      adoption).
//   If the implementation wires adoption ONLY into the server.ts
//   sign-in route (not into signInWithFirebaseIdToken and with no
//   standalone export), the spec-only checks below stay PENDING and a
//   route-level test is needed instead — they will NOT silently pass
//   as real checks.
//
// CHECK KINDS (the summary line reports both counts separately):
//   - "real" checks run against public functions that exist at the
//     checkpoint and PASS here and now.
//   - "spec-only" checks run ONLY when the assumed implementation is
//     present (standalone export exists, or the sign-in seam probe
//     shows adoption is wired). When it is absent they are recorded
//     as SPEC-ONLY PENDING — clearly listed, counted separately, and
//     NOT counted as passed. They become real checks the moment the
//     implementation lands, with no edit to this file.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Firestore } from 'firebase-admin/firestore';
import type { FirebaseIdentityProfile, GoogleIdentity } from '../googleSignIn.ts';

// Fake Firebase uids (test fixtures only — not real account ids).
const UID_A = 'firebase-uid-aaa-00000000000000000001';
const UID_B = 'firebase-uid-bbb-00000000000000000002';
const PAIRING_A = 'c'.repeat(32);
const PAIRING_B = 'd'.repeat(32);

const ADMIN_EMAIL = 'faridahmed6682@gmail.com';
const OTHER_EMAIL = 'someone.else@example.com';
// Fresh verification times: the 30-day identity TTL (F2c) reads a
// 2023 timestamp as expired, so fixtures must be recent for adoption
// (and the TTL) to see them at all.
const LEGACY_VERIFIED_AT_MS = Date.now() - 60_000;
const PAIRING_VERIFIED_AT_MS = Date.now() - 120_000;

process.env.SERVER_AUTH_TOKEN = 'test-server-token-for-signin-retry';

// Isolated cwd: identity files land in a tmp dir, never in the repo's
// data/ dir.
const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-legacy-migration-'));
process.chdir(TMP_DIR);

const googleSignIn = await import('../googleSignIn.ts');
const {
  getGoogleIdentity,
  storeFirebaseIdentity,
  signInWithFirebaseIdToken,
  setCloudHandleForTests,
  setFirebaseIdTokenVerifierForTests,
  isAdmin,
  roleForEmail,
  normalizePairingId,
} = googleSignIn;

// --- Assumed migration interface (see header) ---------------------------
// Resolved dynamically so this file still runs (with the spec-only
// checks PENDING) on a worktree where the implementation has not
// landed yet.
interface LegacyAdoptionResult {
  adopted: boolean;
  reason?: 'no-legacy-identity' | 'pairing-identity-exists' | 'legacy-invalid' | 'email-mismatch';
  identity: GoogleIdentity | null;
}

type AdoptLegacyIdentityFn = (
  pairingId: string,
  profile: FirebaseIdentityProfile,
) => Promise<LegacyAdoptionResult>;

const adoptLegacyIdentity = (
  googleSignIn as unknown as Record<string, unknown>
).adoptLegacyIdentity as AdoptLegacyIdentityFn | undefined;
const HAS_STANDALONE_ADOPT = typeof adoptLegacyIdentity === 'function';

const failures: string[] = [];
const pending: string[] = [];
let checks = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** A spec-only check: runs for real only when `active` (the assumed
 * implementation is present); otherwise it is recorded as PENDING and
 * passes as skipped — never silently counted as a real pass. */
async function specCheck(
  name: string,
  active: boolean,
  fn: () => void | Promise<void>,
): Promise<void> {
  if (!active) {
    pending.push(name);
    console.log(`  SPEC-ONLY PENDING: ${name}`);
    return;
  }
  await check(name, fn);
}

// --- In-memory fake Firestore (only the chain googleSignIn uses) --------
// Same shape as test-google-signin-identity-retry.ts: .get() reads the
// seeded store, .set() writes it, .delete() removes from it.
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

const CLOUD_UID = 'test-uid';

function freshFake(): FakeFirestore {
  const fake = new FakeFirestore();
  setCloudHandleForTests({ db: fake as unknown as Firestore, uid: CLOUD_UID });
  return fake;
}

function legacyDocPath(): string {
  return `nexus_users/${CLOUD_UID}/googleIdentities/legacy`;
}

function pairingDocPath(pairingId: string): string {
  return `nexus_users/${CLOUD_UID}/googleIdentities/${pairingId}`;
}

function rawDoc(fake: FakeFirestore, docPath: string): Record<string, unknown> | undefined {
  return fake.store.get(docPath) as Record<string, unknown> | undefined;
}

/** A valid legacy-slot identity for the admin account. */
function legacyAdmin(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    uid: UID_A,
    email: ADMIN_EMAIL,
    name: 'Legacy Name',
    role: 'admin',
    verifiedAtMs: LEGACY_VERIFIED_AT_MS,
    ...overrides,
  };
}

/** A valid legacy-slot identity for a non-admin account. */
function legacyUser(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    uid: UID_A,
    email: OTHER_EMAIL,
    name: 'Legacy Name',
    role: 'user',
    verifiedAtMs: LEGACY_VERIFIED_AT_MS,
    ...overrides,
  };
}

function profileFor(uid: string, email: string, name?: string): FirebaseIdentityProfile {
  return { uid, email, email_verified: true, ...(name ? { name } : {}) };
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const LEGACY_FILE = path.join(DATA_DIR, 'google-identity.json');

const savedRenderUrl = process.env.RENDER_EXTERNAL_URL;
const savedNodeEnv = process.env.NODE_ENV;

async function main(): Promise<void> {
  // Verifier stub for the sign-in seam checks: token string -> profile.
  setFirebaseIdTokenVerifierForTests(async (idToken: string) => {
    if (idToken === 'token-admin') {
      return { uid: UID_A, email: ADMIN_EMAIL, email_verified: true, name: 'Fresh Name' };
    }
    if (idToken === 'token-user') {
      return { uid: UID_A, email: OTHER_EMAIL, email_verified: true, name: 'Fresh Name' };
    }
    throw new Error('Invalid Firebase ID token.');
  });

  try {
    // === Group C: checkpoint-runnable (real now) =======================
    // Behaviours the migration depends on, pinned against the public
    // functions that exist at checkpoint e761740.

    await check('read: legacy slot is independent — getGoogleIdentity(null) returns the legacy doc, a minted pairing reads null', async () => {
      const fake = freshFake();
      fake.store.set(legacyDocPath(), legacyAdmin());
      const legacy = await getGoogleIdentity(null);
      assert.equal(legacy?.uid, UID_A);
      assert.equal(legacy?.email, ADMIN_EMAIL);
      assert.equal(legacy?.role, 'admin');
      assert.equal(await getGoogleIdentity(PAIRING_A), null);
    });

    await check('read: a legacy record that fails isGoogleIdentity reads as null (missing uid; v1 GIS shape with sub, no uid)', async () => {
      const fake = freshFake();
      // Missing uid.
      fake.store.set(legacyDocPath(), { email: ADMIN_EMAIL, role: 'admin', verifiedAtMs: LEGACY_VERIFIED_AT_MS });
      assert.equal(await getGoogleIdentity(null), null);
      // v1 GIS shape: sub instead of uid — must never be mistaken for
      // a Firebase identity (schemaVersion 2 gate in googleSignIn.ts).
      fake.store.set(legacyDocPath(), { sub: 'google-sub-123', email: ADMIN_EMAIL, role: 'admin', verifiedAtMs: LEGACY_VERIFIED_AT_MS });
      assert.equal(await getGoogleIdentity(null), null);
    });

    await check('read: role is re-derived from email on read — a stale stored role never survives', async () => {
      const fake = freshFake();
      // Admin email stored with a stale 'user' role.
      fake.store.set(legacyDocPath(), legacyAdmin({ role: 'user' }));
      assert.equal((await getGoogleIdentity(null))?.role, 'admin');
      // Non-admin email stored with a stale 'admin' role.
      fake.store.set(legacyDocPath(), legacyUser({ role: 'admin' }));
      assert.equal((await getGoogleIdentity(null))?.role, 'user');
    });

    await check('role: isAdmin / roleForEmail — both admins, case/whitespace-insensitive; everyone else is a user', async () => {
      assert.equal(isAdmin('faridahmed6682@gmail.com'), true);
      assert.equal(isAdmin('foridahmed6682@gmail.com'), true);
      assert.equal(isAdmin('FaridAhmed6682@GMAIL.COM'), true);
      assert.equal(isAdmin('  faridahmed6682@gmail.com  '), true);
      assert.equal(isAdmin(OTHER_EMAIL), false);
      assert.equal(isAdmin(null), false);
      assert.equal(isAdmin(''), false);
      assert.equal(roleForEmail(ADMIN_EMAIL), 'admin');
      assert.equal(roleForEmail(OTHER_EMAIL), 'user');
      assert.equal(roleForEmail(null), 'user');
    });

    await check('persist: storeFirebaseIdentity under a minted pairing does not touch the legacy doc', async () => {
      const fake = freshFake();
      const before = legacyAdmin();
      fake.store.set(legacyDocPath(), { ...before });
      const stored = await storeFirebaseIdentity(PAIRING_A, profileFor(UID_A, ADMIN_EMAIL, 'Fresh Name'));
      assert.equal(stored.uid, UID_A);
      assert.equal((await getGoogleIdentity(PAIRING_A))?.name, 'Fresh Name');
      assert.deepStrictEqual(rawDoc(fake, legacyDocPath()), before);
      assert.equal((await getGoogleIdentity(null))?.uid, UID_A);
    });

    await check('normalizePairingId: null is the legacy slot; a 32-hex id passes through; garbage is null', async () => {
      assert.equal(normalizePairingId(null), null);
      assert.equal(normalizePairingId(undefined), null);
      assert.equal(normalizePairingId(PAIRING_A), PAIRING_A);
      assert.equal(normalizePairingId('legacy'), null);
      assert.equal(normalizePairingId('short'), null);
      assert.equal(normalizePairingId('g'.repeat(32)), null);
    });

    await check('read: legacy file fallback with no cloud handle (data/google-identity.json)', async () => {
      setCloudHandleForTests(null);
      await fs.mkdir(DATA_DIR, { recursive: true });
      await fs.writeFile(LEGACY_FILE, JSON.stringify(legacyAdmin()), { mode: 0o600 });
      const identity = await getGoogleIdentity(null);
      assert.equal(identity?.uid, UID_A);
      assert.equal(identity?.email, ADMIN_EMAIL);
      assert.equal(identity?.role, 'admin');
      await fs.unlink(LEGACY_FILE).catch(() => undefined);
    });

    // === Probe: is adoption wired into the sign-in seam? ================
    // Canary: the legacy record carries name 'Legacy Name'; the fresh
    // verified profile carries name 'Fresh Name'. Only an adoption
    // copies the legacy record into the pairing slot.
    let signInAdopts: boolean | null = null;
    await check('probe: sign-in seam behaviour is recognisable (adopted legacy copy vs fresh profile)', async () => {
      const fake = freshFake();
      fake.store.set(legacyDocPath(), legacyAdmin());
      await signInWithFirebaseIdToken('token-admin', PAIRING_A);
      const pairing = rawDoc(fake, pairingDocPath(PAIRING_A));
      assert.ok(pairing, 'sign-in must leave an identity in the pairing slot');
      if (pairing.name === 'Legacy Name') {
        signInAdopts = true;
      } else if (pairing.name === 'Fresh Name') {
        signInAdopts = false;
      } else {
        assert.fail(`unexpected pairing identity after sign-in: name=${String(pairing.name)}`);
      }
    });
    const SIGN_IN_ADOPTS = signInAdopts === true;
    SIGN_IN_ADOPTS_SUMMARY = signInAdopts === true ? 'yes' : signInAdopts === false ? 'no' : 'inconclusive';

    // === Group S1: standalone adoptLegacyIdentity (assumed export) =====
    // Runs for real only when the export exists; otherwise PENDING.

    await specCheck('adopt: same-email legacy is copied into the pairing slot (verbatim, role re-derived)', HAS_STANDALONE_ADOPT, async () => {
      const fake = freshFake();
      const legacy = legacyAdmin();
      fake.store.set(legacyDocPath(), { ...legacy });
      const result = await (adoptLegacyIdentity as AdoptLegacyIdentityFn)(
        PAIRING_A,
        profileFor(UID_A, ADMIN_EMAIL),
      );
      assert.equal(result.adopted, true);
      assert.equal(result.identity?.uid, UID_A);
      assert.equal(result.identity?.email, ADMIN_EMAIL);
      const pairing = rawDoc(fake, pairingDocPath(PAIRING_A));
      assert.ok(pairing, 'adoption must write the pairing doc');
      assert.equal(pairing.uid, UID_A);
      assert.equal(pairing.email, ADMIN_EMAIL);
      assert.equal(pairing.name, 'Legacy Name');
      assert.equal(pairing.verifiedAtMs, LEGACY_VERIFIED_AT_MS);
      assert.equal(pairing.role, 'admin');
      assert.equal((await getGoogleIdentity(PAIRING_A))?.uid, UID_A);
    });

    await specCheck('adopt: never overwrites an existing pairing doc', HAS_STANDALONE_ADOPT, async () => {
      const fake = freshFake();
      const existing = {
        uid: UID_B,
        email: OTHER_EMAIL,
        name: 'Pairing Name',
        role: 'user',
        verifiedAtMs: PAIRING_VERIFIED_AT_MS,
      };
      fake.store.set(pairingDocPath(PAIRING_A), { ...existing });
      fake.store.set(legacyDocPath(), legacyAdmin());
      const result = await (adoptLegacyIdentity as AdoptLegacyIdentityFn)(
        PAIRING_A,
        profileFor(UID_A, ADMIN_EMAIL),
      );
      assert.equal(result.adopted, false);
      assert.equal(result.reason, 'pairing-identity-exists');
      assert.deepStrictEqual(rawDoc(fake, pairingDocPath(PAIRING_A)), existing);
      assert.deepStrictEqual(rawDoc(fake, legacyDocPath()), legacyAdmin());
    });

    await specCheck('adopt: refuses a legacy record that fails isGoogleIdentity (missing uid; v1 GIS shape)', HAS_STANDALONE_ADOPT, async () => {
      // Missing uid.
      const fakeA = freshFake();
      const invalidA = { email: ADMIN_EMAIL, role: 'admin', verifiedAtMs: LEGACY_VERIFIED_AT_MS };
      fakeA.store.set(legacyDocPath(), { ...invalidA });
      const resultA = await (adoptLegacyIdentity as AdoptLegacyIdentityFn)(
        PAIRING_A,
        profileFor(UID_A, ADMIN_EMAIL),
      );
      assert.equal(resultA.adopted, false);
      assert.equal(resultA.reason, 'legacy-invalid');
      assert.equal(rawDoc(fakeA, pairingDocPath(PAIRING_A)), undefined);
      // v1 GIS shape (sub, no uid).
      const fakeB = freshFake();
      const invalidB = { sub: 'google-sub-123', email: ADMIN_EMAIL, role: 'admin', verifiedAtMs: LEGACY_VERIFIED_AT_MS };
      fakeB.store.set(legacyDocPath(), { ...invalidB });
      const resultB = await (adoptLegacyIdentity as AdoptLegacyIdentityFn)(
        PAIRING_A,
        profileFor(UID_A, ADMIN_EMAIL),
      );
      assert.equal(resultB.adopted, false);
      assert.equal(resultB.reason, 'legacy-invalid');
      assert.equal(rawDoc(fakeB, pairingDocPath(PAIRING_A)), undefined);
    });

    await specCheck('adopt: refuses a legacy record with a different email', HAS_STANDALONE_ADOPT, async () => {
      const fake = freshFake();
      fake.store.set(legacyDocPath(), legacyUser());
      const result = await (adoptLegacyIdentity as AdoptLegacyIdentityFn)(
        PAIRING_A,
        profileFor(UID_A, ADMIN_EMAIL),
      );
      assert.equal(result.adopted, false);
      assert.equal(result.reason, 'email-mismatch');
      assert.equal(rawDoc(fake, pairingDocPath(PAIRING_A)), undefined);
      assert.deepStrictEqual(rawDoc(fake, legacyDocPath()), legacyUser());
    });

    await specCheck('adopt: the legacy record is NOT deleted by the adoption', HAS_STANDALONE_ADOPT, async () => {
      const fake = freshFake();
      const legacy = legacyAdmin();
      fake.store.set(legacyDocPath(), { ...legacy });
      const result = await (adoptLegacyIdentity as AdoptLegacyIdentityFn)(
        PAIRING_A,
        profileFor(UID_A, ADMIN_EMAIL),
      );
      assert.equal(result.adopted, true);
      assert.deepStrictEqual(rawDoc(fake, legacyDocPath()), legacy);
      assert.equal((await getGoogleIdentity(null))?.uid, UID_A);
    });

    await specCheck('adopt: role is re-derived from email — admin email stored as user becomes admin', HAS_STANDALONE_ADOPT, async () => {
      const fake = freshFake();
      fake.store.set(legacyDocPath(), legacyAdmin({ role: 'user' }));
      const result = await (adoptLegacyIdentity as AdoptLegacyIdentityFn)(
        PAIRING_A,
        profileFor(UID_A, ADMIN_EMAIL),
      );
      assert.equal(result.adopted, true);
      assert.equal(result.identity?.role, 'admin');
      assert.equal(rawDoc(fake, pairingDocPath(PAIRING_A))?.role, 'admin');
    });

    await specCheck('adopt: role is re-derived from email — non-admin email stored as admin becomes user', HAS_STANDALONE_ADOPT, async () => {
      const fake = freshFake();
      fake.store.set(legacyDocPath(), legacyUser({ role: 'admin' }));
      const result = await (adoptLegacyIdentity as AdoptLegacyIdentityFn)(
        PAIRING_B,
        profileFor(UID_A, OTHER_EMAIL),
      );
      assert.equal(result.adopted, true);
      assert.equal(result.identity?.role, 'user');
      assert.equal(rawDoc(fake, pairingDocPath(PAIRING_B))?.role, 'user');
    });

    await specCheck('adopt: no legacy doc adopts nothing and writes nothing', HAS_STANDALONE_ADOPT, async () => {
      const fake = freshFake();
      const result = await (adoptLegacyIdentity as AdoptLegacyIdentityFn)(
        PAIRING_A,
        profileFor(UID_A, ADMIN_EMAIL),
      );
      assert.equal(result.adopted, false);
      assert.equal(result.reason, 'no-legacy-identity');
      assert.equal(result.identity, null);
      assert.equal(rawDoc(fake, pairingDocPath(PAIRING_A)), undefined);
    });

    await specCheck('adopt: email match is case-insensitive (house style: isAdmin lower-cases)', HAS_STANDALONE_ADOPT, async () => {
      const fake = freshFake();
      fake.store.set(legacyDocPath(), legacyAdmin({ email: 'FaridAhmed6682@GMAIL.COM' }));
      const result = await (adoptLegacyIdentity as AdoptLegacyIdentityFn)(
        PAIRING_A,
        profileFor(UID_A, ADMIN_EMAIL),
      );
      assert.equal(result.adopted, true);
      assert.equal((await getGoogleIdentity(PAIRING_A))?.uid, UID_A);
    });

    // === Group S2: sign-in seam (signInWithFirebaseIdToken) =============
    // Runs for real only when the probe showed adoption is wired into
    // sign-in; otherwise PENDING.

    await specCheck('sign-in: adopts a same-email legacy identity into the minted pairing slot', SIGN_IN_ADOPTS, async () => {
      const fake = freshFake();
      const legacy = legacyAdmin();
      fake.store.set(legacyDocPath(), { ...legacy });
      const identity = await signInWithFirebaseIdToken('token-admin', PAIRING_A);
      assert.equal(identity.uid, UID_A);
      assert.equal(identity.email, ADMIN_EMAIL);
      const pairing = rawDoc(fake, pairingDocPath(PAIRING_A));
      assert.ok(pairing, 'sign-in must leave an identity in the pairing slot');
      assert.equal(pairing.uid, UID_A);
      assert.equal(pairing.email, ADMIN_EMAIL);
      assert.equal(pairing.name, 'Legacy Name');
      assert.equal(pairing.verifiedAtMs, LEGACY_VERIFIED_AT_MS);
      assert.equal(pairing.role, 'admin');
      // The legacy record itself is untouched.
      assert.deepStrictEqual(rawDoc(fake, legacyDocPath()), legacy);
    });

    await specCheck('sign-in: adoption never replaces an existing pairing identity with the legacy copy', SIGN_IN_ADOPTS, async () => {
      const fake = freshFake();
      const existing = {
        uid: UID_B,
        email: OTHER_EMAIL,
        name: 'Pairing Name',
        role: 'user',
        verifiedAtMs: PAIRING_VERIFIED_AT_MS,
      };
      fake.store.set(pairingDocPath(PAIRING_A), { ...existing });
      fake.store.set(legacyDocPath(), legacyAdmin());
      await signInWithFirebaseIdToken('token-admin', PAIRING_A);
      const pairing = rawDoc(fake, pairingDocPath(PAIRING_A));
      assert.ok(pairing, 'the pairing slot must still hold an identity');
      assert.notEqual(pairing.name, 'Legacy Name', 'the legacy copy must never overwrite the pairing slot');
      assert.notEqual(pairing.verifiedAtMs, LEGACY_VERIFIED_AT_MS, 'the legacy copy must never overwrite the pairing slot');
      assert.deepStrictEqual(rawDoc(fake, legacyDocPath()), legacyAdmin());
    });

    await specCheck('sign-in: a different-email legacy is left alone; the fresh verified profile is stored', SIGN_IN_ADOPTS, async () => {
      const fake = freshFake();
      const legacy = legacyUser();
      fake.store.set(legacyDocPath(), { ...legacy });
      const identity = await signInWithFirebaseIdToken('token-admin', PAIRING_A);
      assert.equal(identity.uid, UID_A);
      assert.equal(identity.email, ADMIN_EMAIL);
      const pairing = rawDoc(fake, pairingDocPath(PAIRING_A));
      assert.equal(pairing?.name, 'Fresh Name', 'with no matching legacy, the fresh profile is stored');
      assert.equal(pairing?.uid, UID_A);
      assert.deepStrictEqual(rawDoc(fake, legacyDocPath()), legacy);
    });

    await specCheck('sign-in: an invalid legacy record is refused; the fresh verified profile is stored', SIGN_IN_ADOPTS, async () => {
      const fake = freshFake();
      const invalid = { sub: 'google-sub-123', email: ADMIN_EMAIL, role: 'admin', verifiedAtMs: LEGACY_VERIFIED_AT_MS };
      fake.store.set(legacyDocPath(), { ...invalid });
      const identity = await signInWithFirebaseIdToken('token-admin', PAIRING_A);
      assert.equal(identity.uid, UID_A);
      assert.equal(rawDoc(fake, pairingDocPath(PAIRING_A))?.name, 'Fresh Name');
      assert.deepStrictEqual(rawDoc(fake, legacyDocPath()), invalid);
    });

    await specCheck('sign-in: the legacy record is NOT deleted by the adopting sign-in', SIGN_IN_ADOPTS, async () => {
      const fake = freshFake();
      const legacy = legacyAdmin();
      fake.store.set(legacyDocPath(), { ...legacy });
      await signInWithFirebaseIdToken('token-admin', PAIRING_A);
      assert.deepStrictEqual(rawDoc(fake, legacyDocPath()), legacy);
      assert.equal((await getGoogleIdentity(null))?.uid, UID_A);
    });

    await specCheck('sign-in: the adopted identity role is re-derived from email', SIGN_IN_ADOPTS, async () => {
      const fake = freshFake();
      fake.store.set(legacyDocPath(), legacyAdmin({ role: 'user' }));
      const identity = await signInWithFirebaseIdToken('token-admin', PAIRING_A);
      assert.equal(identity.role, 'admin');
      assert.equal(rawDoc(fake, pairingDocPath(PAIRING_A))?.role, 'admin');
    });
  } finally {
    setCloudHandleForTests(null);
    setFirebaseIdTokenVerifierForTests(null);
    if (savedRenderUrl === undefined) delete process.env.RENDER_EXTERNAL_URL;
    else process.env.RENDER_EXTERNAL_URL = savedRenderUrl;
    if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = savedNodeEnv;
    await fs.unlink(LEGACY_FILE).catch(() => undefined);
    await fs.rm(TMP_DIR, { recursive: true, force: true });
  }

  const realPassed = checks - failures.length;
  console.log(`\ntest-legacy-pairing-migration: ${realPassed}/${checks} real checks passed`);
  console.log(`  adoptLegacyIdentity export: ${HAS_STANDALONE_ADOPT ? 'present' : 'absent'}`);
  console.log(`  sign-in seam adopts legacy: ${SIGN_IN_ADOPTS_SUMMARY}`);
  console.log(`  spec-only checks pending implementation: ${pending.length}`);
  for (const name of pending) console.log(`    PENDING: ${name}`);
  if (failures.length > 0) {
    for (const f of failures) console.error(`  FAIL: ${f}`);
    process.exit(1);
  }
  console.log('test-legacy-pairing-migration: PASS');
}

// The probe result is captured inside main(); mirror it here for the
// summary via a module-level slot set by the probe check.
let SIGN_IN_ADOPTS_SUMMARY = 'unknown (probe did not run)';

await main();
