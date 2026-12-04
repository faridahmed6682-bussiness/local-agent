import { useEffect, useState } from 'react';
import { getServerToken, pairServerToken } from '../lib/serverAuth.ts';

// Server-lock screen (bug-hunt 2026-11-29: /api/* requires the per-install
// token — see server/auth.ts). Shown when no token is stored, or when any
// /api call answers 401 SERVER_AUTH_REQUIRED. The user pastes the token
// ONCE — it is printed in the server log at every boot (`[auth] SERVER
// TOKEN: ...`, Render dashboard -> Logs) or set as the SERVER_AUTH_TOKEN
// env var. After pairing, the page reloads and everything works.
export default function ServerLock() {
  const [visible, setVisible] = useState(false);
  // R3 S01 C-1/M-6: pre-fill with the stored token when one exists —
  // re-pairing (e.g. after a redeploy wiped the pairing registry, or
  // when an owner-only action 403s) is then one tap, with no
  // copy-paste of the long token on the phone.
  const [token, setToken] = useState(() => getServerToken());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!getServerToken()) setVisible(true);
    const onRequired = () => { setVisible(true); };
    window.addEventListener('nexus:auth-required', onRequired);
    return () => { window.removeEventListener('nexus:auth-required', onRequired); };
  }, []);

  if (!visible) return null;

  const unlock = async () => {
    if (!token.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      const ok = await pairServerToken(token);
      if (ok) {
        window.location.reload();
        return;
      }
      setError('ভুল টোকেন — আবার চেষ্টা করুন। (Wrong token — try again.)');
    } catch {
      setError('সার্ভারে পৌঁছানো যায়নি — সার্ভার চালু আছে কি না দেখুন। (Could not reach the server.)');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[200] flex items-center justify-center bg-slate-950/90 p-4 backdrop-blur-sm">
      <div className="w-full max-w-md rounded-3xl border border-slate-800 bg-slate-900 p-6 shadow-2xl">
        <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-600/20 text-2xl">🔒</div>
        <h2 className="text-lg font-bold text-white">সার্ভার লক করা আছে</h2>
        <p className="mt-1 text-sm leading-relaxed text-slate-400">
          নিরাপত্তার জন্য এই সার্ভারের API এখন একটি টোকেন চায়। টোকেনটি একবার বসালেই হবে — ব্রাউজারেই থেকে যাবে।
        </p>
        <p className="mt-2 text-xs leading-relaxed text-slate-500">
          টোকেন কোথায় পাবেন: Render dashboard → Logs-এ সার্ভার চালুর সময় <span className="font-mono text-slate-300">[auth] SERVER TOKEN:</span> লাইনে দেখা যায়। স্থায়ী সমাধান: Render env vars-এ <span className="font-mono text-slate-300">SERVER_AUTH_TOKEN</span> সেট করুন।
        </p>
        <input
          type="password"
          value={token}
          onChange={(e) => { setToken(e.target.value); }}
          onKeyDown={(e) => { if (e.key === 'Enter') void unlock(); }}
          placeholder="টোকেনটি এখানে বসান (paste the server token)"
          className="mt-4 w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-sm text-slate-100 outline-none placeholder:text-slate-600 focus:border-indigo-500"
          autoFocus
        />
        {error && <p className="mt-2 text-xs text-rose-400">{error}</p>}
        <button
          onClick={() => { void unlock(); }}
          disabled={busy || !token.trim()}
          className="mt-4 w-full rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
        >
          {busy ? 'যাচাই হচ্ছে…' : 'আনলক করুন'}
        </button>
      </div>
    </div>
  );
}
