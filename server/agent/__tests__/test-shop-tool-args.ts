// F3 — tool-arg normalisation: the executor accepts the arg variants the
// model actually sends (lowercase keys, camelCase / legacy aliases,
// "true" strings for the booleans) because canonicalizeToolArgs
// (agentLoop.ts) promotes them to the schema's primary keys at the top
// of executeServerTool. H43 (exists-refusal) stays intact: Overwrite
// must be a real true after coercion, and "false" must NOT count.
//
// Run: npx tsx server/agent/__tests__/test-shop-tool-args.ts  (exit 0 = pass)
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// TMPDIR under home, never /tmp (repo convention).
const homeTmp = path.join(os.homedir(), 'tmp-shop-fix-toolargs');
await fs.mkdir(homeTmp, { recursive: true });
process.env.TMPDIR = homeTmp;
const tmp = await fs.mkdtemp(path.join(homeTmp, 'test-shop-tool-args-'));
const proj = path.join(tmp, 'projects', 'session_test');
await fs.mkdir(proj, { recursive: true });
process.chdir(tmp);

function setEnv(k: string, v: string): void {
  process.env[k] = v;
}
setEnv('GEMINI_API_KEYS', '');
setEnv('GROQ_API_KEYS', '');
setEnv('OPENROUTER_API_KEYS', '');
setEnv('GITHUB_TOKEN', '');
setEnv('RENDER_API_KEY', '');
setEnv('FIREBASE_SERVICE_ACCOUNT_JSON', '');
setEnv('AGENT_FIRESTORE_UID', '');

const { executeServerTool } = await import('../geminiService.ts');
const { canonicalizeToolArgs, toolCallFingerprint } = await import('../agentLoop.ts');

type ToolResult = Record<string, unknown>;
async function tool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const out: unknown = await executeServerTool(name, args, () => {}, { sessionId: 'session_test' });
  if (!out || typeof out !== 'object') throw new Error(`${name} returned non-object`);
  return out as ToolResult;
}
function errText(r: ToolResult): string {
  return typeof r.error === 'string' ? r.error : '';
}

const failures: string[] = [];
let total = 0;
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  total++;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL: ${name}: ${msg}`);
  }
}

// --- canonicalizeToolArgs unit checks --------------------------------------
await check('F3-unit: lowercase keys promote to the primary keys', async () => {
  const out = canonicalizeToolArgs('write_to_file', {
    targetfile: 'a.txt',
    codecontent: 'x',
    description: 'd',
    overwrite: 'true',
  }) as Record<string, unknown>;
  assert.equal(out.TargetFile, 'a.txt');
  assert.equal(out.CodeContent, 'x');
  assert.equal(out.Overwrite, true);
  assert.equal('targetfile' in out, false);
  assert.equal('overwrite' in out, false);
});
await check('F3-unit: primary spelling wins over an alias spelling', async () => {
  const out = canonicalizeToolArgs('write_to_file', {
    TargetFile: 'primary.txt',
    filePath: 'alias.txt',
    CodeContent: 'x',
  }) as Record<string, unknown>;
  assert.equal(out.TargetFile, 'primary.txt');
  assert.equal('filePath' in out, false);
});
await check('F3-unit: "false" string coerces to boolean false', async () => {
  const out = canonicalizeToolArgs('replace_file_content', { AllowMultiple: 'false' }) as Record<string, unknown>;
  assert.equal(out.AllowMultiple, false);
});
await check('F3-unit: unknown keys and unlisted tools pass through untouched', async () => {
  const args = { TargetFile: 'a.txt', SomethingElse: 1 };
  assert.equal(canonicalizeToolArgs('write_to_file', args), args);
  const other = { foo: 'bar' };
  assert.equal(canonicalizeToolArgs('run_command', other), other);
  assert.equal(canonicalizeToolArgs('write_to_file', 'not-a-record'), 'not-a-record');
});
await check('F3-unit: canonicalising does not mutate the input record', async () => {
  const args = { filePath: 'a.txt', content: 'x' };
  canonicalizeToolArgs('write_to_file', args);
  assert.deepEqual(Object.keys(args).sort(), ['content', 'filePath']);
});
await check('F3-unit: variant spellings fingerprint equal to the primary spelling', async () => {
  const a = toolCallFingerprint({ name: 'write_to_file', args: { TargetFile: 'x.html', CodeContent: 'hi' } });
  const b = toolCallFingerprint({ name: 'write_to_file', args: { filePath: 'x.html', content: 'hi' } });
  assert.equal(a, b);
});

// --- write_to_file variants -------------------------------------------------
await check('F3-write: lowercase targetfile/codecontent writes the file', async () => {
  const r = await tool('write_to_file', {
    targetfile: 'projects/session_test/lower.txt',
    codecontent: 'lower\n',
    description: 'lowercase keys',
  });
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.equal(await fs.readFile(path.join(proj, 'lower.txt'), 'utf-8'), 'lower\n');
});
await check('F3-write: camelCase filePath + legacy content writes the file', async () => {
  const r = await tool('write_to_file', {
    filePath: 'projects/session_test/camel.txt',
    content: 'camel\n',
    Description: 'camelCase keys',
  });
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.equal(await fs.readFile(path.join(proj, 'camel.txt'), 'utf-8'), 'camel\n');
});
await check('F3-write: path alias writes the file', async () => {
  const r = await tool('write_to_file', {
    path: 'projects/session_test/pathalias.txt',
    CodeContent: 'via path\n',
    Description: 'path alias',
  });
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.equal(await fs.readFile(path.join(proj, 'pathalias.txt'), 'utf-8'), 'via path\n');
});
await check('F3-write: overwrite "true" string replaces an existing file', async () => {
  await fs.writeFile(path.join(proj, 'over.txt'), 'original\n', 'utf-8');
  const r = await tool('write_to_file', {
    targetfile: 'projects/session_test/over.txt',
    codecontent: 'replaced\n',
    overwrite: 'true',
  });
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.equal(await fs.readFile(path.join(proj, 'over.txt'), 'utf-8'), 'replaced\n');
});
await check('F3-write: append "true" string appends to an existing file', async () => {
  const r = await tool('write_to_file', {
    TargetFile: 'projects/session_test/over.txt',
    CodeContent: 'more\n',
    append: 'true',
  });
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.equal(await fs.readFile(path.join(proj, 'over.txt'), 'utf-8'), 'replaced\nmore\n');
});
await check('F3-write: overwrite "false" string still refuses (H43 intact)', async () => {
  const r = await tool('write_to_file', {
    TargetFile: 'projects/session_test/over.txt',
    CodeContent: 'nope\n',
    Overwrite: 'false',
  });
  assert.ok(errText(r).includes('Overwrite'), `expected an Overwrite refusal, got ${JSON.stringify(r)}`);
  assert.equal(await fs.readFile(path.join(proj, 'over.txt'), 'utf-8'), 'replaced\nmore\n');
});
await check('F3-write: no Overwrite still refuses an existing file (H43 intact)', async () => {
  const r = await tool('write_to_file', {
    targetfile: 'projects/session_test/over.txt',
    codecontent: 'nope\n',
  });
  assert.ok(errText(r).includes('Overwrite'), `expected an Overwrite refusal, got ${JSON.stringify(r)}`);
  assert.equal(await fs.readFile(path.join(proj, 'over.txt'), 'utf-8'), 'replaced\nmore\n');
});

// --- replace_file_content variants ------------------------------------------
await check('F3-replace: oldText/newText + filePath edits the file', async () => {
  await fs.writeFile(path.join(proj, 'edit.txt'), 'hello world\n', 'utf-8');
  const r = await tool('replace_file_content', {
    filePath: 'projects/session_test/edit.txt',
    oldText: 'world',
    newText: 'there',
  });
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.equal(await fs.readFile(path.join(proj, 'edit.txt'), 'utf-8'), 'hello there\n');
});
await check('F3-replace: lowercase targetfile/targetcontent/replacementcontent edits', async () => {
  await fs.writeFile(path.join(proj, 'edit2.txt'), 'alpha beta\n', 'utf-8');
  const r = await tool('replace_file_content', {
    targetfile: 'projects/session_test/edit2.txt',
    targetcontent: 'beta',
    replacementcontent: 'gamma',
  });
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.equal(await fs.readFile(path.join(proj, 'edit2.txt'), 'utf-8'), 'alpha gamma\n');
});
await check('F3-replace: AllowMultiple "false" string refuses an ambiguous target', async () => {
  await fs.writeFile(path.join(proj, 'ambig.txt'), 'MARK\nMARK\n', 'utf-8');
  const r = await tool('replace_file_content', {
    TargetFile: 'projects/session_test/ambig.txt',
    TargetContent: 'MARK',
    ReplacementContent: 'HIT',
    AllowMultiple: 'false',
  });
  assert.ok(errText(r).includes('matches 2 places'), `expected an ambiguity refusal, got ${JSON.stringify(r)}`);
  assert.equal(await fs.readFile(path.join(proj, 'ambig.txt'), 'utf-8'), 'MARK\nMARK\n');
});
await check('F3-replace: AllowMultiple "true" string replaces all matches', async () => {
  const r = await tool('replace_file_content', {
    TargetFile: 'projects/session_test/ambig.txt',
    TargetContent: 'MARK',
    ReplacementContent: 'HIT',
    AllowMultiple: 'true',
  });
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.equal(await fs.readFile(path.join(proj, 'ambig.txt'), 'utf-8'), 'HIT\nHIT\n');
});

// --- missing-args errors echo received keys ---------------------------------
await check('F3-error: replace missing-args error echoes the received keys', async () => {
  const r = await tool('replace_file_content', {
    targetfile: 'projects/session_test/edit.txt',
    bogusKey: 1,
  });
  const msg = errText(r);
  assert.ok(msg.includes('Missing required arguments'), `expected a missing-args error, got ${JSON.stringify(r)}`);
  assert.ok(msg.includes('TargetFile'), `error must echo the canonicalised received key, got: ${msg}`);
  assert.ok(msg.includes('bogusKey'), `error must echo the unknown received key, got: ${msg}`);
  assert.ok(!msg.includes('world') && !msg.includes('hello'), 'error must never echo arg values');
});
await check('F3-error: write missing CodeContent echoes the received keys', async () => {
  const r = await tool('write_to_file', { targetfile: 'projects/session_test/x.txt' });
  assert.ok(errText(r).includes('received args: TargetFile'), `expected received-keys echo, got ${JSON.stringify(r)}`);
});

// --- multi_replace variants --------------------------------------------------
await check('F3-multi: filePath alias + oldText/newText chunks edit the file', async () => {
  await fs.writeFile(path.join(proj, 'multi2.txt'), 'one two three\n', 'utf-8');
  const r = await tool('multi_replace_file_content', {
    filePath: 'projects/session_test/multi2.txt',
    ReplacementChunks: [
      { oldText: 'one', newText: '1' },
      { TargetContent: 'two', ReplacementContent: '2' },
    ],
  });
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.equal(await fs.readFile(path.join(proj, 'multi2.txt'), 'utf-8'), '1 2 three\n');
});

// --- other file tools read the canonicalised args ---------------------------
await check('F3-other: view_file accepts the filePath alias', async () => {
  const out: unknown = await executeServerTool('view_file', { filePath: 'projects/session_test/edit.txt' }, () => {}, { sessionId: 'session_test' });
  assert.equal(typeof out, 'string', `expected file content string, got ${JSON.stringify(out)}`);
  assert.ok((out as string).includes('hello there'), `expected file content, got ${JSON.stringify(out)}`);
});
await check('F3-other: list_dir accepts the dirPath alias', async () => {
  const r = await tool('list_dir', { dirPath: 'projects/session_test' });
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.ok(JSON.stringify(r).includes('edit.txt'), `expected a listing with edit.txt, got ${JSON.stringify(r)}`);
});
await check('F3-other: delete_file accepts the filePath alias', async () => {
  await fs.writeFile(path.join(proj, 'todelete.txt'), 'bye\n', 'utf-8');
  const r = await tool('delete_file', { filePath: 'projects/session_test/todelete.txt' });
  assert.equal(r.error, undefined, JSON.stringify(r));
  await assert.rejects(fs.stat(path.join(proj, 'todelete.txt')));
});
await check('F3-other: move accepts camelCase sourcePath/destinationPath', async () => {
  await fs.writeFile(path.join(proj, 'moveme.txt'), 'move\n', 'utf-8');
  const r = await tool('move', {
    sourcePath: 'projects/session_test/moveme.txt',
    destinationPath: 'projects/session_test/moved.txt',
  });
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.equal(await fs.readFile(path.join(proj, 'moved.txt'), 'utf-8'), 'move\n');
  await assert.rejects(fs.stat(path.join(proj, 'moveme.txt')));
});

console.log(`test-shop-tool-args: ${String(total - failures.length)}/${String(total)} checks passed`);
if (failures.length > 0) {
  for (const f of failures) console.log(`  FAIL: ${f}`);
  process.exit(1);
}
await fs.rm(tmp, { recursive: true, force: true });
