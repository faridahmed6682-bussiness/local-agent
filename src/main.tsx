import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import './index.css';

registerSW({ immediate: true });

// SERVER LOCK REMOVED (2026-12-05, user order): no lock screen and
// no auth fetch wrapper — /api/* is public, no token is attached.

// Top-level error boundary (C-HIGH-2): a bad message render must never
// whitescreen the whole app again.
const rootEl = document.getElementById('root');
if (!rootEl) throw new Error('Root element #root not found');
createRoot(rootEl).render(<ErrorBoundary><App /></ErrorBoundary>);
