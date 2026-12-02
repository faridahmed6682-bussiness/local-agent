// Browser driving-mode UI — no unnecessary text, direct taps, view mode.
//
// Run: npx tsx server/agent/__tests__/test-browser-driving-ui.ts
// Exit 0 on pass, non-zero on failure.
//
// Regression: the Browser tab showed developer-written instruction text
// ("You are driving — click the page, scroll, or use your keyboard
// (focus the frame first)."), a truncated Google cookie status sentence,
// and "Take over"/"Give back to agent" labels — and a finger drag on the
// frame did nothing (touch-none, no touch handlers), so the panel did
// not drive like a native browser. Driving mode now has icon-only
// controls, no instruction lines, a touch-drag → scroll handler, and a
// fullscreen view mode that hides all chrome.
//
// Static audit: reads the two component sources, strips comments and
// title="..." tooltips (tooltips are not visible screen text), then
// asserts the removed visible strings are gone and the new behaviour
// (touch handlers, view mode, fit-width, icon-only cookie header) is
// present. No live browser needed.

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PANEL = fs.readFileSync(
  path.join(HERE, '../../../src/components/LiveBrowserPanel.tsx'),
  'utf8',
);
const COOKIES = fs.readFileSync(
  path.join(HERE, '../../../src/components/GoogleCookieImport.tsx'),
  'utf8',
);

// Visible text only: drop line/block comments and title attributes
// (tooltips show on hover/long-press, never as screen text) — and
// aria-label attributes (R1 S05 M4: accessible names for icon-only
// buttons; like titles they are never rendered as screen text).
function visibleText(src: string): string {
  return src
    .replace(/\/\/.*$/gm, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/title="[^"]*"/g, '')
    .replace(/title=\{[^}]*\}/g, '')
    .replace(/aria-label="[^"]*"/g, '')
    .replace(/aria-label=\{[^}]*\}/g, '');
}

const panelVisible = visibleText(PANEL);
const cookiesVisible = visibleText(COOKIES);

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

function assertAbsent(haystack: string, needle: string, where: string): void {
  assert.ok(
    !haystack.includes(needle),
    `${where} still shows visible text ${JSON.stringify(needle)}`,
  );
}

function assertPresent(haystack: string, needle: string, where: string): void {
  assert.ok(
    haystack.includes(needle),
    `${where} is missing ${JSON.stringify(needle)}`,
  );
}

// --- Removed instruction / label text (visible text only) ---
for (const needle of [
  'You are driving',
  'focus the frame first',
  'Take over to click/type yourself',
  'Click the frame to focus it',
  'Type into the page',
  'Give back to agent',
  'Take over',
  'Give back',
  'Stream error',
  '4 tabs max',
]) {
  check(`LiveBrowserPanel shows no ${JSON.stringify(needle)}`, () => {
    assertAbsent(panelVisible, needle, 'LiveBrowserPanel');
  });
}

// No placeholder attribute anywhere in the panel (URL bar + type boxes).
check('LiveBrowserPanel has no placeholder attributes', () => {
  assertAbsent(PANEL, 'placeholder=', 'LiveBrowserPanel');
});

// --- Cookie header: icon only, no label, no truncatable status sentence ---
check('GoogleCookieImport header has no label text', () => {
  assertAbsent(cookiesVisible, 'Google সাইন-ইন', 'GoogleCookieImport');
});
check('GoogleCookieImport has no truncated status sentence', () => {
  assertAbsent(cookiesVisible, 'কোনো cookie সংরক্ষিত নেই', 'GoogleCookieImport');
  assertAbsent(COOKIES, 'truncate flex-1', 'GoogleCookieImport');
});

// --- Direct taps: touch drag scrolls, tap clicks (deferred to pointerup) ---
check('frame has touch-drag handlers', () => {
  assertPresent(PANEL, 'onPointerMove={handleFramePointerMove}', 'LiveBrowserPanel');
  assertPresent(PANEL, 'onPointerUp={handleFramePointerUp}', 'LiveBrowserPanel');
  assertPresent(PANEL, 'onPointerCancel={handleFramePointerCancel}', 'LiveBrowserPanel');
  assertPresent(PANEL, 'setPointerCapture', 'LiveBrowserPanel');
  assertPresent(PANEL, 'deltaY: Math.round(-dy)', 'LiveBrowserPanel');
});

// --- View mode + fit-width ---
check('fullscreen view mode hides chrome while driving', () => {
  assertPresent(PANEL, 'const isViewMode = isFullscreen && takenOver', 'LiveBrowserPanel');
  assertPresent(PANEL, '{!isViewMode && (', 'LiveBrowserPanel');
  assertPresent(PANEL, '{!isViewMode && <GoogleCookieImport />}', 'LiveBrowserPanel');
});
check('fit-width toggle exists and resizes the frame', () => {
  assertPresent(PANEL, 'const [fitWidth, setFitWidth] = useState(false)', 'LiveBrowserPanel');
  assertPresent(PANEL, 'w-full h-auto object-contain', 'LiveBrowserPanel');
});

if (failures.length > 0) {
  console.error(`browser-driving-ui: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`browser-driving-ui: all ${String(checks)} checks passed`);
