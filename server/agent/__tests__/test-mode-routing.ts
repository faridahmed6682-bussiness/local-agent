// Mode-driven routing (2026-12-02, user: "মোড দিয়ে চালাও" — drive it by
// mode). The client sends the chat mode with every turn (App.tsx passes
// activeMode to chatWithAI; the server parses it into
// OrchestratedChatRequest.mode), but routing ignored it and classified
// purely on the message text — so a pasted email fooled the classifier
// into a Hydrogen turn. modeTurnTask now decides the task:
// - 'general': 'chat' (cheap chain), EXCEPT a genuine build/coding
//   request escalates to 'coding'. A 'why' question in General mode is
//   'chat' too — the mode is the budget.
// - 'coding': 'coding' always, even a casual question.
// - 'search' / 'image': 'chat' always (image generation is a tool;
//   describeImage keeps the planning chain for build turns and uses
//   the cheap browser vision chain for casual image Q&A — A20 M16).
// - unknown / missing mode: text classification as before.
// The mode-derived task feeds BOTH the Gemini branch (orderGeminiChain)
// and the OpenRouter/Groq branch (routeTurnModel taskOverride), and the
// "Connected …" step reads chain[0], so it shows the model that will
// actually answer. An explicit user model pick still beats mode routing
// (orderGeminiChain explicitPrimary); FREE_LLM_API_ROUTING=off preserves
// the old behaviour.
//
// Run: npx tsx server/agent/__tests__/test-mode-routing.ts (exit 0 = pass)
import assert from 'node:assert';

process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';

const { modeTurnTask, routeTurnModel, cheapChain, planningChain } = await import('../llmClient.ts');
const { orderGeminiChain } = await import('../apiOrchestrator.ts');

// Live chain as the real catalog gives it: quality-ordered, Hydrogen
// first (scoreModel gives it 90 for chat — still the highest).
const LIVE_CHAT = [
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
];
const CHEAP_GEMINI = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];
const NONE = new Set<string>();

const EXACT_LIVE =
  'app. To start, add a response_format with strict: true to your next request. → See models that support it openrouter.ai·Discord·X·Docs 169 Madison Avenue, New York, NY 10016 Manage preferences|Unsubscribe বাংলায় বলো';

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

function geminiChainFor(task: 'coding' | 'planning' | 'chat', primary: string | null = 'gemini-4-hydrogen', explicitPrimary = false, routingOff = false): string[] {
  return orderGeminiChain({
    turnTask: task, primary, explicitPrimary,
    live: LIVE_CHAT, cheapGemini: CHEAP_GEMINI, failed: NONE, routingOff,
  });
}

// --- 1. modeTurnTask mapping ----------------------------------------------
check('general + exact translation email -> chat', () => {
  assert.strictEqual(modeTurnTask('general', EXACT_LIVE), 'chat');
});
check('general + genuine build request -> coding (escalation)', () => {
  assert.strictEqual(modeTurnTask('general', 'build a tea shop landing page'), 'coding');
  assert.strictEqual(modeTurnTask('general', 'edit this file'), 'coding');
});
check('general + why question -> chat (mode is the budget)', () => {
  assert.strictEqual(modeTurnTask('general', 'why is the sky blue?'), 'chat');
});
check('general + plain question -> chat', () => {
  assert.strictEqual(modeTurnTask('general', 'What is 2+2?'), 'chat');
});
check('coding mode + casual question -> coding', () => {
  assert.strictEqual(modeTurnTask('coding', 'What is 2+2?'), 'coding');
});
check('coding mode + translation request -> coding (mode wins)', () => {
  assert.strictEqual(modeTurnTask('coding', 'বাংলায় বলো'), 'coding');
  assert.strictEqual(modeTurnTask('coding', EXACT_LIVE), 'coding');
});
check('search mode -> chat even for a build request', () => {
  assert.strictEqual(modeTurnTask('search', 'what is the weather today'), 'chat');
  assert.strictEqual(modeTurnTask('search', 'build a website'), 'chat');
});
check('image mode -> chat', () => {
  assert.strictEqual(modeTurnTask('image', 'a cat sitting on a roof'), 'chat');
});
check('repo mode -> coding always (even for short question)', () => {
  assert.strictEqual(modeTurnTask('repo', 'explain package.json'), 'coding');
  assert.strictEqual(modeTurnTask('repo', 'fix broken build'), 'coding');
});
check('unknown mode falls back to text classification', () => {
  assert.strictEqual(modeTurnTask('bogus', 'build a website'), 'coding');
  assert.strictEqual(modeTurnTask('bogus', 'hello'), 'chat');
});
check('missing mode falls back to text classification', () => {
  assert.strictEqual(modeTurnTask(undefined, 'build a website'), 'coding');
  assert.strictEqual(modeTurnTask(undefined, 'hello'), 'chat');
});

// --- 2. orderGeminiChain with the mode-derived task (Gemini branch) ------
check('general + translation email -> cheap first, Hydrogen last', () => {
  const chain = geminiChainFor(modeTurnTask('general', EXACT_LIVE));
  assert.strictEqual(chain[0], 'gemini-3.5-flash-lite');
  assert.strictEqual(chain.at(-1), 'gemini-4-hydrogen');
});
// A20 H5 (coordinator decision, 2026-12-02): the tool loop starts
// CHEAP on Gemini exactly as on OpenRouter/Groq — a build request is
// still 'coding' (modeTurnTask above), but its Gemini chain is now
// cheap-first with Hydrogen last. Hydrogen stays for the planning
// invoker, debugging, review passes, and the parallel coders.
check('general + build request -> cheap first, Hydrogen last (A20 H5)', () => {
  const chain = geminiChainFor(modeTurnTask('general', 'build a tea shop landing page'));
  assert.strictEqual(chain[0], 'gemini-3.5-flash-lite');
  assert.strictEqual(chain.at(-1), 'gemini-4-hydrogen');
});
check('coding mode + casual question -> cheap first, Hydrogen last (A20 H5)', () => {
  const chain = geminiChainFor(modeTurnTask('coding', 'What is 2+2?'));
  assert.strictEqual(chain[0], 'gemini-3.5-flash-lite');
  assert.strictEqual(chain.at(-1), 'gemini-4-hydrogen');
});
check('search mode -> cheap first', () => {
  const chain = geminiChainFor(modeTurnTask('search', 'what is the weather today'));
  assert.strictEqual(chain[0], 'gemini-3.5-flash-lite');
});
check('explicit pick beats mode routing (general + translation + explicit Hydrogen)', () => {
  const chain = geminiChainFor(modeTurnTask('general', EXACT_LIVE), 'gemini-4-hydrogen', true);
  assert.strictEqual(chain[0], 'gemini-4-hydrogen');
});
check('routing-off preserves old behaviour (general + translation -> primary first)', () => {
  const chain = geminiChainFor(modeTurnTask('general', EXACT_LIVE), 'gemini-4-hydrogen', false, true);
  assert.strictEqual(chain[0], 'gemini-4-hydrogen');
});

// --- 3. routeTurnModel with the mode task (OpenRouter/Groq branch) -------
check('routeTurnModel override chat -> cheap head, not Hydrogen', () => {
  const first = routeTurnModel('anything at all', 'gemini-4-hydrogen', 'chat');
  assert.strictEqual(first, cheapChain()[0]);
  assert.notStrictEqual(first, 'gemini-4-hydrogen');
});
check('routeTurnModel override planning -> planning head', () => {
  const first = routeTurnModel('anything at all', 'gemini-4-hydrogen', 'planning');
  assert.strictEqual(first, planningChain()[0]);
});
check('routeTurnModel override coding -> cheap head (tool loop is cheap on this branch)', () => {
  const first = routeTurnModel('build a website', 'gemini-4-hydrogen', 'coding');
  assert.strictEqual(first, cheapChain()[0]);
});
check('routeTurnModel without override behaves as before', () => {
  assert.strictEqual(routeTurnModel('why is the sky blue?', 'gemini-4-hydrogen'), planningChain()[0]);
  assert.strictEqual(routeTurnModel('hello', 'gemini-4-hydrogen'), cheapChain()[0]);
});
check('routeTurnModel routing-off returns the configured default', () => {
  process.env.FREE_LLM_API_ROUTING = 'off';
  try {
    assert.strictEqual(routeTurnModel('hello', 'gemini-4-hydrogen', 'chat'), 'gemini-4-hydrogen');
  } finally {
    delete process.env.FREE_LLM_API_ROUTING;
  }
});

if (failures.length) {
  console.error(`FAIL (${String(failures.length)}/${String(checks)}):\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
console.log(`PASS: test-mode-routing ${String(checks)}/${String(checks)}`);
