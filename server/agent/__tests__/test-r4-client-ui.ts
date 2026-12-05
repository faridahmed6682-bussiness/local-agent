// Final audit Round 4, slice S05 (client UI) + S01 F7 (redeploy race
// recovery via the pairings list).
//
// Run: npx tsx server/agent/__tests__/test-r4-client-ui.ts
// Exit 0 on pass, non-zero on failure.
//
// Static audit: reads the client + server sources and asserts the R4
// fixes are present. Behavioural where the code allows it without a
// DOM: resolveTrapTarget (pure function) still wraps correctly, and
// the pair-response / adopt shapes are checked against the server
// sources. The headless 360px proof (check-360-r4.mjs, adapted from
// the R3 harness) exercises the same fixes in a real browser:
// pairings list renders + shows this browser as Owner, stacked-Escape
// and single-modal Tab still hold, backdrop click closes Secrets, the
// Deploy wake-up stub shows a friendly message, and the shell has no
// horizontal overflow at 360px.
//
// S05 H1 — "Pair this browser" cannot give a second browser owner
//   access; the adopt-owner endpoint had no UI at all. Also closes
//   S01 F7 (first-pair-wins redeploy race with no owner recovery).
// S05 M1 — focus trap has no topmost guard: stacked modals break Tab.
// S05 M2 — fullscreen live-browser panel (z-[100]) sits above every
//   modal (z-50): an agent question opens invisibly behind it.
// S05 L1 — find-bar Escape double-fires with a modal's Escape.
// S05 L2 — backdrop-click close missing on Secrets/Logs/Tools/Ask.
// S05 L3 — SecretsModal fallback #1 unreachable in coding/general mode.
// S05 L4 — DeployButton parses deploy-start JSON before checking res.ok.

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveTrapTarget } from '../../../src/lib/useModalKeyboard';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '../../../src');

function read(rel: string): string {
  return fs.readFileSync(path.join(SRC, rel), 'utf8');
}

const HOOK = read('lib/useModalKeyboard.ts');
const SERVER_AUTH = read('lib/serverAuth.ts');
const SETTINGS = read('components/SettingsModal.tsx');
const PANEL = read('components/LiveBrowserPanel.tsx');
const SECRETS = read('components/SecretsModal.tsx');
const LOGS = read('components/LogsModal.tsx');
const TOOLS = read('components/ToolsModal.tsx');
const ASK = read('components/AskQuestionModal.tsx');
const DEPLOY = read('components/DeployButton.tsx');
const APP = read('App.tsx');
const SERVER = fs.readFileSync(path.join(HERE, '../../../server.ts'), 'utf8');

const MODAL_FILES: Array<[string, string]> = [
  ['AgentPanel', read('components/AgentPanel.tsx')],
  ['AskQuestionModal', ASK],
  ['Dashboard', read('components/Dashboard.tsx')],
  ['DeployButton', DEPLOY],
  ['FirebaseConnectButton', read('components/FirebaseConnectButton.tsx')],
  ['FirebaseModal', read('components/FirebaseModal.tsx')],
  ['GitHubConnectButton', read('components/GitHubConnectButton.tsx')],
  ['GitHubSyncModal', read('components/GitHubSyncModal.tsx')],
  ['LogsModal', LOGS],
  ['PWAInstallButton', read('components/PWAInstallButton.tsx')],
  ['SecretsModal', SECRETS],
  ['SettingsModal', SETTINGS],
  ['SidebarDrawer', read('components/SidebarDrawer.tsx')],
  ['ToolsModal', TOOLS],
];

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

function assertPresent(haystack: string, needle: string, where: string): void {
  assert.ok(haystack.includes(needle), `${where} is missing ${JSON.stringify(needle)}`);
}

function assertAbsent(haystack: string, needle: string, where: string): void {
  assert.ok(!haystack.includes(needle), `${where} must not contain ${JSON.stringify(needle)}`);
}

// Fake focusable elements for the pure trap decision: only identity
// matters, so plain objects cast to HTMLElement suffice.
function fakeEls(n: number): HTMLElement[] {
  return Array.from({ length: n }, () => ({}) as unknown as HTMLElement);
}

// --- S05 H1: the pair flow tells the truth, and the pairings list exists ---
check('S05 H1: POST /api/auth/pair returns the pairing id + isOwner', () => {
  assertPresent(SERVER, 'res.json({ success: true, pairingId, isOwner: isOwnerPairing(pairingId) })', 'pair response');
  assertPresent(SERVER, 'isOwnerPairing', 'pair handler owner check');
});
check('S05 H1: GET /api/auth/me reports the caller’s own pairing + owner state', () => {
  assertPresent(SERVER, "app.get('/api/auth/me'", 'auth/me route');
  assertPresent(SERVER, 'res.json({ pairingId, isOwner: pairingId !== null && isOwnerPairing(pairingId) })', 'auth/me body');
});
check('S05 H1: serverAuth has the pairings-list + adopt API (lock removed 2026-12-05 — no token half)', () => {
  // SERVER LOCK REMOVED (2026-12-05, user order): pairServerTokenDetailed
  // is deleted with the token half — the pair endpoints stay server-side
  // but nothing in the client invokes them for locking.
  assertAbsent(SERVER_AUTH, 'pairServerTokenDetailed', 'detailed pair fn must be gone with the lock');
  assertAbsent(SERVER_AUTH, 'nexus_server_token', 'stored server token must be gone with the lock');
  assertAbsent(SERVER_AUTH, 'installServerAuthFetch', 'fetch wrapper must be gone with the lock');
  assertPresent(SERVER_AUTH, 'fetchPairings', 'pairings list fetch');
  assertPresent(SERVER_AUTH, 'adoptPairing', 'adopt fn');
  assertPresent(SERVER_AUTH, 'fetchOwnPairingStatus', 'own pairing status fetch');
  assertPresent(SERVER_AUTH, 'getOwnPairingId', 'own pairing id accessor');
  assertPresent(SERVER_AUTH, "fetch('/api/auth/pairings')", 'pairings endpoint');
  assertPresent(SERVER_AUTH, "adopt-owner", 'adopt endpoint');
  assertPresent(SERVER_AUTH, "throw new Error('not-owner')", 'non-owner 403 is distinguishable');
});
check('S05 H1: Settings renders the Paired browsers list with Adopt', () => {
  assertPresent(SETTINGS, 'Paired browsers', 'pairings list heading');
  assertPresent(SETTINGS, 'fetchPairings()', 'list load');
  assertPresent(SETTINGS, 'Adopt as owner', 'adopt button');
  assertPresent(SETTINGS, 'adopt(p.id)', 'adopt call');
  assertPresent(SETTINGS, 'This browser', 'own-browser tag');
  assertPresent(SETTINGS, 'Only an owner browser can manage pairings', 'non-owner note');
  assertPresent(SETTINGS, 'Adopted browsers get owner access immediately', 'adopted-browser note');
});
check('S05 H1: the pairings list shows truncated ids + owner state + last-seen, never tokens', () => {
  assertPresent(SETTINGS, 'p.id.slice(0, 8)', 'truncated id render');
  assertAbsent(SETTINGS, 'title={p.id}', 'no full id in a title');
  assertPresent(SETTINGS, 'last seen {relativeTime(p.lastSeenAt)}', 'last-seen render');
});
check('S05 H1: the Pair button no longer promises owner access it cannot give', () => {
  assertAbsent(SETTINGS, 'Claim owner access for this browser', 'old owner promise');
  assertAbsent(SETTINGS, 'Paired — reloading…', 'old blind success label');
  assertPresent(SETTINGS, 'Paired — not an owner yet', 'honest non-owner label');
  assertPresent(SETTINGS, 'done-nonowner', 'non-owner pair state');
  assertPresent(SETTINGS, 'needs adopting from your owner browser', 'adopt remedy in the button');
  assertPresent(SETTINGS, 'No server token saved', 'empty-token state');
});
check('S05 H1: the cookie-store 403 sends a paired browser to adoption, not back to Pair', () => {
  assertPresent(SERVER, 'The owner can adopt this browser from Settings → Paired browsers on an owner browser.', 'adopt remedy in the 403');
  assertPresent(SERVER, 'Pair this browser first — stored sign-in cookies need a pairing. Settings → Pair this browser.', 'unpaired browsers still get the pair advice');
});

// --- S05 M1: Tab trap has the topmost guard ---
check('S05 M1: the Tab branch checks the topmost modal before trapping', () => {
  const tabBranch = HOOK.slice(
    HOOK.indexOf("if (e.key === 'Tab')"),
    HOOK.indexOf("if (e.key === 'Escape')"),
  );
  assert.ok(tabBranch.length > 0, 'Tab branch not found');
  assertPresent(tabBranch, 'openModals[openModals.length - 1] !== entry', 'Tab topmost guard');
  // The guard must come before the trap acts: it is the first thing
  // the Tab branch does after opening.
  assert.ok(
    tabBranch.indexOf('openModals[openModals.length - 1] !== entry') < tabBranch.indexOf('collectFocusable(dlg)'),
    'Tab topmost guard must precede the trap',
  );
});
check('S05 M1 (no regression): single-modal Tab cycling still wraps both ways', () => {
  const els = fakeEls(3);
  assert.strictEqual(resolveTrapTarget(els, els[2], false), els[0]);
  assert.strictEqual(resolveTrapTarget(els, els[0], true), els[2]);
  assert.strictEqual(resolveTrapTarget(els, els[1], false), null);
  assert.strictEqual(resolveTrapTarget(els, els[1], true), null);
});
check('S05 M1 (no regression): Escape topmost guard untouched', () => {
  assertPresent(HOOK, 'openModals[openModals.length - 1] !== entry', 'Escape topmost guard');
  assertPresent(HOOK, 'e.stopImmediatePropagation()', 'later document listeners blocked');
});

// --- S05 M2: modals render above the fullscreen live-browser panel ---
check('S05 M2: every full-screen modal backdrop is above the fullscreen panel', () => {
  for (const [name, src] of MODAL_FILES) {
    assertPresent(src, 'fixed inset-0 z-[110]', `${name} backdrop layer`);
    assertAbsent(src, 'fixed inset-0 z-50', `${name} must not keep the old z-50 backdrop`);
  }
});
check('S05 M2: the fullscreen panel stays below the modals; the lock screen is gone (lock removed 2026-12-05)', () => {
  assertPresent(PANEL, 'fixed inset-0 z-[100]', 'fullscreen panel layer');
  assertPresent(PANEL, 'R4 S05 M2', 'layering contract comment');
  assertAbsent(read('main.tsx'), "from './components/ServerLock", 'no lock screen import anymore');
  assertAbsent(read('main.tsx'), '<ServerLock', 'no lock screen element mounted anymore');
  assertAbsent(read('main.tsx'), 'installServerAuthFetch', 'no auth fetch wrapper installed anymore');
});
check('S05 M2 (no regression): the panel’s own fullscreen Escape still exits fullscreen', () => {
  assertPresent(PANEL, "if (e.key === 'Escape') setIsFullscreen(false)", 'fullscreen Escape');
});

// --- S05 L1: find-bar Escape cannot double-fire with a modal’s Escape ---
check('S05 L1: the find input’s Escape stops propagation', () => {
  assertPresent(PANEL, "if (e.key === 'Escape') { e.stopPropagation(); void handleFindClose(); return; }", 'find Escape stopPropagation');
});

// --- S05 L2: backdrop-click close on the four missing dialogs ---
for (const [name, src, closeExpr] of [
  ['SecretsModal', SECRETS, 'onClick={onClose}>'],
  ['LogsModal', LOGS, 'onClick={onClose}>'],
  ['ToolsModal', TOOLS, 'onClick={onClose}>'],
  ['AskQuestionModal', ASK, 'onClick={onSkip}>'],
] as const) {
  check(`S05 L2: ${name} closes on backdrop click`, () => {
    assertPresent(src, closeExpr, `${name} backdrop click`);
    assertPresent(src, 'onClick={(e) => { e.stopPropagation(); }}', `${name} card stops propagation`);
  });
}

// --- S05 L3: SecretsModal fallback order is per-mode ---
check('S05 L3: SecretsModal takes a per-mode fallback order (default Settings-first)', () => {
  assertPresent(SECRETS, 'fallbackFocusSelector?: string | string[]', 'fallback prop');
  assertPresent(SECRETS, 'fallbackFocusSelector ?? [', 'default order when the caller passes none');
});
check('S05 L3: the coding branch passes More-first, the fallback branch Settings-first', () => {
  assertPresent(APP, "fallbackFocusSelector={['[aria-label=\"More actions\"]', '[aria-label=\"Settings (সেটিংস: এপিআই সিক্রেটস ও গিটহাব)\"]']}", 'coding-branch More-first order');
  assertPresent(APP, "fallbackFocusSelector={['[aria-label=\"Settings (সেটিংস: এপিআই সিক্রেটস ও গিটহাব)\"]', '[aria-label=\"More actions\"]']}", 'fallback-branch Settings-first order');
});

// --- S05 L4: DeployButton checks res.ok / content-type before parsing ---
check('S05 L4: deploy-start checks status + content-type before res.json()', () => {
  const deployFn = DEPLOY.slice(
    DEPLOY.indexOf('const deploy = async () => {'),
    DEPLOY.indexOf('const stageLabel'),
  );
  assert.ok(deployFn.length > 0, 'deploy() not found');
  assertPresent(deployFn, "contentType.includes('application/json')", 'content-type gate');
  // The parse is content-type gated (and .catch-guarded) BEFORE the
  // status is consulted, so a Render wake-up HTML page can never throw
  // a raw SyntaxError out of res.json() — the old shape parsed first
  // and checked res.ok second.
  assert.ok(
    deployFn.indexOf("contentType.includes('application/json')") < deployFn.indexOf('await res.json()'),
    'content-type gate precedes the JSON parse in deploy()',
  );
  assertAbsent(deployFn, 'const data = (await res.json()) as DeployStartResponse;', 'old parse-before-check shape is gone');
  assertPresent(deployFn, 'if (!res.ok) throw new Error(data?.error || deployWakingMessage);', 'non-OK start surfaces the server error or the wake-up message');
  assertPresent(deployFn, 'The server is waking up — please try again in a few seconds.', 'wake-up message');
  assertPresent(deployFn, "typeof data.jobId !== 'string'", 'non-JSON answer is rejected, not parsed as a job');
});
check('S05 L4 (no regression): the poll tick still checks r.ok first', () => {
  assertPresent(DEPLOY, 'if (!r.ok) {', 'poll tick ok check');
});

// ---------------------------------------------------------------------------
if (failures.length > 0) {
  console.error(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`FAIL ${f}`);
  process.exit(1);
}
console.log(`${String(checks)}/${String(checks)} checks passed`);
