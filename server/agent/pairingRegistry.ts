// Pairing registry — server-side record of paired browsers (S18-M4,
// R1). Before this, a pairing id was minted on demand, kept forever,
// with no record anywhere: "unpair" deleted nothing server-side, an
// unpaired browser's id still selected its GitHub slot / memory file /
// session ownership, and the owner had no way to list or revoke a
// pairing.
//
// Registry file: data/pairings.json — { [pairingId]: { createdAt,
// lastSeenAt, revokedAt? } }. The pairing id is a slot selector, not
// a credential (every route still needs the server token), so the
// registry itself holds no secrets. Sync fs, same shape as
// sessionOwnership.ts: the checks run in synchronous route handlers.
//
// Enforcement lives in server.ts: the /api middleware after
// requireServerAuth 403s a revoked pairing id (except /api/auth/*, so
// a revoked browser can still re-pair and get a fresh id). The WS
// upgrades (voice live, screencast) check the server token only —
// revocation does not close an already-open WS; that is a known gap,
// recorded in the route comments.

import fs from 'fs';
import path from 'path';

export interface PairingRecord {
  createdAt: number;
  lastSeenAt: number;
  revokedAt?: number;
}

let registryFileOverride: string | null = null;
/** Test-only override for the registry file. Production never sets it. */
export function setPairingRegistryFileForTests(filePath: string | null): void {
  registryFileOverride = filePath;
  registryCache = null;
}

function registryFilePath(): string {
  return registryFileOverride || path.join(path.resolve(process.cwd(), 'data'), 'pairings.json');
}

let registryCache: Record<string, PairingRecord> | null = null;

function loadRegistry(): Record<string, PairingRecord> {
  if (registryCache) return registryCache;
  registryCache = {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(registryFilePath(), 'utf-8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Record<string, PairingRecord> = {};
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
          out[k] = rec;
        }
      }
      registryCache = out;
    }
  } catch {
    registryCache = {};
  }
  return registryCache;
}

function saveRegistry(): void {
  const snapshot = registryCache || {};
  const file = registryFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${String(process.pid)}`;
  fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2), 'utf-8');
  fs.renameSync(tmp, file);
}

/** Reset the in-memory cache (tests only — the file is untouched). */
export function resetPairingRegistryForTests(): void {
  registryCache = null;
}

/** Record a pairing id (first pair, or re-pair of the same browser).
 * A revoked entry stays revoked — re-pairing a revoked browser must
 * mint a fresh id (server.ts clears the cookie first), never revive
 * the revoked one. */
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
    registry[pairingId] = { createdAt: now, lastSeenAt: now };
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
 * the /api middleware keeps refusing it. Returns false when the id
 * is unknown or already revoked. */
export function revokePairing(pairingId: string): boolean {
  if (pairingId.length === 0) return false;
  const registry = loadRegistry();
  if (!Object.prototype.hasOwnProperty.call(registry, pairingId)) return false;
  const existing = registry[pairingId];
  if (existing.revokedAt) return false;
  existing.revokedAt = Date.now();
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

/** Non-revoked pairings for the owner's list (newest first). */
export function listPairings(): Array<{ id: string; createdAt: number; lastSeenAt: number }> {
  return Object.entries(loadRegistry())
    .filter(([, rec]) => !rec.revokedAt)
    .map(([id, rec]) => ({ id, createdAt: rec.createdAt, lastSeenAt: rec.lastSeenAt }))
    .sort((a, b) => b.createdAt - a.createdAt);
}
