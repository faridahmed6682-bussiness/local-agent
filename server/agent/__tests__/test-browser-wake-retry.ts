// Browser wake + retry tests — live-browser cold-start fix (2026-12-01).
//
// Run: npx tsx server/agent/__tests__/test-browser-wake-retry.ts
// Exit 0 on pass, non-zero on failure.
//
// Pins waitForWorkerReady() in server/agent/browserWorker.ts against a
// local stub worker (no real Render worker needed):
//   - already up -> true, fast
//   - down for the first hits, then up -> true (wake detected)
//   - never up -> false after the timeout, not a hang
//   - worker not configured -> false immediately (no pointless 90 s wait)
//
// The stub answers /health with a controllable status; every other path
// is a 404.

import assert from 'node:assert';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { waitForWorkerReady } from '../browserWorker.ts';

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

async function startStub(healthStatus: () => number): Promise<{ server: Server; url: string }> {
  const server = createServer((_req, res) => {
    const status = healthStatus();
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: status === 200, status: status === 200 ? 'up' : 'down' }));
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const port = (server.address() as AddressInfo).port;
  return { server, url: `http://127.0.0.1:${String(port)}` };
}

function close(server: Server): Promise<void> {
  return new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
}

async function main(): Promise<void> {
  const savedUrl = process.env.BROWSER_WORKER_URL;
  const savedKey = process.env.BROWSER_WORKER_KEY;

  // 1. Already up -> true, fast.
  {
    const { server, url } = await startStub(() => 200);
    try {
      process.env.BROWSER_WORKER_URL = url;
      process.env.BROWSER_WORKER_KEY = 'test-key';
      const started = Date.now();
      const ready = await waitForWorkerReady(10000, 500);
      check('already-up returns true', () => { assert.strictEqual(ready, true); });
      check('already-up is fast', () => { assert.ok(Date.now() - started < 5000, `took ${String(Date.now() - started)}ms`); });
    } finally {
      await close(server);
    }
  }

  // 2. Down for the first 2 hits, then up -> true (the wake is detected).
  {
    let hits = 0;
    const { server, url } = await startStub(() => {
      hits += 1;
      return hits <= 2 ? 503 : 200;
    });
    try {
      process.env.BROWSER_WORKER_URL = url;
      process.env.BROWSER_WORKER_KEY = 'test-key';
      const started = Date.now();
      const ready = await waitForWorkerReady(15000, 500);
      check('wakes-after-failures returns true', () => { assert.strictEqual(ready, true); });
      check('wakes-after-failures waits for the wake', () => { assert.ok(Date.now() - started >= 500, 'returned without polling'); });
      check('wakes-after-failures saw the early failures', () => { assert.ok(hits >= 3, `only ${String(hits)} hits`); });
    } finally {
      await close(server);
    }
  }

  // 3. Never up -> false after the timeout, not a hang.
  {
    const { server, url } = await startStub(() => 503);
    try {
      process.env.BROWSER_WORKER_URL = url;
      process.env.BROWSER_WORKER_KEY = 'test-key';
      const started = Date.now();
      const ready = await waitForWorkerReady(3000, 500);
      const elapsed = Date.now() - started;
      check('never-up returns false', () => { assert.strictEqual(ready, false); });
      check('never-up respects the timeout', () => { assert.ok(elapsed >= 2500 && elapsed < 8000, `elapsed ${String(elapsed)}ms`); });
    } finally {
      await close(server);
    }
  }

  // 4. Not configured -> false immediately.
  {
    delete process.env.BROWSER_WORKER_URL;
    delete process.env.BROWSER_WORKER_KEY;
    const started = Date.now();
    const ready = await waitForWorkerReady(90000, 5000);
    check('unconfigured returns false', () => { assert.strictEqual(ready, false); });
    check('unconfigured returns immediately', () => { assert.ok(Date.now() - started < 1000, `took ${String(Date.now() - started)}ms`); });
  }

  if (savedUrl === undefined) delete process.env.BROWSER_WORKER_URL;
  else process.env.BROWSER_WORKER_URL = savedUrl;
  if (savedKey === undefined) delete process.env.BROWSER_WORKER_KEY;
  else process.env.BROWSER_WORKER_KEY = savedKey;

  console.log(`\nbrowser-wake-retry: ${String(checks - failures.length)}/${String(checks)} checks passed`);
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
