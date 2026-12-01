// Per-chat memory routes — docs/PER_CHAT_MEMORY.md (verbatim contract).
//
// Mounted by server.ts under the existing /api requireServerAuth mount
// (this module adds NO auth of its own — these routes inherit server auth
// automatically). Do NOT mount here.
//
//   GET  /api/chat-memory/:conversationId        { memory }
//   POST /api/chat-memory/:conversationId/record { turn } -> { ok, updatedAtMs }
//   GET  /api/chat-memory/status                { mode, configured, uidLinked, counts }
//
// Every handler catches its own errors and answers 500 with a plain error
// message (no secrets, no stack traces). Handlers never throw, and no
// other chat's memory is ever included in a response.
import type { Express, Request, Response } from 'express';
import {
  loadPerChatMemory,
  recordChatTurn,
  getPerChatMemoryStatus,
  type ChatTurn,
} from './perChatMemory.ts';

function errorMessage(e: unknown): string {
  return e instanceof Error && e.message ? e.message : 'Request failed.';
}

function parseTurn(body: unknown): ChatTurn | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  const turn = b.turn as Record<string, unknown> | undefined;
  if (!turn || typeof turn !== 'object') return null;
  const strArr = (v: unknown): string[] | undefined =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined;
  return {
    userText: typeof turn.userText === 'string' ? turn.userText : '',
    assistantText: typeof turn.assistantText === 'string' ? turn.assistantText : '',
    toolsUsed: strArr(turn.toolsUsed),
    filesChanged: strArr(turn.filesChanged),
    decisions: strArr(turn.decisions),
    openItems: strArr(turn.openItems),
  };
}

export function registerPerChatMemoryRoutes(app: Express): void {
  app.get('/api/chat-memory/status', (_req: Request, res: Response) => {
    void (async () => {
      try {
        res.json(await getPerChatMemoryStatus());
      } catch (e) {
        res.status(500).json({ error: errorMessage(e) });
      }
    })();
  });

  app.get('/api/chat-memory/:conversationId', (req: Request, res: Response) => {
    void (async () => {
      try {
        const memory = await loadPerChatMemory(req.params.conversationId || '');
        res.json({ memory });
      } catch (e) {
        res.status(500).json({ error: errorMessage(e) });
      }
    })();
  });

  app.post('/api/chat-memory/:conversationId/record', (req: Request, res: Response) => {
    void (async () => {
      try {
        const turn = parseTurn(req.body);
        if (!turn) {
          res.status(400).json({ error: 'Provide { turn }.' });
          return;
        }
        const memory = await recordChatTurn(req.params.conversationId || '', turn);
        res.json({ ok: true, updatedAtMs: memory ? memory.updatedAtMs : null });
      } catch (e) {
        res.status(500).json({ error: errorMessage(e) });
      }
    })();
  });
}
