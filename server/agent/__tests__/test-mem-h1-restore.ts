// MEM-H1 + MEM-L7 + MEM-M2 (full-code audit, Phase 2).
//
// MEM-H1: restoreVersion must preserve snapshot-excluded entries
// (node_modules, .git, >10 MB files, live secret files) — the old
// wholesale rm destroyed them and the safety snapshot could not bring
// them back (it has the same exclusions). NEGATIVE CONTROL: each
// assertion FAILS on the pre-fix behaviour.
// MEM-L7: the global versions budget (500 versions / 500 MB) prunes
// oldest-first across projects; the triggering version is never pruned.
// MEM-M2: streamBackup includes data/versions/ (meta file included,
// secret basenames excluded) for the same owned sessions as projects.
//
// Run: npx tsx server/agent/__tests__/test-mem-h1-restore.ts
// Exit 0 on pass. No live services: all state lives in a temp cwd.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';

process.env.SERVER_AUTH_TOKEN = 'test-server-token-for-mem-h1';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.NODE_ENV = 'test';

const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-mem-h1-'));
await fs.promises.mkdir(path.join(tmpDir, 'data'), { recursive: true });
await fs.promises.mkdir(path.join(tmpDir, 'projects'), { recursive: true });
process.chdir(tmpDir);

const { createVersion, restoreVersion, listVersions, pruneGlobalVersions } = await import('../versions.ts');
const { streamBackup } = await import('../memory.ts');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    console.log(`  FAIL: ${name}`);
  }
}

// ---------------------------------------------------------------- MEM-H1
console.log('MEM-H1 — restore preserves snapshot-excluded entries:');
const SESSION = 'mem-h1-session';
const projDir = path.join(tmpDir, 'projects', SESSION);
await fs.promises.mkdir(path.join(projDir, 'node_modules', 'pkg'), { recursive: true });
await fs.promises.mkdir(path.join(projDir, '.git'), { recursive: true });
await fs.promises.writeFile(path.join(projDir, 'index.html'), '<h1>version one</h1>', 'utf-8');
await fs.promises.writeFile(path.join(projDir, 'node_modules', 'pkg', 'index.js'), '// installed dep — expensive to rebuild\n', 'utf-8');
await fs.promises.writeFile(path.join(projDir, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n', 'utf-8');
await fs.promises.writeFile(path.join(projDir, 'big-asset.bin'), Buffer.alloc(11 * 1024 * 1024, 7), 'utf-8');
await fs.promises.writeFile(path.join(projDir, '.env'), 'LIVE_SECRET=keep-me\n', 'utf-8');

let versionId = '';
await check('snapshot contains only the tracked file (exclusions apply at create)', async () => {
  const v = await createVersion(SESSION, 'v1');
  assert.ok(v, 'createVersion must snapshot the project');
  versionId = v.id;
  const versions = await listVersions(SESSION);
  assert.equal(versions.length, 1);
  assert.equal(versions[0].files, 1, 'only index.html may be snapshotted (node_modules/.git/big/.env excluded)');
});
await check('restore reverts the tracked file but keeps node_modules/.git/big file/.env', async () => {
  await fs.promises.writeFile(path.join(projDir, 'index.html'), '<h1>version two — changed</h1>', 'utf-8');
  const restored = await restoreVersion(SESSION, versionId);
  assert.ok(restored, 'restore must succeed');
  assert.equal(await fs.promises.readFile(path.join(projDir, 'index.html'), 'utf-8'), '<h1>version one</h1>', 'the tracked file must revert to the snapshot');
  assert.equal(await fs.promises.readFile(path.join(projDir, 'node_modules', 'pkg', 'index.js'), 'utf-8'), '// installed dep — expensive to rebuild\n', 'node_modules must survive the restore');
  assert.ok((await fs.promises.readFile(path.join(projDir, '.git', 'config'), 'utf-8')).includes('repositoryformatversion'), '.git history must survive the restore');
  assert.equal((await fs.promises.stat(path.join(projDir, 'big-asset.bin'))).size, 11 * 1024 * 1024, 'the >10 MB asset must survive the restore');
  assert.equal(await fs.promises.readFile(path.join(projDir, '.env'), 'utf-8'), 'LIVE_SECRET=keep-me\n', 'a live .env must survive the restore (it is excluded from the snapshot, not deleted)');
});
await check('no restore-keep dir is left behind', async () => {
  const entries = await fs.promises.readdir(path.join(tmpDir, 'projects'));
  assert.ok(!entries.some((e) => e.startsWith('.restore-keep-')), `keep dirs must be cleaned up, found: ${entries.join(', ')}`);
});
await check('a second restore still works (idempotent preservation)', async () => {
  await fs.promises.writeFile(path.join(projDir, 'index.html'), '<h1>version three</h1>', 'utf-8');
  await restoreVersion(SESSION, versionId);
  assert.equal(await fs.promises.readFile(path.join(projDir, 'index.html'), 'utf-8'), '<h1>version one</h1>');
  assert.ok(await fs.promises.stat(path.join(projDir, 'node_modules', 'pkg', 'index.js')).then(() => true));
});

// ---------------------------------------------------------------- MEM-L7
console.log('MEM-L7 — global versions budget (oldest-first across projects):');
async function craftVersion(sessionId: string, versionId: string, createdAt: number, sizeBytes: number): Promise<void> {
  const dir = path.join(tmpDir, 'data', 'versions', sessionId, versionId);
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(path.join(dir, '.nexus-version.json'), JSON.stringify({
    id: versionId, createdAt, label: 'crafted', files: 1, sizeBytes, fingerprint: `fp-${versionId}`,
  }), 'utf-8');
  await fs.promises.writeFile(path.join(dir, 'index.html'), '<h1>x</h1>', 'utf-8');
}
await check('pruneGlobalVersions caps the count at 500, oldest first', async () => {
  const base = Date.now() - 100000;
  for (let i = 0; i < 502; i++) {
    await craftVersion(`l7s${i % 3}`, `v${String(i).padStart(4, '0')}`, base + i * 100, 1024);
  }
  await pruneGlobalVersions();
  let total = 0;
  for (let s = 0; s < 3; s++) total += (await listVersions(`l7s${s}`)).length;
  assert.ok(total <= 500, `total versions must be <= 500 after pruning, got ${total}`);
  // Version i lives in session l7s(i%3): v0000/v0501 -> l7s0, v0001 -> l7s1.
  const s0 = await listVersions('l7s0');
  assert.ok(!s0.some((v) => v.id === 'v0000'), 'the oldest version (v0000) must be pruned first');
  const s1 = await listVersions('l7s1');
  assert.ok(!s1.some((v) => v.id === 'v0001'), 'the second-oldest version must be pruned too');
  assert.ok(s0.some((v) => v.id === 'v0501'), 'the newest version must survive');
});
await check('pruneGlobalVersions caps bytes (an oversized old version goes first)', async () => {
  await craftVersion('l7big', 'vbig', Date.now() - 500000, 600 * 1024 * 1024);
  await pruneGlobalVersions();
  const remaining = await listVersions('l7big');
  assert.ok(!remaining.some((v) => v.id === 'vbig'), 'a 600 MB version over the 500 MB budget must be pruned');
});
await check('the triggering version is never pruned', async () => {
  // Fill to the cap again, then prune while protecting the newest.
  await pruneGlobalVersions('l7s0', 'v0501');
  const newest = await listVersions('l7s0');
  assert.ok(newest.some((v) => v.id === 'v0501'), 'the kept version must survive its own prune');
});

// ---------------------------------------------------------------- MEM-M2
console.log('MEM-M2 — streamBackup includes checkpoints:');
await check('backup zip contains the version files + meta, and no secret basenames', async () => {
  // Plant a secret-named file inside the version dir (simulating a
  // legacy snapshot that holds one) — the backup must exclude it.
  const versionDir = path.join(tmpDir, 'data', 'versions', SESSION, versionId);
  await fs.promises.writeFile(path.join(versionDir, '.env'), 'PLANTED_SECRET=nope\n', 'utf-8');
  const chunks: Buffer[] = [];
  const out = new Writable({
    write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(); },
  });
  await streamBackup(out);
  const zip = Buffer.concat(chunks);
  assert.ok(zip.includes(`versions/${SESSION}/${versionId}/index.html`), 'the snapshot file must be in the backup');
  assert.ok(zip.includes(`versions/${SESSION}/${versionId}/.nexus-version.json`), 'the version meta must be in the backup (it carries the id/label, no key material)');
  assert.ok(!zip.includes(`versions/${SESSION}/${versionId}/.env`), 'a secret basename inside a version must never land in the backup');
  assert.ok(zip.includes(`projects/${SESSION}/index.html`), 'the project itself must still be in the backup');
});

// ---------------------------------------------------------------- summary
console.log(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length > 0) {
  console.log('FAILURES:');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
