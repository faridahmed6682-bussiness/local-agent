// Browser-parity Phase 5 — per-task budget for long browser work.
//
// The old rule was a flat 12-action cap per turn: a multi-step job
// (research across several pages, a long form, a checkout flow) stopped
// at 12 and forced the user to re-prompt. The budget below replaces it
// with an explicit per-task budget — a maximum number of browser
// actions AND a maximum wall-clock time for one browser-work task.
// When either is spent the drive stops cleanly and the model reports
// what it did and what is still left, instead of looping forever on an
// uncooperative page.
//
// The budget is per browser-work TASK (one turn's browser job — the
// turn that opened the browser). A task that outlives its budget ends
// with a summary; the user re-prompts to continue it with a fresh
// budget. The Stop / Take over button still ends a task immediately
// (isTurnCancelled in the orchestrator) — the budget never overrides
// the user.
//
// Pure functions only (no imports) so the test can import this module
// without the model chain.

/** A long browser task may use at most this many browser actions. */
export const BROWSER_TASK_MAX_ACTIONS = 40;

/** ...and at most this long (wall clock) from the moment the browser
 * opened for the task. 10 minutes matches the worker's job-poll
 * ceiling and stays well inside the tab's 60-minute max life. */
export const BROWSER_TASK_MAX_MS = 10 * 60 * 1000;

/** Model rounds a browser-work turn may use. 40 drive actions + room
 * for the open round, non-drive calls (browse_vision, search) and the
 * final summary round, which sends no tools. Non-browser turns keep
 * their 16-round cap. */
export const BROWSER_TASK_MAX_ROUNDS = BROWSER_TASK_MAX_ACTIONS + 4;

/** Live-view (vision) descriptions per browser-work turn. A 40-action
 * task driving blind after 6 views would guess its way through the
 * second half — 12 views keep it looking at the page while staying
 * bounded (each view is ~1000 prompt tokens). */
export const BROWSER_TASK_LIVE_VIEW_MAX = 12;

export interface BrowserTaskBudget {
  maxActions: number;
  maxMs: number;
  startedAtMs: number;
}

/** A fresh budget for a browser-work task, starting now. */
export function newBrowserTaskBudget(nowMs = Date.now()): BrowserTaskBudget {
  return { maxActions: BROWSER_TASK_MAX_ACTIONS, maxMs: BROWSER_TASK_MAX_MS, startedAtMs: nowMs };
}

export type BrowserTaskBudgetState =
  | { allowed: true; actionsUsed: number; actionsLeft: number; msLeft: number }
  | { allowed: false; reason: 'actions' | 'time'; actionsUsed: number; msUsed: number };

/** Is one more browser action inside the budget? Pure — the
 * orchestrator's drive gate calls this before every browser_* tool. */
export function checkBrowserTaskBudget(
  steps: number,
  budget: BrowserTaskBudget | undefined,
  nowMs = Date.now(),
): BrowserTaskBudgetState {
  const maxActions = budget?.maxActions ?? BROWSER_TASK_MAX_ACTIONS;
  const maxMs = budget?.maxMs ?? BROWSER_TASK_MAX_MS;
  const startedAtMs = budget?.startedAtMs ?? nowMs;
  const actionsUsed = Math.max(0, Math.trunc(steps) || 0);
  const msUsed = Math.max(0, nowMs - startedAtMs);
  if (actionsUsed >= maxActions) {
    return { allowed: false, reason: 'actions', actionsUsed, msUsed };
  }
  if (msUsed >= maxMs) {
    return { allowed: false, reason: 'time', actionsUsed, msUsed };
  }
  return { allowed: true, actionsUsed, actionsLeft: maxActions - actionsUsed, msLeft: maxMs - msUsed };
}

/** The clean stop report the model gets when the budget is spent:
 * what was used, and the instruction to summarise done vs left. */
export function formatBrowserTaskBudgetSpent(state: Extract<BrowserTaskBudgetState, { allowed: false }>, budget: BrowserTaskBudget | undefined): string {
  const maxActions = budget?.maxActions ?? BROWSER_TASK_MAX_ACTIONS;
  const maxMs = budget?.maxMs ?? BROWSER_TASK_MAX_MS;
  const minutes = Math.floor(state.msUsed / 60000);
  const seconds = Math.floor((state.msUsed % 60000) / 1000);
  const spent = state.reason === 'actions'
    ? `${String(state.actionsUsed)} of ${String(maxActions)} browser actions used`
    : `${String(minutes)}m ${String(seconds)}s of ${String(Math.floor(maxMs / 60000))}m used`;
  return `BROWSER TASK BUDGET SPENT (${spent}). Stop driving now — do NOT call another browser_* tool. Summarise briefly what you did in the browser (each step and what the page showed) and what is still left to do, so the user can ask you to continue it.`;
}

/** Live progress for one drive step, shown in the chat step detail
 * ("14/40 browser actions") so the user sees a long task advancing. */
export function browserTaskProgressText(actionsUsed: number, budget: BrowserTaskBudget | undefined): string {
  const maxActions = budget?.maxActions ?? BROWSER_TASK_MAX_ACTIONS;
  return `${String(actionsUsed)}/${String(maxActions)} browser actions`;
}
