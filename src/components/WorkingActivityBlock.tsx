import React, { useEffect, useState } from 'react';
import {
  ChevronRight,
  ChevronDown,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Terminal,
  FileCode,
  Wrench,
  Bot,
  Sparkles,
  Copy,
  Check,
  Code2,
  Clock,
  FileEdit,
} from 'lucide-react';
import type { ActionStepItem, ModifiedFileEntry } from '../lib/types.ts';

interface WorkingActivityBlockProps {
  modelName?: string;
  isStreaming?: boolean;
  startedAt: number;
  runDurationSec?: number;
  actions?: ActionStepItem[];
  actionLogs?: string[];
  thoughts?: string;
  modifiedFiles?: ModifiedFileEntry[];
}

function formatDuration(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  if (safe < 60) return `${String(safe)}s`;
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m)}m ${String(s)}s`;
}

function formatStepTimestamp(ts?: number): string {
  if (!ts) return '';
  try {
    return new Date(ts).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return '';
  }
}

function getKindIcon(step: ActionStepItem) {
  if (step.status === 'running') {
    return <Loader2 className="w-3.5 h-3.5 text-sky-400 animate-spin shrink-0" />;
  }
  if (step.status === 'error' || step.isError) {
    return <AlertCircle className="w-3.5 h-3.5 text-rose-400 shrink-0" />;
  }
  switch (step.kind) {
    case 'command':
      return <Terminal className="w-3.5 h-3.5 text-indigo-400 shrink-0" />;
    case 'agent':
      return <Bot className="w-3.5 h-3.5 text-violet-400 shrink-0" />;
    case 'thought':
      return <Sparkles className="w-3.5 h-3.5 text-amber-400 shrink-0" />;
    case 'file':
    case 'read':
    case 'edit':
      return <FileCode className="w-3.5 h-3.5 text-emerald-400 shrink-0" />;
    case 'build':
    case 'qc':
      return <CheckCircle2 className="w-3.5 h-3.5 text-sky-400 shrink-0" />;
    default:
      return <Wrench className="w-3.5 h-3.5 text-slate-400 shrink-0" />;
  }
}

export const WorkingActivityBlock: React.FC<WorkingActivityBlockProps> = ({
  modelName = 'Gemini 4 Hydrogen',
  isStreaming = false,
  startedAt,
  runDurationSec,
  actions = [],
  actionLogs = [],
  thoughts = '',
  modifiedFiles = [],
}) => {
  const [isWorkingOpen, setIsWorkingOpen] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const [elapsedSec, setElapsedSec] = useState<number>(() =>
    runDurationSec ?? Math.max(0, Math.floor((Date.now() - startedAt) / 1000)),
  );
  const [copiedId, setCopiedId] = useState<string | null>(null);

  useEffect(() => {
    if (!isStreaming) {
      if (runDurationSec !== undefined) {
        setElapsedSec(runDurationSec);
      }
      return;
    }
    const tick = () => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => {
      window.clearInterval(id);
    };
  }, [isStreaming, startedAt, runDurationSec]);

  const runningStep = actions.find((s) => s.status === 'running');
  const errorCount = actions.filter((s) => s.status === 'error' || s.isError).length;
  const toolStepsCount = actions.length;
  const hasAnyActivity =
    isStreaming ||
    actions.length > 0 ||
    actionLogs.length > 0 ||
    Boolean(thoughts.trim()) ||
    modifiedFiles.length > 0;

  if (!hasAnyActivity) return null;

  const activeHeadline = runningStep
    ? `${runningStep.label}${runningStep.detail ? ` — ${runningStep.detail}` : ''}`
    : actionLogs.length > 0
      ? actionLogs[actionLogs.length - 1]
      : '';

  const copyText = async (id: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedId(id);
      window.setTimeout(() => {
        setCopiedId((curr) => (curr === id ? null : curr));
      }, 1600);
    } catch {
      /* ignore clipboard failures */
    }
  };

  return (
    <div className="w-full space-y-2">
      {/* Top Model & Duration Meta Line matching Google AI Studio */}
      <div className="flex items-center gap-2 text-xs text-slate-400 tabular-nums px-0.5">
        <span className="font-medium text-slate-300 truncate max-w-[200px] sm:max-w-xs">
          {modelName}
        </span>
        <span aria-hidden="true" className="text-slate-600">•</span>
        <span className="whitespace-nowrap">
          {isStreaming
            ? `Running for ${formatDuration(elapsedSec)}`
            : `Ran for ${formatDuration(runDurationSec ?? elapsedSec)}`}
        </span>
      </div>

      {/* Collapsible "Working >" Trigger */}
      <button
        type="button"
        onClick={() => {
          setIsWorkingOpen((open) => !open);
        }}
        aria-expanded={isWorkingOpen}
        className="group w-full flex items-center justify-between gap-2 rounded-xl px-2.5 py-2 -mx-0.5 text-left hover:bg-slate-800/50 transition-colors cursor-pointer"
      >
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          {/* AI Studio rotating blue arc + sparkle when running */}
          <span className="relative w-5 h-5 flex items-center justify-center shrink-0">
            {isStreaming ? (
              <>
                <span
                  aria-hidden="true"
                  className="absolute inset-0 rounded-full border-2 border-sky-400/90 border-t-transparent border-r-transparent animate-spin"
                />
                <Sparkles className="w-3 h-3 text-slate-200" />
              </>
            ) : errorCount > 0 ? (
              <AlertCircle className="w-4 h-4 text-rose-400" />
            ) : (
              <Sparkles className="w-3.5 h-3.5 text-sky-400" />
            )}
          </span>

          <span className="text-sm font-medium text-slate-100 whitespace-nowrap shrink-0">
            {isStreaming ? 'Working' : 'Worked'}
          </span>

          {!isWorkingOpen && activeHeadline && isStreaming && (
            <span className="text-xs text-slate-400 truncate min-w-0 font-mono">
              · {activeHeadline}
            </span>
          )}

          {!isStreaming && (toolStepsCount > 0 || modifiedFiles.length > 0) && (
            <span className="text-xs text-slate-400 truncate min-w-0 tabular-nums">
              {toolStepsCount > 0 ? `${String(toolStepsCount)} ${toolStepsCount === 1 ? 'tool' : 'tools'}` : ''}
              {toolStepsCount > 0 && modifiedFiles.length > 0 ? ' · ' : ''}
              {modifiedFiles.length > 0 ? `${String(modifiedFiles.length)} ${modifiedFiles.length === 1 ? 'file' : 'files'}` : ''}
            </span>
          )}

          {isWorkingOpen ? (
            <ChevronDown className="w-4 h-4 text-slate-400 group-hover:text-slate-200 shrink-0 transition-transform" />
          ) : (
            <ChevronRight className="w-4 h-4 text-slate-400 group-hover:text-slate-200 shrink-0 transition-transform" />
          )}
        </div>
      </button>

      {/* Level 1: Expanded Working Card (Tool Calls & Tasks + "Show details" button) */}
      {isWorkingOpen && (
        <div className="rounded-2xl border border-slate-800 bg-[#121621] p-3.5 space-y-3 shadow-lg">
          {/* Card Header with "Show details" button */}
          <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-slate-800/80">
            <div className="flex items-center gap-2 min-w-0 text-xs text-slate-300">
              <span className="font-medium truncate">
                {isStreaming ? 'Live Tool & Task Progress' : 'Completed Tool Calls & Actions'}
              </span>
              {toolStepsCount > 0 && (
                <span className="text-slate-500 tabular-nums whitespace-nowrap">
                  · {toolStepsCount} {toolStepsCount === 1 ? 'step' : 'steps'}
                </span>
              )}
            </div>

            <button
              type="button"
              onClick={() => {
                setShowDetails((v) => !v);
              }}
              aria-expanded={showDetails}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-slate-800/70 hover:bg-slate-700/80 px-2.5 py-1.5 text-xs font-medium text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Code2 className="w-3.5 h-3.5 text-sky-400" />
              <span>{showDetails ? 'Hide details' : 'Show details'}</span>
            </button>
          </div>

          {/* Concise Tool & Work Summary List */}
          {actions.length > 0 ? (
            <div className="space-y-1.5">
              {actions.map((step, idx) => (
                <div
                  key={step.id || idx}
                  className={`flex items-start gap-2.5 rounded-xl px-2.5 py-2 text-xs transition-colors ${
                    step.status === 'running'
                      ? 'bg-sky-500/10 border border-sky-500/25'
                      : step.status === 'error' || step.isError
                        ? 'bg-rose-500/10 border border-rose-500/25'
                        : 'bg-slate-900/50 border border-slate-800/60'
                  }`}
                >
                  <div className="mt-0.5">{getKindIcon(step)}</div>
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-medium text-slate-100">{step.label}</span>
                      {step.toolName && (
                        <span className="text-[11px] font-mono text-sky-300/90">
                          {step.toolName}
                        </span>
                      )}
                    </div>
                    {(step.detail || step.filePath) && (
                      <div className="text-[11px] font-mono text-slate-400 break-all">
                        {step.detail || step.filePath}
                      </div>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0 text-[11px] text-slate-400 tabular-nums">
                    {step.durationSec !== undefined && (
                      <span>{step.durationSec}s</span>
                    )}
                    {step.status === 'done' && !step.isError && (
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                    )}
                  </div>
                </div>
              ))}
            </div>
          ) : actionLogs.length > 0 ? (
            <div className="space-y-1.5 text-xs text-slate-300">
              {actionLogs.slice(-6).map((log, idx) => (
                <div
                  key={`summary_log_${String(idx)}`}
                  className="flex items-start gap-2 rounded-lg bg-slate-900/50 border border-slate-800/60 px-2.5 py-1.5"
                >
                  <Sparkles className="w-3.5 h-3.5 text-sky-400 shrink-0 mt-0.5" />
                  <span className="min-w-0 flex-1 break-words text-[11px] text-slate-300">{log}</span>
                </div>
              ))}
            </div>
          ) : (
            <div className="flex items-center gap-2 text-xs text-slate-400 py-1.5 px-1">
              <Loader2 className="w-3.5 h-3.5 text-sky-400 animate-spin shrink-0" />
              <span>Analyzing request and preparing workspace tools...</span>
            </div>
          )}

          {/* Edited Files Summary */}
          {modifiedFiles.length > 0 && (
            <div className="pt-2 border-t border-slate-800/80 space-y-1.5">
              <div className="flex items-center gap-1.5 text-xs font-medium text-slate-200">
                <FileEdit className="w-3.5 h-3.5 text-emerald-400" />
                <span>Edited {modifiedFiles.length} {modifiedFiles.length === 1 ? 'file' : 'files'}</span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                {modifiedFiles.map((mf) => (
                  <div
                    key={mf.filePath}
                    className="flex items-center justify-between gap-2 rounded-lg bg-[#0b0e16] border border-slate-800/80 px-2.5 py-1.5 text-[11px] font-mono"
                  >
                    <span className="text-slate-300 truncate min-w-0" title={mf.filePath}>
                      {mf.filePath}
                    </span>
                    <span className="text-emerald-400 shrink-0">{mf.action}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Level 2: Full Google AI Studio Coding Mode Details ("Show details") */}
          {showDetails && (
            <div className="pt-3 border-t border-slate-800 space-y-3">
              {/* Model Thinking / Reasoning */}
              {thoughts.trim().length > 0 && (
                <div className="rounded-xl border border-amber-500/20 bg-amber-500/5 p-3 space-y-1.5">
                  <div className="flex items-center justify-between gap-2 text-[11px] font-semibold text-amber-300">
                    <span className="flex items-center gap-1.5">
                      <Sparkles className="w-3.5 h-3.5" />
                      Model Thinking &amp; Reasoning
                    </span>
                    <button
                      type="button"
                      onClick={() => { void copyText('thoughts', thoughts); }}
                      className="inline-flex items-center gap-1 text-slate-400 hover:text-slate-200 cursor-pointer"
                    >
                      {copiedId === 'thoughts' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                      <span>{copiedId === 'thoughts' ? 'Copied' : 'Copy'}</span>
                    </button>
                  </div>
                  <pre className="text-[11px] leading-relaxed text-slate-300 whitespace-pre-wrap break-words font-mono max-h-52 overflow-y-auto">
                    {thoughts}
                  </pre>
                </div>
              )}

              {/* Granular Tool Call Payloads (Args + Output) */}
              {actions.length > 0 && (
                <div className="space-y-2.5">
                  <div className="text-[11px] font-semibold text-slate-300 flex items-center gap-1.5">
                    <Terminal className="w-3.5 h-3.5 text-sky-400" />
                    <span>Full Tool Call Inspector ({actions.length})</span>
                  </div>

                  {actions.map((step, idx) => (
                    <div
                      key={`detail_${step.id || idx}`}
                      className="rounded-xl border border-slate-800 bg-[#0b0e16] p-3 space-y-2 text-[11px]"
                    >
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="font-mono text-slate-500 tabular-nums">#{idx + 1}</span>
                          <span className="font-mono font-semibold text-sky-300 truncate">
                            {step.toolName || step.kind}
                          </span>
                          <span className="text-slate-400 truncate">— {step.label}</span>
                        </div>
                        <div className="flex items-center gap-2 text-[10px] font-mono tabular-nums text-slate-400 shrink-0">
                          {step.timestamp && (
                            <span className="inline-flex items-center gap-1">
                              <Clock className="w-3 h-3" />
                              {formatStepTimestamp(step.timestamp)}
                            </span>
                          )}
                          {step.durationSec !== undefined && (
                            <span>{step.durationSec}s</span>
                          )}
                          <span
                            className={
                              step.status === 'running'
                                ? 'text-sky-400'
                                : step.status === 'error' || step.isError
                                  ? 'text-rose-400'
                                  : 'text-emerald-400'
                            }
                          >
                            {step.status === 'running' ? 'RUNNING' : step.status === 'error' || step.isError ? 'FAILED' : 'DONE'}
                          </span>
                        </div>
                      </div>

                      {step.args && (
                        <div className="space-y-1">
                          <div className="flex items-center justify-between text-[10px] text-slate-400">
                            <span>Arguments</span>
                            <button
                              type="button"
                              onClick={() => { void copyText(`args_${step.id || idx}`, step.args || ''); }}
                              className="inline-flex items-center gap-1 hover:text-slate-200 cursor-pointer"
                            >
                              {copiedId === `args_${step.id || idx}` ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                              <span>Copy</span>
                            </button>
                          </div>
                          <pre className="rounded-lg border border-slate-800/90 bg-[#070a10] p-2 text-[11px] font-mono text-slate-300 overflow-x-auto max-h-48 whitespace-pre-wrap break-all">
                            {step.args}
                          </pre>
                        </div>
                      )}

                      {(step.output || step.detail) && (
                        <div className="space-y-1">
                          <div className="flex items-center justify-between text-[10px] text-slate-400">
                            <span>{step.status === 'error' || step.isError ? 'Error / Output' : 'Result / Output'}</span>
                            <button
                              type="button"
                              onClick={() => {
                                void copyText(`out_${step.id || idx}`, step.output || step.detail || '');
                              }}
                              className="inline-flex items-center gap-1 hover:text-slate-200 cursor-pointer"
                            >
                              {copiedId === `out_${step.id || idx}` ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                              <span>Copy</span>
                            </button>
                          </div>
                          <pre
                            className={`rounded-lg border p-2 text-[11px] font-mono overflow-x-auto max-h-56 whitespace-pre-wrap break-all ${
                              step.status === 'error' || step.isError
                                ? 'border-rose-500/30 bg-rose-950/20 text-rose-200'
                                : 'border-slate-800/90 bg-[#070a10] text-slate-300'
                            }`}
                          >
                            {step.output || step.detail}
                          </pre>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {/* Full Live Action & Orchestration Event Stream */}
              {actionLogs.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[11px] font-semibold text-slate-300">
                    Execution Timeline ({actionLogs.length})
                  </div>
                  <div className="rounded-xl border border-slate-800 bg-[#0b0e16] p-2.5 space-y-1 max-h-48 overflow-y-auto font-mono text-[11px] text-slate-300">
                    {actionLogs.map((log, idx) => (
                      <div key={`timeline_${String(idx)}`} className="flex items-start gap-2">
                        <span className="text-slate-600 tabular-nums shrink-0">{String(idx + 1).padStart(2, '0')}</span>
                        <span className="break-words min-w-0 flex-1">{log}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
