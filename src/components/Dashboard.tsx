// ONE UNIFIED DASHBOARD — Build/Chat is the main view; this panel is the
// rest: Keys (add/remove Gemini/Groq/OpenRouter provider keys, per-key
// live/limited status) + Usage (requests/tokens per model, cost $0) + Chain
// status (which model/key is serving, failover state) + Projects (reopen,
// continue, edit, redeploy) + Jobs (background jobs).
// The FreeLLMAPI standalone dashboard is not needed day-to-day.
import React, { useState, useEffect, useCallback } from 'react';
import { X, Key, BarChart3, Link2, FolderOpen, Clock, Plus, Trash2, Play, ExternalLink, Loader2, Copy } from 'lucide-react';
import { DeployButton } from './DeployButton';

type Tab = 'keys' | 'usage' | 'chain' | 'projects' | 'jobs';

interface DashboardProps {
  open: boolean;
  onClose: () => void;
  onSelectProject: (sessionId: string) => void;
  /** Current chat session — jobs queued from here are bound to it, so the
      chat's job poll (and Stop button) sees them. Without this the server
      invents a fresh session id and the job is invisible to the chat. */
  currentSessionId?: string | null;
}

export const Dashboard: React.FC<DashboardProps> = ({ open, onClose, onSelectProject, currentSessionId }) => {
  const [tab, setTab] = useState<Tab>('keys');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [keys, setKeys] = useState<any[]>([]);
  const [newProvider, setNewProvider] = useState('gemini');
  const [newKey, setNewKey] = useState('');
  const [usage, setUsage] = useState<any>(null);
  const [agentUsage, setAgentUsage] = useState<any>(null);
  const [chainTask, setChainTask] = useState('coding');
  const [chain, setChain] = useState<any>(null);
  const [projects, setProjects] = useState<any[]>([]);
  const [jobs, setJobs] = useState<any[]>([]);
  const [jobPrompt, setJobPrompt] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      if (tab === 'keys') {
        const r = await fetch('/api/router/keys');
        const d = await r.json();
        setKeys(d.keys || []);
      } else if (tab === 'usage') {
        const r = await fetch('/api/router/usage');
        setUsage(await r.json());
        // Per-agent usage (main-loop turns) — a failure here must not hide
        // the router usage above, so it has its own try/catch.
        try {
          const ar = await fetch('/api/agent-usage');
          setAgentUsage(await ar.json());
        } catch { setAgentUsage(null); }
      } else if (tab === 'chain') {
        const r = await fetch(`/api/models/chain?task=${chainTask}`);
        setChain(await r.json());
      } else if (tab === 'projects') {
        const r = await fetch('/api/projects');
        const d = await r.json();
        setProjects(d.projects || []);
      } else if (tab === 'jobs') {
        const r = await fetch('/api/jobs');
        const d = await r.json();
        setJobs(d.jobs || []);
      }
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, [tab, chainTask]);

  useEffect(() => { if (open) load(); }, [open, load]);
  useEffect(() => {
    if (!open || tab !== 'jobs') return;
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [open, tab, load]);

  const addKey = async () => {
    if (!newKey.trim()) return;
    setLoading(true);
    try {
      const res = await fetch('/api/router/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: newProvider, key: newKey.trim() }),
      });
      const d = await res.json();
      if (!res.ok) throw new Error(d.error || 'Failed to add key');
      setNewKey('');
      load();
    } catch (e: any) { setError(e.message); } finally { setLoading(false); }
  };

  const removeKey = async (id: string) => {
    await fetch(`/api/router/keys/${id}`, { method: 'DELETE' });
    load();
  };

  // ---- Bulk key entry: paste many keys at once, one per line -------------
  // Provider is auto-detected from the key prefix; unrecognized lines are
  // reported and never sent. Key VALUES are never shown back — results show
  // only provider + a 4-char hint.
  const [bulkText, setBulkText] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  type BulkResult = { provider: string; hint: string; status: 'added' | 'exists' | 'failed' | 'unrecognized'; message?: string };
  const [bulkResults, setBulkResults] = useState<BulkResult[]>([]);

  const detectProvider = (line: string): 'gemini' | 'groq' | 'openrouter' | null => {
    if (line.startsWith('AIza') || line.startsWith('AQ.')) return 'gemini';
    if (line.startsWith('gsk_')) return 'groq';
    if (line.startsWith('sk-or-v1-')) return 'openrouter';
    return null;
  };

  const addBulkKeys = async () => {
    const lines = bulkText.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!lines.length) return;
    setBulkBusy(true);
    setBulkResults([]);
    const results: BulkResult[] = [];
    for (const line of lines) {
      const provider = detectProvider(line);
      const hint = `${line.slice(0, 4)}…`;
      if (!provider) {
        results.push({ provider: 'অচেনা', hint, status: 'unrecognized', message: 'প্রোভাইডার চেনা যায়নি — AIza / AQ. / gsk_ / sk-or-v1- দিয়ে শুরু হতে হবে।' });
        continue;
      }
      try {
        const res = await fetch('/api/router/keys', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ provider, key: line }),
        });
        const d = await res.json();
        if (!res.ok) {
          const msg = d.error || 'Failed to add key';
          results.push({ provider, hint, status: msg.includes('already in the pool') ? 'exists' : 'failed', message: msg });
        } else {
          results.push({ provider, hint, status: 'added' });
        }
      } catch (e: any) {
        results.push({ provider, hint, status: 'failed', message: e.message });
      }
    }
    setBulkResults(results);
    setBulkText('');
    setBulkBusy(false);
    load();
  };

  const createJob = async () => {
    if (!jobPrompt.trim()) return;
    await fetch('/api/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: jobPrompt.trim(),
        ...(currentSessionId ? { sessionId: currentSessionId } : {}),
      }),
    });
    setJobPrompt('');
    load();
  };

  const cancelJob = async (id: string) => {
    await fetch(`/api/jobs/${id}/cancel`, { method: 'POST' });
    load();
  };

  // Clone / remix a project (Step 14): server copies projects/<id>/ + the
  // stored chat; the copy appears in this list on reload.
  const [cloningId, setCloningId] = useState<string | null>(null);
  const cloneProject = async (sessionId: string) => {
    setCloningId(sessionId);
    setError(null);
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(sessionId)}/clone`, { method: 'POST' });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || 'Clone failed');
      await load();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setCloningId(null);
    }
  };

  // ---- Per-agent usage helpers (Usage tab) -------------------------------
  // Aggregate one turn's steps per agent: in/out tokens, models used,
  // request count, and whether any step was estimated (provider gave no
  // usage). Used for both the totals and the per-turn rows.
  type AgentRow = { in: number; out: number; models: Set<string>; estimated: boolean; requests: number };
  const agentRowsForTurn = (turn: any): Array<[string, AgentRow]> => {
    const map = new Map<string, AgentRow>();
    for (const s of turn.steps || []) {
      const a = map.get(s.agent) || { in: 0, out: 0, models: new Set<string>(), estimated: false, requests: 0 };
      a.in += s.promptTokens || 0;
      a.out += s.completionTokens || 0;
      if (s.model) a.models.add(s.model);
      if (s.estimated) a.estimated = true;
      a.requests += s.requests || 1;
      map.set(s.agent, a);
    }
    return [...map.entries()].sort((a, b) => (b[1].in + b[1].out) - (a[1].in + a[1].out));
  };
  const agentTotals = (turns: any[]): Array<[string, AgentRow]> => {
    const map = new Map<string, AgentRow>();
    for (const t of turns || []) {
      for (const [agent, row] of agentRowsForTurn(t)) {
        const a = map.get(agent) || { in: 0, out: 0, models: new Set<string>(), estimated: false, requests: 0 };
        a.in += row.in; a.out += row.out; a.requests += row.requests;
        row.models.forEach((m) => a.models.add(m));
        if (row.estimated) a.estimated = true;
        map.set(agent, a);
      }
    }
    return [...map.entries()].sort((a, b) => (b[1].in + b[1].out) - (a[1].in + a[1].out));
  };

  if (!open) return null;

  const tabs: Array<{ id: Tab; label: string; icon: React.ReactNode }> = [
    { id: 'keys', label: 'Keys', icon: <Key className="w-3.5 h-3.5" /> },
    { id: 'usage', label: 'Usage', icon: <BarChart3 className="w-3.5 h-3.5" /> },
    { id: 'chain', label: 'Chain', icon: <Link2 className="w-3.5 h-3.5" /> },
    { id: 'projects', label: 'Projects', icon: <FolderOpen className="w-3.5 h-3.5" /> },
    { id: 'jobs', label: 'Jobs', icon: <Clock className="w-3.5 h-3.5" /> },
  ];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" onClick={onClose}>
      <div className="bg-slate-900 border border-slate-700 rounded-2xl w-full max-w-2xl max-h-[85vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-800">
          <h3 className="text-white font-bold">Dashboard</h3>
          <button onClick={onClose} className="text-slate-400 hover:text-white"><X className="w-5 h-5" /></button>
        </div>
        <div className="flex gap-1 px-5 pt-3 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {tabs.map((t) => (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold flex-shrink-0 whitespace-nowrap ${tab === t.id ? 'bg-indigo-600 text-white' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'}`}
            >
              {t.icon} {t.label}
            </button>
          ))}
        </div>
        <div className="flex-1 overflow-y-auto p-5">
          {error && <p className="text-xs text-rose-400 mb-3">{error}</p>}
          {loading && <p className="text-xs text-slate-400 flex items-center gap-2"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading…</p>}

          {tab === 'keys' && (
            <div>
              <p className="text-xs text-slate-400 mb-3 leading-relaxed">
                Provider keys for the embedded router. Key values are never shown. Env keys (GEMINI_API_KEYS / GROQ_API_KEYS / OPENROUTER_API_KEYS) are read-only here — unset the env var to remove one. Limits are observed (429s), never assumed.
              </p>
              <div className="space-y-2 mb-4">
                {keys.length === 0 && <p className="text-xs text-slate-500">No provider keys yet — add one below or set the env vars.</p>}
                {keys.map((k) => (
                  <div key={k.id} className="flex items-center justify-between bg-slate-800 border border-slate-700 rounded-xl px-3 py-2">
                    <div className="flex items-center gap-2 text-xs">
                      <span className={`w-2 h-2 rounded-full ${k.status === 'live' ? 'bg-emerald-400' : k.status === 'limited' ? 'bg-rose-400' : 'bg-amber-400'}`} />
                      <span className="text-white font-medium">{k.name}</span>
                      <span className="text-slate-400">· {k.provider} · {k.source}</span>
                      <span className="text-slate-400">{k.status === 'live' ? 'live' : k.limitLabel || k.status}{k.retryInSec ? ` (${k.retryInSec}s)` : ''}</span>
                      <span className="text-slate-500">· {k.uses} uses</span>
                    </div>
                    {k.source === 'dashboard' && (
                      <button onClick={() => removeKey(k.id)} className="p-1 text-slate-400 hover:text-rose-400" title="Remove key">
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
              <div className="flex gap-2">
                <select value={newProvider} onChange={(e) => setNewProvider(e.target.value)} className="bg-slate-800 border border-slate-700 rounded-xl px-2 py-2 text-xs text-white">
                  <option value="gemini">Gemini</option>
                  <option value="groq">Groq</option>
                  <option value="openrouter">OpenRouter</option>
                </select>
                <input
                  type="password"
                  value={newKey}
                  onChange={(e) => setNewKey(e.target.value)}
                  placeholder="Paste a provider API key…"
                  className="flex-1 bg-slate-800 border border-slate-700 rounded-xl px-3 py-2 text-xs text-white placeholder:text-slate-500 focus:outline-none"
                />
                <button onClick={addKey} disabled={!newKey.trim()} className="px-3 py-2 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-xl text-xs font-semibold flex items-center gap-1">
                  <Plus className="w-3.5 h-3.5" /> Add
                </button>
              </div>

              {/* Bulk entry — paste all keys at once, one per line */}
              <div className="mt-5 border-t border-slate-800 pt-4">
                <p className="text-xs font-semibold text-white mb-1">একসাথে অনেক key বসান (বাল্ক)</p>
                <p className="text-[11px] text-slate-500 mb-2 leading-relaxed">
                  সব key একসাথে পেস্ট করুন — এক লাইনে একটা key। Gemini (AIza… / AQ.…), Groq (gsk_…) ও OpenRouter (sk-or-v1-…) নিজে থেকেই চেনা হবে। Key-র মান কোথাও দেখানো হয় না।
                </p>
                <textarea
                  value={bulkText}
                  onChange={(e) => setBulkText(e.target.value)}
                  placeholder={'AIza… / AQ.…\ngsk_…\nsk-or-v1-…'}
                  rows={4}
                  className="w-full bg-slate-800 border border-slate-700 rounded-xl px-3 py-2 text-xs text-white placeholder:text-slate-500 focus:outline-none font-mono resize-y"
                />
                <div className="flex items-center gap-2 mt-2">
                  <button onClick={addBulkKeys} disabled={!bulkText.trim() || bulkBusy} className="px-3 py-2 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-xl text-xs font-semibold flex items-center gap-1">
                    {bulkBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />} সবগুলো যোগ করুন
                  </button>
                  {bulkResults.length > 0 && (
                    <span className="text-[11px] text-slate-400">
                      {bulkResults.filter((r) => r.status === 'added').length}টি যুক্ত হয়েছে · {bulkResults.filter((r) => r.status === 'exists').length}টি আগে থেকেই ছিল
                    </span>
                  )}
                </div>
                {bulkResults.length > 0 && (
                  <div className="space-y-1.5 mt-3">
                    {bulkResults.map((r, i) => (
                      <div key={i} className="flex items-center gap-2 bg-slate-800 border border-slate-700 rounded-xl px-3 py-2 text-xs">
                        <span className={`w-2 h-2 rounded-full shrink-0 ${r.status === 'added' ? 'bg-emerald-400' : r.status === 'exists' ? 'bg-amber-400' : 'bg-rose-400'}`} />
                        <span className="text-white font-medium">{r.provider}</span>
                        <span className="text-slate-500 font-mono">{r.hint}</span>
                        <span className={r.status === 'added' ? 'text-emerald-300' : r.status === 'exists' ? 'text-amber-300' : 'text-rose-300'}>
                          {r.status === 'added' ? 'যুক্ত হয়েছে' : r.status === 'exists' ? 'আগে থেকেই আছে' : r.status === 'unrecognized' ? 'চেনা যায়নি' : 'ব্যর্থ'}
                        </span>
                        {r.message && <span className="text-slate-400 truncate">{r.message}</span>}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === 'usage' && usage && (
            <div>
              <div className="flex gap-4 text-xs text-slate-300 mb-3">
                <span>Requests: <b className="text-white">{usage.totalRequests}</b></span>
                <span>Total tokens: <b className="text-white">{usage.totalTokens.toLocaleString()}</b></span>
                <span>Cost: <b className="text-emerald-400">$0.00</b> (free tiers only)</span>
              </div>
              {usage.byModel.length === 0 && <p className="text-xs text-slate-500">No LLM usage yet — send a message and it appears here, per model and per step.</p>}
              <div className="space-y-2">
                {usage.byModel.map((m: any) => (
                  <div key={m.model} className="bg-slate-800 border border-slate-700 rounded-xl px-3 py-2 text-xs flex justify-between">
                    <span className="text-white font-mono">{m.model}</span>
                    <span className="text-slate-400">{m.requests} req · {m.promptTokens.toLocaleString()} in / {m.completionTokens.toLocaleString()} out</span>
                  </div>
                ))}
              </div>
              <p className="text-[11px] text-slate-500 mt-3">Token counts come from the provider when reported; streaming steps report requests only. Per-turn usage (which model served each step) is shown under each chat reply.</p>

              {/* Per-agent usage (Feature 1): the main agent loop bypasses
                  the router, so its tokens never appear in the per-model
                  list above. These come from the persisted per-turn ledger
                  (data/agent-usage.json). Cost stays $0.00 — free tiers only. */}
              {agentUsage && (
                <div className="mt-5 border-t border-slate-800 pt-4">
                  <p className="text-xs font-semibold text-white mb-1">Per-agent tokens</p>
                  <p className="text-[11px] text-slate-500 mb-2 leading-relaxed">
                    Main-loop turns the router store never sees — planner, coder, reviewer, parallel coders, vision. “~est” means the provider did not report usage, so the number is a character-count estimate. Tester makes no model calls, so it is always 0.
                  </p>
                  <div className="space-y-1.5 mb-4">
                    {agentTotals(agentUsage.turns || []).map(([agent, a]) => (
                      <div key={agent} className="bg-slate-800 border border-slate-700 rounded-xl px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
                        <span className="text-white font-medium">{agent}{a.estimated ? ' ~est' : ''}</span>
                        <span className="text-slate-500 font-mono truncate max-w-[45%]">{[...a.models].join(', ') || '—'}</span>
                        <span className="text-slate-400 shrink-0">{a.requests} req · {(a.in + a.out).toLocaleString()} tok ({a.in.toLocaleString()} in / {a.out.toLocaleString()} out)</span>
                      </div>
                    ))}
                    <div className="bg-slate-800 border border-slate-700 rounded-xl px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
                      <span className="text-white font-medium">tester</span>
                      <span className="text-slate-500">no model calls — 0 by design</span>
                      <span className="text-slate-400 shrink-0">0 req · 0 tok</span>
                    </div>
                  </div>
                  <p className="text-xs font-semibold text-white mb-2">Per-turn history ({agentUsage.turnCount || 0} turns)</p>
                  {(agentUsage.turns || []).length === 0 && <p className="text-xs text-slate-500">No turns recorded yet — send a message and it appears here, per agent and per step.</p>}
                  <div className="space-y-2">
                    {(agentUsage.turns || []).slice(0, 20).map((t: any, i: number) => (
                      <div key={`${t.startedAt}-${i}`} className="bg-slate-800 border border-slate-700 rounded-xl px-3 py-2">
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="text-white font-medium truncate" title={t.sessionId}>{String(t.sessionId || '').slice(0, 20)}</span>
                          <span className="text-slate-400 shrink-0">{t.startedAt ? new Date(t.startedAt).toLocaleString() : '—'} · {Number(t.totalTokens || 0).toLocaleString()} tok</span>
                        </div>
                        {agentRowsForTurn(t).map(([agent, a]) => (
                          <div key={agent} className="flex items-center justify-between gap-2 text-[11px] mt-1">
                            <span className="text-slate-300 font-medium shrink-0">{agent}{a.estimated ? ' ~est' : ''}</span>
                            <span className="text-slate-500 font-mono truncate">{[...a.models].join(', ') || '—'}</span>
                            <span className="text-slate-400 shrink-0">{a.requests} req · {a.in.toLocaleString()} in / {a.out.toLocaleString()} out</span>
                          </div>
                        ))}
                        {t.directServed && <p className="text-[11px] text-slate-500 mt-1">Direct (Tier 0) — no model calls this turn.</p>}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {tab === 'chain' && chain && (
            <div>
              <div className="flex items-center gap-2 mb-3">
                <span className="text-xs text-slate-400">Task:</span>
                {['coding', 'planning', 'chat'].map((t) => (
                  <button key={t} onClick={() => setChainTask(t)} className={`px-2.5 py-1 rounded-lg text-xs font-semibold ${chainTask === t ? 'bg-indigo-600 text-white' : 'bg-slate-800 text-slate-300'}`}>{t}</button>
                ))}
                <span className="text-xs text-slate-500 ml-2">Catalog: {chain.catalog?.total || 0} live models ({(chain.catalog?.sources || []).join(', ')})</span>
              </div>
              <div className="space-y-2">
                {(chain.chain || []).map((e: any, i: number) => (
                  <div key={e.model} className="bg-slate-800 border border-slate-700 rounded-xl px-3 py-2 text-xs flex justify-between items-center">
                    <span className="text-white font-mono">#{i + 1} {e.model}</span>
                    <span className="text-slate-400">{e.provider} · tier {e.tier} · {e.healthy ? 'healthy' : `limited (${e.limitLabel || e.limitKind || ''})`}</span>
                  </div>
                ))}
              </div>
              <p className="text-[11px] text-slate-500 mt-3">Quality-ordered failover: on 429 / 5xx / timeout the request moves to the next entry, same task, same tier if possible. Hydrogen is first for coding, rotated across all 10 Gemini keys before any fallback.</p>
            </div>
          )}

          {tab === 'projects' && (
            <div>
              {projects.length === 0 && <p className="text-xs text-slate-500">No built projects yet — ask the agent to build a website and it appears here. Projects persist on the server and survive closing the chat.</p>}
              <div className="space-y-2">
                {projects.map((p: any) => (
                  <div key={p.sessionId} className="bg-slate-800 border border-slate-700 rounded-xl px-3 py-2.5 flex items-center justify-between gap-2">
                    <div className="text-xs min-w-0">
                      <p className="text-white font-medium truncate">{p.sessionId}</p>
                      <p className="text-slate-400">{p.files} files · updated {p.updatedAt ? new Date(p.updatedAt).toLocaleString() : '—'}</p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        onClick={() => { onSelectProject(p.sessionId); onClose(); }}
                        className="px-2.5 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-xs font-semibold flex items-center gap-1"
                      >
                        <Play className="w-3 h-3" /> Open
                      </button>
                      <button
                        onClick={() => cloneProject(p.sessionId)}
                        disabled={cloningId === p.sessionId}
                        className="px-2.5 py-1.5 bg-slate-700 hover:bg-slate-600 disabled:opacity-50 text-white rounded-lg text-xs font-semibold flex items-center gap-1"
                        title="Clone / remix this project — copies its files and chat to a new project"
                      >
                        {cloningId === p.sessionId ? <Loader2 className="w-3 h-3 animate-spin" /> : <Copy className="w-3 h-3" />} Remix
                      </button>
                      <DeployButton sessionId={p.sessionId} />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'jobs' && (
            <div>
              <div className="flex gap-2 mb-4">
                <input
                  value={jobPrompt}
                  onChange={(e) => setJobPrompt(e.target.value)}
                  placeholder='e.g. "Build me a shop website by morning"'
                  className="flex-1 bg-slate-800 border border-slate-700 rounded-xl px-3 py-2 text-xs text-white placeholder:text-slate-500 focus:outline-none"
                />
                <button onClick={createJob} disabled={!jobPrompt.trim()} className="px-3 py-2 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-xl text-xs font-semibold">Queue job</button>
              </div>
              <p className="text-[11px] text-slate-500 mb-3">Jobs run in the background; the agent works while you do other things. On Render free the service sleeps after 15 min idle, so long jobs need a keep-alive or Termux — see README.</p>
              {jobs.length === 0 && <p className="text-xs text-slate-500">No background jobs yet.</p>}
              <div className="space-y-2">
                {jobs.map((j: any) => (
                  <div key={j.id} className="bg-slate-800 border border-slate-700 rounded-xl px-3 py-2.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-white font-medium truncate">{j.prompt}</span>
                      <span className={`shrink-0 px-2 py-0.5 rounded-md ${j.status === 'done' ? 'bg-emerald-500/10 text-emerald-300' : j.status === 'failed' ? 'bg-rose-500/10 text-rose-300' : j.status === 'working' ? 'bg-sky-500/10 text-sky-300' : 'bg-slate-700 text-slate-300'}`}>{j.status}</span>
                    </div>
                    {j.summary && <p className="text-slate-400 mt-1 line-clamp-2">{j.summary}</p>}
                    {j.previewUrl && (
                      <a href={j.previewUrl} target="_blank" rel="noreferrer" className="text-sky-300 underline inline-flex items-center gap-1 mt-1">
                        Preview <ExternalLink className="w-3 h-3" />
                      </a>
                    )}
                    {j.error && <p className="text-rose-400 mt-1">{j.error}</p>}
                    {j.status === 'queued' && (
                      <button onClick={() => cancelJob(j.id)} className="text-slate-400 hover:text-rose-400 mt-1 block">Cancel</button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
