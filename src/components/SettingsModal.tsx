import React, { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Sliders,
  X,
  RefreshCw,
  BarChart3,
  Laptop,
  LogOut,
  Shield,
  CheckCircle2,
  AlertCircle,
  Cpu,
} from 'lucide-react';
import {
  apiFetch,
  adoptPairing,
  fetchOwnPairingStatus,
  fetchPairings,
  revokePairing,
  unpairServerToken,
} from '../lib/serverAuth.ts';
import { useModalKeyboard } from '../lib/useModalKeyboard.ts';
import {
  isRecord,
  type CoderEngine,
  type ModelChainEntry,
  type PairingEntry,
} from '../lib/types.ts';

interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
  coderEngine: CoderEngine;
  onCoderEngineChange: (engine: CoderEngine) => void;
  multiAgent: boolean;
  onMultiAgentChange: (enabled: boolean) => void;
  selectedModel: string;
  onSelectedModelChange: (model: string) => void;
  developerPersona: string;
  onDeveloperPersonaChange: (persona: string) => void;
  customInstruction: string;
  onCustomInstructionChange: (text: string) => void;
  onOpenSecrets: () => void;
  onOpenLogs: () => void;
  fallbackFocusSelector?: string | string[];
}

interface AgentUsageTotals {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  byAgent?: Record<string, { promptTokens?: number; completionTokens?: number; calls?: number }>;
}

function relativeTime(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return `${String(diffSec)}s ago`;
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${String(min)}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${String(hr)}h ago`;
  return `${String(Math.floor(hr / 24))}d ago`;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  onClose,
  coderEngine,
  onCoderEngineChange,
  multiAgent,
  onMultiAgentChange,
  selectedModel,
  onSelectedModelChange,
  developerPersona,
  onDeveloperPersonaChange,
  customInstruction,
  onCustomInstructionChange,
  onOpenSecrets,
  onOpenLogs,
  fallbackFocusSelector,
}) => {
  const [tab, setTab] = useState<'engine' | 'usage' | 'pairings'>('engine');
  const [models, setModels] = useState<ModelChainEntry[]>([]);
  const [refreshingModels, setRefreshingModels] = useState(false);
  const [agentUsage, setAgentUsage] = useState<AgentUsageTotals | null>(null);
  const [ownPairingId, setOwnPairingId] = useState<string | null>(null);
  const [isOwner, setIsOwner] = useState(false);
  const [pairings, setPairings] = useState<PairingEntry[]>([]);
  const [pairingsError, setPairingsError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const dialogRef = useModalKeyboard(open, onClose, { fallbackFocusSelector });

  const loadModels = useCallback(async () => {
    try {
      const res = await apiFetch('/api/models/chain?task=coding');
      if (!res.ok) return;
      const data: unknown = await res.json().catch(() => null);
      if (isRecord(data) && Array.isArray(data.chain)) {
        const items: ModelChainEntry[] = [];
        for (const entry of data.chain) {
          if (typeof entry === 'string') {
            items.push({ id: entry });
          } else if (isRecord(entry) && typeof entry.id === 'string') {
            items.push({
              id: entry.id,
              label: typeof entry.label === 'string' ? entry.label : undefined,
              provider: typeof entry.provider === 'string' ? entry.provider : undefined,
              available: typeof entry.available === 'boolean' ? entry.available : true,
            });
          }
        }
        setModels(items);
      }
    } catch {
      /* ignore */
    }
  }, []);

  const loadUsage = useCallback(async () => {
    try {
      const res = await apiFetch('/api/agent-usage');
      if (!res.ok) return;
      const data: unknown = await res.json().catch(() => null);
      if (!isRecord(data)) return;
      const totals = isRecord(data.totals) ? data.totals : data;
      const promptTokens = typeof totals.promptTokens === 'number' ? totals.promptTokens : 0;
      const completionTokens = typeof totals.completionTokens === 'number' ? totals.completionTokens : 0;
      const totalTokens = typeof totals.totalTokens === 'number' ? totals.totalTokens : promptTokens + completionTokens;
      const byAgentRaw = isRecord(totals.byAgent) ? totals.byAgent : undefined;
      const byAgent: Record<string, { promptTokens?: number; completionTokens?: number; calls?: number }> = {};
      if (byAgentRaw) {
        for (const [k, v] of Object.entries(byAgentRaw)) {
          if (!isRecord(v)) continue;
          byAgent[k] = {
            promptTokens: typeof v.promptTokens === 'number' ? v.promptTokens : 0,
            completionTokens: typeof v.completionTokens === 'number' ? v.completionTokens : 0,
            calls: typeof v.calls === 'number' ? v.calls : 0,
          };
        }
      }
      setAgentUsage({ promptTokens, completionTokens, totalTokens, byAgent });
    } catch {
      /* ignore */
    }
  }, []);

  const loadPairings = useCallback(async () => {
    setPairingsError(null);
    try {
      const me = await fetchOwnPairingStatus();
      setOwnPairingId(me.pairingId);
      setIsOwner(me.isOwner);
      if (me.isOwner) {
        const list = await fetchPairings();
        setPairings(list);
      } else {
        setPairings([]);
      }
    } catch (err: unknown) {
      if (err instanceof Error && err.message === 'not-owner') {
        setIsOwner(false);
        setPairings([]);
      } else {
        setPairingsError(err instanceof Error ? err.message : 'Failed to load pairings.');
      }
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setNotice(null);
    void loadModels();
    void loadUsage();
    void loadPairings();
  }, [open, loadModels, loadUsage, loadPairings]);

  const handleRefreshCatalog = async () => {
    setRefreshingModels(true);
    setNotice(null);
    try {
      const res = await apiFetch('/api/models/refresh', { method: 'POST' });
      const data: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        setNotice(isRecord(data) && typeof data.error === 'string' ? data.error : 'Catalog refresh failed.');
      } else {
        await loadModels();
        setNotice('Model catalog refreshed.');
      }
    } catch (err: unknown) {
      setNotice(err instanceof Error ? err.message : 'Refresh failed.');
    } finally {
      setRefreshingModels(false);
    }
  };

  const handleAdopt = async (id: string) => {
    try {
      const updated = await adoptPairing(id);
      setPairings(updated);
      setNotice('Adopted browsers get owner access immediately.');
    } catch (err: unknown) {
      setPairingsError(err instanceof Error ? err.message : 'Adopt failed.');
    }
  };

  const handleRevoke = async (id: string) => {
    try {
      await revokePairing(id);
      await loadPairings();
    } catch (err: unknown) {
      setPairingsError(err instanceof Error ? err.message : 'Revoke failed.');
    }
  };

  if (!open) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[110] flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm overflow-y-auto"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-modal-title"
        tabIndex={-1}
        onClick={(e) => { e.stopPropagation(); }}
        className="w-full max-w-2xl my-auto max-h-[90vh] overflow-y-auto rounded-2xl border border-slate-800 bg-[#0d1320] p-5 sm:p-6 shadow-2xl space-y-5"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center text-indigo-400 shrink-0">
              <Sliders className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2 id="settings-modal-title" className="text-base font-semibold text-slate-100 truncate">
                Studio Settings
              </h2>
              <p className="text-xs text-slate-400 truncate">
                Google Antigravity coding engine, model routing, usage &amp; pairings
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close settings"
            data-modal-autofocus
            className="p-2 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex items-center gap-1 rounded-xl border border-slate-800 bg-[#090d16] p-1">
          {(
            [
              ['engine', 'Engine & Models', Cpu],
              ['usage', 'Token Usage', BarChart3],
              ['pairings', 'Paired Browsers', Laptop],
            ] as const
          ).map(([id, label, Icon]) => (
            <button
              key={id}
              type="button"
              onClick={() => { setTab(id); }}
              className={`flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium transition-colors whitespace-nowrap ${
                tab === id
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'
              }`}
            >
              <Icon className="w-3.5 h-3.5 shrink-0" />
              <span>{label}</span>
            </button>
          ))}
        </div>

        {notice && (
          <div className="flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{notice}</span>
          </div>
        )}

        {tab === 'engine' && (
          <div className="space-y-4">
            <div className="rounded-xl border border-slate-800 bg-[#090d16] p-4 space-y-3">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <div className="text-xs font-semibold text-slate-100">Default Coding Engine</div>
                  <div className="text-[11px] text-slate-400">
                    Google Antigravity (gemini-4-hydrogen) runs isolated builds with full tool verification.
                  </div>
                </div>
                <select
                  aria-label="Coding engine"
                  value={coderEngine}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (v === 'antigravity' || v === 'chat') onCoderEngineChange(v);
                  }}
                  className="rounded-lg border border-slate-700 bg-[#0d1320] px-3 py-1.5 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none shrink-0"
                >
                  <option value="antigravity">Google Antigravity (Default)</option>
                  <option value="chat">Standard Model Loop</option>
                </select>
              </div>

              <div className="flex items-center justify-between gap-3 pt-2 border-t border-slate-800/80">
                <div>
                  <div className="text-xs font-semibold text-slate-100">Multi-Agent Engineering Pipeline</div>
                  <div className="text-[11px] text-slate-400">
                    Coordinates planner, parallel coder, tester &amp; reviewer gates on builds.
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={multiAgent}
                  onClick={() => { onMultiAgentChange(!multiAgent); }}
                  className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border transition-colors ${
                    multiAgent ? 'bg-indigo-600 border-indigo-500' : 'bg-slate-800 border-slate-700'
                  }`}
                >
                  <span
                    className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform ${
                      multiAgent ? 'translate-x-5' : 'translate-x-0.5'
                    }`}
                  />
                </button>
              </div>
            </div>

            <div className="rounded-xl border border-slate-800 bg-[#090d16] p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="settings-model-override" className="text-xs font-semibold text-slate-100">
                  Preferred Model Override
                </label>
                <button
                  type="button"
                  onClick={() => { void handleRefreshCatalog(); }}
                  disabled={refreshingModels}
                  className="inline-flex items-center gap-1 text-[11px] text-indigo-400 hover:text-indigo-300"
                >
                  <RefreshCw className={`w-3 h-3 ${refreshingModels ? 'animate-spin' : ''}`} />
                  <span>Refresh Catalog</span>
                </button>
              </div>
              <select
                id="settings-model-override"
                value={selectedModel}
                onChange={(e) => { onSelectedModelChange(e.target.value); }}
                className="w-full rounded-lg border border-slate-700 bg-[#0d1320] px-3 py-2 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
              >
                <option value="">Auto (Antigravity + Key Failover Chain)</option>
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label || m.id}{m.provider ? ` (${m.provider})` : ''}
                  </option>
                ))}
              </select>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                <div>
                  <label htmlFor="settings-persona" className="block text-[11px] font-medium text-slate-400 mb-1">
                    Developer Persona
                  </label>
                  <select
                    id="settings-persona"
                    value={developerPersona}
                    onChange={(e) => { onDeveloperPersonaChange(e.target.value); }}
                    className="w-full rounded-lg border border-slate-700 bg-[#0d1320] px-3 py-2 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                  >
                    <option value="fullstack">Full-Stack Web Architect</option>
                    <option value="frontend">UI/UX &amp; Design Systems</option>
                    <option value="backend">API &amp; Security Engineer</option>
                  </select>
                </div>
                <div className="flex items-end gap-2">
                  <button
                    type="button"
                    onClick={() => { onClose(); onOpenSecrets(); }}
                    className="flex-1 rounded-lg border border-slate-700 bg-slate-800/70 hover:bg-slate-800 px-3 py-2 text-xs font-medium text-slate-200 transition-colors"
                  >
                    Manage API Keys
                  </button>
                  <button
                    type="button"
                    onClick={() => { onClose(); onOpenLogs(); }}
                    className="flex-1 rounded-lg border border-slate-700 bg-slate-800/70 hover:bg-slate-800 px-3 py-2 text-xs font-medium text-slate-200 transition-colors"
                  >
                    System Logs
                  </button>
                </div>
              </div>

              <div>
                <label htmlFor="settings-custom-instruction" className="block text-[11px] font-medium text-slate-400 mb-1">
                  Custom System Instructions (optional)
                </label>
                <textarea
                  id="settings-custom-instruction"
                  rows={2}
                  value={customInstruction}
                  onChange={(e) => { onCustomInstructionChange(e.target.value); }}
                  placeholder="Optional design rules, language preference, or coding standards..."
                  className="w-full rounded-lg border border-slate-700 bg-[#0d1320] px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none resize-none"
                />
              </div>
            </div>
          </div>
        )}

        {tab === 'usage' && (
          <div className="space-y-4">
            <div className="grid grid-cols-3 gap-3">
              <div className="rounded-xl border border-slate-800 bg-[#090d16] p-3.5">
                <div className="text-[11px] text-slate-400">Prompt Tokens</div>
                <div className="text-lg font-semibold font-mono tabular-nums text-slate-100 mt-1">
                  {(agentUsage?.promptTokens ?? 0).toLocaleString()}
                </div>
              </div>
              <div className="rounded-xl border border-slate-800 bg-[#090d16] p-3.5">
                <div className="text-[11px] text-slate-400">Completion Tokens</div>
                <div className="text-lg font-semibold font-mono tabular-nums text-slate-100 mt-1">
                  {(agentUsage?.completionTokens ?? 0).toLocaleString()}
                </div>
              </div>
              <div className="rounded-xl border border-slate-800 bg-[#090d16] p-3.5">
                <div className="text-[11px] text-slate-400">Total Tokens</div>
                <div className="text-lg font-semibold font-mono tabular-nums text-indigo-400 mt-1">
                  {(agentUsage?.totalTokens ?? 0).toLocaleString()}
                </div>
              </div>
            </div>

            <div className="rounded-xl border border-slate-800 bg-[#090d16] overflow-hidden">
              <div className="px-4 py-2.5 border-b border-slate-800 text-xs font-semibold text-slate-300">
                Per-Agent Breakdown
              </div>
              {agentUsage?.byAgent && Object.keys(agentUsage.byAgent).length > 0 ? (
                <div className="divide-y divide-slate-800/80">
                  {Object.entries(agentUsage.byAgent).map(([agent, stats]) => (
                    <div key={agent} className="flex items-center justify-between px-4 py-2.5 text-xs">
                      <span className="font-mono text-slate-200 capitalize">{agent}</span>
                      <span className="font-mono tabular-nums text-slate-400">
                        in {(stats.promptTokens ?? 0).toLocaleString()} / out {(stats.completionTokens ?? 0).toLocaleString()}
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-slate-500 text-center py-6">
                  No token usage recorded for this browser yet.
                </p>
              )}
            </div>
          </div>
        )}

        {tab === 'pairings' && (
          <div className="space-y-4">
            <div className="flex items-center justify-between rounded-xl border border-slate-800 bg-[#090d16] px-4 py-3 text-xs">
              <div className="flex items-center gap-2.5 min-w-0">
                <Shield className={`w-4 h-4 shrink-0 ${isOwner ? 'text-emerald-400' : 'text-amber-400'}`} />
                <div className="min-w-0">
                  <div className="font-medium text-slate-100 truncate">
                    {isOwner ? 'Owner Browser Access Active' : 'Paired — not an owner yet'}
                  </div>
                  <div className="text-[11px] text-slate-400 font-mono truncate">
                    {ownPairingId ? `ID: ${ownPairingId.slice(0, 8)}…` : 'No pairing ID'}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => { onClose(); void unpairServerToken(); }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 hover:bg-rose-500/20 px-3 py-1.5 text-xs font-medium text-rose-300 transition-colors shrink-0"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>Unpair</span>
              </button>
            </div>

            {pairingsError && (
              <div className="flex items-center gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{pairingsError}</span>
              </div>
            )}

            <div className="rounded-xl border border-slate-800 bg-[#090d16] overflow-hidden">
              <div className="px-4 py-2.5 border-b border-slate-800 flex items-center justify-between">
                <h3 className="text-xs font-semibold text-slate-200">Paired browsers</h3>
                {!isOwner && (
                  <span className="text-[11px] text-slate-400">
                    Only an owner browser can manage pairings
                  </span>
                )}
              </div>
              {isOwner ? (
                pairings.length === 0 ? (
                  <p className="text-xs text-slate-500 text-center py-6">No pairings recorded.</p>
                ) : (
                  <div className="divide-y divide-slate-800/80">
                    {pairings.map((p) => (
                      <div key={p.id} className="flex items-center justify-between gap-3 px-4 py-2.5 text-xs">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="font-mono text-slate-200">{p.id.slice(0, 8)}</span>
                            {p.id === ownPairingId && (
                              <span className="text-[11px] text-indigo-400 font-medium">This browser</span>
                            )}
                            {p.isOwner && (
                              <span className="text-[11px] text-emerald-400 font-medium">Owner</span>
                            )}
                          </div>
                          <div className="text-[11px] text-slate-500 mt-0.5">
                            last seen {relativeTime(p.lastSeenAt)}
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          {!p.isOwner && !p.revoked && (
                            <button
                              type="button"
                              onClick={() => { void handleAdopt(p.id); }}
                              className="rounded-lg border border-indigo-500/40 bg-indigo-500/10 hover:bg-indigo-500/20 px-2.5 py-1 text-[11px] font-medium text-indigo-300"
                            >
                              Adopt as owner
                            </button>
                          )}
                          {p.id !== ownPairingId && !p.revoked && (
                            <button
                              type="button"
                              onClick={() => { void handleRevoke(p.id); }}
                              className="rounded-lg border border-rose-500/30 bg-rose-500/10 hover:bg-rose-500/20 px-2.5 py-1 text-[11px] font-medium text-rose-300"
                            >
                              Revoke
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )
              ) : (
                <p className="text-xs text-slate-500 px-4 py-4">
                  This browser needs adopting from your owner browser to manage keys, models, and pairings.
                </p>
              )}
            </div>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
};
