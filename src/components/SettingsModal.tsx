import React, { useState } from 'react';
import { 
  X, 
  Settings, 
  Key, 
  Flame, 
  ChevronRight,
  Cpu,
  Lock
} from 'lucide-react';
import { useModalKeyboard } from '../lib/useModalKeyboard';
import { getServerToken, pairServerToken } from '../lib/serverAuth';

// Lucide deprecated its brand icons (`Github` included) with no drop-in
// replacement, so this file keeps the same mark as a local inline SVG —
// paths copied from lucide-react's `github` icon (ISC licence).
function GithubIcon({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4" />
      <path d="M9 18c-4.51 2-5-2-7-2" />
    </svg>
  );
}

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onOpenSecrets: () => void;
  onOpenGitHub: () => void;
  onOpenFirebase: () => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  isOpen,
  onClose,
  onOpenSecrets,
  onOpenGitHub,
  onOpenFirebase,
}) => {
  // R2 S05 M-B: Escape-to-close + focus into the dialog on open + focus
  // return on close. R2 S05 M-C: scroll containment on short viewports
  // (Secrets/Dashboard pattern) — the card used to clip with no way to
  // reach its bottom actions on a 360x640 phone.
  const { dialogRef } = useModalKeyboard(isOpen, onClose);
  // R3 S01 C-1/M-6: owner powers belong to a recorded owner pairing,
  // not to "no pairing cookie". A browser that was never paired — or
  // whose pairing was wiped by a redeploy — gets 403 on Verify/Lint/
  // Install until it pairs once. One tap re-pairs with the stored
  // token (no paste needed); the first pairing claims ownership, and
  // the owner can adopt further browsers from the pairings list.
  const [pairing, setPairing] = useState<'idle' | 'busy' | 'done' | 'failed'>('idle');
  const repairPairing = async () => {
    if (pairing === 'busy') return;
    setPairing('busy');
    try {
      const ok = await pairServerToken(getServerToken());
      setPairing(ok ? 'done' : 'failed');
      if (ok) window.location.reload();
    } catch {
      setPairing('failed');
    }
  };
  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm animate-fade-in overflow-y-auto" onClick={onClose}>
      <div ref={dialogRef} role="dialog" aria-modal="true" tabIndex={-1} onClick={(e) => { e.stopPropagation(); }} className="w-full max-w-md bg-[#0b1329] border border-slate-800 rounded-2xl shadow-2xl overflow-y-auto max-h-[90vh] my-auto flex flex-col">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-indigo-600/20 text-indigo-400 border border-indigo-500/30 flex items-center justify-center">
              <Settings className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-white">Project Settings</h3>
              <p className="text-[11px] text-slate-400">Configure integrations, AI models, and deployment</p>
            </div>
          </div>
          <button 
            data-modal-autofocus
            onClick={onClose}
            className="w-8 h-8 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 flex items-center justify-center transition-colors"
            aria-label="Close settings"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Settings Links */}
        <div className="p-5 space-y-2.5 text-xs">
          <button
            onClick={() => { onClose(); onOpenSecrets(); }}
            className="w-full p-3.5 rounded-xl bg-slate-900 hover:bg-slate-800/80 border border-slate-800 hover:border-slate-700 flex items-center justify-between transition-all group text-left cursor-pointer"
          >
            <div className="flex items-center gap-3">
              <div className="w-8 h-8 rounded-lg bg-sky-500/20 text-sky-400 flex items-center justify-center">
                <Key className="w-4 h-4" />
              </div>
              <div>
                <div className="font-bold text-white group-hover:text-indigo-300 transition-colors">
                  API Keys & Rotation Pool
                </div>
                <div className="text-[11px] text-slate-400">
                  Manage Gemini, OpenRouter, and Groq API keys
                </div>
              </div>
            </div>
            <ChevronRight className="w-4 h-4 text-slate-500 group-hover:text-slate-300 transition-transform group-hover:translate-x-0.5" />
          </button>

          <button
            onClick={() => { onClose(); onOpenGitHub(); }}
            className="w-full p-3.5 rounded-xl bg-slate-900 hover:bg-slate-800/80 border border-slate-800 hover:border-slate-700 flex items-center justify-between transition-all group text-left cursor-pointer"
          >
            <div className="flex items-center gap-3">
              <div className="w-8 h-8 rounded-lg bg-slate-800 text-slate-200 flex items-center justify-center">
                <GithubIcon className="w-4 h-4" />
              </div>
              <div>
                <div className="font-bold text-white group-hover:text-indigo-300 transition-colors">
                  GitHub Synchronization
                </div>
                <div className="text-[11px] text-slate-400">
                  Auto-commit and push code to your GitHub repo
                </div>
              </div>
            </div>
            <ChevronRight className="w-4 h-4 text-slate-500 group-hover:text-slate-300 transition-transform group-hover:translate-x-0.5" />
          </button>

          {/* Pair this browser — R3 S01 C-1/M-6: the one-tap re-pair
              for a browser that gets 403 on owner-only actions. */}
          <button
            onClick={() => { void repairPairing(); }}
            disabled={pairing === 'busy'}
            className="w-full p-3.5 rounded-xl bg-slate-900 hover:bg-slate-800/80 border border-slate-800 hover:border-slate-700 flex items-center justify-between transition-all group text-left cursor-pointer disabled:opacity-50"
          >
            <div className="flex items-center gap-3">
              <div className="w-8 h-8 rounded-lg bg-emerald-500/20 text-emerald-400 flex items-center justify-center">
                <Lock className="w-4 h-4" />
              </div>
              <div>
                <div className="font-bold text-white group-hover:text-indigo-300 transition-colors">
                  {pairing === 'done' ? 'Paired — reloading…' : pairing === 'failed' ? 'Pairing failed — try again' : 'Pair this browser'}
                </div>
                <div className="text-[11px] text-slate-400">
                  Claim owner access for this browser (Verify, Lint, Install) — no token paste needed
                </div>
              </div>
            </div>
            <ChevronRight className="w-4 h-4 text-slate-500 group-hover:text-slate-300 transition-transform group-hover:translate-x-0.5" />
          </button>

          <button
            onClick={() => { onClose(); onOpenFirebase(); }}
            className="w-full p-3.5 rounded-xl bg-slate-900 hover:bg-slate-800/80 border border-slate-800 hover:border-slate-700 flex items-center justify-between transition-all group text-left cursor-pointer"
          >
            <div className="flex items-center gap-3">
              <div className="w-8 h-8 rounded-lg bg-amber-500/20 text-amber-400 flex items-center justify-center">
                <Flame className="w-4 h-4" />
              </div>
              <div>
                <div className="font-bold text-white group-hover:text-amber-300 transition-colors">
                  Firebase & Firestore
                </div>
                <div className="text-[11px] text-slate-400">
                  Configure Firestore database and security rules
                </div>
              </div>
            </div>
            <ChevronRight className="w-4 h-4 text-slate-500 group-hover:text-slate-300 transition-transform group-hover:translate-x-0.5" />
          </button>

          {/* Model info banner */}
          <div className="p-3 bg-indigo-950/30 border border-indigo-500/20 rounded-xl flex items-center gap-2.5 text-indigo-300 text-[11px]">
            <Cpu className="w-4 h-4 text-indigo-400 flex-shrink-0" />
            <span>Nexus AI runs on Google Gemini 3.8 Flash with multi-turn tool calling.</span>
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-slate-800 flex justify-end">
          <button
            onClick={onClose}
            className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl font-medium text-xs cursor-pointer"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
