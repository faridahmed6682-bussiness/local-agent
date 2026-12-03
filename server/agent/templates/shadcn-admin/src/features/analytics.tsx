import { useMemo, useState } from 'react';
import { BarChart3 } from 'lucide-react';
import type { DashboardRecord } from '../lib/firebase';

interface AnalyticsViewProps {
  records: DashboardRecord[];
  currency: string;
}

type WindowDays = 7 | 30 | 90;

export function AnalyticsView({ records, currency }: AnalyticsViewProps) {
  const [windowDays, setWindowDays] = useState<WindowDays>(30);

  const categoryTotals = useMemo(() => {
    const cutoff = Date.now() - windowDays * 24 * 60 * 60 * 1000;
    const filtered = records.filter((r) => r.createdAtMs >= cutoff);
    const map = new Map<string, number>();
    for (const r of filtered) {
      map.set(r.category, (map.get(r.category) ?? 0) + r.amount);
    }
    const rows = Array.from(map.entries())
      .map(([category, total]) => ({ category, total }))
      .sort((a, b) => b.total - a.total);
    const maxTotal = rows.reduce((m, r) => Math.max(m, r.total), 0);
    return { rows, maxTotal, count: filtered.length };
  }, [records, windowDays]);

  return (
    <section className="space-y-5 rounded-xl border border-slate-800 bg-slate-900/70 p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <BarChart3 className="h-5 w-5 text-sky-400" />
          <div>
            <h2 className="text-base font-semibold text-white">Category Breakdown</h2>
            <p className="text-xs text-slate-400">
              Computed strictly from live records in the selected timeframe ({String(categoryTotals.count)} records).
            </p>
          </div>
        </div>
        <div className="inline-flex rounded-lg border border-slate-700 bg-slate-950 p-1">
          {([7, 30, 90] as const).map((days) => (
            <button
              key={days}
              type="button"
              onClick={() => { setWindowDays(days); }}
              className={`rounded-md px-3 py-1 text-xs font-medium transition ${
                windowDays === days ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {String(days)}d
            </button>
          ))}
        </div>
      </div>

      {categoryTotals.rows.length === 0 ? (
        <div className="rounded-lg border border-dashed border-slate-800 p-8 text-center text-sm text-slate-400">
          No records in the last {String(windowDays)} days. Analytics appear automatically as real records are added.
        </div>
      ) : (
        <div className="space-y-3">
          {categoryTotals.rows.map((row) => {
            const pct = categoryTotals.maxTotal > 0 ? Math.round((row.total / categoryTotals.maxTotal) * 100) : 0;
            return (
              <div key={row.category} className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-slate-200">{row.category}</span>
                  <span className="text-slate-400">
                    {currency} {row.total.toFixed(2)}
                  </span>
                </div>
                <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-800">
                  <div className="h-full rounded-full bg-emerald-500 transition-all" style={{ width: `${String(pct)}%` }} />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
