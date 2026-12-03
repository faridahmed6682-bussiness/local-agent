import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { HelpCircle, Send, X } from 'lucide-react';
import { useModalKeyboard } from '../lib/useModalKeyboard.ts';
import type { AskQuestionOption, PendingQuestion } from '../lib/types.ts';

interface AskQuestionModalProps {
  pendingQuestion: PendingQuestion | null;
  onSubmit: (questionId: string, answers: Record<string, string[]>, notes: string) => Promise<void>;
  onSkip: () => void;
}

function optionLabel(opt: string | AskQuestionOption): string {
  return typeof opt === 'string' ? opt : opt.label;
}

function optionDesc(opt: string | AskQuestionOption): string | undefined {
  return typeof opt === 'string' ? undefined : opt.description;
}

export const AskQuestionModal: React.FC<AskQuestionModalProps> = ({
  pendingQuestion,
  onSubmit,
  onSkip,
}) => {
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const dialogRef = useModalKeyboard(pendingQuestion !== null, onSkip);

  useEffect(() => {
    if (!pendingQuestion) {
      setSelected({});
      setNotes('');
      setSubmitting(false);
      return;
    }
    const initial: Record<string, string[]> = {};
    pendingQuestion.questions.forEach((q, idx) => {
      const key = q.id || q.header || `q_${String(idx)}`;
      if (q.options.length > 0) {
        initial[key] = [optionLabel(q.options[0])];
      } else {
        initial[key] = [];
      }
    });
    setSelected(initial);
    setNotes('');
    setSubmitting(false);
  }, [pendingQuestion]);

  if (!pendingQuestion) return null;

  const toggleOption = (key: string, label: string, multi: boolean) => {
    setSelected((prev) => {
      const cur = prev[key] ?? [];
      if (!multi) {
        return { ...prev, [key]: [label] };
      }
      return cur.includes(label)
        ? { ...prev, [key]: cur.filter((x) => x !== label) }
        : { ...prev, [key]: [...cur, label] };
    });
  };

  const handleConfirm = async () => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await onSubmit(pendingQuestion.questionId, selected, notes);
    } finally {
      setSubmitting(false);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[110] flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm overflow-y-auto"
      onClick={onSkip}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="ask-question-title"
        tabIndex={-1}
        onClick={(e) => { e.stopPropagation(); }}
        className="w-full max-w-lg my-auto max-h-[90vh] overflow-y-auto rounded-2xl border border-slate-800 bg-[#0d1320] p-5 sm:p-6 shadow-2xl"
      >
        <div className="flex items-start justify-between gap-3 mb-4">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center text-indigo-400 shrink-0">
              <HelpCircle className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2 id="ask-question-title" className="text-base font-semibold text-slate-100 truncate">
                Agent Clarification
              </h2>
              <p className="text-xs text-slate-400">Choose preferences to guide the build</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onSkip}
            aria-label="Skip with defaults"
            data-modal-autofocus
            className="p-2 rounded-lg text-slate-400 hover:text-slate-200 hover:bg-slate-800/70 transition-colors shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="space-y-4">
          {pendingQuestion.questions.map((q, idx) => {
            const key = q.id || q.header || `q_${String(idx)}`;
            const multi = Boolean(q.multiSelect || q.allowMultiple);
            const cur = selected[key] ?? [];
            return (
              <div key={key} className="rounded-xl border border-slate-800/90 bg-[#090d16] p-3.5 space-y-2.5">
                <p className="text-sm font-medium text-slate-100 leading-snug">{q.question}</p>
                <div className="space-y-1.5">
                  {q.options.map((opt) => {
                    const label = optionLabel(opt);
                    const desc = optionDesc(opt);
                    const checked = cur.includes(label);
                    return (
                      <button
                        key={label}
                        type="button"
                        onClick={() => { toggleOption(key, label, multi); }}
                        className={`w-full text-left rounded-lg border px-3 py-2 text-xs transition-colors ${
                          checked
                            ? 'border-indigo-500/70 bg-indigo-500/15 text-slate-100'
                            : 'border-slate-800 bg-[#0d1320] text-slate-300 hover:border-slate-700'
                        }`}
                      >
                        <div className="font-medium">{label}</div>
                        {desc && <div className="text-[11px] text-slate-400 mt-0.5">{desc}</div>}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}

          <div>
            <label htmlFor="ask-question-notes" className="block text-xs font-medium text-slate-400 mb-1.5">
              Additional notes (optional)
            </label>
            <textarea
              id="ask-question-notes"
              rows={2}
              value={notes}
              onChange={(e) => { setNotes(e.target.value); }}
              placeholder="Any specific colors, sections, or copy..."
              className="w-full rounded-xl border border-slate-800 bg-[#090d16] px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none resize-none"
            />
          </div>
        </div>

        <div className="mt-5 flex items-center justify-end gap-2.5">
          <button
            type="button"
            onClick={onSkip}
            className="rounded-xl border border-slate-700 bg-slate-800/60 hover:bg-slate-800 px-3.5 py-2 text-xs font-medium text-slate-300 transition-colors"
          >
            Skip with defaults
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={() => { void handleConfirm(); }}
            className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 px-4 py-2 text-xs font-medium text-white transition-colors"
          >
            <Send className="w-3.5 h-3.5" />
            <span>{submitting ? 'Sending...' : 'Continue Build'}</span>
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
};
