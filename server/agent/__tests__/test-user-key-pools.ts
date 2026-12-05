// Per-user key pools (Firestore) tests — storage layout, encryption,
// masking, dedupe, prefs, fail-closed.
//
// Run: npx tsx server/agent/__tests__/test-user-key-pools.ts
// Exit 0 on pass, non-zero on failure.
//
// Layout pinned (2026-12-06 redesign): pools live under the existing
// nexus_users/{uid} tree —
//   nexus_users/{uid}/keyPools/{googleSub}/providers/{provider}
//   nexus_users/{uid}/keyPools/{googleSub}/settings/preferences
// ({uid} is the single AGENT_FIRESTORE_UID root; the {googleSub} doc id
// + the ownerSub field separate accounts. The nexus_users/{uid} doc and
// the intermediate keyPools/{googleSub} doc are never written.)
//
// No live Firestore: a FakeFirestore stands in for the Admin SDK handle.
// No key VALUE is ever asserted in a masked row; encryption round-trip
// goes through readPoolKeysForCall (the call path) only.

import assert from 'node:assert';

const SUB = '111111111111111111111';
const UID = 'test-agent-uid';

// Test-only encryption key (64 hex chars) — not a real secret.
process.env.KEY_POOL_ENCRYPTION_KEY = 'aa'.repeat(32);

type AnyRecord = Record<string, unknown>;

class FakeSnapshot {
  constructor(private readonly dataObj: AnyRecord | null) {}
  get exists(): boolean {
    return this.dataObj !== null;
  }
  data(): AnyRecord | null {
    return this.dataObj ? JSON.parse(JSON.stringify(this.dataObj)) : null;
  }
}

class FakeDocRef {
  constructor(private readonly store: Map<string, AnyRecord>, private readonly path: string) {}
  collection(name: string): FakeCollectionRef {
    return new FakeCollectionRef(this.store, `${this.path}/${name}`);
  }
  async get(): Promise<FakeSnapshot> {
    return new FakeSnapshot(this.store.get(this.path) ?? null);
  }
  async set(data: AnyRecord, _options?: { merge?: boolean }): Promise<void> {
    this.store.set(this.path, JSON.parse(JSON.stringify(data)));
  }
  async delete(): Promise<void> {
    this.store.delete(this.path);
  }
}

class FakeCollectionRef {
  constructor(private readonly store: Map<string, AnyRecord>, private readonly path: string) {}
  doc(id: string): FakeDocRef {
    return new FakeDocRef(this.store, `${this.path}/${id}`);
  }
}

class FakeFirestore {
  readonly store = new Map<string, AnyRecord>();
  collection(name: string): FakeCollectionRef {
    return new FakeCollectionRef(this.store, name);
  }
}

const fakeDb = new FakeFirestore();

const {
  setUserKeyPoolsCloudHandleForTests,
  isUserKeyPoolsAvailable,
  addKeysToPool,
  readPool,
  listMaskedPool,
  listMaskedPools,
  readPoolKeysForCall,
  deletePoolKey,
  readPreferences,
  writePreferences,
  canRestoreServerKeys,
} = await import('../userKeyPools.ts');

setUserKeyPoolsCloudHandleForTests({ db: fakeDb as never, uid: UID, sub: SUB } as never);

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function storeKeys(): string[] {
  return [...fakeDb.store.keys()];
}

async function main(): Promise<void> {
  try {
    await check('handle: available when a cloud handle is set', () => {
      assert.equal(isUserKeyPoolsAvailable(SUB), true);
      assert.equal(canRestoreServerKeys(SUB), true);
      assert.equal(canRestoreServerKeys(null), false);
      assert.equal(canRestoreServerKeys(undefined), false);
    });

    await check('add: valid gemini + groq keys land in nexus_users/{uid}/keyPools/{sub}/providers/{provider}', async () => {
      const added = await addKeysToPool(SUB, 'gemini', [{ key: 'AIzaSyA-test-gemini-key-1234567890', name: 'main' }]);
      assert.equal(added.added.length, 1);
      assert.equal(added.added[0].provider, 'gemini');
      assert.ok(added.added[0].id.startsWith('key-'));
      await addKeysToPool(SUB, 'groq', [{ key: 'gsk_test-groq-key-1234567890' }]);
      const keys = storeKeys();
      assert.ok(keys.includes(`nexus_users/${UID}/keyPools/${SUB}/providers/gemini`), 'gemini provider doc path');
      assert.ok(keys.includes(`nexus_users/${UID}/keyPools/${SUB}/providers/groq`), 'groq provider doc path');
      // The shared root doc and the intermediate sub doc are never written.
      assert.ok(!keys.includes(`nexus_users/${UID}`), 'root doc must not be written');
      assert.ok(!keys.includes(`nexus_users/${UID}/keyPools/${SUB}`), 'intermediate sub doc must not be written');
    });

    await check('read: ownerSub is stamped and checked on read', async () => {
      const pool = await readPool(SUB, 'gemini');
      assert.ok(pool !== null);
      assert.equal(pool.ownerSub, SUB);
      assert.equal(pool.keys.length, 1);
    });

    await check('masked list: hint only, never the value or ciphertext', async () => {
      const masked = await listMaskedPool(SUB, 'gemini');
      assert.equal(masked.length, 1);
      assert.equal(masked[0].hint, 'AIza');
      assert.equal('apiKey' in masked[0], false);
      const serialized = JSON.stringify(masked);
      assert.ok(!serialized.includes('AIzaSyA-test-gemini-key'), 'value must not leak into the masked row');
      const pools = await listMaskedPools(SUB);
      assert.ok(pools.some((m) => m.provider === 'gemini'));
      assert.ok(pools.some((m) => m.provider === 'groq'));
    });

    await check('call path: values decrypt back for the LLM call only', async () => {
      const rows = await readPoolKeysForCall(SUB, 'gemini');
      assert.equal(rows.length, 1);
      assert.equal(rows[0].apiKey, 'AIzaSyA-test-gemini-key-1234567890');
      assert.equal(rows[0].provider, 'gemini');
    });

    await check('add: invalid format is rejected, duplicate is deduped', async () => {
      const bad = await addKeysToPool(SUB, 'gemini', [{ key: 'not-a-real-key' }]);
      assert.equal(bad.added.length, 0);
      assert.equal(bad.rejected.length, 1);
      const before = (await readPool(SUB, 'gemini'))?.keys.length ?? 0;
      const dup = await addKeysToPool(SUB, 'gemini', [{ key: 'AIzaSyA-test-gemini-key-1234567890' }]);
      assert.equal(dup.added.length, 0);
      const after = (await readPool(SUB, 'gemini'))?.keys.length ?? 0;
      assert.equal(after, before);
    });

    await check('add: same value under a different provider is a separate entry', async () => {
      const openRouterKey = 'sk-or-v1-test-openrouter-key-1234567890';
      const added = await addKeysToPool(SUB, 'openrouter', [{ key: openRouterKey }]);
      assert.equal(added.added.length, 1);
      const rows = await readPoolKeysForCall(SUB, 'openrouter');
      assert.equal(rows[0].apiKey, openRouterKey);
    });

    await check('delete: removes the key; deleting again is a no-op', async () => {
      const rows = await readPoolKeysForCall(SUB, 'groq');
      assert.equal(rows.length, 1);
      assert.equal(await deletePoolKey(SUB, 'groq', rows[0].id), true);
      assert.equal((await readPoolKeysForCall(SUB, 'groq')).length, 0);
      assert.equal(await deletePoolKey(SUB, 'groq', rows[0].id), false);
    });

    await check('prefs: write then read back under keyPools/{sub}/settings/preferences', async () => {
      await writePreferences(SUB, { defaultModel: 'gemini-3.8-flash' });
      const prefs = await readPreferences(SUB);
      assert.equal(prefs?.defaultModel, 'gemini-3.8-flash');
      assert.ok(storeKeys().includes(`nexus_users/${UID}/keyPools/${SUB}/settings/preferences`));
    });

    await check('tampered ownerSub: a doc stamped with another owner reads as not-found', async () => {
      const path = `nexus_users/${UID}/keyPools/${SUB}/providers/groq`;
      const existing = fakeDb.store.get(path);
      if (existing) {
        fakeDb.store.set(path, { ...existing, ownerSub: '999999999999999999999' });
      } else {
        // No groq doc (deleted above) — seed a tampered one directly.
        fakeDb.store.set(path, { ownerSub: '999999999999999999999', keys: [] });
      }
      assert.equal(await readPool(SUB, 'groq'), null);
      assert.equal((await readPoolKeysForCall(SUB, 'groq')).length, 0);
    });

    await check('fail-closed: no cloud handle means no keys, add throws', async () => {
      setUserKeyPoolsCloudHandleForTests(null);
      assert.equal(isUserKeyPoolsAvailable(SUB), false);
      assert.equal(await readPool(SUB, 'gemini'), null);
      assert.deepEqual(await listMaskedPool(SUB, 'gemini'), []);
      assert.deepEqual(await readPoolKeysForCall(SUB, 'gemini'), []);
      await assert.rejects(() => addKeysToPool(SUB, 'gemini', [{ key: 'AIzaSyA-test-gemini-key-1234567890' }]));
      setUserKeyPoolsCloudHandleForTests({ db: fakeDb as never, uid: UID, sub: SUB } as never);
    });
  } finally {
    setUserKeyPoolsCloudHandleForTests(null);
  }

  if (failures.length > 0) {
    console.error(`\ntest-user-key-pools: ${String(checks - failures.length)}/${String(checks)} checks passed`);
    for (const f of failures) console.error(`  FAIL: ${f}`);
    process.exit(1);
  }
  console.log(`test-user-key-pools: ${String(checks)}/${String(checks)} checks passed`);
}

await main();
