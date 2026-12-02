// Precise-edit proof — mocks/stubs ONLY for the absent-binary path, real
// engines otherwise. No real API keys, no network.
// Run: npx tsx scripts/precise-edit-proof.mts
//   - With `ast-grep` on PATH, the live ast-grep cases run too (PATH is
//     scrubbed for the absent-binary cases, then restored). Without it,
//     the absent-binary cases run and the live ones are reported skipped.
// Proves (coding-power upgrade, report Part 1 #3 ast-grep + #6 ts-morph):
//  1. The four tools are declared in serverTools + CORE_TOOL_NAMES with
//     their required parameters.
//  2. ast_grep_search finds code occurrences only: a rename target that
//     also appears in a comment and in a string matches 3 code sites, never
//     the comment or the string.
//  3. ast_grep_rewrite renames those 3 code sites in place and leaves the
//     comment and the string byte-identical.
//  4. ast-grep absent: search/rewrite return available:false + a reason,
//     change nothing, and never throw.
//  5. ts-morph rename_symbol renames across files (import updated) while
//     leaving a comment and a string untouched; unknown symbols and invalid
//     new names fail cleanly with no files changed.
//  6. ts-morph move_file moves a file and updates imports in other files.
//  7. The executeServerTool wiring: the four tools run through the real
//     dispatcher, and secret paths are refused.
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// --- Fake keys (obviously not real) / no keys at all ------------------------
delete process.env.GEMINI_API_KEY;
delete process.env.GEMINI_API_KEYS;
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;

const ORIGINAL_PATH = process.env.PATH ?? '';

// --- Isolated workspace (the tools resolve paths from process.cwd()) --------
const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'precise-edit-proof-'));
process.chdir(tmpDir);
await fs.mkdir(path.join(tmpDir, 'data', 'chats'), { recursive: true });

const FIXTURE_A = `export function oldName() { return 1; }
export const x = oldName();
// oldName in a comment must stay
export const s = "oldName in a string stays";
export const y = oldName();
`;

async function writeFixture(dir: string): Promise<void> {
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.writeFile(path.join(dir, 'src', 'a.ts'), FIXTURE_A, 'utf-8');
  await fs.writeFile(
    path.join(dir, 'src', 'b.ts'),
    `import { oldName } from "./a";\n// oldName in a comment must stay\nexport const msg = oldName();\nconst s = "oldName in a string stays";\nconsole.log(s);\n`,
    'utf-8',
  );
  await fs.writeFile(
    path.join(dir, 'src', 'c.ts'),
    `import { msg } from "./b";\nconsole.log(msg);\n`,
    'utf-8',
  );
  await fs.writeFile(
    path.join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { target: 'es2020', module: 'esnext', moduleResolution: 'bundler', strict: true },
      include: ['src'],
    }),
    'utf-8',
  );
}

// Dynamic imports AFTER chdir, so server modules bind to the temp dir.
const { serverTools, CORE_TOOL_NAMES, executeServerTool } = await import('../server/agent/geminiService.ts');
const { runAstGrepSearch, runAstGrepRewrite, renameSymbol, moveTsFile } = await import('../server/agent/preciseEdit.ts');

// --- 1. Declarations --------------------------------------------------------
for (const name of ['ast_grep_search', 'ast_grep_rewrite', 'rename_symbol', 'move_file']) {
  assert.ok(CORE_TOOL_NAMES.has(name), `CORE_TOOL_NAMES must include ${name}`);
  const decl = serverTools.find((t) => t.name === name);
  assert.ok(decl, `serverTools must declare ${name}`);
}
const searchDecl = serverTools.find((t) => t.name === 'ast_grep_search');
const searchProps = (searchDecl?.parameters as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
assert.ok('Pattern' in searchProps, 'ast_grep_search must take Pattern');
const renameDecl = serverTools.find((t) => t.name === 'rename_symbol');
const renameProps = (renameDecl?.parameters as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
for (const p of ['File', 'Symbol', 'NewName']) assert.ok(p in renameProps, `rename_symbol must take ${p}`);
const moveDecl = serverTools.find((t) => t.name === 'move_file');
const moveProps = (moveDecl?.parameters as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
for (const p of ['SourcePath', 'DestinationPath']) assert.ok(p in moveProps, `move_file must take ${p}`);
console.log('Declarations: ast_grep_search, ast_grep_rewrite, rename_symbol, move_file all in serverTools + CORE_TOOL_NAMES');

// --- 2-4. ast-grep -----------------------------------------------------------
// Absent-binary path first (PATH scrubbed of any ast-grep), then — with PATH
// restored — the live path when the binary is resolvable. runAstGrepSearch /
// runAstGrepRewrite resolve the binary per call (no cached availability),
// so both phases run correctly in one process.
process.env.PATH = '/usr/bin:/bin';
{
  const projDir = path.join(tmpDir, 'proj-absent');
  await writeFixture(projDir);
  const search = await runAstGrepSearch({ pattern: 'oldName', lang: 'ts', target: 'src/a.ts', cwd: projDir });
  assert.strictEqual(search.available, false, 'ast-grep search must report unavailable when the binary is absent');
  assert.strictEqual(search.skipped, true, 'absent ast-grep search must be a skip, not an error');
  assert.ok(search.reason?.includes('not installed'), `absent reason must say the binary is not installed, got: ${search.reason ?? ''}`);
  const rewrite = await runAstGrepRewrite({ pattern: 'oldName', rewrite: 'newName', lang: 'ts', target: 'src/a.ts', cwd: projDir });
  assert.strictEqual(rewrite.available, false, 'ast-grep rewrite must report unavailable when the binary is absent');
  assert.strictEqual(rewrite.applied, 0, 'absent ast-grep rewrite must apply nothing');
  const after = await fs.readFile(path.join(projDir, 'src', 'a.ts'), 'utf-8');
  assert.strictEqual(after, FIXTURE_A, 'absent ast-grep rewrite must leave the file byte-identical');
  console.log('ast-grep absent: search + rewrite degrade gracefully (available:false, nothing changed)');
}
process.env.PATH = ORIGINAL_PATH;
{
  const hasBinary = spawnSync('sh', ['-c', 'command -v ast-grep'], { env: { ...process.env, PATH: ORIGINAL_PATH } }).status === 0;
  if (hasBinary) {
    const projDir = path.join(tmpDir, 'proj-live');
    await writeFixture(projDir);
    const search = await runAstGrepSearch({ pattern: 'oldName', lang: 'ts', target: 'src/a.ts', cwd: projDir });
    assert.strictEqual(search.available, true, 'live ast-grep search must be available');
    assert.strictEqual(search.count, 3, `live search must find exactly the 3 code occurrences, got ${String(search.count)}`);
    for (const m of search.matches) {
      assert.ok(!m.lineText.includes('comment') && !m.lineText.includes('string stays'), `search must never match the comment/string line, got: ${m.lineText}`);
    }
    console.log(`ast-grep search: 3 code matches, 0 comment/string matches (lines ${search.matches.map((m) => String(m.line)).join(',')})`);
    const rewrite = await runAstGrepRewrite({ pattern: 'oldName', rewrite: 'newName', lang: 'ts', target: 'src/a.ts', cwd: projDir });
    assert.strictEqual(rewrite.available, true, 'live ast-grep rewrite must be available');
    assert.strictEqual(rewrite.applied, 3, `live rewrite must apply 3 changes, got ${String(rewrite.applied)}`);
    assert.deepStrictEqual(rewrite.changedFiles, ['src/a.ts']);
    const after = await fs.readFile(path.join(projDir, 'src', 'a.ts'), 'utf-8');
    assert.ok(after.includes('export function newName()'), 'rewrite must rename the declaration');
    assert.ok(after.includes('export const x = newName();'), 'rewrite must rename the call sites');
    assert.ok(after.includes('// oldName in a comment must stay'), 'rewrite must NOT touch the comment');
    assert.ok(after.includes('"oldName in a string stays"'), 'rewrite must NOT touch the string');
    console.log('ast-grep rewrite: 3 code sites renamed, comment + string byte-identical');
  } else {
    console.log('ast-grep live: SKIPPED (ast-grep not on PATH — install with `npm i -g @ast-grep/cli` to exercise it)');
  }
}

// --- 5-6. ts-morph (real dependency) ----------------------------------------
const tsDir = path.join(tmpDir, 'proj-ts');
await writeFixture(tsDir);
const renamed = await renameSymbol({ file: path.join(tsDir, 'src', 'a.ts'), symbol: 'oldName', newName: 'newName', rootDir: tsDir });
assert.strictEqual(renamed.success, true, `rename_symbol must succeed, got: ${renamed.error ?? ''}`);
assert.ok((renamed.referencesRenamed ?? 0) >= 2, `rename must report >= 2 references, got ${String(renamed.referencesRenamed)}`);
assert.ok((renamed.changedFiles ?? []).some((f) => f.endsWith('src/a.ts')), `rename must change a.ts, got: ${(renamed.changedFiles ?? []).join(',')}`);
assert.ok((renamed.changedFiles ?? []).some((f) => f.endsWith('src/b.ts')), `rename must change b.ts (the import + call), got: ${(renamed.changedFiles ?? []).join(',')}`);
const bAfter = await fs.readFile(path.join(tsDir, 'src', 'b.ts'), 'utf-8');
assert.ok(bAfter.includes('import { newName } from "./a";'), 'rename must update the import in b.ts');
assert.ok(bAfter.includes('export const msg = newName();'), 'rename must update the call in b.ts');
assert.ok(bAfter.includes('// oldName in a comment must stay'), 'rename must NOT touch the comment in b.ts');
assert.ok(bAfter.includes('"oldName in a string stays"'), 'rename must NOT touch the string in b.ts');
console.log(`ts-morph rename_symbol: ${String(renamed.referencesRenamed)} references, changed: ${(renamed.changedFiles ?? []).join(', ')}; comment + string untouched`);

const unknown = await renameSymbol({ file: path.join(tsDir, 'src', 'a.ts'), symbol: 'doesNotExist', newName: 'whatever', rootDir: tsDir });
assert.strictEqual(unknown.success, false, 'renaming an unknown symbol must fail cleanly');
assert.ok((unknown.error ?? '').includes('No declaration'), `unknown-symbol error must say so, got: ${unknown.error ?? ''}`);
const badName = await renameSymbol({ file: path.join(tsDir, 'src', 'a.ts'), symbol: 'newName', newName: 'not-a-name', rootDir: tsDir });
assert.strictEqual(badName.success, false, 'an invalid new name must fail cleanly');
assert.ok((badName.error ?? '').includes('valid TypeScript identifier'), `bad-name error must say so, got: ${badName.error ?? ''}`);
console.log('ts-morph rename_symbol: unknown symbol + invalid name both fail cleanly');

const moved = await moveTsFile({ from: path.join(tsDir, 'src', 'b.ts'), to: path.join(tsDir, 'src', 'utils', 'b.ts'), rootDir: tsDir });
assert.strictEqual(moved.success, true, `move_file must succeed, got: ${moved.error ?? ''}`);
const cAfter = await fs.readFile(path.join(tsDir, 'src', 'c.ts'), 'utf-8');
assert.ok(cAfter.includes('import { msg } from "./utils/b";'), `move must update the import in c.ts, got: ${cAfter.trim()}`);
const bMoved = await fs.readFile(path.join(tsDir, 'src', 'utils', 'b.ts'), 'utf-8');
assert.ok(bMoved.includes('import { newName } from "../a";'), `moved b.ts must keep its (renamed) import correct, got: ${bMoved.trim().split('\n')[0]}`);
console.log(`move_file: b.ts -> src/utils/b.ts; c.ts import updated; changed: ${(moved.changedFiles ?? []).join(', ')}`);

// --- 7. Dispatcher wiring ----------------------------------------------------
const execDir = path.join(tmpDir, 'proj-exec');
await writeFixture(execDir);
const execSearch = (await executeServerTool('ast_grep_search', { Pattern: 'oldName', Language: 'ts', SearchPath: 'proj-exec/src/a.ts' })) as Record<string, unknown>;
assert.strictEqual(typeof execSearch.count, 'number', 'dispatcher ast_grep_search must return a count (or an available:false skip when the binary is absent)');
if (execSearch.available === true) {
  assert.strictEqual(execSearch.count, 3, `dispatcher search must find 3, got ${String(execSearch.count)}`);
  console.log('dispatcher: ast_grep_search via executeServerTool found 3 code matches');
} else {
  assert.strictEqual(execSearch.available, false, 'dispatcher search without the binary must report unavailable');
  console.log('dispatcher: ast_grep_search via executeServerTool degraded gracefully (binary absent here)');
}
const execRename = (await executeServerTool('rename_symbol', { File: 'proj-exec/src/a.ts', Symbol: 'oldName', NewName: 'renamedFn' })) as Record<string, unknown>;
const execRenameErr = typeof execRename.error === 'string' ? execRename.error : '';
assert.strictEqual(execRename.success, true, `dispatcher rename_symbol must succeed, got: ${execRenameErr}`);
const execSecret = (await executeServerTool('rename_symbol', { File: '.secrets.json', Symbol: 'x', NewName: 'y' })) as Record<string, unknown>;
assert.ok(typeof execSecret.error === 'string' && execSecret.error.includes('secret'), `dispatcher must refuse a secret file, got: ${JSON.stringify(execSecret)}`);
const execOutside = (await executeServerTool('ast_grep_search', { Pattern: 'x', SearchPath: '../../etc' })) as Record<string, unknown>;
assert.ok(typeof execOutside.error === 'string' && execOutside.error.includes('outside'), `dispatcher must refuse a path outside the workspace, got: ${JSON.stringify(execOutside)}`);
console.log('dispatcher: rename_symbol via executeServerTool succeeded; secret + outside paths refused');

console.log('\nprecise-edit-proof: PASS');
