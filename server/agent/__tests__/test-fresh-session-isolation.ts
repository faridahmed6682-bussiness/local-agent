// Fresh-session isolation (2026-12-02): a new chat must start with a fresh,
// empty project — the agent must NOT read the previous session's files.
//
// Run: npx tsx server/agent/__tests__/test-fresh-session-isolation.ts
// Exit 0 on pass, non-zero on failure.
//
// Bug (verified in code + live): every build was mirrored to the shared
// projects/index.html (deployHtmlFile), and the orchestrator's workspace
// context injection stat-ed [sessionPreviewTarget, 'projects/index.html']
// for every build turn — so a new chat's agent was told "FIRST inspect the
// existing file with view_file" about the PREVIOUS session's site, and read
// it before building anything new (wasted tokens). The new chat's preview
// also pointed at the shared file.
//
// Cases: (1) a fresh session gets NO workspace note even when a stale shared
// projects/index.html and another session's files exist on disk; (2) a
// session WITH its own prior build still gets its own file noted (same-chat
// modify keeps working); (3) the no-session path still notes the shared
// file (legacy preserved); (4) deployHtmlFile with a session writes ONLY
// to the session dir and leaves a pre-existing shared file untouched;
// (5) deployHtmlFile with no session still writes the global copies.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// Env is read at call time by some imported modules — set inert test values
// before the imports (same pattern as test-render-auto-deploy.ts).
process.env.SERVER_AUTH_TOKEN = 'test-server-token';
process.env.GITHUB_TOKEN = 'test-github-token';
process.env.RENDER_API_KEY = 'test-render-key';

// Temp cwd with a real projects/ dir. chdir BEFORE importing: deployHtmlFile
// resolves paths from process.cwd() at call time.
const ORIGINAL_CWD = process.cwd();
const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-fresh-session-'));
await fs.mkdir(path.join(TMP_DIR, 'projects'), { recursive: true });
process.chdir(TMP_DIR);

const { collectSessionWorkspaceNotes } = await import('../apiOrchestrator.ts');
const { deployHtmlFile } = await import('../websiteDeployer.ts');

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const OLD_HTML = '<!DOCTYPE html><html><head><title>Old Shop</title></head><body>old site from the previous session, long enough to count</body></html>';
const OLD_SESSION_HTML = '<!DOCTYPE html><html><head><title>Old Session Site</title></head><body>another older session build, long enough to count</body></html>';
const NEW_HTML = '<!DOCTYPE html><html><head><title>Fresh Build 12345</title></head><body>brand new site for the new chat session</body></html>';
const LEGACY_HTML = '<!DOCTYPE html><html><head><title>Legacy No Session</title></head><body>legacy no-session build content here</body></html>';

try {
  // Seed the "previous session" state: a stale shared file AND another
  // session's own files, exactly as a live server looks after a build.
  await fs.writeFile(path.join(TMP_DIR, 'projects', 'index.html'), OLD_HTML, 'utf-8');
  await fs.writeFile(path.join(TMP_DIR, 'projects', 'manifest.webmanifest'), '{"name":"old-sentinel"}', 'utf-8');
  await fs.writeFile(path.join(TMP_DIR, 'projects', 'sw.js'), '// old sentinel sw', 'utf-8');
  await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_old123'), { recursive: true });
  await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_old123', 'index.html'), OLD_SESSION_HTML, 'utf-8');

  await check('fresh session gets no workspace note despite stale shared + other-session files', async () => {
    const notes = await collectSessionWorkspaceNotes('session_NEW999', TMP_DIR);
    assert.deepStrictEqual(notes, [], `expected no notes, got ${JSON.stringify(notes)}`);
  });

  await check('session with its own prior build gets its own file noted only', async () => {
    await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_NEW999'), { recursive: true });
    await fs.writeFile(
      path.join(TMP_DIR, 'projects', 'session_NEW999', 'index.html'),
      '<!DOCTYPE html><html><head><title>My New Site</title></head><body>this session already built something before</body></html>',
      'utf-8',
    );
    const notes = await collectSessionWorkspaceNotes('session_NEW999', TMP_DIR);
    assert.strictEqual(notes.length, 1, `expected 1 note, got ${JSON.stringify(notes)}`);
    assert.ok(notes[0].startsWith('- projects/session_NEW999/index.html exists'), `note must name the session file: ${notes[0]}`);
    assert.ok(!notes.some((n) => n.startsWith('- projects/index.html ')), 'note must not name the shared file');
  });

  await check('no-session path still notes the shared file (legacy preserved)', async () => {
    const notes = await collectSessionWorkspaceNotes(undefined, TMP_DIR);
    assert.strictEqual(notes.length, 1, `expected 1 note, got ${JSON.stringify(notes)}`);
    assert.ok(notes[0].startsWith('- projects/index.html exists'), `note must name the shared file: ${notes[0]}`);
  });

  await check('deployHtmlFile with a session writes ONLY to the session dir', async () => {
    const result = await deployHtmlFile(NEW_HTML, 'session_NEW999');
    assert.strictEqual(result.success, true, 'deploy must succeed');
    assert.strictEqual(result.url, '/projects/session_NEW999/index.html', `unexpected target url: ${String(result.url)}`);
    const sessionHtml = await fs.readFile(path.join(TMP_DIR, 'projects', 'session_NEW999', 'index.html'), 'utf-8');
    assert.ok(sessionHtml.includes('Fresh Build 12345'), 'session index.html must hold the new build');
    const sessionManifest = await fs.readFile(path.join(TMP_DIR, 'projects', 'session_NEW999', 'manifest.webmanifest'), 'utf-8');
    assert.ok(sessionManifest.length > 0, 'session manifest must be written');
    // The shared files must be exactly the pre-existing sentinels.
    const sharedHtml = await fs.readFile(path.join(TMP_DIR, 'projects', 'index.html'), 'utf-8');
    assert.strictEqual(sharedHtml, OLD_HTML, 'shared projects/index.html must be untouched by a session build');
    const sharedManifest = await fs.readFile(path.join(TMP_DIR, 'projects', 'manifest.webmanifest'), 'utf-8');
    assert.strictEqual(sharedManifest, '{"name":"old-sentinel"}', 'shared manifest must be untouched by a session build');
    const sharedSw = await fs.readFile(path.join(TMP_DIR, 'projects', 'sw.js'), 'utf-8');
    assert.strictEqual(sharedSw, '// old sentinel sw', 'shared sw.js must be untouched by a session build');
  });

  await check('deployHtmlFile with no session still writes the global copies (legacy preserved)', async () => {
    const result = await deployHtmlFile(LEGACY_HTML);
    assert.strictEqual(result.success, true, 'deploy must succeed');
    assert.strictEqual(result.url, '/projects/index.html', `unexpected target url: ${String(result.url)}`);
    const sharedHtml = await fs.readFile(path.join(TMP_DIR, 'projects', 'index.html'), 'utf-8');
    assert.ok(sharedHtml.includes('Legacy No Session'), 'global projects/index.html must hold the legacy build');
  });
} finally {
  process.chdir(ORIGINAL_CWD);
  await fs.rm(TMP_DIR, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`fresh-session-isolation: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`fresh-session-isolation: all ${String(checks)} checks passed`);
