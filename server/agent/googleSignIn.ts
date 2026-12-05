// Google sign-in — Google Identity Services (GIS) ID-token flow.
//
// User order (2026-12-06 ~00:02, main chat): "রেন্ডার থেকে কি সরাও আর
// গুগল সাইন ইন সিস্টেম করো" — remove the keys from Render and build the
// Google sign-in system. Safe order stands: build + prove sign-in FIRST,
// remove the Render env keys only after it is live.
//
// This is NOT Firebase Auth sign-in and NOT the Gmail/Calendar/Drive
// OAuth client (GOOGLE_OAUTH_CLIENT_ID in server/agent/googleApis.ts).
// The browser gets an ID token (JWT) from Google, POSTs it to
// POST /api/google/signin, and the server verifies it against Google's
// public keys with google-auth-library (JWKS RS256, iss/aud/exp) plus a
// server-minted single-use nonce (replay/CSRF protection — the GIS
// equivalent of the GitHub OAuth `state` in githubAuth.ts).
//
// No client secret is needed for verification, there is no code exchange
// and no callback redirect. The ID token expires in 1 hour and carries no
// refresh token, so NOTHING long-lived is stored or encrypted: the stored
// record is only the verified profile ({ sub, email, name, picture,
// role, verifiedAtMs }) — plaintext, like the GitHub connection meta.
// The stable per-account key for the key pools is the verified Google
// `sub` (never the email — emails can change); see
// server/agent/userKeyPools.ts. The pairing id is only the browser slot
// selector (same as GitHub), never the identity.
//
// Admins (user order 2026-12-06 ~00:12): faridahmed6682@gmail.com and
// foridahmed6682@gmail.com are the two MAIN ADMINS. The admin list lives
// in ONE place — ADMIN_EMAILS + isAdmin() below — and every admin
// decision in the server calls isAdmin(); never duplicate the list.
// The sign-in identity record carries role 'admin' | 'user', and
// GET /api/google/connection returns it so the client can read it. No
// admin panel is built here (the user said the panel comes later).
import crypto from 'node:crypto';
import fs from 'fs/promises';
import path from 'path';
import type { Firestore } from 'firebase-admin/firestore';
import { OAuth2Client } from 'google-auth-library';
import { getCloudUid, getFirestoreDb } from './durableMemory.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const IDENTITY_FILE = path.join(DATA_DIR, 'google-identity.json');
const NONCES_FILE = path.join(DATA_DIR, 'google-signin-nonces.json');

// ---------------------------------------------------------------------------
// Admins — THE single place the admin email list lives. Do not duplicate
// these addresses anywhere else in the server (or client) code: every
// admin decision calls isAdmin() here, so adding/removing an admin is a
// one-line change in this file. Comparison is case-insensitive (the user
// typed the second address without ".com" in chat — it is
// foridahmed6682@gmail.com, his known second account).
// ---------------------------------------------------------------------------
export const ADMIN_EMAILS: readonly string[] = Object.freeze([
  'faridahmed6682@gmail.com',
  'foridahmed6682@gmail.com',
]);

/** True when the email belongs to one of the two main admins. Trims and
 * lower-cases before comparing, so "FaridAhmed6682@GMAIL.COM" matches. */
export function isAdmin(email: string | null | undefined): boolean {
  const clean = (email || '').trim().toLowerCase();
  if (!clean) return false;
  return ADMIN_EMAILS.some((a) => a.toLowerCase() === clean);
}

export type GoogleUserRole = 'admin' | 'user';

/** The role for a verified Google email: 'admin' for the two main
 * admins, 'user' for every other signed-in account. */
export function roleForEmail(email: string | null | undefined): GoogleUserRole {
  return isAdmin(email) ? 'admin' : 'user';
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/** The GIS web OAuth Client ID (public by design — it is embedded in
 * the GIS button). NEW env var: GOOGLE_OAUTH_CLIENT_ID is already taken
 * by server/agent/googleApis.ts (Gmail/Calendar/Drive refresh-token
 * flow) and must NOT be reused here. */
export function getGoogleSignInClientId(): string {
  return (process.env.GOOGLE_SIGNIN_CLIENT_ID || '').trim();
}

export function isGoogleSignInConfigured(): boolean {
  return Boolean(getGoogleSignInClientId());
}

// ---------------------------------------------------------------------------
// Identity record
// ---------------------------------------------------------------------------

export interface GoogleIdentity {
  /** Stable Google account id — the per-account key-pool key. */
  sub: string;
  email: string;
  name?: string;
  picture?: string;
  emailVerified?: boolean;
  /** 'admin' for the two main admins, 'user' otherwise (isAdmin). */
  role: GoogleUserRole;
  verifiedAtMs: number;
}

export type GoogleConnection =
  | { connected: true; sub: string; email: string; name?: string; picture?: string; role: GoogleUserRole; verifiedAtMs: number }
  | { connected: false; error?: string };

const PAIRING_ID_RE = /^[0-9a-f]{32}$/;
export function normalizePairingId(value: string | null | undefined): string | null {
  return typeof value === 'string' && PAIRING_ID_RE.test(value) ? value : null;
}

function identityFileFor(pairingId: string | null): string {
  return pairingId ? path.join(DATA_DIR, `google-identity-${pairingId}.json`) : IDENTITY_FILE;
}

function isGoogleIdentity(value: unknown): value is GoogleIdentity {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.sub === 'string' && !!v.sub &&
    typeof v.email === 'string' && !!v.email &&
    (v.role === 'admin' || v.role === 'user' || v.role === undefined) &&
    typeof v.verifiedAtMs === 'number'
  );
}

function withRole(identity: GoogleIdentity): GoogleIdentity {
  // The role is always derived from the email by the single isAdmin()
  // check — a stored record predating roles, or one with a stale role,
  // is corrected on read, never trusted as written.
  return { ...identity, role: roleForEmail(identity.email) };
}

// ---------------------------------------------------------------------------
// Cloud handle (same pattern as githubAuth.ts / durableMemory.ts)
// ---------------------------------------------------------------------------
interface CloudHandle {
  db: Firestore;
  uid: string;
}

let cloudOverride: CloudHandle | null = null;
export function setCloudHandleForTests(handle: CloudHandle | null): void {
  cloudOverride = handle;
}

function getCloudHandle(): CloudHandle | null {
  if (cloudOverride) return cloudOverride;
  const db = getFirestoreDb();
  const uid = getCloudUid();
  if (!db || !uid) return null;
  return { db, uid };
}

/** Firestore doc ref for a pairing's identity: the legacy doc for null,
 * a per-pairing doc otherwise — mirroring githubAuth tokenDocRef. The
 * nexus_users/{uid} doc itself is never written. */
function identityDocRef(db: Firestore, uid: string, pairingId: string | null) {
  return db
    .collection('nexus_users')
    .doc(uid)
    .collection('googleIdentities')
    .doc(pairingId ?? 'legacy');
}

async function readIdentityFromFirestore(pairingId: string | null): Promise<GoogleIdentity | null> {
  const handle = getCloudHandle();
  if (!handle) return null;
  try {
    const snap = await identityDocRef(handle.db, handle.uid, pairingId).get();
    if (!snap.exists) return null;
    const data: unknown = snap.data();
    if (!isGoogleIdentity(data)) return null;
    return withRole(data);
  } catch (err) {
    console.error('[google-signin] Failed to read Google identity from Firestore:', err);
    return null;
  }
}

async function writeIdentityToFirestore(identity: GoogleIdentity, pairingId: string | null): Promise<void> {
  const handle = getCloudHandle();
  if (!handle) throw new Error('Cloud storage is not configured.');
  await identityDocRef(handle.db, handle.uid, pairingId).set({
    sub: identity.sub,
    email: identity.email,
    ...(identity.name ? { name: identity.name } : {}),
    ...(identity.picture ? { picture: identity.picture } : {}),
    ...(identity.emailVerified !== undefined ? { emailVerified: identity.emailVerified } : {}),
    role: identity.role,
    verifiedAtMs: identity.verifiedAtMs,
    schemaVersion: 1,
    updatedAtMs: Date.now(),
  });
}

async function deleteIdentityFromFirestore(pairingId: string | null): Promise<boolean> {
  const handle = getCloudHandle();
  if (!handle) return true;
  try {
    await identityDocRef(handle.db, handle.uid, pairingId).delete();
    return true;
  } catch (err) {
    console.error('[google-signin] Failed to delete Google identity from Firestore:', err);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Store / read / delete (Firestore first, local file fallback)
// ---------------------------------------------------------------------------

export async function storeGoogleIdentity(identity: GoogleIdentity, pairingId?: string | null): Promise<GoogleIdentity> {
  const pairing = normalizePairingId(pairingId ?? null);
  const stored = withRole(identity);
  if (getCloudHandle()) {
    try {
      await writeIdentityToFirestore(stored, pairing);
      await fs.unlink(identityFileFor(pairing)).catch(() => undefined);
      return stored;
    } catch (err) {
      console.error('[google-signin] Failed to persist Google identity to Firestore; falling back to local file:', err);
    }
  }
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(identityFileFor(pairing), JSON.stringify(stored, null, 2), { mode: 0o600 });
  return stored;
}

export async function readGoogleIdentity(pairingId?: string | null): Promise<GoogleIdentity | null> {
  const pairing = normalizePairingId(pairingId ?? null);
  const cloud = await readIdentityFromFirestore(pairing);
  if (cloud) return cloud;
  try {
    const raw = await fs.readFile(identityFileFor(pairing), 'utf-8');
    const parsed: unknown = JSON.parse(raw);
    if (!isGoogleIdentity(parsed)) return null;
    return withRole(parsed);
  } catch {
    return null;
  }
}

/** Boundary for the key-pool code (Slice 1): the verified identity for
 * this browser's pairing slot, or null when signed out. */
export async function getGoogleIdentity(pairingId?: string | null): Promise<GoogleIdentity | null> {
  return readGoogleIdentity(pairingId ?? null);
}

/** The verified Google `sub` for this browser's pairing slot, or null
 * when signed out. Pool helpers take the sub only from here — never
 * from the client body/query. */
export async function googleSubForPairing(pairingId?: string | null): Promise<string | null> {
  const identity = await readGoogleIdentity(pairingId ?? null);
  return identity ? identity.sub : null;
}

export async function deleteGoogleIdentity(pairingId?: string | null): Promise<boolean> {
  const pairing = normalizePairingId(pairingId ?? null);
  const cloudOk = await deleteIdentityFromFirestore(pairing);
  if (!cloudOk) return false;
  try {
    await fs.unlink(identityFileFor(pairing));
  } catch {
    // already gone
  }
  return true;
}

export async function getGoogleConnection(pairingId?: string | null): Promise<GoogleConnection> {
  const identity = await readGoogleIdentity(pairingId ?? null);
  if (!identity) return { connected: false };
  return {
    connected: true,
    sub: identity.sub,
    email: identity.email,
    ...(identity.name ? { name: identity.name } : {}),
    ...(identity.picture ? { picture: identity.picture } : {}),
    role: identity.role,
    verifiedAtMs: identity.verifiedAtMs,
  };
}

/** Disconnect: delete the stored identity record. There is no token to
 * revoke for a GIS ID-token flow (the ID token is short-lived and no
 * refresh token exists) — "disconnect" is deleting the record, so the
 * next connection probe reports signed out. The user's key pool is NOT
 * deleted (it is theirs for the next sign-in). */
export async function disconnectGoogleIdentity(pairingId?: string | null): Promise<{ success: boolean; error?: string }> {
  const deleted = await deleteGoogleIdentity(pairingId ?? null);
  if (!deleted) {
    return { success: false, error: 'Could not delete the stored Google sign-in — the cloud store was unreachable and the sign-in is still stored. Try again.' };
  }
  return { success: true };
}

// ---------------------------------------------------------------------------
// Single-use nonce (the GIS equivalent of the GitHub OAuth `state`)
// ---------------------------------------------------------------------------
// A crypto-random, 10-minute, single-use value bound to the pairing that
// minted it. The client fetches one from POST /api/google/nonce, passes
// it to GIS initialize(), and Google embeds it in the ID token; the
// server consumes it on sign-in and requires payload.nonce to match.
// Without it, a captured ID token could be replayed within its 1-hour
// life. Persisted in data/google-signin-nonces.json (0600, serialized
// queue — the githubAuth states pattern) so a restart between mint and
// sign-in does not invalidate it.

interface NonceRecord {
  expiry: number;
  pairingId: string | null;
}

const nonces = new Map<string, NonceRecord>();
let noncesLoadPromise: Promise<void> | null = null;

async function loadNonces(): Promise<void> {
  if (!noncesLoadPromise) {
    noncesLoadPromise = (async () => {
      try {
        const raw = await fs.readFile(NONCES_FILE, 'utf-8');
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          const now = Date.now();
          for (const [nonce, rec] of Object.entries(parsed as Record<string, unknown>)) {
            if (rec && typeof rec === 'object' && !Array.isArray(rec)) {
              const r = rec as Record<string, unknown>;
              if (typeof r.expiry === 'number' && r.expiry > now) {
                nonces.set(nonce, {
                  expiry: r.expiry,
                  pairingId: typeof r.pairingId === 'string' ? r.pairingId : null,
                });
              }
            }
          }
        }
      } catch {
        // No persisted nonces yet (or corrupt — start empty; a corrupt
        // file only costs a fresh sign-in click).
      }
    })();
  }
  await noncesLoadPromise;
}

function pruneNonces(): void {
  const now = Date.now();
  for (const [nonce, rec] of nonces) {
    if (rec.expiry <= now) nonces.delete(nonce);
  }
}

let persistNoncesQueue: Promise<void> = Promise.resolve();
async function persistNonces(): Promise<void> {
  const run = persistNoncesQueue.then(async () => {
    try {
      await fs.mkdir(DATA_DIR, { recursive: true });
      const obj: Record<string, NonceRecord> = {};
      const now = Date.now();
      for (const [nonce, rec] of nonces) {
        if (rec.expiry > now) obj[nonce] = rec;
      }
      const tmp = `${NONCES_FILE}.tmp-${String(process.pid)}-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`;
      await fs.writeFile(tmp, JSON.stringify(obj), { encoding: 'utf-8', mode: 0o600 });
      await fs.rename(tmp, NONCES_FILE);
      await fs.chmod(NONCES_FILE, 0o600).catch(() => {});
    } catch (e) {
      console.error('[google-signin] Failed to persist sign-in nonces:', e);
    }
  });
  persistNoncesQueue = run.catch(() => undefined);
  await run;
}

export async function newGoogleSignInNonce(pairingId?: string | null): Promise<string> {
  await loadNonces();
  pruneNonces();
  const nonce = crypto.randomBytes(24).toString('hex');
  nonces.set(nonce, { expiry: Date.now() + 10 * 60 * 1000, pairingId: normalizePairingId(pairingId ?? null) });
  await persistNonces();
  return nonce;
}

/** Consume a nonce and return the pairing it was bound to. `{ ok: false }`
 * when unknown, expired, or already consumed — the sign-in must refuse
 * those outright instead of falling back to the pairing cookie. */
export async function consumeGoogleSignInNonce(
  nonce: string,
): Promise<{ ok: true; pairingId: string | null } | { ok: false }> {
  await loadNonces();
  pruneNonces();
  const rec = nonces.get(nonce);
  nonces.delete(nonce);
  await persistNonces();
  if (!rec || rec.expiry <= Date.now()) return { ok: false };
  return { ok: true, pairingId: rec.pairingId };
}

/** Test-only: drop the in-memory nonce cache so the next call re-reads
 * the file from disk. Never call in production code. */
export function resetGoogleSignInNoncesForTests(): void {
  nonces.clear();
  noncesLoadPromise = null;
}

// ---------------------------------------------------------------------------
// ID-token verification
// ---------------------------------------------------------------------------

export interface GoogleIdTokenPayload {
  sub: string;
  email: string;
  name?: string;
  picture?: string;
  email_verified?: boolean;
  nonce?: string;
  iss: string;
  aud: string | string[];
  exp?: number;
}

type IdTokenVerifier = (credential: string) => Promise<GoogleIdTokenPayload>;

let verifierOverride: IdTokenVerifier | null = null;
/** Test-only: replace the Google verification with a stub (no live
 * Google needed). Production never sets it. */
export function setGoogleIdTokenVerifierForTests(fn: IdTokenVerifier | null): void {
  verifierOverride = fn;
}

async function defaultVerifyIdToken(credential: string): Promise<GoogleIdTokenPayload> {
  const clientId = getGoogleSignInClientId();
  const client = new OAuth2Client();
  const ticket = await client.verifyIdToken({ idToken: credential, audience: clientId });
  const payload = ticket.getPayload();
  if (!payload) throw new Error('Google ID token has no payload.');
  return {
    sub: payload.sub,
    email: payload.email ?? '',
    ...(payload.name ? { name: payload.name } : {}),
    ...(payload.picture ? { picture: payload.picture } : {}),
    ...(payload.email_verified !== undefined ? { email_verified: payload.email_verified } : {}),
    ...(payload.nonce ? { nonce: payload.nonce } : {}),
    iss: payload.iss,
    aud: payload.aud,
    ...(payload.exp !== undefined ? { exp: payload.exp } : {}),
  };
}

/**
 * Verify a GIS ID token: JWKS RS256 signature + iss/aud/exp via
 * google-auth-library, then the explicit checks below (which also cover
 * the stubbed verifier in tests). Throws on any failure — the route
 * turns that into a 400/401, never a signed-in session.
 *
 * - `iss` must be accounts.google.com (either form).
 * - `aud` must equal the configured GOOGLE_SIGNIN_CLIENT_ID.
 * - `exp` must be in the future.
 * - When `expectedNonce` is given, the token's `nonce` must equal it
 *   exactly (the nonce was already consumed single-use by the caller).
 * - `sub` and `email` must be present — the pool key and the admin
 *   check both depend on them.
 */
export async function verifyGoogleIdToken(
  credential: string,
  opts?: { expectedNonce?: string | null },
): Promise<GoogleIdTokenPayload> {
  if (!isGoogleSignInConfigured()) {
    throw new Error('Google sign-in is not configured — set GOOGLE_SIGNIN_CLIENT_ID on the server.');
  }
  if (!credential || typeof credential !== 'string') {
    throw new Error('No Google credential was provided.');
  }
  const clientId = getGoogleSignInClientId();
  const payload = await (verifierOverride ?? defaultVerifyIdToken)(credential);
  if (!payload || typeof payload !== 'object') throw new Error('Google ID token could not be verified.');
  if (!payload.sub) throw new Error('Google ID token has no subject (sub).');
  if (!payload.email) throw new Error('Google ID token has no email.');
  if (payload.iss !== 'https://accounts.google.com' && payload.iss !== 'accounts.google.com') {
    throw new Error('Google ID token issuer is not Google.');
  }
  const aud = payload.aud;
  const audOk = typeof aud === 'string' ? aud === clientId : Array.isArray(aud) && aud.includes(clientId);
  if (!audOk) throw new Error('Google ID token was issued for a different app (audience mismatch).');
  if (typeof payload.exp === 'number' && payload.exp * 1000 <= Date.now()) {
    throw new Error('Google ID token has expired — sign in again.');
  }
  if (opts?.expectedNonce !== undefined && opts.expectedNonce !== null) {
    if (payload.nonce !== opts.expectedNonce) {
      throw new Error('Google ID token nonce does not match the sign-in request — sign in again.');
    }
  }
  return payload;
}

/**
 * Full sign-in: consume the single-use nonce (bound to this pairing),
 * verify the ID token against it, and store the verified identity
 * (with its admin-derived role) for this pairing slot. Throws on any
 * failure — nothing is stored for a failed sign-in.
 */
export async function signInWithGoogleCredential(
  credential: string,
  nonce: string,
  pairingId?: string | null,
): Promise<GoogleIdentity> {
  const pairing = normalizePairingId(pairingId ?? null);
  if (!nonce || typeof nonce !== 'string') {
    throw new Error('A fresh sign-in nonce is required — request one and sign in again.');
  }
  const consumed = await consumeGoogleSignInNonce(nonce);
  if (!consumed.ok) {
    throw new Error('Sign-in nonce is invalid, expired, or already used — request a fresh sign-in.');
  }
  if (consumed.pairingId !== pairing) {
    throw new Error('Sign-in nonce was minted for a different browser — request a fresh sign-in.');
  }
  const payload = await verifyGoogleIdToken(credential, { expectedNonce: nonce });
  const identity: GoogleIdentity = {
    sub: payload.sub,
    email: payload.email,
    ...(payload.name ? { name: payload.name } : {}),
    ...(payload.picture ? { picture: payload.picture } : {}),
    ...(payload.email_verified !== undefined ? { emailVerified: payload.email_verified } : {}),
    role: roleForEmail(payload.email),
    verifiedAtMs: Date.now(),
  };
  return storeGoogleIdentity(identity, pairing);
}
