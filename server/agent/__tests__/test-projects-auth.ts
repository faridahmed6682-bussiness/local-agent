// /projects dotfile/secret deny-list (C1, 2026-12-02): the fallback
// handler used to serve any file inside projects/ — including .env,
// google-services.json and *.pem — to anyone with a guessable session
// id. isForbiddenProjectFile is the deny check the handler now applies.
// (SERVER LOCK REMOVED 2026-12-05, user order: the requireServerAuth
// gate that used to sit on the whole /projects mount is gone; the
// deny-list + ownership checks below are what still protect secrets.)
//
// Run: npx tsx server/agent/__tests__/test-projects-auth.ts
// Exit 0 on pass, non-zero on failure.

import assert from 'node:assert';

// SERVER LOCK REMOVED (2026-12-05): no SERVER_AUTH_TOKEN is needed to
// import server.ts anymore — the token is never initialised.

const { isForbiddenProjectFile, PROJECT_SECRET_FILE_NAMES } = await import('../../../server.ts');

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

// The deny-list the download endpoints use must be the same list here —
// a secret the ZIP path denies must not leak through the direct path.
check('deny-list matches the download endpoints', () => {
  for (const name of ['.secrets.json', '.env', '.env.local', '.env.production', '.nexus_sticky_key.json', '.server-auth-token', 'google-services.json']) {
    assert.ok(PROJECT_SECRET_FILE_NAMES.has(name), `deny-list must include ${name}`);
  }
});

const FORBIDDEN = [
  '.env',
  'session_123/.env',
  '.secrets.json',
  'session_123/.secrets.json',
  'google-services.json',
  'session_123/google-services.json',
  '.server-auth-token',
  '.env.local',
  '.env.production',
  '.nexus_sticky_key.json',
  'key.pem',
  'session_123/key.pem',
  'cert.key',
  'session_123/cert.key',
  '.git/config',
  'a/.hidden/b.txt',
  '.well-known/secret.txt',
];

for (const p of FORBIDDEN) {
  check(`forbidden: ${p}`, () => {
    assert.strictEqual(isForbiddenProjectFile(p), true, `${p} must never be served`);
  });
}

const ALLOWED = [
  'index.html',
  'session_123/index.html',
  'app.js',
  'styles.css',
  'manifest.webmanifest',
  'sw.js',
  'images/logo.png',
  'foo.min.js',
  'data.json',
  'session_123/page.html',
];

for (const p of ALLOWED) {
  check(`allowed: ${p}`, () => {
    assert.strictEqual(isForbiddenProjectFile(p), false, `${p} must stay servable`);
  });
}

if (failures.length > 0) {
  console.error(`projects-auth: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`projects-auth: all ${String(checks)} checks passed`);
