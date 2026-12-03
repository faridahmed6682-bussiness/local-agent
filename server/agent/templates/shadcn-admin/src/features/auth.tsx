import { useState, type SyntheticEvent } from 'react';
import { LogOut, ShieldCheck } from 'lucide-react';
import type { User } from 'firebase/auth';
import { isFirebaseConfigured, signInAccount, signOutAccount, signUpAccount } from '../lib/firebase';

interface AuthViewProps {
  user: User | null;
}

export function AuthView({ user }: AuthViewProps) {
  const [mode, setMode] = useState<'signin' | 'signup'>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: SyntheticEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    if (!email.trim() || password.length < 6) {
      setError('Provide a valid email and at least 6 password characters.');
      return;
    }
    setBusy(true);
    try {
      if (mode === 'signin') {
        await signInAccount(email, password);
      } else {
        await signUpAccount(email, password);
      }
      setPassword('');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Authentication failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="max-w-md rounded-xl border border-slate-800 bg-slate-900/70 p-5">
      <div className="flex items-center gap-2">
        <ShieldCheck className="h-5 w-5 text-emerald-400" />
        <h2 className="text-base font-semibold text-white">Firebase Authentication</h2>
      </div>

      {!isFirebaseConfigured ? (
        <p className="mt-3 text-sm text-amber-300">
          Firebase environment variables are not configured yet. Set VITE_FIREBASE_* keys to enable sign-in and Firestore persistence.
        </p>
      ) : user ? (
        <div className="mt-4 space-y-4">
          <div className="rounded-lg border border-slate-800 bg-slate-950 p-3 text-sm">
            <p className="text-xs text-slate-400">Signed in as</p>
            <p className="font-medium text-white">{user.email ?? user.uid}</p>
          </div>
          <button
            type="button"
            onClick={() => { void signOutAccount(); }}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-700 px-3.5 py-2 text-sm text-slate-200 hover:bg-slate-800"
          >
            <LogOut className="h-4 w-4" />
            Sign Out
          </button>
        </div>
      ) : (
        <form onSubmit={(e) => { void handleSubmit(e); }} className="mt-4 space-y-3">
          <div className="flex gap-2 rounded-lg border border-slate-800 bg-slate-950 p-1">
            <button
              type="button"
              onClick={() => { setMode('signin'); }}
              className={`flex-1 rounded-md py-1.5 text-xs font-medium ${
                mode === 'signin' ? 'bg-slate-800 text-white' : 'text-slate-400'
              }`}
            >
              Sign In
            </button>
            <button
              type="button"
              onClick={() => { setMode('signup'); }}
              className={`flex-1 rounded-md py-1.5 text-xs font-medium ${
                mode === 'signup' ? 'bg-slate-800 text-white' : 'text-slate-400'
              }`}
            >
              Create Account
            </button>
          </div>

          <div>
            <label htmlFor="auth-email" className="mb-1 block text-xs text-slate-300">
              Email
            </label>
            <input
              id="auth-email"
              type="email"
              required
              value={email}
              onChange={(e) => { setEmail(e.target.value); }}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none"
            />
          </div>

          <div>
            <label htmlFor="auth-password" className="mb-1 block text-xs text-slate-300">
              Password
            </label>
            <input
              id="auth-password"
              type="password"
              required
              minLength={6}
              value={password}
              onChange={(e) => { setPassword(e.target.value); }}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none"
            />
          </div>

          {error && <p className="text-xs text-rose-400">{error}</p>}

          <button
            type="submit"
            disabled={busy}
            className="w-full rounded-lg bg-emerald-500 py-2 text-sm font-medium text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
          >
            {busy ? 'Authenticating...' : mode === 'signin' ? 'Sign In' : 'Create Account'}
          </button>
        </form>
      )}
    </section>
  );
}
