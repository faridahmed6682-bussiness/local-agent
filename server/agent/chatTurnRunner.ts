// Run one orchestrated chat turn WITHOUT an HTTP client — the same
// execution path a typed message takes (POST /api/gemini/chat ->
// handleOrchestratedChat), driven by a fake SSE Response that buffers
// the streamed events.
//
// The fake Response is the proven shape from runJobTurn in server.ts
// (background jobs run the same orchestrated chat the same way): the
// orchestrator registers res.on('finish') / res.on('close'), writes
// `data: {...}` SSE lines, and ends with res.end(). A caller that needs
// progress (a live voice call forwarding `live_browser` / `preview_ready`
// / `action` events to the browser) passes onEvent and gets every parsed
// SSE event as it arrives.
//
// Voice use (server/agent/voiceTaskBridge.ts): a spoken instruction runs
// this runner, so a spoken "build me a website" or "open the browser
// and do X" executes exactly like the same typed message — same intent
// gate, same agent loop, same tools, same chat-history save.
import {
  handleOrchestratedChat,
  type OrchestratedChatRequest,
  type OrchestratedChatResponse,
} from './apiOrchestrator.ts';

export interface ChatTurnEvent {
  type: string;
  [key: string]: unknown;
}

export interface ChatTurnResult {
  /** Final assistant text: the `done` event's fullText when present,
   * otherwise the joined `text` chunks. Empty when the turn errored. */
  text: string;
  /** Preview URL from a `preview_ready` event, when the turn built one. */
  previewUrl?: string;
  /** The turn's `error` event text, when the turn failed. */
  error?: string;
}

export interface RunChatTurnOptions {
  /** Every parsed SSE event, forwarded as it arrives (progress,
   * live_browser, preview_ready, ...). */
  onEvent?: (event: ChatTurnEvent) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Run one turn of the orchestrated chat and return its final text.
 * Never throws for a turn-level failure (an `error` SSE event or a
 * throw inside the loop): the failure is reported in the returned
 * `error` field so the caller can speak it instead of going silent.
 */
export async function runChatTurnAsText(
  req: OrchestratedChatRequest,
  options: RunChatTurnOptions = {},
): Promise<ChatTurnResult> {
  return new Promise((resolve) => {
    const chunks: string[] = [];
    let doneText: string | undefined;
    let previewUrl: string | undefined;
    let lastError: string | undefined;
    let finished = false;

    type Listener = () => void;
    const handlers: Record<string, Listener[]> = {};
    const fakeRes: OrchestratedChatResponse & { _handlers: Record<string, Listener[]> } = {
      _handlers: handlers,
      setHeader() {},
      on(event: string, fn: Listener) {
        const existing = handlers[event] as Listener[] | undefined;
        if (existing) existing.push(fn);
        else handlers[event] = [fn];
        return this;
      },
      once(event: string, fn: Listener) {
        const existing = handlers[event] as Listener[] | undefined;
        if (existing) existing.push(fn);
        else handlers[event] = [fn];
        return this;
      },
      write(chunk: string) {
        for (const line of chunk.split('\n')) {
          if (!line.startsWith('data: ')) continue;
          let ev: unknown;
          try {
            ev = JSON.parse(line.slice(6)) as unknown;
          } catch {
            continue; // malformed SSE line — ignore, like runJobTurn
          }
          if (!isRecord(ev)) continue;
          const event = ev as ChatTurnEvent;
          try {
            options.onEvent?.(event);
          } catch {
            /* a progress listener must never kill the turn */
          }
          if (event.type === 'text' && typeof event.text === 'string' && event.text) {
            chunks.push(event.text);
          }
          if (event.type === 'done' && typeof event.fullText === 'string' && event.fullText) {
            doneText = event.fullText;
          }
          if (event.type === 'error' && event.error !== undefined) {
            lastError = errText(event.error).slice(0, 500);
          }
          if (event.type === 'preview_ready' && typeof event.url === 'string' && event.url) {
            previewUrl = event.url;
          }
        }
      },
      end() {
        if (finished) return;
        finished = true;
        for (const fn of (handlers.finish as Listener[] | undefined) ?? []) {
          try {
            fn();
          } catch {
            /* ignore */
          }
        }
        resolve({
          text: (doneText ?? chunks.join('')).slice(0, 8000),
          ...(previewUrl ? { previewUrl } : {}),
          ...(lastError ? { error: lastError } : {}),
        });
      },
    };

    void handleOrchestratedChat(req, fakeRes).catch((err: unknown) => {
      if (finished) return;
      finished = true;
      resolve({ text: '', error: errText(err).slice(0, 500) });
    });
  });
}
