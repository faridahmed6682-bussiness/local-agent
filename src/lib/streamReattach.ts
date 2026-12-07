// Stream-break re-attach policy (2026-12-06, BUILD-VERIFY-FAILURES-PLAN §5
// steps 1–2) — pure helpers, no DOM / React, so the server test suite can
// drive them directly (server/agent/__tests__/test-stream-break-reattach.ts).
//
// Background: the 7acc9b4 re-attach worked once, but its one-shot guard
// (streamBreakReattachTriedRef) turned a second, equally recoverable
// transport break into a user-visible "send the message again" failure.
// The policy below is bounded, not one-shot: up to
// MAX_ATTEMPTS_PER_EPOCH re-attaches per send, with backoff, and the
// budget re-arms when the re-attached stream delivers a genuinely NEW
// event (progress proves the stream is healthy). A per-send total cap
// bounds even the re-arming path, so a stream that breaks right after
// every replay can never loop forever.

/** Re-attach attempts allowed before the budget must be re-armed by progress. */
export const STREAM_BREAK_REATTACH_MAX_ATTEMPTS = 3;

/** Hard cap on re-attach attempts per send, never re-armed by progress. */
export const STREAM_BREAK_REATTACH_MAX_TOTAL_PER_SEND = 9;

/** Backoff before re-attach attempt N (1-based): 500 ms, 1 s, 2 s, then 2 s. */
export function streamBreakReattachDelayMs(attempt: number): number {
  if (attempt <= 1) return 500;
  if (attempt === 2) return 1000;
  return 2000;
}

/** Default client SSE inactivity timeout (3x the 15s server heartbeat). */
export const DEFAULT_SSE_INACTIVITY_TIMEOUT_MS = 45_000;

/** True for the "reply stream ended with no done event" family of errors. */
export function isStreamBreakError(message: string): boolean {
  return /no done event|reply stream ended|stream stalled/i.test(message);
}

/** True when the turn has settled — the UI can render it from a snapshot. */
export function isSettledTurnStatus(status: string): boolean {
  return status !== 'running';
}

/**
 * Per-send re-attach budget. One instance lives in a ref in App.tsx and
 * is reset at the start of every send.
 */
export class StreamReattachBudget {
  private attempts = 0;
  private total = 0;

  /** Attempts used in the current epoch (since the last progress event). */
  get attemptsUsed(): number {
    return this.attempts;
  }

  /** Total attempts used by this send (never re-armed). */
  get totalUsed(): number {
    return this.total;
  }

  canRetry(): boolean {
    return (
      this.attempts < STREAM_BREAK_REATTACH_MAX_ATTEMPTS &&
      this.total < STREAM_BREAK_REATTACH_MAX_TOTAL_PER_SEND
    );
  }

  /**
   * Record that a re-attach is being scheduled. Returns the backoff delay
   * in ms for this attempt. Call only after canRetry() returned true.
   */
  noteRetryScheduled(): number {
    this.attempts += 1;
    this.total += 1;
    return streamBreakReattachDelayMs(this.attempts);
  }

  /** A genuinely new event arrived on the re-attached stream: re-arm. */
  noteProgress(): void {
    this.attempts = 0;
  }

  reset(): void {
    this.attempts = 0;
    this.total = 0;
  }
}

/**
 * The slice of a turn-status snapshot a re-attached stream is compared
 * against. Structural so both TurnStatusSnapshot (client) and the test
 * fixtures satisfy it without importing React-side types.
 */
export interface TurnProgressSnapshot {
  committedText?: string;
  actionSteps?: Array<{ label: string; status?: string }>;
  activityLogs?: string[];
  modifiedFiles?: string[];
  pendingQuestion?: { questionId: string } | null;
  teamStatuses?: Array<{ agent: string; status?: string }>;
}

/** One SSE event, reduced to what decides "new progress vs replay". */
export type TurnProgressEvent =
  | { kind: 'text'; text: string }
  | { kind: 'action'; action: string }
  | { kind: 'action_step'; label: string; status?: string }
  | { kind: 'file_modified'; filePath: string }
  | { kind: 'ask_question'; questionId: string }
  | { kind: 'agent_status'; agent: string; status?: string };

/**
 * True when `event` carries progress BEYOND what `snapshot` already
 * records. A re-attached stream replays the whole snapshot first
 * (turn_started + text/action_step/file_modified/…), so replayed events
 * must NOT re-arm the budget — only events the snapshot does not already
 * contain prove the stream is live and the turn is moving.
 */
export function isNewProgressEvent(
  snapshot: TurnProgressSnapshot,
  event: TurnProgressEvent,
): boolean {
  switch (event.kind) {
    case 'text':
      return event.text.length > (snapshot.committedText ?? '').length;
    case 'action':
      return !(snapshot.activityLogs ?? []).includes(event.action);
    case 'action_step':
      return !(snapshot.actionSteps ?? []).some(
        (s) => s.label === event.label && s.status === event.status,
      );
    case 'file_modified':
      return !(snapshot.modifiedFiles ?? []).includes(event.filePath);
    case 'ask_question':
      return snapshot.pendingQuestion?.questionId !== event.questionId;
    case 'agent_status':
      return !(snapshot.teamStatuses ?? []).some(
        (t) => t.agent === event.agent && t.status === event.status,
      );
    default:
      return false;
  }
}
