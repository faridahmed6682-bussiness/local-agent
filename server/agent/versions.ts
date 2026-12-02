// S1 — Version checkpoints + restore (AI Studio-style Versions tab).
//
// After a build turn finishes, the session's project directory
// (`projects/<sessionId>/`) is snapshotted copy-on-write to
// `data/versions/<sessionId>/<versionId>/`, together with a small
// `meta.json` (turn prompt, time, file count, fingerprint). The UI lists
// them and a 1-click Restore copies a snapshot back over the project
// (the pre-restore state is snapshotted first, so a restore can itself
// be undone by restoring the auto-saved "restore-এর আগে" version).
//
// Limits (disk is the honest cost — Render Free disk is ephemeral, same
// as the chat/project store in memory.ts):
// - MAX_VERSIONS_PER_PROJECT (20): oldest versions are pruned on create.
// - Files over MAX_FILE_BYTES (10 MB) are skipped, mirroring the copy
//   cap in memory.ts `copyDirRecursive`.
// - Identical content creates NO new version: the fingerprint (sorted
//   relative paths + per-file sha256) is compared with the newest
//   version, so no-op turns do not spam the list.
//
// Path safety: session/version ids are validated against
// /^[a-zA-Z0-9_-]{1,80}$/ (no `..`, no `/`) and every resolved path is
// confined under its root dir before any read/write/delete.
import fs from 'fs/promises';
import { createReadStream } from 'fs';
import path from 'path';
import crypto from 'crypto';
import { isArchiveExcludedBasename } from './secretDenyList.ts';

export const MAX_VERSIONS_PER_PROJECT = 20;
const MAX_FILE_BYTES = 10 * 1024 * 1024; // mirror memory.ts copy cap
const META_FILENAME = '.nexus-version.json';

const PROJECTS_DIR = path.resolve(process.cwd(), 'projects');
const VERSIONS_DIR = path.resolve(process.cwd(), 'data', 'versions');

export interface ProjectVersion {
  id: string;
  createdAt: number;
  /** Turn prompt that produced this snapshot (truncated, Bengali-first UI shows it). */
  label: string;
  files: number;
  sizeBytes: number;
}

interface VersionMeta extends ProjectVersion {
  fingerprint: string;
}

/** S14-H3 (round-2): snapshots copied everything under the project dir
 * — node_modules, dist, .git and secret files included — so a snapshot
 * was huge and slow, and restoring one could resurrect a secret the user
 * had deleted (S14-M5). Generated dirs and server-secret basenames are
 * never snapshotted now.
 * A20-M85: the secret set is the SHARED deny-list (secretDenyList.ts),
 * not a hand-kept set — the old list here missed .env / .env.*,
 * google-services.json, *.key, firebase.js and .secrets.json.corrupt-*,
 * so a snapshot could still resurrect a deleted secret. */
const SNAPSHOT_IGNORE_DIRS = new Set(['node_modules', 'dist', '.git', '.versions', '.next', 'coverage']);
function isSnapshotSkipped(name: string): boolean {
  if (SNAPSHOT_IGNORE_DIRS.has(name)) return true;
  // Shared list: secret basenames (.env.* / corrupt / tmp variants,
  // .pem / .key, router-keys.json, …) + firebase.js / firebase.ts
  // (plaintext Firebase apiKey — H40).
  if (isArchiveExcludedBasename(name)) return true;
  if (name.startsWith('github-token-') && name.endsWith('.enc.json')) return true;
  return false;
}

const ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;

/** Reject `..`, `/`, empty and over-long ids — the only ids ever used in a path. */
export function isSafeVersionId(id: string): boolean {
  return ID_RE.test(id || '');
}

function isPathInside(dir: string, target: string): boolean {
  const d = path.resolve(dir);
  const t = path.resolve(target);
  return t === d || t.startsWith(d + path.sep);
}

function projectDir(sessionId: string): string {
  return path.join(PROJECTS_DIR, sessionId);
}

function sessionVersionsDir(sessionId: string): string {
  return path.join(VERSIONS_DIR, sessionId);
}

function versionDir(sessionId: string, versionId: string): string {
  return path.join(sessionVersionsDir(sessionId), versionId);
}

function metaPath(sessionId: string, versionId: string): string {
  return path.join(versionDir(sessionId, versionId), META_FILENAME);
}

function labelFrom(text: string | undefined): string {
  return (text || '').trim().replace(/\s+/g, ' ').slice(0, 80) || 'স্বয়ংক্রিয় সংস্করণ';
}

interface WalkedFile {
  rel: string;
  abs: string;
  size: number;
}

/** Recursive file walk of a directory (skips oversized files, same cap as memory.ts). */
async function walkDir(dir: string, base: string): Promise<WalkedFile[]> {
  const out: WalkedFile[] = [];
  let entries: import('fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (isSnapshotSkipped(e.name)) continue;
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) {
      out.push(...(await walkDir(abs, base)));
    } else if (e.isFile()) {
      try {
        const st = await fs.stat(abs);
        if (st.size > MAX_FILE_BYTES) continue;
        out.push({ rel: path.relative(base, abs), abs, size: st.size });
      } catch { /* ignore */ }
    }
  }
  return out;
}

async function copyDirRecursive(src: string, dest: string): Promise<{ files: number; sizeBytes: number }> {
  await fs.mkdir(dest, { recursive: true });
  let files = 0;
  let sizeBytes = 0;
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const e of entries) {
    if (isSnapshotSkipped(e.name)) continue;
    const s = path.join(src, e.name);
    const d = path.join(dest, e.name);
    if (e.isDirectory()) {
      const sub = await copyDirRecursive(s, d);
      files += sub.files;
      sizeBytes += sub.sizeBytes;
    } else if (e.isFile()) {
      const st = await fs.stat(s);
      if (st.size > MAX_FILE_BYTES) continue;
      await fs.copyFile(s, d);
      files++;
      sizeBytes += st.size;
    }
  }
  return { files, sizeBytes };
}

async function fingerprintOf(files: WalkedFile[]): Promise<string> {
  const hash = crypto.createHash('sha256');
  const sorted = [...files].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  for (const f of sorted) {
    hash.update(f.rel);
    hash.update(String(f.size));
    try {
      // Stream the file through the hash instead of reading it whole
      // into memory (a 10 MB file per snapshot added up fast).
      await new Promise<void>((resolve, reject) => {
        const stream = createReadStream(f.abs);
        stream.on('data', (chunk: string | Buffer) => hash.update(chunk));
        stream.on('error', reject);
        stream.on('end', () => { resolve(); });
      });
    } catch { /* unreadable file — size + path still identify it */ }
  }
  return hash.digest('hex');
}

async function readMeta(sessionId: string, versionId: string): Promise<VersionMeta | null> {
  try {
    const raw = await fs.readFile(metaPath(sessionId, versionId), 'utf-8');
    const meta = JSON.parse(raw) as VersionMeta | null;
    if (!meta || typeof meta.id !== 'string' || typeof meta.createdAt !== 'number') return null;
    return meta;
  } catch {
    return null;
  }
}

/** All versions for a project, newest first. Unknown/corrupt entries are skipped. */
export async function listVersions(sessionId: string): Promise<ProjectVersion[]> {
  if (!isSafeVersionId(sessionId)) return [];
  const dir = sessionVersionsDir(sessionId);
  if (!isPathInside(VERSIONS_DIR, dir)) return [];
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return [];
  }
  const out: ProjectVersion[] = [];
  for (const name of entries) {
    if (!isSafeVersionId(name)) continue;
    const meta = await readMeta(sessionId, name);
    if (!meta) continue;
    const pub: ProjectVersion = {
      id: meta.id,
      createdAt: meta.createdAt,
      label: meta.label,
      files: meta.files,
      sizeBytes: meta.sizeBytes,
    };
    out.push(pub);
  }
  out.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));
  return out;
}

async function pruneOldVersions(sessionId: string): Promise<void> {
  const versions = await listVersions(sessionId);
  const excess = versions.slice(MAX_VERSIONS_PER_PROJECT);
  for (const v of excess) {
    const dir = versionDir(sessionId, v.id);
    if (!isPathInside(VERSIONS_DIR, dir)) continue;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Snapshot `projects/<sessionId>/` as a new version. Returns the version
 * (or the existing newest one when the content is unchanged), or null
 * when there is no project directory to snapshot. Never throws — a
 * failed snapshot must never fail the turn that triggered it.
 */
export async function createVersion(sessionId: string, labelText?: string): Promise<ProjectVersion | null> {
  try {
    if (!isSafeVersionId(sessionId)) return null;
    const src = projectDir(sessionId);
    if (!isPathInside(PROJECTS_DIR, src)) return null;
    let st: import('fs').Stats;
    try {
      st = await fs.stat(src);
    } catch {
      return null; // no project dir yet — nothing to snapshot
    }
    if (!st.isDirectory()) return null;
    const files = await walkDir(src, src);
    if (files.length === 0) return null;
    const fingerprint = await fingerprintOf(files);
    const existing = await listVersions(sessionId);
    if (existing.length > 0) {
      const newest = await readMeta(sessionId, existing[0].id);
      if (newest && newest.fingerprint === fingerprint) return existing[0]; // unchanged — no duplicate
    }
    let versionId = String(Date.now());
    // Same-millisecond double snapshot (two turns finishing together)
    // must not merge into one directory — bump until the dir is fresh.
    let dirTaken = true;
    while (dirTaken) {
      try {
        await fs.stat(versionDir(sessionId, versionId));
        versionId = String(Number(versionId) + 1);
      } catch {
        dirTaken = false;
      }
    }
    const dest = versionDir(sessionId, versionId);
    if (!isPathInside(VERSIONS_DIR, dest)) return null;
    const { files: copied, sizeBytes } = await copyDirRecursive(src, dest);
    const meta: VersionMeta = {
      id: versionId,
      createdAt: Date.now(),
      label: labelFrom(labelText),
      files: copied,
      sizeBytes,
      fingerprint,
    };
    await fs.writeFile(metaPath(sessionId, versionId), JSON.stringify(meta, null, 2), 'utf-8');
    await pruneOldVersions(sessionId).catch(() => {});
    const pub: ProjectVersion = {
      id: meta.id,
      createdAt: meta.createdAt,
      label: meta.label,
      files: meta.files,
      sizeBytes: meta.sizeBytes,
    };
    return pub;
  } catch {
    return null;
  }
}

/**
 * Restore a snapshot over `projects/<sessionId>/`: the current state is
 * snapshotted first (so the restore itself can be undone), then the
 * project dir is replaced wholesale by the snapshot copy — files the
 * snapshot does not have do not linger. Returns the restored version,
 * or null when the session/version does not exist. Throws on bad ids.
 */
export async function restoreVersion(sessionId: string, versionId: string): Promise<ProjectVersion | null> {
  if (!isSafeVersionId(sessionId) || !isSafeVersionId(versionId)) {
    throw new Error('Invalid project or version id.');
  }
  const src = versionDir(sessionId, versionId);
  const dest = projectDir(sessionId);
  if (!isPathInside(VERSIONS_DIR, src) || !isPathInside(PROJECTS_DIR, dest)) {
    throw new Error('Invalid project or version id.');
  }
  const meta = await readMeta(sessionId, versionId);
  if (!meta) return null;
  try {
    await fs.stat(src);
  } catch {
    return null;
  }
  // Safety net first: snapshot the live state so this restore is undoable.
  await createVersion(sessionId, 'ফেরানোর আগে সংরক্ষিত').catch(() => {});
  // Replace wholesale: remove the live dir, then copy the snapshot back
  // (skipping the snapshot's own meta file — it is not a project file).
  await fs.rm(dest, { recursive: true, force: true });
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const e of entries) {
    if (e.name === META_FILENAME) continue;
    const s = path.join(src, e.name);
    const d = path.join(dest, e.name);
    if (e.isDirectory()) {
      await copyDirRecursive(s, d);
    } else if (e.isFile()) {
      await fs.copyFile(s, d);
    }
  }
  const pub: ProjectVersion = {
    id: meta.id,
    createdAt: meta.createdAt,
    label: meta.label,
    files: meta.files,
    sizeBytes: meta.sizeBytes,
  };
  return pub;
}
