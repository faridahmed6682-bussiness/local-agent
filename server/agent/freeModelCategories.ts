/**
 * Free-quota model categories (2026-12-09, local).
 *
 * Single source of truth for which models the local agent may use when
 * building a website, divided by category exactly as the owner divided
 * them from his Google AI Studio quota table (free tier, no billing).
 * The website build uses, in order:
 *   1. Antigravity (Gemini 4 Hydrogen) — the default coder. It builds
 *      in its remote sandbox and returns files; the coding part makes
 *      no site-side tool calls.
 *   2. When a key's Hydrogen limit ends (20 requests/day per key), the
 *      Antigravity coder falls back to the NEXT Gmail's API key
 *      (Gmail-interleaved rotation, 429 -> cooldown -> next key) and
 *      keeps building with Antigravity.
 *   3. When no Hydrogen key is usable at all, the build falls back to
 *      the chat coder, which calls tools with the free TEXT models
 *      (Flash family) to build the website.
 * Gemini Decision 1 handles the decision step (intent gate) at the
 * start of a turn; it does not write code.
 *
 * Entries carry `label` (the AI Studio display name) and, only where
 * the code already uses one, the API `id`. Labels without an `id`
 * are listed for the category division only — never invent an id for
 * them; verify the id against the live catalog before routing.
 * NOT_FREE is the blocklist: quota 0 on the free tier. Nothing in
 * the build may route to these.
 */
export type FreeModelCategory =
  | 'text'
  | 'agent'
  | 'multimodal'
  | 'live'
  | 'decisions'
  | 'other'
  | 'tools';

export interface FreeModelEntry {
  /** AI Studio display name, exactly as the owner listed it. */
  label: string;
  /** API model id, only when the code already uses one. */
  id?: string;
  /** Short note on what the category is for. */
  note?: string;
}

export const FREE_MODEL_CATEGORIES: Record<FreeModelCategory, FreeModelEntry[]> = {
  // Text-out: writing, code, chat. The coding fallback lives here
  // (Flash family, tool-calling chat coder).
  text: [
    { label: 'Gemini 4 Hydrogen', id: 'gemini-4-hydrogen' },
    { label: 'Gemini 3.8 Flash', id: 'gemini-3.8-flash' },
    { label: 'Gemini 3.6 Flash', id: 'gemini-3.6-flash' },
    { label: 'Gemini 3.5 Flash Lite', id: 'gemini-3.5-flash-lite' },
    { label: 'Gemini 3.1 Flash Lite', id: 'gemini-3.1-flash-lite' },
    { label: 'Gemini 3 Flash', note: 'From the owner AI Studio table; label-only — id unverified and not in the seeded catalog.' },
    { label: 'Gemini 2.5 Flash Lite', id: 'gemini-2.5-flash-lite' },
  ],
  // Agent: the remote Antigravity agent (model pinned to Hydrogen).
  agent: [
    { label: 'Antigravity', id: 'antigravity-preview-09-2026', note: 'Agent id; model is gemini-4-hydrogen.' },
  ],
  // Multi-modal generative: text-to-speech and music.
  multimodal: [
    { label: 'Gemini 3.8 Flash TTS', id: 'gemini-3.8-flash-tts' },
    { label: 'Gemini 3.8 Flash Lite TTS' },
    { label: 'Gemini 3.1 Flash TTS' },
    { label: 'Gemini 2.5 Flash TTS' },
    { label: 'Lyria Realtime' },
  ],
  // Live API: real-time voice conversation / translation / transcription.
  live: [
    { label: 'Gemini 4 Live' },
    { label: 'Gemini 4 Live Translate' },
    { label: 'Gemini 3.8 Live', id: 'gemini-3.8-live' },
    { label: 'Gemini 3.8 Live Extended Thinking', id: 'gemini-3.8-live-extended-thinking' },
    { label: 'Gemini 3.5 Live Translate' },
    { label: 'Gemini 3.5 Transcribe Live' },
    { label: 'Gemini 3 Flash Live' },
    { label: 'Gemini 2.5 Flash Native Audio Dialog' },
    { label: 'Gemini 3.5 Transcribe' },
  ],
  // Decisions API: choosing/deciding between options (intent gate).
  decisions: [
    { label: 'Gemini Decision 1', id: 'gemini-decision-1' },
  ],
  // Other free models: open models, embeddings, robotics.
  other: [
    { label: 'Gemma 4 26B' },
    { label: 'Gemma 4 31B' },
    { label: 'Gemini Embedding 1', id: 'gemini-embedding-001' },
    { label: 'Gemini Embedding 2', id: 'gemini-embedding-2' },
    { label: 'Gemini Robotics ER 2 Preview' },
  ],
  // Tools (not models): search grounding for current information.
  tools: [
    { label: 'Search grounding' },
  ],
};

/** Blocklist: quota 0 on the free tier. Never route a build to these. */
export const NOT_FREE_MODELS: string[] = [
  'Gemini 4 Neon',
  'Gemini 4 Carbon',
  'Gemini 4 Argon',
  'Nano Banana',
  'Lyria 3 Pro',
  'Genie 4',
  'Gemini 3.1 Pro',
  'Gemini 2 Flash',
  'Computer Use Preview',
  'Deep Research Pro Preview',
];

function norm(s: string): string {
  // Hyphens become spaces so API ids ('gemini-4-neon') match the
  // display labels ('Gemini 4 Neon') on the blocklist and in categories.
  return s.trim().toLowerCase().replace(/-/g, ' ');
}

/** The category a model (id or label) belongs to, or null when unknown. */
export function categoryOf(model: string): FreeModelCategory | null {
  const n = norm(model);
  for (const cat of Object.keys(FREE_MODEL_CATEGORIES) as FreeModelCategory[]) {
    if (FREE_MODEL_CATEGORIES[cat].some((e) => norm(e.label) === n || (e.id !== undefined && norm(e.id) === n))) {
      return cat;
    }
  }
  return null;
}

/** True when the model is in a free category. */
export function isFreeModel(model: string): boolean {
  return categoryOf(model) !== null;
}

/** True when the model is on the not-free blocklist. */
export function isNotFreeModel(model: string): boolean {
  const n = norm(model);
  return NOT_FREE_MODELS.some((m) => norm(m) === n || n.startsWith(norm(m) + ' '));
}

/** API ids of the free TEXT models (writing, code, chat) — the
 * tool-calling coding fallback. Only ids the code already uses. */
export function textModelIds(): string[] {
  return FREE_MODEL_CATEGORIES.text
    .map((e) => e.id)
    .filter((id): id is string => id !== undefined);
}
