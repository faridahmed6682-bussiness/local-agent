/**
 * Show details: per-file parallel-coder progress (AI Studio prompt
 * "google-ai-studio-prompt-show-details-parallel-coder-files.md").
 *
 * Covers the per-file step updates emitted on each coder's SAME stable
 * step id (`parallel_coder_<i>_<startedAt>`): launch (all pending, with
 * the per-file contract from the plan) → file 1 writing → file 1 done
 * (line count) → file 2 writing → file 2 failed (with error) →
 * completion (`wrote 1/2 file(s)` + `Engine: … · Assigned key: …`,
 * naming the failed file); a missing file stays `pending` and is
 * reported, never shown as done; the retry reuses the same step id and
 * re-emits `writing` → `done` for the retried files.
 *
 * The per-file list travels in the step's `detail` field (the SSE layer
 * maps it onto the client's `details` — see the UI test) and the running
 * summary in `output`. Labels never carry file names or statuses.
 *
 * Repo style: standalone `npx tsx server/agent/__tests__/test-show-details-parallel-coder-files.ts`,
 * node:assert. Run from the repo root.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Env is read at call time by some imported modules — set inert test values
// before the imports (same pattern as test-parallel-coder-failure.ts).
process.env.SERVER_AUTH_TOKEN = 'test-token';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.NODE_ENV = 'test';

const { runParallelCoders } = await import('../parallelBuild.js');

type Step = { id: string; label: string; detail?: string; output?: string; status: string };

const PARTS = [
  { title: 'Nav + Hero', files: ['src/components/Navbar.tsx', 'src/components/Hero.tsx'] },
  { title: 'Menu + About', files: ['src/components/Menu.tsx', 'src/components/About.tsx'] },
];
// 5 lines each (the done line asserts the exact count).
const NAV = "import React from 'react';\n\nexport default function Navbar() {\n  return <nav>Cha-Bari</nav>;\n}";
const HERO = "import React from 'react';\n\nexport default function Hero() {\n  return <section>Welcome</section>;\n}";
const MENU = "export default function Menu() { return <section>Menu</section>; }";
const ABOUT = "export default function About() { return <section>About</section>; }";
const bodyFor = (f: string): string =>
  f.includes('Navbar') ? NAV : f.includes('Hero') ? HERO : f.includes('Menu') ? MENU : ABOUT;
const strictFor = (files: string[]): string =>
  files.map((f) => `--- FILE: ${f} ---\n${bodyFor(f)}\n--- END FILE ---`).join('\n');

const PLAN_TEXT = [
  'FILE OPERATIONS:',
  'src/components/Navbar.tsx — dark nav, Bengali links.',
  'src/components/Hero.tsx — dark hero, Bengali copy.',
  'src/components/Menu.tsx — tea menu cards.',
  'src/components/About.tsx — about the shop.',
  'PARTS:',
  '1. Nav + Hero — src/components/Navbar.tsx, src/components/Hero.tsx.',
  '2. Menu + About — src/components/Menu.tsx, src/components/About.tsx.',
].join('\n');

const fakeKey = (id: string, provider: 'gemini' | 'groq' | 'openrouter'): { id: string; provider: 'gemini' | 'groq' | 'openrouter'; name: string; key: string; source: 'env'; cooldownUntil: number; uses: number } => (
  { id, provider, name: id, key: `fake-${id}`, source: 'env', cooldownUntil: 0, uses: 0 }
);

let checks = 0;
function check(name: string, fn: () => void): void {
  fn();
  checks++;
  console.log(`ok - ${name}`);
}

async function runScenario(name: string, script: (partIndex: number, callNo: number) => string, opts: { sessionId: string; coderEngine?: 'chat' | 'antigravity'; setup?: () => void } = { sessionId: 'show-details-x' }): Promise<{ steps: Step[]; result: Awaited<ReturnType<typeof runParallelCoders>> }> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'show-details-parallel-coder-'));
  process.chdir(tmpDir);
  opts.setup?.();
  const sessionId = opts.sessionId;
  const steps: Step[] = [];
  const callCounts = [0, 0];
  const coderFn = async (o: { system: string; user: string; chain: string[]; pinKeyId?: string; maxTokens: number; timeoutMs: number }): Promise<{ text: string; model: string }> => {
    const partIndex = o.user.includes('Nav + Hero') ? 0 : 1;
    const callNo = ++callCounts[partIndex];
    return { text: script(partIndex, callNo), model: 'test-coding-model' };
  };
  const result = await runParallelCoders({
    task: 'Build a small complete landing page for a tea shop in Rangpur',
    architecture: 'Cha-Bari Rangpur, mobile-first 360px',
    planText: PLAN_TEXT,
    parts: PARTS,
    keys: [fakeKey('test-key-1', 'gemini'), fakeKey('test-key-2', 'groq')],
    spareKeys: [fakeKey('spare-key-1', 'groq'), fakeKey('spare-key-2', 'openrouter')],
    sessionId,
    execCtx: {
      sessionId,
      onAgentStep: (step: Step) => { steps.push({ ...step }); },
    },
    coderFn,
    ...(opts.coderEngine ? { coderEngine: opts.coderEngine } : {}),
  });
  checks++;
  console.log(`ok - ${name}`);
  return { steps, result };
}

/** Steps for one coder, in emission order. */
const stepsForCoder = (steps: Step[], i: number): Step[] =>
  steps.filter((s) => s.id.startsWith(`parallel_coder_${String(i)}_`));
/** The per-file detail lines of a step (one line per file). */
const detailLines = (s: Step): string[] => (s.detail ?? '').split('\n');
const lineFor = (s: Step, file: string): string | undefined =>
  detailLines(s).find((l) => l.startsWith(`${file} —`));

// --- A. Spec sequence: writing → done (lines) → writing → failed (error) ---
{
  const { steps, result } = await runScenario(
    'A: file 1 writing → done (5 lines) → file 2 writing → failed (exists-refusal) → wrote 1/2',
    (partIndex) => strictFor(PARTS[partIndex].files),
    {
      sessionId: 'show-details-a',
      // Hero already exists on disk, so its whole-file write is refused
      // (H43 exists-refusal) while Navbar's write lands.
      setup: () => {
        fs.mkdirSync('projects/show-details-a/src/components', { recursive: true });
        fs.writeFileSync('projects/show-details-a/src/components/Hero.tsx', '// old hero\n');
      },
    },
  );
  const coder0 = stepsForCoder(steps, 0);
  // One stable step id for the whole coder, never a fresh id per update.
  assert.strictEqual(new Set(coder0.map((s) => s.id)).size, 1);
  assert.match(coder0[0].id, /^parallel_coder_0_\d+$/);
  // Launch: all pending, with the per-file contract from the plan.
  const launch = coder0[0];
  assert.strictEqual(launch.label, 'Parallel coder 1/2 — Nav + Hero');
  assert.strictEqual(launch.status, 'running');
  assert.strictEqual(lineFor(launch, 'src/components/Navbar.tsx'), 'src/components/Navbar.tsx — pending — dark nav, Bengali links');
  assert.strictEqual(lineFor(launch, 'src/components/Hero.tsx'), 'src/components/Hero.tsx — pending — dark hero, Bengali copy');
  assert.strictEqual(launch.output, '0/2 files done');
  // Ordered per-file transitions: writing → done → writing → failed.
  const writingNav = coder0.findIndex((s) => lineFor(s, 'src/components/Navbar.tsx')?.includes('writing'));
  const doneNav = coder0.findIndex((s) => lineFor(s, 'src/components/Navbar.tsx')?.includes('done (5 lines)'));
  const writingHero = coder0.findIndex((s) => lineFor(s, 'src/components/Hero.tsx')?.includes('writing'));
  const failedHero = coder0.findIndex((s) => lineFor(s, 'src/components/Hero.tsx')?.includes('failed:'));
  assert.ok(writingNav > 0 && doneNav > writingNav && writingHero > doneNav && failedHero > writingHero,
    `expected writing→done→writing→failed in order, got ${JSON.stringify(coder0.map((s) => s.detail))}`);
  // The writing step names the file being written in the running summary.
  assert.ok(coder0[writingNav].output?.includes('writing src/components/Navbar.tsx'), `writing summary must name Navbar, got: ${coder0[writingNav].output}`);
  assert.ok(coder0[writingNav].output?.startsWith('0/2 files done'), `writing summary must count 0/2 done, got: ${coder0[writingNav].output}`);
  assert.ok(coder0[doneNav].output?.startsWith('1/2 files done'), `done summary must count 1/2 done, got: ${coder0[doneNav].output}`);
  // The failed line carries the error (the exists-refusal), with the contract.
  const failedLine = lineFor(coder0[failedHero], 'src/components/Hero.tsx') ?? '';
  assert.ok(failedLine.includes('already exists'), `failed line must carry the write error, got: ${failedLine}`);
  assert.ok(failedLine.endsWith('— dark hero, Bengali copy'), `failed line must keep the contract, got: ${failedLine}`);
  assert.ok(coder0[failedHero].output?.includes('1 failed'), `failed summary must count the failure, got: ${coder0[failedHero].output}`);
  // Completion: wrote 1/2, engine/key line kept, failed file named.
  const completion = coder0[coder0.length - 1];
  assert.strictEqual(completion.status, 'done');
  assert.strictEqual(completion.label, 'Parallel coder 1/2 wrote 1/2 file(s)');
  assert.ok(completion.output?.includes('wrote 1/2 file(s)'), `completion must report wrote 1/2, got: ${completion.output}`);
  assert.ok(completion.output?.includes('Engine: chat · Assigned key: gemini/test-key-1'), `completion must carry the engine/key line, got: ${completion.output}`);
  assert.ok(completion.output?.includes('Failed: src/components/Hero.tsx'), `completion must name the failed file, got: ${completion.output}`);
  assert.ok(!completion.output?.includes('Missing'), `nothing is missing here, got: ${completion.output}`);
  // Labels never carry file names or per-file statuses (labels-only rule).
  for (const s of coder0) {
    assert.ok(!s.label.includes('.tsx'), `label must not name files, got: ${s.label}`);
    assert.ok(!/pending|writing/.test(s.label), `label must not carry per-file status, got: ${s.label}`);
  }
  // Result agrees: Navbar written, Hero failed, part done, no retry.
  assert.strictEqual(result.parts[0].status, 'done');
  assert.strictEqual(result.parts[0].retried, undefined);
  assert.ok(result.writtenFiles.some((f) => f.endsWith('src/components/Navbar.tsx')));
  assert.ok(result.failedFiles.includes('src/components/Hero.tsx'));
  assert.strictEqual(fs.readFileSync('projects/show-details-a/src/components/Navbar.tsx', 'utf-8'), NAV);
}

// --- B. Missing file: never produced stays pending, reported, never done ---
{
  const { steps, result } = await runScenario(
    'B: missing file stays pending and is reported, never shown as done',
    (partIndex) => (partIndex === 0 ? strictFor(['src/components/Navbar.tsx']) : strictFor(PARTS[1].files)),
    { sessionId: 'show-details-b' },
  );
  const coder0 = stepsForCoder(steps, 0);
  assert.strictEqual(new Set(coder0.map((s) => s.id)).size, 1);
  const completion = coder0[coder0.length - 1];
  assert.strictEqual(completion.label, 'Parallel coder 1/2 wrote 1/2 file(s)');
  assert.strictEqual(lineFor(completion, 'src/components/Navbar.tsx'), 'src/components/Navbar.tsx — done (5 lines) — dark nav, Bengali links');
  assert.strictEqual(lineFor(completion, 'src/components/Hero.tsx'), 'src/components/Hero.tsx — pending — dark hero, Bengali copy');
  assert.ok(completion.output?.includes('wrote 1/2 file(s)'), `completion must report wrote 1/2, got: ${completion.output}`);
  assert.ok(completion.output?.includes('Missing (not produced by the coder): src/components/Hero.tsx'), `completion must name the missing file, got: ${completion.output}`);
  assert.ok(!completion.output?.includes('Failed:'), `no file failed here, got: ${completion.output}`);
  // No step ever showed the missing file as done.
  for (const s of coder0) {
    assert.ok(!(lineFor(s, 'src/components/Hero.tsx')?.includes('done')), `missing file must never read done, got: ${lineFor(s, 'src/components/Hero.tsx')}`);
  }
  assert.ok(result.failedFiles.includes('src/components/Hero.tsx'));
  assert.strictEqual(result.parts[0].status, 'done');
  assert.strictEqual(result.parts[0].retried, undefined);
}

// --- C. Retry reuses the same step id and re-emits writing → done --------
{
  const { steps, result } = await runScenario(
    'C: retry reuses the same step id — writing again, then done, after retry',
    (partIndex, callNo) => (callNo === 1 ? '' : strictFor(PARTS[partIndex].files)),
    { sessionId: 'show-details-c' },
  );
  const coder0 = stepsForCoder(steps, 0);
  assert.strictEqual(new Set(coder0.map((s) => s.id)).size, 1, 'retry must never spawn a second step for the same coder');
  const retryingIdx = coder0.findIndex((s) => s.label.includes('retrying'));
  assert.ok(retryingIdx > 0, 'a retrying step must be emitted');
  // The retry pass shows writing again on the SAME step, then done.
  const writingAfterRetry = coder0.findIndex((s, idx) => idx > retryingIdx && lineFor(s, 'src/components/Navbar.tsx')?.includes('writing'));
  const doneAfterRetry = coder0.findIndex((s, idx) => idx > retryingIdx && lineFor(s, 'src/components/Navbar.tsx')?.includes('done (5 lines)'));
  assert.ok(writingAfterRetry > retryingIdx && doneAfterRetry > writingAfterRetry, 'retry must re-emit writing → done on the same step');
  const completion = coder0[coder0.length - 1];
  assert.strictEqual(completion.label, 'Parallel coder 1/2 wrote 2/2 file(s) after retry');
  assert.ok(completion.output?.includes('wrote 2/2 file(s) after retry'), `completion must report wrote 2/2 after retry, got: ${completion.output}`);
  assert.ok(completion.output?.includes('Engine: chat · Assigned key: gemini/test-key-1'), `completion must carry the engine/key line, got: ${completion.output}`);
  assert.ok(!completion.output?.includes('Missing'), `nothing is missing after the retry, got: ${completion.output}`);
  assert.strictEqual(result.parts[0].status, 'done');
  assert.strictEqual(result.parts[0].retried, true);
  assert.strictEqual(result.writtenFiles.length, 4);
}

// --- D. Engine line follows the coder engine (antigravity) -----------------
{
  const { steps } = await runScenario(
    'D: antigravity engine is named on the completion line',
    (partIndex) => strictFor(PARTS[partIndex].files),
    { sessionId: 'show-details-d', coderEngine: 'antigravity' },
  );
  const completion = stepsForCoder(steps, 0).at(-1);
  assert.ok(completion?.output?.includes('Engine: antigravity · Assigned key: gemini/test-key-1'), `antigravity engine line missing, got: ${completion?.output}`);
}

// --- E. Rejected coder call: files stay pending, named missing ------------
{
  const { steps, result } = await runScenario(
    'E: rejected coder call leaves files pending, then the retry writes them on the same step',
    (partIndex, callNo) => {
      if (partIndex === 0 && callNo === 1) throw new Error('coder boom');
      return strictFor(PARTS[partIndex].files);
    },
    { sessionId: 'show-details-e' },
  );
  const coder0 = stepsForCoder(steps, 0);
  assert.strictEqual(new Set(coder0.map((s) => s.id)).size, 1);
  const failedStep = coder0.find((s) => s.label.includes('failed —'));
  assert.ok(failedStep, 'a failed step must be emitted for the rejected call');
  assert.ok(failedStep.output?.startsWith('Coder call failed: coder boom'), `failed output must name the call error, got: ${failedStep.output}`);
  assert.ok(failedStep.output?.includes('Missing (not produced by the coder): src/components/Navbar.tsx, src/components/Hero.tsx'), `failed output must name both missing files, got: ${failedStep.output}`);
  assert.strictEqual(lineFor(failedStep, 'src/components/Navbar.tsx'), 'src/components/Navbar.tsx — pending — dark nav, Bengali links');
  const completion = coder0[coder0.length - 1];
  assert.strictEqual(completion.label, 'Parallel coder 1/2 wrote 2/2 file(s) after retry');
  assert.strictEqual(result.parts[0].status, 'done');
  assert.strictEqual(result.parts[0].retried, true);
}

console.log(`\n${String(checks)} checks passed — test-show-details-parallel-coder-files`);
