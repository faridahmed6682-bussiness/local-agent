// F1 — shop repair loop (2026-12-06): stop the tsconfig thrash, target
// the error-named files.
//
// Run: npx tsx server/agent/__tests__/test-shop-repair-loop.ts (exit 0 = pass)
// No live services, no real npm: fixtures are tiny session dirs; the
// model endpoint is never called.
//
// Covers:
//   A. Prompt guardrail — verifyRepairPrompt + the system prompt's VERIFY
//      AFTER EDITING line + both reviewer-pass repair payloads (OpenAI +
//      Gemini loops in apiOrchestrator.ts) all carry the config-edit guardrail.
//   B. buildRepairFileSummary (pure) — tsc / vite / in-process error
//      shapes collapse to a per-file count, most errors first, capped.
//   C. verifyProjectBuildAndTests — the brief starts with the file
//      summary, ahead of the raw output (so it survives truncation).
//   D. compile_applet identical-failure detection — 2nd identical
//      failure injects the repeat note + repeatedFailure flag; a
//      different error does not; a fix clears it.
//   E. Hard config-edit guard — tsconfig.json / package.json writes
//      refused while the last compile verdict is a type-error failure,
//      lifted by a Justification naming a config error code, never
//      fired before any compile or after a passing compile; source
//      writes stay allowed throughout.
//   F. Budget charging — executeToolWithLiveEvents counts a repeated
//      compile failure on execCtx, and repairBudgetCheck blocks when
//      repairRounds + repeats hits the cap.
//   G. Verify-path arming — a run_build/run_tests type-error failure
//      arms the same verdict + repeat tracking as compile_applet (so
//      the next repair round is guarded); a failure already armed via
//      compile_applet is a re-arm on its first verify sighting, never
//      a second charge; generic script failures arm nothing.
import assert from 'node:assert';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.NODE_ENV = 'test';
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;

const tmp = await fsp.mkdtemp(path.join(os.homedir(), 'tmp-shop-fix-repair-loop-'));
await fsp.mkdir(path.join(tmp, 'projects'), { recursive: true });
process.chdir(tmp);

const {
  executeServerTool,
  REPEATED_COMPILE_FAILURE_NOTE,
  normaliseCompileOutput,
  hashCompileOutput,
  noteCompileFailure,
  RUN_SCRIPT_TYPE_ERROR_RE,
  clearCompileFailureTracking,
  recordCompileVerdict,
  getLastCompileVerdict,
  clearCompileVerdicts,
  configEditRefusalForTypeErrors,
  COMPILE_VERDICT_TTL_MS,
} = await import('../geminiService.ts');
const {
  verifyRepairPrompt,
  REPAIR_CONFIG_GUARDRAIL,
  MAX_REPAIR_ROUNDS,
  repairBudgetCheck,
} = await import('../verifyEscalation.ts');
const { getNexusSystemInstruction } = await import('../websiteDeployer.ts');
const {
  buildRepairFileSummary,
  verifyProjectBuildAndTests,
  executeToolWithLiveEvents,
} = await import('../apiOrchestrator.ts');

const failures: string[] = [];
let total = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  total++;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (e) {
    failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
    console.log(`  FAIL: ${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
function summary(): void {
  if (failures.length) {
    console.error(`\nFAIL (${String(failures.length)}/${String(total)}):\n${failures.join('\n')}`);
    process.exit(1);
  }
  console.log(`\nPASS: ${String(total)} checks`);
}

type ToolResult = Record<string, unknown>;
async function tool(
  name: string,
  args: Record<string, unknown>,
  execCtx: Record<string, unknown>,
): Promise<ToolResult> {
  const out: unknown = await executeServerTool(name, args, () => {}, execCtx);
  if (!out || typeof out !== 'object') throw new Error(`${name} returned non-object`);
  return out as ToolResult;
}
async function makeSession(sessionId: string, files: Record<string, string>): Promise<string> {
  const dir = path.join(tmp, 'projects', sessionId);
  await fsp.mkdir(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, content, 'utf-8');
  }
  return dir;
}
async function makeSessionWithPkg(
  sessionId: string,
  pkg: Record<string, unknown>,
  files: Record<string, string> = {},
): Promise<string> {
  const dir = await makeSession(sessionId, files);
  await fsp.writeFile(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2), 'utf-8');
  return dir;
}

// ---------------------------------------------------------------- A. guardrail
console.log('A — prompt guardrail in the repair prompt + system prompt:');
await check('verifyRepairPrompt carries the config-edit guardrail', () => {
  const p = verifyRepairPrompt('src/App.tsx(1,2): error TS2339', 1, MAX_REPAIR_ROUNDS, false);
  assert.ok(p.includes(REPAIR_CONFIG_GUARDRAIL), `repair prompt must carry the guardrail: ${p}`);
  assert.ok(p.includes('Do NOT edit tsconfig.json, vite.config.ts, or package.json to silence type errors'), 'guardrail wording must name the three config files');
});
await check('verifyRepairPrompt escalated variant still carries the guardrail', () => {
  const p = verifyRepairPrompt('src/App.tsx(1,2): error TS2339', 2, MAX_REPAIR_ROUNDS, true, 2);
  assert.ok(p.includes(REPAIR_CONFIG_GUARDRAIL), `escalated repair prompt must carry the guardrail: ${p}`);
});
await check('system prompt VERIFY AFTER EDITING line carries the guardrail', () => {
  const sys = getNexusSystemInstruction();
  assert.ok(sys.includes(REPAIR_CONFIG_GUARDRAIL), 'system prompt must carry the guardrail');
  assert.ok(sys.includes('Fix every error, max 3 repair rounds, before finishing.'), 'the VERIFY line must stay intact');
});
await check('reviewer-pass repair payloads (both loops) carry the guardrail', async () => {
  // The two payloads are inline template literals inside the streaming
  // loops (not exported helpers), so assert on the source text — same
  // pattern as the other suites that read apiOrchestrator.ts.
  const src = await fsp.readFile(path.join(REPO_ROOT, 'server', 'agent', 'apiOrchestrator.ts'), 'utf-8');
  const payloads = src.split('\n').filter((l) => l.includes('[REVIEWER PASS — repair round'));
  assert.equal(payloads.length, 2, `expected exactly 2 reviewer-pass repair payloads, found ${payloads.length}`);
  for (const p of payloads) {
    assert.ok(p.includes('${REPAIR_CONFIG_GUARDRAIL}'), `reviewer payload must interpolate the guardrail: ${p.trim().slice(0, 160)}`);
  }
});

// ---------------------------------------------------------------- B. summary
console.log('B — buildRepairFileSummary:');
await check('tsc-style output collapses to per-file counts, most first', () => {
  const out = [
    "src/components/ShopContext.tsx(12,3): error TS2339: Property 'promoCode' does not exist on type '{}'.",
    "src/components/ShopContext.tsx(18,3): error TS2339: Property 'cartDiscount' does not exist on type '{}'.",
    "src/App.tsx(4,10): error TS2307: Cannot find module './missing'.",
  ].join('\n');
  assert.equal(
    buildRepairFileSummary(out),
    'Fix these files first: src/components/ShopContext.tsx (2 errors), src/App.tsx (1 error).',
  );
});
await check('in-process checker lines parse too', () => {
  const out = [
    'src/App.tsx:12 [TS2339] Property \'x\' does not exist on type \'{}\'.',
    'src/lib/util.ts:3 [TS2322] Type \'string\' is not assignable to type \'number\'.',
    'src/App.tsx:20 [TS2339] Property \'y\' does not exist on type \'{}\'.',
  ].join('\n');
  assert.equal(
    buildRepairFileSummary(out),
    'Fix these files first: src/App.tsx (2 errors), src/lib/util.ts (1 error).',
  );
});
await check('vite/esbuild lines parse too', () => {
  const out = "src/App.tsx:4:10: ERROR: Cannot find module './missing'\nsrc/App.tsx:9:3: ERROR: Property 'x' does not exist";
  assert.equal(buildRepairFileSummary(out), 'Fix these files first: src/App.tsx (2 errors).');
});
await check('no parseable errors -> empty summary', () => {
  assert.equal(buildRepairFileSummary('Build failed — something else went wrong\nno file refs here'), '');
  assert.equal(buildRepairFileSummary(''), '');
});
await check('node_modules + absolute paths are not the model\'s files', () => {
  const out = [
    'node_modules/react/index.d.ts(1,1): error TS2307: Cannot find module.',
    '/abs/path/src/App.tsx(1,1): error TS2339: Property \'x\'.',
    'src/real.ts(2,2): error TS2339: Property \'y\'.',
  ].join('\n');
  assert.equal(buildRepairFileSummary(out), 'Fix these files first: src/real.ts (1 error).');
});
await check('more than 8 files -> capped with a more-files note', () => {
  const lines = Array.from({ length: 10 }, (_, i) => `src/f${String(i)}.ts(1,1): error TS2339: Property 'x'.`);
  const s = buildRepairFileSummary(lines.join('\n'));
  assert.ok(s.startsWith('Fix these files first: '), `must start with the summary lead: ${s}`);
  assert.ok(s.includes('(+2 more files with errors — see full output)'), `must name the overflow: ${s}`);
  assert.ok(!s.includes('src/f8.ts') && !s.includes('src/f9.ts'), `must cap the list: ${s}`);
});
await check('normalise + hash are order-independent and change on content', () => {
  const a = 'src/b.ts(1,1): error TS1\nsrc/a.ts(2,2): error TS2';
  const b = 'src/a.ts(2,2): error TS2\nsrc/b.ts(1,1): error TS1';
  assert.equal(normaliseCompileOutput(a), normaliseCompileOutput(b), 'same lines in another order must normalise equal');
  assert.equal(hashCompileOutput(a), hashCompileOutput(b), 'same lines in another order must hash equal');
  assert.notEqual(hashCompileOutput(a), hashCompileOutput('src/a.ts(2,2): error TS3\nsrc/b.ts(1,1): error TS1'), 'a changed error must hash different');
});
await check('noteCompileFailure: first fail stores, 2nd identical flags, different clears', () => {
  clearCompileFailureTracking();
  const dir = path.join(tmp, 'projects', 'session_hash_unit');
  assert.equal(noteCompileFailure(dir, 'src/a.ts(1,1): error TS2339: x'), false, 'first failure is not a repeat');
  assert.equal(noteCompileFailure(dir, 'src/a.ts(1,1): error TS2339: x'), true, '2nd identical failure is a repeat');
  assert.equal(noteCompileFailure(dir, 'src/a.ts(1,1): error TS2339: x'), true, '3rd identical failure stays a repeat');
  assert.equal(noteCompileFailure(dir, 'src/b.ts(1,1): error TS2322: y'), false, 'a different failure is not a repeat');
  assert.equal(noteCompileFailure(dir, 'src/b.ts(1,1): error TS2322: y'), true, 'the new failure repeats on its 2nd sighting');
  clearCompileFailureTracking();
});

// ---------------------------------------------------------------- C. brief
console.log('C — verifyProjectBuildAndTests brief starts with the file summary:');
await check('failing build brief leads with "Fix these files first"', async () => {
  const dir = await makeSessionWithPkg('session_f1_brief', { scripts: { build: 'node ./build.mjs', test: 'node ./run-tests.mjs' } }, {
    'build.mjs': [
      "console.error(\"src/components/ShopContext.tsx(12,3): error TS2339: Property 'promoCode' does not exist on type '{}'.\");",
      "console.error(\"src/components/ShopContext.tsx(18,3): error TS2339: Property 'cartDiscount' does not exist on type '{}'.\");",
      "console.error('src/App.tsx(4,10): error TS2307: Cannot find module \\'./missing\\'.');",
      'process.exit(1);',
    ].join('\n'),
    'run-tests.mjs': "console.log('3 passed (3)');\n",
  });
  await fsp.mkdir(path.join(dir, 'node_modules'), { recursive: true });
  const r = await verifyProjectBuildAndTests(() => {}, { sessionId: 'session_f1_brief' });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.ok(
    r.brief.startsWith('Fix these files first: src/components/ShopContext.tsx (2 errors), src/App.tsx (1 error).'),
    `brief must LEAD with the file summary: ${r.brief}`,
  );
  assert.ok(r.brief.includes('Build failed (run_build)'), `brief must still name the failing build: ${r.brief}`);
});

// ---------------------------------------------------------------- D. identical failure
console.log('D — compile_applet identical-failure detection:');
const BROKEN_V1 = "export const price: number = 'free';\n";
const BROKEN_V2 = 'export const shop = {};\nexport const code = shop.promoCode;\n';
const FIXED_TS = 'export const price: number = 42;\n';
const compileSession = 'session_f1_compile';
await makeSessionWithPkg(compileSession, { name: 'shop' }, { 'src/broken.ts': BROKEN_V1 });
clearCompileFailureTracking();
clearCompileVerdicts();
const compileCtx: Record<string, unknown> = { sessionId: compileSession };
await check('1st identical compile failure is not flagged', async () => {
  const r = await tool('compile_applet', {}, compileCtx);
  assert.equal(r.success, false, JSON.stringify(r));
  assert.equal(r.repeatedFailure, undefined, `1st failure must not flag repeatedFailure: ${JSON.stringify(r)}`);
  assert.ok(String(r.message).includes('Build failed with TypeScript/import errors'), `must name the failure: ${String(r.message)}`);
  assert.ok(!String(r.message).includes(REPEATED_COMPILE_FAILURE_NOTE), '1st failure must not inject the repeat note');
});
await check('2nd identical compile failure injects the note + flag', async () => {
  const r = await tool('compile_applet', {}, compileCtx);
  assert.equal(r.success, false, JSON.stringify(r));
  assert.equal(r.repeatedFailure, true, `2nd identical failure must flag repeatedFailure: ${JSON.stringify(r)}`);
  assert.ok(String(r.message).includes(REPEATED_COMPILE_FAILURE_NOTE), `2nd failure must inject the repeat note: ${String(r.message)}`);
});
await check('a different error is not flagged as a repeat', async () => {
  await fsp.writeFile(path.join(tmp, 'projects', compileSession, 'src', 'broken.ts'), BROKEN_V2, 'utf-8');
  const r = await tool('compile_applet', {}, compileCtx);
  assert.equal(r.success, false, JSON.stringify(r));
  assert.equal(r.repeatedFailure, undefined, `changed errors must not flag repeatedFailure: ${JSON.stringify(r)}`);
  assert.ok(String(r.output).includes('TS2339'), `new failure must be the TS2339 shape: ${String(r.output)}`);
});

// ---------------------------------------------------------------- E. hard guard
console.log('E — hard config-edit guard during type-error repair:');
await check('tsconfig.json write refused while the last compile failed with type errors', async () => {
  // Explicit session path: a bare `tsconfig.json` never reaches the
  // guard — the pre-existing protected-file check refuses it first
  // ("write inside your session project"), so the guard is tested on
  // the path the model must actually use.
  const r = await tool('write_to_file', { TargetFile: 'projects/session_f1_compile/tsconfig.json', CodeContent: '{"compilerOptions":{"strict":false}}' }, compileCtx);
  assert.ok(typeof r.error === 'string', `write must be refused: ${JSON.stringify(r)}`);
  assert.ok(r.error.includes('Refused'), `refusal must say so: ${r.error}`);
  assert.ok(r.error.includes('tsconfig.json'), `refusal must name the file: ${r.error}`);
});
await check('package.json write refused the same way', async () => {
  const r = await tool('write_to_file', { TargetFile: 'projects/session_f1_compile/package.json', CodeContent: '{}', Overwrite: true }, compileCtx);
  assert.ok(typeof r.error === 'string' && r.error.includes('Refused'), `package.json write must be refused: ${JSON.stringify(r)}`);
});
await check('replace_file_content on tsconfig.json refused too', async () => {
  await fsp.writeFile(path.join(tmp, 'projects', compileSession, 'tsconfig.json'), '{"compilerOptions":{"strict":false}}', 'utf-8');
  const r = await tool('replace_file_content', { TargetFile: 'projects/session_f1_compile/tsconfig.json', TargetContent: '"strict":false', ReplacementContent: '"strict":true' }, compileCtx);
  assert.ok(typeof r.error === 'string' && r.error.includes('Refused'), `replace must be refused: ${JSON.stringify(r)}`);
});
await check('a Justification naming a config error code lifts the guard', async () => {
  const r = await tool('write_to_file', {
    TargetFile: 'projects/session_f1_compile/tsconfig.json',
    CodeContent: '{"compilerOptions":{"strict":false}}',
    Overwrite: true,
    Justification: 'TS18003: no inputs were found in the config file — the include list is wrong',
  }, compileCtx);
  assert.equal(r.error, undefined, `justified config write must pass: ${JSON.stringify(r)}`);
  assert.equal(r.success, true, JSON.stringify(r));
});
await check('a Justification without a config code does NOT lift the guard', async () => {
  const r = await tool('replace_file_content', {
    TargetFile: 'projects/session_f1_compile/tsconfig.json',
    TargetContent: '"strict":false',
    ReplacementContent: '"strict":true',
    Justification: 'loosening strict mode to silence the errors',
  }, compileCtx);
  assert.ok(typeof r.error === 'string' && r.error.includes('Refused'), `unjustified replace must be refused: ${JSON.stringify(r)}`);
});
await check('source-file writes stay allowed during type-error repair', async () => {
  const r = await tool('write_to_file', { TargetFile: 'src/fix.ts', CodeContent: 'export const fixed = true;\n' }, compileCtx);
  assert.equal(r.error, undefined, `source write must pass: ${JSON.stringify(r)}`);
  assert.equal(r.success, true, JSON.stringify(r));
});
await check('bare tsconfig.json is refused by the pre-existing protected check, not the guard', async () => {
  const r = await tool('write_to_file', { TargetFile: 'tsconfig.json', CodeContent: '{"compilerOptions":{}}' }, compileCtx);
  assert.ok(typeof r.error === 'string' && r.error.includes('Protected file'), `bare config must hit the protected check: ${JSON.stringify(r)}`);
  assert.ok(!r.error.includes('Refused'), `bare config must NOT reach the F1 guard: ${r.error}`);
});
await check('no prior compile verdict -> config write allowed (scaffold case)', async () => {
  await makeSessionWithPkg('session_f1_fresh', { name: 'fresh' }, { 'src/ok.ts': FIXED_TS });
  const r = await tool('write_to_file', { TargetFile: 'projects/session_f1_fresh/tsconfig.json', CodeContent: '{"compilerOptions":{}}' }, { sessionId: 'session_f1_fresh' });
  assert.equal(r.error, undefined, `fresh-session config write must pass: ${JSON.stringify(r)}`);
  assert.equal(r.success, true, JSON.stringify(r));
});
await check('configEditRefusalForTypeErrors: stale verdict, ok verdict, no verdict -> null', () => {
  recordCompileVerdict('session_f1_stale', { ok: false, typeErrors: true, atMs: Date.now() - COMPILE_VERDICT_TTL_MS - 1000 });
  assert.equal(configEditRefusalForTypeErrors('projects/session_f1_stale/tsconfig.json', 'session_f1_stale', undefined), null, 'stale verdict must not block');
  recordCompileVerdict('session_f1_ok', { ok: true, typeErrors: false, atMs: Date.now() });
  assert.equal(configEditRefusalForTypeErrors('projects/session_f1_ok/tsconfig.json', 'session_f1_ok', undefined), null, 'passing verdict must not block');
  assert.equal(configEditRefusalForTypeErrors('projects/session_f1_never/tsconfig.json', 'session_f1_never', undefined), null, 'no verdict must not block');
  assert.equal(configEditRefusalForTypeErrors('projects/session_f1_ok/src/App.tsx', 'session_f1_ok', undefined), null, 'a source file is never guarded');
  assert.equal(configEditRefusalForTypeErrors('projects/session_f1_ok/tsconfig.json', 'session_f1_ok', 'TS6046 fix'), null, 'a config code in the justification lifts it');
  const live = getLastCompileVerdict(compileSession);
  assert.ok(live && live.typeErrors && !live.ok, 'the live session must hold a type-error verdict');
  clearCompileVerdicts();
});

// ---------------------------------------------------------------- F. budget charging
console.log('F — repeated compile failures count against the repair budget:');
await check('fixing the source clears the verdict and the guard', async () => {
  await fsp.writeFile(path.join(tmp, 'projects', compileSession, 'src', 'broken.ts'), FIXED_TS, 'utf-8');
  const c = await tool('compile_applet', {}, compileCtx);
  assert.equal(c.success, true, `fixed source must compile: ${JSON.stringify(c)}`);
  const r = await tool('write_to_file', { TargetFile: 'projects/session_f1_compile/tsconfig.json', CodeContent: '{"compilerOptions":{"strict":true}}', Overwrite: true }, compileCtx);
  assert.equal(r.error, undefined, `config write after a passing compile must pass: ${JSON.stringify(r)}`);
  assert.equal(r.success, true, JSON.stringify(r));
});
await check('executeToolWithLiveEvents counts a repeated compile failure on execCtx', async () => {
  const sid = 'session_f1_live';
  await makeSessionWithPkg(sid, { name: 'live' }, { 'src/broken.ts': BROKEN_V1 });
  clearCompileFailureTracking();
  clearCompileVerdicts();
  const execCtx: Record<string, unknown> = { sessionId: sid };
  const first = await executeToolWithLiveEvents('compile_applet', {}, () => {}, execCtx);
  assert.equal(first.success, false, JSON.stringify(first));
  assert.equal(execCtx.repeatedCompileFailures, undefined, '1st failure must not count');
  const second = await executeToolWithLiveEvents('compile_applet', {}, () => {}, execCtx);
  assert.equal(second.success, false, JSON.stringify(second));
  assert.equal(second.repeatedFailure, true, `2nd identical failure must flag: ${JSON.stringify(second)}`);
  assert.equal(execCtx.repeatedCompileFailures, 1, '2nd identical failure must count once on execCtx');
});
await check('repairBudgetCheck blocks when repairRounds + repeats hits the cap', () => {
  const blocked = repairBudgetCheck(
    { repairRounds: 2 + 1, verifyFailures: 1, repairOutputTokens: 0, turnStartedAtMs: 1000 },
    { nowMs: 2000, deterministicFailure: true },
  );
  assert.equal(blocked.allowed, false, '2 rounds + 1 repeat must hit the round cap');
  assert.equal(blocked.capHit, 'rounds', `cap must be rounds: ${String(blocked.capHit)}`);
  const open = repairBudgetCheck(
    { repairRounds: 1 + 1, verifyFailures: 1, repairOutputTokens: 0, turnStartedAtMs: 1000 },
    { nowMs: 2000, deterministicFailure: true },
  );
  assert.equal(open.allowed, true, '1 round + 1 repeat must still allow a repair');
});

// ---------------------------------------------------------------- G. verify-path arming
console.log('G — run_build/run_tests arm the F1 guard + repeat tracking:');
await check('RUN_SCRIPT_TYPE_ERROR_RE matches tsc + checker shapes only', () => {
  assert.ok(RUN_SCRIPT_TYPE_ERROR_RE.test("src/a.ts(1,1): error TS2339: Property 'x' does not exist."), 'tsc shape must arm');
  assert.ok(RUN_SCRIPT_TYPE_ERROR_RE.test("src/a.ts:1 [TS2322] Type 'string' is not assignable."), 'checker shape must arm');
  assert.ok(!RUN_SCRIPT_TYPE_ERROR_RE.test('AssertionError: expected 1 to equal 2'), 'a test assertion failure must not arm');
  assert.ok(!RUN_SCRIPT_TYPE_ERROR_RE.test("src/App.tsx:4:10: ERROR: Cannot find module './missing'"), 'a vite/esbuild bundling error must not arm');
  assert.ok(!RUN_SCRIPT_TYPE_ERROR_RE.test('Build failed — something else went wrong'), 'a generic failure must not arm');
});
await check('noteCompileFailure fromVerify: 1st verify sighting re-arms, 2nd charges', () => {
  clearCompileFailureTracking();
  const dir = path.join(tmp, 'projects', 'session_verify_unit');
  const err = 'src/a.ts(1,1): error TS2339: x';
  assert.equal(noteCompileFailure(dir, err), false, 'compile arming stores');
  assert.equal(noteCompileFailure(dir, err, { fromVerify: true }), false, '1st verify sighting of a compile-armed failure re-arms, must not flag');
  assert.equal(noteCompileFailure(dir, err, { fromVerify: true }), true, '2nd verify sighting (after a repair round) must flag');
  assert.equal(noteCompileFailure(dir, err), true, 'a later compile sighting still flags as before');
  const dir2 = path.join(tmp, 'projects', 'session_verify_unit2');
  assert.equal(noteCompileFailure(dir2, err, { fromVerify: true }), false, 'a fresh verify failure stores');
  assert.equal(noteCompileFailure(dir2, err, { fromVerify: true }), true, '2nd identical verify failure flags');
  clearCompileFailureTracking();
});
const VERIFY_TS_ERRORS = [
  "src/components/ShopContext.tsx(12,3): error TS2339: Property 'promoCode' does not exist on type '{}'.",
  "src/App.tsx(4,10): error TS2307: Cannot find module './missing'.",
].join('\n');
const verifyArmSession = 'session_f1_verify_arm';
await makeSessionWithPkg(verifyArmSession, { scripts: { build: 'node ./build.mjs', test: 'node ./run-tests.mjs' } }, {
  'build.mjs': [
    `console.error(${JSON.stringify(VERIFY_TS_ERRORS)});`,
    'process.exit(1);',
  ].join('\n'),
  'run-tests.mjs': "console.error('AssertionError: expected 1 to equal 2');\nprocess.exit(1);\n",
});
await fsp.mkdir(path.join(tmp, 'projects', verifyArmSession, 'node_modules'), { recursive: true });
clearCompileFailureTracking();
clearCompileVerdicts();
const verifyArmCtx: Record<string, unknown> = { sessionId: verifyArmSession };
await check('a verify-path type-error failure arms the verdict + the config guard', async () => {
  const first = await executeToolWithLiveEvents('run_build', {}, () => {}, verifyArmCtx);
  assert.equal(first.success, false, JSON.stringify(first));
  assert.equal(first.repeatedFailure, undefined, `1st verify failure must not flag: ${JSON.stringify(first)}`);
  assert.equal(verifyArmCtx.repeatedCompileFailures, undefined, '1st verify failure must not count');
  const verdict = getLastCompileVerdict(verifyArmSession);
  assert.ok(verdict && !verdict.ok && verdict.typeErrors, `verify failure must arm a type-error verdict: ${JSON.stringify(verdict)}`);
  const r = await tool('write_to_file', { TargetFile: 'projects/session_f1_verify_arm/tsconfig.json', CodeContent: '{"compilerOptions":{"strict":false}}' }, verifyArmCtx);
  assert.ok(typeof r.error === 'string' && r.error.includes('Refused'), `tsconfig write must be refused after a verify-armed verdict: ${JSON.stringify(r)}`);
});
await check('2nd identical verify failure injects the note + flag and counts once', async () => {
  const second = await executeToolWithLiveEvents('run_build', {}, () => {}, verifyArmCtx);
  assert.equal(second.success, false, JSON.stringify(second));
  assert.equal(second.repeatedFailure, true, `2nd identical verify failure must flag: ${JSON.stringify(second)}`);
  assert.ok(String(second.message).includes(REPEATED_COMPILE_FAILURE_NOTE), `2nd verify failure must inject the repeat note: ${String(second.message)}`);
  assert.equal(verifyArmCtx.repeatedCompileFailures, 1, '2nd identical verify failure must count once on execCtx');
});
await check('a generic failure after arming neither clears the verdict nor the guard', async () => {
  const t = await executeToolWithLiveEvents('run_tests', {}, () => {}, verifyArmCtx);
  assert.equal(t.success, false, JSON.stringify(t));
  assert.equal(t.repeatedFailure, undefined, `assertion failure must not flag: ${JSON.stringify(t)}`);
  assert.equal(verifyArmCtx.repeatedCompileFailures, 1, 'a generic failure must not change the repeat count');
  const verdict = getLastCompileVerdict(verifyArmSession);
  assert.ok(verdict && !verdict.ok && verdict.typeErrors, `generic failure must leave the armed verdict intact: ${JSON.stringify(verdict)}`);
  const r = await tool('write_to_file', { TargetFile: 'projects/session_f1_verify_arm/tsconfig.json', CodeContent: '{"compilerOptions":{"strict":false}}' }, verifyArmCtx);
  assert.ok(typeof r.error === 'string' && r.error.includes('Refused'), `guard must still refuse after a generic failure: ${JSON.stringify(r)}`);
});
const doubleSession = 'session_f1_verify_double';
await makeSessionWithPkg(doubleSession, { name: 'double', scripts: { build: 'node ./build.mjs' } }, { 'src/broken.ts': BROKEN_V1 });
clearCompileFailureTracking();
clearCompileVerdicts();
const doubleCtx: Record<string, unknown> = { sessionId: doubleSession };
await check('a compile-armed failure is not charged twice by the verify path', async () => {
  const c = await tool('compile_applet', {}, doubleCtx);
  assert.equal(c.success, false, JSON.stringify(c));
  assert.equal(c.repeatedFailure, undefined, `1st compile failure must not flag: ${JSON.stringify(c)}`);
  // The verify run reports the same underlying errors (its npm runner
  // wraps them, so the bytes differ) — it must still not charge: the
  // failure was already armed by compile_applet, so one failure never
  // consumes budget twice.
  await fsp.writeFile(
    path.join(tmp, 'projects', doubleSession, 'build.mjs'),
    `console.error(${JSON.stringify(String(c.output))});\nprocess.exit(1);\n`,
    'utf-8',
  );
  await fsp.mkdir(path.join(tmp, 'projects', doubleSession, 'node_modules'), { recursive: true });
  const first = await executeToolWithLiveEvents('run_build', {}, () => {}, doubleCtx);
  assert.equal(first.success, false, JSON.stringify(first));
  assert.equal(first.repeatedFailure, undefined, `1st verify sighting of a compile-armed failure must not flag: ${JSON.stringify(first)}`);
  assert.equal(doubleCtx.repeatedCompileFailures, undefined, 'one failure must not consume budget twice');
  const second = await executeToolWithLiveEvents('run_build', {}, () => {}, doubleCtx);
  assert.equal(second.success, false, JSON.stringify(second));
  assert.equal(second.repeatedFailure, true, `2nd identical verify failure must flag: ${JSON.stringify(second)}`);
  assert.equal(doubleCtx.repeatedCompileFailures, 1, 'the repeated verify failure must count exactly once');
});
const genericSession = 'session_f1_verify_generic';
await makeSessionWithPkg(genericSession, { scripts: { build: 'node ./build.mjs', test: 'node ./run-tests.mjs' } }, {
  'build.mjs': "console.error(\"src/App.tsx:4:10: ERROR: Cannot find module './missing'\");\nprocess.exit(1);\n",
  'run-tests.mjs': "console.error('AssertionError: expected 1 to equal 2');\nprocess.exit(1);\n",
});
await fsp.mkdir(path.join(tmp, 'projects', genericSession, 'node_modules'), { recursive: true });
clearCompileFailureTracking();
clearCompileVerdicts();
const genericCtx: Record<string, unknown> = { sessionId: genericSession };
await check('generic run failures do not arm the verdict or the guard', async () => {
  const b = await executeToolWithLiveEvents('run_build', {}, () => {}, genericCtx);
  assert.equal(b.success, false, JSON.stringify(b));
  assert.equal(b.repeatedFailure, undefined, `bundling failure must not flag: ${JSON.stringify(b)}`);
  assert.equal(getLastCompileVerdict(genericSession), null, 'a vite-style bundling failure must not record a verdict');
  const t = await executeToolWithLiveEvents('run_tests', {}, () => {}, genericCtx);
  assert.equal(t.success, false, JSON.stringify(t));
  assert.equal(t.repeatedFailure, undefined, `assertion failure must not flag: ${JSON.stringify(t)}`);
  assert.equal(getLastCompileVerdict(genericSession), null, 'a test assertion failure must not record a verdict');
  const r = await tool('write_to_file', { TargetFile: 'projects/session_f1_verify_generic/tsconfig.json', CodeContent: '{"compilerOptions":{}}' }, genericCtx);
  assert.equal(r.error, undefined, `config write must stay allowed after generic failures: ${JSON.stringify(r)}`);
  assert.equal(r.success, true, JSON.stringify(r));
});

summary();
