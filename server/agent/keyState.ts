// Unified persisted key-state store (failover Phase 2).
//
// The problem: key runtime state lived in TWO in-memory places and was
// LOST on every restart/redeploy — the router pool
// (server/router/keys.ts: RouterKey.cooldownUntil/limitKind/lastError/
// invalidKey/uses + the secrets-pool maps) and the orchestrator
// (server/agent/apiOrchestrator.ts: keyStatsMap of KeyRuntimeStats).
// A key parked until midnight Pacific was live again after a restart.
//
// This file is THE single store. It persists per-key STATE only — never
// key VALUES. A key's identity is (provider + SHA-256 fingerprint of the
// key value), so the same key value reached via the router pool, the
// secrets pool or an env list maps to ONE state entry even though each
// pool gives it a different id.
//
// Persistence: data/key-state.json (gitignored data dir, same as
// router-keys.json). Atomic write (tmp file + rename, the
// writeSecretsAtomic pattern) with writes serialised through one
// in-process promise chain (the saveSecretsQueue pattern), so concurrent
// recorders cannot interleave. A corrupt file is preserved as
// key-state.json.corrupt-<timestamp> and the store starts empty with a
// console.error — exactly like the router-keys.json D4 handling — never
// silently discarded, never a boot crash.
//
// Secrets hygiene: key VALUES are never stored, logged or returned. The
// full SHA-256 hex fingerprint is the lookup key and is never printed;
// status output may show only its 12-char prefix (fingerprintPrefix).
import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { classifyRateLimit, limitLabel, nextMidnightPacificMs, parseRetryAfter, type RateLimitKind } from './modelChain.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const KEY_STATE_FILE = path.join(DATA_DIR, 'key-state.json');

export const INVALID_KEY_MESSAGE = 'Invalid API key — check the key';
export const DAILY_LIMIT_MESSAGE = 'daily limit — resets midnight Pacific';

// ---------------------------------------------------------------------------
// Phase 3: daily budgets (pre-send enforcement)
// ---------------------------------------------------------------------------
// Conservative per-key daily defaults, in requests/day. These are
// PUBLISHED REFERENCE numbers, not verified facts — treat them as safe
// defaults, not measured limits:
//  - Gemini 500/day: Flash-Lite's published 500 requests/day per project.
//  - Groq 1,000/day: published 1,000 requests/day per model per org.
//  - OpenRouter 50/day: published 50 free requests/day, account-wide.
// Per-key `rpmLimit` (user-configured, `k.rpmLimit || 15`) is a DIFFERENT
// thing — per-minute pacing — and is untouched by this check.
//
// HONEST LIMITATION: Groq's 1,000/day and OpenRouter's 50/day are SHARED
// across ALL keys of that provider (org-wide / account-wide), so a per-key
// usesToday check can only UNDER-count shared usage — two keys can each
// show 400 uses while the org already spent 800. True shared-budget
// accounting needs the Phase 5 project pooling; until then this check
// stops the worst case (one key hammered past the whole budget alone)
// and never claims to account for the shared pool.
export const DAILY_BUDGET_BY_PROVIDER: Record<string, number> = {
  gemini: 500,
  groq: 1000,
  openrouter: 50,
};

/** Daily budget for a provider, or undefined when the provider has no
 * configured budget (no enforcement — an unknown provider is never
 * blocked by a guess). */
export function dailyBudgetFor(provider: string): number | undefined {
  return DAILY_BUDGET_BY_PROVIDER[(provider || '').toLowerCase()];
}

/** True when a key has used up its provider's daily budget in the CURRENT
 * Pacific day. A stale dayBucket (yesterday's count) never counts — the
 * new day starts at 0, so the budget resets when the Pacific day rolls
 * over. Unknown providers have no budget and are never over. */
export function isOverDailyBudget(provider: string, usesToday: number, dayBucket: string, nowMs = Date.now()): boolean {
  const budget = dailyBudgetFor(provider);
  if (budget === undefined) return false;
  if (dayBucket !== pacificDayString(nowMs)) return false;
  return usesToday >= budget;
}

/** Async form of isOverDailyBudget: reads the persisted store, so it
 * survives restarts and sees uses from every pool (router, secrets,
 * orchestrator) for the same key value. A key never recorded has 0 uses
 * and is never over. A store error fails OPEN (returns false) — a budget
 * check must never break selection. */
export async function isKeyOverDailyBudget(provider: string, apiKey: string): Promise<boolean> {
  try {
    await loadEntries();
    const entry = entries.get(mapKey(provider, keyFingerprint(apiKey)));
    if (!entry) return false;
    return isOverDailyBudget(provider, entry.usesToday, entry.dayBucket);
  } catch {
    return false;
  }
}

/** A key's runtime status. 'limited' = daily (RPD) wall or invalid key;
 * 'cooldown' = short per-minute / transient park. Both clear on expiry. */
export type KeyStateStatus = 'live' | 'cooldown' | 'limited' | 'disabled';

/** Which per-minute/per-day budget the last 429 hit (null = none seen). */
export type KeyLimitKind = 'rpm' | 'tpm' | 'rpd' | null;

/** Phase 6 fills this in; the shape is defined now so later phases don't
 * reshape the file. */
export interface KeyLease {
  holder: string;
  expiresAt: number;
}

export interface KeyStateEntry {
  provider: string;
  /** Full SHA-256 hex of the key value — the lookup identity. Never log it. */
  fingerprint: string;
  status: KeyStateStatus;
  /** ms epoch until which the key is parked (0 = not parked). */
  cooldownUntil: number;
  limitKind: KeyLimitKind;
  /** Human label, never a raw 429. Null when no error is recorded. */
  lastError: string | null;
  lastSuccessAt: number;
  lastUsedAt: number;
  totalRequests: number;
  /** Successful uses in the current Pacific day (see dayBucket). */
  usesToday: number;
  /** Pacific-day string 'YYYY-MM-DD' (America/Los_Angeles) that usesToday
   * belongs to, so RPD accounting aligns with the midnight-Pacific park. */
  dayBucket: string;
  consecutiveFailures: number;
  disabledReason: string | null;
  /** Phase 5 fills this in (which Gemini project the key belongs to). */
  projectId?: string;
  /** Phase 6 fills this in (which agent holds the key right now). */
  lease?: KeyLease;
  /** First time this entry was seen — bounds pruning for entries that
   * were recorded (e.g. failed) but never successfully used. */
  firstSeenAt: number;
}

/** What callers see: the stored entry plus a display-safe fingerprint
 * prefix. The full fingerprint stays the lookup key and is never logged. */
export interface KeyStateView extends KeyStateEntry {
  fingerprintPrefix: string;
}

const PRUNE_AFTER_MS = 30 * 24 * 3600 * 1000;
const INVALID_KEY_PARK_MS = 24 * 3600 * 1000;

/** SHA-256 hex fingerprint of a key value (the value itself is never
 * stored). Values are trimmed first — every pool trims on ingestion, so
 * the same key hashes the same everywhere. */
export function keyFingerprint(apiKey: string): string {
  return crypto.createHash('sha256').update((apiKey || '').trim()).digest('hex');
}

/** First 12 chars of a fingerprint — the most that may appear in output. */
export function fingerprintPrefix(fingerprint: string): string {
  return fingerprint.slice(0, 12);
}

/** Pacific-day string 'YYYY-MM-DD' in America/Los_Angeles. */
export function pacificDayString(nowMs = Date.now()): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(nowMs));
  const get = (t: string) => parts.find((x) => x.type === t)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** Effective status right now: a 'cooldown'/'limited' park whose
 * cooldownUntil has passed is live again — the stored row is left
 * untouched (no write on read), the derived view just says so. */
function effectiveStatus(entry: KeyStateEntry, now: number): KeyStateStatus {
  if (entry.status === 'disabled') return 'disabled';
  if (entry.cooldownUntil > now) return entry.status;
  return 'live';
}

function toView(entry: KeyStateEntry, now = Date.now()): KeyStateView {
  const status = effectiveStatus(entry, now);
  // An expired park carries no live error — don't show a stale label.
  const expired = status === 'live' && (entry.status === 'cooldown' || entry.status === 'limited');
  return {
    ...entry,
    status,
    limitKind: expired ? null : entry.limitKind,
    lastError: expired ? null : entry.lastError,
    fingerprintPrefix: fingerprintPrefix(entry.fingerprint),
  };
}

/** 'unknown' has no stored kind — the chain treats unknown 429s as RPM
 * (short-lived, rotate immediately), so the store does the same. */
function toStoredLimitKind(kind: RateLimitKind): Exclude<KeyLimitKind, null> {
  if (kind === 'tpm') return 'tpm';
  if (kind === 'rpd') return 'rpd';
  return 'rpm';
}

function normalizeRetryAfter(value: string | number | null | undefined): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return null;
    return Math.min(value, 3600);
  }
  return parseRetryAfter(value);
}

// ---------------------------------------------------------------------------
// Load / save (lazy, one shared load promise — the keys.ts pattern)
// ---------------------------------------------------------------------------
type StoredFile = { version: 1; entries: Record<string, KeyStateEntry> };

let entries = new Map<string, KeyStateEntry>();
let entriesLoaded = false;
let entriesLoadPromise: Promise<void> | null = null;

function mapKey(provider: string, fingerprint: string): string {
  return `${provider}:${fingerprint}`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

function normalizeEntry(raw: unknown): KeyStateEntry | null {
  if (!isRecord(raw)) return null;
  const provider = typeof raw.provider === 'string' ? raw.provider : '';
  const fingerprint = typeof raw.fingerprint === 'string' ? raw.fingerprint : '';
  if (!provider || !/^[0-9a-f]{64}$/.test(fingerprint)) return null;
  const now = Date.now();
  const leaseRaw = isRecord(raw.lease) ? raw.lease : null;
  const lease: KeyLease | undefined =
    leaseRaw && typeof leaseRaw.holder === 'string' && typeof leaseRaw.expiresAt === 'number'
      ? { holder: leaseRaw.holder, expiresAt: leaseRaw.expiresAt }
      : undefined;
  return {
    provider,
    fingerprint,
    status: raw.status === 'cooldown' || raw.status === 'limited' || raw.status === 'disabled' ? raw.status : 'live',
    cooldownUntil: typeof raw.cooldownUntil === 'number' ? raw.cooldownUntil : 0,
    limitKind: raw.limitKind === 'rpm' || raw.limitKind === 'tpm' || raw.limitKind === 'rpd' ? raw.limitKind : null,
    lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
    lastSuccessAt: typeof raw.lastSuccessAt === 'number' ? raw.lastSuccessAt : 0,
    lastUsedAt: typeof raw.lastUsedAt === 'number' ? raw.lastUsedAt : 0,
    totalRequests: typeof raw.totalRequests === 'number' ? raw.totalRequests : 0,
    usesToday: typeof raw.usesToday === 'number' ? raw.usesToday : 0,
    dayBucket: typeof raw.dayBucket === 'string' ? raw.dayBucket : '',
    consecutiveFailures: typeof raw.consecutiveFailures === 'number' ? raw.consecutiveFailures : 0,
    disabledReason: typeof raw.disabledReason === 'string' ? raw.disabledReason : null,
    projectId: typeof raw.projectId === 'string' ? raw.projectId : undefined,
    lease,
    firstSeenAt: typeof raw.firstSeenAt === 'number' ? raw.firstSeenAt : now,
  };
}

async function doLoadEntries(): Promise<void> {
  try {
    const raw = await fs.readFile(KEY_STATE_FILE, 'utf-8');
    let parsedEntries: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || !isRecord(parsed.entries)) {
        throw new Error('key-state.json has no entries object');
      }
      parsedEntries = parsed.entries;
    } catch (parseErr) {
      // D4 (same handling as router-keys.json / .secrets.json): a corrupt
      // store is preserved for inspection, never silently discarded, and
      // the store starts empty — boot must not crash on a bad file.
      const backup = `${KEY_STATE_FILE}.corrupt-${String(Date.now())}`;
      await fs.rename(KEY_STATE_FILE, backup).catch((e: unknown) => { console.error('[key-state] Could not preserve corrupt key-state.json as ' + backup + ':', e); });
      console.error(`[key-state] key-state.json is corrupt JSON — preserved as ${backup}, starting with an empty key-state store:`, parseErr);
      entries = new Map();
      entriesLoaded = true;
      return;
    }
    const next = new Map<string, KeyStateEntry>();
    for (const [, v] of Object.entries(parsedEntries)) {
      const entry = normalizeEntry(v);
      if (entry) next.set(mapKey(entry.provider, entry.fingerprint), entry);
    }
    entries = next;
  } catch {
    // No key-state file yet — start empty.
    entries = new Map();
  }
  entriesLoaded = true;
}

async function loadEntries(): Promise<void> {
  if (entriesLoaded) return;
  if (!entriesLoadPromise) entriesLoadPromise = doLoadEntries();
  await entriesLoadPromise;
}

// Atomic write — tmp file + rename (the writeSecretsAtomic pattern), so a
// crash mid-write can never leave a half-written key-state.json behind.
async function writeKeyStateAtomic(): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const file: StoredFile = { version: 1, entries: Object.fromEntries(entries) };
  const tmp = `${KEY_STATE_FILE}.tmp-${String(process.pid)}`;
  await fs.writeFile(tmp, JSON.stringify(file, null, 2), 'utf-8');
  await fs.rename(tmp, KEY_STATE_FILE);
}

// Writes serialised through one in-process promise chain (the
// saveSecretsQueue pattern) — concurrent recorders cannot interleave.
let saveQueue: Promise<void> = Promise.resolve();

async function saveEntries(): Promise<void> {
  const task = saveQueue.then(() => writeKeyStateAtomic());
  // The chain itself must never break on a failure — the caller still sees
  // the rejection via `task`, while the next save runs normally.
  saveQueue = task.catch(() => {});
  return task;
}

function getOrCreate(provider: string, apiKey: string): KeyStateEntry {
  const fingerprint = keyFingerprint(apiKey);
  const key = mapKey(provider, fingerprint);
  let entry = entries.get(key);
  if (!entry) {
    const now = Date.now();
    entry = {
      provider,
      fingerprint,
      status: 'live',
      cooldownUntil: 0,
      limitKind: null,
      lastError: null,
      lastSuccessAt: 0,
      lastUsedAt: 0,
      totalRequests: 0,
      usesToday: 0,
      dayBucket: '',
      consecutiveFailures: 0,
      disabledReason: null,
      firstSeenAt: now,
    };
    entries.set(key, entry);
  }
  return entry;
}

/** Roll usesToday over when the Pacific day changes. */
function rollDayBucket(entry: KeyStateEntry, now: number): void {
  const today = pacificDayString(now);
  if (entry.dayBucket !== today) {
    entry.dayBucket = today;
    entry.usesToday = 0;
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Stored state for one key value, or null when never recorded. The
 * returned status is the effective status right now (an expired park
 * reads as 'live'). Never returns a key value. */
export async function getKeyState(provider: string, apiKey: string): Promise<KeyStateView | null> {
  await loadEntries();
  const entry = entries.get(mapKey(provider, keyFingerprint(apiKey)));
  return entry ? toView(entry) : null;
}

/** All stored key states (effective statuses), provider then fingerprint. */
export async function listKeyStates(): Promise<KeyStateView[]> {
  await loadEntries();
  const now = Date.now();
  return [...entries.values()]
    .map((e) => toView(e, now))
    .sort((a, b) => a.provider.localeCompare(b.provider) || a.fingerprint.localeCompare(b.fingerprint));
}

/** False when the key is disabled, or its park has not expired yet. A key
 * never recorded is usable. */
export async function isKeyUsable(provider: string, apiKey: string): Promise<boolean> {
  await loadEntries();
  const entry = entries.get(mapKey(provider, keyFingerprint(apiKey)));
  if (!entry) return true;
  if (entry.status === 'disabled') return false;
  return entry.cooldownUntil <= Date.now();
}

export async function recordKeySuccess(provider: string, apiKey: string): Promise<KeyStateView> {
  await loadEntries();
  const now = Date.now();
  const entry = getOrCreate(provider, apiKey);
  rollDayBucket(entry, now);
  entry.totalRequests++;
  entry.usesToday++;
  entry.lastSuccessAt = now;
  entry.lastUsedAt = now;
  entry.consecutiveFailures = 0;
  entry.cooldownUntil = 0;
  entry.limitKind = null;
  entry.lastError = null;
  // A success clears a 401/RPD park — but a manually disabled key stays
  // disabled until enableKey() is called.
  if (entry.status !== 'disabled') entry.status = 'live';
  await saveEntries();
  return toView(entry, now);
}

export interface RecordKeyFailureOptions {
  /** HTTP status of the failure (401 / 429 / 5xx / undefined for network). */
  status?: number;
  /** Retry-After header value (seconds or HTTP date) or seconds. */
  retryAfter?: string | number | null;
  /** Provider error text — stored truncated to 120 chars, never a raw 429. */
  message?: string | null;
  /** Pre-classified budget kind (the orchestrator already classified it);
   * when omitted the kind is classified from status + message. */
  kind?: RateLimitKind;
}

/**
 * Failure rules — the router rules, mirrored exactly:
 *  - 401 → park 24 h, status 'limited', lastError 'Invalid API key — check the key'.
 *  - 429 + RPD → park until midnight Pacific, status 'limited'.
 *  - 429 RPM/TPM (unknown 429s count as RPM) → max(65, Retry-After) seconds.
 *  - anything else → 60 s cooldown.
 */
export async function recordKeyFailure(
  provider: string,
  apiKey: string,
  opts: RecordKeyFailureOptions = {},
): Promise<KeyStateView> {
  await loadEntries();
  const now = Date.now();
  const entry = getOrCreate(provider, apiKey);
  const wasDisabled = entry.status === 'disabled';
  entry.lastUsedAt = now;
  entry.consecutiveFailures++;
  const status = opts.status;
  if (status === 401) {
    entry.status = 'limited';
    entry.limitKind = null;
    entry.cooldownUntil = now + INVALID_KEY_PARK_MS;
    entry.lastError = INVALID_KEY_MESSAGE;
  } else if (status === 429) {
    const kind = opts.kind ?? classifyRateLimit(status, opts.message ?? null);
    if (kind === 'rpd') {
      entry.status = 'limited';
      entry.limitKind = 'rpd';
      entry.cooldownUntil = nextMidnightPacificMs(now);
      entry.lastError = DAILY_LIMIT_MESSAGE;
    } else {
      const storedKind = toStoredLimitKind(kind);
      const waitSec = Math.max(65, normalizeRetryAfter(opts.retryAfter) ?? 0);
      entry.status = 'cooldown';
      entry.limitKind = storedKind;
      entry.cooldownUntil = now + waitSec * 1000;
      entry.lastError = limitLabel(storedKind, waitSec);
    }
  } else {
    entry.status = 'cooldown';
    entry.limitKind = null;
    entry.cooldownUntil = now + 60 * 1000;
    entry.lastError = opts.message ? opts.message.slice(0, 120) : `HTTP ${String(status || 'error')}`;
  }
  // A failure never silently re-enables a manually disabled key.
  if (wasDisabled) entry.status = 'disabled';
  await saveEntries();
  return toView(entry, now);
}

/** Generic park: cooldown for durationSec with a human label. Used for
 * failures the caller already classified (network errors, 401s the
 * orchestrator handled as a plain cooldown). */
export async function recordKeyCooldown(
  provider: string,
  apiKey: string,
  durationSec: number,
  errorMsg?: string,
): Promise<KeyStateView> {
  await loadEntries();
  const now = Date.now();
  const entry = getOrCreate(provider, apiKey);
  entry.lastUsedAt = now;
  entry.consecutiveFailures++;
  entry.cooldownUntil = now + Math.max(0, durationSec) * 1000;
  entry.lastError = errorMsg ? errorMsg.slice(0, 120) : 'Rate limit or failure';
  if (entry.status !== 'disabled') entry.status = 'cooldown';
  await saveEntries();
  return toView(entry, now);
}

/** Attach a Gemini project id to a key (Phase 5 fills it in). */
export async function setProjectId(provider: string, apiKey: string, projectId: string | undefined): Promise<KeyStateView> {
  await loadEntries();
  const entry = getOrCreate(provider, apiKey);
  if (projectId) entry.projectId = projectId;
  else delete entry.projectId;
  await saveEntries();
  return toView(entry);
}

// ---------------------------------------------------------------------------
// Phase 5: pool keyed by project
// ---------------------------------------------------------------------------
// Google's free quota is per Google Cloud PROJECT (500 Flash-Lite
// requests/day per project), not per key — the user's ~10 keys multiply
// quota only because each sits in its own project. A user-supplied
// projectId groups keys into one project unit; a key with no label is
// its own project unit. Groq (org-wide) and OpenRouter (account-wide)
// quotas are shared across ALL keys, so project grouping does not apply
// to them — their Phase 3 per-key check is the enforcement.

/** The project unit a key belongs to. Labelled keys share
 * `project:<id>`; an unlabeled key is its own unit (`key:<fingerprint>`),
 * so unlabeled keys never share a budget. Stable across pools and
 * restarts — it derives from the stored entry, not a pool id (the router
 * and orchestrator give the same value different pool ids). */
export function projectUnitKey(entry: { projectId?: string; fingerprint: string }): string {
  return entry.projectId ? `project:${entry.projectId}` : `key:${entry.fingerprint}`;
}

/** Stored project label for one key value, or undefined when unlabeled. */
export async function getProjectId(provider: string, apiKey: string): Promise<string | undefined> {
  await loadEntries();
  return entries.get(mapKey(provider, keyFingerprint(apiKey)))?.projectId;
}

/** Total uses today (current Pacific day) across every key in the same
 * project unit as this key. A key never recorded contributes 0. */
export async function projectUsesToday(provider: string, apiKey: string): Promise<number> {
  await loadEntries();
  const entry = entries.get(mapKey(provider, keyFingerprint(apiKey)));
  if (!entry) return 0;
  const today = pacificDayString();
  const unit = projectUnitKey(entry);
  let total = 0;
  for (const e of entries.values()) {
    if (e.provider !== provider) continue;
    if (projectUnitKey(e) !== unit) continue;
    if (e.dayBucket === today) total += e.usesToday;
  }
  return total;
}

/** True when the key's PROJECT is at/over its provider's daily budget.
 * Gemini only — see the note above. A stale dayBucket never counts. */
export async function isProjectOverDailyBudget(provider: string, apiKey: string): Promise<boolean> {
  if ((provider || '').toLowerCase() !== 'gemini') return false;
  const budget = dailyBudgetFor(provider);
  if (budget === undefined) return false;
  return (await projectUsesToday(provider, apiKey)) >= budget;
}

// ---------------------------------------------------------------------------
// Phase 6: key leasing
// ---------------------------------------------------------------------------
// A lease is a short reservation: a parallel coder holds one key for the
// length of its build step so two coders never share a key. Leases live
// in the persisted store, so a lease survives a restart — a crashed
// coder's lease expires by TTL instead of needing cleanup. Default TTL
// 10 min (a coder step times out at 90 s; 10 min covers retries). An
// expired lease is no lease at all. Only the holder may release.
export const KEY_LEASE_TTL_MS = 10 * 60 * 1000;

function liveLease(entry: KeyStateEntry, now: number): KeyLease | null {
  const lease = entry.lease;
  if (!lease) return null;
  if (lease.expiresAt <= now) return null;
  return lease;
}

/** Acquire a lease on a key (or refresh it when already held by the same
 * holder). Returns false when a live lease is held by another holder. */
export async function leaseKey(provider: string, apiKey: string, holder: string, ttlMs: number = KEY_LEASE_TTL_MS): Promise<boolean> {
  await loadEntries();
  const entry = getOrCreate(provider, apiKey);
  const now = Date.now();
  const live = liveLease(entry, now);
  if (live && live.holder !== holder) return false;
  entry.lease = { holder, expiresAt: now + Math.max(1000, ttlMs) };
  await saveEntries();
  return true;
}

/** Release a lease. Only the holder may release it; another holder's
 * release is a no-op, as is releasing a key with no lease. */
export async function releaseKey(provider: string, apiKey: string, holder: string): Promise<void> {
  await loadEntries();
  const entry = entries.get(mapKey(provider, keyFingerprint(apiKey)));
  if (!entry || !entry.lease) return;
  if (entry.lease.holder !== holder) return;
  delete entry.lease;
  await saveEntries();
}

/** The live lease on a key, or null when unleased / expired. */
export async function getKeyLease(provider: string, apiKey: string): Promise<KeyLease | null> {
  await loadEntries();
  const entry = entries.get(mapKey(provider, keyFingerprint(apiKey)));
  if (!entry) return null;
  return liveLease(entry, Date.now());
}

/** Manually disable a key (e.g. known-dead key). Selection must skip it
 * until enableKey() is called; a later success does NOT re-enable it. */
export async function disableKey(provider: string, apiKey: string, reason: string): Promise<KeyStateView> {
  await loadEntries();
  const entry = getOrCreate(provider, apiKey);
  entry.status = 'disabled';
  entry.disabledReason = reason;
  await saveEntries();
  return toView(entry);
}

export async function enableKey(provider: string, apiKey: string): Promise<KeyStateView> {
  await loadEntries();
  const entry = getOrCreate(provider, apiKey);
  entry.status = 'live';
  entry.disabledReason = null;
  entry.cooldownUntil = 0;
  entry.limitKind = null;
  entry.lastError = null;
  await saveEntries();
  return toView(entry);
}

/** Phase 4B: re-enable a key ONLY when it is currently disabled — the way
 * back for a key disabled by a (possibly transient) 401, e.g. after the
 * user fixes the key and a successful testApiKey proves it works again.
 * A live key, a parked (cooldown/limited) key, or a never-recorded key is
 * untouched: no entry is created and nothing is written. Returns true
 * only when a disabled key was actually re-enabled. A normal turn success
 * (recordKeySuccess) deliberately does NOT call this — it must never
 * resurrect a key the user/system disabled. */
export async function reenableIfDisabled(provider: string, apiKey: string): Promise<boolean> {
  await loadEntries();
  const entry = entries.get(mapKey(provider, keyFingerprint(apiKey)));
  if (!entry || entry.status !== 'disabled') return false;
  entry.status = 'live';
  entry.disabledReason = null;
  entry.cooldownUntil = 0;
  entry.limitKind = null;
  entry.lastError = null;
  await saveEntries();
  return true;
}

/** Drop entries with no use in 30 days (last attempt, success or first
 * sighting — whichever is newest). Returns how many were dropped. */
export async function pruneKeyStates(nowMs = Date.now()): Promise<number> {
  await loadEntries();
  const cutoff = nowMs - PRUNE_AFTER_MS;
  let dropped = 0;
  for (const [key, entry] of [...entries]) {
    const lastActivity = Math.max(entry.lastUsedAt, entry.lastSuccessAt, entry.firstSeenAt);
    if (lastActivity < cutoff) {
      entries.delete(key);
      dropped++;
    }
  }
  if (dropped) await saveEntries();
  return dropped;
}

/**
 * Test-only: drop the in-memory cache + load promise so the next call
 * re-reads data/key-state.json from disk — the proof harness uses this to
 * simulate a restart. Never call in production code.
 */
export function resetKeyStateCacheForTests(): void {
  entries = new Map();
  entriesLoaded = false;
  entriesLoadPromise = null;
}
