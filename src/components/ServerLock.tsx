import React, { useState } from 'react';
import { Lock, ArrowRight, AlertCircle, ShieldCheck } from 'lucide-react';
import { pairServerTokenDetailed } from '../lib/serverAuth.ts';

interface ServerLockProps {
  onUnlocked: (info: { pairingId: string | null; isOwner: boolean }) => void;
}

export const ServerLock: React.FC<ServerLockProps> = ({ onUnlocked }) => {
  const [token, setToken] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.SyntheticEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!token.trim() || loading) return;
    setLoading(true);
    setError(null);
    try {
      const res = await pairServerTokenDetailed(token);
      if (!res.ok) {
        setError(res.error || 'Invalid token.');
        return;
      }
      onUnlocked({ pairingId: res.pairingId, isOwner: res.isOwner });
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Connection failed.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[200] flex items-center justify-center p-4 bg-[#070b13]/95 backdrop-blur-md overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="server-lock-title"
    >
      <div className="w-full max-w-md my-auto rounded-2xl border border-slate-800 bg-[#0d1320] p-6 sm:p-7 shadow-2xl">
        <div className="flex items-center gap-3 mb-5">
          <div className="w-10 h-10 rounded-xl bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center text-indigo-400 shrink-0">
            <Lock className="w-5 h-5" />
          </div>
          <div>
            <h1 id="server-lock-title" className="text-lg font-semibold text-slate-100 tracking-tight">
              Nexus AI Workspace Lock
            </h1>
            <p className="text-xs text-slate-400">
              Enter the server auth token to unlock studio &amp; live preview
            </p>
          </div>
        </div>

        <form onSubmit={(e) => { void handleSubmit(e); }} className="space-y-4">
          <div>
            <label htmlFor="server-auth-token-input" className="block text-xs font-medium text-slate-300 mb-1.5">
              Server Auth Token
            </label>
            <input
              id="server-auth-token-input"
              type="password"
              value={token}
              onChange={(e) => { setToken(e.target.value); }}
              placeholder="Paste token from server startup log or env..."
              autoFocus
              autoComplete="current-password"
              className="w-full rounded-xl border border-slate-700/80 bg-[#070b13] px-3.5 py-2.5 text-sm font-mono text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          {error && (
            <div className="flex items-start gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-300">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-400" />
              <span>{error}</span>
            </div>
          )}

          <button
            type="submit"
            disabled={loading || !token.trim()}
            className="w-full flex items-center justify-center gap-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 disabled:cursor-not-allowed px-4 py-2.5 text-sm font-medium text-white transition-colors"
          >
            <ShieldCheck className="w-4 h-4" />
            <span>{loading ? 'Verifying...' : 'Pair & Unlock Studio'}</span>
            {!loading && <ArrowRight className="w-4 h-4" />}
          </button>
        </form>

        <p className="mt-4 text-[11px] leading-relaxed text-slate-500">
          Pairing sets an HttpOnly session cookie so same-origin live previews in{' '}
          <code className="font-mono text-slate-400">/projects/</code> authenticate automatically.
        </p>
      </div>
    </div>
  );
};
