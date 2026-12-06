// F4 shop post-merge type gate (2026-12-06): automatic deterministic
// type gate right after code generation, before preview.
//
// Covers (live shop session session_f9d47627: 25 TS errors — `products`
// typed `{}`, `promoCode` / `cartDiscount` consumed by CartDrawer.tsx
// but missing from ShopContextValue — yet preview reported OK):
//   A. runPostMergeTypeGate fires on a fixture whose ShopContextValue
//      lacks a field the consumer reads (TS2339), naming the field.
//   B. The same fixture with the fields added passes the gate.
//   C. A malformed tsconfig.json is a gate FAILURE (never a silent
//      fallback to non-strict defaults).
//   D. Hook point: verifyBuiltSite returns the type-gate failure BEFORE
//      verify_live_preview runs — the brief names the type error and
//      contains no preview/fetch failure, proving preview never ran.
//   E. A session with no code files at all passes (plain-HTML sites
//      are not blocked by the gate).
//
// Repo style: standalone `npx tsx server/agent/__tests__/test-shop-type-gate.ts`,
// node:assert, temp cwd, env before import. Run from the repo root.
// No live services, no real npm: fixtures are tiny session dirs; the
// gate uses the dependency-free in-process checker, so nothing here
// touches the network. TMPDIR under home — never /tmp.
import assert from 'node:assert';
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Env is read at call time by some imported modules — set inert test values
// before the imports (same pattern as test-fresh-session-isolation.ts).
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = 'test-token';
process.env.RENDER_API_KEY = 'test-token';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.NODE_ENV = 'test';
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;

// Temp cwd under home (TMPDIR under home — never /tmp).
const tmpBase = process.env.TMPDIR && path.isAbsolute(process.env.TMPDIR) ? process.env.TMPDIR : os.homedir();
const tmp = await fsp.mkdtemp(path.join(tmpBase, 'shop-type-gate-'));
await fsp.mkdir(path.join(tmp, 'projects'), { recursive: true });
process.chdir(tmp);

const { runPostMergeTypeGate } = await import('../typeGate.ts');
const { verifyBuiltSite } = await import('../apiOrchestrator.ts');
const { clearProjectCheckCache } = await import('../projectTypeCheck.ts');

const failures: string[] = [];
let total = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  total++;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (e) {
    failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
    console.log(`  FAIL: ${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
function summary(): void {
  if (failures.length) {
    console.error(`\nFAIL (${String(failures.length)}/${String(total)}):\n${failures.join('\n')}`);
    process.exit(1);
  }
  console.log(`\nPASS: ${String(total)} checks`);
}

const PKG_JSON = JSON.stringify(
  {
    name: 'shop-fixture',
    private: true,
    type: 'module',
    dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' },
  },
  null,
  2,
);

// Scaffold-shaped tsconfig (strict:true, like ensureScaffold's template).
const TSCONFIG_JSON = JSON.stringify(
  {
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'bundler',
      jsx: 'react-jsx',
      strict: true,
      esModuleInterop: true,
      skipLibCheck: true,
      noEmit: true,
      isolatedModules: true,
    },
    include: ['src'],
  },
  null,
  2,
);

// Live-failure shape: ShopContextValue declares products + addToCart
// only; the consumer reads promoCode + cartDiscount too.
const SHOP_CONTEXT_BROKEN = `import { createContext, useContext, type ReactNode } from 'react';

export interface ShopContextValue {
  products: { id: string; name: string; price: number }[];
  addToCart: (id: string) => void;
}

const ShopContext = createContext<ShopContextValue | null>(null);

export function ShopProvider({ children }: { children: ReactNode }) {
  const value: ShopContextValue = { products: [], addToCart: () => {} };
  return <ShopContext.Provider value={value}>{children}</ShopContext.Provider>;
}

export function useShop(): ShopContextValue {
  const ctx = useContext(ShopContext);
  if (!ctx) throw new Error('useShop must be used within ShopProvider');
  return ctx;
}
`;

const SHOP_CONTEXT_FIXED = SHOP_CONTEXT_BROKEN.replace(
  `export interface ShopContextValue {
  products: { id: string; name: string; price: number }[];
  addToCart: (id: string) => void;
}`,
  `export interface ShopContextValue {
  products: { id: string; name: string; price: number }[];
  addToCart: (id: string) => void;
  promoCode: string;
  cartDiscount: number;
}`,
).replace(
  'const value: ShopContextValue = { products: [], addToCart: () => {} };',
  "const value: ShopContextValue = { products: [], addToCart: () => {}, promoCode: '', cartDiscount: 0 };",
);

const CART_DRAWER = `import { useShop } from '../context/ShopContext';

export function CartDrawer() {
  const { promoCode, cartDiscount } = useShop();
  return <div>{promoCode} {cartDiscount}</div>;
}
`;

const MAIN_TSX = `import { ShopProvider } from './context/ShopContext';
import { CartDrawer } from './components/CartDrawer';

export function App() {
  return (
    <ShopProvider>
      <CartDrawer />
    </ShopProvider>
  );
}
`;

async function writeShopFixture(sessionId: string, contextSrc: string): Promise<string> {
  const dir = path.join(tmp, 'projects', sessionId);
  await fsp.mkdir(path.join(dir, 'src', 'context'), { recursive: true });
  await fsp.mkdir(path.join(dir, 'src', 'components'), { recursive: true });
  await fsp.writeFile(path.join(dir, 'package.json'), PKG_JSON);
  await fsp.writeFile(path.join(dir, 'tsconfig.json'), TSCONFIG_JSON);
  await fsp.writeFile(path.join(dir, 'src', 'context', 'ShopContext.tsx'), contextSrc);
  await fsp.writeFile(path.join(dir, 'src', 'components', 'CartDrawer.tsx'), CART_DRAWER);
  await fsp.writeFile(path.join(dir, 'src', 'main.tsx'), MAIN_TSX);
  return dir;
}

// ---------------------------------------------------------------- (A)
const brokenDir = await writeShopFixture('sess-type-gate-broken', SHOP_CONTEXT_BROKEN);
await check('gate fires on ShopContextValue missing a consumed field', async () => {
  clearProjectCheckCache();
  const res = await runPostMergeTypeGate(brokenDir);
  assert.equal(res.ok, false, 'broken fixture must fail the gate');
  assert.ok(res.filesChecked >= 3, `expected >=3 files checked, got ${String(res.filesChecked)}`);
  assert.ok(res.brief.includes('promoCode'), `brief must name the missing field promoCode: ${res.brief}`);
  assert.ok(res.brief.includes('Type gate failed'), `brief must carry the gate marker: ${res.brief}`);
  assert.ok(
    res.issues.some((i) => i.code === 'TS2339' && i.message.includes('promoCode')),
    `expected a TS2339 issue naming promoCode, got: ${JSON.stringify(res.issues)}`,
  );
});

// ---------------------------------------------------------------- (B)
const fixedDir = await writeShopFixture('sess-type-gate-fixed', SHOP_CONTEXT_FIXED);
await check('gate passes on consistent types', async () => {
  clearProjectCheckCache();
  const res = await runPostMergeTypeGate(fixedDir);
  assert.equal(res.ok, true, `fixed fixture must pass the gate: ${res.brief}`);
  assert.ok(res.filesChecked >= 3, `expected >=3 files checked, got ${String(res.filesChecked)}`);
  assert.deepEqual(res.issues, []);
});

// ---------------------------------------------------------------- (C)
await check('malformed tsconfig.json is a gate failure', async () => {
  clearProjectCheckCache();
  await fsp.writeFile(path.join(fixedDir, 'tsconfig.json'), '{ "compilerOptions": { "strict": true, ');
  const res = await runPostMergeTypeGate(fixedDir);
  assert.equal(res.ok, false, 'malformed tsconfig must fail the gate');
  assert.ok(res.tsconfigError, 'tsconfigError must be set');
  assert.ok(res.brief.includes('tsconfig.json'), `brief must name tsconfig.json: ${res.brief}`);
  assert.ok(!res.brief.includes('promoCode'), 'tsconfig failure must not be confused with a type error');
});

// ---------------------------------------------------------------- (D)
await check('verifyBuiltSite fails at the type gate BEFORE preview', async () => {
  clearProjectCheckCache();
  const sessionId = 'sess-type-gate-hook';
  await writeShopFixture(sessionId, SHOP_CONTEXT_BROKEN);
  const verification = await verifyBuiltSite(
    `/projects/${sessionId}/index.html`,
    () => {},
    { sessionId },
  );
  assert.equal(verification.ok, false, 'verifyBuiltSite must fail on the broken fixture');
  assert.equal(verification.deterministicFailure, true, 'type-gate failure is deterministic (a repair round may be spent on it)');
  assert.ok(verification.brief.includes('Type gate failed'), `brief must be the type-gate brief: ${verification.brief}`);
  assert.ok(verification.brief.includes('promoCode'), `brief must name promoCode: ${verification.brief}`);
  // Preview never ran: no fetch/preview failure wording in the brief.
  assert.ok(!verification.brief.toLowerCase().includes('fetch error'), `preview must not have run: ${verification.brief}`);
  assert.ok(!verification.brief.includes('Preview OK'), `preview must not have run: ${verification.brief}`);
});

// ---------------------------------------------------------------- (E)
await check('session with no code files passes the gate', async () => {
  clearProjectCheckCache();
  const dir = path.join(tmp, 'projects', 'sess-type-gate-html');
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'index.html'), '<!DOCTYPE html><html><head><title>Hi</title></head><body>Hi</body></html>');
  const res = await runPostMergeTypeGate(dir);
  assert.equal(res.ok, true, `plain-HTML session must pass the gate: ${res.brief}`);
  assert.equal(res.filesChecked, 0);
});

summary();
