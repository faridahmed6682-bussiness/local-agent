// Voice-task bridge — the decision layer between a live call's spoken
// turns and the typed chat's execution path.
//
// A spoken turn reaches here AFTER the Live session transcribed it
// (server/agent/voiceLive.ts flushes the user turn and hands it over).
// The bridge asks the SAME question the typed path asks, with the SAME
// function (decideIntent from intentGate.ts — the typed path calls it
// at apiOrchestrator.ts:6406):
//   - casual (greeting, small talk, a general question) -> NOT handled
//     here: the Live model already answered it by voice, and running the
//     chat loop as well would speak the answer twice.
//   - task (build, fix, browse, search, files, code, deploy, ...) ->
//     run the turn through runChatTurnAsText (the exact typed-message
//     path: POST /api/gemini/chat -> handleOrchestratedChat), so a spoken
//     "build me a website" or "open the browser and do X" executes
//     exactly like the same typed message — same agent loop, same tools,
//     same browser driving, same chat-history save.
//
// The caller (voiceLive.ts) speaks the returned text back to the user by
// injecting it into the Live session, and forwards `live_browser` /
// `preview_ready` / `action` events to the browser as they arrive, so
// the browser tab opens and the preview appears exactly like a typed
// turn's.
//
// Free models only: nothing here picks a model — the orchestrated chat
// owns the chains. Keys stay server-side (the runner never sees one).
//
// The executor types live in voiceLive.ts and are imported type-only,
// so this file adds no import cycle (voiceLive itself imports nothing
// from here at runtime).
import { decideIntent, type MidTaskState } from './intentGate.ts';
import {
  runChatTurnAsText,
  type ChatTurnResult,
} from './chatTurnRunner.ts';
import type {
  VoiceTurnExecutor,
  VoiceTurnOutcome,
  VoiceTurnRequest,
} from './voiceLive.ts';

/** Injectable turn runner (production default: runChatTurnAsText).
 * Tests inject a fake that records the request and returns canned text,
 * so no model call or file write is ever needed to prove the wiring. */
export type VoiceTurnRunner = (
  req: Parameters<typeof runChatTurnAsText>[0],
  options: Parameters<typeof runChatTurnAsText>[1],
) => Promise<ChatTurnResult>;

export interface VoiceTurnExecutorOptions {
  runTurn?: VoiceTurnRunner;
}

export function createVoiceTurnExecutor(
  options: VoiceTurnExecutorOptions = {},
): VoiceTurnExecutor {
  const runTurn = options.runTurn ?? runChatTurnAsText;
  return async (req: VoiceTurnRequest): Promise<VoiceTurnOutcome> => {
    const text = (req.text || '').trim();
    if (!text) return { handled: false };
    // The SAME intent routing as a typed message (apiOrchestrator
    // calls decideIntent on the same inputs). A mid-task confirmation
    // ("হ্যাঁ" after the agent asked a question) counts as a task when
    // this call already executed one — the state flag carries what the
    // transcript alone cannot (the transcript never mentions tools).
    const state: MidTaskState | undefined = req.calledAnyTool
      ? { calledAnyTool: true }
      : undefined;
    const intent = await decideIntent(text, req.history ?? [], state, req.ownerKey, req.googleSub);
    if (intent === 'casual') return { handled: false };
    // Task: the exact typed-message execution path. pairingId is the
    // owner key, or null for the legacy slot (ownerKeyForPairing maps
    // null -> 'legacy', so this round-trips the caller's identity).
    const result = await runTurn(
      {
        messages: [{ role: 'user', parts: [{ text }] }],
        sessionId: req.conversationId,
        pairingId: req.ownerKey === 'legacy' ? null : req.ownerKey,
        googleSub: req.googleSub ?? null,
      },
      { onEvent: req.onEvent },
    );
    return {
      handled: true,
      text: result.text,
      ...(result.previewUrl ? { previewUrl: result.previewUrl } : {}),
      ...(result.error ? { error: result.error } : {}),
    };
  };
}
