import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const AISLOP_REPAIR_THRESHOLD = 60;

export interface KnipUnusedExport {
  file: string;
  symbol: string;
  line?: number;
}

export interface KnipSummary {
  unusedFiles: string[];
  unusedExports: KnipUnusedExport[];
  unusedDependencies: string[];
}

export interface KnipGateResult {
  ran: boolean;
  skipped: boolean;
  skippedReason?: string;
  summary: KnipSummary;
  warnings: string[];
  advisory: string;
}

export interface AislopDiagnostic {
  rule: string;
  message?: string;
  file?: string;
  line?: number;
  severity?: string;
}

export interface AislopGateResult {
  ran: boolean;
  skipped: boolean;
  skippedReason?: string;
  score: number | null;
  label?: string;
  scoreable: boolean;
  needsRepair: boolean;
  diagnostics: AislopDiagnostic[];
  repairBullets: string[];
}

export interface PostBuildGatesResult {
  knip: KnipGateResult;
  aislop: AislopGateResult;
  repairFindings: string[];
  advisoryNotes: string[];
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function resolveLocalBin(name: string): string {
  const candidates = [
    path.join(REPO_ROOT, 'node_modules', '.bin', name),
    path.join(process.cwd(), 'node_modules', '.bin', name),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return name;
}

function execCapture(cmd: string, args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, maxBuffer: 8 * 1024 * 1024, timeout: 45_000 }, (err, stdout, stderr) => {
      const code = err && typeof (err as { code?: unknown }).code === 'number'
        ? (err as { code: number }).code
        : (err ? 1 : 0);
      resolve({ code, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

export function parseKnipJsonOutput(raw: string): KnipSummary {
  const out: KnipSummary = { unusedFiles: [], unusedExports: [], unusedDependencies: [] };
  const trimmed = (raw || '').trim();
  if (!trimmed) return out;
  const start = trimmed.indexOf('{');
  if (start < 0) return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed.slice(start));
  } catch {
    return out;
  }
  if (!parsed || typeof parsed !== 'object') return out;
  const rec = parsed as Record<string, unknown>;
  if (Array.isArray(rec.files)) {
    for (const f of rec.files) {
      if (typeof f === 'string') out.unusedFiles.push(f);
    }
  }
  if (Array.isArray(rec.issues)) {
    for (const issue of rec.issues) {
      if (!issue || typeof issue !== 'object') continue;
      const ir = issue as Record<string, unknown>;
      const file = typeof ir.file === 'string' ? ir.file : '';
      if (Array.isArray(ir.files)) {
        for (const f of ir.files) {
          const fname = typeof f === 'string' ? f : (f && typeof f === 'object' && typeof (f as Record<string, unknown>).name === 'string' ? (f as Record<string, string>).name : '');
          if (fname && !out.unusedFiles.includes(fname)) out.unusedFiles.push(fname);
        }
      }
      if (Array.isArray(ir.exports)) {
        for (const exp of ir.exports) {
          if (exp && typeof exp === 'object') {
            const er = exp as Record<string, unknown>;
            if (typeof er.name === 'string') {
              out.unusedExports.push({
                file,
                symbol: er.name,
                ...(typeof er.line === 'number' ? { line: er.line } : {}),
              });
            }
          }
        }
      }
      if (Array.isArray(ir.dependencies)) {
        for (const dep of ir.dependencies) {
          if (dep && typeof dep === 'object' && typeof (dep as Record<string, unknown>).name === 'string') {
            out.unusedDependencies.push((dep as Record<string, string>).name);
          } else if (typeof dep === 'string') {
            out.unusedDependencies.push(dep);
          }
        }
      }
    }
  }
  return out;
}

export function parseAislopJsonOutput(raw: string): {
  score: number | null;
  label?: string;
  scoreable: boolean;
  diagnostics: AislopDiagnostic[];
} | null {
  const trimmed = (raw || '').trim();
  if (!trimmed) return null;
  const start = trimmed.indexOf('{');
  if (start < 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed.slice(start));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const rec = parsed as Record<string, unknown>;
  const score = typeof rec.score === 'number' ? rec.score : null;
  const scoreable = typeof rec.scoreable === 'boolean' ? rec.scoreable : score !== null;
  const label = typeof rec.label === 'string' ? rec.label : undefined;
  const rawDiags = Array.isArray(rec.diagnostics) ? rec.diagnostics : [];
  const diagnostics: AislopDiagnostic[] = [];
  for (const d of rawDiags) {
    if (!d || typeof d !== 'object') continue;
    const dr = d as Record<string, unknown>;
    const rule = typeof dr.rule === 'string' ? dr.rule : (typeof dr.ruleId === 'string' ? dr.ruleId : '');
    if (!rule) continue;
    diagnostics.push({
      rule,
      message: typeof dr.message === 'string' ? dr.message : undefined,
      file: typeof dr.file === 'string' ? dr.file : (typeof dr.filePath === 'string' ? dr.filePath : undefined),
      line: typeof dr.line === 'number' ? dr.line : undefined,
      severity: typeof dr.severity === 'string' ? dr.severity : undefined,
    });
  }
  return { score, label, scoreable, diagnostics };
}

export async function runKnipGate(dir: string): Promise<KnipGateResult> {
  const resolvedDir = path.resolve(dir);
  const pkgPath = path.join(resolvedDir, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    return {
      ran: false,
      skipped: true,
      skippedReason: 'no package.json in project directory',
      summary: { unusedFiles: [], unusedExports: [], unusedDependencies: [] },
      warnings: [],
      advisory: '',
    };
  }
  const args = ['--directory', resolvedDir, '--reporter', 'json'];
  const { stdout } = await execCapture(resolveLocalBin('knip'), args, resolvedDir);
  const summary = parseKnipJsonOutput(stdout);
  const warnings: string[] = [];
  for (const f of summary.unusedFiles) {
    warnings.push(`Unused file: ${f}`);
  }
  for (const e of summary.unusedExports) {
    warnings.push(`Unused export: ${e.symbol} in ${e.file}`);
  }
  for (const d of summary.unusedDependencies) {
    warnings.push(`Unused dependency: ${d}`);
  }
  const advisory = warnings.length > 0
    ? `Knip dead-code check: ${warnings.slice(0, 6).join('; ')}`
    : '';
  return {
    ran: true,
    skipped: false,
    summary,
    warnings,
    advisory,
  };
}

export async function runAislopGate(
  dir: string,
  opts?: { threshold?: number },
): Promise<AislopGateResult> {
  const resolvedDir = path.resolve(dir);
  const threshold = opts?.threshold ?? AISLOP_REPAIR_THRESHOLD;
  if (!fs.existsSync(path.join(resolvedDir, 'package.json'))) {
    return {
      ran: false,
      skipped: true,
      skippedReason: 'no package.json in project directory',
      score: null,
      scoreable: false,
      needsRepair: false,
      diagnostics: [],
      repairBullets: [],
    };
  }
  const { stdout } = await execCapture(resolveLocalBin('aislop'), ['scan', '--json', resolvedDir], resolvedDir);
  const parsed = parseAislopJsonOutput(stdout);
  if (!parsed || parsed.score === null || !parsed.scoreable) {
    return {
      ran: parsed !== null,
      skipped: !parsed || !parsed.scoreable,
      skippedReason: parsed ? 'project not scoreable' : 'aislop produced no JSON output',
      score: null,
      label: parsed?.label,
      scoreable: false,
      needsRepair: false,
      diagnostics: parsed?.diagnostics ?? [],
      repairBullets: [],
    };
  }
  const needsRepair = parsed.score < threshold;
  const repairBullets = parsed.diagnostics.map((d) => {
    const loc = d.file ? ` (${d.file}${d.line ? `:${String(d.line)}` : ''})` : '';
    return `- [${d.rule}]${loc}: ${d.message || 'code quality finding'}`;
  });
  return {
    ran: true,
    skipped: false,
    score: parsed.score,
    label: parsed.label,
    scoreable: true,
    needsRepair,
    diagnostics: parsed.diagnostics,
    repairBullets,
  };
}

export async function runPostBuildGates(
  dir: string,
  opts?: { aislopThreshold?: number },
): Promise<PostBuildGatesResult> {
  if (!dir || !fs.existsSync(dir)) {
    return {
      knip: {
        ran: false,
        skipped: true,
        skippedReason: 'missing project dir',
        summary: { unusedFiles: [], unusedExports: [], unusedDependencies: [] },
        warnings: [],
        advisory: '',
      },
      aislop: {
        ran: false,
        skipped: true,
        skippedReason: 'missing project dir',
        score: null,
        scoreable: false,
        needsRepair: false,
        diagnostics: [],
        repairBullets: [],
      },
      repairFindings: [],
      advisoryNotes: [],
    };
  }
  const [knip, aislop] = await Promise.all([
    runKnipGate(dir),
    runAislopGate(dir, { threshold: opts?.aislopThreshold }),
  ]);
  const repairFindings: string[] = [];
  const advisoryNotes: string[] = [];
  if (knip.advisory) advisoryNotes.push(knip.advisory);
  if (aislop.needsRepair && aislop.repairBullets.length > 0) {
    repairFindings.push(...aislop.repairBullets);
  } else if (aislop.score !== null) {
    advisoryNotes.push(`aislop quality score: ${String(aislop.score)}/100`);
  }
  return {
    knip,
    aislop,
    repairFindings,
    advisoryNotes,
  };
}
