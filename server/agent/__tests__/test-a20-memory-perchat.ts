// MEMORY-SYNC audit fixes (Phase 2, cluster MEMORY-SYNC) — M79, M80,
// M81, L92, L96.
//
// Run: npx tsx server/agent/__tests__/test-a20-memory-perchat.ts
// Exit 0 on pass, non-zero on failure.
//
// The cloud is an in-memory fake Firestore injected via
// setDurableMemoryCloudHandleForTests (no credentials, no network).
// The working directory is a fresh temp dir, so no real data/ file is
// ever touched.
//
// Covers:
//   M79 — persona cloud-wins uses cloud values verbatim: a blank cloud
//         field stays blank (intentionally cleared), never resurrected
//         from the stale local value; an absent cloud field still falls
//         back to local.
//   M80 — per-chat memory is owner-gated inside load/record/save: a
//         foreign pairing's record is refused (negative control), the
//         owner's own record works, and the pairing stamp is verified
//         on load.
//   M81 — two concurrent recordChatTurn calls for one chat both survive
//         (serialised load -> modify -> save, no silent overwrite).
//   L92 — oversized decisions/workDone/openItems are capped on read
//         (toPerChatMemory) and before the cloud write.
//   L96 — refreshSummary reuses the StoredChat rolling summary when it
//         already covers the same turns (no second model call, no drift).
//   R1 L1 — getPerChatMemoryStatus counts only the caller's own local
//         files / cloud records (pairing stamp + ownerMatches), never
//         another pairing's chats.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'a20-memory-perchat-'));
process.chdir(tmp);
delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
delete process.env.AGENT_FIRESTORE_UID;

// ---------------------------------------------------------------------------
// In-memory fake Firestore (same minimal chain as test-a20-memory-sync).
// ---------------------------------------------------------------------------
type FakeDocSnap = { id: string; data: () => Record<string, unknown> };

class FakeRef {
  constructor(
    private readonly store: Map<string, unknown>,
    private readonly refPath: string,
  ) {}

  collection(name: string): FakeCollection {
    return new FakeCollection(this.store, `${this.refPath}/${name}`);
  }

  doc(id: string): FakeRef {
    return new FakeRef(this.store, `${this.refPath}/${id}`);
  }

  get(): Promise<{ exists: boolean; id: string; data: () => unknown }> {
    const data = this.store.get(this.refPath);
    const id = this.refPath.split('/').pop() || '';
    return Promise.resolve({ exists: data !== undefined, id, data: () => data });
  }

  set(data: Record<string, unknown>, opts?: { merge?: boolean }): Promise<void> {
    if (opts?.merge) {
      const prev = this.store.get(this.refPath);
      const base =
        prev && typeof prev === 'object' && !Array.isArray(prev)
          ? (prev as Record<string, unknown>)
          : {};
      this.store.set(this.refPath, { ...base, ...data });
    } else {
      this.store.set(this.refPath, { ...data });
    }
    return Promise.resolve();
  }
}

class FakeQuery {
  constructor(
    private readonly store: Map<string, unknown>,
    private readonly collPath: string,
    private readonly orderField: string | null = null,
    private readonly limitN: number | null = null,
    private readonly afterId: string | null = null,
  ) {}

  orderBy(field: string): FakeQuery {
    return new FakeQuery(this.store, this.collPath, field, this.limitN, this.afterId);
  }

  limit(n: number): FakeQuery {
    return new FakeQuery(this.store, this.collPath, this.orderField, n, this.afterId);
  }

  startAfter(doc: FakeDocSnap): FakeQuery {
    return new FakeQuery(this.store, this.collPath, this.orderField, this.limitN, doc.id);
  }

  get(): Promise<{ docs: FakeDocSnap[] }> {
    let docs: FakeDocSnap[] = [];
    for (const [key, value] of this.store) {
      if (!key.startsWith(`${this.collPath}/`)) continue;
      const rest = key.slice(this.collPath.length + 1);
      if (rest.includes('/')) continue;
      const record = value as Record<string, unknown>;
      docs.push({ id: rest, data: () => record });
    }
    if (this.orderField) {
      const field = this.orderField;
      docs = [...docs].sort((a, b) => {
        const av = typeof a.data()[field] === 'number' ? (a.data()[field] as number) : 0;
        const bv = typeof b.data()[field] === 'number' ? (b.data()[field] as number) : 0;
        return av - bv;
      });
    }
    if (this.afterId !== null) {
      const idx = docs.findIndex((d) => d.id === this.afterId);
      docs = idx >= 0 ? docs.slice(idx + 1) : [];
    }
    if (this.limitN !== null) docs = docs.slice(0, this.limitN);
    return Promise.resolve({ docs });
  }
}

class FakeCollection extends FakeQuery {
  private readonly storeRef: Map<string, unknown>;
  private readonly pathRef: string;

  constructor(
    store: Map<string, unknown>,
    collPath: string,
  ) {
    super(store, collPath);
    this.storeRef = store;
    this.pathRef = collPath;
  }

  doc(id: string): FakeRef {
    return new FakeRef(this.storeRef, `${this.pathRef}/${id}`);
  }
}

class FakeFirestore {
  readonly store = new Map<string, unknown>();

  collection(name: string): FakeCollection {
    return new FakeCollection(this.store, name);
  }
}

const failures: string[] = [];
let checks = 0;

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

const dm = await import('../durableMemory.ts');
const pcm = await import('../perChatMemory.ts');
const persona = await import('../persona.ts');
const { claimSession, ensureSessionAccess } = await import('../sessionOwnership.ts');

const fake = new FakeFirestore();
dm.setDurableMemoryCloudHandleForTests({ db: fake as never, uid: 'test-uid' });

function chatsDir(): string {
  const dir = path.join(tmp, 'data', 'chats');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// MEM-L2: per-chat memory files are hash-suffixed now — seed/read
// through the module's stem so the file lands where the module reads it.
function writeMemoryFile(id: string, data: Record<string, unknown>): void {
  fs.writeFileSync(path.join(chatsDir(), `${pcm.memoryFileStem(id)}.memory.json`), JSON.stringify(data), 'utf-8');
}

function readMemoryFile(id: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(chatsDir(), `${pcm.memoryFileStem(id)}.memory.json`), 'utf-8')) as Record<
    string,
    unknown
  >;
}

const stubSummarizer = (): Promise<string> => Promise.resolve('Stub summary.');

async function main(): Promise<void> {
  // --- M79: a blank cloud field is an intentional clear, not a fallback.
  await checkAsync('M79: cloud-wins blank persona fields stay blank (no resurrection)', async () => {
    fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'data', 'persona.json'),
      JSON.stringify({
        assistantName: 'Nexus',
        personality: 'warm',
        memoryText: 'local memory that was cleared in the app',
        characterText: 'local character that was cleared in the app',
        identityText: 'local identity that was cleared in the app',
        updatedAtMs: 100,
        facts: [],
      }),
      'utf-8',
    );
    fake.store.set('nexus_users/test-uid/identity/shared', {
      assistantName: 'Nexus',
      personality: 'warm',
      memoryText: '',
      characterText: 'cloud character',
      identityText: '',
      userFacts: [],
      updatedAtMs: 200,
      schemaVersion: 1,
      ownerUid: 'test-uid',
    });
    const { snapshot, source } = await persona.loadPersonaWithSource('legacy');
    assert.equal(source, 'cloud', `expected cloud source, got ${source}`);
    assert.equal(snapshot.memoryText, '', 'cleared cloud memoryText was resurrected from local');
    assert.equal(snapshot.identityText, '', 'cleared cloud identityText was resurrected from local');
    assert.equal(snapshot.characterText, 'cloud character', 'cloud characterText not used');
    // The merged snapshot mirrored locally must also carry the blanks —
    // otherwise the next savePersona would push the resurrected text up.
    const mirrored = JSON.parse(fs.readFileSync(path.join(tmp, 'data', 'persona.json'), 'utf-8')) as {
      memoryText: string;
      identityText: string;
    };
    assert.equal(mirrored.memoryText, '', 'mirrored persona.json resurrected memoryText');
    assert.equal(mirrored.identityText, '', 'mirrored persona.json resurrected identityText');
  });

  await checkAsync('M79: an absent cloud field still falls back to local', async () => {
    fs.writeFileSync(
      path.join(tmp, 'data', 'persona.json'),
      JSON.stringify({
        assistantName: 'Nexus',
        personality: 'warm',
        memoryText: 'local memory kept',
        characterText: 'local character',
        identityText: 'local identity kept',
        updatedAtMs: 100,
        facts: [],
      }),
      'utf-8',
    );
    // Cloud doc has NO identityText key at all (and no userFacts key).
    fake.store.set('nexus_users/test-uid/identity/shared', {
      assistantName: 'Nexus',
      personality: 'warm',
      memoryText: '',
      characterText: 'cloud character 2',
      updatedAtMs: 300,
      schemaVersion: 1,
      ownerUid: 'test-uid',
    });
    const { snapshot } = await persona.loadPersonaWithSource('legacy');
    assert.equal(snapshot.memoryText, '', 'present-but-blank cloud memoryText must win');
    assert.equal(
      snapshot.identityText,
      'local identity kept',
      'absent cloud identityText must fall back to local',
    );
    assert.equal(snapshot.characterText, 'cloud character 2', 'cloud characterText not used');
  });

  // --- M80: per-chat memory refuses foreign pairings inside the module.
  await checkAsync('M80: record/load refuse a foreign pairing (negative control)', async () => {
    claimSession('chat-foreign', 'pairing-b');
    const refused = await pcm.recordChatTurn(
      'chat-foreign',
      {
        userText: 'attacker turn',
        assistantText: 'attacker reply',
        toolsUsed: ['write_to_file'],
        decisions: ['Attacker decision'],
      },
      { ownerKey: 'legacy', totalTurns: 1, summarizer: stubSummarizer },
    );
    assert.equal(refused, null, 'recordChatTurn into a foreign chat must return null');
    assert.equal(
      fs.existsSync(path.join(chatsDir(), `${pcm.memoryFileStem('chat-foreign')}.memory.json`)),
      false,
      'refused record still wrote a memory file',
    );
    const loaded = await pcm.loadPerChatMemory('chat-foreign', 'legacy');
    assert.equal(loaded, null, 'loadPerChatMemory of a foreign chat must return null');
  });

  await checkAsync('M80: the owning pairing records and reads its own memory', async () => {
    const recorded = await pcm.recordChatTurn(
      'chat-foreign',
      {
        userText: 'owner turn',
        assistantText: 'owner reply',
        toolsUsed: ['write_to_file'],
        decisions: ['Owner decision'],
      },
      { ownerKey: 'pairing-b', totalTurns: 1, summarizer: stubSummarizer },
    );
    assert.ok(recorded, 'owning pairing could not record');
    assert.ok(
      recorded.decisions.some((d) => d.text === 'Owner decision'),
      'recorded decision missing',
    );
    const asOwner = await pcm.loadPerChatMemory('chat-foreign', 'pairing-b');
    assert.ok(asOwner, 'owning pairing could not load its own memory');
    const asLegacy = await pcm.loadPerChatMemory('chat-foreign', 'legacy');
    assert.equal(asLegacy, null, 'legacy caller read a pairing-b record');
    // The stored record is stamped with the owning pairing.
    const stored = readMemoryFile('chat-foreign');
    assert.equal(stored.pairing, 'pairing-b', `expected pairing stamp pairing-b, got ${String(stored.pairing)}`);
  });

  await checkAsync('M80: a record stamped for another pairing is invisible on load', async () => {
    writeMemoryFile('chat-stamped', {
      conversationId: 'chat-stamped',
      summary: 'foreign summary',
      decisions: [],
      workDone: [],
      openItems: [],
      summarizedUpToMs: 0,
      summarizedTurnCount: 0,
      updatedAtMs: 1000,
      schemaVersion: 1,
      pairing: 'pairing-b',
    });
    // No session-owner record exists for chat-stamped, and the file
    // itself is stored data — so the session reads as legacy-owned and
    // the session gate PASSES for the legacy caller. The pairing STAMP
    // is what must refuse the load below.
    assert.equal(
      ensureSessionAccess('chat-stamped', 'legacy'),
      true,
      'session gate should pass for the legacy caller here',
    );
    const asLegacy = await pcm.loadPerChatMemory('chat-stamped', 'legacy');
    assert.equal(asLegacy, null, 'legacy caller read a record stamped pairing-b');
    // The owning pairing cannot reach it either: the session itself is
    // legacy-owned (stored data predates any claim), so the session
    // gate refuses — the stamp and the gate agree the record is not
    // pairing-b's to read through this session.
    const asOwner = await pcm.loadPerChatMemory('chat-stamped', 'pairing-b');
    assert.equal(asOwner, null, 'pairing-b read a record in a legacy-owned session');
  });

  await checkAsync('M80: savePerChatMemory refuses a foreign id (no overwrite)', async () => {
    claimSession('chat-save-foreign', 'pairing-b');
    const memory = pcm.emptyMemory('chat-save-foreign');
    memory.decisions = [{ text: 'Legacy overwrite attempt', createdAtMs: 1 }];
    memory.updatedAtMs = Date.now();
    await pcm.savePerChatMemory(memory, 'legacy');
    assert.equal(
      fs.existsSync(path.join(chatsDir(), `${pcm.memoryFileStem('chat-save-foreign')}.memory.json`)),
      false,
      'savePerChatMemory wrote a foreign record',
    );
  });

  // --- M81: concurrent turns for one chat must both survive.
  await checkAsync('M81: two concurrent recordChatTurn calls both survive', async () => {
    const chatId = 'chat-race';
    const [first, second] = await Promise.all([
      pcm.recordChatTurn(
        chatId,
        {
          userText: 'turn one',
          assistantText: 'reply one',
          toolsUsed: ['write_to_file'],
          decisions: ['Decision one'],
        },
        { ownerKey: 'legacy', totalTurns: 1, summarizer: stubSummarizer },
      ),
      pcm.recordChatTurn(
        chatId,
        {
          userText: 'turn two',
          assistantText: 'reply two',
          toolsUsed: ['write_to_file'],
          decisions: ['Decision two'],
        },
        { ownerKey: 'legacy', totalTurns: 1, summarizer: stubSummarizer },
      ),
    ]);
    assert.ok(first && second, 'one of the concurrent turns returned null');
    const final = await pcm.loadPerChatMemory(chatId, 'legacy');
    assert.ok(final, 'memory missing after concurrent turns');
    const texts = final.decisions.map((d) => d.text);
    assert.ok(texts.includes('Decision one'), `Decision one lost in the race: ${texts.join(', ')}`);
    assert.ok(texts.includes('Decision two'), `Decision two lost in the race: ${texts.join(', ')}`);
    assert.equal(final.workDone.length, 2, `expected 2 work entries, got ${String(final.workDone.length)}`);
  });

  // --- L92: caps enforced on read and before the cloud write.
  await checkAsync('L92: oversized records are capped on read', async () => {
    const decisions = Array.from({ length: 60 }, (_, i) => ({ text: `Decision ${String(i)}`, createdAtMs: i }));
    const workDone = Array.from({ length: 60 }, (_, i) => ({ text: `Work ${String(i)}`, createdAtMs: i }));
    const openItems = Array.from({ length: 25 }, (_, i) => `Open ${String(i)}`);
    writeMemoryFile('chat-oversized', {
      conversationId: 'chat-oversized',
      summary: 'oversized',
      decisions,
      workDone,
      openItems,
      summarizedUpToMs: 0,
      summarizedTurnCount: 0,
      updatedAtMs: 1000,
      schemaVersion: 1,
    });
    const loaded = await pcm.loadPerChatMemory('chat-oversized', 'legacy');
    assert.ok(loaded, 'oversized record failed to load');
    assert.equal(loaded.decisions.length, 50, `expected 50 decisions, got ${String(loaded.decisions.length)}`);
    assert.equal(loaded.workDone.length, 50, `expected 50 workDone, got ${String(loaded.workDone.length)}`);
    assert.equal(loaded.openItems.length, 20, `expected 20 openItems, got ${String(loaded.openItems.length)}`);
  });

  await checkAsync('L92: oversized records are capped before the cloud write', async () => {
    const memory = pcm.emptyMemory('chat-oversized-cloud');
    memory.decisions = Array.from({ length: 60 }, (_, i) => ({ text: `D${String(i)}`, createdAtMs: i }));
    memory.workDone = Array.from({ length: 60 }, (_, i) => ({ text: `W${String(i)}`, createdAtMs: i }));
    memory.openItems = Array.from({ length: 25 }, (_, i) => `O${String(i)}`);
    memory.updatedAtMs = Date.now();
    await pcm.savePerChatMemory(memory, 'legacy');
    const cloud = fake.store.get(
      'nexus_users/test-uid/conversations/chat-oversized-cloud/chatMemory/memory',
    ) as Record<string, unknown> | undefined;
    assert.ok(cloud, 'cloud memory doc was not written');
    assert.equal(
      (cloud.decisions as unknown[]).length,
      50,
      'cloud doc decisions not capped',
    );
    assert.equal(
      (cloud.workDone as unknown[]).length,
      50,
      'cloud doc workDone not capped',
    );
    assert.equal(
      (cloud.openItems as unknown[]).length,
      20,
      'cloud doc openItems not capped',
    );
  });

  // --- L96: refreshSummary reuses the StoredChat summary when it covers.
  await checkAsync('L96: refreshSummary reuses the StoredChat summary (no model call)', async () => {
    const chatId = 'chat-sum-reuse';
    fs.writeFileSync(
      path.join(chatsDir(), `${chatId}.json`),
      JSON.stringify({
        id: chatId,
        title: 'Summary chat',
        createdAt: 1000,
        updatedAt: 4000,
        messages: [
          { role: 'user', text: 'first question', at: 1000 },
          { role: 'model', text: 'first answer', at: 2000 },
          { role: 'user', text: 'second question', at: 3000 },
          { role: 'model', text: 'second answer', at: 4000 },
        ],
        summary: 'Stored rolling summary.',
        summaryUpTo: 4,
      }),
      'utf-8',
    );
    let summarizerCalled = false;
    const memory = pcm.emptyMemory(chatId);
    const next = await pcm.refreshSummary(memory, 2, {
      summarizer: () => {
        summarizerCalled = true;
        return Promise.resolve('Fresh model summary.');
      },
    });
    assert.equal(summarizerCalled, false, 'summarizer ran even though StoredChat covered the turns');
    assert.equal(next.summary, 'Stored rolling summary.', 'StoredChat summary was not reused');
    assert.equal(next.summarizedTurnCount, 2, `expected 2 covered turns, got ${String(next.summarizedTurnCount)}`);
  });

  await checkAsync('L96: refreshSummary still calls the model when StoredChat lags', async () => {
    const chatId = 'chat-sum-lag';
    fs.writeFileSync(
      path.join(chatsDir(), `${chatId}.json`),
      JSON.stringify({
        id: chatId,
        title: 'Lagging summary chat',
        createdAt: 1000,
        updatedAt: 4000,
        messages: [
          { role: 'user', text: 'first question', at: 1000 },
          { role: 'model', text: 'first answer', at: 2000 },
          { role: 'user', text: 'second question', at: 3000 },
          { role: 'model', text: 'second answer', at: 4000 },
        ],
        summary: 'Only the first turn.',
        summaryUpTo: 2,
      }),
      'utf-8',
    );
    let summarizerCalled = false;
    const memory = pcm.emptyMemory(chatId);
    const next = await pcm.refreshSummary(memory, 2, {
      summarizer: () => {
        summarizerCalled = true;
        return Promise.resolve('Fresh model summary.');
      },
    });
    assert.equal(summarizerCalled, true, 'summarizer should run when StoredChat lags');
    assert.equal(next.summary, 'Fresh model summary.', 'model summary was not used');
  });

  // --- L97 tie rule: on an exact updatedAtMs tie the LOCAL record wins.
  await checkAsync('L97: loadPerChatMemory tie keeps the local record', async () => {
    writeMemoryFile('chat-tie', {
      conversationId: 'chat-tie',
      summary: 'local summary wins on tie',
      decisions: [],
      workDone: [],
      openItems: [],
      summarizedUpToMs: 0,
      summarizedTurnCount: 0,
      updatedAtMs: 5000,
      schemaVersion: 1,
    });
    fake.store.set('nexus_users/test-uid/conversations/chat-tie/chatMemory/memory', {
      conversationId: 'chat-tie',
      summary: 'cloud summary loses on tie',
      decisions: [],
      workDone: [],
      openItems: [],
      summarizedUpToMs: 0,
      summarizedTurnCount: 0,
      updatedAtMs: 5000,
      schemaVersion: 1,
    });
    const loaded = await pcm.loadPerChatMemory('chat-tie', 'legacy');
    assert.ok(loaded, 'tied record failed to load');
    assert.equal(
      loaded.summary,
      'local summary wins on tie',
      'tie did not keep the local record',
    );
  });

  // --- R1 L1: getPerChatMemoryStatus counts only the caller's own records.
  await checkAsync('R1 L1: status counts only the caller pairing local files + cloud records', async () => {
    const beforeLegacy = await pcm.getPerChatMemoryStatus('legacy');
    const beforeB = await pcm.getPerChatMemoryStatus('pairing-b');
    // Local: one legacy record (the caller's own), one foreign record.
    const base = {
      summary: 'status probe', decisions: [], workDone: [], openItems: [],
      summarizedUpToMs: 0, summarizedTurnCount: 0, updatedAtMs: 100, schemaVersion: 1,
    };
    writeMemoryFile('chat-status-own', { ...base, conversationId: 'chat-status-own', pairing: 'legacy' });
    writeMemoryFile('chat-status-foreign', { ...base, conversationId: 'chat-status-foreign', pairing: 'pairing-b' });
    // Cloud: one legacy record, one foreign record.
    fake.store.set('nexus_users/test-uid/conversations/chat-cloud-own', {
      title: 'Cloud own', createdAtMs: 1, updatedAtMs: 100, isScheduled: false,
    });
    fake.store.set('nexus_users/test-uid/conversations/chat-cloud-own/chatMemory/memory', {
      ...base, conversationId: 'chat-cloud-own', pairing: 'legacy',
    });
    fake.store.set('nexus_users/test-uid/conversations/chat-cloud-foreign', {
      title: 'Cloud foreign', createdAtMs: 1, updatedAtMs: 100, isScheduled: false,
    });
    fake.store.set('nexus_users/test-uid/conversations/chat-cloud-foreign/chatMemory/memory', {
      ...base, conversationId: 'chat-cloud-foreign', pairing: 'pairing-b',
    });
    // Each caller gains exactly two (their own local-only file + their
    // own cloud-only record — R2 L5-R counts the UNION, not max(), so
    // two disjoint chats are two, not one). The delta form is used
    // because earlier checks already seeded records.
    const afterLegacy = await pcm.getPerChatMemoryStatus('legacy');
    const afterB = await pcm.getPerChatMemoryStatus('pairing-b');
    assert.strictEqual(
      afterLegacy.counts.chatsWithMemory,
      beforeLegacy.counts.chatsWithMemory + 2,
      `legacy status must grow by exactly 2, got ${String(beforeLegacy.counts.chatsWithMemory)} -> ${String(afterLegacy.counts.chatsWithMemory)}`,
    );
    assert.strictEqual(
      afterB.counts.chatsWithMemory,
      beforeB.counts.chatsWithMemory + 2,
      `pairing-b status must grow by exactly 2, got ${String(beforeB.counts.chatsWithMemory)} -> ${String(afterB.counts.chatsWithMemory)}`,
    );
  });

  // --- R2 L5-R: status counts the union of local + cloud chats, not
  // max() — a local-only chat, a cloud-only chat and a chat in both
  // stores are three chats with memory, not two.
  await checkAsync('R2 L5-R: status counts the union of local + cloud chats (overlap counts once)', async () => {
    const before = await pcm.getPerChatMemoryStatus('legacy');
    const base = {
      summary: 'union probe', decisions: [], workDone: [], openItems: [],
      summarizedUpToMs: 0, summarizedTurnCount: 0, updatedAtMs: 100, schemaVersion: 1,
    };
    // Local-only chat + a chat present in both stores.
    writeMemoryFile('chat-union-local', { ...base, conversationId: 'chat-union-local', pairing: 'legacy' });
    writeMemoryFile('chat-union-both', { ...base, conversationId: 'chat-union-both', pairing: 'legacy' });
    // Cloud-only chat + the cloud half of the shared chat.
    fake.store.set('nexus_users/test-uid/conversations/chat-union-cloud', {
      title: 'Cloud union-only', createdAtMs: 1, updatedAtMs: 100, isScheduled: false,
    });
    fake.store.set('nexus_users/test-uid/conversations/chat-union-cloud/chatMemory/memory', {
      ...base, conversationId: 'chat-union-cloud', pairing: 'legacy',
    });
    fake.store.set('nexus_users/test-uid/conversations/chat-union-both', {
      title: 'Cloud union-both', createdAtMs: 1, updatedAtMs: 100, isScheduled: false,
    });
    fake.store.set('nexus_users/test-uid/conversations/chat-union-both/chatMemory/memory', {
      ...base, conversationId: 'chat-union-both', pairing: 'legacy',
    });
    const after = await pcm.getPerChatMemoryStatus('legacy');
    assert.strictEqual(
      after.counts.chatsWithMemory,
      before.counts.chatsWithMemory + 3,
      `union status must grow by exactly 3 (local-only + cloud-only + shared-once), got ${String(before.counts.chatsWithMemory)} -> ${String(after.counts.chatsWithMemory)}`,
    );
  });

  console.log(`\nmemory-perchat (a20): ${String(checks - failures.length)}/${String(checks)} checks passed`);
  if (failures.length > 0) {
    for (const f of failures) console.log(`  FAILED: ${f}`);
    process.exitCode = 1;
  }
}

try {
  await main();
} finally {
  dm.setDurableMemoryCloudHandleForTests(null);
  fs.rmSync(tmp, { recursive: true, force: true });
}
