// Per-chat memory — second memory layer (docs/PER_CHAT_MEMORY.md, verbatim
// contract). Shared memory (identity/facts/goals, one pool across all chats)
// is UNTOUCHED here. Each conversation keeps its own summary, decisions,
// work done and open items at:
//   nexus_users/{uid}/conversations/{conversationId}/chatMemory/memory
// with a local fallback at data/chats/<safeConversationId>.memory.json.
//
// Discipline mirrors durableMemory.ts: cloud is env-gated (same two env
// vars), every function is best-effort and NEVER throws, last-writer-wins
// by updatedAtMs, and no key/token value is ever logged. Recall loads ONLY
// the current chat's record — there is no list-all / cross-chat read in
// the recall path.
//
// L96 — TWO SUMMARIES, ONE CANONICAL: this module's PerChatMemory.summary
// and historyWindow's StoredChat.summary both summarise the same chat.
// StoredChat.summary is canonical (it is the summary turn the model
// sees); this module's summary reuses it whenever it already covers the
// same turns (refreshSummary) instead of rewriting the same turns into
// a second text that can drift and contradict it.
import fs from 'fs/promises';
import path from 'path';
import crypto from 'node:crypto';
import { readChatFileRaw } from './memory.ts';
import type { Firestore } from 'firebase-admin/firestore';
import {
  getFirestoreDb,
  getCloudUid,
  isCloudEnabled,
  listCloudConversations,
} from './durableMemory.ts';
import { ensureSessionAccess, ownerMatches } from './sessionOwnership.ts';
import { chatOnce, cheapChain } from './llmClient.ts';

// ---------------------------------------------------------------------------
// Shape (verbatim contract, schemaVersion 1)
// ---------------------------------------------------------------------------
export interface PerChatMemory {
  conversationId: string;
  summary: string;
  decisions: Array<{ text: string; createdAtMs: number }>;
  workDone: Array<{
    text: string;
    filesChanged?: string[];
    outcome?: string;
    createdAtMs: number;
  }>;
  openItems: string[];
  summarizedUpToMs: number;
  summarizedTurnCount: number;
  updatedAtMs: number;
  schemaVersion: 1;
  /** Pairing that owns this record (M80): 'legacy' for the owner's
   * records, or the pairing id that recorded it. Records written
   * before this stamp existed carry no pairing and are treated as
   * legacy-owned (same stored-data rule as sessionOwnership). A record
   * whose stamp does not match the caller is never returned by load
   * and never overwritten by save. */
  pairing?: string;
}

export interface ChatTurn {
  userText: string;
  assistantText: string;
  toolsUsed?: string[];
  filesChanged?: string[];
  decisions?: string[];
  openItems?: string[];
}

export interface RecordChatTurnOptions {
  totalTurns?: number;
  summarizer?: Summarizer;
  /** Owner key of the caller ('legacy' when omitted). The turn is
   * recorded only when the caller may use this conversation (M80). */
  ownerKey?: string;
}

export interface PerChatMemoryStatus {
  mode: 'local' | 'cloud';
  configured: boolean;
  uidLinked: boolean;
  counts: { chatsWithMemory: number };
}

/** Injectable summariser (tests pass a stub; production uses the cheap model). */
export type Summarizer = (prompt: string) => Promise<string>;

const SUMMARY_LAG_TURNS = 5;
const MAX_DECISIONS = 50;
const MAX_WORK_DONE = 50;
const MAX_OPEN_ITEMS = 20;

// ---------------------------------------------------------------------------
// Local fallback
// ---------------------------------------------------------------------------
const DATA_DIR = path.resolve(process.cwd(), 'data');
const CHATS_DIR = path.join(DATA_DIR, 'chats');

function safeConversationId(id: string): string {
  return (id || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'default';
}

// MEM-L2: same hash-suffixed filename as memory.ts chatFileStem — two
// raw ids that sanitise identically no longer share one memory file.
// The stored conversationId is unchanged; only the filename gains the
// hash. Reads fall back to the pre-hash filename.
export function memoryFileStem(rawId: string): string {
  const safe = safeConversationId(rawId);
  const hash = crypto.createHash('sha256').update(rawId || 'default').digest('hex').slice(0, 12);
  return `${safe}-${hash}`;
}

function memoryFilePath(conversationId: string): string {
  return path.join(CHATS_DIR, `${memoryFileStem(conversationId)}.memory.json`);
}

function legacyMemoryFilePath(conversationId: string): string {
  return path.join(CHATS_DIR, `${safeConversationId(conversationId)}.memory.json`);
}

export function emptyMemory(conversationId: string): PerChatMemory {
  const now = Date.now();
  return {
    conversationId,
    summary: '',
    decisions: [],
    workDone: [],
    openItems: [],
    summarizedUpToMs: 0,
    summarizedTurnCount: 0,
    updatedAtMs: now,
    schemaVersion: 1,
  };
}

function toPerChatMemory(conversationId: string, data: unknown): PerChatMemory | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const strArr = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  // L92: caps are enforced on READ as well as on write. A tampered
  // local file or an oversized cloud record (e.g. written by the app)
  // used to flow uncapped into the model prompt until the next
  // recordChatTurn re-capped it. Stored order is newest-first (the
  // write path prepends), so slice(0, MAX) keeps the newest entries.
  return {
    conversationId: typeof d.conversationId === 'string' ? d.conversationId : conversationId,
    summary: str(d.summary),
    decisions: Array.isArray(d.decisions)
      ? (d.decisions as Array<Record<string, unknown>>)
          .filter((x) => typeof x.text === 'string')
          .map((x) => ({ text: String(x.text), createdAtMs: num(x.createdAtMs) }))
          .slice(0, MAX_DECISIONS)
      : [],
    workDone: Array.isArray(d.workDone)
      ? (d.workDone as Array<Record<string, unknown>>)
          .filter((x) => typeof x.text === 'string')
          .map((x) => ({
            text: String(x.text),
            filesChanged: Array.isArray(x.filesChanged)
              ? (x.filesChanged as unknown[]).filter((f): f is string => typeof f === 'string')
              : undefined,
            outcome: typeof x.outcome === 'string' ? x.outcome : undefined,
            createdAtMs: num(x.createdAtMs),
          }))
          .slice(0, MAX_WORK_DONE)
      : [],
    openItems: strArr(d.openItems).slice(0, MAX_OPEN_ITEMS),
    summarizedUpToMs: num(d.summarizedUpToMs),
    summarizedTurnCount: num(d.summarizedTurnCount),
    updatedAtMs: num(d.updatedAtMs),
    schemaVersion: 1,
    pairing: typeof d.pairing === 'string' ? d.pairing : undefined,
  };
}

/**
 * M80 — the ownership gate every load/record/save runs through. The
 * caller key defaults to 'legacy' (pre-Feature-B owner / Bearer app
 * clients); a session owned by another pairing is refused, failing
 * closed (false). Unclaimed sessions are first-use-claimed for the
 * caller, exactly like the routes do — so an internal caller that
 * forgets the route check still cannot read or overwrite another
 * pairing's memory. Never throws.
 */
function assertPerChatAccess(conversationId: string, ownerKey?: string): boolean {
  try {
    return ensureSessionAccess(conversationId, ownerKey || 'legacy');
  } catch {
    return false;
  }
}

/** True when the caller may see a stored record: its pairing stamp (or
 * 'legacy' when unstamped — pre-stamp records are the owner's) must
 * match the caller under the session-ownership rule (M80). */
function pairingAllows(record: PerChatMemory, ownerKey?: string): boolean {
  const caller = ownerKey || 'legacy';
  return ownerMatches(record.pairing || 'legacy', caller);
}

// ---------------------------------------------------------------------------
// M81 — per-conversation serialisation. Two concurrent recordChatTurn
// calls for one chat used to load the same base record, append different
// entries, and the second save silently overwrote the first's entries
// (the updatedAtMs guard only rejects strictly-stale saves, and both
// saves were newer than the base). Turns for one conversation now run
// load → modify → save one at a time, chained per conversation id. The
// chain tail never rejects, so a failed turn cannot poison later ones.
// ---------------------------------------------------------------------------
const perChatQueues = new Map<string, Promise<unknown>>();

function withPerChatLock<T>(conversationId: string, fn: () => Promise<T>): Promise<T> {
  const prev = perChatQueues.get(conversationId) ?? Promise.resolve();
  const task = prev.then(() => fn());
  const tail = task.then(
    () => undefined,
    () => undefined,
  );
  perChatQueues.set(conversationId, tail);
  const cleanup = (): void => {
    if (perChatQueues.get(conversationId) === tail) perChatQueues.delete(conversationId);
  };
  task.then(cleanup, cleanup);
  return task;
}

/** Drop undefined values — Firestore rejects undefined field values. */
function clean<T extends Record<string, unknown>>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}

async function readLocalMemory(conversationId: string): Promise<PerChatMemory | null> {
  for (const file of [memoryFilePath(conversationId), legacyMemoryFilePath(conversationId)]) {
    try {
      const raw = await fs.readFile(file, 'utf-8');
      return toPerChatMemory(conversationId, JSON.parse(raw));
    } catch {
      // try the legacy filename next
    }
  }
  return null;
}

async function writeLocalMemory(memory: PerChatMemory): Promise<void> {
  try {
    await fs.mkdir(CHATS_DIR, { recursive: true });
    await fs.writeFile(memoryFilePath(memory.conversationId), JSON.stringify(memory, null, 2), 'utf-8');
    // MEM-L2 follow-up: the first hash-file write retires the pre-hash
    // legacy .memory.json (see memory.ts saveChatTurn) — best-effort.
    await fs.unlink(legacyMemoryFilePath(memory.conversationId)).catch(() => {});
  } catch {
    // best-effort — never throws
  }
}

async function listLocalMemoryFiles(): Promise<string[]> {
  try {
    const files = await fs.readdir(CHATS_DIR);
    return files.filter((f) => f.endsWith('.memory.json'));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Firestore (never writes the nexus_users/{uid} doc itself)
// ---------------------------------------------------------------------------
function memoryRef(db: Firestore, uid: string, conversationId: string) {
  return db
    .collection('nexus_users')
    .doc(uid)
    .collection('conversations')
    .doc(conversationId)
    .collection('chatMemory')
    .doc('memory');
}

async function readCloudMemory(conversationId: string): Promise<PerChatMemory | null> {
  try {
    const db = getFirestoreDb();
    const uid = getCloudUid();
    if (!db || !uid || !conversationId) return null;
    const snap = await memoryRef(db, uid, conversationId).get();
    if (!snap.exists) return null;
    return toPerChatMemory(conversationId, snap.data() ?? {});
  } catch {
    return null;
  }
}

async function writeCloudMemory(memory: PerChatMemory): Promise<void> {
  try {
    const db = getFirestoreDb();
    const uid = getCloudUid();
    if (!db || !uid) return;
    const ref = memoryRef(db, uid, memory.conversationId);
    const current = await readCloudMemory(memory.conversationId);
    // Last-writer-wins: never blind-overwrite from a stale read.
    if (current && current.updatedAtMs >= memory.updatedAtMs) return;
    // L92: cap before set, like the read path — an oversized record
    // must never land in the cloud uncapped either.
    const data: Record<string, unknown> = {
      conversationId: memory.conversationId,
      summary: memory.summary,
      decisions: memory.decisions.slice(0, MAX_DECISIONS),
      workDone: memory.workDone.slice(0, MAX_WORK_DONE).map((w) => clean({ ...w })),
      openItems: memory.openItems.slice(0, MAX_OPEN_ITEMS),
      summarizedUpToMs: memory.summarizedUpToMs,
      summarizedTurnCount: memory.summarizedTurnCount,
      updatedAtMs: memory.updatedAtMs,
      schemaVersion: 1,
      pairing: memory.pairing,
    };
    await ref.set(clean(data), { merge: true });
  } catch {
    // best-effort — never throws
  }
}

/**
 * Save a memory record to both stores, each guarded by the updatedAtMs
 * rule (a store is written only when the incoming record is strictly
 * newer than what that store already holds). M80: the caller must own
 * the conversation — a foreign id is refused (no write anywhere) and
 * the record is stamped with the caller's pairing before it is stored.
 * Never throws.
 */
export async function savePerChatMemory(memory: PerChatMemory, ownerKey?: string): Promise<void> {
  try {
    const owner = ownerKey || 'legacy';
    if (!assertPerChatAccess(memory.conversationId, owner)) return;
    const stamped: PerChatMemory = { ...memory, pairing: owner };
    const local = await readLocalMemory(stamped.conversationId);
    if (!local || stamped.updatedAtMs > local.updatedAtMs) {
      await writeLocalMemory(stamped);
    }
    await writeCloudMemory(stamped);
  } catch {
    // best-effort — never throws
  }
}

// ---------------------------------------------------------------------------
// Recall (read path — current chat only, never throws)
// ---------------------------------------------------------------------------
/**
 * Cloud first when enabled, else local. When cloud is enabled and the
 * local copy is strictly newer, the local copy wins (and is pushed up
 * best-effort). Returns null when there is no record anywhere.
 *
 * M80: the caller must own the conversation (failing closed — a foreign
 * id returns null), and a stored record whose pairing stamp does not
 * match the caller is ignored in both stores. L97: on an exact
 * updatedAtMs tie the LOCAL record wins — the same tie rule as
 * durableMemory.mergeByUpdatedAtMs ("strictly newer replaces, tie
 * keeps local"), so a tie can never flip a record depending on which
 * module merged it.
 */
export async function loadPerChatMemory(
  conversationId: string,
  ownerKey?: string,
): Promise<PerChatMemory | null> {
  try {
    if (!conversationId) return null;
    const owner = ownerKey || 'legacy';
    if (!assertPerChatAccess(conversationId, owner)) return null;
    const [cloudRaw, localRaw] = await Promise.all([
      readCloudMemory(conversationId),
      readLocalMemory(conversationId),
    ]);
    // A record stamped for another pairing is not the caller's record.
    const cloud = cloudRaw && pairingAllows(cloudRaw, owner) ? cloudRaw : null;
    const local = localRaw && pairingAllows(localRaw, owner) ? localRaw : null;
    if (cloud && local) {
      if (local.updatedAtMs > cloud.updatedAtMs) {
        // Local is newer — push it up (best-effort) and return it.
        await writeCloudMemory(local).catch(() => {});
        return local;
      }
      if (cloud.updatedAtMs > local.updatedAtMs) {
        await writeLocalMemory(cloud).catch(() => {});
        return cloud;
      }
      // Tie — local wins (L97); nothing is overwritten either way.
      return local;
    }
    if (cloud) {
      await writeLocalMemory(cloud).catch(() => {});
      return cloud;
    }
    return local;
  } catch {
    return null;
  }
}

/** Context block, verbatim contract format; empty string when no memory. */
export function buildPerChatMemoryBlock(memory: PerChatMemory | null): string {
  if (!memory) return '';
  const hasAny =
    memory.summary.trim() ||
    memory.decisions.length > 0 ||
    memory.workDone.length > 0 ||
    memory.openItems.length > 0;
  if (!hasAny) return '';
  const lines = (items: string[]): string =>
    items.length > 0 ? items.map((t) => `• ${t}`).join('\n') : 'None yet.';
  return [
    'In this chat so far:',
    `Summary: ${memory.summary.trim() || 'Nothing recorded yet.'}`,
    `Decisions: ${lines(memory.decisions.map((d) => d.text))}`,
    `Work done: ${lines(memory.workDone.map((w) => w.text))}`,
    `Open items: ${lines(memory.openItems)}`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Summary refresh (cheap model only, async, never blocks the reply)
// ---------------------------------------------------------------------------
/** Turns covered by the summary lag the conversation by >= 5, or the
 * summary is empty while the conversation already has >= 2 turns. */
export function shouldRefreshSummary(memory: PerChatMemory | null, totalTurns: number): boolean {
  if (!memory) return totalTurns >= 2;
  if (!memory.summary.trim() && totalTurns >= 2) return true;
  return totalTurns - memory.summarizedTurnCount >= SUMMARY_LAG_TURNS;
}

/** Prompt for the cheap-model rewrite: old summary + new turns only —
 * the full history is never re-read. */
export function buildSummaryPrompt(oldSummary: string, newTurnsText: string): string {
  return [
    'Rewrite the rolling summary of this chat in 2-4 short sentences, keeping decisions, work done and open items.',
    `Previous summary: ${oldSummary.trim() || '(none yet)'}`,
    `New turns since the last summary:\n${newTurnsText.trim() || '(none)'}`,
    'Reply with only the new summary, no preamble.',
  ].join('\n\n');
}

interface LocalChatMessage {
  role: string;
  text: string;
  at: number;
}

function parseLocalChatMessages(raw: string): LocalChatMessage[] | null {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object') return null;
  const msgs = (parsed as { messages?: unknown }).messages;
  if (!Array.isArray(msgs)) return null;
  return msgs.filter((m): m is LocalChatMessage => Boolean(m) && typeof m === 'object');
}

/** L96: the StoredChat rolling summary (historyWindow.ts) for one
 * conversation — its text, how many stored messages it covers
 * (summaryUpTo), and the stored messages themselves. Null when the
 * chat file is absent or unparsable. */
async function readStoredChatSummary(
  conversationId: string,
): Promise<{ summary: string; summaryUpTo: number; messages: LocalChatMessage[] } | null> {
  try {
    // MEM-L2: read through memory.ts so the hash-suffixed filename
    // (and the legacy fallback) applies here too.
    const raw = await readChatFileRaw(conversationId);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const obj = parsed as { summary?: unknown; summaryUpTo?: unknown };
    const msgs = parseLocalChatMessages(raw);
    if (!msgs) return null;
    return {
      summary: typeof obj.summary === 'string' ? obj.summary : '',
      summaryUpTo: typeof obj.summaryUpTo === 'number' ? obj.summaryUpTo : 0,
      messages: msgs,
    };
  } catch {
    return null;
  }
}

/** Turns in the local chat file (data/chats/<id>.json), counted as
 * user+assistant message pairs. 0 when the file is absent. */
export async function countLocalChatTurns(conversationId: string): Promise<number> {
  try {
    const raw = await readChatFileRaw(conversationId);
    if (raw === null) return 0;
    const msgs = parseLocalChatMessages(raw);
    if (!msgs) return 0;
    return Math.ceil(msgs.length / 2);
  } catch {
    return 0;
  }
}

/** New turns since summarizedUpToMs, from the local chat file only. */
async function newTurnsText(conversationId: string, summarizedUpToMs: number): Promise<string> {
  try {
    const raw = await readChatFileRaw(conversationId);
    if (raw === null) return '';
    const msgs = parseLocalChatMessages(raw);
    if (!msgs) return '';
    const fresh = msgs.filter((m) => (m.at || 0) > summarizedUpToMs).slice(-20);
    return fresh
      .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${(m.text || '').slice(0, 2000)}`)
      .join('\n');
  } catch {
    return '';
  }
}

async function defaultSummarizer(prompt: string): Promise<string> {
  const { text } = await chatOnce({
    system: 'You summarise a chat concisely. Reply with only the summary.',
    user: prompt,
    chain: cheapChain(),
    maxTokens: 400,
    timeoutMs: 30000,
  });
  return (text || '').trim();
}

/**
 * Rewrite the summary with the cheapest model when it lags. Returns the
 * (possibly updated) memory; on any model failure the old summary is kept.
 * Never throws.
 *
 * L96 — one summary, not two: the rolling summary in the StoredChat
 * file (historyWindow.ts) is the canonical prompt-visible summary (fed
 * to the model as the summary turn). This per-chat summary mirrors it
 * whenever it already covers the same turns, instead of spending a
 * second model call to rewrite the same turns into a second, drifting
 * text. Only when the StoredChat summary does not cover the turns does
 * the cheap model rewrite run.
 */
export async function refreshSummary(
  memory: PerChatMemory,
  totalTurns: number,
  opts?: { summarizer?: Summarizer; newTurnsText?: string },
): Promise<PerChatMemory> {
  try {
    if (!shouldRefreshSummary(memory, totalTurns)) return memory;
    // L96: reuse the StoredChat rolling summary when it already covers
    // these turns — no second model call, no drift between the two.
    const stored = await readStoredChatSummary(memory.conversationId);
    if (stored && stored.summary.trim()) {
      const covered = stored.messages.slice(0, Math.min(stored.summaryUpTo, stored.messages.length));
      const coveredTurns = covered.filter((m) => m.role === 'user').length;
      if (coveredTurns >= totalTurns && covered.length > 0) {
        const now = Date.now();
        return {
          ...memory,
          summary: stored.summary.trim(),
          summarizedUpToMs: Math.max(covered[covered.length - 1].at || 0, memory.summarizedUpToMs),
          summarizedTurnCount: coveredTurns,
          updatedAtMs: Math.max(now, memory.updatedAtMs + 1),
        };
      }
    }
    const turns =
      opts?.newTurnsText ??
      (await newTurnsText(memory.conversationId, memory.summarizedUpToMs));
    const summarizer = opts?.summarizer ?? defaultSummarizer;
    const next = (await summarizer(buildSummaryPrompt(memory.summary, turns))).trim();
    if (!next) return memory;
    const now = Date.now();
    return {
      ...memory,
      summary: next,
      summarizedUpToMs: now,
      summarizedTurnCount: totalTurns,
      updatedAtMs: Math.max(now, memory.updatedAtMs + 1),
    };
  } catch {
    return memory;
  }
}

// ---------------------------------------------------------------------------
// Write-back (write path — fire-and-forget, never blocks the reply)
// ---------------------------------------------------------------------------
/**
 * Record one turn. Appends workDone entries for completed tool actions
 * (toolsUsed / filesChanged) and caller-supplied decisions; openItems
 * change only when the caller supplies them. When no work was done (no
 * tools, no decisions) nothing is appended — only a due summary refresh
 * may run. Never throws; returns the resulting memory (or null when
 * nothing was recorded).
 *
 * M80: the caller's ownerKey (opts.ownerKey, 'legacy' when omitted)
 * must own the conversation — a foreign id records nothing (null).
 * M81: turns for one conversation are serialised per conversation id
 * (load → modify → save runs one at a time), so concurrent turns can
 * no longer silently drop each other's entries.
 */
export async function recordChatTurn(
  conversationId: string,
  turn: ChatTurn,
  opts?: RecordChatTurnOptions,
): Promise<PerChatMemory | null> {
  try {
    if (!conversationId) return null;
    const owner = opts?.ownerKey || 'legacy';
    if (!assertPerChatAccess(conversationId, owner)) return null;
    return await withPerChatLock(conversationId, () => recordChatTurnLocked(conversationId, turn, opts, owner));
  } catch {
    return null;
  }
}

async function recordChatTurnLocked(
  conversationId: string,
  turn: ChatTurn,
  opts: RecordChatTurnOptions | undefined,
  owner: string,
): Promise<PerChatMemory | null> {
  try {
    const now = Date.now();
    const current = (await loadPerChatMemory(conversationId, owner)) ?? emptyMemory(conversationId);
    const tools = (turn.toolsUsed || []).map((t) => t.trim()).filter(Boolean);
    const files = (turn.filesChanged || []).map((f) => f.trim()).filter(Boolean);
    const decisions = (turn.decisions || []).map((d) => d.trim()).filter(Boolean);
    const hasWork = tools.length > 0 || files.length > 0 || decisions.length > 0;

    // Total turns: explicit override (tests) > local chat file > prior count + 1.
    let totalTurns = opts?.totalTurns;
    if (typeof totalTurns !== 'number') {
      const fromFile = await countLocalChatTurns(conversationId);
      totalTurns = fromFile > 0 ? fromFile : current.summarizedTurnCount + 1;
    }

    let next: PerChatMemory = current;
    if (hasWork) {
      const workText =
        files.length > 0
          ? `Worked on: ${files.slice(0, 10).join(', ')}${tools.length ? ` (tools: ${tools.slice(0, 5).join(', ')})` : ''}`
          : `Used tools: ${tools.slice(0, 5).join(', ')}`;
      const workEntry = {
        text: workText,
        filesChanged: files.length ? files : undefined,
        outcome: (turn.assistantText || '').slice(0, 500) || undefined,
        createdAtMs: now,
      };
      next = {
        ...current,
        workDone: [workEntry, ...current.workDone].slice(0, MAX_WORK_DONE),
        decisions: [
          ...decisions.map((text) => ({ text, createdAtMs: now })),
          ...current.decisions,
        ].slice(0, MAX_DECISIONS),
        openItems:
          turn.openItems !== undefined
            ? [...turn.openItems.map((t) => t.trim()).filter(Boolean)].slice(0, MAX_OPEN_ITEMS)
            : current.openItems,
        updatedAtMs: Math.max(now, current.updatedAtMs + 1),
      };
    }

    // Summary refresh (cheap model only, best-effort, never blocks reply).
    // New-turns text comes from the local chat file; when that file does
    // not hold the turn yet (route call before saveChatTurn), fall back to
    // this turn's own text so the summary is not written from nothing.
    const fileTurns = await newTurnsText(conversationId, next.summarizedUpToMs);
    const turnsText =
      fileTurns ||
      `User: ${(turn.userText || '').slice(0, 2000)}\nAssistant: ${(turn.assistantText || '').slice(0, 2000)}`;
    const refreshed = await refreshSummary(next, totalTurns, {
      summarizer: opts?.summarizer,
      newTurnsText: turnsText,
    });
    if (!hasWork && refreshed === next) return null; // nothing recorded
    await savePerChatMemory(refreshed, owner);
    return refreshed;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------
/** R1 L1: counts are the CALLER's own — the unscoped version counted
 * every pairing's local files and cloud records, leaking the total
 * number of chats with memory across pairings. Local files are read
 * for their pairing stamp and cloud records for theirs (pairingAllows:
 * legacy records match any owner pairing, foreign stamps never
 * count), exactly like the per-chat read/record routes.
 * R2 L5-R: the count is the UNION of the local + cloud chat ids, not
 * max() — a chat recorded on the phone (cloud-only, not synced down
 * yet) and one recorded here (local-only, not synced up yet) are two
 * chats with memory, and a chat in both stores still counts once. */
export async function getPerChatMemoryStatus(ownerKey?: string): Promise<PerChatMemoryStatus> {
  const owner = ownerKey || 'legacy';
  const fallback: PerChatMemoryStatus = {
    mode: 'local',
    configured: Boolean(
      (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim() &&
        (process.env.AGENT_FIRESTORE_UID || '').trim(),
    ),
    uidLinked: false,
    counts: { chatsWithMemory: 0 },
  };
  try {
    const localFiles = await listLocalMemoryFiles();
    const chatIds = new Set<string>();
    for (const file of localFiles) {
      // MEM-L2: the filename stem is hash-suffixed now, so it is NOT
      // the conversation id — the stored record's conversationId is.
      // Keying the union by the stem double-counted a chat that also
      // exists in the cloud (stem != cloud id). readLocalMemory takes
      // the stem here: the new-path lookup misses and the legacy
      // fallback finds the file (the stem is already sanitised).
      const stem = file.replace(/\.memory\.json$/, '');
      const record = await readLocalMemory(stem);
      if (record && pairingAllows(record, owner)) chatIds.add(record.conversationId);
    }
    fallback.counts.chatsWithMemory = chatIds.size;
    if (!isCloudEnabled()) return fallback;
    const db = getFirestoreDb();
    const uid = getCloudUid();
    if (!db || !uid) return fallback;
    try {
      const convs = await listCloudConversations();
      for (const conv of convs) {
        try {
          const snap = await memoryRef(db, uid, conv.id).get();
          if (!snap.exists) continue;
          const record = toPerChatMemory(conv.id, snap.data() ?? {});
          if (record && pairingAllows(record, owner)) chatIds.add(conv.id);
        } catch {
          // skip this conversation — best-effort
        }
      }
      return {
        mode: 'cloud',
        configured: true,
        uidLinked: true,
        counts: { chatsWithMemory: chatIds.size },
      };
    } catch {
      return { ...fallback, configured: true, uidLinked: true };
    }
  } catch {
    return fallback;
  }
}
