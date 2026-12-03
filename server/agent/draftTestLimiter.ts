// Per-pairing rate limit for the open draft key test
// (POST /api/secrets/test-key, raw-key path).
//
// 2026-12-04, user decision (accepted trade-off, told plainly): the draft
// test is open to EVERY authenticated pairing, before saving — so any
// paired browser can check any key's validity. This limiter is what keeps
// that from becoming an unbounded key-validity oracle: one pairing can
// spray at most 10 candidate keys an hour, and over the limit the route
// answers 429 instead of testing.
//
// Limit: 10 draft tests per pairing per rolling hour. The key is the
// caller's owner key (ownerKeyForPairing(resolvePairingId(req))) —
// cookie-less callers share the 'legacy' bucket, exactly like the other
// owner-keyed maps. In-memory only: a restart resets the buckets, which
// is acceptable for a 10/hour abuse brake (not a quota).

export const DRAFT_TEST_LIMIT_PER_HOUR = 10;
export const DRAFT_TEST_WINDOW_MS = 60 * 60 * 1000;

const attemptsByPairing = new Map<string, number[]>();

export interface DraftTestLimitResult {
  allowed: boolean;
  /** Seconds until the oldest attempt in the window expires (0 when allowed). */
  retryAfterSec: number;
}

/** Record one draft-test attempt for `pairingKey` and say whether it is
 * within the limit. Attempts older than the window are pruned on read.
 * Call AFTER request validation (a 400 must not burn the budget). */
export function checkDraftTestLimit(pairingKey: string, nowMs = Date.now()): DraftTestLimitResult {
  const cutoff = nowMs - DRAFT_TEST_WINDOW_MS;
  const recent = (attemptsByPairing.get(pairingKey) ?? []).filter((t) => t > cutoff);
  if (recent.length >= DRAFT_TEST_LIMIT_PER_HOUR) {
    const oldest = recent[0];
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((oldest + DRAFT_TEST_WINDOW_MS - nowMs) / 1000)) };
  }
  recent.push(nowMs);
  attemptsByPairing.set(pairingKey, recent);
  return { allowed: true, retryAfterSec: 0 };
}

/** Test-only: drop all recorded attempts. Production never calls this. */
export function resetDraftTestLimitsForTests(): void {
  attemptsByPairing.clear();
}
