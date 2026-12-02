/**
 * Parallel-coder live failure (2026-12-02): the user's tea-shop prompt
 * ended with zero files because all three coders' outputs contained no
 * parseable `--- FILE: ---` blocks. Covers:
 *  (a) parseCoderOutput — every shape models actually produce: strict
 *      (primary), fenced + prose, path in the fence info string,
 *      heading + fenced, strict + fenced content (fences stripped),
 *      tolerant paths (./ prefix, leading /, quotes, case, basename),
 *      bold markers, no-space END marker, prose-wrapped strict.
 *      Negative controls: truncated (single + multi — an unclosed block
 *      must NOT swallow the next file), empty, whitespace-only,
 *      wrong-path (a file from another part), an Aider SEARCH/REPLACE
 *      fence (never a whole file), an empty block.
 *  (b) diagnoseCoderOutput — empty / unparseable / truncated / parsed.
 *  (c) CHEAP_SEED (OpenRouter last fallback, 2026-12-02): the two
 *      OpenRouter free models sit after Groq gpt-oss-20b and before
 *      auto:fast; verifyLive drops a dead ID; cheapChain() always ends
 *      with auto:fast.
 *
 * Repo style: standalone `npx tsx server/agent/__tests__/test-parallel-coder-failure.ts`,
 * node:assert. Run from the repo root.
 */
import assert from 'node:assert';

// Env is read at call time by some imported modules — set inert test values
// before the imports (same pattern as test-shop-phase.ts).
process.env.SERVER_AUTH_TOKEN = 'test-token';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.NODE_ENV = 'test';

const { parseCoderOutput, diagnoseCoderOutput } = await import('../parallelBuild.js');
const { CHEAP_SEED, cheapChain } = await import('../llmClient.js');
const { verifyLive } = await import('../modelChain.js');

const FILES = ['src/components/Navbar.tsx', 'src/components/Hero.tsx'];
const NAV = "import React from 'react';\nexport default function Navbar() { return <nav>Cha-Bari</nav>; }";
const HERO = "import React from 'react';\nexport default function Hero() { return <section>Welcome</section>; }";

let checks = 0;
function check(name: string, fn: () => void): void {
  fn();
  checks++;
  console.log(`ok - ${name}`);
}

// --- (a) parseCoderOutput: accepted shapes ---------------------------------
check('strict format accepted, exact content', () => {
  const out = parseCoderOutput(
    `--- FILE: src/components/Navbar.tsx ---\n${NAV}\n--- END FILE ---\n--- FILE: src/components/Hero.tsx ---\n${HERO}\n--- END FILE ---`,
    FILES,
  );
  assert.strictEqual(out.size, 2);
  assert.strictEqual(out.get('src/components/Navbar.tsx'), NAV);
  assert.strictEqual(out.get('src/components/Hero.tsx'), HERO);
});

check('prose-wrapped strict accepted', () => {
  const out = parseCoderOutput(
    `Sure! Here are the files:\n\n--- FILE: src/components/Navbar.tsx ---\n${NAV}\n--- END FILE ---\n\n--- FILE: src/components/Hero.tsx ---\n${HERO}\n--- END FILE ---\n\nHope this helps!`,
    FILES,
  );
  assert.strictEqual(out.size, 2);
  assert.strictEqual(out.get('src/components/Navbar.tsx'), NAV);
});

check('fenced + prose, no markers (most likely live shape) — content lands in the right file', () => {
  const out = parseCoderOutput(
    `Here is the Navbar component:\n\n\`\`\`tsx\n${NAV}\n\`\`\`\n\nAnd the Hero component:\n\n\`\`\`tsx\n${HERO}\n\`\`\``,
    FILES,
  );
  assert.strictEqual(out.size, 2);
  assert.strictEqual(out.get('src/components/Navbar.tsx'), NAV);
  assert.strictEqual(out.get('src/components/Hero.tsx'), HERO);
});

check('path in fence info string accepted', () => {
  const out = parseCoderOutput(
    `\`\`\`src/components/Navbar.tsx\n${NAV}\n\`\`\`\n\n\`\`\`src/components/Hero.tsx\n${HERO}\n\`\`\``,
    FILES,
  );
  assert.strictEqual(out.size, 2);
  assert.strictEqual(out.get('src/components/Navbar.tsx'), NAV);
});

check('heading + fenced (### path) accepted', () => {
  const out = parseCoderOutput(
    `### src/components/Navbar.tsx\n\n\`\`\`tsx\n${NAV}\n\`\`\`\n\n### src/components/Hero.tsx\n\n\`\`\`tsx\n${HERO}\n\`\`\``,
    FILES,
  );
  assert.strictEqual(out.size, 2);
  assert.strictEqual(out.get('src/components/Hero.tsx'), HERO);
});

check('strict markers + fenced content — fences stripped, not written into the file', () => {
  const out = parseCoderOutput(
    `--- FILE: src/components/Navbar.tsx ---\n\`\`\`tsx\n${NAV}\n\`\`\`\n--- END FILE ---\n--- FILE: src/components/Hero.tsx ---\n\`\`\`tsx\n${HERO}\n\`\`\`\n--- END FILE ---`,
    FILES,
  );
  assert.strictEqual(out.size, 2);
  assert.strictEqual(out.get('src/components/Navbar.tsx'), NAV);
  assert.ok(!String(out.get('src/components/Navbar.tsx')).includes('```'));
});

check('./ prefix path accepted', () => {
  const out = parseCoderOutput(
    `--- FILE: ./src/components/Navbar.tsx ---\n${NAV}\n--- END FILE ---\n--- FILE: ./src/components/Hero.tsx ---\n${HERO}\n--- END FILE ---`,
    FILES,
  );
  assert.strictEqual(out.size, 2);
});

check('leading / path accepted', () => {
  const out = parseCoderOutput(
    `--- FILE: /src/components/Navbar.tsx ---\n${NAV}\n--- END FILE ---\n--- FILE: /src/components/Hero.tsx ---\n${HERO}\n--- END FILE ---`,
    FILES,
  );
  assert.strictEqual(out.size, 2);
});

check('quoted path accepted', () => {
  const out = parseCoderOutput(
    `--- FILE: "src/components/Navbar.tsx" ---\n${NAV}\n--- END FILE ---\n--- FILE: "src/components/Hero.tsx" ---\n${HERO}\n--- END FILE ---`,
    FILES,
  );
  assert.strictEqual(out.size, 2);
});

check('lowercase path accepted (case-insensitive match)', () => {
  const out = parseCoderOutput(
    `--- FILE: src/components/navbar.tsx ---\n${NAV}\n--- END FILE ---\n--- FILE: src/components/hero.tsx ---\n${HERO}\n--- END FILE ---`,
    FILES,
  );
  assert.strictEqual(out.size, 2);
  assert.strictEqual(out.get('src/components/Navbar.tsx'), NAV);
});

check('bold markers accepted', () => {
  const out = parseCoderOutput(
    `**--- FILE: src/components/Navbar.tsx ---**\n${NAV}\n--- END FILE ---\n**--- FILE: src/components/Hero.tsx ---**\n${HERO}\n--- END FILE ---`,
    FILES,
  );
  assert.strictEqual(out.size, 2);
});

check('no-space END marker accepted', () => {
  const out = parseCoderOutput(
    `--- FILE: src/components/Navbar.tsx ---\n${NAV}\n---END FILE---\n--- FILE: src/components/Hero.tsx ---\n${HERO}\n---END FILE---`,
    FILES,
  );
  assert.strictEqual(out.size, 2);
});

check('basename fallback: path missing the src/ prefix accepted', () => {
  const out = parseCoderOutput(
    `--- FILE: components/Navbar.tsx ---\n${NAV}\n--- END FILE ---\n--- FILE: components/Hero.tsx ---\n${HERO}\n--- END FILE ---`,
    FILES,
  );
  assert.strictEqual(out.size, 2);
  assert.strictEqual(out.get('src/components/Navbar.tsx'), NAV);
});

check('content signal: export default function names the file, no path anywhere', () => {
  const out = parseCoderOutput(
    `Here is the code:\n\n\`\`\`tsx\n${NAV}\n\`\`\``,
    ['src/components/Navbar.tsx'],
  );
  assert.strictEqual(out.size, 1);
  assert.strictEqual(out.get('src/components/Navbar.tsx'), NAV);
});

check('single fence + single missing file accepted (last resort)', () => {
  const out = parseCoderOutput(
    `Here is the code:\n\n\`\`\`css\nbody { margin: 0; }\n\`\`\``,
    ['src/index.css'],
  );
  assert.strictEqual(out.size, 1);
  assert.strictEqual(out.get('src/index.css'), 'body { margin: 0; }');
});

check('prose line containing a filename token accepted', () => {
  const out = parseCoderOutput(
    `Here is the index.css file:\n\n\`\`\`css\nbody { margin: 0; }\n\`\`\``,
    ['src/index.css', 'src/App.tsx'],
  );
  assert.strictEqual(out.size, 1);
  assert.strictEqual(out.get('src/index.css'), 'body { margin: 0; }');
});

// --- (a) parseCoderOutput: negative controls --------------------------------
check('truncated single block rejected', () => {
  const out = parseCoderOutput(`--- FILE: src/components/Navbar.tsx ---\n${NAV}\n`, FILES);
  assert.strictEqual(out.size, 0);
});

check('truncated multi: unclosed block discarded, next file parsed CLEANLY (no swallowing)', () => {
  const out = parseCoderOutput(
    `--- FILE: src/components/Navbar.tsx ---\n${NAV}\n--- FILE: src/components/Hero.tsx ---\n${HERO}\n--- END FILE ---`,
    FILES,
  );
  assert.strictEqual(out.size, 1);
  assert.strictEqual(out.has('src/components/Navbar.tsx'), false);
  assert.strictEqual(out.get('src/components/Hero.tsx'), HERO);
  assert.ok(!String(out.get('src/components/Hero.tsx')).includes('Navbar'));
});

check('empty response rejected', () => {
  assert.strictEqual(parseCoderOutput('', FILES).size, 0);
});

check('whitespace-only response rejected', () => {
  assert.strictEqual(parseCoderOutput('  \n\n  ', FILES).size, 0);
});

check('wrong path (a file from another part) rejected — never mis-assigned', () => {
  const out = parseCoderOutput(
    `--- FILE: src/components/Footer.tsx ---\nexport default function Footer() { return <footer />; }\n--- END FILE ---`,
    FILES,
  );
  assert.strictEqual(out.size, 0);
});

check('Aider SEARCH/REPLACE fence is never assigned as a whole file', () => {
  const out = parseCoderOutput(
    `Here is the edit:\n\n\`\`\`diff\n<<<<<<< SEARCH\nold\n=======\nnew\n>>>>>>> REPLACE\n\`\`\``,
    FILES,
  );
  assert.strictEqual(out.size, 0);
});

check('empty block (header + END, no content) is not a written file', () => {
  const out = parseCoderOutput(
    `--- FILE: src/components/Navbar.tsx ---\n--- END FILE ---`,
    FILES,
  );
  assert.strictEqual(out.size, 0);
});

// --- (b) diagnoseCoderOutput -------------------------------------------------
check('diagnose: empty response', () => {
  assert.strictEqual(diagnoseCoderOutput('', FILES).kind, 'empty');
});

check('diagnose: fenced output with no markers is unparseable', () => {
  const d = diagnoseCoderOutput(`Here it is:\n\n\`\`\`tsx\nconst x = 1;\n\`\`\``, FILES);
  assert.strictEqual(d.kind, 'unparseable');
  assert.ok(d.hint.includes('fences'));
});

check('diagnose: unclosed block is truncated', () => {
  const d = diagnoseCoderOutput(`--- FILE: src/components/Navbar.tsx ---\n${NAV}\n`, FILES);
  assert.strictEqual(d.kind, 'truncated');
});

check('diagnose: strict output is parsed', () => {
  const d = diagnoseCoderOutput(`--- FILE: src/components/Navbar.tsx ---\n${NAV}\n--- END FILE ---`, FILES);
  assert.strictEqual(d.kind, 'parsed');
});

// --- (c) CHEAP_SEED: OpenRouter free models last ----------------------------
check('CHEAP_SEED: OpenRouter free models sit after Groq and before auto:fast', () => {
  const groq = CHEAP_SEED.indexOf('openai/gpt-oss-20b');
  const gemma = CHEAP_SEED.indexOf('google/gemma-4-31b-it:free');
  const nemotron = CHEAP_SEED.indexOf('nvidia/nemotron-3-ultra-550b-a55b:free');
  const autoFast = CHEAP_SEED.indexOf('auto:fast');
  assert.ok(groq >= 0 && gemma > groq && nemotron > gemma && autoFast > nemotron);
  assert.strictEqual(CHEAP_SEED.filter((m: string) => m.includes(':free')).length, 2);
  assert.strictEqual(CHEAP_SEED[0], 'gemini-3.5-flash-lite');
});

check('verifyLive drops a dead/non-free ID', () => {
  assert.deepStrictEqual(verifyLive(['definitely-not-a-real-model-xyz:free']), []);
});

check('cheapChain() always ends with auto:fast', () => {
  const chain = cheapChain();
  assert.strictEqual(chain[chain.length - 1], 'auto:fast');
});

console.log(`\n${checks} checks passed — test-parallel-coder-failure`);
