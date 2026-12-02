/**
 * Preview share URL (Phase 6, H3) — pure, no DOM, unit-tested in node.
 *
 * Only a session-scoped preview is shareable. The shared
 * `/projects/index.html` fallback is not a real site, and without a
 * session there is nothing to share — both return null so the UI shows
 * the honest "no preview yet" state instead of a QR code for a
 * placeholder URL. A QR code is only ever rendered for the URL this
 * function returns.
 */
export function buildPreviewShareUrl(
  origin: string,
  previewUrl: string,
  sessionId: string | null,
): string | null {
  if (!sessionId) return null;
  const base = origin.replace(/\/$/, '');
  const trimmed = (previewUrl || '').trim();
  // No usable preview path yet — the session's own index is the real URL.
  if (!trimmed || trimmed === '/projects/index.html') {
    return `${base}/projects/${sessionId}/index.html`;
  }
  // Already absolute (e.g. a deployed Render URL) — use as-is.
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  const path = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return `${base}${path}`;
}
