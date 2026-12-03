/**
 * Tests for Item 6 (chunked axe-core runtime accessibility scan + ~57% WCAG caveat + 1-round repair cap).
 * Run: npx tsx server/agent/__tests__/test-axe-scan.ts
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

process.env.GEMINI_API_KEYS = 'AIzaFAKEKEYONE';
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.OPENROUTER_API_KEY;
delete process.env.BROWSER_WORKER_URL;
delete process.env.BROWSER_WORKER_KEY;

import {
  AXE_MAX_EVAL_EXPR_CHARS,
  WCAG_AUTOMATED_CAVEAT,
  buildAxeEvaluateExpressions,
  formatAxeViolationFindings,
  getAxeSourcePath,
  parseAxeEvaluateResult,
  runAxeAccessibilityScan,
} from '../axeScan.ts';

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

await check('No @axe-core/playwright dependency and no axe-core bundled into user templates', () => {
  const pkgRaw = fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf-8');
  assert.ok(!pkgRaw.includes('@axe-core/playwright'), '@axe-core/playwright must never be added');
  assert.ok(pkgRaw.includes('"axe-core"'), 'axe-core devDependency must exist');

  const axeScanSrc = fs.readFileSync(path.resolve(process.cwd(), 'server', 'agent', 'axeScan.ts'), 'utf-8');
  assert.ok(!/(?:from|require)\s*\(?['"]@axe-core\/playwright/.test(axeScanSrc), 'axeScan.ts must not import @axe-core/playwright');

  const templatePkg = fs.readFileSync(
    path.resolve(process.cwd(), 'server', 'agent', 'templates', 'shadcn-admin', 'package.json'),
    'utf-8',
  );
  assert.ok(!templatePkg.includes('axe-core'), 'templates must not bundle axe-core');
});

await check('buildAxeEvaluateExpressions keeps every expression under 4000 chars and round-trips real axe.min.js', () => {
  const exprs = buildAxeEvaluateExpressions();
  assert.ok(exprs.length >= 20, `expected chunked expressions, got ${String(exprs.length)}`);

  for (let i = 0; i < exprs.length; i++) {
    assert.ok(
      exprs[i].length <= AXE_MAX_EVAL_EXPR_CHARS,
      `expression #${String(i)} exceeded ${String(AXE_MAX_EVAL_EXPR_CHARS)} chars: ${String(exprs[i].length)}`,
    );
    assert.ok(exprs[i].length < 4000, `expression #${String(i)} exceeded worker 4000-char hard limit`);
  }

  // Extract pushed base64 chunks and verify exact gzip decompression back to disk axe.min.js
  const chunks: string[] = [];
  for (let i = 1; i < exprs.length - 1; i++) {
    const m = exprs[i].match(/window\.__nxAxeChunks\.push\("([A-Za-z0-9+/=]+)"\)/);
    assert.ok(m, `chunk expression #${String(i)} did not match expected format`);
    chunks.push(m[1]);
  }
  const gunzipped = zlib.gunzipSync(Buffer.from(chunks.join(''), 'base64')).toString('utf-8');
  const diskAxe = fs.readFileSync(getAxeSourcePath(), 'utf-8');
  assert.equal(gunzipped, diskAxe, 'decompressed chunks must match axe.min.js byte-for-byte');
});

await check('parseAxeEvaluateResult filters critical/serious only and drops moderate/minor', () => {
  const parsed = parseAxeEvaluateResult({
    result: JSON.stringify({
      totalViolations: 3,
      violations: [
        { id: 'color-contrast', impact: 'serious', help: 'Insufficient contrast', nodesCount: 2, nodes: [{ target: ['.btn'], failureSummary: '4.1:1' }] },
        { id: 'image-alt', impact: 'critical', help: 'Images must have alternate text', nodesCount: 1, nodes: [{ target: ['img.hero'], failureSummary: 'No alt' }] },
        { id: 'region', impact: 'moderate', help: 'Content should be in landmarks', nodesCount: 1, nodes: [{ target: ['div'], failureSummary: 'No main' }] },
        { id: 'heading-order', impact: 'minor', help: 'Heading levels skipped', nodesCount: 1, nodes: [{ target: ['h4'], failureSummary: 'h1 -> h4' }] },
      ],
    }),
  });

  assert.equal(parsed.totalViolations, 3);
  assert.equal(parsed.violations.length, 2, 'only critical & serious must pass filter');
  assert.deepEqual(parsed.violations.map((v) => v.id), ['color-contrast', 'image-alt']);

  const bullets = formatAxeViolationFindings(parsed.violations);
  assert.equal(bullets.length, 2);
  assert.ok(bullets[0].includes('Accessibility (serious, color-contrast)'));
  assert.ok(bullets[1].includes('Accessibility (critical, image-alt)'));
});

await check('runAxeAccessibilityScan degrades gracefully when worker is unconfigured', async () => {
  const res = await runAxeAccessibilityScan('https://example.test/index.html', { pairingId: null });
  assert.equal(res.ran, false);
  assert.equal(res.violations.length, 0);
  assert.match(res.caveat, /~57% of WCAG/);
  assert.equal(res.caveat, WCAG_AUTOMATED_CAVEAT);
});

await check('runAxeAccessibilityScan executes chunked evaluate lifecycle and always closes live session', async () => {
  const evalCalls: string[] = [];
  let closedId = '';
  const totalExprs = buildAxeEvaluateExpressions().length;

  const res = await runAxeAccessibilityScan(
    'https://example.test/index.html',
    { pairingId: 'pair-1' },
    {
      pingFn: () => Promise.resolve(true),
      sessionStarter: () => Promise.resolve({ id: 'live-axe-sess-1' }),
      sessionAction: (_sid, action, payload) => {
        assert.equal(action, 'evaluate');
        const expr = typeof payload.expression === 'string' ? payload.expression : '';
        evalCalls.push(expr);
        if (evalCalls.length === totalExprs) {
          return Promise.resolve({
            result: JSON.stringify({
              totalViolations: 1,
              violations: [
                {
                  id: 'button-name',
                  impact: 'critical',
                  help: 'Buttons must have discernible text',
                  nodesCount: 1,
                  nodes: [{ target: ['button.icon-only'], failureSummary: 'Empty button' }],
                },
              ],
            }),
          });
        }
        return Promise.resolve({ result: true });
      },
      sessionCloser: (sid) => {
        closedId = sid;
        return Promise.resolve(true);
      },
    },
  );

  assert.equal(res.ran, true);
  assert.equal(evalCalls.length, totalExprs);
  assert.equal(closedId, 'live-axe-sess-1', 'live session must be closed in finally');
  assert.equal(res.violations.length, 1);
  assert.equal(res.violations[0].id, 'button-name');
  assert.match(res.caveat, /~57% of WCAG/);
});

await check('apiOrchestrator runVisualQA enforces max 1 axe repair round and passes ~57% WCAG caveat to verifyBuiltSite', () => {
  const orchSrc = fs.readFileSync(path.resolve(process.cwd(), 'server', 'agent', 'apiOrchestrator.ts'), 'utf-8');
  assert.ok(orchSrc.includes('execCtx.axeRepairTriggered'), 'orchestrator must bound axe repair to 1 round');
  assert.ok(orchSrc.includes('execCtx.axeCaveatNote'), 'orchestrator must propagate ~57% WCAG caveat into verifyBuiltSite');
  assert.match(WCAG_AUTOMATED_CAVEAT, /~57% of WCAG/);
});

if (failures.length > 0) {
  console.error(`\ntest-axe-scan: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`\ntest-axe-scan: all ${String(checks)} checks passed.`);
