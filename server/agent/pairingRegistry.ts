// Pairing registry — server-side record of paired browsers (S18-M4,
// R1). Before this, a pairing id was minted on demand, kept forever,
// with no record anywhere: "unpair" deleted nothing server-side, an
// unpaired browser's id still selected its GitHub slot / memory file /
// session ownership, and the owner had no way to list or revoke a
// pairing.
//
// Registry file: data/pairings.json — { [pairingId]: { createdAt,
// lastSeenAt, revokedAt?, isOwner? } }. The pairing id is a slot
// selector, not a credential (every route still needs the server
// token), so the registry itself holds no secrets. Sync fs, same shape
// as sessionOwnership.ts: the checks run in synchronous route handlers.
//
// R4 S03-H2: this registry is durable now too — one Firestore
// document (nexus_users/{uid}/serverState/pairings, see
// durableRegistries.ts) is the home and data/pairings.json is the
// offline fallback / local mirror (cloud-first merge; a stale file
// never overrides a Firestore record). Boot hydrates it before
// listen(); saves write through to both. When Firestore is
// unconfigured the file behaviour is exactly as before. Without this
// move the cookie claim could not be trusted across redeploys on its
// own: a claim keyed by pairing id is only as durable as the pairing
// registry that defines which id is the owner.
//
// OWNER (R3 S01 C-1/M-6): "legacy owner" used to mean "no pairing
// cookie" — any paired caller became the owner by dropping the cookie,
// bypassing every owner-only gate and revocation itself. Owner powers
// are now bound to a server-side record instead: the `isOwner` flag on
// a pairing record. The FIRST pairing ever registered becomes the
// owner (first-pair-wins — the owner is the one who holds the server
// token and pairs first); the owner can adopt further pairings
// (their own second browser/phone) via adoptOwnerPairing, and
// revoking an owner pairing clears its owner flag. A request with no
// pairing cookie is never the owner. A genuinely legacy (pre-Feature-B)
// browser re-pairs once through POST /api/auth/pair and its fresh id
// is registered — if no owner exists yet it becomes the owner.
//
// Enforcement lives in server.ts: the /api middleware after
// the /api revocation middleware 403s a revoked pairing id (except /api/auth/*, so
// a revoked browser can still re-pair and get a fresh id). The WS
// upgrades (voice live, screencast) also check revocation and refuse
// revoked pairings (R2 L-4); revoking closes the pairing's open voice
// and screencast sessions (server.ts revoke handler).

import fs from 'fs';
import path from 'path';
import type { CloudMirror } from './cloudMirror.ts';

export interface PairingRecord {
  createdAt: number;
  lastSeenAt: number;
  revokedAt?: number;
  /** R3 S01 C-1: this pairing holds owner powers (see the header note).
   * First-pair-wins at registration; the owner may adopt more. */
  isOwner?: boolean;
}

/** The registry payload as stored in Firestore / the file. */
export type PairingRegistrySnapshot = Record<string, PairingRecord>;

let registryFileOverride: string | null = null;
/** Test-only override for the registry file. Production never sets it. */
export function setPairingRegistryFileForTests(filePath: string | null): void {
  registryFileOverride = filePath;
  registryCache = null;
  registryHydrated = false;
  registryHydratePromise = null;
  registryLastHydrateAttemptMs = 0;
}

function registryFilePath(): string {
  return registryFileOverride || path.join(path.resolve(process.cwd(), 'data'), 'pairings.json');
}

let registryCache: Record<string, PairingRecord> | null = null;

// --- Durable home (R4 S03-H2): Firestore mirror + hydrate. ---------
// Same tri-state as the cookie claims (see browserWorker.ts).
let registryMirror: CloudMirror<PairingRegistrySnapshot> | null | undefined = undefined;
let registryHydrated = false;
let registryHydratePromise: Promise<void> | null = null;
let registryLastHydrateAttemptMs = 0;
let pendingRegistryCloudSave: Promise<void> | null = null;
const REGISTRY_HYDRATE_RETRY_MS = 60_000;

/** Install the cloud mirror (production: initDurableRegistries at
 * boot; tests: an in-memory fake). Pass null for explicit no-cloud. */
export function setPairingRegistryMirror(mirror: CloudMirror<PairingRegistrySnapshot> | null): void {
  registryMirror = mirror;
  registryHydrated = false;
  registryHydratePromise = null;
  registryLastHydrateAttemptMs = 0;
}
/** Test-only alias with the ForTests naming used by the other setters. */
export function setPairingRegistryMirrorForTests(mirror: CloudMirror<PairingRegistrySnapshot> | null): void {
  setPairingRegistryMirror(mirror);
}

/** Parse the registry file (no cache): the snapshot plus its mtime,
 * or null when there is no file / it is unreadable. */
function readRegistryFileSnapshot(): { registry: PairingRegistrySnapshot; mtimeMs: number } | null {
  const file = registryFilePath();
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf-8'));
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(file).mtimeMs;
    } catch {
      /* keep 0 */
    }
    const out: PairingRegistrySnapshot = {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (v && typeof v === 'object' && typeof (v as Record<string, unknown>).createdAt === 'number') {
          const rec: PairingRecord = {
            createdAt: (v as Record<string, unknown>).createdAt as number,
            lastSeenAt: typeof (v as Record<string, unknown>).lastSeenAt === 'number'
              ? (v as Record<string, unknown>).lastSeenAt as number
              : (v as Record<string, unknown>).createdAt as number,
          };
          if (typeof (v as Record<string, unknown>).revokedAt === 'number') {
            rec.revokedAt = (v as Record<string, unknown>).revokedAt as number;
          }
          if ((v as Record<string, unknown>).isOwner === true) {
            rec.isOwner = true;
          }
          out[k] = rec;
        }
      }
    }
    return { registry: out, mtimeMs };
  } catch {
    return null;
  }
}

/** File write only (atomic tmp-file + rename). */
function writeRegistryFile(snapshot: PairingRegistrySnapshot): void {
  const file = registryFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${String(process.pid)}`;
  fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2), 'utf-8');
  fs.renameSync(tmp, file);
}

/** Hydrate the registry from the cloud mirror (merge rule: the cloud
 * record wins when it is at least as new as the file; a strictly
 * newer file is pushed UP to the cloud at once). Returns true when
 * the merge decision is final; false when neither side had a record
 * (retry later). Never throws. Returns whether the merge settled and
 * whether a cloud record supplied the registry. */
export async function hydratePairingRegistryFromCloud(): Promise<{ settled: boolean; fromCloud: boolean }> {
  const mirror = registryMirror;
  if (!mirror) {
    loadRegistry();
    return { settled: true, fromCloud: false };
  }
  const file = readRegistryFileSnapshot();
  let cloud: { updatedAtMs: number; data: PairingRegistrySnapshot } | null = null;
  try {
    cloud = await mirror.load();
  } catch {
    cloud = null;
  }
  if (cloud && (!file || cloud.updatedAtMs >= file.mtimeMs)) {
    registryCache = cloud.data;
    writeRegistryFile(cloud.data);
    return { settled: true, fromCloud: true };
  }
  if (file) {
    registryCache = file.registry;
    try {
      await mirror.save(file.registry, file.mtimeMs);
    } catch {
      /* adopt on the next hydrate — the file still holds it */
    }
    return { settled: true, fromCloud: false };
  }
  registryCache = {};
  return { settled: false, fromCloud: false };
}

/** Make sure the registry has been hydrated from the cloud (once per
 * process once the merge settles; an unsettled attempt retries at
 * most once a minute). Awaited at boot before listen(); the sync
 * accessors below serve from the cache after that. No-op when there
 * is no mirror. */
export async function ensurePairingRegistryReady(): Promise<void> {
  if (registryHydrated || !registryMirror) return;
  if (registryHydratePromise) {
    await registryHydratePromise;
    return;
  }
  if (Date.now() - registryLastHydrateAttemptMs < REGISTRY_HYDRATE_RETRY_MS) return;
  registryLastHydrateAttemptMs = Date.now();
  registryHydratePromise = hydratePairingRegistryFromCloud()
    .catch(() => ({ settled: false, fromCloud: false }))
    .then(({ settled }) => {
      if (settled) registryHydrated = true;
    });
  await registryHydratePromise;
  registryHydratePromise = null;
}

/** Await the latest cloud write kicked off by a registration change
 * (the file already holds it synchronously). Races a 10 s timer so a
 * hung Firestore can never stall a request. */
export async function flushPairingRegistryToCloud(): Promise<void> {
  const pending = pendingRegistryCloudSave;
  if (!pending) return;
  await Promise.race([
    pending.catch(() => undefined),
    new Promise<void>((resolve) => setTimeout(() => { resolve(); }, 10000)),
  ]);
}

function loadRegistry(): Record<string, PairingRecord> {
  if (registryCache) return registryCache;
  const snapshot = readRegistryFileSnapshot();
  registryCache = snapshot ? snapshot.registry : {};
  return registryCache;
}

function saveRegistry(): void {
  const snapshot = registryCache || {};
  writeRegistryFile(snapshot);
  // Write-through to the durable home (fire-and-forget — the file
  // already holds it). A failed cloud save resolves, never throws.
  if (registryMirror) {
    pendingRegistryCloudSave = registryMirror
      .save(JSON.parse(JSON.stringify(snapshot)) as PairingRegistrySnapshot, Date.now())
      .catch(() => undefined);
  }
}

/** Reset the in-memory cache (tests only — the file is untouched).
 * Also resets the cloud hydrate state, so the next ensure re-runs the
 * cloud-first merge exactly as a fresh process would. */
export function resetPairingRegistryForTests(): void {
  registryCache = null;
  registryHydrated = false;
  registryHydratePromise = null;
  registryLastHydrateAttemptMs = 0;
}

/** The pairing ids recorded as owners (usually one — the first
 * pairing — plus any the owner adopted). Empty when no pairing has
 * ever been registered (e.g. after a data/ wipe on redeploy): the
 * next registration becomes the owner (see registerPairing). */
export function getOwnerPairingIds(): string[] {
  return Object.entries(loadRegistry())
    .filter(([, rec]) => rec.isOwner === true && !rec.revokedAt)
    .map(([id]) => id);
}

/** True when this pairing id holds owner powers. A null/unknown id is
 * never the owner — in particular a request with no pairing cookie is
 * NOT the owner (R3 S01 C-1: cookie-absence was the old, bypassable
 * owner test). */
export function isOwnerPairing(pairingId: string | null | undefined): boolean {
  if (typeof pairingId !== 'string' || pairingId.length === 0) return false;
  const registry = loadRegistry();
  if (!Object.prototype.hasOwnProperty.call(registry, pairingId)) return false;
  const rec = registry[pairingId];
  return rec.isOwner === true && !rec.revokedAt;
}

/** The owner adopts another pairing (their own second browser/phone)
 * into the owner set, so it passes the owner-only gates too (R3 S01
 * M-6: a browser paired after Feature B used to get 403 on
 * Verify/Lint/Install from the owner's own second browser). Returns
 * false when the id is unknown or revoked — only a live pairing can
 * be adopted. */
export function adoptOwnerPairing(pairingId: string): boolean {
  if (pairingId.length === 0) return false;
  const registry = loadRegistry();
  if (!Object.prototype.hasOwnProperty.call(registry, pairingId)) return false;
  const existing = registry[pairingId];
  if (existing.revokedAt) return false;
  if (existing.isOwner === true) return true;
  existing.isOwner = true;
  saveRegistry();
  return true;
}

/** Record a pairing id (first pair, or re-pair of the same browser).
 * A revoked entry stays revoked — re-pairing a revoked browser must
 * mint a fresh id (server.ts clears the cookie first), never revive
 * the revoked one. R3 S01 C-1: when no owner is recorded yet, this
 * registration claims ownership — the first pairing to register is
 * the owner's browser (it holds the server token and pairs first). */
export function registerPairing(pairingId: string): void {
  if (pairingId.length === 0) return;
  const registry = loadRegistry();
  // Index-signature reads are typed always-defined (no
  // noUncheckedIndexedAccess), so presence is tested with
  // hasOwnProperty — the same shape as sessionOwnership.ts — never
  // with a truthiness check on the read value.
  if (Object.prototype.hasOwnProperty.call(registry, pairingId)) {
    const existing = registry[pairingId];
    if (existing.revokedAt) return;
    existing.lastSeenAt = Date.now();
  } else {
    const now = Date.now();
    const rec: PairingRecord = { createdAt: now, lastSeenAt: now };
    if (!Object.values(registry).some((r) => r.isOwner === true && !r.revokedAt)) {
      rec.isOwner = true;
    }
    registry[pairingId] = rec;
  }
  saveRegistry();
}

/** Remove a pairing's record entirely (self unpair cleanup). A revoked
 * entry is NOT removed by this — revocation must stay recorded. */
export function removePairing(pairingId: string): boolean {
  if (pairingId.length === 0) return false;
  const registry = loadRegistry();
  if (!Object.prototype.hasOwnProperty.call(registry, pairingId)) return false;
  const existing = registry[pairingId];
  if (existing.revokedAt) return false;
  const rest: Record<string, PairingRecord> = {};
  for (const [k, v] of Object.entries(registry)) {
    if (k !== pairingId) rest[k] = v;
  }
  registryCache = rest;
  saveRegistry();
  return true;
}

/** Owner revokes a pairing: the id stays recorded with revokedAt so
 * the /api middleware keeps refusing it. Revoking also clears the
 * owner flag — a revoked pairing holds no owner powers even if it
 * was adopted (if it was the only owner, the owner set empties and
 * the next registration claims ownership). Returns false when the id
 * is unknown or already revoked. */
export function revokePairing(pairingId: string): boolean {
  if (pairingId.length === 0) return false;
  const registry = loadRegistry();
  if (!Object.prototype.hasOwnProperty.call(registry, pairingId)) return false;
  const existing = registry[pairingId];
  if (existing.revokedAt) return false;
  existing.revokedAt = Date.now();
  delete existing.isOwner;
  saveRegistry();
  return true;
}

/** True when this pairing id has been revoked by the owner. Unknown
 * ids (never registered — e.g. minted before the registry existed)
 * are NOT revoked: revocation is an explicit owner act, and legacy
 * browsers carry no pairing id at all. */
export function isPairingRevoked(pairingId: string | null | undefined): boolean {
  if (typeof pairingId !== 'string' || pairingId.length === 0) return false;
  const registry = loadRegistry();
  if (!Object.prototype.hasOwnProperty.call(registry, pairingId)) return false;
  return registry[pairingId].revokedAt !== undefined;
}

/** Non-revoked pairings for the owner's list (newest first). Each
 * entry carries isOwner so the UI can show which browsers hold owner
 * powers (and which can be adopted). */
export function listPairings(): Array<{ id: string; createdAt: number; lastSeenAt: number; isOwner: boolean }> {
  return Object.entries(loadRegistry())
    .filter(([, rec]) => !rec.revokedAt)
    .map(([id, rec]) => ({ id, createdAt: rec.createdAt, lastSeenAt: rec.lastSeenAt, isOwner: rec.isOwner === true }))
    .sort((a, b) => b.createdAt - a.createdAt);
}
