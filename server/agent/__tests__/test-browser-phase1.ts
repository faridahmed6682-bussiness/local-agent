// Browser-parity Phase 1 — wake + smooth stream + keep-alive.
//
// Run: npx tsx server/agent/__tests__/test-browser-phase1.ts
// Exit 0 on pass, non-zero on failure.
//
// No live worker needed: global fetch is stubbed for /health + /frame,
// and the screencast proxy is tested against a fake worker WebSocket
// server on localhost (real HTTP server + real `ws` clients, same
// pattern as test-voice-live.ts). No key value ever reaches a browser
// client — the fake worker key is asserted absent from every message.
//
// Cases:
//   waitForWorkerReady — answers on the 3rd ping -> true; never answers
//     -> false within the timeout; unconfigured -> false immediately.
//   startLiveKeepAlive — touches /frame on an interval; stop() stops it;
//     3 consecutive failures stop it by itself.
//   buildWorkerStreamUrl — http -> ws, https -> wss, session id encoded.
//   liveScreencastProxy — hello + frame forwarded to the browser;
//     unauthenticated upgrade -> 401; worker WS down -> browser socket
//     closes (the panel falls back to SSE); no worker key in any browser
//     message; keep-alive starts on open and stops on close.

import assert from 'node:assert';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import { initServerAuth } from '../../auth.ts';

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function waitFor(
  cond: () => boolean,
  timeoutMs = 5000,
  label = 'condition',
): Promise<void> {
  const started = Date.now();
  while (!cond()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// Fake credentials — never real values.
const TEST_SERVER_TOKEN = 'test-server-token-0123456789abcdef0123456789';
const TEST_WORKER_KEY = 'fake-worker-key-for-tests-only';
const TEST_SESSION_ID = 'test-session-abc123';

// Env is read at call time by browserWorker (getWorkerConfig) and once
// by initServerAuth (server token) — set it before the imports.
process.env.BROWSER_WORKER_URL = 'http://127.0.0.1:1';
process.env.BROWSER_WORKER_KEY = TEST_WORKER_KEY;
process.env.SERVER_AUTH_TOKEN = TEST_SERVER_TOKEN;

const {
  waitForWorkerReady,
  startLiveKeepAlive,
} = await import('../browserWorker.ts');
const {
  attachLiveScreencast,
  closeAllLiveScreencasts,
  buildWorkerStreamUrl,
  LIVE_SCREENCAST_WS_PATH,
} = await import('../liveScreencastProxy.ts');

await initServerAuth();

// ---------------------------------------------------------------------------
// Fetch stub (worker /health + /frame)
// ---------------------------------------------------------------------------
const realFetch = globalThis.fetch;
let healthCalls = 0;
let healthSucceedAfter = 0; // 0 = never
let frameCalls = 0;
let frameShouldFail = false;

globalThis.fetch = (input: unknown): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  if (url.endsWith('/health')) {
    healthCalls += 1;
    if (healthSucceedAfter > 0 && healthCalls >= healthSucceedAfter) {
      return Promise.resolve(new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }
    return Promise.reject(new Error('connect ECONNREFUSED'));
  }
  if (url.includes('/api/live/') && url.endsWith('/frame')) {
    frameCalls += 1;
    if (frameShouldFail) return Promise.reject(new Error('connect ECONNREFUSED'));
    return Promise.resolve(new Response('fake-jpeg-bytes', { status: 200, headers: { 'Content-Type': 'image/jpeg' } }));
  }
  return Promise.resolve(new Response('not found (test stub)', { status: 404 }));
};

// ---------------------------------------------------------------------------
// waitForWorkerReady
// ---------------------------------------------------------------------------
await check('waitForWorkerReady: worker answers on 3rd ping -> true', async () => {
  healthCalls = 0;
  healthSucceedAfter = 3;
  assert.strictEqual(await waitForWorkerReady(5000, 10), true);
  assert.strictEqual(healthCalls, 3);
});

await check('waitForWorkerReady: worker never answers -> false within timeout', async () => {
  healthCalls = 0;
  healthSucceedAfter = 0;
  const started = Date.now();
  assert.strictEqual(await waitForWorkerReady(120, 10), false);
  assert.ok(Date.now() - started < 2000, 'should return promptly after the timeout');
  assert.ok(healthCalls >= 3, 'should have polled more than once');
});

await check('waitForWorkerReady: unconfigured worker -> false immediately', async () => {
  const savedUrl = process.env.BROWSER_WORKER_URL || '';
  process.env.BROWSER_WORKER_URL = '';
  healthCalls = 0;
  assert.strictEqual(await waitForWorkerReady(5000, 10), false);
  assert.strictEqual(healthCalls, 0);
  process.env.BROWSER_WORKER_URL = savedUrl;
});

// ---------------------------------------------------------------------------
// startLiveKeepAlive
// ---------------------------------------------------------------------------
await check('startLiveKeepAlive: touches /frame on an interval until stopped', async () => {
  frameCalls = 0;
  frameShouldFail = false;
  const stop = startLiveKeepAlive(TEST_SESSION_ID, 50);
  await sleep(180);
  const during = frameCalls;
  assert.ok(during >= 2, `expected >=2 frame touches, got ${String(during)}`);
  stop();
  await sleep(150);
  assert.strictEqual(frameCalls, during, 'no touches after stop()');
});

await check('startLiveKeepAlive: 3 consecutive failures stop it by itself', async () => {
  frameCalls = 0;
  frameShouldFail = true;
  const stop = startLiveKeepAlive(TEST_SESSION_ID, 30);
  await sleep(400);
  const total = frameCalls;
  assert.ok(total >= 3 && total <= 5, `expected 3-5 touches before auto-stop, got ${String(total)}`);
  stop();
  frameShouldFail = false;
});

// ---------------------------------------------------------------------------
// buildWorkerStreamUrl
// ---------------------------------------------------------------------------
await check('buildWorkerStreamUrl: http -> ws, session id + key encoded', () => {
  const url = buildWorkerStreamUrl('http://worker.example:8080/', 'sess/abc?x=1', 'k3y!');
  assert.strictEqual(url, 'ws://worker.example:8080/api/live/sess%2Fabc%3Fx%3D1/stream?key=k3y!');
});

await check('buildWorkerStreamUrl: https -> wss', () => {
  const url = buildWorkerStreamUrl('https://worker.example', 's1', 'k');
  assert.strictEqual(url, 'wss://worker.example/api/live/s1/stream?key=k');
});

// ---------------------------------------------------------------------------
// Screencast proxy (fake worker WS + real HTTP server + real ws client)
// ---------------------------------------------------------------------------
function rawDataToString(d: WebSocket.RawData): string {
  if (typeof d === 'string') return d;
  if (Buffer.isBuffer(d)) return d.toString('utf-8');
  if (Array.isArray(d)) return Buffer.concat(d).toString('utf-8');
  return Buffer.from(d).toString('utf-8');
}

interface FakeWorker {
  wss: WebSocketServer;
  url: string;
  connections: number;
  close: () => Promise<void>;
}

async function startFakeWorker(): Promise<FakeWorker> {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => {
    wss.on('listening', resolve);
  });
  const port = (wss.address() as AddressInfo).port;
  const fake: FakeWorker = {
    wss,
    url: `http://127.0.0.1:${String(port)}`,
    connections: 0,
    close: async () => {
      await new Promise<void>((resolve) => {
        wss.close(() => {
          resolve();
        });
      });
    },
  };
  wss.on('connection', (ws, req) => {
    fake.connections += 1;
    // The worker key must arrive as ?key= (server-side only).
    const key = new URL(req.url || '', 'http://localhost').searchParams.get('key') || '';
    assert.strictEqual(key, TEST_WORKER_KEY, 'proxy must pass the worker key to the worker');
    ws.send(JSON.stringify({ type: 'hello', sessionId: TEST_SESSION_ID, width: 1366, height: 768, paused: false }));
    ws.send(JSON.stringify({ type: 'frame', data: Buffer.from('fake-frame').toString('base64'), ts: Date.now() }));
    ws.on('message', (d) => {
      try {
        const msg = JSON.parse(rawDataToString(d)) as { type?: string };
        if (msg.type === 'ping' && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
        }
      } catch {
        /* ignore */
      }
    });
  });
  return fake;
}

interface TestServer {
  server: Server;
  url: string;
  close: () => Promise<void>;
}

async function startTestServer(keepAliveStarts: string[], keepAliveStops: string[]): Promise<TestServer> {
  const server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  attachLiveScreencast(server, {
    workerOpenTimeoutMs: 2000,
    startKeepAlive: (sessionId: string) => {
      keepAliveStarts.push(sessionId);
      return () => {
        keepAliveStops.push(sessionId);
      };
    },
  });
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    url: `http://127.0.0.1:${String(port)}`,
    close: async () => {
      closeAllLiveScreencasts();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

interface ClientCapture {
  ws: WebSocket;
  messages: unknown[];
  closeCode: number | null;
}

async function connectClient(url: string, query: string): Promise<ClientCapture> {
  const ws = new WebSocket(`${url}${LIVE_SCREENCAST_WS_PATH}${query}`);
  const cap: ClientCapture = { ws, messages: [], closeCode: null };
  ws.on('message', (d) => {
    const text = rawDataToString(d);
    try {
      cap.messages.push(JSON.parse(text));
    } catch {
      cap.messages.push(text);
    }
  });
  ws.on('close', (code) => {
    cap.closeCode = code;
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('unexpected-response', (_req, res) => {
      reject(new Error(`HTTP ${String(res.statusCode)}`));
    });
    ws.once('error', reject);
  });
  return cap;
}

const fakeWorker = await startFakeWorker();
process.env.BROWSER_WORKER_URL = fakeWorker.url;
const keepAliveStarts: string[] = [];
const keepAliveStops: string[] = [];
const testServer = await startTestServer(keepAliveStarts, keepAliveStops);

await check('proxy: hello + frame forwarded to the browser; keep-alive starts', async () => {
  const client = await connectClient(testServer.url, `?sessionId=${TEST_SESSION_ID}&token=${TEST_SERVER_TOKEN}`);
  await waitFor(() => client.messages.length >= 2, 5000, 'hello + frame');
  const hello = client.messages[0] as { type?: string; sessionId?: string };
  const frame = client.messages[1] as { type?: string; data?: string };
  assert.strictEqual(hello.type, 'hello');
  assert.strictEqual(hello.sessionId, TEST_SESSION_ID);
  assert.strictEqual(frame.type, 'frame');
  assert.strictEqual(Buffer.from(frame.data || '', 'base64').toString('utf-8'), 'fake-frame');
  assert.ok(keepAliveStarts.includes(TEST_SESSION_ID), 'keep-alive must start while the proxy is open');
  const blob = JSON.stringify(client.messages);
  assert.ok(!blob.includes(TEST_WORKER_KEY), 'a browser message leaked the worker key');
  client.ws.close();
  await waitFor(() => client.closeCode !== null, 3000, 'client close');
  assert.ok(keepAliveStops.includes(TEST_SESSION_ID), 'keep-alive must stop when the socket closes');
});

await check('proxy: unauthenticated upgrade -> 401', async () => {
  let err: unknown = null;
  try {
    await connectClient(testServer.url, `?sessionId=${TEST_SESSION_ID}`);
  } catch (e: unknown) {
    err = e;
  }
  assert.ok(err instanceof Error && /HTTP 401/.test(err.message), `expected HTTP 401, got ${String(err)}`);
});

await check('proxy: worker WS down -> browser socket closes (SSE fallback signal)', async () => {
  // Point the proxy at a dead worker: the upgrade must not hang.
  process.env.BROWSER_WORKER_URL = 'http://127.0.0.1:1';
  const client = await connectClient(testServer.url, `?sessionId=${TEST_SESSION_ID}&token=${TEST_SERVER_TOKEN}`);
  await waitFor(() => client.closeCode !== null, 5000, 'browser socket close');
  assert.strictEqual(client.closeCode, 1011);
  process.env.BROWSER_WORKER_URL = fakeWorker.url;
});

closeAllLiveScreencasts();
await testServer.close();
await fakeWorker.close();
globalThis.fetch = realFetch;

if (failures.length > 0) {
  console.error(`browser-phase1: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`browser-phase1: all ${String(checks)} checks passed`);
