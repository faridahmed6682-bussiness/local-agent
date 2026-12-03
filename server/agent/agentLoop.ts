// Agent-loop discipline, adapted from the patterns in Qwen Code's
// agent loop (QwenLM/qwen-code, Apache-2.0 — studied by reading, never
// copied: packages/core/src/core/agent-loop.ts, prompts.ts, tools/edit.ts).
//
// Qwen runs every turn as an explicit loop — model round, tool batch,
// results back — with a named stop reason for every exit, duplicate
// tool calls answered instead of re-executed, and a first-class
// loop-detected stop. The site's two loops in apiOrchestrator.ts
// (OpenAI-compatible + Gemini) previously had none of that: a model
// repeating the same calls burned all 16 rounds, and the same call
// twice in one round executed twice. This module is the small,
// dependency-free core of those patterns; the orchestrator wires it in.
//
// Deliberately NOT adopted from Qwen (see the slice report):
// - Tool-result persistence to disk for oversized outputs (Qwen's
//   finalizeToolResponses / persistedOutputFiles): the site truncates
//   tool results to ~3000 chars instead. Persisting would add a new
//   disk surface for a marginal gain.
// - Hard prior-read enforcement on edits (Qwen's checkPriorRead):
//   the tool executor is stateless per call, and a hard block would
//   break repair rounds that edit files named only in the verify
//   brief. The read-before-edit rule lives in the system prompt
//   instead (websiteDeployer.ts, loop-discipline section).
// - The event-bus loop variant (runAgentLoopOnBus): the site's loops
//   are procedural and stay that way.

/** Why an agent loop stopped — Qwen's AgentLoopStopReason, trimmed to the exits this site can produce. */
export type AgentLoopStopReason =
  | 'completed'
  | 'max_rounds'
  | 'loop_detected'
  | 'cancelled'
  | 'stopped';

/** One-line description of a stop reason, for logs and user-facing notes. */
export function describeLoopStopReason(reason: AgentLoopStopReason): string {
  switch (reason) {
    case 'completed':
      return 'the model stopped calling tools';
    case 'max_rounds':
      return 'the round budget ran out';
    case 'loop_detected':
      return 'the model repeated the same tool calls';
    case 'cancelled':
      return 'the turn was cancelled';
    case 'stopped':
      return 'the user took over';
  }
}

/** How many identical tool-call batches in a row count as a stuck loop (Qwen: LoopDetected). */
export const LOOP_DETECTION_REPEATS = 3;

/** Minimal shape of a tool call for fingerprinting — name plus arguments. */
export interface ToolCallIdentity {
  name: string;
  args: unknown;
}

/**
 * Deterministic JSON for arbitrary values: object keys sorted, so
 * `{a:1,b:2}` and `{b:2,a:1}` stringify identically. Circular values
 * cannot occur in parsed tool arguments, but are guarded anyway.
 */
export function stableStringify(value: unknown): string {
  const seen = new Set<object>();
  const walk = (v: unknown): unknown => {
    if (v === null || typeof v !== 'object') return v;
    if (seen.has(v)) return '[circular]';
    seen.add(v);
    if (Array.isArray(v)) return v.map(walk);
    const out: Record<string, unknown> = {};
    const record = v as Record<string, unknown>;
    for (const k of Object.keys(record).sort()) {
      out[k] = walk(record[k]);
    }
    return out;
  };
  const walked = walk(value);
  return walked === undefined ? 'undefined' : JSON.stringify(walked);
}

/**
 * R3 N4: the primary path key per file tool, with the alias spellings the
 * model may use for the same slot. The executor prefers the primary key
 * (view_file reads AbsolutePath before filePath; write_to_file reads
 * TargetFile before filePath; list_dir reads DirectoryPath before
 * dirPath), so canonicalising to it makes the fingerprint mean "the
 * call the executor will actually run" — view_file({AbsolutePath: X})
 * and view_file({filePath: X}) then dedupe instead of both executing.
 * Only the executor-read spellings are listed: keys the executor never
 * reads (e.g. a stray `path` on view_file) are left alone, so an
 * erroring call never fingerprints equal to a succeeding one.
 * R4 N4: a tool may have several path slots — `move` has two
 * (SourcePath/sourcePath, DestinationPath/destinationPath; the executor
 * reads the capitalised spelling first for both), so each tool maps to
 * a LIST of slots, canonicalised in order.
 */
interface ToolPathSlot {
  primary: string;
  aliases: readonly string[];
}
const TOOL_PATH_KEY: Record<string, readonly ToolPathSlot[] | undefined> = {
  view_file: [{ primary: 'AbsolutePath', aliases: ['filePath'] }],
  fileRead: [{ primary: 'AbsolutePath', aliases: ['filePath'] }],
  write_to_file: [{ primary: 'TargetFile', aliases: ['filePath'] }],
  fileWrite: [{ primary: 'TargetFile', aliases: ['filePath'] }],
  replace_file_content: [{ primary: 'TargetFile', aliases: ['filePath'] }],
  // R5 N4: fileEdit is the alias tool name for replace_file_content —
  // the executor reads TargetFile before filePath for BOTH spellings,
  // so the same edit under its two spellings fingerprinted differently
  // and executed twice. (fileRead / fileWrite were already in the
  // table; fileEdit was the one missed alias of the set.)
  fileEdit: [{ primary: 'TargetFile', aliases: ['filePath'] }],
  delete_file: [{ primary: 'TargetFile', aliases: ['filePath'] }],
  list_dir: [{ primary: 'DirectoryPath', aliases: ['dirPath'] }],
  move: [
    { primary: 'SourcePath', aliases: ['sourcePath'] },
    { primary: 'DestinationPath', aliases: ['destinationPath'] },
  ],
};

/**
 * Canonicalise one tool call's args for fingerprinting: for each of the
 * tool's path slots, promote the first present alias to the primary key
 * and drop the other spellings. A call that already uses the primary key
 * is unchanged; a call with both spellings keeps the primary value
 * (the executor's preference) and drops the ignored one. Non-record
 * args and tools outside the table pass through untouched. Exported
 * for tests.
 */
export function canonicalizeToolArgs(name: string, args: unknown): unknown {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return args;
  const specs = TOOL_PATH_KEY[name];
  if (!specs) return args;
  let record = args as Record<string, unknown>;
  let changed = false;
  for (const spec of specs) {
    const primary = record[spec.primary];
    if (typeof primary === 'string' && primary !== '') {
      // Primary present: drop any alias spellings (the executor ignores them).
      // (hasOwnProperty, not `in`: TS reads `a in Record<string, unknown>`
      // as always-true via the index signature.)
      if (!spec.aliases.some((a) => Object.prototype.hasOwnProperty.call(record, a))) continue;
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(record)) {
        if (!spec.aliases.includes(k)) out[k] = record[k];
      }
      record = out;
      changed = true;
      continue;
    }
    for (const alias of spec.aliases) {
      const v = record[alias];
      if (typeof v === 'string' && v !== '') {
        const out: Record<string, unknown> = {};
        for (const k of Object.keys(record)) {
          if (k !== alias && !spec.aliases.includes(k)) out[k] = record[k];
        }
        out[spec.primary] = v;
        record = out;
        changed = true;
        break;
      }
    }
  }
  return changed ? record : args;
}

/** Fingerprint of one tool call: name + stable args (Qwen's tool-call fingerprint, same idea). */
export function toolCallFingerprint(call: ToolCallIdentity): string {
  return `${call.name}(${stableStringify(canonicalizeToolArgs(call.name, call.args))})`;
}

/** Fingerprint of a whole round's batch, in call order. */
export function batchFingerprint(calls: readonly ToolCallIdentity[]): string {
  return calls.map(toolCallFingerprint).join('\n');
}

/** The identity of an OpenAI-shape native call (`{function:{name,arguments}}`). */
export function nativeToolCallIdentity(call: {
  function: { name: string; arguments: string };
}): ToolCallIdentity {
  let args: unknown = call.function.arguments;
  if (typeof args === 'string' && args.trim() !== '') {
    try {
      args = JSON.parse(args) as unknown;
    } catch {
      // Unparseable arguments stay a raw string — still fingerprintable,
      // and the executor's own parse will report the real error.
    }
  }
  return { name: call.function.name, args };
}

/**
 * Split one round's calls into first occurrences + duplicates (same
 * name + same arguments). Qwen answers a duplicate provider call with
 * a canned response instead of re-executing it; the orchestrator does
 * the same with the first call's real result. `first` is the original
 * call object, so callers can match it by reference.
 */
export function dedupeToolCalls<T>(
  calls: readonly T[],
  fingerprint: (call: T) => string,
): { unique: T[]; duplicates: Array<{ call: T; first: T }> } {
  const seen = new Map<string, T>();
  const unique: T[] = [];
  const duplicates: Array<{ call: T; first: T }> = [];
  for (const call of calls) {
    const fp = fingerprint(call);
    const first = seen.get(fp);
    if (first !== undefined) {
      duplicates.push({ call, first });
    } else {
      seen.set(fp, call);
      unique.push(call);
    }
  }
  return { unique, duplicates };
}

/**
 * Tracks consecutive identical tool-call batches for one turn.
 * `noteBatch` returns true the moment the same non-empty batch has
 * appeared LOOP_DETECTION_REPEATS times in a row — the loop should
 * stop with reason 'loop_detected'. Any different batch, or a round
 * with no tool calls, resets the streak (Qwen's loop detection counts
 * repeated identical calls, not merely repeated tools).
 */
export interface LoopTracker {
  noteBatch(batch: string): boolean;
  /** Tool names of the last batch noted, for the stop note. */
  lastBatchToolNames(): string[];
}

export function createLoopTracker(repeats: number = LOOP_DETECTION_REPEATS): LoopTracker {
  let lastBatch = '';
  let streak = 0;
  let lastNames: string[] = [];
  return {
    noteBatch(batch: string): boolean {
      if (batch === '') {
        lastBatch = '';
        streak = 0;
        lastNames = [];
        return false;
      }
      // Tool names are the first token of each fingerprint line
      // (`name({...})`), for the human-readable stop note.
      lastNames = batch.split('\n').map((line) => line.split('(')[0]);
      if (batch === lastBatch) {
        streak += 1;
      } else {
        lastBatch = batch;
        streak = 1;
      }
      return streak >= repeats;
    },
    lastBatchToolNames(): string[] {
      return [...lastNames];
    },
  };
}

/** User-facing note appended to the turn when a loop is detected. */
export function loopDetectedNote(toolNames: readonly string[], repeats: number = LOOP_DETECTION_REPEATS): string {
  const names = toolNames.length > 0 ? toolNames.join(', ') : 'the same tool calls';
  return `⚠️ Stopped: the model repeated the same tool calls (${names}) ${String(repeats)} rounds in a row, so the loop stopped instead of burning more rounds. The work so far is kept — please rephrase the request or tell me the next step.`;
}
