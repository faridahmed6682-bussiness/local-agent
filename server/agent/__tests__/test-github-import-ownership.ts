// Clone-ownership regression test (live incident 2026-12-06 ~04:17):
// github_import SUCCEEDED into projects/import_website-builder-agent_<ts>/,
// then the very next list_dir FAILED with "Access denied — this project
// belongs to another browser", and the turn resumed an unrelated
// (Shaadi Mubarak) checkpoint's pending work instead of the clone.
//
// Root cause: execGithubImport never claimed the import dir, so
// getSessionOwner() classified it 'legacy' (stored data, no record)
// and list_dir's strict owner check ('legacy' !== turn pairing) 403'd
// even the browser that asked for the import.
//
// Run: npx tsx server/agent/__tests__/test-github-import-ownership.ts
// Exit 0 on pass, non-zero on failure. No live services needed: git is
// faked on PATH (clone just writes fixture files), all state lives in a
// temp cwd's data/ dir (chdir BEFORE importing — the agent modules
// resolve data paths at load), Firestore is absent.
import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PAIRING_X = 'pair_clone_owner_'.concat('x'.repeat(16));
const PAIRING_Y = 'pair_clone_other_'.concat('y'.repeat(16));
const REPO_URL = 'faridahmed6682-bussiness/website-builder-agent';

process.env.SERVER_AUTH_TOKEN = 'test-server-token';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.GITHUB_TOKEN_ENCRYPTION_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.NODE_ENV = 'test';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-clone-ownership-'));
const checkpointsDir = path.join(tmpRoot, 'data', 'turn-checkpoints');
fs.mkdirSync(path.join(tmpRoot, 'projects'), { recursive: true });
fs.mkdirSync(checkpointsDir, { recursive: true });
process.env.NEXUS_TURN_CHECKPOINTS_DIR = checkpointsDir;
process.chdir(tmpRoot);

// Fake `git` on PATH: `git clone --depth 1 <url> <dest>` just materialises
// a small fixture tree in <dest> (no network, no real repo needed).
const fakeBin = path.join(tmpRoot, 'bin');
fs.mkdirSync(fakeBin, { recursive: true });
fs.writeFileSync(
  path.join(fakeBin, 'git'),
  [
    '#!/bin/sh',
    'if [ "$1" = "clone" ]; then',
    '  dest="$5"',
    '  mkdir -p "$dest/src"',
    '  printf "<!doctype html><html><body>imported app</body></html>\\n" > "$dest/index.html"',
    '  printf "export default function App() { return null; }\\n" > "$dest/src/App.tsx"',
    '  printf "# website-builder-agent (imported)\\n" > "$dest/README.md"',
    '  exit 0',
    'fi',
    'echo "fake git: unsupported args: $*" >&2',
    'exit 1',
    '',
  ].join('\n'),
  'utf-8',
);
fs.chmodSync(path.join(fakeBin, 'git'), 0o755);
const origPath = process.env.PATH || '';
process.env.PATH = `${fakeBin}:${origPath}`;

const { claimSession, getSessionOwner, ensureSessionAccess, setSessionOwnersFileForTests, setSessionOwnersMirrorForTests } = await import('../sessionOwnership.ts');
setSessionOwnersFileForTests(path.join(tmpRoot, 'data', 'session-owners.json'));
setSessionOwnersMirrorForTests(null);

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

function importDirFrom(result: Record<string, unknown>): string {
  const msg = String((result as { message?: unknown }).message || '');
  const m = /into (projects\/import_[A-Za-z0-9_.-]+)\//.exec(msg);
  assert.ok(m, `import success message must name the import dir, got: ${msg}`);
  return m[1].split('/')[1];
}

try {
  // 1. Import as pairing X: the import dir belongs to X, not 'legacy'.
  let importIdX = '';
  await check('import as pairing X claims the import dir for X', async () => {
    const res = await executeServerTool(
      'github_import',
      { repoUrl: REPO_URL },
      undefined,
      { sessionId: 'turn-session-x', pairingId: PAIRING_X },
    ) as Record<string, unknown>;
    assert.strictEqual(res.success, true, `expected import success, got ${JSON.stringify(res)}`);
    importIdX = importDirFrom(res);
    assert.strictEqual(getSessionOwner(importIdX), PAIRING_X, `import dir must be owned by the requesting pairing, got ${String(getSessionOwner(importIdX))}`);
    assert.notStrictEqual(getSessionOwner(importIdX), 'legacy', 'import dir must not fall back to legacy ownership');
    assert.strictEqual(ensureSessionAccess(importIdX, PAIRING_X), true);
    assert.strictEqual(ensureSessionAccess(importIdX, PAIRING_Y), false, 'another pairing must not gain access');
  });

  // 2. The live failure, replayed: list_dir on the import as X succeeds.
  await check('list_dir on the import as the requesting pairing succeeds (live 04:17 failure)', async () => {
    const res = await executeServerTool(
      'list_dir',
      { DirectoryPath: `projects/${importIdX}` },
      undefined,
      { sessionId: 'turn-session-x', pairingId: PAIRING_X },
    ) as Record<string, unknown>;
    assert.strictEqual(res.error, undefined, `expected list_dir success, got ${JSON.stringify(res)}`);
    const items = (res as { items?: Array<{ name?: string }> }).items || [];
    const names = items.map((i) => i.name);
    assert.ok(names.includes('README.md'), `listing must include the imported README.md, got ${names.join(', ')}`);
    assert.ok(names.includes('index.html'), `listing must include the imported index.html, got ${names.join(', ')}`);
  });

  // 3. The ownership model is NOT weakened: another pairing is refused.
  await check('list_dir on the import as another pairing is still refused', async () => {
    const res = await executeServerTool(
      'list_dir',
      { DirectoryPath: `projects/${importIdX}` },
      undefined,
      { sessionId: 'turn-session-y', pairingId: PAIRING_Y },
    ) as Record<string, unknown>;
    assert.ok(String(res.error || '').includes('Access denied'), `expected Access denied, got ${JSON.stringify(res)}`);
    assert.ok(String(res.error || '').includes('belongs to another browser'), `expected the ownership refusal, got ${JSON.stringify(res)}`);
  });

  // 4. The turn can actually WORK on the clone (view_file), not just list it.
  await check('view_file on the import as the requesting pairing succeeds; as another pairing fails', async () => {
    const ok = await executeServerTool(
      'view_file',
      { AbsolutePath: `projects/${importIdX}/README.md` },
      undefined,
      { sessionId: 'turn-session-x', pairingId: PAIRING_X },
    ) as Record<string, unknown>;
    assert.strictEqual(ok.error, undefined, `expected view_file success, got ${JSON.stringify(ok)}`);
    const denied = await executeServerTool(
      'view_file',
      { AbsolutePath: `projects/${importIdX}/README.md` },
      undefined,
      { sessionId: 'turn-session-y', pairingId: PAIRING_Y },
    ) as Record<string, unknown>;
    assert.ok(String(denied.error || '').includes('Access denied'), `expected view_file denial for the other pairing, got ${JSON.stringify(denied)}`);
  });

  // 5. Legacy (cookie-less) import: owned by 'legacy', listable by legacy only.
  await check('legacy import is legacy-owned and listable by legacy, refused to pairings', async () => {
    const res = await executeServerTool(
      'github_import',
      { repoUrl: REPO_URL },
      undefined,
      { sessionId: 'turn-session-legacy', pairingId: null },
    ) as Record<string, unknown>;
    assert.strictEqual(res.success, true, `expected legacy import success, got ${JSON.stringify(res)}`);
    const importId = importDirFrom(res);
    assert.strictEqual(getSessionOwner(importId), 'legacy');
    const ok = await executeServerTool(
      'list_dir',
      { DirectoryPath: `projects/${importId}` },
      undefined,
      { sessionId: 'turn-session-legacy', pairingId: null },
    ) as Record<string, unknown>;
    assert.strictEqual(ok.error, undefined, `legacy caller must list its own import, got ${JSON.stringify(ok)}`);
    const denied = await executeServerTool(
      'list_dir',
      { DirectoryPath: `projects/${importId}` },
      undefined,
      { sessionId: 'turn-session-y', pairingId: PAIRING_Y },
    ) as Record<string, unknown>;
    assert.ok(String(denied.error || '').includes('Access denied'), `expected denial for a pairing on a legacy import, got ${JSON.stringify(denied)}`);
  });

  // 6. Claim-before-copy ordering (the memory.ts precedent): claiming
  // AFTER files exist must NOT steal a legacy-owned dir — this is why
  // the import claims before mkdir, and why the claim must stay there.
  await check('claimSession after data exists does not reassign a legacy-owned dir', () => {
    const dirId = 'import_legacy_preexisting_abc';
    fs.mkdirSync(path.join(tmpRoot, 'projects', dirId), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, 'projects', dirId, 'index.html'), '<html></html>', 'utf-8');
    assert.strictEqual(getSessionOwner(dirId), 'legacy');
    claimSession(dirId, PAIRING_X);
    assert.strictEqual(getSessionOwner(dirId), 'legacy', 'a late claim must not steal legacy-owned data');
    assert.strictEqual(ensureSessionAccess(dirId, PAIRING_X), false);
  });

  // 7. Read-side alignment (the exact live symptom): a legacy-owned
  // project — stored data, no record, e.g. an import from before the
  // claim fix — must be readable by the legacy caller AND by a
  // recorded owner pairing (ownerMatches, R3 S01 C-1, same rule as
  // every HTTP route), and still refused to any other pairing. Before
  // the fix the strict-equality read checks denied the owner pairing.
  await check('legacy-owned project is readable by legacy + owner pairing, refused to other pairings', async () => {
    const { registerPairing, setPairingRegistryFileForTests } = await import('../pairingRegistry.ts');
    const PAIRING_OWNER = 'oo'.repeat(16);
    const PAIRING_OTHER = 'pp'.repeat(16);
    setPairingRegistryFileForTests(path.join(tmpRoot, 'data', 'pairing-registry.json'));
    registerPairing(PAIRING_OWNER); // first registration claims ownership
    registerPairing(PAIRING_OTHER);
    const dirId = 'import_legacy_unclaimed_xyz';
    fs.mkdirSync(path.join(tmpRoot, 'projects', dirId), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, 'projects', dirId, 'index.html'), '<html>legacy import</html>', 'utf-8');
    assert.strictEqual(getSessionOwner(dirId), 'legacy');
    assert.strictEqual(isModelPathReadableByOwner(`projects/${dirId}/index.html`, PAIRING_OWNER), true, 'owner pairing must read a legacy-owned project file');
    assert.strictEqual(isModelPathReadableByOwner(`projects/${dirId}/index.html`, 'legacy'), true);
    assert.strictEqual(isModelPathReadableByOwner(`projects/${dirId}/index.html`, PAIRING_OTHER), false, 'a non-owner pairing must still be refused');
    const asOwner = await executeServerTool(
      'list_dir',
      { DirectoryPath: `projects/${dirId}` },
      undefined,
      { sessionId: 'turn-session-owner', pairingId: PAIRING_OWNER },
    ) as Record<string, unknown>;
    assert.strictEqual(asOwner.error, undefined, `owner pairing must list a legacy-owned project, got ${JSON.stringify(asOwner)}`);
    const asOther = await executeServerTool(
      'list_dir',
      { DirectoryPath: `projects/${dirId}` },
      undefined,
      { sessionId: 'turn-session-other', pairingId: PAIRING_OTHER },
    ) as Record<string, unknown>;
    assert.ok(String(asOther.error || '').includes('Access denied'), `non-owner pairing must still be refused, got ${JSON.stringify(asOther)}`);
  });
} finally {
  process.env.PATH = origPath;
}

// ---------------------------------------------------------------------------
// Part B — orchestrator level: a fresh clone request in a chat whose
// session holds an unrelated (Shaadi-style) checkpoint must reach the
// imported project instead of silently resuming the checkpoint's work.
// The scripted model clones, then lists the import; the turn prompt must
// carry the checkpoint-resume block WITH the precedence line (pending
// tasks are background, the current message comes first).
// ---------------------------------------------------------------------------

function sseTextRound(text: string): string {
  return [
    `data: {"choices":[{"delta":{"content":${JSON.stringify(text)}}}]}`,
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":200,"completion_tokens":10}}',
    'data: [DONE]',
    '',
  ].join('\n');
}

function sseToolRound(calls: Array<{ name: string; args: Record<string, unknown> }>): string {
  const deltas = calls.map((c, i) => ({
    index: i,
    id: `call_${String(i)}`,
    type: 'function',
    function: { name: c.name, arguments: JSON.stringify(c.args) },
  }));
  return [
    `data: {"choices":[{"delta":{"tool_calls":${JSON.stringify(deltas)}}}]}`,
    'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":100,"completion_tokens":20}}',
    'data: [DONE]',
    '',
  ].join('\n');
}

class MockSseResponse extends EventEmitter {
  headers: Record<string, string> = {};
  chunks: string[] = [];
  ended = false;
  headersSent = false;
  setHeader(name: string, value: string): void {
    this.headers[name.toLowerCase()] = value;
    this.headersSent = true;
  }
  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return true;
  }
  end(): void {
    this.ended = true;
    this.emit('finish');
  }
  parsedEvents(): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    for (const chunk of this.chunks) {
      for (const line of chunk.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        try {
          const obj = JSON.parse(trimmed.replace(/^data:\s*/, '')) as Record<string, unknown>;
          out.push(obj);
        } catch {
          // ignore ping or partial
        }
      }
    }
    return out;
  }
}

await check('turn with an unrelated checkpoint clones and lists the import instead of resuming the checkpoint', async () => {
  const { saveTurnCheckpoint } = await import('../turnState.ts');
  const { handleOrchestratedChat, clearTurnCancellation } = await import('../apiOrchestrator.ts');

  const sessionId = 'session_72167ec6b6594a53b0847fa2069c5a69';
  const ownerKey = PAIRING_X;
  ensureSessionAccess(sessionId, PAIRING_X);
  clearTurnCancellation(sessionId);
  const projDir = path.join(tmpRoot, 'projects', sessionId);
  await fs.promises.mkdir(projDir, { recursive: true });
  await fs.promises.writeFile(path.join(projDir, 'index.html'), '<!DOCTYPE html><html><body>Shaadi Mubarak</body></html>', 'utf-8');
  // An interrupted Shaadi-style checkpoint: 18 pending tasks.
  const pendingFiles = Array.from({ length: 18 }, (_, i) => `projects/${sessionId}/page${String(i + 1)}.html`);
  await saveTurnCheckpoint({
    turnId: 'turn_shaadi_interrupted',
    sessionId,
    ownerKey,
    mode: 'coding',
    prompt: 'Build Shaadi Mubarak site',
    status: 'exhausted',
    startedAt: Date.now() - 60000,
    updatedAt: Date.now() - 30000,
    actionSteps: [{ id: 's1', kind: 'code', label: 'Wrote index.html', status: 'done', timestamp: Date.now() - 50000 }],
    activityLogs: ['Wrote index.html'],
    actionLog: 'Writing page2.html...',
    modifiedFiles: [`projects/${sessionId}/index.html`],
    committedText: 'Started Shaadi build...',
    teamStatuses: [],
    pendingQuestion: null,
    failedApis: [],
    doneFiles: [`projects/${sessionId}/index.html`],
    pendingFiles,
    failedFiles: [],
    checkpoint: {
      roundsCompleted: 1,
      mutatedFiles: [`projects/${sessionId}/index.html`],
      didMutateFiles: true,
      calledAnyTool: true,
      planCompleted: false,
      skillsRead: [],
      repairRounds: 0,
      repairOutputTokens: 0,
      turnStartedAtMs: Date.now() - 60000,
      verificationDone: false,
      continuationNudges: 0,
      reviewed: false,
    },
  });

  const origFetch = globalThis.fetch;
  const bodies: string[] = [];
  let mainLoopCalls = 0;
  // The fake git must be on PATH while the turn's tools run.
  process.env.PATH = `${fakeBin}:${origPath}`;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const bodyStr = typeof init?.body === 'string' ? init.body : '';
    bodies.push(bodyStr);
    if (!bodyStr.includes('SAVED CHECKPOINT RESUME') || !bodyStr.includes('"github_import"')) {
      // Intent gate / planner / any pre-loop call, or a loop call without
      // the tool declarations: plain text round.
      return new Response(sseTextRound('Understood.'), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    mainLoopCalls++;
    if (mainLoopCalls === 1) {
      return new Response(sseToolRound([{ name: 'github_import', args: { repoUrl: REPO_URL } }]), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    if (mainLoopCalls === 2) {
      const m = /into (projects\/import_[A-Za-z0-9_.-]+)\//.exec(bodyStr);
      assert.ok(m, `second loop call must carry the import result, body: ${bodyStr.slice(0, 500)}`);
      return new Response(sseToolRound([{ name: 'list_dir', args: { DirectoryPath: m[1] } }]), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    return new Response(sseTextRound('Cloned and listed the imported project.'), {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
  }) as typeof fetch;

  try {
    const res = new MockSseResponse();
    await handleOrchestratedChat({
      messages: [{ role: 'user', parts: [{ text: `Clone the repo ${REPO_URL} and list its files` }] }],
      mode: 'general',
      sessionId,
      pairingId: PAIRING_X,
      userKeys: [
        { id: 'k_g_working', name: 'Groq Working', provider: 'groq', apiKey: 'gsk_workingkey99999999999', model: 'llama-3.3-70b-versatile', rpmLimit: 30, isActive: true },
      ],
      preferOnlyCustomKeys: true,
    }, res as never);

    assert.ok(bodies.some((b) => b.includes('SAVED CHECKPOINT RESUME')), 'turn must still inject the checkpoint-resume brief');
    assert.ok(
      bodies.some((b) => b.includes('SAVED CHECKPOINT RESUME') && b.includes('NOT the current request')),
      'resume brief must mark the checkpoint tasks as background, not the current request',
    );
    assert.ok(mainLoopCalls >= 3, `scripted model must reach the final text round, only ${String(mainLoopCalls)} main-loop calls seen`);
    const listCallBody = bodies.find((b) => b.includes('SAVED CHECKPOINT RESUME') && b.includes('"list_dir"'));
    assert.ok(listCallBody, 'the turn must call list_dir on the import');
    // The list_dir tool result is fed back to the model in the next call:
    // it must name the imported files, never the access denial.
    const afterListBody = bodies.filter((b) => b.includes('SAVED CHECKPOINT RESUME')).slice(2).join('\n');
    assert.ok(afterListBody.includes('README.md'), `list_dir result must reach the model with the imported files, got: ${afterListBody.slice(0, 800)}`);
    assert.ok(!afterListBody.includes('Access denied'), 'list_dir on the import must not be denied in the turn');
    assert.ok(res.parsedEvents().some((e) => e.type === 'done'), 'turn must end with a done event');
  } finally {
    globalThis.fetch = origFetch;
    process.env.PATH = origPath;
  }
});

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed:\n${failures.join('\n')}`);
  process.exit(1);
}
console.log(`\nAll ${String(checks)} github-import ownership checks passed!`);
