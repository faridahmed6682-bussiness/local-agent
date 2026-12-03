import React, { useRef } from 'react';
import {
  Send,
  Square,
  ImagePlus,
  X,
  Sparkles,
  CheckCircle2,
  Loader2,
  AlertCircle,
  ExternalLink,
  KeyRound,
  Cpu,
} from 'lucide-react';
import type { ChatMessage, ChatMode, CoderEngine } from '../lib/types.ts';

interface ChatPanelProps {
  messages: ChatMessage[];
  mode: ChatMode;
  onModeChange: (mode: ChatMode) => void;
  coderEngine: CoderEngine;
  input: string;
  onInputChange: (val: string) => void;
  attachedImage: { base64: string; mime: string; previewUrl: string } | null;
  onAttachImage: (img: { base64: string; mime: string; previewUrl: string } | null) => void;
  isBusy: boolean;
  onSend: (overrideText?: string) => void;
  onStop: () => void;
  onOpenPreview: () => void;
  onOpenSecrets: () => void;
}

const STARTER_PROMPTS: Array<{ title: string; subtitle: string; prompt: string }> = [
  {
    title: 'SaaS Landing & Pricing',
    subtitle: 'Modern product launch page with interactive tier toggle',
    prompt: 'Build a modern, responsive SaaS analytics landing page with hero, feature bento grid, monthly/annual pricing toggle, and FAQ accordion.',
  },
  {
    title: 'Boutique E-Commerce',
    subtitle: 'Product catalog with category filter & slide-out cart',
    prompt: 'Create a minimalist specialty coffee roastery storefront with category filters, product cards, and a working slide-out shopping cart.',
  },
  {
    title: 'Portfolio & Case Studies',
    subtitle: 'Editorial studio showcase with project modals',
    prompt: 'Design an architectural & digital product studio portfolio with dark editorial typography, filterable case studies, and contact form.',
  },
  {
    title: 'Restaurant & Booking',
    subtitle: 'Menu showcase with live table reservation form',
    prompt: 'Build a contemporary bistro website featuring seasonal menu tabs, chef highlights, location map card, and table reservation form.',
  },
];

async function downscaleImageToJpeg(file: File): Promise<{ base64: string; mime: string; previewUrl: string }> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('Could not read file'));
    };
    reader.onerror = () => { reject(new Error('Failed to read image')); };
    reader.readAsDataURL(file);
  });

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => { resolve(el); };
    el.onerror = () => { reject(new Error('Invalid image')); };
    el.src = dataUrl;
  });

  const maxDim = 1024;
  let w = img.naturalWidth || img.width;
  let h = img.naturalHeight || img.height;
  if (w > maxDim || h > maxDim) {
    const ratio = Math.min(maxDim / w, maxDim / h);
    w = Math.max(1, Math.round(w * ratio));
    h = Math.max(1, Math.round(h * ratio));
  }

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    const rawBase64 = dataUrl.split(',')[1] || '';
    return { base64: rawBase64, mime: file.type || 'image/jpeg', previewUrl: dataUrl };
  }
  ctx.drawImage(img, 0, 0, w, h);
  const jpegUrl = canvas.toDataURL('image/jpeg', 0.85);
  return {
    base64: jpegUrl.split(',')[1] || '',
    mime: 'image/jpeg',
    previewUrl: jpegUrl,
  };
}

export const ChatPanel: React.FC<ChatPanelProps> = ({
  messages,
  mode,
  onModeChange,
  coderEngine,
  input,
  onInputChange,
  attachedImage,
  onAttachImage,
  isBusy,
  onSend,
  onStop,
  onOpenPreview,
  onOpenSecrets,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const processed = await downscaleImageToJpeg(file);
      onAttachImage(processed);
    } catch {
      /* ignore unreadable file */
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (!isBusy && (input.trim() || attachedImage)) {
        onSend();
      }
    }
  };

  return (
    <div className="flex flex-col h-full bg-[#090d16] overflow-hidden">
      <div className="flex-1 overflow-y-auto px-3 sm:px-5 py-4 space-y-5 select-text">
        {messages.length === 0 ? (
          <div className="max-w-2xl mx-auto py-6 sm:py-10 space-y-6">
            <div className="space-y-2">
              <div className="inline-flex items-center gap-2 text-xs font-medium text-indigo-400">
                <Cpu className="w-4 h-4" />
                <span>{coderEngine === 'antigravity' ? 'Google Antigravity Coding Engine' : 'Standard Multi-Model Engine'}</span>
              </div>
              <h2 className="text-xl sm:text-2xl font-semibold tracking-tight text-slate-100">
                What would you like to build today?
              </h2>
              <p className="text-xs sm:text-sm text-slate-400 leading-relaxed">
                Describe any website, landing page, dashboard, or interactive web app in English or Bengali.
                The autonomous pipeline plans, writes files, verifies the live preview, and snapshots versions automatically.
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {STARTER_PROMPTS.map((item) => (
                <button
                  key={item.title}
                  type="button"
                  onClick={() => { onSend(item.prompt); }}
                  className="text-left rounded-xl border border-slate-800 bg-[#0d1320] hover:border-indigo-500/50 hover:bg-[#111827] p-3.5 transition-colors group"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-slate-100 group-hover:text-indigo-300 transition-colors">
                      {item.title}
                    </span>
                    <Sparkles className="w-3.5 h-3.5 text-slate-500 group-hover:text-indigo-400 shrink-0" />
                  </div>
                  <p className="text-[11px] text-slate-400 mt-1 leading-snug">{item.subtitle}</p>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="max-w-2xl xl:max-w-4xl mx-auto space-y-5">
            {messages.map((msg) => (
              <div
                key={msg.id}
                className={`flex flex-col ${msg.role === 'user' ? 'items-end' : 'items-start'}`}
              >
                {msg.role === 'user' ? (
                  <div className="max-w-[90%] sm:max-w-[82%] rounded-2xl border border-indigo-500/30 bg-indigo-600/15 px-4 py-2.5 text-sm text-slate-100 space-y-2">
                    {msg.imagePreviewUrl && (
                      <img
                        src={msg.imagePreviewUrl}
                        alt="Attached design reference"
                        className="max-h-48 rounded-lg border border-slate-700 object-contain"
                      />
                    )}
                    <p className="whitespace-pre-wrap break-words leading-relaxed">{msg.text}</p>
                  </div>
                ) : (
                  <div className="w-full space-y-2.5">
                    {msg.actions && msg.actions.length > 0 && (
                      <div className="rounded-xl border border-slate-800 bg-[#0d1320] p-3 space-y-1.5">
                        {msg.actions.slice(-8).map((step) => (
                          <div key={step.id} className="flex items-start gap-2 text-xs">
                            {step.status === 'running' ? (
                              <Loader2 className="w-3.5 h-3.5 text-indigo-400 animate-spin shrink-0 mt-0.5" />
                            ) : step.status === 'error' ? (
                              <AlertCircle className="w-3.5 h-3.5 text-rose-400 shrink-0 mt-0.5" />
                            ) : (
                              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
                            )}
                            <div className="min-w-0 flex-1">
                              <span className="text-slate-200 font-medium">{step.label}</span>
                              {step.detail && (
                                <span className="text-slate-400 ml-1.5 font-mono text-[11px] break-all">
                                  {step.detail}
                                </span>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}

                    {msg.actionLogs && msg.actionLogs.length > 0 && !msg.actions?.length && (
                      <div className="rounded-xl border border-slate-800 bg-[#0d1320] px-3 py-2 text-[11px] font-mono text-slate-400 space-y-1">
                        {msg.actionLogs.slice(-5).map((log, idx) => (
                          <div key={`${msg.id}_log_${String(idx)}`} className="truncate">{log}</div>
                        ))}
                      </div>
                    )}

                    {msg.text && (
                      <div className="rounded-2xl border border-slate-800/90 bg-[#0d1320] px-4 py-3 text-sm text-slate-200 whitespace-pre-wrap break-words leading-relaxed">
                        {msg.text}
                      </div>
                    )}

                    {msg.isStreaming && !msg.text && (
                      <div className="inline-flex items-center gap-2 text-xs text-slate-400 px-1">
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-indigo-400" />
                        <span>Working with {coderEngine === 'antigravity' ? 'Antigravity' : 'Builder'}...</span>
                      </div>
                    )}

                    {msg.generatedImages && msg.generatedImages.length > 0 && (
                      <div className="flex flex-wrap gap-2">
                        {msg.generatedImages.map((imgUrl, idx) => (
                          <img
                            key={`${msg.id}_img_${String(idx)}`}
                            src={imgUrl}
                            alt="Generated asset"
                            className="max-h-60 rounded-xl border border-slate-800 object-contain"
                          />
                        ))}
                      </div>
                    )}

                    {msg.previewUrl && (
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={onOpenPreview}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/35 bg-emerald-500/10 hover:bg-emerald-500/20 px-3 py-1.5 text-xs font-medium text-emerald-300 transition-colors"
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                          <span>View Live Preview</span>
                        </button>
                      </div>
                    )}

                    {msg.error && (
                      <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200 space-y-2">
                        <div className="flex items-start gap-2">
                          <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                          <span className="leading-relaxed">{msg.error}</span>
                        </div>
                        {(msg.error.includes('API key') || msg.error.includes('কী') || msg.error.includes('OpenRouter')) && (
                          <button
                            type="button"
                            onClick={onOpenSecrets}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 hover:bg-amber-500/25 px-2.5 py-1 text-[11px] font-medium text-amber-200"
                          >
                            <KeyRound className="w-3 h-3" />
                            <span>Configure API Keys</span>
                          </button>
                        )}
                      </div>
                    )}

                    {msg.usage && (
                      <div className="text-[11px] font-mono tabular-nums text-slate-500 px-1">
                        Tokens: {msg.usage.totalTokens.toLocaleString()} (in {msg.usage.promptTokens.toLocaleString()} / out {msg.usage.completionTokens.toLocaleString()})
                      </div>
                    )}
                  </div>
                )}
              </div>
            ))}
            <div ref={bottomRef} />
          </div>
        )}
      </div>

      <div className="p-3 sm:p-4 border-t border-slate-800/80 bg-[#090d16] shrink-0">
        <div className="max-w-2xl xl:max-w-4xl mx-auto rounded-2xl border border-slate-800 bg-[#0d1320] p-2.5 sm:p-3 space-y-2">
          {attachedImage && (
            <div className="flex items-center gap-2 rounded-xl border border-slate-800 bg-[#090d16] p-1.5 w-fit">
              <img
                src={attachedImage.previewUrl}
                alt="Selected reference"
                className="w-10 h-10 rounded-lg object-cover"
              />
              <span className="text-[11px] text-slate-400 pr-1">Reference attached</span>
              <button
                type="button"
                onClick={() => { onAttachImage(null); }}
                aria-label="Remove attached image"
                className="p-1 rounded-md text-slate-400 hover:text-slate-200 hover:bg-slate-800"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          <textarea
            rows={2}
            value={input}
            onChange={(e) => { onInputChange(e.target.value); }}
            onKeyDown={handleKeyDown}
            placeholder="Describe the website you want to build or change..."
            className="w-full min-w-0 bg-transparent px-1.5 py-1 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none resize-none"
          />

          <div className="flex items-center justify-between gap-2 pt-1 border-t border-slate-800/70">
            <div className="flex items-center gap-1.5 min-w-0">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                onChange={(e) => { void handleFileChange(e); }}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => { fileInputRef.current?.click(); }}
                aria-label="Attach design image"
                title="Attach design screenshot or sketch"
                className="p-2 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors shrink-0"
              >
                <ImagePlus className="w-4 h-4" />
              </button>

              <select
                aria-label="Builder mode"
                value={mode}
                onChange={(e) => {
                  const v = e.target.value;
                  if (v === 'coding' || v === 'repo' || v === 'general' || v === 'planning' || v === 'search' || v === 'image') {
                    onModeChange(v);
                  }
                }}
                className="rounded-lg border border-slate-800 bg-[#090d16] px-2.5 py-1.5 text-xs text-slate-300 focus:border-indigo-500 focus:outline-none min-w-0 truncate"
              >
                <option value="coding">Build (Antigravity)</option>
                <option value="repo">Work on Repo (Fix / Migrate)</option>
                <option value="general">Auto Assistant</option>
                <option value="planning">Plan First</option>
                <option value="search">Web Search</option>
                <option value="image">Generate Image</option>
              </select>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <span className="hidden sm:inline text-[11px] font-mono text-slate-500">
                {coderEngine === 'antigravity' ? 'Antigravity' : 'Standard'}
              </span>
              {isBusy ? (
                <button
                  type="button"
                  onClick={onStop}
                  aria-label="Stop generation"
                  title="Stop current build"
                  className="w-9 h-9 rounded-xl bg-rose-600 hover:bg-rose-500 text-white flex items-center justify-center transition-colors shrink-0"
                >
                  <Square className="w-3.5 h-3.5 fill-current" />
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!input.trim() && !attachedImage}
                  onClick={() => { onSend(); }}
                  aria-label="Send message"
                  title="Send prompt"
                  className="w-9 h-9 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 disabled:cursor-not-allowed text-white flex items-center justify-center transition-colors shrink-0"
                >
                  <Send className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
