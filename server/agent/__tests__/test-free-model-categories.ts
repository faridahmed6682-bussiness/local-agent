/**
 * Free-model categories (2026-12-09, local).
 * Pins the owner's category division: every listed model is in exactly
 * one free category, the blocklist never overlaps the free list,
 * Antigravity's model is Hydrogen, and Decision 1 is the decisions
 * category. Repo style: standalone `npx tsx
 * server/agent/__tests__/test-free-model-categories.ts`, node:assert.
 * Run from the repo root.
 */
import assert from 'node:assert';
import {
  FREE_MODEL_CATEGORIES,
  NOT_FREE_MODELS,
  categoryOf,
  isFreeModel,
  isNotFreeModel,
  textModelIds,
} from '../freeModelCategories.ts';
import { CONFIGURED_FREE_MODELS } from '../modelChain.ts';

let checks = 0;
function ok(cond: boolean, name: string): void {
  checks += 1;
  assert.ok(cond, name);
  console.log(`ok - ${name}`);
}

// Every category is non-empty.
for (const cat of Object.keys(FREE_MODEL_CATEGORIES) as Array<keyof typeof FREE_MODEL_CATEGORIES>) {
  ok(FREE_MODEL_CATEGORIES[cat].length > 0, `category ${cat} is non-empty`);
}

// Each model sits in exactly one free category (label and id both).
const seen = new Map<string, string>();
for (const cat of Object.keys(FREE_MODEL_CATEGORIES) as Array<keyof typeof FREE_MODEL_CATEGORIES>) {
  for (const entry of FREE_MODEL_CATEGORIES[cat]) {
    const key = entry.label.toLowerCase();
    ok(!seen.has(key), `${entry.label} is in exactly one category`);
    seen.set(key, cat);
    if (entry.id !== undefined) {
      const idKey = `id:${entry.id.toLowerCase()}`;
      ok(!seen.has(idKey), `${entry.id} is in exactly one category`);
      seen.set(idKey, cat);
    }
  }
}

// Spot checks for the categories the build relies on.
ok(categoryOf('gemini-4-hydrogen') === 'text', 'Hydrogen is a text model');
ok(categoryOf('Gemini 4 Hydrogen') === 'text', 'Hydrogen label resolves too');
ok(categoryOf('gemini-3.5-flash-lite') === 'text', 'Flash-Lite is a text model');
ok(categoryOf('Antigravity') === 'agent', 'Antigravity is the agent category');
ok(categoryOf('gemini-decision-1') === 'decisions', 'Decision 1 is the decisions category');
ok(categoryOf('gemini-3.8-flash-tts') === 'multimodal', 'TTS is multimodal');
ok(categoryOf('gemini-embedding-001') === 'other', 'Embedding 1 is other');
ok(categoryOf('Search grounding') === 'tools', 'Search grounding is a tool');
ok(categoryOf('gemini-4-neon') === null, 'Neon is in no free category');

// Blocklist never overlaps the free list.
for (const blocked of NOT_FREE_MODELS) {
  ok(!isFreeModel(blocked), `${blocked} is not a free model`);
  ok(isNotFreeModel(blocked), `${blocked} is on the blocklist`);
}
ok(isNotFreeModel('Gemini 4 Carbon'), 'Carbon is blocked');
ok(!isNotFreeModel('gemini-4-hydrogen'), 'Hydrogen is not blocked');
// Blocklist must catch the hyphenated API-id form too — that is the
// form code passes, not the display label.
for (const id of ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon', 'nano-banana', 'gemini-3.1-pro', 'gemini-2-flash']) {
  ok(isNotFreeModel(id), `${id} is blocked in id form`);
}

// Text ids for the coding fallback are real code ids: a subset of the
// seeded catalog in modelChain.ts (not a hand-maintained second list).
const ids = textModelIds();
const seeded = new Set(CONFIGURED_FREE_MODELS.map((m) => m.id));
for (const id of ids) {
  ok(seeded.has(id), `${id} is in CONFIGURED_FREE_MODELS`);
}
ok(ids.includes('gemini-4-hydrogen'), 'text ids include Hydrogen');
ok(ids.includes('gemini-3.8-flash'), 'text ids include 3.8 Flash');
ok(ids.includes('gemini-2.5-flash-lite'), 'text ids include 2.5 Flash Lite');
ok(ids.length >= 6, 'text ids cover the Flash family');

console.log(`\n${checks} checks passed — test-free-model-categories`);
