export const MAX_VERIFY_CHEAP_RETRIES = 2;
export const REPO_MAX_REPAIR_ROUNDS = Math.min(
  10,
  Math.max(3, Number(process.env.REPO_MAX_REPAIR_ROUNDS) || 6),
);

export type EscalationStep = 'cheap-retry' | 'escalate-openrouter' | 'give-up';

export interface EscalationDecision {
  step: EscalationStep;
  coderChain: 'cheap' | 'openrouter';
  reason: string;
}

export function escalationDecision(
  verifyFailures: number,
  maxRepairRounds: number = MAX_VERIFY_CHEAP_RETRIES,
): EscalationDecision {
  if (verifyFailures >= maxRepairRounds + 1) {
    return {
      step: 'give-up',
      coderChain: 'openrouter',
      reason:
        maxRepairRounds <= 2
          ? 'verify failed 3+ times — give up and report honestly'
          : `verify failed ${String(verifyFailures)}+ times — give up and report honestly`,
    };
  }
  if (verifyFailures >= 2) {
    return {
      step: 'escalate-openrouter',
      coderChain: 'openrouter',
      reason: 'verify failed twice — coder escalates to the OpenRouter :free model',
    };
  }
  return {
    step: 'cheap-retry',
    coderChain: 'cheap',
    reason: 'first verify failure — cheap retry with the failing-test output only',
  };
}

export function finalCheckGiveUpDecision(
  verifyFailures: number,
  maxRepairRounds: number = MAX_VERIFY_CHEAP_RETRIES,
): EscalationDecision | null {
  if (verifyFailures >= maxRepairRounds) {
    return {
      step: 'give-up',
      coderChain: 'openrouter',
      reason: 'final verification check failed after exhausting repair rounds — report honestly',
    };
  }
  return null;
}

export function escalationLogLine(
  sessionId: string | undefined,
  verifyFailures: number,
  decision: EscalationDecision | { step?: string; coderChain?: string; reason?: string },
): string {
  const sid = sessionId || 'unknown';
  const step = decision?.step || 'unknown';
  const chain = decision?.coderChain || 'cheap';
  const reason = decision?.reason ? ` — ${decision.reason}` : '';
  return `[verify-escalation] session=${sid} verifyFailures=${String(verifyFailures)} step=${step} coderChain=${chain}${reason}`;
}

export function verifyRepairPrompt(
  brief: string,
  repairRound: number,
  maxRounds: number,
  escalated = false,
): string {
  const marker = escalated
    ? `[BUILD VERIFICATION FAILED — repair round ${String(repairRound)}/${String(maxRounds)} — ESCALATED REPAIR (verify failed twice)]:`
    : `[BUILD VERIFICATION FAILED — repair round ${String(repairRound)}/${String(maxRounds)}]:`;
  return [
    marker,
    `- ${brief.trim()}`,
    'Fix every issue above in the workspace files with the file tools, then stop. Do not narrate the fix, just do it.',
  ].join('\n');
}
