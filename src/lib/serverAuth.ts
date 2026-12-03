import { isRecord, type PairingEntry } from './types.ts';

const TOKEN_STORAGE_KEY = 'nexus_server_token';
const PAIRING_STORAGE_KEY = 'nexus_pairing_id';

type AuthLockListener = (locked: boolean) => void;
const authLockListeners = new Set<AuthLockListener>();

export function subscribeAuthLock(fn: AuthLockListener): () => void {
  authLockListeners.add(fn);
  return () => {
    authLockListeners.delete(fn);
  };
}

export function notifyAuthLock(locked: boolean): void {
  for (const fn of authLockListeners) {
    try {
      fn(locked);
    } catch {
      /* ignore listener error */
    }
  }
}

export function getStoredToken(): string {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

export function setStoredToken(token: string): void {
  try {
    if (token) {
      localStorage.setItem(TOKEN_STORAGE_KEY, token.trim());
    } else {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    /* ignore storage error */
  }
}

export function clearStoredToken(): void {
  setStoredToken('');
  setOwnPairingId('');
}

export function getOwnPairingId(): string {
  try {
    return localStorage.getItem(PAIRING_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

export function setOwnPairingId(id: string): void {
  try {
    if (id) {
      localStorage.setItem(PAIRING_STORAGE_KEY, id.trim());
    } else {
      localStorage.removeItem(PAIRING_STORAGE_KEY);
    }
  } catch {
    /* ignore storage error */
  }
}

export function authHeaders(extra?: HeadersInit): Headers {
  const headers = new Headers(extra);
  const token = getStoredToken();
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  const pairingId = getOwnPairingId();
  if (pairingId && !headers.has('x-nexus-pairing')) {
    headers.set('x-nexus-pairing', pairingId);
  }
  return headers;
}

export async function apiFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const headers = authHeaders(init.headers);
  const res = await fetch(input, {
    ...init,
    headers,
    credentials: 'include',
  });
  if (res.status === 401 && !input.startsWith('/api/auth/')) {
    notifyAuthLock(true);
  }
  return res;
}

export interface PairDetailedResult {
  ok: boolean;
  pairingId: string | null;
  isOwner: boolean;
  error?: string;
}

export async function pairServerTokenDetailed(token: string): Promise<PairDetailedResult> {
  const clean = token.trim();
  if (!clean) {
    return { ok: false, pairingId: null, isOwner: false, error: 'Server auth token is required.' };
  }
  const res = await fetch('/api/auth/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ token: clean }),
  });
  const data: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const err = isRecord(data) && typeof data.error === 'string' ? data.error : `Authentication failed (${String(res.status)})`;
    return { ok: false, pairingId: null, isOwner: false, error: err };
  }
  const pairingId = isRecord(data) && typeof data.pairingId === 'string' ? data.pairingId : null;
  const isOwner = isRecord(data) && data.isOwner === true;
  setStoredToken(clean);
  if (pairingId) setOwnPairingId(pairingId);
  notifyAuthLock(false);
  return { ok: true, pairingId, isOwner };
}

export async function unpairServerToken(): Promise<void> {
  try {
    await apiFetch('/api/auth/unpair', { method: 'POST' });
  } catch {
    /* ignore */
  }
  clearStoredToken();
  notifyAuthLock(true);
}

export interface OwnPairingStatus {
  pairingId: string | null;
  isOwner: boolean;
}

export async function fetchOwnPairingStatus(): Promise<OwnPairingStatus> {
  const res = await apiFetch('/api/auth/me');
  if (!res.ok) {
    return { pairingId: null, isOwner: false };
  }
  const data: unknown = await res.json().catch(() => null);
  const pairingId = isRecord(data) && typeof data.pairingId === 'string' ? data.pairingId : null;
  const isOwner = isRecord(data) && data.isOwner === true;
  if (pairingId) setOwnPairingId(pairingId);
  return { pairingId, isOwner };
}

export async function fetchPairings(): Promise<PairingEntry[]> {
  const res = await apiFetch('/api/auth/pairings');
  if (res.status === 403) {
    throw new Error('not-owner');
  }
  if (!res.ok) {
    const d: unknown = await res.json().catch(() => null);
    const msg = isRecord(d) && typeof d.error === 'string' ? d.error : 'Failed to load pairings';
    throw new Error(msg);
  }
  const data: unknown = await res.json().catch(() => null);
  if (!isRecord(data) || !Array.isArray(data.pairings)) return [];
  const out: PairingEntry[] = [];
  for (const item of data.pairings) {
    if (!isRecord(item) || typeof item.id !== 'string') continue;
    out.push({
      id: item.id,
      isOwner: item.isOwner === true,
      createdAt: typeof item.createdAt === 'number' ? item.createdAt : Date.now(),
      lastSeenAt: typeof item.lastSeenAt === 'number' ? item.lastSeenAt : Date.now(),
      revoked: item.revoked === true,
    });
  }
  return out;
}

export async function adoptPairing(id: string): Promise<PairingEntry[]> {
  const res = await apiFetch(`/api/auth/pairings/${encodeURIComponent(id)}/adopt-owner`, {
    method: 'POST',
  });
  if (res.status === 403) {
    throw new Error('not-owner');
  }
  if (!res.ok) {
    const d: unknown = await res.json().catch(() => null);
    const msg = isRecord(d) && typeof d.error === 'string' ? d.error : 'Failed to adopt pairing';
    throw new Error(msg);
  }
  const data: unknown = await res.json().catch(() => null);
  if (!isRecord(data) || !Array.isArray(data.pairings)) return [];
  return data.pairings
    .filter((item): item is Record<string, unknown> & { id: string } => isRecord(item) && typeof item.id === 'string')
    .map((item) => ({
      id: item.id,
      isOwner: item.isOwner === true,
      createdAt: typeof item.createdAt === 'number' ? item.createdAt : Date.now(),
      lastSeenAt: typeof item.lastSeenAt === 'number' ? item.lastSeenAt : Date.now(),
      revoked: item.revoked === true,
    }));
}

export async function revokePairing(id: string): Promise<void> {
  const res = await apiFetch(`/api/auth/pairings/${encodeURIComponent(id)}/revoke`, {
    method: 'POST',
  });
  if (res.status === 403) {
    throw new Error('not-owner');
  }
  if (!res.ok) {
    const d: unknown = await res.json().catch(() => null);
    const msg = isRecord(d) && typeof d.error === 'string' ? d.error : 'Failed to revoke pairing';
    throw new Error(msg);
  }
}
