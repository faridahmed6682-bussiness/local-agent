// Voice input (Bengali-first): push-to-talk in the PWA.
// Speech-to-text via the browser's built-in recognition where available
// (bn-BD), otherwise MediaRecorder -> free Groq Whisper (/api/voice/transcribe).
// The agent replies in text.
import React, { useState, useRef } from 'react';
import { Mic, Loader2, Square } from 'lucide-react';

interface VoiceInputProps {
  onTranscript: (text: string) => void;
  disabled?: boolean;
}

/** Web Speech API (Chrome-only, webkit-prefixed) — typed structurally
    because lib.dom ships no SpeechRecognition declarations. */
interface SpeechRecognitionAlternative {
  transcript: string;
}

interface SpeechRecognitionResult {
  0: SpeechRecognitionAlternative;
  readonly length: number;
  [index: number]: SpeechRecognitionAlternative;
}

interface SpeechRecognitionResultList {
  0: SpeechRecognitionResult;
  readonly length: number;
  [index: number]: SpeechRecognitionResult;
}

interface SpeechRecognitionEvent extends Event {
  readonly results: SpeechRecognitionResultList;
}

interface SpeechRecognitionInstance {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((event: SpeechRecognitionEvent) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

interface SpeechRecognitionConstructor {
  new (): SpeechRecognitionInstance;
}

interface WindowWithSpeechRecognition extends Window {
  SpeechRecognition?: SpeechRecognitionConstructor;
  webkitSpeechRecognition?: SpeechRecognitionConstructor;
}

// ---- Unknown-value narrowing helpers ------------------------------------
// fetch().json() returns `any` and catch variables are `unknown`; every
// access below goes through these guards so an untyped value never flows
// into state or the UI.
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  // DOMException (e.g. getUserMedia denial) is not an Error instance but
  // still carries a string message.
  if (isRecord(err) && typeof err.message === 'string') return err.message;
  return 'Unknown error';
}

export const VoiceInput: React.FC<VoiceInputProps> = ({ onTranscript, disabled }) => {
  const [state, setState] = useState<'idle' | 'listening' | 'transcribing' | 'error'>('idle');
  const [error, setError] = useState('');
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const recogRef = useRef<SpeechRecognitionInstance | null>(null);

  const stopAll = () => {
    try { recogRef.current?.stop(); } catch { /* recognition may already be stopped */ }
    try {
      if (recorderRef.current?.state === 'recording') recorderRef.current.stop();
    } catch { /* recorder may already be stopped */ }
  };

  const transcribeBlob = async (blob: Blob) => {
    setState('transcribing');
    try {
      const res = await fetch('/api/voice/transcribe', {
        method: 'POST',
        headers: { 'Content-Type': blob.type || 'audio/webm' },
        body: blob,
      });
      const data: unknown = await res.json();
      if (!res.ok) throw new Error((isRecord(data) ? asString(data.error) : undefined) || 'Transcription failed');
      const text = isRecord(data) ? asString(data.text) : undefined;
      if (text) onTranscript(text);
      else setError('No speech detected.');
      setState(text ? 'idle' : 'error');
    } catch (e: unknown) {
      setError(errorMessage(e));
      setState('error');
    }
  };

  const start = async () => {
    if (state === 'listening' || state === 'transcribing') { stopAll(); setState('idle'); return; }
    setError('');
    const win = window as unknown as WindowWithSpeechRecognition;
    const SR = win.SpeechRecognition || win.webkitSpeechRecognition;
    if (SR) {
      try {
        const recog = new SR();
        recogRef.current = recog;
        recog.lang = 'bn-BD';
        recog.interimResults = false;
        recog.maxAlternatives = 1;
        recog.onresult = (ev: SpeechRecognitionEvent) => {
          const text = ev.results[0][0].transcript || '';
          setState('idle');
          if (text) onTranscript(text);
        };
        recog.onerror = () => { setState('error'); setError('Speech recognition failed — try again.'); };
        // C-MED-10: onend ALWAYS resets listening → idle. The old
        // `if (state !== 'idle')` read a stale closure, so the button
        // could stick in the listening state after a result arrived.
        recog.onend = () => { setState((s) => (s === 'listening' ? 'idle' : s)); };
        recog.start();
        setState('listening');
        return;
      } catch { /* fall through to recorder */ }
    }
    // Fallback: record audio, send to Groq Whisper.
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      recorderRef.current = recorder;
      chunksRef.current = [];
      recorder.ondataavailable = (e) => { if (e.data.size) chunksRef.current.push(e.data); };
      recorder.onstop = () => {
        stream.getTracks().forEach((t) => { t.stop(); });
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        if (blob.size) void transcribeBlob(blob);
        else setState('idle');
      };
      recorder.start();
      setState('listening');
    } catch (e: unknown) {
      setError('Microphone unavailable: ' + (errorMessage(e) || 'permission denied'));
      setState('error');
    }
  };

  // C-MED-10: recognition errors render VISIBLY near the button (a bubble
  // above it), not in an sr-only span nobody can see.
  return (
    <div className="relative shrink-0">
      {error && state === 'error' && (
        <div className="absolute bottom-full right-0 mb-2 w-56 z-50 px-3 py-2 bg-rose-950/95 border border-rose-500/40 rounded-xl text-[11px] text-rose-200 leading-snug shadow-2xl">
          {error}
          <button
            onClick={(e) => { e.stopPropagation(); setError(''); setState('idle'); }}
            className="block mt-1 text-rose-300 underline text-[10px]"
          >
            Dismiss
          </button>
        </div>
      )}
      <button
        onClick={() => void start()}
        disabled={disabled}
        title={state === 'listening' ? 'Tap to stop recording' : 'Voice input (Bengali) — tap and speak'}
        className={`p-2.5 rounded-xl transition-all flex items-center justify-center min-w-[44px] ${
          state === 'listening' ? 'bg-rose-600 hover:bg-rose-500' : 'bg-slate-800 hover:bg-slate-700'
        } disabled:opacity-50`}
      >
        {state === 'transcribing' ? (
          <Loader2 className="w-5 h-5 text-white animate-spin" />
        ) : state === 'listening' ? (
          <Square className="w-5 h-5 text-white" />
        ) : (
          <Mic className="w-5 h-5 text-white" />
        )}
      </button>
    </div>
  );
};
