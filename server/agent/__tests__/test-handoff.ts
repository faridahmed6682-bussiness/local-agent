// Handoff mapping tests — chat-agent SITE phase (W5).
//
// Run: npx tsx server/agent/__tests__/test-handoff.ts
// Exit 0 on pass, non-zero on failure (or while the module under test is
// still missing — that prints PENDING, not a pass).
//
// Pins the exact Firestore shapes from docs/CHAT_AGENT_SITE.md against the
// site's existing local shape (server/agent/memory.ts StoredChat):
//   site StoredChat:  { id, title, createdAt, updatedAt, messages: [{ role:
//     'user' | 'model', text, at, image? }] }  (data/chats/<session>.json)
//   cloud conversation: { id, title, createdAtMs, updatedAtMs, isScheduled }
//   cloud message:      { id, text, role: 'USER' | 'ASSISTANT' | 'TOOL',
//     toolLabel?, createdAtMs }
//   role mapping: user <-> USER, model <-> ASSISTANT.
//   TOOL has no site-side role: on the way back it becomes 'model', with
//   the tool label preserved as a "[<toolLabel>] " text prefix when present
//   (as-built W3 behaviour in handoff.ts — the label is NOT dropped).
//   Site chats carry no scheduled flag: isScheduled is false on upload.
//
// Assumed mapper exports of server/agent/handoff.ts (W3) — adapt this file
// if W3's real exports differ, but keep the field-name assertions exact:
//   siteChatToCloudConversation(chat: StoredChat)
//     -> { id, title, createdAtMs, updatedAtMs, isScheduled }
//   siteMessageToCloudMessage(msg: ChatMessage, id: string)
//     -> { id, text, role, createdAtMs } (no toolLabel key when absent)
//   cloudConversationToSiteChat(conv, messages: cloud messages[])
//     -> StoredChat
// Also exercised: listCloudConversations(), continueInSite(),
// syncSiteTurnToCloud() — with no cloud configured, listCloudConversations()
// resolves the local-only merged list and syncSiteTurnToCloud() resolves
// (never throws); continueInSite() REJECTS with the exported HandoffError
// (status 503, 'Cloud memory is not configured.') — as-built W3 behaviour,
// the routes layer maps it to HTTP 503. It does NOT resolve null.

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

function sortedKeys(obj: Record<string, unknown>): string {
  return Object.keys(obj).sort().join(',');
}

import type { StoredChat } from '../memory';

type HandoffModule = typeof import('../handoff');

async function main(): Promise<void> {
  delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  delete process.env.AGENT_FIRESTORE_UID;

  // Isolate the local list: listCloudConversations() merges the local
  // data/chats/ rows, and scripts/*-proof runs write sessions there
  // (e.g. step17-proof-*), so [] only holds in a fresh data dir. chdir
  // BEFORE importing handoff — memory.ts binds DATA_DIR to
  // process.cwd() at import time.
  process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), 'test-handoff-')));

  let handoff: HandoffModule;
  try {
    handoff = await import('../handoff');
  } catch (err) {
    console.log(
      `PENDING: server/agent/handoff.ts is not present yet (W3 has not landed it).\n` +
        `  import error: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exitCode = 1;
    return;
  }
  const handoffRecord: Record<string, unknown> = handoff;
  const required = ['listCloudConversations', 'continueInSite', 'syncSiteTurnToCloud'];
  for (const fn of required) {
    if (typeof handoffRecord[fn] !== 'function') {
      console.log(`FAIL: server/agent/handoff.ts does not export ${fn}() — W3 has not landed it yet.`);
      process.exitCode = 1;
      return;
    }
  }

  console.log('handoff: no-cloud behaviour');
  await checkAsync('listCloudConversations() resolves [] with no cloud and no local chats', async () => {
    // handoff.ts merges the cloud list with the local listChats() rows, so
    // [] holds only while data/chats/ is empty — true in this worktree.
    assert.deepEqual(await handoff.listCloudConversations(), []);
  });
  await checkAsync('continueInSite() rejects with HandoffError 503 with no cloud', async () => {
    let caught: unknown = null;
    try {
      await handoff.continueInSite('missing-conversation-id');
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof Error, 'continueInSite must reject with Error when cloud is not configured');
    assert.equal(caught.name, 'HandoffError');
    const status = typeof caught === 'object' && 'status' in caught ? caught.status : undefined;
    assert.equal(status, 503);
    assert.ok(caught.message.includes('Cloud memory is not configured'), `unexpected message: ${caught.message}`);
  });
  await checkAsync('syncSiteTurnToCloud() resolves with no cloud / unknown session', async () => {
    await handoff.syncSiteTurnToCloud('nonexistent-session-id');
  });

  console.log('handoff: site chat JSON <-> Firestore docs round-trip');
  const mappers = ['siteChatToCloudConversation', 'siteMessageToCloudMessage', 'cloudConversationToSiteChat'];
  const missingMappers = mappers.filter((f) => typeof handoffRecord[f] !== 'function');
  if (missingMappers.length > 0) {
    console.log(
      `FAIL: server/agent/handoff.ts does not export mapper(s): ${missingMappers.join(', ')} — ` +
        `W3 needs to export them so the field mapping is unit-testable without cloud.`,
    );
    process.exitCode = 1;
    return;
  }
  const { siteChatToCloudConversation, siteMessageToCloudMessage, cloudConversationToSiteChat } = handoff;

  const siteChat: StoredChat = {
    id: 'sess-abc',
    title: 'Razor prices',
    createdAt: 1000,
    updatedAt: 3000,
    messages: [
      { role: 'user', text: 'Gillette Guard koto?', at: 1000 },
      { role: 'model', text: '240 taka per dozen.', at: 2000 },
      { role: 'user', text: 'Thanks', at: 3000 },
    ],
  };

  check('site -> cloud conversation: exact field names and values', () => {
    const conv = siteChatToCloudConversation(siteChat);
    assert.equal(sortedKeys({ ...conv }), 'createdAtMs,id,isScheduled,title,updatedAtMs');
    assert.equal(conv.id, 'sess-abc');
    assert.equal(conv.title, 'Razor prices');
    assert.equal(conv.createdAtMs, 1000);
    assert.equal(conv.updatedAtMs, 3000);
    assert.equal(conv.isScheduled, false);
  });
  check('site -> cloud message: user maps to USER, exact field names', () => {
    const msg = siteMessageToCloudMessage(siteChat.messages[0], 'm1');
    assert.equal(sortedKeys({ ...msg }), 'createdAtMs,id,role,text');
    assert.equal(msg.id, 'm1');
    assert.equal(msg.text, 'Gillette Guard koto?');
    assert.equal(msg.role, 'USER');
    assert.equal(msg.createdAtMs, 1000);
    assert.ok(!('toolLabel' in msg), 'toolLabel must be absent when the site message has none');
  });
  check('site -> cloud message: model maps to ASSISTANT', () => {
    const msg = siteMessageToCloudMessage(siteChat.messages[1], 'm2');
    assert.equal(msg.role, 'ASSISTANT');
    assert.equal(msg.text, '240 taka per dozen.');
    assert.equal(msg.createdAtMs, 2000);
  });
  check('round-trip: cloud -> site restores title, timestamps, texts, roles', () => {
    const conv = siteChatToCloudConversation(siteChat);
    const cloudMessages = siteChat.messages.map((m, i) =>
      siteMessageToCloudMessage(m, `m${String(i + 1)}`),
    );
    const back = cloudConversationToSiteChat(conv, cloudMessages);
    assert.equal(back.id, 'sess-abc');
    assert.equal(back.title, 'Razor prices');
    assert.equal(back.createdAt, 1000);
    assert.equal(back.updatedAt, 3000);
    assert.equal(back.messages.length, 3);
    assert.deepEqual(
      back.messages.map((m) => [m.role, m.text, m.at]),
      [
        ['user', 'Gillette Guard koto?', 1000],
        ['model', '240 taka per dozen.', 2000],
        ['user', 'Thanks', 3000],
      ],
    );
  });
  check('cloud -> site: role values USER/ASSISTANT/TOOL map to user/model/model', () => {
    const back = cloudConversationToSiteChat(
      { id: 'c1', title: 't', createdAtMs: 10, updatedAtMs: 40, isScheduled: false },
      [
        { id: 'm1', text: 'u', role: 'USER', createdAtMs: 10 },
        { id: 'm2', text: 'a', role: 'ASSISTANT', createdAtMs: 20 },
        { id: 'm3', text: 'tool ran', role: 'TOOL', toolLabel: 'search', createdAtMs: 30 },
      ],
    );
    assert.deepEqual(
      back.messages.map((m) => m.role),
      ['user', 'model', 'model'],
    );
    assert.equal(back.messages[2].text, '[search] tool ran', 'TOOL label is preserved as a "[label] " text prefix (as-built W3)');
  });
  check('cloud -> site: conversation field names map to createdAt/updatedAt', () => {
    const back = cloudConversationToSiteChat(
      { id: 'c9', title: 'T', createdAtMs: 111, updatedAtMs: 222, isScheduled: true },
      [],
    );
    assert.equal(back.id, 'c9');
    assert.equal(back.createdAt, 111);
    assert.equal(back.updatedAt, 222);
    assert.equal(back.messages.length, 0);
  });

  console.log(`\nhandoff: ${String(checks - failures.length)}/${String(checks)} checks passed`);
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
