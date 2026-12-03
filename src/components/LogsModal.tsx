import React, { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { RefreshCw, Trash2, X, Terminal } from 'lucide-react';
import { apiFetch } from '../lib/serverAuth.ts';
import { useModalKeyboard } from '../lib/useModalKeyboard.ts';
import { isRecord, type SystemLogItem } from '../lib/types.ts';

interface LogsModalProps {
  open: boolean;
  onClose: () => void;
  fallbackFocusSelector?: string | string[];
}

export const LogsModal: React.FC<LogsModalProps> = ({
  open,
  onClose,
  fallbackFocusSelector,
}) => {
  const [logs, setLogs] = useState<SystemLogItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const dialogRef = useModalKeyboard(open, onClose, { fallbackFocusSelector });

  const loadLogs = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch('/api/system-logs');
      const data: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        const msg = isRecord(data) && typeof data.error === 'string' ? data.error : 'Failed to load logs.';
        setError(msg);
        return;
      }
      if (isRecord(data) && Array.isArray(data.logs)) {
        const items: SystemLogItem[] = [];
        for (const item of data.logs) {
          if (!isRecord(item) || typeof item.message !== 'string') continue;
          const lvl = item.level === 'warn' || item.level === 'error' ? item.level : 'info';
          items.push({
            id: typeof item.id === 'string' ? item.id : String(Math.random()),
            timestamp: typeof item.timestamp === 'number' ? item.timestamp : Date.now(),
            level: lvl,
            category: typeof item.category === 'string' ? item.category : 'system',
            provider: typeof item.provider === 'string' ? item.provider : undefined,
            model: typeof item.model === 'string' ? item.model : undefined,
            message: item.message,
          });
        }
        setLogs(items.slice().reverse());
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to load logs.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) {
      void loadLogs();
    }
  }, [open, loadLogs]);

  const handleClear = async () => {
    setError(null);
    try {
      const res = await apiFetch('/api/system-logs', { method: 'DELETE' });
      if (!res.ok) {
        const data: unknown = await res.json().catch(() => null);
        setError(isRecord(data) && typeof data.error === 'string' ? data.error : 'Failed to clear logs.');
        return;
      }
      setLogs([]);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to clear logs.');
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
        aria-labelledby="logs-modal-title"
        tabIndex={-1}
        onClick={(e) => { e.stopPropagation(); }}
        className="w-full max-w-2xl my-auto max-h-[90vh] flex flex-col rounded-2xl border border-slate-800 bg-[#0d1320] shadow-2xl overflow-hidden"
      >
        <div className="flex items-center justify-between gap-2 px-5 py-3.5 border-b border-slate-800 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <Terminal className="w-4 h-4 text-indigo-400 shrink-0" />
            <h2 id="logs-modal-title" className="text-sm font-semibold text-slate-100 truncate">
              System Diagnostics
            </h2>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => { void loadLogs(); }}
              title="Refresh logs"
              aria-label="Refresh logs"
              className="p-2 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={() => { void handleClear(); }}
              title="Clear all logs"
              aria-label="Clear all logs"
              className="p-2 rounded-lg text-slate-400 hover:text-rose-300 hover:bg-slate-800 transition-colors"
            >
              <Trash2 className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close logs"
              data-modal-autofocus
              className="p-2 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-2 min-h-[240px]">
          {error && (
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
              {error}
            </div>
          )}
          {!error && logs.length === 0 && (
            <p className="text-xs text-slate-500 text-center py-10">
              {loading ? 'Loading logs...' : 'No diagnostic log entries recorded yet.'}
            </p>
          )}
          {logs.map((entry) => {
            const levelCls =
              entry.level === 'error'
                ? 'border-rose-500/30 bg-rose-500/5 text-rose-300'
                : entry.level === 'warn'
                  ? 'border-amber-500/30 bg-amber-500/5 text-amber-200'
                  : 'border-slate-800 bg-[#090d16] text-slate-300';
            return (
              <div key={entry.id} className={`rounded-xl border px-3 py-2 text-xs ${levelCls}`}>
                <div className="flex items-center justify-between gap-2 text-[11px] text-slate-500 mb-1 font-mono tabular-nums">
                  <span className="uppercase">{entry.category}{entry.provider ? ` • ${entry.provider}` : ''}</span>
                  <span>{new Date(entry.timestamp).toLocaleTimeString()}</span>
                </div>
                <div className="break-words leading-relaxed">{entry.message}</div>
              </div>
            );
          })}
        </div>
      </div>
    </div>,
    document.body,
  );
};
