// Token discipline + transparency — the user asked whether tool calling
// costs API usage. Yes, it does, and the UI must say so honestly.
//
// Tool calling costs LLM API usage in three ways:
//   (a) Tool DEFINITIONS (all tool schemas) are sent as input tokens on
//       EVERY model call. The full tool list is large — its estimated token
//       cost per call is shown in the usage summary.
//   (b) Each tool ROUND-TRIP is an extra request against RPM/RPD: the model
//       calls a tool, the result comes back, the model is called again.
//   (c) Tool RESULTS come back as input tokens on the next call.
// The tool's own execution (file read, grep, deploy trigger) costs NO LLM
// tokens — only the model conversation does.
//
// Mitigations (kept): truncate tool outputs, short-brief discipline,
// plan-first (fewer wasted calls), intent gate (casual chat uses no tools),
// Tier 0 direct routing (zero model calls), Tier 1 cheap loop model.
//
// Usage shown per task, live: requests used, input/output tokens, which
// model served each step (and which cost tier), plus per-key headroom where
// known — from OBSERVED 429s only, never from assumed numbers. Token counts
// are REAL when the provider returns usage; otherwise they are estimates
// (~1 token per 4 characters) and are labelled as estimates.

import fs from 'fs/promises';
import path from 'path';
import { getSessionOwner } from './sessionOwnership.ts';

export type CostTier = 0 | 1 | 2;

const CHEAP_MODEL_RE =
  /flash-lite|auto:fast|gpt-oss-20b|lfm-3|ling-3\.2-flash|ernie.*flash|nemotron-3\.5-lightning|gemma-4-26b/i;

/** Cost tier of a model: 0 = no model (direct / Tier 0), 1 = cheap loop
 * model (Tier 1), 2 = quality model — Hydrogen / planning / coding (Tier 2/3). */
export function costTierOfModel(model: string): CostTier {
  if (!model) return 0;
  if (CHEAP_MODEL_RE.test(model)) return 1;
  return 2;
}

/** Rough token estimate: ~1 token per 4 characters. Labelled as estimate. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

/** Which agent spent the tokens. 'main' = the main chat-loop agent itself
 * (casual answers + its own rounds are tagged 'coder' when it is coding);
 * 'tester' makes ZERO model calls by construction (verifyBuiltSite is pure
 * code) and is shown as 0, never faked. */
export type AgentName = 'planner' | 'coder' | 'reviewer' | 'tester' | 'parallel-coder' | 'main' | 'vision';
export const AGENT_NAMES: AgentName[] = ['planner', 'coder', 'reviewer', 'tester', 'parallel-coder', 'main', 'vision'];

export interface UsageStep {
  kind: 'llm' | 'tool' | 'plan' | 'review' | 'vision' | 'direct';
  agent: AgentName;
  model?: string;
  provider?: string;
  keyName?: string;
  tier: CostTier;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  /** True when the token numbers are estimates, not provider-reported usage. */
  estimated: boolean;
  note?: string;
}

export interface TurnUsage {
  sessionId: string;
  startedAt: number;
  steps: UsageStep[];
  toolCalls: number;
  toolCacheHits: number;
  directServed: boolean;
}

export function newTurnUsage(sessionId: string): TurnUsage {
  return { sessionId, startedAt: Date.now(), steps: [], toolCalls: 0, toolCacheHits: 0, directServed: false };
}

export function addLlmStep(
  u: TurnUsage,
  step: Omit<UsageStep, 'requests' | 'agent'> & { requests?: number; agent?: AgentName },
): void {
  u.steps.push({ requests: 1, agent: 'main', ...step });
}

export function addToolCall(u: TurnUsage, cached: boolean): void {
  u.toolCalls++;
  if (cached) u.toolCacheHits++;
}

export interface UsageTotals {
  requests: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimated: boolean;
  toolCalls: number;
  toolCacheHits: number;
  directServed: boolean;
  byTier: Record<CostTier, { requests: number; tokens: number }>;
  /** Tokens/requests per agent — every agent listed, zero-filled (tester
   * stays 0: it makes no model calls, by construction). */
  byAgent: Record<AgentName, { requests: number; tokens: number }>;
  steps: UsageStep[];
}

export function usageTotals(u: TurnUsage): UsageTotals {
  const byTier: Record<CostTier, { requests: number; tokens: number }> = {
    0: { requests: 0, tokens: 0 },
    1: { requests: 0, tokens: 0 },
    2: { requests: 0, tokens: 0 },
  };
  const byAgent: Record<AgentName, { requests: number; tokens: number }> = {
    planner: { requests: 0, tokens: 0 },
    coder: { requests: 0, tokens: 0 },
    reviewer: { requests: 0, tokens: 0 },
    tester: { requests: 0, tokens: 0 },
    'parallel-coder': { requests: 0, tokens: 0 },
    main: { requests: 0, tokens: 0 },
    vision: { requests: 0, tokens: 0 },
  };
  let requests = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let estimated = false;
  for (const s of u.steps) {
    requests += s.requests;
    promptTokens += s.promptTokens;
    completionTokens += s.completionTokens;
    if (s.estimated) estimated = true;
    byTier[s.tier].requests += s.requests;
    byTier[s.tier].tokens += s.promptTokens + s.completionTokens;
    // Steps loaded from disk JSON may carry an agent name this version does
    // not know — fall back to 'main' instead of crashing on undefined.
    const a = s.agent in byAgent ? byAgent[s.agent] : byAgent.main;
    a.requests += s.requests;
    a.tokens += s.promptTokens + s.completionTokens;
  }
  return {
    requests,
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    estimated,
    toolCalls: u.toolCalls,
    toolCacheHits: u.toolCacheHits,
    directServed: u.directServed,
    byTier,
    byAgent,
    steps: u.steps,
  };
}

/** Estimated input-token cost of sending the tool definitions on one call. */
export function toolsSchemaTokensEstimate(toolsPayloadChars: number): number {
  return estimateTokens(' '.repeat(toolsPayloadChars));
}

// ---------------------------------------------------------------------------
// Per-session usage history (for "show usage" — direct, no model call).
// In-memory only, last 20 turns per session. Survives while the server runs.
// ---------------------------------------------------------------------------
const sessionTurns = new Map<string, UsageTotals[]>();

// Last-turn startedAt per session, alongside sessionTurns — lets a caller
// (the background-job runner, Feature 2) tell the just-finished turn
// apart from a stale record left by an earlier turn in the same session.
const lastTurnStartedAt = new Map<string, number>();

/** R2 MEMORY F6: the per-session lists were capped at 20 turns, but
 * the NUMBER of sessions was never capped — a session id that never
 * returns keeps its entry forever. Bound the maps: at most 200
 * sessions; when a new session arrives over the cap, the session
 * whose last turn started longest ago is evicted (with its
 * lastTurnStartedAt entry, so the two maps never drift apart). */
export const USAGE_MAX_SESSIONS = 200;

/** Session count, for tests / the Usage tab. */
export function usageSessionCount(): number {
  return sessionTurns.size;
}

export function recordTurnUsage(sessionId: string, totals: UsageTotals, startedAt?: number): void {
  if (!sessionId) return;
  if (!sessionTurns.has(sessionId) && sessionTurns.size >= USAGE_MAX_SESSIONS) {
    let oldestId: string | null = null;
    let oldestAt = Infinity;
    for (const [id, at] of lastTurnStartedAt) {
      if (at < oldestAt) { oldestAt = at; oldestId = id; }
    }
    const victim = oldestId ?? sessionTurns.keys().next().value;
    if (victim) {
      sessionTurns.delete(victim);
      lastTurnStartedAt.delete(victim);
    }
  }
  const list = sessionTurns.get(sessionId) || [];
  list.push(totals);
  if (list.length > 20) list.splice(0, list.length - 20);
  sessionTurns.set(sessionId, list);
  lastTurnStartedAt.set(sessionId, startedAt || Date.now());
  // Persist to disk for the Dashboard Usage tab (per-agent history).
  // Fire-and-forget: a save failure is logged, never fails the turn.
  persistTurnUsage(sessionId, totals, startedAt).catch((e: unknown) => { console.error('[agent-usage] Failed to persist turn usage:', e); });
}

/** The most recent finished turn for a session, with its start time —
// the background-job runner reads the job turn's usage back out here
// (recordTurnUsage runs before res.end(), so it is recorded by the time
// the runner's fake Response ends). Null when the session has no turn
// yet; the caller must check startedAt against the job's start, so a
// stale turn from an earlier chat in the same session is never shown as
// this job's usage. */
export function lastTurnUsage(sessionId: string): { totals: UsageTotals; startedAt: number } | null {
  const list = sessionTurns.get(sessionId);
  if (!list || !list.length) return null;
  return { totals: list[list.length - 1], startedAt: lastTurnStartedAt.get(sessionId) ?? 0 };
}

/** Per-agent in/out split for one turn's totals (from its steps) — the
 * shape stored on a finished Job. Zero-filled for every agent, so the
 * tester (zero model calls by construction) shows 0, never a fake number. */
export function byAgentPromptCompletion(totals: UsageTotals): Record<AgentName, { promptTokens: number; completionTokens: number }> {
  const byAgent: Record<AgentName, { promptTokens: number; completionTokens: number }> = {
    planner: { promptTokens: 0, completionTokens: 0 },
    coder: { promptTokens: 0, completionTokens: 0 },
    reviewer: { promptTokens: 0, completionTokens: 0 },
    tester: { promptTokens: 0, completionTokens: 0 },
    'parallel-coder': { promptTokens: 0, completionTokens: 0 },
    main: { promptTokens: 0, completionTokens: 0 },
    vision: { promptTokens: 0, completionTokens: 0 },
  };
  for (const s of totals.steps) {
    const a = s.agent in byAgent ? byAgent[s.agent] : byAgent.main;
    a.promptTokens += s.promptTokens;
    a.completionTokens += s.completionTokens;
  }
  return byAgent;
}

export function sessionUsageSummary(sessionId: string): {
  turns: number;
  requests: number;
  totalTokens: number;
  toolCalls: number;
  toolCacheHits: number;
  directTurns: number;
  byTier: Record<CostTier, { requests: number; tokens: number }>;
} | null {
  const list = sessionTurns.get(sessionId);
  if (!list || !list.length) return null;
  const byTier: Record<CostTier, { requests: number; tokens: number }> = {
    0: { requests: 0, tokens: 0 },
    1: { requests: 0, tokens: 0 },
    2: { requests: 0, tokens: 0 },
  };
  let requests = 0;
  let totalTokens = 0;
  let toolCalls = 0;
  let toolCacheHits = 0;
  let directTurns = 0;
  for (const t of list) {
    requests += t.requests;
    totalTokens += t.totalTokens;
    toolCalls += t.toolCalls;
    toolCacheHits += t.toolCacheHits;
    if (t.directServed) directTurns++;
    (Object.keys(byTier) as unknown as CostTier[]).forEach((k) => {
      byTier[k].requests += t.byTier[k].requests;
      byTier[k].tokens += t.byTier[k].tokens;
    });
  }
  return { turns: list.length, requests, totalTokens, toolCalls, toolCacheHits, directTurns, byTier };
}

// ---------------------------------------------------------------------------
// Per-turn usage persisted to disk (data/agent-usage.json) so the Dashboard
// Usage tab can show per-agent tokens across restarts. Same shape as the
// in-memory ledger, plus session id + timestamps — a later feature can
// aggregate tokens by agent from these records. Atomic tmp+rename save
// (same pattern as jobs.ts); capped at ~200 turns (oldest dropped).
// data/ is wiped on every Render redeploy — accepted, same as jobs.json.
// Cost is never stored: free tiers only, cost is always $0.00.
// ---------------------------------------------------------------------------
const DATA_DIR = path.resolve(process.cwd(), 'data');
const AGENT_USAGE_FILE = path.join(DATA_DIR, 'agent-usage.json');
export const AGENT_USAGE_MAX_TURNS = 200;

export interface PersistedTurnUsage {
  sessionId: string;
  /** Owner key stamped at persist time (S04 F-06 / S01 M-2, R1): the
   * pairing that owned the session when the turn ran. Rows written
   * before stamping have no owner and count as legacy-owned. */
  owner?: string;
  startedAt: number;
  endedAt: number;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimated: boolean;
  toolCalls: number;
  directServed: boolean;
  steps: Array<{
    agent: AgentName;
    kind: UsageStep['kind'];
    model?: string;
    provider?: string;
    requests: number;
    promptTokens: number;
    completionTokens: number;
    estimated: boolean;
    note?: string;
  }>;
}

let persistedTurns: PersistedTurnUsage[] = [];
let persistedLoaded = false;
let persistedLoadPromise: Promise<void> | null = null;

async function loadPersistedTurns(): Promise<void> {
  if (persistedLoaded) return;
  if (!persistedLoadPromise) persistedLoadPromise = doLoadPersistedTurns();
  await persistedLoadPromise;
}

async function doLoadPersistedTurns(): Promise<void> {
  try {
    const raw = await fs.readFile(AGENT_USAGE_FILE, 'utf-8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (parseErr) {
      const backup = `${AGENT_USAGE_FILE}.corrupt-${String(Date.now())}`;
      await fs.rename(AGENT_USAGE_FILE, backup).catch((e: unknown) => { console.error('[agent-usage] Could not preserve corrupt agent-usage.json as ' + backup + ':', e); });
      console.error(`[agent-usage] agent-usage.json is corrupt JSON — preserved as ${backup}, starting empty:`, parseErr);
      persistedTurns = [];
      persistedLoaded = true;
      return;
    }
    if (!Array.isArray(parsed)) {
      console.error('[agent-usage] agent-usage.json is not an array — starting empty.');
      persistedTurns = [];
    } else {
      // Disk data is untrusted: validate each row's shape instead of
      // asserting the in-memory type over it.
      persistedTurns = (parsed as unknown[])
        .filter((t): t is PersistedTurnUsage =>
          typeof t === 'object' && t !== null &&
          Array.isArray((t as { steps?: unknown }).steps),
        )
        .slice(-AGENT_USAGE_MAX_TURNS);
    }
  } catch {
    // No file yet (first boot) — start empty.
    persistedTurns = [];
  }
  persistedLoaded = true;
}

async function savePersistedTurns(): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const tmp = `${AGENT_USAGE_FILE}.tmp-${String(process.pid)}`;
  await fs.writeFile(tmp, JSON.stringify(persistedTurns, null, 2), 'utf-8');
  await fs.rename(tmp, AGENT_USAGE_FILE);
}

/** Append one finished turn to the on-disk history (fire-and-forget from
 * recordTurnUsage — a save failure is logged, never fails the turn). */
export async function persistTurnUsage(sessionId: string, totals: UsageTotals, startedAt?: number): Promise<void> {
  await loadPersistedTurns();
  const now = Date.now();
  persistedTurns.push({
    sessionId,
    owner: getSessionOwner(sessionId) ?? 'legacy',
    startedAt: startedAt || now,
    endedAt: now,
    requests: totals.requests,
    promptTokens: totals.promptTokens,
    completionTokens: totals.completionTokens,
    totalTokens: totals.totalTokens,
    estimated: totals.estimated,
    toolCalls: totals.toolCalls,
    directServed: totals.directServed,
    steps: totals.steps.map((s) => ({
      agent: s.agent,
      kind: s.kind,
      model: s.model,
      provider: s.provider,
      requests: s.requests,
      promptTokens: s.promptTokens,
      completionTokens: s.completionTokens,
      estimated: s.estimated,
      note: s.note,
    })),
  });
  if (persistedTurns.length > AGENT_USAGE_MAX_TURNS) {
    persistedTurns.splice(0, persistedTurns.length - AGENT_USAGE_MAX_TURNS);
  }
  await savePersistedTurns();
}

/** Everything the Dashboard Usage tab needs: per-agent totals over all
 * stored turns + the per-turn rows (newest first).
 * S04 F-06 (R1): when an owner key is given, only that pairing's turns
 * are returned — the old call returned every session's predictable
 * session_<timestamp> ids to any paired browser. Rows without a stamp
 * predate stamping and belong to the legacy owner. */
export async function agentUsageSummary(ownerKey?: string): Promise<{
  turns: PersistedTurnUsage[];
  turnCount: number;
  totalRequests: number;
  totalTokens: number;
  byAgent: Record<AgentName, { requests: number; tokens: number }>;
  costUsd: 0;
}> {
  await loadPersistedTurns();
  const visible = ownerKey === undefined
    ? persistedTurns
    : persistedTurns.filter((t) => (t.owner ?? 'legacy') === ownerKey);
  const byAgent: Record<AgentName, { requests: number; tokens: number }> = {
    planner: { requests: 0, tokens: 0 },
    coder: { requests: 0, tokens: 0 },
    reviewer: { requests: 0, tokens: 0 },
    tester: { requests: 0, tokens: 0 },
    'parallel-coder': { requests: 0, tokens: 0 },
    main: { requests: 0, tokens: 0 },
    vision: { requests: 0, tokens: 0 },
  };
  let totalRequests = 0;
  let totalTokens = 0;
  for (const t of visible) {
    totalRequests += t.requests;
    totalTokens += t.totalTokens;
    for (const s of t.steps) {
      const a = s.agent in byAgent ? byAgent[s.agent] : byAgent.main;
      a.requests += s.requests || 0;
      a.tokens += s.promptTokens + s.completionTokens;
    }
  }
  return {
    turns: [...visible].reverse(),
    turnCount: visible.length,
    totalRequests,
    totalTokens,
    byAgent,
    costUsd: 0, // free tiers only — cost is always $0
  };
}
