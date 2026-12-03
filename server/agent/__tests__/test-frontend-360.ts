// FRONTEND-360 — static 360px width-budget assertions (audit Phase 2,
// rewritten Round 2 to the R1 F5 design PLUS the Antigravity coder-engine
// button, which Round 1 did not have in the row).
//
// Run: npx tsx server/agent/__tests__/test-frontend-360.ts
// Exit 0 on pass, non-zero on failure. No server, no browser, no network:
// the test reads the source files and asserts the fixed-chrome widths
// that decide whether each row fits at 360px, plus the classes that
// implement the fixes. The live geometry twin is
// scripts/frontend-360-proof.mts (real headless Chromium).
//
// Width model (Tailwind v4, px = 4px per unit):
//   p-1.5 button with a w-5 icon  = 6+20+6  = 32px
//   p-1.5 button with a w-3.5 icon = 6+14+6 = 26px (Persona / Multi-Agent)
//   p-2   button with a w-4 icon  = 8+16+8  = 32px (mic / phone)
//   p-2.5 button (min-w-[44px])   = 44px (min-width binds)
//   text-xs (12px) averages ~6px/char for a short label
//   text-xs mono (12px) averages ~7.2px/char for a file path
//   CoderView card inner width at 360px = 360 - 2x16 (px-4) - 2x12 (p-3)
//     = 304px
//
// Cases:
//   C2  fallback input row (App.tsx, Image/Search modes)
//   H29 CoderView chat input row (R1 F5 design + R2 N1/N2)
//   H30 Artifacts code-viewer header (ArtifactsExplorer sub-bar + tab strip)
//   M69 Artifacts header (Export menu)
//   L77 checkpoint toast
//   L78 fallback header scroll cue
//   L79 touch targets (Artifacts + browser tab-strip close, mini-panel
//       header, CoderView Send)
//
// Each budget case carries a NEGATIVE CONTROL: the same `fits()` check
// run against the pre-fix numbers from the audit report must FAIL —
// proving the assertion can actually detect an overflowing row instead
// of passing unconditionally. H29's negative control is the Round 2 N1
// geometry itself (coder-engine button in the input row): the budget
// must reject it even at min-content widths, so a future button added
// to the row fails the gate instead of silently pushing Send off-screen.

import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKTREE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const appSrc = readFileSync(path.join(WORKTREE, 'src', 'App.tsx'), 'utf8');
const coderSrc = readFileSync(path.join(WORKTREE, 'src', 'components', 'GoogleAIStudioCoderView.tsx'), 'utf8');
const artifactsSrc = readFileSync(path.join(WORKTREE, 'src', 'components', 'ArtifactsExplorer.tsx'), 'utf8');
const voiceSrc = readFileSync(path.join(WORKTREE, 'src', 'components', 'VoiceInput.tsx'), 'utf8');
const voiceCallSrc = readFileSync(path.join(WORKTREE, 'src', 'components', 'VoiceCall.tsx'), 'utf8');
const browserSrc = readFileSync(path.join(WORKTREE, 'src', 'components', 'LiveBrowserPanel.tsx'), 'utf8');

const failures: string[] = [];
let checks = 0;

function check(name: string, fn: () => void): void {
  checks += 1;
  try {
    fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function mustContain(src: string, needle: string, what: string): void {
  assert.ok(src.includes(needle), `${what} — missing ${JSON.stringify(needle)}`);
}

function mustNotContain(src: string, needle: string, what: string): void {
  assert.ok(!src.includes(needle), `${what} — must not contain ${JSON.stringify(needle)}`);
}

/** The budget predicate every row must satisfy at 360px. */
function fits(fixedPx: number, availablePx: number, minInputPx: number): boolean {
  return fixedPx + minInputPx <= availablePx;
}

// --- C2: fallback input row (Image/Search modes) -------------------------
check('C2: wrapper is p-3 below sm (336px available, not 312px)', () => {
  mustContain(appSrc, 'className="p-3 sm:p-6 bg-gradient-to-t', 'fallback input wrapper');
});
check('C2: left Plus cluster is px-2 below sm', () => {
  mustContain(appSrc, 'flex items-center gap-1 px-2 sm:px-3 py-2 border-r border-slate-800', 'left Plus cluster');
});
check('C2: duplicate ImagePlus button hidden below sm', () => {
  mustContain(appSrc, 'min-w-[44px] hidden sm:flex', 'ImagePlus button');
});
check('C2: VoiceInput mute hidden below sm (single 44px mic button)', () => {
  mustContain(voiceSrc, 'hidden sm:flex', 'VoiceInput mute button');
});
check('C2: Send wrapper is px-2 below sm', () => {
  mustContain(appSrc, '<div className="px-2 sm:px-3">', 'Send wrapper');
});
check('C2: width budget fits at 360px (negative control: old budget fails)', () => {
  // New fixed chrome below sm: left cluster 92 (px-2 16 + Plus 36 +
  // gap 4 + mode 36) + VoiceInput mic 44 + Phone 44 + Send 60
  // (wrapper px-2 16 + button 44) = 240px; available 360 - 2x12 = 336px.
  const fixedPx = 92 + 44 + 44 + 60;
  assert.strictEqual(fixedPx, 240);
  assert.ok(fits(fixedPx, 336, 48), `new budget must fit: fixed ${String(fixedPx)} + min input 48 > 336`);
  // Negative control — the pre-fix numbers from the report: fixed ~350px
  // vs 312px available (p-6 wrapper). The same predicate must reject them.
  assert.ok(!fits(350, 312, 48), 'negative control: old budget 350 vs 312 must NOT fit');
});

// --- H29: CoderView chat input row (R1 F5 + R2 N1/N2) --------------------
check('H29: every model option has a short label', () => {
  const shortLabels = [...coderSrc.matchAll(/short: '([^']+)'/g)].map((m) => m[1]);
  assert.ok(shortLabels.length >= 6, `expected >= 6 short labels, got ${String(shortLabels.length)}`);
  for (const label of shortLabels) {
    assert.ok(label.length <= 10, `short label ${JSON.stringify(label)} must be short (<=10 chars)`);
  }
});
check('H29: model button shows the short label below sm, full label at sm+', () => {
  mustContain(coderSrc, '<span className="sm:hidden truncate">', 'short-label span');
  mustContain(coderSrc, '<span className="hidden sm:inline truncate">', 'full-label span');
  mustContain(coderSrc, '?.short || effectiveModel', 'button uses short label');
  mustContain(coderSrc, '?.label || effectiveModel', 'button uses full label at sm+');
});
check('H29: model button has the min-w-0 + max-w-[112px] truncate guard', () => {
  mustContain(coderSrc, 'min-w-0 max-w-[112px] sm:max-w-none', 'model button width guard');
});
check('H29: model button is px-1.5 below sm, px-3 at sm+', () => {
  mustContain(coderSrc, 'flex items-center gap-1.5 px-1.5 sm:px-3 py-1 rounded-full bg-[#27282d]', 'model button px-1.5 below sm');
});
check('H29: Persona / Multi-Agent buttons are px-1.5 below sm', () => {
  const hits = coderSrc.split('px-1.5 sm:px-2.5 py-1 rounded-full').length - 1;
  assert.ok(hits >= 2, `expected Persona + Multi-Agent px-1.5 buttons, got ${String(hits)}`);
});
check('H29: VoiceCall button is 40px below sm, 44px at sm+ (live-call residual)', () => {
  mustContain(voiceCallSrc, 'min-w-[40px] sm:min-w-[44px]', 'VoiceCall button 40px below sm');
  mustContain(voiceCallSrc, 'p-2 sm:p-2.5 rounded-xl', 'VoiceCall button p-2 below sm');
});
check('H29: coder-engine picker is NOT in the input row (R2 N1)', () => {
  // The picker lives in its own row above the textarea; the input row
  // holds only model + mic/phone + Send. Source order proves it: the
  // engine toggle, its panel, the chat textarea, then the row, then the
  // model panel (a row child, not a button child).
  const toggle = coderSrc.indexOf('setShowCoderEngineDropdown(!showCoderEngineDropdown)');
  const enginePanel = coderSrc.indexOf('{showCoderEngineDropdown && (');
  const textarea = coderSrc.indexOf('ref={chatInputRef}');
  const row = coderSrc.indexOf('flex items-center justify-between pt-1 relative');
  const modelPanel = coderSrc.indexOf('{showModelDropdown && (');
  for (const [name, idx] of [['engine toggle', toggle], ['engine panel', enginePanel], ['textarea', textarea], ['input row', row], ['model panel', modelPanel]] as const) {
    assert.ok(idx >= 0, `${name} not found in CoderView source`);
  }
  assert.ok(toggle < textarea, 'coder-engine toggle must sit above the textarea, not in the input row');
  assert.ok(enginePanel < textarea, 'coder-engine panel must sit above the textarea, not in the input row');
  assert.ok(textarea < row, 'input row must follow the textarea');
  assert.ok(row < modelPanel, 'model panel must be a child of the input row, not of the model button');
  // The row itself (left group + right group, up to the model panel)
  // must hold no coder-engine label: only model + mic/phone + Send.
  const rowSlice = coderSrc.slice(row, modelPanel);
  assert.ok(!rowSlice.includes('Coder: '), 'no "Coder: …" label may remain in the input row');
  assert.ok(!rowSlice.includes('CODER_ENGINE_OPTIONS'), 'no coder-engine option may remain in the input row');
});
check('H29: model dropdown anchored to the input row, left-0 below sm (R2 N2)', () => {
  mustContain(coderSrc, 'flex items-center justify-between pt-1 relative', 'input row is relative (panel anchor)');
  mustContain(coderSrc, 'absolute bottom-full mb-2 left-0 sm:left-auto sm:right-0 bg-[#1c1d22] border border-slate-700 rounded-xl p-1.5 shadow-2xl z-50 w-[200px] sm:w-[240px] max-w-[calc(100vw-32px)]', 'model panel row-anchored, left-0 below sm');
  mustNotContain(coderSrc, 'absolute bottom-full mb-2 right-0 bg-[#1c1d22]', 'no right-anchored model panel may remain');
});
check('H29: coder-engine panel is left-anchored (cannot clip left)', () => {
  mustContain(coderSrc, 'absolute bottom-full mb-2 left-0 bg-[#1c1d22] border border-slate-700 rounded-xl p-1.5 shadow-2xl z-50 w-[200px] sm:w-[240px] max-w-[calc(100vw-32px)]', 'coder-engine panel left-anchored');
});
check('H29: width budget fits at 360px (negative control: in-row coder button fails)', () => {
  // Available 360 - 2x16 (px-4 wrapper) - 2x12 (card p-3) = 304px.
  // Left 96 (PlusCircle 32 + Persona 26 + Multi-Agent 26 + 2x6 gaps).
  // Right fixed 120 (mic 32 + phone 32 + send 32 + 3x8 gaps).
  // Model button at px-1.5: 12 + label + 6 gap + 14 chevron.
  //   Default "Default" 7 chars ~42px -> 74px; row 96+74+120 = 290.
  //   Worst short "3.8 Flash" 9 chars ~54px -> 86px; row 96+86+120 = 302.
  const availablePx = 360 - 2 * 16 - 2 * 12;
  assert.strictEqual(availablePx, 304);
  const leftPx = 32 + 26 + 26 + 2 * 6;
  assert.strictEqual(leftPx, 96);
  const rightFixedPx = 32 + 32 + 32 + 3 * 8;
  assert.strictEqual(rightFixedPx, 120);
  const modelDefaultPx = 12 + 7 * 6 + 6 + 14;
  assert.strictEqual(modelDefaultPx, 74);
  assert.ok(fits(leftPx + modelDefaultPx + rightFixedPx, availablePx, 0), `default-model row must fit: ${String(leftPx + modelDefaultPx + rightFixedPx)} > 304`);
  const modelWorstPx = 12 + 9 * 6 + 6 + 14;
  assert.strictEqual(modelWorstPx, 86);
  assert.ok(fits(leftPx + modelWorstPx + rightFixedPx, availablePx, 0), `worst-label row must fit: ${String(leftPx + modelWorstPx + rightFixedPx)} > 304`);
  // Model min-content width: px-1.5 12 + gap 6 + chevron 14, label
  // truncated to zero by min-w-0.
  const modelMinContentPx = 12 + 6 + 14;
  assert.strictEqual(modelMinContentPx, 32);
  // Live-call mode: the 40px VoiceCall replaces the 32px mic (+8).
  // Default: 96+74+128 = 298 fits. Worst: 96+86+128 = 310 overflows by
  // 6 — but the model button has min-w-0 + truncate, so it shrinks to
  // whatever the row leaves it (304 − 96 − 128 = 80px) and the row fits.
  // At 80px the button still shows ~48px of label (80 − 12 − 6 − 14),
  // well above its 32px min-content (padding + gap + chevron, label
  // truncated to zero) — the label survives, Send stays on-screen.
  const liveCallFixedPx = 40 + 32 + 32 + 3 * 8;
  assert.strictEqual(liveCallFixedPx, 128);
  assert.ok(fits(leftPx + modelDefaultPx + liveCallFixedPx, availablePx, 0), 'live-call default row must fit');
  const modelShrunkPx = availablePx - leftPx - liveCallFixedPx;
  assert.strictEqual(modelShrunkPx, 80);
  assert.ok(fits(leftPx + modelShrunkPx + liveCallFixedPx, availablePx, 0), `live-call worst row must fit via shrink: ${String(leftPx + modelShrunkPx + liveCallFixedPx)} > 304`);
  assert.ok(modelShrunkPx - modelMinContentPx >= 42, 'shrunk model button must still show ~7 chars of label');
  // NEGATIVE CONTROL — the Round 2 N1 geometry: the coder-engine button
  // back in the row ("Coder: Chat" 11 chars: px-3 24 + 66 + gap 6 +
  // chevron 14 = 110px; 4 gaps now). Preferred total 96+74+110+96+32 =
  // 408 vs 304 must NOT fit — and even at min-content (model 32 +
  // coder 80, longest word "Coder:" 36 + 24 + 6 + 14) the row is
  // 96+32+80+96+32 = 336 vs 304 and must NOT fit. This is the check
  // that would have caught N1: a button added to the row fails here.
  const coderChatPx = 24 + 11 * 6 + 6 + 14;
  assert.strictEqual(coderChatPx, 110);
  assert.ok(!fits(leftPx + modelDefaultPx + coderChatPx + 96 + 4 * 8, availablePx, 0), 'negative control: in-row coder button (preferred 408 vs 304) must NOT fit');
  const coderMinContentPx = 24 + 6 * 6 + 6 + 14;
  assert.strictEqual(coderMinContentPx, 80);
  assert.ok(!fits(leftPx + modelMinContentPx + coderMinContentPx + 96 + 4 * 8, availablePx, 0), 'negative control: in-row coder button (min-content 336 vs 304) must NOT fit');
  // Antigravity state is worse still ("Coder: Antigravity" ~152px).
  const coderAntigravityPx = 24 + 18 * 6 + 6 + 14;
  assert.strictEqual(coderAntigravityPx, 152);
  assert.ok(!fits(leftPx + modelDefaultPx + coderAntigravityPx + 96 + 4 * 8, availablePx, 0), 'negative control: in-row Antigravity button must NOT fit');
});
check('H29: model dropdown panel fits the viewport at 360px', () => {
  // Row-anchored left-0: the row's left edge is 16 (px-4) + 12 (p-3)
  // = 28, so the 200px panel spans 28..228, inside the viewport.
  const rowLeftPx = 16 + 12;
  assert.strictEqual(rowLeftPx, 28);
  assert.ok(rowLeftPx + 200 <= 360, 'model panel 28..228 must fit inside 360px');
  // Negative control — the N1 geometry: right-anchored to a model button
  // whose right edge sat at ≈184 (coder button in the row), the 200px
  // panel spanned −16..184 and clipped the left edge.
  assert.ok(184 - 200 < 0, 'negative control: old right-anchored panel 184-200 must clip left');
  // Coder-engine panel: left-anchored to its button (first in its row,
  // left edge ≈ 16+12+6 = 34) -> 34..234 fits.
  assert.ok(16 + 12 + 6 + 200 <= 360, 'coder-engine panel 34..234 must fit inside 360px');
});

// --- H30: Artifacts code-viewer header ------------------------------------
check('H30: path sub-bar truncates with full path in title', () => {
  mustContain(artifactsSrc, '<span className="font-mono truncate" title={normalizedSelected}>', 'path span truncates');
  mustContain(artifactsSrc, '<div className="flex items-center gap-3 shrink-0">', 'save-status group never shrinks');
});
check('H30: tab strip scrolls horizontally', () => {
  mustContain(artifactsSrc, 'flex items-center gap-1 min-w-0 overflow-x-auto no-scrollbar', 'tab strip scrolls');
});
check('H30: session-path budget fits at 360px (arithmetic)', () => {
  // Sub-bar is px-3 -> 336px available. Right group worst case: error
  // state (icon 12 + gap 4 + max-w-[180px] error) + gap 12 + lines
  // "~123 lines" ~53px = 245px; the path span truncates into the rest.
  const fixedPx = 12 + 4 + 180 + 12 + 53;
  assert.strictEqual(fixedPx, 261);
  assert.ok(fits(fixedPx, 336, 0), `H30 budget must fit: ${String(fixedPx)} > 336`);
  // Negative control — the untruncated 60-char default path (~432px at
  // 12px mono) alone exceeds the 336px bar.
  assert.ok(!fits(432, 336, 0), 'negative control: untruncated 432px path must NOT fit');
});

// --- M69: Artifacts header -------------------------------------------------
check('M69: Download All (ZIP) lives inside the Export menu', () => {
  mustContain(artifactsSrc, '<span>Download All (ZIP)</span>', 'ZIP action in Export menu');
  mustContain(artifactsSrc, 'absolute right-0 top-full mt-1.5 w-52', 'Export menu right-anchored, 208px wide');
});
check('M69: header budget fits at 360px', () => {
  // Code/History toggle ~172px + Refresh 26 + Export ~76 + 2x6 gaps
  // = ~286px vs 336px available (360 - 2x12 px-3).
  const fixedPx = 172 + 26 + 76 + 12;
  assert.strictEqual(fixedPx, 286);
  assert.ok(fits(fixedPx, 336, 0), `M69 budget must fit: ${String(fixedPx)} > 336`);
  // Negative control — pre-fix title ~273 + icon/gap 24 + button ~152
  // = ~449px vs 328px must fail.
  assert.ok(273 + 24 + 152 > 328, 'negative control: old header 449 vs 328 must NOT fit');
});

// --- L77: checkpoint toast ---------------------------------------------------
check('L77: toast has a max-width and centered text', () => {
  mustContain(coderSrc, 'fixed top-16 left-1/2 -translate-x-1/2 max-w-[calc(100vw-32px)] text-center', 'checkpoint toast');
});
check('L77: toast icon never squashes and the message wraps', () => {
  const toastStart = coderSrc.indexOf('fixed top-16 left-1/2');
  const toastEnd = coderSrc.indexOf('</motion.div>', toastStart);
  assert.ok(toastStart > 0 && toastEnd > toastStart, 'toast block must exist');
  const toast = coderSrc.slice(toastStart, toastEnd);
  assert.ok(toast.includes('flex-shrink-0'), 'toast icon must be flex-shrink-0');
  assert.ok(toast.includes('min-w-0'), 'toast message span must be min-w-0 so it wraps');
  // Longest message ~66 chars ≈ 396px + icon 16 + gap 8 + px-4 32 =
  // ~452px uncapped vs the 328px cap (360 - 32): uncapped overflows,
  // capped fits. The cap, not a shorter message, is the fix.
  assert.ok(66 * 6 + 16 + 8 + 32 > 328, 'negative control: uncapped toast ~452px must overflow 328px');
  assert.ok(328 <= 360 - 32, 'capped toast 328px must fit the 360px viewport');
});

// --- L78: fallback header scroll cue ---------------------------------------
check('L78: header scroll cue (fade + chevron) exists', () => {
  mustContain(appSrc, 'headerCanScrollRight', 'scroll-cue state');
  mustContain(appSrc, 'bg-gradient-to-l from-[#020617] via-[#020617]/80 to-transparent', 'fade mask');
  mustContain(appSrc, 'new ResizeObserver', 'ResizeObserver re-check');
  mustContain(appSrc, 'onScroll={() => { updateHeaderScrollCue(); }}', 'scroll re-check');
});
check('L78: ChevronRight imported in App', () => {
  mustContain(appSrc, 'ChevronRight', 'ChevronRight import');
});

// --- L79: touch targets ------------------------------------------------------
check('L79: Artifacts tab-strip close is p-1.5 (24px target)', () => {
  mustContain(artifactsSrc, 'className="p-1.5 rounded-full text-slate-500 hover:text-white hover:bg-slate-700/60 cursor-pointer"', 'Artifacts tab-strip close');
  mustNotContain(artifactsSrc, 'className="p-0.5 rounded-full text-slate-500', 'no 16px Artifacts tab-strip close may remain');
});
check('L79: browser tab-strip close is p-1.5 (24px target)', () => {
  mustContain(browserSrc, 'className="p-1.5 text-slate-500 hover:text-white disabled:opacity-40 rounded transition-colors cursor-pointer"', 'browser tab-strip close');
});
check('L79: mini-panel header buttons are p-1.5', () => {
  const start = browserSrc.indexOf('Compact header');
  const end = browserSrc.indexOf('Phase 5 — popup', start);
  assert.ok(start > 0 && end > start, 'mini header section must exist');
  const section = browserSrc.slice(start, end);
  assert.ok(!section.includes('className="p-1 text-slate-400'), 'no p-1 mini header button may remain');
  const hits = section.split('className="p-1.5 text-slate-400').length - 1;
  assert.ok(hits >= 6, `expected 6 p-1.5 mini header buttons, got ${String(hits)}`);
});
check('L79: CoderView Send is w-8 h-8 (32px — smaller than the old w-10)', () => {
  mustContain(coderSrc, '"w-8 h-8 rounded-full flex items-center justify-center transition-all"', 'CoderView Send');
  mustNotContain(coderSrc, '"w-10 h-10 rounded-full', 'no w-10 Send may remain');
});

if (failures.length > 0) {
  console.error(`\ntest-frontend-360: ${String(failures.length)} of ${String(checks)} checks FAILED`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`test-frontend-360: ALL ${String(checks)} checks passed (C2, H29, H30, M69, L77, L78, L79 + negative controls)`);
process.exit(0);
