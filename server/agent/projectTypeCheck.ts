/**
 * Deterministic cross-file import, export, dependency, and TypeScript semantic
 * checker for generated projects (Sandpack React/TS and Vite TypeScript apps).
 *
 * Designed specifically for `projects/<session>/` workspaces where `node_modules`
 * may NOT be installed on disk (Sandpack resolves npm deps in the browser):
 *  1. Checks local relative imports (`./...`, `../...`) exist on disk.
 *  2. Checks local named/default exports match across project modules.
 *  3. Checks bare npm package imports are declared in `package.json`.
 *  4. Runs an in-process TypeScript Program (`ts.createProgram` from `ts-morph`)
 *     using workspace `node_modules` type definitions when available, catching
 *     real TS/JSX/prop/type errors while cleanly ignoring `TS2307` ONLY for
 *     packages properly declared in `package.json` (since Sandpack installs them
 *     client-side).
 */
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ts } from 'ts-morph';

const REPO_NODE_MODULES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'node_modules');

const IGNORED_DIRS = new Set(['node_modules', 'dist', '.git', '.next', 'build', '.cache']);
const CODE_EXTENSIONS = ['.tsx', '.ts', '.jsx', '.js', '.mjs'] as const;
const RESOLVE_EXTENSIONS = ['.tsx', '.ts', '.jsx', '.js', '.mjs', '.json', '.css', '.scss', '.svg', '.png', '.jpg', '.jpeg', '.webp'] as const;
const MAX_CHECKED_FILES = 80;
const MAX_DIAGNOSTICS = 25;

const NODE_BUILTINS = new Set([
  'assert', 'buffer', 'child_process', 'cluster', 'console', 'crypto', 'dgram',
  'dns', 'events', 'fs', 'http', 'http2', 'https', 'module', 'net', 'os',
  'path', 'perf_hooks', 'process', 'querystring', 'readline', 'stream',
  'string_decoder', 'timers', 'tls', 'tty', 'url', 'util', 'v8', 'vm', 'worker_threads', 'zlib',
]);

const SANDPACK_IMPLICIT_PACKAGES = new Set([
  'react',
  'react-dom',
]);

export interface ProjectIssue {
  file: string;
  line?: number;
  code: string;
  message: string;
  category: 'missing-import' | 'export-mismatch' | 'unlisted-dependency' | 'type-error';
}

export interface ProjectCheckResult {
  ok: boolean;
  filesChecked: number;
  issues: ProjectIssue[];
  typeCheckRan: boolean;
  /** M14: set when the in-process type-check itself threw (so no TS
   * verdict exists). Callers must not claim TypeScript was verified
   * when this is set — `ok` is false in that case too. */
  typeCheckError?: string;
  /** Bare npm packages the code imports but package.json does not
   * declare (and node_modules does not have) — the exact names an
   * install call needs. Empty when there is no package.json (nothing
   * declared means nothing is "unlisted"). */
  unlistedDependencies?: string[];
}

interface ExportSummary {
  hasDefault: boolean;
  hasStarExport: boolean;
  named: Set<string>;
}

interface ImportEntry {
  specifier: string;
  line: number;
  hasDefaultImport: boolean;
  hasNamespaceImport: boolean;
  namedImports: string[];
  isTypeOnly: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

function isCodeFile(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  if (lower === 'sw.js' || lower.endsWith('.d.ts')) return false;
  return CODE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function isConfigOrToolFile(relPath: string): boolean {
  const base = path.posix.basename(relPath).toLowerCase();
  return (
    base === 'vite.config.ts' ||
    base === 'vite.config.js' ||
    base === 'tailwind.config.ts' ||
    base === 'tailwind.config.js' ||
    base === 'postcss.config.js' ||
    base === 'postcss.config.cjs' ||
    base === 'eslint.config.js' ||
    base === 'eslint.config.mjs' ||
    base === 'sw.js'
  );
}

function extractPackageRoot(specifier: string): string {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  const idx = specifier.indexOf('/');
  return idx === -1 ? specifier : specifier.slice(0, idx);
}

function resolveRelativeTarget(
  fromRelPosix: string,
  specifier: string,
  allRelFilesSet: Set<string>,
): string | null {
  const fromDir = path.posix.dirname(fromRelPosix);
  const cleanSpec = specifier.split('?')[0].split('#')[0];
  const joined = path.posix.normalize(fromDir === '.' ? cleanSpec : path.posix.join(fromDir, cleanSpec));
  if (joined.startsWith('..')) return null;

  if (allRelFilesSet.has(joined)) return joined;

  // TypeScript ESM convention: import './foo.js' -> './foo.ts' / './foo.tsx'
  if (joined.endsWith('.js') || joined.endsWith('.jsx')) {
    const stem = joined.replace(/\.(?:js|jsx)$/i, '');
    for (const ext of ['.ts', '.tsx', '.js', '.jsx']) {
      if (allRelFilesSet.has(stem + ext)) return stem + ext;
    }
  }

  for (const ext of RESOLVE_EXTENSIONS) {
    if (allRelFilesSet.has(joined + ext)) return joined + ext;
  }
  for (const idxExt of ['.tsx', '.ts', '.jsx', '.js']) {
    const candidate = path.posix.join(joined, `index${idxExt}`);
    if (allRelFilesSet.has(candidate)) return candidate;
  }
  return null;
}

function parseExportsAndImports(relPosix: string, code: string): { exports: ExportSummary; imports: ImportEntry[] } {
  const scriptKind = relPosix.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : relPosix.endsWith('.jsx')
      ? ts.ScriptKind.JSX
      : relPosix.endsWith('.js') || relPosix.endsWith('.mjs')
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(relPosix, code, ts.ScriptTarget.Latest, true, scriptKind);

  const exports: ExportSummary = {
    hasDefault: false,
    hasStarExport: false,
    named: new Set<string>(),
  };
  const imports: ImportEntry[] = [];

  const hasExportModifier = (node: ts.Node): boolean => {
    const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
    return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
  };
  const hasDefaultModifier = (node: ts.Node): boolean => {
    const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
    return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword));
  };

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const specifier = stmt.moduleSpecifier.text;
      const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
      const clause = stmt.importClause;
      const namedImports: string[] = [];
      let hasDefaultImport = false;
      let hasNamespaceImport = false;
      const isTypeOnly = clause?.phaseModifier === ts.SyntaxKind.TypeKeyword;

      if (clause) {
        if (clause.name) hasDefaultImport = true;
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            hasNamespaceImport = true;
          } else if (ts.isNamedImports(clause.namedBindings)) {
            for (const spec of clause.namedBindings.elements) {
              const exportedName = spec.propertyName ? spec.propertyName.text : spec.name.text;
              if (exportedName === 'default') {
                hasDefaultImport = true;
              } else {
                namedImports.push(exportedName);
              }
            }
          }
        }
      }

      imports.push({
        specifier,
        line,
        hasDefaultImport,
        hasNamespaceImport,
        namedImports,
        isTypeOnly,
      });
      continue;
    }

    if (ts.isExportAssignment(stmt)) {
      exports.hasDefault = true;
      continue;
    }

    if (ts.isExportDeclaration(stmt)) {
      if (!stmt.exportClause) {
        // export * from '...'
        exports.hasStarExport = true;
      } else if (ts.isNamespaceExport(stmt.exportClause)) {
        exports.named.add(stmt.exportClause.name.text);
      } else if (ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          const outName = el.name.text;
          if (outName === 'default') exports.hasDefault = true;
          else exports.named.add(outName);
        }
      }
      if (stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
        const reexportedNames: string[] = [];
        let reexportDefault = false;
        if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
          for (const el of stmt.exportClause.elements) {
            const orig = el.propertyName ? el.propertyName.text : el.name.text;
            if (orig === 'default') reexportDefault = true;
            else reexportedNames.push(orig);
          }
        }
        imports.push({
          specifier: stmt.moduleSpecifier.text,
          line,
          hasDefaultImport: reexportDefault,
          hasNamespaceImport: !stmt.exportClause || ts.isNamespaceExport(stmt.exportClause),
          namedImports: reexportedNames,
          isTypeOnly: stmt.isTypeOnly,
        });
      }
      continue;
    }

    if (hasExportModifier(stmt)) {
      if (hasDefaultModifier(stmt)) {
        exports.hasDefault = true;
        if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name) {
          exports.named.add(stmt.name.text);
        }
      } else if (
        ts.isFunctionDeclaration(stmt) ||
        ts.isClassDeclaration(stmt) ||
        ts.isInterfaceDeclaration(stmt) ||
        ts.isTypeAliasDeclaration(stmt) ||
        ts.isEnumDeclaration(stmt)
      ) {
        if (stmt.name) exports.named.add(stmt.name.text);
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) {
            exports.named.add(decl.name.text);
          } else if (ts.isObjectBindingPattern(decl.name) || ts.isArrayBindingPattern(decl.name)) {
            const collectBindings = (pat: ts.BindingPattern): void => {
              for (const el of pat.elements) {
                if (ts.isBindingElement(el)) {
                  if (ts.isIdentifier(el.name)) exports.named.add(el.name.text);
                  else collectBindings(el.name);
                }
              }
            };
            collectBindings(decl.name);
          }
        }
      }
    }
  }

  return { exports, imports };
}

function readDeclaredPackages(pkgRaw: string): { hasPkgJson: boolean; declared: Set<string> } {
  const declared = new Set<string>();
  try {
    const parsed: unknown = JSON.parse(pkgRaw);
    if (!isRecord(parsed)) return { hasPkgJson: false, declared };
    for (const section of ['dependencies', 'devDependencies', 'peerDependencies']) {
      const rec = parsed[section];
      if (!isRecord(rec)) continue;
      for (const pkg of Object.keys(rec)) {
        declared.add(pkg);
      }
    }
    return { hasPkgJson: true, declared };
  } catch {
    return { hasPkgJson: false, declared };
  }
}

function loadCompilerOptions(projectDir: string): ts.CompilerOptions {
  const defaults: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
    allowJs: true,
    checkJs: false,
    esModuleInterop: true,
    allowSyntheticDefaultImports: true,
    resolveJsonModule: true,
    skipLibCheck: true,
    noEmit: true,
    isolatedModules: true,
    strict: false,
    lib: ['lib.es2022.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
  };

  const tsconfigPath = path.join(projectDir, 'tsconfig.json');
  try {
    if (!fsSync.existsSync(tsconfigPath)) return defaults;
    const raw = fsSync.readFileSync(tsconfigPath, 'utf-8');
    const parsed = ts.parseConfigFileTextToJson(tsconfigPath, raw);
    if (parsed.error || !isRecord(parsed.config)) return defaults;
    const converted = ts.convertCompilerOptionsFromJson(
      isRecord(parsed.config.compilerOptions) ? parsed.config.compilerOptions : {},
      projectDir,
    );
    if (converted.errors.length > 0) return defaults;
    return {
      ...defaults,
      ...converted.options,
      noEmit: true,
      skipLibCheck: true,
    };
  } catch {
    return defaults;
  }
}

function runInProcessTypeCheck(
  projectDir: string,
  codeFilesAbs: string[],
  declaredDeps: Set<string>,
): ProjectIssue[] {
  const tsFilesAbs = codeFilesAbs.filter((f) => /\.(?:ts|tsx)$/i.test(f));
  if (tsFilesAbs.length === 0) return [];

  const options = loadCompilerOptions(projectDir);
  const host = ts.createCompilerHost(options, true);
  const projectHasNodeModules = fsSync.existsSync(path.join(projectDir, 'node_modules'));
  const cwdNodeModules = path.resolve(process.cwd(), 'node_modules');
  const workspaceNodeModules = fsSync.existsSync(REPO_NODE_MODULES) ? REPO_NODE_MODULES : cwdNodeModules;
  const workspaceTsLibDir = path.join(workspaceNodeModules, 'typescript', 'lib');

  const origGetDefaultLibFileName = host.getDefaultLibFileName.bind(host);
  host.getDefaultLibFileName = (opts) => {
    const baseName = path.basename(origGetDefaultLibFileName(opts));
    const localLib = path.join(projectDir, 'node_modules', 'typescript', 'lib', baseName);
    if (fsSync.existsSync(localLib)) return localLib;
    const wsLib = path.join(workspaceTsLibDir, baseName);
    if (fsSync.existsSync(wsLib)) return wsLib;
    return origGetDefaultLibFileName(opts);
  };

  const origGetDirectories = host.getDirectories?.bind(host);
  const origResolveModuleNameLiterals = host.resolveModuleNameLiterals?.bind(host);

  const lookupDirs: string[] = [];
  if (projectHasNodeModules) lookupDirs.push(path.join(projectDir, 'node_modules'));
  if (fsSync.existsSync(workspaceNodeModules)) lookupDirs.push(workspaceNodeModules);
  if (cwdNodeModules !== workspaceNodeModules && fsSync.existsSync(cwdNodeModules)) {
    lookupDirs.push(cwdNodeModules);
  }

  host.resolveModuleNameLiterals = (
    moduleLiterals,
    containingFile,
    redirectedReference,
    compilerOpts,
    containingSourceFile,
    reusedNames,
  ) => {
    const origResolved = origResolveModuleNameLiterals
      ? origResolveModuleNameLiterals(
          moduleLiterals,
          containingFile,
          redirectedReference,
          compilerOpts,
          containingSourceFile,
          reusedNames,
        )
      : undefined;

    return moduleLiterals.map((literal, idx) => {
      const existing = origResolved?.[idx];
      if (existing?.resolvedModule) return existing;

      const modName = literal.text;
      const direct = ts.resolveModuleName(modName, containingFile, compilerOpts, host);
      if (direct.resolvedModule) return direct;

      // Fallback to workspace node_modules for installed packages/types (e.g. react, @types/react, lucide-react)
      if (!modName.startsWith('.') && !modName.startsWith('/')) {
        for (const nmDir of lookupDirs) {
          const syntheticRoot = path.join(path.dirname(nmDir), '__synthetic__.ts');
          const wsRes = ts.resolveModuleName(modName, syntheticRoot, compilerOpts, host);
          if (wsRes.resolvedModule) return wsRes;
        }
      }
      return direct;
    });
  };
  if (origGetDirectories) {
    host.getDirectories = (dir) => origGetDirectories(dir);
  }

  const program = ts.createProgram(tsFilesAbs, options, host);
  const rawDiagnostics = [
    ...program.getSyntacticDiagnostics(),
    ...program.getSemanticDiagnostics(),
  ];

  const issues: ProjectIssue[] = [];
  const seen = new Set<string>();

  for (const diag of rawDiagnostics) {
    if (!diag.file) continue;
    const fileAbs = path.resolve(diag.file.fileName);
    const rel = toPosix(path.relative(projectDir, fileAbs));
    if (rel.startsWith('..') || rel.includes('node_modules/')) continue;

    const msg = ts.flattenDiagnosticMessageText(diag.messageText, '\n');

    // Ignore missing external module errors ONLY when the package IS declared
    // in package.json (Sandpack installs declared npm dependencies in browser).
    if (diag.code === 2307 || diag.code === 2688) {
      const m = msg.match(/Cannot find (?:module|type definition file for) '([^']+)'/);
      if (m) {
        const spec = m[1];
        if (!spec.startsWith('.') && !spec.startsWith('/')) {
          const pkgRoot = extractPackageRoot(spec);
          if (declaredDeps.has(pkgRoot) || SANDPACK_IMPLICIT_PACKAGES.has(pkgRoot)) {
            continue;
          }
        }
      }
    }

    // Ignore JSX runtime missing error when @types/react isn't installed locally on disk
    if (diag.code === 2875 || (diag.code === 7026 && msg.includes('jsx-runtime'))) {
      continue;
    }

    const pos = diag.start !== undefined ? diag.file.getLineAndCharacterOfPosition(diag.start) : null;
    const line = pos ? pos.line + 1 : undefined;
    const key = `${rel}:${String(line ?? 0)}:TS${String(diag.code)}:${msg.slice(0, 80)}`;
    if (seen.has(key)) continue;
    seen.add(key);

    issues.push({
      file: rel,
      ...(line !== undefined ? { line } : {}),
      code: `TS${String(diag.code)}`,
      message: msg.split('\n')[0].slice(0, 220),
      category: diag.code === 2307 ? 'missing-import' : 'type-error',
    });
    if (issues.length >= MAX_DIAGNOSTICS) break;
  }

  return issues;
}

/**
 * M9: per-turn type-check result cache. checkProjectImportsAndTypes is
 * called up to three times per build turn (compile_applet, lint_applet,
 * Sandpack verify) over identical files, and the in-process TS program
 * is the expensive part. Cache keyed by project dir + the mtime/size of
 * every checked file plus package.json/tsconfig.json, so a repeat call
 * with unchanged files returns the same result without re-running the
 * program. Any edit changes the fingerprint and re-runs the check.
 * Exported clear function is for tests.
 */
interface ProjectCheckCacheEntry {
  fingerprint: string;
  result: ProjectCheckResult;
}
/** Audit #5: the cache is BOUNDED — a 32-entry capped FIFO (oldest
 * inserted entry evicted first). It used to grow for the server's
 * lifetime with no eviction. Audit #2 F6: this is NOT a true LRU — a
 * cache hit never refreshes recency, so the name says FIFO, not LRU. */
const PROJECT_CHECK_CACHE_MAX_ENTRIES = 32;
const projectCheckCache = new Map<string, ProjectCheckCacheEntry>();

export function clearProjectCheckCache(): void {
  projectCheckCache.clear();
}

/** BVF compile (plan §3 step 3a): drop one session dir's cached
 * verdict after a verified install changed its node_modules. The
 * cache is keyed by the resolved dir, so resolve here to match.
 * Targeted — never call the global clear in production (it would
 * evict other sessions' entries). */
export function invalidateProjectCheckCache(dir: string): void {
  projectCheckCache.delete(path.resolve(dir));
}

/** BVF compile (plan §3 step 3b): read the installed version of one
 * top-level node_modules entry for the fingerprint inventory.
 * Returns '?' when the version cannot be read (missing/unparseable
 * package.json) — still a stable inventory token. */
function installedPackageVersion(entryDir: string): string {
  try {
    const parsed = JSON.parse(fsSync.readFileSync(path.join(entryDir, 'package.json'), 'utf-8')) as unknown;
    if (typeof parsed === 'object' && parsed !== null && typeof (parsed as Record<string, unknown>).version === 'string') {
      return (parsed as Record<string, unknown>).version as string;
    }
  } catch { /* fall through */ }
  return '?';
}

function fingerprintProjectFiles(resolvedDir: string, relFiles: string[]): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const rel of [...relFiles, 'package.json', 'tsconfig.json']) {
    if (seen.has(rel)) continue;
    seen.add(rel);
    try {
      const st = fsSync.statSync(path.join(resolvedDir, rel));
      parts.push(`${rel}:${String(st.mtimeMs)}:${String(st.size)}`);
    } catch {
      parts.push(`${rel}:missing`);
    }
  }
  // Audit #5 (H7/M9 staleness): the old fingerprint ignored dependency
  // inputs, so installing @types between checks reused the stale
  // verdict. Include the lockfile mtime/size, the sorted name@version
  // list from the lockfile (so a same-mtime content change still
  // invalidates), node_modules/.package-lock.json, and every tsconfig
  // reached via `extends`.
  for (const rel of ['package-lock.json', 'node_modules/.package-lock.json']) {
    try {
      const st = fsSync.statSync(path.join(resolvedDir, rel));
      parts.push(`${rel}:${String(st.mtimeMs)}:${String(st.size)}`);
    } catch {
      parts.push(`${rel}:missing`);
    }
  }
  try {
    const lock = JSON.parse(fsSync.readFileSync(path.join(resolvedDir, 'package-lock.json'), 'utf-8')) as unknown;
    const versions: string[] = [];
    if (typeof lock === 'object' && lock !== null && !Array.isArray(lock)) {
      const packages = (lock as Record<string, unknown>).packages;
      if (typeof packages === 'object' && packages !== null && !Array.isArray(packages)) {
        for (const [key, entry] of Object.entries(packages as Record<string, unknown>)) {
          if (key.startsWith('node_modules/') && typeof entry === 'object' && entry !== null && typeof (entry as Record<string, unknown>).version === 'string') {
            versions.push(`${key.slice('node_modules/'.length)}@${String((entry as Record<string, unknown>).version)}`);
          }
        }
      } else {
        const deps = (lock as Record<string, unknown>).dependencies;
        if (typeof deps === 'object' && deps !== null && !Array.isArray(deps)) {
          for (const [name, entry] of Object.entries(deps as Record<string, unknown>)) {
            if (typeof entry === 'object' && entry !== null && typeof (entry as Record<string, unknown>).version === 'string') {
              versions.push(`${name}@${String((entry as Record<string, unknown>).version)}`);
            }
          }
        }
      }
    }
    versions.sort();
    parts.push(`lockversions:${versions.slice(0, 500).join(',')}`);
  } catch {
    parts.push('lockversions:missing');
  }
  // BVF compile (plan §3 step 3b): close the fingerprint blind spot —
  // the old fingerprint never inventoried node_modules contents, only
  // node_modules/.package-lock.json, so an install that changed
  // node_modules without touching a lockfile replayed the stale
  // verdict. Include a sorted inventory of top-level
  // node_modules/<name>@<version> entries (scoped packages expanded
  // to @scope/name@version), bounded like the lockversions list.
  try {
    const nmDir = path.join(resolvedDir, 'node_modules');
    const entries = fsSync.readdirSync(nmDir, { withFileTypes: true });
    const installed: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      if (entry.name.startsWith('@')) {
        try {
          const scoped = fsSync.readdirSync(path.join(nmDir, entry.name), { withFileTypes: true });
          for (const sub of scoped) {
            if (!sub.isDirectory()) continue;
            installed.push(`${entry.name}/${sub.name}@${installedPackageVersion(path.join(nmDir, entry.name, sub.name))}`);
          }
        } catch { /* unreadable scope — skip it */ }
        continue;
      }
      installed.push(`${entry.name}@${installedPackageVersion(path.join(nmDir, entry.name))}`);
    }
    installed.sort();
    parts.push(`node_modules:${installed.slice(0, 500).join(',')}`);
  } catch {
    parts.push('node_modules:missing');
  }
  let tsconfigPath = path.join(resolvedDir, 'tsconfig.json');
  for (let depth = 0; depth < 5; depth++) {
    let extendsTarget: string | undefined;
    try {
      const parsed = JSON.parse(fsSync.readFileSync(tsconfigPath, 'utf-8')) as unknown;
      if (typeof parsed === 'object' && parsed !== null && typeof (parsed as Record<string, unknown>).extends === 'string') {
        extendsTarget = (parsed as Record<string, unknown>).extends as string;
      }
    } catch { break; }
    if (!extendsTarget) break;
    const targetAbs = path.resolve(path.dirname(tsconfigPath), extendsTarget);
    try {
      const st = fsSync.statSync(targetAbs);
      parts.push(`tsconfig-extends:${targetAbs}:${String(st.mtimeMs)}:${String(st.size)}`);
    } catch {
      parts.push(`tsconfig-extends:${targetAbs}:missing`);
      break;
    }
    tsconfigPath = targetAbs;
  }
  return parts.join('|');
}

function setProjectCheckCache(key: string, entry: ProjectCheckCacheEntry): void {
  if (!projectCheckCache.has(key) && projectCheckCache.size >= PROJECT_CHECK_CACHE_MAX_ENTRIES) {
    const oldest = projectCheckCache.keys().next().value;
    if (oldest !== undefined) projectCheckCache.delete(oldest);
  }
  projectCheckCache.set(key, entry);
}

/**
 * Validate cross-file imports, named/default exports, declared dependencies, and
 * TypeScript semantics inside a session project directory.
 */
export async function checkProjectImportsAndTypes(projectDir: string): Promise<ProjectCheckResult> {
  const resolvedDir = path.resolve(projectDir);
  const allRelFiles: string[] = [];

  const walk = async (dir: string, prefix: string): Promise<void> => {
    if (allRelFiles.length >= MAX_CHECKED_FILES) return;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (allRelFiles.length >= MAX_CHECKED_FILES) break;
      if (entry.name.startsWith('.')) continue;
      if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(path.join(dir, entry.name), rel);
      } else if (entry.isFile()) {
        allRelFiles.push(rel);
      }
    }
  };

  await walk(resolvedDir, '');
  const codeRelFiles = allRelFiles.filter((f) => isCodeFile(f) && !isConfigOrToolFile(f));
  if (codeRelFiles.length === 0) {
    return { ok: true, filesChecked: 0, issues: [], typeCheckRan: false, unlistedDependencies: [] };
  }

  // M9: share one result across compile_applet / lint_applet /
  // Sandpack-check in the same turn when nothing changed.
  const fingerprint = fingerprintProjectFiles(resolvedDir, codeRelFiles);
  const cached = projectCheckCache.get(resolvedDir);
  if (cached && cached.fingerprint === fingerprint) return cached.result;

  const allRelSet = new Set(allRelFiles);
  let hasPkgJson = false;
  let declaredDeps = new Set<string>();
  if (allRelSet.has('package.json')) {
    const pkgRaw = await fs.readFile(path.join(resolvedDir, 'package.json'), 'utf-8').catch(() => '');
    const pkgInfo = readDeclaredPackages(pkgRaw);
    hasPkgJson = pkgInfo.hasPkgJson;
    declaredDeps = pkgInfo.declared;
  }

  const exportMap = new Map<string, ExportSummary>();
  const importMap = new Map<string, ImportEntry[]>();

  for (const rel of codeRelFiles) {
    const code = await fs.readFile(path.join(resolvedDir, rel), 'utf-8').catch(() => '');
    const parsed = parseExportsAndImports(rel, code);
    exportMap.set(rel, parsed.exports);
    importMap.set(rel, parsed.imports);
  }

  const issues: ProjectIssue[] = [];
  const seen = new Set<string>();
  // Bare packages the code imports but package.json does not declare —
  // collected alongside the UNLISTED_DEP issues so installers can name
  // exactly what is missing without re-parsing issue text.
  const unlistedDeps = new Set<string>();
  const pushIssue = (issue: ProjectIssue): void => {
    const key = `${issue.file}:${String(issue.line ?? 0)}:${issue.code}:${issue.message}`;
    if (seen.has(key) || issues.length >= MAX_DIAGNOSTICS) return;
    seen.add(key);
    issues.push(issue);
  };

  const projectHasNodeModules = fsSync.existsSync(path.join(resolvedDir, 'node_modules'));

  for (const rel of codeRelFiles) {
    const entries = importMap.get(rel) ?? [];
    for (const imp of entries) {
      const spec = imp.specifier;
      if (!spec || spec.startsWith('http://') || spec.startsWith('https://') || spec.startsWith('data:')) {
        continue;
      }

      if (spec.startsWith('./') || spec.startsWith('../')) {
        const target = resolveRelativeTarget(rel, spec, allRelSet);
        if (!target) {
          pushIssue({
            file: rel,
            line: imp.line,
            code: 'MISSING_IMPORT',
            message: `Cannot find local module '${spec}' imported by ${rel}`,
            category: 'missing-import',
          });
          continue;
        }
        const targetExports = exportMap.get(target);
        if (targetExports && !targetExports.hasStarExport && !imp.isTypeOnly) {
          if (imp.hasDefaultImport && !targetExports.hasDefault) {
            pushIssue({
              file: rel,
              line: imp.line,
              code: 'MISSING_DEFAULT_EXPORT',
              message: `Module '${target}' has no default export (imported as default by ${rel})`,
              category: 'export-mismatch',
            });
          }
          for (const named of imp.namedImports) {
            if (!targetExports.named.has(named)) {
              pushIssue({
                file: rel,
                line: imp.line,
                code: 'MISSING_NAMED_EXPORT',
                message: `Module '${target}' has no exported member '${named}' (imported by ${rel})`,
                category: 'export-mismatch',
              });
            }
          }
        }
      } else if (!spec.startsWith('/')) {
        // Bare npm package specifier
        const pkgRoot = extractPackageRoot(spec);
        if (pkgRoot.startsWith('node:') || NODE_BUILTINS.has(pkgRoot)) continue;
        if (SANDPACK_IMPLICIT_PACKAGES.has(pkgRoot)) continue;
        if (hasPkgJson && !declaredDeps.has(pkgRoot)) {
          const installedInProject = projectHasNodeModules && fsSync.existsSync(path.join(resolvedDir, 'node_modules', ...pkgRoot.split('/')));
          if (!installedInProject) {
            unlistedDeps.add(pkgRoot);
            pushIssue({
              file: rel,
              line: imp.line,
              code: 'UNLISTED_DEP',
              message: `Package '${pkgRoot}' is imported in ${rel} but missing from package.json dependencies`,
              category: 'unlisted-dependency',
            });
          }
        }
      }
    }
  }

  let typeCheckRan = false;
  let typeCheckError: string | undefined;
  try {
    const codeAbs = codeRelFiles.map((rel) => path.join(resolvedDir, rel));
    const tsIssues = runInProcessTypeCheck(resolvedDir, codeAbs, declaredDeps);
    typeCheckRan = codeRelFiles.some((f) => /\.(?:ts|tsx)$/i.test(f));
    for (const issue of tsIssues) pushIssue(issue);
  } catch (err: unknown) {
    // M14: a crashed type-check used to be swallowed and the project
    // reported as cleanly verified — including the TypeScript the check
    // never ran. Surface it: the result is not ok and callers must not
    // claim TypeScript was verified (see typeCheckError / typeCheckRan).
    typeCheckError = err instanceof Error ? err.message : String(err);
  }

  const result: ProjectCheckResult = {
    ok: issues.length === 0 && typeCheckError === undefined,
    filesChecked: codeRelFiles.length,
    issues,
    typeCheckRan,
    unlistedDependencies: [...unlistedDeps],
    ...(typeCheckError !== undefined ? { typeCheckError } : {}),
  };
  setProjectCheckCache(resolvedDir, { fingerprint, result });
  return result;
}
