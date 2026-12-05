// Per-user provider-key pools — Google sign-in (2026-12-06, user order
// "রেন্ডার থেকে কি সরাও আর গুগল সাইন ইন সিস্টেম করো").
//
// Location (redesigned 2026-12-06 ~00:15 from ACTUAL Firebase console
// facts — project nexus-ai-9df20, read-only browser check fe51bf0c):
// the pools live as a SUBCOLLECTION under the existing
// `nexus_users/{uid}` tree — NOT the new top-level `siteUsers/{sub}`
// collection slice 3 first recommended. The console shows exactly two
// root collections (`nexus_users`, `nexus_users_by_email`) and the live
// rules already make `nexus_users/{uid}` owner-only, so a new top-level
// collection would have needed new rules for no benefit.
//
//   nexus_users/{uid}/keyPools/{googleSub}/providers/{provider}
//   nexus_users/{uid}/keyPools/{googleSub}/settings/preferences
//
// What `{uid}` is (verified in code, durableMemory.ts getCloudUid() /
// uidFromEnv): the single AGENT_FIRESTORE_UID env value — the owner's
// Firebase Auth uid in nexus-ai-9df20, copied once from the app. It is
// NOT the Google `sub` (a different value for the same person), and the
// server has no per-Google-account Firebase uid in the GIS design (no
// Firebase Auth session). So `{uid}` is only the shared root — the
// per-account separation is the `{googleSub}` doc id under it, plus the
// `ownerSub` field checked server-side on every read/write. The
// `nexus_users/{uid}` doc itself is NEVER written, and neither is the
// intermediate `keyPools/{googleSub}` doc — only the `providers/*` and
// `settings/preferences` docs beneath it, same convention as the rest of
// the tree (identity/shared, githubTokens/{pairingId}, ...).
//
// Rules note: the server uses the Admin SDK, which BYPASSES security
// rules entirely — per-user isolation is enforced in server code here,
// rules are only defence-in-depth. The live rules (published
// 2026-11-23, deny-all default, owner read/write under
// nexus_users/{uid}) were summarised from the console as covering
// subcollections by wildcard; the exact rules text was not captured in
// this session, so the parent must confirm the wildcard line covers a
// new `keyPools` subcollection name — if the live rules enumerate
// subcollection names instead, publish the explicit block given in the
// implementation report (console flow only, never a rules file in the
// repo). No rules change is needed for admin: the two admin emails are
// ALREADY the admins in those rules (email-based, equal power), and the
// server-side isAdmin() in googleSignIn.ts mirrors that list.
//
// Every doc carries `ownerSub`, checked on EVERY read/write; a doc whose
// ownerSub does not match the caller is treated as not-found, never
// returned. Every helper takes the `sub` only from the verified token
// (googleSignIn.ts googleSubForPairing) — never from the client
// body/query/path. A helper that took a caller-supplied sub would be a
// hole.
//
// Key values are AES-256-GCM encrypted at rest (the githubAuth.ts
// pattern). The encryption key: KEY_POOL_ENCRYPTION_KEY env (64 hex or
// base64 32 bytes) > SHA-256 derived from SERVER_AUTH_TOKEN
// (domain-separated) > machine-local data/key-pool-enc-key (0600,
// generated once). Never reuse GITHUB_TOKEN_ENCRYPTION_KEY. Decryption
// happens ONLY inside the LLM call path (readPoolKeysForCall); the
// Keys-tab list path never decrypts (listMaskedPool).
//
// Fail closed like cloud memory: when Firestore is unavailable there are
// NO keys for that user — never another user's pool, never a silent
// fallback to env keys. After the Render env keys are removed, a
// signed-out visitor has no keys at all (NO_PROVIDER_KEYS, intended).
// There is NO server-side env→Firestore migration: the user adds his
// keys via the Keys page UI himself (bulk upload). No key value is ever
// printed, logged, or stored outside Firestore.
import crypto from 'node:crypto';
import fs from 'fs/promises';
import path from 'path';
import type { Firestore } from 'firebase-admin/firestore';
import { getCloudUid, getFirestoreDb } from './durableMemory.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const KEY_FILE = path.join(DATA_DIR, 'key-pool-enc-key');

export type UserKeyProvider = 'gemini' | 'groq' | 'openrouter';
export const USER_KEY_PROVIDERS: readonly UserKeyProvider[] = ['gemini', 'groq', 'openrouter'];

export function isUserKeyProvider(value: unknown): value is UserKeyProvider {
  return value === 'gemini' || value === 'groq' || value === 'openrouter';
}

export const MAX_KEYS_PER_PROVIDER = 50;
export const MAX_POOL_LABEL_CHARS = 40;

/** A key value's format, by provider — the same prefix recogniser the
 * Keys-tab bulk upload uses (server.ts). Prefix-only on purpose: the
 * live test-before-save is what proves a key, not the shape. */
export function isValidPoolKeyFormat(provider: UserKeyProvider, value: string): boolean {
  const v = (value || '').trim();
  if (!v) return false;
  if (provider === 'gemini') return v.startsWith('AIza') || v.startsWith('AQ.');
  if (provider === 'groq') return v.startsWith('gsk_');
  return v.startsWith('sk-or-v1-');
}

interface EncryptedValue {
  iv: string;
  tag: string;
  data: string;
}

export interface UserPoolKeyEntry {
  /** Stable id: `key-<sha256-16 of value>` — never the value. */
  id: string;
  name: string;
  encrypted: EncryptedValue;
  /** First 4 chars only, computed at write time. */
  hint: string;
  projectId?: string;
  group?: string;
  disabled?: boolean;
  addedAtMs: number;
  lastTestedAtMs?: number;
  lastTestedOk?: boolean;
}

export interface UserKeyPoolDoc {
  ownerSub: string;
  provider: UserKeyProvider;
  schemaVersion: 1;
  updatedAtMs: number;
  keys: UserPoolKeyEntry[];
}

export interface MaskedPoolKey {
  id: string;
  provider: UserKeyProvider;
  name: string;
  /** First-4 hint only — never the value, never the ciphertext. */
  hint: string;
  projectId?: string;
  group?: string;
  disabled?: boolean;
  addedAtMs: number;
  status: 'live' | 'disabled';
}

/** A decrypted key for the LLM call path only. Values are used to call
 * the provider and never logged, persisted, or sent to a client. */
export interface PoolKeyForCall {
  id: string;
  provider: UserKeyProvider;
  apiKey: string;
  name: string;
  projectId?: string;
  group?: string;
}

export interface UserKeyPreferences {
  ownerSub: string;
  schemaVersion: 1;
  updatedAtMs: number;
  defaultModel?: string;
  chainOverrides?: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Cloud handle (same pattern as githubAuth.ts)
// ---------------------------------------------------------------------------
interface CloudHandle {
  db: Firestore;
  /** The nexus_users/{uid} root — AGENT_FIRESTORE_UID (durableMemory). */
  uid: string;
  /** The acting Google account (verified sub) this handle serves. */
  sub: string;
}

let cloudOverride: CloudHandle | null = null;
/** Test-only cloud override: when set, the pool reads/writes below use
 * this handle instead of the env-gated Admin SDK. Production never
 * sets it. The `sub` on the handle is the test's acting user. */
export function setUserKeyPoolsCloudHandleForTests(handle: CloudHandle | null): void {
  cloudOverride = handle;
}

function getCloudHandle(sub: string): CloudHandle | null {
  if (cloudOverride) {
    // The override is a test double for ONE acting user: it only serves
    // the sub it was created for, so a test that swaps users must swap
    // the handle too — a wrong-sub read through the override is a test
    // bug, refused here rather than silently served.
    if (cloudOverride.sub !== sub) return null;
    return cloudOverride;
  }
  const db = getFirestoreDb();
  const uid = getCloudUid();
  if (!db || !uid) return null;
  return { db, uid, sub };
}

/** True when the Firestore pool store is reachable for this user.
 * False = fail closed (no keys), never a fallback. */
export function isUserKeyPoolsAvailable(sub: string | null | undefined): boolean {
  if (!sub) return false;
  return getCloudHandle(sub) !== null;
}

function poolDocRef(db: Firestore, uid: string, sub: string, provider: UserKeyProvider) {
  return db
    .collection('nexus_users').doc(uid)
    .collection('keyPools').doc(sub)
    .collection('providers').doc(provider);
}

function prefsDocRef(db: Firestore, uid: string, sub: string) {
  return db
    .collection('nexus_users').doc(uid)
    .collection('keyPools').doc(sub)
    .collection('settings').doc('preferences');
}

function cleanSub(sub: string | null | undefined): string | null {
  const s = (sub || '').trim();
  return s ? s : null;
}

// ---------------------------------------------------------------------------
// Encryption (AES-256-GCM, githubAuth.ts pattern — separate key per store)
// ---------------------------------------------------------------------------

function parseKey(value: string): Buffer | null {
  const v = (value || '').trim();
  try {
    if (/^[0-9a-fA-F]{64}$/.test(v)) return Buffer.from(v, 'hex');
    const b = Buffer.from(v, 'base64');
    if (b.length === 32) return b;
  } catch {
    return null;
  }
  return null;
}

export function deriveKeyPoolEncryptionKey(serverToken: string): Buffer | null {
  const t = (serverToken || '').trim();
  if (!t) return null;
  return crypto.createHash('sha256').update(`nexus-key-pool-enc-v1:${t}`).digest();
}

async function readExistingFileKey(): Promise<Buffer | null> {
  try {
    return parseKey(await fs.readFile(KEY_FILE, 'utf-8'));
  } catch {
    return null;
  }
}

async function getOrCreateFileKey(): Promise<Buffer> {
  const existing = await readExistingFileKey();
  if (existing) return existing;
  await fs.mkdir(DATA_DIR, { recursive: true });
  try {
    await fs.access(KEY_FILE);
    const backup = `${KEY_FILE}.corrupt-${String(Date.now())}`;
    await fs.rename(KEY_FILE, backup).catch(() => undefined);
    console.error(`[user-key-pools] Key-pool encryption key file is corrupt — preserved as ${backup}; generating a new key. Keys encrypted with the old key can no longer be decrypted and must be re-added.`);
  } catch {
    // No key file at all — generate one below.
  }
  const generated = crypto.randomBytes(32);
  await fs.writeFile(KEY_FILE, generated.toString('hex'), { mode: 0o600 });
  return generated;
}

async function getPrimaryEncryptionKey(): Promise<Buffer> {
  const envKey = process.env.KEY_POOL_ENCRYPTION_KEY;
  if (envKey) {
    const parsed = parseKey(envKey);
    if (parsed) return parsed;
    console.warn('[user-key-pools] KEY_POOL_ENCRYPTION_KEY is set but not a 32-byte hex/base64 value; ignoring it.');
  }
  const derived = deriveKeyPoolEncryptionKey(process.env.SERVER_AUTH_TOKEN || '');
  if (derived) return derived;
  return getOrCreateFileKey();
}

async function getDecryptionKeys(): Promise<Buffer[]> {
  const out: Buffer[] = [];
  const push = (b: Buffer | null): void => {
    if (b && !out.some((x) => x.equals(b))) out.push(b);
  };
  const envKey = process.env.KEY_POOL_ENCRYPTION_KEY;
  if (envKey) push(parseKey(envKey));
  push(deriveKeyPoolEncryptionKey(process.env.SERVER_AUTH_TOKEN || ''));
  push(await readExistingFileKey());
  return out;
}

function encryptValue(key: Buffer, value: string): EncryptedValue {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

function decryptValue(key: Buffer, enc: EncryptedValue): string {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(enc.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(enc.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(enc.data, 'base64')), decipher.final()]).toString('utf8');
}

function tryDecrypt(enc: EncryptedValue, keys: Buffer[]): string | null {
  for (const key of keys) {
    try {
      return decryptValue(key, enc);
    } catch {
      // Wrong key for this payload — try the next candidate.
    }
  }
  return null;
}

/** Stable per-value id — the same value is the same key in every pool. */
export function poolKeyIdForValue(value: string): string {
  return `key-${crypto.createHash('sha256').update((value || '').trim()).digest('hex').slice(0, 16)}`;
}

function normalizePoolLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_POOL_LABEL_CHARS) return undefined;
  if (!/^[A-Za-z0-9._@-]+$/.test(trimmed)) return undefined;
  return trimmed;
}

function isPoolKeyEntry(value: unknown): value is UserPoolKeyEntry {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  const enc = v.encrypted as Record<string, unknown> | undefined;
  return (
    typeof v.id === 'string' && !!v.id &&
    typeof v.name === 'string' &&
    !!enc && typeof enc === 'object' &&
    typeof enc.iv === 'string' && typeof enc.tag === 'string' && typeof enc.data === 'string' &&
    typeof v.hint === 'string' &&
    typeof v.addedAtMs === 'number'
  );
}

function isPoolDoc(value: unknown): value is UserKeyPoolDoc {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.ownerSub === 'string' &&
    (v.provider === 'gemini' || v.provider === 'groq' || v.provider === 'openrouter') &&
    Array.isArray(v.keys) &&
    v.keys.every(isPoolKeyEntry)
  );
}

function toMasked(entry: UserPoolKeyEntry, provider: UserKeyProvider): MaskedPoolKey {
  return {
    id: entry.id,
    provider,
    name: entry.name,
    hint: entry.hint,
    ...(entry.projectId ? { projectId: entry.projectId } : {}),
    ...(entry.group ? { group: entry.group } : {}),
    ...(entry.disabled ? { disabled: true } : {}),
    addedAtMs: entry.addedAtMs,
    status: entry.disabled ? 'disabled' : 'live',
  };
}

// ---------------------------------------------------------------------------
// Pool read / write — every path asserts ownerSub === sub, fail closed.
// ---------------------------------------------------------------------------

/** Read one provider's pool doc for this user, or null when absent,
 * unavailable, or owned by someone else (tampered ownerSub reads as
 * not-found, never returned). Never throws. */
export async function readPool(sub: string | null | undefined, provider: UserKeyProvider): Promise<UserKeyPoolDoc | null> {
  const clean = cleanSub(sub);
  if (!clean || !isUserKeyProvider(provider)) return null;
  const handle = getCloudHandle(clean);
  if (!handle) return null;
  try {
    const snap = await poolDocRef(handle.db, handle.uid, clean, provider).get();
    if (!snap.exists) return null;
    const data: unknown = snap.data();
    if (!isPoolDoc(data)) return null;
    if (data.ownerSub !== clean) return null;
    return data;
  } catch (err) {
    console.error('[user-key-pools] Failed to read key pool:', err);
    return null;
  }
}

async function writePool(sub: string, provider: UserKeyProvider, doc: UserKeyPoolDoc): Promise<void> {
  const handle = getCloudHandle(sub);
  if (!handle) throw new Error('Key pools are unavailable — cloud storage is not configured.');
  const stamped: UserKeyPoolDoc = { ...doc, ownerSub: sub, provider, schemaVersion: 1, updatedAtMs: Date.now() };
  await poolDocRef(handle.db, handle.uid, sub, provider).set(stamped, { merge: true });
}

export interface AddPoolKeysInput {
  key: string;
  name?: string;
  projectId?: string;
  group?: string;
}

export interface AddPoolKeysResult {
  added: MaskedPoolKey[];
  rejected: Array<{ hint: string; reason: string }>;
}

/** Add keys to this user's pool (live-test-before-save happens in the
 * route, as for the JSON pools — this helper only validates format,
 * dedupes by value, encrypts and stamps). Throws when the cloud store
 * is unavailable — the route turns that into a 500, never a silent
 * "saved" that did not persist. */
export async function addKeysToPool(
  sub: string | null | undefined,
  provider: UserKeyProvider,
  raws: AddPoolKeysInput[],
): Promise<AddPoolKeysResult> {
  const clean = cleanSub(sub);
  if (!clean) throw new Error('A signed-in Google account is required to add keys to a pool.');
  if (!isUserKeyProvider(provider)) throw new Error('Unknown provider for key pool.');
  const existing = (await readPool(clean, provider)) ?? {
    ownerSub: clean,
    provider,
    schemaVersion: 1 as const,
    updatedAtMs: Date.now(),
    keys: [],
  };
  if (existing.keys.length >= MAX_KEYS_PER_PROVIDER) {
    throw new Error(`This provider's pool already holds ${String(MAX_KEYS_PER_PROVIDER)} keys — delete one first.`);
  }
  const added: MaskedPoolKey[] = [];
  const rejected: AddPoolKeysResult['rejected'] = [];
  const seenIds = new Set(existing.keys.map((k) => k.id));
  const encKey = await getPrimaryEncryptionKey();
  const now = Date.now();
  const nextKeys = [...existing.keys];
  for (const raw of raws) {
    const value = (raw.key || '').trim();
    const hint = `${value.slice(0, 4)}…`;
    if (!value) {
      rejected.push({ hint, reason: 'Key value is empty.' });
      continue;
    }
    if (!isValidPoolKeyFormat(provider, value)) {
      rejected.push({ hint, reason: 'Unrecognized key format for this provider.' });
      continue;
    }
    const id = poolKeyIdForValue(value);
    if (seenIds.has(id)) {
      rejected.push({ hint, reason: 'This key is already in the pool.' });
      continue;
    }
    if (nextKeys.length >= MAX_KEYS_PER_PROVIDER) {
      rejected.push({ hint, reason: `Pool cap of ${String(MAX_KEYS_PER_PROVIDER)} keys reached.` });
      continue;
    }
    const projectId = normalizePoolLabel(raw.projectId);
    const group = normalizePoolLabel(raw.group);
    if (raw.projectId !== undefined && raw.projectId.trim() !== '' && !projectId) {
      rejected.push({ hint, reason: 'Project label may only use letters, numbers, ".", "_", "@" and "-", at most 40 characters.' });
      continue;
    }
    if (raw.group !== undefined && raw.group.trim() !== '' && !group) {
      rejected.push({ hint, reason: 'Group label may only use letters, numbers, ".", "_", "@" and "-", at most 40 characters.' });
      continue;
    }
    const entry: UserPoolKeyEntry = {
      id,
      name: (raw.name || '').trim() || `${provider} key`,
      encrypted: encryptValue(encKey, value),
      hint: value.slice(0, 4),
      ...(projectId ? { projectId } : {}),
      ...(group ? { group } : {}),
      addedAtMs: now,
    };
    nextKeys.push(entry);
    seenIds.add(id);
    added.push(toMasked(entry, provider));
  }
  if (added.length > 0) {
    await writePool(clean, provider, { ...existing, keys: nextKeys });
  }
  return { added, rejected };
}

/** Delete one key from this user's pool. False when the pool/key does
 * not exist (or belongs to someone else — indistinguishable by design).
 * Only the owner sub can delete: the ref is built from the token sub. */
export async function deletePoolKey(
  sub: string | null | undefined,
  provider: UserKeyProvider,
  keyId: string,
): Promise<boolean> {
  const clean = cleanSub(sub);
  if (!clean || !isUserKeyProvider(provider)) return false;
  const doc = await readPool(clean, provider);
  if (!doc) return false;
  const next = doc.keys.filter((k) => k.id !== keyId);
  if (next.length === doc.keys.length) return false;
  await writePool(clean, provider, { ...doc, keys: next });
  return true;
}

/** Masked rows for the Keys tab — never a value, never ciphertext. */
export async function listMaskedPool(sub: string | null | undefined, provider: UserKeyProvider): Promise<MaskedPoolKey[]> {
  const doc = await readPool(sub, provider);
  if (!doc) return [];
  return doc.keys.map((k) => toMasked(k, provider));
}

export async function listMaskedPools(sub: string | null | undefined): Promise<MaskedPoolKey[]> {
  const out: MaskedPoolKey[] = [];
  for (const provider of USER_KEY_PROVIDERS) {
    out.push(...(await listMaskedPool(sub, provider)));
  }
  return out;
}

/** Decrypt this user's keys for the LLM call path ONLY. Returns [] when
 * the cloud store is unavailable (fail closed) or the pool is empty.
 * A key that cannot be decrypted is skipped (logged without values). */
export async function readPoolKeysForCall(sub: string | null | undefined, provider: UserKeyProvider): Promise<PoolKeyForCall[]> {
  const doc = await readPool(sub, provider);
  if (!doc) return [];
  const keys = await getDecryptionKeys();
  const out: PoolKeyForCall[] = [];
  for (const entry of doc.keys) {
    if (entry.disabled) continue;
    const value = tryDecrypt(entry.encrypted, keys);
    if (value === null) {
      console.error('[user-key-pools] A stored pool key could not be decrypted — it must be re-added.');
      continue;
    }
    out.push({
      id: entry.id,
      provider,
      apiKey: value,
      name: entry.name,
      ...(entry.projectId ? { projectId: entry.projectId } : {}),
      ...(entry.group ? { group: entry.group } : {}),
    });
  }
  return out;
}

/** Mark a pool key disabled (401) or re-enable it. Only the owner sub
 * can do this — the ref is built from the token sub. */
export async function setPoolKeyDisabled(
  sub: string | null | undefined,
  provider: UserKeyProvider,
  keyId: string,
  disabled: boolean,
): Promise<boolean> {
  const clean = cleanSub(sub);
  if (!clean || !isUserKeyProvider(provider)) return false;
  const doc = await readPool(clean, provider);
  if (!doc) return false;
  const entry = doc.keys.find((k) => k.id === keyId);
  if (!entry) return false;
  if (disabled) entry.disabled = true;
  else delete entry.disabled;
  await writePool(clean, provider, doc);
  return true;
}

// ---------------------------------------------------------------------------
// Preferences (per-user model prefs)
// ---------------------------------------------------------------------------

export async function readPreferences(sub: string | null | undefined): Promise<UserKeyPreferences | null> {
  const clean = cleanSub(sub);
  if (!clean) return null;
  const handle = getCloudHandle(clean);
  if (!handle) return null;
  try {
    const snap = await prefsDocRef(handle.db, handle.uid, clean).get();
    if (!snap.exists) return null;
    const data: unknown = snap.data();
    if (!data || typeof data !== 'object') return null;
    const v = data as Record<string, unknown>;
    if (v.ownerSub !== clean) return null;
    return {
      ownerSub: clean,
      schemaVersion: 1,
      updatedAtMs: typeof v.updatedAtMs === 'number' ? v.updatedAtMs : Date.now(),
      ...(typeof v.defaultModel === 'string' ? { defaultModel: v.defaultModel } : {}),
      ...(v.chainOverrides && typeof v.chainOverrides === 'object' && !Array.isArray(v.chainOverrides)
        ? { chainOverrides: v.chainOverrides as Record<string, string> }
        : {}),
    };
  } catch (err) {
    console.error('[user-key-pools] Failed to read preferences:', err);
    return null;
  }
}

export async function writePreferences(
  sub: string | null | undefined,
  prefs: { defaultModel?: string; chainOverrides?: Record<string, string> },
): Promise<void> {
  const clean = cleanSub(sub);
  if (!clean) throw new Error('A signed-in Google account is required to save preferences.');
  const handle = getCloudHandle(clean);
  if (!handle) throw new Error('Key pools are unavailable — cloud storage is not configured.');
  await prefsDocRef(handle.db, handle.uid, clean).set({
    ownerSub: clean,
    schemaVersion: 1,
    updatedAtMs: Date.now(),
    ...(prefs.defaultModel !== undefined ? { defaultModel: prefs.defaultModel } : {}),
    ...(prefs.chainOverrides !== undefined ? { chainOverrides: prefs.chainOverrides } : {}),
  }, { merge: true });
}

// ---------------------------------------------------------------------------
// Restore gating + legacy claiming
// ---------------------------------------------------------------------------

/** The redeploy self-heal (restoreServerKeysFromLocal) must NEVER run
 * signed-out and must never seed one user's keys into another user's
 * pool: it may run only when a Google identity is present. The client
 * restore checks this before sending anything, and the server rejects
 * restore-flagged POSTs without an identity (see server.ts
 * POST /api/secrets). */
export function canRestoreServerKeys(googleSub: string | null | undefined): boolean {
  return cleanSub(googleSub) !== null;
}

export interface LegacyKeyStamp {
  addedBy?: string | null;
  googleSub?: string | null;
}

/**
 * Legacy claiming (pure helper — the file writes live in the JSON-pool
 * code): unstamped keys belong to the legacy owner. On first Google
 * sign-in, the keys this browser's owner added are claimed by exactly
 * that one account (stamped with its `sub`); keys owned by anyone else
 * are left untouched and never become visible to the new account. The
 * `ownerKey` is the caller's pairing owner ('legacy' for the legacy
 * owner); a key is claimable when its pairing stamp matches the caller
 * (unstamped/'legacy' keys belong to the legacy owner only).
 */
export function claimLegacyKeysForGoogleSub<T extends LegacyKeyStamp>(
  keys: T[],
  sub: string,
  ownerKey: string,
): { claimed: T[]; claimedCount: number } {
  const clean = cleanSub(sub);
  if (!clean) return { claimed: keys, claimedCount: 0 };
  let claimedCount = 0;
  const claimed = keys.map((k) => {
    if (k.googleSub) return k;
    const addedBy = k.addedBy ?? null;
    const isCallersOwn = ownerKey === 'legacy'
      ? addedBy === null || addedBy === 'legacy'
      : addedBy === ownerKey;
    if (!isCallersOwn) return k;
    claimedCount++;
    return { ...k, googleSub: clean };
  });
  return { claimed, claimedCount };
}
