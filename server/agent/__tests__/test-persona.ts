// Persona golden tests — chat-agent SITE phase (W5).
//
// Run: npx tsx server/agent/__tests__/test-persona.ts
// Exit 0 on pass, non-zero on failure (or while the module under test is
// still missing — that prints PENDING, not a pass).
//
// Pins the VERBATIM contracts from docs/CHAT_AGENT_SITE.md:
//   - identity line for warm (default) / playful / concise, name substituted
//   - cleanName: trim, 30-char cap, blank -> "Nexus"
//   - MemoryFiles context block: order About the user / Character / Identity,
//     blank entries omitted, all-blank -> ""
//   - base-prompt composition: identity line + facts block + MemoryFiles block
//
// W1's real exports in server/agent/persona.ts (adapted 2026-12-01 — the
// attempt-1 sketch assumed different signatures; the verbatim strings
// below are untouched):
//   cleanName(raw: unknown): string
//   buildIdentityLine(name: string, personality?: 'warm' | 'playful' | 'concise'): string
//   buildMemoryFilesBlock(snapshot: Snapshot): string   // NOT buildContextBlock(a, b, c)
//   buildFactsBlock(snapshot: Snapshot): string         // snapshot.facts?: string[]
//   buildBasePrompt(snapshot: Snapshot, now?: Date): string
//   defaultSnapshot(): Snapshot
// Snapshot: { assistantName, personality, memoryText, characterText,
//   identityText, updatedAtMs, facts?: string[] }.
// Facts-block format (app P1 verbatim): "Saved facts about the user:\n• <fact>"
// per line, blank facts dropped, capped at 20.

import assert from 'node:assert';

const failures: string[] = [];
let checks = 0;

function check(name: string, fn: () => void): void {
  checks += 1;
  try {
    fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    console.log(`  FAIL: ${name}`);
  }
}

type PersonaModule = typeof import('../persona');
type PersonaSnapshot = import('../persona').Snapshot;

async function main(): Promise<void> {
  let persona: PersonaModule;
  try {
    persona = await import('../persona');
  } catch (err) {
    console.log(
      `PENDING: server/agent/persona.ts is not present yet (W1 has not landed it).\n` +
        `  import error: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exitCode = 1;
    return;
  }
  const personaRecord: Record<string, unknown> = persona;
  for (const fn of ['cleanName', 'buildIdentityLine', 'buildMemoryFilesBlock', 'buildFactsBlock', 'buildBasePrompt', 'defaultSnapshot']) {
    if (typeof personaRecord[fn] !== 'function') {
      console.log(`FAIL: server/agent/persona.ts does not export ${fn}() — W1 has not landed it yet.`);
      process.exitCode = 1;
      return;
    }
  }
  const { cleanName, buildIdentityLine, buildMemoryFilesBlock, buildFactsBlock, buildBasePrompt, defaultSnapshot } = persona;

  // Snapshot builder: defaults + overrides, so the tests pin behaviour
  // without depending on field defaults.
  const snap = (over: Partial<PersonaSnapshot>): PersonaSnapshot => ({ ...defaultSnapshot(), ...over });

  console.log('persona: defaultSnapshot');
  check('default snapshot is Nexus / warm', () => {
    const d = defaultSnapshot();
    assert.equal(d.assistantName, 'Nexus');
    assert.equal(d.personality, 'warm');
  });

  console.log('persona: cleanName');
  check('trims surrounding whitespace', () => {
    assert.equal(cleanName('  Nexus  '), 'Nexus');
  });
  check('blank string -> Nexus', () => {
    assert.equal(cleanName(''), 'Nexus');
  });
  check('whitespace-only -> Nexus', () => {
    assert.equal(cleanName('   \n\t  '), 'Nexus');
  });
  check('non-string -> Nexus', () => {
    assert.equal(cleanName(undefined), 'Nexus');
    assert.equal(cleanName(null), 'Nexus');
  });
  check('short name kept as-is', () => {
    assert.equal(cleanName('Farid'), 'Farid');
  });
  check('exactly 30 chars kept whole', () => {
    const name = 'a'.repeat(30);
    assert.equal(cleanName(name), name);
  });
  check('31 chars capped to 30', () => {
    assert.equal(cleanName('a'.repeat(31)).length, 30);
    assert.equal(cleanName('a'.repeat(31)), 'a'.repeat(30));
  });
  check('long name capped to its first 30 chars', () => {
    const long = 'abcdefghijklmnopqrstuvwxyz0123456789-extra';
    assert.equal(cleanName(long), long.slice(0, 30));
  });

  console.log('persona: buildIdentityLine (verbatim)');
  check('warm (default) line verbatim for Nexus', () => {
    assert.equal(
      buildIdentityLine('Nexus', 'warm'),
      'You are Nexus, a warm, measured and helpful personal AI assistant — শুদ্ধ, মার্জিত, পরিমিত, শান্ত ও ইতিবাচক.',
    );
  });
  check('warm is the default when personality is omitted', () => {
    assert.equal(
      buildIdentityLine('Nexus'),
      'You are Nexus, a warm, measured and helpful personal AI assistant — শুদ্ধ, মার্জিত, পরিমিত, শান্ত ও ইতিবাচক.',
    );
  });
  check('warm line substitutes the name', () => {
    assert.equal(
      buildIdentityLine('Farid', 'warm'),
      'You are Farid, a warm, measured and helpful personal AI assistant — শুদ্ধ, মার্জিত, পরিমিত, শান্ত ও ইতিবাচক.',
    );
  });
  check('identity line cleans the name (trim + 30-char cap)', () => {
    assert.equal(
      buildIdentityLine('  Farid  ', 'warm'),
      'You are Farid, a warm, measured and helpful personal AI assistant — শুদ্ধ, মার্জিত, পরিমিত, শান্ত ও ইতিবাচক.',
    );
    assert.equal(buildIdentityLine('a'.repeat(40), 'warm').length, buildIdentityLine('a'.repeat(30), 'warm').length);
  });
  check('playful line verbatim', () => {
    assert.equal(
      buildIdentityLine('Nexus', 'playful'),
      'You are Nexus, a playful, light and friendly personal AI assistant — a little humour is welcome, but stay helpful and honest.',
    );
  });
  check('concise line verbatim', () => {
    assert.equal(
      buildIdentityLine('Nexus', 'concise'),
      'You are Nexus, a concise personal AI assistant — short answers, no extra words, straight to the point.',
    );
  });
  check('warm line keeps the Bengali voice phrase intact', () => {
    assert.ok(buildIdentityLine('Nexus', 'warm').includes('শুদ্ধ, মার্জিত, পরিমিত, শান্ত ও ইতিবাচক'));
  });

  console.log('persona: buildMemoryFilesBlock (MemoryFiles block)');
  check('all three entries in order, joined with blank lines', () => {
    assert.equal(
      buildMemoryFilesBlock(snap({ memoryText: 'MEM', characterText: 'CHAR', identityText: 'IDEN' })),
      'About the user:\nMEM\n\nCharacter:\nCHAR\n\nIdentity:\nIDEN',
    );
  });
  check('blank entries omitted, order of the rest kept', () => {
    assert.equal(buildMemoryFilesBlock(snap({ memoryText: '', characterText: 'CHAR', identityText: '' })), 'Character:\nCHAR');
    assert.equal(
      buildMemoryFilesBlock(snap({ memoryText: 'MEM', characterText: '', identityText: 'IDEN' })),
      'About the user:\nMEM\n\nIdentity:\nIDEN',
    );
  });
  check('whitespace-only entries count as blank', () => {
    assert.equal(buildMemoryFilesBlock(snap({ memoryText: '   ', characterText: 'CHAR', identityText: '\n' })), 'Character:\nCHAR');
  });
  check('entries are trimmed inside the block', () => {
    assert.equal(
      buildMemoryFilesBlock(snap({ memoryText: '  MEM  ', characterText: '', identityText: '' })),
      'About the user:\nMEM',
    );
  });
  check('all blank -> empty string', () => {
    assert.equal(buildMemoryFilesBlock(snap({ memoryText: '', characterText: '', identityText: '' })), '');
    assert.equal(buildMemoryFilesBlock(snap({ memoryText: '  ', characterText: '', identityText: ' ' })), '');
  });

  console.log('persona: buildFactsBlock');
  check('contains every fact text', () => {
    const block = buildFactsBlock(snap({ facts: ['runs Munsi Store in Rangpur', 'sells Gillette Guard'] }));
    assert.ok(block.includes('runs Munsi Store in Rangpur'));
    assert.ok(block.includes('sells Gillette Guard'));
  });
  check('exact app format: header + one "• fact" line each', () => {
    assert.equal(
      buildFactsBlock(snap({ facts: ['runs Munsi Store in Rangpur', 'sells Gillette Guard'] })),
      'Saved facts about the user:\n• runs Munsi Store in Rangpur\n• sells Gillette Guard',
    );
  });
  check('blank facts dropped, rest kept', () => {
    assert.equal(
      buildFactsBlock(snap({ facts: ['  ', 'real fact', ''] })),
      'Saved facts about the user:\n• real fact',
    );
  });
  check('empty facts -> "No saved facts about the user yet."', () => {
    assert.equal(buildFactsBlock(snap({ facts: [] })), 'No saved facts about the user yet.');
    assert.equal(buildFactsBlock(snap({})), 'No saved facts about the user yet.');
  });

  console.log('persona: buildBasePrompt composition');
  const snapshot = snap({
    assistantName: 'Nexus',
    personality: 'warm',
    identityText: 'MARKER-IDENTITY',
    characterText: 'MARKER-CHARACTER',
    memoryText: 'MARKER-MEMORY',
    facts: ['MARKER-FACT-ONE', 'MARKER-FACT-TWO'],
  });
  const prompt: string = buildBasePrompt(snapshot);
  check('base prompt is a non-empty string', () => {
    assert.equal(typeof prompt, 'string');
    assert.ok(prompt.length > 0);
  });
  check('base prompt contains the verbatim warm identity line', () => {
    assert.ok(
      prompt.includes(
        'You are Nexus, a warm, measured and helpful personal AI assistant — শুদ্ধ, মার্জিত, পরিমিত, শান্ত ও ইতিবাচক.',
      ),
    );
  });
  check('base prompt contains the facts block', () => {
    assert.ok(prompt.includes('MARKER-FACT-ONE'));
    assert.ok(prompt.includes('MARKER-FACT-TWO'));
  });
  check('base prompt contains the MemoryFiles block in order', () => {
    const memIdx = prompt.indexOf('About the user:\nMARKER-MEMORY');
    const charIdx = prompt.indexOf('Character:\nMARKER-CHARACTER');
    const idIdx = prompt.indexOf('Identity:\nMARKER-IDENTITY');
    assert.ok(memIdx !== -1, 'missing About the user block');
    assert.ok(charIdx !== -1, 'missing Character block');
    assert.ok(idIdx !== -1, 'missing Identity block');
    assert.ok(memIdx < charIdx && charIdx < idIdx, 'MemoryFiles blocks out of order');
  });
  check('base prompt puts the facts block before the MemoryFiles block', () => {
    const factIdx = prompt.indexOf('MARKER-FACT-ONE');
    const memIdx = prompt.indexOf('About the user:\nMARKER-MEMORY');
    assert.ok(factIdx !== -1 && memIdx !== -1 && factIdx < memIdx, 'facts block must come before the MemoryFiles block');
  });
  check('base prompt with no facts and no memory texts is still just the identity + rules', () => {
    const bare = buildBasePrompt(snap({ assistantName: 'Nexus', personality: 'concise' }));
    assert.ok(bare.includes('You are Nexus, a concise personal AI assistant — short answers, no extra words, straight to the point.'));
    assert.ok(!bare.includes('About the user:'), 'no memory block when all texts are blank');
    assert.ok(bare.includes('No saved facts about the user yet.'), 'empty-facts line present when there are no facts');
  });

  console.log(`\npersona: ${String(checks - failures.length)}/${String(checks)} checks passed`);
  if (failures.length > 0) {
    console.log('failures:');
    for (const f of failures) console.log(`  - ${f}`);
    process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  console.log(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
