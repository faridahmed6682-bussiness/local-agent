// Session ownership — multi-user isolation (S18 wave, bug-hunt round 2).
//
// Only the GitHub token path was pairing-scoped. Every other subsystem
// keyed its data by a client-supplied session id (session_<Date.now()>,
// enumerable, and listed by GET /api/chats) under one shared server
// token — so any paired browser could read/continue/overwrite another
// pairing's chat, project, memory, deploy, keys, live tab, or job.
//
// This module is the single ownership rule every route/tool consults:
//
//   owner key = the pairing id, or 'legacy' for browsers paired before
//   Feature B (the owner's phone) and Bearer-only clients (the app).
//
//   A session is owned by the pairing that FIRST used it (recorded in
//   data/session-owners.json). Sessions with stored data but no record
//   predate this file — they belong to 'legacy' (the owner), never to the
//   first stranger who guesses the id. A session with no record and no
//   stored data is unclaimed: first use claims it.
//
// Live browser sessions are ephemeral — their owners live in the
// process-local map in server/agent/browserWorker.ts (liveSessionOwners
// + canAccessLiveSession), NOT here: the parallel map that used to live
// in this file (recordLiveSessionOwner / checkLiveSessionAccess / …)
// had zero callers and was removed in R2 (S03 L1) so a future fix cannot
// be wired to the wrong registry. This module owns chat/project session
// ownership only.

import fs from 'fs';
import path from 'path';

/** Owner key for browsers with no pairing cookie (pre-Feature-B pairings,
 * Bearer-only app clients). This is the owner's slot. */
export const LEGACY_OWNER = 'legacy';

/** Canonical owner key for a pairing id (null = legacy/default). */
export function ownerKeyForPairing(pairingId: string | null | undefined): string {
  return pairingId || LEGACY_OWNER;
}

function safeSessionId(sessionId: string): string {
  return (sessionId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'default';
}

// ---------------------------------------------------------------------------
// Session-owner registry (data/session-owners.json)
// ---------------------------------------------------------------------------

interface OwnerRecord {
  owner: string;
  createdAt: number;
}

let ownersFileOverride: string | null = null;
/** Test-only override for the registry file (same pattern as
 * setDeployServicesCloudHandleForTests). Production never sets it. */
export function setSessionOwnersFileForTests(filePath: string | null): void {
  ownersFileOverride = filePath;
  ownersCache = null;
}

function ownersFilePath(): string {
  return ownersFileOverride || path.join(path.resolve(process.cwd(), 'data'), 'session-owners.json');
}

let ownersCache: Record<string, OwnerRecord> | null = null;

/** R3 MEMORY L4: the registry had no cap, no TTL, and the whole file
 * was re-serialised on every claim — one record per session ever
 * claimed, ~100 B each, forever. 5000 records ≈ 500 KB of JSON, which
 * parses in milliseconds at boot; past that the oldest records are
 * evicted on claim (records for sessions with no stored data left go
 * first — a session whose chat/project was deleted needs no record —
 * then oldest overall). A pruned record is re-derivable: the session
 * is unclaimed on next use and first-use claims it again. */
export const SESSION_OWNERS_MAX_RECORDS = 5000;

// Test-only override for the cap (a test cannot claim 5000 sessions
// and wait out 5000 whole-file rewrites). Production never calls this.
let maxRecordsOverride: number | null = null;
/** Test-only: fix the registry cap, or null to restore the default. */
export function setSessionOwnersMaxRecordsForTests(n: number | null): void {
  maxRecordsOverride = n;
}

/** Test-only: how many records the registry currently holds. */
export function sessionOwnerRecordCount(): number {
  return Object.keys(loadOwners()).length;
}

/** Evict records down to `maxRecords` (default SESSION_OWNERS_MAX_
 * RECORDS), oldest first, preferring records whose session has no
 * stored data left. Returns how many were evicted. Called on every
 * claim; the file is rewritten only when something was evicted. */
export function pruneSessionOwners(maxRecords: number = maxRecordsOverride ?? SESSION_OWNERS_MAX_RECORDS): number {
  const owners = loadOwners();
  const ids = Object.keys(owners);
  if (ids.length <= maxRecords) return 0;
  const withAge = ids
    .map((id) => ({
      id,
      createdAt: owners[id].createdAt,
      hasData: sessionHasStoredData(id),
    }))
    .sort((a, b) => a.createdAt - b.createdAt);
  // Collect the doomed ids first, then rebuild the registry without
  // them — `delete owners[key]` is banned by lint (no-dynamic-delete),
  // and rebuilding keeps the save a single whole-file write.
  const doomed = new Set<string>();
  let evicted = 0;
  const excess = ids.length - maxRecords;
  // Pass 1: records for sessions with no stored data left.
  for (const rec of withAge) {
    if (evicted >= excess) break;
    if (!rec.hasData) {
      doomed.add(rec.id);
      evicted++;
    }
  }
  // Pass 2: still over — oldest overall (a live session's record is
  // re-created by first-use claim if it is ever needed again).
  for (const rec of withAge) {
    if (evicted >= excess) break;
    if (!doomed.has(rec.id)) {
      doomed.add(rec.id);
      evicted++;
    }
  }
  if (evicted > 0) {
    const kept: Record<string, OwnerRecord> = {};
    for (const id of Object.keys(owners)) {
      if (!doomed.has(id)) kept[id] = owners[id];
    }
    ownersCache = kept;
    saveOwners();
  }
  return evicted;
}

/** Synchronous registry load: the file is one small JSON object, and
 * the ownership check runs in synchronous route handlers (cancel,
 * handoff, status) that cannot await. Load once per process (plus
 * after a test override), then serve from the cache. */
function loadOwners(): Record<string, OwnerRecord> {
  if (ownersCache) return ownersCache;
  ownersCache = {};
  try {
    const raw = fs.readFileSync(ownersFilePath(), 'utf-8');
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Record<string, OwnerRecord> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (v && typeof v === 'object' && typeof (v as Record<string, unknown>).owner === 'string') {
          out[k] = {
            owner: (v as Record<string, unknown>).owner as string,
            createdAt: typeof (v as Record<string, unknown>).createdAt === 'number'
              ? (v as Record<string, unknown>).createdAt as number
              : 0,
          };
        }
      }
      ownersCache = out;
    }
  } catch {
    ownersCache = {};
  }
  return ownersCache;
}

// Serialised registry writes: two concurrent claims must never
// interleave their read-modify-writes. Claims run on the same thread
// (sync), so a plain write is atomic enough — tmp file + rename, the
// same crash-safe shape as the async version.
function saveOwners(): void {
  const snapshot = ownersCache || {};
  const file = ownersFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${String(process.pid)}`;
  fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2), 'utf-8');
  fs.renameSync(tmp, file);
}

/** Reset the in-memory registry (tests only — the file is untouched). */
export function resetSessionOwnershipForTests(): void {
  ownersCache = null;
}

function sessionHasStoredData(sessionId: string): boolean {
  const safe = safeSessionId(sessionId);
  const cwd = process.cwd();
  const candidates = [
    path.join(cwd, 'data', 'chats', `${safe}.json`),
    path.join(cwd, 'data', 'chats', `${safe}.memory.json`),
    path.join(cwd, 'projects', safe),
  ];
  for (const p of candidates) {
    try {
      fs.statSync(p);
      return true;
    } catch {
      /* absent — try the next candidate */
    }
  }
  return false;
}

/**
 * The recorded owner of a session, or 'legacy' when the session has
 * stored data but no record (it predates ownership tracking — it is the
 * owner's), or null when the session is genuinely new (no record, no
 * data). Never throws. Synchronous by design (see loadOwners): route
 * handlers, handoff and status call this inline, without awaiting.
 */
export function getSessionOwner(sessionId: string): string | null {
  const id = safeSessionId(sessionId);
  try {
    const owners = loadOwners();
    if (Object.prototype.hasOwnProperty.call(owners, id)) return owners[id].owner;
    if (sessionHasStoredData(id)) return LEGACY_OWNER;
    return null;
  } catch {
    return null;
  }
}

/**
 * Record the owner of a session that has none. A no-op when the session
 * is already recorded (first claim wins — a later caller can never steal
 * a session by re-claiming it). Sessions with stored data but no record
 * are legacy-owned (see getSessionOwner) and are NOT claimed here.
 */
export function claimSession(sessionId: string, ownerKey: string): void {
  const id = safeSessionId(sessionId);
  const owners = loadOwners();
  if (Object.prototype.hasOwnProperty.call(owners, id)) return;
  if (sessionHasStoredData(id)) return; // pre-existing data: legacy-owned
  owners[id] = { owner: ownerKey, createdAt: Date.now() };
  // R3 MEMORY L4: keep the registry bounded. pruneSessionOwners saves
  // the file itself when it evicts anything, so the plain save below
  // runs only when nothing was pruned — one whole-file write per claim.
  if (pruneSessionOwners() === 0) saveOwners();
}

/**
 * True when the caller may use this session: the session is unclaimed
 * (it is claimed for the caller), or the caller is its owner. False when
 * another pairing owns it — the caller must get a 403. Never throws
 * (a registry failure fails closed: false). Synchronous by design.
 */
export function ensureSessionAccess(
  sessionId: string,
  pairingId: string | null | undefined,
): boolean {
  const caller = ownerKeyForPairing(pairingId);
  try {
    const owner = getSessionOwner(sessionId);
    if (owner === null) {
      claimSession(sessionId, caller);
      return true;
    }
    return owner === caller;
  } catch {
    return false;
  }
}

/**
 * Filter a list of session ids down to the ones the caller owns. Used by
 * list endpoints (GET /api/chats, /api/projects, handoff) so a pairing
 * never even learns another pairing's session ids. Synchronous by design.
 */
export function filterOwnedSessionIds(
  sessionIds: string[],
  pairingId: string | null | undefined,
): string[] {
  const caller = ownerKeyForPairing(pairingId);
  const out: string[] = [];
  for (const id of sessionIds) {
    const owner = getSessionOwner(id);
    if (owner === caller) out.push(id);
    else if (owner === null && caller === LEGACY_OWNER) out.push(id);
  }
  return out;
}

// ---------------------------------------------------------------------------
// (Live browser sessions: see the header note — browserWorker.ts owns
// the live map. Nothing below this line used to live here; the dead
// recordLiveSessionOwner / liveSessionOwner / checkLiveSessionAccess /
// liveSessionCountFor / liveSessionCapFor / releaseLiveSession functions
// and LIVE_SESSIONS_* caps were deleted in R2, S03 L1.)
// ---------------------------------------------------------------------------
