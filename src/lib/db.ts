import { ActionStep } from '../types/secrets';

export interface ChatSession {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: any[];
  mode?: string;
  generatedHtml?: string;
  previewUrl?: string;
}

export interface Checkpoint {
  /** Keyed by session id — one checkpoint per session (latest wins). */
  id: string;
  savedAt: number;
  messages: any[];
  currentSessionHtml: string | null;
  modifiedFiles: string[];
  actionSteps: ActionStep[];
}

const DB_NAME = 'nexus_ai_studio_db';
const DB_VERSION = 2;
const STORE_NAME = 'sessions';
const CHECKPOINT_STORE = 'checkpoints';

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof window === 'undefined' || !window.indexedDB) {
      reject(new Error('IndexedDB not supported in this environment'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event: any) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        store.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
      // v2: checkpoints — one saved snapshot per session (C-MED-9).
      if (!db.objectStoreNames.contains(CHECKPOINT_STORE)) {
        db.createObjectStore(CHECKPOINT_STORE, { keyPath: 'id' });
      }
    };

    request.onsuccess = () => { resolve(request.result); };
    request.onerror = () => { reject(request.error); };
  });
}

export async function getAllSessions(): Promise<ChatSession[]> {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, 'readonly');
      const store = transaction.objectStore(STORE_NAME);
      const request = store.getAll();

      request.onsuccess = () => {
        const results: ChatSession[] = request.result || [];
        // Sort descending by updatedAt
        results.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        resolve(results);
      };
      request.onerror = () => { reject(request.error); };
    });
  } catch (err) {
    console.warn('IndexedDB getAllSessions failed, falling back to localStorage:', err);
    try {
      const raw = localStorage.getItem('nexus_sessions_fallback');
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  }
}

export async function getSession(id: string): Promise<ChatSession | null> {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, 'readonly');
      const store = transaction.objectStore(STORE_NAME);
      const request = store.get(id);

      request.onsuccess = () => { resolve(request.result || null); };
      request.onerror = () => { reject(request.error); };
    });
  } catch (err) {
    console.warn('IndexedDB getSession failed, checking fallback:', err);
    try {
      const all = await getAllSessions();
      return all.find(s => s.id === id) || null;
    } catch {
      return null;
    }
  }
}

export async function saveSession(session: ChatSession): Promise<void> {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, 'readwrite');
      const store = transaction.objectStore(STORE_NAME);
      const request = store.put(session);

      request.onsuccess = () => { resolve(); };
      request.onerror = () => { reject(request.error); };
    });
  } catch (err) {
    console.warn('IndexedDB saveSession failed, saving to fallback:', err);
    try {
      const all = await getAllSessions();
      const idx = all.findIndex(s => s.id === session.id);
      if (idx >= 0) {
        all[idx] = session;
      } else {
        all.unshift(session);
      }
      localStorage.setItem('nexus_sessions_fallback', JSON.stringify(all));
    } catch {}
  }
}

export async function deleteSession(id: string): Promise<void> {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, 'readwrite');
      const store = transaction.objectStore(STORE_NAME);
      const request = store.delete(id);

      request.onsuccess = () => { resolve(); };
      request.onerror = () => { reject(request.error); };
    });
  } catch (err) {
    console.warn('IndexedDB deleteSession failed:', err);
    try {
      const all = await getAllSessions();
      const filtered = all.filter(s => s.id !== id);
      localStorage.setItem('nexus_sessions_fallback', JSON.stringify(filtered));
    } catch {}
  }
}

/** Duplicate a session under a new id ("remix this project", Step 14).
 * The server clone endpoint copies projects/<id>/ + the stored chat; this
 * copies the IndexedDB session so the remix opens as its own chat. */
export async function duplicateSession(source: ChatSession, newId: string, newTitle?: string): Promise<ChatSession> {
  const copy: ChatSession = {
    ...source,
    id: newId,
    title: newTitle || `Copy of ${source.title || 'Untitled Project'}`,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  await saveSession(copy);
  return copy;
}

/** Save a checkpoint snapshot for a session (C-MED-9): the chat, the
 * current HTML, modified files and action steps — restorable later via
 * getCheckpoint. Overwrites the previous checkpoint for this session. */
export async function saveCheckpoint(cp: Checkpoint): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(CHECKPOINT_STORE, 'readwrite');
    const request = transaction.objectStore(CHECKPOINT_STORE).put(cp);
    request.onsuccess = () => { resolve(); };
    request.onerror = () => { reject(request.error); };
  });
}

export async function getCheckpoint(sessionId: string): Promise<Checkpoint | null> {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(CHECKPOINT_STORE, 'readonly');
      const request = transaction.objectStore(CHECKPOINT_STORE).get(sessionId);
      request.onsuccess = () => { resolve(request.result || null); };
      request.onerror = () => { reject(request.error); };
    });
  } catch {
    return null;
  }
}

export function generateSessionTitle(prompt: string): string {
  const clean = (prompt || '').trim().replace(/^["']|["']$/g, '');
  if (!clean) return 'New Canvas';
  if (clean.length <= 32) return clean;
  return clean.slice(0, 32) + '...';
}

export function extractHtmlFromChatMessages(messages: any[]): string | null {
  if (!Array.isArray(messages)) return null;

  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === 'model') {
      const text = m.parts?.[0]?.text || '';
      // Look for ```html ... ```
      const htmlBlockMatch = text.match(/```html\s*([\s\S]*?)```/i);
      if (htmlBlockMatch && htmlBlockMatch[1] && htmlBlockMatch[1].length > 40) {
        return htmlBlockMatch[1].trim();
      }
      // Look for full <!DOCTYPE html> ... </html>
      const docTypeMatch = text.match(/<!DOCTYPE\s+html[\s\S]*?<\/html>/i);
      if (docTypeMatch && docTypeMatch[0]) {
        return docTypeMatch[0].trim();
      }
      // Look for <html> ... </html>
      const htmlTagMatch = text.match(/<html[\s\S]*?<\/html>/i);
      if (htmlTagMatch && htmlTagMatch[0]) {
        return htmlTagMatch[0].trim();
      }
    }
  }
  return null;
}
