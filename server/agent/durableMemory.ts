// Durable memory — site <-> app shared memory via Firestore (Admin SDK).
//
// The site and the app (Nexus-ai6) share the SAME identity and the SAME
// memory through Firestore project nexus-ai-9df20 (see
// docs/CHAT_AGENT_SITE.md for the verbatim shapes and merge rules):
//   nexus_users/{uid}/identity/shared
//   nexus_users/{uid}/conversations/{id} (+ messages/{id} subcollection)
//   nexus_users/{uid}/facts/{id}
//   nexus_users/{uid}/goals/{id}
//
// The nexus_users/{uid} doc itself is NEVER written — only identity/shared
// and the subcollections above.
//
// Env-gated: cloud is enabled only when BOTH env vars are set:
//   FIREBASE_SERVICE_ACCOUNT_JSON — full service-account JSON (set by the
//   user in the Render dashboard, never in chat, never in code)
//   AGENT_FIRESTORE_UID — the user's Firebase uid (copied once from the app)
// When either is absent (or the JSON is invalid) the site is local-only:
// every cloud function below resolves with a safe empty value and NEVER
// throws. All functions are best-effort with try/catch. The service-account
// JSON and any key/token value are NEVER logged.
//
// Local mirror is always kept: data/memory.md (facts) and
// data/chats/*.json (conversations) remain the fallback and the local
// source of truth when cloud is absent. syncDown/syncUp move rows between
// the local mirror and Firestore using the merge rules in the design doc:
// conversations/facts/goals carry updatedAtMs — a row is applied only when
// it is strictly newer; messages are immutable, upserted by id.
import {
  cert,
  getApp,
  getApps,
  initializeApp,
  type App,
} from 'firebase-admin';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import fs from 'fs/promises';
import path from 'path';
import { getSessionOwner } from './sessionOwnership.ts';

// ---------------------------------------------------------------------------
// Shapes (verbatim app shapes — docs/CHAT_AGENT_SITE.md)
// ---------------------------------------------------------------------------
export interface IdentityDoc {
  assistantName: string;
  personality: string;
  identityText: string;
  characterText: string;
  memoryText: string;
  userFacts: Array<{ id: string; text: string; createdAtMs: number; updatedAtMs: number }>;
  summaries: Array<{
    conversationId: string;
    summary: string;
    summarizedUpToMs: number;
    summarizedTurnCount: number;
    updatedAtMs: number;
  }>;
  updatedAtMs: number;
  schemaVersion: number;
  ownerUid: string;
}

export interface Fact {
  id: string;
  text: string;
  createdAtMs: number;
  updatedAtMs: number;
  /** Pairing that owns this fact (S18-H3): 'legacy' for the owner's
   * facts (including every fact written before pairing stamps existed),
   * or the pairing id that saved it. A pairing only ever reads its own
   * facts — poisoned facts from another pairing are never read into
   * this pairing's turns. */
  pairing?: string;
}

export interface CloudConversation {
  id: string;
  title: string;
  createdAtMs: number;
  updatedAtMs: number;
  isScheduled: boolean;
}

export interface CloudMessage {
  id: string;
  text: string;
  role: string;
  toolLabel?: string;
  createdAtMs: number;
}

export interface MemoryStatus {
  mode: 'local' | 'cloud';
  configured: boolean;
  uidLinked: boolean;
  uid: string | null;
  counts: { facts: number; conversations: number };
  lastSyncAtMs: number | null;
}

export interface SyncDownResult {
  conversations: number;
  messages: number;
  facts: number;
  skipped: number;
}

export interface SyncUpResult {
  conversations: number;
  messages: number;
  facts: number;
}

// ---------------------------------------------------------------------------
// Pure merge helpers (unit-testable without cloud — W5 tests cover these)
// ---------------------------------------------------------------------------
/**
 * Merge rows keyed by id using updatedAtMs: a cloud row is applied only
 * when cloud.updatedAtMs > local.updatedAtMs; equal keeps the local row;
 * rows present on only one side are kept. Local order first, then
 * cloud-only rows in cloud order.
 */
export function mergeByUpdatedAtMs<T extends { id: string; updatedAtMs: number }>(
  local: T[],
  cloud: T[],
): T[] {
  const out = [...local];
  const index = new Map(out.map((r, i) => [r.id, i]));
  for (const c of cloud) {
    const i = index.get(c.id);
    if (i === undefined) {
      index.set(c.id, out.length);
      out.push(c);
    } else if (c.updatedAtMs > out[i].updatedAtMs) {
      out[i] = c;
    }
  }
  return out;
}

/**
 * Upsert messages by id, unconditionally: an incoming message replaces
 * the same-id existing one in place (messages are immutable, so a
 * same-id row is the same message); otherwise it is appended. Existing
 * order is preserved.
 */
export function upsertMessagesById<T extends { id: string }>(existing: T[], incoming: T[]): T[] {
  const out = [...existing];
  const index = new Map(out.map((m, i) => [m.id, i]));
  for (const m of incoming) {
    const i = index.get(m.id);
    if (i === undefined) {
      index.set(m.id, out.length);
      out.push(m);
    } else {
      out[i] = m;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Admin SDK init (env-gated, lazy, never throws)
// ---------------------------------------------------------------------------
let initAttempted = false;
let adminApp: App | null = null;
let cloudAvailable = false;
let cachedUid: string | null = null;
let lastSyncAtMs: number | null = null;

function uidFromEnv(): string | null {
  const uid = (process.env.AGENT_FIRESTORE_UID || '').trim();
  return uid || null;
}

/** Attempt Admin SDK init once. Returns true only when cloud is usable. */
function ensureInit(): boolean {
  if (initAttempted) return cloudAvailable;
  initAttempted = true;
  const json = process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '';
  const uid = uidFromEnv();
  cachedUid = uid;
  if (!json || !uid) return false;
  try {
    const parsed: unknown = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return false;
    }
    const sa = parsed as Record<string, unknown>;
    if (
      typeof sa.project_id !== 'string' ||
      !sa.project_id ||
      typeof sa.private_key !== 'string' ||
      !sa.private_key ||
      typeof sa.client_email !== 'string' ||
      !sa.client_email
    ) {
      return false;
    }
    adminApp =
      getApps().length > 0
        ? getApp()
        : initializeApp({
            credential: cert(sa),
            projectId: sa.project_id,
          });
    cloudAvailable = true;
  } catch {
    // Invalid JSON / bad credential — stay local-only, never throw, and
    // never log the JSON or any part of the credential.
    cloudAvailable = false;
    adminApp = null;
  }
  return cloudAvailable;
}

export function isCloudEnabled(): boolean {
  try {
    return ensureInit();
  } catch {
    return false;
  }
}

function getDb(): Firestore | null {
  try {
    if (!ensureInit() || !adminApp) return null;
    return getFirestore(adminApp);
  } catch {
    return null;
  }
}

/** Shared Firestore handle for sibling memory modules (per-chat memory).
 * Same env-gating as getDb: null when cloud is disabled/unreachable. */
export function getFirestoreDb(): Firestore | null {
  return getDb();
}

function getUid(): string | null {
  if (!ensureInit()) return null;
  return cachedUid;
}

/** Linked uid for sibling memory modules; null when cloud is disabled. */
export function getCloudUid(): string | null {
  return getUid();
}

/** Drop undefined values — Firestore rejects undefined field values. */
function clean<T extends Record<string, unknown>>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}

// ---------------------------------------------------------------------------
// Local mirror helpers (data/memory.md + data/chats/*.json — read directly
// here so this module never imports memory.ts; memory.ts hooks into this
// module instead, so there is no import cycle)
// ---------------------------------------------------------------------------
const DATA_DIR = path.resolve(process.cwd(), 'data');
const MEMORY_FILE = path.join(DATA_DIR, 'memory.md');
const CHATS_DIR = path.join(DATA_DIR, 'chats');

interface LocalChatMessage {
  role: 'user' | 'model';
  text: string;
  at: number;
}

interface LocalChat {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: LocalChatMessage[];
}

function safeSessionId(sessionId: string): string {
  return (sessionId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'default';
}

/** FNV-1a 32-bit hash, hex — stable deterministic id from a string. */
function hashText(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** Stable cloud fact id for a local memory.md line (local lines carry no id). */
export function factIdForText(text: string): string {
  return `md-${hashText(text.trim())}`;
}

/** Fact lines ("- ...") from memory.md text, in file order, deduped. */
export function parseMemoryFacts(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of (text || '').split('\n')) {
    const line = raw.trim();
    if (!line.startsWith('- ')) continue;
    const fact = line.slice(2).trim();
    if (!fact || seen.has(fact)) continue;
    seen.add(fact);
    out.push(fact);
  }
  return out;
}

async function readLocalMemoryFacts(): Promise<{ facts: string[]; mtimeMs: number }> {
  try {
    const raw = await fs.readFile(MEMORY_FILE, 'utf-8');
    let mtimeMs = Date.now();
    try {
      mtimeMs = (await fs.stat(MEMORY_FILE)).mtimeMs;
    } catch { /* keep now */ }
    return { facts: parseMemoryFacts(raw), mtimeMs };
  } catch {
    return { facts: [], mtimeMs: Date.now() };
  }
}

/** Facts in the caller's own local memory file (S18-H3): the owner's
 * data/memory.md for legacy, data/memory-<pairing>.md otherwise. The
 * file format is the same `- fact` lines in both. */
async function readOwnerMemoryFacts(owner: string): Promise<string[]> {
  if (owner === 'legacy') return (await readLocalMemoryFacts()).facts;
  try {
    const raw = await fs.readFile(path.join(DATA_DIR, `memory-${owner}.md`), 'utf-8');
    return parseMemoryFacts(raw);
  } catch {
    return [];
  }
}

async function appendLocalMemoryFacts(texts: string[]): Promise<number> {
  if (texts.length === 0) return 0;
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const current = await readLocalMemoryFacts();
    const have = new Set(current.facts);
    const fresh = texts.map((t) => t.trim()).filter((t) => t && !have.has(t));
    if (fresh.length === 0) return 0;
    await fs.appendFile(MEMORY_FILE, fresh.map((t) => `- ${t}\n`).join(''), 'utf-8');
    return fresh.length;
  } catch {
    return 0;
  }
}

async function readLocalChat(id: string): Promise<LocalChat | null> {
  try {
    const raw = await fs.readFile(path.join(CHATS_DIR, `${safeSessionId(id)}.json`), 'utf-8');
    const chat: unknown = JSON.parse(raw);
    if (!chat || typeof chat !== 'object' || !Array.isArray((chat as { messages?: unknown }).messages)) return null;
    return chat as LocalChat;
  } catch {
    return null;
  }
}

async function listLocalChats(): Promise<LocalChat[]> {
  const out: LocalChat[] = [];
  let files: string[] = [];
  try {
    files = await fs.readdir(CHATS_DIR);
  } catch {
    return out;
  }
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    try {
      const chat: unknown = JSON.parse(await fs.readFile(path.join(CHATS_DIR, f), 'utf-8'));
      if (
        chat &&
        typeof chat === 'object' &&
        Array.isArray((chat as { messages?: unknown }).messages) &&
        typeof (chat as { id?: unknown }).id === 'string' &&
        (chat as { id: string }).id
      ) {
        out.push(chat as LocalChat);
      }
    } catch { /* skip corrupt files */ }
  }
  return out;
}

async function writeLocalChat(chat: LocalChat): Promise<void> {
  await fs.mkdir(CHATS_DIR, { recursive: true });
  await fs.writeFile(
    path.join(CHATS_DIR, `${safeSessionId(chat.id)}.json`),
    JSON.stringify(chat, null, 2),
    'utf-8',
  );
}

/** Same derived cloud message id as handoff.ts localToCloudMessage, so a
 * message synced up by either module upserts the same cloud document. */
function localMessageToCloudId(m: LocalChatMessage): string {
  return `site-${String(m.at)}-${hashText(`${m.role}\n${m.text}`)}`;
}

function localToCloudMessage(m: LocalChatMessage): CloudMessage {
  return {
    id: localMessageToCloudId(m),
    text: m.text,
    role: m.role === 'user' ? 'USER' : 'ASSISTANT',
    createdAtMs: m.at,
  };
}

function cloudToLocalMessage(m: CloudMessage): LocalChatMessage {
  if (m.role === 'USER') return { role: 'user', text: m.text || '', at: m.createdAtMs };
  if (m.role === 'TOOL') {
    const label = (m.toolLabel || '').trim();
    return { role: 'model', text: label ? `[${label}] ${m.text || ''}` : m.text || '', at: m.createdAtMs };
  }
  return { role: 'model', text: m.text || '', at: m.createdAtMs };
}

// ---------------------------------------------------------------------------
// Firestore refs (the nexus_users/{uid} doc itself is never written)
// ---------------------------------------------------------------------------
function identityRef(db: Firestore, uid: string) {
  return db.collection('nexus_users').doc(uid).collection('identity').doc('shared');
}

function factsRef(db: Firestore, uid: string) {
  return db.collection('nexus_users').doc(uid).collection('facts');
}

function conversationsRef(db: Firestore, uid: string) {
  return db.collection('nexus_users').doc(uid).collection('conversations');
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------
/** Status for GET /api/memory/status. S18-H3: counts are the caller's
 * own — their local facts + chats, and their cloud facts only. The
 * owner's cloud conversation count is never reported to a second
 * pairing (those are the owner's phone conversations). */
export async function getStatus(ownerKey?: string): Promise<MemoryStatus> {
  const owner = ownerKey || 'legacy';
  const uid = uidFromEnv();
  const fallback: MemoryStatus = {
    mode: 'local',
    configured: Boolean((process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim() && uid),
    uidLinked: false,
    uid: null,
    counts: { facts: 0, conversations: 0 },
    lastSyncAtMs,
  };
  try {
    const localFacts = await readOwnerMemoryFacts(owner);
    const localChats = (await listLocalChats()).filter(
      (c) => (getSessionOwner(c.id) ?? 'legacy') === owner,
    );
    fallback.counts = { facts: localFacts.length, conversations: localChats.length };
    if (!isCloudEnabled()) return fallback;
    const db = getDb();
    const cloudUid = getUid();
    if (!db || !cloudUid) return fallback;
    try {
      const convsSnap = await conversationsRef(db, cloudUid).get();
      // Cloud facts are filtered to the caller's pairing (listFacts);
      // cloud conversations belong to the owner and are only counted
      // for legacy.
      const visibleFacts = await listFacts(owner);
      // S18-L1 (R1): the owner's Firestore uid is an exact
      // cross-pairing identifier — it is returned only to the legacy
      // owner, like the handoff-status fix. A second pairing gets
      // uidLinked:false / uid:null (its own counts are already the only
      // counts it sees).
      return {
        mode: 'cloud',
        configured: true,
        uidLinked: owner === 'legacy',
        uid: owner === 'legacy' ? cloudUid : null,
        counts: { facts: visibleFacts.length, conversations: owner === 'legacy' ? convsSnap.size : 0 },
        lastSyncAtMs,
      };
    } catch {
      // Cloud enabled but unreachable — report local counts, stay usable.
      return { ...fallback, configured: true, uidLinked: owner === 'legacy', uid: owner === 'legacy' ? cloudUid : null };
    }
  } catch {
    return fallback;
  }
}

// ---------------------------------------------------------------------------
// Identity doc
// ---------------------------------------------------------------------------
function toIdentityDoc(data: Record<string, unknown>, uid: string): IdentityDoc {
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const facts = Array.isArray(data.userFacts)
    ? (data.userFacts as Array<Record<string, unknown>>)
        .filter((f) => typeof f.text === 'string')
        .map((f) => ({
          id: typeof f.id === 'string' ? f.id : factIdForText(String(f.text)),
          text: String(f.text),
          createdAtMs: num(f.createdAtMs),
          updatedAtMs: num(f.updatedAtMs),
        }))
    : [];
  const summaries = Array.isArray(data.summaries)
    ? (data.summaries as Array<Record<string, unknown>>)
        .filter((s) => typeof s.summary === 'string')
        .map((s) => ({
          conversationId: typeof s.conversationId === 'string' ? s.conversationId : '',
          summary: String(s.summary),
          summarizedUpToMs: num(s.summarizedUpToMs),
          summarizedTurnCount: num(s.summarizedTurnCount),
          updatedAtMs: num(s.updatedAtMs),
        }))
    : [];
  return {
    assistantName: str(data.assistantName),
    personality: str(data.personality),
    identityText: str(data.identityText),
    characterText: str(data.characterText),
    memoryText: str(data.memoryText),
    userFacts: facts,
    summaries,
    updatedAtMs: num(data.updatedAtMs),
    schemaVersion: typeof data.schemaVersion === 'number' ? data.schemaVersion : 1,
    ownerUid: typeof data.ownerUid === 'string' ? data.ownerUid : uid,
  };
}

export async function readIdentityDoc(): Promise<IdentityDoc | null> {
  try {
    const db = getDb();
    const uid = getUid();
    if (!db || !uid) return null;
    const snap = await identityRef(db, uid).get();
    if (!snap.exists) return null;
    return toIdentityDoc(snap.data() ?? {}, uid);
  } catch {
    return null;
  }
}

/**
 * Merge-write the identity doc, only when patch.updatedAtMs is strictly
 * newer than the cloud doc's updatedAtMs (last-writer-wins per the design
 * doc). userFacts are capped to the newest 200 by updatedAtMs, summaries
 * to the newest 20. No-op when cloud is disabled or the patch is stale.
 */
export async function writeIdentityDoc(patch: Partial<IdentityDoc> & { updatedAtMs: number }): Promise<void> {
  try {
    const db = getDb();
    const uid = getUid();
    if (!db || !uid) return;
    if (typeof patch.updatedAtMs !== 'number') return;
    const ref = identityRef(db, uid);
    const current = await readIdentityDoc();
    if (current && current.updatedAtMs >= patch.updatedAtMs) return; // stale — keep cloud
    const data: Record<string, unknown> = { ...patch };
    if (Array.isArray(patch.userFacts)) {
      data.userFacts = [...patch.userFacts]
        .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
        .slice(0, 200);
    }
    if (Array.isArray(patch.summaries)) {
      data.summaries = [...patch.summaries]
        .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
        .slice(0, 20);
    }
    data.schemaVersion = 1;
    data.ownerUid = uid;
    await ref.set(clean(data), { merge: true });
  } catch {
    // best-effort — never throws
  }
}

// ---------------------------------------------------------------------------
// Facts
// ---------------------------------------------------------------------------
function toFact(id: string, data: Record<string, unknown>): Fact {
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return {
    id,
    text: typeof data.text === 'string' ? data.text : '',
    createdAtMs: num(data.createdAtMs),
    updatedAtMs: num(data.updatedAtMs),
    pairing: typeof data.pairing === 'string' ? data.pairing : undefined,
  };
}

/** All cloud facts visible to this pairing (S18-H3). Facts written
 * before pairing stamps existed have no pairing — they belong to the
 * owner ('legacy'). A non-legacy pairing sees only facts stamped with
 * its own pairing id. */
export async function listFacts(ownerKey?: string): Promise<Fact[]> {
  try {
    const db = getDb();
    const uid = getUid();
    if (!db || !uid) return [];
    const snap = await factsRef(db, uid).limit(500).get();
    const all = snap.docs.map((d) => toFact(d.id, d.data()));
    const owner = ownerKey || 'legacy';
    return all.filter((f) => (f.pairing || 'legacy') === owner);
  } catch {
    return [];
  }
}

export async function upsertFact(fact: Fact): Promise<void> {
  try {
    const db = getDb();
    const uid = getUid();
    if (!db || !uid) return;
    if (!fact.id || typeof fact.text !== 'string') return;
    await factsRef(db, uid)
      .doc(fact.id)
      .set(
        clean({
          text: fact.text,
          createdAtMs: fact.createdAtMs || Date.now(),
          updatedAtMs: fact.updatedAtMs || Date.now(),
          pairing: fact.pairing || 'legacy',
        }),
        { merge: true },
      );
  } catch {
    // best-effort — never throws
  }
}

// ---------------------------------------------------------------------------
// Conversations + messages
// ---------------------------------------------------------------------------
function toConversation(id: string, data: Record<string, unknown>): CloudConversation {
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return {
    id,
    title: typeof data.title === 'string' ? data.title : 'Untitled chat',
    createdAtMs: num(data.createdAtMs),
    updatedAtMs: num(data.updatedAtMs),
    isScheduled: data.isScheduled === true,
  };
}

export async function listCloudConversations(): Promise<CloudConversation[]> {
  try {
    const db = getDb();
    const uid = getUid();
    if (!db || !uid) return [];
    const snap = await conversationsRef(db, uid).get();
    const out = snap.docs.map((d) => toConversation(d.id, d.data()));
    out.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    return out;
  } catch {
    return [];
  }
}

export async function getCloudMessages(conversationId: string): Promise<CloudMessage[]> {
  try {
    const db = getDb();
    const uid = getUid();
    if (!db || !uid || !conversationId) return [];
    const snap = await conversationsRef(db, uid)
      .doc(conversationId)
      .collection('messages')
      .get();
    const out: CloudMessage[] = snap.docs.map((d) => {
      const data = d.data();
      const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
      return clean({
        id: d.id,
        text: typeof data.text === 'string' ? data.text : '',
        role: typeof data.role === 'string' ? data.role : 'ASSISTANT',
        toolLabel: typeof data.toolLabel === 'string' ? data.toolLabel : undefined,
        createdAtMs: num(data.createdAtMs),
      });
    });
    out.sort((a, b) => a.createdAtMs - b.createdAtMs);
    return out;
  } catch {
    return [];
  }
}

export async function upsertCloudConversation(conv: CloudConversation): Promise<void> {
  try {
    const db = getDb();
    const uid = getUid();
    if (!db || !uid) return;
    if (!conv.id) return;
    await conversationsRef(db, uid)
      .doc(conv.id)
      .set(
        clean({
          title: conv.title || 'Untitled chat',
          createdAtMs: conv.createdAtMs || Date.now(),
          updatedAtMs: conv.updatedAtMs || Date.now(),
          isScheduled: conv.isScheduled,
        }),
        { merge: true },
      );
  } catch {
    // best-effort — never throws
  }
}

export async function upsertCloudMessage(conversationId: string, msg: CloudMessage): Promise<void> {
  try {
    const db = getDb();
    const uid = getUid();
    if (!db || !uid) return;
    if (!conversationId || !msg.id) return;
    await conversationsRef(db, uid)
      .doc(conversationId)
      .collection('messages')
      .doc(msg.id)
      .set(
        clean({
          text: msg.text || '',
          role: msg.role || 'ASSISTANT',
          toolLabel: msg.toolLabel,
          createdAtMs: msg.createdAtMs || Date.now(),
        }),
      );
  } catch {
    // best-effort — never throws
  }
}

// ---------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------
/**
 * Pull cloud rows into the local mirror. A cloud conversation is written
 * locally only when it is missing locally or strictly newer than the
 * local copy (updatedAtMs wins); otherwise it counts as skipped. Cloud
 * facts missing from memory.md are appended. Messages are immutable, so a
 * newer cloud conversation replaces the local message list wholesale.
 * All-zero counts when cloud is disabled. Never throws.
 */
export async function syncDown(): Promise<SyncDownResult> {
  const zero: SyncDownResult = { conversations: 0, messages: 0, facts: 0, skipped: 0 };
  try {
    const db = getDb();
    const uid = getUid();
    if (!db || !uid) return zero;
    const out: SyncDownResult = { ...zero };

    // Facts first — cheap, independent of conversations.
    const cloudFacts = await listFacts();
    const localFacts = await readLocalMemoryFacts();
    const have = new Set(localFacts.facts);
    const fresh = cloudFacts.map((f) => f.text.trim()).filter((t) => t && !have.has(t));
    out.facts = await appendLocalMemoryFacts(fresh);

    // Conversations + messages.
    const cloudConvs = await listCloudConversations();
    for (const conv of cloudConvs) {
      const local = await readLocalChat(conv.id);
      if (local && local.updatedAt >= conv.updatedAtMs) {
        out.skipped++;
        continue;
      }
      const cloudMessages = await getCloudMessages(conv.id);
      const kept = cloudMessages.slice(-500);
      const chat: LocalChat = {
        id: conv.id,
        title: conv.title || 'Untitled chat',
        createdAt: conv.createdAtMs,
        updatedAt: conv.updatedAtMs,
        messages: kept.map(cloudToLocalMessage),
      };
      try {
        await writeLocalChat(chat);
        out.conversations++;
        out.messages += kept.length;
      } catch {
        out.skipped++;
      }
    }
    lastSyncAtMs = Date.now();
    return out;
  } catch {
    return zero;
  }
}

/**
 * Push local rows to the cloud. A local conversation is upserted only
 * when it is missing in the cloud or strictly newer than the cloud row;
 * local messages whose derived id is absent from the cloud are upserted
 * (messages are immutable). Local memory.md lines missing from the cloud
 * are upserted as facts. All-zero counts when cloud is disabled. Never
 * throws.
 */
export async function syncUp(): Promise<SyncUpResult> {
  const zero: SyncUpResult = { conversations: 0, messages: 0, facts: 0 };
  try {
    const db = getDb();
    const uid = getUid();
    if (!db || !uid) return zero;
    const out: SyncUpResult = { ...zero };

    // Facts.
    const localFacts = await readLocalMemoryFacts();
    const cloudFacts = await listFacts();
    const cloudById = new Map(cloudFacts.map((f) => [f.id, f]));
    const cloudByText = new Map(cloudFacts.map((f) => [f.text, f]));
    for (const text of localFacts.facts) {
      const id = factIdForText(text);
      const existing = cloudById.get(id) || cloudByText.get(text);
      if (existing && existing.updatedAtMs >= localFacts.mtimeMs) continue;
      await upsertFact({
        id,
        text,
        createdAtMs: existing?.createdAtMs || localFacts.mtimeMs,
        updatedAtMs: Math.max(localFacts.mtimeMs, existing?.updatedAtMs || 0),
      });
      out.facts++;
    }

    // Conversations + messages.
    const localChats = await listLocalChats();
    const cloudConvs = await listCloudConversations();
    const cloudByConvId = new Map(cloudConvs.map((c) => [c.id, c]));
    for (const chat of localChats) {
      const existing = cloudByConvId.get(chat.id);
      const isScheduled = existing?.isScheduled === true;
      if (!existing || chat.updatedAt > existing.updatedAtMs) {
        await upsertCloudConversation({
          id: chat.id,
          title: chat.title || 'Untitled chat',
          createdAtMs: chat.createdAt,
          updatedAtMs: chat.updatedAt,
          isScheduled,
        });
        out.conversations++;
      }
      const cloudMessages = await getCloudMessages(chat.id);
      const cloudIds = new Set(cloudMessages.map((m) => m.id));
      for (const m of chat.messages) {
        const cloudMsg = localToCloudMessage(m);
        if (cloudIds.has(cloudMsg.id)) continue;
        await upsertCloudMessage(chat.id, cloudMsg);
        out.messages++;
      }
    }
    lastSyncAtMs = Date.now();
    return out;
  } catch {
    return zero;
  }
}
