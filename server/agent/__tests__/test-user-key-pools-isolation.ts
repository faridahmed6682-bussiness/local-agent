// Per-user key pool ISOLATION tests — cross-account invisibility,
// tampered ownerSub, no-sub fail-closed, independent health state.
//
// Run: npx tsx server/agent/__tests__/test-user-key-pools-isolation.ts
// Exit 0 on pass, non-zero on failure.
//
// Two accounts (SUB_A / SUB_B) share one FakeFirestore (same as
// test-user-key-pools.ts) but use different cloud handles — the module
// only serves the handle's sub, and every doc is checked against
// ownerSub. A key value held by BOTH accounts must decrypt for both,
// and disabling it for one must leave the other usable (namespaced
// keyState — same value, two subs, two entries).

import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';

const SUB_A = '111111111111111111111';
const SUB_B = '222222222222222222222';
const UID = 'test-agent-uid';
const SHARED_VALUE = 'AIzaSyA-shared-value-both-accounts-1234567890';

// Test-only encryption key (64 hex chars) — not a real secret.
process.env.KEY_POOL_ENCRYPTION_KEY = 'bb'.repeat(32);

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

const pools = await import('../userKeyPools.ts');
const keyState = await import('../keyState.ts');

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

function useHandle(sub: string | null): void {
  pools.setUserKeyPoolsCloudHandleForTests(
    sub === null ? null : ({ db: fakeDb as never, uid: UID, sub } as never),
  );
}

const KEY_STATE_FILE = path.resolve(process.cwd(), 'data', 'key-state.json');
let keyStateBackup: Buffer | null = null;
try {
  keyStateBackup = await fs.readFile(KEY_STATE_FILE);
} catch {
  keyStateBackup = null;
}

async function main(): Promise<void> {
  try {
    await check('setup: A adds a key; B sees nothing', async () => {
      useHandle(SUB_A);
      await pools.addKeysToPool(SUB_A, 'gemini', [{ key: 'AIzaSyA-only-account-a-1234567890' }]);
      useHandle(SUB_B);
      assert.deepEqual(await pools.listMaskedPool(SUB_B, 'gemini'), []);
      assert.deepEqual(await pools.readPoolKeysForCall(SUB_B, 'gemini'), []);
      assert.equal(await pools.readPool(SUB_B, 'gemini'), null);
      // B cannot delete A's key either.
      useHandle(SUB_A);
      const aRows = await pools.readPoolKeysForCall(SUB_A, 'gemini');
      assert.equal(aRows.length, 1);
      useHandle(SUB_B);
      assert.equal(await pools.deletePoolKey(SUB_B, 'gemini', aRows[0].id), false);
      useHandle(SUB_A);
      assert.equal((await pools.readPoolKeysForCall(SUB_A, 'gemini')).length, 1);
    });

    await check('tampered ownerSub: A doc re-stamped with B reads as not-found for A', async () => {
      const docPath = `nexus_users/${UID}/keyPools/${SUB_A}/providers/gemini`;
      const doc = fakeDb.store.get(docPath);
      assert.ok(doc, 'A gemini doc exists');
      fakeDb.store.set(docPath, { ...doc, ownerSub: SUB_B });
      useHandle(SUB_A);
      assert.equal(await pools.readPool(SUB_A, 'gemini'), null);
      assert.deepEqual(await pools.readPoolKeysForCall(SUB_A, 'gemini'), []);
      // And B must not gain A's keys through the tampered stamp either
      // (the doc path is under A's sub, and B reads only B's path).
      useHandle(SUB_B);
      assert.deepEqual(await pools.readPoolKeysForCall(SUB_B, 'gemini'), []);
      // Restore the stamp for later checks.
      fakeDb.store.set(docPath, { ...doc, ownerSub: SUB_A });
    });

    await check('no sub: every pool op fails closed', async () => {
      useHandle(null);
      assert.equal(await pools.readPool(null as never, 'gemini'), null);
      assert.deepEqual(await pools.listMaskedPool(null as never, 'gemini'), []);
      assert.deepEqual(await pools.readPoolKeysForCall(null as never, 'gemini'), []);
      await assert.rejects(() => pools.addKeysToPool(null as never, 'gemini', [{ key: 'AIzaSyA-only-account-a-1234567890' }]));
      assert.equal(pools.canRestoreServerKeys(null), false);
      assert.equal(pools.canRestoreServerKeys(undefined), false);
      assert.equal(pools.canRestoreServerKeys(''), false);
    });

    await check('shared value: both accounts decrypt it independently', async () => {
      useHandle(SUB_A);
      await pools.addKeysToPool(SUB_A, 'gemini', [{ key: SHARED_VALUE }]);
      useHandle(SUB_B);
      await pools.addKeysToPool(SUB_B, 'gemini', [{ key: SHARED_VALUE }]);
      assert.equal((await pools.readPoolKeysForCall(SUB_B, 'gemini')).length, 1);
      useHandle(SUB_A);
      const aRows = await pools.readPoolKeysForCall(SUB_A, 'gemini');
      assert.ok(aRows.some((r) => r.apiKey === SHARED_VALUE));
    });

    await check('keyState: disabling the shared value for A leaves B usable', async () => {
      keyState.resetKeyStateCacheForTests();
      await keyState.disableKey('gemini', SHARED_VALUE, 'test: A disabled', SUB_A);
      assert.equal(await keyState.isKeyUsable('gemini', SHARED_VALUE, SUB_A), false);
      assert.equal(await keyState.isKeyUsable('gemini', SHARED_VALUE, SUB_B), true);
      assert.equal(await keyState.isKeyUsable('gemini', SHARED_VALUE), true);
      // A success for B must not touch A's entry.
      await keyState.recordKeySuccess('gemini', SHARED_VALUE, {}, SUB_B);
      assert.equal(await keyState.isKeyUsable('gemini', SHARED_VALUE, SUB_A), false);
      assert.equal(await keyState.isKeyUsable('gemini', SHARED_VALUE, SUB_B), true);
      await keyState.enableKey('gemini', SHARED_VALUE, SUB_A);
      assert.equal(await keyState.isKeyUsable('gemini', SHARED_VALUE, SUB_A), true);
    });

    await check('legacy claiming: claims only the caller pairing\'s unstamped keys', () => {
      const result = pools.claimLegacyKeysForGoogleSub(
        [
          { provider: 'gemini', apiKey: 'AIzaSyA-legacy-a-1234567890', addedBy: 'legacy' },
          { provider: 'gemini', apiKey: 'AIzaSyA-legacy-b-1234567890', addedBy: 'pairing-b' },
          { provider: 'gemini', apiKey: 'AIzaSyA-legacy-a2-1234567890' },
        ],
        SUB_A,
        'legacy',
      );
      assert.equal(result.claimedCount, 2);
      const claimed = result.claimed as Array<{ apiKey: string; addedBy?: string | null; googleSub?: string | null }>;
      assert.ok(claimed.every((k) => k.googleSub === SUB_A || k.addedBy === 'pairing-b'));
      const bKey = claimed.find((k) => k.apiKey.includes('legacy-b'));
      assert.equal(bKey?.googleSub, undefined);
    });
  } finally {
    pools.setUserKeyPoolsCloudHandleForTests(null);
    keyState.resetKeyStateCacheForTests();
    if (keyStateBackup) {
      await fs.writeFile(KEY_STATE_FILE, keyStateBackup).catch(() => undefined);
    } else {
      await fs.unlink(KEY_STATE_FILE).catch(() => undefined);
    }
  }

  if (failures.length > 0) {
    console.error(`\ntest-user-key-pools-isolation: ${String(checks - failures.length)}/${String(checks)} checks passed`);
    for (const f of failures) console.error(`  FAIL: ${f}`);
    process.exit(1);
  }
  console.log(`test-user-key-pools-isolation: ${String(checks)}/${String(checks)} checks passed`);
}

await main();
