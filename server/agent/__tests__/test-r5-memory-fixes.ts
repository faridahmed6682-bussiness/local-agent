// Round 5 memory slice — regression tests for L1 (a non-array top-level
// agent-usage.json is silently destroyed on the next persist, with no
// .corrupt backup) and L2 (normalisePersistedRow validates no values:
// a non-string/empty owner hides rows from every owner, a numeric
// sessionId crashes the Dashboard Usage render, negative counts pass
// through).
//
// Run: npx tsx server/agent/__tests__/test-r5-memory-fixes.ts
// Exit 0 on pass, non-zero on failure.
//
// Temp cwd, no live keys, no real data/ touched.
//
// L1 negative control: on the old code the non-array file loads as 0
// turns and the next persistTurnUsage overwrites it with a fresh
// 1-turn array — the original object is gone and no .corrupt-* file
// exists. (The corrupt-JSON branch already preserved its file.)
// L2 negative control: on the old code the legacy-filtered summary
// returns turnCount 2 with totalRequests -4 (the three bad-owner rows,
// 1,110 requests between them, match NO caller key), the numeric
// sessionId row keeps `typeof sessionId === 'number'`, and the
// Dashboard's exact render expression
// `(t.sessionId ?? '').slice(0, 20)` throws TypeError.

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r5-memory-fixes-'));
process.chdir(tmp);
fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });

// L2 rows, written BEFORE the import (the loader caches on first use):
//  A — valid control (legacy owner, string sessionId).
//  B — owner: 123 (non-string) — invisible to every owner on old code.
//  C — owner: '' (empty) — invisible to every owner on old code.
//  D — owner: {x: 1} (non-string) + numeric sessionId 12345 — the
//      Dashboard render crash shape (this row IS returned to legacy).
//  E — legacy owner with negative counts everywhere (row, aggregates,
//      and step) — the totals must clamp to 0, not sum to -4.
const rows = [
  {
    sessionId: 's-ok',
    owner: 'legacy',
    startedAt: 1,
    endedAt: 2,
    requests: 10,
    promptTokens: 100,
    completionTokens: 50,
    totalTokens: 150,
    cachedTokens: 4,
    estimated: false,
    toolCalls: 2,
    directServed: false,
    steps: [
      { agent: 'coder', kind: 'llm', model: 'm', provider: 'gemini', tier: 1, requests: 2, promptTokens: 100, completionTokens: 50, estimated: false },
    ],
  },
  {
    sessionId: 's-num-owner',
    owner: 123,
    startedAt: 3,
    endedAt: 4,
    requests: 100,
    promptTokens: 1000,
    completionTokens: 100,
    totalTokens: 1100,
    estimated: false,
    toolCalls: 0,
    directServed: false,
    steps: [
      { agent: 'main', kind: 'llm', model: 'm', provider: 'gemini', tier: 1, requests: 3, promptTokens: 1000, completionTokens: 100, estimated: false },
    ],
  },
  {
    sessionId: 's-empty-owner',
    owner: '',
    startedAt: 5,
    endedAt: 6,
    requests: 1000,
    promptTokens: 10,
    completionTokens: 0,
    totalTokens: 10,
    estimated: false,
    toolCalls: 0,
    directServed: false,
    steps: [
      { agent: 'planner', kind: 'llm', model: 'm', provider: 'gemini', tier: 1, requests: 1, promptTokens: 10, completionTokens: 0, estimated: false },
    ],
  },
  {
    sessionId: 12345,
    owner: { x: 1 },
    startedAt: 7,
    endedAt: 8,
    requests: 5,
    promptTokens: 5,
    completionTokens: 5,
    totalTokens: 10,
    estimated: false,
    toolCalls: 0,
    directServed: false,
    steps: [
      { agent: 'reviewer', kind: 'llm', model: 'm', provider: 'gemini', tier: 1, requests: 1, promptTokens: 5, completionTokens: 5, estimated: false },
    ],
  },
  {
    sessionId: 's-neg',
    owner: 'legacy',
    startedAt: 9,
    endedAt: 10,
    requests: -5,
    promptTokens: -5,
    completionTokens: -5,
    totalTokens: -5,
    cachedTokens: -3,
    estimated: false,
    toolCalls: -2,
    directServed: false,
    byAgent: { main: { requests: -1, tokens: -2 } },
    byAgentPc: { main: { promptTokens: -4, completionTokens: -6 } },
    steps: [
      { agent: 'main', kind: 'llm', model: 'm', provider: 'gemini', tier: 1, requests: -2, promptTokens: -3, completionTokens: -4, estimated: false },
    ],
  },
];
fs.writeFileSync(path.join(tmp, 'data', 'agent-usage.json'), JSON.stringify(rows), 'utf-8');

const usage = await import('../usage.ts');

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

await check('R5 L2: non-string/empty owners are visible to legacy and totals stay non-negative', async () => {
  const summary = await usage.agentUsageSummary('legacy');
  assert.strictEqual(summary.turnCount, 5, `all five crafted turns must be visible to legacy, got ${String(summary.turnCount)}`);
  assert.strictEqual(summary.totalRequests, 1115, `total requests must be 10 + 100 + 1000 + 5 + 0, got ${String(summary.totalRequests)}`);
  assert.strictEqual(summary.totalTokens, 1270, `total tokens must be 150 + 1100 + 10 + 10 + 0, got ${String(summary.totalTokens)}`);
  assert.strictEqual(summary.totalCachedTokens, 4, `total cached tokens must be 4 (row A only; row E clamps to 0), got ${String(summary.totalCachedTokens)}`);
  // Step-fallback aggregates: B/C/D carry no byAgent, so their steps
  // sum in (B main 3/1100, C planner 1/10, D reviewer 1/10); E carries
  // a byAgent, so its (clamped to 0) aggregates are read instead.
  assert.strictEqual(summary.byAgent.main.requests, 3, `main requests must be 3 (row B), got ${String(summary.byAgent.main.requests)}`);
  assert.strictEqual(summary.byAgent.main.tokens, 1100, `main tokens must be 1100 (row B), got ${String(summary.byAgent.main.tokens)}`);
  assert.strictEqual(summary.byAgent.coder.requests, 2, `coder requests must be 2 (row A), got ${String(summary.byAgent.coder.requests)}`);
  assert.strictEqual(summary.byAgent.planner.requests, 1, `planner requests must be 1 (row C), got ${String(summary.byAgent.planner.requests)}`);
  assert.strictEqual(summary.byAgent.reviewer.requests, 1, `reviewer requests must be 1 (row D), got ${String(summary.byAgent.reviewer.requests)}`);
  assert.strictEqual(summary.byAgentPc.main.promptTokens, 1000, `main prompt tokens must be 1000 (row B), got ${String(summary.byAgentPc.main.promptTokens)}`);
});

await check('R5 L2: repaired rows carry string owner/sessionId and clamped counts', async () => {
  const summary = await usage.agentUsageSummary('legacy');
  for (const t of summary.turns) {
    assert.strictEqual(typeof t.owner, 'string', `owner must be a string, got ${typeof t.owner}`);
    assert.strictEqual(typeof t.sessionId, 'string', `sessionId must be a string, got ${typeof t.sessionId}`);
    // The Dashboard's exact render expression (Dashboard.tsx:774)
    // must not throw for any returned row. The cast keeps the runtime
    // value intact (a numeric sessionId would still throw here, as
    // on the old code) while letting the type checker see the
    // possibly-null side of the `??`.
    const rendered = ((t.sessionId as unknown as string | null | undefined) ?? '').slice(0, 20);
    assert.strictEqual(typeof rendered, 'string', 'the Dashboard sessionId render must yield a string');
  }
  const rowB = summary.turns.find((t) => t.sessionId === 's-num-owner');
  assert.ok(rowB, 'row B must be returned');
  assert.strictEqual(rowB.owner, 'legacy', `row B owner 123 must coerce to 'legacy', got ${String(rowB.owner)}`);
  const rowC = summary.turns.find((t) => t.sessionId === 's-empty-owner');
  assert.ok(rowC, 'row C must be returned');
  assert.strictEqual(rowC.owner, 'legacy', `row C owner '' must coerce to 'legacy', got ${String(rowC.owner)}`);
  const rowD = summary.turns.find((t) => t.sessionId === '12345');
  assert.ok(rowD, 'row D must be returned with its numeric sessionId stringified to "12345"');
  assert.strictEqual(rowD.owner, 'legacy', `row D owner {x:1} must coerce to 'legacy', got ${String(rowD.owner)}`);
  const rowE = summary.turns.find((t) => t.sessionId === 's-neg');
  assert.ok(rowE, 'row E must be returned');
  assert.strictEqual(rowE.requests, 0, `row E requests -5 must clamp to 0, got ${String(rowE.requests)}`);
  assert.strictEqual(rowE.totalTokens, 0, `row E totalTokens -5 must clamp to 0, got ${String(rowE.totalTokens)}`);
  assert.strictEqual(rowE.toolCalls, 0, `row E toolCalls -2 must clamp to 0, got ${String(rowE.toolCalls)}`);
  assert.strictEqual(rowE.cachedTokens, 0, `row E cachedTokens -3 must clamp to 0, got ${String(rowE.cachedTokens)}`);
  assert.strictEqual(rowE.byAgent?.main.requests, 0, `row E byAgent.main.requests -1 must clamp to 0, got ${String(rowE.byAgent?.main.requests)}`);
  assert.strictEqual(rowE.byAgentPc?.main.promptTokens, 0, `row E byAgentPc.main.promptTokens -4 must clamp to 0, got ${String(rowE.byAgentPc?.main.promptTokens)}`);
  assert.strictEqual(rowE.steps[0].requests, 0, `row E step requests -2 must clamp to 0, got ${String(rowE.steps[0].requests)}`);
  // Unfiltered view agrees (nothing is hidden anywhere).
  const unfiltered = await usage.agentUsageSummary();
  assert.strictEqual(unfiltered.turnCount, 5, `unfiltered summary must also see 5 turns, got ${String(unfiltered.turnCount)}`);
});

await check('R5 L1: a non-array agent-usage.json is preserved as .corrupt-* and survives the next persist', async () => {
  // Drop the L2 ledger from the loader so the next summary re-reads
  // the file from disk (nothing is enqueued — L2 only read).
  await usage.flushPersistedUsage();
  usage.resetPersistedUsageForTests();
  const original = '{"not":"an array"}';
  fs.writeFileSync(path.join(tmp, 'data', 'agent-usage.json'), original, 'utf-8');
  const summary = await usage.agentUsageSummary();
  assert.strictEqual(summary.turnCount, 0, `non-array file must load as 0 turns, got ${String(summary.turnCount)}`);
  const dataFiles = fs.readdirSync(path.join(tmp, 'data'));
  const backups = dataFiles.filter((f) => f.startsWith('agent-usage.json.corrupt-'));
  assert.strictEqual(backups.length, 1, `exactly one .corrupt-* backup must exist, got ${JSON.stringify(backups)}`);
  const backupPath = path.join(tmp, 'data', backups[0]);
  assert.strictEqual(fs.readFileSync(backupPath, 'utf-8'), original, 'the backup must hold the original non-array content');
  // The next persist must NOT destroy the backup: it writes a fresh
  // array to agent-usage.json and leaves the backup alone.
  const totals = usage.usageTotals(usage.newTurnUsage('session-r5-l1'));
  await usage.persistTurnUsage('session-r5-l1', totals);
  await usage.flushPersistedUsage();
  assert.ok(fs.existsSync(backupPath), 'the .corrupt-* backup must still exist after the next persist');
  assert.strictEqual(fs.readFileSync(backupPath, 'utf-8'), original, 'the backup content must be unchanged after the persist');
  const after = JSON.parse(fs.readFileSync(path.join(tmp, 'data', 'agent-usage.json'), 'utf-8')) as unknown;
  assert.ok(Array.isArray(after), 'agent-usage.json must be a fresh array after the persist');
  assert.strictEqual(after.length, 1, `agent-usage.json must hold the 1 new turn, got ${String(after.length)}`);
});

console.log(`\nr5-memory-fixes: ${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length > 0) {
  for (const f of failures) console.log(`  FAILED: ${f}`);
  process.exitCode = 1;
}
fs.rmSync(tmp, { recursive: true, force: true });
