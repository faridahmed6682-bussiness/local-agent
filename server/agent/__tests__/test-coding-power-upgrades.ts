/**
 * Tests for cross-file React/TS import/export/dependency/type verification,
 * compile_applet / lint_applet Sandpack support, tasks.md progress sync,
 * and multi-step continuation detection.
 * Run: npx tsx server/agent/__tests__/test-coding-power-upgrades.ts
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const origCwd = process.cwd();
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-upgrades-test-'));
fs.mkdirSync(path.join(tmpRoot, 'projects'), { recursive: true });
process.chdir(tmpRoot);

process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';

const { checkProjectImportsAndTypes } = await import('../projectTypeCheck.ts');
const { executeServerTool } = await import('../geminiService.ts');
const { verifyBuiltSite, collectSessionWorkspaceNotes, detectSessionDiskBuildStack } = await import('../apiOrchestrator.ts');
const { persistPlanFiles, syncPlanTasksProgress, getRemainingPlanTasks } = await import('../planFile.ts');
const { isMidTaskConfirmation, detectPreferredBuildStack } = await import('../intentGate.ts');
const { getNexusSystemInstruction } = await import('../websiteDeployer.ts');

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks++;
  try {
    await fn();
    console.log(`  PASS ${name}`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL ${name}: ${msg}`);
  }
}

try {
  // 1. Cross-file checker passes on valid shadcn-admin template (copied without node_modules)
  await check('checkProjectImportsAndTypes passes on valid React+TS project without node_modules', async () => {
    const validDir = path.join(tmpRoot, 'projects', 'valid-react');
    fs.mkdirSync(path.join(validDir, 'src', 'components'), { recursive: true });
    fs.writeFileSync(
      path.join(validDir, 'package.json'),
      JSON.stringify({
        name: 'valid-react',
        dependencies: {
          react: '^19.0.0',
          'react-dom': '^19.0.0',
          'lucide-react': '^0.500.0',
        },
      }),
      'utf-8',
    );
    fs.writeFileSync(
      path.join(validDir, 'src', 'components', 'Badge.tsx'),
      'import React from "react";\nexport interface BadgeProps { label: string }\nexport function Badge({ label }: BadgeProps) { return <span>{label}</span>; }\n',
      'utf-8',
    );
    fs.writeFileSync(
      path.join(validDir, 'src', 'App.tsx'),
      'import React from "react";\nimport { Home } from "lucide-react";\nimport { Badge } from "./components/Badge";\nexport default function App() { return <div><Home /><Badge label="Ready" /></div>; }\n',
      'utf-8',
    );
    fs.writeFileSync(
      path.join(validDir, 'src', 'main.tsx'),
      'import React from "react";\nimport App from "./App";\nexport const rootEl = <App />;\n',
      'utf-8',
    );

    const res = await checkProjectImportsAndTypes(validDir);
    assert.equal(res.ok, true, `expected ok=true, got issues: ${JSON.stringify(res.issues)}`);
    assert.equal(res.filesChecked, 3);
    assert.equal(res.typeCheckRan, true);
  });

  // 2. Cross-file checker catches missing import, export mismatch, unlisted dep, and TS type error
  await check('checkProjectImportsAndTypes catches missing import, export mismatch, unlisted dep, and type error', async () => {
    const brokenDir = path.join(tmpRoot, 'projects', 'broken-react');
    fs.mkdirSync(path.join(brokenDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(brokenDir, 'package.json'),
      JSON.stringify({ name: 'broken-react', dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' } }),
      'utf-8',
    );
    fs.writeFileSync(
      path.join(brokenDir, 'src', 'helper.ts'),
      'export function formatPrice(n: number): string { return `$${n}`; }\n',
      'utf-8',
    );
    fs.writeFileSync(
      path.join(brokenDir, 'src', 'App.tsx'),
      [
        'import React from "react";',
        'import { motion } from "framer-motion";',
        'import { missingSymbol } from "./helper";',
        'import MissingComp from "./MissingComp";',
        'const badCount: number = "not-a-number";',
        'export default function App() {',
        '  return <div>{missingSymbol}{badCount}<MissingComp /><motion.div /></div>;',
        '}',
      ].join('\n'),
      'utf-8',
    );

    const res = await checkProjectImportsAndTypes(brokenDir);
    assert.equal(res.ok, false);
    const codes = new Set(res.issues.map((i) => i.code));
    assert.ok(codes.has('UNLISTED_DEP'), `expected UNLISTED_DEP in ${JSON.stringify(res.issues)}`);
    assert.ok(codes.has('MISSING_NAMED_EXPORT'), `expected MISSING_NAMED_EXPORT in ${JSON.stringify(res.issues)}`);
    assert.ok(codes.has('MISSING_IMPORT'), `expected MISSING_IMPORT in ${JSON.stringify(res.issues)}`);
    assert.ok(codes.has('TS2322'), `expected TS2322 type mismatch in ${JSON.stringify(res.issues)}`);
  });

  // 3. compile_applet, lint_applet, and verifyBuiltSite enforce cross-file checks
  await check('compile_applet, lint_applet, and verifyBuiltSite catch cross-file React/TS issues cleanly', async () => {
    const compileOk = await executeServerTool('compile_applet', {}, undefined, { sessionId: 'valid-react' }) as Record<string, unknown>;
    assert.equal(compileOk.success, true, `expected valid-react compile success, got ${JSON.stringify(compileOk)}`);

    const lintOk = await executeServerTool('lint_applet', {}, undefined, { sessionId: 'valid-react' }) as Record<string, unknown>;
    assert.equal(lintOk.success, true, `expected valid-react lint success, got ${JSON.stringify(lintOk)}`);

    const compileFail = await executeServerTool('compile_applet', {}, undefined, { sessionId: 'broken-react' }) as Record<string, unknown>;
    assert.equal(compileFail.success, false, 'broken-react compile_applet must fail');
    const compileOutput = typeof compileFail.output === 'string' ? compileFail.output : '';
    assert.match(compileOutput, /UNLISTED_DEP|MISSING_IMPORT/);

    const verifyFail = await verifyBuiltSite('/projects/broken-react/index.html', () => {}, { sessionId: 'broken-react' });
    assert.equal(verifyFail.ok, false, 'verifyBuiltSite must fail on broken cross-file imports');
    assert.match(verifyFail.brief, /UNLISTED_DEP|MISSING_IMPORT|MISSING_NAMED_EXPORT/);
  });

  // 4. tasks.md progress sync & mid-task continuation recognition
  await check('syncPlanTasksProgress checks off mutated/disk files and intentGate recognizes continuation', async () => {
    const sessionId = 'plan-progress';
    const planText = [
      'ARCHITECTURE:',
      'React dashboard with sidebar and overview.',
      '',
      'FILE OPERATIONS:',
      'Write src/App.tsx and src/Sidebar.tsx.',
      '',
      'PARTS:',
      '1. Shell — files: src/App.tsx, src/Sidebar.tsx',
    ].join('\n');

    await persistPlanFiles(sessionId, 'Build dashboard', planText);
    const before = await getRemainingPlanTasks(sessionId);
    assert.deepEqual(before, ['src/App.tsx', 'src/Sidebar.tsx']);

    const afterOne = await syncPlanTasksProgress(sessionId, [`projects/${sessionId}/src/App.tsx`]);
    assert.deepEqual(afterOne, ['src/Sidebar.tsx']);

    const tasksMd = fs.readFileSync(path.join(tmpRoot, 'projects', sessionId, 'tasks.md'), 'utf-8');
    assert.match(tasksMd, /- \[x\] src\/App\.tsx/);
    assert.match(tasksMd, /- \[ \] src\/Sidebar\.tsx/);

    assert.equal(
      isMidTaskConfirmation('পরের ধাপ করো', [
        { role: 'model', text: '[📋 Remaining tasks in tasks.md (1): src/Sidebar.tsx — Reply "Continue" / "পরের ধাপ করো" to finish them.]' },
      ]),
      true,
    );
    assert.equal(
      isMidTaskConfirmation('Continue', [
        { role: 'model', text: 'Remaining tasks in tasks.md (1): src/Sidebar.tsx' },
      ]),
      true,
    );
  });

  // 5. Smart build-stack default (React+TS+Tailwind for ALL site types; plain HTML only on explicit request)
  await check('detectPreferredBuildStack routes all site types to react, explicit plain HTML to html, and preserves disk stack', async () => {
    assert.equal(detectPreferredBuildStack('build an expense tracker web app'), 'react');
    assert.equal(detectPreferredBuildStack('একটা ইনভয়েস ও হিসাব রাখার অ্যাপ বানাও'), 'react');
    assert.equal(detectPreferredBuildStack('create a SaaS analytics dashboard with charts'), 'react');
    assert.equal(detectPreferredBuildStack('build a shop admin dashboard with React'), 'react');

    assert.equal(detectPreferredBuildStack('build a landing page for an architecture studio'), 'react');
    assert.equal(detectPreferredBuildStack('একটি অনলাইন দোকান বানাও'), 'react');
    assert.equal(detectPreferredBuildStack('build a personal blog site'), 'react');
    assert.equal(detectPreferredBuildStack('build a todo app in plain html without react'), 'html');

    const reactPrompt = getNexusSystemInstruction('general', { sessionId: 's1', preferredBuildStack: 'react' });
    assert.ok(reactPrompt.includes('[ACTIVE BUILD STACK SMART DEFAULT: REACT + TYPESCRIPT + TAILWIND (SANDPACK)]'));

    const htmlPrompt = getNexusSystemInstruction('general', { sessionId: 's2', preferredBuildStack: 'html' });
    assert.ok(!htmlPrompt.includes('[ACTIVE BUILD STACK SMART DEFAULT: REACT + TYPESCRIPT + TAILWIND (SANDPACK)]'));

    // Disk project continuity: React Sandpack entry wins even when index.html coexists
    const sandpackNotes = await collectSessionWorkspaceNotes('valid-react', tmpRoot);
    assert.ok(sandpackNotes.some((n) => n.includes('React Sandpack project')), `expected React Sandpack note, got ${JSON.stringify(sandpackNotes)}`);

    fs.writeFileSync(path.join(tmpRoot, 'projects', 'valid-react', 'index.html'), '<!doctype html><html><head><title>App</title></head><body><div id="root"></div></body></html>', 'utf-8');
    assert.equal(await detectSessionDiskBuildStack('valid-react', tmpRoot), 'react');
    const sandpackWithHtmlNotes = await collectSessionWorkspaceNotes('valid-react', tmpRoot);
    assert.ok(sandpackWithHtmlNotes.some((n) => n.includes('React Sandpack project')), 'React Sandpack must win over root index.html');
  });
} finally {
  process.chdir(origCwd);
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`\n${String(failures.length)} of ${String(checks)} checks failed.`);
  process.exit(1);
}
console.log(`\nAll ${String(checks)} coding-power upgrade checks passed!`);
