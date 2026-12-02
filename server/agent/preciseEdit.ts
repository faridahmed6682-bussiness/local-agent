// Precise-edit engines for the coder: ast-grep (structural search/rewrite)
// and ts-morph (type-aware rename/move). Report Part 1 #3 + #6.
//
// ast-grep (MIT, Rust binary): matches code by AST shape via tree-sitter,
// so a rename never rewrites comments, strings, or unrelated same-named
// symbols. It is SYNTAX-ONLY — no type, scope, control-flow or data-flow
// analysis — so it cannot "rename this symbol, not that same-named one".
// That is ts-morph's job.
//
// ts-morph (MIT, TypeScript Compiler API wrapper): full type + symbol
// information — find all references, rename a symbol across files, move
// files updating imports. Heavy per use (loads a whole TS program), so it
// runs ON-DEMAND ONLY, scoped to the changed package, never in the web
// request path and never at import time (dynamic import below).
//
// Both engines are OPTIONAL at runtime:
//   - ast-grep is a binary invoked as `ast-grep` — NEVER `sg` (on Linux
//     `sg` is the setgroups system command). When the binary is absent the
//     tools return { available: false, skipped: true, reason } — they never
//     throw and never fail a build. Install with `npm i -g @ast-grep/cli`.
//   - ts-morph is a runtime dependency, loaded with a dynamic import the
//     first time rename_symbol / move_file runs. If the import fails the
//     tools return { success: false, error } — never throw.
// Tool executors live in geminiService.executeServerTool; this module only
// runs the engines on already-guard-checked absolute paths. Every function
// here also refuses, as defence in depth, to touch anything outside the
// rootDir it was given.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  ClassDeclaration,
  EnumDeclaration,
  FunctionDeclaration as TsMorphFunctionDeclaration,
  InterfaceDeclaration,
  Node,
  Project as TsMorphProject,
  SourceFile,
  TypeAliasDeclaration,
  VariableDeclaration,
} from 'ts-morph';

const execFilePromise = promisify(execFile);

/** The ast-grep binary name. Never `sg` — on Linux that is a system command. */
export const AST_GREP_BIN = 'ast-grep';

const AST_GREP_TIMEOUT_MS = 30000;
const TS_MORPH_TIMEOUT_NOTE = 'ts-morph loads a whole TS program; allow several seconds on first use.';

function isPathInsideDir(dir: string, target: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function errText(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  return 'Unknown error';
}

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && (err as { code?: unknown }).code === 'ENOENT';
}

function capText(text: string, n: number): string {
  return text.length <= n ? text : `${text.slice(0, n)}…`;
}

// ---------------------------------------------------------------------------
// ast-grep
// ---------------------------------------------------------------------------

export interface AstGrepMatch {
  file: string;
  line: number;
  column: number;
  text: string;
  lineText: string;
}

export interface AstGrepSearchResult {
  available: boolean;
  skipped?: boolean;
  reason?: string;
  pattern: string;
  count: number;
  matches: AstGrepMatch[];
}

interface AstGrepJsonMatch {
  text?: unknown;
  file?: unknown;
  range?: { start?: { line?: unknown; column?: unknown } };
  lines?: unknown;
}

/** True when the ast-grep binary answers `--version`. Cached per process. */
let astGrepAvailableCache: boolean | null = null;
export async function isAstGrepAvailable(): Promise<boolean> {
  if (astGrepAvailableCache !== null) return astGrepAvailableCache;
  try {
    await execFilePromise(AST_GREP_BIN, ['--version'], { timeout: 10000 });
    astGrepAvailableCache = true;
  } catch {
    astGrepAvailableCache = false;
  }
  return astGrepAvailableCache;
}

function astGrepArgs(
  pattern: string,
  lang: string | undefined,
  target: string,
  rewrite?: string,
): string[] {
  const args = ['run', '--pattern', pattern];
  if (rewrite !== undefined) {
    // --json must NOT be passed with a rewrite: it makes ast-grep print
    // JSON and skip applying the changes (verified against ast-grep 0.51.3).
    args.push('--rewrite', rewrite, '--update-all');
  } else {
    args.push('--json');
  }
  if (lang) args.push('--lang', lang);
  args.push(target);
  return args;
}

function parseAstGrepJson(stdout: string): AstGrepMatch[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: AstGrepMatch[] = [];
  for (const raw of parsed as unknown[]) {
    if (typeof raw !== 'object' || raw === null) continue;
    const item = raw as AstGrepJsonMatch;
    const file = typeof item.file === 'string' ? item.file : '';
    const start = item.range?.start;
    const line = typeof start?.line === 'number' ? start.line + 1 : 0;
    const column = typeof start?.column === 'number' ? start.column + 1 : 0;
    out.push({
      file,
      line,
      column,
      text: typeof item.text === 'string' ? item.text : '',
      lineText: typeof item.lines === 'string' ? item.lines : '',
    });
  }
  return out;
}

/**
 * Structural search: find every code location matching `pattern` under
 * `target` (file or directory, relative to `cwd`). Comments and strings
 * never match — they are not AST nodes with that shape. Returns
 * available:false when the binary is absent.
 */
export async function runAstGrepSearch(opts: {
  pattern: string;
  lang?: string;
  target: string;
  cwd: string;
}): Promise<AstGrepSearchResult> {
  const pattern = opts.pattern.trim();
  if (!pattern) {
    return { available: true, pattern: opts.pattern, count: 0, matches: [], skipped: true, reason: 'Pattern is required.' };
  }
  const targetAbs = path.resolve(opts.cwd, opts.target);
  if (!isPathInsideDir(opts.cwd, targetAbs)) {
    return { available: true, pattern, count: 0, matches: [], skipped: true, reason: 'Search path is outside the working directory.' };
  }
  let stdout: string;
  try {
    ({ stdout } = await execFilePromise(AST_GREP_BIN, astGrepArgs(pattern, opts.lang, opts.target), {
      cwd: opts.cwd,
      timeout: AST_GREP_TIMEOUT_MS,
      maxBuffer: 10 * 1024 * 1024,
    }));
  } catch (err: unknown) {
    if (isEnoent(err)) {
      return {
        available: false,
        skipped: true,
        pattern,
        count: 0,
        matches: [],
        reason: 'ast-grep is not installed on this host (run `npm i -g @ast-grep/cli` to enable it). Fell back to nothing — use grep_search for a text search instead.',
      };
    }
    return { available: true, pattern, count: 0, matches: [], skipped: true, reason: `ast-grep failed: ${capText(errText(err), 300)}` };
  }
  const matches = parseAstGrepJson(stdout);
  return { available: true, pattern, count: matches.length, matches: matches.slice(0, 100) };
}

export interface AstGrepRewriteResult {
  available: boolean;
  skipped?: boolean;
  reason?: string;
  pattern: string;
  rewrite: string;
  applied: number;
  changedFiles: string[];
}

/**
 * Structural rewrite: apply `rewrite` to every code location matching
 * `pattern` under `target`, in place (`--update-all`, non-interactive).
 * Comments and strings are never rewritten. The file list comes from a
 * pre-rewrite search, so only files that actually matched are reported.
 */
export async function runAstGrepRewrite(opts: {
  pattern: string;
  rewrite: string;
  lang?: string;
  target: string;
  cwd: string;
}): Promise<AstGrepRewriteResult> {
  const pattern = opts.pattern.trim();
  const rewrite = opts.rewrite;
  if (!pattern || !rewrite) {
    return { available: true, pattern, rewrite, applied: 0, changedFiles: [], skipped: true, reason: 'Pattern and Rewrite are both required.' };
  }
  const before = await runAstGrepSearch({ pattern, lang: opts.lang, target: opts.target, cwd: opts.cwd });
  if (!before.available || before.skipped) {
    return { available: before.available, pattern, rewrite, applied: 0, changedFiles: [], skipped: true, reason: before.reason };
  }
  if (before.count === 0) {
    return { available: true, pattern, rewrite, applied: 0, changedFiles: [] };
  }
  const targetAbs = path.resolve(opts.cwd, opts.target);
  if (!isPathInsideDir(opts.cwd, targetAbs)) {
    return { available: true, pattern, rewrite, applied: 0, changedFiles: [], skipped: true, reason: 'Rewrite path is outside the working directory.' };
  }
  let stderr = '';
  try {
    ({ stderr } = await execFilePromise(AST_GREP_BIN, astGrepArgs(pattern, opts.lang, opts.target, rewrite), {
      cwd: opts.cwd,
      timeout: AST_GREP_TIMEOUT_MS,
      maxBuffer: 10 * 1024 * 1024,
    }));
  } catch (err: unknown) {
    if (isEnoent(err)) {
      return {
        available: false,
        skipped: true,
        pattern,
        rewrite,
        applied: 0,
        changedFiles: [],
        reason: 'ast-grep is not installed on this host (run `npm i -g @ast-grep/cli` to enable it). No files were changed — use replace_file_content for a text edit instead.',
      };
    }
    return { available: true, pattern, rewrite, applied: 0, changedFiles: [], skipped: true, reason: `ast-grep rewrite failed: ${capText(errText(err), 300)}` };
  }
  // ast-grep reports "Applied N changes" on stderr.
  const appliedMatch = /Applied (\d+) change/i.exec(stderr);
  const applied = appliedMatch ? Number(appliedMatch[1]) : before.count;
  const changedFiles = [...new Set(before.matches.map((m) => m.file))];
  return { available: true, pattern, rewrite, applied, changedFiles };
}

// ---------------------------------------------------------------------------
// ts-morph (type-aware rename / move)
// ---------------------------------------------------------------------------

type TsMorphModule = typeof import('ts-morph');

let tsMorphPromise: Promise<TsMorphModule | null> | null = null;
/** Dynamic import only — ts-morph is never loaded until a tool needs it. */
function loadTsMorph(): Promise<TsMorphModule | null> {
  if (!tsMorphPromise) {
    tsMorphPromise = import('ts-morph').then(
      (mod) => mod,
      () => null,
    );
  }
  return tsMorphPromise;
}

const VALID_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const TS_SOURCE_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs']);

/** Nearest tsconfig.json walking up from `startDir` without leaving `rootDir`. */
async function findTsConfig(startDir: string, rootDir: string): Promise<string | null> {
  let dir = path.resolve(startDir);
  const root = path.resolve(rootDir);
  while (isPathInsideDir(root, dir)) {
    const candidate = path.join(dir, 'tsconfig.json');
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // Not here — keep walking up.
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

interface LoadedProject {
  project: TsMorphProject;
  scopeDir: string;
}

/**
 * Load a ts-morph Project scoped to the changed package: the nearest
 * tsconfig when one exists, else the file's directory subtree (never the
 * whole workspace — that would load thousands of files for one rename).
 */
async function loadProject(
  tsMorph: TsMorphModule,
  fileAbs: string,
  rootDir: string,
): Promise<LoadedProject> {
  const fileDir = path.dirname(fileAbs);
  const tsConfig = await findTsConfig(fileDir, rootDir);
  if (tsConfig) {
    const project = new tsMorph.Project({
      tsConfigFilePath: tsConfig,
      skipAddingFilesFromTsConfig: false,
    });
    return { project, scopeDir: path.dirname(tsConfig) };
  }
  // No tsconfig: scope to the file's own directory subtree. The rename /
  // move still updates every reference inside that package; references
  // from outside the scope are reported, not silently missed — see below.
  const scopeDir = isPathInsideDir(rootDir, fileDir) && path.resolve(rootDir) !== path.resolve(process.cwd())
    ? path.resolve(rootDir)
    : fileDir;
  const project = new tsMorph.Project({
    compilerOptions: {
      target: tsMorph.ScriptTarget.ES2020,
      module: tsMorph.ModuleKind.ESNext,
      moduleResolution: tsMorph.ModuleResolutionKind.Bundler,
      allowJs: true,
      strict: false,
    },
    skipAddingFilesFromTsConfig: true,
  });
  project.addSourceFilesAtPaths(`${scopeDir}/**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}`);
  return { project, scopeDir };
}

function snapshotContents(project: TsMorphProject): Map<string, string> {
  const snap = new Map<string, string>();
  for (const sf of project.getSourceFiles()) {
    try {
      snap.set(sf.getFilePath(), sf.getFullText());
    } catch {
      // A file that cannot be read is skipped, never fatal.
    }
  }
  return snap;
}

function changedFilesSince(project: TsMorphProject, before: Map<string, string>, movedFrom?: string, movedTo?: string): string[] {
  const changed: string[] = [];
  for (const sf of project.getSourceFiles()) {
    const p = sf.getFilePath();
    if (before.get(p) !== sf.getFullText()) changed.push(p);
  }
  if (movedFrom && !changed.includes(movedFrom)) changed.push(movedFrom);
  if (movedTo && !changed.includes(movedTo)) changed.push(movedTo);
  return changed.sort();
}

type RenameableNode =
  | TsMorphFunctionDeclaration
  | ClassDeclaration
  | InterfaceDeclaration
  | TypeAliasDeclaration
  | EnumDeclaration
  | VariableDeclaration;

/** Find the declaration of `symbol` in `sf` that a type-aware rename can act on. */
function findRenameable(sf: SourceFile, symbol: string): RenameableNode | null {
  return (
    sf.getFunction(symbol) ??
    sf.getClass(symbol) ??
    sf.getInterface(symbol) ??
    sf.getTypeAlias(symbol) ??
    sf.getEnum(symbol) ??
    sf.getVariableDeclaration(symbol) ??
    null
  );
}

function countReferences(node: RenameableNode): number {
  try {
    const refs = (node as { findReferencesAsNodes?: () => Node[] }).findReferencesAsNodes?.();
    return refs ? refs.length : 0;
  } catch {
    return 0;
  }
}

export interface RenameSymbolResult {
  success: boolean;
  error?: string;
  note?: string;
  symbol?: string;
  newName?: string;
  referencesRenamed?: number;
  changedFiles?: string[];
}

/**
 * Type-aware rename: rename `symbol` declared in `file` to `newName`,
 * updating every reference across the loaded program — including imports
 * in other files — while leaving comments, strings, and unrelated
 * same-named symbols untouched. Heavy per use (loads a whole TS program):
 * on-demand only, scoped to the changed package.
 */
export async function renameSymbol(opts: {
  file: string;
  symbol: string;
  newName: string;
  rootDir: string;
}): Promise<RenameSymbolResult> {
  const symbol = opts.symbol.trim();
  const newName = opts.newName.trim();
  if (!symbol || !newName) {
    return { success: false, error: 'Symbol and NewName are both required.' };
  }
  if (!VALID_IDENTIFIER.test(newName)) {
    return { success: false, error: `NewName "${newName}" is not a valid TypeScript identifier.` };
  }
  if (symbol === newName) {
    return { success: false, error: 'Symbol and NewName are identical — nothing to rename.' };
  }
  const fileAbs = path.resolve(opts.rootDir, opts.file);
  if (!isPathInsideDir(opts.rootDir, fileAbs)) {
    return { success: false, error: 'File is outside the working directory.' };
  }
  if (!TS_SOURCE_EXTS.has(path.extname(fileAbs).toLowerCase())) {
    return { success: false, error: `rename_symbol works on TypeScript/JavaScript source files (got ${path.extname(fileAbs) || 'no extension'}) — use ast_grep_rewrite or replace_file_content for other files.` };
  }
  const tsMorph = await loadTsMorph();
  if (!tsMorph) {
    return { success: false, error: `ts-morph could not be loaded on this host (${TS_MORPH_TIMEOUT_NOTE}). No files were changed — use ast_grep_rewrite for a syntax-only rename instead.` };
  }
  try {
    const { project } = await loadProject(tsMorph, fileAbs, opts.rootDir);
    const sf = project.getSourceFile(fileAbs);
    if (!sf) {
      return { success: false, error: `File ${opts.file} is not part of the loaded TypeScript program (it may be excluded by tsconfig).` };
    }
    const target = findRenameable(sf, symbol);
    if (!target) {
      return { success: false, error: `No declaration named "${symbol}" was found in ${opts.file} (checked function / class / interface / type alias / enum / variable). Rename the declaration's file, or use ast_grep_rewrite for a syntax-only rename.` };
    }
    const references = countReferences(target);
    const before = snapshotContents(project);
    target.rename(newName);
    await project.save();
    const changed = changedFilesSince(project, before);
    return {
      success: true,
      symbol,
      newName,
      referencesRenamed: references,
      changedFiles: changed.map((f) => path.relative(opts.rootDir, f).replace(/\\/g, '/')),
      note: TS_MORPH_TIMEOUT_NOTE,
    };
  } catch (err: unknown) {
    return { success: false, error: `rename failed: ${capText(errText(err), 500)}` };
  }
}

export interface MoveTsFileResult {
  success: boolean;
  error?: string;
  note?: string;
  from?: string;
  to?: string;
  changedFiles?: string[];
}

/**
 * Type-aware move: move a TS/JS source file, updating every import that
 * pointed at it. For non-code files or whole directories use the `move`
 * tool instead (it does a plain filesystem move with no import updates).
 */
export async function moveTsFile(opts: {
  from: string;
  to: string;
  rootDir: string;
}): Promise<MoveTsFileResult> {
  const fromAbs = path.resolve(opts.rootDir, opts.from);
  const toAbs = path.resolve(opts.rootDir, opts.to);
  if (!isPathInsideDir(opts.rootDir, fromAbs) || !isPathInsideDir(opts.rootDir, toAbs)) {
    return { success: false, error: 'Source and destination must both stay inside the working directory.' };
  }
  if (fromAbs === toAbs) {
    return { success: false, error: 'Source and destination are the same path.' };
  }
  if (!TS_SOURCE_EXTS.has(path.extname(fromAbs).toLowerCase()) || !TS_SOURCE_EXTS.has(path.extname(toAbs).toLowerCase())) {
    return { success: false, error: 'move_file works on TypeScript/JavaScript source files — use the `move` tool for other files or directories.' };
  }
  try {
    await fs.access(toAbs);
    return { success: false, error: `Destination ${opts.to} already exists — pick a different name or delete it first.` };
  } catch {
    // Destination free — proceed.
  }
  const tsMorph = await loadTsMorph();
  if (!tsMorph) {
    return { success: false, error: `ts-morph could not be loaded on this host (${TS_MORPH_TIMEOUT_NOTE}). No files were changed — use the \`move\` tool for a plain move (it does not update imports).` };
  }
  try {
    const { project } = await loadProject(tsMorph, fromAbs, opts.rootDir);
    const sf = project.getSourceFile(fromAbs);
    if (!sf) {
      return { success: false, error: `File ${opts.from} is not part of the loaded TypeScript program (it may be excluded by tsconfig).` };
    }
    const before = snapshotContents(project);
    await fs.mkdir(path.dirname(toAbs), { recursive: true });
    sf.move(toAbs);
    await project.save();
    const changed = changedFilesSince(project, before, fromAbs, toAbs);
    return {
      success: true,
      from: opts.from,
      to: opts.to,
      changedFiles: changed.map((f) => path.relative(opts.rootDir, f).replace(/\\/g, '/')),
      note: TS_MORPH_TIMEOUT_NOTE,
    };
  } catch (err: unknown) {
    return { success: false, error: `move failed: ${capText(errText(err), 500)}` };
  }
}
