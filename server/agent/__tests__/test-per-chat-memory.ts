// Per-chat memory tests — docs/PER_CHAT_MEMORY.md contract (site leg).
//
// Run: npx tsx server/agent/__tests__/test-per-chat-memory.ts
// Exit 0 on pass, non-zero on failure.
//
// Covers: recall-block verbatim format, summary-refresh rule (lag >= 5,
// empty summary + >= 2 turns), recall isolation between two chats (no
// cross-chat leak), local fallback with no env vars set, write-back caps,
// last-writer-wins by updatedAtMs, and the casual no-work turn recording
// nothing. The model call is stubbed — no live API is used.
import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';

delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
delete process.env.AGENT_FIRESTORE_UID;

const {
  loadPerChatMemory,
  buildPerChatMemoryBlock,
  recordChatTurn,
  savePerChatMemory,
  shouldRefreshSummary,
  buildSummaryPrompt,
  getPerChatMemoryStatus,
  emptyMemory,
  memoryFileStem,
} = await import('../perChatMemory.ts');
const { isCloudEnabled } = await import('../durableMemory.ts');

const failures: string[] = [];
let checks = 0;

function check(name: string, fn: () => void): void {
  checks += 1;
  try {
    fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    console.log(`  FAIL: ${name}`);
  }
}

async function checkAsync(name: string, fn: () => Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    console.log(`  FAIL: ${name}`);
  }
}

const CHAT_A = '__test_pcm_alpha__';
const CHAT_B = '__test_pcm_beta__';
const CHAT_C = '__test_pcm_gamma__';
const CHAT_D = '__test_pcm_delta__';
const CHAT_E = '__test_pcm_epsilon__';

async function cleanup(): Promise<void> {
  const dir = path.resolve(process.cwd(), 'data', 'chats');
  for (const id of [CHAT_A, CHAT_B, CHAT_C, CHAT_D, CHAT_E]) {
    // MEM-L2: memory files are hash-suffixed now — remove both the new
    // name and any pre-hash file so the run starts clean.
    await fs.rm(path.join(dir, `${memoryFileStem(id)}.memory.json`), { force: true }).catch(() => {});
    await fs.rm(path.join(dir, `${id}.memory.json`), { force: true }).catch(() => {});
  }
}

async function main(): Promise<void> {
  await cleanup();

  await checkAsync('cloud disabled with no env vars set', async () => {
    assert.equal(isCloudEnabled(), false);
    const status = await getPerChatMemoryStatus();
    assert.equal(status.mode, 'local');
    assert.equal(status.configured, false);
    assert.equal(status.uidLinked, false);
  });

  check('recall block is empty when there is no memory', () => {
    assert.equal(buildPerChatMemoryBlock(null), '');
    assert.equal(buildPerChatMemoryBlock(emptyMemory('x')), '');
  });

  check('recall block matches the verbatim contract format', () => {
    const m = emptyMemory('x');
    m.summary = 'Building a shop site.';
    m.decisions = [{ text: 'Use blue theme', createdAtMs: 1 }];
    m.workDone = [{ text: 'Worked on: index.html', createdAtMs: 2 }];
    m.openItems = ['Add checkout page'];
    const block = buildPerChatMemoryBlock(m);
    assert.ok(block.startsWith('In this chat so far:\nSummary: Building a shop site.\n'));
    assert.ok(block.includes('Decisions: • Use blue theme'));
    assert.ok(block.includes('Work done: • Worked on: index.html'));
    assert.ok(block.includes('Open items: • Add checkout page'));
  });

  check('summary-refresh rule: lag >= 5, empty summary + >= 2 turns', () => {
    const m = emptyMemory('x');
    m.summarizedTurnCount = 3;
    assert.equal(shouldRefreshSummary(m, 8), true); // lag 5
    assert.equal(shouldRefreshSummary(m, 7), true); // empty summary, >= 2 turns
    const withSummary = { ...m, summary: 'Something recorded.' };
    assert.equal(shouldRefreshSummary(withSummary, 7), false); // lag 4
    assert.equal(shouldRefreshSummary(withSummary, 8), true); // lag 5
    assert.equal(shouldRefreshSummary(null, 1), false);
    assert.equal(shouldRefreshSummary(null, 2), true);
  });

  check('summary prompt uses old summary + new turns only', () => {
    const p = buildSummaryPrompt('Old summary.', 'User: build a shop');
    assert.ok(p.includes('Old summary.'));
    assert.ok(p.includes('User: build a shop'));
    assert.ok(!p.toLowerCase().includes('full history'));
  });

  await checkAsync('local fallback: record + load round-trip with no cloud', async () => {
    const recorded = await recordChatTurn(CHAT_A, {
      userText: 'Build me a blue shop site',
      assistantText: 'Done — blue shop site built.',
      toolsUsed: ['write_to_file'],
      filesChanged: ['projects/alpha/index.html'],
      decisions: ['Blue theme for the shop'],
    });
    assert.ok(recorded, 'expected recordChatTurn to return memory');
    assert.equal(recorded.conversationId, CHAT_A);
    assert.equal(recorded.decisions[0].text, 'Blue theme for the shop');
    assert.ok(recorded.workDone[0].text.includes('projects/alpha/index.html'));
    const file = await fs.readFile(
      path.resolve(process.cwd(), 'data', 'chats', `${memoryFileStem(CHAT_A)}.memory.json`),
      'utf-8',
    );
    assert.ok(file.includes('Blue theme for the shop'));
    const loaded = await loadPerChatMemory(CHAT_A);
    assert.ok(loaded, 'expected loadPerChatMemory to return memory');
    assert.equal(loaded.decisions[0].text, 'Blue theme for the shop');
  });

  await checkAsync('recall isolation: two chats never leak into each other', async () => {
    await recordChatTurn(CHAT_B, {
      userText: 'Make a red game site',
      assistantText: 'Red game site done.',
      toolsUsed: ['write_to_file'],
      filesChanged: ['projects/beta/index.html'],
      decisions: ['Red theme for the game'],
    });
    const a = await loadPerChatMemory(CHAT_A);
    const b = await loadPerChatMemory(CHAT_B);
    assert.ok(a && b);
    const blockA = buildPerChatMemoryBlock(a);
    const blockB = buildPerChatMemoryBlock(b);
    for (const secret of ['red game', 'Red theme for the game', 'projects/beta']) {
      assert.ok(!blockA.toLowerCase().includes(secret.toLowerCase()), `A leaked B: ${secret}`);
    }
    for (const secret of ['blue shop', 'Blue theme for the shop', 'projects/alpha']) {
      assert.ok(!blockB.toLowerCase().includes(secret.toLowerCase()), `B leaked A: ${secret}`);
    }
    assert.ok(blockA.includes('Blue theme for the shop'));
    assert.ok(blockB.includes('Red theme for the game'));
  });

  await checkAsync('summary update via stub summarizer when lag is due', async () => {
    const stub = (prompt: string): Promise<string> => {
      assert.ok(prompt.includes('Add a cart page'), 'summary prompt must carry the new turn');
      return Promise.resolve('STUB SUMMARY: blue shop built, blue theme decided.');
    };
    const updated = await recordChatTurn(
      CHAT_A,
      {
        userText: 'Add a cart page',
        assistantText: 'Cart page added.',
        filesChanged: ['projects/alpha/cart.html'],
      },
      { totalTurns: 6, summarizer: stub },
    );
    assert.ok(updated, 'expected recordChatTurn to return updated memory');
    assert.equal(updated.summary, 'STUB SUMMARY: blue shop built, blue theme decided.');
    assert.equal(updated.summarizedTurnCount, 6);
    // The stub summary must not leak into the other chat's recall.
    const b = await loadPerChatMemory(CHAT_B);
    assert.ok(!buildPerChatMemoryBlock(b).includes('STUB SUMMARY'));
  });

  await checkAsync('casual no-work turn records nothing and creates no file', async () => {
    const result = await recordChatTurn(CHAT_C, {
      userText: 'hi',
      assistantText: 'Hello!',
    });
    assert.equal(result, null);
    const loaded = await loadPerChatMemory(CHAT_C);
    assert.equal(loaded, null);
    await assert.rejects(
      fs.readFile(path.resolve(process.cwd(), 'data', 'chats', `${memoryFileStem(CHAT_C)}.memory.json`), 'utf-8'),
    );
  });

  await checkAsync('decisions cap at 50, newest first', async () => {
    const many = Array.from({ length: 55 }, (_, i) => `Decision ${String(i)}`);
    const recorded = await recordChatTurn(CHAT_D, {
      userText: 'decide many things',
      assistantText: 'decided.',
      decisions: many,
    });
    assert.ok(recorded, 'expected recordChatTurn to return memory');
    assert.equal(recorded.decisions.length, 50);
    assert.equal(recorded.decisions[0].text, 'Decision 0');
  });

  await checkAsync('last-writer-wins: stale save does not overwrite newer local record', async () => {
    const fresh = emptyMemory(CHAT_E);
    fresh.summary = 'Newer summary.';
    fresh.updatedAtMs = 2000;
    await savePerChatMemory(fresh);
    const stale = emptyMemory(CHAT_E);
    stale.summary = 'Stale summary.';
    stale.updatedAtMs = 1000;
    await savePerChatMemory(stale);
    const loaded = await loadPerChatMemory(CHAT_E);
    assert.ok(loaded, 'expected loadPerChatMemory to return memory');
    assert.equal(loaded.summary, 'Newer summary.');
    assert.equal(loaded.updatedAtMs, 2000);
  });

  await checkAsync('status counts local chats with memory', async () => {
    const status = await getPerChatMemoryStatus();
    assert.equal(status.mode, 'local');
    assert.ok(status.counts.chatsWithMemory >= 3, `expected >= 3, got ${String(status.counts.chatsWithMemory)}`);
  });

  await cleanup();
  console.log(`\nper-chat memory: ${String(checks - failures.length)}/${String(checks)} checks passed`);
  if (failures.length > 0) {
    console.log('failures:');
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
}

await main();
