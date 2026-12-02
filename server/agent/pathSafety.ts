// Canonical path helpers (A20 SECURITY cluster, H2, 2026-12-02).
//
// Confinement used to be lexical only (`path.resolve()` + a string
// prefix check): a symlink `projects/<own>/leak` → `data/` (or /etc,
// or ../../server.ts) passed every check, then reads/writes/deletes
// operated through it. These helpers canonicalize with realpath — the
// nearest existing ancestor for not-yet-existing files — and every
// confinement check must run against the canonical path.
//
// Both functions NEVER throw: on any error other than a missing
// component (permission, symlink loop, …) they fall back to the
// lexical resolved path, so the caller's lexical check still applies.

import fs from 'fs';
import path from 'path';

/** Resolve symlinks for the nearest existing ancestor of `abs`,
 * appending the not-yet-existing remainder unchanged. */
export function canonicalizePath(abs: string): string {
  const resolved = path.resolve(abs);
  let cur = resolved;
  const rest: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync(cur);
      return rest.length > 0 ? path.join(real, ...rest.reverse()) : real;
    } catch (err: unknown) {
      const code = (err as { code?: unknown } | null)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return resolved;
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

/** True when the canonical form of `target` is `dir` itself or lives
 * under it. Both sides are canonicalized, so a symlinked component
 * escaping the root is refused even when the lexical path looks fine. */
export function canonicalInside(dir: string, target: string): boolean {
  const d = canonicalizePath(dir);
  const t = canonicalizePath(target);
  return t === d || t.startsWith(d + path.sep);
}
