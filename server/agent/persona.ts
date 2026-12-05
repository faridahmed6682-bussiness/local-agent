// Persona — the assistant's identity, voice, and durable memory, shared
// between the site and the app (Nexus-ai6).
//
// The site and the app are ONE assistant: same name, same warm / measured /
// elegant Bengali voice, same facts. The persona lives locally in
// data/persona.json and, when cloud is enabled, mirrors the Firestore
// identity doc `nexus_users/{uid}/identity/shared` (see docs/CHAT_AGENT_SITE.md).
//
// This module never throws on cloud problems: without env vars (local-only
// mode) or when Firestore is unreachable, it falls back to the local file
// and the local memory file, so the site behaves exactly as before.
//
// W2 owns server/agent/durableMemory.ts (the Firestore reader/writer). It
// may not exist yet when this module is first loaded, so the import below
// is dynamic behind a plain `string` specifier (a literal specifier would
// make `tsc` fail while the file is absent) plus try/catch — local mode
// keeps working until W2's module lands, and the same code picks it up
// automatically once it does. Code is against the W2 contract in
// docs/CHAT_AGENT_SITE.md: isCloudEnabled(), readIdentityDoc(),
// writeIdentityDoc(patch).
import fs from 'fs/promises';
import path from 'path';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const PERSONA_FILE = path.join(DATA_DIR, 'persona.json');
// Local durable-facts file (same path as server/agent/memory.ts MEMORY_FILE;
// read directly here so this module stays independent of W2's hooks).
const MEMORY_FILE = path.join(DATA_DIR, 'memory.md');

/** S18-M1 (R1): persona was one shared file + one shared cloud doc, so
 * any pairing could read and overwrite the assistant's identity for
 * everyone. Persona is now per pairing, like memory (S18-H3): the
 * legacy owner keeps data/persona.json (+ the cloud mirror); every
 * other pairing gets its own data/persona-<pairing>.json and never
 * touches the cloud doc. */
export function personaFileFor(ownerKey: string): string {
  if (!ownerKey || ownerKey === 'legacy') return PERSONA_FILE;
  const safe = ownerKey.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'other';
  return path.join(DATA_DIR, `persona-${safe}.json`);
}

/** Per-pairing durable-facts file, mirroring memoryFileFor
 * (server/agent/memory.ts): the owner's data/memory.md, anyone else's
 * data/memory-<pairing>.md. */
function memoryFileForOwner(ownerKey: string): string {
  if (!ownerKey || ownerKey === 'legacy') return MEMORY_FILE;
  const safe = ownerKey.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'other';
  return path.join(DATA_DIR, `memory-${safe}.md`);
}

export type Personality = 'warm' | 'playful' | 'concise';

export const PERSONALITIES: readonly Personality[] = ['warm', 'playful', 'concise'];

/** The persona snapshot. `facts` is optional: durable facts about the user
 * (cloud `userFacts`, newest first, or the `data/memory.md` bullet lines in
 * local-only mode). */
export interface Snapshot {
  assistantName: string;
  personality: Personality;
  memoryText: string;
  characterText: string;
  identityText: string;
  updatedAtMs: number;
  facts?: string[];
}

export type PersonaSource = 'local' | 'cloud';

export const MAX_NAME_CHARS = 30;
export const MAX_TEXT_CHARS = 20000;
const MAX_FACTS = 20;

/** Structural copy of W2's IdentityDoc (durableMemory.ts) — the Firestore
 * `nexus_users/{uid}/identity/shared` doc. Kept local so this module
 * compiles and runs before durableMemory.ts exists. */
interface IdentityDocShape {
  assistantName?: string;
  personality?: string;
  identityText?: string;
  characterText?: string;
  memoryText?: string;
  userFacts?: Array<{ id: string; text: string; createdAtMs: number; updatedAtMs: number }>;
  summaries?: Array<{ conversationId: string; summary: string; summarizedUpToMs: number; summarizedTurnCount: number; updatedAtMs: number }>;
  updatedAtMs?: number;
  schemaVersion?: number;
  ownerUid?: string;
}

interface DurableMemoryModule {
  isCloudEnabled(): boolean;
  readIdentityDoc(): Promise<IdentityDocShape | null>;
  /** Raw doc (un-normalised) when the module offers it — M79: presence
   * of a field must be distinguishable from an explicitly blank value. */
  readIdentityDocRaw?(): Promise<Record<string, unknown> | null>;
  writeIdentityDoc(patch: Partial<IdentityDocShape> & { updatedAtMs: number }): Promise<void>;
}

/** Guarded dynamic import of W2's durableMemory module. Returns null when
 * the module is not there yet, cloud is not enabled, or anything fails —
 * the caller then stays in local mode. Never throws.
 * Literal specifier (R3 precompile): durableMemory.ts now exists, so the
 * import is a string literal — esbuild bundles it into the plain-Node
 * server bundle instead of leaving a runtime import plain node cannot
 * resolve ('./durableMemory.ts' has no .js counterpart on disk). */
async function loadDurableMemory(): Promise<DurableMemoryModule | null> {
  try {
    const mod = (await import('./durableMemory.ts')) as Partial<DurableMemoryModule>;
    if (typeof mod.isCloudEnabled !== 'function' || !mod.isCloudEnabled()) return null;
    if (typeof mod.readIdentityDoc !== 'function') return null;
    return mod as DurableMemoryModule;
  } catch (err: unknown) {
    // R3 M5: durableMemory.ts exists now (literal precompile import) —
    // a failure here is a real breakage, not "not landed yet". Log it
    // loudly instead of silently staying in local mode.
    console.error('[persona] durableMemory import failed — persona stays local-only:', err instanceof Error ? err.message : String(err));
    return null;
  }
}

export function defaultSnapshot(): Snapshot {
  return {
    assistantName: 'Nexus',
    personality: 'warm',
    memoryText: '',
    characterText: '',
    identityText: '',
    updatedAtMs: 0,
    facts: [],
  };
}

export function isPersonality(value: unknown): value is Personality {
  return value === 'warm' || value === 'playful' || value === 'concise';
}

/** Name rule (verbatim from the design doc / app P1): trimmed, 30-char
 * cap, blank → "Nexus". */
export function cleanName(name: unknown): string {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed) return 'Nexus';
  return trimmed.slice(0, MAX_NAME_CHARS);
}

/** Identity line — VERBATIM strings from docs/CHAT_AGENT_SITE.md (app P1
 * `AgentIdentity.buildIdentityLine`). Do not reword. */
export function buildIdentityLine(name: string, personality: Personality = 'warm'): string {
  const clean = cleanName(name);
  if (personality === 'playful') {
    return `You are ${clean}, a playful, light and friendly personal AI assistant — a little humour is welcome, but stay helpful and honest.`;
  }
  if (personality === 'concise') {
    return `You are ${clean}, a concise personal AI assistant — short answers, no extra words, straight to the point.`;
  }
  return `You are ${clean}, a warm, measured and helpful personal AI assistant — শুদ্ধ, মার্জিত, পরিমিত, শান্ত ও ইতিবাচক.`;
}

/** MemoryFiles context block — VERBATIM format from the design doc (app
 * `MemoryFilesStore.buildContextBlock`): non-blank entries only, joined
 * with blank lines, in About / Character / Identity order. All three
 * blank → "". */
export function buildMemoryFilesBlock(snapshot: Snapshot): string {
  const parts: string[] = [];
  if (snapshot.memoryText.trim()) parts.push(`About the user:\n${snapshot.memoryText.trim()}`);
  if (snapshot.characterText.trim()) parts.push(`Character:\n${snapshot.characterText.trim()}`);
  if (snapshot.identityText.trim()) parts.push(`Identity:\n${snapshot.identityText.trim()}`);
  return parts.join('\n\n');
}

/** Facts block: durable facts about the user (cloud userFacts, or the
 * data/memory.md bullets in local mode). Mirrors the app's
 * AgentIdentity.buildFactsBlock verbatim: empty → "No saved facts about
 * the user yet.", otherwise "Saved facts about the user:" + "• <fact>"
 * lines, uncapped (callers cap if they need to). */
export function buildFactsBlock(snapshot: Snapshot): string {
  const facts = (snapshot.facts || []).map((f) => f.trim()).filter(Boolean);
  if (facts.length === 0) return 'No saved facts about the user yet.';
  return `Saved facts about the user:\n${facts.map((f) => `• ${f}`).join('\n')}`;
}

/** Today's date in the user's timezone (Asia/Dhaka — the site is the
 * user's own agent; Render servers run UTC, which can be a day off). */
export function formatPersonaDate(now: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Dhaka',
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    }).format(now);
  } catch {
    return now.toDateString();
  }
}

/** Base prompt — identity line + language line + concise/honest rule +
 * never-invent rule + browser/tools instruction + clean-Bengali rule +
 * facts block + MemoryFiles block + date, mirroring the app composition.
 * Every prompt path on the site starts from this.
 * Cache-stable ordering (coding-power slice 8a, report Part 2 #2): the
 * volatile `Today is ...` date line is LAST, after all stable blocks —
 * a date at the top (or mid-prompt, before the facts) would mutate the
 * prefix every day and invalidate the provider's implicit cache. Same
 * content, stable-first order only. */
export function buildBasePrompt(snapshot: Snapshot, now: Date = new Date()): string {
  const parts: string[] = [
    buildIdentityLine(snapshot.assistantName, snapshot.personality),
    'Reply in the language the user wrote in — Bengali (বাংলা) first: if they write in Bengali, answer in Bengali; if they write in English, answer in English.',
    'Keep answers concise and honest. If you do not know something, say so plainly — never guess, never pad.',
    'Never invent facts, prices, links, file contents, or things that happened. Only state what you know from the conversation, your memory, or a tool result.',
    'When the user asks for work on a website or a task that needs doing, use the live browser and the tools you have — do the work there instead of describing it. Never type passwords, OTPs, PINs, or any secret anywhere. If a site asks for sign-in, a CAPTCHA, an OTP, or a payment, stop and tell the user plainly to take over and sign in themselves.',
    'Write clean, correct Bengali (শুদ্ধ বাংলা) — natural and measured, not transliterated slang — when you answer in Bengali.',
  ];
  const factsBlock = buildFactsBlock(snapshot);
  if (factsBlock) parts.push(factsBlock);
  const memoryFilesBlock = buildMemoryFilesBlock(snapshot);
  if (memoryFilesBlock) parts.push(memoryFilesBlock);
  // Volatile last (slice 8a): the date changes daily, so it closes the
  // prompt instead of sitting mid-prompt before the stable blocks.
  parts.push(`Today is ${formatPersonaDate(now)} (Asia/Dhaka).`);
  return parts.join('\n\n');
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

function sanitiseSnapshot(raw: unknown): Snapshot {
  const base = defaultSnapshot();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.assistantName === 'string' && obj.assistantName.trim()) {
    base.assistantName = cleanName(obj.assistantName);
  }
  if (isPersonality(obj.personality)) base.personality = obj.personality;
  if (typeof obj.memoryText === 'string') base.memoryText = obj.memoryText.slice(0, MAX_TEXT_CHARS);
  if (typeof obj.characterText === 'string') base.characterText = obj.characterText.slice(0, MAX_TEXT_CHARS);
  if (typeof obj.identityText === 'string') base.identityText = obj.identityText.slice(0, MAX_TEXT_CHARS);
  if (typeof obj.updatedAtMs === 'number' && Number.isFinite(obj.updatedAtMs)) {
    base.updatedAtMs = obj.updatedAtMs;
  }
  if (Array.isArray(obj.facts)) {
    base.facts = obj.facts.filter((f): f is string => typeof f === 'string').slice(0, MAX_FACTS);
  }
  return base;
}

async function readLocalPersona(ownerKey = 'legacy'): Promise<Snapshot> {
  try {
    const raw = await fs.readFile(personaFileFor(ownerKey), 'utf-8');
    return sanitiseSnapshot(JSON.parse(raw));
  } catch {
    return defaultSnapshot();
  }
}

/** Local facts fallback: the `- ...` bullet lines of data/memory.md
 * (comment `#` lines are file instructions, not facts). This is what the
 * casual path used to inject as the first 1500 chars of memory.md — the
 * persona facts block now carries the same facts, cleaned. */
async function readLocalFacts(ownerKey = 'legacy'): Promise<string[]> {
  try {
    const text = await fs.readFile(memoryFileForOwner(ownerKey), 'utf-8');
    const facts: string[] = [];
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('- ')) continue;
      const fact = trimmed.slice(2).trim();
      // No per-fact truncation: a fact is one standing rule (some are
      // long, e.g. the BACKEND/EXPRESS rule is ~800 chars) and cutting it
      // mid-sentence silently drops the rest of the rule. The 20-fact cap
      // below bounds the total size instead.
      if (fact) facts.push(fact);
      if (facts.length >= MAX_FACTS) break;
    }
    return facts;
  } catch {
    return [];
  }
}

function extractCloudFacts(doc: IdentityDocShape): string[] {
  if (!Array.isArray(doc.userFacts)) return [];
  return [...doc.userFacts]
    .filter((f) => typeof f.text === 'string' && f.text.trim())
    .sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0))
    .slice(0, MAX_FACTS)
    .map((f) => f.text.trim()); // No per-fact truncation (see readLocalFacts).
}

/** Merge one text field (M79): when the cloud wins, the cloud value is
 * used VERBATIM — an empty string is an intentional clear, not a missing
 * value. Only when the cloud field is absent (or not a string at all)
 * does the local value survive. The old pickField fell back on blank,
 * so clearing memoryText/characterText/identityText in the app was
 * silently resurrected by the stale local value on the next load (and
 * the resurrected text was then pushed back to the cloud). */
function pickText(winner: unknown, loser: string): string {
  return typeof winner === 'string' ? winner : loser;
}

/** Load the effective snapshot + where it effectively came from.
 * Last-writer-wins by updatedAtMs (design doc): when the cloud doc is
 * newer its fields win VERBATIM (M79 — blank = intentionally cleared);
 * only fields the cloud doc does not carry at all fall back to local.
 * A cloud win is written back to the local file so the mirror stays
 * current. Never throws — on any failure returns the local snapshot
 * with source 'local'. */
export async function loadPersonaWithSource(ownerKey = 'legacy'): Promise<{ snapshot: Snapshot; source: PersonaSource }> {
  const local = await readLocalPersona(ownerKey);
  // Facts are always re-read fresh from the caller's own memory file
  // (the local source of truth): persona.json is only a cache, and facts
  // appended later via save_memory must reach the persona without
  // deleting the file. (The previous only-when-empty refresh left
  // stale/truncated facts cached in persona.json forever once any save
  // had happened.)
  local.facts = await readLocalFacts(ownerKey);
  // S18-M1: only the legacy owner's persona mirrors the cloud identity
  // doc — a second pairing's persona is local-only and never reads or
  // writes the owner's cloud doc.
  if (ownerKey && ownerKey !== 'legacy') return { snapshot: local, source: 'local' };
  let durable: DurableMemoryModule | null = null;
  try {
    durable = await loadDurableMemory();
  } catch {
    durable = null;
  }
  if (!durable) return { snapshot: local, source: 'local' };
  let doc: IdentityDocShape | Record<string, unknown> | null = null;
  try {
    // Prefer the raw doc when offered: it preserves absent-vs-blank
    // (M79). The typed doc normalises a missing field to '', which
    // would look like an intentional clear.
    doc =
      typeof durable.readIdentityDocRaw === 'function'
        ? await durable.readIdentityDocRaw()
        : await durable.readIdentityDoc();
  } catch {
    doc = null;
  }
  if (!doc) return { snapshot: local, source: 'local' };

  const cloudUpdatedAtMs = typeof doc.updatedAtMs === 'number' ? doc.updatedAtMs : 0;
  const cloudWins = cloudUpdatedAtMs > local.updatedAtMs;
  if (!cloudWins) return { snapshot: local, source: 'local' };

  const cloudFacts = extractCloudFacts(doc);
  // userFacts: present (even empty) wins verbatim; absent falls back
  // to the local facts — same M79 rule as the text fields.
  const merged: Snapshot = {
    assistantName:
      typeof doc.assistantName === 'string' ? cleanName(doc.assistantName) : local.assistantName,
    personality: isPersonality(doc.personality) ? doc.personality : local.personality,
    memoryText: pickText(doc.memoryText, local.memoryText),
    characterText: pickText(doc.characterText, local.characterText),
    identityText: pickText(doc.identityText, local.identityText),
    updatedAtMs: cloudUpdatedAtMs,
    facts: Array.isArray((doc as IdentityDocShape).userFacts) ? cloudFacts : local.facts,
  };
  // Mirror the cloud win locally (best-effort; a failure here changes
  // nothing — the next load re-reads the cloud doc).
  await fs.mkdir(DATA_DIR, { recursive: true }).catch(() => {});
  // ERR-L4: log the mirror failure — a silent loss here used to
  // leave the local copy stale with no trace (the cloud copy is fine).
  await fs.writeFile(personaFileFor(ownerKey), JSON.stringify(merged, null, 2), 'utf-8').catch((e: unknown) => { console.error('[persona] Failed to mirror cloud persona locally:', e instanceof Error ? e.message : String(e)); });
  return { snapshot: merged, source: 'cloud' };
}

/** Load the effective persona snapshot. Never throws. */
export async function loadPersona(ownerKey = 'legacy'): Promise<Snapshot> {
  try {
    return (await loadPersonaWithSource(ownerKey)).snapshot;
  } catch {
    return defaultSnapshot();
  }
}

// ---------------------------------------------------------------------------
// Saving
// ---------------------------------------------------------------------------

export interface PersonaPatch {
  assistantName?: string;
  personality?: Personality;
  memoryText?: string;
  characterText?: string;
  identityText?: string;
}

/** Save a persona patch: merged over the current snapshot, written to
 * the caller's persona file (data/persona.json for the legacy owner,
 * data/persona-<pairing>.json otherwise) and — for the legacy owner
 * only, when cloud is enabled — merge-written to the Firestore
 * identity doc. Only the scalar identity fields are written to
 * the cloud doc (merge-write leaves the cloud `userFacts` array untouched;
 * facts are owned by data/memory.md locally and by the app/W2 sync paths
 * in the cloud). A cloud failure never fails the save: the local file is
 * the source of truth for the returned snapshot. Throws only when the
 * local write itself fails. */
export async function savePersona(patch: PersonaPatch, ownerKey = 'legacy'): Promise<Snapshot> {
  const current = await loadPersona(ownerKey);
  const merged: Snapshot = {
    assistantName: patch.assistantName !== undefined ? cleanName(patch.assistantName) : current.assistantName,
    personality: patch.personality !== undefined ? patch.personality : current.personality,
    memoryText: patch.memoryText !== undefined ? patch.memoryText.trim().slice(0, MAX_TEXT_CHARS) : current.memoryText,
    characterText: patch.characterText !== undefined ? patch.characterText.trim().slice(0, MAX_TEXT_CHARS) : current.characterText,
    identityText: patch.identityText !== undefined ? patch.identityText.trim().slice(0, MAX_TEXT_CHARS) : current.identityText,
    updatedAtMs: Date.now(),
    facts: current.facts || [],
  };
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(personaFileFor(ownerKey), JSON.stringify(merged, null, 2), 'utf-8');

  // Cloud mirror — legacy owner only, best-effort, never throws.
  if (ownerKey && ownerKey !== 'legacy') return merged;
  try {
    const durable = await loadDurableMemory();
    if (durable && typeof durable.writeIdentityDoc === 'function') {
      await durable.writeIdentityDoc({
        assistantName: merged.assistantName,
        personality: merged.personality,
        identityText: merged.identityText,
        characterText: merged.characterText,
        memoryText: merged.memoryText,
        updatedAtMs: merged.updatedAtMs,
        schemaVersion: 1,
      });
    }
  } catch {
    // Local save already succeeded; the cloud mirror retries on next load.
  }
  return merged;
}
