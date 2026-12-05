/**
 * Tests for the similar-bugs model-path fix (H5 mirrors in the model
 * tools): the isModelPathReadableByOwner / isNexusPathReadableByOwner
 * fallback used to be `return true`, so a NON-OWNER pairing's model
 * turn could read repo source — view_file with an absolute path (the
 * tool schema invites one: "starting with /"), a relative path with no
 * session (no re-root without one), grep_search / find_by_name /
 * analyze_project with an absolute search path, read_multiple_files /
 * compute_file_diff absolute, and file_grep, which walks the whole
 * workspace with no path argument at all. The session re-root in
 * resolveSafePath already confined RELATIVE paths inside a session
 * turn (a relative `src/...` lands in the caller's own project), so
 * the live vectors were the absolute / no-session / whole-workspace
 * ones. The fix confines the fallback the same way as server.ts
 * isToolPathReadableByOwner (H5): repo source is readable by legacy +
 * recorded owner pairings only. Model list_dir had the same hole with
 * no helper call at all (absolute path listed the repo root) and is
 * gated the same way as the HTTP /api/tools/list-dir route (M1).
 *
 * Run: npx tsx server/agent/__tests__/test-similar-bugs-model-path.ts
 * Exit 0 on pass, non-zero on failure.
 *
 * No live services needed: all state lives in a temp cwd (chdir BEFORE
 * importing — the agent modules resolve data paths at load).
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PAIRING_OWNER = 'cc'.repeat(16);
const PAIRING_B = 'bb'.repeat(16);

const REPO_MARKER = 'model-path-repo-marker-9x7';
const SRC_MARKER = 'model-path-src-marker-4q2';
const OWN_MARKER = 'model-path-own-marker-1a3';

process.env.SERVER_AUTH_TOKEN = 'test-server-token-model-path';
process.env.GITHUB_TOKEN_ENCRYPTION_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.GEMINI_API_KEY = 'test-gemini-key';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'model-path-test-'));
process.chdir(TMP_DIR);
fs.mkdirSync(path.join(TMP_DIR, 'data'), { recursive: true });

// Claim the sessions FIRST — like production, where the chat route claims
// a session on first use before any file exists for it.
const { claimSession, setSessionOwnersFileForTests } = await import('../sessionOwnership.ts');
setSessionOwnersFileForTests(path.join(TMP_DIR, 'data', 'session-owners.json'));
claimSession('session_b', PAIRING_B);
claimSession('session_owner', PAIRING_OWNER);

// Owner pairing: the FIRST pairing registered claims ownership.
const { registerPairing, setPairingRegistryFileForTests } = await import('../pairingRegistry.ts');
setPairingRegistryFileForTests(path.join(TMP_DIR, 'data', 'pairings.json'));
registerPairing(PAIRING_OWNER);
registerPairing(PAIRING_B);

// Fake repo source (the "site's own source" a second browser must not read).
fs.mkdirSync(path.join(TMP_DIR, 'src'), { recursive: true });
fs.mkdirSync(path.join(TMP_DIR, 'server', 'agent'), { recursive: true });
fs.writeFileSync(path.join(TMP_DIR, 'server.ts'), `// repo root\nconst x = '${REPO_MARKER}';\n`, 'utf-8');
fs.writeFileSync(path.join(TMP_DIR, 'src', 'app.ts'), `export const y = '${SRC_MARKER}';\n`, 'utf-8');
fs.writeFileSync(path.join(TMP_DIR, 'server', 'agent', 'notes.ts'), `// ${REPO_MARKER}-nested\n`, 'utf-8');
fs.mkdirSync(path.join(TMP_DIR, 'projects', 'session_b'), { recursive: true });
fs.mkdirSync(path.join(TMP_DIR, 'projects', 'session_owner'), { recursive: true });
fs.writeFileSync(path.join(TMP_DIR, 'projects', 'session_b', 'index.html'), `<html><body>${OWN_MARKER}</body></html>`, 'utf-8');
fs.writeFileSync(path.join(TMP_DIR, 'projects', 'session_owner', 'index.html'), '<html><body>owner project</body></html>', 'utf-8');
// Audit #2 F1: a SHARED bare file under projects/ (the legacy site's
// entry page — a file, not a session dir). The #12 fix treated any
// existing entry here as a foreign session, so `projects/index.html`
// stopped re-rooting into the caller's session.
const SHARED_MARKER = 'model-path-shared-index-marker-7k1';
const SHARED_INDEX_HTML = `<html><body>${SHARED_MARKER}</body></html>`;
fs.writeFileSync(path.join(TMP_DIR, 'projects', 'index.html'), SHARED_INDEX_HTML, 'utf-8');

const { executeServerTool, isModelPathReadableByOwner } = await import('../geminiService.ts');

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

type ToolOut = Record<string, unknown> | string;
async function toolAs(pairing: string | null, sessionId: string | undefined, name: string, args: Record<string, unknown>): Promise<ToolOut> {
  const out: unknown = await executeServerTool(name, args, () => {}, { sessionId, pairingId: pairing });
  if (typeof out === 'string') return out;
  if (!out || typeof out !== 'object') throw new Error(`${name} returned non-object`);
  return out as ToolOut;
}
const toolB = (name: string, args: Record<string, unknown>, sessionId: string | undefined = 'session_b'): Promise<ToolOut> =>
  toolAs(PAIRING_B, sessionId, name, args);
const toolOwner = (name: string, args: Record<string, unknown>, sessionId: string | undefined = 'session_owner'): Promise<ToolOut> =>
  toolAs(PAIRING_OWNER, sessionId, name, args);
const toolLegacy = (name: string, args: Record<string, unknown>, sessionId: string | undefined = 'session_b'): Promise<ToolOut> =>
  toolAs(null, sessionId, name, args);
function errText(r: ToolOut): string {
  return typeof r === 'object' && typeof r.error === 'string' ? r.error : '';
}
function asStr(r: ToolOut): string {
  return typeof r === 'string' ? r : JSON.stringify(r);
}

// ---------------------------------------------------------------------------
// Helper level: the fallback is owner-only now (H5 mirror).
// ---------------------------------------------------------------------------
await check('helper: repo source unreadable to a non-owner, readable to legacy + owner pairing', () => {
  for (const p of ['server.ts', 'src/app.ts', 'server/agent/notes.ts', 'docs/guide.md', '.']) {
    assert.strictEqual(isModelPathReadableByOwner(p, PAIRING_B), false, `${p} must be denied to a non-owner pairing`);
    assert.strictEqual(isModelPathReadableByOwner(p, 'legacy'), true, `${p} must stay readable to legacy`);
    assert.strictEqual(isModelPathReadableByOwner(p, PAIRING_OWNER), true, `${p} must stay readable to a recorded owner pairing`);
  }
  assert.strictEqual(isModelPathReadableByOwner('projects/session_b/index.html', PAIRING_B), true);
  assert.strictEqual(isModelPathReadableByOwner('projects/session_b/index.html', PAIRING_OWNER), false);
  assert.strictEqual(isModelPathReadableByOwner('projects/session_owner/index.html', PAIRING_OWNER), true);
});

// ---------------------------------------------------------------------------
// view_file: absolute path + no-session relative path were the live leak.
// ---------------------------------------------------------------------------
await check('B view_file absolute repo path is refused', async () => {
  const r = await toolB('view_file', { AbsolutePath: path.join(TMP_DIR, 'server.ts') });
  assert.ok(errText(r).includes('belongs to another browser'), `expected ownership refusal, got ${asStr(r)}`);
  const r2 = await toolB('view_file', { AbsolutePath: path.join(TMP_DIR, 'src', 'app.ts') });
  assert.ok(errText(r2).includes('belongs to another browser'), `expected ownership refusal, got ${asStr(r2)}`);
});

await check('B view_file relative repo path with no session is refused', async () => {
  // NB: pass sessionId undefined explicitly via toolAs — toolB defaults
  // an omitted session to 'session_b', which would re-root instead.
  const r = await toolAs(PAIRING_B, undefined, 'view_file', { AbsolutePath: 'server.ts' });
  assert.ok(errText(r).includes('belongs to another browser'), `expected ownership refusal, got ${asStr(r)}`);
});

await check('legacy + owner pairing still view_file absolute repo source', async () => {
  const leg = await toolLegacy('view_file', { AbsolutePath: path.join(TMP_DIR, 'server.ts') });
  assert.ok(asStr(leg).includes(REPO_MARKER), `legacy must still read repo source, got ${asStr(leg)}`);
  const own = await toolOwner('view_file', { AbsolutePath: path.join(TMP_DIR, 'src', 'app.ts') });
  assert.ok(asStr(own).includes(SRC_MARKER), `owner pairing must still read repo source, got ${asStr(own)}`);
});

// ---------------------------------------------------------------------------
// grep / find / analyze / multi-read / diff with absolute paths.
// ---------------------------------------------------------------------------
await check('B grep_search absolute search path is refused', async () => {
  const r = await toolB('grep_search', { Pattern: REPO_MARKER, SearchPath: path.join(TMP_DIR, 'server') });
  assert.ok(errText(r).includes('belongs to another browser'), `expected ownership refusal, got ${asStr(r)}`);
});

await check('B find_by_name absolute search dir is refused', async () => {
  const r = await toolB('find_by_name', { Pattern: '*.ts', SearchDirectory: path.join(TMP_DIR, 'server') });
  assert.ok(errText(r).includes('belongs to another browser'), `expected ownership refusal, got ${asStr(r)}`);
});

await check('B analyze_project absolute repo root is refused', async () => {
  const r = await toolB('analyze_project', { TargetDirectory: TMP_DIR });
  assert.ok(errText(r).includes('belongs to another browser'), `expected ownership refusal, got ${asStr(r)}`);
});

await check('B read_multiple_files absolute repo path is refused per file', async () => {
  const r = await toolB('read_multiple_files', { FilePaths: [path.join(TMP_DIR, 'src', 'app.ts')] });
  assert.ok(asStr(r).includes('belongs to another browser'), `expected per-file refusal, got ${asStr(r)}`);
  assert.ok(!asStr(r).includes(SRC_MARKER), `marker must not leak, got ${asStr(r)}`);
});

await check('B compute_file_diff absolute repo path is refused', async () => {
  const r = await toolB('compute_file_diff', { TargetFile: path.join(TMP_DIR, 'server.ts') });
  assert.ok(errText(r).includes('belongs to another browser'), `expected ownership refusal, got ${asStr(r)}`);
});

await check('legacy analyze_project absolute repo root still works', async () => {
  const r = await toolLegacy('analyze_project', { TargetDirectory: TMP_DIR });
  assert.ok(asStr(r).includes('server.ts'), `legacy must still analyze the repo root, got ${asStr(r)}`);
});

// ---------------------------------------------------------------------------
// file_grep / local_rag (nexusTools): no path argument, whole-workspace.
// ---------------------------------------------------------------------------
await check('B file_grep finds no repo-source matches', async () => {
  const r = await toolB('file_grep', { query: REPO_MARKER });
  assert.ok(asStr(r).includes('No matches'), `expected no matches, got ${asStr(r)}`);
  assert.ok(!asStr(r).includes('server.ts:'), `no repo file line may leak, got ${asStr(r)}`);
});

await check('legacy + owner pairing file_grep still find repo source', async () => {
  const leg = await toolLegacy('file_grep', { query: REPO_MARKER });
  assert.ok(asStr(leg).includes('server.ts:'), `legacy file_grep must still find repo source, got ${asStr(leg)}`);
  const own = await toolOwner('file_grep', { query: SRC_MARKER });
  assert.ok(asStr(own).includes('src/app.ts:'), `owner file_grep must still find repo source, got ${asStr(own)}`);
});

await check('B local_rag surfaces no repo-source content', async () => {
  const r = await toolB('local_rag', { query: REPO_MARKER });
  // NB: assert on repo paths/markers that the query does not echo — a
  // NOT_FOUND reply echoes the query string itself.
  assert.ok(!asStr(r).includes('server.ts'), `no repo file may surface in RAG, got ${asStr(r)}`);
  assert.ok(!asStr(r).includes('src/app.ts'), `no repo file may surface in RAG, got ${asStr(r)}`);
  assert.ok(!asStr(r).includes(SRC_MARKER), `repo marker must not surface in RAG, got ${asStr(r)}`);
});

// ---------------------------------------------------------------------------
// list_dir: absolute repo root was listable with no helper call (M1 mirror).
// ---------------------------------------------------------------------------
await check('B list_dir absolute repo root is refused', async () => {
  const r = await toolB('list_dir', { DirectoryPath: TMP_DIR });
  assert.ok(errText(r).includes('only the owner browser may list files outside projects'), `expected owner-only refusal, got ${asStr(r)}`);
});

await check('legacy + owner pairing list_dir absolute repo root still work', async () => {
  const leg = await toolLegacy('list_dir', { DirectoryPath: TMP_DIR });
  assert.ok(asStr(leg).includes('server.ts'), `legacy must still list the repo root, got ${asStr(leg)}`);
  const own = await toolOwner('list_dir', { DirectoryPath: TMP_DIR });
  assert.ok(asStr(own).includes('server.ts'), `owner pairing must still list the repo root, got ${asStr(own)}`);
});

// ---------------------------------------------------------------------------
// Non-owner keeps working inside its own project; read_skill is unaffected.
// ---------------------------------------------------------------------------
await check('B still reads/greps its own project files', async () => {
  const own = await toolB('view_file', { AbsolutePath: 'index.html' });
  assert.ok(asStr(own).includes(OWN_MARKER), `B must read its own session file, got ${asStr(own)}`);
  const abs = await toolB('view_file', { AbsolutePath: path.join(TMP_DIR, 'projects', 'session_b', 'index.html') });
  assert.ok(asStr(abs).includes(OWN_MARKER), `B must read its own project by absolute path, got ${asStr(abs)}`);
  const grep = await toolB('grep_search', { Pattern: OWN_MARKER });
  // NB: assert on the matches array, not includes(marker) — the result
  // echoes the query in its `pattern` field even with zero matches.
  const grepMatches = (typeof grep === 'object' && Array.isArray(grep.matches) ? grep.matches : []) as string[];
  assert.ok(grepMatches.length > 0 && grepMatches.some((m) => m.includes('projects/session_b')), `B must grep its own project, got ${asStr(grep)}`);
  const fg = await toolB('file_grep', { query: OWN_MARKER });
  // Same trap: "No matches for <query>" echoes the query — require a
  // real hit line from the caller's own project instead.
  assert.ok(asStr(fg).includes('projects/session_b/index.html:'), `B file_grep must find its own project content, got ${asStr(fg)}`);
  const dir = await toolB('list_dir', { DirectoryPath: '.' });
  assert.ok(asStr(dir).includes('index.html'), `B must list its own session dir, got ${asStr(dir)}`);
});

await check('B read_skill list still works (skills are public procedures, not repo source)', async () => {
  const r = await toolB('read_skill', { SkillName: 'list' });
  assert.ok(typeof r === 'object' && Array.isArray((r as Record<string, unknown>).availableSkills), `expected skill list, got ${asStr(r)}`);
});

// ---------------------------------------------------------------------------
// Audit #2 F1 regression: a shared bare FILE under projects/ is not a
// session — `projects/index.html` must still re-root into the caller's
// own session, never be refused, never overwrite the shared file, and
// never claim a pseudo-session `index.html` in the registry.
// ---------------------------------------------------------------------------
await check('F1: B view/write of shared projects/index.html re-roots into B session; shared file untouched; foreign session still refused', async () => {
  const { getSessionOwner } = await import('../sessionOwnership.ts');
  const NEW_MARKER = 'model-path-f1-rewrite-marker-3z8';
  // (a) A non-owner's view_file of projects/index.html reads THEIR OWN
  // session file — no refusal, no leak of the shared file's content.
  const view = await toolB('view_file', { AbsolutePath: 'projects/index.html' });
  assert.ok(!errText(view), `B view of projects/index.html must not be refused, got ${asStr(view)}`);
  assert.ok(asStr(view).includes(OWN_MARKER), `B must read its own session index.html, got ${asStr(view)}`);
  assert.ok(!asStr(view).includes(SHARED_MARKER), `shared index.html content must not leak to B, got ${asStr(view)}`);
  // (b) A write to projects/index.html lands in the caller's session,
  // never the shared legacy file.
  const written = await toolB('write_to_file', {
    TargetFile: 'projects/index.html',
    CodeContent: `<!DOCTYPE html><html><body>${NEW_MARKER}</body></html>`,
    Overwrite: true,
  });
  assert.ok(!errText(written), `B write to projects/index.html must succeed, got ${asStr(written)}`);
  assert.ok(asStr(written).includes('success'), `expected a success result, got ${asStr(written)}`);
  assert.ok(
    fs.readFileSync(path.join(TMP_DIR, 'projects', 'session_b', 'index.html'), 'utf-8').includes(NEW_MARKER),
    'the write must land in the caller session file',
  );
  assert.strictEqual(
    fs.readFileSync(path.join(TMP_DIR, 'projects', 'index.html'), 'utf-8'),
    SHARED_INDEX_HTML,
    'the shared legacy projects/index.html must be byte-identical after the write',
  );
  // No pseudo-session claim: the first caller must not have claimed
  // `index.html` (sanitized `index_html`) in the ownership registry.
  assert.strictEqual(getSessionOwner('index.html'), null, 'projects/index.html must never be claimed as a session');
  // (c) The foreign-session refusal still works for a REAL other
  // session dir — the #12 fix must keep working.
  const foreignView = await toolB('view_file', { AbsolutePath: 'projects/session_owner/index.html' });
  assert.ok(errText(foreignView).includes('belongs to another browser'), `expected ownership refusal for the owner session, got ${asStr(foreignView)}`);
  const foreignWrite = await toolB('write_to_file', {
    TargetFile: 'projects/session_owner/index.html',
    CodeContent: '<!DOCTYPE html><html><body>pwned</body></html>',
    Overwrite: true,
  });
  assert.ok(errText(foreignWrite).includes('belongs to another browser'), `expected ownership refusal for the owner session write, got ${asStr(foreignWrite)}`);
  assert.ok(
    !fs.readFileSync(path.join(TMP_DIR, 'projects', 'session_owner', 'index.html'), 'utf-8').includes('pwned'),
    'the owner session file must be untouched by the refused write',
  );
});

console.log(`\nmodel-path: ${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length) {
  console.log('failures:');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
