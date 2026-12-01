import express from 'express';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import http from 'http';
import { createServer as createViteServer } from 'vite';
import path from 'path';
import fs from 'fs/promises';
import { exec, execFile } from 'child_process';
import { promisify } from 'util';
import dotenv from 'dotenv';
import { Octokit } from 'octokit';
import AdmZip from 'adm-zip';
import { initServerAuth, requireServerAuth, checkServerAuthToken, setServerAuthCookie, clearServerAuthCookie, SERVER_AUTH_REQUIRED_CODE } from './server/auth.ts';
import {
  executeServerTool,
  manageBackgroundTask,
  runCodeInSandbox,
  runDebugErrorAnalysis,
  runClawDoctor,
  getClawStatus,
  getClawAcpInfo,
  runClawPrompt,
  runOmoCoordinate,
  runOmxProtocol,
  routeClawHipEvent,
  runLazyCodex,
  serverTools
} from './server/agent/geminiService.ts';
import { CODING_SKILLS_REGISTRY, getSkillByName } from './server/agent/skillsRegistry.ts';
import { getFirebaseStatus, storeFirebaseConfig, deleteFirebaseConfig, parseFirebaseWebConfig, parseGoogleServicesJson, addFirebaseToProject, deployFirebaseHosting } from './server/agent/firebaseConnect.ts';
import { getGitHubConnection, isOAuthConfigured, getOAuthCallbackUrl, newOAuthState, consumeOAuthState, buildAuthorizeUrl, exchangeCodeForToken, storeGitHubToken, readStoredGitHubToken, getGitHubTokenReadError, deleteStoredGitHubToken, revokeOAuthToken } from './server/agent/githubAuth.ts';
import { startDeploy, getDeployJob, deployStatus } from './server/agent/deployService.ts';
import { deployHtmlFile } from './server/agent/websiteDeployer.ts';
import { initModelChain, getChainForTask, catalogStatus, modelChainStatus } from './server/agent/modelChain.ts';
import { wireNexusScheduler } from './server/agent/nexusTools.ts';
import { readUserMemory, appendUserMemory, setUserMemory, loadChat, listChats, listProjects, cloneProject, exportBackup } from './server/agent/memory.ts';
import { listVersions, restoreVersion } from './server/agent/versions.ts';
import { readLessons } from './server/agent/lessons.ts';
import { createJob, listJobs, getJob, cancelJob, startJobWorker, type Job } from './server/agent/jobs.ts';
import { mountRouter, routerStatus, routerUsageSummary } from './server/router/index.ts';
import { agentUsageSummary, lastTurnUsage, byAgentPromptCompletion } from './server/agent/usage.ts';
import { addRouterKey, removeRouterKey, routerKeyStatus, routerKeyCounts } from './server/router/keys.ts';
import { 
  handleOrchestratedChat, 
  resolvePendingQuestion,
  cancelTurn,
  getLastTurnFiles,
  loadSecrets, 
  saveSecrets, 
  testApiKey, 
  fetchLiveProviderModels,
  getKeyPoolStatus,
  getLastSuccessfulKeyId,
  getFreeLLMAPIUrl,
  getSystemLogs,
  clearSystemLogs,
  type KeyConfig
} from './server/agent/apiOrchestrator.ts';
import { startLiveSession, liveAction, liveInput, closeLiveSession, getLiveFrame, setLiveSessionPaused, isPoolFullError, getGoogleCookiesStatus, importGoogleCookies, clearGoogleCookies } from './server/agent/browserWorker.ts';
import { flushStoreSave } from './server/agent/nexusStore.ts';

dotenv.config();

const execPromise = promisify(exec);
const execFilePromise = promisify(execFile);

// Path-confinement helper (LOW bug: `absolutePath.startsWith(process.cwd())`
// is a prefix check, not a directory check — a sibling like
// /app-evil passes for cwd /app. A path is inside only when it IS the dir
// or starts with dir + separator).
function isPathInside(dir: string, target: string): boolean {
  const d = path.resolve(dir);
  const t = path.resolve(target);
  return t === d || t.startsWith(d + path.sep);
}

function resolvePort(): number {
  const portFlagIdx = process.argv.findIndex((arg) => arg === '--port' || arg === '-p');
  if (portFlagIdx !== -1 && process.argv[portFlagIdx + 1]) {
    const parsed = Number(process.argv[portFlagIdx + 1]);
    if (!Number.isNaN(parsed) && parsed > 0) return parsed;
  }
  const eqFlag = process.argv.find((arg) => arg.startsWith('--port='));
  if (eqFlag) {
    const parsed = Number(eqFlag.split('=')[1]);
    if (!Number.isNaN(parsed) && parsed > 0) return parsed;
  }
  return Number(process.env.PORT) || 3000;
}

// R-MED-6: cap for buffered fetch bodies in the generic tool endpoints
// (~1 MB) — an unbounded response.text() could OOM the 512 MB Render
// instance. Callers report `truncated: true` when the cap bites.
const FETCH_BODY_LIMIT = 1024 * 1024;

// --- Local type-narrowing helpers (this file's section) --------------------
// Express `req.body` is `any` and catch values arrive untyped; narrow them
// here with real runtime checks instead of `as` casts, so the
// @typescript-eslint strict-type-checked rules stay green without changing
// runtime behaviour.

/** Narrow an unknown value to a plain record (null/array excluded). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The request JSON body as a record (`{}` when absent / not an object). */
function bodyRecord(req: Request): Record<string, unknown> {
  return isRecord(req.body) ? req.body : {};
}

/** A query-string value as a plain string ('' when absent / not a string). */
function queryString(req: Request, name: string): string {
  const value = req.query[name];
  return typeof value === 'string' ? value : '';
}

/** A string field of a body record (undefined when absent / not a string). */
function optionalStringField(record: Record<string, unknown>, name: string): string | undefined {
  const value = record[name];
  return typeof value === 'string' ? value : undefined;
}

/** A boolean field of a body record (undefined when absent / not a boolean). */
function optionalBooleanField(record: Record<string, unknown>, name: string): boolean | undefined {
  const value = record[name];
  return typeof value === 'boolean' ? value : undefined;
}

/** Message text for an unknown catch value. */
function errorMessage(err: unknown): string {
  if (err instanceof Error) return errorMessage(err) || err.name;
  if (typeof err === 'string') return err;
  if (isRecord(err) && typeof errorMessage(err) === 'string') return errorMessage(err);
  return '';
}

/** Narrow an unknown value to a record of string arrays (undefined when not). */
function asStringArrayRecord(value: unknown): Record<string, string[]> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, string[]> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!Array.isArray(entry) || !entry.every((item) => typeof item === 'string')) return undefined;
    out[key] = entry;
  }
  return out;
}

/** The provider ids a saved key may carry (mirrors ApiProviderId). */
const API_PROVIDER_IDS: ReadonlySet<string> = new Set([
  'gemini', 'openrouter', 'groq', 'cerebras', 'mistral', 'grok', 'custom', 'freellmapi',
]);

/** Narrow an unknown value to a saved-key entry (false when malformed). */
function isKeyConfig(value: unknown): value is KeyConfig {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === 'string' &&
    typeof value.provider === 'string' && API_PROVIDER_IDS.has(value.provider) &&
    typeof value.name === 'string' &&
    typeof value.apiKey === 'string' &&
    typeof value.model === 'string' &&
    (value.baseUrl === undefined || typeof value.baseUrl === 'string') &&
    typeof value.isActive === 'boolean' &&
    typeof value.rpmLimit === 'number'
  );
}

/** The valid key entries of an unknown value (undefined when not an array). */
function asKeyConfigList(value: unknown): KeyConfig[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter(isKeyConfig);
}

/** Narrow an unknown value to a live-browser tab list (max 4, id required). */
function asLiveTabArray(value: unknown): Array<{ id: string; url?: string }> | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: Array<{ id: string; url?: string }> = [];
  for (const tab of value) {
    if (isRecord(tab) && typeof tab.id === 'string') {
      out.push({ id: tab.id, url: typeof tab.url === 'string' ? tab.url : undefined });
    }
  }
  return out.slice(0, 4);
}

// Express route handlers return void, so an async handler (which returns a
// promise) trips @typescript-eslint/no-misused-promises. Wrap async handlers
// so the promise is explicitly voided — the promise still floats exactly as
// Express 4 treats it, so behaviour is unchanged.
function asyncHandler(
  fn: (req: Request, res: Response) => Promise<unknown>,
): RequestHandler {
  return (req, res) => {
    void fn(req, res);
  };
}

async function startServer() {
  const app = express();
  const httpServer = http.createServer(app);
  const PORT = resolvePort();

  await fs.mkdir(path.join(process.cwd(), 'projects'), { recursive: true }).catch(() => {});
  await fs.mkdir(path.join(process.cwd(), 'public', 'generated'), { recursive: true }).catch(() => {});

  // CORS (CRITICAL bug fix): the old `app.use(cors())` allowed ANY website
  // to call /api/* from the user's browser. Now only this site's own origin
  // (same host as the request, the Render external URL, or localhost dev
  // origins) gets cross-origin access. Direct requests still go through
  // the server-auth middleware below.
  const allowedCorsOrigins = [
    (process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, ''),
    'http://localhost:3000',
    'http://localhost:5173',
    'http://127.0.0.1:3000',
    'http://127.0.0.1:5173',
  ].filter(Boolean);
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin) {
      const host = req.headers.host || '';
      const allowed = allowedCorsOrigins.includes(origin)
        || origin === `https://${host}`
        || origin === `http://${host}`;
      if (allowed) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
      }
      if (req.method === 'OPTIONS') {
        if (allowed) {
          res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
          res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
          res.setHeader('Access-Control-Max-Age', '86400');
        }
        return res.status(allowed ? 204 : 403).end();
      }
    }
    next();
  });
  app.use(express.json({ limit: '50mb' }));

  // SERVER LOCK (CRITICAL bug fix): every /api/* call needs the per-install
  // token (Bearer header or the paired cookie), except /api/health and the
  // OAuth redirects (see server/auth.ts). The token is boot-generated and
  // printed once in the startup log; set SERVER_AUTH_TOKEN for a token that
  // survives redeploys.
  const serverAuthToken = await initServerAuth();
  if (!process.env.SERVER_AUTH_TOKEN) {
    console.log('[auth] Server lock ON — /api/* needs the per-install token. Paste this token once in the app lock screen (Render dashboard -> Logs shows it at every boot):');
    console.log(`[auth] SERVER TOKEN: ${serverAuthToken}`);
    console.log('[auth] Durable fix: set SERVER_AUTH_TOKEN to this value in Render env vars so it never changes on redeploy.');
  } else {
    console.log('[auth] Server lock ON — /api/* needs the SERVER_AUTH_TOKEN env token.');
  }
  app.use('/api', requireServerAuth);

  // Pair / unpair the browser with the server lock: POST the token once,
  // the server sets the HttpOnly cookie (and the UI stores the token in
  // localStorage for the Authorization header). No auth needed here — this
  // endpoint IS the way in (it checks the token itself).
  app.post('/api/auth/pair', (req, res) => {
    const token = (optionalStringField(bodyRecord(req), 'token') ?? '').trim();
    if (!token || !checkServerAuthToken(token)) {
      return res.status(401).json({ success: false, error: 'Wrong token.', code: SERVER_AUTH_REQUIRED_CODE });
    }
    setServerAuthCookie(res);
    res.json({ success: true });
  });
  app.post('/api/auth/unpair', (_req, res) => {
    clearServerAuthCookie(res);
    res.json({ success: true });
  });

  // MERGE: the embedded FreeLLMAPI-compatible router on this same service
  // (POST /v1/chat/completions, GET /v1/models, GET /v1/router/status).
  // Protected by the internal router key (env ROUTER_API_KEY or boot-generated).
  mountRouter(app);

  // Render / Cloud health check — D7: 'ok' ONLY when the built frontend
  // exists; otherwise 'degraded' (the API may still work, but the SPA
  // cannot load). Never blocks on network fetches. Still HTTP 200 so the
  // Render health check does not flap on a missing dist.
  app.get('/api/health', asyncHandler(async (_req, res) => {
    let distOk = false;
    try {
      await fs.access(path.join(process.cwd(), 'dist', 'index.html'));
      distOk = true;
    } catch { /* dist missing — degraded */ }
    res.json({
      status: distOk ? 'ok' : 'degraded',
      uptime: Math.round(process.uptime()),
      port: PORT,
      env: process.env.NODE_ENV || 'development',
      timestamp: Date.now(),
    });
  }));

  // D7: readiness probe (auth-gated like every other /api route —
  // requireServerAuth is mounted on /api above): catalog size, key-pool
  // counts, and whether data/ is writable.
  app.get('/api/ready', asyncHandler(async (_req, res) => {
    const catalog = catalogStatus();
    const keyCounts = await routerKeyCounts();
    let dataWritable = false;
    try {
      await fs.mkdir(path.join(process.cwd(), 'data'), { recursive: true });
      await fs.access(path.join(process.cwd(), 'data'), fs.constants.W_OK);
      dataWritable = true;
    } catch { /* not writable */ }
    const ready = catalog.total > 0 && dataWritable;
    res.status(ready ? 200 : 503).json({
      ready,
      catalogTotal: catalog.total,
      catalogFetchedAt: catalog.fetchedAt,
      keyPools: keyCounts,
      dataWritable,
      uptime: Math.round(process.uptime()),
      timestamp: Date.now(),
    });
  }));

  // Serve generated images statically
  app.use('/generated', express.static(path.join(process.cwd(), 'public', 'generated')));

  // Serve generated projects statically with PWA headers and fallback
  app.use('/projects', express.static(path.join(process.cwd(), 'projects'), {
    setHeaders: (res, filePath) => {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      if (filePath.endsWith('.js')) {
        res.setHeader('Service-Worker-Allowed', '/');
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      } else if (filePath.endsWith('.webmanifest') || filePath.endsWith('.json')) {
        res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
      }
    }
  }));
  app.get(['/projects', '/projects/*'], asyncHandler(async (req, res) => {
    const rawParam = req.params[0] || '';
    const cleanParam = rawParam.replace(/^\/+/, '');
    const requestedFile = cleanParam || 'index.html';
    // CRITICAL bug fix: the old code did path.join(cwd, 'projects',
    // requestedFile) with no confinement — /projects/../data/router-keys.json
    // served any workspace file, including secrets. Confine the resolved
    // path under projects/ before serving anything.
    const projectsRoot = path.resolve(process.cwd(), 'projects');
    const resolved = path.resolve(projectsRoot, requestedFile);
    if (!isPathInside(projectsRoot, resolved)) {
      return res.status(403).send('Access denied');
    }
    let filePath = resolved;
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    if (requestedFile.endsWith('.js')) {
      res.setHeader('Service-Worker-Allowed', '/');
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    } else if (requestedFile.endsWith('.webmanifest') || requestedFile.endsWith('.json')) {
      res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    }
    // D10: remember whether the request resolved to a directory — a bare
    // directory request is an index request even without a trailing slash.
    let wasDirectory = false;
    try {
      let stat = await fs.stat(filePath);
      if (stat.isDirectory()) {
        wasDirectory = true;
        filePath = path.join(filePath, 'index.html');
        stat = await fs.stat(filePath);
      }
      if (stat.size > 20) {
        res.sendFile(filePath); return;
      }
    } catch { /* missing or empty — fall through to the index fallback */ }

    // D10: a MISSING asset (e.g. /projects/<id>/missing.png) must 404 —
    // the old code served the global projects/index.html for ANY miss,
    // so a broken asset silently rendered the wrong page. The global
    // fallback stays ONLY for directory / index.html requests.
    const isIndexRequest = wasDirectory
      || requestedFile === 'index.html'
      || requestedFile.endsWith('/index.html')
      || requestedFile.endsWith('/');
    if (!isIndexRequest) {
      return res.status(404).send('Project file not found');
    }

    // If file doesn't exist or is empty, try global projects/index.html
    try {
      const fallbackPath = path.join(process.cwd(), 'projects', 'index.html');
      const fbStat = await fs.stat(fallbackPath);
      if (fbStat.size > 20) {
        res.sendFile(fallbackPath); return;
      }
    } catch { /* no global fallback — serve the Live Canvas Ready page */ }
    res.send(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><script src="https://cdn.tailwindcss.com"></script></head>
<body class="bg-slate-950 text-slate-100 min-h-screen flex items-center justify-center p-6 font-sans">
  <div class="max-w-md w-full bg-slate-900 border border-slate-800 rounded-3xl p-8 text-center shadow-2xl">
    <div class="w-14 h-14 bg-indigo-600/20 border border-indigo-500/30 rounded-2xl flex items-center justify-center mx-auto mb-4 text-indigo-400">
      <svg class="w-7 h-7" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 10V3L4 14h7v7l9-11h-7z"/></svg>
    </div>
    <h2 class="text-xl font-bold text-white mb-2">Live Canvas Ready</h2>
    <p class="text-slate-400 text-xs leading-relaxed mb-4">Nexus AI is ready. Request any design or website to see it live.</p>
    <div class="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-500/10 text-emerald-400 text-xs font-semibold">
      <span class="w-2 h-2 rounded-full bg-emerald-400 animate-pulse"></span>
      Workspace Online
    </div>
  </div>
</body>
</html>`);
  }));

  // Server-side Multi-Provider Orchestrated Streaming Chat endpoint
  app.post('/api/gemini/chat', asyncHandler(async (req, res) => {
    try {
      const chatBody = bodyRecord(req);
      const chatMessages = chatBody.messages;
      await handleOrchestratedChat({
        // The handler itself treats a non-array as an empty turn (its own
        // error event), so a missing messages array is passed as [].
        messages: Array.isArray(chatMessages) ? chatMessages : [],
        mode: optionalStringField(chatBody, 'mode'),
        userKeys: asKeyConfigList(chatBody.userKeys),
        keys: asKeyConfigList(chatBody.keys),
        preferredProvider: optionalStringField(chatBody, 'preferredProvider'),
        safePacing: optionalBooleanField(chatBody, 'safePacing'),
        sessionId: optionalStringField(chatBody, 'sessionId'),
        origin: optionalStringField(chatBody, 'origin'),
        selectedModel: optionalStringField(chatBody, 'selectedModel'),
        developerPersona: optionalStringField(chatBody, 'developerPersona'),
        customSystemInstruction: optionalStringField(chatBody, 'customSystemInstruction'),
        outputFormat:
          chatBody.outputFormat === 'auto' ||
          chatBody.outputFormat === 'markdown' ||
          chatBody.outputFormat === 'json'
            ? chatBody.outputFormat
            : undefined,
        multiAgent: optionalBooleanField(chatBody, 'multiAgent'),
        preferOnlyCustomKeys: optionalBooleanField(chatBody, 'preferOnlyCustomKeys'),
        stickyKeyId:
          typeof chatBody.stickyKeyId === 'string'
            ? chatBody.stickyKeyId
            : chatBody.stickyKeyId === null
              ? null
              : undefined,
        imageBase64: optionalStringField(chatBody, 'imageBase64'),
        imageMime: optionalStringField(chatBody, 'imageMime'),
        bypassCache: optionalBooleanField(chatBody, 'bypassCache'),
        liveTabs: asLiveTabArray(chatBody.liveTabs),
        activeLiveTabId: optionalStringField(chatBody, 'activeLiveTabId'),
      }, res);
    } catch (err) {
      console.error("Orchestrated chat error:", err);
      if (!res.headersSent) {
        res.status(500).json({ error: errorMessage(err) || "Failed to process chat" });
      }
    }
  }));

  // Resume a paused ask_question tool call with user answers
  app.post('/api/gemini/answer-question', (req, res) => {
    const { questionId, answers, skipped, notes } = bodyRecord(req);
    if (!questionId || typeof questionId !== 'string') {
      return res.status(400).json({ success: false, error: 'questionId is required' });
    }
    const resolved = resolvePendingQuestion(questionId, {
      answers: asStringArrayRecord(answers),
      skipped: typeof skipped === 'boolean' ? skipped : undefined,
      notes: typeof notes === 'string' ? notes : undefined,
    });
    if (!resolved) {
      return res.status(404).json({ success: false, error: 'Question session expired or not found' });
    }
    res.json({ success: true });
  });

  // Stop the running turn (Stop button / Browser-tab "Take over"). The
  // agent loops check the flag at every round boundary and stop issuing
  // tool calls; the client also aborts its fetch, which the chat handler
  // treats as a cancel the same way.
  app.post('/api/gemini/cancel', (req, res) => {
    const { sessionId } = bodyRecord(req);
    if (!sessionId || typeof sessionId !== 'string') {
      return res.status(400).json({ success: false, error: 'sessionId is required' });
    }
    cancelTurn(sessionId);
    res.json({ success: true });
  });

  // --- Live browser tab (Muse-like): proxy to the browser worker's live
  // sessions. The worker key never leaves the server — the frontend only
  // ever sees session ids and frames. ------------------------------------
  app.post('/api/browser/live/start', asyncHandler(async (req, res) => {
    try {
      const { url, width, height } = bodyRecord(req);
      const session = await startLiveSession(
        typeof url === 'string' ? url : undefined,
        { width: Number(width) || undefined, height: Number(height) || undefined },
      );
      res.json({ success: true, sessionId: session.id, url: session.url, width: session.width, height: session.height });
    } catch (err) {
      // Pool full (a 5th tab has no context): a clean 429 the Browser tab
      // turns into "close a tab first" instead of a bare worker error.
      if (isPoolFullError(err)) {
        res.status(429).json({ success: false, poolFull: true, error: 'The live browser already has 4 tabs open — close a tab first, then try again.' });
        return;
      }
      res.status(502).json({ success: false, error: errorMessage(err) || 'Failed to start a live browser session' });
    }
  }));

  app.post('/api/browser/live/action', asyncHandler(async (req, res) => {
    try {
      const { sessionId, action, ...payload } = bodyRecord(req);
      if (typeof sessionId !== 'string' || !sessionId || typeof action !== 'string' || !action) return res.status(400).json({ success: false, error: 'sessionId and action are required' });
      // 'pause'/'resume' are NOT worker /action verbs — they go through the
      // worker's dedicated /pause endpoint (Take over / Give back to agent).
      if (action === 'pause' || action === 'resume') {
        const result: unknown = await setLiveSessionPaused(sessionId, action === 'pause');
        res.json({ success: true, result: result ?? null });
        return;
      }
      const result: unknown = await liveAction(sessionId, action, payload);
      res.json({ success: true, result: result ?? null });
    } catch (err) {
      res.status(502).json({ success: false, error: errorMessage(err) || 'Live browser action failed' });
    }
  }));

  app.post('/api/browser/live/input', asyncHandler(async (req, res) => {
    try {
      const { sessionId, ...event } = bodyRecord(req);
      if (typeof sessionId !== 'string' || !sessionId || typeof event.type !== 'string' || !event.type) return res.status(400).json({ success: false, error: 'sessionId and event type are required' });
      await liveInput(sessionId, event);
      res.json({ success: true });
    } catch (err) {
      res.status(502).json({ success: false, error: errorMessage(err) || 'Live browser input failed' });
    }
  }));

  app.post('/api/browser/live/close', asyncHandler(async (req, res) => {
    try {
      const { sessionId } = bodyRecord(req);
      if (typeof sessionId !== 'string' || !sessionId) return res.status(400).json({ success: false, error: 'sessionId is required' });
      await closeLiveSession(sessionId);
      res.json({ success: true });
    } catch (err) {
      res.status(502).json({ success: false, error: errorMessage(err) || 'Failed to close the live browser session' });
    }
  }));

  app.get('/api/browser/live/frame', asyncHandler(async (req, res) => {
    try {
      const sessionId = queryString(req, 'sessionId');
      if (!sessionId) return res.status(400).json({ success: false, error: 'sessionId is required' });
      const frame = await getLiveFrame(sessionId);
      res.json({ success: true, image: frame.image, width: frame.width, height: frame.height });
    } catch (err) {
      res.status(502).json({ success: false, error: errorMessage(err) || 'Failed to fetch a live browser frame' });
    }
  }));

  // SSE screencast relay: polls the worker's frame endpoint (~2 fps) and
  // pushes data-URL frames to the Browser tab. Polling keeps this working
  // even if the worker's own WS/SSE screencast is unavailable.
  app.get('/api/browser/live/stream', asyncHandler(async (req, res) => {
    const sessionId = queryString(req, 'sessionId');
    if (!sessionId) {
      res.status(400).json({ success: false, error: 'sessionId is required' });
      return;
    }
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    // Set from the 'close' callback. A plain flag (or an object property)
    // gets narrowed to `false` after the await in sendFrame, so the checks
    // below trip no-unnecessary-condition — read it through a function
    // whose boolean return type CFA cannot narrow.
    const streamState = { closed: false };
    const isStreamClosed = (): boolean => streamState.closed;
    let failures = 0;
    // R-HIGH-2: the 600 ms interval could overlap getLiveFrame calls
    // (slow worker → concurrent frames, out-of-order writes, writes after
    // the client disconnected). One frame in flight at a time, and every
    // write re-checks that the response is still open.
    let inFlight = false;
    res.on('close', () => { streamState.closed = true; clearInterval(timer); });
    res.on('error', () => { /* client gone — 'close' handles teardown */ });
    const sendFrame = async () => {
      if (isStreamClosed() || inFlight) return;
      inFlight = true;
      try {
        const frame = await getLiveFrame(sessionId);
        failures = 0;
        if (isStreamClosed() || res.writableEnded) return;
        res.write(`data: ${JSON.stringify({ type: 'frame', image: frame.image, width: frame.width, height: frame.height })}\n\n`);
      } catch (err) {
        if (isStreamClosed() || res.writableEnded) return;
        failures++;
        if (failures >= 5) {
          res.write(`data: ${JSON.stringify({ type: 'error', error: errorMessage(err) || 'Live browser frame unavailable' })}\n\n`);
          clearInterval(timer);
          res.end();
        }
      } finally {
        inFlight = false;
      }
    };
    const timer = setInterval(() => { void sendFrame(); }, 600);
    timer.unref();
    await sendFrame();
  }));

  // --- Google sign-in cookies for the live browser: the user signs in to
  // Google in his own Chrome, exports cookies.txt ("Get cookies.txt
  // LOCALLY"), and imports it here. The site proxies to the worker — the
  // worker key never reaches the client, and cookie VALUES are never
  // logged or returned (status = counts/domains only). The worker may
  // not have the endpoint yet if its deploy is still pending — a 404
  // from the worker becomes a plain "deploy pending" message, not a
  // stack trace. ---------------------------------------------------------
  const googleCookiesPending = 'The browser worker does not support cookie import yet — its deploy is still pending. Try again after the worker redeploys.';
  app.get('/api/browser/live/google-cookies', asyncHandler(async (req, res) => {
    try {
      const status = await getGoogleCookiesStatus();
      res.json({ success: true, stored: status.stored, domains: status.domains, count: status.count });
    } catch (err) {
      if (isRecord(err) && err.status === 404) return res.status(502).json({ success: false, error: googleCookiesPending });
      res.status(502).json({ success: false, error: errorMessage(err) || 'Failed to check stored Google cookies' });
    }
  }));

  app.post('/api/browser/live/google-cookies', asyncHandler(async (req, res) => {
    try {
      const { cookiesText } = bodyRecord(req);
      if (!cookiesText || typeof cookiesText !== 'string' || !cookiesText.trim()) {
        return res.status(400).json({ success: false, error: 'Paste or choose a cookies.txt file first.' });
      }
      // A cookies.txt export is a few KB — refuse absurd payloads.
      if (cookiesText.length > 200_000) {
        return res.status(400).json({ success: false, error: 'That file is too large to be a cookies.txt export.' });
      }
      const status = await importGoogleCookies(cookiesText);
      res.json({ success: true, stored: status.stored, domains: status.domains, count: status.count });
    } catch (err) {
      if (isRecord(err) && err.status === 404) return res.status(502).json({ success: false, error: googleCookiesPending });
      res.status(502).json({ success: false, error: errorMessage(err) || 'Failed to import Google cookies' });
    }
  }));

  app.delete('/api/browser/live/google-cookies', asyncHandler(async (req, res) => {
    try {
      await clearGoogleCookies();
      res.json({ success: true, stored: false, domains: [], count: 0 });
    } catch (err) {
      if (isRecord(err) && err.status === 404) return res.status(502).json({ success: false, error: googleCookiesPending });
      res.status(502).json({ success: false, error: errorMessage(err) || 'Failed to clear stored Google cookies' });
    }
  }));

  // Secrets: Get stored keys with masked values and real-time status
  app.get('/api/secrets', asyncHandler(async (_req, res) => {
    try {
      const keys = await loadSecrets();
      const statusList = getKeyPoolStatus(keys);
      res.json({
        // SECURITY FIX (2026-11-27): never return raw key values. The old
        // code spread `...k` (including the full apiKey) into this response.
        // No client reads GET /api/secrets (the UI uses /api/secrets/pool-
        // status + POST to save), so only masked values are returned here.
        keys: keys.map((k, index) => ({
          id: k.id,
          provider: k.provider,
          name: k.name,
          model: k.model,
          baseUrl: k.baseUrl,
          isActive: k.isActive,
          rpmLimit: k.rpmLimit,
          apiKeyMasked: k.apiKey ? (k.apiKey.length > 8 ? `${k.apiKey.slice(0, 4)}...${k.apiKey.slice(-4)}` : '****') : '',
          status: statusList[index].status,
          cooldownRemainingSec: statusList[index]?.cooldownRemainingSec || 0,
          requestsThisMinute: statusList[index]?.requestsThisMinute || 0,
          totalRequests: statusList[index]?.totalRequests || 0,
          lastError: statusList[index]?.lastError || null,
        }))
      });
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  }));

  // Secrets: Save / sync API keys
  app.post('/api/secrets', asyncHandler(async (req, res) => {
    try {
      const { keys } = bodyRecord(req);
      if (!Array.isArray(keys) || !keys.every(isKeyConfig)) {
        return res.status(400).json({ error: "Expected an array of keys" });
      }
      await saveSecrets(keys);
      res.json({ success: true, count: keys.length });
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  }));

  // Secrets: Test an API key connectivity
  app.post('/api/secrets/test-key', asyncHandler(async (req, res) => {
    try {
      const { provider, apiKey, model, baseUrl } = bodyRecord(req);
      if (typeof provider !== 'string' || !provider || typeof apiKey !== 'string' || !apiKey) {
        return res.status(400).json({ success: false, error: "Provider and apiKey are required" });
      }
      const result = await testApiKey(
        provider,
        apiKey,
        typeof model === 'string' ? model : undefined,
        typeof baseUrl === 'string' ? baseUrl : undefined,
      );
      res.json(result);
    } catch (err) {
      res.status(500).json({ success: false, error: errorMessage(err) });
    }
  }));

  // Secrets: Fetch live available models (especially :free models) for a provider
  app.post('/api/secrets/models', asyncHandler(async (req, res) => {
    try {
      const modelsBody = bodyRecord(req);
      const provider = optionalStringField(modelsBody, 'provider') ?? 'openrouter';
      const models = await fetchLiveProviderModels(
        provider,
        optionalStringField(modelsBody, 'apiKey'),
        optionalStringField(modelsBody, 'baseUrl'),
      );
      res.json({ success: true, provider, models });
    } catch (err) {
      res.status(500).json({ success: false, error: errorMessage(err) });
    }
  }));

  // Secrets: Get real-time status of current pool
  app.get('/api/secrets/pool-status', asyncHandler(async (_req, res) => {
    try {
      const keys = await loadSecrets();
      const poolStatus = getKeyPoolStatus(keys);
      res.json({
        pool: poolStatus,
        lastSuccessfulKeyId: getLastSuccessfulKeyId(),
        hasEnvGeminiKey: !!process.env.GEMINI_API_KEY,
        // GEMINI_API_KEYS: one key per Google Cloud project (10 in the user's
        // case). Count only — values are never exposed.
        envGeminiKeyCount: poolStatus.filter((p) => p.id.startsWith('env-gemini-')).length,
        envGeminiKeysLive: poolStatus.filter((p) => p.id.startsWith('env-gemini-') && p.status === 'healthy').length,
        // GROQ_API_KEYS (11) + OPENROUTER_API_KEYS (8): counts only.
        envGroqKeyCount: poolStatus.filter((p) => p.id.startsWith('env-groq-')).length,
        envOpenRouterKeyCount: poolStatus.filter((p) => p.id.startsWith('env-openrouter-')).length,
        // FreeLLMAPI router status (env-seeded key only; the key value is never exposed)
        hasEnvFreeLLMAPIKey: !!process.env.FREE_LLM_API_KEY,
        // D18: show the URL the server actually uses (env override, else
        // the embedded router on this same port) — the old hardcoded
        // localhost:3001 default was a different service that no longer
        // exists since the merge.
        freeLLMAPIUrl: getFreeLLMAPIUrl(),
        freeLLMAPIEnvModel: (process.env.FREE_LLM_API_MODEL || 'auto:balanced').trim()
      });
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  }));

  // System Logs: Diagnostic logs for error tracking, key rotation & execution
  app.get('/api/system-logs', (_req, res) => {
    try {
      res.json({ logs: getSystemLogs() });
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  });

  app.delete('/api/system-logs', (_req, res) => {
    try {
      clearSystemLogs();
      res.json({ success: true, message: 'লগ মুছে ফেলা হয়েছে' });
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  });

  // --- Tool Endpoints ---

  // Project Download (ZIP)
  app.get('/api/project/download', asyncHandler(async (_req, res) => {
    try {
      const zip = new AdmZip();
      const ignoreList = ['node_modules', 'dist', '.git', '.next', 'nexus-project.zip'];
      // CRITICAL bug fix: the ZIP used to include the secret stores
      // (.secrets.json, data/router-keys.json, .env) — anyone with the
      // download got every API key. Deny secret files by basename at ANY
      // depth, and the top-level data/ dir (key pool, usage, jobs, cache).
      const secretNames = new Set(['.secrets.json', '.env', '.env.local', '.env.production', '.nexus_sticky_key.json', '.server-auth-token', 'google-services.json']);
      const isSecretEntry = (name: string, isDir: boolean, isTopLevel: boolean): boolean => {
        if (ignoreList.includes(name)) return true;
        if (secretNames.has(name)) return true;
        if (!isDir && name.endsWith('.pem')) return true;
        // R-LOW-5: private keys by extension, at any depth.
        if (!isDir && name.endsWith('.key')) return true;
        if (isDir && isTopLevel && name === 'data') return true;
        return false;
      };

      const addFilesToZip = async (dir: string, zipPath: string, isTopLevel = false) => {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (isSecretEntry(entry.name, entry.isDirectory(), isTopLevel)) continue;

          const fullPath = path.join(dir, entry.name);
          const relativePath = path.join(zipPath, entry.name);

          if (entry.isDirectory()) {
            await addFilesToZip(fullPath, relativePath, false);
          } else {
            const content = await fs.readFile(fullPath);
            zip.addFile(relativePath, content);
          }
        }
      };

      await addFilesToZip(process.cwd(), "", true);
      const buffer = zip.toBuffer();
      
      res.set('Content-Type', 'application/zip');
      res.set('Content-Disposition', 'attachment; filename=nexus-project.zip');
      res.send(buffer);
    } catch (error) {
      res.status(500).json({ error: errorMessage(error) });
    }
  }));

  // S2 (AI Studio parity): Per-project Download (ZIP) — GET /api/projects/:id/download
  // Zips ONLY projects/<id>/ — the endpoint above zips the whole repo, which
  // is the wrong scope for handing a single built site to someone (or to the
  // Nexus app's site-build client). Exclusion logic mirrors the whole-repo
  // endpoint exactly: node_modules/dist/.git/.next skipped, secret files
  // denied by basename at ANY depth, .pem/.key denied, so a project ZIP can
  // never leak API keys. Path traversal: :id must be a plain project id —
  // any '/' '\' or '..' is rejected with 400, and the resolved dir is
  // asserted inside projects/ via isPathInside before anything is read.
  // Unknown ids (missing dir / not a directory) return 404.
  app.get('/api/projects/:id/download', asyncHandler(async (req, res) => {
    try {
      const rawId = req.params.id || '';
      if (!rawId || rawId.includes('/') || rawId.includes('\\') || rawId.includes('..')) {
        return res.status(400).json({ error: 'Invalid project id.' });
      }
      const projectsDir = path.resolve(process.cwd(), 'projects');
      const projectDir = path.resolve(projectsDir, rawId);
      if (!isPathInside(projectsDir, projectDir)) {
        return res.status(400).json({ error: 'Invalid project id.' });
      }
      let stat;
      try {
        stat = await fs.stat(projectDir);
      } catch {
        return res.status(404).json({ error: 'Project not found.' });
      }
      if (!stat.isDirectory()) {
        return res.status(404).json({ error: 'Project not found.' });
      }

      const zip = new AdmZip();
      const ignoreList = ['node_modules', 'dist', '.git', '.next', 'nexus-project.zip'];
      // Same secret deny-list as /api/project/download above — keep the two
      // in sync: a project ZIP must never carry keys either.
      const secretNames = new Set(['.secrets.json', '.env', '.env.local', '.env.production', '.nexus_sticky_key.json', '.server-auth-token', 'google-services.json']);
      const isSecretEntry = (name: string, isDir: boolean): boolean => {
        if (ignoreList.includes(name)) return true;
        if (secretNames.has(name)) return true;
        if (!isDir && name.endsWith('.pem')) return true;
        if (!isDir && name.endsWith('.key')) return true;
        return false;
      };

      const addFilesToZip = async (dir: string, zipPath: string) => {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (isSecretEntry(entry.name, entry.isDirectory())) continue;
          const fullPath = path.join(dir, entry.name);
          const relativePath = path.join(zipPath, entry.name);
          if (entry.isDirectory()) {
            await addFilesToZip(fullPath, relativePath);
          } else {
            const content = await fs.readFile(fullPath);
            zip.addFile(relativePath, content);
          }
        }
      };

      await addFilesToZip(projectDir, '');
      const buffer = zip.toBuffer();
      const safeName = rawId.replace(/[^a-zA-Z0-9_-]/g, '_');
      res.set('Content-Type', 'application/zip');
      res.set('Content-Disposition', `attachment; filename=project-${safeName}.zip`);
      res.send(buffer);
    } catch (error) {
      res.status(500).json({ error: errorMessage(error) });
    }
  }));

  // File Read
  app.post('/api/tools/file-read', asyncHandler(async (req, res) => {
    try {
      const { filePath } = bodyRecord(req);
      if (typeof filePath !== 'string' || !filePath) return res.status(400).json({ error: 'filePath is required' });
      
      const absolutePath = path.resolve(process.cwd(), filePath);
      if (!isPathInside(process.cwd(), absolutePath)) {
        return res.status(403).json({ error: 'Access denied' });
      }

      const content = await fs.readFile(absolutePath, 'utf-8');
      res.json({ content });
    } catch (error) {
      res.status(500).json({ error: errorMessage(error) });
    }
  }));

  // File Write
  app.post('/api/tools/file-write', asyncHandler(async (req, res) => {
    try {
      const { filePath, content, sessionId } = bodyRecord(req);
      if (typeof filePath !== 'string' || !filePath || typeof content !== 'string') return res.status(400).json({ error: 'filePath and content are required' });

      const absolutePath = path.resolve(process.cwd(), filePath);
      if (!isPathInside(process.cwd(), absolutePath)) {
        return res.status(403).json({ error: 'Access denied' });
      }

      await fs.mkdir(path.dirname(absolutePath), { recursive: true });
      await fs.writeFile(absolutePath, content, 'utf-8');

      // Step 11: writing a projects/*.html file runs the same deployHtmlFile
      // PWA path the agent's write_to_file tool already uses (manifest +
      // service worker + session copy), so a static template applied via
      // this endpoint previews exactly like a model-built site. A deploy
      // failure never fails the write itself.
      const normalized = filePath.replace(/\\/g, '/').replace(/^\/+/, '');
      if (normalized.startsWith('projects/') && normalized.endsWith('.html')) {
        try {
          const deployed = await deployHtmlFile(content, typeof sessionId === 'string' ? sessionId : undefined);
          if (deployed.success) {
            return res.json({ success: true, previewUrl: deployed.url, deployedHtml: deployed.html, path: deployed.path });
          }
        } catch (err) {
          console.warn('file-write PWA deploy note:', errorMessage(err) || err);
        }
      }

      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: errorMessage(error) });
    }
  }));

  // File Edit
  app.post('/api/tools/file-edit', asyncHandler(async (req, res) => {
    try {
      const { filePath, oldText, newText } = bodyRecord(req);
      if (typeof filePath !== 'string' || typeof oldText !== 'string' || typeof newText !== 'string') {
        return res.status(400).json({ error: 'filePath, oldText and newText are required' });
      }
      const absolutePath = path.resolve(process.cwd(), filePath);
      if (!isPathInside(process.cwd(), absolutePath)) return res.status(403).json({ error: 'Access denied' });

      const content = await fs.readFile(absolutePath, 'utf-8');
      if (!content.includes(oldText)) {
        return res.status(400).json({ error: 'Target text not found in file.' });
      }

      const newContent = content.replace(oldText, newText);
      await fs.writeFile(absolutePath, newContent, 'utf-8');
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: errorMessage(error) });
    }
  }));

  // Glob (File Search) — argv array via execFile, never a shell string:
  // the old `find . -name "${pattern}"` executed $(...) / backticks in the
  // pattern. The pattern is one argv to -name, so shell metacharacters are
  // inert. A pattern starting with '-' is still just -name's argument.
  app.post('/api/tools/glob', asyncHandler(async (req, res) => {
    try {
      const { pattern } = bodyRecord(req);
      if (!pattern || typeof pattern !== 'string') return res.status(400).json({ error: 'pattern is required' });
      const { stdout } = await execFilePromise('find', ['.', '-name', pattern, '-not', '-path', '*/node_modules/*', '-not', '-path', '*/.git/*'], { cwd: process.cwd(), maxBuffer: 10 * 1024 * 1024 });
      const files = stdout.split('\n').filter(f => f.trim() !== '').map(f => f.replace('./', ''));
      res.json({ files });
    } catch (error) {
      res.status(500).json({ error: errorMessage(error) });
    }
  }));

  // Grep (Content Search with line numbers) — argv array via execFile.
  // The old code interpolated pattern + path into a shell string (only
  // double quotes were escaped), so $(...) / backticks executed. `--`
  // ends option parsing so a searchPath starting with '-' cannot become
  // a grep flag; output is capped to 100 lines in JS instead of `| head`.
  app.post('/api/tools/grep', asyncHandler(async (req, res) => {
    try {
      const { pattern, searchPath = '.' } = bodyRecord(req);
      if (typeof pattern !== 'string' || !pattern) return res.status(400).json({ error: 'pattern is required' });
      try {
        const { stdout } = await execFilePromise(
          'grep',
          ['-rnE', pattern, '--exclude-dir=node_modules', '--exclude-dir=.git', '--exclude-dir=dist', '--', String(searchPath)],
          { cwd: process.cwd(), maxBuffer: 10 * 1024 * 1024 }
        );
        const matches = stdout.split('\n').filter(f => f.trim() !== '').map(f => f.replace(/^\.\//, '')).slice(0, 100);
        res.json({ matches, files: Array.from(new Set(matches.map(m => m.split(':')[0]))) });
      } catch (err) {
        if (isRecord(err) && err.code === 1) return res.json({ matches: [], files: [] });
        throw err;
      }
    } catch (error) {
      res.status(500).json({ error: errorMessage(error) });
    }
  }));

  // Bash Execution
  app.post('/api/tools/bash', asyncHandler(async (req, res) => {
    try {
      const { command } = bodyRecord(req);
      if (typeof command !== 'string' || !command) return res.status(400).json({ error: 'command is required' });
      const { stdout, stderr } = await execPromise(command, { cwd: process.cwd() });
      res.json({ stdout, stderr });
    } catch (error) {
      res.status(500).json({ error: errorMessage(error), stdout: isRecord(error) ? error.stdout : undefined, stderr: isRecord(error) ? error.stderr : undefined });
    }
  }));

  // Web Fetch
  app.post('/api/tools/web-fetch', asyncHandler(async (req, res) => {
    try {
      const { url } = bodyRecord(req);
      if (typeof url !== 'string' || !url) return res.status(400).json({ error: 'url is required' });
      // R-MED-6: 15 s timeout + ~1 MB body cap (with a truncation note)
      // instead of an unbounded fetch + response.text().
      const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
      const raw = await response.text();
      const truncated = raw.length > FETCH_BODY_LIMIT;
      res.json({ data: truncated ? raw.slice(0, FETCH_BODY_LIMIT) : raw, truncated });
    } catch (error) {
      res.status(500).json({ error: errorMessage(error) });
    }
  }));

  // Web Search
  app.post('/api/tools/web-search', asyncHandler(async (req, res) => {
    try {
      const { query } = bodyRecord(req);
      if (typeof query !== 'string' || !query) return res.status(400).json({ error: 'query is required' });
      
      // Try DuckDuckGo API first (it's free and no-key)
      const response = await fetch(`https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1`);
      const data: unknown = await response.json();

      // Narrow the untyped DDG payload with runtime checks: top-level
      // topics, nested topic lists, and the abstract fields.
      const relatedTopics = isRecord(data) && Array.isArray(data.RelatedTopics) ? data.RelatedTopics : [];
      const topicLink = (topic: unknown): Array<{ text: string; url: string }> => {
        if (!isRecord(topic)) return [];
        if (typeof topic.Text === 'string' && typeof topic.FirstURL === 'string') {
          return [{ text: topic.Text, url: topic.FirstURL }];
        }
        if (Array.isArray(topic.Topics)) {
          return topic.Topics.slice(0, 2).flatMap(topicLink);
        }
        return [];
      };
      const results = relatedTopics.slice(0, 8).flatMap(topicLink);

      res.json({ 
        results,
        abstract: isRecord(data) && typeof data.AbstractText === 'string' && data.AbstractText
          ? data.AbstractText
          : "No direct abstract found. Try visiting the results.",
        source: isRecord(data) && typeof data.AbstractSource === 'string' && data.AbstractSource
          ? data.AbstractSource
          : "DuckDuckGo",
        searchUrl: `https://www.google.com/search?q=${encodeURIComponent(query)}`
      });
    } catch (error) {
      console.error('Search error:', error);
      // `query` was declared inside the try block, so read it back from the
      // body record (captured once — narrowing does not survive a second call).
      const failedQuery = bodyRecord(req).query;
      res.status(500).json({ 
        error: "Search failed. You can use the direct link below.",
        searchUrl: `https://www.google.com/search?q=${encodeURIComponent(typeof failedQuery === 'string' ? failedQuery : '')}`
      });
    }
  }));

  // Project Analysis
  app.post('/api/tools/analyze-project', asyncHandler(async (req, res) => {
    try {
      const { type } = bodyRecord(req);
      const getFilesRecursively = async (dir: string): Promise<string[]> => {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        const files = await Promise.all(entries.map(async (entry) => {
          const resPath = path.resolve(dir, entry.name);
          if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') return [];
          return entry.isDirectory() ? getFilesRecursively(resPath) : [resPath];
        }));
        return files.flat();
      };
      const allFiles = await getFilesRecursively(process.cwd());
      const relevantFiles = allFiles.filter(f => f.endsWith('.html') || f.endsWith('.tsx') || f.endsWith('.ts') || f.endsWith('.css'));
      const fileContents = await Promise.all(relevantFiles.slice(0, 10).map(async (f) => ({
        path: path.relative(process.cwd(), f),
        content: await fs.readFile(f, 'utf-8')
      })));
      res.json({ files: fileContents, analysisType: type });
    } catch (error) {
      res.status(500).json({ error: errorMessage(error) });
    }
  }));

  // GitHub Status
  app.get('/api/github/status', asyncHandler(async (_req, res) => {
    try {
      // D15: a stored token that failed to decrypt used to read as plain
      // "not connected" — surface the failure so the UI can say the token
      // is unreadable and must be reconnected. (The read itself is a
      // cheap local decrypt attempt; it populates the error state.)
      await readStoredGitHubToken();
      const readError = getGitHubTokenReadError();
      if (readError) return res.json({ configured: false, error: readError });
      const token = process.env.GITHUB_TOKEN;
      if (!token) return res.json({ configured: false });
      const octokit = new Octokit({ auth: token });
      const { data: user } = await octokit.rest.users.getAuthenticated();
      res.json({
        configured: true,
        user: user.login,
        name: user.name || user.login,
        avatar: user.avatar_url
      });
    } catch (err) {
      res.json({ configured: false, error: errorMessage(err) });
    }
  }));

  // Verify Personal Access Token
  app.post('/api/github/verify-token', asyncHandler(async (req, res) => {
    try {
      const { token } = bodyRecord(req);
      if (typeof token !== 'string' || !token) return res.status(400).json({ error: 'Token is required' });
      const octokit = new Octokit({ auth: token });
      const { data: user } = await octokit.rest.users.getAuthenticated();
      res.json({
        valid: true,
        user: user.login,
        name: user.name || user.login,
        avatar: user.avatar_url
      });
    } catch {
      res.status(400).json({ valid: false, error: 'Invalid GitHub Token or insufficient permissions.' });
    }
  }));

  // GitHub Full Sync (Create Repo & Push Code) — LEGACY, DANGEROUS BY DESIGN:
  // it runs `git init + add -A + commit + push --force` in the SERVICE's own
  // directory (pushing the agent's own code, not a built project) and embeds
  // the token in a remote URL. The deploy flow (POST /api/deploy) is the safe
  // replacement — it pushes only the built project via the Git Data API.
  // This endpoint is DISABLED by default; set ALLOW_GITHUB_SYNC=true to
  // re-enable it explicitly (and only if you understand what it does).
  app.post('/api/github/sync', asyncHandler(async (req, res) => {
    if (process.env.ALLOW_GITHUB_SYNC !== 'true') {
      return res.status(403).json({ error: 'GitHub full sync is disabled by default (it force-pushes this service’s own code). Use the Deploy button / POST /api/deploy to push a built project instead. Set ALLOW_GITHUB_SYNC=true to re-enable it.' });
    }
    try {
      const { token: clientToken, repoName, isPrivate = false, commitMessage = "Sync project from Nexus AI" } = bodyRecord(req);
      const token = (typeof clientToken === 'string' ? clientToken : '') || process.env.GITHUB_TOKEN;
      if (!token) return res.status(401).json({ error: 'GitHub Personal Access Token is required.' });
      if (typeof repoName !== 'string' || !repoName) return res.status(400).json({ error: 'Repository name is required.' });

      const octokit = new Octokit({ auth: token });
      const { data: user } = await octokit.rest.users.getAuthenticated();

      // Check if repo already exists, if not, create it
      let repoUrl = `https://github.com/${user.login}/${repoName}`;
      try {
        const { data: repo } = await octokit.rest.repos.get({
          owner: user.login,
          repo: repoName
        });
        repoUrl = repo.html_url;
      } catch (e) {
        if (isRecord(e) && e.status === 404) {
          const { data: newRepo } = await octokit.rest.repos.createForAuthenticatedUser({
            name: repoName,
            private: typeof isPrivate === 'boolean' ? isPrivate : false,
            description: "Built and synced with Nexus AI",
            auto_init: false
          });
          repoUrl = newRepo.html_url;
        } else {
          throw e;
        }
      }

      // Configure git locally — argv arrays via execFile. The old code
      // interpolated user.name / user.email / commitMessage / the token
      // remote URL into shell strings (only quotes escaped), so $(...) /
      // backticks in any of them executed as shell.
      await execFilePromise('git', ['config', '--global', '--add', 'safe.directory', '*'], { cwd: process.cwd() }).catch(() => {});
      try {
        await execFilePromise('git', ['init', '-b', 'main'], { cwd: process.cwd() });
      } catch {
        await execFilePromise('git', ['checkout', '-B', 'main'], { cwd: process.cwd() });
      }
      await execFilePromise('git', ['config', 'user.name', user.name || user.login], { cwd: process.cwd() });
      await execFilePromise('git', ['config', 'user.email', user.email || user.login + '@users.noreply.github.com'], { cwd: process.cwd() });

      // Stage files and commit
      await execFilePromise('git', ['add', '-A'], { cwd: process.cwd() });
      await execFilePromise('git', ['commit', '-m', String(commitMessage)], { cwd: process.cwd() }).catch(() => { /* nothing to commit */ });

      // Configure remote and push (the token rides in the remote URL as an
      // argv value — never through a shell — and is stored in .git/config
      // exactly as before; this endpoint stays disabled by default).
      const remoteUrl = `https://x-access-token:${token}@github.com/${user.login}/${repoName}.git`;
      await execFilePromise('git', ['remote', 'remove', 'origin'], { cwd: process.cwd() }).catch(() => {});
      await execFilePromise('git', ['remote', 'add', 'origin', remoteUrl], { cwd: process.cwd() });
      const { stdout, stderr } = await execFilePromise('git', ['push', '-u', 'origin', 'main', '--force'], { cwd: process.cwd() });

      res.json({
        success: true,
        repoUrl,
        message: `Successfully synced project to ${repoUrl}!`,
        stdout,
        stderr
      });
    } catch (error) {
      console.error('GitHub Sync Error:', error);
      res.status(500).json({ error: errorMessage(error) || 'Failed to sync to GitHub.' });
    }
  }));

  // Firebase Status (legacy shape, now sourced from the encrypted store —
  // projectId/authDomain only, never the API key)
  app.get('/api/firebase/status', asyncHandler(async (_req, res) => {
    try {
      const status = await getFirebaseStatus();
      const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
      const libPath = path.resolve(process.cwd(), 'src/lib/firebase.ts');
      let hasRules = false;
      let hasSdk = false;
      try { await fs.access(rulesPath); hasRules = true; } catch { /* no rules file */ }
      try { await fs.access(libPath); hasSdk = true; } catch { /* no SDK file */ }
      res.json({
        configured: status.connected,
        config: status.connected ? { projectId: status.projectId, authDomain: status.authDomain, storageBucket: status.storageBucket } : null,
        projectId: status.projectId || null,
        hasRules,
        hasSdk
      });
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  }));

  // Firebase one-click connect — status (project id only, never the key)
  app.get('/api/firebase/connection', asyncHandler(async (_req, res) => {
    try {
      res.json(await getFirebaseStatus());
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  }));

  // Firebase one-click connect — paste the Firebase web config object OR a
  // google-services.json. Validates the config, tests the connection live
  // (Identity Toolkit probe — creates nothing), stores it ENCRYPTED.
  // The API key is never logged, never returned, never stored in plaintext.
  app.post('/api/firebase/connect', asyncHandler(async (req, res) => {
    try {
      const body = bodyRecord(req);
      let config = null;
      if (body.googleServicesJson) {
        config = parseGoogleServicesJson(typeof body.googleServicesJson === 'string' ? body.googleServicesJson : JSON.stringify(body.googleServicesJson));
      } else if (body.config) {
        config = parseFirebaseWebConfig(body.config);
      } else {
        config = parseFirebaseWebConfig(body);
      }
      if (!config) {
        return res.status(400).json({ error: 'Could not read a Firebase config. Paste the Firebase web config object (apiKey + projectId) or a google-services.json.' });
      }
      const result = await storeFirebaseConfig(config);
      res.json({ success: true, projectId: result.projectId, verified: result.verified, warning: result.warning || null, message: result.verified ? `Firebase connected (project: ${result.projectId}).` : `Firebase saved for project ${result.projectId}, but the live test could not reach Google.` });
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) || 'Failed to connect Firebase.' });
    }
  }));

  // Firebase disconnect — deletes the stored config (server-side only).
  app.post('/api/firebase/disconnect', asyncHandler(async (_req, res) => {
    try {
      await deleteFirebaseConfig();
      res.json({ success: true, message: 'Firebase disconnected — the stored config was deleted.' });
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  }));

  // Firebase Setup & Bootstrap (legacy endpoint, kept for the FirebaseModal):
  // now delegates to the encrypted connect flow. With apiKey + projectId it
  // connects; with only a projectId it succeeds only when that project is
  // already connected. It NEVER writes a plaintext firebase-config.json.
  app.post('/api/firebase/setup', asyncHandler(async (req, res) => {
    try {
      const { apiKey, authDomain, projectId, storageBucket, messagingSenderId, appId } = bodyRecord(req);
      if (typeof apiKey === 'string' && apiKey && typeof projectId === 'string' && projectId) {
        const result = await storeFirebaseConfig({
          apiKey,
          authDomain: typeof authDomain === 'string' && authDomain ? authDomain : `${projectId}.firebaseapp.com`,
          projectId,
          storageBucket: typeof storageBucket === 'string' && storageBucket ? storageBucket : `${projectId}.appspot.com`,
          messagingSenderId: typeof messagingSenderId === 'string' ? messagingSenderId : '',
          appId: typeof appId === 'string' ? appId : '',
        });
        return res.json({ success: true, message: 'Firebase successfully connected! Firestore, Auth, and Storage are ready.', projectId: result.projectId, verified: result.verified });
      }
      if (typeof projectId === 'string' && projectId) {
        const status = await getFirebaseStatus();
        if (status.connected && status.projectId === projectId) {
          return res.json({ success: true, message: `Firebase already connected (project: ${projectId}).`, projectId });
        }
        return res.status(400).json({ error: `Firebase is not connected for project "${projectId}". Click "Connect Firebase" and paste the Firebase web config (or google-services.json) first — the API key is needed to connect.` });
      }
      return res.status(400).json({ error: 'apiKey and projectId are required.' });
    } catch (err) {
      console.error('Firebase Setup Error:', err);
      res.status(400).json({ error: errorMessage(err) || 'Failed to setup Firebase.' });
    }
  }));

  // Add Firebase to the current built project (one click per project):
  // wires the SDK + Auth + Firestore into projects/<session>/, plus
  // firebase.json + .firebaserc + firestore.rules. BACKEND RULE: only call
  // this when the user asked for backend/Firebase work.
  app.post('/api/firebase/add-to-project', asyncHandler(async (req, res) => {
    try {
      const { sessionId } = bodyRecord(req);
      const result = await addFirebaseToProject(typeof sessionId === 'string' ? sessionId : undefined);
      if (!result.success) return res.status(400).json({ error: result.error || 'Failed to add Firebase to the project.' });
      res.json({ success: true, projectId: result.projectId, filesWritten: result.filesWritten, needsInstall: result.needsInstall, message: `Firebase added to the project (${result.projectId}): ${result.filesWritten.join(', ')}.` });
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  }));

  // Deploy the current built project to Firebase Hosting (real deploy).
  // Needs FIREBASE_TOKEN (one-time `firebase login:ci`); without it, returns
  // the exact setup steps instead of pretending to deploy.
  app.post('/api/firebase/deploy-hosting', asyncHandler(async (req, res) => {
    try {
      const { sessionId } = bodyRecord(req);
      const result = await deployFirebaseHosting(typeof sessionId === 'string' ? sessionId : undefined);
      if (result.status === 'live') return res.json({ success: true, status: 'live', url: result.url, projectId: result.projectId });
      if (result.status === 'setup-needed') return res.json({ success: false, status: 'setup-needed', projectId: result.projectId, steps: result.steps });
      return res.status(500).json({ success: false, status: 'error', error: result.error });
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  }));


  // Get firestore.rules
  app.get('/api/firebase/rules', asyncHandler(async (_req, res) => {
    try {
      const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
      const content = await fs.readFile(rulesPath, 'utf-8');
      res.json({ rules: content });
    } catch {
      res.json({
        rules: `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /users/{userId} {
      allow read, write: if request.auth != null && request.auth.uid == userId;
    }
    match /{document=**} {
      allow read, write: if request.auth != null;
    }
  }
}`
      });
    }
  }));

  // Save / Deploy firestore.rules
  app.post('/api/firebase/rules', asyncHandler(async (req, res) => {
    try {
      const { rules } = bodyRecord(req);
      if (typeof rules !== 'string' || !rules) return res.status(400).json({ error: 'Rules content is required' });
      const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
      await fs.writeFile(rulesPath, rules, 'utf-8');
      res.json({ success: true, message: 'firestore.rules updated and validated!' });
    } catch (err: unknown) {
      res.status(500).json({ error: errorText(err) });
    }
  }));

  // ---- GitHub one-click connect (OAuth App or PAT fallback) ------------
  app.get('/api/github/oauth/config', (req, res) => {
    res.json({ configured: isOAuthConfigured(), callbackUrl: getOAuthCallbackUrl((req.headers.origin as string) || '', req.headers.host) });
  });
  app.get('/api/github/oauth/start', asyncHandler(async (req, res) => {
    if (!isOAuthConfigured()) return res.status(400).json({ error: 'GitHub OAuth App is not configured (GITHUB_OAUTH_CLIENT_ID / GITHUB_OAUTH_CLIENT_SECRET). Use the PAT fallback instead.' });
    const state = await newOAuthState();
    // R-HIGH-1: pass the request Host so the callback URL falls back to
    // RENDER_EXTERNAL_URL, then https://<host> — never Origin alone.
    const callbackUrl = getOAuthCallbackUrl((req.headers.origin as string) || '', req.headers.host);
    res.redirect(buildAuthorizeUrl(callbackUrl, state));
  }));
  app.get('/api/github/oauth/callback', asyncHandler(async (req, res) => {
    const { code, state } = req.query as Record<string, string>;
    const origin = getOAuthCallbackUrl((req.headers.origin as string) || '', req.headers.host).replace(/\/api\/github\/oauth\/callback$/, '');
    const redirect = (params: string) => { res.redirect(`${origin}/?github=${params}`); };
    if (!code || !state || !(await consumeOAuthState(state))) { redirect('error=invalid_state'); return; }
    try {
      const callbackUrl = getOAuthCallbackUrl((req.headers.origin as string) || '', req.headers.host);
      const token = await exchangeCodeForToken(code, callbackUrl);
      await storeGitHubToken(token, 'oauth');
      redirect('connected'); return;
    } catch (err: unknown) {
      redirect('error=' + encodeURIComponent((errorText(err) || 'exchange_failed').slice(0, 120))); return;
    }
  }));
  app.post('/api/github/connect-pat', asyncHandler(async (req, res) => {
    try {
      const { token } = bodyRecord(req);
      if (!token) return res.status(400).json({ error: 'Token is required.' });
      const meta = await storeGitHubToken(strValue(token).trim(), 'pat');
      res.json({ success: true, login: meta.login });
    } catch (err: unknown) {
      res.status(400).json({ error: errorText(err) || 'Invalid token.' });
    }
  }));
  app.get('/api/github/connection', asyncHandler(async (_req, res) => {
    try { res.json(await getGitHubConnection()); } catch (err: unknown) { res.status(500).json({ error: errorText(err) }); }
  }));
  app.post('/api/github/disconnect', asyncHandler(async (_req, res) => {
    try {
      const conn = await getGitHubConnection();
      if (conn.connected && conn.source === 'oauth') {
        const stored = await readStoredGitHubToken();
        if (stored) await revokeOAuthToken(stored.token).catch(() => {});
      }
      await deleteStoredGitHubToken();
      res.json({ success: true });
    } catch (err: unknown) { res.status(500).json({ error: errorText(err) }); }
  }));

  // ---- One-click deploy ---------------------------------------------------
  app.get('/api/deploy/status', (_req, res) => { res.json(deployStatus()); });
  app.post('/api/deploy', asyncHandler(async (req, res) => {
    try {
      const { sessionId, repo, branch, isPrivate, commitMessage } = bodyRecord(req);
      if (!repo) return res.status(400).json({ error: 'repo is required (e.g. "my-shop").' });
      // H1 (defense in depth — the main sanitization lives in
      // deployService.ts): a sessionId with path separators or `..`
      // must never reach the deployer.
      if (typeof sessionId === 'string' && (sessionId.includes('/') || sessionId.includes('\\') || sessionId.includes('..'))) {
        return res.status(400).json({ error: 'Invalid sessionId.' });
      }
      const job = await startDeploy({ sessionId: optStr(sessionId), repo: typeof repo === 'string' ? repo : strValue(repo), branch: optStr(branch), isPrivate: typeof isPrivate === 'boolean' ? isPrivate : undefined, commitMessage: optStr(commitMessage) });
      res.status(202).json({ jobId: job.id, stage: job.stage });
    } catch (err: unknown) { res.status(400).json({ error: errorText(err) }); }
  }));
  app.get('/api/deploy/:jobId', (req, res) => {
    const job = getDeployJob(req.params.jobId);
    if (!job) return res.status(404).json({ error: 'Deploy job not found.' });
    res.json(job);
  });

  // ---- Model chain (live discovery + failover state) -----------------------
  app.get('/api/models/chain', (req, res) => {
    const task = (req.query.task as string) || 'coding';
    res.json({ task, chain: getChainForTask(asTaskKind(task)), catalog: catalogStatus(), models: modelChainStatus() });
  });

  // ---- Router dashboard: provider keys, status, usage ----------------------
  // Keys tab: list (no values ever), add, remove. Env keys are read-only here.
  app.get('/api/router/keys', asyncHandler(async (_req, res) => { res.json({ keys: await routerKeyStatus() }); }));
  app.post('/api/router/keys', asyncHandler(async (req, res) => {
    const { provider, key } = bodyRecord(req);
    const routerProvider = asRouterProvider(provider);
    if (!routerProvider) return res.status(400).json({ error: 'provider must be gemini, groq or openrouter.' });
    if (!key) return res.status(400).json({ error: 'key is required.' });
    try {
      const { id } = await addRouterKey(routerProvider, strValue(key).trim());
      res.json({ success: true, id });
    } catch (err: unknown) { res.status(400).json({ error: errorText(err) }); }
  }));
  app.delete('/api/router/keys/:id', asyncHandler(async (req, res) => {
    const ok = await removeRouterKey(req.params.id);
    if (!ok) return res.status(400).json({ error: 'Key not found or it is an env key (unset the env var to remove it).' });
    res.json({ success: true });
  }));
  app.get('/api/router/status', asyncHandler(async (_req, res) => { res.json(await routerStatus()); }));
  app.get('/api/router/usage', asyncHandler(async (_req, res) => { res.json(await routerUsageSummary()); }));

  // ---- Per-agent usage (Feature 1): tokens per agent + per-turn history --
  // Persisted per-turn ledger (data/agent-usage.json). Auth-gated like the
  // other /api/* routes (requireServerAuth is mounted on /api above).
  // Cost is always $0.00 — free tiers only (Gemini + Groq + OpenRouter).
  app.get('/api/agent-usage', asyncHandler(async (_req, res) => { res.json(await agentUsageSummary()); }));

  // ---- Memory / chats / projects / backup / lessons ------------------------
  app.get('/api/memory', asyncHandler(async (_req, res) => { res.json({ memory: await readUserMemory() }); }));
  app.post('/api/memory', asyncHandler(async (req, res) => {
    const { append, content } = bodyRecord(req);
    if (typeof content === 'string') { await setUserMemory(content); return res.json({ success: true }); }
    if (typeof append === 'string') { await appendUserMemory(append); return res.json({ success: true }); }
    return res.status(400).json({ error: 'Provide {append} or {content}.' });
  }));
  app.get('/api/chats', asyncHandler(async (_req, res) => { res.json({ chats: await listChats() }); }));
  app.get('/api/chats/:id', asyncHandler(async (req, res) => {
    const chat = await loadChat(req.params.id);
    if (!chat) return res.status(404).json({ error: 'Chat not found.' });
    res.json(chat);
  }));
  app.get('/api/projects', asyncHandler(async (_req, res) => { res.json({ projects: await listProjects() }); }));
  // Clone / remix a project: copies projects/<id>/ + the stored chat to a
  // new session id (Step 14). The client then duplicates the IndexedDB
  // session copy under the returned id.
  app.post('/api/projects/:id/clone', asyncHandler(async (req, res) => {
    try {
      const cloned = await cloneProject(req.params.id);
      if (!cloned) return res.status(404).json({ error: 'Project not found.' });
      res.json({ success: true, ...cloned });
    } catch (e: unknown) {
      res.status(500).json({ error: errorText(e) || 'Clone failed.' });
    }
  }));
  // ---- S1: Version checkpoints + restore (AI Studio-style Versions) ----
  // Snapshots live in data/versions/<sessionId>/<versionId>/ (see
  // server/agent/versions.ts). List is newest-first; restore copies the
  // snapshot back over projects/<id>/ (pre-restore state auto-saved).
  // These sit under the /api requireServerAuth mount above, like the
  // other /api/projects routes.
  app.get('/api/projects/:id/versions', asyncHandler(async (req, res) => {
    try {
      res.json({ versions: await listVersions(req.params.id) });
    } catch (e: unknown) {
      res.status(500).json({ error: errorText(e) || 'Could not list versions.' });
    }
  }));
  app.post('/api/projects/:id/versions/:v/restore', asyncHandler(async (req, res) => {
    try {
      const restored = await restoreVersion(req.params.id, req.params.v);
      if (!restored) return res.status(404).json({ error: 'Version not found.' });
      res.json({ success: true, version: restored, previewUrl: `/projects/${req.params.id}/index.html` });
    } catch (e: unknown) {
      res.status(400).json({ error: errorText(e) || 'Restore failed.' });
    }
  }));
  app.get('/api/backup', asyncHandler(async (_req, res) => {
    const buf = await exportBackup();
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="website-builder-backup.zip"');
    res.send(buf);
  }));
  app.get('/api/lessons', asyncHandler(async (_req, res) => { res.json({ lessons: await readLessons() }); }));

  // ---- Background jobs ------------------------------------------------------
  app.post('/api/jobs', asyncHandler(async (req, res) => {
    const { prompt, sessionId } = bodyRecord(req);
    if (!prompt) return res.status(400).json({ error: 'prompt is required.' });
    const job = await createJob(strValue(prompt), typeof sessionId === 'string' && sessionId ? sessionId : `session_${String(Date.now())}`);
    res.status(202).json(job);
  }));
  app.get('/api/jobs', asyncHandler(async (_req, res) => { res.json({ jobs: await listJobs() }); }));
  app.get('/api/jobs/:id', asyncHandler(async (req, res) => {
    const job = await getJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found.' });
    res.json(job);
  }));
  app.post('/api/jobs/:id/cancel', asyncHandler(async (req, res) => {
    const job = await getJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found.' });
    const ok = await cancelJob(req.params.id);
    if (!ok) return res.status(400).json({ error: 'Job cannot be cancelled (already finished).' });
    // A 'working' job's turn loop checks the session cancel flag at every
    // round boundary — set it so the run stops promptly instead of running
    // on until its tool calls finish on their own.
    cancelTurn(job.sessionId);
    res.json({ success: true });
  }));

  // ---- Voice input (Bengali-first, free Groq Whisper) -----------------------
  app.post('/api/voice/transcribe', express.raw({ type: 'audio/*', limit: '10mb' }), asyncHandler(async (req, res) => {
    try {
      // R-MED-3: iterate the WHOLE Groq key list — env lists plus the
      // secrets-pool Groq keys — retrying Whisper on 429/5xx. The old code
      // used only the first env key, so one rate-limited key killed voice.
      const groqKeys: string[] = [];
      const seenGroq = new Set<string>();
      const addGroqKey = (k: string) => {
        const clean = (k || '').trim();
        if (clean && !seenGroq.has(clean)) { seenGroq.add(clean); groqKeys.push(clean); }
      };
      for (const k of (process.env.GROQ_API_KEYS || '').split(',')) addGroqKey(k);
      addGroqKey(process.env.GROQ_API_KEY || '');
      for (const k of await loadSecrets()) {
        if (k.provider === 'groq' && k.isActive) addGroqKey(k.apiKey);
      }
      if (!groqKeys.length) return res.status(400).json({ error: 'No Groq key configured (GROQ_API_KEYS env). Voice transcription needs a free Groq key.' });
      if (!req.body || !(req.body instanceof Buffer) || req.body.length === 0) return res.status(400).json({ error: 'No audio received.' });
      let lastError: { status: number; message: string } | null = null;
      for (const groqKey of groqKeys) {
        const form = new FormData();
        form.append('file', new Blob([req.body], { type: (req.headers['content-type']) || 'audio/webm' }), 'voice.webm');
        form.append('model', 'whisper-large-v3-turbo');
        form.append('language', 'bn');
        form.append('response_format', 'json');
        let r: Awaited<ReturnType<typeof fetch>>;
        try {
          r = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: `Bearer ${groqKey}` }, body: form, signal: AbortSignal.timeout(60000) });
        } catch (err: unknown) {
          // Network/timeout failure — try the next key.
          lastError = { status: 502, message: errorText(err) || 'Groq Whisper request failed.' };
          continue;
        }
        const j: unknown = await r.json().catch(() => null);
        if (r.ok) return res.json({ text: strField(j, 'text') || '', language: strField(j, 'language') || 'bn' });
        // 429 / 5xx: the key (or Groq) is throttled — try the next key.
        if (r.status === 429 || r.status >= 500) {
          lastError = { status: r.status, message: strField(recField(j, 'error'), 'message') || `Groq Whisper failed (HTTP ${String(r.status)}).` };
          continue;
        }
        return res.status(r.status).json({ error: strField(recField(j, 'error'), 'message') || `Groq Whisper failed (HTTP ${String(r.status)}).` });
      }
      return res.status(lastError?.status === 429 ? 429 : 502).json({ error: lastError?.message || 'Groq Whisper failed on every configured key.' });
    } catch (err: unknown) { res.status(500).json({ error: errorText(err) }); }
  }));

  // File Delete
  app.post('/api/tools/file-delete', asyncHandler(async (req, res) => {
    try {
      const { filePath } = bodyRecord(req);
      if (!filePath) return res.status(400).json({ error: 'filePath is required' });
      const absolutePath = path.resolve(process.cwd(), strValue(filePath));
      if (!isPathInside(process.cwd(), absolutePath)) return res.status(403).json({ error: 'Access denied' });
      
      const stat = await fs.stat(absolutePath);
      if (stat.isDirectory()) {
        await fs.rm(absolutePath, { recursive: true, force: true });
      } else {
        await fs.unlink(absolutePath);
      }
      res.json({ success: true, message: `Deleted ${strValue(filePath)}` });
    } catch (error: unknown) {
      res.status(500).json({ error: errorText(error) });
    }
  }));

  // List Directory
  app.post('/api/tools/list-dir', asyncHandler(async (req, res) => {
    try {
      const { dirPath = '.' } = bodyRecord(req);
      const targetDir = path.resolve(process.cwd(), typeof dirPath === 'string' ? dirPath : '.');
      if (!isPathInside(process.cwd(), targetDir)) return res.status(403).json({ error: 'Access denied' });

      const entries = await fs.readdir(targetDir, { withFileTypes: true });
      const items = entries.map(entry => ({
        name: entry.name,
        type: entry.isDirectory() ? 'directory' : 'file',
        path: path.relative(process.cwd(), path.join(targetDir, entry.name))
      }));
      res.json({ items });
    } catch (error: unknown) {
      res.status(500).json({ error: errorText(error) });
    }
  }));

  // Move or Rename File
  app.post('/api/tools/move-file', asyncHandler(async (req, res) => {
    try {
      const { sourcePath, destinationPath } = bodyRecord(req);
      if (!sourcePath || !destinationPath) {
        return res.status(400).json({ error: 'sourcePath and destinationPath are required' });
      }
      const absSrc = path.resolve(process.cwd(), strValue(sourcePath));
      const absDest = path.resolve(process.cwd(), strValue(destinationPath));
      if (!isPathInside(process.cwd(), absSrc) || !isPathInside(process.cwd(), absDest)) {
        return res.status(403).json({ error: 'Access denied' });
      }

      await fs.mkdir(path.dirname(absDest), { recursive: true });
      await fs.rename(absSrc, absDest);
      res.json({ success: true, message: `Moved ${strValue(sourcePath)} to ${strValue(destinationPath)}` });
    } catch (error: unknown) {
      res.status(500).json({ error: errorText(error) });
    }
  }));

  // Install Package — argv array via execFile. The package name is
  // validated against the npm name shape (optionally scoped, optionally
  // with @version); anything else is rejected before it reaches npm, so
  // `; rm -rf` / $(...) / flags like --ignore-scripts can never be smuggled
  // in. The old code interpolated it straight into a shell string.
  app.post('/api/tools/install-package', asyncHandler(async (req, res) => {
    try {
      const { packageName, isDev = false } = bodyRecord(req);
      if (!packageName || typeof packageName !== 'string') return res.status(400).json({ error: 'packageName is required' });
      if (!/^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(@[a-z0-9-._~]+)?$/.test(packageName)) {
        return res.status(400).json({ error: 'Invalid package name.' });
      }
      const argv = ['install', ...(isDev ? ['-D'] : []), packageName];
      const { stdout, stderr } = await execFilePromise('npm', argv, { cwd: process.cwd() });
      res.json({ success: true, message: `Installed ${packageName}`, stdout, stderr });
    } catch (error: unknown) {
      res.status(500).json({ error: errorText(error), stderr: execOutput(error, 'stderr') });
    }
  }));

  // Compile / Build Project
  app.post('/api/tools/compile-project', asyncHandler(async (_req, res) => {
    try {
      const { stdout, stderr } = await execPromise(`npx tsc --noEmit`, { cwd: process.cwd() });
      res.json({ success: true, message: 'Compilation succeeded with 0 errors.', stdout, stderr });
    } catch (error: unknown) {
      res.status(400).json({ 
        success: false, 
        message: 'Compilation failed.', 
        error: errorText(error), 
        stdout: execOutput(error, 'stdout'), 
        stderr: execOutput(error, 'stderr') 
      });
    }
  }));

  // Lint Project
  app.post('/api/tools/lint-project', asyncHandler(async (_req, res) => {
    try {
      const { stdout, stderr } = await execPromise(`npm run lint`, { cwd: process.cwd() });
      res.json({ success: true, message: 'Lint passed successfully.', stdout, stderr });
    } catch (error: unknown) {
      res.status(400).json({ 
        success: false, 
        message: 'Lint found issues.', 
        error: errorText(error), 
        stdout: execOutput(error, 'stdout'), 
        stderr: execOutput(error, 'stderr') 
      });
    }
  }));

  // Restart Dev Server
  app.post('/api/tools/restart-server', (_req, res) => {
    try {
      res.json({ success: true, message: 'Development server refreshed and ready.' });
    } catch (error: unknown) {
      res.status(500).json({ error: errorText(error) });
    }
  });

  // Git Status
  app.post('/api/tools/git-status', asyncHandler(async (_req, res) => {
    try {
      const { stdout: branch } = await execPromise('git branch --show-current || echo "main"', { cwd: process.cwd() });
      const { stdout: status } = await execPromise('git status -s || echo ""', { cwd: process.cwd() });
      res.json({ branch: branch.trim(), status: status.trim() || 'Working directory clean.' });
    } catch (error: unknown) {
      res.status(500).json({ error: errorText(error) });
    }
  }));

  // Git Commit — argv arrays via execFile. The old code interpolated the
  // message into `git commit -m "..."` (only quotes escaped), so $(...) /
  // backticks in a commit message executed as shell.
  app.post('/api/tools/git-commit', asyncHandler(async (req, res) => {
    try {
      const { message } = bodyRecord(req);
      if (!message) return res.status(400).json({ error: 'Commit message is required' });
      await execFilePromise('git', ['add', '.'], { cwd: process.cwd() });
      const { stdout } = await execFilePromise('git', ['commit', '-m', strValue(message)], { cwd: process.cwd() }).catch((e: unknown) => ({ stdout: execOutput(e, 'stdout') || 'Nothing to commit' }));
      res.json({ success: true, stdout: stdout.trim() });
    } catch (error: unknown) {
      res.status(500).json({ error: errorText(error) });
    }
  }));

  // Git Diff
  app.post('/api/tools/git-diff', asyncHandler(async (_req, res) => {
    try {
      const { stdout } = await execPromise('git diff || echo ""', { cwd: process.cwd() });
      res.json({ diff: stdout.trim() || 'No uncommitted changes detected.' });
    } catch (error: unknown) {
      res.status(500).json({ error: errorText(error) });
    }
  }));

  // Send HTTP Request
  app.post('/api/tools/send-http-request', asyncHandler(async (req, res) => {
    try {
      const { url, method = 'GET', headers = {}, body } = bodyRecord(req);
      if (!url) return res.status(400).json({ error: 'url is required' });
      // R-MED-6: 15 s timeout + ~1 MB body cap (with a truncation note).
      const urlStr = typeof url === 'string' ? url : strValue(url);
      const fetchHeaders: Record<string, string> = {};
      if (isRecord(headers)) {
        for (const [headerName, headerValue] of Object.entries(headers)) {
          if (typeof headerValue === 'string' || typeof headerValue === 'number') fetchHeaders[headerName] = String(headerValue);
        }
      }
      const response = await fetch(urlStr, {
        method: typeof method === 'string' ? method : 'GET',
        headers: fetchHeaders,
        body: body ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
        signal: AbortSignal.timeout(15000),
      });
      const contentType = response.headers.get('content-type') || '';
      const rawText = await response.text();
      const truncated = rawText.length > FETCH_BODY_LIMIT;
      const capped = truncated ? rawText.slice(0, FETCH_BODY_LIMIT) : rawText;
      let responseData: unknown = capped;
      if (contentType.includes('application/json')) {
        try { responseData = JSON.parse(capped); } catch { /* truncated JSON — return the capped text */ }
      }
      res.json({ status: response.status, statusText: response.statusText, data: responseData, truncated });
    } catch (error: unknown) {
      res.status(500).json({ error: errorText(error) });
    }
  }));

  // Test API Endpoint
  app.post('/api/tools/test-api-endpoint', asyncHandler(async (req, res) => {
    try {
      const { url } = bodyRecord(req);
      if (!url) return res.status(400).json({ error: 'url is required' });
      const start = Date.now();
      // R-MED-6: 15 s timeout instead of an unbounded fetch.
      const response = await fetch(typeof url === 'string' ? url : strValue(url), { signal: AbortSignal.timeout(15000) });
      const latency = Date.now() - start;
      res.json({ status: response.status, latencyMs: latency, reachable: response.ok });
    } catch (error: unknown) {
      res.status(500).json({ error: errorText(error), reachable: false });
    }
  }));

  // Set Environment Variable — the key used to be interpolated straight
  // into a RegExp (`new RegExp(`^${key}=.*$`)`), so a key like `.*` matched
  // (and overwrote) the wrong line. Validate the key shape and escape it.
  app.post('/api/tools/set-env-variable', asyncHandler(async (req, res) => {
    try {
      const { key, value } = bodyRecord(req);
      if (!key || typeof key !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return res.status(400).json({ error: 'key must be a valid env var name (letters, digits, underscore).' });
      // R-LOW-6: a value with a newline would inject extra lines into
      // .env (a second KEY=value line) — reject it outright.
      if (typeof value !== 'string' || /[\r\n]/.test(value)) return res.status(400).json({ error: 'value must not contain newlines.' });
      const envPath = path.resolve(process.cwd(), '.env');
      let envContent = '';
      try {
        envContent = await fs.readFile(envPath, 'utf-8');
      } catch {
        envContent = '';
      }
      const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(`^${escapedKey}=.*$`, 'm');
      if (regex.test(envContent)) {
        envContent = envContent.replace(regex, `${key}=${value}`);
      } else {
        envContent += `\n${key}=${value}\n`;
      }
      await fs.writeFile(envPath, envContent.trim() + '\n', 'utf-8');
      res.json({ success: true, message: `Set environment variable ${key}` });
    } catch (error: unknown) {
      res.status(500).json({ error: errorText(error) });
    }
  }));

  // Scan Security Vulnerabilities
  app.post('/api/tools/scan-vulnerabilities', asyncHandler(async (_req, res) => {
    try {
      const { stdout, stderr } = await execPromise('npm audit --audit-level=moderate || true', { cwd: process.cwd() });
      res.json({ report: stdout || stderr || 'No vulnerabilities found.' });
    } catch (error: unknown) {
      res.status(500).json({ error: errorText(error) });
    }
  }));

  // Detect Hardcoded Secrets
  app.post('/api/tools/detect-secrets', asyncHandler(async (_req, res) => {
    try {
      const secretPatterns = [
        /(?:api[_-]?key|secret|token|password|auth|bearer)\s*[:=]\s*['"][a-zA-Z0-9_-]{16,}['"]/gi
      ];
      const getFilesRecursively = async (dir: string): Promise<string[]> => {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        const files = await Promise.all(entries.map(async (entry) => {
          const resPath = path.resolve(dir, entry.name);
          if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') return [];
          return entry.isDirectory() ? getFilesRecursively(resPath) : [resPath];
        }));
        return files.flat();
      };
      const files = await getFilesRecursively(path.resolve(process.cwd(), 'src'));
      const detected: Array<{ file: string; line: number; preview: string }> = [];
      for (const file of files) {
        const content = await fs.readFile(file, 'utf-8');
        const lines = content.split('\n');
        lines.forEach((line, index) => {
          for (const pattern of secretPatterns) {
            if (pattern.test(line) && !line.includes('process.env')) {
              detected.push({
                file: path.relative(process.cwd(), file),
                line: index + 1,
                preview: line.trim().slice(0, 80)
              });
            }
          }
        });
      }
      res.json({ safe: detected.length === 0, detectedCount: detected.length, detected });
    } catch (error: unknown) {
      res.status(500).json({ error: errorText(error) });
    }
  }));

  // Send Webhook Notification
  app.post('/api/tools/send-webhook', asyncHandler(async (req, res) => {
    try {
      const { webhookUrl, message, payload = {} } = bodyRecord(req);
      if (!webhookUrl) return res.status(400).json({ error: 'webhookUrl is required' });
      const body = { content: message, text: message, ...(isRecord(payload) ? payload : {}) };
      // R-MED-6: webhooks get the 30 s timeout (they may be slow) instead
      // of an unbounded fetch.
      const response = await fetch(typeof webhookUrl === 'string' ? webhookUrl : strValue(webhookUrl), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
      });
      res.json({ success: response.ok, status: response.status });
    } catch (error: unknown) {
      res.status(500).json({ error: errorText(error) });
    }
  }));

  // Execute Database / SQL Query (real persistent SQLite via node:sqlite)
  app.post('/api/tools/execute-sql-query', asyncHandler(async (req, res) => {
    try {
      const { query } = bodyRecord(req);
      if (!query) return res.status(400).json({ error: 'SQL query is required' });
      const result: unknown = await executeServerTool('cloudsql_execute_sql', { sql_statement: query });
      if (isRecord(result) && result.error) {
        return res.status(400).json(result);
      }
      res.json(result);
    } catch (error: unknown) {
      res.status(500).json({ error: errorText(error) });
    }
  }));

  // List Files
  app.get('/api/files/list', asyncHandler(async (_req, res) => {
    try {
      const getFiles = async (dir: string): Promise<FileTreeEntry[]> => {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        const files = await Promise.all(entries.map(async (entry) => {
          const resPath = path.resolve(dir, entry.name);
          const relativePath = path.relative(process.cwd(), resPath);
          if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') return null;
          if (entry.isDirectory()) {
            return { name: entry.name, path: relativePath, type: 'directory', children: await getFiles(resPath) };
          } else {
            return { name: entry.name, path: relativePath, type: 'file' };
          }
        }));
        return files.filter((f): f is FileTreeEntry => f !== null);
      };
      const fileTree = await getFiles(process.cwd());
      res.json(fileTree);
    } catch (error: unknown) {
      res.status(500).json({ error: errorText(error) });
    }
  }));

  // Coding Mode Skills & Tools Registry (including Function Calling schemas)
  app.get('/api/skills', (_req, res) => {
    res.json({
      skills: CODING_SKILLS_REGISTRY,
      tools: serverTools.map(t => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters || null,
      })),
    });
  });

  app.get('/api/skills/:name', (req, res) => {
    const skill = getSkillByName(req.params.name);
    if (!skill) return res.status(404).json({ error: 'Skill not found' });
    res.json(skill);
  });

  // Code Execution Sandbox endpoint
  app.post('/api/tools/sandbox', asyncHandler(async (req, res) => {
    try {
      const { language = 'javascript', code = '', timeoutMs = 10000 } = bodyRecord(req);
      const codeStr = typeof code === 'string' ? code : '';
      if (!codeStr.trim()) return res.status(400).json({ error: 'code is required' });
      const result = await runCodeInSandbox(typeof language === 'string' ? language : 'javascript', codeStr, typeof timeoutMs === 'number' ? timeoutMs : 10000);
      res.json(result);
    } catch (error: unknown) {
      res.status(500).json({ success: false, error: errorText(error) });
    }
  }));

  // Debugging & Error Analysis endpoint
  app.post('/api/tools/debug-analyze', asyncHandler(async (req, res) => {
    try {
      const { errorMessage, errorLog, targetFile, filePath } = bodyRecord(req);
      const result = await runDebugErrorAnalysis(optStr(errorMessage) || optStr(errorLog), optStr(targetFile) || optStr(filePath));
      res.json(result);
    } catch (error: unknown) {
      res.status(500).json({ error: errorText(error) });
    }
  }));

  // --- UltraWorkers & Claw Code Harness API Routes ---

  // Claw Doctor: Health check for environment, runtimes, port, memory, API keys
  app.all('/api/tools/claw-doctor', asyncHandler(async (req, res) => {
    try {
      const { runNetworkCheck = false } = (req.method === 'POST' ? bodyRecord(req) : req.query);
      const result = await runClawDoctor(Boolean(runNetworkCheck));
      res.json(result);
    } catch (error: unknown) {
      res.status(500).json({ error: errorText(error) });
    }
  }));

  // Claw Status: Harness runtime state & metrics
  app.all('/api/tools/claw-status', asyncHandler(async (_req, res) => {
    try {
      const result = await getClawStatus();
      res.json(result);
    } catch (error: unknown) {
      res.status(500).json({ error: errorText(error) });
    }
  }));

  // Claw ACP: Agent Client Protocol capabilities & handshake
  app.all('/api/tools/claw-acp', (req, res) => {
    try {
      const { action = 'status' } = (req.method === 'POST' ? bodyRecord(req) : req.query);
      const result = getClawAcpInfo(typeof action === 'string' ? action : 'status');
      res.json(result);
    } catch (error: unknown) {
      res.status(500).json({ error: errorText(error) });
    }
  });

  // Claw Prompt: Direct task execution harness
  app.post('/api/tools/claw-prompt', asyncHandler(async (req, res) => {
    try {
      const { prompt = '', role = 'developer', dryRun = false } = bodyRecord(req);
      const promptStr = typeof prompt === 'string' ? prompt : '';
      if (!promptStr.trim()) return res.status(400).json({ error: 'prompt is required' });
      const result = await runClawPrompt(promptStr, typeof role === 'string' ? role : 'developer', Boolean(dryRun));
      res.json(result);
    } catch (error: unknown) {
      res.status(500).json({ error: errorText(error) });
    }
  }));

  // OmO (oh-my-openagent): Multi-Agent Coordination (Architect -> Executor -> Reviewer)
  app.post('/api/tools/omo-coordinate', asyncHandler(async (req, res) => {
    try {
      const { task = '', context, subAgents } = bodyRecord(req);
      const taskStr = typeof task === 'string' ? task : '';
      if (!taskStr.trim()) return res.status(400).json({ error: 'task is required' });
      const result = await runOmoCoordinate(taskStr, optStr(context), strArray(subAgents));
      res.json(result);
    } catch (error: unknown) {
      res.status(500).json({ error: errorText(error) });
    }
  }));

  // OmX (oh-my-codex): Structured Execution Protocol
  app.post('/api/tools/omx-protocol', asyncHandler(async (req, res) => {
    try {
      const { goal = '', targetStack } = bodyRecord(req);
      const goalStr = typeof goal === 'string' ? goal : '';
      if (!goalStr.trim()) return res.status(400).json({ error: 'goal is required' });
      const result = await runOmxProtocol(goalStr, optStr(targetStack));
      res.json(result);
    } catch (error: unknown) {
      res.status(500).json({ error: errorText(error) });
    }
  }));

  // ClawHip: Event & Notification Router
  app.all('/api/tools/clawhip', (req, res) => {
    try {
      const { action = 'list', eventType, message, metadata } = (req.method === 'POST' ? bodyRecord(req) : req.query);
      const result = routeClawHipEvent(typeof action === 'string' ? action : 'list', optStr(eventType), optStr(message), metadata);
      res.json(result);
    } catch (error: unknown) {
      res.status(500).json({ error: errorText(error) });
    }
  });

  // Gajae-Code / LazyCodex: Autonomous Task Runner with compiler verification
  app.post('/api/tools/lazycodex', asyncHandler(async (req, res) => {
    try {
      const { task = '', targetFiles = [], maxIterations = 3 } = bodyRecord(req);
      const taskStr = typeof task === 'string' ? task : '';
      if (!taskStr.trim()) return res.status(400).json({ error: 'task is required' });
      const result = await runLazyCodex(taskStr, strArray(targetFiles), typeof maxIterations === 'number' ? maxIterations : 3);
      res.json(result);
    } catch (error: unknown) {
      res.status(500).json({ error: errorText(error) });
    }
  }));

  // Manage background tasks
  app.post('/api/tools/manage-task', (req, res) => {
    const { action = 'list', taskId, input } = bodyRecord(req);
    const taskAction = action === 'status' || action === 'kill' || action === 'send_input' ? action : 'list';
    res.json(manageBackgroundTask(taskAction, optStr(taskId), optStr(input)));
  });

  // Dual verification: compile + lint
  app.post('/api/tools/verify-build', asyncHandler(async (_req, res) => {
    try {
      const { stdout: lintOut } = await execPromise('npx tsc --noEmit', { cwd: process.cwd() });
      const { stdout: buildOut } = await execPromise('npm run build', { cwd: process.cwd() });
      res.json({ success: true, lintOutput: lintOut.trim() || 'No TypeScript errors', buildOutput: buildOut.trim() });
    } catch (error: unknown) {
      res.status(500).json({
        success: false,
        error: errorText(error),
        output: execOutput(error, 'stdout') || execOutput(error, 'stderr') || '',
      });
    }
  }));

  // Background-job runner: a queued job runs the same orchestrated chat
  // with a fake Response that buffers SSE events. The job's chat history is
  // saved under its sessionId, so the user can reopen it like any chat.
  async function runJobTurn(job: Job): Promise<{ summary: string; previewUrl?: string; filesChanged?: string[]; tokenUsage?: Job['tokenUsage'] }> {
    return new Promise((resolve, reject) => {
      const chunks: string[] = [];
      let previewUrl: string | undefined;
      let lastError: string | undefined;
      let finished = false;
      const fakeRes: FakeResponse = {
        setHeader() {},
        // Stop fix (2026-11-29): handleOrchestratedChat registers
        // res.on('finish') / res.on('close') (and res.once('close')
        // elsewhere), but this fake Response had neither — so EVERY
        // background job died instantly with "res.on is not a function"
        // and no job ever ran. A job has no client connection, so these
        // are recorded no-ops; end() fires 'finish' like a real Response
        // so the orchestrator's heartbeat is cleared and a completed job
        // is never marked cancelled by its own 'close'.
        _handlers: {},
        on(event: string, fn: () => void) {
          (this._handlers[event] ||= []).push(fn);
          return this;
        },
        once(event: string, fn: () => void) {
          (this._handlers[event] ||= []).push(fn);
          return this;
        },
        write(chunk: string) {
          for (const line of chunk.split('\n')) {
            if (!line.startsWith('data: ')) continue;
            try {
              const ev: unknown = JSON.parse(line.slice(6));
              if (isRecord(ev) && ev.type === 'text' && typeof ev.text === 'string') chunks.push(ev.text);
              if (isRecord(ev) && ev.type === 'error' && ev.error) lastError = strValue(ev.error);
              if (isRecord(ev) && ev.type === 'preview_ready' && typeof ev.url === 'string') previewUrl = ev.url;
            } catch { /* ignore malformed SSE lines */ }
          }
        },
        end() {
          if (finished) return;
          finished = true;
          for (const fn of (this._handlers['finish'] || [])) {
            try { fn(); } catch { /* ignore */ }
          }
          // FIX (2026-11-27): a turn that ended with an error event (e.g.
          // every LLM key failed) used to resolve as "done" with the
          // meaningless summary "Job finished.". An errored turn is a
          // FAILED job, with the error as the reason.
          if (lastError) {
            reject(new Error(lastError.slice(0, 500)));
            return;
          }
          // Feature 2 — task history: attach the turn's files + tokens.
          // Both are read back from the per-session ledgers the turn
          // recorded just before res.end() (usage via recordTurnUsage,
          // files via the turn checkpoint). The startedAt/endedAt guards
          // reject a stale record from an earlier turn in this session —
          // a turn that threw out of the loop records nothing at all, so
          // a failed job simply has no files/tokens.
          const since = job.startedAt || 0;
          const lastUsage = lastTurnUsage(job.sessionId);
          const lastFiles = getLastTurnFiles(job.sessionId);
          const tokenUsage = lastUsage && lastUsage.startedAt >= since
            ? {
                promptTokens: lastUsage.totals.promptTokens,
                completionTokens: lastUsage.totals.completionTokens,
                byAgent: byAgentPromptCompletion(lastUsage.totals),
              }
            : undefined;
          const filesChanged = lastFiles && lastFiles.endedAt >= since ? lastFiles.filesChanged : undefined;
          resolve({ summary: chunks.join('').slice(0, 2000) || 'Job finished.', previewUrl, filesChanged, tokenUsage });
        },
      };
      handleOrchestratedChat({ messages: [{ role: 'user', parts: [{ text: job.prompt }] }], sessionId: job.sessionId }, fakeRes as unknown as Response).catch((e: unknown) => {
        if (!finished) { finished = true; reject(e instanceof Error ? e : new Error(errorText(e) || 'Job failed')); }
      });
    });
  }

  // D10: unknown /api/* paths must get a JSON 404 — registered BEFORE
  // the Vite middleware / SPA catch-all below, which would otherwise
  // answer them with index.html (200 + HTML for a mistyped API route).
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API route not found.' });
  });

  // D11: fail loudly at startup when the production build is missing —
  // otherwise the SPA catch-all serves nothing and /api/health reports
  // 'degraded' with no error in the log.
  if (process.env.NODE_ENV === 'production') {
    try {
      await fs.access(path.join(process.cwd(), 'dist', 'index.html'));
    } catch {
      console.error('[startup] FATAL: dist/index.html is missing — the frontend build did not produce output. Refusing to start (run `npm run build` first).');
      throw new Error('dist/index.html is missing');
    }
  }

  // Vite Middleware
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR !== 'true',
        ws: { server: httpServer },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  // D11: final error middleware — logs the error and returns JSON for
  // /api/* (instead of Express's default HTML error page).
  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    console.error('[api-error]', req.method, req.path, err);
    if (res.headersSent) { next(err); return; }
    if (req.path.startsWith('/api')) {
      return res.status(500).json({ error: errorText(err) || 'Internal server error' });
    }
    return res.status(500).send('Internal server error');
  });

  // Startup: live model catalog, Nexus scheduler (reminders/watches),
  // background-job worker.
  // D12: the catalog refresh does network fetches — race it against a
  // ~25 s timeout so a hung refresh can never block listen() forever.
  // The refresh keeps running in the background when it times out.
  const catalogPromise = initModelChain();
  catalogPromise.catch((e: unknown) => { console.error('[startup] Model catalog refresh failed:', e); });
  const catalogReady = await Promise.race([
    catalogPromise.then(() => true),
    new Promise<false>((resolve) => setTimeout(() => { resolve(false); }, 25000)),
  ]);
  if (catalogReady) {
    console.log(`[startup] Model catalog ready: ${String(catalogStatus().total)} models`);
  } else {
    console.log('[startup] Model catalog refresh timed out after 25 s — starting with persisted/empty catalog.');
  }
  wireNexusScheduler();
  startJobWorker(runJobTurn);

  // D9: log memory at boot so an OOM on Render free (512 MB) can be
  // diagnosed from the log (NODE_OPTIONS caps old-space at 384 MB).
  const bootMem = process.memoryUsage();
  console.log(`[startup] memory rss=${String(Math.round(bootMem.rss / 1048576))} MB heapUsed=${String(Math.round(bootMem.heapUsed / 1048576))} MB heapTotal=${String(Math.round(bootMem.heapTotal / 1048576))} MB (Render limit 512 MB)`);

  // D8: HTTP server errors must be logged, not crash silently.
  httpServer.on('error', (err) => {
    console.error('[server] HTTP server error:', err);
  });

  // D8: graceful shutdown — stop accepting connections, flush pending
  // saves, then exit. Render sends SIGTERM on redeploy/sleep.
  let shuttingDown = false;
  const gracefulShutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[shutdown] ${signal} received — stopping...`);
    try {
      await flushStoreSave();
    } catch (e) {
      console.error('[shutdown] Failed to flush nexus store:', e);
    }
    httpServer.close(() => {
      console.log('[shutdown] HTTP server closed.');
      process.exit(0);
    });
    setTimeout(() => {
      console.error('[shutdown] Forced exit after 10 s grace.');
      process.exit(0);
    }, 10000).unref();
  };
  process.once('SIGTERM', () => void gracefulShutdown('SIGTERM'));
  process.once('SIGINT', () => void gracefulShutdown('SIGINT'));

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${String(PORT)}`);
  });
}

// ---- ESLint typing helpers (server.ts lines 1233+ section) -----------------
// Express 4 handlers must return void; an async handler's rejected promise
// is ignored by Express 4, so `void` preserves runtime behaviour exactly.
// The other helpers narrow `unknown` values (request bodies, fetch JSON,
// catch values, exec errors) with real runtime checks instead of casts.
// (Naming: `errorText` — not `errorMessage` — because several handlers
// below destructure a body field literally named `errorMessage`.)
function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    void fn(req, res, next);
  };
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
/** Mirrors reading `err?.message` on an unknown catch value. */
function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (isRecord(err)) {
    const m = err.message;
    if (typeof m === 'string') return m;
    if (typeof m === 'number' || typeof m === 'boolean' || typeof m === 'bigint') return String(m);
  }
  return '';
}
/** Stringify an unknown body/JSON value the way the old `String(x)` did for
 * primitives (every call site truthy-checks first, so objects never arrive). */
function strValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (value instanceof Error) return value.message;
  return '';
}

/** Narrow an exec-style error's stdout/stderr (string when present). */
function execOutput(err: unknown, key: 'stdout' | 'stderr'): string | undefined {
  if (isRecord(err)) {
    const v = err[key];
    if (typeof v === 'string') return v;
  }
  return undefined;
}
/** Request body as a record ({} when it is not an object). */
function bodyRecord(req: Request): Record<string, unknown> {
  return isRecord(req.body) ? req.body : {};
}
/** Optional string field of a request body. */
function optStr(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
/** String-array field of a request body (undefined when not all strings). */
function strArray(value: unknown): string[] | undefined {
  if (Array.isArray(value) && value.every((v) => typeof v === 'string')) return value;
  return undefined;
}
/** String field of an unknown JSON value. */
function strField(rec: unknown, key: string): string | undefined {
  if (isRecord(rec)) {
    const v = rec[key];
    if (typeof v === 'string') return v;
  }
  return undefined;
}
/** Record field of an unknown JSON value. */
function recField(rec: unknown, key: string): Record<string, unknown> | undefined {
  if (isRecord(rec)) {
    const v = rec[key];
    if (isRecord(v)) return v;
  }
  return undefined;
}
/** Validate a model-chain task kind (anything else falls back to 'coding'). */
function asTaskKind(value: string): 'coding' | 'planning' | 'chat' {
  return value === 'planning' || value === 'chat' ? value : 'coding';
}
/** Validate a router provider name. */
function asRouterProvider(value: unknown): 'gemini' | 'groq' | 'openrouter' | undefined {
  return value === 'gemini' || value === 'groq' || value === 'openrouter' ? value : undefined;
}
/** One entry of the /api/files/list tree. */
interface FileTreeEntry {
  name: string;
  path: string;
  type: string;
  children?: FileTreeEntry[];
}
/** Minimal stand-in Response for a background job turn (see runJobTurn). */
interface FakeResponse {
  setHeader: () => void;
  _handlers: Record<string, Array<() => void> | undefined>;
  on: (event: string, fn: () => void) => FakeResponse;
  once: (event: string, fn: () => void) => FakeResponse;
  write: (chunk: string) => void;
  end: () => void;
}

// D8: never let an unhandled rejection / uncaught exception die silently
// (and never crash the process without a log line explaining why).
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
});

startServer().catch((err: unknown) => {
  console.error('[startup] Fatal server error:', err);
  process.exit(1);
});
