import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  getKeyLease,
  getKeyState,
  getProjectId,
  isKeyOverDailyBudget,
  isProjectOverDailyBudget,
  isProviderOverDailyBudget,
  keyFingerprint,
  setProjectId,
} from '../agent/keyState.ts';
import { ownerMatches } from '../agent/sessionOwnership.ts';

export type RouterProvider = 'gemini' | 'groq' | 'openrouter';

export interface RouterKey {
  id: string;
  provider: RouterProvider;
  key: string;
  projectId?: string;
  source: 'env' | 'dashboard' | 'secrets';
  addedBy?: string | null;
  fingerprintPrefix: string;
}

export interface StoredRouterKey {
  id: string;
  provider: RouterProvider;
  key: string;
  projectId?: string;
  addedBy?: string | null;
  createdAt: number;
}

export interface RouterKeyStatusRow {
  id: string;
  provider: RouterProvider;
  source: 'env' | 'dashboard';
  projectId?: string;
  status: 'active' | 'limited' | 'disabled' | 'cooldown';
  limitLabel?: string;
  disabledReason?: string;
  usesToday: number;
  totalRequests: number;
  cooldownUntil: number;
  fingerprintPrefix: string;
}

export const NO_PROVIDER_KEYS_MESSAGE = 'No API keys configured. Add a Gemini, Groq, or OpenRouter key in Settings / Keys.';
export const NO_PROVIDER_KEYS_CODE = 'NO_PROVIDER_KEYS';

let cachedRouterApiKey: string | null = null;

function dataDir(): string {
  return path.resolve(process.cwd(), 'data');
}

function routerKeySecretPath(): string {
  return path.join(dataDir(), '.router-api-key');
}

function routerKeysStorePath(): string {
  return path.join(dataDir(), 'router-keys.json');
}

export function getRouterApiKey(): string {
  const envKey = (process.env.ROUTER_API_KEY || '').trim();
  if (envKey) {
    cachedRouterApiKey = envKey;
    return envKey;
  }
  if (cachedRouterApiKey) return cachedRouterApiKey;
  const file = routerKeySecretPath();
  try {
    if (existsSync(file)) {
      const stored = readFileSync(file, 'utf-8').trim();
      if (stored.length >= 24) {
        cachedRouterApiKey = stored;
        return stored;
      }
    }
  } catch { /* fall through */ }
  const fresh = crypto.randomBytes(24).toString('hex');
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, fresh, { mode: 0o600 });
  } catch { /* ignore */ }
  cachedRouterApiKey = fresh;
  return fresh;
}

function splitEnvKeys(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function readEnvKeys(): RouterKey[] {
  const out: RouterKey[] = [];
  const seen = new Set<string>();
  const add = (provider: RouterProvider, raw: string | undefined, idxStart = 0) => {
    const vals = splitEnvKeys(raw);
    let idx = idxStart;
    for (const val of vals) {
      const dedup = `${provider}:${val}`;
      if (seen.has(dedup)) continue;
      seen.add(dedup);
      const fp = keyFingerprint(val);
      out.push({
        id: `env-${provider}-${String(idx++)}`,
        provider,
        key: val,
        source: 'env',
        addedBy: null,
        fingerprintPrefix: fp.slice(0, 12),
      });
    }
  };
  add('gemini', process.env.GEMINI_API_KEYS);
  add('gemini', process.env.GEMINI_API_KEY, 100);
  add('groq', process.env.GROQ_API_KEYS);
  add('groq', process.env.GROQ_API_KEY, 100);
  add('openrouter', process.env.OPENROUTER_API_KEYS);
  add('openrouter', process.env.OPENROUTER_API_KEY, 100);
  return out;
}

async function readStoredKeys(): Promise<StoredRouterKey[]> {
  const file = routerKeysStorePath();
  try {
    const raw = await fs.readFile(file, 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { keys?: unknown }).keys))
        ? (parsed as { keys: unknown[] }).keys
        : [];
    const valid: StoredRouterKey[] = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const provider = rec.provider;
      const key = typeof rec.key === 'string' ? rec.key.trim() : '';
      const id = typeof rec.id === 'string' ? rec.id : '';
      if ((provider === 'gemini' || provider === 'groq' || provider === 'openrouter') && key && id) {
        valid.push({
          id,
          provider,
          key,
          projectId: typeof rec.projectId === 'string' ? rec.projectId : undefined,
          addedBy: typeof rec.addedBy === 'string' ? rec.addedBy : null,
          createdAt: typeof rec.createdAt === 'number' ? rec.createdAt : Date.now(),
        });
      }
    }
    return valid;
  } catch {
    return [];
  }
}

async function writeStoredKeys(keys: StoredRouterKey[]): Promise<void> {
  const file = routerKeysStorePath();
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${crypto.randomBytes(6).toString('hex')}`;
  await fs.writeFile(tmp, JSON.stringify({ keys }, null, 2), { mode: 0o600 });
  await fs.rename(tmp, file);
}

export function isRouterKeyVisibleTo(
  keyLike: { id?: string; source?: string; addedBy?: string | null },
  callerOwnerKey?: string | null,
): boolean {
  if (keyLike.source === 'env' || (keyLike.id || '').startsWith('env-')) return true;
  if (!callerOwnerKey) return true;
  return ownerMatches(keyLike.addedBy ?? 'legacy', callerOwnerKey);
}

async function allRouterKeys(ownerKey?: string | null): Promise<RouterKey[]> {
  const envKeys = readEnvKeys();
  const stored = await readStoredKeys();
  const combined: RouterKey[] = [...envKeys];
  const seen = new Set(envKeys.map((k) => `${k.provider}:${k.key}`));
  for (const s of stored) {
    if (!isRouterKeyVisibleTo({ id: s.id, source: 'dashboard', addedBy: s.addedBy ?? null }, ownerKey)) {
      continue;
    }
    const dedup = `${s.provider}:${s.key}`;
    if (seen.has(dedup)) continue;
    seen.add(dedup);
    combined.push({
      id: s.id,
      provider: s.provider,
      key: s.key,
      projectId: s.projectId,
      source: 'dashboard',
      addedBy: s.addedBy ?? null,
      fingerprintPrefix: keyFingerprint(s.key).slice(0, 12),
    });
  }
  return combined;
}

export async function listRouterKeys(
  provider?: RouterProvider,
  leaseOpts?: string | { leaseHolder?: string; ownerKey?: string | null },
  ownerKeyArg?: string | null,
): Promise<RouterKey[]> {
  const leaseHolder = typeof leaseOpts === 'string'
    ? leaseOpts
    : (typeof leaseOpts === 'object' && leaseOpts !== null ? leaseOpts.leaseHolder : undefined);
  const ownerKey = ownerKeyArg !== undefined
    ? ownerKeyArg
    : (typeof leaseOpts === 'object' && leaseOpts !== null ? leaseOpts.ownerKey : undefined);
  const all = await allRouterKeys(ownerKey);
  const filtered = provider ? all.filter((k) => k.provider === provider) : all;
  const active: RouterKey[] = [];
  const now = Date.now();
  for (const k of filtered) {
    if (await isProviderOverDailyBudget(k.provider)) continue;
    if (await isProjectOverDailyBudget(k.provider, k.key)) continue;
    if (await isKeyOverDailyBudget(k.provider, k.key)) continue;
    const lease = await getKeyLease(k.provider, k.key);
    if (lease && lease.holder !== leaseHolder) continue;
    const st = await getKeyState(k.provider, k.key);
    if (st?.status === 'disabled') continue;
    if (st && st.cooldownUntil > now) continue;
    active.push(k);
  }
  return active;
}

export async function addRouterKey(
  provider: RouterProvider,
  key: string,
  projectId?: string,
  ownerKey?: string | null,
): Promise<{ id: string }> {
  const clean = key.trim();
  if (!clean) throw new Error('API key is required');
  const stored = await readStoredKeys();
  const id = `dashboard-${provider}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  stored.push({
    id,
    provider,
    key: clean,
    projectId: projectId || undefined,
    addedBy: ownerKey ?? null,
    createdAt: Date.now(),
  });
  await writeStoredKeys(stored);
  if (projectId) {
    await setProjectId(provider, clean, projectId).catch(() => {});
  }
  return { id };
}

export async function removeRouterKey(
  id: string,
  ownerKey?: string | null,
): Promise<'removed' | 'not-found' | 'forbidden'> {
  if (!id || id.startsWith('env-')) return 'not-found';
  const stored = await readStoredKeys();
  const idx = stored.findIndex((k) => k.id === id);
  if (idx < 0) return 'not-found';
  const target = stored[idx];
  if (ownerKey && !ownerMatches(target.addedBy ?? 'legacy', ownerKey)) {
    return 'forbidden';
  }
  stored.splice(idx, 1);
  await writeStoredKeys(stored);
  return 'removed';
}

export async function routerKeyStatus(ownerKey?: string | null): Promise<RouterKeyStatusRow[]> {
  const keys = await allRouterKeys(ownerKey);
  const now = Date.now();
  const rows: RouterKeyStatusRow[] = [];
  for (const k of keys) {
    const st = await getKeyState(k.provider, k.key);
    const projectId = k.projectId || (await getProjectId(k.provider, k.key)) || undefined;
    const overProvider = await isProviderOverDailyBudget(k.provider);
    const overProject = await isProjectOverDailyBudget(k.provider, k.key);
    const overKey = await isKeyOverDailyBudget(k.provider, k.key);
    let status: RouterKeyStatusRow['status'] = 'active';
    let limitLabel = st?.limitLabel;
    if (st?.status === 'disabled') {
      status = 'disabled';
    } else if (overProvider || overProject || overKey) {
      status = 'limited';
      limitLabel = limitLabel || 'gate daily budget';
    } else if (st && st.cooldownUntil > now) {
      status = 'cooldown';
    }
    rows.push({
      id: k.id,
      provider: k.provider,
      source: k.source === 'env' ? 'env' : 'dashboard',
      projectId,
      status,
      limitLabel,
      disabledReason: st?.disabledReason ?? undefined,
      usesToday: st?.usesToday ?? 0,
      totalRequests: st?.totalRequests ?? 0,
      cooldownUntil: st?.cooldownUntil ?? 0,
      fingerprintPrefix: k.fingerprintPrefix,
    });
  }
  return rows;
}

export async function routerKeyCounts(ownerKey?: string | null): Promise<{ gemini: number; groq: number; openrouter: number; total: number }> {
  const keys = await allRouterKeys(ownerKey);
  const counts = { gemini: 0, groq: 0, openrouter: 0, total: keys.length };
  for (const k of keys) {
    counts[k.provider] += 1;
  }
  return counts;
}
