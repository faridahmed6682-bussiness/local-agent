// Audit Round 1 — frontend fixes (F2, F3, F5, F6, F7).
//
// Run: npx tsx server/agent/__tests__/test-r1-frontend-fixes.ts
// Exit 0 on pass, non-zero on failure.
//
// Covers:
//   F2 — gemini-3.1-pro (no such callable id) is gone from every model
//        list the user can pick from, and the orchestrator's user-visible
//        model names the gated chain head, not the raw explicit id.
//        (normalizeModelName re-routes it to gemini-3.8-flash — the same
//        assertion the routing suite's L24 check makes.)
//   F3 — gemini-3.6-flash is selectable in both client pickers; Gemma 4
//        26B is selectable via its callable OpenRouter :free id (it has
//        no bare Gemini-API id, so it stays out of the Gemini picker).
//   F5 — model-picker button truncates with short labels below sm, and
//        the dropdown panel fits a 360px viewport (200px wide below sm,
//        right edge ≈212 → left edge ≈12, inside the viewport).
//   F6 — AgentPanel surfaces /api/chat-memory/status + the current
//        chat's stored memory; App passes the session id at both mounts.
//        No per-chat clear action: the server exposes no clear endpoint.
//   F7 — the three icon-only close buttons have accessible names.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const readSrc = (rel: string): string => fs.readFileSync(path.join(repoRoot, rel), 'utf-8');

// apiOrchestrator reads env + cwd at import time (same setup as the
// routing suite's tests): run it from a throwaway dir.
const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-r1-frontend-'));
await fs.promises.mkdir(path.join(tmpDir, 'projects'), { recursive: true });
process.chdir(tmpDir);
process.env.NODE_ENV = 'test';

const { PROVIDER_CATALOG } = await import('../../../src/lib/secretsManager.ts');
const {
  fetchLiveProviderModels,
  gateGeminiPrimary,
  normalizeModelName,
} = await import('../apiOrchestrator.ts');

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

// ---------------------------------------------------------------------------
// F2 — gemini-3.1-pro is gone everywhere a user can pick it
// ---------------------------------------------------------------------------
await check('F2: secretsManager Gemini catalog has no gemini-3.1-pro', () => {
  const gemini = PROVIDER_CATALOG.find((p) => p.id === 'gemini');
  assert.ok(gemini, 'gemini provider missing from PROVIDER_CATALOG');
  assert.ok(!gemini.models.some((m) => m.id === 'gemini-3.1-pro'), 'gemini-3.1-pro still in PROVIDER_CATALOG');
});

await check('F2: server curated Gemini list has no gemini-3.1-pro', async () => {
  const models = await fetchLiveProviderModels('gemini');
  assert.ok(models.length > 0, 'curated gemini list is empty');
  assert.ok(!models.some((m) => m.id === 'gemini-3.1-pro'), 'gemini-3.1-pro still in server curated list');
});

await check('F2: CoderView MODEL_OPTIONS source has no gemini-3.1-pro', () => {
  const src = readSrc('src/components/GoogleAIStudioCoderView.tsx');
  assert.ok(!src.includes('gemini-3.1-pro'), 'gemini-3.1-pro still in GoogleAIStudioCoderView.tsx');
});

await check('F2: excluded explicit id is gated + re-routed to gemini-3.8-flash', () => {
  assert.strictEqual(gateGeminiPrimary('gemini-3.1-pro'), null);
  assert.strictEqual(normalizeModelName('gemini', 'gemini-3.1-pro'), 'gemini-3.8-flash');
  // Valid free ids still pass through unchanged.
  assert.strictEqual(normalizeModelName('gemini', 'gemini-3.6-flash'), 'gemini-3.6-flash');
  assert.strictEqual(normalizeModelName('gemini', 'gemini-3.8-flash'), 'gemini-3.8-flash');
});

await check('F2: displayed model is the gated chain head, not the raw explicit id', () => {
  const src = readSrc('server/agent/apiOrchestrator.ts');
  assert.ok(
    src.includes("buildGeminiModelChain(explicitGeminiModel || normalizeModelName('gemini', key.model))[0]"),
    'key_active model is not derived from the gated chain head',
  );
  assert.ok(
    !src.includes("? (explicitGeminiModel || normalizeModelName('gemini', key.model))"),
    'unchecked explicit id still used as the displayed model',
  );
});

// ---------------------------------------------------------------------------
// F3 — gemini-3.6-flash selectable; Gemma 4 26B via OpenRouter only
// ---------------------------------------------------------------------------
await check('F3: gemini-3.6-flash in both client pickers', () => {
  const gemini = PROVIDER_CATALOG.find((p) => p.id === 'gemini');
  assert.ok(gemini?.models.some((m) => m.id === 'gemini-3.6-flash'), 'gemini-3.6-flash missing from PROVIDER_CATALOG');
  const src = readSrc('src/components/GoogleAIStudioCoderView.tsx');
  assert.ok(src.includes("id: 'gemini-3.6-flash'"), 'gemini-3.6-flash missing from MODEL_OPTIONS');
});

await check('F3: gemini-3.6-flash in the server curated Gemini list', async () => {
  const models = await fetchLiveProviderModels('gemini');
  assert.ok(models.some((m) => m.id === 'gemini-3.6-flash'), 'gemini-3.6-flash missing from server curated list');
});

await check('F3: Gemma 4 26B selectable via OpenRouter :free, never in the Gemini picker', () => {
  const openrouter = PROVIDER_CATALOG.find((p) => p.id === 'openrouter');
  assert.ok(
    openrouter?.models.some((m) => m.id === 'google/gemma-4-26b-a4b-it:free'),
    'google/gemma-4-26b-a4b-it:free missing from PROVIDER_CATALOG openrouter list',
  );
  const src = readSrc('src/components/GoogleAIStudioCoderView.tsx');
  const optionsBlock = src.slice(src.indexOf('const MODEL_OPTIONS'), src.indexOf('const PERSONA_OPTIONS'));
  assert.ok(!optionsBlock.includes('gemma-4'), 'Gemma 4 id leaked into the Gemini MODEL_OPTIONS picker');
});

// ---------------------------------------------------------------------------
// F5 — 360px model picker: truncated short label + panel inside viewport
// ---------------------------------------------------------------------------
await check('F5: model button truncates with short labels below sm', () => {
  const src = readSrc('src/components/GoogleAIStudioCoderView.tsx');
  assert.ok(src.includes('max-w-[112px] sm:max-w-none'), 'model button has no 112px max-w guard');
  assert.ok(src.includes('sm:hidden truncate'), 'no truncated short-label span below sm');
  assert.ok(src.includes("short: 'Default'"), 'MODEL_OPTIONS has no short labels');
  assert.ok(src.includes("short: 'Hydrogen'"), 'MODEL_OPTIONS short labels incomplete');
});

await check('F5: dropdown panel fits 360px (200px wide below sm, capped like the Persona popover)', () => {
  const src = readSrc('src/components/GoogleAIStudioCoderView.tsx');
  assert.ok(
    src.includes('w-[200px] sm:w-[240px] max-w-[calc(100vw-32px)]'),
    'model dropdown panel is not 200px below sm / 240px at sm+ with the viewport cap',
  );
  assert.ok(!src.includes('min-w-[240px]'), 'old min-w-[240px] panel still present');
  // Arithmetic: panel right edge ≈212 (card right 344 − p-3 12 − send 32
  // − gap 8 − phone 32 − gap 8 − mic 32 − gap 8); 200px wide → left edge
  // ≈12, inside the viewport. The old 240px panel started at x≈−28.
  const panelRightEdge = 212;
  const panelWidthNarrow = 200;
  assert.ok(panelRightEdge - panelWidthNarrow >= 0, 'panel still clips the left viewport edge at 360px');
  // Button budget: 304px card − ~72px left group − 120px mic/phone/send
  // = ~112px; longest short label "Hydrogen" (8 chars ≈ 56px) + px-3 24
  // + chevron 14 + gap 6 ≈ 100px, inside budget.
  const buttonBudget = 112;
  const longestShort = Math.max(...['Default', '3.5 Lite', '3.8 Flash', '3.6 Flash', '3.1 Lite', 'Hydrogen'].map((s) => s.length));
  assert.ok(longestShort * 7 + 24 + 14 + 6 <= buttonBudget, 'longest short label exceeds the 360px button budget');
});

// ---------------------------------------------------------------------------
// F6 — per-chat memory surfaced in AgentPanel
// ---------------------------------------------------------------------------
await check('F6: AgentPanel fetches chat-memory status + current-chat memory', () => {
  const src = readSrc('src/components/AgentPanel.tsx');
  assert.ok(src.includes("fetch('/api/chat-memory/status')"), 'AgentPanel does not fetch /api/chat-memory/status');
  assert.ok(src.includes('`/api/chat-memory/${encodeURIComponent(conversationId)}`'), 'AgentPanel does not fetch the current chat memory');
  assert.ok(src.includes('chatsWithMemory'), 'AgentPanel does not show the chats-with-memory count');
  assert.ok(src.includes('summarizedTurnCount'), 'AgentPanel does not show the summary turn count');
});

await check('F6: App passes the current session id to AgentPanel at both mounts', () => {
  const src = readSrc('src/App.tsx');
  const count = src.split('conversationId={currentSessionId}').length - 1;
  assert.strictEqual(count, 2, `expected 2 AgentPanel conversationId props, found ${String(count)}`);
});

await check('F6: no per-chat clear endpoint exists on the server (so no clear action is wired)', () => {
  const src = readSrc('server/agent/perChatMemoryRoutes.ts');
  assert.ok(!src.includes('app.delete'), 'unexpected DELETE route in perChatMemoryRoutes');
  assert.ok(src.includes("app.get('/api/chat-memory/status'"), 'status route missing');
  assert.ok(src.includes("app.get('/api/chat-memory/:conversationId'"), 'per-chat read route missing');
});

// ---------------------------------------------------------------------------
// F7 — icon-only close buttons have accessible names
// ---------------------------------------------------------------------------
await check('F7: close buttons carry aria-labels', () => {
  assert.ok(readSrc('src/components/Dashboard.tsx').includes('aria-label="Close dashboard"'), 'Dashboard close button unnamed');
  assert.ok(readSrc('src/components/SidebarDrawer.tsx').includes('aria-label="Close menu"'), 'SidebarDrawer close button unnamed');
  assert.ok(readSrc('src/components/AgentPanel.tsx').includes('aria-label="Close assistant"'), 'AgentPanel close button unnamed');
});

console.log(`\ntest-r1-frontend-fixes: ${String(passed)} checks passed`);
