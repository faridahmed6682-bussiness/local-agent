// BVF §1 steps 4–5: hard gate on missing scaffold + surface unassigned
// plan files to the main agent.
//
// Run: npx tsx server/agent/__tests__/test-bvf-gate.ts (exit 0 = pass)
// No live services, no real npm: fixtures are tiny session dirs; the
// gate fires before any npm/tsc work, so nothing here touches the network.
//
// Covers:
//   A. missingReactScaffold / runProjectScript — React signal (.tsx, or a
//      .ts file importing react) with no package.json fails loudly with
//      the canonical message; a plain-TS session (bare .ts, no react
//      import) and a session with no TS files keep the honest no-op.
//   B. install_applet_package / compile_applet entry gates — same
//      canonical message, npm never invoked for the gated install.
//   C. findUnassignedScaffoldFiles + parallelBuildSummaryNote — the live
//      PARTS entry (bare package.json/vite.config.ts/tsconfig.json) is
//      dropped by the parse but still surfaced in the omo_coordinate note.
//
// The canonical message wording is pinned exactly here (BVF audit
// 06:45): it is shared with the §3 step-2 compile/lint fail-fast, with
// only the leading verb adapted.
import assert from 'node:assert';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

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

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'wba-bvf-gate-'));
await fsp.mkdir(path.join(tmp, 'projects'), { recursive: true });
process.chdir(tmp);

const {
  executeServerTool,
  runProjectScript,
  missingReactScaffold,
  reactScaffoldGateMessage,
} = await import('../geminiService.ts');
const { splitPlanIntoParts, findUnassignedScaffoldFiles } = await import('../parallelBuild.ts');
const { parallelBuildSummaryNote } = await import('../apiOrchestrator.ts');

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

const CORE = 'Write package.json first (with a dependencies entry for every npm package the code imports), then install with install_applet_package and ';
const MSG_BUILD = `Cannot build — this session project has no package.json. ${CORE}try again.`;
const MSG_TEST = `Cannot test — this session project has no package.json. ${CORE}try again.`;
const MSG_INSTALL = `Cannot install — this session project has no package.json. ${CORE}try again.`;
const MSG_COMPILE = `Cannot compile — this session project has no package.json. ${CORE}compile again.`;
const APP_TSX = `import React from 'react';\nexport default function App() { return <h1>Shop</h1>; }\n`;
const PLAIN_TS = `export function add(a: number, b: number): number { return a + b; }\n`;
const REACT_TS = `import React from 'react';\nexport const el = React.createElement('div');\n`;

// ---------------------------------------------------------------- A. gate
console.log('A — missingReactScaffold / runProjectScript:');
await check('canonical helper spells all five forms exactly', () => {
  assert.equal(reactScaffoldGateMessage('build'), MSG_BUILD);
  assert.equal(reactScaffoldGateMessage('test'), MSG_TEST);
  assert.equal(reactScaffoldGateMessage('install'), MSG_INSTALL);
  assert.equal(reactScaffoldGateMessage('compile'), MSG_COMPILE);
  assert.equal(
    reactScaffoldGateMessage('lint'),
    `Cannot lint — this session project has no package.json. ${CORE}lint again.`,
  );
});
await check('.tsx session, no package.json -> run_build fails with canonical message', async () => {
  const dir = await makeSession('session_gate_tsx', { 'src/App.tsx': APP_TSX });
  assert.deepEqual(await missingReactScaffold(dir), ['package.json', 'vite.config.ts', 'tsconfig.json']);
  const r = await runProjectScript('build', { sessionId: 'session_gate_tsx' });
  assert.ok(!('error' in r), JSON.stringify(r));
  if (!('error' in r)) {
    assert.equal(r.success, false, JSON.stringify(r));
    assert.equal(r.message, MSG_BUILD, `message must be the canonical build text, got: ${String(r.message)}`);
    assert.equal((r as { noScript?: unknown }).noScript, undefined, 'gated failure must not claim noScript');
  }
});
await check('.tsx session, no package.json -> run_tests fails with canonical message', async () => {
  await makeSession('session_gate_tsx_test', { 'src/App.tsx': APP_TSX });
  const r = await runProjectScript('test', { sessionId: 'session_gate_tsx_test' });
  assert.ok(!('error' in r), JSON.stringify(r));
  if (!('error' in r)) {
    assert.equal(r.success, false, JSON.stringify(r));
    assert.equal(r.message, MSG_TEST, `message must be the canonical test text, got: ${String(r.message)}`);
  }
});
await check('no TS files, no package.json -> honest no-op preserved', async () => {
  const dir = await makeSession('session_gate_plain', { 'index.html': '<h1>hi</h1>' });
  assert.equal(await missingReactScaffold(dir), null);
  const r = await runProjectScript('build', { sessionId: 'session_gate_plain' });
  assert.ok(!('error' in r), JSON.stringify(r));
  if (!('error' in r)) {
    assert.equal(r.success, true, JSON.stringify(r));
    assert.equal(r.noScript, true, 'must keep the noScript honest no-op');
    assert.ok(String(r.message).includes('No package.json'), `must say there is no package.json: ${String(r.message)}`);
  }
});
await check('bare .ts with no react import -> honest no-op preserved (no false positive)', async () => {
  const dir = await makeSession('session_gate_plaits', { 'src/utils.ts': PLAIN_TS });
  assert.equal(await missingReactScaffold(dir), null, 'bare .ts is not a React signal');
  const r = await runProjectScript('build', { sessionId: 'session_gate_plaits' });
  assert.ok(!('error' in r), JSON.stringify(r));
  if (!('error' in r)) {
    assert.equal(r.success, true, JSON.stringify(r));
    assert.equal(r.noScript, true, 'plain-TS session must keep the honest no-op');
  }
});
await check('.ts importing react, no package.json -> gate fires', async () => {
  const dir = await makeSession('session_gate_reactts', { 'src/el.ts': REACT_TS });
  assert.deepEqual(await missingReactScaffold(dir), ['package.json', 'vite.config.ts', 'tsconfig.json']);
  const r = await runProjectScript('build', { sessionId: 'session_gate_reactts' });
  assert.ok(!('error' in r), JSON.stringify(r));
  if (!('error' in r)) assert.equal(r.message, MSG_BUILD, JSON.stringify(r));
});
await check('package.json present -> gate does not fire', async () => {
  const dir = await makeSessionWithPkg('session_gate_pkg', { name: 'plain' }, { 'src/App.tsx': APP_TSX });
  assert.equal(await missingReactScaffold(dir), null);
  const r = await runProjectScript('build', { sessionId: 'session_gate_pkg' });
  assert.ok(!('error' in r), JSON.stringify(r));
  if (!('error' in r)) {
    assert.equal(r.success, true, JSON.stringify(r));
    assert.ok(!String(r.message).includes('Cannot build'), `must not gate when package.json exists: ${String(r.message)}`);
  }
});
await check('vite.config.ts present -> missing list omits it', async () => {
  const dir = await makeSession('session_gate_partial', {
    'src/App.tsx': APP_TSX,
    'vite.config.ts': `import { defineConfig } from 'vite';\nexport default defineConfig({});\n`,
  });
  assert.deepEqual(await missingReactScaffold(dir), ['package.json', 'tsconfig.json']);
});

// ---------------------------------------------------------------- B. entries
console.log('B — install_applet_package / compile_applet entry gates:');
await check('install on React session, no package.json -> canonical error, npm never runs', async () => {
  const dir = await makeSession('session_gate_install', { 'src/App.tsx': APP_TSX });
  const r = await tool('install_applet_package', { PackageNames: ['lucide-react'] }, { sessionId: 'session_gate_install' });
  assert.equal(r.error, MSG_INSTALL, `must be the canonical install text, got: ${JSON.stringify(r)}`);
  await assert.rejects(fsp.stat(path.join(dir, 'node_modules')), 'npm must not have run in the session dir');
});
await check('install on non-React session passes the gate (not the gate error)', async () => {
  await makeSession('session_gate_install_plain', { 'index.html': '<h1>hi</h1>' });
  // Invalid name (space): fails validation AFTER the gate, proving the
  // gate let the call through — without running real npm. (A leading-dash
  // name is NOT used here: the validator currently accepts it — the
  // audit's flag-injection HIGH, slice B's scope — and npm swallows it.)
  const r = await tool('install_applet_package', { PackageNames: ['not a package'] }, { sessionId: 'session_gate_install_plain' });
  assert.ok(typeof r.error === 'string' && r.error.includes('Invalid package name'), `must pass the gate to validation, got: ${JSON.stringify(r)}`);
  assert.ok(r.error !== MSG_INSTALL, `must not be the gate error: ${JSON.stringify(r)}`);
});
await check('compile on React session, no package.json -> canonical message, no TS dump', async () => {
  await makeSession('session_gate_compile', { 'src/App.tsx': APP_TSX });
  const r = await tool('compile_applet', {}, { sessionId: 'session_gate_compile' });
  assert.equal(r.success, false, JSON.stringify(r));
  assert.equal(r.message, MSG_COMPILE, `must be the canonical compile text, got: ${String(r.message)}`);
  assert.ok(!String(r.output || '').includes('TS2307'), 'gated compile must not emit a TS issue dump');
});
await check('compile on session with no TS files -> honest no-op preserved', async () => {
  await makeSession('session_gate_compile_plain', { 'index.html': '<h1>hi</h1>' });
  const r = await tool('compile_applet', {}, { sessionId: 'session_gate_compile_plain' });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.ok(String(r.message).includes('No TypeScript files'), `must keep the no-op: ${String(r.message)}`);
});

// ---------------------------------------------------------------- C. step 5
console.log('C — findUnassignedScaffoldFiles / parallelBuildSummaryNote:');
const LIVE_PARTS = [
  'Swapnopur Supershop — React + TypeScript + Tailwind e-commerce build.',
  '',
  'PARTS:',
  '1. Scaffold & Core Types — files: package.json, vite.config.ts, tsconfig.json, index.html, src/index.css, src/main.tsx, src/types/index.ts, src/data/mockData.ts',
  '2. Shop Components — files: src/App.tsx, src/components/Header.tsx, src/components/Footer.tsx',
].join('\n');
await check('live PARTS entry: parse drops bare scaffold, finder still surfaces it', () => {
  const parts = splitPlanIntoParts(LIVE_PARTS, 4, 'session_de30');
  assert.ok(parts && parts.length >= 2, `expected >= 2 parts, got ${JSON.stringify(parts)}`);
  const allFiles = (parts as Array<{ files: string[] }>).flatMap((p) => p.files);
  assert.ok(!allFiles.includes('package.json'), 'parse must drop bare package.json on this branch (the silent path)');
  assert.ok(!allFiles.includes('vite.config.ts'), 'parse must drop bare vite.config.ts on this branch');
  assert.ok(!allFiles.includes('tsconfig.json'), 'parse must drop bare tsconfig.json on this branch');
  const unassigned = findUnassignedScaffoldFiles(LIVE_PARTS, parts as Array<{ title: string; files: string[] }>, 'session_de30');
  assert.deepEqual(unassigned, [
    'projects/session_de30/package.json',
    'projects/session_de30/vite.config.ts',
    'projects/session_de30/tsconfig.json',
  ]);
});
await check('scaffold assigned to a part -> finder returns empty', () => {
  const parts = [
    {
      title: 'Scaffold',
      files: ['package.json', 'vite.config.ts', 'tsconfig.json', 'index.html', 'src/main.tsx', 'src/index.css'],
    },
    { title: 'App', files: ['src/App.tsx'] },
  ];
  assert.deepEqual(findUnassignedScaffoldFiles(LIVE_PARTS, parts, 'session_de30'), []);
});
await check('src/vite.config.ts is not the root scaffold (no false positive)', () => {
  const text = [
    'PARTS:',
    '1. Config — files: src/vite.config.ts',
    '2. Pages — files: src/App.tsx',
  ].join('\n');
  const parts = splitPlanIntoParts(text, 4, 'session_de30');
  assert.ok(parts && parts.length >= 2, JSON.stringify(parts));
  assert.deepEqual(
    findUnassignedScaffoldFiles(text, parts as Array<{ title: string; files: string[] }>, 'session_de30'),
    [],
  );
});
await check('omo_coordinate note names a planned-but-unassigned scaffold file', () => {
  const note = parallelBuildSummaryNote(
    {
      writtenFiles: ['projects/session_de30/src/App.tsx'],
      failedFiles: [],
      unassignedPlanFiles: ['projects/session_de30/package.json', 'projects/session_de30/vite.config.ts'],
    },
    'session_de30',
  );
  assert.ok(
    note.includes('package.json was planned but never assigned to a coder — write it yourself at projects/session_de30/package.json'),
    `note must name the unassigned file and path: ${note}`,
  );
  assert.ok(
    note.includes('vite.config.ts was planned but never assigned to a coder — write it yourself at projects/session_de30/vite.config.ts'),
    `note must name every unassigned file: ${note}`,
  );
  assert.ok(note.includes('Parallel background coders already wrote these files'), 'note must keep its base text');
});
await check('note without unassigned files is byte-identical to the old wording', () => {
  const withFailed = parallelBuildSummaryNote(
    { writtenFiles: ['a.tsx'], failedFiles: ['b.tsx'] },
    'session_de30',
  );
  assert.equal(
    withFailed,
    'Parallel background coders already wrote these files — do NOT rewrite them: a.tsx. Still to do — write them yourself: b.tsx.',
  );
  const noneWritten = parallelBuildSummaryNote({ writtenFiles: [], failedFiles: [] }, 'session_de30');
  assert.equal(
    noneWritten,
    'Parallel background coders could not write any files. Build them yourself with write_to_file as planned (no output).',
  );
});

summary();
