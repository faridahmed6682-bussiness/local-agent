export type EscalationStep = 'retry-cheap' | 'escalate-openrouter' | 'give-up';

export interface EscalationDecision {
  step: EscalationStep;
  escalate: boolean;
}

export function escalationDecision(verifyFailures: number): EscalationDecision {
  if (verifyFailures >= 3) {
    return { step: 'give-up', escalate: false };
  }
  if (verifyFailures >= 2) {
    return { step: 'escalate-openrouter', escalate: true };
  }
  return { step: 'retry-cheap', escalate: false };
}

export function finalCheckGiveUpDecision(verifyFailures: number): EscalationDecision | null {
  if (verifyFailures >= 2) {
    return { step: 'give-up', escalate: false };
  }
  return null;
}

export function escalationLogLine(
  sessionId: string | undefined,
  verifyFailures: number,
  decision: EscalationDecision | { step?: string },
): string {
  const sid = sessionId || 'default';
  const step = decision?.step || 'unknown';
  return `[verify-escalation] session=${sid} failures=${String(verifyFailures)} step=${step}`;
}

export function verifyRepairPrompt(
  brief: string,
  repairRound: number,
  maxRounds: number,
  escalated = false,
): string {
  const escNote = escalated ? ' (escalated repair)' : '';
  return [
    `Live preview verification failed (repair round ${String(repairRound)} of ${String(maxRounds)}${escNote}):`,
    brief,
    '',
    'Fix EVERY defect listed above directly in the project files using replace_file_content or write_to_file, then call verify_live_preview again before finishing.',
  ].join('\n');
}
