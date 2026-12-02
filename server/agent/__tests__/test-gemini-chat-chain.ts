// Gemini-branch chat routing fix (2026-12-02): a casual General-chat
// question ("বাংলায় বলো" — translate an OpenRouter email into Bengali)
// was answered by gemini-4-hydrogen, burning Hydrogen quota. Root cause:
// buildEnvGeminiKeys stores gemini-4-hydrogen as every Gemini key's
// model, and the Gemini branch prepended that primary on top of a
// quality-ordered live chain in which Hydrogen also scores first for
// 'chat' (scoreModel: chat 90). The OpenRouter/Groq branch already used
// routeTurnModel (cheap chain first for non-reasoning turns); the Gemini
// branch never did. Now, for turnTask === 'chat' with no explicit user
// pick and routing on, the chain starts with the cheap Gemini models
// (Flash-Lite first) and Hydrogen sits LAST as a fallback. A20 H5
// extends cheap-first to 'coding' turns too (coordinator decision
// 2026-12-02): the tool loop starts cheap on Gemini exactly as on
// OpenRouter/Groq; Hydrogen stays for the planning invoker, debugging,
// review passes, and the parallel coders. Planning turns keep Hydrogen
// first, unchanged; an explicit user pick is always honored;
// FREE_LLM_API_ROUTING=off preserves the old behaviour (primary first).
//
// orderGeminiChain is the exported pure ordering function; the tests
// drive it directly with deterministic fixtures (live chain as the real
// catalog would give it: Hydrogen first, quality-ordered).
//
// Run: npx tsx server/agent/__tests__/test-gemini-chat-chain.ts (exit 0 = pass)
import assert from 'node:assert';

process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';

const { orderGeminiChain, orchestratorTurnTask, gateGeminiPrimary } = await import('../apiOrchestrator.ts');

// Live chain as the real catalog gives it for a chat turn: quality-ordered,
// Hydrogen first (scoreModel gives it 90 for chat — still the highest).
const LIVE_CHAT = [
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
];
const CHEAP_GEMINI = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];
const NONE = new Set<string>();

const failures: string[] = [];
let checks = 0;
function check(name: string, fn: () => void): void {
  checks += 1;
  try {
    fn();
  } catch (e) {
    failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

// 1. The live case: chat turn, stored Hydrogen primary, no explicit pick.
//    The chain must start with Flash-Lite, NOT Hydrogen; Hydrogen last.
check('chat turn starts with Flash-Lite, Hydrogen last', () => {
  const chain = orderGeminiChain({
    turnTask: 'chat', primary: 'gemini-4-hydrogen', explicitPrimary: false,
    live: LIVE_CHAT, cheapGemini: CHEAP_GEMINI, failed: NONE, routingOff: false,
  });
  assert.strictEqual(chain[0], 'gemini-3.5-flash-lite');
  assert.strictEqual(chain[1], 'gemini-3.1-flash-lite');
  assert.strictEqual(chain[2], 'gemini-3.8-flash');
  assert.strictEqual(chain.at(-1), 'gemini-4-hydrogen');
  assert.strictEqual(chain.filter((m) => m === 'gemini-4-hydrogen').length, 1);
});

// 2. Cold boot (empty catalog: no live chain, no verified cheap chain) —
//    the hardcoded fallback order is still cheap-first, Hydrogen last.
check('chat turn cold boot is still cheap-first, Hydrogen last', () => {
  const chain = orderGeminiChain({
    turnTask: 'chat', primary: 'gemini-4-hydrogen', explicitPrimary: false,
    live: [], cheapGemini: [], failed: NONE, routingOff: false,
  });
  assert.deepStrictEqual(chain, [
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-3.8-flash',
    'gemini-3.6-flash',
    'gemini-4-hydrogen',
  ]);
});

// 3. Coding turn: cheap first now (A20 H5, coordinator decision
// 2026-12-02 — the tool loop starts cheap on Gemini exactly as on
// OpenRouter/Groq; Hydrogen stays for the planning invoker, debugging,
// review passes, and the parallel coders). Planning keeps Hydrogen
// first; an explicit pick / routing-off still honours the primary.
check('coding turn starts cheap, Hydrogen last (A20 H5)', () => {
  const chain = orderGeminiChain({
    turnTask: 'coding', primary: 'gemini-4-hydrogen', explicitPrimary: false,
    live: LIVE_CHAT, cheapGemini: CHEAP_GEMINI, failed: NONE, routingOff: false,
  });
  assert.strictEqual(chain[0], 'gemini-3.5-flash-lite');
  assert.strictEqual(chain[1], 'gemini-3.1-flash-lite');
  assert.strictEqual(chain.at(-1), 'gemini-4-hydrogen');
  assert.strictEqual(chain.filter((m) => m === 'gemini-4-hydrogen').length, 1);
});

// 4. Planning turn: Hydrogen first, unchanged.
check('planning turn still starts with Hydrogen', () => {
  const chain = orderGeminiChain({
    turnTask: 'planning', primary: 'gemini-4-hydrogen', explicitPrimary: false,
    live: LIVE_CHAT, cheapGemini: CHEAP_GEMINI, failed: NONE, routingOff: false,
  });
  assert.strictEqual(chain[0], 'gemini-4-hydrogen');
});

// 5. Explicit user pick is honored for a chat turn — even Hydrogen.
check('chat turn with explicit Hydrogen pick is honored', () => {
  const chain = orderGeminiChain({
    turnTask: 'chat', primary: 'gemini-4-hydrogen', explicitPrimary: true,
    live: LIVE_CHAT, cheapGemini: CHEAP_GEMINI, failed: NONE, routingOff: false,
  });
  assert.strictEqual(chain[0], 'gemini-4-hydrogen');
});

// 6. Explicit user pick of a cheap model is honored for a chat turn.
check('chat turn with explicit 3.8-flash pick is honored', () => {
  const chain = orderGeminiChain({
    turnTask: 'chat', primary: 'gemini-3.8-flash', explicitPrimary: true,
    live: LIVE_CHAT, cheapGemini: CHEAP_GEMINI, failed: NONE, routingOff: false,
  });
  assert.strictEqual(chain[0], 'gemini-3.8-flash');
});

// 7. FREE_LLM_API_ROUTING=off preserves the old behaviour: the stored
//    primary (Hydrogen) stays first even for a chat turn.
check('routing-off preserves old default for a chat turn', () => {
  const chain = orderGeminiChain({
    turnTask: 'chat', primary: 'gemini-4-hydrogen', explicitPrimary: false,
    live: LIVE_CHAT, cheapGemini: CHEAP_GEMINI, failed: NONE, routingOff: true,
  });
  assert.strictEqual(chain[0], 'gemini-4-hydrogen');
});

// 8. Failed cheap models drop out; the next cheap model answers, and
//    Hydrogen stays last.
check('chat turn skips failed cheap models, Hydrogen still last', () => {
  const chain = orderGeminiChain({
    turnTask: 'chat', primary: 'gemini-4-hydrogen', explicitPrimary: false,
    live: LIVE_CHAT, cheapGemini: CHEAP_GEMINI,
    failed: new Set(['gemini-3.5-flash-lite']), routingOff: false,
  });
  assert.strictEqual(chain[0], 'gemini-3.1-flash-lite');
  assert.strictEqual(chain.at(-1), 'gemini-4-hydrogen');
  assert.ok(!chain.includes('gemini-3.5-flash-lite'));
});

// 9. A stored paid/retired primary is gated out (gateGeminiPrimary) and
//    the chat chain is still cheap-first — the gate and the ordering
//    compose.
check('chat turn with gated-out paid primary is still cheap-first', () => {
  const gated = gateGeminiPrimary('gemini-4-argon');
  assert.strictEqual(gated, null);
  const chain = orderGeminiChain({
    turnTask: 'chat', primary: gated, explicitPrimary: false,
    live: LIVE_CHAT, cheapGemini: CHEAP_GEMINI, failed: NONE, routingOff: false,
  });
  assert.strictEqual(chain[0], 'gemini-3.5-flash-lite');
  assert.strictEqual(chain.at(-1), 'gemini-4-hydrogen');
});

// 10. Only one cheap model verified live: it leads, then the live rest,
//     Hydrogen last — no duplicates.
check('chat turn with one verified cheap model leads with it', () => {
  const chain = orderGeminiChain({
    turnTask: 'chat', primary: 'gemini-4-hydrogen', explicitPrimary: false,
    live: LIVE_CHAT, cheapGemini: ['gemini-3.5-flash-lite'], failed: NONE, routingOff: false,
  });
  assert.strictEqual(chain[0], 'gemini-3.5-flash-lite');
  assert.strictEqual(chain[1], 'gemini-3.8-flash');
  assert.strictEqual(chain.at(-1), 'gemini-4-hydrogen');
  assert.strictEqual(new Set(chain).size, chain.length);
});

// 11. No primary at all (fallback Studio engine, no explicit pick):
//     chat turn is still cheap-first.
check('chat turn with no primary is still cheap-first', () => {
  const chain = orderGeminiChain({
    turnTask: 'chat', primary: null, explicitPrimary: false,
    live: LIVE_CHAT, cheapGemini: CHEAP_GEMINI, failed: NONE, routingOff: false,
  });
  assert.strictEqual(chain[0], 'gemini-3.5-flash-lite');
  assert.strictEqual(chain.at(-1), 'gemini-4-hydrogen');
});

// 12. The live trigger: the user's exact words classify as 'chat'.
check('orchestratorTurnTask: "বাংলায় বলো" is chat', () => {
  assert.strictEqual(orchestratorTurnTask('বাংলায় বলো'), 'chat');
});

// 13. A plain question classifies as 'chat'.
check('orchestratorTurnTask: plain question is chat', () => {
  assert.strictEqual(orchestratorTurnTask('What is 2+2?'), 'chat');
});

// 14. A build prompt classifies as 'coding' (so its Gemini chain is
// cheap-first with Hydrogen last, per A20 H5).
check('orchestratorTurnTask: build prompt is coding', () => {
  assert.strictEqual(
    orchestratorTurnTask('Build a small complete landing page for a tea shop in Rangpur'),
    'coding',
  );
});

// 15. FIXED (2026-12-02, classify-word-boundaries): classifyTask used
//     to match coding keywords as bare substrings, so a translation
//     request whose pasted email contained "credit" (→ "edit"),
//     "updated" (→ "update"), "changes" (→ "change") or "added" (→
//     "add") classified as 'coding' — and a coding turn still starts
//     with Hydrogen. The matcher now requires whole words (\b...\b),
//     so these wordings are 'chat' and route to the cheap chain.
//     test-classify-word-boundaries.ts pins both sides + edge cases.
check('FIXED: email-translation prompt with "credit" classifies as chat', () => {
  assert.strictEqual(
    orchestratorTurnTask('Translate this into Bengali: You have received $10 in credits on your OpenRouter account. বাংলায় বলো'),
    'chat',
  );
  assert.strictEqual(
    orchestratorTurnTask('Translate this email into Bengali: We have updated our terms of service. বাংলায় বলো'),
    'chat',
  );
  assert.strictEqual(
    orchestratorTurnTask('Translate into Bengali: We made changes to our pricing. বাংলায় বলো'),
    'chat',
  );
  assert.strictEqual(
    orchestratorTurnTask('Translate into Bengali: We added new features to your account. বাংলায় বলো'),
    'chat',
  );
});

if (failures.length) {
  console.error(`FAIL (${String(failures.length)}/${String(checks)}):\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
console.log(`PASS: test-gemini-chat-chain ${String(checks)}/${String(checks)}`);
