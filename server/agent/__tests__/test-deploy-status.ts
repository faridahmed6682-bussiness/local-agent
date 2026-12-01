// Deploy status — githubConnected must reflect the stored one-click token.
//
// Run: npx tsx server/agent/__tests__/test-deploy-status.ts
// Exit 0 on pass, non-zero on failure.
//
// Regression: deployStatus() used to read only process.env.GITHUB_TOKEN,
// so GET /api/deploy/status said "GitHub NOT connected" right after a
// successful Connect GitHub (OAuth), while the actual push
// (resolveGitHubToken -> getGitHubToken) would have used the stored token.
// The status must agree with the deploy path: connected when EITHER the
// stored OAuth/PAT token exists OR GITHUB_TOKEN is set.
//
// No live GitHub needed. The stored-token case crafts a real AES-256-GCM
// token file with a known test-only encryption key (never a real token)
// and removes it again afterwards; a pre-existing token file, if any, is
// backed up and restored.

import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const TEST_KEY_HEX = '11'.repeat(32); // 64 hex chars, test-only encryption key
const FAKE_TOKEN = 'gho_test-fake-token-for-deploy-status-test';
const DATA_DIR = path.resolve(process.cwd(), 'data');
const TOKEN_FILE = path.join(DATA_DIR, 'github-token.enc.json');

process.env.GITHUB_TOKEN_ENCRYPTION_KEY = TEST_KEY_HEX;

const { deployStatus } = await import('../deployService.ts');

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function encryptFakeToken(): { iv: string; tag: string; data: string } {
  const key = Buffer.from(TEST_KEY_HEX, 'hex');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(FAKE_TOKEN, 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

async function writeStoredToken(): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const file = {
    ...encryptFakeToken(),
    meta: { source: 'oauth', login: 'test-user', createdAt: new Date().toISOString() },
  };
  await fs.writeFile(TOKEN_FILE, JSON.stringify(file, null, 2), { mode: 0o600 });
}

async function removeStoredToken(): Promise<void> {
  await fs.unlink(TOKEN_FILE).catch(() => undefined);
}

function setEnv(name: string, value: string | undefined): void {
  // Empty string is falsy everywhere these vars are read (Boolean(...) /
  // `if (envToken)`), so it is equivalent to unset for the checks below
  // and avoids the dynamic-delete lint rule.
  process.env[name] = value === undefined ? '' : value;
}

// Save / restore ambient state so the test never leaks into the repo.
const savedEnv: Record<string, string | undefined> = {
  GITHUB_TOKEN: process.env.GITHUB_TOKEN,
  RENDER_DEPLOY_HOOK_URL: process.env.RENDER_DEPLOY_HOOK_URL,
  RENDER_API_KEY: process.env.RENDER_API_KEY,
  RENDER_SERVICE_URL: process.env.RENDER_SERVICE_URL,
};
let backupTokenFile: string | null = null;
try {
  backupTokenFile = await fs.readFile(TOKEN_FILE, 'utf-8');
} catch {
  backupTokenFile = null;
}

try {
  await check('env token set, no stored file -> connected', async () => {
    await removeStoredToken();
    setEnv('GITHUB_TOKEN', 'ghp_test-env-token');
    const s = await deployStatus();
    assert.strictEqual(s.githubConnected, true);
  });

  await check('no env token, no stored file -> not connected', async () => {
    await removeStoredToken();
    setEnv('GITHUB_TOKEN', undefined);
    const s = await deployStatus();
    assert.strictEqual(s.githubConnected, false);
  });

  await check('stored OAuth token, no env token -> connected (regression)', async () => {
    setEnv('GITHUB_TOKEN', undefined);
    await writeStoredToken();
    const s = await deployStatus();
    assert.strictEqual(s.githubConnected, true);
  });

  await check('other flags still reflect env vars only', async () => {
    await removeStoredToken();
    setEnv('GITHUB_TOKEN', undefined);
    setEnv('RENDER_DEPLOY_HOOK_URL', 'https://api.render.com/deploy/srv-test?key=test');
    setEnv('RENDER_API_KEY', undefined);
    setEnv('RENDER_SERVICE_URL', undefined);
    const s = await deployStatus();
    assert.strictEqual(s.githubConnected, false);
    assert.strictEqual(s.deployHookConfigured, true);
    assert.strictEqual(s.renderApiConfigured, false);
    assert.strictEqual(s.serviceUrlConfigured, false);
    setEnv('RENDER_DEPLOY_HOOK_URL', undefined);
    const s2 = await deployStatus();
    assert.strictEqual(s2.deployHookConfigured, false);
  });
} finally {
  // Restore ambient state.
  for (const [k, v] of Object.entries(savedEnv)) setEnv(k, v);
  await removeStoredToken();
  if (backupTokenFile !== null) {
    await fs.writeFile(TOKEN_FILE, backupTokenFile, { mode: 0o600 });
  }
}

if (failures.length > 0) {
  console.error(`deploy-status: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`deploy-status: all ${String(checks)} checks passed`);
