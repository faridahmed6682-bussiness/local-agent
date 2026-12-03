import fs from 'node:fs/promises';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { logBuildTokenBreakdown } from './buildTokenBreakdown.ts';
import { getSessionOwner, ownerMatches } from './sessionOwnership.ts';

export type AgentName =
  | 'planner'
  | 'coder'
  | 'parallel-coder'
  | 'reviewer'
  | 'tester'
  | 'main'
  | 'vision';

const ALL_AGENTS: AgentName[] = [
  'planner',
  'coder',
  'parallel-coder',
  'reviewer',
  'tester',
  'main',
  'vision',
];

const AGENT_SET = new Set<string>(ALL_AGENTS);

export function safeAgentName(raw: unknown): AgentName {
  if (typeof raw === 'string' && AGENT_SET.has(raw)) {
    return raw as AgentName;
  }
  return 'main';
}

export interface UsageStep {
  kind: 'llm' | 'plan' | 'review' | 'vision' | string;
  agent: AgentName;
  model: string;
  provider?: string;
  keyName?: string;
  tier: number;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: number;
  estimated: boolean;
  note?: string;
}

export interface AgentStats {
  requests: number;
  tokens: number;
}

export interface AgentPcStats {
  promptTokens: number;
  completionTokens: number;
}

export interface UsageTotals {
  requests: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  totalTokens: number;
  estimated: boolean;
  toolCalls: number;
  toolCacheHits: number;
  directServed: boolean;
  byAgent: Record<AgentName, AgentStats>;
  byAgentPc?: Record<AgentName, AgentPcStats>;
  byAgentCached?: Record<AgentName, number>;
  steps: UsageStep[];
  stepsDropped: number;
}

export interface TurnUsage {
  sessionId: string;
  startedAt: number;
  toolCalls: number;
  toolCacheHits: number;
  directServed: boolean;
  steps: UsageStep[];
}

export interface PersistedTurnRow {
  sessionId: string;
  owner: string;
  startedAt: number;
  endedAt: number;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens: number;
  estimated: boolean;
  toolCalls: number;
  toolCacheHits?: number;
  directServed: boolean;
  byAgent?: Record<AgentName, AgentStats>;
  byAgentPc?: Record<AgentName, AgentPcStats>;
  byAgentCached?: Record<AgentName, number>;
  steps: UsageStep[];
  stepsDropped?: number;
}

export interface AgentUsageSummaryResult {
  turnCount: number;
  totalRequests: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalTokens: number;
  totalCachedTokens: number;
  totalToolCalls: number;
  byAgent: Record<AgentName, AgentStats>;
  byAgentPc: Record<AgentName, AgentPcStats>;
  byAgentCached: Record<AgentName, number>;
  turns: PersistedTurnRow[];
}

function emptyByAgent(): Record<AgentName, AgentStats> {
  const out = {} as Record<AgentName, AgentStats>;
  for (const a of ALL_AGENTS) {
    out[a] = { requests: 0, tokens: 0 };
  }
  return out;
}

function emptyByAgentPc(): Record<AgentName, AgentPcStats> {
  const out = {} as Record<AgentName, AgentPcStats>;
  for (const a of ALL_AGENTS) {
    out[a] = { promptTokens: 0, completionTokens: 0 };
  }
  return out;
}

function emptyByAgentCached(): Record<AgentName, number> {
  const out = {} as Record<AgentName, number>;
  for (const a of ALL_AGENTS) {
    out[a] = 0;
  }
  return out;
}

export function newTurnUsage(sessionId: string): TurnUsage {
  return {
    sessionId: sessionId || 'default',
    startedAt: Date.now(),
    toolCalls: 0,
    toolCacheHits: 0,
    directServed: false,
    steps: [],
  };
}

export function addLlmStep(
  turn: TurnUsage,
  step: Omit<UsageStep, 'requests'> & { requests?: number },
): void {
  if (!turn || !Array.isArray(turn.steps)) return;
  const agent = safeAgentName(step.agent);
  const requests = typeof step.requests === 'number' && step.requests > 0 ? step.requests : 1;
  const promptTokens = Number.isFinite(step.promptTokens) ? Math.max(0, Math.round(step.promptTokens)) : 0;
  const completionTokens = Number.isFinite(step.completionTokens) ? Math.max(0, Math.round(step.completionTokens)) : 0;
  const cachedTokens = typeof step.cachedTokens === 'number' && Number.isFinite(step.cachedTokens)
    ? Math.max(0, Math.round(step.cachedTokens))
    : undefined;

  turn.steps.push({
    kind: step.kind || 'llm',
    agent,
    model: step.model || 'unknown',
    ...(step.provider ? { provider: step.provider } : {}),
    ...(step.keyName ? { keyName: step.keyName } : {}),
    tier: typeof step.tier === 'number' ? step.tier : 1,
    requests,
    promptTokens,
    completionTokens,
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    estimated: Boolean(step.estimated),
    ...(step.note ? { note: step.note } : {}),
  });
}

export function addToolCall(turn: TurnUsage, cached = false): void {
  if (!turn) return;
  turn.toolCalls += 1;
  if (cached) turn.toolCacheHits += 1;
}

export function costTierOfModel(model: string): number {
  const m = (model || '').toLowerCase();
  if (/hydrogen|pro\b/.test(m)) return 3;
  if (/3\.8-flash|3\.6-flash|70b/.test(m)) return 2;
  return 1;
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(String(text).length / 4);
}

export function toolsSchemaTokensEstimate(schemaChars: number): number {
  if (!Number.isFinite(schemaChars) || schemaChars <= 0) return 0;
  return Math.ceil(schemaChars / 4);
}

const MAX_RETAINED_STEPS = 10;

function trimStepsForRetention(steps: UsageStep[]): { retained: UsageStep[]; dropped: number } {
  if (steps.length <= MAX_RETAINED_STEPS) {
    return { retained: [...steps], dropped: 0 };
  }
  // Keep first 2 + last 8
  const head = steps.slice(0, 2);
  const tail = steps.slice(-8);
  return {
    retained: [...head, ...tail],
    dropped: steps.length - MAX_RETAINED_STEPS,
  };
}

export function usageTotals(turn: TurnUsage): UsageTotals {
  const byAgent = emptyByAgent();
  const byAgentPc = emptyByAgentPc();
  const byAgentCached = emptyByAgentCached();
  let requests = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let cachedTokens = 0;
  let estimated = false;

  for (const s of turn.steps) {
    const a = safeAgentName(s.agent);
    const req = s.requests || 1;
    const pTok = s.promptTokens || 0;
    const cTok = s.completionTokens || 0;
    const cached = s.cachedTokens || 0;
    requests += req;
    promptTokens += pTok;
    completionTokens += cTok;
    cachedTokens += cached;
    if (s.estimated) estimated = true;

    byAgent[a].requests += req;
    byAgent[a].tokens += pTok + cTok;
    byAgentPc[a].promptTokens += pTok;
    byAgentPc[a].completionTokens += cTok;
    byAgentCached[a] += cached;
  }

  const { retained, dropped } = trimStepsForRetention(turn.steps);

  return {
    requests,
    promptTokens,
    completionTokens,
    cachedTokens,
    totalTokens: promptTokens + completionTokens,
    estimated,
    toolCalls: turn.toolCalls || 0,
    toolCacheHits: turn.toolCacheHits || 0,
    directServed: Boolean(turn.directServed),
    byAgent,
    byAgentPc,
    byAgentCached,
    steps: retained,
    stepsDropped: dropped,
  };
}

export function byAgentPromptCompletion(totals: UsageTotals | undefined): Record<AgentName, AgentPcStats> {
  const out = emptyByAgentPc();
  if (!totals) return out;
  if (totals.byAgentPc) {
    for (const a of ALL_AGENTS) {
      const pc = totals.byAgentPc[a];
      if (pc) {
        out[a].promptTokens = pc.promptTokens || 0;
        out[a].completionTokens = pc.completionTokens || 0;
      }
    }
    return out;
  }
  for (const s of totals.steps || []) {
    const a = safeAgentName(s.agent);
    out[a].promptTokens += s.promptTokens || 0;
    out[a].completionTokens += s.completionTokens || 0;
  }
  return out;
}

const lastTurnMap = new Map<string, { sessionId: string; totals: UsageTotals; startedAt?: number; endedAt: number }>();

let cachedRows: PersistedTurnRow[] | null = null;
let cachedCwd: string | null = null;
let writeQueue: Promise<void> = Promise.resolve();

function usageFilePath(): string {
  return path.resolve(process.cwd(), 'data', 'agent-usage.json');
}

function normalizeRow(raw: unknown): PersistedTurnRow | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const rawSteps = Array.isArray(r.steps) ? r.steps : [];
  const steps: UsageStep[] = [];
  for (const s of rawSteps) {
    if (!s || typeof s !== 'object') continue;
    const sr = s as Record<string, unknown>;
    const agent = safeAgentName(sr.agent);
    steps.push({
      kind: typeof sr.kind === 'string' ? sr.kind : 'llm',
      agent,
      model: typeof sr.model === 'string' ? sr.model : 'unknown',
      ...(typeof sr.provider === 'string' ? { provider: sr.provider } : {}),
      ...(typeof sr.keyName === 'string' ? { keyName: sr.keyName } : {}),
      tier: typeof sr.tier === 'number' ? sr.tier : 1,
      requests: typeof sr.requests === 'number' ? sr.requests : 1,
      promptTokens: typeof sr.promptTokens === 'number' ? sr.promptTokens : 0,
      completionTokens: typeof sr.completionTokens === 'number' ? sr.completionTokens : 0,
      ...(typeof sr.cachedTokens === 'number' ? { cachedTokens: sr.cachedTokens } : {}),
      estimated: Boolean(sr.estimated),
      ...(typeof sr.note === 'string' ? { note: sr.note } : {}),
    });
  }

  let byAgent: Record<AgentName, AgentStats> | undefined;
  if (r.byAgent && typeof r.byAgent === 'object') {
    byAgent = emptyByAgent();
    const rawBa = r.byAgent as Record<string, unknown>;
    for (const a of ALL_AGENTS) {
      if (Object.prototype.hasOwnProperty.call(rawBa, a) && rawBa[a] && typeof rawBa[a] === 'object') {
        const entry = rawBa[a] as Record<string, unknown>;
        byAgent[a] = {
          requests: typeof entry.requests === 'number' ? entry.requests : 0,
          tokens: typeof entry.tokens === 'number' ? entry.tokens : 0,
        };
      }
    }
  }

  let byAgentPc: Record<AgentName, AgentPcStats> | undefined;
  if (r.byAgentPc && typeof r.byAgentPc === 'object') {
    byAgentPc = emptyByAgentPc();
    const rawPc = r.byAgentPc as Record<string, unknown>;
    for (const a of ALL_AGENTS) {
      if (Object.prototype.hasOwnProperty.call(rawPc, a) && rawPc[a] && typeof rawPc[a] === 'object') {
        const entry = rawPc[a] as Record<string, unknown>;
        byAgentPc[a] = {
          promptTokens: typeof entry.promptTokens === 'number' ? entry.promptTokens : 0,
          completionTokens: typeof entry.completionTokens === 'number' ? entry.completionTokens : 0,
        };
      }
    }
  }

  let byAgentCached: Record<AgentName, number> | undefined;
  if (r.byAgentCached && typeof r.byAgentCached === 'object') {
    byAgentCached = emptyByAgentCached();
    const rawC = r.byAgentCached as Record<string, unknown>;
    for (const a of ALL_AGENTS) {
      if (Object.prototype.hasOwnProperty.call(rawC, a) && typeof rawC[a] === 'number') {
        byAgentCached[a] = rawC[a] as number;
      }
    }
  }

  return {
    sessionId: typeof r.sessionId === 'string' ? r.sessionId : 'default',
    owner: typeof r.owner === 'string' ? r.owner : 'legacy',
    startedAt: typeof r.startedAt === 'number' ? r.startedAt : 0,
    endedAt: typeof r.endedAt === 'number' ? r.endedAt : 0,
    requests: typeof r.requests === 'number' ? r.requests : 0,
    promptTokens: typeof r.promptTokens === 'number' ? r.promptTokens : 0,
    completionTokens: typeof r.completionTokens === 'number' ? r.completionTokens : 0,
    totalTokens: typeof r.totalTokens === 'number' ? r.totalTokens : 0,
    cachedTokens: typeof r.cachedTokens === 'number' ? r.cachedTokens : 0,
    estimated: Boolean(r.estimated),
    toolCalls: typeof r.toolCalls === 'number' ? r.toolCalls : 0,
    ...(typeof r.toolCacheHits === 'number' ? { toolCacheHits: r.toolCacheHits } : {}),
    directServed: Boolean(r.directServed),
    ...(byAgent ? { byAgent } : {}),
    ...(byAgentPc ? { byAgentPc } : {}),
    ...(byAgentCached ? { byAgentCached } : {}),
    steps,
    ...(typeof r.stepsDropped === 'number' ? { stepsDropped: r.stepsDropped } : {}),
  };
}

function loadRowsSync(): PersistedTurnRow[] {
  const cwd = process.cwd();
  if (cachedRows && cachedCwd === cwd) {
    return cachedRows;
  }
  const fp = usageFilePath();
  let rows: PersistedTurnRow[] = [];
  if (existsSync(fp)) {
    try {
      const parsed = JSON.parse(readFileSync(fp, 'utf-8')) as unknown;
      if (Array.isArray(parsed)) {
        rows = parsed.map(normalizeRow).filter((r): r is PersistedTurnRow => r !== null);
      }
    } catch {
      rows = [];
    }
  }
  cachedRows = rows;
  cachedCwd = cwd;
  return rows;
}

export function persistTurnUsage(row: PersistedTurnRow): void {
  const rows = loadRowsSync();
  rows.unshift(row);
  if (rows.length > 200) rows.length = 200;
  const snapshot = JSON.stringify(rows, null, 2);
  const fp = usageFilePath();
  writeQueue = writeQueue.then(async () => {
    try {
      mkdirSync(path.dirname(fp), { recursive: true });
      await fs.writeFile(fp, snapshot, 'utf-8');
    } catch { /* best-effort */ }
  });
}

export async function flushPersistedUsage(): Promise<void> {
  await writeQueue;
}

export function recordTurnUsage(
  sessionId: string,
  totals: UsageTotals,
  startedAt?: number,
  directServed?: boolean,
): void {
  const sid = sessionId || 'default';
  const endedAt = Date.now();
  const effectiveTotals: UsageTotals = {
    ...totals,
    directServed: directServed ?? totals.directServed,
  };
  lastTurnMap.set(sid, {
    sessionId: sid,
    totals: effectiveTotals,
    startedAt,
    endedAt,
  });
  logBuildTokenBreakdown(sid, effectiveTotals);

  const owner = getSessionOwner(sid) ?? 'legacy';
  const row: PersistedTurnRow = {
    sessionId: sid,
    owner,
    startedAt: startedAt ?? endedAt,
    endedAt,
    requests: effectiveTotals.requests,
    promptTokens: effectiveTotals.promptTokens,
    completionTokens: effectiveTotals.completionTokens,
    totalTokens: effectiveTotals.totalTokens,
    cachedTokens: effectiveTotals.cachedTokens,
    estimated: effectiveTotals.estimated,
    toolCalls: effectiveTotals.toolCalls,
    toolCacheHits: effectiveTotals.toolCacheHits,
    directServed: effectiveTotals.directServed,
    byAgent: effectiveTotals.byAgent,
    byAgentPc: effectiveTotals.byAgentPc,
    byAgentCached: effectiveTotals.byAgentCached,
    steps: effectiveTotals.steps.map((s) => ({
      ...s,
      agent: safeAgentName(s.agent),
      ...(s.keyName ? { keyName: s.keyName } : {}),
    })),
    stepsDropped: effectiveTotals.stepsDropped,
  };
  persistTurnUsage(row);
}

export function lastTurnUsage(sessionId: string): { sessionId: string; totals: UsageTotals; startedAt?: number; endedAt: number } | undefined {
  return lastTurnMap.get(sessionId || 'default');
}

export async function agentUsageSummary(ownerKey?: string | null): Promise<AgentUsageSummaryResult> {
  await flushPersistedUsage();
  const allRows = loadRowsSync();
  const turns = ownerKey
    ? allRows.filter((r) => ownerMatches(r.owner ?? 'legacy', ownerKey))
    : [...allRows];

  const byAgent = emptyByAgent();
  const byAgentPc = emptyByAgentPc();
  const byAgentCached = emptyByAgentCached();
  let totalRequests = 0;
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  let totalTokens = 0;
  let totalCachedTokens = 0;
  let totalToolCalls = 0;

  for (const row of turns) {
    totalRequests += row.requests || 0;
    totalPromptTokens += row.promptTokens || 0;
    totalCompletionTokens += row.completionTokens || 0;
    totalTokens += row.totalTokens || 0;
    totalCachedTokens += row.cachedTokens || 0;
    totalToolCalls += row.toolCalls || 0;

    if (row.byAgent) {
      for (const a of ALL_AGENTS) {
        const ba = row.byAgent[a];
        if (ba) {
          byAgent[a].requests += ba.requests || 0;
          byAgent[a].tokens += ba.tokens || 0;
        }
      }
    } else {
      for (const s of row.steps) {
        const a = safeAgentName(s.agent);
        byAgent[a].requests += s.requests || 1;
        byAgent[a].tokens += (s.promptTokens || 0) + (s.completionTokens || 0);
      }
    }

    if (row.byAgentPc) {
      for (const a of ALL_AGENTS) {
        const pc = row.byAgentPc[a];
        if (pc) {
          byAgentPc[a].promptTokens += pc.promptTokens || 0;
          byAgentPc[a].completionTokens += pc.completionTokens || 0;
        }
      }
    } else {
      for (const s of row.steps) {
        const a = safeAgentName(s.agent);
        byAgentPc[a].promptTokens += s.promptTokens || 0;
        byAgentPc[a].completionTokens += s.completionTokens || 0;
      }
    }

    if (row.byAgentCached) {
      for (const a of ALL_AGENTS) {
        byAgentCached[a] += row.byAgentCached[a] || 0;
      }
    } else {
      for (const s of row.steps) {
        const a = safeAgentName(s.agent);
        byAgentCached[a] += s.cachedTokens || 0;
      }
    }
  }

  return {
    turnCount: turns.length,
    totalRequests,
    totalPromptTokens,
    totalCompletionTokens,
    totalTokens,
    totalCachedTokens,
    totalToolCalls,
    byAgent,
    byAgentPc,
    byAgentCached,
    turns,
  };
}

export async function sessionUsageSummary(sessionId: string): Promise<AgentUsageSummaryResult> {
  const full = await agentUsageSummary();
  const filtered = full.turns.filter((t) => t.sessionId === sessionId);
  const byAgent = emptyByAgent();
  const byAgentPc = emptyByAgentPc();
  const byAgentCached = emptyByAgentCached();
  let totalRequests = 0;
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  let totalTokens = 0;
  let totalCachedTokens = 0;
  let totalToolCalls = 0;

  for (const row of filtered) {
    totalRequests += row.requests || 0;
    totalPromptTokens += row.promptTokens || 0;
    totalCompletionTokens += row.completionTokens || 0;
    totalTokens += row.totalTokens || 0;
    totalCachedTokens += row.cachedTokens || 0;
    totalToolCalls += row.toolCalls || 0;
    for (const a of ALL_AGENTS) {
      if (row.byAgent?.[a]) {
        byAgent[a].requests += row.byAgent[a].requests || 0;
        byAgent[a].tokens += row.byAgent[a].tokens || 0;
      }
      if (row.byAgentPc?.[a]) {
        byAgentPc[a].promptTokens += row.byAgentPc[a].promptTokens || 0;
        byAgentPc[a].completionTokens += row.byAgentPc[a].completionTokens || 0;
      }
      if (row.byAgentCached?.[a]) {
        byAgentCached[a] += row.byAgentCached[a] || 0;
      }
    }
  }

  return {
    turnCount: filtered.length,
    totalRequests,
    totalPromptTokens,
    totalCompletionTokens,
    totalTokens,
    totalCachedTokens,
    totalToolCalls,
    byAgent,
    byAgentPc,
    byAgentCached,
    turns: filtered,
  };
}
