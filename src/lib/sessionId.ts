// Unguessable session ids (R3 S01 M-4, audit M-2): the old
// `session_<Date.now()>` shape was enumerable — a second pairing
// could spray near-future ids and first-claim-wins would hand it the
// owner's next chat before the owner opened it. 128-bit random, same
// shape as pairing ids.
export function newSessionId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `session_${crypto.randomUUID().replace(/-/g, '')}`;
    }
  } catch { /* fall through to getRandomValues */ }
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      return `session_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
    }
  } catch { /* fall through to Math.random */ }
  let out = '';
  for (let i = 0; i < 32; i++) out += Math.floor(Math.random() * 16).toString(16);
  return `session_${out}`;
}
