// Verify-gated escalation, formalised (coding-power slice 8d, report
// Part 2 #7) and WIRED IN (R1 H1): both agent loops in apiOrchestrator.ts
// thread a verifyFailures counter through their verify hooks, call
// escalationDecision, log with escalationLogLine, and apply the
// coder switch where the loop supports it.
//
// The rule: tester and reviewer stay cheap always; the coder escalates
// to the OpenRouter :free model ONLY if verify fails twice:
//   cheap -> cheap retry with the failing-test output only -> OpenRouter :free.
//   Beyond that: give up and report honestly — reached in the post-loop
//   final check, not the repair hooks (R2 N4): the hooks are guarded by
//   the repair cap (MAX_REPAIR_ROUNDS = 2), so verifyFailures never
//   exceeds 2 in-loop; the final check observes the 3rd consecutive
//   failure after the budget is spent and enforces the give-up by
//   dispatching no further repair. See finalCheckGiveUpDecision.
// (R1 C1: the escalation target is the OpenRouter :free model, NEVER
// Hydrogen — 2026-12-02, user: "ওপেনরাউটার করে দাও হাইড্রোজেন বাদ দিয়ে".
// The module's original "escalate to Hydrogen" step was retargeted, not
// just renamed: the OpenRouter :free model is the cheap chain's last
// verified fallback, and the switch is the same one the tool-failure
// guard uses.)
// What the code already did (formalised here, not rewritten):
//   - Both agent loops already ran their repair rounds on the cheap loop
//     model, at most MAX_REPAIR_ROUNDS = 2 rounds, with a repair prompt
//     carrying the failing-test output only. That IS the first two steps.
//   - What was missing was the third step (escalation) and any single
//     place saying so — the rule lived as four duplicated inline strings
//     in apiOrchestrator.ts. This module is that single place: the
//     decision, the (failing-output-only) repair prompt, and the log line.
// What is deliberately NOT changed:
//   - Parallel coders keep Hydrogen-first + one cheap retry (the live
//     fix of 2026-12-02 for cheap coders writing nothing). That chain is
//     a first-attempt quality choice, not a verify-gated escalation, and
//     inverting it would regress that fix. This rule governs the
//     verify-driven repair loop only.
//   - The Gemini loop has no mid-turn model switch (its chat object is
//     created once per key attempt with a fixed model) — there the
//     escalation is decided, logged and named in the final note, and the
//     switch itself is CARRIED (it needs a loop restructure). The OpenAI
//     loop DOES switch in place (its switchModel), but only when the
//     current key's provider can serve an OpenRouter id (OpenRouter /
//     FreeLLMAPI); otherwise the escalation is parked with a log line
//     and named in the final note, exactly like the parked tool-failure
//     escalation (EscalateToOpenRouterError, apiOrchestrator.ts).
//   - The reviewer stays cheap always: after an escalation the reviewer
//     pass is explicitly given the cheap chain head, never the escalated
//     model (reviewerCheapModel, apiOrchestrator.ts). The tester
//     (verifyBuiltSite) is deterministic code and never calls a model at
//     all — except visual QA, whose vision calls are metered under
//     `vision`, never under the reviewer.
// Pure module: no imports, no I/O — trivially unit-testable.

export const MAX_VERIFY_CHEAP_RETRIES = 2;

export type EscalationStep = 'cheap-retry' | 'escalate-openrouter' | 'give-up';

export interface EscalationDecision {
  step: EscalationStep;
  /** Which chain the coder attempt runs on after this decision. */
  coderChain: 'cheap' | 'openrouter';
  reason: string;
}

/**
 * The escalation decision for a verify failure count (consecutive verify
 * failures this turn). 1st failure: cheap retry. 2nd failure: escalate
 * the coder to the OpenRouter :free model. Beyond that: give up and
 * report honestly — see finalCheckGiveUpDecision for where that step is
 * reached and enforced (R2 N4).
 */
export function escalationDecision(verifyFailures: number): EscalationDecision {
  if (verifyFailures <= 1) {
    return {
      step: 'cheap-retry',
      coderChain: 'cheap',
      reason: 'first verify failure — cheap retry with the failing-test output only',
    };
  }
  if (verifyFailures === 2) {
    return {
      step: 'escalate-openrouter',
      coderChain: 'openrouter',
      reason: 'verify failed twice — coder escalates to the OpenRouter :free model',
    };
  }
  return {
    step: 'give-up',
    coderChain: 'openrouter',
    reason: 'verify failed more than twice — no further repair rounds; report honestly',
  };
}

/**
 * The decision for a verify failure observed by the post-loop FINAL
 * check (R2 N4) — the give-up step's only reachable observation point.
 * In-loop, every applyVerifyEscalation call is followed by a repair
 * dispatch and guarded by `repairRounds < MAX_REPAIR_ROUNDS` (= 2), so
 * verifyFailures can never exceed 2 there and the 'give-up' step is
 * unreachable from the repair hooks. After the budget is spent the
 * loops stop dispatching repairs and verify once more in the final
 * check: a failure there is the 3rd consecutive one, and the decision
 * is 'give-up' — enforced by the final check itself, which dispatches
 * no further repair and reports honestly instead. Returns the give-up
 * decision only when this failure IS the 3rd (verifyFailures === 2);
 * otherwise null — a 'cheap-retry' / 'escalate-openrouter' decision
 * from the final check would be a lie, since no repair round follows
 * it, so it is never logged or acted on.
 */
export function finalCheckGiveUpDecision(verifyFailures: number): EscalationDecision | null {
  const decision = escalationDecision(verifyFailures + 1);
  return decision.step === 'give-up' ? decision : null;
}

/**
 * The repair prompt for a verify failure. It carries ONLY the failing-test
 * output (the verification brief) plus the round marker — never re-sent
 * history, never the full plan. The escalated variant (2nd failure) says
 * so in the marker; it does not claim a model switch (the caller owns
 * the switch / parking and announces it separately).
 */
export function verifyRepairPrompt(
  brief: string,
  repairRound: number,
  maxRounds: number,
  escalated: boolean,
): string {
  const marker = escalated
    ? `[BUILD VERIFICATION FAILED — repair round ${String(repairRound)}/${String(maxRounds)} — ESCALATED REPAIR (verify failed twice)]`
    : `[BUILD VERIFICATION FAILED — repair round ${String(repairRound)}/${String(maxRounds)}]`;
  return `${marker}:\n- ${brief}\nFix every issue above in the workspace files with the file tools, then stop. Do not narrate the fix, just do it.`;
}

/** One log line naming the escalation decision for a turn. */
export function escalationLogLine(sessionId: string | undefined, verifyFailures: number, decision: EscalationDecision): string {
  return `[verify-escalation] session=${sessionId ?? 'unknown'} verifyFailures=${String(verifyFailures)} step=${decision.step} coderChain=${decision.coderChain} — ${decision.reason}`;
}
