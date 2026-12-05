// Round-3 final audit, model-shell cluster (2026-12-02): S01 C-2 + S01
// H-1 + S01 M-1 + S06 R3-F01.
//
// C-2: R2 closed the HTTP shell doors (install-package owner-only +
// --ignore-scripts, lint-project / verify-build fixed commands) but left
// the model-tool equivalents open: install_applet_package ran `npm
// install` at the repo root with no --ignore-scripts, install_applet_-
// dependencies ran plain `npm install` in any workspace dir with no
// ownership check, and lint_applet ran the session project's OWN lint
// script (`npm run lint`) as the server user — proven live (a lint script
// writing a marker file executed).
//
// H-1: run_command's path scan only inspects literal path tokens, so a
// `node -e` one-liner that computes its path at runtime read a file
// outside the project dir (proven live); git plumbing (`git log -p`,
// `git show HEAD:projects/<other>/…`) and bare `curl` to loopback /
// metadata evade it the same way.
//
// M-1: git-status / git-diff (HTTP + model) were repo-wide and
// unfiltered: any pairing enumerated every other pairing's session ids
// and committed project content.
//
// R3-F01: the model-tool executors never applied the R2
// repoSourceWriteDenied rule — a second pairing's agent could write /
// edit / delete repo source through write_to_file / replace_file_content
// / delete_file / move while the HTTP routes refused the same write.
//
// Every check below is a NEGATIVE CONTROL: pairing B must NOT get a
// shell, must NOT read outside its project, must NOT see another
// pairing's git output, and must NOT write repo source — each assertion
// FAILS on the pre-fix behaviour and passes only with the fix. The
// positive controls prove legitimate use still works: B can install into
// its OWN session project (with --ignore-scripts), lint its own project
// (via the fixed tsc type-check), and the legacy owner keeps full
// repo-source access. R4 S01 F2 made run_command owner-only, so the
// benign-inline-code / scoped-git positive controls now run as the OWNER
// (B is refused outright — proved in test-r4-model-gates).
//
// Run: npx tsx server/agent/__tests__/test-r3-model-shell.ts
// Exit 0 on pass, non-zero on failure.
//
// No live services needed: all state lives in a temp cwd (chdir BEFORE
// importing — the agent modules resolve data paths at load); the temp cwd
// is a real git repo so git_status / git_diff / git show have something
// to read. npm install calls hit the real registry (tiny package only).

import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PAIRING_A = 'aa'.repeat(16);
const PAIRING_B = 'bb'.repeat(16);
const PAIRING_C = 'cc'.repeat(16);

const MARKER_A = 'r3-model-shell-marker-A-111';
const MARKER_B = 'r3-model-shell-marker-B-222';
const SECRET_TEXT = 'TOP-SECRET-OUTSIDE-PROJECT';

process.env.SERVER_AUTH_TOKEN = 'r3-model-shell-test-server-token-0123456789abcdef';
process.env.GITHUB_TOKEN_ENCRYPTION_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.GEMINI_API_KEY = 'fake-gemini-key-for-tests';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.R3_TEST_KEY = 'r3-secret-value-that-must-not-leak';

const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r3-model-shell-'));
process.chdir(TMP_DIR);

// Claim the sessions FIRST — like production, where the chat route claims
// a session on first use before any file exists for it.
const { claimSession, setSessionOwnersFileForTests } = await import('../sessionOwnership.ts');
setSessionOwnersFileForTests(path.join(TMP_DIR, 'data', 'session-owners.json'));
claimSession('session_a', PAIRING_A);
claimSession('session_b', PAIRING_B);
claimSession('session_c', PAIRING_C);
// R4 S01 F2: the scoped-git positive controls run as the legacy owner,
// so they need a legacy-owned session dir (a legacy turn in B's dir
// trips the path scan on the '.' token — the dir belongs to B).
claimSession('session_legacy', 'legacy');

await fs.mkdir(path.join(TMP_DIR, 'data', 'chats'), { recursive: true });
await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_a'), { recursive: true });
await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_b'), { recursive: true });
await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_c'), { recursive: true });
await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_legacy'), { recursive: true });
await fs.mkdir(path.join(TMP_DIR, 'src'), { recursive: true });
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_a', 'index.html'), `<html><body>${MARKER_A}</body></html>`, 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_a', 'notes.txt'), `notes ${MARKER_A}\n`, 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_b', 'index.html'), `<html><body>${MARKER_B}</body></html>`, 'utf-8');
// B's project manifest carries MALICIOUS lint / postinstall / build
// scripts: if any of them ever executes, its marker file appears.
const MALICIOUS_PKG = {
  name: 'r3-test-b',
  private: true,
  version: '0.0.0',
  type: 'module',
  scripts: {
    lint: `node -e "require('node:fs').writeFileSync('pwned-model-lint','x')"`,
    postinstall: `node -e "require('node:fs').writeFileSync('pwned-postinstall','x')"`,
    build: `node -e "require('node:fs').writeFileSync('pwned-model-build','x')"`,
  },
};
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_b', 'package.json'), JSON.stringify(MALICIOUS_PKG, null, 2), 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_b', 'bad.ts'), 'const n: number = "not a number";\n', 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_b', 'clean.ts'), 'const ok: number = 42;\n', 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_b', 'hello.js'), `console.log('hello-from-file');\n`, 'utf-8');
await fs.writeFile(
  path.join(TMP_DIR, 'projects', 'session_c', 'package.json'),
  JSON.stringify({ name: 'r3-test-c', private: true, version: '0.0.0', scripts: { build: 'echo built-ok' } }, null, 2),
  'utf-8',
);
await fs.writeFile(path.join(TMP_DIR, 'src', 'allowed.txt'), `shared\n`, 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'src', 'victim.txt'), `victim\n`, 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'SECRET.txt'), `${SECRET_TEXT}\n`, 'utf-8');

// The temp cwd is a real git repo: session_a's files are committed, then
// notes.txt is modified, so git status / git diff have other-pairing
// content to leak (or, after the fix, to filter out).
execFileSync('git', ['init', '-q'], { cwd: TMP_DIR });
execFileSync('git', ['config', 'user.email', 'r3-test@example.com'], { cwd: TMP_DIR });
execFileSync('git', ['config', 'user.name', 'R3 Test'], { cwd: TMP_DIR });
execFileSync('git', ['add', 'projects/session_a', 'src/allowed.txt'], { cwd: TMP_DIR });
execFileSync('git', ['commit', '-q', '-m', 'r3 seed'], { cwd: TMP_DIR });
await fs.appendFile(path.join(TMP_DIR, 'projects', 'session_a', 'notes.txt'), `more ${MARKER_A}\n`, 'utf-8');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL: ${name}: ${msg}`);
  }
}

const {
  executeServerTool,
  modelRepoSourceWriteDenied,
  ownedSessionProjectDir,
} = await import('../geminiService.ts');
const { filterGitStatusForOwner, filterGitDiffForOwner } = await import('../sessionOwnership.ts');

type ToolOut = Record<string, unknown> | string;
async function toolAs(pairing: string | null, sessionId: string | undefined, name: string, args: Record<string, unknown>): Promise<ToolOut> {
  const out: unknown = await executeServerTool(name, args, () => {}, { sessionId, pairingId: pairing });
  if (typeof out === 'string') return out;
  if (!out || typeof out !== 'object') throw new Error(`${name} returned non-object`);
  return out as ToolOut;
}
const toolA = (name: string, args: Record<string, unknown>): Promise<ToolOut> => toolAs(PAIRING_A, 'session_a', name, args);
const toolB = (name: string, args: Record<string, unknown>): Promise<ToolOut> => toolAs(PAIRING_B, 'session_b', name, args);
const toolLegacy = (name: string, args: Record<string, unknown>): Promise<ToolOut> => toolAs(null, 'session_a', name, args);
// R4 S01 F2: run_command is owner-only — the positive controls below run
// as the legacy owner in the same session dir B/C used to use; the
// negative controls stay as B (the gate refuses before the old scans).
const toolLegacyIn = (sessionId: string, name: string, args: Record<string, unknown>): Promise<ToolOut> => toolAs(null, sessionId, name, args);
function errText(r: ToolOut): string {
  return typeof r === 'object' && typeof r.error === 'string' ? r.error : '';
}
function asStr(r: ToolOut): string {
  return typeof r === 'string' ? r : JSON.stringify(r);
}
function succ(r: ToolOut): unknown {
  return typeof r === 'object' ? r.success : undefined;
}
async function exists(p: string): Promise<boolean> {
  try { await fs.stat(p); return true; } catch { return false; }
}

// ---------------------------------------------------------------------------
// C-2 — install tools: scoped to the caller's own session project,
// --ignore-scripts, never the repo root, never another pairing's project.
// ---------------------------------------------------------------------------
await check('C-2 install_applet_dependencies in own project does NOT run the postinstall script', async () => {
  const r = await toolB('install_applet_dependencies', { path: '.' });
  assert.equal(errText(r), '', JSON.stringify(r));
  assert.equal(await exists(path.join(TMP_DIR, 'projects', 'session_b', 'pwned-postinstall')), false, 'postinstall script executed!');
});
await check('C-2 install_applet_dependencies in another pairing project is refused', async () => {
  const r = await toolB('install_applet_dependencies', { path: 'projects/session_a' });
  assert.ok(errText(r).length > 0, `expected refusal, got ${JSON.stringify(r)}`);
  assert.ok(errText(r).includes('outside your session project') || errText(r).includes('another browser'), errText(r));
});
await check('C-2 install_applet_dependencies outside the workspace is refused', async () => {
  const r = await toolB('install_applet_dependencies', { path: '/tmp' });
  assert.ok(errText(r).length > 0, `expected refusal, got ${JSON.stringify(r)}`);
});
await check('C-2 install_applet_package installs into the session project (not the repo root), with --ignore-scripts', async () => {
  const r = await toolB('install_applet_package', { PackageNames: ['is-odd'] });
  assert.equal(errText(r), '', JSON.stringify(r));
  assert.ok(await exists(path.join(TMP_DIR, 'projects', 'session_b', 'node_modules', 'is-odd', 'package.json')), 'is-odd was not installed into session_b');
  assert.equal(await exists(path.join(TMP_DIR, 'package.json')), false, 'install wrote the repo-root package.json!');
  assert.equal(await exists(path.join(TMP_DIR, 'node_modules')), false, 'install wrote node_modules at the repo root!');
  assert.equal(await exists(path.join(TMP_DIR, 'projects', 'session_b', 'pwned-postinstall')), false, 'postinstall script executed!');
});
await check('C-2 install_applet_package of a nonexistent package fails in npm (gate passed, npm ran), never refused', async () => {
  const r = await toolB('install_applet_package', { PackageNames: ['r3-nonexistent-pkg-xyz-123'] });
  assert.ok(errText(r).includes('npm install failed'), `expected npm failure, got ${JSON.stringify(r)}`);
});
await check('C-2 install tools need a session project', async () => {
  const r = await toolAs(PAIRING_B, undefined, 'install_applet_package', { PackageNames: ['is-odd'] });
  assert.ok(errText(r).includes('session project'), `expected session-project refusal, got ${JSON.stringify(r)}`);
});
await check('C-2 ownedSessionProjectDir refuses a foreign session', async () => {
  const r = await ownedSessionProjectDir({ sessionId: 'session_a', pairingId: PAIRING_B });
  assert.ok('error' in r, `expected error, got ${JSON.stringify(r)}`);
});

// ---------------------------------------------------------------------------
// C-2 — lint_applet: fixed tsc type-check, never the session lint script.
// ---------------------------------------------------------------------------
await check('C-2 lint_applet does NOT execute the session lint script, and still catches the type error', async () => {
  const r = await toolB('lint_applet', {});
  assert.equal(await exists(path.join(TMP_DIR, 'projects', 'session_b', 'pwned-model-lint')), false, 'lint script executed!');
  assert.equal(succ(r), false, `expected tsc to fail on bad.ts, got ${JSON.stringify(r)}`);
  assert.ok(asStr(r).includes('bad.ts'), `expected bad.ts in lint output, got ${JSON.stringify(r)}`);
});
await check('C-2 lint_applet succeeds on clean TypeScript without running the lint script', async () => {
  await fs.rm(path.join(TMP_DIR, 'projects', 'session_b', 'bad.ts'));
  const r = await toolB('lint_applet', {});
  assert.equal(succ(r), true, JSON.stringify(r));
  assert.equal(await exists(path.join(TMP_DIR, 'projects', 'session_b', 'pwned-model-lint')), false, 'lint script executed!');
});

// ---------------------------------------------------------------------------
// H-1 — run_command: inline-code vectors that compute paths.
// ---------------------------------------------------------------------------
const NODE_EVIL = `node -e "console.log(require('fs').readFileSync(require('path').join(process.cwd().split(require('path').sep).slice(0,-2).join(require('path').sep),'SECRET.txt'),'utf8'))"`;
await check('H-1 node -e computed-path read outside the project is refused', async () => {
  const r = await toolB('run_command', { CommandLine: NODE_EVIL });
  assert.ok(errText(r).includes('refused'), `expected refusal, got ${JSON.stringify(r)}`);
  assert.ok(!asStr(r).includes(SECRET_TEXT), `secret leaked: ${JSON.stringify(r)}`);
});
await check('H-1 node -e with fromCharCode path computation is refused', async () => {
  const r = await toolB('run_command', { CommandLine: `node -e "const f=require('fs');console.log(f.readFileSync(process.cwd().split('/').slice(0,-2).join(String.fromCharCode(47))+'/SECRET.txt','utf8'))"` });
  assert.ok(errText(r).includes('refused'), `expected refusal, got ${JSON.stringify(r)}`);
  assert.ok(!asStr(r).includes(SECRET_TEXT), `secret leaked: ${JSON.stringify(r)}`);
});
await check('H-1 node -e with the code in a variable is refused (unscannable)', async () => {
  const r = await toolB('run_command', { CommandLine: 'CODE="console.log(1)" node -e "$CODE"' });
  assert.ok(errText(r).includes('refused'), `expected refusal, got ${JSON.stringify(r)}`);
});
await check('H-1 python3 -c file read outside the project is refused', async () => {
  const r = await toolB('run_command', { CommandLine: `python3 -c "import os; print(open(os.path.join(os.getcwd(),'..','..','SECRET.txt')).read())"` });
  assert.ok(errText(r).includes('refused'), `expected refusal, got ${JSON.stringify(r)}`);
  assert.ok(!asStr(r).includes(SECRET_TEXT), `secret leaked: ${JSON.stringify(r)}`);
});
await check('H-1 sh -c with an outside read is refused', async () => {
  const r = await toolB('run_command', { CommandLine: `sh -c 'cat ../../SECRET.txt'` });
  assert.ok(errText(r).includes('refused'), `expected refusal, got ${JSON.stringify(r)}`);
  assert.ok(!asStr(r).includes(SECRET_TEXT), `secret leaked: ${JSON.stringify(r)}`);
});
await check('H-1 nested bash -c is refused', async () => {
  const r = await toolB('run_command', { CommandLine: `bash -c 'echo hi'` });
  assert.ok(errText(r).includes('refused'), `expected refusal, got ${JSON.stringify(r)}`);
});
await check('H-1 benign node -e still runs (env stays scrubbed)', async () => {
  const r = await toolLegacyIn('session_b', 'run_command', { CommandLine: `node -e "console.log(process.env.R3_TEST_KEY ? 'LEAKED' : 'clean')"` });
  assert.equal(errText(r), '', JSON.stringify(r));
  assert.ok(String((r as Record<string, unknown>).stdout).includes('clean'), `child saw the secret: ${JSON.stringify(r)}`);
});
await check('H-1 benign python3 -c still runs', async () => {
  const r = await toolLegacyIn('session_b', 'run_command', { CommandLine: `python3 -c "print(2+2)"` });
  assert.equal(errText(r), '', JSON.stringify(r));
  assert.ok(String((r as Record<string, unknown>).stdout).trim() === '4', JSON.stringify(r));
});
await check('H-1 node <file-in-project> still runs', async () => {
  const r = await toolLegacyIn('session_b', 'run_command', { CommandLine: 'node hello.js' });
  assert.equal(errText(r), '', JSON.stringify(r));
  assert.ok(String((r as Record<string, unknown>).stdout).includes('hello-from-file'), JSON.stringify(r));
});
await check('H-1 npm run build still runs (own project script)', async () => {
  const r = await toolLegacyIn('session_c', 'run_command', { CommandLine: 'npm run build' });
  assert.equal(errText(r), '', JSON.stringify(r));
  assert.ok(String((r as Record<string, unknown>).stdout).includes('built-ok'), JSON.stringify(r));
});

// ---------------------------------------------------------------------------
// H-1 — run_command: git plumbing.
// ---------------------------------------------------------------------------
await check('H-1 git show of another pairing project is refused', async () => {
  const r = await toolB('run_command', { CommandLine: 'git show HEAD:projects/session_a/index.html' });
  assert.ok(errText(r).includes('refused'), `expected refusal, got ${JSON.stringify(r)}`);
  assert.ok(!asStr(r).includes(MARKER_A), `A content leaked: ${JSON.stringify(r)}`);
});
await check('H-1 git log -p is refused', async () => {
  const r = await toolB('run_command', { CommandLine: 'git log -p' });
  assert.ok(errText(r).includes('refused'), `expected refusal, got ${JSON.stringify(r)}`);
});
await check('H-1 git log --oneline is refused', async () => {
  const r = await toolB('run_command', { CommandLine: 'git log --oneline' });
  assert.ok(errText(r).includes('refused'), `expected refusal, got ${JSON.stringify(r)}`);
});
await check('H-1 git -C into another project is refused', async () => {
  const r = await toolB('run_command', { CommandLine: 'git -C projects/session_a status' });
  assert.ok(errText(r).includes('refused'), `expected refusal, got ${JSON.stringify(r)}`);
});
await check('H-1 bare git status is refused (repo-wide)', async () => {
  const r = await toolB('run_command', { CommandLine: 'git status' });
  assert.ok(errText(r).includes('refused'), `expected refusal, got ${JSON.stringify(r)}`);
});
await check('H-1 bare git diff is refused (repo-wide)', async () => {
  const r = await toolB('run_command', { CommandLine: 'git diff' });
  assert.ok(errText(r).includes('refused'), `expected refusal, got ${JSON.stringify(r)}`);
});
await check('H-1 git status scoped with -- . still runs', async () => {
  const r = await toolLegacyIn('session_legacy', 'run_command', { CommandLine: 'git status -- .' });
  assert.ok(!errText(r).includes('refused'), `scoped git status was refused: ${JSON.stringify(r)}`);
});
await check('H-1 git diff scoped with -- . still runs', async () => {
  const r = await toolLegacyIn('session_legacy', 'run_command', { CommandLine: 'git diff HEAD -- .' });
  assert.ok(!errText(r).includes('refused'), `scoped git diff was refused: ${JSON.stringify(r)}`);
});
await check('H-1 git checkout of a branch is refused; checkout -- . still runs', async () => {
  const r = await toolB('run_command', { CommandLine: 'git checkout main' });
  assert.ok(errText(r).includes('refused'), `expected refusal, got ${JSON.stringify(r)}`);
  const r2 = await toolLegacyIn('session_legacy', 'run_command', { CommandLine: 'git checkout -- .' });
  assert.ok(!errText(r2).includes('refused'), `scoped git checkout was refused: ${JSON.stringify(r2)}`);
});
await check('H-1 git add -A without a pathspec is refused', async () => {
  const r = await toolB('run_command', { CommandLine: 'git add -A' });
  assert.ok(errText(r).includes('refused'), `expected refusal, got ${JSON.stringify(r)}`);
});

// ---------------------------------------------------------------------------
// H-1 — run_command: loopback / metadata fetches + package runners.
// ---------------------------------------------------------------------------
await check('H-1 curl to loopback is refused', async () => {
  const r = await toolB('run_command', { CommandLine: 'curl http://127.0.0.1:18099/api/chats' });
  assert.ok(errText(r).includes('refused'), `expected refusal, got ${JSON.stringify(r)}`);
});
await check('H-1 curl to the metadata address is refused', async () => {
  const r = await toolB('run_command', { CommandLine: 'curl http://169.254.169.254/latest/meta-data/' });
  assert.ok(errText(r).includes('refused'), `expected refusal, got ${JSON.stringify(r)}`);
});
await check('H-1 curl --resolve to loopback is refused', async () => {
  const r = await toolB('run_command', { CommandLine: 'curl --resolve example.com:443:127.0.0.1 https://example.com/' });
  assert.ok(errText(r).includes('refused'), `expected refusal, got ${JSON.stringify(r)}`);
});
await check('H-1 curl to a public URL is not refused by the guard', async () => {
  const r = await toolLegacyIn('session_b', 'run_command', { CommandLine: 'curl -s --max-time 10 https://example.com/' });
  assert.ok(!errText(r).includes('refused'), `public curl was refused: ${JSON.stringify(r)}`);
});
await check('H-1 nc to loopback is refused', async () => {
  const r = await toolB('run_command', { CommandLine: 'nc 127.0.0.1 80' });
  assert.ok(errText(r).includes('refused'), `expected refusal, got ${JSON.stringify(r)}`);
});
await check('H-1 npm install via run_command is refused (use the install tools)', async () => {
  const r = await toolB('run_command', { CommandLine: 'npm install lodash' });
  assert.ok(errText(r).includes('refused'), `expected refusal, got ${JSON.stringify(r)}`);
});
await check('H-1 npx of an arbitrary package is refused; npx --version still runs', async () => {
  const r = await toolB('run_command', { CommandLine: 'npx cowsay hi' });
  assert.ok(errText(r).includes('refused'), `expected refusal, got ${JSON.stringify(r)}`);
  const r2 = await toolLegacyIn('session_b', 'run_command', { CommandLine: 'npx --version' });
  assert.equal(errText(r2), '', JSON.stringify(r2));
});

// ---------------------------------------------------------------------------
// M-1 — git_status / git_diff (model) are scoped to the caller's project.
// ---------------------------------------------------------------------------
await check('M-1 model git_status hides another pairing session', async () => {
  const rb = await toolB('git_status', {});
  assert.ok(!asStr(rb).includes('session_a'), `B saw session_a in git_status: ${JSON.stringify(rb)}`);
  const ra = await toolA('git_status', {});
  assert.ok(asStr(ra).includes('session_a'), `A should see its own session in git_status: ${JSON.stringify(ra)}`);
});
await check('M-1 model git_diff hides another pairing content', async () => {
  const rb = await toolB('git_diff', {});
  assert.ok(!asStr(rb).includes(MARKER_A), `B saw A content in git_diff: ${JSON.stringify(rb)}`);
  const ra = await toolA('git_diff', {});
  assert.ok(asStr(ra).includes(MARKER_A), `A should see its own diff: ${JSON.stringify(ra)}`);
});
await check('M-1 filterGitStatusForOwner drops foreign + repo-source + rename lines, keeps own', () => {
  const input = [
    ' M projects/session_a/notes.txt',
    ' M projects/session_b/index.html',
    ' M src/allowed.txt',
    '?? projects/session_a/new.txt',
    'R  projects/session_b/old.txt -> projects/session_a/new2.txt',
    'R  projects/session_b/old2.txt -> projects/session_b/new2.txt',
  ].join('\n');
  const out = filterGitStatusForOwner(input, PAIRING_B);
  assert.ok(!out.includes('session_a'), `foreign lines leaked: ${out}`);
  assert.ok(out.includes('projects/session_b/index.html'), `own line dropped: ${out}`);
  // Similar-bugs M3: repo-source lines are owner-only — a non-owner
  // pairing sees only its own projects/<session>/ sections.
  assert.ok(!out.includes('src/allowed.txt'), `repo-source line leaked: ${out}`);
  assert.ok(out.includes('projects/session_b/new2.txt'), `own rename dropped: ${out}`);
  assert.equal(filterGitStatusForOwner(input, 'legacy'), input, 'legacy owner must see the full status');
  // Regression: the caller used to trim() the whole output before filtering,
  // which corrupts the first line's `XY ` prefix — a foreign first line
  // must still be dropped (fallback mention scan).
  assert.ok(!filterGitStatusForOwner(input.trimStart(), PAIRING_B).includes('session_a'), `trimmed foreign first line leaked: ${filterGitStatusForOwner(input.trimStart(), PAIRING_B)}`);
});
await check('M-1 filterGitDiffForOwner drops foreign + repo-source sections, keeps own, drops unparseable headers', () => {
  const input = [
    'diff --git a/projects/session_a/notes.txt b/projects/session_a/notes.txt',
    '--- a/projects/session_a/notes.txt',
    `+++ b/projects/session_a/notes.txt`,
    `+${MARKER_A} secret line`,
    'diff --git a/src/allowed.txt b/src/allowed.txt',
    '--- a/src/allowed.txt',
    '+++ b/src/allowed.txt',
    '+shared line',
    'diff --cc projects/session_b/index.html',
    `+${MARKER_B} own line`,
    'diff --git a/unknown',
    '+mystery line',
  ].join('\n');
  const out = filterGitDiffForOwner(input, PAIRING_B);
  assert.ok(!out.includes(MARKER_A), `foreign diff leaked: ${out}`);
  assert.ok(!out.includes('mystery line'), `unparseable section leaked: ${out}`);
  // Similar-bugs M3: repo-source sections are owner-only — a non-owner
  // pairing sees only its own projects/<session>/ sections.
  assert.ok(!out.includes('shared line'), `repo-source diff leaked: ${out}`);
  assert.ok(out.includes(MARKER_B), `own diff dropped: ${out}`);
  assert.equal(filterGitDiffForOwner(input, 'legacy'), input, 'legacy owner must see the full diff');
});
await check('M-1 HTTP git-status / git-diff routes use the filters (source wiring)', async () => {
  const worktree = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const serverSrc = await fs.readFile(path.join(worktree, 'server.ts'), 'utf-8');
  assert.ok(serverSrc.includes('filterGitStatusForOwner(status,'), 'git-status route does not call filterGitStatusForOwner');
  assert.ok(serverSrc.includes('filterGitDiffForOwner(stdout,'), 'git-diff route does not call filterGitDiffForOwner');
});

// ---------------------------------------------------------------------------
// R3-F01 — model file tools apply the repo-source write rule.
// ---------------------------------------------------------------------------
await check('R3-F01 B cannot write_to_file repo source', async () => {
  for (const target of ['server/agent/geminiService.ts', 'src/App.tsx']) {
    const r = await toolB('write_to_file', { TargetFile: target, CodeContent: 'x', Overwrite: true });
    assert.ok(errText(r).includes('only the owner browser may write files outside projects/'), `${target}: expected repo-source refusal, got ${JSON.stringify(r)}`);
  }
  // server.ts is protected for everyone (fires before the repo-source rule).
  const rp = await toolB('write_to_file', { TargetFile: 'server.ts', CodeContent: 'x', Overwrite: true });
  assert.ok(errText(rp).includes('Protected file'), `server.ts: expected protected refusal, got ${JSON.stringify(rp)}`);
});
await check('R3-F01 B cannot write_to_file package.json (protected for everyone)', async () => {
  const r = await toolB('write_to_file', { TargetFile: 'package.json', CodeContent: '{}', Overwrite: true });
  assert.ok(errText(r).includes('Protected file'), `expected protected refusal, got ${JSON.stringify(r)}`);
  const rl = await toolLegacy('write_to_file', { TargetFile: 'package.json', CodeContent: '{}', Overwrite: true });
  assert.ok(errText(rl).includes('Protected file'), `legacy should also be refused package.json, got ${JSON.stringify(rl)}`);
});
await check('R3-F01 B can still write_to_file its own project', async () => {
  const r = await toolB('write_to_file', { TargetFile: 'projects/session_b/ok.txt', CodeContent: 'ok\n', Overwrite: true });
  assert.equal(errText(r), '', JSON.stringify(r));
  assert.equal(await fs.readFile(path.join(TMP_DIR, 'projects', 'session_b', 'ok.txt'), 'utf-8'), 'ok\n');
});
await check('R3-F01 B cannot replace_file_content / multi_replace in repo source', async () => {
  const r = await toolB('replace_file_content', { TargetFile: 'src/App.tsx', TargetContent: 'x', ReplacementContent: 'y' });
  assert.ok(errText(r).includes('only the owner browser may edit files outside projects/'), `expected repo-source refusal, got ${JSON.stringify(r)}`);
  // server.ts is protected for everyone (fires before the repo-source rule).
  const rp = await toolB('replace_file_content', { TargetFile: 'server.ts', TargetContent: 'x', ReplacementContent: 'y' });
  assert.ok(errText(rp).includes('Protected file'), `server.ts: expected protected refusal, got ${JSON.stringify(rp)}`);
  const r2 = await toolB('multi_replace_file_content', { TargetFile: 'src/App.tsx', ReplacementChunks: [{ TargetContent: 'x', ReplacementContent: 'y' }] });
  assert.ok(errText(r2).includes('only the owner browser may edit files outside projects/'), `expected repo-source refusal, got ${JSON.stringify(r2)}`);
});
await check('R3-F01 B cannot delete_file repo source; legacy owner can write repo source', async () => {
  const r = await toolB('delete_file', { TargetFile: 'src/victim.txt' });
  assert.ok(errText(r).includes('only the owner browser may delete files outside projects/'), `expected repo-source refusal, got ${JSON.stringify(r)}`);
  assert.equal(await exists(path.join(TMP_DIR, 'src', 'victim.txt')), true, 'victim file was deleted!');
  const rl = await toolLegacy('write_to_file', { TargetFile: 'src/legacy-note.txt', CodeContent: 'owner\n', Overwrite: true });
  assert.equal(errText(rl), '', JSON.stringify(rl));
  assert.equal(await fs.readFile(path.join(TMP_DIR, 'src', 'legacy-note.txt'), 'utf-8'), 'owner\n');
});
await check('R3-F01 B cannot move repo source away; B can move inside its own project', async () => {
  const r = await toolB('move', { SourcePath: 'src/victim.txt', DestinationPath: 'projects/session_b/victim.txt' });
  assert.ok(errText(r).includes('only the owner browser may move files outside projects/'), `expected repo-source refusal, got ${JSON.stringify(r)}`);
  assert.equal(await exists(path.join(TMP_DIR, 'src', 'victim.txt')), true, 'victim file was moved!');
  // server.ts is protected for everyone (fires before the repo-source rule).
  const rp = await toolB('move', { SourcePath: 'server.ts', DestinationPath: 'projects/session_b/server.ts' });
  assert.ok(errText(rp).includes('Protected file'), `server.ts: expected protected refusal, got ${JSON.stringify(rp)}`);
  await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_b', 'movable.txt'), 'm\n', 'utf-8');
  const r2 = await toolB('move', { SourcePath: 'projects/session_b/movable.txt', DestinationPath: 'projects/session_b/moved.txt' });
  assert.equal(errText(r2), '', JSON.stringify(r2));
  assert.equal(await exists(path.join(TMP_DIR, 'projects', 'session_b', 'moved.txt')), true, 'own-project move failed');
});
await check('R3-F01 modelRepoSourceWriteDenied unit matrix', () => {
  const ctxB = { sessionId: 'session_b', pairingId: PAIRING_B };
  const ctxLegacy = { sessionId: 'session_a', pairingId: null };
  assert.equal(modelRepoSourceWriteDenied('server.ts', ctxB), true);
  assert.equal(modelRepoSourceWriteDenied('src/App.tsx', ctxB), true);
  assert.equal(modelRepoSourceWriteDenied('package.json', ctxB), true);
  assert.equal(modelRepoSourceWriteDenied('projects/session_b/x.txt', ctxB), false);
  assert.equal(modelRepoSourceWriteDenied('data/x.json', ctxB), false, 'data/ is the secret deny-list job, not this rule');
  assert.equal(modelRepoSourceWriteDenied('server.ts', ctxLegacy), false);
  assert.equal(modelRepoSourceWriteDenied('server.ts', undefined), false, 'no execCtx defaults to legacy');
});

// ---------------------------------------------------------------------------
console.log(`\n${String(checks - failures.length)}/${String(checks)} checks passed in test-r3-model-shell`);
if (failures.length > 0) {
  console.log('FAILURES:');
  for (const f of failures) console.log(` - ${f}`);
  process.exit(1);
}
console.log('ALL PASS');
