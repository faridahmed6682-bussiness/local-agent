import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App.tsx';
import ServerLock from './components/ServerLock.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import { installServerAuthFetch } from './lib/serverAuth.ts';
import './index.css';

registerSW({ immediate: true });

// Server lock (bug-hunt 2026-11-29): attach the per-install token to every
// same-origin /api/* fetch, and pop the lock screen on a 401.
installServerAuthFetch();

// Top-level error boundary (C-HIGH-2): a bad message render must never
// whitescreen the whole app again.
createRoot(document.getElementById('root')!).render(<ErrorBoundary><App /><ServerLock /></ErrorBoundary>);
