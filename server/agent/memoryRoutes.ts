// Memory routes — durable memory status + manual sync.
//
// Mounted by the coordinator under the existing /api requireServerAuth
// mount in server.ts (this module adds NO auth of its own — these routes
// inherit server auth automatically). Do NOT mount here; do NOT touch
// server.ts.
//
//   GET  /api/memory/status    { mode, configured, uidLinked, uid, counts, lastSyncAtMs }
//   POST /api/memory/sync      runs syncDown + syncUp, returns their counts
//
// Every handler catches its own errors and answers 500 with a plain error
// message (no secrets, no stack traces). Handlers never throw.
import type { Express, Request, Response } from 'express';
import { getStatus, syncDown, syncUp } from './durableMemory.ts';

function errorMessage(e: unknown): string {
  return e instanceof Error && e.message ? e.message : 'Request failed.';
}

export function registerMemoryRoutes(app: Express): void {
  app.get('/api/memory/status', (_req: Request, res: Response) => {
    void (async () => {
      try {
        res.json(await getStatus());
      } catch (e) {
        res.status(500).json({ error: errorMessage(e) });
      }
    })();
  });

  app.post('/api/memory/sync', (_req: Request, res: Response) => {
    void (async () => {
      try {
        const down = await syncDown();
        const up = await syncUp();
        const status = await getStatus();
        res.json({ down, up, lastSyncAtMs: status.lastSyncAtMs, mode: status.mode });
      } catch (e) {
        res.status(500).json({ error: errorMessage(e) });
      }
    })();
  });
}
