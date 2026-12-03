// R3 L2 — a `__proto__` agent name in disk-loaded usage steps must not
// pollute Object.prototype.
//
// Run: npx tsx server/agent/__tests__/test-r3-usage-proto.ts
// Exit 0 on pass, non-zero on failure.
//
// The summary loops used to resolve the per-agent bucket with `in`
// (`s.agent in byAgent ? byAgent[s.agent] : byAgent.main`). `in`
// consults the prototype chain, so '__proto__' resolved to
// Object.prototype and the `+=` wrote .requests/.tokens onto it for
// the life of the process. The fix allow-lists the agent name
// (unknown names fall back to 'main' as before) and normalises
// disk-loaded step agents at load time. Temp cwd, no live APIs.
//
// Negative control: on the old code the first summary call leaves
// `Object.prototype.requests === NaN` and byAgent.main stays 0 for
// the `__proto__` step, so every assertion below fails.

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r3-usage-proto-'));
process.chdir(tmp);

const usage = await import('../usage.ts');
import type { AgentName } from '../usage.ts';

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    console.log(`  FAIL: ${name}`);
  }
}

function proto(): Record<string, unknown> {
  return (Object.prototype as unknown as Record<string, unknown>);
}

function assertPrototypeClean(label: string): void {
  assert.strictEqual(proto().requests, undefined, `${label}: Object.prototype must not gain .requests`);
  assert.strictEqual(proto().tokens, undefined, `${label}: Object.prototype must not gain .tokens`);
  assert.strictEqual(proto().promptTokens, undefined, `${label}: Object.prototype must not gain .promptTokens`);
  assert.strictEqual(proto().completionTokens, undefined, `${label}: Object.prototype must not gain .completionTokens`);
  assert.strictEqual(
    'requests' in {},
    false,
    `${label}: a fresh object must not inherit .requests from the prototype`,
  );
}

function zeroByAgent(): Record<string, { requests: number; tokens: number }> {
  const out: Record<string, { requests: number; tokens: number }> = {};
  for (const a of ['planner', 'coder', 'reviewer', 'tester', 'parallel-coder', 'main', 'vision']) {
    out[a] = { requests: 0, tokens: 0 };
  }
  return out;
}

// A disk file with two legacy rows, both carrying a `__proto__` step:
// turn 1 has no per-agent aggregates (exercises the step-fallback
// loops), turn 2 carries byAgent but no byAgentPc (exercises the
// split-fallback loop). Written BEFORE the first summary call — the
// loader caches, so the file must predate it.
const rows = [
  {
    sessionId: 'session-proto-legacy',
    owner: 'legacy',
    startedAt: 1,
    endedAt: 2,
    requests: 3,
    promptTokens: 110,
    completionTokens: 55,
    totalTokens: 165,
    cachedTokens: 7,
    estimated: false,
    toolCalls: 0,
    directServed: false,
    steps: [
      { agent: '__proto__', kind: 'llm', model: 'm', provider: 'gemini', tier: 1, requests: 2, promptTokens: 100, completionTokens: 50, cachedTokens: 7, estimated: false },
      { agent: 'coder', kind: 'llm', model: 'm', provider: 'gemini', tier: 1, requests: 1, promptTokens: 10, completionTokens: 5, estimated: false },
    ],
  },
  {
    sessionId: 'session-proto-split',
    owner: 'legacy',
    startedAt: 3,
    endedAt: 4,
    requests: 1,
    promptTokens: 30,
    completionTokens: 20,
    totalTokens: 50,
    cachedTokens: 0,
    estimated: false,
    toolCalls: 0,
    directServed: false,
    byAgent: { ...zeroByAgent(), main: { requests: 5, tokens: 500 } },
    steps: [
      { agent: '__proto__', kind: 'llm', model: 'm', provider: 'gemini', tier: 1, requests: 1, promptTokens: 30, completionTokens: 20, estimated: false },
    ],
  },
];
fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });
fs.writeFileSync(path.join(tmp, 'data', 'agent-usage.json'), JSON.stringify(rows), 'utf-8');

await check('R3 L2: disk-loaded __proto__ steps count under main and never touch Object.prototype', async () => {
  const summary = await usage.agentUsageSummary();
  assert.strictEqual(summary.turnCount, 2, `both crafted turns must load, got ${String(summary.turnCount)}`);
  assert.strictEqual(summary.totalRequests, 4, `total requests must be 3 + 1, got ${String(summary.totalRequests)}`);
  assert.strictEqual(summary.totalTokens, 215, `total tokens must be 165 + 50, got ${String(summary.totalTokens)}`);
  // The `__proto__` step's 2 requests / 150 tokens land on main, next
  // to turn 2's persisted byAgent main bucket (5 / 500).
  assert.strictEqual(summary.byAgent.main.requests, 7, `main requests must be 2 + 5, got ${String(summary.byAgent.main.requests)}`);
  assert.strictEqual(summary.byAgent.main.tokens, 650, `main tokens must be 150 + 500, got ${String(summary.byAgent.main.tokens)}`);
  assert.strictEqual(summary.byAgent.coder.requests, 1, `coder requests must be 1, got ${String(summary.byAgent.coder.requests)}`);
  assert.strictEqual(summary.byAgent.coder.tokens, 15, `coder tokens must be 15, got ${String(summary.byAgent.coder.tokens)}`);
  // Split fallback: turn 1's `__proto__` step (100/50) + turn 2's
  // (30/20) both land on main.
  assert.strictEqual(summary.byAgentPc.main.promptTokens, 130, `main prompt tokens must be 100 + 30, got ${String(summary.byAgentPc.main.promptTokens)}`);
  assert.strictEqual(summary.byAgentPc.main.completionTokens, 70, `main completion tokens must be 50 + 20, got ${String(summary.byAgentPc.main.completionTokens)}`);
  assertPrototypeClean('disk summary');
  // Load-time normalisation: the rows the summary returns carry the
  // coerced agent name, not the raw `__proto__` string.
  const legacy = summary.turns.find((t) => t.sessionId === 'session-proto-legacy');
  const split = summary.turns.find((t) => t.sessionId === 'session-proto-split');
  assert.ok(legacy && split, 'both turns must be returned');
  assert.strictEqual(legacy.steps[0]?.agent, 'main', `loaded __proto__ step must normalise to main, got ${legacy.steps[0]?.agent}`);
  assert.strictEqual(split.steps[0]?.agent, 'main', `loaded __proto__ step must normalise to main, got ${split.steps[0]?.agent}`);
});

await check('R3 L2: live totals with a __proto__ step count under main and never touch Object.prototype', () => {
  const turn = usage.newTurnUsage('session-live');
  usage.addLlmStep(turn, {
    kind: 'llm',
    agent: '__proto__' as unknown as AgentName,
    model: 'm',
    provider: 'gemini',
    tier: 1,
    promptTokens: 40,
    completionTokens: 10,
    cachedTokens: 3,
    estimated: false,
  });
  usage.addLlmStep(turn, {
    kind: 'llm',
    agent: 'coder',
    model: 'm',
    provider: 'gemini',
    tier: 1,
    promptTokens: 5,
    completionTokens: 5,
    estimated: false,
  });
  const totals = usage.usageTotals(turn);
  assert.strictEqual(totals.byAgent.main.requests, 1, `main requests must be 1, got ${String(totals.byAgent.main.requests)}`);
  assert.strictEqual(totals.byAgent.main.tokens, 50, `main tokens must be 50, got ${String(totals.byAgent.main.tokens)}`);
  assert.strictEqual(totals.byAgent.coder.tokens, 10, `coder tokens must be 10, got ${String(totals.byAgent.coder.tokens)}`);
  assert.strictEqual(totals.byAgentCached?.main, 3, `main cached tokens must be 3, got ${String(totals.byAgentCached?.main)}`);
  assertPrototypeClean('live totals');
  // byAgentPromptCompletion's step-fallback loop (totals built before
  // byAgentPc existed): same allow-list, same 'main' bucket.
  const split = usage.byAgentPromptCompletion({ ...totals, byAgentPc: undefined });
  assert.strictEqual(split.main.promptTokens, 40, `split main prompt tokens must be 40, got ${String(split.main.promptTokens)}`);
  assert.strictEqual(split.main.completionTokens, 10, `split main completion tokens must be 10, got ${String(split.main.completionTokens)}`);
  assert.strictEqual(split.coder.promptTokens, 5, `split coder prompt tokens must be 5, got ${String(split.coder.promptTokens)}`);
  assertPrototypeClean('prompt/completion split');
});

console.log(`\nr3-usage-proto: ${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length > 0) {
  for (const f of failures) console.log(`  FAILED: ${f}`);
  process.exitCode = 1;
}
fs.rmSync(tmp, { recursive: true, force: true });
