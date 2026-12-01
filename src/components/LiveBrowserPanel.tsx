import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Globe, Hand, Bot, X, RefreshCw, AlertTriangle, MousePointerClick, Keyboard, Maximize2, Minimize2, ChevronDown, Plus, CornerDownLeft, Send, StretchHorizontal, ArrowRight, ArrowLeft, RotateCw } from 'lucide-react';
import { cn } from '../lib/utils';
import { GoogleCookieImport } from './GoogleCookieImport';

export interface LiveBrowserSession {
  id: string;
  url?: string;
  /** Phase 2: navigation-history state (from GET /api/browser/live/history).
   * Undefined = not fetched yet — the back/forward buttons stay disabled
   * until the first fetch answers, so they never promise a dead click. */
  canGoBack?: boolean;
  canGoForward?: boolean;
}

/** Functional tabs updater (C-MED-8): the panel upserts against the latest
 * tabs, so an agent-opened tab can't be dropped by a stale prop snapshot
 * after an awaited network call. The parent passes its setState directly. */
export type LiveBrowserTabsUpdater = (prev: LiveBrowserSession[]) => LiveBrowserSession[];

/** The worker pool holds 4 browser contexts — a 5th live tab has none. */
export const MAX_LIVE_TABS = 4;

const POOL_FULL_MSG = 'The live browser already has 4 tabs open — close a tab first, then try again.';

interface LiveBrowserPanelProps {
  /** Live tabs open in the panel (max 4); [] = no session yet. */
  tabs: LiveBrowserSession[];
  /** Which tab is visible. */
  activeTabId: string | null;
  /** Accepts a functional updater (C-MED-8) — tab changes upsert against
   * the latest state, never a stale prop snapshot. */
  onTabsChange: (tabs: LiveBrowserSession[] | LiveBrowserTabsUpdater) => void;
  onActiveTabChange: (id: string | null) => void;
  /** Called when the user takes over — the parent stops the agent turn. */
  onTakeOver: () => void;
  /** True while an agent turn is running (Send/Stop state). */
  isAgentRunning: boolean;
  /** 'full' = the Browser tab; 'mini' = compact inline panel inside chat. */
  variant?: 'full' | 'mini';
  /** Mini only: open the full Browser tab (same session). */
  onExpand?: () => void;
  /** Mini only: hide the mini panel (the session keeps running). */
  onCollapse?: () => void;
}

type StreamStatus = 'idle' | 'connecting' | 'waking' | 'live' | 'error' | 'stalled';

/** Backoff between stream reconnect attempts while the worker wakes up:
 * 5 s, 15 s, 30 s — 3 attempts, ~50 s of retries on top of the server's
 * own wake-wait, before the hard "Stream error" appears. */
const WAKE_RETRY_DELAYS_MS = [5000, 15000, 30000];
const MAX_WAKE_RETRIES = WAKE_RETRY_DELAYS_MS.length;

/** Phase 2: how often the panel reports its open tabs for keep-alive
 * (server touches each with one frame per 5 min) and how often it
 * refreshes the active tab's navigation history (link clicks move the
 * page without the panel noticing). */
const KEEPALIVE_REPORT_MS = 5 * 60 * 1000;
const HISTORY_REFRESH_MS = 30 * 1000;

/** One message from the live-browser SSE stream. */
interface LiveStreamMessage {
  type?: string;
  image?: string;
  width?: number;
  height?: number;
  error?: string;
  /** Phase 2: the worker session is gone (idle timeout / 60-min max
   * life / worker restart) — the panel shows Restore, not wake-retry. */
  sessionGone?: boolean;
}

/** One message from the worker screencast WebSocket (via the site proxy):
 * `hello` on subscribe, `frame` with base64 JPEG data, `pong` to pings. */
interface LiveWsMessage {
  type?: string;
  data?: string;
  sessionId?: string;
  width?: number;
  height?: number;
  paused?: boolean;
  ts?: number;
}

/** Payload sent to the worker for one user input action on the live page. */
type LiveInputEvent =
  | { type: 'click'; x: number; y: number; button: 'left' | 'right' }
  | { type: 'key'; key: string }
  | { type: 'scroll'; x: number; y: number; deltaX: number; deltaY: number }
  | { type: 'type'; text: string };

/** JSON body returned by the live-browser API endpoints. */
type LiveApiResponse = Record<string, unknown>;

async function postLive(path: string, body: Record<string, unknown>): Promise<LiveApiResponse> {
  const res = await fetch(`/api/browser/live/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as LiveApiResponse | null;
  if (!res.ok) {
    const errMsg = typeof json?.error === 'string' ? json.error : undefined;
    throw new Error(errMsg || `Live browser ${path} failed (${String(res.status)})`);
  }
  return json ?? {};
}

/** Short tab label: the site's hostname, else "Tab N". */
function tabTitle(tab: LiveBrowserSession, index: number): string {
  try {
    const host = new URL(tab.url || '').hostname.replace(/^www\./, '');
    if (host) return host;
  } catch { /* fall through */ }
  return tab.url ? tab.url.slice(0, 18) : `Tab ${String(index + 1)}`;
}

/**
 * Live Browser tab — a Muse-like screencast of the shared live pages, now
 * with up to 4 tabs. Only the ACTIVE tab streams frames (one EventSource
 * at a time, same load as the old single tab); switching tabs reconnects
 * the stream and the first frame arrives immediately. Each tab keeps its
 * own session, URL and Take over state; closing a tab closes its worker
 * session. Taking over pauses the active tab's worker session AND stops
 * the agent turn (via onTakeOver); giving back resumes it so the
 * next agent message can drive it. The agent drives ONE tab at a time —
 * it acts on a tab, then the next (round-robin), never two at once.
 */
export const LiveBrowserPanel: React.FC<LiveBrowserPanelProps> = ({
  tabs,
  activeTabId,
  onTabsChange,
  onActiveTabChange,
  onTakeOver,
  isAgentRunning,
  variant = 'full',
  onExpand,
  onCollapse,
}) => {
  const [frame, setFrame] = useState<string | null>(null);
  const [frameSize, setFrameSize] = useState<{ w: number; h: number } | null>(null);
  const [status, setStatus] = useState<StreamStatus>('idle');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  // Take over is per tab — the worker pauses sessions individually.
  const [takenOverById, setTakenOverById] = useState<Record<string, boolean>>({});
  const [urlInput, setUrlInput] = useState('');
  const [typeText, setTypeText] = useState('');
  const [starting, setStarting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  // Phase 2: the worker session died (idle timeout / 60-min max life /
  // worker restart) — the frame is dead, not sleeping. Show Restore
  // instead of the wake-retry loop: a dead session cannot be woken back.
  const [sessionGone, setSessionGone] = useState(false);
  // Phase 2: a back/forward/reload round-trip is in flight.
  const [navBusy, setNavBusy] = useState(false);
  // Bumps to re-run the stream effect (Restart session button).
  const [streamNonce, setStreamNonce] = useState(0);
  // Fit-width zoom: the frame fills the panel width (top-anchored, pan by
  // drag/wheel) instead of letterboxed object-contain.
  const [fitWidth, setFitWidth] = useState(false);
  // View mode only: floating type row (the bottom bar is hidden there).
  const [showViewType, setShowViewType] = useState(false);
  // Touch-drag state: a finger drag scrolls the page (native-browser feel);
  // a tap (no real movement) clicks. The click is deferred until pointerup
  // for touch pointers only — mouse/pen keep the immediate click.
  const touchDragRef = useRef<{
    startClientX: number; startClientY: number;
    lastClientX: number; lastClientY: number;
    moved: boolean; startPageX: number; startPageY: number;
  } | null>(null);
  const lastTouchScrollAtRef = useRef(0);
  // Wake-retry bookkeeping: how many reconnect attempts the current
  // connect has used while the worker wakes up, and the pending retry
  // timer (cleared on tab change / unmount so a dead tab never reconnects).
  // The budget belongs to a tab, not to an effect run — a nonce-bump
  // retry must NOT reset it, or retries would never be exhausted.
  const wakeAttemptRef = useRef(0);
  const wakeBudgetTabRef = useRef<string | null>(null);
  const wakeRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Esc exits fullscreen.
  useEffect(() => {
    if (!isFullscreen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setIsFullscreen(false); };
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('keydown', onKey); };
  }, [isFullscreen]);
  const frameWrapRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const hadFrameRef = useRef(false);
  // C-LOW-14: timestamp of the last frame received — the watchdog below
  // uses it to spot a frozen stream (frames stop but the badge says Live).
  const lastFrameAtRef = useRef(0);
  // Phase 2: latest active-tab id + tab list for async callbacks (a
  // late history/keep-alive response must not act on a tab the user
  // already left) and for the keep-alive interval, which reads the ref
  // so it doesn't re-subscribe on every history refresh.
  const activeTabIdRef = useRef<string | null>(null);
  useEffect(() => { activeTabIdRef.current = activeTabId; }, [activeTabId]);
  const tabsRef = useRef<LiveBrowserSession[]>([]);
  useEffect(() => { tabsRef.current = tabs; }, [tabs]);

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? null;
  const takenOver = activeTabId ? takenOverById[activeTabId] : false;

  // Keep the URL bar in step with the active tab (agent navigations too).
  const activeTabUrl = activeTab?.url || '';
  useEffect(() => {
    setUrlInput(activeTabUrl);
  }, [activeTabId, activeTabUrl]);

  // Restart the live stream after a dead-stream error: clear the stale
  // frame/error and reconnect (new EventSource). If the worker session
  // itself is gone, the stream error carries sessionGone and the panel
  // shows Restore instead (handleRestoreTab reopens the same URL) — a
  // manual restart resets the wake-retry budget too.
  const restartStream = useCallback(() => {
    if (wakeRetryTimerRef.current) {
      clearTimeout(wakeRetryTimerRef.current);
      wakeRetryTimerRef.current = null;
    }
    wakeAttemptRef.current = 0;
    setFrame(null);
    setFrameSize(null);
    hadFrameRef.current = false;
    lastFrameAtRef.current = 0;
    setErrorMsg(null);
    setSessionGone(false);
    setStatus('connecting');
    setStreamNonce((n) => n + 1);
  }, []);

  // Phase 2 — navigation history: where one tab sits in its history
  // (back/forward button state + the URL bar after link clicks).
  // Read-only on the worker, so it answers even while the user drives.
  // Best-effort: a failed fetch leaves the buttons in their last state.
  // A gone session (502 + sessionGone) shows Restore — but only if the
  // tab is still the active one when the answer lands.
  const fetchHistory = useCallback(async (tabId: string): Promise<void> => {
    try {
      const res = await fetch(`/api/browser/live/history?sessionId=${encodeURIComponent(tabId)}`);
      const json = (await res.json().catch(() => ({}))) as LiveApiResponse | null;
      if (!res.ok) {
        if (json?.sessionGone === true && tabId === activeTabIdRef.current) setSessionGone(true);
        return;
      }
      const canGoBack = json?.canGoBack === true;
      const canGoForward = json?.canGoForward === true;
      const url = typeof json?.url === 'string' ? json.url : undefined;
      onTabsChange((prev) => prev.map((t) => (t.id === tabId
        ? { ...t, canGoBack, canGoForward, ...(url ? { url } : {}) }
        : t)));
    } catch {
      /* history is best-effort — the buttons keep their last state */
    }
  }, [onTabsChange]);

  // Phase 2 — keep the back/forward buttons and the URL bar honest:
  // refresh history for the active tab when it changes and every 30 s
  // (link clicks move the page without the panel noticing).
  useEffect(() => {
    if (!activeTabId) return;
    void fetchHistory(activeTabId);
    const timer = setInterval(() => { void fetchHistory(activeTabId); }, HISTORY_REFRESH_MS);
    return () => { clearInterval(timer); };
  }, [activeTabId, fetchHistory]);

  // Phase 2 — background-tab keep-alive: the panel reports every live
  // tab it still has open (active + background) and the server touches
  // each with one frame per 5 min, so a background tab no longer
  // idle-dies after 10 min while the user watches another tab. The
  // server stops entries the client stops reporting (10 min), and the
  // per-session touch stops after 3 failures — never 24/7. The interval
  // reads tabsRef so it doesn't re-subscribe on every history refresh;
  // unmounting the panel clears it (the server then expires the entries).
  useEffect(() => {
    let stopped = false;
    const report = (): void => {
      if (stopped) return;
      const ids = tabsRef.current.map((t) => t.id);
      if (ids.length === 0) return;
      void fetch('/api/browser/live/keepalive', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionIds: ids }),
      }).catch(() => { /* best-effort — the active stream keeps its own tab alive */ });
    };
    report();
    const timer = setInterval(report, KEEPALIVE_REPORT_MS);
    return () => { stopped = true; clearInterval(timer); };
  }, []);

  // Phase 2 — back / forward / reload for the active tab (the agent has
  // matching browser_back / browser_forward / browser_reload tools).
  // The worker reports navigated:false instead of failing at a history
  // bound, and the buttons are disabled there anyway.
  const handleTabAction = useCallback(async (action: 'back' | 'forward' | 'reload'): Promise<void> => {
    if (!activeTab || navBusy) return;
    const tabId = activeTab.id;
    setNavBusy(true);
    try {
      const json = await postLive('action', { sessionId: tabId, action });
      const result = (typeof json.result === 'object' && json.result !== null ? json.result : {}) as LiveApiResponse;
      const url = typeof result.url === 'string' ? result.url : undefined;
      onTabsChange((prev) => prev.map((t) => (t.id === tabId
        ? { ...t, ...(url ? { url } : {}) }
        : t)));
      await fetchHistory(tabId);
    } catch (err) {
      // A gone session surfaces here too (the stream may not have
      // noticed yet) — show Restore instead of a bare error.
      const msg = err instanceof Error ? err.message : '';
      if (/session is gone/i.test(msg)) setSessionGone(true);
    } finally {
      setNavBusy(false);
    }
  }, [activeTab, navBusy, fetchHistory, onTabsChange]);

  // Phase 2 — session restore: the worker session died (idle timeout,
  // 60-min max life, worker restart). Reopen the same URL in a fresh
  // session and swap the dead tab for it — the tab keeps its place in
  // the strip. The old session id is gone for good; the new session
  // starts with a fresh history.
  const handleRestoreTab = useCallback(async (): Promise<void> => {
    if (!activeTab || starting) return;
    const url = activeTab.url || '';
    const oldId = activeTab.id;
    setStarting(true);
    try {
      const json = await postLive('start', { url: url || undefined });
      const sessionId = typeof json.sessionId === 'string' ? json.sessionId : '';
      if (!sessionId) throw new Error('The browser worker did not return a session.');
      const newUrl = typeof json.url === 'string' && json.url ? json.url : url;
      onTabsChange((prev) => prev.map((t) => (t.id === oldId
        ? { id: sessionId, url: newUrl, canGoBack: false, canGoForward: false }
        : t)));
      onActiveTabChange(sessionId);
      setSessionGone(false);
      setErrorMsg(null);
      setFrame(null);
      hadFrameRef.current = false;
      lastFrameAtRef.current = 0;
      setStreamNonce((n) => n + 1);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not restore the live browser tab.');
    } finally {
      setStarting(false);
    }
  }, [activeTab, starting, onTabsChange, onActiveTabChange]);

  // (Re)connect the screencast stream for the ACTIVE tab only, whenever it
  // changes. Inactive tabs fetch no frames. Tries the CDP screencast
  // WebSocket first (change-driven frames, smoother than polling); if the
  // WS is unavailable the panel falls back to the SSE stream — the stream
  // never breaks because the WS is down.
  useEffect(() => {
    setFrame(null);
    setFrameSize(null);
    hadFrameRef.current = false;
    lastFrameAtRef.current = 0;
    setErrorMsg(null);
    setSessionGone(false);
    // New tab: fresh wake-retry budget, no pending retry. A nonce-bump
    // retry re-runs this effect for the SAME tab — it keeps its budget.
    if (wakeBudgetTabRef.current !== activeTabId) {
      wakeBudgetTabRef.current = activeTabId;
      wakeAttemptRef.current = 0;
      if (wakeRetryTimerRef.current) {
        clearTimeout(wakeRetryTimerRef.current);
        wakeRetryTimerRef.current = null;
      }
    }
    if (!activeTabId) {
      setStatus('idle');
      return;
    }
    setStatus('connecting');
    let closed = false;
    let es: EventSource | null = null;
    let ws: WebSocket | null = null;
    let wsOpenTimer: ReturnType<typeof setTimeout> | null = null;
    let fellBack = false;
    // Phase 2: the session is gone (set by onFrameData below). The
    // wake-retry / stalled paths must not fight it — a dead session
    // cannot be woken back, and Restore owns recovery from here.
    let sessionGoneLocal = false;

    // Shared frame handling for both transports.
    const onFrameData = (data: LiveStreamMessage): void => {
      if (data.type === 'frame' && data.image) {
        hadFrameRef.current = true;
        lastFrameAtRef.current = Date.now();
        wakeAttemptRef.current = 0;
        setFrame(data.image);
        if (data.width && data.height) setFrameSize({ w: data.width, h: data.height });
        setStatus('live');
        setErrorMsg(null);
      } else if (data.type === 'error') {
        // Phase 2: the session is gone (idle timeout / 60-min max life /
        // worker restart) — show Restore, not the wake-retry loop. Close
        // the transports now: the SSE route already ended the stream,
        // but EventSource would auto-reconnect and hammer a dead
        // session forever. Restore (not retry) owns recovery.
        if (data.sessionGone) {
          sessionGoneLocal = true;
          setSessionGone(true);
          setStatus('error');
          setErrorMsg(data.error || 'Live browser session is gone.');
          try { es?.close(); } catch { /* already closed */ }
          try { ws?.close(); } catch { /* already closed */ }
        } else {
          setStatus('error');
          setErrorMsg(data.error || 'Live stream failed.');
        }
      }
    };
    // Stream died before any frame arrived: the Render Free worker sleeps
    // after 15 min idle — retry with backoff (5 s / 15 s / 30 s) and show
    // "waking up" instead of the hard error; the error appears only after
    // all retries are exhausted. A retry already scheduled wins — the
    // EventSource auto-reconnect must not stack timers.
    const onNoFrameError = (): void => {
      // Phase 2: the session is gone — no wake-retry. Restore owns recovery.
      if (sessionGoneLocal) {
        setStatus('error');
        setErrorMsg('Live browser session is gone.');
        return;
      }
      if (wakeRetryTimerRef.current) return;
      if (wakeAttemptRef.current < MAX_WAKE_RETRIES) {
        const delay = WAKE_RETRY_DELAYS_MS[wakeAttemptRef.current] ?? 30000;
        wakeAttemptRef.current += 1;
        setStatus('waking');
        setErrorMsg(null);
        wakeRetryTimerRef.current = setTimeout(() => {
          wakeRetryTimerRef.current = null;
          setStreamNonce((n) => n + 1);
        }, delay);
      } else {
        setStatus('error');
        setErrorMsg('Could not connect to the live browser stream. Is the browser worker running?');
      }
    };
    // Frames arrived before, then the stream died — the last frame is now
    // frozen. Mark it stalled (never leave a "Live" badge on a frozen
    // frame); the next frame heals it back to live.
    const onStalled = (): void => {
      // Phase 2: the session is gone — the stalled overlay's Restore
      // button owns recovery, not the Restart path.
      if (sessionGoneLocal) {
        setStatus('error');
        setErrorMsg('Live browser session is gone.');
        return;
      }
      setStatus('stalled');
      setErrorMsg('Stream stalled — the live picture stopped updating. Restart to reconnect.');
    };
    const startSse = (): void => {
      if (closed) return;
      const source = new EventSource(`/api/browser/live/stream?sessionId=${encodeURIComponent(activeTabId)}`);
      es = source;
      source.onmessage = (ev) => {
        try {
          onFrameData(JSON.parse(String(ev.data)) as LiveStreamMessage);
        } catch {
          /* ignore malformed frames */
        }
      };
      source.onerror = () => {
        // EventSource auto-reconnects; only surface an error if no frame
        // ever arrived, otherwise keep showing the last frame.
        if (!hadFrameRef.current) onNoFrameError();
        else onStalled();
      };
    };
    const startWs = (): void => {
      if (closed) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const socket = new WebSocket(`${proto}//${window.location.host}/api/browser/live/stream-ws?sessionId=${encodeURIComponent(activeTabId)}`);
      ws = socket;
      // WS never opened (worker down, proxy unreachable): fall back to
      // SSE instead of hanging — the wake-retry budget owns the error.
      wsOpenTimer = setTimeout(() => {
        if (!hadFrameRef.current && !fellBack) {
          fellBack = true;
          try {
            socket.close();
          } catch {
            /* already closed */
          }
          startSse();
        }
      }, 8000);
      socket.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as LiveWsMessage;
          if (msg.type === 'hello') {
            if (msg.width && msg.height) setFrameSize({ w: msg.width, h: msg.height });
            return;
          }
          if (msg.type === 'frame' && msg.data) {
            onFrameData({ type: 'frame', image: `data:image/jpeg;base64,${msg.data}`, width: msg.width, height: msg.height });
          }
          // 'pong' and anything else: ignore.
        } catch {
          /* ignore malformed frames */
        }
      };
      socket.onerror = () => {
        if (!hadFrameRef.current && !fellBack) {
          fellBack = true;
          startSse();
        } else if (hadFrameRef.current) {
          onStalled();
        }
      };
      socket.onclose = () => {
        if (closed) return;
        if (!hadFrameRef.current && !fellBack) {
          fellBack = true;
          startSse();
        } else if (hadFrameRef.current) {
          onStalled();
        }
      };
    };
    startWs();
    return () => {
      closed = true;
      if (wsOpenTimer) clearTimeout(wsOpenTimer);
      if (wakeRetryTimerRef.current) {
        clearTimeout(wakeRetryTimerRef.current);
        wakeRetryTimerRef.current = null;
      }
      try {
        ws?.close();
      } catch {
        /* already closed */
      }
      es?.close();
    };
  }, [activeTabId, streamNonce]);

  // C-LOW-14: frame-age watchdog — even without an EventSource error, a
  // stream that stops sending frames for 10 s is stalled, not live.
  useEffect(() => {
    if (status !== 'live') return;
    const t = setInterval(() => {
      if (Date.now() - lastFrameAtRef.current > 10000) {
        setStatus('stalled');
        setErrorMsg('Stream stalled — no new frames for 10s. Restart to reconnect.');
        // Phase 2: a stall can mean the session died (60-min cap while
        // watching) — probe history; a gone session shows Restore in
        // the stalled overlay instead of Restart.
        if (activeTabId) void fetchHistory(activeTabId);
      }
    }, 5000);
    return () => { clearInterval(t); };
  }, [status, activeTabId, fetchHistory]);

  const sendInput = useCallback(async (event: LiveInputEvent) => {
    if (!activeTabId) return;
    try {
      await postLive('input', { sessionId: activeTabId, ...event });
    } catch (err) {
      console.warn('Live browser input failed:', err);
    }
  }, [activeTabId]);

  // While the agent is driving, only Take over unlocks user input — the
  // user's clicks must never race the agent's tool calls on the same page.
  const userInputLocked = !takenOver && isAgentRunning;

  // Map a pointer event on the displayed frame to page-viewport coords.
  // ROOT CAUSE of the dead buttons: the old code scaled against the
  // WRAPPER rect, but the <img> is object-contain inside a taller/wider
  // wrapper — the page is letterboxed, so taps mapped to the wrong page
  // point (e.g. the Google sign-in Next button never got the click).
  // Use the image's own box; taps on the letterbox (outside the page)
  // are ignored.
  const pageCoordsFromEvent = (e: React.PointerEvent | React.WheelEvent): { x: number; y: number } | null => {
    const img = imgRef.current;
    if (!img) return null;
    const imgRect = img.getBoundingClientRect();
    if (imgRect.width <= 0 || imgRect.height <= 0) return null;
    const vw = frameSize?.w || img.naturalWidth || 1366;
    const vh = frameSize?.h || img.naturalHeight || 768;
    const px = e.clientX - imgRect.left;
    const py = e.clientY - imgRect.top;
    if (px < 0 || py < 0 || px > imgRect.width || py > imgRect.height) return null;
    return {
      x: Math.max(0, Math.min(vw - 1, Math.round((px / imgRect.width) * vw))),
      y: Math.max(0, Math.min(vh - 1, Math.round((py / imgRect.height) * vh))),
    };
  };

  // Pointer events cover mouse + touch with one handler. preventDefault
  // stops the tap becoming a scroll/zoom gesture or a second synthetic
  // mouse event; the frame is focused manually so keys reach the page.
  // Touch is special: the click is deferred until pointerup — a finger
  // drag scrolls the page (native-browser feel), a tap clicks.
  const handleFramePointerDown = (e: React.PointerEvent) => {
    if (!activeTabId || userInputLocked || !e.isPrimary) return;
    e.preventDefault();
    frameWrapRef.current?.focus({ preventScroll: true });
    const pt = pageCoordsFromEvent(e);
    if (!pt) return;
    if (e.pointerType === 'touch') {
      touchDragRef.current = {
        startClientX: e.clientX, startClientY: e.clientY,
        lastClientX: e.clientX, lastClientY: e.clientY,
        moved: false, startPageX: pt.x, startPageY: pt.y,
      };
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* no capture, taps still work */ }
      return;
    }
    void sendInput({ type: 'click', x: pt.x, y: pt.y, button: e.button === 2 ? 'right' : 'left' });
  };

  // Touch drag → scroll the remote page. Throttled to ~1 event per 50 ms
  // so a fast swipe does not flood the worker with input calls.
  const handleFramePointerMove = (e: React.PointerEvent) => {
    const drag = touchDragRef.current;
    if (!drag || e.pointerType !== 'touch' || !e.isPrimary) return;
    const dx = e.clientX - drag.lastClientX;
    const dy = e.clientY - drag.lastClientY;
    drag.lastClientX = e.clientX;
    drag.lastClientY = e.clientY;
    if (Math.abs(e.clientX - drag.startClientX) + Math.abs(e.clientY - drag.startClientY) > 8) {
      drag.moved = true;
    }
    if (!drag.moved) return;
    const now = Date.now();
    if (now - lastTouchScrollAtRef.current < 50) return;
    lastTouchScrollAtRef.current = now;
    // Finger up = page scrolls down, so the delta is inverted.
    const pt = pageCoordsFromEvent(e) || { x: 683, y: 384 };
    void sendInput({ type: 'scroll', x: pt.x, y: pt.y, deltaX: Math.round(-dx), deltaY: Math.round(-dy) });
  };

  // Touch pointerup: a tap (no drag) clicks at the touchdown point.
  const handleFramePointerUp = (e: React.PointerEvent) => {
    const drag = touchDragRef.current;
    touchDragRef.current = null;
    if (!drag || e.pointerType !== 'touch' || !e.isPrimary) return;
    if (drag.moved || !activeTabId || userInputLocked) return;
    void sendInput({ type: 'click', x: drag.startPageX, y: drag.startPageY, button: 'left' });
  };

  const handleFramePointerCancel = () => {
    touchDragRef.current = null;
  };

  const handleFrameKeyDown = (e: React.KeyboardEvent) => {
    if (!activeTabId || userInputLocked) return;
    // The focused frame is a remote desktop: keys go to the live page.
    e.preventDefault();
    void sendInput({ type: 'key', key: e.key });
  };

  const handleWheel = (e: React.WheelEvent) => {
    if (!activeTabId || userInputLocked) return;
    // Include the pointer position — the worker wheels at x/y.
    const pt = pageCoordsFromEvent(e) || { x: 683, y: 384 };
    void sendInput({ type: 'scroll', x: pt.x, y: pt.y, deltaX: Math.round(e.deltaX), deltaY: Math.round(e.deltaY) });
  };

  const handleGo = async () => {
    const url = urlInput.trim();
    if (!url) return;
    setStarting(true);
    setErrorMsg(null);
    try {
      if (activeTab) {
        await postLive('action', { sessionId: activeTab.id, action: 'goto', url });
        // C-MED-8: functional upsert — the awaited call above means the
        // `tabs` prop may be stale (an agent-opened tab arrived meanwhile).
        onTabsChange((prev) => prev.map((t) => (t.id === activeTab.id ? { ...t, url } : t)));
        // Phase 2: a goto adds a history entry — refresh so the back
        // button enables at once instead of waiting for the 30 s tick.
        await fetchHistory(activeTab.id);
      } else {
        const started = await postLive('start', { url });
        const sessionId = typeof started.sessionId === 'string' ? started.sessionId : '';
        const startedUrl = typeof started.url === 'string' ? started.url : undefined;
        const tab: LiveBrowserSession = { id: sessionId, url: startedUrl || url };
        onTabsChange((prev) => [...prev, tab]);
        onActiveTabChange(tab.id);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not open that URL in the live browser.');
    } finally {
      setStarting(false);
    }
  };

  const handleNewTab = async () => {
    // Refuse the 5th tab up front — the worker pool holds 4 contexts.
    if (tabs.length >= MAX_LIVE_TABS) {
      setErrorMsg(POOL_FULL_MSG);
      return;
    }
    setStarting(true);
    setErrorMsg(null);
    try {
      const url = urlInput.trim() || undefined;
      const started = await postLive('start', { ...(url ? { url } : {}) });
      const sessionId = typeof started.sessionId === 'string' ? started.sessionId : '';
      const startedUrl = typeof started.url === 'string' ? started.url : undefined;
      const tab: LiveBrowserSession = { id: sessionId, url: startedUrl || url };
      // C-MED-8: functional upsert (see handleGo).
      onTabsChange((prev) => [...prev, tab]);
      onActiveTabChange(tab.id);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not open a new live tab.');
    } finally {
      setStarting(false);
    }
  };

  const handleTakeOver = async () => {
    if (!activeTabId) return;
    setBusy(true);
    try {
      // Pause the worker session so the agent cannot act on it while the
      // user drives. If the worker does not support pause yet, the agent
      // turn is still stopped below — that is the part that must not fail.
      await postLive('action', { sessionId: activeTabId, action: 'pause' });
    } catch (err) {
      console.warn('Live browser pause failed (agent turn is still stopped):', err);
    } finally {
      setBusy(false);
    }
    setTakenOverById((prev) => ({ ...prev, [activeTabId]: true }));
    onTakeOver();
  };

  const handleGiveBack = async () => {
    if (!activeTabId) return;
    setBusy(true);
    try {
      await postLive('action', { sessionId: activeTabId, action: 'resume' });
    } catch (err) {
      console.warn('Live browser resume failed:', err);
    } finally {
      setBusy(false);
    }
    setTakenOverById((prev) => ({ ...prev, [activeTabId]: false }));
  };

  const handleCloseTab = async (id: string) => {
    try {
      await postLive('close', { sessionId: id });
    } catch {
      /* closing a dead session is fine */
    }
    const remaining = tabs.filter((t) => t.id !== id);
    setTakenOverById((prev) =>
      Object.fromEntries(Object.entries(prev).filter(([key]) => key !== id)),
    );
    // C-MED-8: functional upsert — the awaited close above means the
    // `tabs` prop may be stale (an agent-opened tab arrived meanwhile).
    onTabsChange((prev) => prev.filter((t) => t.id !== id));
    if (activeTabId === id) {
      // Activate the tab to the left, else the new first tab, else none.
      const idx = tabs.findIndex((t) => t.id === id);
      const nextActive = remaining.at(Math.max(0, idx - 1)) ?? null;
      onActiveTabChange(nextActive ? nextActive.id : null);
    }
  };

  const handleType = async () => {
    if (!typeText || userInputLocked) return;
    await sendInput({ type: 'type', text: typeText });
    setTypeText('');
  };

  // Enter on the page — e.g. advance Google sign-in after typing the
  // email, without having to tap the Next button.
  const handlePressEnter = async () => {
    if (!activeTabId || userInputLocked) return;
    await sendInput({ type: 'key', key: 'Enter' });
  };

  // --- MINI variant: compact inline panel inside the chat view. Same
  // session, same SSE stream, same input handlers as the full tab — only
  // the layout is smaller. Only one variant is ever mounted at a time
  // (chat tab renders mini, Browser tab renders full), so the stream is
  // never duplicated and opening the mini panel never starts a second
  // session. Fixed small height so the chat input is never crowded.
  if (variant === 'mini') {
    return (
      <div className="bg-[#0b0e14] border border-slate-800 rounded-2xl overflow-hidden">
        {/* Compact header: status + URL + takeover + expand/collapse/close */}
        <div className="flex items-center gap-1.5 px-2 py-1.5 border-b border-slate-800">
          <span className={cn(
            "w-1.5 h-1.5 rounded-full flex-shrink-0",
            status === 'live' ? "bg-emerald-400 animate-pulse" :
            status === 'error' ? "bg-rose-400" :
            status === 'stalled' ? "bg-amber-400" :
            status === 'waking' ? "bg-amber-400 animate-pulse" : "bg-slate-400 animate-pulse"
          )} />
          <span className="flex-1 min-w-0 truncate text-[11px] text-slate-300" title={activeTab?.url}>
            {activeTab?.url || 'Live browser'}
          </span>
          {/* Phase 2: back / forward / reload — icon-only, back/forward
              disabled at the history bounds. */}
          {activeTab && (
            <button
              onClick={() => void handleTabAction('back')}
              disabled={navBusy || !activeTab.canGoBack}
              className="p-1 text-slate-400 hover:text-white disabled:opacity-40 rounded-md transition-colors cursor-pointer flex-shrink-0"
              title="Back"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
            </button>
          )}
          {activeTab && (
            <button
              onClick={() => void handleTabAction('forward')}
              disabled={navBusy || !activeTab.canGoForward}
              className="p-1 text-slate-400 hover:text-white disabled:opacity-40 rounded-md transition-colors cursor-pointer flex-shrink-0"
              title="Forward"
            >
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          )}
          {activeTab && (
            <button
              onClick={() => void handleTabAction('reload')}
              disabled={navBusy}
              className="p-1 text-slate-400 hover:text-white disabled:opacity-40 rounded-md transition-colors cursor-pointer flex-shrink-0"
              title="Reload"
            >
              <RotateCw className="w-3.5 h-3.5" />
            </button>
          )}
          {activeTab && !takenOver && (
            <button
              onClick={() => void handleTakeOver()}
              disabled={busy}
              className="p-1.5 bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-black rounded-md transition-colors cursor-pointer flex-shrink-0"
              title="Take over — pause the agent and drive the browser yourself"
            >
              <Hand className="w-3.5 h-3.5" />
            </button>
          )}
          {activeTab && takenOver && (
            <button
              onClick={() => void handleGiveBack()}
              disabled={busy}
              className="p-1.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white rounded-md transition-colors cursor-pointer flex-shrink-0"
              title="Give back — resume the session so the agent can drive it again"
            >
              <Bot className="w-3.5 h-3.5" />
            </button>
          )}
          <button
            onClick={() => onExpand?.()}
            className="p-1 text-slate-400 hover:text-white rounded-md transition-colors cursor-pointer flex-shrink-0"
            title="Open the full Browser tab (same session)"
          >
            <Maximize2 className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => onCollapse?.()}
            className="p-1 text-slate-400 hover:text-white rounded-md transition-colors cursor-pointer flex-shrink-0"
            title="Hide the mini browser — the session keeps running, chat stays as is"
          >
            <ChevronDown className="w-3.5 h-3.5" />
          </button>
          {activeTab && (
            <button
              onClick={() => void handleCloseTab(activeTab.id)}
              className="p-1 text-slate-400 hover:text-white rounded-md transition-colors cursor-pointer flex-shrink-0"
              title="Close live session"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        {/* Compact screencast — fixed small height, same click/key/wheel input */}
        <div
          ref={frameWrapRef}
          tabIndex={0}
          onPointerDown={handleFramePointerDown}
          onPointerMove={handleFramePointerMove}
          onPointerUp={handleFramePointerUp}
          onPointerCancel={handleFramePointerCancel}
          onKeyDown={handleFrameKeyDown}
          onWheel={handleWheel}
          onContextMenu={(e) => { e.preventDefault(); }}
          className={cn("h-44 sm:h-56 relative flex justify-center overflow-hidden outline-none focus:ring-1 focus:ring-indigo-500/50 touch-none", fitWidth ? "items-start" : "items-center")}
        >
          {!activeTab && (
            <p className="text-slate-500 text-xs px-4 text-center">No live browser session yet.</p>
          )}
          {activeTab && (status === 'connecting' || status === 'waking') && !frame && (
            <div className="text-center">
              <RefreshCw className="w-5 h-5 text-slate-500 mx-auto mb-1 animate-spin" />
              <p className="text-slate-400 text-[11px]">{status === 'waking' ? 'ব্রাউজার জেগে উঠছে — একটু অপেক্ষা করুন…' : 'Connecting…'}</p>
            </div>
          )}
          {activeTab && status === 'error' && !frame && (
            <div className="text-center px-4">
              <AlertTriangle className="w-6 h-6 text-rose-400 mx-auto mb-1" />
              <p className="text-slate-500 text-[11px]">{errorMsg || 'Live stream unavailable.'}</p>
              {/* Phase 2: a gone session gets Restore, not Restart. */}
              {sessionGone ? (
                <button
                  onClick={() => void handleRestoreTab()}
                  disabled={starting}
                  className="mt-2 p-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-md transition-colors cursor-pointer"
                  title="Restore this tab — reopen the same page in a fresh session"
                >
                  <RotateCw className="w-3.5 h-3.5" />
                </button>
              ) : (
                <button
                  onClick={() => { restartStream(); }}
                  className="mt-2 p-1.5 bg-slate-700 hover:bg-slate-600 text-white rounded-md transition-colors cursor-pointer"
                  title="Restart session"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          )}
          {frame && (
            <img
              ref={imgRef}
              src={frame}
              alt="Live browser"
              draggable={false}
              className={fitWidth ? "w-full h-auto object-contain select-none" : "max-w-full max-h-full object-contain select-none"}
            />
          )}
          {/* C-LOW-14: stalled overlay — the frame below is frozen; say so
              and offer Restart instead of leaving a "Live" badge on it. */}
          {status === 'stalled' && frame && (
            <div className="absolute inset-x-0 bottom-0 bg-amber-950/90 border-t border-amber-500/40 px-3 py-2 flex items-center justify-between gap-2">
              <span className="text-[11px] text-amber-200">{sessionGone ? 'Session ended — the live tab is gone.' : 'Stream stalled — showing the last frame.'}</span>
              {sessionGone ? (
                <button
                  onClick={() => void handleRestoreTab()}
                  disabled={starting}
                  className="p-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-md transition-colors cursor-pointer flex-shrink-0"
                  title="Restore this tab"
                >
                  <RotateCw className="w-3.5 h-3.5" />
                </button>
              ) : (
                <button
                  onClick={() => { restartStream(); }}
                  className="p-1.5 bg-amber-500 hover:bg-amber-400 text-black rounded-md transition-colors cursor-pointer flex-shrink-0"
                  title="Restart"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          )}
        </div>

        {/* Compact type box (touch phones): the mini frame never opens
            the soft keyboard, so without this there is no way to type
            into the page at all from the mini panel. Same handlers as
            the full bottom bar; locked while the agent drives. */}
        {activeTab && (
          <div className="flex items-center gap-1.5 px-2 py-1.5 border-t border-slate-800">
            <Keyboard className="w-3.5 h-3.5 text-slate-400 flex-shrink-0" />
            <input
              value={typeText}
              onChange={(e) => { setTypeText(e.target.value); }}
              onKeyDown={(e) => { if (e.key === 'Enter') void handleType(); }}
              spellCheck={false}
              disabled={userInputLocked}
              className="flex-1 min-w-0 bg-[#131722] border border-slate-700 rounded-lg px-2 py-1 text-[11px] text-slate-200 focus:outline-none focus:border-indigo-400 disabled:opacity-50"
            />
            <button
              onClick={() => void handleType()}
              disabled={!typeText || userInputLocked}
              className="p-1.5 bg-slate-700 hover:bg-slate-600 disabled:opacity-50 text-white rounded-md transition-colors cursor-pointer flex-shrink-0"
              title="Type into the page"
            >
              <Send className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={() => void handlePressEnter()}
              disabled={userInputLocked}
              className="p-1.5 bg-slate-700 hover:bg-slate-600 disabled:opacity-50 text-white rounded-md transition-colors cursor-pointer flex-shrink-0"
              title="Press Enter on the page"
            >
              <CornerDownLeft className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </div>
    );
  }

  // View mode: fullscreen + driving — the page gets the whole screen.
  // Chrome (tab strip, toolbar, cookie banner, bottom bar) is hidden and
  // a floating icon cluster (driving indicator, type, fit-width,
  // give-back, exit) replaces it. Giving back or exiting fullscreen
  // restores the chrome.
  const isViewMode = isFullscreen && takenOver;

  // Fullscreen: portaled to document.body so it truly fills the viewport
  // (covers the app's bottom tab bar) regardless of any transformed
  // ancestor; Esc or the ✕/Minimize button exits.
  const fullPanel = (
    <div className={cn("flex flex-col bg-[#0b0e14]", isFullscreen ? "fixed inset-0 z-[100]" : "flex-1 min-h-0")}>
      {/* Tab strip: one chip per live tab + new-tab button (max 4). Hidden in view mode. */}
      {!isViewMode && (
      <div className="flex items-center gap-1 px-2 pt-2 flex-shrink-0 overflow-x-auto">
        {tabs.map((tab, i) => {
          const isActive = tab.id === activeTabId;
          return (
            <div
              key={tab.id}
              onClick={() => { onActiveTabChange(tab.id); }}
              className={cn(
                "flex items-center gap-1.5 pl-2 pr-1 py-1 rounded-t-lg text-xs cursor-pointer border border-b-0 flex-shrink-0",
                isActive ? "bg-[#131722] text-white border-slate-700" : "text-slate-400 hover:text-slate-200 border-transparent"
              )}
              title={tab.url || `Tab ${String(i + 1)}`}
            >
              <Globe className="w-3 h-3 flex-shrink-0" />
              <span className="max-w-[110px] truncate">{tabTitle(tab, i)}</span>
              {takenOverById[tab.id] && <Hand className="w-3 h-3 text-amber-400 flex-shrink-0" />}
              <button
                onClick={(e) => { e.stopPropagation(); void handleCloseTab(tab.id); }}
                className="p-0.5 text-slate-500 hover:text-white rounded transition-colors cursor-pointer"
                title="Close this tab"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          );
        })}
        <button
          onClick={() => void handleNewTab()}
          disabled={starting || tabs.length >= MAX_LIVE_TABS}
          className="p-1.5 text-slate-400 hover:text-white disabled:opacity-40 rounded-lg transition-colors cursor-pointer flex-shrink-0"
          title={tabs.length >= MAX_LIVE_TABS ? POOL_FULL_MSG : 'Open a new live tab'}
        >
          <Plus className="w-3.5 h-3.5" />
        </button>
      </div>
      )}

      {/* Toolbar: URL bar + takeover controls (for the active tab). Hidden in view mode. */}
      {!isViewMode && (
      <div className="flex items-center gap-2 px-3 py-2 border-b border-slate-800 flex-shrink-0 flex-wrap">
        <Globe className="w-4 h-4 text-slate-400 flex-shrink-0" />
        {/* Phase 2: back / forward / reload — icon-only (no labels), and
            back/forward disabled at the history bounds. The URL bar
            keeps min-w so the row still fits at 360px. */}
        {activeTab && (
          <button
            onClick={() => void handleTabAction('back')}
            disabled={navBusy || !activeTab.canGoBack}
            className="p-1.5 text-slate-400 hover:text-white disabled:opacity-40 rounded-lg transition-colors cursor-pointer flex-shrink-0"
            title="Back"
          >
            <ArrowLeft className="w-4 h-4" />
          </button>
        )}
        {activeTab && (
          <button
            onClick={() => void handleTabAction('forward')}
            disabled={navBusy || !activeTab.canGoForward}
            className="p-1.5 text-slate-400 hover:text-white disabled:opacity-40 rounded-lg transition-colors cursor-pointer flex-shrink-0"
            title="Forward"
          >
            <ArrowRight className="w-4 h-4" />
          </button>
        )}
        {activeTab && (
          <button
            onClick={() => void handleTabAction('reload')}
            disabled={navBusy}
            className="p-1.5 text-slate-400 hover:text-white disabled:opacity-40 rounded-lg transition-colors cursor-pointer flex-shrink-0"
            title="Reload"
          >
            <RotateCw className="w-4 h-4" />
          </button>
        )}
        <input
          value={urlInput}
          onChange={(e) => { setUrlInput(e.target.value); }}
          onKeyDown={(e) => { if (e.key === 'Enter') void handleGo(); }}
          spellCheck={false}
          className="flex-1 min-w-[160px] bg-[#131722] border border-slate-700 rounded-lg px-3 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-indigo-400"
        />
        <button
          onClick={() => void handleGo()}
          disabled={starting || !urlInput.trim()}
          className="p-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-lg transition-colors cursor-pointer"
          title={activeTab ? 'Go' : 'Start browsing'}
        >
          <ArrowRight className="w-4 h-4" />
        </button>
        {activeTab && !takenOver && (
          <button
            onClick={() => void handleTakeOver()}
            disabled={busy}
            className="p-1.5 bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-black rounded-lg transition-colors cursor-pointer"
            title="Take over — pause the agent and drive the browser yourself"
          >
            <Hand className="w-4 h-4" />
          </button>
        )}
        {activeTab && takenOver && (
          <button
            onClick={() => void handleGiveBack()}
            disabled={busy}
            className="p-1.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white rounded-lg transition-colors cursor-pointer"
            title="Give back — resume the session so the agent can drive it again on your next message"
          >
            <Bot className="w-4 h-4" />
          </button>
        )}
        {activeTab && (
          <button
            onClick={() => void handleCloseTab(activeTab.id)}
            className="p-1.5 text-slate-400 hover:text-white rounded-lg transition-colors cursor-pointer"
            title="Close this live tab"
          >
            <X className="w-4 h-4" />
          </button>
        )}
        {activeTab && (
          <button
            onClick={() => { setFitWidth((v) => !v); }}
            className={cn("p-1.5 rounded-lg transition-colors cursor-pointer", fitWidth ? "bg-indigo-600 text-white" : "text-slate-400 hover:text-white")}
            title={fitWidth ? 'Fit screen — show the whole page' : 'Fit width — fill the screen width'}
          >
            <StretchHorizontal className="w-4 h-4" />
          </button>
        )}
        {activeTab && (
          <button
            onClick={() => { setIsFullscreen((v) => !v); }}
            className="p-1.5 text-slate-400 hover:text-white rounded-lg transition-colors cursor-pointer"
            title={isFullscreen ? 'Exit fullscreen (Esc)' : 'Fullscreen — fill the whole screen (Esc to exit)'}
          >
            {isFullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
          </button>
        )}
      </div>
      )}

      {/* Google sign-in cookie import — the reliable path when Google
          refuses to sign in inside the worker browser. Full tab only
          (the mini panel has no room); visible with or without a tab.
          Hidden in view mode. */}
      {!isViewMode && <GoogleCookieImport />}

      {/* Screencast (active tab only) */}
      <div
        ref={frameWrapRef}
        tabIndex={0}
        onPointerDown={handleFramePointerDown}
        onPointerMove={handleFramePointerMove}
        onPointerUp={handleFramePointerUp}
        onPointerCancel={handleFramePointerCancel}
        onKeyDown={handleFrameKeyDown}
        onWheel={handleWheel}
        onContextMenu={(e) => { e.preventDefault(); }}
        className={cn("flex-1 min-h-0 relative flex justify-center overflow-hidden outline-none focus:ring-1 focus:ring-indigo-500/50 touch-none", fitWidth ? "items-start" : "items-center")}
      >
        {/* View mode: floating icon cluster — driving indicator, type,
            fit-width, give-back, exit. The only chrome on the page. */}
        {isViewMode && (
          <div className="absolute top-2 right-2 z-10 flex items-center gap-1 bg-black/50 backdrop-blur-sm rounded-full px-1.5 py-1">
            <span className="p-1 text-amber-400" title="You are driving">
              <Hand className="w-4 h-4" />
            </span>
            {/* Phase 2: back / forward / reload in view mode too —
                icon-only, back/forward disabled at the history bounds. */}
            <button
              onClick={() => void handleTabAction('back')}
              disabled={navBusy || !activeTab?.canGoBack}
              className="p-1 text-slate-300 hover:text-white rounded-full transition-colors cursor-pointer disabled:opacity-40"
              title="Back"
            >
              <ArrowLeft className="w-4 h-4" />
            </button>
            <button
              onClick={() => void handleTabAction('forward')}
              disabled={navBusy || !activeTab?.canGoForward}
              className="p-1 text-slate-300 hover:text-white rounded-full transition-colors cursor-pointer disabled:opacity-40"
              title="Forward"
            >
              <ArrowRight className="w-4 h-4" />
            </button>
            <button
              onClick={() => void handleTabAction('reload')}
              disabled={navBusy}
              className="p-1 text-slate-300 hover:text-white rounded-full transition-colors cursor-pointer disabled:opacity-40"
              title="Reload"
            >
              <RotateCw className="w-4 h-4" />
            </button>
            <button
              onClick={() => { setShowViewType((v) => !v); }}
              className={cn("p-1 rounded-full transition-colors cursor-pointer", showViewType ? "bg-indigo-600 text-white" : "text-slate-300 hover:text-white")}
              title="Type into the page"
            >
              <Keyboard className="w-4 h-4" />
            </button>
            <button
              onClick={() => { setFitWidth((v) => !v); }}
              className={cn("p-1 rounded-full transition-colors cursor-pointer", fitWidth ? "bg-indigo-600 text-white" : "text-slate-300 hover:text-white")}
              title={fitWidth ? 'Fit screen — show the whole page' : 'Fit width — fill the screen width'}
            >
              <StretchHorizontal className="w-4 h-4" />
            </button>
            <button
              onClick={() => void handleGiveBack()}
              disabled={busy}
              className="p-1 text-slate-300 hover:text-white rounded-full transition-colors cursor-pointer disabled:opacity-50"
              title="Give back — resume the session so the agent can drive it again"
            >
              <Bot className="w-4 h-4" />
            </button>
            <button
              onClick={() => { setIsFullscreen(false); }}
              className="p-1 text-slate-300 hover:text-white rounded-full transition-colors cursor-pointer"
              title="Exit fullscreen (Esc)"
            >
              <Minimize2 className="w-4 h-4" />
            </button>
          </div>
        )}
        {/* View mode: floating type row (the bottom bar is hidden). */}
        {isViewMode && showViewType && activeTab && (
          <div className="absolute inset-x-2 bottom-2 z-10 flex items-center gap-1.5 bg-black/60 backdrop-blur-sm rounded-full px-2 py-1.5">
            <input
              value={typeText}
              onChange={(e) => { setTypeText(e.target.value); }}
              onKeyDown={(e) => { if (e.key === 'Enter') void handleType(); }}
              spellCheck={false}
              disabled={userInputLocked}
              className="flex-1 min-w-0 bg-transparent px-1 text-xs text-slate-200 focus:outline-none disabled:opacity-50"
            />
            <button
              onClick={() => void handleType()}
              disabled={!typeText || userInputLocked}
              className="p-1 text-slate-200 hover:text-white rounded-full transition-colors cursor-pointer disabled:opacity-50"
              title="Type into the page"
            >
              <Send className="w-4 h-4" />
            </button>
            <button
              onClick={() => void handlePressEnter()}
              disabled={userInputLocked}
              className="p-1 text-slate-200 hover:text-white rounded-full transition-colors cursor-pointer disabled:opacity-50"
              title="Press Enter on the page"
            >
              <CornerDownLeft className="w-4 h-4" />
            </button>
          </div>
        )}
        {!activeTab && (
          <div className="text-center px-6 max-w-md">
            {starting ? (
              <>
                <RefreshCw className="w-10 h-10 text-slate-500 mx-auto mb-3 animate-spin" />
                <p className="text-slate-300 text-sm font-semibold mb-1">ব্রাউজার জেগে উঠছে — একটু অপেক্ষা করুন…</p>
              </>
            ) : (
              <>
                <MousePointerClick className="w-10 h-10 text-slate-600 mx-auto mb-3" />
                <p className="text-slate-300 text-sm font-semibold mb-1">No live browser tab yet</p>
                <p className="text-slate-500 text-xs leading-relaxed">
                  Ask the agent to open pages (“open example.com and wikipedia.org in the browser”),
                  or paste a URL above and start browsing yourself. The agent and you share the same live tabs — up to 4 at once.
                  The agent works one tab at a time and switches between your open tabs as you ask it to.
                </p>
              </>
            )}
          </div>
        )}
        {activeTab && (status === 'connecting' || status === 'waking') && !frame && (
          <div className="text-center">
            <RefreshCw className="w-6 h-6 text-slate-500 mx-auto mb-2 animate-spin" />
            <p className="text-slate-400 text-xs">{status === 'waking' ? 'ব্রাউজার জেগে উঠছে — একটু অপেক্ষা করুন…' : 'Connecting to the live browser…'}</p>
          </div>
        )}
        {activeTab && status === 'error' && !frame && (
          <div className="text-center px-6 max-w-md">
            <AlertTriangle className="w-8 h-8 text-rose-400 mx-auto mb-2" />
            <p className="text-slate-500 text-xs leading-relaxed">{errorMsg || 'The browser worker did not return frames.'}</p>
            {/* Phase 2: a gone session gets Restore (reopen the same URL
                in a fresh session), not Restart — a dead session cannot
                be woken back. */}
            {sessionGone ? (
              <button
                onClick={() => void handleRestoreTab()}
                disabled={starting}
                className="mt-3 p-2 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-lg transition-colors cursor-pointer"
                title="Restore this tab — reopen the same page in a fresh session"
              >
                <RotateCw className="w-4 h-4" />
              </button>
            ) : (
              <button
                onClick={() => { restartStream(); }}
                className="mt-3 p-2 bg-slate-700 hover:bg-slate-600 text-white rounded-lg transition-colors cursor-pointer"
                title="Restart session"
              >
                <RefreshCw className="w-4 h-4" />
              </button>
            )}
          </div>
        )}
        {frame && (
          <img
            ref={imgRef}
            src={frame}
            alt="Live browser"
            draggable={false}
            className={fitWidth ? "w-full h-auto object-contain select-none" : "max-w-full max-h-full object-contain select-none"}
          />
        )}
        {/* C-LOW-14: stalled overlay — the frame below is frozen; say so
            and offer Restart instead of leaving a "Live" badge on it. */}
        {status === 'stalled' && frame && (
          <div className="absolute inset-x-0 bottom-0 bg-amber-950/90 border-t border-amber-500/40 px-4 py-2.5 flex items-center justify-between gap-3">
            <span className="text-xs text-amber-200">{sessionGone ? 'Session ended — the live tab is gone.' : 'Stream stalled — showing the last frame.'}</span>
            {sessionGone ? (
              <button
                onClick={() => void handleRestoreTab()}
                disabled={starting}
                className="p-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-lg transition-colors cursor-pointer flex-shrink-0"
                title="Restore this tab"
              >
                <RotateCw className="w-4 h-4" />
              </button>
            ) : (
              <button
                onClick={() => { restartStream(); }}
                className="p-1.5 bg-amber-500 hover:bg-amber-400 text-black rounded-lg transition-colors cursor-pointer flex-shrink-0"
                title="Restart"
              >
                <RefreshCw className="w-4 h-4" />
              </button>
            )}
          </div>
        )}
      </div>

      {/* Bottom bar: type box. Hidden in view mode (floating type row there). */}
      {activeTab && !isViewMode && (
        <div className="flex items-center gap-2 px-3 py-2 border-t border-slate-800 flex-shrink-0 flex-wrap">
          <Keyboard className="w-4 h-4 text-slate-400 flex-shrink-0" />
          <input
            value={typeText}
            onChange={(e) => { setTypeText(e.target.value); }}
            onKeyDown={(e) => { if (e.key === 'Enter') void handleType(); }}
            spellCheck={false}
            disabled={!takenOver && isAgentRunning}
            className="flex-1 min-w-[140px] bg-[#131722] border border-slate-700 rounded-lg px-3 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-indigo-400 disabled:opacity-50"
          />
          <button
            onClick={() => void handleType()}
            disabled={!typeText || userInputLocked}
            className="p-1.5 bg-slate-700 hover:bg-slate-600 disabled:opacity-50 text-white rounded-lg transition-colors cursor-pointer"
            title="Type into the page"
          >
            <Send className="w-4 h-4" />
          </button>
          <button
            onClick={() => void handlePressEnter()}
            disabled={userInputLocked}
            className="p-1.5 bg-slate-700 hover:bg-slate-600 disabled:opacity-50 text-white rounded-lg transition-colors cursor-pointer"
            title="Press Enter on the page (e.g. advance after typing an email)"
          >
            <CornerDownLeft className="w-4 h-4" />
          </button>
        </div>
      )}
    </div>
  );
  if (isFullscreen) return createPortal(fullPanel, document.body);
  return fullPanel;
};
