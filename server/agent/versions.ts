import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { isArchiveExcludedBasename, isSecretBasename } from './secretDenyList.ts';

export interface VersionRecord {
  id: string;
  sessionId: string;
  label: string;
  createdAt: number;
  fileCount: number;
}

const SKIP_DIRS = new Set(['node_modules', '.git', '.next', 'dist', '.cache']);
const MAX_VERSIONS_PER_SESSION = 20;

function sanitizeId(raw: string): string {
  const clean = (raw || '').replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+|_+$/g, '');
  if (!clean || clean === '.' || clean === '..') {
    throw new Error('Invalid identifier');
  }
  return clean;
}

function projectDirFor(sessionId: string): string {
  const sid = sanitizeId(sessionId);
  return path.resolve(process.cwd(), 'projects', sid);
}

function versionsBaseDirFor(sessionId: string): string {
  const sid = sanitizeId(sessionId);
  return path.resolve(process.cwd(), 'data', 'versions', sid);
}

async function copyDirFiltered(srcDir: string, destDir: string): Promise<number> {
  let count = 0;
  await fs.mkdir(destDir, { recursive: true });
  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      count += await copyDirFiltered(srcPath, destPath);
    } else if (entry.isFile()) {
      if (isArchiveExcludedBasename(entry.name) || isSecretBasename(entry.name)) {
        continue;
      }
      await fs.copyFile(srcPath, destPath);
      count += 1;
    }
  }
  return count;
}

async function readMetadata(baseDir: string): Promise<VersionRecord[]> {
  const metaPath = path.join(baseDir, 'versions.json');
  if (!existsSync(metaPath)) return [];
  try {
    const raw = await fs.readFile(metaPath, 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as VersionRecord[]) : [];
  } catch {
    return [];
  }
}

async function writeMetadata(baseDir: string, records: VersionRecord[]): Promise<void> {
  await fs.mkdir(baseDir, { recursive: true });
  await fs.writeFile(path.join(baseDir, 'versions.json'), JSON.stringify(records, null, 2), 'utf-8');
}

export async function createVersion(
  sessionId: string,
  label = 'Snapshot',
): Promise<VersionRecord | null> {
  let projDir: string;
  let baseDir: string;
  let sid: string;
  try {
    sid = sanitizeId(sessionId);
    projDir = projectDirFor(sid);
    baseDir = versionsBaseDirFor(sid);
  } catch {
    return null;
  }

  if (!existsSync(projDir)) return null;

  const createdAt = Date.now();
  const id = `v_${String(createdAt)}_${Math.random().toString(36).slice(2, 7)}`;
  const snapDir = path.join(baseDir, id);

  const fileCount = await copyDirFiltered(projDir, snapDir);
  const record: VersionRecord = {
    id,
    sessionId: sid,
    label: (label || 'Snapshot').slice(0, 160),
    createdAt,
    fileCount,
  };

  const existing = await readMetadata(baseDir);
  const updated = [record, ...existing];
  while (updated.length > MAX_VERSIONS_PER_SESSION) {
    const removed = updated.pop();
    if (removed) {
      const oldDir = path.join(baseDir, sanitizeId(removed.id));
      await fs.rm(oldDir, { recursive: true, force: true }).catch(() => {});
    }
  }
  await writeMetadata(baseDir, updated);
  return record;
}

export async function listVersions(sessionId: string): Promise<VersionRecord[]> {
  let baseDir: string;
  try {
    baseDir = versionsBaseDirFor(sessionId);
  } catch {
    return [];
  }
  const records = await readMetadata(baseDir);
  return records
    .filter((r) => r && r.id && existsSync(path.join(baseDir, sanitizeId(r.id))))
    .sort((a, b) => b.createdAt - a.createdAt);
}

async function clearNonSecretFiles(dir: string): Promise<void> {
  if (!existsSync(dir)) return;
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      await fs.rm(full, { recursive: true, force: true });
    } else {
      if (isArchiveExcludedBasename(entry.name) || isSecretBasename(entry.name)) continue;
      await fs.unlink(full).catch(() => {});
    }
  }
}

export async function restoreVersion(
  sessionId: string,
  versionId: string,
): Promise<VersionRecord | null> {
  const sid = sanitizeId(sessionId);
  const vid = sanitizeId(versionId);
  const baseDir = versionsBaseDirFor(sid);
  const snapDir = path.join(baseDir, vid);
  if (!existsSync(snapDir)) return null;

  const projDir = projectDirFor(sid);
  if (existsSync(projDir)) {
    await createVersion(sid, 'pre-restore').catch(() => {});
    await clearNonSecretFiles(projDir);
  } else {
    await fs.mkdir(projDir, { recursive: true });
  }

  await copyDirFiltered(snapDir, projDir);
  const records = await readMetadata(baseDir);
  return records.find((r) => r.id === vid) ?? {
    id: vid,
    sessionId: sid,
    label: 'Restored',
    createdAt: Date.now(),
    fileCount: 0,
  };
}
