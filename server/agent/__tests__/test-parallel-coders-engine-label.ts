/**
 * Parallel coders — engine label (2026-12-09, local).
 * Pins the Antigravity-default change: the first-attempt step output
 * says `Engine: antigravity` when coderEngine is unset and
 * `Engine: chat` when it is explicitly 'chat' (the retry always says
 * 'chat'). The stub coderFn bypasses coder selection, so this pins
 * the label, not which coder ran — the selection itself is covered by
 * the default expression in runParallelCoders.
 * Repo style: standalone `npx tsx
 * server/agent/__tests__/test-parallel-coders-engine-label.ts`,
 * node:assert. Run from the repo root.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Env is read at call time by some imported modules — set inert test values
// before the imports (same pattern as test-parallel-coders-audit20.ts).
process.env.SERVER_AUTH_TOKEN = 'test-token';
process.env.GITHUB_TOKEN = 'test-token';
process.env.RENDER_API_KEY = 'test-token';
process.env.NODE_ENV = 'test';

const { runParallelCoders } = await import('../parallelBuild.js');

let checks = 0;

const fakeKey = (id: string, provider: 'gemini' | 'groq' | 'openrouter'): { id: string; provider: 'gemini' | 'groq' | 'openrouter'; name: string; key: string; source: 'env'; cooldownUntil: number; uses: number } => (
  { id, provider, name: id, key: `fake-${id}`, source: 'env', cooldownUntil: 0, uses: 0 }
);

const PARTS = [
  { title: 'Pages', files: ['index.html', 'products.html'] },
  { title: 'Cart', files: ['cart.html', 'checkout.html'] },
];

async function runWithEngine(coderEngine: 'chat' | 'antigravity' | undefined): Promise<string[]> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parallel-coders-engine-'));
  process.chdir(tmpDir);
  const outputs: string[] = [];
  const coderFn = (o: { system: string; user: string; chain: string[]; pinKeyId?: string; maxTokens: number; timeoutMs: number }): Promise<{ text: string; model: string }> => {
    const partMatch = /YOUR PART \((\d+) of/.exec(o.user);
    const partIndex = partMatch ? Number.parseInt(partMatch[1], 10) - 1 : 0;
    const files = PARTS[partIndex].files;
    const text = files.map((f) => `--- FILE: ${f} ---\n// ${f}\n--- END FILE ---`).join('\n');
    return Promise.resolve({ text, model: 'test-model' });
  };
  await runParallelCoders({
    task: 'Build a small shop',
    architecture: 'Test shop, mobile-first',
    parts: PARTS,
    keys: [fakeKey('test-key-1', 'gemini'), fakeKey('test-key-2', 'gemini')],
    sessionId: `engine-${coderEngine ?? 'unset'}`,
    execCtx: {
      sessionId: `engine-${coderEngine ?? 'unset'}`,
      onAgentStep: (step) => {
        if (step.output !== undefined) outputs.push(step.output);
      },
    },
    coderFn,
    ...(coderEngine !== undefined ? { coderEngine } : {}),
  });
  return outputs;
}

{
  const outputs = await runWithEngine(undefined);
  const engineLine = outputs.find((o) => o.includes('Engine:'));
  assert.ok(engineLine !== undefined, 'a step output carries an Engine line when coderEngine is unset');
  assert.ok(engineLine.includes('Engine: antigravity'), `unset coderEngine labels antigravity, got: ${engineLine}`);
  checks++;
  console.log('ok - unset coderEngine labels the first attempt antigravity');
}

{
  const outputs = await runWithEngine('chat');
  const engineLine = outputs.find((o) => o.includes('Engine:'));
  assert.ok(engineLine !== undefined, 'a step output carries an Engine line when coderEngine is chat');
  assert.ok(engineLine.includes('Engine: chat'), `explicit chat labels chat, got: ${engineLine}`);
  checks++;
  console.log('ok - explicit coderEngine chat labels the first attempt chat');
}

console.log(`\n${checks} checks passed — test-parallel-coders-engine-label`);
