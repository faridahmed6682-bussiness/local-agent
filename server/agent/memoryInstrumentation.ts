// Memory instrumentation (BVF plan §5 step 5, 2026-12-06).
//
// The 2026-12-06 Swapnopur turn died twice mid-stream and the follow-up
// POST got a Render proxy 502 — with no memory evidence either way, so
// the OOM hypothesis for that window is unproven (see the plan). These
// helpers make the NEXT occurrence diagnosable from the log alone:
// turn start/finish RSS+heap, per parallel-coder spawn, and a periodic
// 60 s sample, plus memory snapshots on SIGTERM / crash logging in
// server.ts. Deliberately dependency-free so tests can import this
// module without pulling in the orchestrator or the HTTP server.
//
// Log format is stable on purpose — `[memory] <tag> rss=.. heapUsed=..
// heapTotal=.. external=..` — so log greps and the test below can match
// it. Keep the tag first so `grep '[memory] turn .* started'` works.

/** One-line RSS/heap snapshot, e.g. `rss=210 MB heapUsed=88 MB heapTotal=120 MB external=12 MB`. */
export function formatMemoryUsage(): string {
  const m = process.memoryUsage();
  const mb = (n: number): string => `${String(Math.round(n / 1048576))} MB`;
  return `rss=${mb(m.rss)} heapUsed=${mb(m.heapUsed)} heapTotal=${mb(m.heapTotal)} external=${mb(m.external)}`;
}

/** Full log line for a tag, e.g. `[memory] turn <id> started … rss=…`. */
export function memoryUsageLine(tag: string): string {
  return `[memory] ${tag} ${formatMemoryUsage()}`;
}

/** Emit one `[memory]` log line. Never throws — instrumentation must not
 * break the turn it observes. */
export function logMemoryUsage(tag: string): void {
  try {
    console.log(memoryUsageLine(tag));
  } catch {
    // ignore — logging must never fail a turn
  }
}

/** Turn start/finish lines, so a turn's memory delta is visible in the
 * log: `[memory] turn <turnId> started session=<…> mode=<…> …` /
 * `[memory] turn <turnId> finished status=<…> session=<…> …`. */
export function logTurnMemory(
  phase: 'started' | 'finished',
  turnId: string,
  sessionId: string,
  extra?: string,
): void {
  const suffix = extra ? ` ${extra}` : '';
  logMemoryUsage(`turn ${turnId} ${phase} session=${sessionId}${suffix}`);
}

/** Periodic sampler interval (plan §5 step 5): one `[memory] periodic`
 * sample every 60 s. */
export const MEMORY_SAMPLER_INTERVAL_MS = 60_000;

/** Start the periodic memory sampler. The timer is unref'd so it never
 * keeps the process alive on its own. Returns a stop function; callers
 * that never stop it (server.ts startup) keep sampling for the life of
 * the process, which is the point. */
export function startMemorySampler(intervalMs: number = MEMORY_SAMPLER_INTERVAL_MS): () => void {
  const timer = setInterval(() => {
    logMemoryUsage('periodic');
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
