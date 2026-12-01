// GitHub push to a fresh EMPTY repo — getRef returns 409, not 404.
//
// Run: npx tsx server/agent/__tests__/test-github-push-empty-repo.ts
// Exit 0 on pass, non-zero on failure.
//
// Regression: deploy for repo "My-shop" failed with
// "Git Repository is empty. - https://docs.github.com/rest/git/refs#get-a-reference"
// because GitHub answers GET /repos/{owner}/{repo}/git/refs/heads/{branch}
// with HTTP 409 (not 404) when the repo has no commits yet, and the
// base-commit lookup in pushFilesToGitHub only swallowed 404.
//
// No live GitHub needed: global fetch is stubbed for the GitHub API
// (Octokit). The token + owner are passed directly to pushFilesToGitHub
// so no token lookup or login call runs.
//
// Cases: getRef 409 (empty repo) → push proceeds and creates the branch;
// getRef 404 (branch missing on a non-empty repo) → push still proceeds.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const TEST_GITHUB_TOKEN = 'ghp_test-fake-github-token';
const PUSHED_COMMIT_SHA = 'commit-sha-empty-repo';

// Env is read at module load by githubAuth.ts — set it before the import.
process.env.GITHUB_TOKEN = TEST_GITHUB_TOKEN;
process.env.SERVER_AUTH_TOKEN = '';

// Temp cwd — githubAuth.ts resolves its data path at module load.
const ORIGINAL_CWD = process.cwd();
const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-github-push-empty-repo-'));
process.chdir(TMP_DIR);

const { pushFilesToGitHub } = await import('../githubPush.ts');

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

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// ---------------------------------------------------------------------------
// fetch stub: GitHub API (Octokit). getRefStatus is switched per case.
// Every Git Data API write is recorded so the tests can assert the push
// ran to completion instead of dying on the base-commit lookup.
// ---------------------------------------------------------------------------
let getRefStatus = 409;
const calls: string[] = [];

const realFetch = globalThis.fetch;
globalThis.fetch = (input: unknown, init?: RequestInit): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const method = (init?.method || 'GET').toUpperCase();

  if (!url.startsWith('https://api.github.com/')) {
    return Promise.resolve(jsonResponse(404, { message: 'unexpected URL in test stub' }));
  }
  // Repo exists (empty) — ensureRepo finds it, no create.
  const repoGet = url.match(/^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)$/);
  if (repoGet && method === 'GET') {
    return Promise.resolve(jsonResponse(200, { html_url: `https://github.com/test-user/my-shop`, default_branch: 'main' }));
  }
  // Base-commit lookup: the case under test. (Octokit calls
  // /git/ref/heads/{branch} with the ref URL-encoded, so the raw URL
  // ends in "heads%2Fmain" — decode before matching.)
  const decodedUrl = decodeURIComponent(url);
  const refGet = decodedUrl.match(/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/git\/ref\/heads\/main$/);
  if (refGet && method === 'GET') {
    if (getRefStatus === 409) {
      return Promise.resolve(
        jsonResponse(409, {
          message: 'Git Repository is empty.',
          documentation_url: 'https://docs.github.com/rest/git/refs#get-a-reference',
        }),
      );
    }
    return Promise.resolve(jsonResponse(404, { message: 'Not Found' }));
  }
  if (/\/git\/blobs$/.test(url) && method === 'POST') {
    calls.push('blob');
    return Promise.resolve(jsonResponse(201, { sha: 'blob-x' }));
  }
  if (/\/git\/trees$/.test(url) && method === 'POST') {
    calls.push('tree');
    return Promise.resolve(jsonResponse(201, { sha: 'tree-x' }));
  }
  if (/\/git\/commits$/.test(url) && method === 'POST') {
    calls.push('commit');
    return Promise.resolve(
      jsonResponse(201, {
        sha: PUSHED_COMMIT_SHA,
        html_url: `https://github.com/test-user/my-shop/commit/${PUSHED_COMMIT_SHA}`,
      }),
    );
  }
  if (/\/git\/refs$/.test(url) && method === 'POST') {
    calls.push('createRef');
    return Promise.resolve(jsonResponse(201, {}));
  }
  return Promise.resolve(jsonResponse(404, { message: 'not found (test stub)' }));
};

try {
  await check('getRef 409 (empty repo) → push proceeds and creates the branch', async () => {
    getRefStatus = 409;
    calls.length = 0;
    const result = await pushFilesToGitHub({
      token: TEST_GITHUB_TOKEN,
      owner: 'test-user',
      repo: 'my-shop',
      branch: 'main',
      message: 'Deploy site from Nexus AI Studio',
      files: [{ repoPath: 'index.html', content: '<!doctype html><title>test</title>\n' }],
    });
    assert.strictEqual(result.branch, 'main');
    assert.strictEqual(result.filesPushed, 1);
    assert.strictEqual(result.commitSha, PUSHED_COMMIT_SHA);
    assert.deepStrictEqual(calls, ['blob', 'tree', 'commit', 'createRef']);
  });

  await check('getRef 404 (branch missing) → push still proceeds', async () => {
    getRefStatus = 404;
    calls.length = 0;
    const result = await pushFilesToGitHub({
      token: TEST_GITHUB_TOKEN,
      owner: 'test-user',
      repo: 'my-shop',
      branch: 'main',
      message: 'Deploy site from Nexus AI Studio',
      files: [{ repoPath: 'index.html', content: '<!doctype html><title>test</title>\n' }],
    });
    assert.strictEqual(result.branch, 'main');
    assert.strictEqual(result.filesPushed, 1);
    assert.deepStrictEqual(calls, ['blob', 'tree', 'commit', 'createRef']);
  });
} finally {
  globalThis.fetch = realFetch;
  process.chdir(ORIGINAL_CWD);
  await fs.rm(TMP_DIR, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`github-push-empty-repo: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`github-push-empty-repo: all ${String(checks)} checks passed`);
