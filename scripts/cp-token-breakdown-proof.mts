// Slice 1 (MEASURE FIRST) proof — stubs ONLY, no real API keys, no network.
// Run: npx tsx scripts/cp-token-breakdown-proof.mts
// Proves:
//  1. usageTotals sums provider-reported cached tokens per step and per
//     agent (byAgentCached), on top of the existing in/out split.
//  2. buildTokenBreakdown returns the per-build split by step
//     (planner/coder/parallel-coder/reviewer/tester/verify) with input vs
//     output vs cached — tester and verify are explicit zero rows, never
//     omitted or faked.
//  3. The breakdown formats as one observable `[build-tokens]` log line
//     carrying the session id and the real numbers.
//  4. parseSseUsageChunk captures cached tokens from both provider
//     shapes (OpenAI prompt_tokens_details.cached_tokens, Gemini
//     usageMetadata.cachedContentTokenCount) and reports none when the
//     provider reports none.
//  5. A finished turn's cached tokens survive the stored per-build record
//     (data/agent-usage.json row + steps) and agentUsageSummary's total.
import assert from 'node:assert';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

// --- Temp workspace (persisted usage lands under <tmp>/data) ---------------
const tmp = await mkdtemp(path.join(tmpdir(), 'cp-measure-proof-'));
process.chdir(tmp);

const { newTurnUsage, addLlmStep, usageTotals, recordTurnUsage, flushPersistedUsage, agentUsageSummary } =
  await import('../server/agent/usage.ts');
const { buildTokenBreakdown, formatBuildTokenBreakdown, logBuildTokenBreakdown } =
  await import('../server/agent/buildTokenBreakdown.ts');
const { parseSseUsageChunk } = await import('../server/router/index.ts');

// --- 1. Stubbed turn: one build's steps, with provider-reported cached ---
const turn = newTurnUsage('session-cp-1');
addLlmStep(turn, { kind: 'plan', agent: 'planner', model: 'gemini-3.5-flash-lite', tier: 1, promptTokens: 1200, completionTokens: 300, cachedTokens: 900, estimated: false, note: 'OmO planner (cheap chain)' });
addLlmStep(turn, { kind: 'llm', agent: 'coder', model: 'gemini-3.5-flash-lite', tier: 1, promptTokens: 8000, completionTokens: 2500, cachedTokens: 6000, estimated: false, note: 'direct Gemini loop (aggregate)' });
addLlmStep(turn, { kind: 'llm', agent: 'parallel-coder', model: 'gemini-4-hydrogen', tier: 2, promptTokens: 4000, completionTokens: 5000, cachedTokens: 0, estimated: false, note: 'parallel coder 1/2' });
addLlmStep(turn, { kind: 'review', agent: 'reviewer', model: 'gemini-3.5-flash-lite', tier: 1, promptTokens: 2000, completionTokens: 150, cachedTokens: 1800, estimated: false, note: 'reviewer pass' });
// Tester: no step at all — it makes zero model calls by construction.
const totals = usageTotals(turn);
assert.equal(totals.promptTokens, 15200, 'prompt total');
assert.equal(totals.completionTokens, 7950, 'completion total');
assert.equal(totals.cachedTokens, 8700, 'cached total = 900 + 6000 + 0 + 1800');
assert.equal(totals.byAgentCached?.planner, 900, 'planner cached');
assert.equal(totals.byAgentCached?.coder, 6000, 'coder cached');
assert.equal(totals.byAgentCached?.['parallel-coder'], 0, 'parallel-coder cached 0');
assert.equal(totals.byAgentCached?.reviewer, 1800, 'reviewer cached');
assert.equal(totals.byAgentCached?.tester, 0, 'tester cached 0');

// --- 2. Breakdown by step --------------------------------------------------
const b = buildTokenBreakdown(totals);
assert.equal(b.byAgent.planner.promptTokens, 1200, 'planner in');
assert.equal(b.byAgent.planner.completionTokens, 300, 'planner out');
assert.equal(b.byAgent.planner.cachedTokens, 900, 'planner cached');
assert.equal(b.byAgent.coder.cachedTokens, 6000, 'coder cached');
assert.equal(b.byAgent.reviewer.cachedTokens, 1800, 'reviewer cached');
assert.deepEqual(
  [b.byAgent.tester.promptTokens, b.byAgent.tester.completionTokens, b.byAgent.tester.cachedTokens, b.byAgent.tester.requests],
  [0, 0, 0, 0],
  'tester is an explicit zero row, never faked',
);
assert.deepEqual(
  [b.verify.promptTokens, b.verify.completionTokens, b.verify.cachedTokens],
  [0, 0, 0],
  'verify (deterministic) is an explicit zero row',
);
assert.match(b.verify.note, /deterministic/, 'verify row says why it is zero');
assert.equal(b.totals.cachedTokens, 8700, 'breakdown cached total');
assert.equal(b.totals.totalTokens, 23150, 'breakdown grand total');
assert.equal(b.estimated, false, 'stubbed provider-reported turn is not estimated');

// --- 3. One observable log line --------------------------------------------
const line = formatBuildTokenBreakdown('session-cp-1', b);
assert.match(line, /^\[build-tokens\] session=session-cp-1 /, 'line starts with tag + session');
assert.match(line, /planner in=1200 out=300 cached=900 \(1 req\)/, 'planner row in the line');
assert.match(line, /coder in=8000 out=2500 cached=6000 \(1 req\)/, 'coder row in the line');
assert.match(line, /reviewer in=2000 out=150 cached=1800 \(1 req\)/, 'reviewer row in the line');
assert.match(line, /tester in=0 out=0 cached=0 \(0 req\)/, 'tester zero row in the line');
assert.match(line, /verify in=0 out=0 cached=0 \(0 req, deterministic\)/, 'verify zero row in the line');
assert.match(line, /total in=15200 out=7950 cached=8700 total=23150/, 'totals in the line');
// logBuildTokenBreakdown itself must never throw (it guards internally).
logBuildTokenBreakdown('session-cp-1', totals);

// --- 4. Cached capture from both provider SSE shapes ------------------------
const openAiChunk = parseSseUsageChunk({
  usage: { prompt_tokens: 5000, completion_tokens: 400, prompt_tokens_details: { cached_tokens: 4200 } },
});
assert.equal(openAiChunk?.cachedTokens, 4200, 'OpenAI cached_tokens captured');
assert.equal(openAiChunk?.promptTokens, 5000, 'OpenAI prompt tokens kept');
const geminiChunk = parseSseUsageChunk({
  usageMetadata: { promptTokenCount: 9000, candidatesTokenCount: 700, cachedContentTokenCount: 8100 },
});
assert.equal(geminiChunk?.cachedTokens, 8100, 'Gemini cachedContentTokenCount captured');
const noCacheChunk = parseSseUsageChunk({ usage: { prompt_tokens: 100, completion_tokens: 10 } });
assert.equal(noCacheChunk?.cachedTokens, undefined, 'no cached number reported -> absent, never invented');
assert.equal(parseSseUsageChunk({ usage: { prompt_tokens: 100 } })?.promptTokens, 100, 'plain chunk still parses');

// --- 5. Stored per-build record round-trips cached tokens -------------------
recordTurnUsage('session-cp-1', totals, turn.startedAt);
await flushPersistedUsage();
const raw = await readFile(path.join(tmp, 'data', 'agent-usage.json'), 'utf-8');
const rows = JSON.parse(raw) as Array<Record<string, unknown>>;
assert.equal(rows.length, 1, 'one persisted turn');
assert.equal(rows[0]?.cachedTokens, 8700, 'persisted row cached total');
const steps = rows[0]?.steps as Array<Record<string, unknown>>;
assert.equal(steps.find((s) => s.agent === 'planner')?.cachedTokens, 900, 'persisted planner step cached');
assert.equal(steps.find((s) => s.agent === 'coder')?.cachedTokens, 6000, 'persisted coder step cached');
const summary = await agentUsageSummary();
assert.equal(summary.totalCachedTokens, 8700, 'summary cached total');
assert.equal(summary.totalTokens, 23150, 'summary token total');

console.log('cp-token-breakdown-proof: all checks passed (5 groups, stubbed usage only — no live API call was made; live cached counts come from provider usageMetadata when a real build runs).');
