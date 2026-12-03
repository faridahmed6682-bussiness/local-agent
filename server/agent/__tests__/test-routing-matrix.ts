// Tool & Skill Routing Matrix (user-supplied 2026-12-02, integrated into
// getNexusSystemInstruction) + the free missing-tool fixes that came with it:
// A20 (H24): the matrix lives in server/agent/websiteDeployer.ts
// (getNexusSystemInstruction), NOT in geminiService.ts — the audit
// premise that it lived in geminiService.ts was wrong, and the matrix
// was unverified until located. Check A below pins that location: the
// matrix text must exist in websiteDeployer.ts source, so a future move
// without updating this test fails loudly instead of silently
// un-verifying the routing contract.
//   - restart_dev_server was a FAKE unconditional success — it now really
//     re-fetches the session preview over HTTP and fails honestly when the
//     preview does not serve.
//   - move bypassed every secret guard — both ends now go through the same
//     resolveSafePath checks as delete_file.
//
// Run: npx tsx server/agent/__tests__/test-routing-matrix.ts
// Exit 0 on pass, non-zero on failure.
//
// No live APIs: global fetch is stubbed for the restart_dev_server
// preview re-fetch. The move happy-path uses a temp file in the repo
// root and removes it afterwards.
//
// Cases:
//   A. The instruction carries the routing matrix section, with the
//      reconciled wordings (max 2 repair rounds, no dev-server process,
//      local SQLite, Google Workspace "not configured", browse_resume
//      harvests the solved tab's cookies (Phase 4 — the old "carries
//      no cookies" caveat is gone by design), delete_dir guarded) — and
//      NOT the user's original "max 3 repair cycles" wording.
//   B. Every skill/tool name referenced inside the matrix section resolves:
//      skills in CODING_SKILLS_REGISTRY, tools in CORE_TOOL_NAMES.
//      CORE_TOOL_NAMES is exactly 100 (the matrix text says 100 — the two
//      must move together).
//   C. restart_dev_server is real: stubbed fetch 200 -> success with
//      httpStatus + bytes; stubbed fetch failure -> success:false (never
//      a fake success).
//   D. move guards: a secret file (.env) and a protected file (server.ts)
//      are refused; a normal temp file moves for real.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';

// Fake keys (obviously not real) — env is read at import time by the
// model-chain modules, so set it before the imports below.
process.env.GEMINI_API_KEYS = 'AIzaFAKEKEYONE';
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;
delete process.env.GEMINI_API_KEY;
process.env.FREE_LLM_API_ROUTING = 'off';
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;
delete process.env.BROWSER_WORKER_URL;
delete process.env.BROWSER_WORKER_KEY;

const { CODING_SKILLS_REGISTRY } = await import('../skillsRegistry.ts');
const { getNexusSystemInstruction } = await import('../websiteDeployer.ts');
const { CORE_TOOL_NAMES, executeServerTool } = await import('../geminiService.ts');

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const instruction = getNexusSystemInstruction('general');
const matrixStart = instruction.indexOf('# TOOL & SKILL ROUTING MATRIX');
const matrixEnd = instruction.indexOf('# THE 6-PHASE AUTONOMOUS ENGINEERING PIPELINE');
assert.ok(matrixStart >= 0, 'routing matrix section must exist');
assert.ok(matrixEnd > matrixStart, 'routing matrix must sit before the 6-phase pipeline');
const matrix = instruction.slice(matrixStart, matrixEnd);

// --- A0 (H24). The matrix lives in websiteDeployer.ts. -------------------
await check('matrix source lives in websiteDeployer.ts (H24)', async () => {
  const src = await fs.readFile(path.resolve(process.cwd(), 'server/agent/websiteDeployer.ts'), 'utf-8');
  assert.ok(src.includes('export function getNexusSystemInstruction'), 'websiteDeployer.ts must export getNexusSystemInstruction');
  assert.ok(src.includes('# TOOL & SKILL ROUTING MATRIX'), 'websiteDeployer.ts source must contain the routing matrix text');
  const geminiSrc = await fs.readFile(path.resolve(process.cwd(), 'server/agent/geminiService.ts'), 'utf-8');
  assert.ok(!geminiSrc.includes('# TOOL & SKILL ROUTING MATRIX'), 'geminiService.ts must NOT carry its own copy of the matrix (one source of truth)');
});

// --- A. Reconciled wordings present, unreconciled wording absent. --------
await check('matrix section headers exist', () => {
  for (const header of ['## SKILL ROUTING', '## TOOL ROUTING', '## GOLDEN EXECUTION ORDER']) {
    assert.ok(matrix.includes(header), `missing header: ${header}`);
  }
});

await check('repair budget is max 2 rounds, not 3', () => {
  assert.ok(matrix.includes('max 2 repair rounds'), 'matrix must say max 2 repair rounds');
  assert.ok(!matrix.includes('max 3 repair cycles'), 'matrix must NOT carry the unreconciled "max 3 repair cycles" wording');
  assert.ok(!instruction.includes('max 3 repair cycles'), 'whole instruction must not contain "max 3 repair cycles"');
});

await check('restart_dev_server described by its real behaviour', () => {
  assert.ok(matrix.includes('NO dev-server process to restart'), 'matrix must state there is no dev-server process to restart');
  assert.ok(matrix.includes('re-fetches the session preview'), 'matrix must describe the real re-fetch behaviour');
});

await check('honest caveats present', () => {
  assert.ok(matrix.includes('LOCAL SQLite'), 'cloudsql_execute_sql must be labelled LOCAL SQLite');
  assert.ok(matrix.includes('.nexus_local.db'), 'matrix must name the local SQLite file');
  assert.ok(matrix.includes('not configured'), 'Google Workspace tools must carry the "not configured" caveat');
  // Phase 4: browse_resume DOES carry cookies now — it harvests the
  // solved live tab's cookies. The old "does not carry cookies over"
  // caveat is gone by design; the residual honest limit is that with
  // no live tab open it resumes with nothing.
  assert.ok(matrix.includes('harvests that tab\'s cookies so the job resumes signed in'), 'browse_resume must say it harvests the solved tab\u2019s cookies');
  assert.ok(!matrix.includes('does not carry cookies over'), 'the matrix must NOT carry the stale no-cookies caveat');
  assert.ok(matrix.includes('guarded'), 'delete_dir must be described as guarded');
});

// --- B. Every referenced name resolves. ----------------------------------
await check('CORE_TOOL_NAMES is exactly 102', () => {
  assert.strictEqual(CORE_TOOL_NAMES.size, 102, `CORE_TOOL_NAMES must be 102, got ${String(CORE_TOOL_NAMES.size)}`);
  assert.ok(matrix.includes('102 core tools'), 'matrix text must say 102 core tools');
});

await check('every skill/tool name in the matrix resolves', () => {
  const skillNames = new Set(CODING_SKILLS_REGISTRY.map((s) => s.name));
  // Backticked names that look like identifiers (filters out paths like
  // projects/<session>/index.html, .nexus_local.db, GOOGLE_OAUTH_*).
  const referenced = new Set<string>();
  for (const m of matrix.matchAll(/`([a-z][a-z0-9_-]+)`/g)) referenced.add(m[1]);
  // `cd` is a shell builtin named in "NEVER `cd`", not a skill/tool name.
  referenced.delete('cd');
  const missing: string[] = [];
  for (const name of referenced) {
    if (!skillNames.has(name) && !CORE_TOOL_NAMES.has(name)) missing.push(name);
  }
  assert.deepStrictEqual(missing, [], `unresolvable names in the matrix: ${missing.join(', ')}`);
  assert.ok(referenced.size >= 100, `expected 100+ referenced names, got ${String(referenced.size)}`);
});

// --- C. restart_dev_server is real now. -----------------------------------
const realFetch = globalThis.fetch;
try {
  await check('restart_dev_server returns the real preview status', async () => {
    globalThis.fetch = () => Promise.resolve(new Response('<html><title>t</title></html>', { status: 200 }));
    const result = await executeServerTool('restart_dev_server', {}, undefined, { sessionId: 'test-session' }) as Record<string, unknown>;
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.httpStatus, 200);
    assert.ok(typeof result.bytes === 'number' && result.bytes > 0, 'must report the fetched byte size');
    assert.ok(typeof result.message === 'string' && !result.message.includes('restarted successfully'), 'must not claim a process restart');
  });

  await check('restart_dev_server fails honestly when the preview does not serve', async () => {
    globalThis.fetch = () => Promise.reject(new Error('connect ECONNREFUSED'));
    const result = await executeServerTool('restart_dev_server', {}, undefined, { sessionId: 'test-session' }) as Record<string, unknown>;
    assert.strictEqual(result.success, false, 'a failed preview fetch must not report success');
  });

  // M95: paired variant — same outcome with a non-legacy pairingId, so
  // the ownership guard path is exercised, not just the legacy one.
  await check('restart_dev_server succeeds with a non-legacy pairingId', async () => {
    globalThis.fetch = () => Promise.resolve(new Response('<html><title>t</title></html>', { status: 200 }));
    const result = await executeServerTool('restart_dev_server', {}, undefined, { sessionId: 'test-session-paired', pairingId: 'test-pairing-nonlegacy' }) as Record<string, unknown>;
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.httpStatus, 200);
    assert.ok(typeof result.bytes === 'number' && result.bytes > 0, 'must report the fetched byte size');
  });
} finally {
  globalThis.fetch = realFetch;
}

// --- D. move guards. -------------------------------------------------------
await check('move refuses a secret file', async () => {
  const result = await executeServerTool('move', { SourcePath: '.env', DestinationPath: 'projects/moved-env' }) as Record<string, unknown>;
  assert.ok(typeof result.error === 'string' && result.error.includes('secret'), `expected a secret refusal, got ${JSON.stringify(result)}`);
});

// M95: paired variant — the secret guard must refuse with a non-legacy
// pairingId too, exactly like the legacy call above.
await check('move refuses a secret file with a non-legacy pairingId', async () => {
  const result = await executeServerTool('move', { SourcePath: '.env', DestinationPath: 'projects/moved-env' }, undefined, { sessionId: 'test-session', pairingId: 'test-pairing-nonlegacy' }) as Record<string, unknown>;
  assert.ok(typeof result.error === 'string' && result.error.includes('secret'), `expected a secret refusal, got ${JSON.stringify(result)}`);
});

await check('move refuses a protected file', async () => {
  const result = await executeServerTool('move', { SourcePath: 'server.ts', DestinationPath: 'server.ts.bak' }) as Record<string, unknown>;
  assert.ok(typeof result.error === 'string' && result.error.includes('Protected'), `expected a protected refusal, got ${JSON.stringify(result)}`);
});

await check('move still moves a normal file', async () => {
  const src = path.resolve(process.cwd(), 'move-test-src.txt');
  const dest = path.resolve(process.cwd(), 'move-test-dest.txt');
  await fs.writeFile(src, 'routing-matrix test', 'utf-8');
  try {
    const result = await executeServerTool('move', { SourcePath: 'move-test-src.txt', DestinationPath: 'move-test-dest.txt' }) as Record<string, unknown>;
    assert.strictEqual(result.success, true, `expected move success, got ${JSON.stringify(result)}`);
    assert.strictEqual(await fs.readFile(dest, 'utf-8'), 'routing-matrix test');
    await assert.rejects(fs.stat(src));
  } finally {
    await fs.unlink(src).catch(() => undefined);
    await fs.unlink(dest).catch(() => undefined);
  }
});

if (failures.length > 0) {
  console.error(`routing-matrix: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`routing-matrix: all ${String(checks)} checks passed`);
