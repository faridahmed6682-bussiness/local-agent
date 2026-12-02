// classifyTask whole-word matching (2026-12-02, classify-word-boundaries):
// the coding-keyword regex matched BARE SUBSTRINGS, so ordinary prose
// false-positived as 'coding' — "credit" contains "edit", "updated"
// contains "update", "changes" contains "change", "added" contains
// "add", "capital" contains "api", "important" contains "import".
// The user's live case was a Bengali translation request pasting an
// OpenRouter email ("You have received $10 in credits ... বাংলায় বলো")
// classifying as 'coding', so the turn started with Hydrogen instead of
// the cheap chain. Every coding alternative is now wrapped in \b...\b
// (web site / web app also accept a hyphen). The routing itself is
// unchanged: coding/planning still start with Hydrogen (standing design);
// only the MATCHING is tighter.
//
// Run: npx tsx server/agent/__tests__/test-classify-word-boundaries.ts (exit 0 = pass)
import assert from 'node:assert';

process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';

const { classifyTask, routeTurnModel, cheapChain } = await import('../llmClient.ts');
const { orchestratorTurnTask } = await import('../apiOrchestrator.ts');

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

// --- 1. The user's live case + realistic email wordings -> 'chat' -------
const EMAIL_CHAT: Array<[string, string]> = [
  ['user live case: credits', 'Translate this into Bengali: You have received $10 in credits on your OpenRouter account. বাংলায় বলো'],
  ['updated terms', 'Translate this email into Bengali: We have updated our terms of service. বাংলায় বলো'],
  ['changes to pricing', 'Translate into Bengali: We made changes to our pricing. বাংলায় বলো'],
  ['added features', 'Translate into Bengali: We added new features to your account. বাংলায় বলো'],
  ['credit card', 'Translate into Bengali: Use your credit card to upgrade. বাংলায় বলো'],
  ['editor + added', 'Please translate this: The editor added a new section to the newsletter.'],
  ['addition', 'Translate this: The addition is free for all members.'],
];
for (const [name, prompt] of EMAIL_CHAT) {
  check(`email/translation wording is chat: ${name}`, () => {
    assert.strictEqual(classifyTask(prompt), 'chat');
    assert.strictEqual(orchestratorTurnTask(prompt), 'chat');
  });
}

// --- 2. Substring edge cases that used to false-positive -> 'chat' ------
const SUBSTRING_CHAT: Array<[string, string, string]> = [
  ['capital contains api', 'What is the capital of France?', 'api'],
  ['important contains import', 'This is important: please read the notice.', 'import'],
  ['reaction contains react', 'What is your reaction to the news?', 'react'],
  ['designer contains design', 'How do I hire a designer?', 'design'],
  ['prefix contains fix', 'What does the prefix mean?', 'fix'],
  ['scss contains css', 'I use scss for my personal notes.', 'css'],
  ['created contains create', 'I created an account yesterday.', 'create'],
  ['games contains game', 'I like games on my phone.', 'game'],
  ['changes alone', 'What changes were made to the policy?', 'change'],
];
for (const [name, prompt, keyword] of SUBSTRING_CHAT) {
  check(`substring edge is chat, not coding via "${keyword}": ${name}`, () => {
    assert.strictEqual(classifyTask(prompt), 'chat');
  });
}

// --- 3. Genuine coding prompts -> 'coding' (whole words still match) ---
const CODING: string[] = [
  'edit this file',
  'update the function',
  'add a button',
  'change the color',
  'fix the bug',
  'build a website for my shop',
  'deploy my site',
  'create a landing page',
  'debug the javascript error',
  'make the layout responsive',
  'install the app',
  'Build a small complete landing page for a tea shop in Rangpur',
  'build a web-site for my business',
  'build a web site for my business',
  'remove this component',
  'explain and fix this code',
];
for (const prompt of CODING) {
  check(`genuine coding prompt is coding: "${prompt.slice(0, 48)}"`, () => {
    assert.strictEqual(classifyTask(prompt), 'coding');
    assert.strictEqual(orchestratorTurnTask(prompt), 'coding');
  });
}

// --- 4. Reasoning routing is untouched ------------------------------------
check('reasoning prompt still reasoning', () => {
  assert.strictEqual(classifyTask('why is the sky blue?'), 'reasoning');
});

// --- 5. The user's live case routes to the cheap chain, not Hydrogen ----
check('live case routeTurnModel returns the cheap chain head, not Hydrogen', () => {
  const first = routeTurnModel(
    'Translate this into Bengali: You have received $10 in credits on your OpenRouter account. বাংলায় বলো',
    'gemini-4-hydrogen',
  );
  assert.strictEqual(first, cheapChain()[0]);
  assert.notStrictEqual(first, 'gemini-4-hydrogen');
});

if (failures.length) {
  console.error(`FAIL (${String(failures.length)}/${String(checks)}):\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
console.log(`PASS: test-classify-word-boundaries ${String(checks)}/${String(checks)}`);
