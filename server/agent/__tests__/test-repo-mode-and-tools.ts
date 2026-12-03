// Verification suite for the 5 AI-Studio / Termux coding upgrades:
//   1. Full repo clone via cloneRepoViaGitCli (>200 files, preserves src/, strips .git & .env)
//   2. Dedicated run_build & run_tests tools (+ owner-only gating)
//   3. Comprehensive github-import-migration skill
//   4. Extended repo repair loop (REPO_MAX_REPAIR_ROUNDS = 6)
//   5. "Work on Repo" ('repo') mode routing, prompt, and intent classification
//
// Run: npx tsx server/agent/__tests__/test-repo-mode-and-tools.ts
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';

const { cloneRepoViaGitCli } = await import('../nexusTools.ts');
const {
  CORE_TOOL_NAMES,
  OWNER_ONLY_CORE_TOOLS,
  serverTools,
  runProjectBuild,
  runProjectTests,
  executeServerTool,
} = await import('../geminiService.ts');
const { CODER_TOOL_NAMES, TESTER_TOOL_NAMES } = await import('../roleTools.ts');
const { getSkillByName } = await import('../skillsRegistry.ts');
const {
  MAX_VERIFY_CHEAP_RETRIES,
  REPO_MAX_REPAIR_ROUNDS,
  escalationDecision,
  finalCheckGiveUpDecision,
  verifyRepairPrompt,
} = await import('../verifyEscalation.ts');
const { modeTurnTask } = await import('../llmClient.ts');
const { isRepoWorkPrompt, classifyIntentLocal } = await import('../intentGate.ts');
const { getNexusSystemInstruction } = await import('../websiteDeployer.ts');
const { setPairingRegistryFileForTests, registerPairing } = await import('../pairingRegistry.ts');
const { verifyTurnBuild, sessionHasRepoProject } = await import('../apiOrchestrator.ts');

let checks = 0;
const failures: string[] = [];

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-repo-test-'));

try {
  // -------------------------------------------------------------------------
  // 1. Full repo git clone (no 200-file / 10MB cap, strips .git & secrets)
  // -------------------------------------------------------------------------
  await check('cloneRepoViaGitCli clones >220 files with src/, strips .git & .env', async () => {
    const bareDir = path.join(tmpRoot, 'upstream.git');
    const workDir = path.join(tmpRoot, 'work');
    const destDir = path.join(tmpRoot, 'cloned');

    await execFileAsync('git', ['init', '--bare', bareDir]);
    await execFileAsync('git', ['init', workDir]);
    await execFileAsync('git', ['-C', workDir, 'config', 'user.email', 'test@example.com']);
    await execFileAsync('git', ['-C', workDir, 'config', 'user.name', 'Test User']);

    await fs.mkdir(path.join(workDir, 'src', 'components'), { recursive: true });
    await fs.writeFile(path.join(workDir, 'package.json'), JSON.stringify({ name: 'big-app', version: '1.0.0' }), 'utf-8');
    await fs.writeFile(path.join(workDir, 'src', 'App.tsx'), 'export function App() { return null; }\n', 'utf-8');
    await fs.writeFile(path.join(workDir, '.env'), 'SECRET_KEY=must_be_stripped\n', 'utf-8');

    // Write 225 files so we exceed the old 200-file cap.
    for (let i = 0; i < 225; i++) {
      await fs.writeFile(
        path.join(workDir, 'src', 'components', `Comp${String(i)}.ts`),
        `export const id_${String(i)} = ${String(i)};\n`,
        'utf-8',
      );
    }

    await execFileAsync('git', ['-C', workDir, 'add', '.']);
    await execFileAsync('git', ['-C', workDir, 'commit', '-m', 'init']);
    await execFileAsync('git', ['-C', workDir, 'remote', 'add', 'origin', bareDir]);
    await execFileAsync('git', ['-C', workDir, 'push', 'origin', 'HEAD:main']);

    const res = await cloneRepoViaGitCli({
      cloneUrl: bareDir,
      destDir,
      branch: 'main',
    });

    assert.ok(res.importedFiles.length >= 227, `expected >=227 imported files, got ${String(res.importedFiles.length)}`);
    assert.ok(res.importedFiles.includes('src/App.tsx'), 'src/App.tsx must be imported');
    assert.ok(res.importedFiles.includes('package.json'), 'package.json must be imported');
    assert.ok(res.skipped.some((s) => s.includes('.env')), '.env must be reported in skipped');

    const envExists = await fs.stat(path.join(destDir, '.env')).then(() => true).catch(() => false);
    const gitExists = await fs.stat(path.join(destDir, '.git')).then(() => true).catch(() => false);
    const srcAppExists = await fs.stat(path.join(destDir, 'src', 'App.tsx')).then(() => true).catch(() => false);
    assert.equal(envExists, false, '.env must be stripped from cloned directory');
    assert.equal(gitExists, false, '.git must be stripped from cloned directory');
    assert.equal(srcAppExists, true, 'src/App.tsx must exist in cloned directory');
  });

  // -------------------------------------------------------------------------
  // 2. Dedicated run_build & run_tests tools + owner-only guard
  // -------------------------------------------------------------------------
  await check('run_build & run_tests registered in CORE, serverTools, roleTools, and OWNER_ONLY_CORE_TOOLS', () => {
    for (const name of ['run_build', 'run_tests']) {
      assert.ok(CORE_TOOL_NAMES.has(name), `CORE_TOOL_NAMES must have ${name}`);
      assert.ok(OWNER_ONLY_CORE_TOOLS.has(name), `OWNER_ONLY_CORE_TOOLS must have ${name}`);
      assert.ok(CODER_TOOL_NAMES.has(name), `CODER_TOOL_NAMES must have ${name}`);
      assert.ok(TESTER_TOOL_NAMES.has(name), `TESTER_TOOL_NAMES must have ${name}`);
      assert.ok(serverTools.some((t) => t.name === name), `serverTools must declare ${name}`);
    }
  });

  await check('runProjectBuild & runProjectTests pass/fail/skip cleanly on projects', async () => {
    const passProj = path.join(tmpRoot, 'proj-pass');
    await fs.mkdir(passProj, { recursive: true });
    await fs.writeFile(path.join(passProj, 'index.js'), 'export const add = (a, b) => a + b;\n', 'utf-8');
    await fs.writeFile(
      path.join(passProj, 'app.test.mjs'),
      "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => assert.equal(1 + 1, 2));\n",
      'utf-8',
    );
    await fs.writeFile(
      path.join(passProj, 'package.json'),
      JSON.stringify({
        name: 'proj-pass',
        type: 'module',
        scripts: {
          build: 'node --check index.js',
          test: 'node --test app.test.mjs',
        },
      }),
      'utf-8',
    );

    const bOk = await runProjectBuild(passProj);
    assert.equal(bOk.success, true, `expected build pass: ${JSON.stringify(bOk)}`);
    const tOk = await runProjectTests(passProj);
    assert.equal(tOk.success, true, `expected tests pass: ${JSON.stringify(tOk)}`);

    const failProj = path.join(tmpRoot, 'proj-fail');
    await fs.mkdir(failProj, { recursive: true });
    await fs.writeFile(path.join(failProj, 'broken.js'), 'const x = (;\n', 'utf-8');
    await fs.writeFile(
      path.join(failProj, 'fail.test.mjs'),
      "import test from 'node:test'; import assert from 'node:assert/strict'; test('bad', () => assert.equal(1, 2));\n",
      'utf-8',
    );
    await fs.writeFile(
      path.join(failProj, 'package.json'),
      JSON.stringify({
        name: 'proj-fail',
        type: 'module',
        scripts: {
          build: 'node --check broken.js',
          test: 'node --test fail.test.mjs',
        },
      }),
      'utf-8',
    );

    const bFail = await runProjectBuild(failProj);
    assert.equal(bFail.success, false, 'broken syntax must fail runProjectBuild');
    assert.ok(String(bFail.output || '').length > 0, 'failed build must include diagnostic output');

    const tFail = await runProjectTests(failProj);
    assert.equal(tFail.success, false, 'failing test must fail runProjectTests');

    const noTestProj = path.join(tmpRoot, 'proj-notest');
    await fs.mkdir(noTestProj, { recursive: true });
    await fs.writeFile(path.join(noTestProj, 'index.html'), '<!doctype html><html><body>Hi</body></html>', 'utf-8');
    const tSkip = await runProjectTests(noTestProj);
    assert.equal(tSkip.success, true);
    assert.equal(tSkip.skipped, true, 'project without tests must report skipped:true');
  });

  await check('executeServerTool refuses run_build & run_tests for non-owner pairing', async () => {
    const ownerId = 'aa'.repeat(16);
    const otherId = 'bb'.repeat(16);
    setPairingRegistryFileForTests(path.join(tmpRoot, 'pairings.json'));
    registerPairing(ownerId);
    registerPairing(otherId);
    try {
      const r1 = (await executeServerTool('run_build', { Path: '.' }, () => {}, { sessionId: 's1', pairingId: otherId })) as Record<string, unknown>;
      const r2 = (await executeServerTool('run_tests', { Path: '.' }, () => {}, { sessionId: 's1', pairingId: otherId })) as Record<string, unknown>;
      assert.match(String(r1.error || ''), /owner|pairing/i);
      assert.match(String(r2.error || ''), /owner|pairing/i);
    } finally {
      setPairingRegistryFileForTests(null);
    }
  });

  // -------------------------------------------------------------------------
  // 3. Comprehensive github-import-migration skill
  // -------------------------------------------------------------------------
  await check('github-import-migration skill covers Termux, full migration, build & tests', () => {
    const skill = getSkillByName('github-import-migration');
    assert.ok(skill, 'github-import-migration skill must exist');
    for (const token of ['github_import', 'npm', 'run_build', 'run_tests', '0.0.0.0', '3000', 'bcryptjs']) {
      assert.ok(skill.instructions.includes(token), `skill must mention ${token}`);
    }
  });

  // -------------------------------------------------------------------------
  // 4. Extended repair loop for repo mode (6 rounds vs 2 for website builds)
  // -------------------------------------------------------------------------
  await check('verifyEscalation supports REPO_MAX_REPAIR_ROUNDS=6 while preserving default 2', () => {
    assert.equal(MAX_VERIFY_CHEAP_RETRIES, 2);
    assert.equal(REPO_MAX_REPAIR_ROUNDS, 6);
    assert.equal(escalationDecision(1).step, 'cheap-retry');
    assert.equal(escalationDecision(2).step, 'escalate-openrouter');
    assert.equal(escalationDecision(3).step, 'give-up');

    assert.equal(escalationDecision(3, REPO_MAX_REPAIR_ROUNDS).step, 'escalate-openrouter');
    assert.equal(escalationDecision(6, REPO_MAX_REPAIR_ROUNDS).step, 'escalate-openrouter');
    assert.equal(escalationDecision(7, REPO_MAX_REPAIR_ROUNDS).step, 'give-up');
    assert.equal(finalCheckGiveUpDecision(2, REPO_MAX_REPAIR_ROUNDS), null);
    assert.equal(finalCheckGiveUpDecision(6, REPO_MAX_REPAIR_ROUNDS)?.step, 'give-up');
    assert.ok(verifyRepairPrompt('TS2322', 4, 6, true).includes('repair round 4/6'));
  });

  await check('verifyTurnBuild verifies real repo session via runProjectBuild & runProjectTests', async () => {
    const sessId = `repo-verify-test-${Date.now().toString(36)}`;
    const ownerId = 'cc'.repeat(16);
    const projDir = path.resolve(process.cwd(), 'projects', sessId);
    setPairingRegistryFileForTests(path.join(tmpRoot, 'pairings2.json'));
    registerPairing(ownerId);
    await fs.mkdir(projDir, { recursive: true });
    try {
      await fs.writeFile(path.join(projDir, 'ok.js'), 'export const v = 1;\n', 'utf-8');
      await fs.writeFile(
        path.join(projDir, 'package.json'),
        JSON.stringify({ name: 'sess-repo', type: 'module', scripts: { build: 'node --check ok.js', test: 'node -e "process.exit(0)"' } }),
        'utf-8',
      );
      assert.equal(await sessionHasRepoProject(sessId), true);
      const events: string[] = [];
      const okRes = await verifyTurnBuild(`/projects/${sessId}/index.html`, (d) => {
        if (typeof d.action === 'string') events.push(d.action);
      }, { sessionId: sessId, pairingId: ownerId }, { repoMode: true });
      assert.equal(okRes.ok, true, `expected verifyTurnBuild to pass: ${okRes.brief}`);
      assert.ok(events.some((e) => e.includes('Running project build check')));

      await fs.writeFile(path.join(projDir, 'ok.js'), 'export const v = (;\n', 'utf-8');
      const failRes = await verifyTurnBuild(`/projects/${sessId}/index.html`, () => {}, { sessionId: sessId, pairingId: ownerId }, { repoMode: true });
      assert.equal(failRes.ok, false, 'broken syntax must fail verifyTurnBuild');
      assert.match(failRes.brief, /Project build failed/i);
    } finally {
      setPairingRegistryFileForTests(null);
      await fs.rm(projDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  // -------------------------------------------------------------------------
  // 5. Work on Repo ('repo') mode routing, intent & system instruction
  // -------------------------------------------------------------------------
  await check('repo mode routing, Bengali/English intent detection & system prompt', () => {
    assert.equal(modeTurnTask('repo', 'Explain src/server.ts'), 'coding');
    assert.equal(isRepoWorkPrompt('রিপো নিয়ে কাজ করো'), true);
    assert.equal(isRepoWorkPrompt('Fix this imported repo build error'), true);
    assert.equal(isRepoWorkPrompt('make me a bakery landing page'), false);
    assert.equal(classifyIntentLocal('রিপো ঠিক করো এবং build চালাও'), 'task');

    const repoPrompt = getNexusSystemInstruction('repo', { repoMode: true });
    assert.ok(repoPrompt.includes('# WORK ON REPO MODE'), 'repo prompt block must render');
    assert.ok(repoPrompt.includes('github-import-migration'), 'repo prompt must reference github-import-migration');
    assert.ok(repoPrompt.includes('run_build'), 'repo prompt must reference run_build');
    assert.ok(repoPrompt.includes('run_tests'), 'repo prompt must reference run_tests');
  });
} finally {
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}

if (failures.length > 0) {
  console.error(`\nFAIL (${String(failures.length)}/${String(checks)}):\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
console.log(`PASS: test-repo-mode-and-tools (${String(checks)}/${String(checks)})`);
