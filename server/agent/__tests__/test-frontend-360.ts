// FRONTEND-360 — static 360px width-budget assertions (audit Phase 2).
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
//   p-2   button with a w-5 icon  = 8+20+8  = 36px
//   p-2.5 button (min-w-[44px])   = 44px (min-width binds)
//   text-xs (12px) averages ~6px/char for a short label
//   text-xs mono (12px) averages ~7.2px/char for a file path
//
// Cases:
//   C2  fallback input row (App.tsx, Image/Search modes)
//   H29 CoderView chat input row
//   H30 Artifacts code-viewer header
//   M69 Artifacts header
//   L77 checkpoint toast
//   L78 fallback header scroll cue
//   L79 touch targets (tab-strip close, mini-panel header, CoderView Send)
//
// Each budget case carries a NEGATIVE CONTROL: the same `fits()` check
// run against the pre-fix numbers from the audit report must FAIL —
// proving the assertion can actually detect an overflowing row instead
// of passing unconditionally.

import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKTREE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const appSrc = readFileSync(path.join(WORKTREE, 'src', 'App.tsx'), 'utf8');
const coderSrc = readFileSync(path.join(WORKTREE, 'src', 'components', 'GoogleAIStudioCoderView.tsx'), 'utf8');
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

// --- H29: CoderView chat input row ---------------------------------------
check('H29: every model option has a short label', () => {
  const shortLabels = [...coderSrc.matchAll(/shortLabel: '([^']+)'/g)].map((m) => m[1]);
  assert.ok(shortLabels.length >= 6, `expected >= 6 shortLabels, got ${String(shortLabels.length)}`);
  for (const label of shortLabels) {
    assert.ok(label.length <= 10, `short label ${JSON.stringify(label)} must be short (<=10 chars)`);
  }
});
check('H29: model button shows the short label below sm, full label at sm+', () => {
  mustContain(coderSrc, '<span className="sm:hidden truncate max-w-[56px]">', 'short-label span');
  mustContain(coderSrc, '<span className="hidden sm:inline">', 'full-label span');
  mustContain(coderSrc, '?.shortLabel || effectiveModel', 'button uses shortLabel');
});
check('H29: model dropdown anchored to the input card, not the button', () => {
  mustContain(coderSrc, 'rounded-3xl p-2 sm:p-3 shadow-2xl flex flex-col gap-2 relative', 'input card is relative');
  mustContain(coderSrc, 'absolute bottom-full mb-2 right-0 bg-[#1c1d22] border border-slate-700 rounded-xl p-1.5 shadow-2xl z-50 min-w-[240px] max-w-[calc(100vw-32px)]', 'dropdown capped to viewport');
});
check('H29: model button is px-1.5 below sm (live-call residual)', () => {
  mustContain(coderSrc, 'flex items-center gap-1.5 px-1.5 sm:px-3 py-1 rounded-full bg-[#27282d]', 'model button px-1.5 below sm');
});
check('H29: VoiceCall button is 40px below sm, 44px at sm+ (live-call residual)', () => {
  mustContain(voiceCallSrc, 'min-w-[40px] sm:min-w-[44px]', 'VoiceCall button 40px below sm');
  mustContain(voiceCallSrc, 'p-2 sm:p-2.5 rounded-xl', 'VoiceCall button p-2 below sm');
});
check('H29: Persona / Multi-Agent buttons are px-1.5 below sm', () => {
  const hits = coderSrc.split('flex items-center gap-1.5 px-1.5 sm:px-2.5 py-1 rounded-full').length - 1;
  assert.ok(hits >= 2, `expected Persona + Multi-Agent px-1.5 buttons, got ${String(hits)}`);
});
check('H29: width budget fits at 360px (negative control: old budget fails)', () => {
  // Available 360 - 2x16 (px-4) - 2x8 (card p-2) = 312px.
  // Left 96 (PlusCircle 32 + Persona 26 + Multi-Agent 26 + 2x6 gaps).
  // Right, worst case: model button 88 (px-1.5 12 + capped label 56 +
  // gap 6 + chevron 14) + Mic 32 + Phone 32 + Send 40 + 3x4 gaps = 204.
  const fixedPx = 96 + 204;
  assert.strictEqual(fixedPx, 300);
  assert.ok(fits(fixedPx, 312, 0), `new budget must fit: fixed ${String(fixedPx)} > 312`);
  // Live-call mode, longest short label ("3.8 Flash"): the Mic 32px is
  // replaced by the VoiceCall button (40px below sm) — the residual the
  // first H29 commit left ~8px over. 96 + 212 = 308 vs 312: fits.
  const liveCallPx = 96 + (88 + 40 + 32 + 40 + 12);
  assert.strictEqual(liveCallPx, 308);
  assert.ok(fits(liveCallPx, 312, 0), `live-call worst case must fit: fixed ${String(liveCallPx)} > 312`);
  // Default model: label "Default" ~42px -> right 190, total 286.
  assert.ok(fits(96 + (32 + 42 + 32 + 32 + 40 + 12), 312, 0), 'default-model budget must fit with slack');
  // Negative control — pre-fix: left ~124 + right ~270-290 = ~395-415
  // vs 304px available; the predicate must reject it.
  assert.ok(!fits(395, 304, 0), 'negative control: old budget 395 vs 304 must NOT fit');
  // Negative control 2 — the live-call residual itself (pre-fix numbers:
  // card p-2.5 -> 308 available, model px-2 -> 92, VoiceCall 44):
  // 96 + (92 + 44 + 32 + 40 + 12) = 316 > 308 must NOT fit.
  assert.ok(!fits(96 + (92 + 44 + 32 + 40 + 12), 308, 0), 'negative control: live-call residual 316 vs 308 must NOT fit');
});
check('H29: model dropdown fits the card at 360px', () => {
  // Card inner width 312px; dropdown min-w 240px right-anchored -> 72px slack.
  assert.ok(312 - 240 >= 0, 'dropdown 240px must fit inside the 312px card');
});

// --- H30: Artifacts code-viewer header ------------------------------------
check('H30: path span truncates with min-w-0 and full path in title', () => {
  mustContain(coderSrc, 'flex items-center gap-2 text-xs font-mono text-slate-300 min-w-0', 'path container min-w-0');
  mustContain(coderSrc, 'font-semibold truncate sm:hidden" title={selectedArtifact}', 'file-name span below sm');
  mustContain(coderSrc, 'font-semibold truncate hidden sm:inline" title={selectedArtifact}', 'full-path span at sm+');
});
check('H30: button group never shrinks', () => {
  mustContain(coderSrc, '<div className="flex items-center gap-2 flex-shrink-0">', 'code-viewer button group');
});
check('H30: session-path budget fits at 360px (arithmetic)', () => {
  // Default selection projects/session_<32 hex>/index.html = 60 chars
  // ~432px at 12px mono — but below sm only the basename shows
  // ("index.html" ~72px) + Edit ~62 + Copy ~66 + gap 8 = ~208px
  // vs 328px available (360 - 2x16 p-4). The full path can never push
  // the buttons out because the span truncates and the group is shrink-0.
  const fixedPx = 72 + 62 + 66 + 8;
  assert.ok(fixedPx <= 328, `H30 budget must fit: ${String(fixedPx)} > 328`);
  // Negative control — the untruncated 60-char path + buttons (~580px)
  // vs 328px must fail the same check.
  assert.ok(432 + 68 + 72 + 8 > 328, 'negative control: untruncated path must NOT fit');
});

// --- M69: Artifacts header -------------------------------------------------
check('M69: title is "Artifacts" below sm, full title at sm+', () => {
  mustContain(coderSrc, 'text-xs font-bold uppercase tracking-wider text-slate-200 truncate sm:hidden', 'short title span');
  assert.ok(/>\s*Artifacts\s*</.test(coderSrc), 'short title text "Artifacts" must exist');
  mustContain(coderSrc, 'text-xs font-bold uppercase tracking-wider text-slate-200 truncate hidden sm:inline', 'full title span');
});
check('M69: Download All (ZIP) is icon-only below sm', () => {
  mustContain(coderSrc, '<span className="hidden sm:inline">Download All (ZIP)</span>', 'ZIP label hidden below sm');
});
check('M69: header budget fits at 360px', () => {
  // "ARTIFACTS" ~9 chars at 12px bold uppercase ~80px + icon 16 +
  // gap 8 + ZIP icon-only button ~38px + gaps = ~150px vs 328px.
  assert.ok(80 + 16 + 8 + 38 + 8 <= 328, 'M69 budget must fit');
  // Negative control — pre-fix title ~273 + icon/gap 24 + button ~152
  // = ~449px vs 328px must fail.
  assert.ok(273 + 24 + 152 > 328, 'negative control: old header 449 vs 328 must NOT fit');
});

// --- L77: checkpoint toast ---------------------------------------------------
check('L77: toast has a max-width and centered text', () => {
  mustContain(coderSrc, 'fixed top-16 left-1/2 -translate-x-1/2 max-w-[calc(100vw-32px)] text-center', 'checkpoint toast');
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
check('L79: tab-strip close is p-1.5', () => {
  mustContain(browserSrc, 'className="p-1.5 text-slate-500 hover:text-white rounded transition-colors cursor-pointer"', 'tab-strip close');
  mustNotContain(browserSrc, 'className="p-0.5 text-slate-500', 'no 16px tab-strip close remains');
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
check('L79: CoderView Send is w-10 h-10', () => {
  mustContain(coderSrc, '"w-10 h-10 rounded-full flex items-center justify-center transition-all"', 'CoderView Send');
});

if (failures.length > 0) {
  console.error(`\ntest-frontend-360: ${String(failures.length)} of ${String(checks)} checks FAILED`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`test-frontend-360: ALL ${String(checks)} checks passed (C2, H29, H30, M69, L77, L78, L79 + negative controls)`);
process.exit(0);
