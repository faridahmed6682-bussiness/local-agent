import React, { useState } from 'react';
import { 
  ChevronDown, 
  ChevronRight, 
  Terminal, 
  Sparkles, 
  CheckCircle2, 
  FileCode, 
  Loader2, 
  Wrench,
  Bot,
  AlertCircle,
  Check,
  Code2
} from 'lucide-react';
import { ActionStep } from '../types/secrets';
import { cn } from '../lib/utils';

export const DEFAULT_STUDIO_STEPS: ActionStep[] = [];

export interface ActionHistoryAccordionProps {
  steps: ActionStep[];
  modifiedFiles: string[];
  isLoading: boolean;
  modelName: string;
  durationText: string;
  defaultExpanded?: boolean;
}

export const ActionHistoryAccordion: React.FC<ActionHistoryAccordionProps> = ({
  steps,
  modifiedFiles,
  isLoading,
  modelName,
  durationText,
  defaultExpanded,
}) => {
  const [isOpen, setIsOpen] = useState(defaultExpanded !== undefined ? defaultExpanded : false);
  const [showDetails, setShowDetails] = useState(false);

  const activeRunningStep = steps.find(s => s.status === 'running');
  const hasErrors = steps.some(s => s.status === 'error' || s.isError);

  const getStepIcon = (step: ActionStep) => {
    if (step.status === 'running') {
      return <Loader2 className="w-3.5 h-3.5 text-sky-400 animate-spin" />;
    }
    if (step.status === 'error' || step.isError) {
      return <AlertCircle className="w-3.5 h-3.5 text-rose-400" />;
    }
    switch (step.kind) {
      case 'command':
        return <Terminal className="w-3.5 h-3.5 text-indigo-400" />;
      case 'agent':
        return <Bot className="w-3.5 h-3.5 text-violet-400" />;
      case 'thought':
        return <Sparkles className="w-3.5 h-3.5 text-amber-400" />;
      case 'file':
      case 'read':
      case 'edit':
        return <FileCode className="w-3.5 h-3.5 text-emerald-400" />;
      case 'build':
      case 'qc':
        return <CheckCircle2 className="w-3.5 h-3.5 text-sky-400" />;
      default:
        return <Wrench className="w-3.5 h-3.5 text-slate-400" />;
    }
  };

  return (
    <div className="w-full space-y-2 text-xs">
      {/* Model & Run Duration header matching Google AI Studio */}
      <div className="flex items-center gap-2 text-xs text-slate-400 tabular-nums px-0.5">
        <span className="font-medium text-slate-300 truncate max-w-[200px] sm:max-w-xs">{modelName}</span>
        <span aria-hidden="true" className="text-slate-600">•</span>
        <span>{isLoading ? `Running for ${durationText}` : `Ran for ${durationText}`}</span>
      </div>

      {/* Collapsible Working > Trigger */}
      <button
        type="button"
        onClick={() => { setIsOpen(!isOpen); }}
        aria-expanded={isOpen}
        className="w-full px-2.5 py-2 flex items-center justify-between hover:bg-slate-800/50 rounded-xl transition-colors cursor-pointer text-left gap-2"
      >
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          <span className="relative w-5 h-5 flex items-center justify-center flex-shrink-0">
            {isLoading ? (
              <>
                <span className="absolute inset-0 rounded-full border-2 border-sky-400/90 border-t-transparent border-r-transparent animate-spin" />
                <Sparkles className="w-3 h-3 text-slate-200" />
              </>
            ) : hasErrors ? (
              <AlertCircle className="w-4 h-4 text-rose-400" />
            ) : (
              <Sparkles className="w-3.5 h-3.5 text-sky-400" />
            )}
          </span>
          <span className="text-sm font-medium text-slate-100 whitespace-nowrap flex-shrink-0">
            {isLoading ? 'Working' : 'Worked'}
          </span>
          {!isOpen && isLoading && activeRunningStep && (
            <span className="text-xs text-slate-400 truncate font-mono min-w-0">
              · {activeRunningStep.label}{activeRunningStep.details ? ` — ${activeRunningStep.details}` : ''}
            </span>
          )}
          {!isLoading && steps.length > 0 && (
            <span className="text-xs text-slate-400 tabular-nums whitespace-nowrap">
              {steps.length} {steps.length === 1 ? 'tool' : 'tools'}
              {modifiedFiles.length > 0 ? ` · ${modifiedFiles.length} files` : ''}
            </span>
          )}
          {isOpen ? (
            <ChevronDown className="w-4 h-4 text-slate-400 flex-shrink-0" />
          ) : (
            <ChevronRight className="w-4 h-4 text-slate-400 flex-shrink-0" />
          )}
        </div>
      </button>

      {/* Level 1: Expanded Working Body */}
      {isOpen && (
        <div className="rounded-2xl bg-[#0b101d] border border-slate-800 px-4 py-3.5 space-y-3.5 shadow-xl">
          <div className="flex items-center justify-between gap-2 pb-2 border-b border-slate-800/80">
            <span className="text-[11px] text-slate-300 font-medium">
              {isLoading ? 'Live Tool & Task Progress' : 'Completed Tool Calls & Actions'}
            </span>
            <button
              type="button"
              onClick={() => { setShowDetails((v) => !v); }}
              aria-expanded={showDetails}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-slate-800/70 hover:bg-slate-700/80 px-2.5 py-1 text-[11px] font-medium text-slate-200 transition-colors cursor-pointer whitespace-nowrap"
            >
              <Code2 className="w-3.5 h-3.5 text-sky-400" />
              <span>{showDetails ? 'Hide details' : 'Show details'}</span>
            </button>
          </div>

          {modifiedFiles.length > 0 && (
            <div className="space-y-2 py-1">
              <div className="text-xs font-semibold text-slate-200 flex items-center gap-2">
                <span className="text-emerald-400">✎</span> Edited {modifiedFiles.length} {modifiedFiles.length === 1 ? 'file' : 'files'}
              </div>
              <div className="pl-4 space-y-1.5 font-mono text-[11px]">
                {modifiedFiles.map((file, idx) => (
                  <div key={idx} className="flex items-center justify-between py-1 px-2.5 rounded-lg bg-slate-950/70 border border-slate-800/80">
                    <span className="text-slate-300 truncate">{file}</span>
                    <span className="w-4 h-4 rounded-full bg-emerald-500/15 text-emerald-400 flex items-center justify-center flex-shrink-0">
                      <Check className="w-2.5 h-2.5" />
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {steps.length > 0 ? (
            <div className="space-y-1.5 font-mono text-[11px]">
              {steps.map((step, idx) => (
                <div 
                  key={step.id || idx}
                  className={cn(
                    "py-1.5 px-2.5 rounded-lg transition-colors space-y-2",
                    step.status === 'running'
                      ? "bg-sky-500/10 border border-sky-500/20"
                      : step.status === 'error' || step.isError
                        ? "bg-rose-500/10 border border-rose-500/20"
                        : "bg-slate-900/50 border border-slate-800/60"
                  )}
                >
                  <div className="flex items-start gap-2.5">
                    <div className="mt-0.5 flex-shrink-0">
                      {getStepIcon(step)}
                    </div>
                    <div className="flex-1 overflow-hidden">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className={cn(
                          "font-medium truncate font-sans",
                          step.status === 'running' ? "text-sky-200" : step.isError ? "text-rose-200" : "text-slate-200"
                        )}>
                          {step.label}
                        </span>
                        {step.toolName && (
                          <span className="text-[10px] text-sky-300/90 flex-shrink-0">
                            {step.toolName}
                          </span>
                        )}
                      </div>
                      {step.details && (
                        <div className="text-[10px] text-slate-400 mt-0.5 whitespace-pre-wrap break-all">
                          {step.details}
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 flex-shrink-0 tabular-nums">
                      {step.durationSec !== undefined && (
                        <span className="text-[10px] text-slate-500">
                          {step.durationSec}s
                        </span>
                      )}
                      {step.status === 'done' && !step.isError && (
                        <span className="w-3.5 h-3.5 rounded-full bg-emerald-500/15 text-emerald-400 flex items-center justify-center">
                          <Check className="w-2.5 h-2.5" />
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Level 2: Full Args & Output per step when Show details is active */}
                  {showDetails && (step.args || step.output) && (
                    <div className="pt-1.5 border-t border-slate-800/70 space-y-1.5 text-[10px]">
                      {step.args && (
                        <div>
                          <div className="text-slate-400 mb-0.5">Arguments</div>
                          <pre className="rounded bg-slate-950/90 border border-slate-800 p-2 text-slate-300 overflow-x-auto max-h-40 whitespace-pre-wrap break-all">
                            {step.args}
                          </pre>
                        </div>
                      )}
                      {step.output && (
                        <div>
                          <div className="text-slate-400 mb-0.5">Output</div>
                          <pre className="rounded bg-slate-950/90 border border-slate-800 p-2 text-slate-300 overflow-x-auto max-h-48 whitespace-pre-wrap break-all">
                            {step.output}
                          </pre>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <div className="text-[11px] text-slate-500 font-mono py-2">
              Waiting for tool execution...
            </div>
          )}
        </div>
      )}
    </div>
  );
};

