import React, { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { KeyRound, Plus, Trash2, CheckCircle2, AlertCircle, X, FlaskConical } from 'lucide-react';
import { apiFetch } from '../lib/serverAuth.ts';
import { useModalKeyboard } from '../lib/useModalKeyboard.ts';
import { isRecord, type RouterKeyInfo } from '../lib/types.ts';

interface SecretsModalProps {
  open: boolean;
  onClose: () => void;
  fallbackFocusSelector?: string | string[];
}

interface PoolCounts {
  envGeminiKeyCount: number;
  envGeminiKeysLive: number;
  envGroqKeyCount: number;
  envOpenRouterKeyCount: number;
}

export const SecretsModal: React.FC<SecretsModalProps> = ({
  open,
  onClose,
  fallbackFocusSelector,
}) => {
  const [keys, setKeys] = useState<RouterKeyInfo[]>([]);
  const [counts, setCounts] = useState<PoolCounts>({
    envGeminiKeyCount: 0,
    envGeminiKeysLive: 0,
    envGroqKeyCount: 0,
    envOpenRouterKeyCount: 0,
  });
  const [provider, setProvider] = useState<'gemini' | 'groq' | 'openrouter'>('gemini');
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [projectIdInput, setProjectIdInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const dialogRef = useModalKeyboard(open, onClose, { fallbackFocusSelector });

  const loadData = useCallback(async () => {
    try {
      const [keysRes, poolRes] = await Promise.all([
        apiFetch('/api/router/keys'),
        apiFetch('/api/secrets/pool-status'),
      ]);
      if (keysRes.ok) {
        const kd: unknown = await keysRes.json().catch(() => null);
        if (isRecord(kd) && Array.isArray(kd.keys)) {
          const parsed: RouterKeyInfo[] = [];
          for (const item of kd.keys) {
            if (!isRecord(item) || typeof item.id !== 'string') continue;
            const prov = item.provider === 'groq' || item.provider === 'openrouter' ? item.provider : 'gemini';
            const src = item.source === 'env' || item.source === 'secrets' ? item.source : 'user';
            parsed.push({
              id: item.id,
              provider: prov,
              name: typeof item.name === 'string' ? item.name : item.id,
              source: src,
              projectId: typeof item.projectId === 'string' ? item.projectId : null,
              cooldownUntil: typeof item.cooldownUntil === 'number' ? item.cooldownUntil : 0,
              uses: typeof item.uses === 'number' ? item.uses : 0,
              masked: typeof item.masked === 'string' ? item.masked : undefined,
            });
          }
          setKeys(parsed);
        }
      }
      if (poolRes.ok) {
        const pd: unknown = await poolRes.json().catch(() => null);
        if (isRecord(pd)) {
          setCounts({
            envGeminiKeyCount: typeof pd.envGeminiKeyCount === 'number' ? pd.envGeminiKeyCount : 0,
            envGeminiKeysLive: typeof pd.envGeminiKeysLive === 'number' ? pd.envGeminiKeysLive : 0,
            envGroqKeyCount: typeof pd.envGroqKeyCount === 'number' ? pd.envGroqKeyCount : 0,
            envOpenRouterKeyCount: typeof pd.envOpenRouterKeyCount === 'number' ? pd.envOpenRouterKeyCount : 0,
          });
        }
      }
    } catch {
      /* ignore transient fetch failure */
    }
  }, []);

  useEffect(() => {
    if (open) {
      setStatusMsg(null);
      void loadData();
    }
  }, [open, loadData]);

  const handleTestKey = async () => {
    if (!apiKeyInput.trim() || testing) return;
    setTesting(true);
    setStatusMsg(null);
    try {
      const res = await apiFetch('/api/secrets/test-key', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider, apiKey: apiKeyInput.trim() }),
      });
      const data: unknown = await res.json().catch(() => null);
      if (res.ok && isRecord(data) && data.success === true) {
        const ms = typeof data.latencyMs === 'number' ? ` (${String(data.latencyMs)} ms)` : '';
        setStatusMsg({ ok: true, text: `Key verified successfully${ms}.` });
      } else {
        const msg = isRecord(data) && typeof data.error === 'string'
          ? data.error
          : isRecord(data) && typeof data.message === 'string'
            ? data.message
            : 'Key check failed.';
        setStatusMsg({ ok: false, text: msg });
      }
    } catch (err: unknown) {
      setStatusMsg({ ok: false, text: err instanceof Error ? err.message : 'Test request failed.' });
    } finally {
      setTesting(false);
    }
  };

  const handleAddKey = async (e: React.SyntheticEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!apiKeyInput.trim() || saving) return;
    setSaving(true);
    setStatusMsg(null);
    try {
      const res = await apiFetch('/api/router/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider,
          key: apiKeyInput.trim(),
          projectId: projectIdInput.trim() || undefined,
        }),
      });
      const data: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        const msg = isRecord(data) && typeof data.error === 'string' ? data.error : 'Could not save key.';
        setStatusMsg({ ok: false, text: msg });
        return;
      }
      setApiKeyInput('');
      setProjectIdInput('');
      setStatusMsg({ ok: true, text: 'Key verified & added to active router pool.' });
      await loadData();
    } catch (err: unknown) {
      setStatusMsg({ ok: false, text: err instanceof Error ? err.message : 'Failed to save key.' });
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteKey = async (id: string) => {
    setStatusMsg(null);
    try {
      const res = await apiFetch(`/api/router/keys/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (!res.ok) {
        const data: unknown = await res.json().catch(() => null);
        setStatusMsg({
          ok: false,
          text: isRecord(data) && typeof data.error === 'string' ? data.error : 'Could not delete key.',
        });
        return;
      }
      await loadData();
    } catch (err: unknown) {
      setStatusMsg({ ok: false, text: err instanceof Error ? err.message : 'Delete failed.' });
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
        aria-labelledby="secrets-modal-title"
        tabIndex={-1}
        onClick={(e) => { e.stopPropagation(); }}
        className="w-full max-w-xl my-auto max-h-[90vh] overflow-y-auto rounded-2xl border border-slate-800 bg-[#0d1320] p-5 sm:p-6 shadow-2xl space-y-5"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-400 shrink-0">
              <KeyRound className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2 id="secrets-modal-title" className="text-base font-semibold text-slate-100 truncate">
                API Keys &amp; Router Pool
              </h2>
              <p className="text-xs text-slate-400">
                Env keys: Gemini {counts.envGeminiKeysLive}/{counts.envGeminiKeyCount}, Groq {counts.envGroqKeyCount}, OpenRouter {counts.envOpenRouterKeyCount}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close API keys"
            data-modal-autofocus
            className="p-2 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={(e) => { void handleAddKey(e); }} className="rounded-xl border border-slate-800 bg-[#090d16] p-4 space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="key-provider" className="block text-[11px] font-medium text-slate-400 mb-1">
                Provider
              </label>
              <select
                id="key-provider"
                value={provider}
                onChange={(e) => {
                  const v = e.target.value;
                  if (v === 'gemini' || v === 'groq' || v === 'openrouter') setProvider(v);
                }}
                className="w-full rounded-lg border border-slate-700 bg-[#0d1320] px-3 py-2 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
              >
                <option value="gemini">Google Gemini (Antigravity + Flash)</option>
                <option value="groq">Groq (Fast Whisper + Llama)</option>
                <option value="openrouter">OpenRouter (Free Escalation)</option>
              </select>
            </div>
            <div>
              <label htmlFor="key-project-label" className="block text-[11px] font-medium text-slate-400 mb-1">
                Project Label (optional)
              </label>
              <input
                id="key-project-label"
                type="text"
                value={projectIdInput}
                onChange={(e) => { setProjectIdInput(e.target.value); }}
                placeholder="e.g. gcp-project-1"
                className="w-full rounded-lg border border-slate-700 bg-[#0d1320] px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
              />
            </div>
          </div>

          <div>
            <label htmlFor="key-secret-value" className="block text-[11px] font-medium text-slate-400 mb-1">
              API Key
            </label>
            <input
              id="key-secret-value"
              type="password"
              value={apiKeyInput}
              onChange={(e) => { setApiKeyInput(e.target.value); }}
              placeholder="Paste AIza..., gsk_..., or sk-or-..."
              className="w-full rounded-lg border border-slate-700 bg-[#0d1320] px-3 py-2 text-xs font-mono text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          {statusMsg && (
            <div
              className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-xs ${
                statusMsg.ok
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                  : 'border-rose-500/30 bg-rose-500/10 text-rose-300'
              }`}
            >
              {statusMsg.ok ? (
                <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
              ) : (
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              )}
              <span>{statusMsg.text}</span>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            <button
              type="button"
              disabled={!apiKeyInput.trim() || testing}
              onClick={() => { void handleTestKey(); }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/70 hover:bg-slate-800 disabled:opacity-50 px-3 py-2 text-xs font-medium text-slate-200 transition-colors"
            >
              <FlaskConical className="w-3.5 h-3.5" />
              <span>{testing ? 'Testing...' : 'Test Key'}</span>
            </button>
            <button
              type="submit"
              disabled={!apiKeyInput.trim() || saving}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 px-3.5 py-2 text-xs font-medium text-white transition-colors"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{saving ? 'Verifying & Saving...' : 'Verify & Add Key'}</span>
            </button>
          </div>
        </form>

        <div className="space-y-2">
          <h3 className="text-xs font-semibold text-slate-300 uppercase tracking-wider">
            Active Pool ({keys.length})
          </h3>
          {keys.length === 0 ? (
            <p className="text-xs text-slate-500 py-4 text-center border border-dashed border-slate-800 rounded-xl">
              No keys configured yet. Add a Gemini key above to run builds.
            </p>
          ) : (
            <div className="divide-y divide-slate-800/80 rounded-xl border border-slate-800 bg-[#090d16] overflow-hidden">
              {keys.map((k) => {
                const cooling = typeof k.cooldownUntil === 'number' && k.cooldownUntil > Date.now();
                return (
                  <div key={k.id} className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-medium text-slate-100 truncate">{k.name}</span>
                        <span className="text-[11px] font-mono uppercase text-slate-400">
                          {k.provider}
                        </span>
                        {k.projectId && (
                          <span className="text-[11px] font-mono text-indigo-300 truncate">
                            {k.projectId}
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-slate-500 font-mono tabular-nums mt-0.5">
                        {k.source === 'env' ? 'Environment key' : 'Saved key'} • Uses: {String(k.uses ?? 0)} •{' '}
                        <span className={cooling ? 'text-amber-400' : 'text-emerald-400'}>
                          {cooling ? 'Cooldown' : 'Ready'}
                        </span>
                      </div>
                    </div>
                    {k.source !== 'env' && (
                      <button
                        type="button"
                        onClick={() => { void handleDeleteKey(k.id); }}
                        aria-label={`Remove key ${k.name}`}
                        className="p-1.5 rounded-lg text-slate-400 hover:text-rose-300 hover:bg-slate-800 transition-colors shrink-0"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
};
