// Durable-memory fallback + merge-rule tests — chat-agent SITE phase (W5).
//
// Run: npx tsx server/agent/__tests__/test-durable-memory.ts
// Exit 0 on pass, non-zero on failure (or while the module under test is
// still missing — that prints PENDING, not a pass).
//
// Part A — fallback (docs/CHAT_AGENT_SITE.md, W2 contract): with NO Firebase
// env vars set (FIREBASE_SERVICE_ACCOUNT_JSON, AGENT_FIRESTORE_UID), the
// site is local-only: isCloudEnabled() is false, getStatus() says so, and
// EVERY cloud function resolves (never throws) with empty values.
//
// Part B — merge rules (same doc): conversations/facts/goals carry
// updatedAtMs — a cloud row is skipped when the local row is newer or equal
// (newer local wins); messages are immutable, upserted by id unconditionally.
// These rules are tested through the pure helpers W2 exports from
// server/agent/durableMemory.ts:
//   mergeByUpdatedAtMs(local, cloud): rows { id, updatedAtMs, ... } — a cloud
//     row is applied only when cloud.updatedAtMs > local.updatedAtMs; equal
//     keeps the local row; rows present on only one side are kept.
//   upsertMessagesById(existing, incoming): messages { id, ... } — an
//     incoming message replaces the same-id existing one unconditionally,
//     otherwise it is appended; existing order is preserved.
// If W2 exports these under different names, update this file to match —
// but keep the rule assertions (newer local wins, equal keeps local,
// messages upsert by id) unchanged.

import assert from 'node:assert';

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

type DurableMemoryModule = typeof import('../durableMemory');

async function main(): Promise<void> {
  // Guarantee the local-only branch: the sandbox must not leak cloud creds
  // into this test. The test deletes the vars BEFORE importing the module
  // (the module may read env at import time).
  delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  delete process.env.AGENT_FIRESTORE_UID;

  let dm: DurableMemoryModule;
  try {
    dm = await import('../durableMemory');
  } catch (err) {
    console.log(
      `PENDING: server/agent/durableMemory.ts is not present yet (W2 has not landed it).\n` +
        `  import error: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exitCode = 1;
    return;
  }
  const dmRecord: Record<string, unknown> = dm;
  const required = [
    'isCloudEnabled',
    'getStatus',
    'readIdentityDoc',
    'writeIdentityDoc',
    'listFacts',
    'upsertFact',
    'listCloudConversations',
    'getCloudMessages',
    'upsertCloudConversation',
    'upsertCloudMessage',
    'syncDown',
    'syncUp',
  ];
  for (const fn of required) {
    if (typeof dmRecord[fn] !== 'function') {
      console.log(`FAIL: server/agent/durableMemory.ts does not export ${fn}() — W2 has not landed it yet.`);
      process.exitCode = 1;
      return;
    }
  }

  console.log('durableMemory: local-only fallback (no Firebase env vars)');
  check('isCloudEnabled() is false', () => {
    assert.equal(dm.isCloudEnabled(), false);
  });
  await checkAsync('getStatus() reports local mode, unconfigured, no uid', async () => {
    const s = await dm.getStatus();
    assert.equal(s.mode, 'local');
    assert.equal(s.configured, false);
    assert.equal(s.uidLinked, false);
    assert.equal(s.uid, null);
    assert.equal(typeof s.counts.facts, 'number');
    assert.equal(typeof s.counts.conversations, 'number');
    assert.ok(s.counts.facts >= 0 && s.counts.conversations >= 0);
    assert.equal(s.lastSyncAtMs, null);
  });
  await checkAsync('readIdentityDoc() resolves null (never throws)', async () => {
    assert.equal(await dm.readIdentityDoc(), null);
  });
  await checkAsync('listFacts() resolves []', async () => {
    assert.deepEqual(await dm.listFacts(), []);
  });
  await checkAsync('listCloudConversations() resolves []', async () => {
    assert.deepEqual(await dm.listCloudConversations(), []);
  });
  await checkAsync('getCloudMessages() resolves []', async () => {
    assert.deepEqual(await dm.getCloudMessages('any-conversation-id'), []);
  });
  await checkAsync('writeIdentityDoc() resolves (no-op, never throws)', async () => {
    await dm.writeIdentityDoc({
      assistantName: 'Nexus',
      personality: 'warm',
      updatedAtMs: 1000,
      schemaVersion: 1,
    });
  });
  await checkAsync('upsertFact() resolves (no-op, never throws)', async () => {
    await dm.upsertFact({ id: 'f1', text: 'x', createdAtMs: 1, updatedAtMs: 1 });
  });
  await checkAsync('upsertCloudConversation() resolves (no-op, never throws)', async () => {
    await dm.upsertCloudConversation({ id: 'c1', title: 't', createdAtMs: 1, updatedAtMs: 1, isScheduled: false });
  });
  await checkAsync('upsertCloudMessage() resolves (no-op, never throws)', async () => {
    await dm.upsertCloudMessage('c1', { id: 'm1', text: 'hi', role: 'USER', createdAtMs: 1 });
  });
  await checkAsync('syncDown() resolves with all-zero counts', async () => {
    // H37: the zero result also reports zero local-only messages
    // preserved / dropped by the union merge.
    assert.deepEqual(await dm.syncDown(), {
      conversations: 0,
      messages: 0,
      facts: 0,
      skipped: 0,
      messagesPreserved: 0,
      messagesDropped: 0,
    });
  });
  await checkAsync('syncUp() resolves with all-zero counts', async () => {
    assert.deepEqual(await dm.syncUp(), { conversations: 0, messages: 0, facts: 0 });
  });

  console.log('durableMemory: merge rules');
  if (typeof dmRecord['mergeByUpdatedAtMs'] !== 'function' || typeof dmRecord['upsertMessagesById'] !== 'function') {
    const missing = ['mergeByUpdatedAtMs', 'upsertMessagesById'].filter((f) => typeof dmRecord[f] !== 'function');
    console.log(
      `FAIL: server/agent/durableMemory.ts does not export pure merge helper(s): ${missing.join(', ')} — ` +
        `W2 needs to export them so the merge rules are unit-testable without cloud.`,
    );
    process.exitCode = 1;
    return;
  }
  const { mergeByUpdatedAtMs, upsertMessagesById } = dm;
  const byId = <T extends { id: string }>(rows: T[]): Record<string, T> =>
    Object.fromEntries(rows.map((r) => [r.id, r]));

  check('merge: newer cloud row wins', () => {
    const out = mergeByUpdatedAtMs(
      [{ id: 'a', text: 'local', updatedAtMs: 100 }],
      [{ id: 'a', text: 'cloud', updatedAtMs: 200 }],
    );
    assert.equal(byId(out).a.text, 'cloud');
  });
  check('merge: newer local row wins (cloud skipped)', () => {
    const out = mergeByUpdatedAtMs(
      [{ id: 'a', text: 'local', updatedAtMs: 300 }],
      [{ id: 'a', text: 'cloud', updatedAtMs: 200 }],
    );
    assert.equal(byId(out).a.text, 'local');
  });
  check('merge: equal updatedAtMs keeps the local row', () => {
    const out = mergeByUpdatedAtMs(
      [{ id: 'a', text: 'local', updatedAtMs: 200 }],
      [{ id: 'a', text: 'cloud', updatedAtMs: 200 }],
    );
    assert.equal(byId(out).a.text, 'local');
  });
  check('merge: rows present on only one side are kept', () => {
    const out = mergeByUpdatedAtMs(
      [{ id: 'local-only', text: 'l', updatedAtMs: 100 }],
      [{ id: 'cloud-only', text: 'c', updatedAtMs: 100 }],
    );
    assert.equal(Object.keys(byId(out)).sort().join(','), 'cloud-only,local-only');
  });
  check('merge: empty inputs -> empty', () => {
    assert.deepEqual(mergeByUpdatedAtMs([], []), []);
    assert.deepEqual(
      mergeByUpdatedAtMs([{ id: 'a', text: 'l', updatedAtMs: 1 }], []),
      [{ id: 'a', text: 'l', updatedAtMs: 1 }],
    );
  });
  check('messages: upsert replaces same id unconditionally (even older)', () => {
    const out = upsertMessagesById(
      [{ id: 'm1', text: 'old', createdAtMs: 500 }],
      [{ id: 'm1', text: 'new', createdAtMs: 100 }],
    );
    assert.equal(out.length, 1);
    assert.equal(out[0].text, 'new');
  });
  check('messages: new id appended, existing order preserved', () => {
    const out = upsertMessagesById(
      [
        { id: 'm1', text: 'one', createdAtMs: 1 },
        { id: 'm2', text: 'two', createdAtMs: 2 },
      ],
      [{ id: 'm3', text: 'three', createdAtMs: 3 }],
    );
    assert.deepEqual(
      out.map((m) => m.id),
      ['m1', 'm2', 'm3'],
    );
  });
  check('messages: upsert in place keeps position, does not duplicate', () => {
    const out = upsertMessagesById(
      [
        { id: 'm1', text: 'one', createdAtMs: 1 },
        { id: 'm2', text: 'two', createdAtMs: 2 },
      ],
      [{ id: 'm1', text: 'one-edited', createdAtMs: 1 }],
    );
    assert.deepEqual(
      out.map((m) => m.id),
      ['m1', 'm2'],
    );
    assert.equal(out[0].text, 'one-edited');
  });

  console.log(`\ndurableMemory: ${String(checks - failures.length)}/${String(checks)} checks passed`);
  if (failures.length > 0) {
    console.log('failures:');
    for (const f of failures) console.log(`  - ${f}`);
    process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  console.log(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
