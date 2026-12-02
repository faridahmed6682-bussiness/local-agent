// Alibaba Open Code Review (OCR) — DELEGATION mode only. Report Part 1 #1.
//
// Repo: https://github.com/alibaba/open-code-review (Apache-2.0, Go CLI).
// This is NOT raye-deng/open-code-review (a different project, commercial
// licence) — that one is never installed or referenced anywhere here.
//
// Delegation mode: OCR controls file selection, bundling and rule matching
// (`ocr delegate preview` + `ocr delegate rule <files...>`); the site's own
// agent does the review judgement with its existing free models (Gemini /
// OpenRouter free). No separate LLM configuration or API key is needed in
// OCR, and no paid endpoint is ever pointed at. OCR is a SECOND reviewer
// alongside the existing reviewer pass — never a replacement — and it is
// not a SAST scanner, so the separate security scan (security-audit skill)
// stays in place.
//
// The CLI is a Go binary and may be absent. Every function here degrades
// gracefully: binary missing, version too old, or a failing delegate
// command all return { available: false, skippedReason } — never throw,
// never fail a build, never block delivery.
//
// Version floor: the September 2026 advisory (rule files could pull host
// files into the prompt) was fixed in 1.11.1, so any `ocr` binary older
// than 1.11.1 is refused. Install with `npm i -g @alibaba-group/open-code-review`.
//
// No token-ratio claim is made anywhere in this module, its skill, or its
// tests: the vendor's "~1/9 the tokens of Claude Code review" figure is
// unverified and must not be asserted.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFilePromise = promisify(execFile);

/** Minimum `ocr` version (Sept 2026 advisory fix). Older binaries are refused. */
export const OCR_MIN_VERSION = '1.11.1';
/** The only OCR project this integration uses (Alibaba, Apache-2.0). */
export const OCR_REPO_URL = 'https://github.com/alibaba/open-code-review';

const OCR_VERSION_TIMEOUT_MS = 10000;
const OCR_DELEGATE_TIMEOUT_MS = 60000;
const MAX_DELEGATE_FILES = 20;
const MAX_RULES_CHARS = 4000;

function errText(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  return 'Unknown error';
}

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && (err as { code?: unknown }).code === 'ENOENT';
}

function capText(text: string, n: number): string {
  const t = text.trim();
  return t.length <= n ? t : `${t.slice(0, n)}…`;
}

/** Parse the first `x.y.z` in `ocr --version` output, or null. */
export function parseOcrVersion(output: string): string | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(output);
  return m ? `${m[1]}.${m[2]}.${m[3]}` : null;
}

/** Compare two `x.y.z` versions: -1 / 0 / 1. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

export interface OcrBinary {
  available: boolean;
  bin?: string;
  version?: string;
  skippedReason?: string;
}

/**
 * Resolve the `ocr` binary: $OCR_CLI_PATH when set, else `ocr` on PATH.
 * Refuses binaries older than OCR_MIN_VERSION and binaries whose version
 * cannot be determined (the advisory fix cannot be confirmed for them).
 */
export async function resolveOcrBinary(): Promise<OcrBinary> {
  const bin = (process.env.OCR_CLI_PATH || 'ocr').trim() || 'ocr';
  let stdout: string;
  try {
    ({ stdout } = await execFilePromise(bin, ['--version'], { timeout: OCR_VERSION_TIMEOUT_MS }));
  } catch (err: unknown) {
    if (isEnoent(err)) {
      return {
        available: false,
        skippedReason: 'ocr CLI is not installed on this host (install with `npm i -g @alibaba-group/open-code-review` to enable delegation review). The normal reviewer pass runs instead.',
      };
    }
    return { available: false, skippedReason: `ocr version check failed: ${capText(errText(err), 200)}` };
  }
  const version = parseOcrVersion(stdout);
  if (!version) {
    return { available: false, skippedReason: `Could not determine the ocr version from "${capText(stdout, 120)}" — refusing to run it without confirming >= ${OCR_MIN_VERSION}.` };
  }
  if (compareVersions(version, OCR_MIN_VERSION) < 0) {
    return { available: false, version, skippedReason: `ocr ${version} is older than the required ${OCR_MIN_VERSION} (September 2026 advisory fix) — upgrade with \`npm i -g @alibaba-group/open-code-review\`. The normal reviewer pass runs instead.` };
  }
  return { available: true, bin, version };
}

export interface OcrDelegationResult {
  available: boolean;
  skippedReason?: string;
  version?: string;
  /** Files OCR's deterministic selection chose for review (may be empty). */
  files: string[];
  /** Rule text OCR resolved for those files (may be empty). */
  rulesText: string;
  /** Short human-readable note for logs / the review brief. */
  note: string;
}

function parseDelegateFiles(stdout: string): string[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const list = Array.isArray(parsed)
      ? parsed
      : (typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as { files?: unknown }).files)
        ? (parsed as { files: unknown[] }).files
        : null);
    if (list) {
      return list.filter((f): f is string => typeof f === 'string' && f.length > 0);
    }
  } catch {
    // Not JSON — fall through to line parsing.
  }
  // Line-based fallback: keep lines that look like repo file paths.
  return trimmed
    .split('\n')
    .map((l) => l.trim().replace(/^[*-]\s+/, ''))
    .filter((l) => l.length > 0 && !/\s/.test(l) && (l.includes('/') || l.includes('.')));
}

/**
 * Run OCR's delegation pipeline in `cwd` (a checkout with the changes to
 * review — OCR needs Git >= 2.41 for diff/file selection):
 *   1. `ocr delegate preview` — deterministic file selection.
 *   2. `ocr delegate rule <files...>` — rule resolution for those files.
 * The caller (the site's agent) does the review judgement itself from the
 * returned files + rules, using its own free models. No LLM is configured
 * in OCR and no key is needed. Never throws; any failure is a skip.
 */
export async function runOcrDelegation(opts: { cwd: string }): Promise<OcrDelegationResult> {
  const binary = await resolveOcrBinary();
  if (!binary.available || !binary.bin || !binary.version) {
    return {
      available: false,
      skippedReason: binary.skippedReason ?? 'ocr CLI is unavailable.',
      version: binary.version,
      files: [],
      rulesText: '',
      note: binary.skippedReason ?? 'ocr CLI is unavailable.',
    };
  }
  const { bin, version } = binary;
  let previewOut: string;
  try {
    ({ stdout: previewOut } = await execFilePromise(bin, ['delegate', 'preview'], {
      cwd: opts.cwd,
      timeout: OCR_DELEGATE_TIMEOUT_MS,
      maxBuffer: 10 * 1024 * 1024,
    }));
  } catch (err: unknown) {
    if (isEnoent(err)) {
      return { available: false, version, files: [], rulesText: '', skippedReason: 'ocr CLI disappeared between the version check and the delegate run.', note: 'ocr CLI disappeared between the version check and the delegate run.' };
    }
    return {
      available: false,
      version,
      files: [],
      rulesText: '',
      skippedReason: `ocr delegate preview failed (this usually means the directory is not a git checkout): ${capText(errText(err), 200)}`,
      note: 'ocr delegate preview failed — the normal reviewer pass runs instead.',
    };
  }
  const files = parseDelegateFiles(previewOut).slice(0, MAX_DELEGATE_FILES);
  if (files.length === 0) {
    return {
      available: true,
      version,
      files: [],
      rulesText: '',
      note: 'ocr delegate preview selected no files to review.',
    };
  }
  let rulesText = '';
  try {
    const { stdout } = await execFilePromise(bin, ['delegate', 'rule', ...files], {
      cwd: opts.cwd,
      timeout: OCR_DELEGATE_TIMEOUT_MS,
      maxBuffer: 10 * 1024 * 1024,
    });
    rulesText = capText(stdout, MAX_RULES_CHARS);
  } catch (err: unknown) {
    // Rule resolution failing must not lose the file selection: the agent
    // can still review the selected files with the code-review skill.
    rulesText = '';
    return {
      available: true,
      version,
      files,
      rulesText,
      note: `ocr delegate rule failed (${capText(errText(err), 150)}) — reviewing the ${String(files.length)} selected file(s) without OCR rules.`,
    };
  }
  return {
    available: true,
    version,
    files,
    rulesText,
    note: `ocr ${version} (delegation) selected ${String(files.length)} file(s) with rules.`,
  };
}

/**
 * Short section appended to the reviewer-pass brief when delegation ran.
 * Empty when OCR was unavailable — the brief is unchanged then.
 */
export function ocrReviewBriefSection(result: OcrDelegationResult): string {
  if (!result.available || result.files.length === 0) return '';
  const lines = [
    `Open Code Review delegation (ocr ${result.version ?? ''}, second reviewer — not a replacement for this review):`,
    `Files OCR selected for review: ${result.files.join(', ')}`,
  ];
  if (result.rulesText) lines.push(`Rules OCR resolved for those files:\n${result.rulesText}`);
  lines.push('Pay extra attention to the selected files and the resolved rules above; report any issue with file + line.');
  return lines.join('\n');
}
