import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Menu,
  Plus,
  KeyRound,
  Sliders,
  Rocket,
  MessageSquare,
  Globe,
  Code2,
  X,
  Clock,
} from 'lucide-react';
import { newSessionId } from './lib/sessionId.ts';
import { apiFetch, subscribeAuthLock } from './lib/serverAuth.ts';
import {
  isRecord,
  type ActionStepItem,
  type ChatMessage,
  type ChatMode,
  type ChatSessionSummary,
  type CoderEngine,
  type PendingQuestion,
} from './lib/types.ts';
import { ServerLock } from './components/ServerLock.tsx';
import { AskQuestionModal } from './components/AskQuestionModal.tsx';
import { SecretsModal } from './components/SecretsModal.tsx';
import { LogsModal } from './components/LogsModal.tsx';
import { SettingsModal } from './components/SettingsModal.tsx';
import { DeployModal } from './components/DeployModal.tsx';
import { ChatPanel } from './components/ChatPanel.tsx';
import { PreviewPanel } from './components/PreviewPanel.tsx';
import { ArtifactsPanel } from './components/ArtifactsPanel.tsx';

export default function App() {
  const [locked, setLocked] = useState(false);
  const [sessionId, setSessionId] = useState<string>(() => newSessionId());
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [attachedImage, setAttachedImage] = useState<{ base64: string; mime: string; previewUrl: string } | null>(null);
  const [mode, setMode] = useState<ChatMode>('coding');
  const [coderEngine, setCoderEngine] = useState<CoderEngine>('antigravity');
  const [multiAgent, setMultiAgent] = useState(true);
  const [selectedModel, setSelectedModel] = useState('');
  const [developerPersona, setDeveloperPersona] = useState('fullstack');
  const [customInstruction, setCustomInstruction] = useState('');

  const [isBusy, setIsBusy] = useState(false);
  const [mobilePane, setMobilePane] = useState<'chat' | 'preview' | 'files'>('chat');
  const [desktopRightTab, setDesktopRightTab] = useState<'preview' | 'files'>('preview');
  const [previewNonce, setPreviewNonce] = useState(1);
  const [previewUrl, setPreviewUrl] = useState<string | undefined>(undefined);
  const [artifactsSignal, setArtifactsSignal] = useState(1);

  const [historyOpen, setHistoryOpen] = useState(false);
  const [chatHistory, setChatHistory] = useState<ChatSessionSummary[]>([]);
  const [secretsOpen, setSecretsOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [deployOpen, setDeployOpen] = useState(false);
  const [pendingQuestion, setPendingQuestion] = useState<PendingQuestion | null>(null);

  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const unsub = subscribeAuthLock((isLocked) => {
      setLocked(isLocked);
    });
    return unsub;
  }, []);

  const loadChatHistory = useCallback(async () => {
    try {
      const res = await apiFetch('/api/chats');
      if (!res.ok) return;
      const data: unknown = await res.json().catch(() => null);
      if (isRecord(data) && Array.isArray(data.chats)) {
        const list: ChatSessionSummary[] = [];
        for (const item of data.chats) {
          if (!isRecord(item) || typeof item.id !== 'string') continue;
          list.push({
            id: item.id,
            title: typeof item.title === 'string' ? item.title : undefined,
            updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : undefined,
            createdAt: typeof item.createdAt === 'number' ? item.createdAt : undefined,
            previewUrl: typeof item.previewUrl === 'string' ? item.previewUrl : undefined,
          });
        }
        setChatHistory(list);
      }
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    void (async () => {
      const res = await apiFetch('/api/chats');
      if (res.status === 401) {
        setLocked(true);
        return;
      }
      if (res.ok) {
        await loadChatHistory();
      }
    })();
  }, [loadChatHistory]);

  const handleOpenSession = async (id: string) => {
    setHistoryOpen(false);
    try {
      const res = await apiFetch(`/api/chats/${encodeURIComponent(id)}`);
      if (!res.ok) return;
      const data: unknown = await res.json().catch(() => null);
      if (!isRecord(data)) return;
      const rawTurns = Array.isArray(data.messages) ? data.messages : [];
      const loaded: ChatMessage[] = [];
      rawTurns.forEach((t, idx) => {
        if (!isRecord(t)) return;
        const role = t.role === 'user' ? 'user' : 'assistant';
        let text = typeof t.text === 'string' ? t.text : '';
        if (!text && Array.isArray(t.parts)) {
          text = t.parts
            .map((p) => (isRecord(p) && typeof p.text === 'string' ? p.text : ''))
            .join('');
        }
        if (!text) return;
        loaded.push({
          id: `${id}_${String(idx)}`,
          role,
          text,
          timestamp: typeof t.timestamp === 'number' ? t.timestamp : Date.now(),
        });
      });
      setSessionId(id);
      setMessages(loaded);
      setPreviewUrl(`/projects/${encodeURIComponent(id)}/index.html`);
      setPreviewNonce((n) => n + 1);
      setArtifactsSignal((n) => n + 1);
    } catch {
      /* ignore */
    }
  };

  const handleNewChat = () => {
    if (isBusy) {
      abortRef.current?.abort();
      void apiFetch('/api/gemini/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      });
    }
    const fresh = newSessionId();
    setSessionId(fresh);
    setMessages([]);
    setInput('');
    setAttachedImage(null);
    setPreviewUrl(undefined);
    setPreviewNonce((n) => n + 1);
    setArtifactsSignal((n) => n + 1);
    setPendingQuestion(null);
    setHistoryOpen(false);
  };

  const handleStop = () => {
    abortRef.current?.abort();
    void apiFetch('/api/gemini/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId }),
    });
    setIsBusy(false);
  };

  const handleSend = async (overrideText?: string) => {
    const promptText = (overrideText ?? input).trim();
    if ((!promptText && !attachedImage) || isBusy) return;

    const userMsg: ChatMessage = {
      id: `u_${String(Date.now())}`,
      role: 'user',
      text: promptText || 'Analyze this attached design.',
      timestamp: Date.now(),
      imagePreviewUrl: attachedImage?.previewUrl,
    };
    const assistantId = `a_${String(Date.now())}`;
    const assistantMsg: ChatMessage = {
      id: assistantId,
      role: 'assistant',
      text: '',
      timestamp: Date.now(),
      actions: [],
      actionLogs: [],
      thoughts: '',
      modifiedFiles: [],
      modelName: selectedModel || (coderEngine === 'antigravity' ? 'Gemini 4 Hydrogen' : 'Gemini Flash'),
      generatedImages: [],
      isStreaming: true,
    };

    const nextMessages = [...messages, userMsg];
    setMessages([...nextMessages, assistantMsg]);
    if (!overrideText) setInput('');
    const currentImage = attachedImage;
    setAttachedImage(null);
    setIsBusy(true);

    const controller = new AbortController();
    abortRef.current = controller;

    const updateAssistant = (updater: (prev: ChatMessage) => ChatMessage) => {
      setMessages((curr) => curr.map((m) => (m.id === assistantId ? updater(m) : m)));
    };

    try {
      const apiMessages = nextMessages.map((m) => ({
        role: m.role === 'user' ? 'user' : 'model',
        parts: [{ text: m.text }],
      }));

      const res = await apiFetch('/api/gemini/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          messages: apiMessages,
          mode,
          sessionId,
          origin: window.location.origin,
          selectedModel: selectedModel || undefined,
          developerPersona,
          customSystemInstruction: customInstruction.trim() || undefined,
          multiAgent,
          coderEngine,
          imageBase64: currentImage?.base64,
          imageMime: currentImage?.mime,
        }),
      });

      if (!res.ok) {
        const errData: unknown = await res.json().catch(() => null);
        const msg = isRecord(errData) && typeof errData.error === 'string'
          ? errData.error
          : `Request failed (${String(res.status)})`;
        updateAssistant((m) => ({ ...m, isStreaming: false, error: msg }));
        return;
      }

      const reader = res.body?.getReader();
      if (!reader) {
        updateAssistant((m) => ({ ...m, isStreaming: false, error: 'Empty response stream.' }));
        return;
      }

      const decoder = new TextDecoder();
      let buffer = '';

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const jsonStr = trimmed.slice(5).trim();
          if (!jsonStr || jsonStr === '[DONE]') continue;

          let ev: unknown;
          try {
            ev = JSON.parse(jsonStr);
          } catch {
            continue;
          }
          if (!isRecord(ev) || typeof ev.type !== 'string') continue;

          if (ev.type === 'text' && typeof ev.text === 'string') {
            const chunkText = ev.text;
            updateAssistant((m) => ({ ...m, text: chunkText }));
          } else if (ev.type === 'thought' && typeof ev.text === 'string') {
            const thoughtText = ev.text;
            updateAssistant((m) => ({ ...m, thoughts: (m.thoughts ?? '') + thoughtText }));
          } else if (ev.type === 'action' && typeof ev.action === 'string') {
            const act = ev.action;
            updateAssistant((m) => ({ ...m, actionLogs: [...(m.actionLogs ?? []), act] }));
          } else if (ev.type === 'key_active') {
            const model = typeof ev.model === 'string' && ev.model.trim() ? ev.model.trim() : undefined;
            if (model) {
              updateAssistant((m) => ({ ...m, modelName: model }));
            }
          } else if (ev.type === 'key_info' && isRecord(ev.keyInfo)) {
            const model = typeof ev.keyInfo.model === 'string' && ev.keyInfo.model.trim() ? ev.keyInfo.model.trim() : undefined;
            if (model) {
              updateAssistant((m) => ({ ...m, modelName: model }));
            }
          } else if (ev.type === 'action_step') {
            const rawStep = isRecord(ev.step) ? ev.step : ev;
            const stepId = typeof rawStep.id === 'string' ? rawStep.id : `step_${String(Date.now())}_${String(Math.random())}`;
            const kind = typeof rawStep.kind === 'string' ? rawStep.kind : 'step';
            const label = typeof rawStep.label === 'string' ? rawStep.label : 'Working';
            const detail = typeof rawStep.detail === 'string'
              ? rawStep.detail
              : typeof rawStep.details === 'string'
                ? rawStep.details
                : undefined;
            const toolName = typeof rawStep.toolName === 'string' ? rawStep.toolName : undefined;
            const filePath = typeof rawStep.filePath === 'string' ? rawStep.filePath : undefined;
            const args = typeof rawStep.args === 'string' ? rawStep.args : undefined;
            const output = typeof rawStep.output === 'string' ? rawStep.output : undefined;
            const durationSec = typeof rawStep.durationSec === 'number' ? rawStep.durationSec : undefined;
            const timestamp = typeof rawStep.timestamp === 'number' ? rawStep.timestamp : Date.now();
            const isError = typeof rawStep.isError === 'boolean' ? rawStep.isError : undefined;
            const status: ActionStepItem['status'] =
              rawStep.status === 'done'
                ? 'done'
                : rawStep.status === 'error'
                  ? 'error'
                  : 'running';
            updateAssistant((m) => {
              const existing = m.actions ?? [];
              const idx = existing.findIndex((s) => s.id === stepId);
              const prev = idx >= 0 ? existing[idx] : undefined;
              const nextStep: ActionStepItem = {
                id: stepId,
                kind,
                label,
                detail: detail ?? prev?.detail,
                toolName: toolName ?? prev?.toolName,
                filePath: filePath ?? prev?.filePath,
                args: args ?? prev?.args,
                output: output ?? prev?.output,
                durationSec: durationSec ?? prev?.durationSec,
                timestamp,
                isError: isError ?? prev?.isError,
                status,
              };
              const updated = idx >= 0
                ? existing.map((s, i) => (i === idx ? nextStep : s))
                : [...existing, nextStep];
              return { ...m, actions: updated };
            });
          } else if (ev.type === 'file_modified') {
            const fp = typeof ev.filePath === 'string' ? ev.filePath : '';
            const act = typeof ev.action === 'string' ? ev.action : 'edited';
            if (fp) {
              updateAssistant((m) => {
                const prevFiles = m.modifiedFiles ?? [];
                const idx = prevFiles.findIndex((f) => f.filePath === fp);
                const nextFiles = idx >= 0
                  ? prevFiles.map((f, i) => (i === idx ? { filePath: fp, action: act } : f))
                  : [...prevFiles, { filePath: fp, action: act }];
                return { ...m, modifiedFiles: nextFiles };
              });
            }
            setArtifactsSignal((n) => n + 1);
            setPreviewNonce((n) => n + 1);
          } else if (ev.type === 'preview_ready') {
            const url = typeof ev.url === 'string' ? ev.url : `/projects/${encodeURIComponent(sessionId)}/index.html`;
            setPreviewUrl(url);
            setPreviewNonce((n) => n + 1);
            setArtifactsSignal((n) => n + 1);
            updateAssistant((m) => ({ ...m, previewUrl: url }));
          } else if (ev.type === 'image' && typeof ev.imageUrl === 'string') {
            const imgUrl = ev.imageUrl;
            updateAssistant((m) => ({ ...m, generatedImages: [...(m.generatedImages ?? []), imgUrl] }));
          } else if (ev.type === 'ask_question' && typeof ev.questionId === 'string' && Array.isArray(ev.questions)) {
            setPendingQuestion({
              questionId: ev.questionId,
              questions: ev.questions as PendingQuestion['questions'],
            });
          } else if (ev.type === 'usage_summary' && isRecord(ev.usage)) {
            const u = ev.usage;
            const promptTokens = typeof u.promptTokens === 'number' ? u.promptTokens : 0;
            const completionTokens = typeof u.completionTokens === 'number' ? u.completionTokens : 0;
            const totalTokens = typeof u.totalTokens === 'number' ? u.totalTokens : promptTokens + completionTokens;
            updateAssistant((m) => ({
              ...m,
              usage: { promptTokens, completionTokens, totalTokens },
            }));
          } else if (ev.type === 'error' && typeof ev.error === 'string') {
            const errText = ev.error;
            updateAssistant((m) => ({
              ...m,
              error: errText,
              isStreaming: false,
              runDurationSec: m.runDurationSec ?? Math.max(1, Math.round((Date.now() - m.timestamp) / 1000)),
              actions: (m.actions ?? []).map((a) => (a.status === 'running' ? { ...a, status: 'error' as const, isError: true } : a)),
            }));
          } else if (ev.type === 'done') {
            const model = typeof ev.model === 'string' && ev.model.trim() ? ev.model.trim() : undefined;
            updateAssistant((m) => ({
              ...m,
              ...(model ? { modelName: model } : {}),
              isStreaming: false,
              runDurationSec: m.runDurationSec ?? Math.max(1, Math.round((Date.now() - m.timestamp) / 1000)),
              actions: (m.actions ?? []).map((a) => (a.status === 'running' ? { ...a, status: 'done' as const } : a)),
            }));
          }
        }
      }

      updateAssistant((m) => ({
        ...m,
        isStreaming: false,
        runDurationSec: m.runDurationSec ?? Math.max(1, Math.round((Date.now() - m.timestamp) / 1000)),
        actions: (m.actions ?? []).map((a) => (a.status === 'running' ? { ...a, status: 'done' as const } : a)),
      }));
      setArtifactsSignal((n) => n + 1);
      void loadChatHistory();
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        updateAssistant((m) => ({
          ...m,
          isStreaming: false,
          runDurationSec: m.runDurationSec ?? Math.max(1, Math.round((Date.now() - m.timestamp) / 1000)),
          actions: (m.actions ?? []).map((a) => (a.status === 'running' ? { ...a, status: 'done' as const } : a)),
        }));
      } else {
        const msg = err instanceof Error ? err.message : 'Stream interrupted.';
        updateAssistant((m) => ({
          ...m,
          isStreaming: false,
          error: msg,
          runDurationSec: m.runDurationSec ?? Math.max(1, Math.round((Date.now() - m.timestamp) / 1000)),
          actions: (m.actions ?? []).map((a) => (a.status === 'running' ? { ...a, status: 'error' as const, isError: true } : a)),
        }));
      }
    } finally {
      setIsBusy(false);
      abortRef.current = null;
    }
  };

  const handleAnswerQuestion = async (
    questionId: string,
    answers: Record<string, string[]>,
    notes: string,
  ) => {
    setPendingQuestion(null);
    await apiFetch('/api/gemini/answer-question', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ questionId, answers, notes }),
    });
  };

  const handleSkipQuestion = () => {
    const qId = pendingQuestion?.questionId;
    setPendingQuestion(null);
    if (qId) {
      void apiFetch('/api/gemini/answer-question', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ questionId: qId, skipped: true, answers: {} }),
      });
    }
  };

  return (
    <div className="h-screen w-full flex flex-col bg-[#090d16] text-slate-100 overflow-hidden">
      <header className="h-14 px-3 sm:px-5 border-b border-slate-800 bg-[#0d1320] flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={() => { setHistoryOpen(true); void loadChatHistory(); }}
            aria-label="Open session history"
            title="Session History"
            className="p-2 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors shrink-0"
          >
            <Menu className="w-4 h-4" />
          </button>
          <span className="text-base font-semibold tracking-tight text-slate-100 whitespace-nowrap shrink-0">
            Nexus AI
          </span>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          <button
            type="button"
            onClick={handleNewChat}
            aria-label="New project session"
            title="New Session"
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-slate-800/60 hover:bg-slate-800 px-2.5 py-2 text-xs font-medium text-slate-200 transition-colors whitespace-nowrap"
          >
            <Plus className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">New Build</span>
          </button>

          <button
            type="button"
            onClick={() => { setSecretsOpen(true); }}
            aria-label="API Keys"
            title="API Keys & Pool"
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-slate-800/60 hover:bg-slate-800 px-2.5 py-2 text-xs font-medium text-slate-200 transition-colors whitespace-nowrap"
          >
            <KeyRound className="w-3.5 h-3.5 text-amber-400" />
            <span className="hidden md:inline">Keys</span>
          </button>

          <button
            type="button"
            onClick={() => { setSettingsOpen(true); }}
            aria-label="Settings (সেটিংস: এপিআই সিক্রেটস ও গিটহাব)"
            title="Studio Settings"
            className="p-2 rounded-lg border border-slate-700/80 bg-slate-800/60 hover:bg-slate-800 text-slate-200 transition-colors"
          >
            <Sliders className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() => { setDeployOpen(true); }}
            aria-label="Deploy and export"
            title="Deploy & Export ZIP"
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 px-3 py-2 text-xs font-medium text-white transition-colors whitespace-nowrap"
          >
            <Rocket className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Deploy</span>
          </button>
        </div>
      </header>

      {/* Mobile workspace view switcher */}
      <div className="lg:hidden px-3 py-2 border-b border-slate-800 bg-[#0d1320]/60 flex items-center gap-1 shrink-0">
        {(
          [
            ['chat', 'Chat', MessageSquare],
            ['preview', 'Preview', Globe],
            ['files', 'Files', Code2],
          ] as const
        ).map(([id, label, Icon]) => (
          <button
            key={id}
            type="button"
            onClick={() => { setMobilePane(id); }}
            className={`flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-medium transition-colors ${
              mobilePane === id
                ? 'bg-indigo-600 text-white'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Icon className="w-3.5 h-3.5" />
            <span>{label}</span>
          </button>
        ))}
      </div>

      {/* Main split studio workspace */}
      <main className="flex-1 flex min-h-0 overflow-hidden">
        <section
          className={`${
            mobilePane === 'chat' ? 'flex' : 'hidden'
          } lg:flex flex-col w-full lg:w-[46%] lg:border-r border-slate-800 min-h-0 overflow-hidden`}
        >
          <ChatPanel
            messages={messages}
            mode={mode}
            onModeChange={setMode}
            coderEngine={coderEngine}
            input={input}
            onInputChange={setInput}
            attachedImage={attachedImage}
            onAttachImage={setAttachedImage}
            isBusy={isBusy}
            onSend={(text) => { void handleSend(text); }}
            onStop={handleStop}
            onOpenPreview={() => {
              setMobilePane('preview');
              setDesktopRightTab('preview');
            }}
            onOpenSecrets={() => { setSecretsOpen(true); }}
          />
        </section>

        <section
          className={`${
            mobilePane !== 'chat' ? 'flex' : 'hidden'
          } lg:flex flex-col w-full lg:w-[54%] min-h-0 overflow-hidden`}
        >
          <div className="hidden lg:flex h-11 px-3 border-b border-slate-800 bg-[#0d1320] items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => { setDesktopRightTab('preview'); }}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                  desktopRightTab === 'preview'
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Globe className="w-3.5 h-3.5" />
                <span>Live Preview</span>
              </button>
              <button
                type="button"
                onClick={() => { setDesktopRightTab('files'); }}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                  desktopRightTab === 'files'
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Code2 className="w-3.5 h-3.5" />
                <span>Code &amp; Versions</span>
              </button>
            </div>
            <span className="text-[11px] font-mono text-slate-500 truncate max-w-[220px]">
              {sessionId}
            </span>
          </div>

          <div className="flex-1 min-h-0 overflow-hidden">
            {(mobilePane === 'preview' || (mobilePane === 'chat' && desktopRightTab === 'preview')) && (
              <div className="h-full">
                <PreviewPanel
                  sessionId={sessionId}
                  previewNonce={previewNonce}
                  previewUrl={previewUrl}
                  onReload={() => { setPreviewNonce((n) => n + 1); }}
                />
              </div>
            )}
            {(mobilePane === 'files' || (mobilePane === 'chat' && desktopRightTab === 'files')) && (
              <div className="h-full">
                <ArtifactsPanel
                  sessionId={sessionId}
                  refreshSignal={artifactsSignal}
                  onPreviewRefresh={() => {
                    setPreviewNonce((n) => n + 1);
                  }}
                />
              </div>
            )}
          </div>
        </section>
      </main>

      {/* Session History Drawer */}
      {historyOpen && (
        <div
          className="fixed inset-0 z-[110] flex bg-black/70 backdrop-blur-sm"
          onClick={() => { setHistoryOpen(false); }}
        >
          <aside
            onClick={(e) => { e.stopPropagation(); }}
            className="w-72 max-w-[85vw] h-full bg-[#0d1320] border-r border-slate-800 flex flex-col shadow-2xl"
          >
            <div className="h-14 px-4 border-b border-slate-800 flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
                <Clock className="w-4 h-4 text-indigo-400" />
                <span>Projects &amp; Chats</span>
              </div>
              <button
                type="button"
                onClick={() => { setHistoryOpen(false); }}
                aria-label="Close session history"
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-3 space-y-1.5">
              {chatHistory.length === 0 ? (
                <p className="text-xs text-slate-500 text-center py-8">No saved sessions yet.</p>
              ) : (
                chatHistory.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => { void handleOpenSession(item.id); }}
                    className={`w-full text-left rounded-xl border px-3 py-2.5 text-xs transition-colors ${
                      item.id === sessionId
                        ? 'border-indigo-500/50 bg-indigo-500/15 text-slate-100'
                        : 'border-slate-800 bg-[#090d16] text-slate-300 hover:border-slate-700'
                    }`}
                  >
                    <div className="font-medium truncate">{item.title || item.id}</div>
                    <div className="text-[11px] font-mono text-slate-500 truncate mt-0.5">{item.id}</div>
                  </button>
                ))
              )}
            </div>
          </aside>
        </div>
      )}

      {locked && (
        <ServerLock
          onUnlocked={() => {
            setLocked(false);
            setPreviewNonce((n) => n + 1);
            void loadChatHistory();
          }}
        />
      )}

      <AskQuestionModal
        pendingQuestion={pendingQuestion}
        onSubmit={handleAnswerQuestion}
        onSkip={handleSkipQuestion}
      />

      <SecretsModal
        open={secretsOpen}
        onClose={() => { setSecretsOpen(false); }}
        fallbackFocusSelector={['[aria-label="API Keys"]', '[aria-label="Settings (সেটিংস: এপিআই সিক্রেটস ও গিটহাব)"]']}
      />

      <LogsModal
        open={logsOpen}
        onClose={() => { setLogsOpen(false); }}
        fallbackFocusSelector='[aria-label="Settings (সেটিংস: এপিআই সিক্রেটস ও গিটহাব)"]'
      />

      <SettingsModal
        open={settingsOpen}
        onClose={() => { setSettingsOpen(false); }}
        coderEngine={coderEngine}
        onCoderEngineChange={setCoderEngine}
        multiAgent={multiAgent}
        onMultiAgentChange={setMultiAgent}
        selectedModel={selectedModel}
        onSelectedModelChange={setSelectedModel}
        developerPersona={developerPersona}
        onDeveloperPersonaChange={setDeveloperPersona}
        customInstruction={customInstruction}
        onCustomInstructionChange={setCustomInstruction}
        onOpenSecrets={() => { setSecretsOpen(true); }}
        onOpenLogs={() => { setLogsOpen(true); }}
        fallbackFocusSelector='[aria-label="Settings (সেটিংস: এপিআই সিক্রেটস ও গিটহাব)"]'
      />

      <DeployModal
        open={deployOpen}
        onClose={() => { setDeployOpen(false); }}
        sessionId={sessionId}
        onPreviewRefresh={() => {
          setPreviewNonce((n) => n + 1);
          setArtifactsSignal((n) => n + 1);
        }}
        fallbackFocusSelector='[aria-label="Deploy and export"]'
      />
    </div>
  );
}
